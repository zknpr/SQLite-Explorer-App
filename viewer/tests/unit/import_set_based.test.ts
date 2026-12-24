import './vscode_mock_setup';

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import path from 'node:path';
import vm from 'node:vm';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';
import { decodeImportRows, encodeImportRows, type EncodedImportRows } from '../../src/core/import-request';
// @ts-expect-error -- a plain ESM helper shared with the native lane.
import { IMPORT_CASES, runImportCase } from './helpers/import-set-based-cases.mjs';

/**
 * An import written by one statement against the same import a row at a time
 * (helpers/import-set-based-cases.mjs), through the shipped worker
 * (viewer-dist/web/worker.js) on sql.js, and the request itself. The native
 * lane runs the same cases through the sidecar
 * (scripts/lib/native-import-set-based.mjs).
 */
const workerSource = readFileSync(path.resolve(process.cwd(), '../viewer-dist/web/worker.js'), 'utf8');
const wasmBinary = new Uint8Array(readFileSync(path.resolve(process.cwd(), 'vendor/sql.js/sql-wasm.wasm')));

/** Whether a prepared statement is the import's one statement. */
const isSetBased = (sql: string) => /^INSERT OR ABORT INTO .* FROM pragma\.jsonb_each\(\?1\)/s.test(sql);

async function openWorker(schema: string, prepared: string[] = []) {
    const SQL = await initSqlJs({ wasmBinary: wasmBinary.slice().buffer });
    const seed = new SQL.Database();
    seed.exec(schema);
    const content = seed.export();
    seed.close();
    const responses: any[] = [];
    const self: any = {
        initSqlJs: async (config: any) => {
            const sqlJs = await initSqlJs(config);
            const Watched = new Proxy(sqlJs.Database, {
                construct(Target: any, args: any[]): object {
                    const database = Reflect.construct(Target, args) as any;
                    const prepare = database.prepare.bind(database);
                    database.prepare = (sql: string, ...rest: unknown[]) => { prepared.push(sql); return prepare(sql, ...rest); };
                    return database;
                }
            });
            return { ...sqlJs, Database: Watched };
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
        const messageId = 'import_' + ++id;
        await self.onmessage({ data: { channel: 'rpc', content: { kind: 'invoke', messageId, targetMethod: method, payload } } });
        const index = responses.findIndex(message => message.content?.messageId === messageId);
        assert.notStrictEqual(index, -1, 'the worker did not answer ' + method);
        const [response] = responses.splice(index, 1);
        if (!response.content.success) throw new Error(response.content.errorMessage ?? JSON.stringify(response.content.error));
        return response.content.data;
    };
    await invoke('initializeDatabase', 'import.db', { content, wasmBinary });
    return { invoke, close: async () => {} };
}

describe('an import as one statement stores what a row at a time stores (WebAssembly)', () => {
    for (const kase of IMPORT_CASES as any[]) {
        it(kase.name, async () => {
            const prepared: string[] = [];
            await runImportCase((schema: string) => openWorker(schema, prepared), kase, encodeImportRows);
            const wantsOneStatement = kase.oneStatement !== false;
            // The request's import comes second; a row at a time prepares an INSERT ... VALUES.
            assert.strictEqual(prepared.filter(isSetBased).length, wantsOneStatement ? 1 : 0, 'the one statement');
        });
    }
});

describe('an import a row at a time', () => {
    it('makes few statements for whole numbers past int32 mixed with others in many columns', async () => {
        const prepared: string[] = [];
        const names = Array.from({ length: 10 }, (_, c) => 'c' + c);
        const { invoke } = await openWorker(`CREATE TABLE t (${names.join(', ')})`, prepared);
        // Every mix of the two in ten columns.
        const rows = Array.from({ length: 1024 }, (_, i) => Object.fromEntries(names.map((name, c) => [name, i >> c & 1 ? 3e9 + i : i])));
        await invoke('importRows', 't', rows, {});
        const inserts = prepared.filter(sql => /^INSERT OR ABORT INTO .* VALUES \(/s.test(sql));
        assert.ok(inserts.length >= 1 && inserts.length <= names.length + 1, `${inserts.length} of ${prepared.length}: ${prepared.at(-1)?.slice(0, 80)}`);
        const sql = `SELECT count(*), ${names.map(name => `sum(typeof(${name}) = 'integer')`).join(', ')} FROM t`;
        assert.deepStrictEqual(Array.from((await invoke('runQuery', sql))[0].rows[0], Number), Array(11).fill(1024));
    });
});

describe('the import request', () => {
    it('gives back the rows it was made from', () => {
        let encoded = 0;
        for (const kase of IMPORT_CASES as any[]) {
            const request = encodeImportRows(kase.rows, kase.options?.maxEditValueBytes);
            if (!request) continue;
            encoded++;
            const wanted = kase.rows.map((row: Record<string, unknown>) =>
                Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Number.isNaN(value) ? null : value])));
            assert.deepStrictEqual(decodeImportRows(JSON.parse(JSON.stringify(request))), wanted, kase.name);
        }
        assert.ok(encoded > 30, String(encoded));
    });

    it('carries a column of decimals as integers of one scale, and any other number tagged', () => {
        const kinds = (...values: unknown[]) => { const { kinds, rows } = encodeImportRows(values.map(a => ({ a }))) as EncodedImportRows; return [kinds[0], rows]; };
        const scaled = (scale: number) => 4 | scale << 3;
        assert.deepStrictEqual(kinds(1, 19.99, null, 0.5), [scaled(2), '[[100],[1999],[null],[50]]']);
        assert.deepStrictEqual(kinds(3e9, 0.5), [scaled(1), '[[30000000000],[5]]']);
        // Whole numbers JavaScript holds exactly are JSON's own integers.
        assert.deepStrictEqual(kinds(3e9, 1), [0, '[[3000000000],[1]]']);
        assert.deepStrictEqual(kinds(2 ** 53 - 1), [0, '[[9007199254740991]]']);
        // Past 2^50 once scaled, no short decimal, a text beside it, or -0.
        assert.strictEqual(kinds(2 ** 50, 0.5)[0], 2);
        assert.strictEqual(kinds(2 ** 53)[0], 2);
        assert.strictEqual(kinds(1 / 3)[0], 2);
        assert.strictEqual(kinds(0.5, 'x')[0], 2);
        assert.strictEqual(kinds(0.5, -0)[0], 3);
        assert.deepStrictEqual(kinds(1, 'x', null), [0, '[[1],["x"],[null]]']);
    });

    it('is not made of wide rows SQLite would search longer than a row at a time takes', () => {
        const wide = (width: number, value: unknown) => encodeImportRows([Object.fromEntries(Array.from({ length: width }, (_, i) => ['c' + i, value]))]);
        assert.notStrictEqual(wide(256, 'x'), null);
        assert.notStrictEqual(wide(128, 0.25), null);
        assert.strictEqual(wide(256, 0.25), null);
        assert.notStrictEqual(wide(40, 1 / 3), null);
        assert.strictEqual(wide(64, 1 / 3), null);
    });

    it('is not made of rows that differ in their columns or hold anything but text, numbers and null', () => {
        for (const rows of [
            [], 'x', null, [null], [[1]], [{}], [{ a: 1 }, {}], [{ a: 1 }, { b: 1 }], [{ a: 1 }, { a: 1, b: 2 }], [{ a: 1, b: 2 }, { a: 1 }],
            [{ a: 1, A: 2 }], [{ a: true }], [{ a: 1n }], [{ a: new Uint8Array(1) }], [{ a: undefined }], [{ a: { b: 1 } }],
            [Object.fromEntries(Array.from({ length: 257 }, (_, i) => ['c' + i, 1]))], Array.from({ length: 100_001 }, () => ({ a: 1 }))
        ]) assert.strictEqual(encodeImportRows(rows), null);
        assert.strictEqual(encodeImportRows([{ a: 'x'.repeat(11) }], 10), null);
        assert.notStrictEqual(encodeImportRows([{ a: 'x'.repeat(10) }], 10), null);
    });

    it('that is not one is refused with nothing written', async () => {
        const good = encodeImportRows([{ a: 1, b: 'x' }, { a: 2 ** -20, b: 'y' }]) as EncodedImportRows;
        assert.deepStrictEqual(good, { columns: ['a', 'b'], kinds: [2, 0], n: 2, rows: '[[1,1,0,"x"],[2,1,-20,"y"]]' });
        const bad: Array<[string, unknown]> = [
            ['no columns', { ...good, columns: [], kinds: [] }],
            ['a column named twice', { ...good, columns: ['a', 'A'] }],
            ['a column that is no text', { ...good, columns: ['a', 1] }],
            ['a kind too few', { ...good, kinds: [2] }],
            ['a kind there is not', { ...good, kinds: [2, 5] }],
            ['a scale there is not', { ...good, kinds: [2, 4 | 16 << 3] }],
            ['fewer rows than it says', { ...good, n: 3 }],
            ['more rows than it says', { ...good, n: 1 }],
            ['no row count', { ...good, n: undefined }],
            ['too many rows', { ...good, n: 100_001 }],
            ['text that is no JSON', { ...good, rows: '[[1,1,0,"x"]' }],
            ['no array', { ...good, rows: '{"a":[1,1,0,"x"],"b":[1,1,0,"y"]}' }],
            ['a row too short', { ...good, rows: '[[1,1,0,"x"],[1,1,0]]' }],
            ['a row too long', { ...good, rows: '[[1,1,0,"x"],[1,1,0,"y",1]]' }],
            ['a row that is an object', { ...good, rows: '[[1,1,0,"x"],{"a":1,"b":2,"c":3,"d":4}]' }],
            ['a tag there is not', { ...good, rows: '[[1,1,0,"x"],[99,1,0,"y"]]' }],
            ['neither rows nor a request', { rows: 1 }]
        ];
        const accepted: string[] = [];
        for (const [name, request] of bad) {
            const { invoke } = await openWorker('CREATE TABLE t (a, b)');
            try { await invoke('importRows', 't', request, {}); accepted.push(name); } catch { /* refused */ }
            const stored = (await invoke('runQuery', 'SELECT count(*) FROM t'))[0].rows[0][0];
            if (!accepted.includes(name)) assert.strictEqual(Number(stored), 0, name);
        }
        assert.deepStrictEqual(accepted, []);
    });
});
