import './vscode_mock_setup';

import assert from 'node:assert';
import { it } from 'node:test';
import { encodePrimaryKeyRecordId } from '../../src/core/row-identity.ts';

(globalThis as any).acquireVsCodeApi = () => ({
    getState: () => undefined,
    setState() {},
    postMessage() {}
});

const flush = () => new Promise(resolve => setTimeout(resolve, 0));
// Through variables, as crud_identity.test.ts does: the page modules carry no types.
const stateModulePath = '../../core/ui/modules/state.js';
const apiModulePath = '../../core/ui/modules/api.js';
const editIntentModulePath = '../../core/ui/modules/edit-intent.js';

it("the page's word goes once per grid load, for an editable WITHOUT ROWID grid only, and a rowid grid's rows are looked at once per load", async () => {
    const [{ state }, { backendApi }, { noteEditIntent }] = await Promise.all([
        import(stateModulePath),
        import(apiModulePath),
        import(editIntentModulePath)
    ]);
    const original = backendApi.noteEditIntent;
    const told: string[] = [];
    backendApi.noteEditIntent = async (table: string) => {
        told.push(table);
        return true;
    };
    const key = (k: string) => encodePrimaryKeyRecordId([{ identifier: 'k', declaredType: 'TEXT', position: 1 }], [k]);
    try {
        state.isReadOnly = false;
        state.selectedTableType = 'table';
        state.selectedTable = 'keyed';
        state.gridData = [[key('a'), 'x'], [key('b'), 'y']];
        noteEditIntent();
        noteEditIntent();
        await flush();
        assert.deepStrictEqual(told, ['keyed'], 'one word for one grid load');
        state.gridData = [[key('a'), 'x']];
        noteEditIntent();
        await flush();
        assert.deepStrictEqual(told, ['keyed', 'keyed'], 'a new grid load is told again');

        // A rowid grid: no word, and its rows looked at on the first call only.
        let looks = 0;
        const row = (id: number) => new Proxy([id, 'v'], {
            get(target, property, receiver) {
                if (property === '0') looks++;
                return Reflect.get(target, property, receiver);
            }
        });
        state.selectedTable = 'plain';
        state.gridData = Array.from({ length: 1000 }, (_, i) => row(i + 1));
        noteEditIntent();
        const afterFirst = looks;
        for (let i = 0; i < 50; i++) noteEditIntent();
        await flush();
        assert.strictEqual(afterFirst, 1000, 'the first call looked at every row once');
        assert.strictEqual(looks, afterFirst, 'later calls on the same grid load looked at its rows again');
        assert.deepStrictEqual(told, ['keyed', 'keyed'], 'a rowid grid was told');

        // A read-only document, a view, and an empty grid: no word.
        state.selectedTable = 'keyed';
        state.gridData = [[key('a'), 'x']];
        state.isReadOnly = true;
        noteEditIntent();
        state.isReadOnly = false;
        state.selectedTableType = 'view';
        noteEditIntent();
        state.selectedTableType = 'table';
        state.gridData = [];
        noteEditIntent();
        await flush();
        assert.deepStrictEqual(told, ['keyed', 'keyed']);
        // The empty load is not marked: rows that arrive in it are told.
        state.gridData.push([key('c'), 'z']);
        noteEditIntent();
        await flush();
        assert.deepStrictEqual(told, ['keyed', 'keyed', 'keyed']);
    } finally {
        backendApi.noteEditIntent = original;
    }
});

it("a refused word is logged and nothing waits for it", async () => {
    const [{ state }, { backendApi }, { noteEditIntent }] = await Promise.all([
        import(stateModulePath),
        import(apiModulePath),
        import(editIntentModulePath)
    ]);
    const original = backendApi.noteEditIntent;
    const warn = console.warn;
    const warnings: string[] = [];
    backendApi.noteEditIntent = async () => { throw new Error('refused'); };
    console.warn = (message: string) => { warnings.push(String(message)); };
    try {
        state.isReadOnly = false;
        state.selectedTableType = 'table';
        state.selectedTable = 'keyed';
        state.gridData = [[encodePrimaryKeyRecordId([{ identifier: 'k', declaredType: 'TEXT', position: 1 }], ['a']), 'x']];
        assert.strictEqual(noteEditIntent(), undefined);
        await flush();
        await flush();
        assert.deepStrictEqual(warnings, ['Reading the key order of keyed ahead of an edit failed: refused']);
    } finally {
        backendApi.noteEditIntent = original;
        console.warn = warn;
    }
});
