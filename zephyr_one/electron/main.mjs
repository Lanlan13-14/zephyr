import { app, BrowserWindow, dialog, ipcMain, nativeTheme, session, shell } from 'electron';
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
let productWindow = null;
let watchersStarted = false;
let enteringProduct = null;

function emitRuntimeProgress(pct, message) {
  const payload = { pct: Number(pct) || 0, message: String(message || '') };
  for (const window of [mainWindow, productWindow]) {
    if (!window || window.isDestroyed()) continue;
    window.webContents.send('runtime_progress', payload);
  }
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
  return appearance.theme === 'light' ? '#f5f5f7' : '#101114';
}

function syncWindowBackground(window) {
  if (!window || window.isDestroyed()) return;
  try { window.setBackgroundColor(windowBackgroundColor()); } catch { /* window is closing */ }
}

function createMainWindow() {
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
    },
  });
  wireWindowChrome(window);
  /* The overlay's CSS animation starts when the document loads. A hidden
   * window still loads, so waiting for ready-to-show lets the blossom finish
   * before the user ever sees the window. Show as soon as the DOM exists,
   * then let the renderer restart the sequence on zephyr-one:shown. */
  window.webContents.once('dom-ready', () => {
    if (window.isDestroyed()) return;
    window.show();
    window.webContents.send('zephyr-one:shown');
  });
  window.on('closed', () => {
    mainWindow = null;
  });
  return window;
}

function createProductWindow() {
  // macOS keeps the native traffic lights, inset into the page header.
  // Windows and Linux drop the OS title bar: the page header is the window
  // chrome. It stays hidden until transferWindowStateAndPresent settles.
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
      sandbox: false,
      partition: 'persist:zephyr-one',
    },
  });
  wireWindowChrome(window);
  window.webContents.setWindowOpenHandler(({ url }) => {
    /* The product window may only ever show the loopback core origin.
     * External pages (help, releases) open in the OS browser via
     * shell.openExternal; anything else is denied without launching. */
    const origin = currentBaseUrl();
    if (origin && url.startsWith(origin)) {
      return { action: 'deny' };
    }
    if (url.startsWith('https://')) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, url) => {
    const origin = currentBaseUrl();
    if (!origin) return;
    if (url === 'about:blank') return;
    if (!url.startsWith(origin)) event.preventDefault();
  });
  window.webContents.on('did-fail-load', (event) => {
    appendRuntimeLog(
      app.getPath('userData'),
      `product window failed to load ${event.validatedURL || ''}: ${event.errorCode} ${event.errorDescription || ''}`,
    );
  });
  window.on('close', () => {
    app.quit();
  });
  window.on('closed', () => {
    productWindow = null;
  });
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
      getWindow: () => productWindow || mainWindow,
    });
    spawnThemeWatcher({
      getWindows: () => [mainWindow, productWindow].filter(Boolean),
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
  if (!productWindow || productWindow.isDestroyed()) {
    productWindow = createProductWindow();
  }
  const cookie = sessionCookie();
  const oneSession = session.fromPartition('persist:zephyr-one', { cache: true });
  try {
    await oneSession.cookies.remove(cookie.url, cookie.name);
  } catch { /* first launch has nothing to remove */ }
  await oneSession.cookies.set(cookie);
  const target = localAppUrl();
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
  const stateSourceWindow = (!productWindow._zephyrPresentedOnce && mainWindow && !mainWindow.isDestroyed())
    ? mainWindow
    : productWindow;
  await productWindow.loadURL(target);
  await transferWindowStateAndPresent(stateSourceWindow, productWindow);
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow !== productWindow) mainWindow.hide();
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

function waitForWindowState(targetWindow, predicate, eventNames, timeoutMs = 2000) {
  if (!targetWindow || targetWindow.isDestroyed() || predicate()) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let poll = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (poll) clearInterval(poll);
      for (const name of eventNames) targetWindow.removeListener(name, finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    for (const name of eventNames) targetWindow.once(name, finish);
    // Polling covers platforms where maximize/fullscreen state settles without
    // a discrete event on a still-hidden window.
    poll = setInterval(() => {
      if (!targetWindow || targetWindow.isDestroyed() || predicate()) finish();
    }, 25);
    if (typeof poll.unref === 'function') poll.unref();
  });
}

async function transferWindowStateAndPresent(sourceWindow, targetWindow) {
  if (!targetWindow || targetWindow.isDestroyed()) return;
  const src = sourceWindow && !sourceWindow.isDestroyed() ? sourceWindow : targetWindow;
  const st = currentWindowState(src);
  let normalBounds = src._zephyrLastNormalBounds || null;
  if (!normalBounds) {
    try {
      normalBounds = typeof src.getNormalBounds === 'function' ? src.getNormalBounds() : src.getBounds();
    } catch { normalBounds = null; }
  }
  if (normalBounds && normalBounds.width > 0 && normalBounds.height > 0 && src !== targetWindow) {
    try {
      targetWindow.setBounds(normalBounds);
      targetWindow._zephyrLastNormalBounds = { ...normalBounds };
    } catch { /* ignore */ }
  }
  targetWindow._zephyrWasMaximized = st.maximized && !st.fullScreen;
  targetWindow._zephyrWasFullScreen = st.fullScreen;
  targetWindow._zephyrIsMinimized = st.minimized;
  targetWindow._zephyrPresentedOnce = true;

  // Apply display state while targetWindow is still hidden. Showing first and
  // calling setFullScreen()/maximize() afterwards paints a windowed frame and
  // then visibly jumps to fullscreen as the OS finishes the transition.
  if (st.fullScreen) {
    if (!targetWindow.isFullScreen()) {
      targetWindow.setFullScreen(true);
      await waitForWindowState(targetWindow, () => targetWindow.isFullScreen(), ['enter-full-screen']);
    }
  } else if (st.maximized && !targetWindow.isMinimized()) {
    if (!targetWindow.isMaximized()) {
      targetWindow.maximize();
      await waitForWindowState(targetWindow, () => targetWindow.isMaximized(), ['maximize']);
    }
  }

  if (targetWindow.isDestroyed()) return;
  if (st.minimized) {
    if (st.fullScreen || st.maximized) {
      targetWindow.once('restore', () => {
        if (targetWindow.isDestroyed()) return;
        if (st.fullScreen && !targetWindow.isFullScreen()) targetWindow.setFullScreen(true);
        else if (st.maximized && !targetWindow.isMaximized()) targetWindow.maximize();
        try {
          targetWindow.webContents.send('zephyr-one:window-state', currentWindowState(targetWindow));
        } catch { /* ignore */ }
      });
    }
    if (!targetWindow.isMinimized()) {
      try { targetWindow.showInactive(); } catch { /* ignore */ }
      targetWindow.minimize();
    }
  } else {
    if (!targetWindow.isVisible()) targetWindow.show();
    targetWindow.focus();
    // Re-assert after show for platforms that drop state on first visibility.
    if (st.fullScreen && !targetWindow.isFullScreen()) targetWindow.setFullScreen(true);
    else if (st.maximized && !st.fullScreen && !targetWindow.isMaximized()) targetWindow.maximize();
  }
  try {
    targetWindow.webContents.send('zephyr-one:window-state', currentWindowState(targetWindow));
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
   * handler refuses instead of touching mainWindow/productWindow. */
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
  ipcMain.handle('get_launch_appearance', () => readLaunchAppearance(app.getPath('userData')));
  function setLaunchAppearance(appearance) {
    const next = writeLaunchAppearance(app.getPath('userData'), appearance);
    nativeTheme.themeSource = next.autoTheme ? 'system' : next.theme;
    syncWindowBackground(mainWindow);
    syncWindowBackground(productWindow);
    return next;
  }
  ipcMain.handle('set_launch_appearance', (_event, appearance) => setLaunchAppearance(appearance));
  ipcMain.handle('launch_appearance_changed', (_event, appearance) => setLaunchAppearance(appearance));
  ipcMain.handle('set_theme_icon', (_event, theme) => (
    applyThemeIcon([mainWindow, productWindow].filter(Boolean), iconsDir(), theme)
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
    const window = productWindow || mainWindow;
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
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
  });
}

app.on('window-all-closed', () => {
  app.quit();
});

app.on('before-quit', () => {
  stopRuntime().catch(() => {});
});
