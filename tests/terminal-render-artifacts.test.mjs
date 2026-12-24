/**
 * Regression: scripts that stream output or jump the screen left dashed lines
 * and coloured bars behind, because incremental painting diverged from the
 * buffer. After any sequence, the painted rows must equal a fresh paint.
 */
import { before, after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const read = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

/** Just enough DOM for Renderer's row painting. */
class FakeElement {
    constructor() { this.children = []; this.parentNode = null; this.style = { setProperty() {} }; this.dataset = {}; this.className = ''; this._html = ''; }
    set innerHTML(value) { this._html = String(value); this.children.forEach((c) => { c.parentNode = null; }); this.children = []; }
    get innerHTML() { return this._html; }
    get textContent() { return this._html.replace(/<[^>]*>/g, ''); }
    set textContent(value) { this._html = String(value); }
    get isConnected() { return true; }
    get firstChild() { return this.children[0] || null; }
    detach(node) { if (node.parentNode) node.parentNode.children = node.parentNode.children.filter((c) => c !== node); }
    insertBefore(node, ref) {
        const list = node.fragment ? node.children.splice(0) : [node];
        for (const item of list) {
            this.detach(item);
            const at = ref ? this.children.indexOf(ref) : -1;
            this.children.splice(at < 0 ? this.children.length : at, 0, item);
            item.parentNode = this;
        }
        return node;
    }
    appendChild(node) { return this.insertBefore(node, null); }
    remove() { this.parentNode?.detach(this); this.parentNode = null; }
    getBoundingClientRect() { return { width: 0, height: 0 }; }
    querySelector() { return null; }
    querySelectorAll() { return []; }
}

describe('terminal incremental paint', () => {
    let XtermBridge; let Renderer; let resolveWrappedUrl; let savedDocument; let savedWindow;

    before(async () => {
        savedDocument = globalThis.document;
        savedWindow = globalThis.window;
        globalThis.document = {
            createElement: () => new FakeElement(),
            createDocumentFragment: () => Object.assign(new FakeElement(), { fragment: true }),
        };
        globalThis.window = { location: { href: 'http://localhost/' }, devicePixelRatio: 1 };
        const headless = require('@xterm/headless');
        const bridge = await import('../public/vendor/wterm-fork/core/xterm-bridge.js');
        bridge.setDefaultXtermTerminalCtor(headless.Terminal || headless.default?.Terminal);
        XtermBridge = bridge.XtermBridge;
        ({ Renderer, resolveWrappedUrl } = await import('../public/vendor/wterm-fork/renderer.js'));
    });

    after(() => { globalThis.document = savedDocument; globalThis.window = savedWindow; });

    const rowsOf = (renderer) => renderer.rowEls.map((el) => ({
        html: el.innerHTML, background: el.style.background || '', shadow: el.style.boxShadow || '',
    }));
    const freshPaint = (bridge) => {
        const renderer = new Renderer(new FakeElement());
        renderer.render(bridge);
        return rowsOf(renderer);
    };

    it('recycled rows drop the background they carried before the scroll', async () => {
        const bridge = await XtermBridge.load({ cols: 20, rows: 8, scrollback: 100 });
        bridge.init(20, 8);
        const renderer = new Renderer(new FakeElement());
        for (let i = 0; i < 24; i++) {
            bridge.writeString(`\x1b[44m bar ${i}\x1b[K\x1b[0m\r\n--------------------`);
            bridge.writeString(`plain ${i}\r\n`);
            renderer.render(bridge);
        }
        for (const step of [-3, -2, -4, 1, 5, -1]) {
            bridge.scrollLines(step);
            renderer.render(bridge);
            assert.deepEqual(rowsOf(renderer), freshPaint(bridge), `after scrollLines(${step})`);
        }
        bridge.scrollToBottom();
        renderer.render(bridge);
        assert.deepEqual(rowsOf(renderer), freshPaint(bridge));
        bridge.dispose();
    });

    it('output that arrives between a paint and a scroll is still painted', async () => {
        const bridge = await XtermBridge.load({ cols: 20, rows: 6, scrollback: 100 });
        bridge.init(20, 6);
        const renderer = new Renderer(new FakeElement());
        for (let i = 0; i < 20; i++) bridge.writeString(`line ${i}\r\n`);
        bridge.scrollLines(-2);
        renderer.render(bridge);
        bridge.writeString('\x1b[H\x1b[2Kredrawn');
        bridge.scrollToBottom();
        renderer.render(bridge);
        assert.deepEqual(rowsOf(renderer), freshPaint(bridge));
        assert.match(renderer.rowEls[0].textContent, /^redrawn/);
        bridge.dispose();
    });

    it('a bottom status bar does not tint the rest of the grid', async () => {
        const bridge = await XtermBridge.load({ cols: 20, rows: 6, scrollback: 10 });
        bridge.init(20, 6);
        const container = new FakeElement();
        const renderer = new Renderer(container);
        bridge.writeString('\x1b[6;1H\x1b[42m status\x1b[K');
        renderer.render(bridge);
        assert.equal(container.style.background || '', '');
        assert.notEqual(renderer.rowEls[5].style.background || '', '');
        bridge.dispose();
    });

    it('does not extend a URL into the separator or text printed below it', () => {
        const pad = (text) => text.padEnd(80);
        const url = 'https://github.com/a/speedtest';
        for (const below of ['-'.repeat(70), '='.repeat(70), 'normal text']) {
            const { url: href, segments } = resolveWrappedUrl([pad(url), pad(below)], 0, 0, url.length);
            assert.equal(href, url);
            assert.equal(segments.length, 1);
        }
        // Even when the URL happens to fill the row exactly.
        const full = `https://example.com/${'a'.repeat(60)}`;
        assert.equal(resolveWrappedUrl([full, '-'.repeat(80)], 0, 0, full.length).segments.length, 1);
        // A genuine soft wrap still resolves to one href.
        const wrapped = resolveWrappedUrl([full, pad('bcd/file.js')], 0, 0, full.length);
        assert.equal(wrapped.url, `${full}bcd/file.js`);
        assert.equal(wrapped.segments.length, 2);
    });

    it('row height follows the font and lands on device pixels', () => {
        for (const file of ['wterm/packages/@wterm/dom/src/wterm.ts', 'public/vendor/wterm-fork/wterm.js']) {
            const source = read(file);
            assert.match(source, /Math\.round\(lineHeight \* dpr\)\) \/ dpr/, file);
            assert.match(source, /_metricsDpr !== window\.devicePixelRatio/, file);
            assert.doesNotMatch(source, /rowHeight: rowRect/, file);
        }
    });

    it('links carry no permanent dotted underline', () => {
        const rule = read('public/style.css').match(/\n\.term-hyperlink \{[^}]*\}/)?.[0] || '';
        assert.match(rule, /text-decoration:\s*none/);
    });
});
