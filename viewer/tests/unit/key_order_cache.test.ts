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
import { KEY_ORDER_JOINING_READS, KEY_ORDER_JOINING_WRITES, PENDING_WORD_CHANNEL, PENDING_WORD_LENGTH, countPendingMessage } from '../../src/core/console-stop';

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
/** An edit's own read of the key order: one statement through the runtime library's aggregate (worker.js primaryKeyOrderScanSql). */
const OWN_READ = 'sqlite_explorer_key_order(';
let scans = 0;
/** The text of each key-order read the worker ran through exec (an edit's own), in order. */
const ownReadSql: string[] = [];
/**
 * The reads of the key order between requests (worker.js startKeyOrderBackground): started, and
 * prepared and not yet freed; and of those started, the ones through the edit's own statement
 * (aggregates: in a worker holding the page's word, stepped once).
 */
const background = { started: 0, active: 0, aggregates: 0 };
/** The progress checks SQLite made during each step of such an aggregate read, in order. */
const aggregateSteps: number[] = [];
/** Called at each of those checks, before the worker's own handler, with the step's number (from 1) and the check's. */
let onAggregateProgress: ((step: number, check: number) => void) | null = null;
let aggregateStepping = false;
/** Messages a worker is serving now: a statement prepared while there is none is a read between requests. */
let serving = 0;
/** Called at each step of a read between requests' statement (the key order's). */
let onBackgroundStep: (() => void) | null = null;
/** A page's check of its keys (worker.js statementReadsAnIndex, which asks for the plan first). */
let pageChecks = 0;
/** The text of each statement a worker prepared for a read between requests, in order. */
const backgroundSql: string[] = [];
/** An exec whose SQL starts with this runs a ROLLBACK first, once: SQLite rolling a transaction back inside a message. */
let rollBackBefore: string | null = null;
/** An exec, run or prepare whose SQL starts with `before` runs `sql` first, once (the writes run their savepoints and prepare the rest). */
let injected: { before: string; sql: string } | null = null;

async function countingInitSqlJs(config: unknown) {
    const SQL: any = await initSqlJs(config as any);
    const proto = SQL.Database.prototype;
    if (!proto.__keyOrderCounted) {
        const exec = proto.exec;
        const prepare = proto.prepare;
        const run = proto.run;
        const inject = (database: unknown, sql: unknown) => {
            if (injected !== null && typeof sql === 'string' && sql.startsWith(injected.before)) {
                const { sql: first } = injected;
                injected = null;
                exec.call(database, first);
            }
        };
        proto.exec = function (this: unknown, sql: unknown, ...rest: unknown[]) {
            if (typeof sql === 'string') {
                if (sql.includes(SCAN) || sql.includes(OWN_READ)) {
                    scans++;
                    ownReadSql.push(sql);
                }
                if (sql.startsWith('EXPLAIN QUERY PLAN ')) pageChecks++;
                if (rollBackBefore !== null && sql.startsWith(rollBackBefore)) {
                    rollBackBefore = null;
                    exec.call(this, 'ROLLBACK');
                }
            }
            inject(this, sql);
            return exec.call(this, sql, ...rest);
        };
        proto.run = function (this: unknown, sql: unknown, ...rest: unknown[]) {
            inject(this, sql);
            return run.call(this, sql, ...rest);
        };
        proto.prepare = function (this: unknown, sql: unknown, ...rest: unknown[]) {
            inject(this, sql);
            const statement = prepare.call(this, sql, ...rest);
            // The read between requests prepares its statement: the scan stepped in
            // slices or, in a worker holding the page's word, the aggregate stepped
            // once. An edit runs its own read through exec.
            const aggregate = typeof sql === 'string' && sql.includes(OWN_READ);
            if (typeof sql === 'string' && (serving === 0 || sql.includes(SCAN) || aggregate)) backgroundSql.push(sql);
            if (typeof sql === 'string' && (sql.includes(SCAN) || aggregate)) {
                background.started++;
                background.active++;
                if (aggregate) background.aggregates++;
                const free = statement.free;
                statement.free = function (this: unknown, ...args: unknown[]) {
                    background.active--;
                    return free.apply(this, args);
                };
                const step = statement.step;
                statement.step = function (this: unknown, ...args: unknown[]) {
                    if (!aggregate) {
                        onBackgroundStep?.();
                        return step.apply(this, args);
                    }
                    aggregateSteps.push(0);
                    aggregateStepping = true;
                    try {
                        return step.apply(this, args);
                    } finally {
                        aggregateStepping = false;
                    }
                };
            }
            return statement;
        };
        proto.__keyOrderCounted = true;
    }
    // The worker's progress handler reaches SQLite through addFunction (worker.js setProgressHandler).
    if (!SQL.__progressCounted) {
        const addFunction = SQL.addFunction;
        SQL.addFunction = (fn: (...args: unknown[]) => unknown, signature: string) => addFunction((...args: unknown[]) => {
            if (aggregateStepping) {
                const check = ++aggregateSteps[aggregateSteps.length - 1];
                onAggregateProgress?.(aggregateSteps.length, check);
            }
            return fn(...args);
        }, signature);
        SQL.__progressCounted = true;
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

/** A worker's pending word as the page hands it over (desktop-host.js handOverPendingWord): PENDING_WORD_LENGTH shared words at 0. */
const newPendingWord = () => new Int32Array(new SharedArrayBuffer(4 * PENDING_WORD_LENGTH));

/**
 * The worker in a context of its own, and its RPC. With `word`, the page's
 * count of messages waiting is handed over once the database is open, and each
 * message is counted on it before it is delivered, as desktop-host.js
 * postToWorker does (countPendingMessage); `invoke.post` delivers any other
 * message, counted, `invoke.uncounted` an RPC the page did not count (the
 * step hook below counts one itself), and `invoke.envelope` an RPC's message,
 * to be counted where a test posts it and sent, uncounted, after. `clock` is
 * the worker's performance; `config` is added to initializeDatabase's.
 */
async function workerInvoker(
    content: Uint8Array,
    timers: { setTimeout: typeof setTimeout, clearTimeout: typeof clearTimeout } = { setTimeout, clearTimeout },
    word: Int32Array | null = null,
    clock: { now(): number } = performance,
    channel: unknown = undefined,
    config: Record<string, unknown> = {}
) {
    const responses: any[] = [];
    const self: any = { initSqlJs: countingInitSqlJs, postMessage(message: unknown) { responses.push(message); } };
    const context = vm.createContext({
        self, importScripts() {}, console: { log() {}, info() {}, warn() {}, error() {} },
        Uint8Array, Int32Array, ArrayBuffer, SharedArrayBuffer, Atomics, DataView, crypto: webcrypto,
        TextEncoder, TextDecoder, Date, performance: clock, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
        ...(channel === undefined ? {} : { MessageChannel: channel })
    });
    new vm.Script(workerSource, { filename: 'worker.js' }).runInContext(context);
    let id = 0;
    let counting = false;
    const deliver = async (counted: boolean, data: unknown) => {
        if (counted && counting && word !== null) countPendingMessage(word, data);
        serving++;
        try {
            await self.onmessage({ data });
        } finally {
            serving--;
        }
    };
    const envelopeOf = (method: string, payload: unknown[]) =>
        ({ channel: 'rpc', content: { kind: 'invoke', messageId: 'key_order_' + ++id, targetMethod: method, payload } });
    const call = async (counted: boolean, method: string, payload: unknown[], data = envelopeOf(method, payload)) => {
        const { messageId } = data.content;
        await deliver(counted, data);
        const index = responses.findIndex(message => message.content?.messageId === messageId);
        assert.notStrictEqual(index, -1, 'the worker did not answer ' + method);
        const [response] = responses.splice(index, 1);
        if (!response.content.success) throw new Error(response.content.errorMessage ?? JSON.stringify(response.content.error));
        return response.content.data;
    };
    const invoke = Object.assign((method: string, ...payload: unknown[]) => call(true, method, payload), {
        uncounted: (method: string, ...payload: unknown[]) => call(false, method, payload),
        post: (data: unknown) => deliver(true, data),
        envelope: (method: string, ...payload: unknown[]) => {
            const data = envelopeOf(method, payload);
            return { data, send: () => call(false, method, payload, data) };
        }
    });
    await invoke('initializeDatabase', 'key-order.db', { content, wasmBinary, ...config });
    if (word !== null) {
        await self.onmessage({ data: { channel: PENDING_WORD_CHANNEL, word } });
        counting = true;
    }
    return invoke;
}

const A = [{ identifier: 'a', declaredType: 'TEXT', position: 1 }];
const edit = (invoke: (method: string, ...payload: unknown[]) => Promise<any>, table: string, key: string, value: string) =>
    invoke('updateCellBatch', table, encodeCellEdits(table, [{ rowId: encodePrimaryKeyRecordId(A, [key]), column: 'v', value }]), null, null, null, null, null);

describe('the key-order verdict across a session (WebAssembly)', () => {
    it('a session that reads or writes rows between its edits scans once; a statement that may change a key order makes the next edit scan', async () => {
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
            ['a console UPDATE, then an edit', async () => { await invoke('runConsole', 'UPDATE t SET v = v', {}); return edit(invoke, 't', 'bob', 'e6'); }, 1],
            ['a console WITH ... DELETE, then an edit', async () => { await invoke('runConsole', "WITH x AS (SELECT 1) DELETE FROM t WHERE a = 'none'", {}); return edit(invoke, 't', 'bob', 'e7'); }, 1],
            ['a console pragma read, then an edit', async () => { await invoke('runConsole', 'PRAGMA user_version', {}); return edit(invoke, 't', 'bob', 'e8'); }, 1],
            ['a plan of a pragma, then an edit', async () => { await invoke('runConsole', 'PRAGMA writable_schema', { explain: true }); return edit(invoke, 't', 'bob', 'e9'); }, 2]
        ];
        for (const [name, step, expected] of steps) {
            await step();
            assert.strictEqual(scans, expected, name + ': ' + scans + ' scans so far, not ' + expected);
        }
    });

    it('a write refused at statement level keeps it; a refusal for want of room, a pragma that sets something and a table first read inside the refusal scan again', async () => {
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
            ['a console write of rows, then an edit', async () => { await invoke('runConsole', "INSERT INTO o (x) VALUES ('console')", {}); return edit(invoke, 't', 'b', 'e6'); }, 3],
            ['a page limit set in the console, then an edit', async () => {
                const pages = (await invoke('runConsole', 'PRAGMA page_count', {})).results[0].rows[0][0];
                await invoke('runConsole', `PRAGMA max_page_count = ${Number(pages) + 1}`, {});
                return edit(invoke, 't', 'c', 'e7');
            }, 4],
            // SQLITE_FULL: not a statement-level code, whatever SQLite kept.
            ['an edit refused for want of room, then an edit', async () => {
                await assert.rejects(edit(invoke, 't', 'a', 'Z'.repeat(40000)), /database or disk is full/);
                return edit(invoke, 't', 'b', 'e8');
            }, 5]
        ];
        for (const [name, step, expected] of steps) {
            await step();
            assert.strictEqual(scans, expected, name + ': ' + scans + ' scans so far, not ' + expected);
        }
    });

    it('console statements that cannot change a key b-tree keep it; every other statement drops it', async () => {
        const invoke = await workerInvoker(await seeded(
            "CREATE TABLE t (a TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID; CREATE TABLE o (x); " +
            "INSERT INTO t (a, v) VALUES ('a', 'one'), ('b', 'two'), ('c', 'three');"
        ));
        const run = async (sql: string, options: object = {}) => {
            const answer = await invoke('runConsole', sql, options);
            return answer.error ?? 'ran';
        };
        let n = 0;
        const thenEdit = async (sql: string, outcome = 'ran', options: object = {}) => {
            assert.strictEqual(await run(sql, options), outcome, sql);
            return edit(invoke, 't', ['a', 'b', 'c'][n % 3], 'e' + ++n);
        };
        scans = 0;
        const steps: [string, () => Promise<unknown>, number][] = [
            ['the first edit', () => edit(invoke, 't', 'a', 'e0'), 1],
            // Kept.
            ['writes of rows', () => thenEdit('INSERT INTO o VALUES (1); UPDATE o SET x = 2; DELETE FROM o WHERE x = 3; REPLACE INTO o VALUES (4); WITH n AS (SELECT 5) INSERT INTO o SELECT * FROM n'), 1],
            ['reading pragmas', () => thenEdit('PRAGMA user_version; PRAGMA main.journal_mode; PRAGMA table_info(t); PRAGMA index_list("t"); PRAGMA integrity_check; PRAGMA quick_check(t); PRAGMA foreign_key_check'), 1],
            ['plans of a read and of a write', () => thenEdit('EXPLAIN SELECT * FROM t; EXPLAIN QUERY PLAN UPDATE o SET x = 1'), 1],
            ['a plan of a write in the plan view', () => thenEdit('UPDATE o SET x = 1', 'ran', { explain: true }), 1],
            ['a transaction and a savepoint committed', () => thenEdit('BEGIN; SAVEPOINT s; INSERT INTO o VALUES (6); RELEASE s; COMMIT'), 1],
            ['BEGIN ... END', () => thenEdit('BEGIN; INSERT INTO o VALUES (7); END'), 1],
            // Dropped.
            ['a ROLLBACK', () => thenEdit('BEGIN; ROLLBACK'), 2],
            ['a ROLLBACK TO', () => thenEdit('SAVEPOINT s; ROLLBACK TO s; RELEASE s'), 3],
            ['a schema statement', () => thenEdit('CREATE TABLE z (a)'), 4],
            ['a pragma that sets something', () => thenEdit('PRAGMA user_version = 7'), 5],
            ['a pragma that sets something, in parentheses', () => thenEdit('PRAGMA user_version(8)'), 6],
            ['a pragma that reads bare only, given an argument', () => thenEdit('PRAGMA cache_size(100)'), 7],
            ['a plan of a pragma', () => thenEdit('EXPLAIN PRAGMA user_version'), 8],
            ['a pragma named in quotes', () => thenEdit('PRAGMA "user_version"'), 9],
            ['a failed statement', () => thenEdit('SELECT * FROM nope', 'statement 1: no such table: nope'), 10],
            ['writable_schema turned on', () => thenEdit('PRAGMA writable_schema = ON'), 11],
            ['a write of rows with writable_schema on', () => thenEdit('INSERT INTO o VALUES (8)'), 12],
            ['writable_schema turned off', () => thenEdit('PRAGMA writable_schema = OFF'), 13],
            ['a write of rows with it off again', () => thenEdit('INSERT INTO o VALUES (9)'), 13],
            ['a VACUUM', () => thenEdit('VACUUM'), 14]
        ];
        for (const [name, step, expected] of steps) {
            await step();
            assert.strictEqual(scans, expected, name + ': ' + scans + ' scans so far, not ' + expected);
        }
    });

    it('the key order of a table a page showed is read once the worker is idle: the first edit after reads none', async () => {
        const invoke = await workerInvoker(await seeded(
            "CREATE TABLE t (a TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID; CREATE TABLE o (x); " +
            "WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 200000) INSERT INTO t SELECT printf('k%08d', i), 'v' || i FROM c;"
        ));
        const page = () => invoke('fetchTableData', 't', { columns: ['rowid', 'a', 'v'], limit: 100, offset: 0 });
        const idle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
        /** Until no read is under way and none has started for 300 ms (the worker waits 100 ms idle first). */
        const settled = async () => {
            for (let quiet = 0, seen = background.started; quiet < 15;) {
                await idle(20);
                quiet = background.active === 0 && background.started === seen ? quiet + 1 : 0;
                seen = background.started;
            }
        };
        scans = 0;
        background.started = 0;
        await page();
        await settled();
        assert.strictEqual(background.started, 1, 'the page did not start one read between requests');
        await edit(invoke, 't', 'k00000005', 'e1');
        assert.strictEqual(scans, 0, 'the first edit after an idle worker read the key order itself');
        // A message that is not a read frees the read under way, which starts
        // again once the worker is idle; a read runs beside it.
        await invoke('runConsole', 'CREATE TABLE z (a)', {});
        await page();
        await idle(110);
        assert.strictEqual(background.active, 1, 'no read between requests was under way');
        await page();
        assert.strictEqual(background.active, 1, 'a page read stopped the read under way');
        await invoke('runConsole', "INSERT INTO o VALUES ('mid-read')", {});
        assert.strictEqual(background.active, 0, 'a console run left the read under way prepared');
        await settled();
        assert.strictEqual(background.started, 3, background.started + ' reads between requests started, not 3');
        await edit(invoke, 't', 'k00000006', 'e2');
        assert.strictEqual(scans, 0, 'an edit after a read stopped and started again read the key order itself');
        // The control: no idle time since the key order was dropped, and the edit reads it.
        await invoke('runConsole', 'CREATE TABLE z2 (a)', {});
        await edit(invoke, 't', 'k00000007', 'e3');
        assert.strictEqual(scans, 1, 'an edit with no idle time since the key order was dropped did not read it');
    });

    /** Until no read between requests is under way and none was prepared for 300 ms (the worker waits 100 ms idle first). */
    const untilQuiet = async () => {
        for (let quiet = 0, seen = backgroundSql.length; quiet < 15;) {
            await new Promise(resolve => setTimeout(resolve, 20));
            quiet = background.active === 0 && backgroundSql.length === seen ? quiet + 1 : 0;
            seen = backgroundSql.length;
        }
    };

    it('between requests the engine reads a shown table\'s key order and none of its indexes; each page read through an index checks its own keys', async () => {
        const invoke = await workerInvoker(await seeded(
            "CREATE TABLE indexed (a TEXT PRIMARY KEY, v TEXT, w TEXT) WITHOUT ROWID; CREATE INDEX indexed_v ON indexed (v); CREATE INDEX indexed_w ON indexed (w); " +
            "WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 5000) INSERT INTO indexed SELECT printf('k%05d', i), 'v' || i, 'w' || i FROM c;"
        ));
        const sorted = () => invoke('fetchTableData', 'indexed', { columns: ['rowid', 'a', 'v'], limit: 5000, offset: 0, orderBy: 'v', orderDir: 'ASC' });
        pageChecks = 0;
        backgroundSql.length = 0;
        for (const checks of [1, 2, 3]) {
            const page: any = await sorted();
            assert.strictEqual(pageChecks, checks, 'a page read through an index was not checked');
            assert.strictEqual(page.rows.length, 5000);
            assert.strictEqual(page.readOnlyRowReasons, undefined, 'a sound page came back with read-only rows');
            await untilQuiet();
        }
        const ours = backgroundSql.filter(sql => sql.includes('"indexed"'));
        assert.strictEqual(ours.length, 1, ours.length + ' reads between requests, not the key order\'s one:\n' + ours.join('\n'));
        assert.ok(ours[0].includes(SCAN), 'the read between requests was not the key order\'s: ' + ours[0]);
        scans = 0;
        await edit(invoke, 'indexed', 'k00005', 'edited');
        assert.strictEqual(scans, 0, 'the edit read the key order itself');
    });

    it('a row an index lists under a key the table does not hold is read-only on every page read through it, before and after the engine was idle', async () => {
        // listed_v's root page is a donor's index: it lists the donor's rows.
        const invoke = await workerInvoker(await seeded(
            "CREATE TABLE donor (a TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID; INSERT INTO donor VALUES ('held', 'v1'), ('absent', 'v2'); CREATE INDEX donor_v ON donor (v); " +
            "CREATE TABLE listed (a TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID; INSERT INTO listed VALUES ('held', 'v1'); CREATE INDEX listed_v ON listed (v); " +
            "PRAGMA writable_schema = ON; UPDATE sqlite_schema SET rootpage = (SELECT rootpage FROM sqlite_schema WHERE name = 'donor_v') WHERE name = 'listed_v'; " +
            "DELETE FROM sqlite_schema WHERE tbl_name = 'donor'; PRAGMA writable_schema = OFF;"
        ));
        const sorted = () => invoke('fetchTableData', 'listed', { columns: ['rowid', 'a', 'v'], limit: 100, offset: 0, orderBy: 'v', orderDir: 'ASC' });
        for (const when of ['at once', 'once idle', 'idle again']) {
            const page: any = await sorted();
            assert.strictEqual(page.rows.map((row: unknown[]) => row[1]).join(), 'held,absent', when);
            assert.deepStrictEqual(Object.keys(page.readOnlyRowReasons ?? {}), ['1'], when + ': the rows read-only are not the absent one alone');
            assert.match(page.readOnlyRowReasons[1], /does not hold its primary key as shown/, when);
            await assert.rejects(
                invoke('getCellMetadata', { table: 'listed', rowId: page.rows[1][0], column: 'v' }),
                /does not hold its primary key as shown/, when
            );
            await untilQuiet();
        }
    });

    it('a read between requests yields its first rows before it has read the table: nothing it runs sorts the table first', async () => {
        // A table name of its own: the workers of earlier tests may still be reading theirs.
        const schema = "CREATE TABLE streamed (a TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID; CREATE INDEX streamed_v ON streamed (v); " +
            "WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 2000) INSERT INTO streamed SELECT printf('k%05d', i), 'v' || i FROM c;";
        const invoke = await workerInvoker(await seeded(schema));
        backgroundSql.length = 0;
        await invoke('fetchTableData', 'streamed', { columns: ['rowid', 'a', 'v'], limit: 100, offset: 0 });
        await untilQuiet();
        const ours = backgroundSql.filter(sql => sql.includes('"streamed"'));
        const keyOrderRead = ours.find(sql => sql.includes(SCAN));
        assert.ok(keyOrderRead !== undefined, 'the worker read no key order between requests');
        // The worker steps the read 4 ms at a time between messages, so a
        // read that sorts the table first holds the worker for the whole sort
        // in its first step. Asked of the same schema in a database of its own.
        const SQL: any = await initSqlJs({ wasmBinary: wasmBinary.slice().buffer });
        const db = new SQL.Database();
        try {
            db.exec(schema);
            const sorts = (sql: string) => (db.exec('EXPLAIN QUERY PLAN ' + sql)[0]?.values ?? [])
                .map((row: unknown[]) => String(row[3])).filter((detail: string) => /TEMP B-TREE/.test(detail));
            // The control: an order no index yields is a sort.
            assert.strictEqual(sorts('SELECT * FROM streamed ORDER BY v || a').length, 1, 'a sort was not recognised');
            assert.deepStrictEqual(sorts(keyOrderRead), [], 'the key-order read sorts the table first');
        } finally {
            db.close();
        }
    });

    it('the WebAssembly build has no sqlite_dbpage, whose writes put pages in place with no b-tree write', async () => {
        const invoke = await workerInvoker(await seeded('CREATE TABLE o (x);'));
        assert.match(await invoke('runConsole', 'SELECT count(*) FROM sqlite_dbpage', {}).then((answer: any) => answer.error ?? 'ran'), /no such table: sqlite_dbpage/);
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
        // an edit of A must be refused (key_twin_writes.test.ts).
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

describe("the page's word that a table is about to be edited (WebAssembly)", () => {
    const schema = "CREATE TABLE t (a TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID; CREATE TABLE r (id INTEGER PRIMARY KEY, v TEXT); " +
        "WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 200000) INSERT INTO t SELECT printf('k%08d', i), 'v' || i FROM c;";
    const idle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    /**
     * Waits a few ms at a time until done(), for at most a minute: on a runner
     * whose timers are coarse every sliced read takes longer, and these waits
     * end as soon as it is done.
     */
    const until = async (done: () => boolean) => {
        for (const end = Date.now() + 60000; !done() && Date.now() < end;) await idle(2);
    };
    const page = (invoke: (method: string, ...payload: unknown[]) => Promise<any>, table = 't') =>
        invoke('fetchTableData', table, { columns: ['rowid', table === 't' ? 'a' : 'id', 'v'], limit: 100, offset: 0 });
    /** Until the reads between requests earlier tests' workers started have ended (the counters are this process's). */
    const quiet = async () => {
        for (let still = 0, seen = background.started; still < 10;) {
            await idle(20);
            still = background.active === 0 && background.started === seen ? still + 1 : 0;
            seen = background.started;
        }
    };
    /**
     * In a worker holding the word, a table's reads between requests are the
     * edit's own statement, stepped once, KEY_ORDER_NOW_STARTS times a
     * connection (worker.js startKeyOrderBackground), the first page's the
     * first; after that, the scan stepped in slices. Spends the other starts
     * after a first page and drops the key order again (a schema statement),
     * so the table's next read is the scan.
     */
    const KEY_ORDER_NOW_STARTS = 3;
    const spendStarts = async (invoke: (method: string, ...payload: unknown[]) => Promise<any>) => {
        await until(() => background.active === 0);
        const first = background.aggregates;
        for (let i = 1; i < KEY_ORDER_NOW_STARTS; i++) {
            await invoke('runConsole', 'CREATE TABLE spent' + i + ' (a)', {});
            await page(invoke);
            await invoke('startKeyOrderRead', 't');
            await until(() => background.active === 0);
        }
        assert.strictEqual(background.aggregates - first, KEY_ORDER_NOW_STARTS - 1, 'the reads were not the aggregate');
        await invoke('runConsole', 'CREATE TABLE spent (a)', {});
    };

    /**
     * Until the read between requests has answered for at least fraction of the table's ROWS rows.
     * An edit joins it only past 1 - 1 / KEY_ORDER_HEARTBEAT_COST of them (worker.js
     * keyOrderSlicesWorthEnding: 23, so about 0.957); before, it reads the table itself.
     */
    const ROWS = 200000;
    const readPast = async (fraction: number) => {
        let rows = 0;
        // worker.js KEY_ORDER_HEARTBEAT_ROWS: the rows a step answers for.
        onBackgroundStep = () => { rows += 64; };
        try {
            await until(() => rows >= ROWS * fraction);
        } finally {
            onBackgroundStep = null;
        }
        assert.ok(rows >= ROWS * fraction, 'the read answered for ' + rows + ' rows');
        assert.strictEqual(background.active, 1, 'the read ended before it was joined');
    };

    it('an edit once the read is far enough along joins it, stepped to its end, and reads no key order itself', async () => {
        const invoke = await workerInvoker(await seeded(schema));
        await quiet();
        await page(invoke);
        scans = 0;
        background.started = 0;
        assert.strictEqual(await invoke('startKeyOrderRead', 't'), true);
        await readPast(0.96);
        await edit(invoke, 't', 'k00000005', 'joined');
        assert.strictEqual(background.started, 1, 'the word started no read');
        assert.strictEqual(background.active, 0, 'the joined read was left prepared');
        assert.strictEqual(scans, 0, 'the edit read the key order itself');
        // Kept as an edit's own read is: the next edit reads none either.
        await edit(invoke, 't', 'k00000006', 'kept');
        assert.strictEqual(scans, 0, 'the next edit read the key order');
        assert.deepStrictEqual((await invoke('runConsole', "SELECT group_concat(v, ',') FROM t WHERE a IN ('k00000005', 'k00000006')", {})).results.at(-1).rows[0], ['joined,kept']);
    });

    it('an edit right after the word frees the read it started and reads the key order itself, which costs less', async () => {
        const invoke = await workerInvoker(await seeded(schema));
        await quiet();
        await page(invoke);
        scans = 0;
        background.started = 0;
        await invoke('startKeyOrderRead', 't');
        await edit(invoke, 't', 'k00000005', 'own read');
        assert.strictEqual(background.started, 1, 'the word started no read');
        assert.strictEqual(background.active, 0, 'the read the edit did not join was left prepared');
        assert.strictEqual(scans, 1, 'the edit did not read the key order itself');
        await edit(invoke, 't', 'k00000006', 'kept');
        assert.strictEqual(scans, 1, 'the next edit read the key order again');
    });

    it('an edit of several keys, its undo and its redo are made while the read is part way through', async () => {
        const invoke = await workerInvoker(await seeded(schema));
        await quiet();
        await page(invoke);
        const moveKeys = (moves: [string, string][]) => invoke('updateCellBatch', 't', encodeCellEdits('t', moves.map(([from, to]) =>
            ({ rowId: encodePrimaryKeyRecordId(A, [from]), column: 'a', value: to }))), null, null, null, null, null);
        const moved = async () => (await invoke('runConsole', "SELECT group_concat(a || '=' || v, ',') FROM (SELECT a, v FROM t WHERE a >= 'm' OR v IN ('v1', 'v2', 'v3', 'v4') ORDER BY a)", {})).results.at(-1).rows[0][0];
        // The first one, with no read under way: the changes after it find the TEMP table it followed its rows in.
        const first = await moveKeys([['k00000001', 'm1'], ['k00000002', 'm2']]);
        let dropped = 0;
        const readUnderWay = async () => {
            await invoke('runConsole', 'CREATE TABLE dropped' + ++dropped + ' (a)', {});
            await page(invoke);
            assert.strictEqual(await invoke('startKeyOrderRead', 't'), true);
            await readPast(0.01);
        };
        await readUnderWay();
        await invoke('undoHistoryEntry', first.history.id);
        assert.strictEqual(background.active, 0, 'the read the undo joined was left prepared');
        assert.strictEqual(await moved(), 'k00000001=v1,k00000002=v2,k00000003=v3,k00000004=v4');
        await readUnderWay();
        await invoke('redoHistoryEntry', first.history.id);
        assert.strictEqual(await moved(), 'k00000003=v3,k00000004=v4,m1=v1,m2=v2');
        await readUnderWay();
        await moveKeys([['k00000003', 'm3'], ['k00000004', 'm4']]);
        assert.strictEqual(background.active, 0, 'the read the edit joined was left prepared');
        assert.strictEqual(await moved(), 'm1=v1,m2=v2,m3=v3,m4=v4');
    });

    it("the page's edit of a cell, its metadata read by key and then the write, joins the read the word started", async () => {
        const invoke = await workerInvoker(await seeded(schema));
        await quiet();
        await page(invoke);
        scans = 0;
        background.started = 0;
        await invoke('startKeyOrderRead', 't');
        await readPast(0.96);
        const k = encodePrimaryKeyRecordId([{ identifier: 'a', declaredType: 'TEXT', position: 1 }], ['k00000005']);
        const metadata = await invoke('getCellMetadata', { table: 't', rowId: k, column: 'v' });
        assert.strictEqual(metadata.storageClass, 'text');
        assert.strictEqual(background.active, 0, 'the read the metadata read joined was left prepared');
        await edit(invoke, 't', 'k00000005', 'joined');
        assert.strictEqual(background.started, 1, 'the word started no read');
        assert.strictEqual(scans, 0, 'the metadata read or the edit read the key order itself');
        // The control: a metadata read with no word reads the key order itself.
        await invoke('runConsole', 'CREATE TABLE z (a)', {});
        await invoke('getCellMetadata', { table: 't', rowId: k, column: 'v' });
        assert.strictEqual(scans, 1, 'a metadata read with no word did not read the key order');
    });

    it('a key whose collations are spelled in lower or mixed case is read through the aggregate as well', async () => {
        // pragma_index_xinfo answers a collation as the schema spells it; SQLite folds its name in ASCII.
        const invoke = await workerInvoker(await seeded(
            "CREATE TABLE lc (a TEXT COLLATE nocase, b TEXT, v TEXT, PRIMARY KEY (a, b COLLATE RTrim DESC)) WITHOUT ROWID; INSERT INTO lc VALUES ('x', 'y', 'one')"));
        const key = encodePrimaryKeyRecordId([{ identifier: 'a', declaredType: 'TEXT', position: 1 }, { identifier: 'b', declaredType: 'TEXT', position: 2 }], ['x', 'y']);
        ownReadSql.length = 0;
        await invoke('updateCellBatch', 'lc', encodeCellEdits('lc', [{ rowId: key, column: 'v', value: 'two' }]), null, null, null, null, null);
        assert.strictEqual(ownReadSql.length, 1, 'the edit read the key order ' + ownReadSql.length + ' times');
        assert.ok(ownReadSql[0].includes("sqlite_explorer_key_order('8N+R-'"), 'the edit read the key order by ' + ownReadSql[0]);
        assert.deepStrictEqual((await invoke('runConsole', 'SELECT v FROM lc', {})).results.at(-1).rows[0], ['two']);
    });

    it('the read walks the key\'s index with nothing in between; under reverse_unordered_selects its rows are ordered by the key', async () => {
        const schema = "CREATE TABLE wk (a TEXT, b INTEGER, v TEXT, PRIMARY KEY (a COLLATE NOCASE, b DESC)) WITHOUT ROWID; INSERT INTO wk VALUES ('x', 1, 'one'), ('Y', 2, 'two')";
        const invoke = await workerInvoker(await seeded(schema));
        const key = encodePrimaryKeyRecordId([{ identifier: 'a', declaredType: 'TEXT', position: 1 }, { identifier: 'b', declaredType: 'INTEGER', position: 2 }], ['x', 1]);
        const SQL: any = await initSqlJs({ wasmBinary: wasmBinary.slice().buffer });
        assert.strictEqual(SQL._sqlite_explorer_register_query_plan(), 0, 'the runtime functions register');
        const twin = new SQL.Database();
        try {
            twin.exec(schema);
            for (const [reverse, walks] of [[0, ['Rewind', 'Next']], [1, ['InitCoroutine', 'Rewind', 'Next', 'InitCoroutine']], [0, ['Rewind', 'Next']]] as [number, string[]][]) {
                await invoke('runConsole', 'PRAGMA reverse_unordered_selects = ' + reverse, {});
                twin.exec('PRAGMA reverse_unordered_selects = ' + reverse);
                ownReadSql.length = 0;
                await invoke('updateCellBatch', 'wk', encodeCellEdits('wk', [{ rowId: key, column: 'v', value: 'edit ' + reverse }]), null, null, null, null, null);
                assert.strictEqual(ownReadSql.length, 1, 'the edit read the key order ' + ownReadSql.length + ' times');
                const steps = twin.exec('EXPLAIN ' + ownReadSql[0].split(', (SELECT data_version')[0])[0].values.map((row: unknown[]) => String(row[1]))
                    .filter((opcode: string) => /^(Rewind|Next|Last|Prev|Seek|Sorter|OpenEphemeral|InitCoroutine)/.test(opcode));
                assert.deepStrictEqual(steps, walks, 'reverse_unordered_selects = ' + reverse + ': ' + ownReadSql[0]);
            }
        } finally {
            twin.close();
        }
    });

    it('the control: with no word and no idle time, the edit reads the key order itself', async () => {
        const invoke = await workerInvoker(await seeded(schema));
        await quiet();
        await page(invoke);
        scans = 0;
        background.started = 0;
        await edit(invoke, 't', 'k00000005', 'own read');
        assert.strictEqual(background.started, 0, 'a read between requests started with no idle time');
        assert.strictEqual(scans, 1, 'the edit did not read the key order');
        // As one statement, through the aggregate; the window read is the one stepped in slices.
        assert.ok(ownReadSql.at(-1)?.includes(OWN_READ) && !ownReadSql.at(-1)?.includes(SCAN), 'the edit read the key order by ' + ownReadSql.at(-1));
    });

    it('an edit after the read ended finds it kept; reads run beside it, and anything else frees it', async () => {
        const invoke = await workerInvoker(await seeded(schema));
        await quiet();
        await page(invoke);
        scans = 0;
        background.started = 0;
        await invoke('startKeyOrderRead', 't');
        // A page read runs beside it, the same word again leaves it as it is.
        await page(invoke);
        assert.strictEqual(await invoke('startKeyOrderRead', 't'), true);
        assert.strictEqual(background.active, 1, 'a page read or the same word stopped the read');
        await until(() => background.active === 0);
        assert.strictEqual(background.started, 1, background.started + ' reads started, not 1');
        await edit(invoke, 't', 'k00000005', 'after');
        assert.strictEqual(scans, 0, 'the edit after the read ended read the key order');
        // Dropped by a schema statement; the word starts the read again, and a
        // message that is not a read frees it: that edit reads it itself.
        await invoke('runConsole', 'CREATE TABLE z (a)', {});
        await page(invoke);
        await invoke('startKeyOrderRead', 't');
        assert.strictEqual(background.active, 1, 'the word did not start the read again');
        await invoke('getPragmas');
        assert.strictEqual(background.active, 0, 'getPragmas left the read prepared');
        await edit(invoke, 't', 'k00000006', 'freed');
        assert.strictEqual(scans, 1, 'the edit after the read was freed did not read the key order');
    });

    it('a read runs one chain of slices however many reads run beside it, so a read waits for one slice at most', async () => {
        // Each timer the worker sets, from when it is set to when it fires, on
        // a clock that ticks at each of the two; a slice is a timer whose
        // callback steps the read's statement.
        let clock = 0;
        let firing: { slice: boolean } | null = null;
        const slices: Array<[number, number]> = [];
        const timers = {
            setTimeout: ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
                const setAt = ++clock;
                return setTimeout(() => {
                    const firedAt = ++clock;
                    const run = { slice: false };
                    firing = run;
                    try {
                        fn(...args);
                    } finally {
                        firing = null;
                        if (run.slice) slices.push([setAt, firedAt]);
                    }
                }, ms);
            }) as unknown as typeof setTimeout,
            clearTimeout
        };
        onBackgroundStep = () => {
            if (firing !== null) firing.slice = true;
        };
        try {
            const invoke = await workerInvoker(await seeded(schema), timers);
            await quiet();
            await page(invoke);
            await invoke('startKeyOrderRead', 't');
            for (let i = 0; i < 20; i++) {
                await page(invoke);
                await idle(1);
            }
            await until(() => background.active === 0);
            assert.strictEqual(background.active, 0, 'the read did not end');
            // The most slices waiting at once: one, the chain's next.
            const edges = slices.flatMap(([setAt, firedAt]) => [[setAt, 1], [firedAt, -1]]).sort((a, b) => a[0] - b[0]);
            let waiting = 0;
            let most = 0;
            for (const [, change] of edges) {
                waiting += change;
                most = Math.max(most, waiting);
            }
            assert.ok(slices.length > 20, slices.length + ' slices: the read ended before the reads beside it');
            assert.strictEqual(most, 1, most + ' slices were waiting at once');
        } finally {
            onBackgroundStep = null;
        }
    });

    /**
     * The page posts a message at the first step of a slice of the read the
     * word started (counted on `word` when the worker holds one): the steps
     * that slice took after it, before the message could run. The message is
     * then delivered (already counted) and the read runs to its end. Also
     * the count left on `word` once it has.
     */
    const stepsAfterAPost = async (word: Int32Array | null, before: (invoke: any) => Promise<unknown> = async () => {}) => {
        let slice = 0;
        let firing = 0;
        const timers = {
            setTimeout: ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => setTimeout(() => {
                firing = ++slice;
                try {
                    fn(...args);
                } finally {
                    firing = 0;
                }
            }, ms)) as unknown as typeof setTimeout,
            clearTimeout
        };
        // The worker's clock moves 0.1 ms at each step of the read and at no
        // other time, so a slice ends after as many steps however busy the
        // machine is: 1 ms is 10 steps.
        let now = 0;
        let armed = false;
        let postedIn = 0;
        let after = 0;
        onBackgroundStep = () => {
            now += 0.1;
            if (!armed || firing === 0) return;
            if (postedIn === 0) {
                postedIn = firing;
                if (word !== null) Atomics.add(word, 0, 1);
            } else if (firing === postedIn) {
                after++;
            }
        };
        try {
            const invoke = await workerInvoker(await seeded(schema), timers, word, { now: () => now });
            await quiet();
            await page(invoke);
            if (word !== null) await spendStarts(invoke);
            await before(invoke);
            armed = true;
            assert.strictEqual(await invoke('startKeyOrderRead', 't'), true);
            await until(() => postedIn !== 0);
            assert.notStrictEqual(postedIn, 0, 'no slice of the read stepped');
            armed = false;
            await invoke.uncounted('fetchTableData', 't', { columns: ['rowid', 'a', 'v'], limit: 100, offset: 100 });
            await until(() => background.active === 0);
            assert.strictEqual(background.active, 0, 'the read did not end');
            scans = 0;
            await edit(invoke, 't', 'k00000005', 'kept');
            assert.strictEqual(scans, 0, 'the read did not keep the key order');
        } finally {
            onBackgroundStep = null;
        }
        return { after, count: word === null ? null : Atomics.load(word, 0) };
    };

    it('a slice yields to a message the page posts while it steps, at its next step', async () => {
        const { after, count } = await stepsAfterAPost(newPendingWord());
        assert.strictEqual(after, 0, 'steps after the post');
        assert.strictEqual(count, 0, 'the count did not come back to 0');
    });

    it('with no pending word, a slice steps on after a message is posted (control)', async () => {
        assert.ok((await stepsAfterAPost(null)).after > 0);
    });

    it('a message the page did not count stops the worker reading the word: its slices step on', async () => {
        const word = newPendingWord();
        // The worker no longer takes the page's counts off the word, so it is not back to 0.
        const { after } = await stepsAfterAPost(word, (invoke) => invoke.uncounted('ping'));
        assert.ok(after > 0, 'the slice yielded to a word it should no longer read');
    });

    it('every message the page counts is taken as it arrives, whatever its channel, and the worker keeps reading the word', async () => {
        const word = newPendingWord();
        const { after, count } = await stepsAfterAPost(word, async (invoke) => {
            const each: Array<[string, () => Promise<unknown>]> = [
                ['an RPC', () => invoke('ping')],
                ['a read of a page', () => page(invoke)],
                ['a refused RPC', () => invoke('startKeyOrderRead', '').catch(() => null)],
                ["the file image's take", () => invoke.post({ channel: 'file-image', op: 'take' })],
                ["the file image's drop", () => invoke.post({ channel: 'file-image', op: 'drop' })],
                ['a message the worker cannot read', () => invoke.post({ channel: 'unknown' })],
                ['no message at all', () => invoke.post(null)]
            ];
            for (const [kind, send] of each) {
                await send();
                assert.strictEqual(Atomics.load(word, 0), 0, kind + ' left the count at ' + Atomics.load(word, 0));
            }
        });
        assert.strictEqual(after, 0, 'the worker stopped reading the word');
        assert.strictEqual(count, 0, 'the count did not come back to 0');
    });

    it('with no pending word, a slice on a timer steps at most 1 ms; with the word, 50 ms', async () => {
        // The worker's clock moves `tick` ms at each step of the read and at no other time.
        const longestSlice = async (word: Int32Array | null, tick: number) => {
            let now = 0;
            let slice = 0;
            let firing = 0;
            const steps = new Map<number, number>();
            const timers = {
                setTimeout: ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => setTimeout(() => {
                    firing = ++slice;
                    try {
                        fn(...args);
                    } finally {
                        firing = 0;
                    }
                }, ms)) as unknown as typeof setTimeout,
                clearTimeout
            };
            const invoke = await workerInvoker(await seeded(schema), timers, word, { now: () => now });
            await quiet();
            onBackgroundStep = () => {
                now += tick;
                if (firing !== 0) steps.set(firing, (steps.get(firing) ?? 0) + 1);
            };
            try {
                await page(invoke);
                if (word !== null) await spendStarts(invoke);
                assert.strictEqual(await invoke('startKeyOrderRead', 't'), true);
                await until(() => steps.size >= 5);
            } finally {
                onBackgroundStep = null;
            }
            await until(() => background.active === 0);
            assert.ok(steps.size >= 5, steps.size + ' slices stepped');
            return Math.max(...steps.values());
        };
        // A step past the limit ends the slice: 1 ms is 10 or 11 steps of 0.1 ms, 50 ms 50 or 51 of 1 ms.
        assert.ok(await longestSlice(null, 0.1) <= 11, 'a slice with no word stepped past 1 ms');
        assert.ok(await longestSlice(newPendingWord(), 1) >= 50, 'a slice with a word stepped less than 50 ms');
    });

    /**
     * A MessageChannel for the worker's context whose posts are delivered by
     * `schedule` (from a later task, setImmediate, unless given), or held in
     * `queue` while `held`; `posts` and `deliveries` count them, and
     * `delivering` is true while one is delivered.
     */
    const channelProbe = (schedule: (deliver: () => void) => void = (deliver) => { setImmediate(deliver); }) => {
        const probe = { posts: 0, deliveries: 0, held: false, delivering: false, queue: [] as Array<() => void> };
        class FakeMessageChannel {
            port1: { onmessage: null | ((event: { data: unknown }) => void) } = { onmessage: null };
            port2 = {
                postMessage: (data: unknown) => {
                    probe.posts++;
                    const deliver = () => {
                        probe.deliveries++;
                        probe.delivering = true;
                        try {
                            this.port1.onmessage?.({ data });
                        } finally {
                            probe.delivering = false;
                        }
                    };
                    if (probe.held) probe.queue.push(deliver);
                    else schedule(deliver);
                }
            };
        }
        return { probe, FakeMessageChannel };
    };

    /** The steps of the word's read taken from timers and from the channel, the read run to its end. */
    const stepsBySource = async (word: Int32Array | null) => {
        let firing = 0;
        const timers = {
            setTimeout: ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => setTimeout(() => {
                firing++;
                try {
                    fn(...args);
                } finally {
                    firing--;
                }
            }, ms)) as unknown as typeof setTimeout,
            clearTimeout
        };
        const { probe, FakeMessageChannel } = channelProbe();
        const steps = { timer: 0, channel: 0, posts: 0 };
        const invoke = await workerInvoker(await seeded(schema), timers, word, performance, FakeMessageChannel);
        await quiet();
        onBackgroundStep = () => {
            if (probe.delivering) steps.channel++;
            else if (firing > 0) steps.timer++;
        };
        try {
            await page(invoke);
            if (word !== null) await spendStarts(invoke);
            assert.strictEqual(await invoke('startKeyOrderRead', 't'), true);
            await until(() => background.active === 0);
            assert.strictEqual(background.active, 0, 'the read did not end');
        } finally {
            onBackgroundStep = null;
        }
        scans = 0;
        await edit(invoke, 't', 'k00000005', 'kept');
        assert.strictEqual(scans, 0, 'the read did not keep the key order');
        steps.posts = probe.posts;
        return steps;
    };

    it('with no pending word, the next slice is posted on a channel of the worker\'s own, and once per 50 ms of posted slices set on a timer', async () => {
        // The worker's clock moves 0.1 ms at each step of the read and at no other time.
        let now = 0;
        let fired = 0;
        let firing = 0;
        const timers = {
            setTimeout: ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => setTimeout(() => {
                firing = ++fired;
                try {
                    fn(...args);
                } finally {
                    firing = 0;
                }
            }, ms)) as unknown as typeof setTimeout,
            clearTimeout
        };
        const { probe, FakeMessageChannel } = channelProbe();
        const invoke = await workerInvoker(await seeded(schema), timers, null, { now: () => now }, FakeMessageChannel);
        await quiet();
        // Each slice: where it came from, and the clock as it began.
        const slices: Array<{ source: 'timer' | 'channel', at: number }> = [];
        let last = '';
        let outside = 0;
        onBackgroundStep = () => {
            const key = probe.delivering ? 'channel ' + probe.deliveries : firing !== 0 ? 'timer ' + firing : '';
            if (key === '') outside++;
            else if (key !== last) {
                last = key;
                slices.push({ source: probe.delivering ? 'channel' : 'timer', at: now });
            }
            now += 0.1;
        };
        try {
            await page(invoke);
            assert.strictEqual(await invoke('startKeyOrderRead', 't'), true);
            await until(() => background.active === 0);
            assert.strictEqual(background.active, 0, 'the read did not end');
        } finally {
            onBackgroundStep = null;
        }
        scans = 0;
        await edit(invoke, 't', 'k00000005', 'kept');
        assert.strictEqual(scans, 0, 'the read did not keep the key order');
        assert.strictEqual(outside, 0, 'steps outside a slice');
        assert.strictEqual(slices[0]?.source, 'channel', 'the first slice was not posted');
        const turns = slices.flatMap((slice, i) => slice.source === 'timer' ? [i] : []);
        // 200,000 rows are 3,125 steps, 312.5 ms of this clock: six runs of posted slices.
        assert.ok(turns.length >= 5, turns.length + ' slices were set on a timer');
        let runStart = 0;
        for (const i of turns) {
            assert.strictEqual(slices[i - 1].source, 'channel', 'two slices in a row were set on timers');
            // A slice of 0.25 ms is 3 steps, 0.3 ms: the run ends at the first slice past 50 ms.
            const run = slices[i].at - slices[runStart].at;
            assert.ok(run >= 49.99 && run <= 50.31, 'a run of posted slices lasted ' + run.toFixed(2) + ' ms');
            runStart = i + 1;
        }
    });

    /**
     * The worker's clock (it moves 0.1 ms at each step of the read and at no
     * other time) between a message the page posts, from a later task, while
     * the word's read runs on posted slices, and the worker running it.
     * `schedule` delivers the worker's posted slices; the worker's timers
     * run from later tasks in the order they were set, after the page's
     * message, as a page message posted first runs first.
     */
    const pageWaitBehindPostedSlices = async (schedule: (deliver: () => void) => void) => {
        let now = 0;
        const timers = {
            setTimeout: ((fn: (...args: unknown[]) => void, _ms?: number, ...args: unknown[]) => setImmediate(fn, ...args)) as unknown as typeof setTimeout,
            clearTimeout: clearImmediate as unknown as typeof clearTimeout
        };
        const { FakeMessageChannel } = channelProbe(schedule);
        const invoke = await workerInvoker(await seeded(schema), timers, null, { now: () => now }, FakeMessageChannel);
        await quiet();
        await page(invoke);
        onBackgroundStep = () => { now += 0.1; };
        let postedAt = -1;
        let servedAt = -1;
        let served: Promise<unknown> | null = null;
        try {
            assert.strictEqual(await invoke('startKeyOrderRead', 't'), true);
            postedAt = now;
            setImmediate(() => {
                servedAt = now;
                served = invoke.uncounted('fetchTableData', 't', { columns: ['rowid', 'a', 'v'], limit: 100, offset: 100 });
            });
            await until(() => background.active === 0 && served !== null);
            assert.strictEqual(background.active, 0, 'the read did not end');
            assert.notStrictEqual(served, null, "the page's message did not run");
            await served;
        } finally {
            onBackgroundStep = null;
        }
        scans = 0;
        await edit(invoke, 't', 'k00000005', 'kept');
        assert.strictEqual(scans, 0, 'the read did not keep the key order');
        assert.ok(postedAt < 50, 'the page posted its message ' + postedAt.toFixed(1) + ' ms into the read');
        return servedAt - postedAt;
    };

    it("with no pending word, where the host runs the worker's posted slices before the page's messages, a page message waits at most 50 ms of them", async () => {
        const waited = await pageWaitBehindPostedSlices((deliver) => queueMicrotask(deliver));
        assert.ok(waited <= 50.31, "the page's message waited " + waited.toFixed(2) + ' ms');
    });

    it("with no pending word, where the host runs the page's messages first, a page message waits at most a slice (control)", async () => {
        const waited = await pageWaitBehindPostedSlices((deliver) => { setImmediate(deliver); });
        assert.ok(waited <= 0.31, "the page's message waited " + waited.toFixed(2) + ' ms');
    });

    it('with the pending word, slices are still set on timers (control)', async () => {
        const steps = await stepsBySource(newPendingWord());
        assert.ok(steps.timer > 0, 'no step came from a timer');
        assert.deepStrictEqual([steps.channel, steps.posts], [0, 0], 'the channel was used');
    });

    it('with no pending word, a posted slice steps at most 0.25 ms', async () => {
        // The worker's clock moves 0.05 ms at each step of the read and at no other time.
        let now = 0;
        const { probe, FakeMessageChannel } = channelProbe();
        const invoke = await workerInvoker(await seeded(schema), undefined, null, { now: () => now }, FakeMessageChannel);
        await quiet();
        let counted = -1;
        let steps = 0;
        let longest = 0;
        // Each delivery is one slice.
        onBackgroundStep = () => {
            now += 0.05;
            if (!probe.delivering) return;
            if (counted !== probe.deliveries) {
                counted = probe.deliveries;
                steps = 0;
            }
            longest = Math.max(longest, ++steps);
        };
        try {
            await page(invoke);
            assert.strictEqual(await invoke('startKeyOrderRead', 't'), true);
            await until(() => background.active === 0);
            assert.strictEqual(background.active, 0, 'the read did not end');
        } finally {
            onBackgroundStep = null;
        }
        assert.ok(probe.posts > 5, probe.posts + ' slices posted');
        // 0.25 ms is 5 or 6 steps of 0.05 ms.
        assert.ok(longest <= 6, 'a posted slice took ' + longest + ' steps');
    });

    it('a slice posted for a read that a message then frees steps nothing', async () => {
        const { probe, FakeMessageChannel } = channelProbe();
        const invoke = await workerInvoker(await seeded(schema), undefined, null, performance, FakeMessageChannel);
        await quiet();
        await page(invoke);
        let steps = 0;
        onBackgroundStep = () => { steps++; };
        try {
            probe.held = true;
            assert.strictEqual(await invoke('startKeyOrderRead', 't'), true);
            assert.strictEqual(probe.queue.length, 1, 'the first slice was not posted');
            // Not a read that runs beside it: the read is freed.
            await invoke('runConsole', 'SELECT 1', {});
            assert.strictEqual(background.active, 0, 'the read was not freed');
            for (const deliver of probe.queue.splice(0)) deliver();
            assert.strictEqual(steps, 0, 'the freed read stepped');
            probe.held = false;
            // Read again once the connection is idle.
            await until(() => background.active === 0 && steps > 0);
            assert.ok(steps > 0, 'the read did not start again');
        } finally {
            onBackgroundStep = null;
        }
        await until(() => background.active === 0);
        scans = 0;
        await edit(invoke, 't', 'k00000005', 'kept');
        assert.strictEqual(scans, 0, 'the read started again did not keep the key order');
    });

    it("with the pending word, a table's first page starts its read as its message ends; a later page waits for the idle time", async () => {
        const readsAfterPages = async (word: Int32Array | null) => {
            const invoke = await workerInvoker(await seeded(schema), undefined, word);
            await quiet();
            background.started = 0;
            await page(invoke);
            await idle(20);
            const first = background.started;
            await until(() => background.active === 0);
            background.started = 0;
            await page(invoke);
            await idle(20);
            return [first, background.started];
        };
        assert.deepStrictEqual(await readsAfterPages(newPendingWord()), [1, 0], 'reads started 20 ms after the first page and after the next, with the word');
    });

    /** A worker holding the word, and a page posting a message at the check-th progress check of each aggregate step stop(step) picks. */
    const postingAt = async (extra: string, check: number, stop: (step: number) => boolean) => {
        const word = newPendingWord();
        const invoke = await workerInvoker(await seeded(schema + extra), undefined, word);
        await quiet();
        Object.assign(background, { started: 0, aggregates: 0 });
        aggregateSteps.length = 0;
        onAggregateProgress = (step, at) => {
            if (at === check && stop(step)) Atomics.add(word, 0, 1);
        };
        return { word, invoke };
    };

    it("with the pending word, the read is the edit's own statement in one step, which a message the page posts stops at the next progress check; it starts again as that message ends", async () => {
        const { word, invoke } = await postingAt('', 3, (step) => step === 1);
        try {
            await page(invoke);
            await until(() => background.active === 0 && background.started > 0);
            assert.deepStrictEqual([background.aggregates, aggregateSteps[0]], [1, 3],
                'the first page started ' + background.started + ' reads, ' + background.aggregates + ' through the aggregate, stopped at check ' + aggregateSteps[0]);
            // The message the page posted (counted on the word), served.
            await invoke.uncounted('fetchTableData', 't', { columns: ['rowid', 'a', 'v'], limit: 100, offset: 100 });
            assert.strictEqual(background.active, 1, 'the read did not start again as the message ended');
            await until(() => background.active === 0);
        } finally {
            onAggregateProgress = null;
        }
        assert.strictEqual(background.aggregates, 2, 'the read started again was not the aggregate');
        assert.ok(aggregateSteps[1] > 3, 'the read started again did not run to its end');
        assert.strictEqual(Atomics.load(word, 0), 0, 'the count did not come back to 0');
        scans = 0;
        await edit(invoke, 't', 'k00000005', 'kept');
        assert.strictEqual(scans, 0, 'the edit after the read read the key order');
    });

    it('with the pending word, that stop inside a transaction holding an edit leaves the edit and the transaction as they were', async () => {
        const { invoke } = await postingAt(" CREATE TABLE u (a TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID; INSERT INTO u VALUES ('x', 'before');", 3, (step) => step === 1);
        const valueOfX = async (message: (method: string, ...payload: unknown[]) => Promise<any>) =>
            (await message('runConsole', 'SELECT v FROM u', {})).results.at(-1).rows[0];
        await invoke('runConsole', 'BEGIN', {});
        await edit(invoke, 'u', 'x', 'pending');
        let during;
        try {
            await page(invoke);
            await until(() => background.active === 0 && background.started > 0);
            assert.deepStrictEqual([background.aggregates, aggregateSteps[0]], [1, 3], 'the read was not stopped at the progress check');
            // The message the page posted, served.
            during = await valueOfX(invoke.uncounted);
            await until(() => background.active === 0);
        } finally {
            onAggregateProgress = null;
        }
        assert.deepStrictEqual(during, ['pending'], 'the stop took the edit back');
        // Still in the transaction the console began: its ROLLBACK takes the edit back.
        await invoke('runConsole', 'ROLLBACK', {});
        assert.deepStrictEqual(await valueOfX(invoke), ['before'], 'the transaction had ended before its ROLLBACK');
    });

    it('with the pending word, a read the page\'s messages stop starts again at once only while the table has starts left; then, after the idle time, it is the scan in slices', async () => {
        const { word, invoke } = await postingAt('', 3, () => true);
        try {
            await page(invoke);
            for (let stop = 1; stop <= KEY_ORDER_NOW_STARTS; stop++) {
                await until(() => background.active === 0 && aggregateSteps.length >= stop);
                assert.strictEqual(aggregateSteps[stop - 1], 3, 'read ' + stop + ' was not stopped at the progress check');
                await invoke.uncounted('fetchTableData', 't', { columns: ['rowid', 'a', 'v'], limit: 100, offset: 100 * stop });
                assert.strictEqual(background.active, stop < KEY_ORDER_NOW_STARTS ? 1 : 0,
                    stop < KEY_ORDER_NOW_STARTS ? 'read ' + stop + ' did not start again at once' : 'the read started again at once past its starts');
            }
        } finally {
            onAggregateProgress = null;
        }
        await until(() => background.started > KEY_ORDER_NOW_STARTS);
        assert.deepStrictEqual([background.started, background.aggregates], [KEY_ORDER_NOW_STARTS + 1, KEY_ORDER_NOW_STARTS], 'the read after the starts');
        await until(() => background.active === 0);
        assert.strictEqual(Atomics.load(word, 0), 0, 'the count did not come back to 0');
        scans = 0;
        await edit(invoke, 't', 'k00000005', 'kept');
        assert.strictEqual(scans, 0, 'the edit after the read read the key order');
    });

    /** A metadata read by key of `table`'s row k00000005, or an edit of it. */
    const metadataOf = (table: string) => ['getCellMetadata', [{ table, rowId: encodePrimaryKeyRecordId(A, ['k00000005']), column: 'v' }]] as const;
    const editOf = (table: string) => ['updateCellBatch', [table, encodeCellEdits(table, [{ rowId: encodePrimaryKeyRecordId(A, ['k00000005']), column: 'v', value: 'joined' }]), null, null, null, null, null]] as const;

    /** postingAt's worker, where the page posts [method, payload] at the third progress check of the first step instead: the message, to send. */
    const postingMessageAt = async (extra: string, [method, payload]: readonly [string, readonly unknown[]]) => {
        const { word, invoke } = await postingAt(extra, 3, () => false);
        const posted: { message: { data: unknown, send: () => Promise<any> } | null } = { message: null };
        onAggregateProgress = (step, check) => {
            if (step !== 1 || check !== 3) return;
            posted.message = invoke.envelope(method, ...payload);
            countPendingMessage(word, posted.message.data);
        };
        return { word, invoke, posted };
    };

    it("with the pending word, a write by key or a cell's metadata read of the table being read, posted while its aggregate read runs, does not stop it: the read goes on to its end and the message finds the key order kept", async () => {
        for (const message of [metadataOf('t'), editOf('t')]) {
            const { word, invoke, posted } = await postingMessageAt('', message);
            try {
                await page(invoke);
                await until(() => background.active === 0 && background.started > 0);
            } finally {
                onAggregateProgress = null;
            }
            assert.ok(posted.message !== null, message[0] + ': nothing was posted');
            assert.deepStrictEqual([background.aggregates, aggregateSteps.length], [1, 1], message[0] + ': the read stopped and started again');
            assert.ok(aggregateSteps[0] > 3, message[0] + ': the read stopped at the message');
            scans = 0;
            await posted.message!.send();
            assert.strictEqual(scans, 0, message[0] + ': the message read the key order itself');
            assert.deepStrictEqual([0, 1, 2].map((i) => Atomics.load(word, i)), [0, 0, 0], message[0] + ': the words');
        }
    });

    it("with the pending word, a cell's metadata read of another table, posted while the read runs, stops it (control)", async () => {
        const { invoke, posted } = await postingMessageAt(" CREATE TABLE u (a TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID; INSERT INTO u VALUES ('k00000005', 'x');", metadataOf('u'));
        try {
            await page(invoke);
            await until(() => background.active === 0 && background.started > 0);
        } finally {
            onAggregateProgress = null;
        }
        assert.deepStrictEqual([background.aggregates, aggregateSteps[0]], [1, 3], 'the read was not stopped at the message');
        await posted.message!.send();
        await until(() => background.active === 0 && background.started > 1);
        assert.strictEqual(background.aggregates, 2, 'the read did not start again after the message');
    });

    it("with the pending word, the same metadata read of the table being read, counted only as waiting (no joining count), stops the read (control)", async () => {
        const { word, invoke } = await postingAt('', 3, () => false);
        let posted: { data: unknown, send: () => Promise<any> } | null = null;
        onAggregateProgress = (step, check) => {
            if (step !== 1 || check !== 3) return;
            const [method, payload] = metadataOf('t');
            posted = invoke.envelope(method, ...payload);
            Atomics.add(word, 0, 1);
        };
        try {
            await page(invoke);
            await until(() => background.active === 0 && background.started > 0);
        } finally {
            onAggregateProgress = null;
        }
        assert.deepStrictEqual([background.aggregates, aggregateSteps[0]], [1, 3], 'the read was not stopped at the message');
        await posted!.send();
    });

    it("the page's joining requests are the ones worker.js keyOrderReadJoinedBy joins, and name their table as it reads it", () => {
        const source = readFileSync(path.resolve(process.cwd(), 'worker/worker.js'), 'utf8');
        const start = source.indexOf('function keyOrderReadJoinedBy(');
        const body = source.slice(start, source.indexOf('\n}\n', start));
        const joined = new Map<string, string[]>();
        for (const [, test, answer] of body.matchAll(/if \(([^;]*?)\) return ([^;]+);/gs)) {
            const methods = [...test.matchAll(/content\.targetMethod === '(\w+)'/g)].map((m) => m[1]);
            joined.set(answer.trim(), [...(joined.get(answer.trim()) ?? []), ...methods]);
        }
        assert.deepStrictEqual(joined.get('payload[0] === read.table')?.slice().sort(), [...KEY_ORDER_JOINING_WRITES].sort());
        assert.deepStrictEqual(joined.get('payload[0]?.table === read.table'), [...KEY_ORDER_JOINING_READS]);
    });

    it("with the pending word, a read-only connection starts no read of a table's key order, at its first page or at the word", async () => {
        const invoke = await workerInvoker(await seeded(schema), undefined, newPendingWord(), performance, undefined, { readOnlyMode: true });
        await quiet();
        background.started = 0;
        await page(invoke);
        await invoke('startKeyOrderRead', 't').catch(() => null);
        await idle(150);
        assert.strictEqual(background.started, 0);
    });

    it("with the pending word, under query_only no read of a first page's key order starts; once it is off, the word starts one", async () => {
        const invoke = await workerInvoker(await seeded(schema), undefined, newPendingWord());
        await quiet();
        await invoke('runConsole', 'PRAGMA query_only = 1', {});
        background.started = 0;
        await page(invoke);
        await idle(150);
        assert.strictEqual(background.started, 0, 'a read started under query_only');
        await invoke('runConsole', 'PRAGMA query_only = 0', {});
        await invoke('startKeyOrderRead', 't');
        await until(() => background.started > 0);
        assert.strictEqual(background.started, 1, 'the word started no read once query_only was off');
    });

    it('with no pending word, the read is the scan in slices (control)', async () => {
        const invoke = await workerInvoker(await seeded(schema));
        await quiet();
        Object.assign(background, { started: 0, aggregates: 0 });
        await page(invoke);
        assert.strictEqual(await invoke('startKeyOrderRead', 't'), true);
        await until(() => background.active === 0);
        assert.deepStrictEqual([background.started, background.aggregates], [1, 0]);
    });

    it('with no pending word, a first page starts no read before the idle time (control)', async () => {
        const invoke = await workerInvoker(await seeded(schema));
        await quiet();
        background.started = 0;
        await page(invoke);
        await idle(20);
        assert.strictEqual(background.started, 0);
    });

    it('is false for a table no page showed as a WITHOUT ROWID grid, and refuses anything but one bounded name', async () => {
        const invoke = await workerInvoker(await seeded(schema));
        await quiet();
        background.started = 0;
        assert.strictEqual(await invoke('startKeyOrderRead', 't'), false, 'a table no page showed');
        await page(invoke, 'r');
        assert.strictEqual(await invoke('startKeyOrderRead', 'r'), false, 'a rowid table');
        assert.strictEqual(await invoke('startKeyOrderRead', 'absent'), false, 'a table that does not exist');
        await idle(30);
        assert.strictEqual(background.started, 0, 'a read started for a table it was false for');
        const refusal = /startKeyOrderRead takes one table name of 1 to 1024 UTF-16 units/;
        for (const payload of [[], ['t', 'r'], [''], ['k'.repeat(1025), ], [7], [null], [['t']]]) {
            await assert.rejects(invoke('startKeyOrderRead', ...payload), refusal, JSON.stringify(payload).slice(0, 40));
        }
        assert.strictEqual(await invoke('startKeyOrderRead', 'k'.repeat(1024)), false, 'the longest name');
    });
});

