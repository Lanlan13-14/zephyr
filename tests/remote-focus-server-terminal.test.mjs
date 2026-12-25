import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const appJs = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const specCss = fs.readFileSync(new URL('../public/zephyr-terminal-spec.css', import.meta.url), 'utf8');

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist`);
  let depth = 0;
  let seenBrace = false;
  for (let i = start; i < source.length; i++) {
    if (source[i] === '{') { depth++; seenBrace = true; }
    else if (source[i] === '}') {
      depth--;
      if (seenBrace && depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

const FN_NAMES = [
  'resolveRemoteSessionForServer',
  'findRemoteWorkspaceScroller',
  'alignRemoteElementInScroller',
  'alignRemoteStageTabInBar',
  'estimateUnmountedRemoteOffset',
  'focusServerTerminal',
];

function createEnvironment({ tabCount = 5, singleColumn = true } = {}) {
  let now = 1000;
  const rafQueue = [];
  const timers = [];
  const windowListeners = new Map();
  const roInstances = [];
  const scrollCalls = { workspace: [], tabs: [] };

  function makeElement({ top = 0, left = 0, width = 800, height = 300 } = {}) {
    const el = {
      _rect: { top, left, width, height, bottom: top + height, right: left + width },
      isConnected: true,
      style: { scrollMarginTop: '', scrollMarginBottom: '' },
      dataset: {},
      children: [],
      parentElement: null,
      scrollTop: 0,
      scrollLeft: 0,
      scrollHeight: height,
      scrollWidth: width,
      clientHeight: height,
      clientWidth: width,
      classList: { contains: () => false },
      getBoundingClientRect() { return { ...this._rect, bottom: this._rect.top + this._rect.height, right: this._rect.left + this._rect.width }; },
      scrollTo(opts) {
        if (opts && typeof opts === 'object') {
          if (opts.top !== undefined) this.scrollTop = opts.top;
          if (opts.left !== undefined) this.scrollLeft = opts.left;
        }
        this._lastScrollTo = opts;
      },
      contains(node) {
        for (let p = node; p; p = p.parentElement) if (p === el) return true;
        return false;
      },
      querySelectorAll() { return []; },
      addEventListener() {},
      removeEventListener() {},
    };
    return el;
  }

  const workspace = makeElement({ top: 120, left: 320, width: singleColumn ? 500 : 1400, height: 620 });
  workspace.clientHeight = 620;
  workspace.scrollHeight = 620;
  workspace.scrollTo = (opts) => {
    scrollCalls.workspace.push(opts);
    if (opts.top !== undefined) workspace.scrollTop = opts.top;
  };
  workspace.classList = { contains: () => false };

  const tabsEl = makeElement({ top: 64, left: 320, width: 480, height: 44 });
  tabsEl.clientWidth = 480;
  tabsEl.scrollWidth = 1100;
  tabsEl.scrollTo = (opts) => {
    scrollCalls.tabs.push(opts);
    if (opts.left !== undefined) tabsEl.scrollLeft = opts.left;
  };

  const tabButtons = [];
  const sessions = new Map();
  for (let i = 0; i < tabCount; i++) {
    const id = `tab-${i + 1}`;
    const left = tabsEl._rect.left + i * 215;
    const btn = makeElement({ top: 72, left, width: 200, height: 28 });
    btn.dataset.remoteTab = id;
    tabButtons.push(btn);
    const card = makeElement({ top: workspace._rect.top + i * 312, left: 332, width: workspace._rect.width - 24, height: 300 });
    card.dataset.remoteTab = id;
    const session = {
      id,
      connectionId: `srv-${i + 1}`,
      status: 'connected',
      element: card,
      frame: { contentWindow: {} },
    };
    sessions.set(id, session);
  }
  tabsEl.scrollWidth = tabCount * 215;
  tabsEl.querySelectorAll = (sel) => (sel.includes('data-remote-tab') ? tabButtons : []);
  workspace.scrollHeight = tabCount * 312;

  const win = {
    getComputedStyle(el) {
      if (el === workspace) return { overflowY: 'auto', rowGap: '12px', gap: '12px', gridAutoRows: '300px' };
      return { overflowY: 'hidden', scrollMarginTop: el.style.scrollMarginTop || '14px', scrollMarginBottom: el.style.scrollMarginBottom || '14px' };
    },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { windowListeners.get(type)?.delete(fn); },
    requestAnimationFrame(fn) { rafQueue.push(fn); return rafQueue.length; },
    cancelAnimationFrame(id) { if (id > 0) rafQueue[id - 1] = null; },
    setTimeout(fn, ms) { const item = { fn, at: now + ms }; timers.push(item); return item; },
    clearTimeout(item) { const i = timers.indexOf(item); if (i >= 0) timers.splice(i, 1); },
    matchMedia: () => ({ matches: false }),
  };

  class MockResizeObserver {
    constructor(cb) { this.cb = cb; this.targets = []; roInstances.push(this); }
    observe(t) { this.targets.push(t); }
    disconnect() { this.targets = []; }
  }

  const document = {
    body: { parentElement: null, scrollHeight: 0, clientHeight: 0 },
    getElementById(id) {
      if (id === 'remoteStageTabs') return tabsEl;
      if (id === 'remoteWorkspace') return workspace;
      return null;
    },
  };
  workspace.parentElement = document.body;
  // Model real scroll geometry: a child's viewport rect shifts by -delta when
  // its scroll container's scrollTop changes.
  let workspaceBaseScroll = 0;
  workspace.syncChildren = () => {
    const ds = workspace.scrollTop - workspaceBaseScroll;
    workspaceBaseScroll = workspace.scrollTop;
    for (const s of sessions.values()) {
      if (s.element) s.element._rect.top -= ds;
    }
  };
  const origWorkspaceScrollTo = workspace.scrollTo;
  workspace.scrollTo = (opts) => { origWorkspaceScrollTo(opts); workspace.syncChildren(); };

  const ctx = {
    window: win,
    document,
    ResizeObserver: MockResizeObserver,
    performance: { now: () => now },
    Symbol,
    Math,
    parseFloat,
    REMOTE_PANE_GAP: 12,
    REMOTE_PANE_MIN_W: 420,
    REMOTE_PANE_MIN_H: 300,
    remoteExecSessions: sessions,
    activeRemoteTab: 'tab-1',
    remoteZoomedTabId: null,
    remoteFocusAlignCleanup: null,
    remoteFocusManualScrollUntil: 0,
    postRemoteExecMessage() {},
  };
  vm.createContext(ctx);
  const code = FN_NAMES.map((n) => extractFunction(appJs, n)).join('\n\n')
    + '\nthis.focusServerTerminal = focusServerTerminal;';
  vm.runInContext(code, ctx);

  function advance(ms) {
    now += ms;
    // Run due timers and queued rAFs in order until quiescent within window.
    for (let guard = 0; guard < 200; guard++) {
      let progressed = false;
      while (rafQueue.length) {
        const fn = rafQueue.shift();
        if (fn) { fn(now); progressed = true; }
      }
      const due = timers.filter((t) => t.at <= now);
      if (due.length) {
        for (const t of due) {
          const idx = timers.indexOf(t);
          if (idx >= 0) timers.splice(idx, 1);
          t.fn();
          progressed = true;
        }
      }
      if (!progressed) break;
    }
  }

  function fireWindow(type, target) {
    for (const fn of [...(windowListeners.get(type) || [])]) fn({ type, target: target || document.body });
  }

  return {
    ctx, workspace, tabsEl, tabButtons, sessions, scrollCalls, roInstances, advance, fireWindow, nowRef: () => now,
    relayoutColumns(cols) {
      const w = workspace._rect.width;
      const colW = (w - 24 - (cols - 1) * 12) / cols;
      const contentBase = workspace._rect.top - workspace.scrollTop;
      [...sessions.values()].forEach((s, i) => {
        const col = i % cols;
        const row = Math.floor(i / cols);
        s.element._rect.left = workspace._rect.left + 12 + col * (colW + 12);
        s.element._rect.width = colW;
        s.element._rect.top = contentBase + row * 312;
        s.element._rect.height = 300;
      });
    },
    scrollByUser(delta) {
      workspace.scrollTop += delta;
      workspace.scrollHeight = Math.max(workspace.scrollHeight, workspace.scrollTop + workspace.clientHeight);
      workspace.syncChildren();
    },
  };
}

test('focusServerTerminal scrolls off-screen target card into the inner stage scroller and aligns the tab bar horizontally', () => {
  const env = createEnvironment({ tabCount: 6, singleColumn: true });
  assert.equal(env.workspace.scrollTop, 0);
  assert.ok(env.workspace.scrollHeight > env.workspace.clientHeight, 'stage must be scrollable');

  assert.equal(env.ctx.focusServerTerminal('srv-5'), true);
  env.advance(120);

  const target = env.sessions.get('tab-5').element.getBoundingClientRect();
  const stage = env.workspace.getBoundingClientRect();
  assert.ok(target.top >= stage.top, `card top ${target.top} must be inside stage top ${stage.top}`);
  assert.ok(target.bottom <= stage.bottom + 1, `card bottom ${target.bottom} must be inside stage bottom ${stage.bottom}`);
  assert.ok(env.scrollCalls.workspace.some((c) => c.behavior === 'smooth'), 'card alignment uses smooth scroll');
  assert.ok(env.scrollCalls.tabs.length > 0, 'tab bar also scrolls horizontally to reveal edge tab');
});

test('re-clicking the already active top tab re-aligns its card even though activeRemoteTab does not change', () => {
  const env = createEnvironment({ tabCount: 6 });
  env.ctx.activeRemoteTab = 'tab-5';
  // User manually scrolled away from tab-5; activeRemoteTab stays tab-5.
  env.scrollByUser(250);
  env.ctx.activeRemoteTab = 'tab-5';

  assert.equal(env.ctx.focusServerTerminal('srv-5'), true);
  env.advance(120);
  const target = env.sessions.get('tab-5').element.getBoundingClientRect();
  const stage = env.workspace.getBoundingClientRect();
  assert.ok(target.top >= stage.top && target.bottom <= stage.bottom + 1);
});

test('manual wheel/scroll intent cancels pending ResizeObserver catch-up so user scrolling wins', () => {
  const env = createEnvironment({ tabCount: 6 });
  env.ctx.focusServerTerminal('srv-6');
  env.advance(40); // rAFs fired, ResizeObserver armed
  assert.ok(env.roInstances.length > 0);

  env.fireWindow('wheel', env.workspace);
  const before = env.workspace.scrollTop;
  env.relayoutColumns(1);
  env.advance(200);
  assert.equal(env.workspace.scrollTop, before, 'ResizeObserver must not scroll after manual wheel intent');
});

test('multi-column to single-column reflow triggers a debounced ResizeObserver realignment', () => {
  const env = createEnvironment({ tabCount: 6, singleColumn: false });
  env.relayoutColumns(3);
  env.ctx.focusServerTerminal('srv-5');
  env.advance(100);
  const countAfterInitial = env.scrollCalls.workspace.length;

  // Window narrowed -> single column -> card moved far down; ResizeObserver fires.
  env.relayoutColumns(1);
  for (const ro of env.roInstances) ro.cb([]);
  env.advance(150);

  assert.ok(env.scrollCalls.workspace.length > countAfterInitial, 'ResizeObserver realigns after grid reflow');
  const target = env.sessions.get('tab-5').element.getBoundingClientRect();
  const stage = env.workspace.getBoundingClientRect();
  assert.ok(target.top >= stage.top && target.bottom <= stage.bottom + 1);
});

test('lazy/unmounted card falls back to serverId -> session index estimated offset first', () => {
  const env = createEnvironment({ tabCount: 8 });
  const session = env.sessions.get('tab-7');
  session.element = null; // simulated not-yet-mounted virtual row

  assert.equal(env.ctx.focusServerTerminal('srv-7'), true);
  env.advance(120);
  assert.ok(env.scrollCalls.workspace.some((c) => c.behavior === 'auto' && c.top >= 300), 'estimated index offset scrolled before card mounts');
});

test('selection set, highlight, broadcast and non-tab callers stay decoupled from focus scrolling', () => {
  const calls = appJs.split('\n').map((line, i) => ({ line, n: i + 1 })).filter(({ line }) => !line.trim().startsWith('//') && !line.trim().startsWith('*') && /focusServerTerminal\(/.test(line));
  // One definition + stage-tab click + stage-tab keyboard navigation only.
  assert.equal(calls.length, 3, `focusServerTerminal callers must only be tab click/keyboard: ${JSON.stringify(calls.map((c) => c.n))}`);
  assert.match(appJs, /activateRemoteExecWindow\(button\.dataset\.remoteTab\);\s*const session = remoteExecSessions\.get\(String\(button\.dataset\.remoteTab\)\);\s*focusServerTerminal/);
  // Blue highlight class toggle and selection checkbox sync must be untouched.
  assert.match(appJs, /win\.classList\.toggle\('active', session\.id === activeRemoteTab\)/);
  assert.match(appJs, /function syncRemoteServerSelection\(\)/);
  assert.match(appJs, /remoteBroadcastInputActive = !remoteBroadcastInputActive/);
  // CSS scroll margin protects card header from top toolbar/edge.
  assert.match(specCss, /#remoteWorkspace > \.terminal-window\.remote-exec-window\s*\{\s*scroll-margin-top:\s*14px;\s*scroll-margin-bottom:\s*14px;/);
});
