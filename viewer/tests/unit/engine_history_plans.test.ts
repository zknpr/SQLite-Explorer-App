import './vscode_mock_setup';

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import path from 'node:path';
import vm from 'node:vm';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';
import { encodeCellEdits, encodeRowIds } from '../../src/core/history-codec';

/**
 * Engine-side history's statements seek the table, never scan it. The
 * history tables have no statistics; once the user's table has some
 * (ANALYZE), SQLite's planner chose, for a WITHOUT ROWID table, to scan the
 * whole table and probe the history (an UPDATE ... FROM it, a row-value IN
 * under the key's collation): a one-row delete of a 1,000,000-row table took
 * 135 ms where it takes 1.5. Every statement the worker prepares while it
 * edits, deletes, inserts and replays is explained here, as SQLite would run
 * it, on an analyzed table, and none may scan it, nor the copies of itself the
 * history is joined to (h1, h2, ..., one a column: orderedPass).
 */
const workerSource = readFileSync(path.resolve(process.cwd(), '../viewer-dist/web/worker.js'), 'utf8');
const wasmBinary = new Uint8Array(readFileSync(path.resolve(process.cwd(), 'vendor/sql.js/sql-wasm.wasm')));

async function plannedWorker() {
    const scans: Array<{ sql: string; plan: string[] }> = [];
    const joined: string[] = [];
    let explain = false;
    const responses: any[] = [];
    const self: any = {
        initSqlJs: async (config: any) => {
            const SQL = await initSqlJs(config);
            const Base = SQL.Database;
            SQL.Database = new Proxy(Base, {
                construct(target: any, args: any[]) {
                    const database: any = Reflect.construct(target, args);
                    const prepare = database.prepare.bind(database);
                    database.prepare = (sql: string, ...rest: unknown[]) => {
                        const statement = prepare(sql, ...rest);
                        if (explain && /__sqlx/.test(sql) && !/^\s*(CREATE|DROP|EXPLAIN)/i.test(sql)) {
                            const plan = database.exec('EXPLAIN QUERY PLAN ' + sql)[0]?.values.map((row: unknown[]) => String(row[3])) ?? [];
                            if (/ AS h0 CROSS JOIN /.test(sql)) joined.push(sql);
                            if (plan.some((detail: string) => /^SCAN ((main\.)?(big|keyed)|h[1-9]\d*)\b/.test(detail))) scans.push({ sql: sql.slice(0, 200), plan });
                        }
                        return statement;
                    };
                    return database;
                }
            });
            return SQL;
        },
        postMessage(message: unknown) { responses.push(message); }
    };
    const context = vm.createContext({
        self, importScripts() {}, console: { log() {}, info() {}, warn() {}, error() {} },
        Uint8Array, Int32Array, ArrayBuffer, SharedArrayBuffer, Atomics, DataView, crypto: webcrypto,
        TextEncoder, TextDecoder, Date, performance, setTimeout, clearTimeout
    });
    new vm.Script(workerSource, { filename: 'worker.js' }).runInContext(context);
    let id = 0;
    const invoke = async (method: string, ...payload: unknown[]) => {
        const messageId = 'plan_' + ++id;
        await self.onmessage({ data: { channel: 'rpc', content: { kind: 'invoke', messageId, targetMethod: method, payload } } });
        const [response] = responses.splice(responses.findIndex(message => message.content?.messageId === messageId), 1);
        if (!response.content.success) throw new Error(response.content.errorMessage);
        return response.content.data;
    };
    await invoke('initializeDatabase', 'plans.db', { content: null, wasmBinary });
    return { invoke, scans, joined, explaining: (on: boolean) => { explain = on; } };
}

describe('engine-side history seeks the table, never scans it', () => {
    it('on analyzed rowid and WITHOUT ROWID tables, for edits, deletes, inserts and their replays', async () => {
        const { invoke, scans, joined, explaining } = await plannedWorker();
        await invoke('runQuery', 'CREATE TABLE big (id INTEGER PRIMARY KEY, a TEXT, u TEXT UNIQUE)');
        await invoke('runQuery', "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000) INSERT INTO big SELECT i, 'a' || i, 'u' || i FROM n");
        await invoke('runQuery', 'CREATE TABLE keyed (x TEXT, y INTEGER, v TEXT, w TEXT, PRIMARY KEY (x, y)) WITHOUT ROWID');
        await invoke('runQuery', "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000) INSERT INTO keyed SELECT 'x' || (i % 100), i, 'v', 'w' FROM n");
        await invoke('runQuery', 'ANALYZE main');
        const keys = (await invoke('fetchTableData', 'keyed', { columns: ['rowid', 'v'], limit: 16, offset: 100 })).rows.map((row: unknown[]) => row[0]);
        const rows = Array.from({ length: 12 }, (_, i) => i);
        explaining(true);
        const replay = async (answer: any) => {
            await invoke('undoHistoryEntry', answer.history.id);
            await invoke('redoHistoryEntry', answer.history.id);
        };
        for (const [table, updates] of [
            ['big', [{ rowId: 5, column: 'a', value: 'z' }]],
            ['big', [{ rowId: 6, column: 'a', value: 'z' }, { rowId: 6, column: 'u', value: 'z6' }]],
            ['big', [{ rowId: 7, column: 'id', value: 900000 }]],
            ['keyed', [{ rowId: keys[0], column: 'v', value: 'w' }]],
            ['keyed', [{ rowId: keys[1], column: 'y', value: 900000 }]],
            // Whole rows, then whole columns, written in order.
            ['big', rows.flatMap(i => [{ rowId: 100 + i, column: 'a', value: 'r' }, { rowId: 100 + i, column: 'u', value: 'r' + i }])],
            ['big', [...rows.map(i => ({ rowId: 200 + i, column: 'a', value: 'c' })), ...rows.map(i => ({ rowId: 200 + i, column: 'u', value: 'c' + i }))]],
            ['keyed', rows.flatMap(i => [{ rowId: keys[4 + i], column: 'v', value: 'r' }, { rowId: keys[4 + i], column: 'w', value: 'r' }])],
            ['keyed', [...rows.map(i => ({ rowId: keys[4 + i], column: 'v', value: 'c' })), ...rows.map(i => ({ rowId: keys[4 + i], column: 'w', value: 'c' }))]]
        ] as const) {
            await replay(await invoke('updateCellBatch', table, encodeCellEdits(table, updates as any), null, null, null, null, null));
        }
        for (const [table, ids] of [['big', [8, 9]], ['keyed', [keys[2]]]] as const) {
            await replay(await invoke('deleteRows', table, encodeRowIds(ids as any), null));
        }
        await replay(await invoke('insertRowWithHistory', 'keyed', { x: 'new', y: 1, v: 'n' }, 1048576, null));
        await replay(await invoke('importRows', 'big', [{ a: 'imported' }], {}));
        explaining(false);
        assert.deepEqual(scans, []);
        assert.ok(joined.length > 0, 'no whole-row batch joined the history to itself');
    });
});
