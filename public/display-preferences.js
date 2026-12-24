/* Zephyr display preferences: menu order and position, startup view, font scale.
 *
 * Shared by the app shell and the terminal pages, in the browser and in Zephyr
 * One. It runs as a blocking script right after /api/me/ui-boot.js, so the first
 * paint already uses the saved layout. localStorage is only a fallback: One gets
 * a new loopback port, and so a new origin, on every launch. */
(function (root) {
  'use strict';

  var NAV_VIEWS = ['dashboard', 'terminal', 'activity', 'remote', 'notes', 'ai', 'settings'];
  var NAV_POSITIONS = ['top-center', 'top-left', 'top-right', 'bottom'];
  var STARTUP_VIEWS = ['last', 'dashboard', 'terminal', 'activity', 'remote', 'notes', 'settings'];
  var UI_SCALE_MIN = 0.8;
  var UI_SCALE_MAX = 1.5;
  var TERMINAL_FONT_BASE = 14;
  var TERMINAL_FONT_MIN = 10;
  var TERMINAL_FONT_MAX = 28;
  var LEGACY_FONT_KEY = 'zephyr-terminal-font-size';

  /** Saved order first; views added since then go next to their default neighbour. */
  function normalizeNavOrder(order) {
    var result = (Array.isArray(order) ? order : []).filter(function (view, index, all) {
      return NAV_VIEWS.indexOf(view) >= 0 && all.indexOf(view) === index;
    });
    NAV_VIEWS.forEach(function (view, index) {
      if (result.indexOf(view) >= 0) return;
      var at = 0;
      for (var i = index - 1; i >= 0; i -= 1) {
        var before = result.indexOf(NAV_VIEWS[i]);
        if (before >= 0) { at = before + 1; break; }
      }
      result.splice(at, 0, view);
    });
    return result;
  }

  function pick(value, allowed) { return allowed.indexOf(value) >= 0 ? value : allowed[0]; }

  function roundScale(value) { return Math.round(value * 20) / 20; }

  /** Page zoom chosen in the browser. Docked dev tools change one axis only. */
  function pageZoom(env) {
    var x = env.outerWidth / env.innerWidth;
    var y = env.outerHeight / env.innerHeight;
    return x > 1.08 && y >= x * 0.98 ? x : 1;
  }

  /* Default scale for the screen, in CSS pixels. System scaling already shrinks
   * the CSS size of the screen, so 2K at 100% gets 1.2, the same panel at 150%
   * gets 1, and 1080p always gets 1. */
  function autoScale(env) {
    var long = Math.max(env.screenWidth, env.screenHeight) || 0;
    var short = Math.min(env.screenWidth, env.screenHeight) || 0;
    var effective = Math.min(long, short * 16 / 9);
    if (!(effective > 1920)) return 1;
    var scale = Math.pow(effective / 1920, 0.6);
    // At 2x and above the system scale was chosen for size, so only assist.
    if (env.dpr >= 2) scale = 1 + (scale - 1) / 2;
    scale /= pageZoom(env);
    // A narrow window keeps its desktop layout.
    scale = Math.min(scale, env.innerWidth / 1100, UI_SCALE_MAX);
    return Math.max(1, roundScale(scale));
  }

  function environment() {
    var screen = root.screen || {};
    return {
      screenWidth: Number(screen.width) || 0,
      screenHeight: Number(screen.height) || 0,
      innerWidth: Number(root.innerWidth) || 1,
      innerHeight: Number(root.innerHeight) || 1,
      outerWidth: Number(root.outerWidth) || Number(root.innerWidth) || 1,
      outerHeight: Number(root.outerHeight) || Number(root.innerHeight) || 1,
      dpr: Number(root.devicePixelRatio) || 1,
    };
  }

  /* A terminal frame is as small as its window, so measure the shell's. */
  function shellEnvironment() {
    try {
      var shell = root.parent !== root && root.parent.ZephyrDisplayPrefs;
      if (shell) return shell.environment();
    } catch (error) { /* cross-origin embedder */ }
    return environment();
  }

  var boot = root.__zephyrUiBoot || {};
  var state = {
    navOrder: normalizeNavOrder(boot.workspace && boot.workspace.navOrder),
    navPosition: pick(boot.workspace && boot.workspace.navPosition, NAV_POSITIONS),
    startupView: pick(boot.workspace && boot.workspace.startupView, STARTUP_VIEWS),
    uiScale: null,
    terminalFontSize: null,
  };
  state.uiScale = validScale(boot.appearance && boot.appearance.uiScale);
  state.terminalFontSize = validFontSize(boot.terminal && boot.terminal.fontSize);

  function validScale(value) {
    return typeof value === 'number' && value >= UI_SCALE_MIN && value <= UI_SCALE_MAX ? value : 'auto';
  }
  function validFontSize(value) {
    if (value === 'auto') return 'auto';
    return Number.isInteger(value) && value >= TERMINAL_FONT_MIN && value <= TERMINAL_FONT_MAX ? value : null;
  }

  function uiScale() {
    return state.uiScale === 'auto' ? autoScale(shellEnvironment()) : state.uiScale;
  }

  function autoTerminalFontSize() {
    return Math.round(TERMINAL_FONT_BASE * autoScale(shellEnvironment()));
  }

  /** Saved size, else a size set before sizes were saved per account, else automatic. */
  function terminalFontSize() {
    if (typeof state.terminalFontSize === 'number') return state.terminalFontSize;
    if (state.terminalFontSize === null) {
      try {
        var stored = root.localStorage.getItem(LEGACY_FONT_KEY);
        var legacy = stored === null ? null : validFontSize(Math.round(Number(stored)));
        if (typeof legacy === 'number') return legacy;
      } catch (error) { /* storage blocked */ }
    }
    return autoTerminalFontSize();
  }

  /* An opened window starts on the chosen view; a refresh keeps the current one. */
  function isReload() {
    try {
      var entry = root.performance.getEntriesByType('navigation')[0];
      return !!entry && (entry.type === 'reload' || entry.type === 'back_forward');
    } catch (error) { return false; }
  }
  var reloaded = isReload();

  /** The view an opened window must start on, or '' to restore the last one. */
  function launchView() {
    return !reloaded && state.startupView !== 'last' ? state.startupView : '';
  }

  /** View for the first paint. `lastView` is '' when session persistence is off. */
  function initialView(lastView, persistent) {
    var launch = launchView();
    if (launch) return launch;
    if (persistent) return lastView || (boot.workspace && boot.workspace.lastView) || 'dashboard';
    return homeView();
  }

  /** Where the page lands when there is nothing to restore. */
  function homeView() { return state.startupView === 'last' ? 'dashboard' : state.startupView; }

  function applyNav(doc) {
    var tabs = doc.querySelector('.main-nav .nav-tabs');
    if (tabs) {
      var buttons = {};
      Array.prototype.forEach.call(tabs.querySelectorAll('.nav-tab[data-view]'), function (tab) {
        buttons[tab.dataset.view] = tab;
      });
      var wanted = state.navOrder.map(function (view) { return buttons[view]; }).filter(Boolean);
      var current = Array.prototype.slice.call(tabs.querySelectorAll('.nav-tab[data-view]'));
      // Moving nodes restarts the bead, so leave a correct order alone.
      if (wanted.some(function (tab, index) { return tab !== current[index]; })) {
        wanted.forEach(function (tab) { tabs.appendChild(tab); });
      }
    }
    if (doc.documentElement.dataset.navPosition !== state.navPosition) {
      doc.documentElement.dataset.navPosition = state.navPosition;
    }
  }

  var appliedScale = 0;
  var appliedAutoFont = 0;
  function applyScale(doc) {
    var scale = uiScale();
    var autoFont = autoTerminalFontSize();
    if (scale === appliedScale && autoFont === appliedAutoFont) return false;
    appliedScale = scale;
    appliedAutoFont = autoFont;
    doc.documentElement.style.setProperty('--z-ui-scale', String(scale));
    doc.documentElement.toggleAttribute('data-ui-scaled', scale !== 1);
    root.dispatchEvent(new root.CustomEvent('zephyr:display-scale', { detail: { scale: scale } }));
    return true;
  }

  /** Replace the saved values (from a settings response) and apply them. */
  function update(settings) {
    var workspace = (settings && settings.workspace) || {};
    state.navOrder = normalizeNavOrder(workspace.navOrder);
    state.navPosition = pick(workspace.navPosition, NAV_POSITIONS);
    state.startupView = pick(workspace.startupView, STARTUP_VIEWS);
    state.uiScale = validScale(settings && settings.appearance && settings.appearance.uiScale);
    state.terminalFontSize = validFontSize(settings && settings.terminal && settings.terminal.fontSize);
    applyNav(root.document);
    applyScale(root.document);
  }

  var api = {
    NAV_VIEWS: NAV_VIEWS,
    NAV_POSITIONS: NAV_POSITIONS,
    STARTUP_VIEWS: STARTUP_VIEWS,
    normalizeNavOrder: normalizeNavOrder,
    autoScale: autoScale,
    environment: environment,
    state: state,
    uiScale: uiScale,
    autoTerminalFontSize: autoTerminalFontSize,
    terminalFontSize: terminalFontSize,
    setTerminalFontSize: function (value) { state.terminalFontSize = validFontSize(value); },
    launchView: launchView,
    initialView: initialView,
    homeView: homeView,
    applyNav: function () { applyNav(root.document); },
    update: update,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.ZephyrDisplayPrefs = api;
  if (!root.document) return;

  applyNav(root.document);
  applyScale(root.document);

  // Another monitor, another system scale or a resized window changes "auto".
  function refresh() { applyScale(root.document); }
  root.addEventListener('resize', refresh);
  (function watchDpr() {
    if (!root.matchMedia) return;
    var query = root.matchMedia('(resolution: ' + (root.devicePixelRatio || 1) + 'dppx)');
    query.addEventListener('change', function () { refresh(); watchDpr(); }, { once: true });
  })();
})(typeof window !== 'undefined' ? window : globalThis);
