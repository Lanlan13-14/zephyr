/*
 * zephyr-one-port-forward-ui.js - the 「端口转发」 panel of Zephyr One's SSH
 * terminal. The behaviour behind it is zephyr-one-port-forward.js.
 *
 * One file, two roles. app.html loads it through applyEmbeddedSurface(); there
 * it only copies itself into SSH terminal frames as they load, because
 * terminal.html is shared with the hosted product and must not reference a
 * desktop-only script. Inside such a frame it adds the toolbar button, the
 * panel, and the listening-port list in the monitor panel.
 *
 * Closing the panel releases every port. The panel is what tells the user that
 * something on their machine is listening, so nothing listens without it.
 */
(function () {
    'use strict';

    const SCRIPT = '/zephyr-one-port-forward-ui.js';
    const API = '/api/one/port-forwards';

    if (location.pathname !== '/terminal.html') {
        const inject = (frame) => {
            try {
                const url = new URL(frame.contentWindow.location.href);
                const doc = frame.contentDocument;
                /* lite=1 is the toolbar-less preview of a session. */
                if (url.pathname !== '/terminal.html' || url.searchParams.get('lite') === '1') return;
                if (doc.querySelector(`script[src="${SCRIPT}"]`)) return;
                const script = doc.createElement('script');
                script.src = SCRIPT;
                doc.body.appendChild(script);
            } catch { /* a cross-origin frame is not a terminal */ }
        };
        /* 'load' does not bubble but is seen in the capture phase, so this also
         * covers frames created later and frames that reload. */
        document.addEventListener('load', (event) => {
            if (event.target instanceof HTMLIFrameElement) inject(event.target);
        }, true);
        document.querySelectorAll('iframe').forEach(inject);
        return;
    }

    const sessionId = new URLSearchParams(location.search).get('tabId') || '';
    const page = document.querySelector('.terminal-page');
    const toolbar = document.getElementById('topbarActions');
    if (!sessionId || !page || !toolbar || document.getElementById('portForwardPanel')) return;

    /* The shared catalogue in public/ does not know these desktop-only texts. */
    const ENGLISH = {
        端口转发: 'Port Forwarding', 本地: 'Local', 目标: 'Target', 端口: 'Port', 备注: 'Note', 可选: 'Optional',
        立即启用: 'Enable now', 启用: 'Enable', 添加: 'Add', 删除: 'Delete', 刷新: 'Refresh', 读取: 'Read',
        已停止: 'Stopped', 正在启动: 'Starting', 监听中: 'Listening', 正在停止: 'Stopping', 启动失败: 'Failed to start',
        个连接: 'active', 端口转发操作失败: 'Port forwarding request failed',
        还没有转发规则: 'No forwarding rules yet',
        '例如把本机 127.0.0.1:8080 转发到服务器上的 127.0.0.1:80': 'For example, forward 127.0.0.1:8080 on this computer to 127.0.0.1:80 on the server',
        '关闭此面板或断开 SSH 会停止全部转发并释放端口；规则会保留，可再次启用。': 'Closing this panel or the SSH session stops every forward and frees its port. Rules are kept and can be enabled again.',
        'SSH 会话未连接，转发已停止。重新连接后可再次启用。': 'The SSH session is not connected and forwarding has stopped. Reconnect to enable rules again.',
        服务器监听端口: 'Listening on server', 填入转发规则: 'Fill in a rule for', 没有读到监听端口: 'No listening ports found', '正在读取…': 'Reading…',
    };
    const english = !document.documentElement.lang.startsWith('zh');
    const t = (text) => (english && ENGLISH[text]) || window.__zephyrT?.(text) || text;
    const icon = (body, size, width = 1.85) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
    const ICON_FORWARD = '<path d="M4 12h15"/><path d="m13 6 6 6-6 6"/><path d="M4 5v14"/>';
    const ICON_CLOSE = '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>';
    const ICON_PIN = '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>';
    const ICON_MORE = '<circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/>';
    const ICON_TRASH = '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/>';

    const style = document.createElement('style');
    style.textContent = `
#portForwardPanel .port-forward-body { overflow-y: auto !important; }
#portForwardPanel .pf-list { flex: 1 0 auto !important; overflow: visible !important; }
#portForwardPanel .opf-form { flex-flow: row wrap; align-items: center; gap: 8px; }
#portForwardPanel .opf-form .pf-field { flex: 1 1 112px; }
#portForwardPanel .opf-form .opf-port { flex: 0 1 92px; }
/* The surrounding field shows the focus, so the input does not repeat it. */
#portForwardPanel .pf-field .pf-input { border: 0 !important; background: transparent !important; color: inherit !important; outline: 0 !important; box-shadow: none !important; }
#portForwardPanel .pf-field:focus-within { border-color: var(--accent, #0A84FF); }
#portForwardPanel .opf-form .pf-field.opf-bad { border-color: var(--danger, #FF453A) !important; }
#portForwardPanel .opf-error { flex: 1 0 100%; font-size: 12px; line-height: 1.45; color: var(--danger, #FF453A); }
#portForwardPanel .opf-error:empty { display: none; }
#portForwardPanel .opf-foot { flex: 0 0 auto; font-size: 11.5px; line-height: 1.45; opacity: .66; }
.opf-ports { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 12px; max-height: 92px; overflow-y: auto; flex: 0 0 auto; }
.opf-ports-title { font-weight: 600; opacity: .72; margin-right: 2px; }
.opf-ports-note { opacity: .66; }
#infoModal > .opf-ports { padding: 9px 14px; border-top: 1px solid var(--z-outline-soft, rgba(128,128,128,.14)); }
.opf-chip, .opf-link { height: 24px; padding: 0 8px; border-radius: 7px; border: 1px solid var(--z-outline-soft, rgba(128,128,128,.24)); background: transparent; color: inherit; font: inherit; font-size: 11.5px; cursor: pointer; }
.opf-chip { font-family: var(--font-mono, monospace); }
.opf-chip:hover, .opf-link:hover { border-color: var(--accent, #0A84FF); color: var(--accent, #0A84FF); }
.opf-chip span { opacity: .62; margin-left: 5px; }
#portForwardPanel .opf-row { display: grid; grid-template-columns: 10px minmax(0,1fr) auto auto 34px 26px; align-items: center; gap: 10px; padding: 8px 12px; border-radius: 9px; font-size: 12px; border: 1px solid var(--z-outline-soft, rgba(128,128,128,.14)); }
.opf-dot { width: 8px; height: 8px; border-radius: 50%; background: #8E939B; }
.opf-row[data-state="active"] .opf-dot { background: #30D158; }
.opf-row[data-state="starting"] .opf-dot, .opf-row[data-state="stopping"] .opf-dot { background: #FF9F0A; }
.opf-row[data-state="error"] .opf-dot { background: #FF453A; }
.opf-main { min-width: 0; }
.opf-route { font-family: var(--font-mono, monospace); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.opf-detail { margin-top: 2px; font-size: 11.5px; opacity: .7; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.opf-detail.opf-problem { opacity: 1; color: var(--danger, #FF453A); white-space: normal; }
.opf-num { font-variant-numeric: tabular-nums; white-space: nowrap; opacity: .82; }
.opf-switch { appearance: none; width: 32px; height: 19px; margin: 0; border-radius: 10px; background: rgba(128,128,128,.38); position: relative; cursor: pointer; transition: background .18s; }
.opf-switch::after { content: ""; position: absolute; left: 2px; top: 2px; width: 15px; height: 15px; border-radius: 50%; background: #FFF; transition: transform .18s; }
.opf-switch:checked { background: var(--accent, #0A84FF); }
.opf-switch:checked::after { transform: translateX(13px); }
.opf-switch:disabled { opacity: .5; cursor: default; }
.opf-switch:focus-visible, .opf-chip:focus-visible, .opf-link:focus-visible, .opf-delete:focus-visible { outline: 2px solid var(--accent, #0A84FF); outline-offset: 2px; }
.opf-enable { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; white-space: nowrap; }
.opf-delete { width: 26px; height: 26px; display: grid; place-items: center; padding: 0; border: 0; border-radius: 7px; background: transparent; color: inherit; opacity: .6; cursor: pointer; }
.opf-delete:hover { opacity: 1; color: #FF453A; }
/* Docked, the panel is a 360px column: the numbers move below the endpoints. */
#portForwardPanel:is(.docked-left, .docked-right) .opf-row { grid-template-columns: 10px auto minmax(0,1fr) 34px 26px; row-gap: 4px; }
#portForwardPanel:is(.docked-left, .docked-right) .opf-main { grid-column: 2 / 4; }
#portForwardPanel:is(.docked-left, .docked-right) .opf-route { white-space: normal; overflow-wrap: anywhere; }
#portForwardPanel:is(.docked-left, .docked-right) .opf-num { grid-row: 2; }
#portForwardPanel:is(.docked-left, .docked-right) .opf-connections { grid-column: 2; }
#portForwardPanel:is(.docked-left, .docked-right) .opf-traffic { grid-column: 3 / -1; }
body.ip-protection-on .opf-host { filter: blur(5px); }
@media (prefers-reduced-motion: reduce) { .opf-switch, .opf-switch::after { transition: none; } }
`;
    document.head.appendChild(style);

    // ── markup ─────────────────────────────────────────────────────────────

    const button = document.createElement('button');
    button.type = 'button';
    button.id = 'portForwardBtn';
    button.title = t('端口转发');
    button.innerHTML = icon(ICON_FORWARD, 13).replace('<svg', '<svg class="tb-ico"') + `<span class="tb-lbl">${t('端口转发')}</span>`;
    const dockerBtn = document.getElementById('dockerBtn');
    button.className = 'btn-sm';
    if (dockerBtn?.parentElement === toolbar) dockerBtn.after(button);
    else toolbar.appendChild(button);

    const field = (name, label, attrs, className = '') => `<label class="pf-field ${className}" data-field="${name}"><span class="pf-field-lbl">${t(label)}</span><input class="pf-input" name="${name}" autocomplete="off" spellcheck="false" ${attrs}></label>`;
    const panel = document.createElement('div');
    panel.id = 'portForwardPanel';
    /* Same classes as the built-in tool panels: position, docking, the pin and
     * layout buttons and focus order are all handled by the existing code. */
    panel.className = 'snippet-panel port-forward-panel z-unified-panel';
    panel.style.display = 'none';
    panel.innerHTML = `
<div class="snippet-panel-header panel-titlebar">
  <strong><span style="display:inline-flex;color:var(--accent,#0A84FF)">${icon(ICON_FORWARD, 16, 2)}</span><span class="z-panel-title-main">${t('端口转发')}</span></strong>
  <div class="panel-head-controls">
    <button type="button" class="tool-btn panel-pin-toggle" title="${t('停靠/悬浮切换')}" aria-label="${t('停靠/悬浮切换')}" aria-pressed="false">${icon(ICON_PIN, 14, 1.9)}</button>
    <button type="button" class="tool-btn panel-more-btn" title="${t('窗口布局')}" aria-label="${t('窗口布局')}">${icon(ICON_MORE, 14, 2)}</button>
    <button type="button" class="tool-btn panel-close-btn" title="${t('关闭')}" aria-label="${t('关闭')}">${icon(ICON_CLOSE, 13, 1.9)}</button>
  </div>
</div>
<div class="port-forward-body">
  <form class="pf-top-card opf-form" novalidate>
    ${field('listenHost', '本地', 'value="127.0.0.1"')}
    ${field('listenPort', '端口', 'inputmode="numeric" maxlength="5" placeholder="8080"', 'opf-port')}
    <span class="pf-arrow" aria-hidden="true">→</span>
    ${field('targetHost', '目标', 'value="127.0.0.1"')}
    ${field('targetPort', '端口', 'inputmode="numeric" maxlength="5" placeholder="80"', 'opf-port')}
    ${field('note', '备注', `maxlength="80" placeholder="${t('可选')}"`)}
    <label class="opf-enable"><input type="checkbox" role="switch" class="opf-switch" name="enabled" checked>${t('立即启用')}</label>
    <button type="submit" class="tool-btn pf-add-btn">${t('添加')}</button>
    <div class="opf-error" role="alert"></div>
  </form>
  <div class="opf-ports"></div>
  <div class="pf-list"></div>
  <div class="opf-foot"></div>
</div>
<div class="panel-resize-handle left" data-edge="left" title="${t('拖动调整大小')}"></div>
<div class="panel-resize-handle right" data-edge="right" title="${t('拖动调整大小')}"></div>`;
    page.appendChild(panel);

    const form = panel.querySelector('form');
    const errorLine = panel.querySelector('.opf-error');
    const list = panel.querySelector('.pf-list');
    const foot = panel.querySelector('.opf-foot');
    const isOpen = () => panel.isConnected && panel.classList.contains('open') && panel.style.display !== 'none';

    // ── server calls ───────────────────────────────────────────────────────

    async function call(path = '', body = null, options = {}) {
        const response = await fetch(body ? API + path : `${API}${path}?sessionId=${encodeURIComponent(sessionId)}`, {
            method: body ? 'POST' : 'GET',
            credentials: 'same-origin',
            headers: body ? { 'Content-Type': 'application/json' } : {},
            body: body ? JSON.stringify({ ...body, sessionId }) : undefined,
            ...options,
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw Object.assign(new Error(data.error || t('端口转发操作失败')), { field: data.field });
        return data;
    }

    const release = (options) => call('/release', {}, options).catch(() => {});

    // ── rules ──────────────────────────────────────────────────────────────

    let rules = [];
    const rows = new Map();
    const STATE_TEXT = { stopped: '已停止', starting: '正在启动', active: '监听中', stopping: '正在停止', error: '启动失败' };
    const hostPort = (host, port) => (host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`);

    function formatBytes(bytes) {
        const units = ['B', 'KB', 'MB', 'GB', 'TB'];
        let value = bytes;
        let unit = 0;
        while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
        return `${unit && value < 100 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
    }

    function createRow(rule) {
        const row = document.createElement('div');
        row.className = 'opf-row';
        row.innerHTML = `<span class="opf-dot"></span>
<div class="opf-main"><div class="opf-route"><span class="opf-listen"></span> → <span class="opf-host"></span></div><div class="opf-detail"></div></div>
<span class="opf-num opf-connections"></span><span class="opf-num opf-traffic"></span>
<input type="checkbox" role="switch" class="opf-switch">
<button type="button" class="opf-delete" title="${t('删除')}" aria-label="${t('删除')}">${icon(ICON_TRASH, 14)}</button>`;
        const listen = hostPort(rule.listenHost, rule.listenPort);
        row.querySelector('.opf-listen').textContent = listen;
        row.querySelector('.opf-host').textContent = hostPort(rule.targetHost, rule.targetPort);
        const toggle = row.querySelector('.opf-switch');
        toggle.setAttribute('aria-label', `${t('启用')} ${listen}`);
        toggle.addEventListener('change', () => act(row, `/${rule.id}/${toggle.checked ? 'start' : 'stop'}`));
        row.querySelector('.opf-delete').addEventListener('click', () => act(row, `/${rule.id}/delete`));
        return row;
    }

    async function act(row, path) {
        row.querySelectorAll('input, button').forEach((control) => { control.disabled = true; });
        row.dataset.busy = '1';
        /* A failed start is kept by the server as the rule's own error state,
         * which refresh() shows on the row. */
        await call(path, {}).catch(() => {});
        delete row.dataset.busy;
        await refresh();
    }

    function render(connected) {
        const ids = new Set(rules.map((rule) => rule.id));
        for (const [id, row] of rows) {
            if (!ids.has(id)) { row.remove(); rows.delete(id); }
        }
        list.querySelector('.pf-empty-card')?.remove();
        if (!rules.length) {
            list.innerHTML = `<div class="pf-empty-card"><strong>${t('还没有转发规则')}</strong><span>${t('例如把本机 127.0.0.1:8080 转发到服务器上的 127.0.0.1:80')}</span></div>`;
        }
        for (const rule of rules) {
            let row = rows.get(rule.id);
            if (!row) {
                row = createRow(rule);
                rows.set(rule.id, row);
                list.appendChild(row);
            }
            row.dataset.state = rule.state;
            const problem = rule.state === 'error' ? rule.reason : (rule.state === 'active' ? rule.lastConnectionError : '');
            const detail = row.querySelector('.opf-detail');
            detail.textContent = [rule.note, t(STATE_TEXT[rule.state]), problem || rule.reason].filter(Boolean).join(' · ');
            detail.classList.toggle('opf-problem', !!problem);
            row.querySelector('.opf-connections').textContent = `${rule.activeConnections} ${t('个连接')}`;
            row.querySelector('.opf-traffic').textContent = `↑ ${formatBytes(rule.bytesUp)}  ↓ ${formatBytes(rule.bytesDown)}`;
            if (row.dataset.busy) continue;
            const on = rule.state === 'active' || rule.state === 'starting';
            const toggle = row.querySelector('.opf-switch');
            toggle.checked = on;
            toggle.disabled = !connected && !on;
            row.querySelector('.opf-delete').disabled = false;
        }
        form.querySelector('.pf-add-btn').disabled = !connected;
        foot.textContent = connected
            ? t('关闭此面板或断开 SSH 会停止全部转发并释放端口；规则会保留，可再次启用。')
            : t('SSH 会话未连接，转发已停止。重新连接后可再次启用。');
    }

    async function refresh() {
        try {
            const data = await call();
            rules = data.rules;
            render(data.connected);
        } catch { /* the core is restarting; the next tick tries again */ }
    }

    // ── form ───────────────────────────────────────────────────────────────

    function showError(message = '', name = '') {
        errorLine.textContent = message;
        form.querySelectorAll('.pf-field').forEach((label) => {
            const bad = !!name && label.dataset.field === name;
            label.classList.toggle('opf-bad', bad);
            label.querySelector('input').setAttribute('aria-invalid', String(bad));
        });
        if (name) form.elements[name]?.focus();
    }

    form.addEventListener('input', () => showError());
    form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const submit = form.querySelector('.pf-add-btn');
        if (submit.disabled) return;
        submit.disabled = true;
        showError();
        try {
            const values = Object.fromEntries(['listenHost', 'listenPort', 'targetHost', 'targetPort', 'note']
                .map((name) => [name, form.elements[name].value]));
            await call('', { ...values, enabled: form.elements.enabled.checked });
            form.reset();
        } catch (error) {
            showError(error.message, error.field);
        }
        submit.disabled = false;
        await refresh();
    });

    // ── listening ports of the SSH host, for one-click pre-fill ────────────

    let ports = null;
    let portsNote = '';
    const portStrips = [panel.querySelector('.opf-ports')];

    function renderPorts() {
        for (const strip of portStrips) {
            strip.replaceChildren();
            const title = document.createElement('span');
            title.className = 'opf-ports-title';
            title.textContent = t('服务器监听端口');
            const reload = document.createElement('button');
            reload.type = 'button';
            reload.className = 'opf-link opf-scan';
            reload.textContent = ports ? t('刷新') : t('读取');
            reload.addEventListener('click', scan);
            strip.append(title, reload);
            for (const item of ports || []) {
                const chip = document.createElement('button');
                chip.type = 'button';
                chip.className = 'opf-chip';
                chip.title = `${t('填入转发规则')}：${hostPort(item.targetHost, item.port)}`;
                chip.textContent = String(item.port);
                if (item.process) {
                    const name = document.createElement('span');
                    name.textContent = item.process;
                    chip.appendChild(name);
                }
                chip.addEventListener('click', () => prefill(item));
                strip.appendChild(chip);
            }
            const note = portsNote || (ports && !ports.length ? t('没有读到监听端口') : '');
            if (note) {
                const text = document.createElement('span');
                text.className = 'opf-ports-note';
                text.textContent = note;
                strip.appendChild(text);
            }
        }
    }

    async function scan() {
        portsNote = t('正在读取…');
        renderPorts();
        try {
            ports = (await call('/listening')).ports;
            portsNote = '';
        } catch (error) {
            portsNote = error.message;
        }
        renderPorts();
    }

    /** Fill the form; the user still decides whether to add the rule. */
    function prefill({ port, targetHost }) {
        if (!isOpen()) openPanel();
        /* Ports below 1024 usually need administrator rights on this machine. */
        let local = port < 1024 ? port + 10000 : port;
        while (rules.some((rule) => rule.listenPort === local) && local < 65535) local += 1;
        form.elements.listenHost.value = '127.0.0.1';
        form.elements.listenPort.value = String(local);
        form.elements.targetHost.value = targetHost;
        form.elements.targetPort.value = String(port);
        showError();
        form.elements.listenPort.focus();
        form.elements.listenPort.select();
    }

    const monitor = document.getElementById('infoModal');
    const monitorBody = document.getElementById('infoBody');
    if (monitor && monitorBody) {
        const strip = document.createElement('div');
        strip.className = 'opf-ports';
        /* Beside #infoBody, not in it: its content is rewritten while loading. */
        monitorBody.after(strip);
        portStrips.push(strip);
        let wasOpen = false;
        new MutationObserver(() => {
            const open = monitor.classList.contains('open');
            if (open && !wasOpen && !ports) void scan();
            wasOpen = open;
        }).observe(monitor, { attributes: true, attributeFilter: ['class'] });
    }
    renderPorts();

    // ── opening, closing, releasing ────────────────────────────────────────

    let poll = 0;

    function openPanel() {
        window.__zephyrEnsureFloatingDefaultPosition?.(panel, { defaultW: 840, defaultH: 420, triggerBtn: button });
        panel.style.display = 'flex';
        panel.classList.add('open');
        button.classList.add('active');
        window.Motion?.panelOpenWasm?.(panel, button, { preset: 'mac' });
        /* The host window drops its own focus ring while a panel floats in it;
         * the shared close path clears this again. */
        if (!panel.matches('.docked-left, .docked-right')) {
            window.frameElement?.closest('.terminal-window')?.classList.add('window-has-floating-panel');
        }
        /* The shared focus handling raises whichever panel is pressed. */
        panel.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        wasPanelOpen = true;
        clearInterval(poll);
        poll = setInterval(() => { if (!document.hidden) void refresh(); }, 1500);
        void refresh();
    }

    function closePanel() {
        void release();
        if (window.__zephyrCloseUnifiedPanel) {
            window.__zephyrCloseUnifiedPanel(panel, { triggerBtn: button });
        } else {
            panel.classList.remove('open');
            panel.style.display = 'none';
        }
    }

    button.addEventListener('click', () => (isOpen() ? closePanel() : openPanel()));
    panel.querySelector('.panel-close-btn').addEventListener('click', closePanel);

    /* Other code can close or replace a tool panel too. Whatever hides it, the
     * ports go with it; the delay lets a docking animation finish first. */
    let wasPanelOpen = false;
    new MutationObserver(() => {
        if (!wasPanelOpen || isOpen()) return;
        setTimeout(() => {
            if (!wasPanelOpen || isOpen()) return;
            wasPanelOpen = false;
            clearInterval(poll);
            button.classList.remove('active');
            void release();
        }, 300);
    }).observe(panel, { attributes: true, attributeFilter: ['class', 'style'] });
    window.addEventListener('pagehide', () => { if (wasPanelOpen) void release({ keepalive: true }); });

    // ── dragging and resizing ──────────────────────────────────────────────

    const controls = panel.querySelector('.panel-head-controls');
    controls.addEventListener('pointerdown', (event) => event.stopPropagation());
    window.ZephyrFloatingPanelPhysics?.ensure?.(panel, {
        handle: panel.querySelector('.panel-titlebar'),
        layoutButton: null,
        layoutSelector: '.panel-traffic-btn-disabled',
        force: true,
        onActivate: () => { panel.dataset.userPlaced = '1'; },
    });

    panel.querySelectorAll('.panel-resize-handle').forEach((handle) => {
        handle.addEventListener('pointerdown', (event) => {
            if (panel.matches('.docked-left, .docked-right, .panel-fullscreen')) return;
            event.preventDefault();
            handle.setPointerCapture(event.pointerId);
            panel.classList.add('resizing');
            panel.dataset.userPlaced = '1';
            const box = panel.getBoundingClientRect();
            const bounds = page.getBoundingClientRect();
            const clamp = (value, min, max) => Math.round(Math.min(Math.max(value, min), Math.max(min, max)));
            const move = (ev) => {
                const dx = ev.clientX - event.clientX;
                if (handle.dataset.edge === 'left') {
                    const width = clamp(box.width - dx, 340, box.right - bounds.left - 8);
                    panel.style.left = `${Math.round(box.right - bounds.left - width)}px`;
                    panel.style.width = `${width}px`;
                } else {
                    panel.style.width = `${clamp(box.width + dx, 340, bounds.right - box.left - 8)}px`;
                }
                panel.style.height = `${clamp(box.height + ev.clientY - event.clientY, 260, bounds.bottom - box.top - 8)}px`;
            };
            const end = () => {
                panel.classList.remove('resizing');
                handle.removeEventListener('pointermove', move);
            };
            handle.addEventListener('pointermove', move);
            handle.addEventListener('lostpointercapture', end, { once: true });
        });
    });
    window.Motion?.press?.([button, ...controls.children], { scale: 0.95 });
}());
