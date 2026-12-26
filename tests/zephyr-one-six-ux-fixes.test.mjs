import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = new URL('..', import.meta.url).pathname;
const read = (rel) => fs.readFileSync(root + rel, 'utf8');

const { applyEmbeddedSurface } = require('../zephyr-one-embed-surface.js');
const { parseRule } = require('../zephyr-one-port-forward.js');

function extractFunction(source, name) {
  const idx = source.indexOf(`function ${name}(`);
  assert.ok(idx >= 0, `${name} must exist`);
  // Skip parameter list (handles default values like = {}) to find body brace
  const pOpen = source.indexOf('(', idx);
  let pDepth = 0, bodyStart = -1;
  for (let i = pOpen; i < source.length; i++) {
    if (source[i] === '(') pDepth++;
    else if (source[i] === ')') { pDepth--; if (pDepth === 0) { bodyStart = source.indexOf('{', i); break; } }
  }
  assert.ok(bodyStart > 0);
  let depth = 0;
  let seen = false;
  for (let i = bodyStart; i < source.length; i++) {
    if (source[i] === '{') { depth++; seen = true; }
    else if (source[i] === '}') {
      depth--;
      if (seen && depth === 0) return source.slice(idx, i + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

// ── 1. Port forwarding: both directions + plain-language UI ─────────────────

test('port forwarding supports both L (PC->server) and R (server->PC) directions', () => {
  assert.equal(parseRule({ listenPort: 8080, targetHost: '127.0.0.1', targetPort: 80 }).mode, 'L');
  assert.equal(parseRule({ mode: 'L', listenPort: 8080, targetHost: '127.0.0.1', targetPort: 80 }).mode, 'L');
  assert.equal(parseRule({ mode: 'R', listenPort: 18080, targetHost: '127.0.0.1', targetPort: 3000 }).mode, 'R');
  assert.equal(parseRule({ mode: 'remote', listenPort: 18080, targetHost: '127.0.0.1', targetPort: 3000 }).mode, 'R');
  assert.throws(() => parseRule({ mode: 'bogus', listenPort: 8080, targetHost: '127.0.0.1', targetPort: 80 }), { code: 'invalid_mode' });

  const ui = read('zephyr-one-port-forward-ui.js');
  assert.match(ui, /data-pf-dir="L"/);
  assert.match(ui, /data-pf-dir="R"/);
  assert.match(ui, /本机转服务器 \(-L\)/);
  assert.match(ui, /服务器转本机 \(-R\)/);
  assert.match(ui, /你电脑上的服务地址/);
  assert.match(ui, /values\.mode = currentMode;/);
  // Every Chinese UI key has an English mapping.
  assert.match(ui, /服务器转本机 \(-R\)': 'Server to Local \(-R\)'/);
});

// ── 2. No dark block flash between launch overlay and product page ──────────

test('embedded product page has NO boot curtain overlay and uses pure CSS first-frame background', () => {
  const appHtml = read('public/app.html');
  const lightLava = applyEmbeddedSurface(appHtml, { theme: 'light', palette: 'lava' }).html;
  assert.doesNotMatch(lightLava, /oneBootCurtain/, 'product HTML must NEVER contain a boot curtain that could cover the UI');
  assert.doesNotMatch(lightLava, /one-boot-dot/, 'no decorative loading dot overlay');
  assert.doesNotMatch(lightLava, /data-one-boot-script/, 'no timer/script curtain logic in product HTML');
  assert.ok(lightLava.includes('background-color:#f7f3ef!important'), 'first frame canvas aligned with launch via pure CSS');
  const stylesMap = {};
  for (const n of ['native-ui.css','style.css','zephyr-terminal-spec.css','remote-exec-tools.css','terminal-shortcut-settings.css','panel-pin.css','zephyr-one-embed.css']) {
    const fp = n === 'zephyr-one-embed.css' ? root + n : root + 'public/' + n;
    stylesMap[n] = fs.readFileSync(fp, 'utf8');
  }
  const inlineHtml = applyEmbeddedSurface(appHtml, { theme: 'light', palette: 'frost' }, stylesMap).html;
  assert.doesNotMatch(inlineHtml, /<link[^>]*rel="stylesheet"/, 'all head stylesheets inlined so CSS never lags behind first paint');
  assert.ok((inlineHtml.match(/data-one-inline-css=/g) || []).length >= 6, 'inlined stylesheets embedded in head');
  assert.doesNotMatch(inlineHtml, /oneBootCurtain/, 'still zero cover overlays');
  assert.doesNotMatch(lightLava, /await window\.zephyrOne\?\.invoke\?\.\("get_launch_appearance"\)/, 'no async theme bootstrap flash');
  assert.equal(applyEmbeddedSurface(lightLava, { theme: 'light', palette: 'lava' }).html, lightLava);

  const baseOnce = applyEmbeddedSurface(appHtml).html;
  assert.equal(applyEmbeddedSurface(baseOnce).html, baseOnce);

  // app.js init itself must still reveal normally without waiting on any curtain hook.
  const appJs = read('public/app.js');
  assert.match(appJs, /switchView\(restoredView, \{ instant: true \}\)/);
  assert.match(appJs, /switchView\('terminal', \{ instant: true \}\)/);
});

// ── 3. Terminal links open in OS default browser ────────────────────────────

test('Electron openExternalHttpUrl opens external http/https in default browser and refuses own origin and non-http schemes', () => {
  const main = read('zephyr_one/electron/main.mjs');
  const opened = [];
  const ctx = {
    shell: { openExternal: (u) => { opened.push(u); return Promise.resolve(); } },
    currentBaseUrl: () => 'http://127.0.0.1:40001',
    URL, String, Boolean,
  };
  vm.createContext(ctx);
  vm.runInContext(extractFunction(main, 'isOwnLoopbackOrigin') + '\n' + extractFunction(main, 'openExternalHttpUrl') + '\nthis.openExternalHttpUrl = openExternalHttpUrl;', ctx);

  assert.equal(ctx.openExternalHttpUrl('https://github.com/Lanlan13-14/zephyr'), true);
  assert.equal(ctx.openExternalHttpUrl('http://192.168.1.50:8080/admin'), true);
  assert.equal(ctx.openExternalHttpUrl('http://127.0.0.1:40001/app.html'), false, 'must not open own loopback origin externally');
  assert.equal(ctx.openExternalHttpUrl('javascript:alert(1)'), false);
  assert.equal(ctx.openExternalHttpUrl('file:///etc/passwd'), false);
  assert.deepEqual(opened, ['https://github.com/Lanlan13-14/zephyr', 'http://192.168.1.50:8080/admin']);

  assert.match(main, /window\.webContents\.setWindowOpenHandler\(\(\{ url \}\) => \{\s*openExternalHttpUrl\(url\);\s*return \{ action: 'deny' \};/);
  const terminalJs = read('public/terminal.js');
  assert.match(terminalJs, /function openTerminalLinkUrl\(href\)/);
  assert.match(terminalJs, /window\.zephyrOne\.openExternalUrl\(url\)/);
});

// ── 4. Right-click copy & paste work via native clipboard IPC ───────────────

test('preload and native-ui use main-process clipboard IPC instead of blocked navigator.clipboard', () => {
  const preload = read('zephyr_one/electron/preload.cjs');
  assert.match(preload, /readClipboardText\(\)/);
  assert.match(preload, /writeClipboardText\(text\)/);
  assert.match(preload, /openExternalUrl\(url\)/);
  assert.match(preload, /'one_clipboard_read_text'/);
  assert.match(preload, /'one_clipboard_write_text'/);

  const main = read('zephyr_one/electron/main.mjs');
  assert.match(main, /ipcMain\.handle\('one_clipboard_read_text'/);
  assert.match(main, /if \(!senderWindow\(event\)\) return '';/);
  assert.match(main, /clipboard\.readText\('clipboard'\)/);
  assert.match(main, /clipboard\.writeText\(String\(text/);

  const menu = read('public/native-ui.js');
  assert.match(menu, /window\.zephyrOne\.writeClipboardText\(valueString\)/);
  assert.match(menu, /window\.zephyrOne\.readClipboardText\(\)/);
  assert.match(menu, /if \(!openLink\(link\.href\)\) link\.click\(\)/);

  // Simulate writeClipboard preference order in a VM to prove native bridge works even when navigator.clipboard throws.
  const writeFn = extractFunction(menu, 'writeClipboard');
  let nativeWritten = '';
  const ctx = {
    window: { zephyrOne: { writeClipboardText: async (t) => { nativeWritten = t; return true; } } },
    navigator: { clipboard: { writeText: async () => { throw new Error('NotAllowedError'); } } },
    document: { createElement: () => ({}), body: { appendChild() {} } },
    String, Promise,
  };
  vm.createContext(ctx);
  const asyncStart = menu.lastIndexOf('async ', menu.indexOf('function writeClipboard('));
  const asyncFn = menu.slice(asyncStart, menu.indexOf(writeFn) + writeFn.length);
  vm.runInContext(asyncFn + '\nthis.writeClipboard = writeClipboard;', ctx);
  return ctx.writeClipboard('copied from terminal').then((ok) => {
    assert.equal(ok, true);
    assert.equal(nativeWritten, 'copied from terminal');
  });
});

// ── 5. Remote stage tabs overflow arrows ────────────────────────────────────

test('remote stage tabs bar renders left/right overflow arrows matching terminal topbar', () => {
  const appJs = read('public/app.js');
  const css = read('public/zephyr-terminal-spec.css');
  assert.match(appJs, /function ensureRemoteStageTabsScrollControls\(\)/);
  assert.match(appJs, /leftBtn\.className = 'topbar-scroll-btn left'/);
  assert.match(appJs, /rightBtn\.className = 'topbar-scroll-btn right'/);
  assert.match(appJs, /group\.classList\.toggle\('visible', overflow\)/);
  assert.match(appJs, /actions\.before\(group\)/);
  assert.match(appJs, /tabsEl\.scrollBy\(\{ left: step, behavior: 'smooth' \}\)/);
  assert.match(css, /#remoteStageToolbar > \.remote-stage-arrows\.visible\s*\{\s*display:\s*inline-flex;\s*\}/);
  assert.match(css, /#remoteStageToolbar > \.remote-stage-arrows[\s\S]*?flex:\s*0 0 auto\s*!important;/);
});

// ── 6. Skip SSH host fingerprint verification (one-time) ────────────────────

test('connection form offers one-time skip SSH host fingerprint verification end-to-end', () => {
  const html = read('public/app.html');
  assert.match(html, /id="connSkipHostKey"/);
  assert.doesNotMatch(html.match(/<input[^>]*id="connSkipHostKey"[^>]*>/)?.[0] || '', /\schecked\b/, 'checkbox must default unchecked');
  assert.match(html, /id="connectOnceBtn"/);
  assert.match(html, /服务器重装后指纹变了连不上时勾选/);

  const appJs = read('public/app.js');
  assert.match(appJs, /skipHostKeyVerify: effectiveSkip,/);
  assert.match(appJs, /if \(\$\('#connSkipHostKey'\)\) \$\('#connSkipHostKey'\)\.checked = false;/);

  const terminalJs = read('public/terminal.js');
  assert.match(terminalJs, /skipHostKeyVerify: params\.skipHostKeyVerify === true/);

  // Verify buildSSHConfig sets hostVerifier only when skipHostKeyVerify === true.
  const server = read('server.js');
  const cfgFn = extractFunction(server, 'buildSSHConfig');
  const ctx = {
    resolveSshKeyForConnection: (c) => c,
    console: { info() {} },
  };
  vm.createContext(ctx);
  vm.runInContext(cfgFn + '\nthis.buildSSHConfig = buildSSHConfig;', ctx);
  const base = { host: '1.2.3.4', username: 'root', port: 22, password: 'secret' };
  assert.equal(ctx.buildSSHConfig({ ...base }).hostVerifier, undefined);
  const hv = ctx.buildSSHConfig({ ...base, skipHostKeyVerify: true }).hostVerifier;
  assert.equal(typeof hv, 'function');
  assert.equal(hv(Buffer.from('any-key')), true, 'hostVerifier must accept any key when opted out');

  assert.match(server, /conn\.skipHostKeyVerify = msg\.skipHostKeyVerify === true;/);
});

test('localAppUrl keeps exact ?zephyrOne=1 query required by Windows smoke UI-ready marker verifier', () => {
  const runtime = read('zephyr_one/electron/runtime.mjs');
  assert.match(runtime, /const LOCAL_APP_PATH = '\/app\.html\?zephyrOne=1'/);
  assert.match(runtime, /ZEPHYR_ONE_LAUNCH_THEME: readLaunchAppearance\(userDataDir\)\.theme/);
  assert.match(runtime, /ZEPHYR_ONE_LAUNCH_PALETTE: readLaunchAppearance\(userDataDir\)\.palette/);
  const server = read('server.js');
  assert.match(server, /process\.env\.ZEPHYR_ONE_LAUNCH_THEME/);
});

test('prepareConnectionModalForm and updateProtocolFields execute without ReferenceError for every protocol', () => {
  const appJs = read('public/app.js');
  const fakeEl = () => ({
    value: 'SSH', textContent: '', innerHTML: '', checked: false, type: 'text', placeholder: '', required: false,
    dataset: {}, classList: { toggle() {}, add() {}, remove() {} },
    setAttribute() {}, closest() { return { classList: { toggle() {} } }; },
    options: [],
  });
  const el = () => {
    const e = fakeEl();
    if (elStore.has(e)) return elStore.get(e);
    return e;
  };
  const cache = new Map();
  const $ = (sel) => {
    if (!cache.has(sel)) {
      const item = fakeEl();
      item.value = sel === '#connProtocol' ? 'SSH' : (sel === '#connMode' ? 'direct' : '');
      cache.set(sel, item);
    }
    return cache.get(sel);
  };
  const ctx = {
    $, $$: () => [], document: { getElementById: (id) => $(`#${id}`), querySelector: $ },
    window: { __zephyrT: null },
    console: { debug() {}, warn() {}, error() {}, info() {} },
    localStorage: { getItem: () => null, setItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    connectionModalMode: 'create', connectionModalSource: 'dashboard', transientToken: '', transientHasCredential: false,
    editingId: null, editingSecretLoaded: false, editingConnectionSecretState: {},
    isTransientConnectionMode: () => false,
    setConnectionModalMode: () => {},
    setConnectionTestLatency: () => {},
    renderSshKeyOptions: () => {},
    setRouteMode: () => {},
    applyPasswordRevealIcon: () => {},
    updateRdpTouchSettingsUi: () => {},
    enhanceAllToggleSelects: () => {},
    syncToggleSelectFace: () => {},
    updateConnectionSecretRevealChrome: () => {},
    t: (s) => s, String, Number, Object, Array, Boolean,
    Math, Set,
    performance: { now: () => 0 },
  };
  vm.createContext(ctx);
  const code = extractFunction(appJs, 'updateProtocolFields') + '\n'
    + extractFunction(appJs, 'updateConnectionSecretRevealChrome').replace(/export /g, '') + '\n'
    + extractFunction(appJs, 'prepareConnectionModalForm') + '\n'
    + 'this.testRun = () => {\n'
    + '  prepareConnectionModalForm(null, { mode: "create" });\n'
    + '  for (const p of ["SSH", "RDP", "VNC", "TELNET"]) {\n'
    + '    $("#connProtocol").value = p;\n'
    + '    prepareConnectionModalForm({ id: "c1", protocol: p, host: "1.2.3.4", port: 22 }, { mode: "edit" });\n'
    + '  }\n'
    + '};\n'
    + 'this.testRun();';
  vm.runInContext(code, ctx, { timeout: 5000 });
});

test('stage buttons keep order sync input -> promote, scroll arrows sit left of sync input without overlapping', () => {
  const html = read('public/app.html');
  const iPro = html.indexOf('id="remotePromoteActiveBtn"');
  const iBc = html.indexOf('id="remoteBroadcastToggleBtn"');
  assert.ok(iBc > 0 && iPro > iBc, 'order in toolbar must be 同步输入 then 进入终端');
  const appJsStr = read('public/app.js');
  assert.match(appJsStr, /if \(actions\) actions\.before\(group\);/, 'arrow group inserted immediately before action buttons (left of sync input)');
  const cssStr = read('public/zephyr-terminal-spec.css');
  assert.match(cssStr, /#remoteStageToolbar > \.remote-stage-arrows\s*\{[\s\S]*?flex:\s*0 0 auto\s*!important;/);
  assert.doesNotMatch(cssStr, /#remoteStageToolbar > \.topbar-scroll-btn\s*\{\s*position:\s*absolute/, 'arrows must not be absolutely positioned over buttons');

  const css = read('public/zephyr-terminal-spec.css');
  assert.match(css, /#view-remote \.remote-stage-btn,[\s\S]*?border-radius:\s*7px\s*!important;/);
  assert.match(css, /html body\.app-body #remoteWorkspace > \.terminal-window\.remote-exec-window\s*\{[\s\S]*?clip-path:\s*inset\(0 round 14px\);/);
  const appJs = read('public/app.js');
  assert.match(appJs, /workspace\.querySelectorAll\('\.workspace-splitter'\)\.forEach\(\(node\) => node\.remove\(\)\)/);
});
