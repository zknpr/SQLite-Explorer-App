import './vscode_mock_setup';

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import path from 'node:path';
import vm from 'node:vm';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';
import { encodeCellEdits } from '../../src/core/history-codec';
// @ts-expect-error -- a plain ESM helper shared with the native lane.
import { LATER_INDEX_SCHEMA, UPDATE_PROBE, WRITE_ORDER_CASES, runLaterIndexCases, runWriteOrderCase, withoutTriggerPrograms } from './helpers/history-write-order-cases.mjs';

/**
 * The ordered write's units and their order, on WebAssembly: every case of
 * helpers/history-write-order-cases.mjs through the shipped worker
 * (viewer-dist/web/worker.js), its triggers logging each write, against the
 * traces frozen in fixtures/history-write-order-expected.json. The native lane
 * runs the same cases (scripts/lib/native-history-write-order.mjs).
 */
const expected = JSON.parse(readFileSync(path.resolve(process.cwd(), 'tests/unit/fixtures/history-write-order-expected.json'), 'utf8'));
const workerSource = readFileSync(path.resolve(process.cwd(), '../viewer-dist/web/worker.js'), 'utf8');
const wasmBinary = new Uint8Array(readFileSync(path.resolve(process.cwd(), 'vendor/sql.js/sql-wasm.wasm')));

/** sql.js whose answer to the worker's UPDATE probe leaves out the trigger programs. */
async function sqlJsLettingTriggersRun(config: any) {
    const SQL = await initSqlJs(config);
    SQL.Database = new Proxy(SQL.Database, {
        construct(target: any, args: any[]) {
            const database: any = Reflect.construct(target, args);
            const exec = database.exec.bind(database);
            database.exec = (sql: string, ...rest: unknown[]) => {
                const results = exec(sql, ...rest);
                if (UPDATE_PROBE.test(sql) && results[0]) {
                    results[0].values = withoutTriggerPrograms(results[0].values, (row: unknown[]) => row[1]);
                }
                return results;
            };
            return database;
        }
    });
    return SQL;
}

async function workerInvoker(smallEntryLimit?: number) {
    const responses: any[] = [];
    const self: any = {
        initSqlJs: sqlJsLettingTriggersRun, postMessage(message: unknown) { responses.push(message); },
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
        const messageId = 'write_order_' + ++id;
        await self.onmessage({ data: { channel: 'rpc', content: { kind: 'invoke', messageId, targetMethod: method, payload } } });
        const index = responses.findIndex(message => message.content?.messageId === messageId);
        assert.notStrictEqual(index, -1, 'the worker did not answer ' + method);
        const [response] = responses.splice(index, 1);
        if (!response.content.success) throw new Error(response.content.errorMessage ?? JSON.stringify(response.content.error));
        return response.content.data;
    };
    await invoke('initializeDatabase', 'write-order.db', { content: null, wasmBinary });
    return invoke;
}

it('the write order fixture holds every case', () => {
    assert.equal(WRITE_ORDER_CASES.length, expected.cases);
    assert.deepEqual(WRITE_ORDER_CASES.map((kase: any) => kase.name), expected.wasm.map((entry: any) => entry.name));
});

it('a UNIQUE index made after an edit leaves its undo and redo as they were (WebAssembly)', async () => {
    const invoke = await workerInvoker();
    await invoke('runQuery', LATER_INDEX_SCHEMA);
    const got: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    await runLaterIndexCases(invoke, encodeCellEdits, (name: string, actual: unknown, expectedValue: unknown) => { got[name] = actual; want[name] = expectedValue; });
    assert.ok(Object.keys(want).length > 20);
    assert.deepStrictEqual(got, want);
});

// Each entry where its size puts it, then each in a TEMP table of its own.
for (const [smallEntryLimit, where] of [[undefined, ''], [0, ', each entry in its own TEMP table']] as const) {
    describe('the ordered write, write by write (WebAssembly)' + where, () => {
        for (const [index, kase] of (WRITE_ORDER_CASES as any[]).entries()) {
            it(kase.name, async () => {
                const invoke = await workerInvoker(smallEntryLimit);
                await invoke('runQuery', kase.schema);
                assert.deepStrictEqual(await runWriteOrderCase(invoke, kase, encodeCellEdits), expected.wasm[index].trace);
            });
        }
    });
}
