import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const mainSource = fs.readFileSync(new URL('../zephyr_one/electron/main.mjs', import.meta.url), 'utf8');

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist`);
  const asyncStart = source.lastIndexOf('async ', start);
  const begin = (asyncStart >= 0 && start - asyncStart === 6) ? asyncStart : start;
  let depth = 0;
  let seenBrace = false;
  for (let i = begin; i < source.length; i++) {
    if (source[i] === '{') { depth++; seenBrace = true; }
    else if (source[i] === '}') {
      depth--;
      if (seenBrace && depth === 0) return source.slice(begin, i + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

function makeFakeWindow({ fullScreen = false, maximized = false, visible = false, bounds = { x: 50, y: 40, width: 1100, height: 760 } } = {}) {
  const listeners = new Map();
  const calls = [];
  const win = {
    _fullScreen: fullScreen,
    _maximized: maximized,
    _visible: visible,
    _minimized: false,
    _destroyed: false,
    _bounds: { ...bounds },
    calls,
    on(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, new Set()); listeners.get(ev).add(fn); return this; },
    once(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      const wrap = (...args) => { win.removeListener(ev, wrap); fn(...args); };
      listeners.get(ev).add(wrap);
      return this;
    },
    removeListener(ev, fn) { listeners.get(ev)?.delete(fn); return this; },
    emit(ev) { for (const fn of [...(listeners.get(ev) || [])]) fn(); },
    isDestroyed() { return this._destroyed; },
    isFullScreen() { return this._fullScreen; },
    isMaximized() { return this._maximized; },
    isMinimized() { return this._minimized; },
    isVisible() { return this._visible; },
    getBounds() { return { ...this._bounds }; },
    getNormalBounds() { return { ...this._bounds }; },
    setBounds(b) { this._bounds = { ...b }; calls.push(['setBounds', b]); },
    setFullScreen(v) { this._requestedFullScreen = v; calls.push(['setFullScreen', v]); },
    maximize() { this._requestedMaximize = true; calls.push(['maximize']); },
    unmaximize() { calls.push(['unmaximize']); },
    minimize() { this._minimized = true; calls.push(['minimize']); },
    show() { this._visible = true; calls.push(['show']); },
    showInactive() { this._visible = true; calls.push(['showInactive']); },
    focus() { calls.push(['focus']); },
    webContents: { send(...args) { calls.push(['send', ...args]); } },
  };
  return win;
}

function loadTransfer() {
  const code = [
    extractFunction(mainSource, 'currentWindowState'),
    extractFunction(mainSource, 'waitForWindowState'),
    extractFunction(mainSource, 'transferWindowStateAndPresent'),
  ].join('\n\n') + '\nthis.transferWindowStateAndPresent = transferWindowStateAndPresent;';
  const ctx = {
    setTimeout, clearTimeout, setInterval, clearInterval, Promise,
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return ctx.transferWindowStateAndPresent;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('fullscreen launch hands over to a hidden fullscreen target before showing it (no fullscreen jump)', async () => {
  const transfer = loadTransfer();
  const launch = makeFakeWindow({ fullScreen: true, maximized: true, visible: true });
  launch._zephyrWasFullScreen = true;
  launch._zephyrWasMaximized = true;
  launch._zephyrLastNormalBounds = { x: 120, y: 80, width: 1200, height: 800 };
  const product = makeFakeWindow({ fullScreen: false, maximized: false, visible: false });

  const pending = transfer(launch, product);
  assert.equal(typeof pending?.then, 'function', 'transfer must be awaitable');

  await sleep(20);
  // Still waiting for the OS fullscreen transition while hidden.
  assert.equal(product.calls.some((c) => c[0] === 'show'), false, 'must not show a windowed product frame before fullscreen settles');
  assert.deepEqual(product.calls.find((c) => c[0] === 'setFullScreen'), ['setFullScreen', true]);
  assert.deepEqual(product._bounds, { x: 120, y: 80, width: 1200, height: 800 }, 'restore normal bounds for later exit-fullscreen');

  // OS finishes entering fullscreen while target is still hidden.
  product._fullScreen = true;
  product._bounds = { x: 0, y: 0, width: 1920, height: 1080 };
  product.emit('enter-full-screen');
  await pending;

  const showIndex = product.calls.findIndex((c) => c[0] === 'show');
  const fsIndex = product.calls.findIndex((c) => c[0] === 'setFullScreen');
  assert.ok(fsIndex >= 0 && showIndex > fsIndex, 'setFullScreen(true) must be issued before show()');
  assert.equal(product.isFullScreen(), true);
  assert.equal(product.isVisible(), true);
});

test('maximized launch maximizes the hidden target before presenting it', async () => {
  const transfer = loadTransfer();
  const launch = makeFakeWindow({ fullScreen: false, maximized: true, visible: true });
  launch._zephyrWasMaximized = true;
  const product = makeFakeWindow({ visible: false });

  const pending = transfer(launch, product);
  await sleep(20);
  assert.equal(product.calls.some((c) => c[0] === 'show'), false, 'must not show before maximize settles');
  product._maximized = true;
  product.emit('maximize');
  await pending;
  const maxIndex = product.calls.findIndex((c) => c[0] === 'maximize');
  const showIndex = product.calls.findIndex((c) => c[0] === 'show');
  assert.ok(maxIndex >= 0 && showIndex > maxIndex);
});

test('handoff resolves via bounded fallback if a platform emits no fullscreen event for a hidden window', async () => {
  const transfer = loadTransfer();
  const launch = makeFakeWindow({ fullScreen: true, visible: true });
  const product = makeFakeWindow({ visible: false });
  const pending = transfer(launch, product);
  setTimeout(() => { product._fullScreen = true; }, 60);
  await pending;
  assert.equal(product.isFullScreen(), true);
  assert.equal(product.isVisible(), true);
});

test('openProductWindow awaits transfer before hiding the launch window', () => {
  const start = mainSource.indexOf('async function openProductWindow()');
  const end = mainSource.indexOf('function currentWindowState(', start);
  const body = mainSource.slice(start, end);
  const loadAt = body.indexOf('await productWindow.loadURL(target)');
  const transferAt = body.indexOf('await transferWindowStateAndPresent(stateSourceWindow, productWindow)');
  const hideAt = body.indexOf('mainWindow.hide()');
  assert.ok(loadAt >= 0 && transferAt > loadAt && hideAt > transferAt, 'load -> await transfer -> hide launch window');
});
