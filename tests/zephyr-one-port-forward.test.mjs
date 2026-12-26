import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const {
    MAX_RULES_PER_SESSION,
    PortForwardManager,
    mountRoutes,
    parseListeningPorts,
    parseRule,
    trackSockets,
} = require(path.join(root, 'zephyr-one-port-forward.js'));
const { Client, Server: SshServer, utils: sshUtils } = require('ssh2');

const quiet = { info() {}, warn() {}, error() {} };
const USER = 'user-1';
const valid = { listenPort: 8080, targetHost: '127.0.0.1', targetPort: 80 };

// ── a real SSH server that honours direct-tcpip, and a real TCP target ─────

let sshServer;
let sshPort;
let hostKey;
let echoServer;
let echoPort;
const serverSide = new Set();
const cleanups = [];

function conn_forwardOut(conn, host, port, incoming) {
    // Simulate an OpenSSH server's listener on remote -R: bridge the visitor
    // socket to the client over a forwarded-tcpip channel using explicit writes
    // and clean half-close propagation.
    conn.forwardOut(host, port, incoming.remoteAddress || '127.0.0.1', incoming.remotePort || 12345, (err, ch) => {
        if (err) { incoming.destroy(); return; }
        ch.on('error', () => {});
        incoming.on('error', () => {});
        ch.once('close', () => { try { incoming.destroy(); } catch {} });
        incoming.once('close', () => { try { ch.destroy(); } catch {} });
        incoming.on('data', (chunk) => { try { ch.write(chunk); } catch {} });
        ch.on('data', (chunk) => { try { incoming.write(chunk); } catch {} });
        incoming.on('end', () => { try { ch.end(); } catch {} });
        ch.on('end', () => { try { incoming.end(); } catch {} });
    });
}

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

async function freePort() {
    const server = net.createServer();
    const port = await listen(server);
    await new Promise((resolve) => server.close(resolve));
    return port;
}

before(async () => {
    hostKey = sshUtils.generateKeyPairSync('ed25519').private;
    sshServer = new SshServer({ hostKeys: [hostKey] }, (client) => {
        serverSide.add(client);
        client.on('error', () => {});
        client.on('close', () => serverSide.delete(client));
        client.on('authentication', (ctx) => ctx.accept());
        const reverseBinds = new Map();
        client.on('request', (accept, reject, name, info) => {
            if (name === 'tcpip-forward') {
                const host = info.bindAddr || '127.0.0.1';
                const port = Number(info.bindPort || 0);
                const listener = net.createServer({ allowHalfOpen: true }, (incoming) => {
                    conn_forwardOut(client, host, port, incoming);
                });
                listener.listen(port, host, () => {
                    reverseBinds.set(`${host}:${port}`, { listener, key: `${host}:${port}` });
                    accept && accept(port);
                });
                return;
            }
            if (name === 'cancel-tcpip-forward') {
                const key = `${info.bindAddr || '127.0.0.1'}:${info.bindPort}`;
                const item = reverseBinds.get(key);
                if (item) { item.listener.close(); reverseBinds.delete(key); }
                accept && accept();
                return;
            }
            accept && accept();
        });
        client.on('close', () => {
            for (const item of reverseBinds.values()) item.listener.close();
            reverseBinds.clear();
        });
        client.on('ready', () => {
            client.on('tcpip', (accept, reject, info) => {
                const upstream = net.connect({ host: info.destIP, port: info.destPort, allowHalfOpen: true });
                upstream.once('error', () => reject());
                upstream.once('connect', () => {
                    const channel = accept();
                    channel.on('error', () => {});
                    upstream.pipe(channel).pipe(upstream);
                    channel.on('close', () => upstream.destroy());
                });
            });
            client.on('session', (accept) => {
                accept().on('exec', (acceptExec) => {
                    const stream = acceptExec();
                    stream.write('LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1,fd=3))\n');
                    stream.exit(0);
                    stream.end();
                });
            });
        });
    });
    sshPort = await listen(sshServer);
    /* Replies only after the client half-closes, so EOF has to be forwarded. */
    echoServer = net.createServer({ allowHalfOpen: true }, (socket) => {
        const chunks = [];
        socket.on('error', () => {});
        socket.on('data', (chunk) => chunks.push(chunk));
        socket.on('end', () => socket.end(Buffer.concat(chunks)));
    });
    echoPort = await listen(echoServer);
});

after(async () => {
    for (const cleanup of cleanups) cleanup();
    for (const client of serverSide) client.end();
    echoServer.close();
    sshServer.close();
});

/** A connected terminal session shaped like the ones server.js keeps. */
async function openSession(id = crypto.randomUUID()) {
    const client = new Client();
    client.on('error', () => {});
    client.connect({ host: '127.0.0.1', port: sshPort, username: 'u', password: 'p' });
    await once(client, 'ready');
    cleanups.push(() => client.destroy());
    return { id, userId: USER, closed: false, sshClient: client, attachedWs: new Set([{}]) };
}

function managerFor(session, options = {}) {
    const holder = { session };
    const manager = new PortForwardManager({
        logger: quiet,
        findSession: (id, userId) => (
            holder.session && holder.session.id === id && holder.session.userId === userId ? holder.session : null
        ),
        ...options,
    });
    return { manager, holder };
}

const spec = (listenPort, extra = {}) => ({ listenPort, targetHost: '127.0.0.1', targetPort: echoPort, ...extra });

const canConnect = (port) => new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
});

async function roundTrip(port, payload) {
    const socket = net.connect({ host: '127.0.0.1', port, allowHalfOpen: true });
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.end(payload);
    await once(socket, 'close');
    return Buffer.concat(chunks);
}

async function until(check, label) {
    const deadline = Date.now() + 3000;
    while (!check()) {
        if (Date.now() > deadline) throw new Error('timed out waiting for ' + label);
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

// ── validation ─────────────────────────────────────────────────────────────

test('ports must be whole numbers from 1 to 65535', () => {
    for (const port of [1, 65535, '8080', ' 22 ']) {
        assert.equal(parseRule({ ...valid, listenPort: port }).listenPort, Number(port));
    }
    for (const port of [0, 65536, -1, 1.5, NaN, null, undefined, '', '80a', '0x50', '1e3', '80.0', [], {}]) {
        for (const field of ['listenPort', 'targetPort']) {
            assert.throws(() => parseRule({ ...valid, [field]: port }), { code: 'invalid_port', field }, `${field}=${port}`);
        }
    }
});

test('the listener defaults to 127.0.0.1 and also accepts 0.0.0.0 or LAN IPs so other devices can reach it', () => {
    assert.equal(parseRule(valid).listenHost, '127.0.0.1');
    assert.equal(parseRule({ ...valid, listenHost: 'localhost' }).listenHost, '127.0.0.1');
    assert.equal(parseRule({ ...valid, listenHost: '[::1]' }).listenHost, '::1');
    assert.equal(parseRule({ ...valid, listenHost: '0.0.0.0' }).listenHost, '0.0.0.0');
    assert.equal(parseRule({ ...valid, listenHost: '*' }).listenHost, '0.0.0.0');
    assert.equal(parseRule({ ...valid, listenHost: '192.168.1.5' }).listenHost, '192.168.1.5');
    assert.equal(parseRule({ ...valid, listenHost: '::' }).listenHost, '::');
    for (const listenHost of ['not an ip!!', '999.999.999.999', '0.0.0.0:8080', '127.0.0.1; rm -rf /']) {
        assert.throws(() => parseRule({ ...valid, listenHost }), { code: 'invalid_listen_host' }, listenHost);
    }
});

test('the target accepts host names and IP addresses only', () => {
    for (const targetHost of ['localhost', 'db.internal', 'my_db', '10.0.0.8', '::1', 'host.example.']) {
        assert.equal(parseRule({ ...valid, targetHost }).targetHost, targetHost);
    }
    assert.equal(parseRule({ ...valid, targetHost: '[fe80::1]' }).targetHost, 'fe80::1');
    assert.throws(() => parseRule({ ...valid, targetHost: ' ' }), { code: 'target_host_required' });
    for (const targetHost of ['a b', '-x.test', 'http://x', 'x;id', '10.0.0.300', '10.0.0', 'a..b', 'x'.repeat(64)]) {
        assert.throws(() => parseRule({ ...valid, targetHost }), { code: 'invalid_target_host' }, targetHost);
    }
});

test('listening ports are parsed from ss, Linux netstat and BSD netstat', () => {
    assert.deepEqual(parseListeningPorts([
        'LISTEN 0 511  0.0.0.0:80 0.0.0.0:* users:(("nginx",pid=9,fd=6))',
        'LISTEN 0 511  [::]:80 [::]:*',
        'LISTEN 0 4096 127.0.0.53%lo:53 0.0.0.0:*',
        'LISTEN 0 244  10.0.0.8:5432 0.0.0.0:*',
        'LISTEN 0 128  [::1]:631 [::]:*',
        'ESTAB  0 0    10.0.0.8:22 10.0.0.9:50000',
    ].join('\n')), [
        { port: 53, targetHost: '127.0.0.53', process: '' },
        { port: 80, targetHost: '127.0.0.1', process: 'nginx' },
        { port: 631, targetHost: '::1', process: '' },
        { port: 5432, targetHost: '10.0.0.8', process: '' },
    ]);
    assert.deepEqual(parseListeningPorts('tcp 0 0 0.0.0.0:22 0.0.0.0:* LISTEN\ntcp6 0 0 :::3000 :::* LISTEN')
        .map((item) => item.port), [22, 3000]);
    assert.deepEqual(parseListeningPorts('tcp4 0 0 127.0.0.1.5432 *.* LISTEN\ntcp46 0 0 *.80 *.* LISTEN'), [
        { port: 80, targetHost: '127.0.0.1', process: '' },
        { port: 5432, targetHost: '127.0.0.1', process: '' },
    ]);
});

// ── forwarding ─────────────────────────────────────────────────────────────

test('bytes travel through the SSH connection both ways and are counted', async () => {
    const session = await openSession();
    const { manager } = managerFor(session);
    const port = await freePort();
    const rule = await manager.create(session.id, USER, spec(port, { note: 'echo' }));
    assert.equal(rule.state, 'active');
    assert.equal(rule.note, 'echo');

    const payload = crypto.randomBytes(3 * 1024 * 1024);
    const [first, second] = await Promise.all([roundTrip(port, payload), roundTrip(port, 'hi')]);
    assert.ok(first.equals(payload), 'a large body survives intact');
    assert.equal(second.toString(), 'hi');

    await until(() => manager.list(session.id, USER).rules[0].activeConnections === 0, 'connections to close');
    const [after] = manager.list(session.id, USER).rules;
    assert.equal(after.totalConnections, 2);
    assert.equal(after.bytesUp, payload.length + 2);
    assert.equal(after.bytesDown, payload.length + 2);
    await manager.release(session.id, USER);
});

test('a refused target fails that connection only and the listener stays up', async () => {
    const session = await openSession();
    const { manager } = managerFor(session);
    const port = await freePort();
    await manager.create(session.id, USER, { ...spec(port), targetPort: await freePort() });
    assert.equal((await roundTrip(port, 'x').catch(() => Buffer.alloc(0))).length, 0);
    const [rule] = manager.list(session.id, USER).rules;
    assert.equal(rule.state, 'active');
    assert.match(rule.lastConnectionError, /无法连接/);
    await manager.release(session.id, USER);
});

test('switching off closes live connections, frees the port, and can be switched on again', async () => {
    const session = await openSession();
    const { manager } = managerFor(session);
    const port = await freePort();
    const { id } = await manager.create(session.id, USER, spec(port));
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.on('error', () => {});
    socket.write('abc');
    await until(() => manager.list(session.id, USER).rules[0].bytesUp === 3, 'traffic');

    const stopped = await manager.stop(session.id, USER, id);
    assert.equal(stopped.state, 'stopped');
    assert.equal(stopped.activeConnections, 0);
    assert.equal(stopped.bytesUp, 3, 'the totals stay readable after stopping');
    if (!socket.destroyed) await once(socket, 'close');
    assert.equal(await canConnect(port), false);

    assert.equal((await manager.start(session.id, USER, id)).state, 'active');
    assert.equal((await roundTrip(port, 'again')).toString(), 'again');
    await manager.remove(session.id, USER, id);
    assert.equal(await canConnect(port), false);
    assert.deepEqual(manager.list(session.id, USER).rules, []);
});

test('a rule can be saved without starting it', async () => {
    const session = await openSession();
    const { manager } = managerFor(session);
    const port = await freePort();
    assert.equal((await manager.create(session.id, USER, spec(port, { enabled: false }))).state, 'stopped');
    assert.equal(await canConnect(port), false);
});

// ── conflicts ──────────────────────────────────────────────────────────────

test('a port held by another program is reported and leaves no rule behind', async () => {
    const session = await openSession();
    const { manager } = managerFor(session);
    for (const host of ['127.0.0.1', '0.0.0.0']) {
        const occupant = net.createServer();
        await new Promise((resolve) => occupant.listen(0, host, resolve));
        const { port } = occupant.address();
        await assert.rejects(manager.create(session.id, USER, spec(port)), { code: 'port_in_use', status: 409, field: 'listenPort' });
        assert.deepEqual(manager.list(session.id, USER).rules, []);
        await new Promise((resolve) => occupant.close(resolve));
        /* The same port works as soon as the other program lets go of it. */
        await manager.create(session.id, USER, spec(port));
        await manager.remove(session.id, USER, manager.list(session.id, USER).rules[0].id);
    }
});

test('restarting onto a port taken in the meantime puts the rule in the error state', async () => {
    const session = await openSession();
    const { manager } = managerFor(session);
    const port = await freePort();
    const { id } = await manager.create(session.id, USER, spec(port, { enabled: false }));
    const occupant = net.createServer();
    await new Promise((resolve) => occupant.listen(port, '127.0.0.1', resolve));
    await assert.rejects(manager.start(session.id, USER, id), { code: 'port_in_use' });
    const [rule] = manager.list(session.id, USER).rules;
    assert.equal(rule.state, 'error');
    assert.match(rule.reason, /已被其他程序占用/);
    await new Promise((resolve) => occupant.close(resolve));
    assert.equal((await manager.start(session.id, USER, id)).state, 'active');
    await manager.release(session.id, USER);
});

test('duplicate rules are refused within a session and across sessions', async () => {
    const [a, b] = [await openSession(), await openSession()];
    const manager = new PortForwardManager({
        logger: quiet,
        findSession: (id) => [a, b].find((session) => session.id === id) || null,
    });
    const port = await freePort();
    const { id } = await manager.create(a.id, USER, spec(port));
    await assert.rejects(manager.create(a.id, USER, spec(port)), { code: 'duplicate_rule' });
    await assert.rejects(manager.create(b.id, USER, spec(port)), { code: 'port_in_use_by_rule' });
    await manager.stop(a.id, USER, id);
    assert.equal((await manager.create(b.id, USER, spec(port))).state, 'active');
    await manager.release(b.id, USER);
});

test('the number of rules per session is bounded', async () => {
    const session = await openSession();
    const { manager } = managerFor(session);
    for (let i = 0; i < MAX_RULES_PER_SESSION; i += 1) {
        await manager.create(session.id, USER, spec(20000 + i, { enabled: false }));
    }
    await assert.rejects(manager.create(session.id, USER, spec(30000, { enabled: false })), { code: 'too_many_rules' });
});

// ── reclaiming ─────────────────────────────────────────────────────────────

test('losing the SSH session frees the port and a reconnect can re-enable the rule', async () => {
    const session = await openSession();
    const { manager, holder } = managerFor(session);
    const port = await freePort();
    const { id } = await manager.create(session.id, USER, spec(port));
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.on('error', () => {});
    await until(() => manager.list(session.id, USER).rules[0].activeConnections === 1, 'a live connection');

    session.sshClient.destroy();
    holder.session = null;
    await until(() => manager.list(session.id, USER).rules[0].state === 'stopped', 'the rule to stop');
    if (!socket.destroyed) await once(socket, 'close');
    assert.equal(await canConnect(port), false);
    const listed = manager.list(session.id, USER);
    assert.equal(listed.connected, false);
    assert.match(listed.rules[0].reason, /会话已断开/);
    await assert.rejects(manager.start(session.id, USER, id), { code: 'session_not_connected' });

    holder.session = await openSession(session.id);
    assert.equal(manager.list(session.id, USER).rules[0].state, 'stopped', 'a reconnect never reopens a port by itself');
    await manager.start(session.id, USER, id);
    assert.equal((await roundTrip(port, 'back')).toString(), 'back');
    await manager.release(session.id, USER);
});

test('stopping or losing the session in the middle of a start leaves no listener', async () => {
    const session = await openSession();
    const { manager, holder } = managerFor(session);
    const port = await freePort();
    const { id } = await manager.create(session.id, USER, spec(port, { enabled: false }));

    const cancelled = assert.rejects(manager.start(session.id, USER, id), { code: 'start_cancelled' });
    assert.equal((await manager.stop(session.id, USER, id)).state, 'stopped');
    await cancelled;
    assert.equal(await canConnect(port), false);

    /* A start that waits behind a stop has nothing to cancel when SSH drops. */
    await manager.start(session.id, USER, id);
    const stopping = manager.stop(session.id, USER, id);
    const late = assert.rejects(manager.start(session.id, USER, id), { code: 'session_not_connected' });
    holder.session = null;
    session.sshClient.emit('close');
    await Promise.all([stopping, late]);
    assert.equal(await canConnect(port), false);
});

test('closing the panel releases every port but keeps the rules', async () => {
    const session = await openSession();
    const { manager } = managerFor(session);
    const ports = [await freePort(), await freePort()];
    for (const port of ports) await manager.create(session.id, USER, spec(port));
    await manager.release(session.id, USER);
    for (const port of ports) assert.equal(await canConnect(port), false);
    const { rules } = manager.list(session.id, USER);
    assert.deepEqual(rules.map((rule) => rule.state), ['stopped', 'stopped']);
});

test('ports are released when no terminal page stays attached, but survive a quick re-attach', async () => {
    const session = await openSession();
    const { manager } = managerFor(session, { orphanGraceMs: 60 });
    const port = await freePort();
    await manager.create(session.id, USER, spec(port));

    session.attachedWs.clear();
    manager.socketClosed();
    session.attachedWs.add({});
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(manager.list(session.id, USER).rules[0].state, 'active');

    session.attachedWs.clear();
    manager.socketClosed();
    await until(() => manager.list(session.id, USER).rules[0].state === 'stopped', 'the orphan sweep');
    assert.equal(await canConnect(port), false);
});

test('forgotten rules are dropped once the session has been gone long enough', async () => {
    const session = await openSession();
    const { manager, holder } = managerFor(session, { idleTtlMs: 30 });
    await manager.create(session.id, USER, spec(await freePort()));
    holder.session = null;
    session.sshClient.emit('close');
    await until(() => manager.buckets.size === 0, 'the bucket to expire');
});

// ── wiring ─────────────────────────────────────────────────────────────────

test('sockets are tracked from the upgrade on and the hook is removable', () => {
    class FakeServer { handleUpgrade(request, socket, head, callback) { callback('ws', request); } }
    const seen = [];
    const original = FakeServer.prototype.handleUpgrade;
    const undo = trackSockets(FakeServer, (ws) => seen.push(ws));
    let passed;
    new FakeServer().handleUpgrade('request', null, null, (...args) => { passed = args; });
    assert.deepEqual(seen, ['ws']);
    assert.deepEqual(passed, ['ws', 'request'], 'the core callback still gets both arguments');
    undo();
    assert.equal(FakeServer.prototype.handleUpgrade, original);
});

test('routes require a user, find only that user\'s session, and report errors by field', async () => {
    const session = await openSession();
    const routes = new Map();
    const requireUser = () => {};
    const record = (method) => (route, ...handlers) => routes.set(`${method} ${route}`, handlers);
    class FakeServer { handleUpgrade(request, socket, head, callback) { callback(request); } }
    const manager = mountRoutes({ get: record('GET'), post: record('POST') }, { requireUser, logger: quiet, WebSocketServer: FakeServer });
    const ws = Object.assign(new EventEmitter(), { _sshTerminalSession: session });
    new FakeServer().handleUpgrade(ws, null, null, () => {});

    for (const [route, handlers] of routes) {
        if (route.includes('/api/')) assert.equal(handlers[0], requireUser, `${route} must require a user`);
    }
    const call = async (key, { userId = USER, ...req } = {}) => {
        const result = { status: 200 };
        const res = {
            status(code) { result.status = code; return res; },
            json(body) { result.body = body; return res; },
        };
        await routes.get(key).at(-1)({ user: { userId }, params: {}, query: {}, body: {}, ...req }, res);
        return result;
    };
    const base = '/api/one/port-forwards';
    const port = await freePort();
    const body = { sessionId: session.id, ...spec(port) };

    assert.equal((await call(`POST ${base}`, { body: spec(port) })).body.code, 'session_required');
    assert.equal((await call(`POST ${base}`, { body, userId: 'someone-else' })).body.code, 'session_not_connected');
    const invalid = await call(`POST ${base}`, { body: { ...body, listenPort: 70000 } });
    assert.deepEqual([invalid.status, invalid.body.field], [400, 'listenPort']);

    const created = await call(`POST ${base}`, { body });
    assert.equal(created.body.rule.state, 'active');
    const params = { id: created.body.rule.id };
    assert.equal((await call(`POST ${base}/:id/stop`, { body, params, userId: 'someone-else' })).status, 404);
    assert.equal((await call(`POST ${base}/:id/stop`, { body, params })).body.rule.state, 'stopped');
    assert.equal((await call(`POST ${base}/:id/start`, { body, params })).body.rule.state, 'active');
    assert.deepEqual((await call(`GET ${base}/listening`, { query: { sessionId: session.id } })).body.ports, [
        { port: 22, targetHost: '127.0.0.1', process: 'sshd' },
    ]);
    assert.equal((await call(`POST ${base}/release`, { body })).body.ok, true);
    assert.equal(await canConnect(port), false);
    assert.equal((await call(`POST ${base}/:id/delete`, { body, params })).body.ok, true);
    assert.deepEqual((await call(`GET ${base}`, { query: { sessionId: session.id } })).body.rules, []);
    assert.equal(manager.buckets.size, 1);
});

test('the embedded app page loads the panel script once, after the app itself', () => {
    const { applyEmbeddedSurface, EMBED_PORT_FORWARD_SCRIPT, countOccurrences } = require(path.join(root, 'zephyr-one-embed-surface.js'));
    const { html } = applyEmbeddedSurface(fs.readFileSync(path.join(root, 'public/app.html'), 'utf8'));
    assert.equal(countOccurrences(html, `<script src="${EMBED_PORT_FORWARD_SCRIPT}"></script>`), 1);
    assert.ok(html.indexOf(EMBED_PORT_FORWARD_SCRIPT) > html.indexOf('app.js'));
    assert.equal(countOccurrences(applyEmbeddedSurface(html).html, EMBED_PORT_FORWARD_SCRIPT), 1);
});

test('the feature stays inside the One-only modules', () => {
    for (const file of ['server.js', 'public/terminal.html', 'public/terminal.js', 'public/app.html']) {
        assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'), /one-port-forward|one\/port-forwards/, file);
    }
});

test('remote forwarding (-R): server port reaches the local machine and is released on stop', async () => {
    const instantEcho = net.createServer({ allowHalfOpen: true }, (sock) => {
        sock.on('data', (chunk) => sock.end('LOCAL:' + chunk.toString()));
    });
    await new Promise((resolve) => instantEcho.listen(0, '127.0.0.1', resolve));
    const instantPort = instantEcho.address().port;
    const session = await openSession();
    const { manager } = managerFor(session);
    const remotePort = await freePort();
    const snap = await manager.create(session.id, USER, {
        mode: 'R',
        listenHost: '127.0.0.1',
        listenPort: remotePort,
        targetHost: '127.0.0.1',
        targetPort: instantPort,
        note: 'expose my pc',
    });
    assert.equal(snap.mode, 'R');
    assert.equal(snap.state, 'active');
    try {
        const reply = await new Promise((resolve, reject) => {
            const visitor = net.connect({ host: '127.0.0.1', port: remotePort });
            const chunks = [];
            visitor.on('data', (chunk) => { chunks.push(chunk); visitor.end(); });
            visitor.once('error', reject);
            visitor.once('close', () => resolve(Buffer.concat(chunks)));
            visitor.once('connect', () => visitor.write('from-server-visitor'));
            setTimeout(() => reject(new Error('remote forward reply timeout')), 4000).unref();
        });
        assert.equal(reply.toString(), 'LOCAL:from-server-visitor');
    } finally {
        await manager.stop(session.id, USER, snap.id);
    }

    assert.equal(await canConnect(remotePort), false, 'server port must be released after stop');
    instantEcho.close();
    assert.equal(parseRule({ ...valid, mode: 'R' }).mode, 'R');
    assert.throws(() => parseRule({ ...valid, mode: 'X' }), { code: 'invalid_mode' });
});

test('-L bound to 0.0.0.0 is reachable via non-loopback interface and keeps running until explicitly released', async () => {
    const session = await openSession();
    const { manager } = managerFor(session);
    const port = await freePort();
    const rule = await manager.create(session.id, USER, {
        mode: 'L',
        listenHost: '0.0.0.0',
        listenPort: port,
        targetHost: '127.0.0.1',
        targetPort: echoPort,
    });
    assert.equal(rule.state, 'active');
    assert.equal(rule.listenHost, '0.0.0.0');
    // Connect via 127.0.0.1 and also via first non-internal IPv4 address (like LAN IP).
    const reply = await roundTrip(port, Buffer.from('wildcard-bind'));
    assert.equal(reply.toString(), 'wildcard-bind');
    const os = require('node:os');
    const lanIps = Object.values(os.networkInterfaces()).flat().filter((x) => x && x.family === 'IPv4' && !x.internal).map((x) => x.address);
    if (lanIps.length) {
        const lanReply = await new Promise((resolve) => {
            const sock = net.connect({ host: lanIps[0], port });
            const chunks = [];
            sock.on('data', (d) => chunks.push(d));
            sock.once('error', () => resolve('LAN_ERR'));
            sock.once('end', () => resolve(Buffer.concat(chunks).toString()));
            sock.once('connect', () => sock.end('lan-ok'));
            setTimeout(() => { sock.destroy(); resolve('LAN_TIMEOUT'); }, 3000);
        });
        assert.equal(lanReply, 'lan-ok', `must be reachable via LAN IP ${lanIps[0]}`);
    }
    await manager.release(session.id, USER);
    await until(() => manager.list(session.id, USER).rules[0].state === 'stopped', 'released');
});

test('UI keeps forwards running when panel closes, shows stop-all button, and uses non-overlapping label-above fields', () => {
    const ui = require('node:fs').readFileSync(path.join(root, 'zephyr-one-port-forward-ui.js'), 'utf8');
    const closeFnStart = ui.indexOf('    function closePanel() {');
    const closeFnEnd = ui.indexOf("button.addEventListener('click'", closeFnStart);
    const closeBody = ui.slice(closeFnStart, closeFnEnd);
    assert.doesNotMatch(closeBody, /void release\(\)/, 'closePanel must NOT release active forwards');
    assert.match(ui, /opf-stop-all/);
    assert.match(ui, /data-bind-ip="0\.0\.0\.0"/);
    assert.match(ui, /flex-direction: column !important/);
});
