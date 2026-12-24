import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const html = read('public/app.html');
const app = read('public/app.js');
const spec = read('public/zephyr-terminal-spec.css');
const style = read('public/style.css');

const SCRIMS = ['connectionModalScrim', 'proxyModalScrim', 'sshKeyModalScrim', 'adminUserModalScrim',
    'snippetModalScrim', 'shortcutEditorScrim', 'aiProviderModalScrim'];

/* The backdrop is removed in one step when a dialog finishes closing. Any dim it
 * carries therefore vanishes in one frame: the grey flash this file guards against. */
test('only the fading scrim dims the page, never the backdrop', () => {
    const rules = [...spec.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
        .filter(([, selector]) => /\.modal-backdrop\s*$/.test(selector.trim()));
    const painted = rules.map(([, , body]) => body.match(/background:\s*([^;]+);/)?.[1]).filter(Boolean);
    assert.deepEqual(painted, ['transparent !important']);
});

test('every scrim shares one dim and one spring', () => {
    const rule = spec.match(/html body\.app-body :is\(([^)]*Scrim[^)]*)\) \{([^}]*)\}/);
    assert.ok(rule);
    assert.deepEqual(rule[1].split(',').map((id) => id.trim().slice(1)).sort(), [...SCRIMS].sort());
    assert.match(rule[2], /background: var\(--z-modal-dim\) !important/);
    assert.match(rule[2], /transition-timing-function: var\(--z-ease-spring\)/);
    assert.equal((spec.match(/--z-modal-dim: rgba\(/g) || []).length, 2, 'one value per theme');
    for (const id of SCRIMS) {
        assert.ok(html.includes(`id="${id}"`) || read('public/terminal-shortcut-settings.js').includes(id), id);
    }
});

test('dialogs without a source button fade out before they are removed', () => {
    const close = app.slice(app.indexOf('function closePasswordChangedModal('), app.indexOf('function renderPasskeys('));
    assert.match(close, /classList\.remove\('app-visible'\)/);
    assert.match(close, /setTimeout\(\(\) => modal\.classList\.remove\('show', 'closing'\), 340\)/);
    assert.match(close, /urlInput\.value = ''/);
    assert.match(spec, /#passwordChangedModal::before \{[^}]*background: var\(--z-modal-dim\)/);
    const notes = style.match(/\.notes-dialog-backdrop,\n\.notes-modal-backdrop \{([^}]*)\}/)[1];
    assert.match(notes, /var\(--z-modal-dim/);
    assert.doesNotMatch(notes, /backdrop-filter/);
});
