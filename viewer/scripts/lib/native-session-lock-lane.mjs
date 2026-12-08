/**
 * A change while another program writes the file, through the real
 * desktop-host.js over the committed sidecar bundle in the real binary.
 *
 * A write by key on a WITHOUT ROWID table first reads the table's key order
 * (worker.js primaryKeyInOrder), about 0.35 s at a million rows, and reads it
 * again after any other program's commit (the verdict is kept on data_version).
 * Under a deferred session BEGIN that read held a snapshot, and the other
 * program's commit meanwhile left the change's write unable to take the lock:
 * SQLITE_BUSY_SNAPSHOT in WAL mode, SQLITE_BUSY with no busy-handler retry
 * under a rollback journal, on every such edit, and in WAL mode on every later
 * edit of the session until a Save. A change's session BEGIN is IMMEDIATE
 * (src/core/session-transaction.ts), so the read and the write are one write
 * transaction. That BEGIN does not wait for a lock another program holds
 * (native-host.js beginChangeSession): refused at once, the session begins
 * DEFERRED and the change meets the lock as on 0.4.1.
 *
 * Each arm has a real second process committing into another table every
 * WRITER_INTERVAL_MS, and checks that it measured something: the key-order
 * read must take several of the writer's intervals and the writer must have
 * committed during the arm, or the arm fails as inconclusive.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createDesktopHost } from '../../core/ui/modules/desktop-host.js';
import { makeLaneBridge, scratchWorker } from './native-large-value-lane.mjs';
import { cellEditArgs, startSidecar } from './native-sidecar-lane.mjs';
import { encodePrimaryKeyRecordId } from '../../src/core/row-identity.ts';

const ROWS = 1000000;
const WRITER_INTERVAL_MS = 25;
/** The key-order read must last at least this many of the writer's intervals. */
const MIN_SCAN_INTERVALS = 4;
/** And the writer must have committed at least this often during an arm. */
const MIN_WRITER_COMMITS = 3;
const EDIT_LIMIT = 1048576;
const BUSY = /database is locked/;
/** native-host.js LOCK_WAIT_MS: how long the sidecar waits for another connection's lock. */
const SIDECAR_LOCK_WAIT_MS = 600;
/** How long the lane's own read of the file waits for a writer's commit (fileValues). */
const FILE_READ_WAIT_MS = 5000;

const keyOf = (i) => encodePrimaryKeyRecordId([{ identifier: 'k', declaredType: 'TEXT', position: 1 }], ['k' + String(i).padStart(8, '0')]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const outcomeOf = (promise) => promise.then(
    (answer) => (answer?.success === false ? 'refused: ' + String(answer.error ?? answer.message ?? JSON.stringify(answer)).slice(0, 120) : 'ok'),
    (error) => 'refused: ' + String(error?.message ?? error).slice(0, 120)
);

/** A million-row WITHOUT ROWID table t, a rowid table r, the writer's table o and a table u with an UPDATE trigger. */
function seedTemplate(dbPath, journal) {
    for (const suffix of ['', '-journal', '-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
    const db = new DatabaseSync(dbPath);
    db.exec(`PRAGMA journal_mode = ${journal};
        CREATE TABLE t (k TEXT PRIMARY KEY, v TEXT, n TEXT NOT NULL DEFAULT '', m TEXT NOT NULL ON CONFLICT ROLLBACK DEFAULT '') WITHOUT ROWID;
        CREATE TABLE r (id INTEGER PRIMARY KEY, v TEXT, n TEXT NOT NULL DEFAULT '');
        CREATE TABLE o (x);
        CREATE TABLE u (id INTEGER PRIMARY KEY, w TEXT);
        INSERT INTO u (id, w) VALUES (1, 'a');
        CREATE TRIGGER u_w BEFORE UPDATE OF w ON u BEGIN SELECT 1; END;
        WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ${ROWS})
            INSERT INTO t (k, v) SELECT printf('k%08d', i), 'v' || i FROM c;
        WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 1000)
            INSERT INTO r (id, v) SELECT i, 'v' || i FROM c;`);
    db.close();
}

/** A copy of the template for one arm, with none of the template's logs. */
function copyOf(template, dbPath) {
    for (const suffix of ['', '-journal', '-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
    fs.copyFileSync(template, dbPath);
}

function removeArm(dbPath) {
    for (const suffix of ['', '-journal', '-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
}

// The other program: one INSERT a WRITER_INTERVAL_MS, each its own
// transaction, waiting a few intervals for the lock (a session holds it until
// its Save) and trying again at the next tick, so it stops when asked: at the
// end of its stdin, which every platform delivers (a SIGTERM handler does not
// run on Windows).
const WRITER = "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]);"
    + " db.exec('PRAGMA busy_timeout = ' + 4 * Number(process.argv[2])); let ok = 0, fail = 0, i = 0;"
    + " const t = setInterval(() => { try { db.exec('INSERT INTO o (x) VALUES (' + (i++) + ')'); ok++; } catch { fail++; } }, Number(process.argv[2]));"
    + " process.stdin.resume(); process.stdin.on('end', () => { clearInterval(t); process.stdout.write(JSON.stringify({ ok, fail })); db.close(); process.exit(0); });";

async function startWriter(dbPath) {
    const child = spawn(process.execPath, ['--no-warnings', '-e', WRITER, dbPath, String(WRITER_INTERVAL_MS)], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    // Several commits in before the arm's first change.
    await sleep(WRITER_INTERVAL_MS * 8);
    return {
        async stop() {
            if (child.exitCode === null) child.stdin.end();
            await exited;
            try {
                return JSON.parse(out);
            } catch {
                return { ok: 0, fail: 0, unreadable: out.slice(0, 200) };
            }
        }
    };
}

/**
 * One host over one sidecar of `binary`, on `dbPath`, for `body`, which also
 * gets `hooks`: `hooks.afterAnswer(envelope)` runs when the sidecar has answered
 * a page envelope and before the page sees the answer.
 */
async function withHost(binary, dbPath, body) {
    const { bridge, sidecars } = makeLaneBridge(binary, { maxUndoMemory: 64 * 1024 * 1024 });
    const hooks = { afterAnswer: null };
    const rpc = bridge.nativeRpc;
    bridge.nativeRpc = async (dbId, json) => {
        const answer = await rpc(dbId, json);
        hooks.afterAnswer?.(typeof json === 'string' ? JSON.parse(json) : json);
        return answer;
    };
    const host = createDesktopHost({ bridge, createWorker: scratchWorker });
    try {
        await host.start();
        host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
        await host.openFromShellPath(dbPath);
        return await body(host, hooks);
    } finally {
        for (const [dbId, sidecar] of [...sidecars]) {
            sidecars.delete(dbId);
            await sidecar.close();
        }
    }
}

const editKey = (host, i, value) => host.invoke('updateCellBatch', ['t', [{ rowId: keyOf(i), column: 'v', value }], 'Edit 1 cell', EDIT_LIMIT]);
const editRow = (host, i, value) => host.invoke('updateCellBatch', ['r', [{ rowId: i, column: 'v', value }], 'Edit 1 cell', EDIT_LIMIT]);

/**
 * What another connection reads in the file. It waits for the lock as any
 * reader would: an arm reads the file while its writer still commits every
 * WRITER_INTERVAL_MS, and under a rollback journal a read with no wait that
 * lands inside one of those commits (its PENDING or EXCLUSIVE lock) is refused
 * as "database is locked", which replaced the arm's whole outcome (5 runs of 8
 * on Linux). A WAL reader never waits.
 */
function fileValues(dbPath, sql) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
        db.exec(`PRAGMA busy_timeout = ${FILE_READ_WAIT_MS}`);
        return db.prepare(sql).all().map((row) => Object.values(row)[0]);
    } finally {
        db.close();
    }
}

/**
 * How long the first edit takes on a fresh connection with nothing writing:
 * the key-order read and the write. The arms below are conclusive only when
 * that read spans several of the writer's commits.
 */
async function calibrate(binary, template, dbPath) {
    copyOf(template, dbPath);
    try {
        return await withHost(binary, dbPath, async (host) => {
            const t0 = performance.now();
            await editKey(host, 1, 'calibrate');
            const ms = performance.now() - t0;
            await host.saveToDisk();
            return ms;
        });
    } finally {
        removeArm(dbPath);
    }
}

/** How many times a WAL writer arm tries a round again after its edit is refused for the lock. */
const ROUND_RETRIES = 2;

/**
 * One round of a WAL writer arm, tried again as a user would when its edit is
 * refused for the lock. `attempt()` makes the edit and its Save (or COMMIT) and
 * answers [edit, save] in outcomeOf's words; `unchanged()` reads the file.
 *
 * An edit whose BEGIN IMMEDIATE meets the writer mid-commit begins DEFERRED,
 * as 0.4.1's BEGIN did, and SQLite refuses its write with SQLITE_BUSY when the
 * writer commits between what it read and that write: 0.4.1 refuses the same
 * rounds as often (8 of 135 edits in WAL on Linux, both versions). The session
 * keeps that read's snapshot, so every later write in it is refused too until
 * the Save ends it; the user's retry that lands is the one after the Save.
 *
 * So a round is tried again, at most ROUND_RETRIES times, only after an edit
 * refused for the lock whose Save succeeded and left the row as it was before
 * the edit. Anything else ends the round as it is: an edit refused for another
 * reason, a failed Save, a refused edit that changed the row, the last attempt.
 *
 * The retry waits half a writer interval longer than the rounds do. At the
 * rounds' own spacing it met the writer's commit again: with a writer holding
 * each commit 6 ms (macOS, 30 runs), 10 of 23 first retries were refused and
 * one round was refused on all three attempts; half an interval later, 0 of 26.
 */
async function landRound(attempt, unchanged) {
    for (let refused = 0; ; refused++) {
        const [edit, save] = await attempt();
        if (edit === 'ok' || !BUSY.test(edit) || save !== 'ok' || refused === ROUND_RETRIES) return { round: edit + '/' + save, refused };
        if (!unchanged()) return { round: 'a refused edit changed the row/' + save, refused };
        await sleep(WRITER_INTERVAL_MS * 4 + WRITER_INTERVAL_MS / 2);
    }
}

/** The arms through the real host, the page's own BEGIN opening each session: each [name, journal, body(host, dbPath, writer)]. */
const HOST_ARMS = [
    // Each round's edit opens a session after the writer's commits, so each
    // reads the key order again; each Save lets the writer in again. In WAL a
    // round refused for the lock is tried again (landRound); the retries are
    // reported, not compared.
    ...['WAL', 'DELETE'].map((journal) => ['edits-by-key-under-a-writer-' + journal.toLowerCase(), journal, async (host, dbPath) => {
        const rounds = [];
        const retries = [];
        for (let i = 0; i < 3; i++) {
            if (journal === 'WAL') {
                const key = 'k' + String(100 + i).padStart(8, '0');
                const { round, refused } = await landRound(
                    async () => [await outcomeOf(editKey(host, 100 + i, 'w' + i)), await outcomeOf(host.saveToDisk())],
                    () => fileValues(dbPath, `SELECT v FROM t WHERE k = '${key}'`)[0] === 'v' + (100 + i)
                );
                rounds.push(round);
                retries.push(refused);
                await sleep(WRITER_INTERVAL_MS * 4);
                continue;
            }
            const edit = await outcomeOf(editKey(host, 100 + i, 'w' + i));
            const save = await outcomeOf(host.saveToDisk());
            rounds.push(edit + '/' + save);
            await sleep(WRITER_INTERVAL_MS * 4);
        }
        const file = fileValues(dbPath, "SELECT v FROM t WHERE k IN ('k00000100', 'k00000101', 'k00000102') ORDER BY k");
        return journal === 'WAL' ? { rounds, file, retries } : { rounds, file };
    }, { rounds: ['ok/ok', 'ok/ok', 'ok/ok'], file: ['w0', 'w1', 'w2'] }]),

    // A deferred session kept the snapshot of its failed edit: every later
    // edit failed until a Save, after the writer had stopped too.
    ['edits-after-the-writer-stops-wal', 'WAL', async (host, dbPath, writer) => {
        const running = await outcomeOf(editKey(host, 200, 'a'));
        const stopped = await writer.stop();
        await sleep(200);
        const after = [await outcomeOf(editKey(host, 201, 'b')), await outcomeOf(editKey(host, 202, 'c'))];
        const save = await outcomeOf(host.saveToDisk());
        return { running, after, save, stopped: stopped.ok >= MIN_WRITER_COMMITS, file: fileValues(dbPath, "SELECT v FROM t WHERE k IN ('k00000200', 'k00000201', 'k00000202') ORDER BY k") };
    }, { running: 'ok', after: ['ok', 'ok'], save: 'ok', stopped: true, file: ['a', 'b', 'c'] }],

    // The control: a rowid table's edit reads no key order, and passes either
    // way. A round refused for the lock is tried again (landRound).
    ['rowid-edits-under-a-writer-wal', 'WAL', async (host, dbPath) => {
        const rounds = [];
        const retries = [];
        for (let i = 0; i < 3; i++) {
            const { round, refused } = await landRound(
                async () => [await outcomeOf(editRow(host, 10 + i, 'r' + i)), await outcomeOf(host.saveToDisk())],
                () => fileValues(dbPath, `SELECT v FROM r WHERE id = ${10 + i}`)[0] === 'v' + (10 + i)
            );
            rounds.push(round);
            retries.push(refused);
            await sleep(WRITER_INTERVAL_MS * 4);
        }
        return { rounds, file: fileValues(dbPath, 'SELECT v FROM r WHERE id IN (10, 11, 12) ORDER BY id'), retries };
    }, { rounds: ['ok/ok', 'ok/ok', 'ok/ok'], file: ['r0', 'r1', 'r2'] }]
];

/** When another program tries to write, ms into a change: inside the key-order read (MIN_SCAN_INTERVALS x WRITER_INTERVAL_MS at least). */
const DURING_SCAN_MS = 50;

/** Another program's write lock on the file (BEGIN IMMEDIATE, or EXCLUSIVE), until release(). */
function holdTheLock(dbPath, mode = 'IMMEDIATE') {
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 0');
    db.exec('BEGIN ' + mode);
    return {
        release() {
            if (!db.isOpen) return;
            db.exec('ROLLBACK');
            db.close();
        }
    };
}

/** Whether another program can write the file at once, `ms` from now. */
function outsideWriteAfter(dbPath, ms) {
    return new Promise((resolve) => setTimeout(() => resolve(outsideWriteGoesThrough(dbPath)), ms));
}

/**
 * Arms with no writer, each [name, journal, body(host, dbPath), expected].
 *
 * An edit in a transaction the console began (deferred, adopted by the edit)
 * takes the write lock before its key-order read (worker.js
 * lockBeforeKeyOrderScan), so another program cannot commit during that read
 * and leave the edit's write behind its snapshot.
 */
const QUIET_ARMS = [
    ['an-edit-in-a-console-transaction-holds-the-lock-through-its-key-order-read', 'WAL', async (host, dbPath) => {
        const first = await outcomeOf(editKey(host, 20, 'a'));
        // The console's COMMIT ends the session and drops the kept key order;
        // its BEGIN leaves a deferred transaction the next edit adopts.
        const run = await host.invoke('runConsole', ['COMMIT; BEGIN', {}]);
        const outside = outsideWriteAfter(dbPath, DURING_SCAN_MS);
        const adopted = await outcomeOf(editKey(host, 21, 'b'));
        const outsideDuringRead = await outside;
        const save = await outcomeOf(host.saveToDisk());
        return {
            first, console: run?.error ?? 'ran', adopted, outsideDuringRead, save,
            file: fileValues(dbPath, "SELECT v FROM t WHERE k IN ('k00000020', 'k00000021') ORDER BY k")
        };
    }, { first: 'ok', console: 'ran', adopted: 'ok', outsideDuringRead: false, save: 'ok', file: ['a', 'b'] }],

    // A change's BEGIN IMMEDIATE does not wait for a lock another program
    // holds (native-host.js beginChangeSession): it is refused at once, the
    // session begins DEFERRED, and the change meets the lock itself in the few
    // ms 0.4.1 took, not after the sidecar's wait.
    ...['WAL', 'DELETE'].map((journal) => ['a-change-begin-does-not-wait-for-a-held-lock-' + journal.toLowerCase(), journal, async (host, dbPath) => {
        const holder = holdTheLock(dbPath);
        let held;
        let ms;
        try {
            const t0 = performance.now();
            held = await outcomeOf(editRow(host, 20, 'held'));
            ms = performance.now() - t0;
        } finally {
            holder.release();
        }
        const again = await outcomeOf(editRow(host, 20, 'after'));
        const save = await outcomeOf(host.saveToDisk());
        return {
            held: BUSY.test(held) ? 'refused for the lock' : held, atOnce: ms < SIDECAR_LOCK_WAIT_MS / 2 || Math.round(ms),
            again, save, file: fileValues(dbPath, 'SELECT v FROM r WHERE id = 20')
        };
    }, { held: 'refused for the lock', atOnce: true, again: 'ok', save: 'ok', file: ['after'] }]),

    // Undo, then Save 100 ms later, while another program holds the lock for
    // 500 ms. A BEGIN that waited answered the Save at once and let the undo
    // land after it: pending under a clean title, written by a later Save.
    // As on 0.4.1 the undo is refused and nothing is pending.
    ...['WAL', 'DELETE'].map((journal) => ['an-undo-and-a-save-while-another-program-holds-the-lock-' + journal.toLowerCase(), journal, async (host, dbPath) => {
        const first = await outcomeOf(editRow(host, 21, 'E0'));
        const saved = await outcomeOf(host.saveToDisk());
        const holder = holdTheLock(dbPath);
        const released = sleep(500).then(() => holder.release());
        let undo;
        let save;
        try {
            const undoing = outcomeOf(host.invoke('triggerUndo', []));
            await sleep(100);
            [undo, save] = await Promise.all([undoing, outcomeOf(host.saveToDisk())]);
        } finally {
            await released;
        }
        await sleep(200);
        const unsaved = host.hasUnsavedChanges();
        const saveAgain = await outcomeOf(host.saveToDisk());
        return {
            first, saved, undo: BUSY.test(undo) ? 'refused for the lock' : undo, save, unsaved, saveAgain,
            file: fileValues(dbPath, 'SELECT v FROM r WHERE id = 21')
        };
    }, { first: 'ok', saved: 'ok', undo: 'refused for the lock', save: 'ok', unsaved: false, saveAgain: 'ok', file: ['E0'] }]),

    // Two edits of one cell issued in the same tick, under a lock another
    // program lets go as the first session BEGIN's answer comes back: the later
    // value is the one saved, as on 0.4.1. A page that followed a refused BEGIN
    // IMMEDIATE with a BEGIN DEFERRED of its own let the second edit's BEGIN
    // open the session between the two, and the earlier value win.
    ...['WAL', 'DELETE'].map((journal) => ['two-same-tick-edits-of-one-cell-keep-their-order-' + journal.toLowerCase(), journal, async (host, dbPath, hooks) => {
        const holder = holdTheLock(dbPath);
        hooks.afterAnswer = (envelope) => {
            const content = envelope?.content;
            if (content?.targetMethod !== 'runQuery' || !/^BEGIN( IMMEDIATE)?$/.test(String(content.payload?.[0]))) return;
            hooks.afterAnswer = null;
            holder.release();
        };
        let edits;
        try {
            edits = await Promise.all([outcomeOf(editRow(host, 40, 'early')), outcomeOf(editRow(host, 40, 'late'))]);
        } finally {
            hooks.afterAnswer = null;
            holder.release();
        }
        const save = await outcomeOf(host.saveToDisk());
        return { edits, save, file: fileValues(dbPath, 'SELECT v FROM r WHERE id = 40') };
    }, { edits: ['ok', 'ok'], save: 'ok', file: ['late'] }])
];

const editCell = (host, i, column, value) => host.invoke('updateCellBatch', ['t', [{ rowId: keyOf(i), column, value }], 'Edit 1 cell', EDIT_LIMIT]);

/** An edit of table by key and how long it took. */
async function timedEdit(host, table, i, value) {
    const t0 = performance.now();
    const outcome = await outcomeOf(host.invoke('updateCellBatch', [table, [{ rowId: keyOf(i), column: 'v', value }], 'Edit 1 cell', EDIT_LIMIT]));
    return { outcome, ms: performance.now() - t0 };
}

/**
 * The key order read before a refused edit, kept or read again by the next
 * edit (no writer). Kept is under a quarter of the calibrated first edit,
 * read again over half.
 *
 * A refusal at statement level (worker.js STATEMENT_LEVEL_CODES) in a session
 * that holds work keeps it: the write's reply savepoint rolls back, which
 * leaves the connection where the write found it. So does the same refusal
 * right after a Save, in the session the page's BEGIN IMMEDIATE opened for it
 * (a runQuery the key order is kept across, worker.js keepsKeyOrder). Read
 * again: a refusal with no SQLite code (the worker's own: u has an UPDATE
 * trigger), a table whose key order was first read inside the refused message
 * (t2), and another program's commit before the refusal (data_version moved).
 */
const KEY_ORDER_ARMS = [
    { name: 'a-not-null-refusal-in-a-session-keeps-the-key-order', fail: (host) => editCell(host, 31, 'n', null), refusal: /^refused: NOT NULL constraint failed: t\.n/, kept: [true] },
    { name: 'a-no-such-column-refusal-in-a-session-keeps-the-key-order', fail: (host) => editCell(host, 31, 'nope', 'x'), refusal: /^refused: no such column: nope/, kept: [true] },
    // A schema ON CONFLICT ROLLBACK clause: the edit's own OR ABORT applies
    // instead, so it ends only the statement, and is kept as any other.
    { name: 'a-rollback-conflict-clause-refusal-keeps-the-key-order', fail: (host) => editCell(host, 31, 'm', null), refusal: /^refused: NOT NULL constraint failed: t\.m/, kept: [true] },
    { name: 'a-refusal-with-no-sqlite-code-reads-the-key-order-again', fail: (host) => host.invoke('updateCellBatch', ['u', [{ rowId: 1, column: 'w', value: 'b' }], 'Edit 1 cell', EDIT_LIMIT]), refusal: /^refused: Cannot update u while an applicable UPDATE trigger/, kept: [false] },
    { name: 'a-not-null-refusal-after-a-save-keeps-the-key-order', afterSave: true, fail: (host) => editCell(host, 31, 'n', null), refusal: /^refused: NOT NULL constraint failed: t\.n/, kept: [true] },
    { name: 'a-not-null-refusal-after-a-save-keeps-the-key-order-delete', journal: 'DELETE', afterSave: true, fail: (host) => editCell(host, 31, 'n', null), refusal: /^refused: NOT NULL constraint failed: t\.n/, kept: [true] },
    {
        name: 'another-programs-commit-before-a-refusal-after-a-save-reads-the-key-order-again',
        afterSave: true,
        before: (host, dbPath) => outsideWriteGoesThrough(dbPath),
        fail: (host) => editCell(host, 31, 'n', null),
        refusal: /^refused: NOT NULL constraint failed: t\.n/,
        steps: { before: true },
        kept: [false]
    },
    {
        name: 'a-refusal-keeps-only-the-key-order-read-before-it',
        setup: (dbPath) => {
            const db = new DatabaseSync(dbPath);
            try {
                db.exec(`CREATE TABLE t2 (k TEXT PRIMARY KEY, v TEXT, n TEXT NOT NULL DEFAULT '') WITHOUT ROWID;
                    WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ${ROWS})
                        INSERT INTO t2 (k, v) SELECT printf('k%08d', i), 'v' || i FROM c;`);
            } finally {
                db.close();
            }
        },
        fail: (host) => host.invoke('updateCellBatch', ['t2', [{ rowId: keyOf(31), column: 'n', value: null }], 'Edit 1 cell', EDIT_LIMIT]),
        refusal: /^refused: NOT NULL constraint failed: t2\.n/,
        also: (host) => timedEdit(host, 't2', 33, 'c'),
        kept: [true, false]
    }
];

/**
 * Reads between two edits keep the key order the first edit read (kept is
 * under a quarter of the calibrated first edit, read again over half): a read
 * query (the query workspace's executeReadQuery, whose own query_only hold
 * once made the shim's column probe fail and move its schemaGeneration), and a
 * cell read session with no transaction open (its SAVEPOINT begins one and its
 * close ends it, which once counted as a transaction gone other than by the
 * host's COMMIT). The control: a console write between them reads it again.
 * Each read answers 'ok' or what refused it.
 */
const KEY_ORDER_READ_ARMS = [
    { name: 'a-read-query-between-edits-keeps-the-key-order', read: async (send) => answerOf(await send('executeReadQuery', ['SELECT * FROM t LIMIT 3', '[]'])), kept: true },
    {
        name: 'a-cell-read-session-after-a-save-keeps-the-key-order',
        afterSave: true,
        read: async (send) => {
            const opened = await send('openCellReadSession', [{ table: 't', rowId: keyOf(5), column: 'v' }]);
            if (!opened.success) return answerOf(opened);
            const chunk = await send('readCellChunk', [opened.data.sessionId, 0, 64]);
            const closed = await send('closeCellReadSession', [opened.data.sessionId]);
            return chunk.success ? answerOf(closed) : answerOf(chunk);
        },
        kept: true
    },
    { name: 'a-console-write-between-edits-reads-the-key-order-again', read: async (send) => answerOf(await send('runConsole', ['INSERT INTO o (x) VALUES (1)', { nativeSession: { begin: false } }])), kept: false }
];

/** 'ok', or the refusal a frame's answer carries. */
const answerOf = (reply) => (reply.success ? 'ok' : 'refused: ' + String(reply.errorMessage).slice(0, 120));

/** Frames as the page sends them, on a raw sidecar. */
function frames(session) {
    let sequence = 0;
    return async (method, payload, { inSession = false } = {}) => {
        const messageId = 'session-lock-' + (++sequence);
        const [reply] = await session.sendTogether([{
            channel: 'rpc',
            content: { kind: 'invoke', messageId, targetMethod: method, payload, ...(inSession ? { inSession: true } : {}) }
        }], 60000);
        return reply.content;
    };
}

/** Whether another program can write the file at once (no wait for a lock). */
function outsideWriteGoesThrough(dbPath) {
    const db = new DatabaseSync(dbPath);
    try {
        db.exec('PRAGMA busy_timeout = 0');
        db.exec('INSERT INTO o (x) VALUES (-1)');
        return true;
    } catch (error) {
        return BUSY.test(String(error?.message)) ? false : 'error: ' + String(error?.message).slice(0, 80);
    } finally {
        db.close();
    }
}

/** Whether another program can take the write lock at once (BEGIN IMMEDIATE, no wait): false while this one holds it. */
function outsideCanTakeTheLock(dbPath) {
    const db = new DatabaseSync(dbPath);
    try {
        db.exec('PRAGMA busy_timeout = 0');
        db.exec('BEGIN IMMEDIATE');
        db.exec('ROLLBACK');
        return true;
    } catch (error) {
        return BUSY.test(String(error?.message)) ? false : 'error: ' + String(error?.message).slice(0, 80);
    } finally {
        db.close();
    }
}

const goodEdit = (value) => cellEditArgs('t', [{ rowId: keyOf(8), column: 'v', value }]);

/**
 * The change frame's own BEGIN (a change the page sent inSession with no
 * session open, as after a Save queued ahead of it), and a read by key in a
 * transaction: each [name, journal, body(send, dbPath, writer), expected].
 */
const FRAME_ARMS = [
    // A round refused for the lock is tried again (landRound).
    ['frame-begin-edits-under-a-writer-wal', 'WAL', async (send, dbPath) => {
        const rounds = [];
        const retries = [];
        const value = () => fileValues(dbPath, "SELECT v FROM t WHERE k = 'k00000008'")[0];
        for (let i = 0; i < 3; i++) {
            const before = value();
            const { round, refused } = await landRound(async () => {
                const edit = await send('updateCellBatch', goodEdit('f' + i), { inSession: true });
                const commit = await send('runQuery', ['COMMIT']);
                return [edit.success ? 'ok' : 'refused: ' + String(edit.errorMessage).slice(0, 80), commit.success ? 'ok' : 'refused'];
            }, () => value() === before);
            rounds.push(round);
            retries.push(refused);
            await sleep(WRITER_INTERVAL_MS * 4);
        }
        return { rounds, file: [value()], retries };
    }, { rounds: ['ok/ok', 'ok/ok', 'ok/ok'], file: ['f2'] }, { writer: true, scan: true }],

    // A read by key reads the key order too (a cell read session), and takes
    // no lock for it, in a transaction or not; the control: a write by key in
    // the same transaction does.
    ...['WAL', 'DELETE'].map((journal) => ['a-read-by-key-in-a-transaction-takes-no-lock-' + journal.toLowerCase(), journal, async (send, dbPath) => {
        await send('runQuery', ['BEGIN']);
        const opened = await send('openCellReadSession', [{ table: 't', rowId: keyOf(5), column: 'v' }]);
        const duringRead = outsideCanTakeTheLock(dbPath);
        const closed = await send('closeCellReadSession', [opened.data?.sessionId]);
        const edit = await send('updateCellBatch', goodEdit('w'), { inSession: true });
        const afterWrite = outsideCanTakeTheLock(dbPath);
        await send('runQuery', ['ROLLBACK']);
        return { opened: opened.success, duringRead, closed: closed.success, edit: edit.success, afterWrite };
    }, { opened: true, duringRead: true, closed: true, edit: true, afterWrite: false }]),

    // The change frame's own BEGIN IMMEDIATE (a change sent inSession with no
    // session open) does not wait for a lock another program holds either
    // (native-host.js beginChangeSession): refused at once, it begins DEFERRED
    // and the change meets the lock itself, at once, as on 0.4.1.
    ...['WAL', 'DELETE'].map((journal) => ['a-change-frame-begin-does-not-wait-for-a-held-lock-' + journal.toLowerCase(), journal, async (send, dbPath) => {
        const holder = holdTheLock(dbPath);
        let held;
        let ms;
        try {
            const t0 = performance.now();
            held = await send('updateCellBatch', cellEditArgs('r', [{ rowId: 30, column: 'v', value: 'held' }]), { inSession: true });
            ms = performance.now() - t0;
        } finally {
            holder.release();
        }
        const again = await send('updateCellBatch', cellEditArgs('r', [{ rowId: 30, column: 'v', value: 'after' }]), { inSession: true });
        const commit = await send('runQuery', ['COMMIT']);
        return {
            held: held.success ? 'ok' : BUSY.test(String(held.errorMessage)) ? 'refused for the lock' : String(held.errorMessage).slice(0, 80),
            atOnce: ms < SIDECAR_LOCK_WAIT_MS / 2 || Math.round(ms),
            again: again.success ? 'ok' : String(again.errorMessage).slice(0, 80),
            commit: commit.success ? 'ok' : 'refused',
            file: fileValues(dbPath, 'SELECT v FROM r WHERE id = 30')
        };
    }, { held: 'refused for the lock', atOnce: true, again: 'ok', commit: 'ok', file: ['after'] }]),

    // After that refusal the change keeps the request's one lock wait, as
    // 0.4.1's change had it after its deferred BEGIN: under a rollback journal
    // another program's EXCLUSIVE lock, let go 150 ms in, refuses the BEGIN
    // IMMEDIATE at once, and the change's own first read waits it out.
    ['a-change-frame-begin-gives-the-lock-wait-back-to-the-change-delete', 'DELETE', async (send, dbPath) => {
        const holder = holdTheLock(dbPath, 'EXCLUSIVE');
        const released = sleep(150).then(() => holder.release());
        const t0 = performance.now();
        const edit = await send('updateCellBatch', cellEditArgs('r', [{ rowId: 31, column: 'v', value: 'waited' }]), { inSession: true });
        const ms = performance.now() - t0;
        await released;
        const commit = await send('runQuery', ['COMMIT']);
        return {
            edit: edit.success ? 'ok' : String(edit.errorMessage).slice(0, 80),
            waited: ms >= 100 || Math.round(ms),
            commit: commit.success ? 'ok' : 'refused',
            file: fileValues(dbPath, 'SELECT v FROM r WHERE id = 31')
        };
    }, { edit: 'ok', waited: true, commit: 'ok', file: ['waited'] }],

    // The page's change BEGIN (a runQuery of BEGIN IMMEDIATE) is answered in
    // its one frame (native-host.js answerChangeSessionBegin): under another
    // program's lock it begins DEFERRED there and answers ok, at once; asked
    // again in that transaction it answers 0.4.1's nesting refusal, not the
    // lock refusal a nested BEGIN IMMEDIATE meets (SQLite asks for the lock
    // first), so the page adopts the session and sends no second BEGIN.
    ...['WAL', 'DELETE'].map((journal) => ['the-page-change-begin-is-answered-in-one-frame-under-a-held-lock-' + journal.toLowerCase(), journal, async (send, dbPath) => {
        const holder = holdTheLock(dbPath);
        let first;
        let ms;
        let nested;
        try {
            const t0 = performance.now();
            first = await send('runQuery', ['BEGIN IMMEDIATE']);
            ms = performance.now() - t0;
            nested = await send('runQuery', ['BEGIN IMMEDIATE']);
        } finally {
            holder.release();
        }
        const edit = await send('updateCellBatch', cellEditArgs('r', [{ rowId: 41, column: 'v', value: 'one-frame' }]), { inSession: true });
        const commit = await send('runQuery', ['COMMIT']);
        return {
            first: first.success ? 'ok' : String(first.errorMessage).slice(0, 80),
            atOnce: ms < SIDECAR_LOCK_WAIT_MS / 2 || Math.round(ms),
            nested: nested.success ? 'ok' : /within a transaction/.test(String(nested.errorMessage)) ? 'refused as nested' : String(nested.errorMessage).slice(0, 80),
            edit: edit.success ? 'ok' : String(edit.errorMessage).slice(0, 80),
            commit: commit.success ? 'ok' : 'refused',
            file: fileValues(dbPath, 'SELECT v FROM r WHERE id = 41')
        };
    }, { first: 'ok', atOnce: true, nested: 'refused as nested', edit: 'ok', commit: 'ok', file: ['one-frame'] }])
];

/**
 * @param {string} binary
 * @param {string} scratch
 * @param {(ok: boolean, label: string, detail?: string) => void} note
 * @returns {Promise<number>} checks run
 */
export async function runSessionLockCase(binary, scratch, note) {
    let checks = 0;
    const directory = path.join(scratch, 'session-lock');
    fs.mkdirSync(directory, { recursive: true });
    const templates = { WAL: path.join(directory, 'template-wal.sqlite'), DELETE: path.join(directory, 'template-delete.sqlite') };
    seedTemplate(templates.WAL, 'WAL');
    seedTemplate(templates.DELETE, 'DELETE');
    const armPath = path.join(directory, 'arm.sqlite');
    try {
        const scanMs = await calibrate(binary, templates.WAL, armPath);
        const conclusive = scanMs >= MIN_SCAN_INTERVALS * WRITER_INTERVAL_MS;
        note(conclusive, 'sidecar/session-lock/the-key-order-read-spans-the-writer',
            `first edit ${scanMs.toFixed(0)} ms against ${MIN_SCAN_INTERVALS} x ${WRITER_INTERVAL_MS} ms`);
        checks++;

        for (const [name, journal, body, expected] of HOST_ARMS) {
            copyOf(templates[journal], armPath);
            const writer = await startWriter(armPath);
            let outcome;
            let commits = { ok: 0 };
            try {
                outcome = await withHost(binary, armPath, (host) => body(host, armPath, writer));
            } catch (error) {
                outcome = { error: String(error?.message ?? error).slice(0, 300) };
            } finally {
                commits = await writer.stop();
                removeArm(armPath);
            }
            const ran = commits.ok >= MIN_WRITER_COMMITS;
            // A WAL writer arm's retries are reported, not compared (landRound).
            const { retries, ...compared } = outcome ?? {};
            const ok = ran && JSON.stringify(compared) === JSON.stringify(expected);
            note(ok, 'sidecar/session-lock/' + name, (ran ? '' : 'INCONCLUSIVE: the writer committed ' + commits.ok + ' times; ') + JSON.stringify({ outcome, commits }));
            checks++;
        }

        for (const [name, journal, body, expected] of QUIET_ARMS) {
            copyOf(templates[journal], armPath);
            let outcome;
            try {
                outcome = await withHost(binary, armPath, (host, hooks) => body(host, armPath, hooks));
            } catch (error) {
                outcome = { error: String(error?.message ?? error).slice(0, 300) };
            } finally {
                removeArm(armPath);
            }
            note(JSON.stringify(outcome) === JSON.stringify(expected), 'sidecar/session-lock/' + name, JSON.stringify(outcome));
            checks++;
        }

        for (const { name, journal = 'WAL', setup, afterSave, before, fail, refusal, between, steps: expectedSteps, also, kept } of KEY_ORDER_ARMS) {
            copyOf(templates[journal], armPath);
            setup?.(armPath);
            const keptFor = (ms) => (ms < scanMs / 4 ? true : ms > scanMs / 2 ? false : 'between');
            let outcome;
            try {
                outcome = await withHost(binary, armPath, async (host) => {
                    const first = await outcomeOf(editKey(host, 30, 'a'));
                    if (afterSave) await host.saveToDisk();
                    const steps = {};
                    if (before) steps.before = await before(host, armPath);
                    const failed = await outcomeOf(fail(host));
                    if (between) steps.between = await between(host, armPath);
                    const next = [await timedEdit(host, 't', 32, 'b')];
                    if (also) next.push(await also(host));
                    const save = await outcomeOf(host.saveToDisk());
                    return {
                        first, ...steps, refused: refusal.test(failed) || failed, next: next.map((n) => n.outcome), save,
                        kept: next.map((n) => keptFor(n.ms)),
                        file: fileValues(armPath, "SELECT v FROM t WHERE k IN ('k00000030', 'k00000032') ORDER BY k"),
                        nextMs: next.map((n) => Math.round(n.ms))
                    };
                });
            } catch (error) {
                outcome = { error: String(error?.message ?? error).slice(0, 300) };
            } finally {
                removeArm(armPath);
            }
            const expected = {
                first: 'ok', ...expectedSteps, refused: true, next: kept.map(() => 'ok'), save: 'ok', kept, file: ['a', 'b']
            };
            const { nextMs, ...checked } = outcome;
            note(JSON.stringify(checked) === JSON.stringify(expected), 'sidecar/session-lock/' + name,
                JSON.stringify(outcome) + ` against a first edit of ${scanMs.toFixed(0)} ms`);
            checks++;
        }

        for (const { name, afterSave, read, kept } of KEY_ORDER_READ_ARMS) {
            copyOf(templates.WAL, armPath);
            const session = startSidecar(binary, armPath, 'rw');
            const send = frames(session);
            let outcome;
            try {
                const init = await send('initializeDatabase', [path.basename(armPath), { path: armPath, readOnlyMode: false, queryTimeout: 60000 }]);
                if (!init.success) throw new Error('initializeDatabase: ' + init.errorMessage);
                const first = answerOf(await send('updateCellBatch', cellEditArgs('t', [{ rowId: keyOf(30), column: 'v', value: 'a' }]), { inSession: true }));
                if (afterSave) await send('runQuery', ['COMMIT']);
                const between = await read(send);
                const t0 = performance.now();
                const next = answerOf(await send('updateCellBatch', cellEditArgs('t', [{ rowId: keyOf(32), column: 'v', value: 'b' }]), { inSession: true }));
                const ms = performance.now() - t0;
                const save = answerOf(await send('runQuery', ['COMMIT']));
                outcome = {
                    first, between, next, save,
                    kept: ms < scanMs / 4 ? true : ms > scanMs / 2 ? false : 'between',
                    file: fileValues(armPath, "SELECT v FROM t WHERE k IN ('k00000030', 'k00000032') ORDER BY k"),
                    nextMs: Math.round(ms)
                };
            } catch (error) {
                outcome = { error: String(error?.message ?? error).slice(0, 300) };
            } finally {
                session.endStdin();
                await session.untilExit();
                removeArm(armPath);
            }
            const expected = { first: 'ok', between: 'ok', next: 'ok', save: 'ok', kept, file: ['a', 'b'] };
            const { nextMs, ...checked } = outcome;
            note(JSON.stringify(checked) === JSON.stringify(expected), 'sidecar/session-lock/' + name,
                JSON.stringify(outcome) + ` against a first edit of ${scanMs.toFixed(0)} ms`);
            checks++;
        }

        for (const [name, journal, body, expected, options] of FRAME_ARMS) {
            copyOf(templates[journal], armPath);
            const writer = options?.writer ? await startWriter(armPath) : null;
            const session = startSidecar(binary, armPath, 'rw');
            const send = frames(session);
            let outcome;
            let commits = null;
            try {
                const init = await send('initializeDatabase', [path.basename(armPath), { path: armPath, readOnlyMode: false, queryTimeout: 60000 }]);
                if (!init.success) throw new Error('initializeDatabase: ' + init.errorMessage);
                outcome = await body(send, armPath, writer);
            } catch (error) {
                outcome = { error: String(error?.message ?? error).slice(0, 300) };
            } finally {
                session.endStdin();
                await session.untilExit();
                if (writer) commits = await writer.stop();
                removeArm(armPath);
            }
            const ran = commits === null || commits.ok >= MIN_WRITER_COMMITS;
            // A WAL writer arm's retries are reported, not compared (landRound).
            const { retries, ...compared } = outcome ?? {};
            const ok = ran && JSON.stringify(compared) === JSON.stringify(expected);
            note(ok, 'sidecar/session-lock/' + name, (ran ? '' : 'INCONCLUSIVE: the writer committed ' + commits?.ok + ' times; ') + JSON.stringify({ outcome, commits }));
            checks++;
        }
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
    return checks;
}
