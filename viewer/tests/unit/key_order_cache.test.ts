import './vscode_mock_setup';

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import path from 'node:path';
import vm from 'node:vm';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';
import { encodeCellEdits, encodeRowIds } from '../../src/core/history-codec';
import { encodePrimaryKeyRecordId } from '../../src/core/row-identity';

/**
 * What the key-order verdict (worker.js keyOrderTables) survives, through the
 * shipped worker (viewer-dist/web/worker.js) on sql.js: the scan reads the
 * whole table, so a session that only reads between its edits scans once, and
 * a message that may have changed a key b-tree, or ended the transaction it
 * started in, makes the next write scan again. Scans are counted at the
 * connection (the scan's own window frame names it).
 */
const workerSource = readFileSync(path.resolve(process.cwd(), '../viewer-dist/web/worker.js'), 'utf8');
const wasmBinary = new Uint8Array(readFileSync(path.resolve(process.cwd(), 'vendor/sql.js/sql-wasm.wasm')));
const SCAN = 'ROWS BETWEEN 1 PRECEDING AND 1 PRECEDING';
let scans = 0;
/** An exec whose SQL starts with this runs a ROLLBACK first, once: SQLite rolling a transaction back inside a message. */
let rollBackBefore: string | null = null;
/** An exec or prepare whose SQL starts with `before` runs `sql` first, once (the writes prepare their savepoints). */
let injected: { before: string; sql: string } | null = null;

async function countingInitSqlJs(config: unknown) {
    const SQL: any = await initSqlJs(config as any);
    const proto = SQL.Database.prototype;
    if (!proto.__keyOrderCounted) {
        const exec = proto.exec;
        const prepare = proto.prepare;
        const inject = (database: unknown, sql: unknown) => {
            if (injected !== null && typeof sql === 'string' && sql.startsWith(injected.before)) {
                const run = injected.sql;
                injected = null;
                exec.call(database, run);
            }
        };
        proto.exec = function (this: unknown, sql: unknown, ...rest: unknown[]) {
            if (typeof sql === 'string') {
                if (sql.includes(SCAN)) scans++;
                if (rollBackBefore !== null && sql.startsWith(rollBackBefore)) {
                    rollBackBefore = null;
                    exec.call(this, 'ROLLBACK');
                }
            }
            inject(this, sql);
            return exec.call(this, sql, ...rest);
        };
        proto.prepare = function (this: unknown, sql: unknown, ...rest: unknown[]) {
            inject(this, sql);
            return prepare.call(this, sql, ...rest);
        };
        proto.__keyOrderCounted = true;
    }
    return SQL;
}

async function seeded(schema: string): Promise<Uint8Array> {
    const SQL = await initSqlJs({ wasmBinary: wasmBinary.slice().buffer });
    const db = new SQL.Database();
    db.exec(schema);
    const content = db.export();
    db.close();
    return content;
}

async function workerInvoker(content: Uint8Array) {
    const responses: any[] = [];
    const self: any = { initSqlJs: countingInitSqlJs, postMessage(message: unknown) { responses.push(message); } };
    const context = vm.createContext({
        self, importScripts() {}, console: { log() {}, info() {}, warn() {}, error() {} },
        Uint8Array, Int32Array, ArrayBuffer, SharedArrayBuffer, Atomics, DataView, crypto: webcrypto,
        TextEncoder, TextDecoder, Date, performance, setTimeout, clearTimeout
    });
    new vm.Script(workerSource, { filename: 'worker.js' }).runInContext(context);
    let id = 0;
    const invoke = async (method: string, ...payload: unknown[]) => {
        const messageId = 'key_order_' + ++id;
        await self.onmessage({ data: { channel: 'rpc', content: { kind: 'invoke', messageId, targetMethod: method, payload } } });
        const index = responses.findIndex(message => message.content?.messageId === messageId);
        assert.notStrictEqual(index, -1, 'the worker did not answer ' + method);
        const [response] = responses.splice(index, 1);
        if (!response.content.success) throw new Error(response.content.errorMessage ?? JSON.stringify(response.content.error));
        return response.content.data;
    };
    await invoke('initializeDatabase', 'key-order.db', { content, wasmBinary });
    return invoke;
}

const A = [{ identifier: 'a', declaredType: 'TEXT', position: 1 }];
const edit = (invoke: (method: string, ...payload: unknown[]) => Promise<any>, table: string, key: string, value: string) =>
    invoke('updateCellBatch', table, encodeCellEdits(table, [{ rowId: encodePrimaryKeyRecordId(A, [key]), column: 'v', value }]), null, null, null, null, null);

describe('the key-order verdict across a session (WebAssembly)', () => {
    it('a session that only reads between its edits scans once; a message that may write makes the next edit scan', async () => {
        const invoke = await workerInvoker(await seeded(
            'CREATE TABLE t (a TEXT, v TEXT, PRIMARY KEY (a COLLATE NOCASE)) WITHOUT ROWID; ' +
            "INSERT INTO t VALUES ('ADMIN', 'one'), ('bob', 'two'), ('Carol', 'three'); " +
            'CREATE INDEX t_v ON t (v); CREATE VIEW tv AS SELECT * FROM t;'
        ));
        scans = 0;
        const steps: [string, () => Promise<unknown>, number][] = [
            ['a page sorted by a column', () => invoke('fetchTableData', 't', { columns: ['rowid', 'a', 'v'], orderBy: 'v', orderDir: 'ASC', limit: 100, offset: 0 }), 0],
            ['the first edit', () => edit(invoke, 't', 'ADMIN', 'e1'), 1],
            ['Settings (getPragmas), then an edit', async () => { await invoke('getPragmas'); return edit(invoke, 't', 'bob', 'e2'); }, 1],
            ['a console SELECT, then an edit', async () => { await invoke('runConsole', 'SELECT count(*) FROM t', {}); return edit(invoke, 't', 'Carol', 'e3'); }, 1],
            ['undo and redo', async () => { const entry = await edit(invoke, 't', 'ADMIN', 'e4'); await invoke('undoHistoryEntry', entry.history.id); return invoke('redoHistoryEntry', entry.history.id); }, 1],
            ['view, import, index and query-workspace reads, a console run of reads only and a plan, then an edit', async () => {
                await invoke('getViewDefinition', 'tv');
                await invoke('getImportTarget', 't');
                await invoke('findDependentIndexes', 't', ['v']);
                await invoke('executeReadQuery', 'SELECT * FROM t', '[]');
                await invoke('runConsole', 'SELECT 1; VALUES (2); WITH x AS (SELECT 3) SELECT * FROM x', {});
                await invoke('runConsole', 'SELECT * FROM t', { explain: true });
                return edit(invoke, 't', 'bob', 'e5');
            }, 1],
            ['a cell read session with no transaction open (its SAVEPOINT begins one and its close ends it), then an edit', async () => {
                const session = await invoke('openCellReadSession', { table: 't', rowId: encodePrimaryKeyRecordId(A, ['ADMIN']), column: 'v' });
                await invoke('readCellChunk', session.sessionId, 0, 64);
                await invoke('closeCellReadSession', session.sessionId);
                return edit(invoke, 't', 'Carol', 'e5b');
            }, 1],
            ['a console UPDATE, then an edit', async () => { await invoke('runConsole', 'UPDATE t SET v = v', {}); return edit(invoke, 't', 'bob', 'e6'); }, 2],
            ['a console WITH ... DELETE, then an edit', async () => { await invoke('runConsole', "WITH x AS (SELECT 1) DELETE FROM t WHERE a = 'none'", {}); return edit(invoke, 't', 'bob', 'e7'); }, 3],
            ['a console pragma, then an edit', async () => { await invoke('runConsole', 'PRAGMA user_version', {}); return edit(invoke, 't', 'bob', 'e8'); }, 4],
            ['a plan of a pragma, then an edit', async () => { await invoke('runConsole', 'PRAGMA writable_schema', { explain: true }); return edit(invoke, 't', 'bob', 'e9'); }, 5]
        ];
        for (const [name, step, expected] of steps) {
            await step();
            assert.strictEqual(scans, expected, name + ': ' + scans + ' scans so far, not ' + expected);
        }
    });

    it('a write refused at statement level keeps it; a refusal for want of room, a console write and a table first read inside the refusal scan again', async () => {
        const invoke = await workerInvoker(await seeded(
            "CREATE TABLE t (a TEXT PRIMARY KEY, v TEXT, n TEXT NOT NULL DEFAULT '') WITHOUT ROWID; " +
            "CREATE TABLE t2 (a TEXT PRIMARY KEY, v TEXT, n TEXT NOT NULL DEFAULT '') WITHOUT ROWID; CREATE TABLE o (x); " +
            "INSERT INTO t (a, v) VALUES ('a', 'one'), ('b', 'two'), ('c', 'three'); INSERT INTO t2 (a, v) VALUES ('a', 'one'), ('b', 'two');"
        ));
        const refused = (table: string, column: string, value: string | null, pattern: RegExp) => assert.rejects(
            invoke('updateCellBatch', table, encodeCellEdits(table, [{ rowId: encodePrimaryKeyRecordId(A, ['a']), column, value }]), null, null, null, null, null),
            pattern
        );
        scans = 0;
        const steps: [string, () => Promise<unknown>, number][] = [
            ['the first edit', () => edit(invoke, 't', 'a', 'e1'), 1],
            ['an edit refused by NOT NULL, then an edit', async () => { await refused('t', 'n', null, /NOT NULL constraint failed/); return edit(invoke, 't', 'b', 'e2'); }, 1],
            ['an edit of a column that does not exist, then an edit', async () => { await refused('t', 'nope', 'x', /no such column/); return edit(invoke, 't', 'c', 'e3'); }, 1],
            // t2 is first read inside the refused edit: only t is kept.
            ['a refused edit of another table, read first inside it', () => refused('t2', 'n', null, /NOT NULL constraint failed/), 2],
            ['then an edit of that table', () => edit(invoke, 't2', 'b', 'e4'), 3],
            ['then an edit of the first table', () => edit(invoke, 't', 'a', 'e5'), 3],
            ['a console write, then an edit', async () => { await invoke('runConsole', "INSERT INTO o (x) VALUES ('console')", {}); return edit(invoke, 't', 'b', 'e6'); }, 4],
            ['a page limit set in the console, then an edit', async () => {
                const pages = (await invoke('runConsole', 'PRAGMA page_count', {})).results[0].rows[0][0];
                await invoke('runConsole', `PRAGMA max_page_count = ${Number(pages) + 1}`, {});
                return edit(invoke, 't', 'c', 'e7');
            }, 5],
            // SQLITE_FULL: not a statement-level code, whatever SQLite kept.
            ['an edit refused for want of room, then an edit', async () => {
                await assert.rejects(edit(invoke, 't', 'a', 'Z'.repeat(40000)), /database or disk is full/);
                return edit(invoke, 't', 'b', 'e8');
            }, 6]
        ];
        for (const [name, step, expected] of steps) {
            await step();
            assert.strictEqual(scans, expected, name + ': ' + scans + ' scans so far, not ' + expected);
        }
    });

    it('inside a console transaction, a refusal at statement level of each write the native host runs in a reply savepoint keeps it; another write\'s refusal does not', async () => {
        const invoke = await workerInvoker(await seeded(
            "CREATE TABLE t (a TEXT PRIMARY KEY, v TEXT, n TEXT NOT NULL DEFAULT '') WITHOUT ROWID; " +
            "INSERT INTO t (a, v) VALUES ('a', 'one'), ('b', 'two'), ('c', 'three'), ('keep', 'kept'); " +
            "CREATE TABLE child (k TEXT REFERENCES t (a)); INSERT INTO child VALUES ('keep');"
        ));
        await invoke('runConsole', 'PRAGMA foreign_keys = ON', {});
        await invoke('runConsole', 'BEGIN', {});
        scans = 0;
        const refusedEdit = () => assert.rejects(
            invoke('updateCellBatch', 't', encodeCellEdits('t', [{ rowId: encodePrimaryKeyRecordId(A, ['a']), column: 'n', value: null }]), null, null, null, null, null),
            /NOT NULL constraint failed/
        );
        const steps: [string, () => Promise<unknown>, number][] = [
            ['the first edit', () => edit(invoke, 't', 'a', 'e1'), 1],
            ['a cell edit refused by NOT NULL, then an edit', async () => { await refusedEdit(); return edit(invoke, 't', 'b', 'e2'); }, 1],
            ['a row insert refused by NOT NULL, then an edit', async () => {
                await assert.rejects(invoke('insertRowWithHistory', 't', { a: 'new', n: null }, null, null), /NOT NULL constraint failed/);
                return edit(invoke, 't', 'c', 'e3');
            }, 1],
            ['an import refused by NOT NULL, then an edit', async () => {
                await assert.rejects(invoke('importRows', 't', [{ a: 'new', n: null }], {}), /NOT NULL constraint failed/);
                return edit(invoke, 't', 'a', 'e4');
            }, 1],
            ['a row delete refused by a foreign key, then an edit', async () => {
                await assert.rejects(invoke('deleteRows', 't', encodeRowIds([encodePrimaryKeyRecordId(A, ['keep'])]), null), /FOREIGN KEY constraint failed/);
                return edit(invoke, 't', 'b', 'e5');
            }, 1],
            // Natively insertRow runs in no reply savepoint: its refusal drops it on both engines.
            ['a refused insertRow, then an edit', async () => {
                await assert.rejects(invoke('insertRow', 't', { a: 'new', n: null }, null), /NOT NULL constraint failed/);
                return edit(invoke, 't', 'c', 'e6');
            }, 2]
        ];
        for (const [name, step, expected] of steps) {
            await step();
            assert.strictEqual(scans, expected, name + ': ' + scans + ' scans so far, not ' + expected);
        }
    });

    it('a refusal in a transaction SQLite no longer holds drops it, and a console transaction gone with it is not read as kept', async () => {
        // None of the four writes meets a statement-level code that ends the
        // transaction (they say OR ABORT and refuse a table with an applicable
        // trigger before writing, so no RAISE(ROLLBACK)): the rollback is
        // injected inside the write. An edit's own ROLLBACK TO then finds no
        // savepoint and its history answers with no SQLite code; an insert,
        // import or delete reports its statement's own code, met with no
        // transaction open (sqlite3_get_autocommit), which alone drops it there.
        const invoke = await workerInvoker(await seeded(
            "CREATE TABLE t (a TEXT PRIMARY KEY, v TEXT, n TEXT NOT NULL DEFAULT '') WITHOUT ROWID; INSERT INTO t (a, v) VALUES ('a', 'one'), ('b', 'two'); " +
            "CREATE TABLE folded (a TEXT, v TEXT, n TEXT NOT NULL DEFAULT '', PRIMARY KEY (a)) WITHOUT ROWID; INSERT INTO folded (a, v) VALUES ('A', 'upper A'), ('a', 'lower a'), ('b', 'lower b'); " +
            "PRAGMA writable_schema = ON; UPDATE sqlite_schema SET sql = 'CREATE TABLE folded (a TEXT, v TEXT, n TEXT NOT NULL DEFAULT '''', PRIMARY KEY (a COLLATE NOCASE)) WITHOUT ROWID' WHERE name = 'folded'; PRAGMA writable_schema = OFF;"
        ));
        const refusedEdit = (table: string, key: string) => assert.rejects(
            invoke('updateCellBatch', table, encodeCellEdits(table, [{ rowId: encodePrimaryKeyRecordId(A, [key]), column: 'n', value: null }]), null, null, null, null, null),
            /Could not keep the history of an edit of/
        );
        // With no transaction open at the start.
        scans = 0;
        await edit(invoke, 't', 'a', 'e1');
        assert.strictEqual(scans, 1);
        injected = { before: 'CREATE TEMP VIEW "__sqlx_unit"', sql: 'ROLLBACK' };
        await refusedEdit('t', 'a');
        assert.strictEqual(injected, null, 'the ROLLBACK was not injected');
        await edit(invoke, 't', 'b', 'e2');
        assert.strictEqual(scans, 2, 'a refusal whose transaction had ended kept the key order');
        const others: [string, string, () => Promise<unknown>, RegExp][] = [
            ['a row insert', 'INSERT OR ABORT', () => invoke('insertRowWithHistory', 't', { a: 'new', n: null }, null, null), /NOT NULL constraint failed/],
            ['an import', 'INSERT OR ABORT', () => invoke('importRows', 't', [{ a: 'new', n: null }], {}), /NOT NULL constraint failed/],
            ['a row delete', 'INSERT INTO "__sqlx_unit"', () => invoke('deleteRows', 't', encodeRowIds([encodePrimaryKeyRecordId(A, ['a'])]), null), /no such table/]
        ];
        for (const [name, before, write, refusal] of others) {
            const atStart: number = scans;
            injected = { before, sql: 'ROLLBACK' };
            await assert.rejects(write(), refusal, name);
            assert.strictEqual(injected, null, name + ': the ROLLBACK was not injected');
            await edit(invoke, 't', 'b', 'after ' + name);
            assert.strictEqual(scans, atStart + 1, name + ' refused after its transaction had ended kept the key order');
        }
        // Inside a console transaction that took the twin out: the rollback
        // brings it back, and the next edit of A must see it.
        const tree = async () => (await invoke('fetchTableData', 'folded', { columns: ['rowid', 'a', 'v'], limit: 100, offset: 0 })).rows
            .map((row: unknown[]) => row[1] + '=' + row[2]).sort().join(', ');
        await invoke('runConsole', 'BEGIN', {});
        await invoke('runConsole', "DELETE FROM folded WHERE CAST(a AS BLOB) = CAST('a' AS BLOB)", {});
        await edit(invoke, 'folded', 'A', 'while repaired');
        assert.strictEqual(await tree(), 'A=while repaired, b=lower b');
        injected = { before: 'CREATE TEMP VIEW "__sqlx_unit"', sql: 'ROLLBACK' };
        await refusedEdit('folded', 'A');
        assert.strictEqual(injected, null, 'the ROLLBACK was not injected');
        const before = await tree();
        assert.strictEqual(before, 'A=upper A, a=lower a, b=lower b');
        await assert.rejects(edit(invoke, 'folded', 'A', 'edited'), /row not in PRIMARY KEY order/);
        assert.strictEqual(await tree(), before, 'the edit changed the table');
    });

    it('a refused write that ends in another transaction state than it began in drops it', async () => {
        const invoke = await workerInvoker(await seeded(
            "CREATE TABLE t (a TEXT PRIMARY KEY, v TEXT, n TEXT NOT NULL DEFAULT '') WITHOUT ROWID; INSERT INTO t (a, v) VALUES ('a', 'one'), ('b', 'two');"
        ));
        scans = 0;
        await edit(invoke, 't', 'a', 'e1');
        assert.strictEqual(scans, 1);
        // A transaction begun inside the refused edit outlives it.
        injected = { before: 'SAVEPOINT', sql: 'BEGIN' };
        await assert.rejects(
            invoke('updateCellBatch', 't', encodeCellEdits('t', [{ rowId: encodePrimaryKeyRecordId(A, ['a']), column: 'n', value: null }]), null, null, null, null, null),
            /NOT NULL constraint failed/
        );
        assert.strictEqual(injected, null, 'the BEGIN was not injected');
        await edit(invoke, 't', 'b', 'e2');
        assert.strictEqual(scans, 2, 'a refusal that left a transaction open kept the key order');
    });

    it('a message that ends with its transaction rolled back makes the next edit scan again', async () => {
        // [A, a, b] written under BINARY, the key declared COLLATE NOCASE after:
        // an edit of A overwrote a (key_twin_writes.test.ts).
        const invoke = await workerInvoker(await seeded(
            "CREATE TABLE folded (a TEXT, v TEXT, PRIMARY KEY (a)) WITHOUT ROWID; INSERT INTO folded VALUES ('A', 'upper A'), ('a', 'lower a'), ('b', 'lower b'); " +
            "PRAGMA writable_schema = ON; UPDATE sqlite_schema SET sql = 'CREATE TABLE folded (a TEXT, v TEXT, PRIMARY KEY (a COLLATE NOCASE)) WITHOUT ROWID' WHERE name = 'folded'; PRAGMA writable_schema = OFF;"
        ));
        // Read through fetchTableData, which keeps the verdict (a runQuery would drop it).
        const tree = async () => (await invoke('fetchTableData', 'folded', { columns: ['rowid', 'a', 'v'], limit: 100, offset: 0 })).rows
            .map((row: unknown[]) => row[1] + '=' + row[2]).sort().join(', ');
        await invoke('runConsole', 'BEGIN', {});
        await invoke('runConsole', "DELETE FROM folded WHERE CAST(a AS BLOB) = CAST('a' AS BLOB)", {});
        // In order without the twin: the edit lands, and the verdict is kept.
        await edit(invoke, 'folded', 'A', 'while repaired');
        assert.strictEqual(await tree(), 'A=while repaired, b=lower b');
        // SQLite rolls the transaction back inside a message that otherwise
        // keeps the verdict (as it does an out-of-memory or I/O error): the
        // twin is back, and the scan never saw it.
        rollBackBefore = 'PRAGMA foreign_keys';
        await invoke('getPragmas');
        assert.strictEqual(rollBackBefore, null, 'the rollback was not injected');
        const before = await tree();
        assert.strictEqual(before, 'A=upper A, a=lower a, b=lower b');
        await assert.rejects(edit(invoke, 'folded', 'A', 'edited'), /row not in PRIMARY KEY order/);
        assert.strictEqual(await tree(), before, 'the edit changed the table');
    });
});
