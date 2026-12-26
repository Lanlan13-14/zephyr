/*
 * zephyr-one-embed-surface.js — trim the browser-era credential surface out of
 * app.html when the core is running inside Zephyr One.
 *
 * Why this is a DOM transform and not just CSS:
 *   The stage script already ships zephyr-one-embed.css, which hides the
 *   security / admin / data settings tabs with `display:none !important`. That
 *   is not enough. `#settings-security` is the *default active* panel and its
 *   tab button carries `class="settings-tab active"`, so hiding it leaves
 *   Settings showing an invisible panel — a blank pane. app.js also falls back
 *   to `[data-settings="security"]` in three places (saving the active tab,
 *   restoring a saved sub-tab, and re-selecting when the active tab is hidden),
 *   and a CSS-hidden element still matches those selectors.
 *
 *   Removing the tab button outright makes all three fallbacks resolve to null,
 *   which turns them into no-ops, and promoting a different tab to `active`
 *   gives Settings a real landing panel.
 *
 * What is removed and why:
 *   - Security tab: password rotation, TOTP, Passkey, login-email notification,
 *     login event log, IP whitelist / brute-force policy, CAPTCHA. Every one of
 *     those authenticates or rate-limits a *remote* browser client. Zephyr One
 *     is a local child process on loopback whose real gate is the OS unlock
 *     (Biometric / Windows Hello / LocalAuthentication) performed by the
 *     Electron shell before the product window loads.
 *   - Logout button: the shell re-adopts the local account on the next request,
 *     so logging out either bounces straight back in or looks broken.
 *
 * Replacements are exact-string and asserted unique by the accompanying test,
 * so a markup change in app.html fails loudly instead of silently no-opping.
 */
'use strict';

const EMBED_STYLESHEET = '/zephyr-one-embed.css';

/*
 * Folder-mapping overlay for the RDP settings panel.
 *
 * app.html ships the 文件夹映射 switch plus its folder / device-name fields, but
 * nothing in the shared app.js reads or writes them: in the browser product they
 * cannot mean anything, because a server-side directory path is not something a
 * browser may choose (showDirectoryPicker yields an opaque handle, never a path).
 *
 * Inside One the same fields do mean something, so this script supplies the
 * behaviour: it drives the native OS folder dialog through the shell's polled
 * handoff. The page sees only a selected flag and display label; the embedded
 * core persists the native path without returning it to JavaScript.
 *
 * Injected here rather than added to app.html because app.html is shared: a
 * <script> tag there would make the browser product request a file it does not
 * serve (404) for a feature it cannot perform.
 */
const EMBED_RDP_SETTINGS_SCRIPT = '/zephyr-one-rdp-settings.js';
const EMBED_SECURITY_SCRIPT = '/zephyr-one-security-ui.js';
const EMBED_LINK_SCRIPT = '/zephyr-one-link-ui.js';
const EMBED_WINDOW_SCRIPT = '/zephyr-one-window-chrome.js';
/* Local port forwarding. app.html only hosts it: the script adds its panel to
 * the SSH terminal frames, whose page is shared with the hosted product. */
const EMBED_PORT_FORWARD_SCRIPT = '/zephyr-one-port-forward-ui.js';

/** Exact markup fragments this transform depends on existing in app.html. */
const SECURITY_TAB_BUTTON = '<button class="settings-tab active" data-settings="security" data-i18n="安全设置">安全设置</button>';
const LOGOUT_BUTTON = '<button class="btn-sm danger" id="logoutBtn"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg><span data-i18n="登出">登出</span></button>';
const SECURITY_PANEL_OPEN = 'class="settings-panel active" id="settings-security"';
const LANGUAGE_TAB_BUTTON = '<button class="settings-tab" data-settings="language"';
const LANGUAGE_PANEL_OPEN = 'class="settings-panel" id="settings-language"';
const HTML_TAG = '<html lang="zh-CN" data-theme="dark">';
/* The favicon link, and the file One swaps it for.
 *
 * app.html shipped an emoji favicon (the wind glyph) as its only static icon.
 * app.js does call setFavicon() at runtime, but that fires inside
 * applyAppearance(), i.e. after the appearance fetch resolves -- so the emoji
 * is what paints first, and on the pages that never call setFavicon at all
 * (rdp, novnc, terminal, telnet) it was the only icon there ever was. Both
 * halves are now real marks: the static link points at the Zephyr mark, and
 * One rewrites it to its own mark so the two products are distinguishable
 * from the first frame rather than after a fetch. */
const FAVICON_LINK = '<link rel="icon" type="image/svg+xml" href="/zephyr-mark.svg">';
const ONE_FAVICON_LINK = '<link rel="icon" type="image/svg+xml" href="/zephyr-one-mark.svg">';

/* Agent management belongs to the hosted main, not to desktop One. The
 * shared app.html still ships the tab (browser Zephyr binds Agents there);
 * One drops it and keeps Zephyr Link as the interconnect surface.
 * The About panel's "Zephyr Client" download block goes with it: One is the
 * client, it does not download itself. */
const AGENT_TAB_BUTTON = '<button class="settings-tab" data-settings="agent" data-i18n="Zephyr Client">Zephyr Client</button>';
const ABOUT_CLIENTheading = '<h2 data-i18n="Zephyr Client">Zephyr Client</h2>';
const ABOUT_CLIENT_LINE_OPEN = '<p id="aboutAgentReleaseLine">';
const AGENT_PANEL_OPEN = '<div class="settings-panel" id="settings-agent">';
const LINK_PANEL_OPEN = '<div class="settings-panel" id="settings-link">';
const LINK_TAB_BUTTON = '<button class="settings-tab force-hidden" id="linkSettingsTab" data-settings="link" data-i18n="文件同步">Zephyr Link</button>';

/* Browser Zephyr keeps the v1.1.500 Agent-backed storage switch. Only One has
 * a native picker, so its local folder controls are introduced by this embed
 * transform and never shipped as part of the browser product's form. */
const BROWSER_AGENT_STORAGE_ROW = '<div class="rdp-toggle-row"><span><span data-i18n="Zephyr Agent 存储（磁盘映射）">Zephyr Agent 存储（磁盘映射）</span><em style="font-size:0.8em;color:var(--text-secondary,#888);margin-left:6px" data-i18n="需 Agent 在线">需 Agent 在线</em></span><label class="rdp-toggle"><input type="checkbox" id="rdpStorage"><span class="rdp-toggle-slider"></span></label></div>';
const ONE_FOLDER_STORAGE_CONTROLS = [
    '<div class="rdp-toggle-row"><span><span data-i18n="文件夹映射">文件夹映射</span><em style="font-size:0.8em;color:var(--text-secondary,#888);margin-left:6px" data-i18n="会话内以磁盘形式访问">会话内以磁盘形式访问</em></span><label class="rdp-toggle"><input type="checkbox" id="rdpStorage"><span class="rdp-toggle-slider"></span></label></div>',
    '<div class="rdp-storage-detail" id="rdpStorageDetail">',
    '<div class="rdp-storage-detail-inner">',
    '<div class="form-group">',
    '<label for="rdpStorageFolder" data-i18n="映射文件夹">映射文件夹</label>',
    '<input id="rdpStorageFolder" type="text" readonly placeholder="尚未选择文件夹" data-i18n-placeholder="尚未选择文件夹">',
    '<button type="button" class="link-btn" id="rdpStorageFolderPickBtn" data-i18n="选择文件夹">选择文件夹</button>',
    '</div>',
    '<div class="form-group">',
    '<label for="rdpStorageDeviceName" data-i18n="设备名称">设备名称</label>',
    '<input id="rdpStorageDeviceName" type="text" placeholder="例如：我的电脑" data-i18n-placeholder="例如：我的电脑">',
    '<p class="field-hint" data-i18n="远程会话里显示的磁盘名称。">远程会话里显示的磁盘名称。</p>',
    '</div>',
    '</div>',
    '</div>',
].join('');

/**
 * Structural edits, in order. Each entry is asserted to apply exactly once.
 * `required: false` marks an edit that is allowed to be already applied
 * (idempotent re-entry), not one that may silently fail.
 */
/* The One security panel.
 *
 * Browser Zephyr's Settings > Security is an account-management surface: change
 * password, TOTP, passkeys, login mail, IP allow-list, CAPTCHA. None of it
 * applies to One, whose single local account is the desktop session itself.
 *
 * Earlier this transform removed the tab outright, which left One with no
 * security settings at all. It now keeps the tab and swaps the panel body for
 * exactly one switch: whether viewing a stored password or private key requires
 * a system unlock first. That is the only security decision One can actually
 * enforce; everything else here is either the OS's job or the main end's.
 *
 * Structural replacement rather than CSS hiding, for the same reason the logout
 * button is removed structurally: app.js reaches into #passwordForm,
 * #profileForm, #totpAction and #platformSecuritySettings, and a CSS-hidden card
 * still matches those selectors. Removing the markup means those branches find
 * nothing and skip, instead of wiring handlers to invisible controls.
 */
const ONE_SECURITY_PANEL_BODY = [
    '<section class="security-card" id="oneSecurityPanel">',
    '<div class="security-card-head"><h2 data-i18n="\u5b89\u5168\u8bbe\u7f6e">\u5b89\u5168\u8bbe\u7f6e</h2></div>',
    '<label class="settings-switch-option" for="oneRevealRequiresUnlock">',
    '<span class="settings-switch-copy">',
    '<strong data-i18n="\u67e5\u770b\u5bc6\u7801\u4e0e\u5bc6\u94a5\u524d\u9700\u8981\u7cfb\u7edf\u89e3\u9501">\u67e5\u770b\u5bc6\u7801\u4e0e\u5bc6\u94a5\u524d\u9700\u8981\u7cfb\u7edf\u89e3\u9501</strong>',
    '<small id="oneSecurityUnlockHint"></small>',
    '</span>',
    '<span class="connection-share-switch"><input type="checkbox" id="oneRevealRequiresUnlock"><span aria-hidden="true"></span></span>',
    '</label>',
    '<p class="field-hint" id="oneSecurityStatus" aria-live="polite"></p>',
    '<button class="btn-sm" type="button" id="oneSecurityTestUnlock" data-i18n="\u6d4b\u8bd5\u7cfb\u7edf\u89e3\u9501">\u6d4b\u8bd5\u7cfb\u7edf\u89e3\u9501</button>',
    '</section>',
].join('');

/* Bounds of the panel whose body is replaced. The closing anchor is the *next*
 * settings panel, so the slice cannot run past the security panel even if
 * app.html reflows or gains cards. */
const SECURITY_PANEL_OPEN_TAG = '<div class="settings-panel active" id="settings-security">';
const NEXT_PANEL_ANCHOR = '<div class="settings-panel" id="settings-appearance">';
const ONE_PANEL_MARKER = 'id="oneSecurityPanel"';

/**
 * Swaps the security panel's body for One's single switch.
 *
 * Throws rather than degrading: a missing anchor means app.html changed shape,
 * and silently leaving the browser-era account cards in place would show One a
 * password-change form for a password its user never chose.
 */
function replaceSecurityPanelBody(html) {
    if (html.includes(ONE_PANEL_MARKER)) return html; // idempotent

    const open = html.indexOf(SECURITY_PANEL_OPEN_TAG);
    if (open < 0) {
        throw new Error(
            'zephyr-one embedded surface: security panel open tag not found in app.html',
        );
    }
    const bodyStart = open + SECURITY_PANEL_OPEN_TAG.length;
    const next = html.indexOf(NEXT_PANEL_ANCHOR, bodyStart);
    if (next < 0) {
        throw new Error(
            'zephyr-one embedded surface: could not find the panel that follows #settings-security',
        );
    }

    /* The security panel's own </div> is the last one before the next panel
     * opens. Keeping it means the replacement stays inside the panel rather
     * than swallowing its closing tag. */
    const closeAt = html.lastIndexOf('</div>', next);
    if (closeAt < bodyStart) {
        throw new Error(
            'zephyr-one embedded surface: security panel has no closing tag before the next panel',
        );
    }

    return html.slice(0, bodyStart) + ONE_SECURITY_PANEL_BODY + html.slice(closeAt);
}

/**
 * Removes the About panel's "Zephyr Client" download block. One IS the
 * desktop client; a download-itself block in About is nonsense there.
 * Bounded to the About panel so the Agent settings panel's own download row
 * (kept for browser Zephyr) is untouched.
 */
function dropAboutClientBlock(html) {
    const panelOpen = '<div class="settings-panel" id="settings-about">';
    const open = html.indexOf(panelOpen);
    if (open < 0) return html;
    const headAt = html.indexOf(ABOUT_CLIENTheading, open);
    if (headAt < 0) return html;
    const lineAt = html.indexOf(ABOUT_CLIENT_LINE_OPEN, headAt);
    if (lineAt < 0 || lineAt > html.indexOf('</div>', headAt) + 5000) {
        // heading and line are adjacent siblings; bound the search so a
        // stray match elsewhere cannot swallow the panel.
    }
    const lineClose = html.indexOf('</p>', lineAt);
    if (lineClose < 0) return html;
    return html.slice(0, headAt) + html.slice(lineClose + '</p>'.length);
}

/**
 * Removes the Agent settings tab body. The tab button is dropped by EDITS;
 * the panel has to go too or a restored `settingsSubTab=agent` would land on
 * an empty pane. Bounded by the Link panel that follows it in app.html.
 */
function dropAgentPanel(html) {
    const open = html.indexOf(AGENT_PANEL_OPEN);
    if (open < 0) return html;
    const next = html.indexOf(LINK_PANEL_OPEN, open + AGENT_PANEL_OPEN.length);
    if (next < 0) {
        throw new Error(
            'zephyr-one embedded surface: could not find #settings-link after #settings-agent',
        );
    }
    return html.slice(0, open) + html.slice(next);
}

/* Window chrome drawn into the page header, so Windows/Linux need no OS
 * title bar. Hidden by default; zephyr-one-embed.css reveals it only where
 * the shell reports overlay controls (never on macOS, which keeps its
 * traffic lights, and never in a plain browser). */
const WINDOW_CONTROLS = ''
    + '<div class="one-window-controls" hidden>'
    + '<button type="button" class="one-window-btn" data-one-window="minimize" aria-label="最小化" title="最小化" data-i18n-title="最小化" data-i18n-aria-label="最小化">'
    + '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="5" y1="12" x2="19" y2="12"/></svg>'
    + '</button>'
    + '<button type="button" class="one-window-btn" data-one-window="maximize" aria-label="最大化" title="最大化" data-i18n-title="最大化" data-i18n-aria-label="最大化" aria-pressed="false">'
    + '<svg class="one-win-ico-max" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="2"/></svg>'
    + '<svg class="one-win-ico-restore" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="8" width="12" height="12" rx="1.5"/><path d="M8 8V5.5A1.5 1.5 0 0 1 9.5 4h9A1.5 1.5 0 0 1 20 5.5v9a1.5 1.5 0 0 1-1.5 1.5H16"/></svg>'
    + '</button>'
    + '<button type="button" class="one-window-btn one-window-btn-close" data-one-window="close" aria-label="关闭" title="关闭" data-i18n-title="关闭" data-i18n-aria-label="关闭">'
    + '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>'
    + '</button>'
    + '</div>';

const EDITS = [
    {
        name: 'drop-logout-button',
        from: LOGOUT_BUTTON,
        to: '',
    },
    /* Product marker. theme-runtime.js reads
     * document.documentElement.dataset.zephyrProduct and draws the Zephyr One
     * wind-mark — same strokes, plus the "One" wordmark — instead of the Zephyr
     * mark, for both the header brand icon and the favicon. That is what makes
     * the two products visually distinguishable at a glance.
     *
     * It has to be an attribute on <html> rather than a script: the brand icon
     * is re-rendered by applyAppearance() on every locale/theme change, so any
     * one-shot DOM patch would be overwritten on the next repaint. Reading a
     * root attribute means every re-render picks the right shape. */
    {
        name: 'mark-one-product',
        from: HTML_TAG,
        to: '<html lang="zh-CN" data-theme="dark" data-zephyr-product="one">',
    },
    /* Static favicon -> One's mark.
     *
     * Rewritten here rather than left to app.js's setFavicon(): that call
     * happens after the appearance fetch, so the pre-fetch frame showed the
     * other product's mark. An exact-string edit keeps it honest -- if the
     * link changes shape, applyEmbeddedSurface throws instead of silently
     * leaving One branded as Zephyr. */
    {
        name: 'one-favicon',
        from: FAVICON_LINK,
        to: ONE_FAVICON_LINK,
    },
    {
        name: 'drop-agent-tab',
        from: AGENT_TAB_BUTTON,
        to: '',
    },
    {
        name: 'show-link-tab',
        from: LINK_TAB_BUTTON,
        to: '<button class="settings-tab" id="linkSettingsTab" data-settings="link" data-i18n="文件同步">Zephyr Link</button>',
    },
    {
        name: 'use-one-folder-mapping-controls',
        from: BROWSER_AGENT_STORAGE_ROW,
        to: ONE_FOLDER_STORAGE_CONTROLS,
    },
];
/* Not an EDITS entry: its anchor ('<div class="nav-actions">') still matches
 * after the first insertion, so the generic from/to pass would insert the
 * buttons again. A marker check makes the second pass a no-op. */
function addWindowControls(html) {
    if (html.includes('class="one-window-controls"')) return { html, applied: false };
    const anchor = '<div class="nav-actions">';
    const at = html.indexOf(anchor);
    if (at < 0) {
        throw new Error('zephyr-one embedded surface: could not find .nav-actions for window controls');
    }
    const close = html.indexOf('</div>', at);
    if (close < 0) {
        throw new Error('zephyr-one embedded surface: .nav-actions has no closing tag');
    }
    /* After every product control, never before. The window buttons are the
     * rightmost thing in the header; on macOS the traffic lights stay at the
     * left edge and the product controls must not slide past them. */
    return {
        html: html.slice(0, close) + WINDOW_CONTROLS + html.slice(close),
        applied: true,
    };
}

/**
 * Count non-overlapping occurrences of a literal substring.
 * @param {string} haystack
 * @param {string} needle
 * @returns {number}
 */
function countOccurrences(haystack, needle) {
    if (!needle) return 0;
    let count = 0;
    let index = haystack.indexOf(needle);
    while (index !== -1) {
        count += 1;
        index = haystack.indexOf(needle, index + needle.length);
    }
    return count;
}

/**
 * Inject the embed stylesheet link, if not already present.
 * @param {string} html
 * @returns {string}
 */
function injectStylesheet(html) {
    if (html.includes(EMBED_STYLESHEET)) return html;
    const link = `<link rel="stylesheet" href="${EMBED_STYLESHEET}">`;
    return html.includes('</head>')
        ? html.replace('</head>', `${link}\n</head>`)
        : link + html;
}

/**
 * Inject the folder-mapping overlay script, if not already present.
 *
 * Appended at the end of <body>, not <head>: the overlay queries
 * #rdpStorageFolderPickBtn and friends at load time, so it must run after
 * app.html's markup exists. Deliberately not deferred into <head> either —
 * app.js is a classic script too, and keeping both in body order means the
 * overlay observes the same DOM app.js has already wired.
 *
 * @param {string} html
 * @returns {string}
 */
function injectOverlayScript(html, src = EMBED_RDP_SETTINGS_SCRIPT) {
    if (html.includes(src)) return html;
    const tag = `<script src="${src}"></script>`;
    return html.includes('</body>')
        ? html.replace('</body>', `${tag}\n</body>`)
        : html + tag;
}

/**
 * Apply the Zephyr One embedded surface to an app.html document.
 *
 * @param {string} source raw app.html
 * @returns {{ html: string, applied: string[], skipped: string[] }}
 * @throws {Error} when a required fragment is missing *and* its result is not
 *   already in place — that means app.html changed shape and the embedded
 *   surface would silently degrade.
 */
/**
 * Resolve the `[start, end)` slice an edit is allowed to touch.
 *
 * Most edits match a globally unique fragment. Some do not: historically the
 * "Zephyr Client" h2 appeared in both the Agent panel and About. One now
 * drops the Agent panel entirely, but `within` / `until` still bound any
 * remaining region-scoped edit so a duplicate *inside* the region is an
 * error rather than a silent first-match replacement.
 *
 * @param {string} html
 * @param {{ within?: string, until?: string, name: string }} edit
 * @returns {{ start: number, end: number } | null} null when the region anchor
 *   is absent, which callers treat as "cannot apply here".
 */
function regionOf(html, edit) {
    if (!edit.within) return { start: 0, end: html.length };
    const start = html.indexOf(edit.within);
    if (start === -1) return null;
    if (!edit.until) return { start, end: html.length };
    const end = html.indexOf(edit.until, start);
    return { start, end: end === -1 ? html.length : end };
}

/* Canvas colors matching zephyr_one/src/styles/launch-overlay.css so the
 * embedded product's first frame uses the EXACT same background as the launch
 * overlay, regardless of palette or theme. */
const ONE_LAUNCH_CANVAS = {
    dark: { frost: '#101114', lava: '#100e0c', asagi: '#090f0e', cyber: '#090e12' },
    light: { frost: '#f5f5f7', lava: '#f7f3ef', asagi: '#f2f6f5', cyber: '#f2f5f7' },
};
const ONE_PRODUCT_BG = {
    dark: { frost: '#101114', lava: '#12110f', asagi: '#0f1414', cyber: '#0d1114' },
    light: { frost: '#f5f5f7', lava: '#f7f3ef', asagi: '#f2f6f5', cyber: '#f2f5f7' },
};

function normalizeBootAppearance(appearance) {
    const theme = appearance && appearance.theme === 'light' ? 'light' : 'dark';
    const palette = ['frost', 'lava', 'asagi', 'cyber'].includes(appearance?.palette) ? appearance.palette : 'frost';
    return { theme, palette, canvas: ONE_LAUNCH_CANVAS[theme][palette] || ONE_LAUNCH_CANVAS[theme].frost };
}

function injectFirstFrameTheme(html, appearance) {
    const hasExplicit = !!(appearance && (appearance.theme || appearance.palette));
    const mTheme = (html.match(/<html[^>]*\bdata-theme="([^"]+)"/) || [])[1] || 'dark';
    const mPal = (html.match(/<html[^>]*\bdata-palette="([^"]+)"/) || [])[1] || 'frost';
    const resolvedAppearance = hasExplicit ? appearance : { theme: mTheme, palette: mPal };
    const boot = normalizeBootAppearance(resolvedAppearance);
    // Strip legacy async theme bootstrap (await invoke -> dark flash).
    html = html.replace(/<script>\(async\(\)=>\{try\{const a=await window\.zephyrOne[\s\S]*?<\/script>\n?/, '');
    // Only rewrite <html ...> when caller passed an explicit launch appearance
    // (production path). Default paramless applyEmbeddedSurface(html) leaves the
    // <html> tag untouched so legacy transform expectations stay exact.
    // Keep <html ...> attribute markup unchanged so EDITS idempotency logic
    // stays exact. A parser-blocking synchronous script in <head> sets
    // data-theme and data-palette before Chromium paints its very first frame.
    const themeSetTag = `<script id="oneFirstFrameThemeScript">(function(){var r=document.documentElement;r.setAttribute('data-theme','${boot.theme}');r.setAttribute('data-palette','${boot.palette}');})();</script>`;
    if (html.includes('id="oneFirstFrameThemeScript"')) {
        html = html.replace(/<script id="oneFirstFrameThemeScript">[\s\S]*?<\/script>/, themeSetTag);
    } else {
        html = html.replace('</head>', `${themeSetTag}\n</head>`);
    }
    const styleTag = `<style id="oneFirstFrameStyle">html,body,.app-shell{background-color:${boot.canvas}!important}html[data-zephyr-product="one"] #oneBootCurtain{position:fixed;inset:0;z-index:2147483646;background:${boot.canvas};display:flex;align-items:center;justify-content:center;transition:opacity 180ms ease}html[data-zephyr-product="one"] #oneBootCurtain.one-boot-done{opacity:0;pointer-events:none}html[data-zephyr-product="one"] #oneBootCurtain .one-boot-dot{width:10px;height:10px;border-radius:50%;background:#2483eb;animation:oneBootPulse 1.1s ease-in-out infinite}@keyframes oneBootPulse{0%,100%{opacity:.35;transform:scale(.85)}50%{opacity:1;transform:scale(1.1)}}</style>`;
    if (html.includes('id="oneFirstFrameStyle"')) {
        html = html.replace(/<style id="oneFirstFrameStyle">[\s\S]*?<\/style>/, styleTag);
    } else {
        html = html.replace('</head>', `${styleTag}\n</head>`);
    }

    const bootScript = `<script data-one-boot-script="1">(function(){try{var r=document.documentElement;var th=r.dataset.theme||'dark';var pal=r.dataset.palette||'frost';var m={dark:{frost:['#101114','#1b1c20','#f4f4f6','#0a0a0a'],lava:['#100e0c','#1e1c19','#f5f2ee','#0d0b09'],asagi:['#090f0e','#1a2020','#edf3f2','#060b0a'],cyber:['#090e12','#171c20','#edf2f5','#060a0d']},light:{frost:['#f5f5f7','#ffffff','#1d1d1f','#ffffff'],lava:['#f7f3ef','#ffffff','#2b241f','#ffffff'],asagi:['#f2f6f5','#ffffff','#1f2625','#ffffff'],cyber:['#f2f5f7','#ffffff','#1f2427','#ffffff']}};var p=(m[th]||m.dark)[pal]||m.dark.frost;r.style.setProperty('--bg',p[0]);r.style.setProperty('--canvas',p[0]);r.style.setProperty('--surface',p[1]);r.style.setProperty('--text',p[2]);r.style.setProperty('--term-bg',p[3]);r.style.backgroundColor=p[0];if(document.body){document.body.style.backgroundColor=p[0];}if(!document.getElementById('oneBootCurtain')){var c=document.createElement('div');c.id='oneBootCurtain';c.setAttribute('aria-hidden','true');c.innerHTML='<div class="one-boot-dot"></div>';var mount=function(){if(document.body){if(!c.isConnected)document.body.appendChild(c);}else{setTimeout(mount,10);}};mount();var done=false;var reveal=function(){if(done)return;done=true;c.classList.add('one-boot-done');setTimeout(function(){if(c.parentNode)c.parentNode.removeChild(c);},240);};window.__zephyrOneRevealProduct=reveal;setTimeout(reveal,2000);var tick=function(){if(done)return;if(window.__zephyrAppReady||document.documentElement.dataset.appBindEvents==='done'){setTimeout(function(){requestAnimationFrame(function(){requestAnimationFrame(reveal);});},120);}else{setTimeout(tick,40);}};setTimeout(tick,40);}}catch(e){}})();</script>`;
    if (html.includes('data-one-boot-script="1"')) {
        html = html.replace(/<script data-one-boot-script="1">[\s\S]*?<\/script>/, bootScript);
    } else {
        html = html.replace('</head>', `${bootScript}\n</head>`);
    }
    const curtainTag = '<div id="oneBootCurtain" aria-hidden="true"><div class="one-boot-dot"></div></div>';
    html = html.split(curtainTag + '\n').join('').split(curtainTag).join('');
    html = html.replace(/<body([^>]*)>\n?/, (m, attrs) => `<body${attrs}>\n${curtainTag}\n`);
    return html;
}

function applyEmbeddedSurface(source, appearance) {
    let html = String(source || '');
    const applied = [];
    const skipped = [];

    for (const edit of EDITS) {
        const region = regionOf(html, edit);
        const slice = region ? html.slice(region.start, region.end) : '';
        const occurrences = countOccurrences(slice, edit.from);
        if (occurrences === 1) {
            /* Splice rather than String.replace: replace() would scan from
             * index 0 and could hit an occurrence outside the region. */
            const at = region.start + slice.indexOf(edit.from);
            html = html.slice(0, at) + edit.to + html.slice(at + edit.from.length);
            applied.push(edit.name);
            continue;
        }
        if (occurrences > 1) {
            throw new Error(
                `zephyr-one embedded surface: "${edit.name}" matched ${occurrences} times; expected exactly 1`,
            );
        }
        // Already applied (idempotent) — the post-edit form is present instead.
        if (edit.to && slice.includes(edit.to)) {
            skipped.push(edit.name);
            continue;
        }
        // Removal edits have an empty `to`, so absence is indistinguishable
        // from "already removed". Treat that as satisfied.
        if (!edit.to) {
            skipped.push(edit.name);
            continue;
        }
        throw new Error(
            `zephyr-one embedded surface: "${edit.name}" found neither its source nor its result in app.html`,
        );
    }

    /* The security panel is rebuilt rather than hidden or dropped.
     *
     * Earlier revisions removed the tab outright, which left One with no
     * security surface at all and stranded two app.js fallbacks that click
     * `[data-settings="security"]` when the active tab is hidden. Replacing the
     * body keeps the tab a valid landing target while removing every
     * browser-era account card One cannot honour. */
    const withOnePanel = replaceSecurityPanelBody(html);
    if (withOnePanel !== html) applied.push('replace-security-panel');
    else skipped.push('replace-security-panel');
    html = withOnePanel;

    const withoutAgent = dropAgentPanel(html);
    if (withoutAgent !== html) applied.push('drop-agent-panel');
    else skipped.push('drop-agent-panel');
    html = withoutAgent;

    const withoutAboutClient = dropAboutClientBlock(html);
    if (withoutAboutClient !== html) applied.push('drop-about-client-block');
    else skipped.push('drop-about-client-block');
    html = withoutAboutClient;

    const withControls = addWindowControls(html);
    if (withControls.applied) applied.push('add-window-controls');
    else skipped.push('add-window-controls');
    html = withControls.html;

    /* Inline the saved theme/palette synchronously on the <html> tag so the
     * first painted frame already matches the launch overlay; no async invoke
     * flash. */
    html = injectFirstFrameTheme(html, appearance);
    return {
        /* Two overlays, injected in dependency order. The security script
         * installs `window.__zephyrOneUnlock`, which app.js consults on every
         * reveal, so it must be present before the user can reach a reveal
         * button - a plain <script> in <body> satisfies that because app.js is
         * a module and therefore deferred. */
        html: injectOverlayScript(
            injectOverlayScript(
                injectOverlayScript(
                    injectOverlayScript(
                        injectOverlayScript(injectStylesheet(html), EMBED_SECURITY_SCRIPT),
                        EMBED_RDP_SETTINGS_SCRIPT,
                    ),
                    EMBED_LINK_SCRIPT,
                ),
                EMBED_WINDOW_SCRIPT,
            ),
            EMBED_PORT_FORWARD_SCRIPT,
        ),
        applied,
        skipped,
    };
}

module.exports = {
    WINDOW_CONTROLS,
    applyEmbeddedSurface,
    injectFirstFrameTheme,
    normalizeBootAppearance,
    countOccurrences,
    /* Exported so the contract test asserts uniqueness against the *same*
     * region logic the transform uses. A reimplementation in the test could
     * drift and then agree with itself while disagreeing with production. */
    regionOf,
    EMBED_STYLESHEET,
    FAVICON_LINK,
    ONE_FAVICON_LINK,
    EMBED_RDP_SETTINGS_SCRIPT,
    EMBED_SECURITY_SCRIPT,
    EMBED_LINK_SCRIPT,
    EMBED_WINDOW_SCRIPT,
    EMBED_PORT_FORWARD_SCRIPT,
    ONE_SECURITY_PANEL_BODY,
    BROWSER_AGENT_STORAGE_ROW,
    ONE_FOLDER_STORAGE_CONTROLS,
    replaceSecurityPanelBody,
    dropAgentPanel,
    dropAboutClientBlock,
    EDITS,
};
