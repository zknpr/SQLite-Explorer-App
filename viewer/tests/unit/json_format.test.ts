import './vscode_mock_setup';

/**
 * Format JSON and Compact JSON change white space and nothing else: a number
 * keeps its digits, a repeated key stays, an escape stays an escape.
 */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

(globalThis as any).acquireVsCodeApi = () => ({ getState: () => undefined, setState() {}, postMessage() {} });

const stateModulePath = '../../core/ui/modules/state.js';
const editModulePath = '../../core/ui/modules/edit.js';
const formatModulePath = '../../core/ui/modules/json-format.js';

const RECORD = '{"id":1234567890123456789,"price":1.10,"max":1e400,"a":1,"a":2,"10":"x","2":"y","t":"caf\\u00e9 \\/ {,}: []"}';
const FORMATTED = `{
  "id": 1234567890123456789,
  "price": 1.10,
  "max": 1e400,
  "a": 1,
  "a": 2,
  "10": "x",
  "2": "y",
  "t": "caf\\u00e9 \\/ {,}: []"
}`;

describe('Format JSON and Compact JSON in the cell preview', () => {
    afterEach(async () => {
        delete (globalThis as any).document;
        const { state } = await import(stateModulePath);
        state.cellPreviewInfo = null;
    });

    async function preview(text: string) {
        const elements: Record<string, any> = {
            cellPreviewTextarea: { value: text },
            cellPreviewCharCount: { textContent: '' },
            statusText: { textContent: '' }
        };
        (globalThis as any).document = {
            getElementById: (id: string) => elements[id] ?? null, querySelector: () => null, querySelectorAll: () => []
        };
        const { state } = await import(stateModulePath);
        state.cellPreviewInfo = { valueMode: 'value', dirty: false };
        const { formatCellPreviewJson, compactCellPreviewJson } = await import(editModulePath);
        return { textarea: elements.cellPreviewTextarea, status: elements.statusText, session: state.cellPreviewInfo, formatCellPreviewJson, compactCellPreviewJson };
    }

    it('keep every number, key and escape as it was written', async () => {
        const { textarea, session, formatCellPreviewJson, compactCellPreviewJson } = await preview(RECORD);
        formatCellPreviewJson();
        assert.equal(textarea.value, FORMATTED);
        assert.equal(session.dirty, true);
        compactCellPreviewJson();
        assert.equal(textarea.value, RECORD);
    });

    it('leave the cell unchanged when it already has that form', async () => {
        const { textarea, session, formatCellPreviewJson } = await preview(FORMATTED);
        formatCellPreviewJson();
        assert.equal(textarea.value, FORMATTED);
        assert.equal(session.dirty, false);
    });

    it('refuse text that is not JSON and leave it as it is', async () => {
        for (const text of ['{a:1}', '{"a":1,}', '[1 2]', '"open', '', '01', '{"a":1}}']) {
            const { textarea, status, session, formatCellPreviewJson, compactCellPreviewJson } = await preview(text);
            formatCellPreviewJson();
            compactCellPreviewJson();
            assert.equal(textarea.value, text);
            assert.equal(session.dirty, false);
            assert.equal(status.textContent, 'Content is not valid JSON');
        }
    });
});

describe('layoutJson', () => {
    it('writes what JSON.stringify writes for values it does not change', async () => {
        const { layoutJson } = await import(formatModulePath);
        let seed = 7;
        const random = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n; };
        const value = (depth: number): unknown => {
            switch (random(depth > 4 ? 5 : 7)) {
                case 0: return null;
                case 1: return random(1_000_000) / 8;
                case 2: return 's"{,:]\\\n \u00e9 \ud83d\ude00' + random(99);
                case 3: return random(2) === 1;
                case 4: return -random(99);
                case 5: return Array.from({ length: random(4) }, () => value(depth + 1));
                default: return Object.fromEntries(Array.from({ length: random(4) }, (_, i) => ['k "' + i, value(depth + 1)]));
            }
        };
        for (let i = 0; i < 3000; i++) {
            const sample = value(0);
            const source = JSON.stringify(sample, null, [0, 1, 2, '\t'][random(4)]);
            assert.equal(layoutJson(source, 2), JSON.stringify(sample, null, 2));
            assert.equal(layoutJson(source, 0), JSON.stringify(sample));
        }
        assert.equal(layoutJson(' \r\n\t[ ] ', 2), '[]');
        assert.equal(layoutJson('{"a":{ },"b":[\n]}', 0), '{"a":{},"b":[]}');
    });

    it('stops with a sentence before indentation outgrows the text', async () => {
        const { layoutJson } = await import(formatModulePath);
        const depth = 50_000;
        const nested = '['.repeat(depth) + '1' + ']'.repeat(depth);
        assert.throws(() => layoutJson(nested, 2), /too deeply nested to format/);
        assert.equal(layoutJson(nested, 0), nested);
    });
});
