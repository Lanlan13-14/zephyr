import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

test('launch and product share one native window so fullscreen never crosses a window handoff', () => {
    const main = read('zephyr_one/electron/main.mjs');
    assert.equal(main.match(/new BrowserWindow\(/g)?.length, 2, 'one createMainWindow + one tiny hidden legacy-preference migration window');
    assert.doesNotMatch(main, /function createProductWindow\(/);
    assert.doesNotMatch(main, /\bproductWindow\b/);
    assert.doesNotMatch(main, /function transferWindowStateAndPresent\(/);

    const createBody = main.slice(main.indexOf('function createMainWindow()'), main.indexOf('async function startRuntime()'));
    assert.match(createBody, /frame: mac/);
    assert.match(createBody, /titleBarStyle: mac \? 'hiddenInset'/);
    assert.match(createBody, /trafficLightPosition: mac \? \{ x: 14, y: 14 \}/);
    assert.match(createBody, /wireWindowChrome\(window\)/);
    assert.match(createBody, /partition: 'persist:zephyr-one'/);

    const enterBody = main.slice(main.indexOf('async function openProductWindow()'), main.indexOf('function currentWindowState('));
    assert.match(enterBody, /const window = mainWindow;/);
    assert.match(enterBody, /window\.loadURL\(target\)/);
    assert.doesNotMatch(enterBody, /\.setFullScreen\(/);
    assert.doesNotMatch(enterBody, /\.maximize\(/);
    assert.doesNotMatch(enterBody, /\.setBounds\(/);
    assert.doesNotMatch(enterBody, /\.hide\(/);
    assert.doesNotMatch(enterBody, /\.show\(/);
});

test('window control IPC is scoped to the requesting window', () => {
    const main = read('zephyr_one/electron/main.mjs');
    for (const channel of ['window_get_state', 'window_minimize', 'window_toggle_maximize', 'window_close']) {
        assert.match(main, new RegExp(`ipcMain.handle\\('${channel}'`));
    }
    assert.match(main, /BrowserWindow\.fromWebContents\(event\.sender\)/);
    assert.match(main, /windowControls: process\.platform === 'darwin' \? 'native' : 'overlay'/);
});

test('the embedded surface injects the window controls exactly once', async () => {
    const { applyEmbeddedSurface } = await import('../zephyr-one-embed-surface.js');
    const html = read('public/app.html');
    assert.doesNotMatch(html, /one-window-controls/, 'app.html must not ship window buttons');

    const first = applyEmbeddedSurface(html);
    assert.ok(first.applied.includes('add-window-controls'));
    assert.equal(first.html.match(/class="one-window-controls"/g).length, 1);
    assert.match(first.html, /zephyr-one-window-chrome\.js/);
    // Buttons sit inside the nav actions, at the right edge of the header.
    const nav = first.html.indexOf('<div class="nav-actions">');
    const controls = first.html.indexOf('class="one-window-controls"');
    const navEnd = first.html.indexOf('</header>', nav);
    assert.ok(nav < controls && controls < navEnd);
    /* Rightmost in the header: the controls are appended at the end of
     * .nav-actions, so every product control stays to their left. */
    const navClose = first.html.indexOf('</div>', nav);
    assert.ok(controls < navClose, 'window buttons must be the last thing in .nav-actions');

    const second = applyEmbeddedSurface(first.html);
    assert.equal(second.html.match(/class="one-window-controls"/g).length, 1);
    assert.ok(second.skipped.includes('add-window-controls'));
});

test('overlay controls are hidden unless the shell opts in', () => {
    const css = read('zephyr-one-embed.css');
    assert.match(css, /\.one-window-controls \{\s*display: none;/);
    assert.match(css, /\[data-zephyr-window-controls="overlay"\] \.one-window-controls \{\s*display: flex;/);
    assert.match(css, /-webkit-app-region: drag;/);
    assert.match(css, /-webkit-app-region: no-drag;/);
    /* macOS reserves the gap on the left of the product controls, which is
     * where the traffic lights are placed, not on the left of the whole bar. */
    assert.match(css, /\[data-zephyr-window-controls="native"\] \.nav-actions \{\s*padding-left: 78px;/);
});

test('the chrome script never shows buttons without an overlay shell', () => {
    const script = read('zephyr-one-window-chrome.js');
    assert.match(script, /mode !== 'overlay' && mode !== 'native'/);
    assert.match(script, /controls\.hidden = false/);
    assert.match(script, /if \(!bridge \|\| typeof bridge\.invoke !== 'function'\) return;/);
    // macOS gets the inset marker but never the drawn buttons.
    assert.match(script, /mode === 'overlay'/);
    assert.match(script, /bridge\.invoke\('window_get_state'\)/);
    assert.match(script, /applyWindowState/);
});

test('launch overlay and embedded product window controls match floating panel 3-button geometry, icons, and maximize-to-restore swap', () => {
    const launchHtml = read('zephyr_one/index.html');
    const launchCss = read('zephyr_one/src/styles/launch-overlay.css');
    const launchJs = read('zephyr_one/src/main.js');
    const embedSurface = read('zephyr-one-embed-surface.js');
    const embedCss = read('zephyr-one-embed.css');

    // Launch topbar seamlessly integrates at top (56px, transparent, draggable)
    assert.match(launchHtml, /<header class="launch-topbar" id="launchTopbar"/);
    assert.match(launchHtml, /id="launchWindowControls"/);
    assert.match(launchCss, /\.launch-topbar \{[\s\S]*?height: 56px;[\s\S]*?padding: 0 20px;[\s\S]*?background: transparent;[\s\S]*?-webkit-app-region: drag;/);
    assert.match(launchJs, /function wireLaunchWindowChrome\(\)/);
    assert.match(launchJs, /bridge\.invoke\('window_get_state'\)/);

    // Both launch and embedded surface use 28x28 buttons, 4px gap, 13x13 SVGs, and dual max/restore icons
    for (const markup of [launchHtml, embedSurface]) {
        assert.match(markup, /class="one-win-ico-max"/);
        assert.match(markup, /class="one-win-ico-restore"/);
        assert.match(markup, /<rect x="4" y="4" width="16" height="16" rx="2"\/>/);
        assert.match(markup, /<rect x="4" y="8" width="12" height="12" rx="1\.5"\/>/);
    }
    for (const css of [launchCss, embedCss]) {
        assert.match(css, /\.one-window-controls \{[\s\S]*?gap: 4px;/);
        assert.match(css, /\.one-window-btn \{[\s\S]*?width: 28px;[\s\S]*?height: 28px;[\s\S]*?border-radius: 7px;/);
        assert.match(css, /\.one-window-controls\.is-maximized \[data-one-window="maximize"\] \.one-win-ico-max[\s\S]*?display: none;/);
        assert.match(css, /\.one-window-controls\.is-maximized \[data-one-window="maximize"\] \.one-win-ico-restore[\s\S]*?display: block;/);
        assert.match(css, /background: rgba\(255, 59, 48, 0\.14\);[\s\S]*?color: #FF3B30;/);
        assert.doesNotMatch(css, /transform:\s*scale\(0\.82\)/);
    }
});
