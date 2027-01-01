/**
 * What the native engine leaves locked once nothing is unsaved, and a Save that
 * another program's lock refuses (desktop-host.js waitToSave), through the
 * real desktop-host.js over the built sidecar bundle in the real binary: an
 * undo or a redo that leaves nothing in the session transaction ends it
 * (worker.js endUndoneTransaction), so other programs can write, and after a
 * refused Save read, and the redo writes what it always wrote. The locks are
 * tried from processes of their own: a second connection in one process shares
 * its locks (fcntl). WebAssembly has no session transaction.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { encodeRowIds } from '../../src/core/history-codec.ts';
import { createDesktopHost } from '../../core/ui/modules/desktop-host.js';
import { makeLaneBridge, scratchWorker } from './native-large-value-lane.mjs';
import { LOADER_PATH, startSidecar } from './native-sidecar-lane.mjs';
import { runHistoryOracleCase } from './native-history-oracle.mjs';
import { runHistoryWriteOrderCase } from './native-history-write-order.mjs';
import { runHistoryZeroSignCase } from './native-history-zero-sign.mjs';

const EDIT_LIMIT = 1048576;
const TABLES = 'CREATE TABLE t(id INTEGER PRIMARY KEY, code TEXT);' +
    "INSERT INTO t VALUES (1, 'a'), (2, 'b'), (3, 'c');" +
    'CREATE TABLE doc(id INTEGER PRIMARY KEY, body TEXT); INSERT INTO doc VALUES (1, \'{"a": 1, "keep": true}\');' +
    'CREATE TABLE big(id INTEGER PRIMARY KEY, body); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200) INSERT INTO big SELECT i, zeroblob(8) FROM n;';

/**
 * Every storage class and what is easily lost of it: integers past 2^53, a
 * negative zero, infinities, the smallest and largest doubles, TEXT that holds a
 * NUL, is empty, looks like JSON or is no valid text, and empty and other BLOBs.
 */
const VALUES = ['NULL', '9007199254740993', '-9223372036854775808', '9223372036854775807', '0', '0.0', '-0.0', '9e999', '-9e999',
    '5e-324', '-2.2250738585072009e-308', '2.2250738585072014e-308', '1.7976931348623157e308', '0.1', '-1e23', '4503599627370497.5', '3.0',
    '1.9999999999999998', "''", "'text'", "'a' || char(0) || 'b'", "'[1,\"two\"]'", "'\u4e2d\ud83d\ude00'", "CAST(x'ff00fe41' AS TEXT)", "CAST(x'd83dd83d' AS TEXT)",
    "x''", "x'00ff'", "x'5b315d'"];
const values = (rows) => 'CREATE TABLE v(id INTEGER PRIMARY KEY, a, b);' + `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${rows - 1}) ` +
    `INSERT INTO v SELECT i + 1, CASE i % ${VALUES.length} ${VALUES.map((value, i) => `WHEN ${i} THEN ${value}`).join(' ')} END, i FROM n;`;
/** Every value of v as its class and exact bytes (a REAL's sign by atan2, its digits to 17 places and back). */
const EXACT = "SELECT group_concat(id || ':' || typeof(a) || ':' || CASE typeof(a) WHEN 'real' THEN format('%!.17e', a) || ':' || (atan2(a, -1.0) < 0) " +
    "WHEN 'null' THEN '' WHEN 'integer' THEN CAST(a AS TEXT) ELSE hex(CAST(a AS BLOB)) END, ' ') FROM (SELECT id, a FROM v ORDER BY id)";

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const same = (actual, expected, what) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${what}: ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
};

const PROBE = `const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1], { timeout: 0 });
try {
    const sql = process.argv[2];
    console.log(JSON.stringify({ ok: /^SELECT/.test(sql) ? Object.values(db.prepare(sql).get())[0] : (db.exec(sql), 'done') }));
} catch (error) { console.log(JSON.stringify({ refused: error.message })); }`;
/** What another process gets for one statement, at its first try. */
const elsewhere = (dbPath, sql) => {
    const run = spawnSync(process.execPath, ['--no-warnings', '-e', PROBE, dbPath, sql], { encoding: 'utf8', timeout: 30000 });
    const answer = JSON.parse(run.stdout || JSON.stringify({ refused: run.stderr }));
    return answer.refused === undefined ? answer.ok : 'refused: ' + answer.refused;
};

const READER = `const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1], { timeout: 0 });
db.exec('BEGIN'); db.prepare('SELECT count(*) FROM t').get(); console.log('reading');
process.stdin.resume(); process.stdin.on('end', () => { db.exec('COMMIT'); db.close(); });`;
/** Another process with a read of the file open until end(). */
async function readerElsewhere(dbPath) {
    const child = spawn(process.execPath, ['--no-warnings', '-e', READER, dbPath], { stdio: ['pipe', 'pipe', 'inherit'] });
    const closed = new Promise((resolve) => { child.once('close', resolve); });
    await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); });
    return { async end() { child.stdin.end(); await closed; } };
}

const CODES = "SELECT group_concat(code, ' ') FROM (SELECT code FROM t ORDER BY id)";

const CASES = [
    {
        name: 'an undone edit leaves the file to other programs, and its redo waits for a Save',
        async run({ edit, undo, redo, save, free, codes, page, host }) {
            await edit(1, 'mine');
            same(codes(), 'a b c', 'the file with the edit unsaved');
            await undo();
            same(host.hasUnsavedChanges(), false, 'unsaved after the undo');
            free();
            await redo();
            same([codes(), await page(), host.hasUnsavedChanges()], ['a b c later', 'mine b c later', true], 'the file and the page after the redo');
            await save();
            same(codes(), 'mine b c later', 'the file after the Save');
        }
    },
    {
        name: 'several changes undone one by one, and all redone',
        async run({ edit, undo, redo, save, free, codes, call }) {
            await edit(1, 'one');
            await call('updateCellBatch', 't', [{ rowId: 1, column: 'code', value: 'two' }, { rowId: 2, column: 'code', value: 'two' }], 'Edit 2 cells', EDIT_LIMIT);
            await call('insertRow', 't', { code: 'added' }, EDIT_LIMIT);
            await call('deleteRows', 't', [3]);
            for (let step = 0; step < 4; step++) await undo();
            free('UPDATE doc SET id = id');
            for (let step = 0; step < 4; step++) await redo();
            await save();
            same(codes(), 'two two added', 'the file after the redos');
        }
    },
    {
        name: 'a Save, then an edit undone',
        async run({ edit, undo, save, free, codes }) {
            await edit(1, 'saved');
            await save();
            await edit(2, 'not saved');
            await undo();
            free();
            same(codes(), 'saved b c later', 'the file');
        }
    },
    {
        name: 'a Save, an undo and a redo: back at the saved state',
        async run({ edit, undo, redo, save, free, codes, host }) {
            await edit(1, 'saved');
            await save();
            await undo();
            same(host.hasUnsavedChanges(), true, 'unsaved after the undo');
            await redo();
            same(host.hasUnsavedChanges(), false, 'unsaved after the redo');
            free();
            await undo();
            await save();
            same(codes(), 'a b c later', 'the file');
        }
    },
    {
        name: 'edit, undo and edit asked for at once',
        async run({ edit, undo, save, codes, host }) {
            await Promise.all([edit(1, 'first'), undo(), edit(2, 'second')]);
            same([codes(), host.hasUnsavedChanges()], ['a b c', true], 'before the Save');
            await save();
            same(codes(), 'a second c', 'the file');
        }
    },
    {
        name: 'a JSON merge undone and redone',
        async run({ call, undo, redo, save, free, elsewhere: at }) {
            await call('updateCellBatch', 'doc', [{ rowId: 1, column: 'body', value: '{"a":2}', operation: 'json_patch' }], 'Merge', EDIT_LIMIT);
            const merged = async () => at('SELECT body FROM doc');
            await undo();
            free();
            await redo();
            await save();
            same(JSON.parse(await merged()), { a: 2, keep: true }, 'the document');
        }
    },
    // Within a shared table (at most 64) and in tables of their own, in both encodings.
    ...[['UTF-8', 28], ['UTF-8', 140], ['UTF-16le', 28], ['UTF-16le', 140]].map(([encoding, rows]) => ({
        name: `every value of ${rows} edited and deleted rows, ${encoding}`,
        encoding,
        setup: values(rows),
        async run({ call, undo, redo, save, free, elsewhere: at }) {
            const ids = Array.from({ length: rows }, (_, i) => i + 1);
            const before = at(EXACT);
            for (const change of [
                () => call('updateCellBatch', 'v', ids.map(rowId => ({ rowId, column: 'a', value: 'edited' })), 'Edit', EDIT_LIMIT),
                () => call('deleteRows', 'v', ids)
            ]) {
                await change();
                await undo();
                free('UPDATE doc SET id = id');
                await redo();
                await save();
                if (at(EXACT) === before) throw new Error('the redo changed nothing');
                await undo();
                await save();
                same(at(EXACT), before, 'the values the carried history gave back');
            }
        }
    })),
    {
        name: 'an undo keeps the transaction open while anything else is in it',
        async run({ edit, undo, call, save, elsewhere: at, host }) {
            await call('runConsole', "CREATE TEMP TABLE noted(kept); INSERT INTO t(code) VALUES ('console')", {});
            await edit(1, 'mine');
            await undo();
            same(at('BEGIN IMMEDIATE'), 'refused: database is locked', 'another program\'s write');
            await save();
            same(at(CODES), 'a b c console', 'the file');
            await call('addColumn', 't', 'more', 'TEXT', null);
            await edit(1, 'mine');
            await undo();
            same([at('BEGIN IMMEDIATE'), host.hasUnsavedChanges()], ['refused: database is locked', true], 'after a new column');
        }
    },
    {
        name: 'console runs that only read, between every two steps',
        async run({ edit, undo, redo, save, free, codes, page, call, host, title }) {
            const reads = ['SELECT count(*) FROM t', 'VALUES (1)', "WITH c AS (SELECT code FROM t) SELECT * FROM c; SELECT 'two'", ';SELECT 1;;',
                'SELECT nothing FROM t', 'SELECT abs(-9223372036854775808)', 'SELECT 1; SELECT * FROM missing'];
            const query = async () => { for (const sql of reads) await call('runConsole', sql, {}); };
            const shown = async (codesShown, unsaved, what) => same([await page(), host.hasUnsavedChanges(), / — Edited/.test(title())], [codesShown, unsaved, unsaved], what);
            await query();
            free();
            await edit(1, 'mine');
            await query();
            await undo();
            await shown('a b c later', false, 'after the undo');
            free();
            await query();
            await redo();
            await query();
            await shown('mine b c later later', true, 'after the redo');
            await undo();
            free('UPDATE doc SET id = id');
            await redo();
            await query();
            same(codes(), 'a b c later later', 'the file before the Save');
            await save();
            await shown('mine b c later later', false, 'after the Save');
            await query();
            await undo();
            await query();
            await redo();
            await shown('mine b c later later', false, 'back at the Save');
            free();
            same(codes(), 'mine b c later later later', 'the file');
        }
    },
    {
        name: 'a stopped read keeps nothing open',
        async run({ edit, undo, free, call, host }) {
            await edit(1, 'mine');
            const running = call('runConsole', 'WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c) SELECT count(*) FROM c', {});
            await sleep(300);
            await host.stopConsoleRun(false);
            same((await running).stopped, true, 'the run');
            await undo();
            free();
        }
    },
    {
        name: 'an explained statement keeps nothing open',
        async run({ edit, undo, free, call }) {
            await edit(1, 'mine');
            for (const sql of ['SELECT * FROM t', "UPDATE t SET code = 'x'", 'SELECT * FROM missing']) await call('runConsole', sql, { explain: true });
            await undo();
            free();
        }
    },
    {
        name: 'an undo keeps the transaction open behind any console statement that is not a read',
        async run({ edit, undo, save, call, elsewhere: at }) {
            for (const sql of ["UPDATE t SET code = 'x' WHERE 0", 'WITH c(v) AS (VALUES (1)) UPDATE t SET code = v FROM c WHERE 0', 'SELECT 1; CREATE TEMP TABLE kept(x)',
                'PRAGMA cache_size = 500', 'PRAGMA defer_foreign_keys = ON', 'BEGIN', 'SAVEPOINT mine', "INSERT INTO t VALUES (1, 'twice')"]) {
                await edit(1, 'mine');
                await call('runConsole', sql, {});
                await call('runConsole', 'SELECT 1', {});
                await undo();
                same(at('BEGIN IMMEDIATE'), 'refused: database is locked', 'another program\'s write behind ' + sql);
                await save();
            }
        }
    },
    {
        name: 'an undo keeps a change that undo cannot take back',
        setup: "INSERT INTO t VALUES (4, 'longer than the limit');",
        async run({ edit, undo, call, save, elsewhere: at, host }) {
            await call('replaceOversizedCell', 't', 4, 'code', 'short', { storageClass: 'text', byteLength: 21 }, 8);
            await edit(1, 'mine');
            await undo();
            same([at('BEGIN IMMEDIATE'), host.hasUnsavedChanges()], ['refused: database is locked', true], 'after the undo');
            await save();
            same(at(CODES), 'a b c short', 'the file');
        }
    },
    {
        name: 'the undo of a change of megabytes ends the transaction, and its redo works',
        async run({ call, undo, redo, save, free, elsewhere: at }) {
            await call('updateCellBatch', 'big', Array.from({ length: 200 }, (_, i) => ({ rowId: i + 1, column: 'body', value: 'x'.repeat(20000) })), 'Edit 200 cells', EDIT_LIMIT);
            await undo();
            free();
            await redo();
            await save();
            same(at('SELECT sum(length(body)) FROM big'), 4000000, 'the file');
        }
    },
    {
        name: 'the undo of a change past 64 MiB of history keeps the transaction, and its redo works',
        maxUndoMemory: 200 * 1048576,
        async run({ call, undo, redo, save, elsewhere: at }) {
            await call('updateCellBatch', 'big', Array.from({ length: 200 }, (_, i) => ({ rowId: i + 1, column: 'body', value: 'x'.repeat(200000) })), 'Edit 200 cells', EDIT_LIMIT);
            await undo();
            same(at('BEGIN IMMEDIATE'), 'refused: database is locked', 'another program\'s write');
            await redo();
            await save();
            same(at('SELECT sum(length(body)) FROM big'), 40000000, 'the file');
        }
    },
    {
        name: 'a Save that only ends a transaction with nothing unsaved in it waits for the other program as well',
        only: 'DELETE',
        async run({ call, edit, undo, saveWaiting, free, host, reader }) {
            await edit(1, 'mine');
            // No read to the sidecar: its undo leaves the transaction open.
            await call('runConsole', 'PRAGMA page_count', {});
            await undo();
            same(host.hasUnsavedChanges(), false, 'unsaved after the undo');
            const other = await reader();
            same((await saveWaiting()).reason, 'waiting', 'the Save');
            await other.end();
            await sleep(1500);
            free();
        }
    },
    {
        name: 'a refused Save finishes by itself once the other program is done',
        only: 'DELETE',
        async run({ edit, saveWaiting, free, codes, page, host, reader, elsewhere: at, commits }) {
            await edit(1, 'mine');
            const other = await reader();
            same(await host.saveToDisk().catch(error => error.message), `Another program is using "${host.currentFilename()}", so its changes are not saved. They are kept: save again when that program is done.`, 'a Save that does not wait');
            same((await saveWaiting()).reason, 'waiting', 'the Save');
            // Two tries: one that meets a call on its way comes only with the next turn.
            for (const end = Date.now() + 10_000; commits.length < 4; await sleep(50)) {
                same(await page(), 'mine b c', 'the page meanwhile');
                if (Date.now() > end) throw new Error('the tries: ' + JSON.stringify(commits));
            }
            same([at(CODES), host.hasUnsavedChanges()], ['refused: database is locked', true], 'while it waits');
            const tries = commits.slice(2);
            if (tries.some(({ ms }) => ms > 300)) throw new Error('the tries: ' + JSON.stringify(commits));
            await other.end();
            for (const end = Date.now() + 5000; host.hasUnsavedChanges(); await sleep(10)) if (Date.now() > end) throw new Error('never saved');
            same(codes(), 'mine b c', 'the file');
            free();
        }
    },
    {
        name: 'a refused Save, then another change: only the next Save writes them',
        only: 'DELETE',
        async run({ edit, save, saveWaiting, free, codes, host, reader }) {
            await edit(1, 'mine');
            const other = await reader();
            await saveWaiting();
            await edit(2, 'later');
            await other.end();
            await sleep(1300);
            same(host.hasUnsavedChanges(), true, 'unsaved after the other program was done');
            await save();
            same(codes(), 'mine later c', 'the file');
            free();
        }
    },
    {
        name: 'a program that only reads refuses no Save in WAL mode',
        only: 'WAL',
        async run({ edit, save, free, codes, reader }) {
            await edit(1, 'mine');
            await reader();
            await save();
            same(codes(), 'mine b c', 'the file');
            free();
        }
    },
    {
        name: 'a refused Save, then everything undone',
        only: 'DELETE',
        async run({ edit, undo, redo, save, free, codes, reader, elsewhere: at }) {
            await edit(1, 'mine');
            const other = await reader();
            await save().then(() => { throw new Error('the Save was not refused'); }, () => {});
            same(at(CODES), 'refused: database is locked', 'a new reader before the undo');
            await undo();
            same(at(CODES), 'a b c', 'a new reader after the undo');
            await other.end();
            free();
            await redo();
            await save();
            same(codes(), 'mine b c later', 'the file');
        }
    }
];

/**
 * startSidecar for the history suites, whose cases then replay a history that
 * was carried over the ROLLBACK: each change they make is undone and redone at
 * once, for the session transaction and alone in it, so the undo ends it.
 * `everyReplay`: their own undos and redos are sent for that transaction too,
 * and end it where they leave nothing. A write they make behind the history is
 * then committed, as another program's would be.
 */
function startCarrying(counted, everyReplay, withoutTheCopy) {
    return (binary, dbPath, mode, options = {}) => {
        if (withoutTheCopy !== null) {
            // A suite can have a loader of its own (the write order's).
            fs.writeFileSync(withoutTheCopy, refusing(THE_COPY, options.script));
            options = { ...options, script: withoutTheCopy };
        }
        const session = startSidecar(binary, dbPath, mode, options);
        let sequence = 0;
        const run = async (sql) => {
            const reply = await session.invoke('runQuery', [sql]);
            if (!reply.content?.success) throw new Error(`${sql}: ${reply.content?.errorMessage}`);
        };
        const inSession = async (method, payload, timeout) => {
            const [reply] = await session.sendTogether([{ channel: 'rpc', content: {
                kind: 'invoke', messageId: `carried-${++sequence}`, targetMethod: method, payload, inSession: true
            } }], timeout);
            const state = reply.content?.nativeSession;
            if (reply.content?.success && state?.open === false) {
                counted.ended++;
                if (state.historyLost) counted.lost++;
            }
            // Ended by a refusal too, where it held nothing (worker.js endEmptyTransaction).
            if (state?.open === false) await run('BEGIN');
            return reply;
        };
        return {
            ...session,
            async invoke(method, payload, timeout) {
                if (['updateCellBatch', 'deleteRows', 'insertRowWithHistory', 'importRows'].includes(method)) {
                    await run('COMMIT');
                    await run('BEGIN');
                    const reply = await inSession(method, payload, timeout);
                    const id = reply.content?.success ? reply.content.data?.history?.id : undefined;
                    if (id !== undefined && (await inSession('undoHistoryEntry', [id], timeout)).content?.success) {
                        const redone = await session.invoke('redoHistoryEntry', [id], timeout);
                        if (!redone.content?.success) throw new Error('the redo of a carried history: ' + redone.content?.errorMessage);
                        counted.redone++;
                    }
                    return reply;
                }
                if (everyReplay && /^(undo|redo)HistoryEntry$/.test(method)) return inSession(method, payload, timeout);
                const reply = await session.invoke(method, payload, timeout);
                if (everyReplay && method === 'runQuery' && !/^(SELECT|BEGIN)/i.test(payload[0])) {
                    await run('COMMIT');
                    await run('BEGIN');
                }
                return reply;
            }
        };
    };
}

/** Runs the shipped loader with a tjs:sqlite that refuses the statements `refused` names. */
const refusing = (refused, loader = LOADER_PATH) => `import { Database } from 'tjs:sqlite';
const prepare = Database.prototype.prepare;
Database.prototype.prepare = function (sql) {
    if (${refused}.test(sql)) throw new Error('refused by the lane');
    return prepare.call(this, sql);
};
await import(${JSON.stringify(pathToFileURL(loader).href)});
`;

/** The copy beside the connection (worker/kept-changes.js): without it a history is read before the ROLLBACK and written again. */
const THE_COPY = /sqlite_explorer_keep_claim/;
/** The write of a history's catalog rows: the last of one that was read, the first of one from the copy. */
const THE_CATALOG = /^INSERT INTO temp\."__sqlx_history"\(id, kind, tbl, bytes, meta\) SELECT (CASE|\?2)/;

/** A history that cannot be written again is not left there in part, and the answer says so. */
async function historyLostCase({ binary, scratch, refused }) {
    const script = path.join(scratch, 'refusing-the-catalog.mjs');
    fs.writeFileSync(script, refusing(refused));
    const dbPath = path.join(scratch, 'idle-lock-lost.db');
    fs.rmSync(dbPath, { force: true });
    const seed = new DatabaseSync(dbPath);
    seed.exec(TABLES);
    seed.close();
    const session = startSidecar(binary, dbPath, 'rw', { script });
    try {
        const ok = async (method, ...payload) => {
            const [reply] = await session.sendTogether([{ channel: 'rpc', content: {
                kind: 'invoke', messageId: `lost-${method}-${Math.random()}`, targetMethod: method, payload,
                ...(/History|Batch|deleteRows/.test(method) && !/Held/.test(method) ? { inSession: true } : {})
            } }]);
            if (!reply.content?.success) throw new Error(reply.content?.errorMessage);
            return reply.content;
        };
        await ok('initializeDatabase', path.basename(dbPath), { path: dbPath, readOnlyMode: false, queryTimeout: 60000 });
        for (const rows of [[1], Array.from({ length: 100 }, (_, i) => i + 1)]) {
            const { history: { id } } = (await ok('deleteRows', 'big', encodeRowIds(rows), null)).data;
            same((await ok('undoHistoryEntry', id)).nativeSession, { open: false, historyLost: true }, 'the undo\'s answer');
            same((await ok('historyEntriesHeld', [id])).data.held, [], 'the entries held');
            same((await ok('runQuery', "SELECT group_concat(name) FROM temp.sqlite_schema WHERE name GLOB '__sqlx_h[0-9]*'")).data[0].rows[0][0], null, 'the entries\' own tables');
        }
        same(elsewhere(dbPath, 'SELECT count(*) FROM big'), 200, 'the file');
        same(elsewhere(dbPath, "INSERT INTO t(code) VALUES ('later')"), 'done', 'another program\'s write');
    } finally {
        session.endStdin();
        await session.untilExit();
    }
}

/** The history suites, and what differs where they run on a carried history. */
const SUITES = [
    ['history-oracle', runHistoryOracleCase, { everyReplay: true }],
    // The first write a trigger logs is the redo's here, which writes a row's cells together.
    ['history-write-order', runHistoryWriteOrderCase, {
        compared: (trace) => trace.map((step) => (step[0] === 'edit' ? [step[0], step[1], step[3]] : step))
    }],
    ['history-zero-sign', runHistoryZeroSignCase, {}]
];

/** Answers the number of checks. */
export async function runIdleLockCases({ binary, scratch, note, only }) {
    let checks = 0;
    for (const journal of ['WAL', 'DELETE']) {
        for (const [index, { name, run, only: mode, encoding = 'UTF-8', setup = '', maxUndoMemory = 52428800 }] of CASES.entries()) {
            const label = `idle-lock/${name}, ${journal}`;
            if ((mode && mode !== journal) || (only && !only.test(label))) continue;
            checks++;
            const dbPath = path.join(scratch, `idle-lock-${journal}-${index}.db`);
            const seed = new DatabaseSync(dbPath);
            seed.exec(`PRAGMA encoding = '${encoding}'; PRAGMA journal_mode = ${journal}; ${TABLES}${setup}`);
            seed.close();
            const { bridge, sidecars } = makeLaneBridge(binary, { maxUndoMemory });
            const commits = [];
            const { nativeRpc } = bridge;
            let title = '';
            bridge.setTitle = async (shown) => { title = shown; };
            bridge.nativeRpc = async (dbId, json) => {
                const [{ content }, began] = [JSON.parse(json), performance.now()];
                try {
                    return await nativeRpc(dbId, json);
                } finally {
                    if (content.targetMethod === 'runQuery' && content.payload[0] === 'COMMIT') commits.push({ ms: Math.round(performance.now() - began) });
                }
            };
            const host = createDesktopHost({ bridge, createWorker: scratchWorker });
            const readers = [];
            try {
                await host.start();
                host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
                await host.openFromShellPath(dbPath);
                if ((await host.invoke('initialize', []))?.engine !== 'native') throw new Error('not opened natively');
                const page = async () => (await host.invoke('fetchTableData', ['t', { columns: ['rowid', 'code'], limit: 100, offset: 0 }]))
                    .rows.map(row => row[1]).join(' ');
                await page();
                const step = async (method) => same((await host.invoke(method, [])).performed, true, method);
                const call = (method, ...args) => host.invoke(method, args);
                await run({
                    host, call, page,
                    edit: (id, value) => call('updateCell', 't', id, 'code', value, undefined, EDIT_LIMIT),
                    undo: () => step('triggerUndo'),
                    redo: () => step('triggerRedo'),
                    save: () => host.saveToDisk(),
                    title: () => title,
                    saveWaiting: () => host.saveToDisk(null, undefined, { waitForLock: true }),
                    commits,
                    elsewhere: (sql) => elsewhere(dbPath, sql),
                    codes: () => elsewhere(dbPath, CODES),
                    reader: async () => { const reader = await readerElsewhere(dbPath); readers.push(reader); return reader; },
                    /** Another program writes at its first try. */
                    free: (sql = "INSERT INTO t(code) VALUES ('later')") => same(elsewhere(dbPath, sql), 'done', 'another program\'s write')
                });
                note(true, label, '');
            } catch (error) {
                note(false, label, String(error?.message ?? error));
            } finally {
                for (const reader of readers) await reader.end();
                for (const [dbId, sidecar] of [...sidecars]) {
                    sidecars.delete(dbId);
                    await sidecar.close();
                }
            }
        }
    }
    const lost = 'idle-lock/a history that cannot be written again is lost whole';
    for (const [label, refused] of [[lost, THE_CATALOG], [lost + ', without the copy', new RegExp(`${THE_COPY.source}|${THE_CATALOG.source}`)]]) {
        if (only && !only.test(label)) continue;
        checks++;
        await historyLostCase({ binary, scratch, refused }).then(() => note(true, label, ''), error => note(false, label, String(error?.message ?? error)));
    }
    // Every value the history suites write, redone from the copy's history, and from one read before the ROLLBACK.
    for (const [way, script] of [['carried', null], ['carried-without-the-copy', path.join(scratch, 'refusing-the-copy.mjs')]]) for (const [suite, run, { everyReplay = false, compared }] of SUITES) {
        const label = `idle-lock/${way}/${suite}`;
        if (only && !only.test(label)) continue;
        const counted = { ended: 0, lost: 0, redone: 0 };
        const directory = path.join(scratch, `idle-lock-${way}-${suite}`);
        fs.mkdirSync(directory);
        checks += await run({
            binary, scratch: directory, compared, start: startCarrying(counted, everyReplay, script),
            note: (ok, name, detail) => note(ok, `idle-lock/${way}/${name}`, detail)
        });
        // All but the few whose history is too large to carry.
        note(counted.redone > 0 && counted.ended >= 0.9 * counted.redone && counted.lost === 0, label + ' ended undone transactions', JSON.stringify(counted));
        checks++;
    }
    return checks;
}
