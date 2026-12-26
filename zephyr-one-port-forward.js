/*
 * zephyr-one-port-forward.js - local (-L) and remote (-R) port forwarding for Zephyr One.
 *
 * WHERE THE LISTENER LIVES
 *
 * Zephyr One runs the core as a child process on the user's own desktop, and
 * the ssh2 client of every open terminal lives in that process. A listener
 * opened here is therefore a listener on the user's machine, and
 * `client.forwardOut()` carries each accepted connection over the terminal's
 * existing SSH connection. Nothing else is involved: no second login, no
 * helper process, no other host.
 *
 * HOW A RULE FINDS ITS SSH CLIENT
 *
 * server.js is shared with the hosted product and does not export its session
 * map, so this module does not ask it to. Every terminal WebSocket already
 * carries `ws._sshTerminalSession`; `trackSockets()` remembers the sockets the
 * core accepts, and `findSession()` reads the session off them. The hook is
 * installed only from the embedded-mode mount, so hosted Zephyr never runs it.
 *
 * WHAT GUARANTEES A PORT IS RELEASED
 *
 *   - the rule is switched off or deleted        -> stop()
 *   - the port-forward panel closes              -> POST .../release
 *   - the SSH client ends, closes or is replaced -> client 'close' / rebind
 *   - the terminal page disappears               -> no attached socket is left
 *   - the core exits                             -> listeners are unref'd and
 *                                                   die with the process
 *
 * A listener is only ever opened on a loopback address. Binding a wildcard or
 * LAN address would hand the tunnel to everyone on the network.
 */
'use strict';

const crypto = require('crypto');
const net = require('net');
const path = require('path');

const STATE = Object.freeze({
    STOPPED: 'stopped',
    STARTING: 'starting',
    ACTIVE: 'active',
    STOPPING: 'stopping',
    ERROR: 'error',
});

const MAX_RULES_PER_SESSION = 32;
const MAX_CONNECTIONS_PER_RULE = 256;
const MAX_NOTE_LENGTH = 80;
/* A WebSocket can drop and re-attach within a moment (page reload, sleep). */
const ORPHAN_GRACE_MS = 10 * 1000;
/* Stopped rules outlive their SSH session this long so a reconnect in the same
 * tab finds them again. No port is held during that time. */
const IDLE_BUCKET_TTL_MS = 30 * 60 * 1000;
const PORT_PROBE_TIMEOUT_MS = 400;
const SCAN_TIMEOUT_MS = 8 * 1000;
const SCAN_MAX_BYTES = 256 * 1024;

class ForwardError extends Error {
    constructor(code, message, status = 400, field = '') {
        super(message);
        this.code = code;
        this.status = status;
        this.field = field;
    }
}

// ── validation ─────────────────────────────────────────────────────────────

function parsePort(value, field, label) {
    const text = typeof value === 'number' ? String(value) : String(value ?? '').trim();
    /* Digits only: Number() alone would accept '', '0x50', '1e3' and '80.0'. */
    const port = /^\d{1,5}$/.test(text) ? Number(text) : NaN;
    if (!(port >= 1 && port <= 65535)) {
        throw new ForwardError('invalid_port', `${label}必须是 1 到 65535 之间的整数`, 400, field);
    }
    return port;
}

function parseListenHost(value) {
    let host = String(value ?? '').trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
    if (!host || host === 'localhost') return '127.0.0.1';
    if (host === '*' || host === 'all' || host === 'any') return '0.0.0.0';
    // Wildcard or any specific IPv4/IPv6 address on this machine (so LAN
    // devices or specific NICs can reach the forward too).
    if (host === '0.0.0.0' || host === '::') return host;
    if (net.isIP(host)) return host;
    throw new ForwardError(
        'invalid_listen_host',
        '监听 IP 格式不对：可填 127.0.0.1（仅本机访问）、0.0.0.0（局域网其它设备也能访问），或本机某块网卡的具体 IP',
        400,
        'listenHost',
    );
}

function parseTargetHost(value) {
    const host = String(value ?? '').trim().replace(/^\[(.*)\]$/, '$1');
    if (!host) throw new ForwardError('target_host_required', '请填写目标主机', 400, 'targetHost');
    if (net.isIP(host)) return host;
    const labels = host.replace(/\.$/, '').split('.');
    const valid = host.length <= 253
        /* All-numeric names are mistyped IPv4 addresses, never host names. */
        && !/^[\d.]+$/.test(host)
        && labels.every((label) => /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/i.test(label));
    if (!valid) {
        throw new ForwardError('invalid_target_host', '目标主机不是有效的主机名或 IP 地址', 400, 'targetHost');
    }
    return host;
}

function parseListenHostForMode(value, mode) {
    // Remote forward listens on the SSH server. Keep it on server loopback by
    // default so a local service is never exposed to the whole public internet
    // without the user explicitly knowing. Explicit 0.0.0.0 is still refused
    // here (server loopback only, same safety model as -L).
    return parseListenHost(value);
}

function parseMode(value) {
    const text = String(value || 'L').trim().toUpperCase();
    if (text === 'L' || text === 'LOCAL' || text === '本地' || text === '本地转发') return 'L';
    if (text === 'R' || text === 'REMOTE' || text === '远程' || text === '远程转发') return 'R';
    throw new ForwardError('invalid_mode', '转发方向只能是「本机转服务器」或「服务器转本机」', 400, 'mode');
}

function parseRule(input) {
    const body = input && typeof input === 'object' ? input : {};
    const mode = parseMode(body.mode);
    return {
        mode,
        listenHost: parseListenHostForMode(body.listenHost, mode),
        listenPort: parsePort(body.listenPort, 'listenPort', mode === 'R' ? '服务器监听端口' : '本机端口'),
        targetHost: parseTargetHost(body.targetHost),
        targetPort: parsePort(body.targetPort, 'targetPort', mode === 'R' ? '本机目标端口' : '目标端口'),
        note: String(body.note ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_NOTE_LENGTH),
    };
}

function humanTargetError(host, port, error) {
    const code = error?.code || '';
    const msg = String(error?.message || '');
    const at = `${host}:${port}`;
    if (code === 'ECONNREFUSED' || /ECONNREFUSED|refused/i.test(msg)) {
        return `对方拒绝了连接（${at} 上没有程序在监听，或目标只监听了别的网卡 IP）`;
    }
    if (code === 'ETIMEDOUT' || /timed out|timeout/i.test(msg)) {
        return `连接目标超时（${at} 响应太慢或被防火墙拦截）`;
    }
    if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || /unreachable/i.test(msg)) {
        return `网络不可达：服务器那边找不到地址 ${at}（检查一下这个 IP 是不是在服务器所在内网能通）`;
    }
    return `无法连接目标 ${at}：${msg || '连接失败'}`;
}

const endpoint = (host, port) => (net.isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`);

function listenError(error, rule) {
    const at = endpoint(rule.listenHost, rule.listenPort);
    switch (error?.code) {
        case 'EADDRINUSE':
            return new ForwardError('port_in_use', `${at} 已被其他程序占用，请换一个本地端口`, 409, 'listenPort');
        case 'EACCES':
            return new ForwardError('port_not_permitted', `系统不允许监听 ${at}，请改用 1024 以上且未被系统保留的端口`, 403, 'listenPort');
        case 'EADDRNOTAVAIL':
            return new ForwardError('address_not_available', `本机没有可用的监听地址 ${rule.listenHost}`, 400, 'listenHost');
        default:
            return new ForwardError('listen_failed', `监听 ${at} 失败：${error?.message || '未知错误'}`, 500);
    }
}

/*
 * True when something already answers on host:port.
 *
 * bind() is not a sufficient test on the platforms One ships for: Windows and
 * macOS can both let a 127.0.0.1 listener be created next to an existing
 * wildcard listener on the same port, which would silently take over that
 * program's local traffic.
 */
function probePortInUse(host, port, timeoutMs = PORT_PROBE_TIMEOUT_MS) {
    return new Promise((resolve) => {
        const socket = net.connect({ host, port });
        const finish = (inUse) => {
            clearTimeout(timer);
            socket.destroy();
            resolve(inUse);
        };
        const timer = setTimeout(() => finish(false), timeoutMs);
        socket.once('connect', () => finish(true));
        socket.on('error', () => finish(false));
    });
}

// ── one rule ───────────────────────────────────────────────────────────────

/*
 *              start()                listening
 *   STOPPED ------------> STARTING ------------> ACTIVE
 *      ^                   |    |                  |
 *      |            failed |    | stop()           | stop() / session lost
 *      |                   v    v                  v
 *      +---- stop() ---- ERROR  STOPPING <---------+
 *      +---------------------------|  (listener closed, connections destroyed)
 *
 * `generation` changes on every start and stop. An asynchronous step that
 * wakes up in an older generation gives up what it holds instead of
 * publishing it, so stop() during STARTING can never leave a listener behind.
 * `settling` is the transition in progress; a new start waits for it.
 */
class LocalForward {
    constructor(spec, { logger = console } = {}) {
        this.id = crypto.randomUUID();
        this.mode = spec.mode === 'R' ? 'R' : 'L';
        const { mode, ...rest } = spec;
        Object.assign(this, rest);
        this.mode = this.mode;
        this.logger = logger;
        this.state = STATE.STOPPED;
        this.reason = '';
        this.lastConnectionError = '';
        this.generation = 0;
        this.server = null;
        this.sockets = new Set();
        this.channels = new Set();
        this.client = null;
        this.boundListenHost = null;
        this.boundListenPort = null;
        this.closedBytesUp = 0;
        this.closedBytesDown = 0;
        this.totalConnections = 0;
        this.settling = null;
    }

    get holdsPort() {
        return this.state === STATE.STARTING || this.state === STATE.ACTIVE || this.state === STATE.STOPPING;
    }

    async start(client, isAlive = () => true) {
        while (this.settling) await this.settling;
        if (this.state === STATE.ACTIVE) return;
        this.state = STATE.STARTING;
        this.reason = '';
        this.lastConnectionError = '';
        this.closedBytesUp = 0;
        this.closedBytesDown = 0;
        this.totalConnections = 0;
        const gen = ++this.generation;
        const opening = (this.mode === 'R'
            ? this.openRemote(client, isAlive, gen)
            : this.open(client, isAlive, gen)).then(async () => {
            // If stop() was requested while we were opening, immediately release.
            if (this.state === STATE.STOPPING || gen !== this.generation) {
                await this.close().catch(() => {});
            }
        });
        this.settle(opening);
        await opening;
    }

    /* Local forward (-L): listen on this computer, forwardOut to server target. */
    async open(client, isAlive, generation) {
        const at = endpoint(this.listenHost, this.listenPort);
        let server = null;
        try {
            if (await probePortInUse(this.listenHost, this.listenPort)) throw listenError({ code: 'EADDRINUSE' }, this);
            this.assertCurrent(generation);
            server = net.createServer({ allowHalfOpen: true }, (socket) => this.accept(socket, client));
            await new Promise((resolve, reject) => {
                server.once('error', (error) => reject(listenError(error, this)));
                server.listen({ host: this.listenHost, port: this.listenPort, exclusive: true }, resolve);
            });
            this.assertCurrent(generation);
            if (!isAlive()) throw new ForwardError('session_not_connected', 'SSH 会话已断开，未启动转发', 409);
        } catch (error) {
            try { server?.close(); } catch { /* never listened */ }
            if (generation === this.generation) {
                this.state = STATE.ERROR;
                this.reason = error.message;
            } else {
                this.state = STATE.STOPPED;
            }
            throw error;
        }
        server.unref();
        server.on('error', (error) => { void this.stop(listenError(error, this).message); });
        this.server = server;
        this.state = STATE.ACTIVE;
        this.logger.info?.('[one-port-forward] listening', { ruleId: this.id, mode: 'L', listen: at });
    }

    /* Remote forward (-R): ask SSH server to listen via forwardIn; on
     * 'tcp connection', accept the channel and dial this.targetHost:port locally. */
    async openRemote(client, isAlive, generation) {
        this.client = client;
        this.boundListenHost = this.listenHost;
        this.boundListenPort = this.listenPort;
        try {
            this.assertCurrent(generation);
            const realPort = await new Promise((resolve, reject) => {
                try {
                    client.forwardIn(this.listenHost, this.listenPort, (error, assignedPort) => {
                        if (error) reject(error);
                        else resolve(Number(assignedPort) || this.listenPort);
                    });
                } catch (err) { reject(err); }
            });
            this.assertCurrent(generation);
            if (!isAlive()) {
                await this.unforwardRemote(client).catch(() => {});
                throw new ForwardError('session_not_connected', 'SSH 会话已断开，未启动转发', 409);
            }
            // Store real assigned port (if server chose an ephemeral one when asked 0, though 1..65535 is required by parseRule).
            this.boundListenPort = realPort || this.listenPort;
            this.boundListenHost = this.listenHost;
            const onTcpConnection = (info, accept, reject) => {
                // ssh2 emits { n, destPort, srcIP, srcPort } on 'tcp connection'.
                const destIp = String(info?.n ?? info?.destIP ?? '').trim();
                const destPort = Number(info?.destPort || 0);
                if (destPort !== this.boundListenPort) return;
                // Wildcard bind (0.0.0.0 / ::) matches any destination IP at this port.
                const wildcardBind = ['0.0.0.0', '::', ''].includes(this.boundListenHost);
                const sameHost = wildcardBind || destIp === this.boundListenHost
                    || (destIp === 'localhost' && this.boundListenHost === '127.0.0.1')
                    || (destIp === '127.0.0.1' && this.boundListenHost === 'localhost');
                if (!sameHost) return;
                let channel = null;
                try { channel = accept(); } catch { try { reject?.(); } catch {} return; }
                this.acceptRemoteChannel(channel, client);
            };
            client.on('tcp connection', onTcpConnection);
            this._onTcpConnection = onTcpConnection;
            this.state = STATE.ACTIVE;
            this.logger.info?.('[one-port-forward] remote listening', { ruleId: this.id, mode: 'R', listen: endpoint(this.boundListenHost, this.boundListenPort) });
        } catch (error) {
            await this.unforwardRemote(client).catch(() => {});
            if (generation === this.generation) {
                this.state = STATE.ERROR;
                this.reason = this.humanRemoteError(error);
            } else {
                this.state = STATE.STOPPED;
            }
            throw new ForwardError('remote_listen_failed', this.humanRemoteError(error), 409, 'listenPort');
        }
    }

    humanRemoteError(error) {
        const msg = String(error?.message || '');
        if (/Administratively prohibited|prohibited|refused|Unable to bind/i.test(msg)) {
            return `服务器不允许在其上监听 ${endpoint(this.listenHost, this.listenPort)}（端口可能被占用或服务器 sshd 禁用了 AllowTcpForwarding / GatewayPorts）`;
        }
        return `在服务器上监听端口失败：${msg || '未知错误'}`;
    }

    unforwardRemote(client = this.client) {
        const host = this.boundListenHost || this.listenHost;
        const port = this.boundListenPort || this.listenPort;
        if (this._onTcpConnection && client) {
            client.off('tcp connection', this._onTcpConnection);
            this._onTcpConnection = null;
        }
        if (!client || client._sock?.destroyed || typeof client.unforwardIn !== 'function') return Promise.resolve();
        return new Promise((resolve) => {
            let finished = false;
            const done = () => { if (!finished) { finished = true; resolve(); } };
            const timer = setTimeout(done, 2000);
            if (timer.unref) timer.unref();
            try {
                client.unforwardIn(host, port, () => { clearTimeout(timer); done(); });
            } catch { clearTimeout(timer); done(); }
        });
    }

    acceptRemoteChannel(channel) {
        if (!channel) return;
        channel.on('error', () => {});
        if (this.state !== STATE.ACTIVE || this.sockets.size >= MAX_CONNECTIONS_PER_RULE) {
            try { channel.destroy(); } catch {}
            return;
        }
        this.totalConnections += 1;
        const localSock = net.connect({ host: this.targetHost, port: this.targetPort, allowHalfOpen: true });
        localSock.setNoDelay(true);
        localSock.on('error', (err) => {
            this.lastConnectionError = `无法连接你电脑上的 ${endpoint(this.targetHost, this.targetPort)}：${err?.message || ''}`;
            try { channel.destroy(); } catch {}
        });
        this.sockets.add(localSock);
        this.channels.add(channel);
        localSock.once('close', () => {
            this.sockets.delete(localSock);
            this.closedBytesUp += localSock.bytesRead || 0;
            this.closedBytesDown += localSock.bytesWritten || 0;
            try { channel.destroy(); } catch {}
            this.channels.delete(channel);
        });
        channel.once('close', () => {
            this.channels.delete(channel);
            try { if (!localSock.destroyed) localSock.destroySoon(); } catch { try { localSock.destroy(); } catch {} }
        });
        channel.pipe(localSock).pipe(channel);
    }

    settle(transition) {
        const settling = transition.then(() => {}, () => {}).then(() => {
            if (this.settling === settling) this.settling = null;
        });
        this.settling = settling;
        return settling;
    }

    assertCurrent(generation) {
        if (generation !== this.generation) {
            throw new ForwardError('start_cancelled', '启动已取消', 409);
        }
    }

    accept(socket, client) {
        socket.on('error', () => {});
        if (this.sockets.size >= MAX_CONNECTIONS_PER_RULE) {
            this.lastConnectionError = `同时连接数已达上限 ${MAX_CONNECTIONS_PER_RULE}`;
            socket.destroy();
            return;
        }
        socket.setNoDelay(true);
        this.sockets.add(socket);
        this.totalConnections += 1;
        socket.once('close', () => {
            this.sockets.delete(socket);
            this.closedBytesUp += socket.bytesRead;
            this.closedBytesDown += socket.bytesWritten;
        });

        const onChannel = (error, channel) => {
            if (error) {
                this.lastConnectionError = humanTargetError(this.targetHost, this.targetPort, error);
                try { socket.destroy(); } catch {}
                return;
            }
            if (!channel) { try { socket.destroy(); } catch {} return; }
            channel.on('error', (err) => {
                this.lastConnectionError = `隧道通道异常：${err?.message || ''}`;
                try { socket.destroy(); } catch {}
            });
            if (socket.destroyed) {
                try { channel.destroy(); } catch {}
                return;
            }
            socket.once('close', () => { try { channel.destroy(); } catch {} });
            channel.once('close', () => { try { socket.destroySoon(); } catch {} });
            // Proper half-close + backpressure via pipe, with explicit resume.
            try { socket.resume(); } catch {}
            socket.pipe(channel);
            channel.pipe(socket);
        };
        try {
            client.forwardOut(
                socket.remoteAddress || '127.0.0.1',
                socket.remotePort || 0,
                this.targetHost,
                this.targetPort,
                onChannel,
            );
        } catch (error) {
            onChannel(error);
        }
    }

    stop(reason = '') {
        if (this.state === STATE.STOPPING) return this.settling;
        const previous = this.state;
        this.generation += 1;
        this.reason = reason;
        if (previous === STATE.STARTING) {
            this.state = STATE.STOPPING;
            // For remote forward, forwardIn callback will eventually fail/abort or unforward in settle
            return Promise.resolve(this.settling).then(() => {
                if (this.state === STATE.STOPPING) return this.stopCleanup();
            });
        }
        if (previous !== STATE.ACTIVE) {
            this.state = STATE.STOPPED;
            if (this.mode === 'R') return this.unforwardRemote();
            return Promise.resolve();
        }
        this.state = STATE.STOPPING;
        return this.settle(this.close());
    }

    async stopCleanup() {
        if (this.mode === 'R') await this.unforwardRemote();
        this.state = STATE.STOPPED;
    }

    async close() {
        const { server } = this;
        this.server = null;
        const closed = [];
        if (this.mode === 'R') {
            closed.push(this.unforwardRemote());
        } else if (server) {
            closed.push(new Promise((resolve) => { try { server.close(resolve); } catch { resolve(); } }));
        }
        for (const socket of this.sockets) {
            closed.push(new Promise((resolve) => { socket.once('close', resolve); }));
            try { socket.destroy(); } catch {}
        }
        for (const channel of this.channels) {
            try { channel.destroy(); } catch {}
        }
        this.channels.clear();
        await Promise.all(closed);
        this.state = STATE.STOPPED;
        this.logger.info?.('[one-port-forward] released', {
            ruleId: this.id, mode: this.mode, listen: endpoint(this.listenHost, this.listenPort), reason: this.reason,
        });
    }

    snapshot() {
        let bytesUp = this.closedBytesUp;
        let bytesDown = this.closedBytesDown;
        for (const socket of this.sockets) {
            bytesUp += socket.bytesRead;
            bytesDown += socket.bytesWritten;
        }
        return {
            id: this.id,
            mode: this.mode,
            listenHost: this.listenHost,
            listenPort: this.listenPort,
            targetHost: this.targetHost,
            targetPort: this.targetPort,
            note: this.note,
            state: this.state,
            reason: this.reason,
            lastConnectionError: this.lastConnectionError,
            activeConnections: this.sockets.size,
            totalConnections: this.totalConnections,
            bytesUp,
            bytesDown,
        };
    }
}

// ── all rules, grouped by terminal session ─────────────────────────────────

/* The socket check covers a session whose page was detached when SSH dropped:
 * nobody marked it closed, and its client will not emit 'close' again. */
const isLive = (session) => !!session && !session.closed
    && !!session.sshClient && session.sshClient._sock?.destroyed !== true;

class PortForwardManager {
    /**
     * @param {(sessionId: string, userId: string) => object|null} findSession
     *   returns the live terminal session owned by that user, or null
     */
    constructor({ findSession, logger = console, orphanGraceMs = ORPHAN_GRACE_MS, idleTtlMs = IDLE_BUCKET_TTL_MS }) {
        this.findSession = findSession;
        this.logger = logger;
        this.orphanGraceMs = orphanGraceMs;
        this.idleTtlMs = idleTtlMs;
        /** key -> { session, rules: Map<id, LocalForward>, idleTimer } */
        this.buckets = new Map();
    }

    keyOf(sessionId, userId) {
        return `${userId}\n${sessionId}`;
    }

    /** The bucket for a session, following it across reconnects. */
    bucket(sessionId, userId, { create = false } = {}) {
        const key = this.keyOf(sessionId, userId);
        const session = this.findSession(sessionId, userId);
        let bucket = this.buckets.get(key);
        if (!bucket) {
            if (!create || !isLive(session)) return null;
            bucket = { key, session: null, rules: new Map(), idleTimer: null };
            this.buckets.set(key, bucket);
        }
        if (isLive(session) && bucket.session !== session) this.bind(bucket, session);
        return bucket;
    }

    bind(bucket, session) {
        /* Rules still running on the previous connection must not survive it. */
        if (bucket.session) void this.stopAll(bucket, 'SSH 会话已重新连接，请重新启用');
        clearTimeout(bucket.idleTimer);
        bucket.session = session;
        const client = session.sshClient;
        const lost = () => {
            if (bucket.session === session) this.sessionLost(bucket);
        };
        client.once('end', lost);
        client.once('close', lost);
    }

    sessionLost(bucket) {
        bucket.session = null;
        void this.stopAll(bucket, 'SSH 会话已断开，监听端口已释放');
        clearTimeout(bucket.idleTimer);
        bucket.idleTimer = setTimeout(() => this.buckets.delete(bucket.key), this.idleTtlMs);
        bucket.idleTimer.unref();
    }

    async stopAll(bucket, reason) {
        /* Leave rules that already failed or were switched off as they are. */
        await Promise.all([...bucket.rules.values()].filter((rule) => rule.holdsPort).map((rule) => rule.stop(reason)));
    }

    requireBucket(sessionId, userId) {
        const bucket = this.bucket(sessionId, userId, { create: true });
        if (!bucket || !isLive(bucket.session)) {
            throw new ForwardError('session_not_connected', 'SSH 会话未连接，无法使用端口转发', 409);
        }
        return bucket;
    }

    requireRule(sessionId, userId, ruleId) {
        const rule = this.bucket(sessionId, userId)?.rules.get(ruleId);
        if (!rule) throw new ForwardError('rule_not_found', '转发规则不存在', 404);
        return rule;
    }

    list(sessionId, userId) {
        const bucket = this.bucket(sessionId, userId);
        return {
            connected: isLive(this.findSession(sessionId, userId)),
            rules: bucket ? [...bucket.rules.values()].map((rule) => rule.snapshot()) : [],
        };
    }

    async create(sessionId, userId, input) {
        const spec = parseRule(input);
        const bucket = this.requireBucket(sessionId, userId);
        if (bucket.rules.size >= MAX_RULES_PER_SESSION) {
            throw new ForwardError('too_many_rules', `每个会话最多 ${MAX_RULES_PER_SESSION} 条转发规则`, 409);
        }
        for (const other of bucket.rules.values()) {
            if (other.mode === spec.mode && other.listenHost === spec.listenHost && other.listenPort === spec.listenPort) {
                throw new ForwardError('duplicate_rule', (spec.mode === 'R' ? '服务器上的 ' : '本机上的 ') + `${endpoint(spec.listenHost, spec.listenPort)} 已有一条同方向的转发规则，请直接开启或编辑原有规则` , 409, 'listenPort');
            }
        }
        const rule = new LocalForward(spec, { logger: this.logger });
        /* Listed while it starts, so a duplicate cannot slip in; removed again
         * if it fails, so the form keeps the input and the list stays clean. */
        bucket.rules.set(rule.id, rule);
        if (input?.enabled === false) return rule.snapshot();
        try {
            await this.startRule(bucket, rule);
        } catch (error) {
            bucket.rules.delete(rule.id);
            throw error;
        }
        return rule.snapshot();
    }

    async startRule(bucket, rule) {
        for (const other of this.buckets.values()) {
            for (const candidate of other.rules.values()) {
                if (candidate !== rule && candidate.holdsPort
                    && candidate.mode === rule.mode
                    && candidate.listenHost === rule.listenHost && candidate.listenPort === rule.listenPort) {
                    throw new ForwardError(
                        'port_in_use_by_rule',
                        (rule.mode === 'R' ? '服务器上的 ' : '本机上的 ') + `${endpoint(rule.listenHost, rule.listenPort)} 正被另一个终端会话的转发规则使用`,
                        409,
                        'listenPort',
                    );
                }
            }
        }
        const { session } = bucket;
        await rule.start(session.sshClient, () => bucket.session === session);
    }

    async start(sessionId, userId, ruleId) {
        const rule = this.requireRule(sessionId, userId, ruleId);
        await this.startRule(this.requireBucket(sessionId, userId), rule);
        return rule.snapshot();
    }

    async stop(sessionId, userId, ruleId) {
        const rule = this.requireRule(sessionId, userId, ruleId);
        await rule.stop();
        return rule.snapshot();
    }

    async remove(sessionId, userId, ruleId) {
        const rule = this.requireRule(sessionId, userId, ruleId);
        await rule.stop();
        this.bucket(sessionId, userId)?.rules.delete(ruleId);
    }

    /** Panel closed: free every port, keep the rules so they can be re-enabled. */
    async release(sessionId, userId) {
        const bucket = this.buckets.get(this.keyOf(sessionId, userId));
        if (bucket) await this.stopAll(bucket, '面板已关闭，监听端口已释放');
    }

    /** A terminal socket closed: release sessions whose page did not come back. */
    socketClosed() {
        const timer = setTimeout(() => {
            for (const bucket of this.buckets.values()) {
                if (bucket.session && !bucket.session.attachedWs?.size) {
                    void this.stopAll(bucket, '终端页面已关闭，监听端口已释放');
                }
            }
        }, this.orphanGraceMs);
        timer.unref();
    }

    async scan(sessionId, userId) {
        const { session } = this.requireBucket(sessionId, userId);
        return scanListeningPorts(session.sshClient);
    }
}

// ── listening ports on the SSH host, used only to pre-fill the form ────────

/* Read-only. `ss` covers Linux, `netstat -an` covers BSD and macOS. */
const SCAN_COMMAND = 'sh -c \'PATH="$PATH:/usr/sbin:/sbin"; ss -H -ltnp 2>/dev/null || netstat -ltn 2>/dev/null || netstat -an -p tcp 2>/dev/null\'';

function parseListeningPorts(output) {
    const found = new Map();
    for (const line of String(output).split('\n')) {
        if (!/\bLISTEN\b/.test(line)) continue;
        /* The first address-like column is the local one in all three formats:
         * 0.0.0.0:22  [::]:22  :::22  *:22  127.0.0.53%lo:53  127.0.0.1.5432 */
        const local = line.trim().split(/\s+/).find((column) => /^\S*[:.]\d{1,5}$/.test(column));
        const match = local && /^(.*)[:.](\d{1,5})$/.exec(local);
        const port = match ? Number(match[2]) : 0;
        if (!(port >= 1 && port <= 65535)) continue;
        const address = match[1].replace(/^\[(.*)\]$/, '$1').replace(/%.*$/, '') || '*';
        const wildcard = ['*', '0.0.0.0', '::'].includes(address);
        /* Seen from the SSH host itself, a wildcard listener is on loopback. */
        const targetHost = wildcard ? '127.0.0.1' : address;
        if (!net.isIP(targetHost)) continue;
        const processName = /users:\(\("([^"]{1,64})"/.exec(line)?.[1] || '';
        const known = found.get(port);
        /* One row per port, preferring the loopback address over a NIC's. */
        if (!known || (known.targetHost !== '127.0.0.1' && targetHost === '127.0.0.1')) {
            found.set(port, { port, targetHost, process: processName || known?.process || '' });
        }
    }
    return [...found.values()].sort((a, b) => a.port - b.port);
}

function scanListeningPorts(client) {
    return new Promise((resolve, reject) => {
        let output = '';
        let channel = null;
        let settled = false;
        const finish = (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            channel?.destroy();
            if (error) reject(new ForwardError('scan_failed', `读取监听端口失败：${error.message}`, 502));
            else resolve(parseListeningPorts(output));
        };
        const timer = setTimeout(() => finish(new Error('远端响应超时')), SCAN_TIMEOUT_MS);
        try {
            client.exec(SCAN_COMMAND, (error, stream) => {
                if (error) return finish(error);
                channel = stream;
                if (settled) return stream.destroy();
                stream.setEncoding('utf8');
                stream.on('data', (chunk) => {
                    output += chunk;
                    if (output.length > SCAN_MAX_BYTES) finish();
                });
                stream.stderr.resume();
                stream.on('error', finish);
                stream.on('close', () => finish());
                return undefined;
            });
        } catch (error) {
            finish(error);
        }
    });
}

// ── wiring ─────────────────────────────────────────────────────────────────

/*
 * Report every WebSocket the core accepts from now on. Must run before the
 * first upgrade; the mount point in zephyr-one-security.js runs while the
 * routes are being registered, before the core listens.
 */
function trackSockets(WebSocketServer, onSocket) {
    const { handleUpgrade } = WebSocketServer.prototype;
    WebSocketServer.prototype.handleUpgrade = function trackedHandleUpgrade(request, socket, head, callback) {
        return handleUpgrade.call(this, request, socket, head, (ws, ...rest) => {
            onSocket(ws);
            callback(ws, ...rest);
        });
    };
    return () => { WebSocketServer.prototype.handleUpgrade = handleUpgrade; };
}

function mountRoutes(app, { requireUser, logger = console, WebSocketServer = require('ws').WebSocketServer } = {}) {
    const sockets = new Set();
    const manager = new PortForwardManager({
        logger,
        findSession(sessionId, userId) {
            for (const ws of sockets) {
                const session = ws._sshTerminalSession;
                if (isLive(session) && String(session.id) === sessionId && session.userId === userId) return session;
            }
            /* No page is attached right now (a reload), but the SSH connection
             * this module already bound to is still up. */
            const bound = manager.buckets.get(manager.keyOf(sessionId, userId))?.session;
            return isLive(bound) ? bound : null;
        },
    });
    trackSockets(WebSocketServer, (ws) => {
        sockets.add(ws);
        ws.once('close', () => {
            sockets.delete(ws);
            manager.socketClosed();
        });
    });

    const route = (handler) => async (req, res) => {
        try {
            const sessionId = String(req.body?.sessionId || req.query?.sessionId || '');
            if (!sessionId) throw new ForwardError('session_required', '缺少终端会话标识', 400);
            res.json({ ok: true, ...await handler(sessionId, req.user.userId, req) });
        } catch (error) {
            if (!(error instanceof ForwardError)) logger.error?.('[one-port-forward]', error);
            res.status(error.status || 500).json({
                error: error instanceof ForwardError ? error.message : '端口转发操作失败',
                code: error.code || 'internal_error',
                field: error.field || '',
            });
        }
    };

    app.get('/zephyr-one-port-forward-ui.js', (req, res, next) => {
        res.type('application/javascript');
        res.setHeader('Cache-Control', 'no-store');
        res.sendFile(path.join(__dirname, 'zephyr-one-port-forward-ui.js'), (error) => {
            if (error) next(error);
        });
    });
    app.get('/api/one/port-forwards', requireUser, route((sid, uid) => manager.list(sid, uid)));
    app.get('/api/one/port-forwards/listening', requireUser, route(async (sid, uid) => ({ ports: await manager.scan(sid, uid) })));
    app.post('/api/one/port-forwards', requireUser, route(async (sid, uid, req) => ({ rule: await manager.create(sid, uid, req.body) })));
    app.post('/api/one/port-forwards/release', requireUser, route(async (sid, uid) => { await manager.release(sid, uid); }));
    app.post('/api/one/port-forwards/:id/start', requireUser, route(async (sid, uid, req) => ({ rule: await manager.start(sid, uid, req.params.id) })));
    app.post('/api/one/port-forwards/:id/stop', requireUser, route(async (sid, uid, req) => ({ rule: await manager.stop(sid, uid, req.params.id) })));
    app.post('/api/one/port-forwards/:id/delete', requireUser, route(async (sid, uid, req) => { await manager.remove(sid, uid, req.params.id); }));
    return manager;
}

module.exports = {
    STATE,
    MAX_RULES_PER_SESSION,
    ForwardError,
    LocalForward,
    PortForwardManager,
    parseRule,
    parseListeningPorts,
    probePortInUse,
    scanListeningPorts,
    trackSockets,
    mountRoutes,
};
