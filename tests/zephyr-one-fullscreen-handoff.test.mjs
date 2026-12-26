import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const mainSource = fs.readFileSync(new URL('../zephyr_one/electron/main.mjs', import.meta.url), 'utf8');

function extractFunction(source, name) {
  const idx = source.indexOf(`function ${name}(`);
  assert.ok(idx >= 0, `${name} must exist`);
  const asyncAt = source.lastIndexOf('async ', idx);
  const begin = (asyncAt >= 0 && idx - asyncAt === 6) ? asyncAt : idx;
  let depth = 0;
  let seen = false;
  for (let i = begin; i < source.length; i++) {
    if (source[i] === '{') { depth++; seen = true; }
    else if (source[i] === '}') {
      depth--;
      if (seen && depth === 0) return source.slice(begin, i + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

function makeMainWindow({ fullScreen = false, maximized = false } = {}) {
  const calls = [];
  return {
    _url: 'file:///app/index.html',
    _fullScreen: fullScreen,
    _maximized: maximized,
    _visible: true,
    _destroyed: false,
    calls,
    isDestroyed() { return this._destroyed; },
    isFullScreen() { return this._fullScreen; },
    isMaximized() { return this._maximized; },
    isMinimized() { return false; },
    isVisible() { return this._visible; },
    webContents: {
      getURL() { return win._url; },
      send(...args) { calls.push(['send', ...args]); },
    },
    async loadURL(url) { this._url = url; calls.push(['loadURL', url]); },
    show() { this._visible = true; calls.push(['show']); },
    hide() { this._visible = false; calls.push(['hide']); },
    focus() { calls.push(['focus']); },
    setFullScreen(v) { this._fullScreen = v; calls.push(['setFullScreen', v]); },
    maximize() { this._maximized = true; calls.push(['maximize']); },
    setBounds(b) { calls.push(['setBounds', b]); },
  };
}
let win;

function loadOpenProductWindow({ initialMainWindow, runtimeReady = true }) {
  win = initialMainWindow;
  const sentCookies = [];
  const code = [
    extractFunction(mainSource, 'currentWindowState'),
    extractFunction(mainSource, 'openProductWindow'),
  ].join('\n\n') + '\nthis.openProductWindow = openProductWindow;';

  const ctx = {
    mainWindow: win,
    productEntered: false,
    runtimeInfo: () => (runtimeReady ? { running: true, baseUrl: 'http://127.0.0.1:40123' } : { running: false, baseUrl: '' }),
    sessionCookie: () => ({ url: 'http://127.0.0.1:40123', name: 'zephyr_sid', value: 'abc' }),
    session: {
      fromPartition: (name) => {
        assert.equal(name, 'persist:zephyr-one');
        return {
          cookies: {
            remove: async () => {},
            set: async (c) => { sentCookies.push(c); },
          },
        };
      },
    },
    localAppUrl: () => 'http://127.0.0.1:40123/app.html?zephyrOne=1',
    currentBaseUrl: () => 'http://127.0.0.1:40123',
    currentCorePid: () => 1234,
    writeUiReadyMarker: () => {},
    fetch: async () => ({ ok: false }),
    process: { env: {} },
    app: { getPath: () => '/tmp/userdata' },
    readLaunchAppearance: () => ({ theme: 'dark', palette: 'frost' }),
    Promise,
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return { openProductWindow: ctx.openProductWindow, sentCookies };
}

test('fullscreen launch navigates the SAME native window in place without touching fullscreen, size, show or hide', async () => {
  const main = makeMainWindow({ fullScreen: true, maximized: true });
  const { openProductWindow, sentCookies } = loadOpenProductWindow({ initialMainWindow: main });

  const info = await openProductWindow();
  assert.equal(info.baseUrl, 'http://127.0.0.1:40123');
  assert.equal(win, main, 'mainWindow identity must never change');
  assert.equal(main.isFullScreen(), true, 'fullscreen must stay true throughout entry');
  assert.equal(main.isMaximized(), true);
  assert.equal(main._url, 'http://127.0.0.1:40123/app.html?zephyrOne=1');
  assert.equal(sentCookies.length, 1);

  // Must NEVER touch window geometry or visibility/fullscreen during handoff.
  assert.deepEqual(main.calls.filter((c) => c[0] !== 'loadURL' && c[0] !== 'send'), []);
  assert.equal(main.calls.filter((c) => c[0] === 'loadURL').length, 1);
});

test('normal and maximized launch windows also navigate without windowed size flashes', async () => {
  for (const init of [{ fullScreen: false, maximized: true }, { fullScreen: false, maximized: false }]) {
    const main = makeMainWindow(init);
    const { openProductWindow } = loadOpenProductWindow({ initialMainWindow: main });
    await openProductWindow();
    assert.equal(main.isFullScreen(), init.fullScreen);
    assert.equal(main.isMaximized(), init.maximized);
    assert.deepEqual(main.calls.filter((c) => c[0] !== 'loadURL' && c[0] !== 'send'), []);
  }
});

test('legacy localStorage unlock preference is migrated from LevelDB files without creating any extra BrowserWindow', () => {
  const files = new Map();
  const fakeBuf = Buffer.from('.....\u0001_zephyr_one.local.v2\u0001{"requireUnlock":true,"syncServerUrl":"https://main.example.com"}.....', 'utf8');
  const ctx = {
    path,
    fs: {
      readdirSync: () => ['000003.log'],
      readFileSync: (p) => {
        if (String(p).endsWith('one-shell-preferences.json')) {
          if (!files.has(p)) throw new Error('ENOENT');
          return files.get(p);
        }
        return fakeBuf;
      },
      writeFileSync: (p, content) => { files.set(p, String(content)); },
      mkdirSync: () => {},
    },
    writeShellPreferences: null,
    JSON, String, path,
  };
  vm.createContext(ctx);
  vm.runInContext([
    extractFunction(mainSource, 'shellPrefsPath'),
    extractFunction(mainSource, 'readShellPreferences'),
    extractFunction(mainSource, 'writeShellPreferences'),
    extractFunction(mainSource, 'migrateLegacyShellPreferencesSync'),
  ].join('\n\n') + '\nthis.migrateSync = migrateLegacyShellPreferencesSync; this.readPrefs = readShellPreferences;', ctx);

  ctx.migrateSync('/userdata');
  const prefs = ctx.readPrefs('/userdata');
  assert.equal(prefs.requireUnlock, true, 'requireUnlock must be preserved from LevelDB log');
  assert.equal(prefs.syncServerUrl, 'https://main.example.com');
});

test('renderer persists requireUnlock through shell preference IPC and loads them before boot() runs', () => {
  const renderer = fs.readFileSync(new URL('../zephyr_one/src/main.js', import.meta.url), 'utf8');
  assert.match(renderer, /function loadShellPreferences\(\)/);
  assert.match(renderer, /safeInvoke\('get_shell_preferences'\)/);
  assert.match(renderer, /desktopInvoke\('save_shell_preferences', payload\)/);
  const loadAt = renderer.indexOf('await loadShellPreferences();');
  const startAt = renderer.lastIndexOf('await startAndEnter();');
  assert.ok(loadAt >= 0 && startAt > loadAt, 'preferences must be loaded before checking requireUnlock');
});

test('entire Electron main process creates exactly ONE BrowserWindow; window-all-closed quits unconditionally', () => {
  assert.equal(mainSource.match(/new BrowserWindow\(/g)?.length, 1, 'no temporary/migration/product windows allowed');
  assert.match(mainSource, /app\.on\('window-all-closed', \(\) => \{\s*app\.quit\(\);\s*\}\)/);
  assert.doesNotMatch(mainSource, /shellPrefsMigrationPromise|migratingShellPrefs/);
});

test('createMainWindow() actually executes end-to-end without ReferenceError (catches missing helper definitions)', () => {
  const fns = [
    'iconsDir', 'windowIconPath', 'preloadPath', 'windowBackgroundColor',
    'syncWindowBackground', 'createMainWindow',
  ];
  const listeners = {};
  const fakeWin = {
    webContents: {
      once: () => {}, on: () => {}, send: () => {},
      setWindowOpenHandler: () => {},
    },
    on: (ev, fn) => { listeners[ev] = fn; },
    isDestroyed: () => false,
    show: () => {},
  };
  const ctx = {
    app: { isPackaged: false, quit: () => {}, getPath: () => '/userdata' },
    BrowserWindow: function MockBrowserWindow(opts) { fakeWin.opts = opts; return fakeWin; },
    process: { platform: 'win32', env: {} },
    path, here: '/app/electron', oneRoot: '/app',
    currentBaseUrl: () => '',
    readLaunchAppearance: () => ({ theme: 'dark' }),
    wireWindowChrome: () => {},
    appendRuntimeLog: () => {},
    productEntered: false,
    console,
  };
  // Also mock shell.openExternal referenced by setWindowOpenHandler closure
  ctx.shell = { openExternal: () => Promise.resolve() };
  vm.createContext(ctx);
  vm.runInContext(fns.map((n) => extractFunction(mainSource, n)).join('\n\n') + '\nthis.createMainWindow = createMainWindow;', ctx);
  const w = ctx.createMainWindow();
  assert.equal(w, fakeWin, 'createMainWindow must construct and return BrowserWindow');
  assert.ok(fakeWin.opts.icon.includes('icon.ico'), 'icon path resolved via windowIconPath()');
  assert.ok(fakeWin.opts.webPreferences.preload.endsWith('preload.cjs'), 'preload resolved via preloadPath()');
  assert.equal(fakeWin.opts.backgroundColor, '#101114', 'background via windowBackgroundColor()');
  assert.equal(fakeWin.opts.webPreferences.sandbox, true);
  assert.equal(fakeWin.opts.webPreferences.partition, 'persist:zephyr-one');
});
