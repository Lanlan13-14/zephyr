import test from 'node:test';
import assert from 'node:assert/strict';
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
