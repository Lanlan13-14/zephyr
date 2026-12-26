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
        端口转发: 'Port Forwarding', 备注: 'Note (optional)', 可选: 'Optional',
        '本机转服务器 (-L)': 'Local to Server (-L)', '服务器转本机 (-R)': 'Server to Local (-R)',
        本机监听IP: 'Local bind IP', 本机监听端口: 'Local port', 服务器上的目标地址: 'Target address on server', 服务器上的目标端口: 'Target port on server',
        服务器监听IP: 'Server bind IP', 服务器监听端口: 'Server port', 你电脑上的服务地址: 'Service address on your PC', 你电脑上的服务端口: 'Service port on your PC',
        '把本机端口映射到服务器内网服务：你在本机浏览器访问 localhost:端口，就等于访问服务器那边的目标地址。': 'Map a local port to a service reachable by the server: visiting localhost:port on this computer reaches that target from the server.',
        '让服务器监听一个端口，把流量送回你电脑上的服务：别人访问服务器上的这个端口，就等于在访问你本机的服务。': 'Let the server listen on a port and forward traffic back to your PC: visitors to this port on the server reach the service on your computer.',
        '（服务器端地址在服务器上解析；比如要访问服务器自己跑的数据库，填 127.0.0.1。）': 'Address is resolved on the server; use 127.0.0.1 for a service running on the server itself.',
        '（地址在你电脑上解析；比如要把本机跑的服务暴露给服务器访问，填 127.0.0.1。）': 'Address is resolved on this computer; use 127.0.0.1 for a service running on this PC.',
        添加规则: 'Add rule', 启用: 'Enable', 删除: 'Delete', 刷新: 'Refresh', 读取: 'Read', 立即启用: 'Turn on right away',
        已停止: 'Stopped', 正在启动: 'Starting', 正在监听: 'Listening', 正在停止: 'Stopping', 启动失败: 'Failed to start',
        个连接: 'active', 端口转发操作失败: 'Port forwarding request failed',
        还没有转发规则: 'No port forwarding rules yet',
        '比如你想在本地浏览器打开服务器内网的网页：选「本机转服务器」，本机端口填 8080，目标填服务器上的 127.0.0.1:80，添加后在本机浏览器打开 http://localhost:8080 就行。': 'To open a server-internal web page locally: choose Local to Server, set local port 8080 and target 127.0.0.1:80 on the server, add it, then open http://localhost:8080 in your browser.',
        '比如你想让服务器能访问你本机的服务：选「服务器转本机」，服务器端口填 18080，本机服务填 127.0.0.1:3000，添加后在服务器上访问 127.0.0.1:18080 就会打开你本机的 3000 端口。': 'To let the server reach a service on your PC: choose Server to Local, server port 18080 and local service 127.0.0.1:3000, add it, then visiting 127.0.0.1:18080 on the server reaches your local port 3000.',
        'SSH 会话未连接，转发已停止。重新连接后可再次启用。': 'SSH is disconnected so forwarding is stopped. Reconnect to enable rules again.',
        服务器上正在监听的端口: 'Ports listening on the server', 填入转发规则: 'Use this port for a local-to-server rule', 没有读到监听端口: 'No listening ports found', '正在读取…': 'Reading…',
        本机到服务器: 'Local → Server', 服务器到本机: 'Server → Local',
        '监听IP怎么填': 'Bind IP help', 仅本机: 'Local only', 局域网可访问: 'LAN accessible',
        '填 127.0.0.1 只有本机能访问；填 0.0.0.0 局域网里的手机或其它电脑也能连过来。': 'Use 127.0.0.1 for this computer only, or 0.0.0.0 so phones/other PCs on your LAN can connect.',
        '（服务器端地址在服务器上解析；比如要访问服务器自己跑的数据库或网页，通常填 127.0.0.1，若服务绑在内网网卡则填对应内网 IP。）': 'Resolved on the server (use 127.0.0.1 for services on the server, or its LAN IP if bound to a NIC).',
        '（地址在你电脑上解析；比如要把本机跑的服务暴露给服务器访问，通常填 127.0.0.1。）': 'Resolved on this computer (usually 127.0.0.1 for a service on this PC).',
        监听失败: 'Start failed',
        停止全部: 'Stop all', 停止全部转发: 'Stop all forwards', 停止当前会话所有转发规则并释放端口: 'Stop all forwarding rules for this session and release ports',
        '面板关掉转发仍会继续；不用某条规则时关掉它的开关，或点「停止全部」。断开 SSH 会自动停止全部转发。': 'Forwards keep running when you close this panel. Turn off individual switches or click Stop All to stop them. Disconnecting SSH stops all forwards automatically.',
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
#portForwardPanel .port-forward-body { overflow-y: auto !important; display: flex !important; flex-direction: column !important; gap: 10px !important; padding: 12px 14px !important; }
#portForwardPanel .pf-list { flex: 1 1 auto !important; min-height: 40px !important; overflow-y: auto !important; }
#portForwardPanel .pf-top-card { display: flex !important; flex-direction: column !important; gap: 9px !important; padding: 11px 12px !important; flex: 0 0 auto !important; }
#portForwardPanel .opf-mode-bar { display: grid !important; grid-template-columns: 1fr 1fr; gap: 6px !important; }
#portForwardPanel .opf-mode-btn { appearance: none; border: 1px solid var(--z-outline-soft, rgba(128,128,128,.25)); background: transparent; color: var(--text, inherit); border-radius: 8px; padding: 6px 6px; font: inherit; font-size: 12.5px; font-weight: 600; cursor: pointer; text-align: center; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#portForwardPanel .opf-mode-btn.active { border-color: var(--accent, #0A84FF); background: color-mix(in srgb, var(--accent, #0A84FF) 14%, transparent); color: var(--accent, #0A84FF); }
#portForwardPanel .opf-mode-desc { font-size: 12px; line-height: 1.5; color: var(--text-secondary, #666); opacity: .9; }
#portForwardPanel .opf-endpoints { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
@media (min-width: 680px) {
  #portForwardPanel:not(.docked-left):not(.docked-right) .opf-endpoints { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
/* Each field is label-above-input so long labels NEVER collide with neighbouring fields */
#portForwardPanel .opf-endpoints .pf-field { display: flex !important; flex-direction: column !important; align-items: stretch !important; justify-content: center !important; gap: 2px !important; height: auto !important; min-height: 50px !important; padding: 5px 9px 4px !important; min-width: 0 !important; width: 100% !important; margin: 0 !important; box-sizing: border-box !important; }
#portForwardPanel .pf-field .pf-field-lbl { font-size: 11px !important; font-weight: 500 !important; line-height: 1.25 !important; opacity: .72 !important; white-space: normal !important; overflow: visible !important; text-overflow: clip !important; flex-shrink: 1 !important; word-break: keep-all; }
#portForwardPanel .pf-field .pf-input { width: 100% !important; flex: 0 0 auto !important; font-size: 13px !important; line-height: 20px !important; height: 20px !important; }
#portForwardPanel .opf-form .pf-field:focus-within { border-color: var(--accent, #0A84FF); }
#portForwardPanel .opf-form .pf-field.opf-bad { border-color: var(--danger, #FF453A) !important; }
#portForwardPanel .pf-field .pf-input { border: 0 !important; background: transparent !important; color: inherit !important; outline: 0 !important; box-shadow: none !important; }
#portForwardPanel .opf-bind-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 11px; line-height: 1.4; opacity: .88; }
#portForwardPanel .opf-bind-chip { height: 22px; padding: 0 8px; border-radius: 6px; border: 1px solid var(--z-outline-soft, rgba(128,128,128,.25)); background: transparent; color: inherit; font: inherit; font-size: 11px; cursor: pointer; }
#portForwardPanel .opf-bind-chip:hover { border-color: var(--accent, #0A84FF); color: var(--accent, #0A84FF); }
#portForwardPanel .opf-meta-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
#portForwardPanel .opf-meta-row .pf-field { flex: 1 1 140px !important; display: flex !important; flex-direction: row !important; align-items: center !important; height: 32px !important; min-height: 32px !important; padding: 0 10px !important; gap: 6px !important; }
#portForwardPanel .opf-meta-row .pf-field .pf-field-lbl { white-space: nowrap !important; flex-shrink: 0 !important; opacity: .65 !important; }
#portForwardPanel .opf-enable { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; white-space: nowrap; flex-shrink: 0; }
#portForwardPanel .opf-submit-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
#portForwardPanel .opf-error { flex: 1 0 100%; font-size: 12px; line-height: 1.45; color: var(--danger, #FF453A); }
#portForwardPanel .opf-error:empty { display: none; }
#portForwardPanel .opf-foot { flex: 0 0 auto; font-size: 11.5px; line-height: 1.45; opacity: .72; }
.opf-ports { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; font-size: 12px; max-height: 100px; overflow-y: auto; flex: 0 0 auto; }
.opf-ports-title { font-weight: 600; opacity: .8; margin-right: 2px; font-size: 11.5px; width: auto; }
.opf-ports-note { opacity: .66; font-size: 11.5px; }
#infoModal > .opf-ports { padding: 9px 14px; border-top: 1px solid var(--z-outline-soft, rgba(128,128,128,.14)); }
.opf-chip, .opf-link { height: 24px; padding: 0 8px; border-radius: 7px; border: 1px solid var(--z-outline-soft, rgba(128,128,128,.24)); background: transparent; color: inherit; font: inherit; font-size: 11.5px; cursor: pointer; max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
.opf-chip { font-family: var(--font-mono, monospace); }
.opf-chip:hover, .opf-link:hover { border-color: var(--accent, #0A84FF); color: var(--accent, #0A84FF); }
.opf-chip span { opacity: .62; margin-left: 5px; font-family: var(--font-stack, sans-serif); font-size: 10.5px; }
/* Rules list rows: clean, never overlapping */
#portForwardPanel .opf-row { display: grid !important; grid-template-columns: 10px minmax(0,1fr) auto 28px 22px; align-items: center; gap: 8px; padding: 8px 10px; border-radius: 10px; font-size: 12px; border: 1px solid var(--z-outline-soft, rgba(128,128,128,.16)); }
#portForwardPanel .opf-traffic { display: none; } /* keep card uncluttered; traffic stays in tooltip */
.opf-dot { width: 8px; height: 8px; border-radius: 50%; background: #8E939B; }
.opf-row[data-state="active"] .opf-dot { background: #30D158; }
.opf-row[data-state="starting"] .opf-dot, .opf-row[data-state="stopping"] .opf-dot { background: #FF9F0A; }
.opf-row[data-state="error"] .opf-dot { background: #FF453A; }
.opf-main { min-width: 0; }
.opf-route { font-family: var(--font-mono, monospace); font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.opf-detail { margin-top: 3px; font-size: 11.5px; opacity: .78; line-height: 1.35; overflow-wrap: anywhere; }
.opf-detail.opf-problem { opacity: 1; color: var(--danger, #FF453A); }
.opf-num { font-variant-numeric: tabular-nums; white-space: nowrap; opacity: .8; font-size: 11px; }
.opf-switch { appearance: none; width: 28px; height: 16px; margin: 0; border-radius: 10px; background: rgba(128,128,128,.38); position: relative; cursor: pointer; transition: background .18s; flex-shrink: 0; }
.opf-switch::after { content: ""; position: absolute; left: 2px; top: 2px; width: 12px; height: 12px; border-radius: 50%; background: #FFF; transition: transform .18s; }
.opf-switch:checked { background: var(--accent, #0A84FF); }
.opf-switch:checked::after { transform: translateX(12px); }
.opf-switch:disabled { opacity: .5; cursor: default; }
.opf-delete { width: 22px; height: 22px; display: grid; place-items: center; padding: 0; border: 0; border-radius: 6px; background: transparent; color: inherit; opacity: .55; cursor: pointer; }
.opf-delete:hover { opacity: 1; color: #FF453A; }
/* Soft empty hint instead of heavy white card */
#portForwardPanel .opf-empty { padding: 12px 14px !important; border-radius: 10px !important; font-size: 12px; line-height: 1.55; background: transparent !important; border: 1px dashed var(--z-outline-soft, rgba(128,128,128,.22)) !important; align-items: flex-start !important; text-align: left !important; color: var(--text-secondary, #666) !important; flex: 0 0 auto !important; gap: 4px !important; }
#portForwardPanel .opf-empty strong { font-size: 12px !important; }
#portForwardPanel .opf-empty span { font-size: 11.5px !important; max-width: none !important; }
body.ip-protection-on .opf-host { filter: blur(5px); }
#portForwardPanel.is-narrow .opf-endpoints { grid-template-columns: 1fr 1fr; gap: 7px; }
#portForwardPanel.is-narrow .opf-mode-btn { font-size: 11.5px; padding: 6px 4px; }
#portForwardPanel.is-narrow .pf-field .pf-field-lbl { font-size: 10.5px !important; }
#portForwardPanel.is-narrow .opf-mode-desc { font-size: 11.5px; }
#portForwardPanel:is(.docked-left, .docked-right) .port-forward-body { padding: 10px 11px !important; gap: 8px !important; }
#portForwardPanel:is(.docked-left, .docked-right) .opf-bind-hint { flex-basis: 100%; font-size: 11px; }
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
    <div class="opf-mode-bar" role="tablist" aria-label="${t('端口转发')}">
      <button type="button" class="opf-mode-btn active" data-pf-dir="L" role="tab" aria-selected="true">${t('本机转服务器 (-L)')}</button>
      <button type="button" class="opf-mode-btn" data-pf-dir="R" role="tab" aria-selected="false">${t('服务器转本机 (-R)')}</button>
    </div>
    <div class="opf-mode-desc"></div>
    <div class="opf-endpoints">
      ${field('listenHost', '监听IP', 'value="127.0.0.1"')}
      ${field('listenPort', '监听端口', 'inputmode="numeric" maxlength="5" placeholder="8080"')}
      ${field('targetHost', '目标地址', 'value="127.0.0.1"')}
      ${field('targetPort', '目标端口', 'inputmode="numeric" maxlength="5" placeholder="80"')}
    </div>
    <div class="opf-bind-row">
      <button type="button" class="opf-bind-chip" data-bind-ip="127.0.0.1">${t('仅本机')}</button>
      <button type="button" class="opf-bind-chip" data-bind-ip="0.0.0.0">${t('局域网可访问')}</button>
      <span class="opf-bind-hint">${t('填 127.0.0.1 只有本机能访问；填 0.0.0.0 局域网里的手机或其它电脑也能连过来。')}</span>
    </div>
    <div class="opf-meta-row">
      ${field('note', '备注', `maxlength="80" placeholder="${t('可选')}"`)}
    </div>
    <div class="opf-submit-row">
      <label class="opf-enable"><input type="checkbox" role="switch" class="opf-switch" name="enabled" checked>${t('立即启用')}</label>
      <div style="display:flex;gap:6px;align-items:center"><button type="button" class="opf-link opf-stop-all" style="display:none">${t('停止全部')}</button><button type="submit" class="tool-btn pf-add-btn">${t('添加规则')}</button></div>
    </div>
    <div class="opf-error" role="alert"></div>
  </form>
  <div class="opf-ports"></div>
  <div class="pf-list"></div>
  <div class="opf-foot"></div>
</div>
<div class="panel-resize-handle left" data-edge="left" title="${t('拖动调整大小')}"></div>
<div class="panel-resize-handle right" data-edge="right" title="${t('拖动调整大小')}"></div>`;
    page.appendChild(panel);
    const syncPanelWidthClass = () => {
        const w = panel.getBoundingClientRect().width || 840;
        panel.classList.toggle('is-narrow', w < 460 || panel.matches('.docked-left, .docked-right'));
    };
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(syncPanelWidthClass).observe(panel);
    new MutationObserver(syncPanelWidthClass).observe(panel, { attributes: true, attributeFilter: ['class'] });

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
    const STATE_TEXT = { stopped: '已停止', starting: '正在启动', active: '正在监听', stopping: '正在停止', error: '启动失败' };
    let currentMode = 'L';
    const hostPort = (host, port) => (host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`);

    function formatBytes(bytes) {
        const units = ['B', 'KB', 'MB', 'GB', 'TB'];
        let value = bytes;
        let unit = 0;
        while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
        return `${unit && value < 100 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
    }

    function createRow(rule) {
        const mode = rule.mode === 'R' ? 'R' : 'L';
        const row = document.createElement('div');
        row.className = 'opf-row';
        row.innerHTML = `<span class="opf-dot"></span>
<div class="opf-main"><div class="opf-route"><span class="opf-listen"></span> → <span class="opf-host"></span></div><div class="opf-detail"></div></div>
<span class="opf-num opf-connections"></span><span class="opf-num opf-traffic"></span>
<input type="checkbox" role="switch" class="opf-switch">
<button type="button" class="opf-delete" title="${t('删除')}" aria-label="${t('删除')}">${icon(ICON_TRASH, 14)}</button>`;
        const listen = hostPort(rule.listenHost, rule.listenPort);
        const target = hostPort(rule.targetHost, rule.targetPort);
        // For -R the listening end is on the server, target is on this PC; keep labels clear.
        row.querySelector('.opf-listen').textContent = listen;
        row.querySelector('.opf-host').textContent = target;
        row.dataset.pfMode = mode;
        const toggle = row.querySelector('.opf-switch');
        toggle.setAttribute('aria-label', `${t('启用')} ${listen}`);
        toggle.addEventListener('change', () => act(row, `/${rule.id}/${toggle.checked ? 'start' : 'stop'}`));
        row.querySelector('.opf-delete').addEventListener('click', () => act(row, `/${rule.id}/delete`));
        row._dirText = mode === 'R' ? t('服务器到本机') : t('本机到服务器');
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
        list.querySelector('.opf-empty')?.remove();
        if (!rules.length) {
            list.innerHTML = `<div class="opf-empty"><strong>${t('还没有转发规则')}</strong><span>${t('比如你想在本地浏览器打开服务器内网的网页：选「本机转服务器」，本机端口填 8080，目标填服务器上的 127.0.0.1:80，添加后在本机浏览器打开 http://localhost:8080 就行。')}</span></div>`;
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
            detail.textContent = [row._dirText || (rule.mode === 'R' ? t('服务器到本机') : t('本机到服务器')), rule.note, t(STATE_TEXT[rule.state]), problem || rule.reason].filter(Boolean).join(' · ');
            detail.classList.toggle('opf-problem', !!problem);
            row.querySelector('.opf-connections').textContent = `${rule.activeConnections} ${t('个连接')}`;
            row.querySelector('.opf-traffic').textContent = `↑ ${formatBytes(rule.bytesUp)}  ↓ ${formatBytes(rule.bytesDown)}`;
            row.title = `↑ ${formatBytes(rule.bytesUp)}  ↓ ${formatBytes(rule.bytesDown)} · 累计 ${rule.totalConnections} 次连接`;
            if (row.dataset.busy) continue;
            const on = rule.state === 'active' || rule.state === 'starting';
            const toggle = row.querySelector('.opf-switch');
            toggle.checked = on;
            toggle.disabled = !connected && !on;
            row.querySelector('.opf-delete').disabled = false;
        }
        form.querySelector('.pf-add-btn').disabled = !connected;
        foot.textContent = connected
            ? t('面板关掉转发仍会继续；不用某条规则时关掉它的开关，或点「停止全部」。断开 SSH 会自动停止全部转发。')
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

    const MODE_UI = {
        L: {
            listenHost: '本机监听 IP', listenPort: '本机监听端口',
            targetHost: '服务器上的目标地址', targetPort: '服务器上的目标端口',
            desc: '把服务器那边的服务映射到你电脑：你在本机浏览器访问 localhost:端口，就等于访问服务器那边的目标地址。',
            listenPlaceholder: '8080', targetPlaceholder: '80',
            bindHint: '填 127.0.0.1 只有本机能访问；填 0.0.0.0 局域网里的手机或其它电脑也能连过来。',
        },
        R: {
            listenHost: '服务器监听 IP', listenPort: '服务器监听端口',
            targetHost: '你电脑上的服务地址', targetPort: '你电脑上的服务端口',
            desc: '让服务器监听一个端口，把流量送回你电脑上的服务：访问服务器的这个端口，就等于在访问你电脑上的服务。',
            listenPlaceholder: '18080', targetPlaceholder: '8080',
            bindHint: '填 127.0.0.1 只限服务器本机访问；若想让外网/其它机器访问，可填 0.0.0.0（需服务器 sshd 开启 GatewayPorts）。',
        },
    };
    function applyModeUi(mode) {
        currentMode = mode === 'R' ? 'R' : 'L';
        const ui = MODE_UI[currentMode];
        form.querySelectorAll('.opf-mode-btn').forEach((btn) => {
            const on = btn.dataset.pfDir === currentMode;
            btn.classList.toggle('active', on);
            btn.setAttribute('aria-selected', String(on));
        });
        form.querySelector('.opf-mode-desc').textContent = t(ui.desc);
        form.querySelector('[data-field="listenHost"] .pf-field-lbl').textContent = t(ui.listenHost);
        form.querySelector('[data-field="listenPort"] .pf-field-lbl').textContent = t(ui.listenPort);
        form.querySelector('[data-field="targetHost"] .pf-field-lbl').textContent = t(ui.targetHost);
        form.querySelector('[data-field="targetPort"] .pf-field-lbl').textContent = t(ui.targetPort);
        form.elements.listenPort.placeholder = ui.listenPlaceholder;
        form.elements.targetPort.placeholder = ui.targetPlaceholder;
        form.querySelector('.opf-bind-hint').textContent = t(ui.bindHint);
        if (!form.elements.listenHost.value || form.elements.listenHost.value === 'localhost') {
            form.elements.listenHost.value = '127.0.0.1';
        }
        showError();
    }
    form.querySelectorAll('.opf-mode-btn').forEach((btn) => {
        btn.addEventListener('click', () => applyModeUi(btn.dataset.pfDir));
    });
    form.querySelectorAll('[data-bind-ip]').forEach((chip) => {
        chip.addEventListener('click', () => {
            form.elements.listenHost.value = chip.dataset.bindIp;
            showError();
        });
    });
    applyModeUi('L');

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
            values.mode = currentMode;
            await call('', { ...values, enabled: form.elements.enabled.checked });
            form.reset();
            applyModeUi(currentMode);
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
            title.textContent = t('服务器上正在监听的端口');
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
        applyModeUi('L');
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
        // Hide the panel ONLY. Active forwards keep running in the background so
        // the user can close the floating window and open the forwarded web page
        // in their browser. Users can toggle rules off or click Stop All.
        if (window.__zephyrCloseUnifiedPanel) {
            window.__zephyrCloseUnifiedPanel(panel, { triggerBtn: button });
        } else {
            panel.classList.remove('open');
            panel.style.display = 'none';
        }
        clearInterval(poll);
        button.classList.remove('active');
    }

    async function stopAllForwards() {
        await release();
        await refresh();
    }

    // Add a clear "Stop all" button next to the listening ports strip when active
    const stopAllBtn = form.querySelector('.opf-stop-all');
    stopAllBtn.title = t('停止当前会话所有转发规则并释放端口');
    stopAllBtn.addEventListener('click', async () => {
        stopAllBtn.disabled = true;
        await release();
        await refresh();
        stopAllBtn.disabled = false;
    });
    button.addEventListener('click', () => (isOpen() ? closePanel() : openPanel()));
    panel.querySelector('.panel-close-btn').addEventListener('click', closePanel);

    window.addEventListener('pagehide', () => { void release({ keepalive: true }); });
    let wasPanelOpen = false;
    new MutationObserver(() => {
        const openNow = isOpen();
        if (openNow) wasPanelOpen = true;
        if (!openNow) {
            button.classList.remove('active');
        }
    }).observe(panel, { attributes: true, attributeFilter: ['class', 'style'] });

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
