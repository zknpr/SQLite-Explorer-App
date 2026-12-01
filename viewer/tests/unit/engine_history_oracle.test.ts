import './vscode_mock_setup';

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import path from 'node:path';
import vm from 'node:vm';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';
import { encodeCellEdits, encodeRowIds } from '../../src/core/history-codec';
// @ts-expect-error -- a plain ESM helper shared with the native lane.
import { CASES, runCase, render } from './helpers/history-oracle-cases.mjs';

/**
 * The engine-side history oracle on WebAssembly: every case of
 * helpers/history-oracle-cases.mjs through the shipped worker
 * (viewer-dist/web/worker.js, as wasm_worker.test.ts runs it, which also holds
 * that bundle to its sources), traced step by step and compared with the
 * traces the worker gave before engine-side history (479c706), frozen in
 * fixtures/history-oracle-expected.json. The native lane runs the same cases
 * through the sidecar (scripts/lib/native-history-oracle.mjs).
 */
const expected = JSON.parse(readFileSync(path.resolve(process.cwd(), 'tests/unit/fixtures/history-oracle-expected.json'), 'utf8'));
const workerSource = readFileSync(path.resolve(process.cwd(), '../viewer-dist/web/worker.js'), 'utf8');
const wasmBinary = new Uint8Array(readFileSync(path.resolve(process.cwd(), 'vendor/sql.js/sql-wasm.wasm')));

async function workerInvoker(smallEntryLimit?: number) {
    const responses: any[] = [];
    const self: any = {
        initSqlJs, postMessage(message: unknown) { responses.push(message); },
        ...(smallEntryLimit === undefined ? {} : { __sqliteExplorerHistorySmallEntryLimit: smallEntryLimit })
    };
    const context = vm.createContext({
        self, importScripts() {}, console: { log() {}, info() {}, warn() {}, error() {} },
        Uint8Array, Int32Array, ArrayBuffer, SharedArrayBuffer, Atomics, DataView, crypto: webcrypto,
        TextEncoder, TextDecoder, Date, performance, setTimeout, clearTimeout
    });
    new vm.Script(workerSource, { filename: 'worker.js' }).runInContext(context);
    let id = 0;
    const invoke = async (method: string, ...payload: unknown[]) => {
        const messageId = 'oracle_' + ++id;
        await self.onmessage({ data: { channel: 'rpc', content: { kind: 'invoke', messageId, targetMethod: method, payload } } });
        const index = responses.findIndex(message => message.content?.messageId === messageId);
        assert.notStrictEqual(index, -1, 'the worker did not answer ' + method);
        const [response] = responses.splice(index, 1);
        if (!response.content.success) throw new Error(response.content.errorMessage ?? JSON.stringify(response.content.error));
        return response.content.data;
    };
    await invoke('initializeDatabase', 'oracle.db', { content: null, wasmBinary });
    return invoke;
}

/** The oracle's driver over the worker's own API, as desktop-host.js calls it. */
export function historyDriver(invoke: (method: string, ...payload: unknown[]) => Promise<any>) {
    const renderRows = (rows: unknown[][], summary: boolean) => (summary
        ? rows.map(row => Array.from(row, value => String(value)))
        : rows.map(row => {
            const cells = Array.from(row);
            const rendered = [];
            for (let i = 0; i < cells.length; i += 2) rendered.push(render(cells[i], cells[i + 1]));
            return rendered;
        }));
    return {
        async setup(sql: string) { await invoke('runQuery', sql); },
        async identities(table: string, by: string) {
            const page = await invoke('fetchTableData', table, { columns: ['rowid', by], orderBy: by, limit: 100000, offset: 0 });
            return new Map(page.rows.map((row: unknown[]) => [typeof row[1] === 'bigint' ? Number(row[1]) : row[1], row[0]]));
        },
        async edit(table: string, cells: any[]) {
            const answer = await invoke('updateCellBatch', table, encodeCellEdits(table, cells), null, null, null, null, null);
            return { history: answer.history.id };
        },
        async undo(handle: any) {
            if (handle.history) await invoke('undoHistoryEntry', handle.history);
            else await invoke('undoModification', handle);
        },
        async redo(handle: any) {
            if (handle.history) await invoke('redoHistoryEntry', handle.history);
            else await invoke('redoModification', handle);
        },
        async del(table: string, ids: any[]) {
            const answer = await invoke('deleteRows', table, encodeRowIds(ids), null);
            return { history: answer.history.id };
        },
        async sql(sql: string) { await invoke('runQuery', sql); },
        async read(sql: string, summary: boolean) { return renderRows((await invoke('runQuery', sql))[0]?.rows ?? [], summary); }
    };
}

describe('engine-side history oracle (WebAssembly)', () => {
    it('holds the fixture for every case', () => {
        assert.equal(CASES.length, expected.cases);
        assert.deepEqual(CASES.map((kase: any) => kase.name), expected.wasm.map((entry: any) => entry.name));
    });
    for (const [index, kase] of (CASES as any[]).entries()) {
        it(kase.name, async () => {
            const trace = await runCase(historyDriver(await workerInvoker()), kase);
            assert.deepStrictEqual(trace, expected.wasm[index].trace);
        });
    }
});

// engine-history.js keeps an entry of at most SMALL_ENTRY_LIMIT cells or rows
// in its shape's shared TEMP tables and a larger one in a table of its own:
// every case again with each entry in its own table, then with every entry
// in the shared tables, against the same frozen traces.
for (const [smallEntryLimit, path] of [[0, 'each entry in its own TEMP table'], [Number.MAX_SAFE_INTEGER, "every entry in its shape's shared TEMP tables"]] as const) {
    describe('engine-side history oracle (WebAssembly), ' + path, () => {
        for (const [index, kase] of (CASES as any[]).entries()) {
            it(kase.name, async () => {
                const trace = await runCase(historyDriver(await workerInvoker(smallEntryLimit)), kase);
                assert.deepStrictEqual(trace, expected.wasm[index].trace);
            });
        }
    });
}
