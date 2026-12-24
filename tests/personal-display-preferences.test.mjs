import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { TestServer } from './test-server.mjs';

/* Personalisation used to report "saved" and then come back as defaults:
 * keys the server did not know were dropped without an error, and clearing a
 * web-only key was mistaken for "nothing changed". */
test('personal display preferences survive a restart and report what was refused', async (t) => {
    const server = new TestServer();
    await server.start();
    t.after(() => server.cleanup());
    const { cookie } = await server.bootstrapAdmin('display-prefs-123');
    const put = (body) => server.api(cookie, 'PUT', '/api/me/settings', body);
    const get = async () => (await server.api(cookie, 'GET', '/api/me/settings')).body;

    const prefs = {
        workspace: { navOrder: ['terminal', 'dashboard', 'settings'], navPosition: 'bottom', startupView: 'terminal' },
        terminal: { fontSize: 18 },
        appearance: {
            uiScale: 1.25,
            terminalSolidBgColors: { dark: '#112233', light: '#ddeeff' },
            terminalSelection: { bg: { dark: '#445566', light: '' }, fg: { dark: '#ffffff', light: '' } },
        },
    };

    await t.test('every key is stored and returned', async () => {
        const saved = await put(prefs);
        assert.equal(saved.status, 200);
        assert.deepEqual(saved.body.rejected, []);
        const { overrides } = await get();
        assert.deepEqual(overrides.workspace, prefs.workspace);
        assert.equal(overrides.terminal.fontSize, 18);
        assert.deepEqual(overrides.appearance, prefs.appearance);
    });

    await t.test('refused keys are named instead of silently dropped', async () => {
        const saved = await put({ workspace: { navPosition: 'top-left', notAKey: 1 } });
        assert.equal(saved.status, 200);
        assert.deepEqual(saved.body.rejected, ['workspace.notAKey']);
    });

    await t.test('invalid values are refused and the stored value stays', async () => {
        for (const body of [
            { workspace: { navOrder: ['terminal', 'terminal'] } },
            { workspace: { navOrder: ['nope'] } },
            { workspace: { navPosition: 'left' } },
            { workspace: { startupView: 'nope' } },
            { terminal: { fontSize: 200 } },
            { appearance: { uiScale: 9 } },
            { appearance: { terminalSelection: { bg: { dark: 'red' } } } },
        ]) assert.equal((await put(body)).status, 400, JSON.stringify(body));
        assert.deepEqual((await get()).overrides.workspace.navOrder, prefs.workspace.navOrder);
    });

    await t.test('the boot script carries the saved layout and is never cached', async () => {
        const res = await server.fetch('/api/me/ui-boot.js', { headers: { cookie } });
        assert.equal(res.status, 200);
        assert.match(res.headers.get('cache-control'), /no-store/);
        const window = {};
        new Function('window', await res.text())(window);
        assert.deepEqual(window.__zephyrUiBoot.workspace.navOrder, prefs.workspace.navOrder);
        assert.equal(window.__zephyrUiBoot.workspace.startupView, 'terminal');
        assert.equal(window.__zephyrUiBoot.appearance.uiScale, 1.25);
        assert.equal(window.__zephyrUiBoot.terminal.fontSize, 18);
        assert.equal((await server.fetch('/api/me/ui-boot.js')).status, 401);
    });

    await t.test('restart keeps the values', async () => {
        await server.stop();
        await server.start();
        assert.deepEqual((await get()).overrides.workspace.navOrder, prefs.workspace.navOrder);
    });

    await t.test('clearing a web-only key really clears it', async () => {
        assert.equal((await put({ workspace: { navOrder: null }, appearance: { terminalSolidBgColors: null } })).status, 200);
        const { overrides } = await get();
        assert.equal(overrides.workspace.navOrder, undefined);
        assert.equal(overrides.appearance.terminalSolidBgColors, undefined);
        assert.equal(overrides.appearance.uiScale, 1.25);
    });
});

test('display preferences: order, scale, font size and startup page resolution', async (t) => {
    const load = async (window) => {
        const source = await readFile(new URL('../public/display-preferences.js', import.meta.url), 'utf8');
        const module = { exports: {} };
        window.document = { querySelector: () => null, querySelectorAll: () => [], documentElement: { dataset: {}, toggleAttribute() {}, style: { setProperty() {}, removeProperty() {} } } };
        window.CustomEvent = CustomEvent;
        window.dispatchEvent = () => true;
        new Function('window', 'module', 'CustomEvent', source)(window, module, CustomEvent);
        return module.exports;
    };
    const prefs = await load({ innerWidth: 1920, innerHeight: 1000, devicePixelRatio: 1, screen: { width: 1920, height: 1080 }, addEventListener() {} });
    const screen = (width, height, dpr = 1, innerWidth = width) => prefs.autoScale({ ...prefs.environment(), screenWidth: width, screenHeight: height, dpr, innerWidth, outerWidth: innerWidth });

    await t.test('default order puts the terminal second; unknown, duplicate and missing entries are repaired', () => {
        assert.deepEqual(prefs.NAV_VIEWS.slice(0, 3), ['dashboard', 'terminal', 'activity']);
        assert.deepEqual(prefs.normalizeNavOrder(null), prefs.NAV_VIEWS);
        const order = prefs.normalizeNavOrder(['settings', 'bogus', 'settings', 'notes']);
        assert.deepEqual([...order].sort(), [...prefs.NAV_VIEWS].sort());
        assert.ok(order.indexOf('settings') < order.indexOf('notes'));
    });
    await t.test('automatic scale grows with the logical screen, never shrinks, and respects system scaling', () => {
        assert.equal(screen(1920, 1080), 1);
        assert.equal(screen(1366, 768), 1);
        assert.equal(screen(2560, 1440), 1.2);
        assert.equal(screen(3840, 2160), 1.5);
        assert.equal(screen(1707, 960, 1.5), 1, '2K at 150% system scaling is already enlarged');
        assert.equal(screen(2560, 1440, 1, 1000), 1, 'a narrow window must not lose its layout');
        assert.equal(screen(3440, 1440), 1.2, 'an ultrawide counts as its 16:9 height');
    });
    await t.test('a manual value wins over the automatic one, for the interface and the terminal separately', () => {
        prefs.update({ appearance: { uiScale: 1.3 }, terminal: { fontSize: 20 } });
        assert.equal(prefs.uiScale(), 1.3);
        assert.equal(prefs.terminalFontSize(), 20);
        prefs.update({ appearance: { uiScale: 'auto' }, terminal: { fontSize: 'auto' } });
        assert.equal(prefs.uiScale(), 1);
        assert.equal(prefs.terminalFontSize(), 14, 'the default used to be clamped to 10');
    });
    await t.test('startup page applies to a launch, not to a reload', async () => {
        const at = async (type) => {
            const p = await load({ innerWidth: 1920, innerHeight: 1000, devicePixelRatio: 1, screen: { width: 1920, height: 1080 }, addEventListener() {}, performance: { getEntriesByType: () => [{ type }] }, __zephyrUiBoot: { workspace: { startupView: 'activity' } } });
            return p.initialView('settings', true);
        };
        assert.equal(await at('navigate'), 'activity');
        assert.equal(await at('reload'), 'settings');
    });
});
