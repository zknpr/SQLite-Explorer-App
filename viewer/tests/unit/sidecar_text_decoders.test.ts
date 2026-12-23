import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * The native runtime's TextDecoder keeps U+FEFF only with ignoreBOM, wherever
 * it stands in the text; a browser's leaves out a leading one alone. So every
 * decoder in the sources the sidecar is built from asks for it, but the ones
 * named here, which only the page runs or which match sql.js on purpose. The
 * native lane sends such text through the real engine
 * (scripts/lib/native-text-fidelity.mjs).
 */
const PAGE_ONLY: Record<string, number> = {
    // JSON text, which starts with a brace.
    'core/native/native-page.js': 1,
    'core/native/packed-page-frame.js': 1,
    'src/core/undo-history.ts': 1,
    // Emscripten's own reading of a string, for the WebAssembly engine's values.
    'src/core/cell-pack.ts': 1
};

describe('the text decoders of the native engine', () => {
    it('keep every character', () => {
        const without: Record<string, number> = {};
        let seen = 0;
        for (const directory of ['core/native', 'worker', 'src/core']) {
            for (const name of readdirSync(path.resolve(process.cwd(), directory))) {
                if (!/\.(?:js|ts|mjs)$/.test(name)) continue;
                const file = directory + '/' + name;
                for (const [call] of readFileSync(path.resolve(process.cwd(), file), 'utf8').matchAll(/new TextDecoder\([^)]*\)/g)) {
                    seen++;
                    if (!/ignoreBOM: true/.test(call)) without[file] = (without[file] ?? 0) + 1;
                }
            }
        }
        assert.ok(seen > 6, String(seen));
        assert.deepStrictEqual(without, PAGE_ONLY);
    });
});
