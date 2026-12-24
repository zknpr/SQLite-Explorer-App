import './vscode_mock_setup';

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import path from 'node:path';
import vm from 'node:vm';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';
import { withGridPageRows } from '../../src/core/grid-page-columns';
// @ts-expect-error -- a plain ESM helper shared with the native lane.
import { TABLE_READ_CASES, TABLE_READ_SCHEMA } from './helpers/table-read-cases.mjs';

/**
 * The grid's table reads (helpers/table-read-cases.mjs) through the shipped
 * worker (viewer-dist/web/worker.js) on sql.js. The native lane runs the same
 * cases through the sidecar (scripts/lib/native-table-reads.mjs).
 */
const workerSource = readFileSync(path.resolve(process.cwd(), '../viewer-dist/web/worker.js'), 'utf8');
const wasmBinary = new Uint8Array(readFileSync(path.resolve(process.cwd(), 'vendor/sql.js/sql-wasm.wasm')));

async function startEngine(schema: string) {
    const SQL = await initSqlJs({ wasmBinary: wasmBinary.slice().buffer });
    const seed = new SQL.Database();
    seed.exec(schema);
    const content = seed.export();
    seed.close();
    let scans = 0;
    const { exec } = SQL.Database.prototype;
    SQL.Database.prototype.exec = function (sql: string, params?: any) {
        if (/^SELECT COUNT\(\*\)/.test(sql)) scans += 1;
        return exec.call(this, sql, params);
    };
    const responses: any[] = [];
    const self: any = { initSqlJs: async () => SQL, postMessage(message: unknown) { responses.push(message); } };
    const context = vm.createContext({
        self, importScripts() {}, console: { log() {}, info() {}, warn() {}, error() {} },
        Uint8Array, Int32Array, ArrayBuffer, SharedArrayBuffer, Atomics, DataView, crypto: webcrypto,
        TextEncoder, TextDecoder, Date, performance, setTimeout, clearTimeout
    });
    new vm.Script(workerSource, { filename: 'worker.js' }).runInContext(context);
    let id = 0;
    const invoke = async (method: string, ...payload: unknown[]) => {
        const messageId = 'table_read_' + ++id;
        await self.onmessage({ data: { channel: 'rpc', content: { kind: 'invoke', messageId, targetMethod: method, payload } } });
        const index = responses.findIndex(message => message.content?.messageId === messageId);
        assert.notStrictEqual(index, -1, 'the worker did not answer ' + method);
        const [response] = responses.splice(index, 1);
        if (!response.content.success) throw new Error(response.content.errorMessage ?? JSON.stringify(response.content.error));
        return response.content.data;
    };
    await invoke('initializeDatabase', 'table-reads.db', { content, wasmBinary });
    return {
        invoke,
        scans: () => scans,
        transports: [undefined, 'columns'],
        // Cloned as postMessage clones it, which also brings the columns' arrays into this realm.
        page: async (table: string, options: object) => withGridPageRows(structuredClone(await invoke('fetchTableData', table, options)))
    };
}

describe('the grid\'s table reads (WebAssembly)', () => {
    for (const kase of TABLE_READ_CASES as any[]) {
        it(kase.name, async () => kase.run(await startEngine(kase.schema ?? TABLE_READ_SCHEMA)));
    }
});
