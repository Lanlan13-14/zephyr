import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeTheme, session, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { capabilities, unlock, unlockReason, unlockWindows } from './auth.mjs';
import {
  appendRuntimeLog,
  currentBaseUrl,
  currentCorePid,
  ensureStarted,
  localAppUrl,
  readLaunchAppearance,
  runtimeInfo,
  sessionCookie,
  shouldAutostart,
  stopRuntime,
  writeLaunchAppearance,
  writeUiReadyMarker,
} from './runtime.mjs';
import { createShellIdentity } from './shell-auth.mjs';
import { applyThemeIcon, completeQueuedUnlock, spawnPickerWatcher, spawnThemeWatcher, spawnUnlockWatcher } from './watchers.mjs';

/* Display build for About: marketing version plus the pre suffix
 * (0.1.20pre15). app.getVersion() is the marketing version only (0.1.20);
 * CI stamps the suffix on ZEPHYR_ONE_FULL_VERSION / ZEPHYR_ONE_PRERELEASE
 * via set-version.py (workflow passes tag + prerelease_label), and
 * runtime.mjs forwards both into the core. Stable builds have no suffix,
 * so this degrades to app.getVersion() exactly. */
function displayVersion() {
  const marketing = String(app.getVersion() || '').trim();
  const full = String(process.env.ZEPHYR_ONE_FULL_VERSION || '').trim();
  if (full) return full;
  const pre = String(process.env.ZEPHYR_ONE_PRERELEASE || '').trim().toLowerCase();
  if (/^pre\d+$/.test(pre) && marketing && !marketing.toLowerCase().endsWith(pre)) {
    return `${marketing}${pre}`;
  }
  return marketing;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const oneRoot = path.resolve(here, '..');
const identity = createShellIdentity();
const windowsRelease = process.platform === 'win32' && app.isPackaged;

let mainWindow = null;
let watchersStarted = false;
let enteringProduct = null;
let productEntered = false;

function emitRuntimeProgress(pct, message) {
  const payload = { pct: Number(pct) || 0, message: String(message || '') };
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('runtime_progress', payload);
}

/* Shell-local preferences (requireUnlock, syncServerUrl) live in a small JSON
 * file under userData rather than session-partitioned localStorage, so moving
 * the product into the launch window never drops the user's unlock toggle. */
function shellPrefsPath(userDataDir) {
  return path.join(userDataDir, 'zephyr-data', 'one-shell-preferences.json');
}

function readShellPreferences(userDataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(shellPrefsPath(userDataDir), 'utf8'));
    return {
      requireUnlock: raw?.requireUnlock === true,
      syncServerUrl: String(raw?.syncServerUrl || ''),
    };
  } catch { return null; }
}

function writeShellPreferences(userDataDir, prefs) {
  const next = {
    requireUnlock: prefs?.requireUnlock === true,
    syncServerUrl: String(prefs?.syncServerUrl || ''),
  };
  const target = shellPrefsPath(userDataDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(next, null, 2));
  return next;
}

/* One-time migration from the legacy launch window's default-session
 * localStorage. Read the Chromium LevelDB files directly in the main process:
 * values are stored as plain UTF-8 JSON strings (key zephyr_one.local.v2).
 * NEVER spawn a temporary BrowserWindow for this: sharing a renderer with
 * mainWindow and destroying it kills mainWindow's loadFile(). */
function migrateLegacyShellPreferencesSync(userDataDir) {
  if (readShellPreferences(userDataDir)) return;
  const levelDbDir = path.join(userDataDir, 'Local Storage', 'leveldb');
  let candidates = [];
  try {
    candidates = fs.readdirSync(levelDbDir)
      .filter((name) => name.endsWith('.log') || name.endsWith('.ldb'))
      .map((name) => path.join(levelDbDir, name));
  } catch { candidates = []; }
  for (const file of candidates) {
    try {
      const buf = fs.readFileSync(file);
      const text = buf.toString('utf8');
      const idx = text.lastIndexOf('"requireUnlock"');
      if (idx < 0) continue;
      const openBrace = text.lastIndexOf('{', idx);
      const closeBrace = text.indexOf('}', idx);
      if (openBrace < 0 || closeBrace < 0) continue;
      const parsed = JSON.parse(text.slice(openBrace, closeBrace + 1));
      writeShellPreferences(userDataDir, {
        requireUnlock: parsed?.requireUnlock === true,
        syncServerUrl: String(parsed?.syncServerUrl || ''),
      });
      return;
    } catch { /* try next file */ }
  }
  writeShellPreferences(userDataDir, { requireUnlock: false, syncServerUrl: '' });
}

function iconsDir() {
  if (app.isPackaged) return path.join(process.resourcesPath, 'runtime-icons');
  return path.join(oneRoot, 'platform_assets', 'desktop', 'runtime-icons');
}

function windowIconPath() {
  // Packaged assets live outside app.asar; bundle artwork is only a build input.
  if (app.isPackaged) return path.join(iconsDir(), 'zephyr-one-frost.png');
  return path.join(oneRoot, 'platform_assets', 'desktop', 'icons', process.platform === 'win32' ? 'icon.ico' : 'icon.png');
}

function preloadPath() {
  return path.join(here, 'preload.cjs');
}

function windowBackgroundColor() {
  const appearance = readLaunchAppearance(app.getPath('userData'));
  const light = appearance.theme === 'light';
  const map = {
    frost: light ? '#f5f5f7' : '#101114',
    lava: light ? '#f7f3ef' : '#100e0c',
    asagi: light ? '#f2f6f5' : '#090f0e',
    cyber: light ? '#f2f5f7' : '#090e12',
  };
  return map[appearance.palette] || map.frost;
}

function syncWindowBackground(window) {
  if (!window || window.isDestroyed()) return;
  try { window.setBackgroundColor(windowBackgroundColor()); } catch { /* window is closing */ }
}

function isOwnLoopbackOrigin(url, origin) {
  if (!origin) return false;
  try {
    const target = new URL(url);
    const own = new URL(origin);
    return target.origin === own.origin
      || ((target.hostname === '127.0.0.1' || target.hostname === 'localhost') && target.port === own.port);
  } catch { return true; }
}

function openExternalHttpUrl(url) {
  const text = String(url || '').trim();
  if (!text || /[\u0000-\u001f]/.test(text)) return false;
  let parsed = null;
  try { parsed = new URL(text); } catch { return false; }
  // Only http(s) can open in the OS browser; refuse our own loopback origin.
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  if (isOwnLoopbackOrigin(text, currentBaseUrl())) return false;
  shell.openExternal(parsed.href).catch(() => {});
  return true;
}

function createMainWindow() {
  // The launch overlay and the embedded product live in ONE native window.
  // Using two BrowserWindows forced a fullscreen re-creation on a fresh window
  // at desktop (top-left) coordinates, producing a visible flash/jump before
  // the OS finished switching Spaces/fullscreen. Keeping one window preserves
  // fullscreen/maximized state natively across the in-place loadURL().
  // webPreferences match the product window (dedicated cookie partition,
  // contextIsolation, no nodeIntegration, https-only external links).
  const mac = process.platform === 'darwin';
  const window = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 880,
    minHeight: 600,
    title: 'Zephyr One',
    show: false,
    autoHideMenuBar: true,
    backgroundColor: windowBackgroundColor(),
    icon: windowIconPath(),
    frame: mac,
    titleBarStyle: mac ? 'hiddenInset' : 'default',
    trafficLightPosition: mac ? { x: 14, y: 14 } : undefined,
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      partition: 'persist:zephyr-one',
    },
  });
  wireWindowChrome(window);
  window.webContents.setWindowOpenHandler(({ url }) => {
    openExternalHttpUrl(url);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, url) => {
    if (url === 'about:blank') return;
    const origin = currentBaseUrl();
    // Allow in-place navigation to the local core loopback origin; before the
    // runtime exists, allow the launch shell's own local/dev URL.
    if (origin && url.startsWith(origin)) return;
    event.preventDefault();
    if (productEntered) {
      openExternalHttpUrl(url);
      return;
    }
    {
      if (url.startsWith('file://') || (process.env.ELECTRON_RENDERER_URL && url.startsWith(process.env.ELECTRON_RENDERER_URL))) return;
    }
  });
  window.webContents.on('did-fail-load', (event) => {
    appendRuntimeLog(
      app.getPath('userData'),
      `window failed to load ${event.validatedURL || ''}: ${event.errorCode} ${event.errorDescription || ''}`,
    );
  });
  window.webContents.once('dom-ready', () => {
    if (window.isDestroyed()) return;
    window.show();
    window.webContents.send('zephyr-one:shown');
  });
  window.on('close', () => { app.quit(); });
  window.on('closed', () => { mainWindow = null; });
  return window;
}

async function startRuntime() {
  appendRuntimeLog(app.getPath('userData'), 'runtime_start command entered');
  const info = await ensureStarted({
    userDataDir: app.getPath('userData'),
    resourceDir: process.resourcesPath,
    appPath: app.getAppPath(),
    isPackaged: app.isPackaged,
    appVersion: app.getVersion(),
    shellSecret: identity.secret,
    shellInstance: identity.instance,
    onProgress: (pct, message) => emitRuntimeProgress(pct, message),
  });
  if (!watchersStarted) {
    spawnUnlockWatcher({ identity });
    spawnPickerWatcher({
      identity,
      dialog,
      getWindow: () => mainWindow,
    });
    spawnThemeWatcher({
      getWindows: () => [mainWindow].filter(Boolean),
      iconsDir: iconsDir(),
      persistAppearance: (appearance) => writeLaunchAppearance(app.getPath('userData'), appearance),
    });
    watchersStarted = true;
  }
  appendRuntimeLog(app.getPath('userData'), 'runtime_start command completed');
  return info;
}

async function restartProduct() {
  try { await stopRuntime(); } catch { /* best effort */ }
  productEntered = false;
  await startRuntime();
  return enterProduct();
}

async function enterProduct() {
  if (enteringProduct) return enteringProduct;
  enteringProduct = openProductWindow().finally(() => {
    enteringProduct = null;
  });
  return enteringProduct;
}

async function openProductWindow() {
  const info = runtimeInfo();
  if (!info.running || !info.baseUrl) {
    throw new Error('embedded product is not ready for trusted entry');
  }
  const window = mainWindow;
  if (!window || window.isDestroyed()) {
    throw new Error('Zephyr One main window is unavailable');
  }
  const cookie = sessionCookie();
  const oneSession = session.fromPartition('persist:zephyr-one', { cache: true });
  try {
    await oneSession.cookies.remove(cookie.url, cookie.name);
  } catch { /* first launch has nothing to remove */ }
  await oneSession.cookies.set(cookie);
  const target = localAppUrl(readLaunchAppearance(app.getPath('userData')));
  try {
    const health = await fetch(`${info.baseUrl.replace(/\/+$/, '')}/healthz`);
    const body = health.ok ? await health.json() : {};
    writeUiReadyMarker({
      nonce: process.env.ZEPHYR_ONE_UI_READY_NONCE || '',
      corePid: currentCorePid(),
      url: target,
      instanceId: body.instanceId || '',
    });
  } catch { /* smoke harness only */ }

  if (window.isDestroyed()) return info;
  // In-place navigation on the existing visible native window. Never create a
  // second window, never hide/show, and never call setFullScreen()/setBounds():
  // the OS keeps the current fullscreen Space / maximized state untouched.
  if (!productEntered || window.webContents.getURL() !== target) {
    await window.loadURL(target);
  }
  if (window.isDestroyed()) throw new Error('Zephyr One main window closed during entry');
  productEntered = true;
  window.webContents.send('zephyr-one:window-state', currentWindowState(window));
  return info;
}

function currentWindowState(window) {
  if (!window || window.isDestroyed()) {
    return { maximized: false, fullScreen: false, minimized: false };
  }
  const fullScreen = Boolean(window.isFullScreen?.() || window._zephyrWasFullScreen);
  const maximized = Boolean(window.isMaximized?.() || fullScreen || window._zephyrWasMaximized);
  const minimized = Boolean(window.isMinimized?.() || window._zephyrIsMinimized);
  return { maximized, fullScreen, minimized };
}

function recordNormalBounds(window) {
  if (!window || window.isDestroyed()) return;
  try {
    if (!window.isMaximized() && !window.isMinimized() && !window.isFullScreen()) {
      const b = window.getBounds();
      if (b && b.width > 0 && b.height > 0) {
        window._zephyrLastNormalBounds = { ...b };
      }
    }
  } catch { /* ignore */ }
}

// Page-drawn window buttons (Windows/Linux). The renderer asks; the main
// process owns the window, so the buttons can never act on the wrong one.
function wireWindowChrome(window) {
  recordNormalBounds(window);
  const send = () => {
    if (!window || window.isDestroyed()) return;
    try {
      window.webContents.send('zephyr-one:window-state', currentWindowState(window));
    } catch { /* ignore */ }
  };
  window.on('move', () => recordNormalBounds(window));
  window.on('resize', () => recordNormalBounds(window));
  window.on('maximize', () => {
    window._zephyrWasMaximized = true;
    send();
  });
  window.on('unmaximize', () => {
    if (!window.isMinimized()) window._zephyrWasMaximized = false;
    recordNormalBounds(window);
    send();
  });
  window.on('enter-full-screen', () => {
    window._zephyrWasFullScreen = true;
    send();
  });
  window.on('leave-full-screen', () => {
    window._zephyrWasFullScreen = false;
    recordNormalBounds(window);
    send();
  });
  window.on('minimize', () => {
    window._zephyrIsMinimized = true;
    send();
  });
  window.on('restore', () => {
    window._zephyrIsMinimized = false;
    send();
  });
  window.on('show', () => {
    if (!window.isMinimized()) window._zephyrIsMinimized = false;
    send();
  });
  window.webContents.on('did-finish-load', send);
}

function wireIpc() {
  ipcMain.handle('get_platform', () => ({
    os: process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux',
    arch: process.arch,
    // Native traffic lights exist only on macOS; everywhere else the page
    // draws the window buttons itself.
    windowControls: process.platform === 'darwin' ? 'native' : 'overlay',
    family: process.platform === 'win32' ? 'windows' : 'unix',
  }));
  /* Window-bound commands act only on the sender's own window.
   * event.senderFrame is the authoritative sender: a null frame or a frame
   * whose window is gone means the caller is not one of our windows, so the
   * handler refuses instead of touching the main window. */
  function senderWindow(event) {
    try {
      const window = BrowserWindow.fromWebContents(event.sender);
      if (!window || window.isDestroyed()) return null;
      return window;
    } catch { return null; }
  }
  ipcMain.handle('window_get_state', (event) => {
    const window = senderWindow(event);
    return currentWindowState(window);
  });
  ipcMain.handle('window_minimize', (event) => {
    const win = senderWindow(event);
    if (win) win._zephyrIsMinimized = true;
    senderWindow(event)?.minimize();
    return currentWindowState(win);
  });
  ipcMain.handle('window_toggle_maximize', (event) => {
    const window = senderWindow(event);
    if (!window) return { maximized: false, fullScreen: false, minimized: false };
    if (window.isFullScreen()) {
      window._zephyrWasFullScreen = false;
      window.setFullScreen(false);
    } else if (window.isMaximized()) {
      window._zephyrWasMaximized = false;
      window.unmaximize();
    } else {
      recordNormalBounds(window);
      window._zephyrWasMaximized = true;
      window.maximize();
    }
    return currentWindowState(window);
  });
  ipcMain.handle('window_close', (event) => {
    senderWindow(event)?.close();
  });
  /* macOS only. The traffic lights have to sit immediately left of the
   * product controls, which move as the window resizes, so the page measures
   * and reports the spot. A fixed trafficLightPosition cannot follow them. */
  ipcMain.handle('window_place_traffic_lights', (event, position) => {
    if (process.platform !== 'darwin') return;
    const window = senderWindow(event);
    const x = Math.round(Number(position?.x));
    const y = Math.round(Number(position?.y));
    if (!window || !Number.isFinite(x) || !Number.isFinite(y)) return;
    window.setWindowButtonPosition({ x: Math.max(0, x), y: Math.max(0, y) });
  });
  ipcMain.handle('get_app_version', () => displayVersion());
  ipcMain.handle('auth_capabilities', () => capabilities());
  /* System unlock must be modal to a real window (Chromium cui.hwndParent):
   * pass the caller's native handle so the OS dialog centers on One and
   * cannot be orphaned behind it. getNativeWindowHandle() is Electron-only;
   * failure degrades to 0, which the script treats as "no parent". */
  ipcMain.handle('auth_unlock', async (event, payload) => {
    let parentHwnd = 0;
    try {
      const window = BrowserWindow.fromWebContents(event.sender);
      const handle = window && !window.isDestroyed() ? window.getNativeWindowHandle() : null;
      if (handle) {
        const bytes = Buffer.from(handle);
        parentHwnd = bytes.length >= 4 ? bytes.readInt32LE(0) : Number(handle) || 0;
        if (!Number.isSafeInteger(parentHwnd) || parentHwnd < 0) parentHwnd = 0;
      }
    } catch { parentHwnd = 0; }
    if (process.platform === 'win32') {
      return unlockWindows(unlockReason(payload), { parentHwnd });
    }
    return unlock(unlockReason(payload));
  });
  ipcMain.handle('one_clipboard_read_text', (event) => {
    if (!senderWindow(event)) return '';
    return clipboard.readText('clipboard');
  });
  ipcMain.handle('one_clipboard_write_text', (event, text) => {
    if (!senderWindow(event)) return false;
    clipboard.writeText(String(text ?? '').slice(0, 16 * 1024 * 1024), 'clipboard');
    return true;
  });
  ipcMain.handle('one_shell_open_external', (event, url) => {
    if (!senderWindow(event)) return false;
    return openExternalHttpUrl(url);
  });
  ipcMain.handle('get_shell_preferences', () => readShellPreferences(app.getPath('userData')));
  ipcMain.handle('save_shell_preferences', (_event, prefs) => (
    writeShellPreferences(app.getPath('userData'), prefs)
  ));
  ipcMain.handle('get_launch_appearance', () => readLaunchAppearance(app.getPath('userData')));
  function setLaunchAppearance(appearance) {
    const next = writeLaunchAppearance(app.getPath('userData'), appearance);
    // Follow the resolved theme rather than system when autoTheme is on,
    // because appearance.theme already carries the resolved dark/light value.
    nativeTheme.themeSource = next.theme;
    syncWindowBackground(mainWindow);
    return next;
  }
  ipcMain.handle('set_launch_appearance', (_event, appearance) => setLaunchAppearance(appearance));
  ipcMain.handle('launch_appearance_changed', (_event, appearance) => setLaunchAppearance(appearance));
  ipcMain.handle('set_theme_icon', (_event, theme) => (
    applyThemeIcon([mainWindow].filter(Boolean), iconsDir(), theme)
  ));
  ipcMain.handle('runtime_start', () => startRuntime());
  ipcMain.handle('runtime_enter', () => enterProduct());
  ipcMain.handle('runtime_info', () => runtimeInfo());
  ipcMain.handle('runtime_stop', () => stopRuntime());
  ipcMain.handle('runtime_restart', () => restartProduct());
  ipcMain.handle('security_complete_unlock', (_event, payload) => completeQueuedUnlock({ identity, payload }));
}

app.setName('Zephyr One');
app.setAppUserModelId('com.zephyr.one');
app.setPath('userData', path.join(app.getPath('appData'), 'com.zephyr.one'));

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app.whenReady().then(async () => {
    /* Match Chromium's preferred scheme with the saved Zephyr appearance
     * before either renderer queries it. Do not let OS dark/light override a
     * manually selected product theme. */
    const appearance = readLaunchAppearance(app.getPath('userData'));
    nativeTheme.themeSource = appearance.autoTheme ? 'system' : appearance.theme;
    wireIpc();
    /* Default-deny permission requests from loaded content. The loopback
     * product never needs device permissions; the shell grants none, so a
     * compromised renderer cannot escalate into notifications/media. */
    try {
      session.fromPartition('persist:zephyr-one').setPermissionRequestHandler(
        (_webContents, _permission, callback) => callback(false),
      );
      session.defaultSession.setPermissionRequestHandler(
        (_webContents, _permission, callback) => callback(false),
      );
    } catch { /* sessions may be unavailable in smoke harnesses */ }
    try { migrateLegacyShellPreferencesSync(app.getPath('userData')); } catch { /* ignore */ }
    mainWindow = createMainWindow();
    const index = path.join(oneRoot, 'index.html');
    if (app.isPackaged) {
      await mainWindow.loadFile(path.join(app.getAppPath(), 'dist', 'index.html'));
    } else if (process.env.ELECTRON_RENDERER_URL) {
      await mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
    } else {
      await mainWindow.loadFile(index);
    }

    /* Show the overlay first, then start Node. enterProduct still waits for
     * the core, so first paint is never the black product window. Joining the
     * renderer runtime_enter keeps a single Node and a single UI-ready marker. */
    if (shouldAutostart(process.env.ZEPHYR_ONE_AUTOSTART_RUNTIME, windowsRelease)) {
      startRuntime()
        .then(() => enterProduct())
        .catch((error) => {
          appendRuntimeLog(app.getPath('userData'), `runtime start failed: ${error.message}`);
        });
    }
  }).catch((error) => {
    try {
      appendRuntimeLog(app.getPath('userData'), `fatal startup error: ${error?.stack || error?.message || error}`);
    } catch { /* ignore */ }
    app.exit(1);
  });
}

app.on('window-all-closed', () => {
  app.quit();
});

app.on('before-quit', () => {
  stopRuntime().catch(() => {});
});
