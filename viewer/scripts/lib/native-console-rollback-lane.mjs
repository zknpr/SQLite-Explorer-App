/**
 * A console run that rolls back the session transaction, through the real
 * desktop-host.js over the committed sidecar bundle in the real binary. The
 * rollback takes back the session's changes and, with them, their engine
 * history (TEMP tables are transactional: worker/engine-history.js). The
 * transaction probe alone cannot see it when the script opens another
 * transaction after it (`ROLLBACK; BEGIN`), nor when only undo and redo ran
 * since the last Save (every entry's history is still there); worker.js
 * markConsoleRun can, and the host takes the history back to the last Save
 * (desktop-host.js reconcileConsoleRollback). Each case then holds undo, redo
 * and Save to what the database and the file say. The unit suite drives the
 * WebAssembly engine through the same host (wasm_worker.test.ts, "console
 * ROLLBACK"). A script that goes on writing after its own COMMIT or ROLLBACK
 * writes in the session again (worker.js runConsole openSessionAgain).
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createDesktopHost } from '../../core/ui/modules/desktop-host.js';
import { makeLaneBridge, scratchWorker } from './native-large-value-lane.mjs';

const SEED = "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1, 'a'), (2, 'b');";
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** An undo or redo's answer, or its refusal as {refused: message}: a case reads every step's outcome. */
const settled = (promise) => promise.then((value) => value, (error) => ({ refused: String(error?.message ?? error).slice(0, 160) }));

const CASES = [
    // The task's case: the rolled-back edit leaves the history, nothing is
    // pending, and the session goes on from the last Save.
    ['rollback-then-begin-after-a-batch-edit', async ({ host, edit, consoleRun, values, disk, refreshed }) => {
        await edit('x', 'y');
        const run = await consoleRun('ROLLBACK; BEGIN');
        const after = { db: await values(), unsaved: host.hasUnsavedChanges(), refreshed: refreshed() };
        const undo = await settled(host.invoke('triggerUndo', []));
        const redo = await settled(host.invoke('triggerRedo', []));
        await host.saveToDisk();
        const savedDisk = disk();
        await edit('z', 'b');
        const undoZ = await settled(host.invoke('triggerUndo', []));
        const redoZ = await settled(host.invoke('triggerRedo', []));
        await host.saveToDisk();
        const outcome = { rolledBack: run.rolledBack, after, undo, redo, savedDisk, undoZ, redoZ, lastDisk: disk(), unsaved: host.hasUnsavedChanges() };
        return [run.rolledBack === true && same(after, { db: 'a,b', unsaved: false, refreshed: true })
            && same(undo, { performed: false, reason: 'empty' }) && same(redo, { performed: false, reason: 'empty' })
            && savedDisk === 'a,b' && same(undoZ, { performed: true }) && same(redoZ, { performed: true })
            && outcome.lastDisk === 'z,b' && outcome.unsaved === false, JSON.stringify(outcome)];
    }],

    // Saved, undone, then rolled back: the rollback took back the undo, so
    // the edit is applied again, in the history as in the database.
    ...['ROLLBACK; BEGIN', 'ROLLBACK'].map((script) => ['an-undo-since-the-save-taken-back-by-' + (script.includes('BEGIN') ? 'rollback-then-begin' : 'rollback'),
        async ({ host, edit, consoleRun, values, disk, refreshed }) => {
            await edit('x', 'y');
            await host.saveToDisk();
            const undone = await settled(host.invoke('triggerUndo', []));
            const run = await consoleRun(script);
            const after = { db: await values(), unsaved: host.hasUnsavedChanges(), refreshed: refreshed() };
            const redo = await settled(host.invoke('triggerRedo', []));
            const undo = await settled(host.invoke('triggerUndo', []));
            const undoneDb = await values();
            await host.saveToDisk();
            const outcome = { undone, rolledBack: run.rolledBack, after, redo, undo, undoneDb, disk: disk(), unsaved: host.hasUnsavedChanges() };
            return [same(undone, { performed: true }) && run.rolledBack === true && same(after, { db: 'x,y', unsaved: false, refreshed: true })
                && same(redo, { performed: false, reason: 'empty' }) && same(undo, { performed: true })
                && undoneDb === 'a,b' && outcome.disk === 'a,b' && outcome.unsaved === false, JSON.stringify(outcome)];
        }]),

    // A console savepoint the rollback may stop at (made while the session
    // transaction is open, so it lasts past its run): where the database
    // stands against the history is not known, so the run is a barrier.
    ['rollback-to-a-console-savepoint-is-a-barrier', async ({ host, edit, consoleRun, values, disk, refreshed }) => {
        await edit('p', 'q');
        const savepoint = await consoleRun('SAVEPOINT s');
        await edit('x', 'y');
        const run = await consoleRun('ROLLBACK TO s');
        const after = { db: await values(), unsaved: host.hasUnsavedChanges(), refreshed: refreshed() };
        const undo = await settled(host.invoke('triggerUndo', []));
        await host.saveToDisk();
        const outcome = { savepoint: savepoint.error ?? null, run: run.error ?? null, rolledBack: run.rolledBack, rolledBackTo: run.rolledBackTo,
            after, undo, disk: disk(), unsaved: host.hasUnsavedChanges() };
        return [outcome.savepoint === null && outcome.run === null && run.rolledBack === true && run.rolledBackTo === 'savepoint'
            && same(after, { db: 'p,q', unsaved: true, refreshed: true })
            && same(undo, { performed: false, reason: 'barrier', barrierDescription: 'runConsole' })
            && outcome.disk === 'p,q' && outcome.unsaved === false, JSON.stringify(outcome)];
    }]
,

    // Under a query_only the console armed, the run's TEMP mark cannot be
    // written, and the worker reads the transaction statement by statement
    // (trackConsoleTransaction), as the WebAssembly worker does
    // (wasm_worker.test.ts): the run's own reads of its counters and of the
    // mark need no column names, so no TEMP view is refused on the way, and a
    // console ROLLBACK is seen. The history goes back to the last Save with
    // the session transaction: nothing is rolled back behind it. (A read of
    // rows still needs the shim's column probe, which query_only refuses, so
    // the database is read once the console has lifted it.)
    ['a-console-rollback-under-query-only-takes-the-history-back-with-it', async ({ host, edit, consoleRun, values, disk, refreshed }) => {
        await edit('x', 'y');
        const arming = await settled(consoleRun('PRAGMA query_only = ON'));
        const run = await settled(consoleRun('ROLLBACK; BEGIN'));
        const after = { unsaved: host.hasUnsavedChanges(), refreshed: refreshed() };
        const undo = await settled(host.invoke('triggerUndo', []));
        const lifted = await settled(consoleRun('PRAGMA query_only = OFF'));
        const outcome = {
            arming: arming.refused ?? arming.error ?? 'ran', run: run.refused ?? run.error ?? 'ran', rolledBack: run.rolledBack, rolledBackTo: run.rolledBackTo,
            after, undo, lifted: lifted.refused ?? lifted.error ?? 'ran', db: await values(), disk: disk()
        };
        return [same(outcome, {
            arming: 'ran', run: 'ran', rolledBack: true, rolledBackTo: 'transaction', after: { unsaved: false, refreshed: true },
            undo: { performed: false, reason: 'empty' }, lifted: 'ran', db: 'a,b', disk: 'a,b'
        }), JSON.stringify(outcome)];
    }],

    // A console COMMIT wrote every pending edit to the file: a Save, so the
    // title is clean and the history goes on from there.
    ['a-console-commit-is-a-save', async ({ host, edit, consoleRun, values, disk }) => {
        await edit('x', 'y');
        const run = await consoleRun('COMMIT');
        const after = { db: await values(), disk: disk(), unsaved: host.hasUnsavedChanges() };
        const undo = await settled(host.invoke('triggerUndo', []));
        const undone = { db: await values(), unsaved: host.hasUnsavedChanges() };
        await host.saveToDisk();
        const outcome = { committed: run.committed, after, undo, undone, disk: disk(), unsaved: host.hasUnsavedChanges() };
        return [run.committed === true && same(after, { db: 'x,y', disk: 'x,y', unsaved: false }) && same(undo, { performed: true })
            && same(undone, { db: 'a,b', unsaved: true }) && outcome.disk === 'a,b' && outcome.unsaved === false, JSON.stringify(outcome)];
    }]
,

    // The second review (5bb55f1). A schema change after a rollback inside
    // the same run: the whole-run schema_version comparison read it as no
    // change, and the title went clean with CREATE TABLE b pending.
    ['review2-a-schema-change-after-a-rollback-in-the-run-stays-unsaved', async ({ host, consoleRun, diskSql }) => {
        await consoleRun('CREATE TABLE a (x)');
        const run = await consoleRun('ROLLBACK; BEGIN; CREATE TABLE b (x)');
        const names = "SELECT group_concat(name) FROM (SELECT name FROM sqlite_schema ORDER BY name)";
        const before = { mutated: run.mutated, unsaved: host.hasUnsavedChanges(), file: diskSql(names) };
        await host.saveToDisk();
        const after = { unsaved: host.hasUnsavedChanges(), file: diskSql(names) };
        return [same(before, { mutated: true, unsaved: true, file: 't' }) && same(after, { unsaved: false, file: 'b,t' }), JSON.stringify({ before, after })];
    }],

    ['review2-a-header-pragma-after-a-rollback-in-the-run-stays-unsaved', async ({ host, consoleRun, diskSql }) => {
        await consoleRun('CREATE TABLE a (x)');
        const run = await consoleRun('ROLLBACK; BEGIN; PRAGMA user_version = 7');
        const before = { mutated: run.mutated, unsaved: host.hasUnsavedChanges(), file: diskSql('PRAGMA user_version') };
        await host.saveToDisk();
        const after = { unsaved: host.hasUnsavedChanges(), file: diskSql('PRAGMA user_version') };
        return [same(before, { mutated: true, unsaved: true, file: 0 }) && same(after, { unsaved: false, file: 7 }), JSON.stringify({ before, after })];
    }],

    // The file equals the database after these, so the title is clean; the
    // barrier stays where a console change cannot be replayed.
    ['review2-an-update-then-commit-is-clean-behind-a-barrier', async ({ host, edit, consoleRun, disk }) => {
        await edit('x', 'y');
        const run = await consoleRun("UPDATE t SET v = 'z' WHERE id = 2; COMMIT");
        const outcome = { committed: run.committed, unsaved: host.hasUnsavedChanges(), file: disk(), undo: await settled(host.invoke('triggerUndo', [])) };
        return [same(outcome, { committed: true, unsaved: false, file: 'x,z', undo: { performed: false, reason: 'barrier', barrierDescription: 'runConsole' } }), JSON.stringify(outcome)];
    }],
    ['review2-an-update-then-rollback-after-a-save-is-clean', async ({ host, edit, consoleRun, values, disk }) => {
        await edit('x', 'y');
        await host.saveToDisk();
        await edit('p', 'q');
        const run = await consoleRun("UPDATE t SET v = 'z' WHERE id = 2; ROLLBACK");
        const outcome = { mutated: run.mutated, unsaved: host.hasUnsavedChanges(), db: await values(), file: disk(), undo: await settled(host.invoke('triggerUndo', [])), undone: await values() };
        return [same(outcome, { mutated: false, unsaved: false, db: 'x,y', file: 'x,y', undo: { performed: true }, undone: 'a,b' }), JSON.stringify(outcome)];
    }],
    // Nobody asked for that rollback: the edits before the run are put back (desktop-host.js putBack).
    ['review2-an-on-conflict-rollback-takes-only-the-run', async ({ host, edit, consoleRun, values, disk }) => {
        await consoleRun('CREATE TABLE u (k UNIQUE ON CONFLICT ROLLBACK)');
        await host.saveToDisk();
        await edit('x', 'y');
        const run = await consoleRun('INSERT INTO u VALUES (1); INSERT INTO u VALUES (1)');
        const outcome = { mutated: run.mutated, rolledBack: run.rolledBack, notice: run.notice, unsaved: host.hasUnsavedChanges(), db: await values(), file: disk() };
        return [same(outcome, { mutated: false, rolledBack: false, notice: 'This run changed nothing. The unsaved changes made before it are still there.',
            unsaved: true, db: 'x,y', file: 'a,b' }), JSON.stringify(outcome)];
    }],
    ['review2-a-rollback-to-an-earlier-savepoint-then-commit-is-clean-behind-a-barrier', async ({ host, edit, consoleRun, values, disk }) => {
        await edit('x', 'b');
        await consoleRun('SAVEPOINT s');
        await edit('x', 'y');
        const run = await consoleRun('ROLLBACK TO s; COMMIT');
        const outcome = { committed: run.committed, rolledBackTo: run.rolledBackTo, unsaved: host.hasUnsavedChanges(), db: await values(), file: disk(),
            undo: await settled(host.invoke('triggerUndo', [])) };
        return [same(outcome, { committed: true, rolledBackTo: 'savepoint', unsaved: false, db: 'x,b', file: 'x,b', undo: { performed: false, reason: 'barrier', barrierDescription: 'runConsole' } }),
            JSON.stringify(outcome)];
    }],
    // The safe direction stays: a write after the COMMIT is unsaved.
    ['review2-a-write-after-a-console-commit-stays-unsaved', async ({ host, edit, consoleRun, values, disk }) => {
        await edit('x', 'y');
        const run = await consoleRun("COMMIT; BEGIN; UPDATE t SET v = 'w' WHERE id = 2");
        const outcome = { committed: run.committed, pendingAtEnd: run.pendingAtEnd, unsaved: host.hasUnsavedChanges(), db: await values(), file: disk() };
        return [same(outcome, { committed: true, pendingAtEnd: true, unsaved: true, db: 'x,w', file: 'x,y' }), JSON.stringify(outcome)];
    }],

    // Older than the branch: an interrupted write inside the session
    // transaction rolls the whole transaction back (sqlite3_interrupt), and
    // the query timeout was the one thing that interrupted console writes,
    // taking the user's unsaved edits with it. A read still stops at it.
    ['review2-a-console-write-outlives-the-query-timeout-keeping-the-edits', async ({ host, edit, consoleRun, values, disk }) => {
        await edit('x', 'y');
        await consoleRun('CREATE TABLE big (i INTEGER)');
        const run = await consoleRun('WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c LIMIT 3000000) INSERT INTO big SELECT i FROM c');
        const db = await values();
        const rows = (await host.invoke('runQuery', ['SELECT count(*) FROM big']))[0].rows[0][0];
        const read = await consoleRun('WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c) SELECT count(*) FROM c');
        const after = await values();
        await host.saveToDisk();
        const outcome = { error: run.error ?? null, notice: run.durationMs > 200 ? /ran past the 200 ms query timeout/.test(String(run.notice)) : 'fast', db, rows,
            readError: /timed out/.test(String(read.error)), after, file: disk() };
        return [same(outcome, { error: null, notice: true, db: 'x,y', rows: 3000000, readError: true, after: 'x,y', file: 'x,y' }), JSON.stringify(outcome)];
    }, { queryTimeout: 200 }],

    // A script that ends the session transaction itself (COMMIT, END, ROLLBACK)
    // and then writes: the write opens the session again and waits for Save,
    // with everything that goes with it. An edit made after it undoes alone.
    ...['ROLLBACK', 'COMMIT', 'END'].map((end) => ['after-its-own-' + end.toLowerCase() + '-a-write-waits-for-save', async (lane) => {
        const { host, edit, consoleRun, disk, now } = lane;
        await edit('x', 'y');
        const saved = end === 'ROLLBACK' ? 'a,b' : 'x,y';
        const pending = saved.split(',')[0] + ',later';
        const run = await consoleRun(end + "; UPDATE t SET v = 'later' WHERE id = 2");
        const after = await now();
        await edit('p', 'q');
        const undo = await settled(host.invoke('triggerUndo', []));
        const undone = await now();
        const barrier = await settled(host.invoke('triggerUndo', []));
        const refused = await now();
        await host.saveToDisk();
        const outcome = { run: [run.error ?? null, run.mutated, run.pendingAtEnd], after, undo, undone, barrier: barrier.reason, refused, last: await now(), file: disk() };
        const waiting = { db: pending, file: saved, unsaved: true, others: 'locked out' };
        return [same(outcome, {
            run: [null, true, true], after: waiting, undo: { performed: true }, undone: waiting, barrier: 'barrier', refused: waiting,
            last: { db: pending, file: pending, unsaved: false, others: 'free' }, file: pending
        }), JSON.stringify(outcome)];
    }]),

    ['after-its-own-end-only-what-the-script-commits-is-on-the-file', async ({ host, edit, consoleRun, now }) => {
        await edit('x', 'y');
        const run = await consoleRun("ROLLBACK; UPDATE t SET v = 'first' WHERE id = 1; COMMIT; UPDATE t SET v = 'second' WHERE id = 2");
        const after = await now();
        await host.saveToDisk();
        const outcome = { error: run.error ?? null, after, saved: await now() };
        return [same(outcome, {
            error: null, after: { db: 'first,second', file: 'first,b', unsaved: true, others: 'locked out' },
            saved: { db: 'first,second', file: 'first,second', unsaved: false, others: 'free' }
        }), JSON.stringify(outcome)];
    }],
    ['after-its-own-commit-a-later-rollback-takes-back-what-came-between', async ({ edit, consoleRun, now }) => {
        await edit('x', 'y');
        const run = await consoleRun("COMMIT; UPDATE t SET v = 'later' WHERE id = 2; ROLLBACK");
        const outcome = { error: run.error ?? null, mutated: run.mutated, after: await now() };
        return [same(outcome, { error: null, mutated: false, after: { db: 'x,y', file: 'x,y', unsaved: false, others: 'free' } }), JSON.stringify(outcome)];
    }],

    // Every kind of statement that writes: not on the file before Save, and on it after.
    ['after-its-own-commit-every-kind-of-write-waits-for-save', async ({ host, consoleRun, diskSql }) => {
        const schema = 'SELECT group_concat(sql) FROM (SELECT sql FROM sqlite_schema ORDER BY name)';
        const rows = "SELECT group_concat(id || v) FROM (SELECT * FROM t ORDER BY id)";
        const wrong = [];
        for (const [sql, read] of [
            ["INSERT INTO t VALUES (3, 'c')", rows], ["INSERT INTO t VALUES (4, 'd') RETURNING id", rows], ["REPLACE INTO t VALUES (3, 'cc')", rows],
            ["WITH n(i) AS (SELECT 4) DELETE FROM t WHERE id IN (SELECT i FROM n)", rows], ["/* why */ update t set v = 'e' where id = 1", rows],
            ['CREATE TABLE k (i, j)', schema], ['ALTER TABLE k ADD COLUMN l', schema], ['CREATE INDEX kj ON k (j)', schema], ['DROP TABLE k', schema],
            ['CREATE VIRTUAL TABLE f USING fts5(w)', schema], ['ANALYZE', 'SELECT count(*) FROM sqlite_schema WHERE name = \'sqlite_stat1\''],
            ['PRAGMA user_version = 7', 'PRAGMA user_version'], ['PRAGMA main.application_id = 9', 'PRAGMA application_id']
        ]) {
            const before = diskSql(read);
            const run = await consoleRun('COMMIT; ' + sql);
            const waiting = [run.error ?? null, diskSql(read) === before, host.hasUnsavedChanges()];
            await host.saveToDisk();
            if (!same([...waiting, diskSql(read) !== before, host.hasUnsavedChanges()], [null, true, true, true, false])) wrong.push([sql, ...waiting, before, diskSql(read)]);
        }
        return [wrong.length === 0, JSON.stringify(wrong)];
    }],

    // What runs in autocommit after a COMMIT or ROLLBACK as it is written: no
    // session is opened for it, and none stays open for a write that changes nothing.
    ['after-its-own-end-the-rest-runs-as-written', async ({ host, edit, consoleRun, now, diskSql }) => {
        const wrong = [];
        for (const [script, file, results] of [
            ['COMMIT; VACUUM', 'x,y', []], ['COMMIT; SELECT 1', 'x,y', [[[1]]]], ['ROLLBACK; SELECT 1', null, [[[1]]]],
            ['COMMIT; PRAGMA journal_mode = TRUNCATE', 'x,y', [[['truncate']]]], ['COMMIT; PRAGMA synchronous = NORMAL', 'x,y', []],
            ['COMMIT; PRAGMA foreign_keys = OFF; PRAGMA foreign_keys', 'x,y', [[[0]]]],
            ["COMMIT; BEGIN; UPDATE t SET v = 'z' WHERE id = 2; COMMIT", 'x,z', []],
            ["COMMIT; SAVEPOINT s; UPDATE t SET v = 'z' WHERE id = 2; RELEASE s", 'x,z', []],
            ["COMMIT; UPDATE t SET v = 'z' WHERE id = 99; VACUUM", 'x,y', []], ["UPDATE t SET v = 'z' WHERE id = 2; COMMIT; DELETE FROM t WHERE id = 99", 'x,z', []],
            ['COMMIT; CREATE TEMP TABLE IF NOT EXISTS mine (i); VACUUM; SELECT count(*) FROM mine', 'x,y', [[[0]]]]
        ]) {
            const stood = diskSql('SELECT group_concat(v) FROM (SELECT v FROM t ORDER BY id)');
            await edit('x', 'y');
            const run = await consoleRun(script);
            const after = await now();
            if (!same([run.error ?? null, run.results.map((result) => result.rows), after], [null, results, { db: file ?? stood, file: file ?? stood, unsaved: false, others: 'free' }])) {
                wrong.push([script, run.error ?? null, run.results.map((result) => result.rows), after]);
            }
            await host.saveToDisk();
        }
        return [wrong.length === 0, JSON.stringify(wrong)];
    }],

    // The last savepoint has its quoted name behind it with no space: the first change stands and waits for Save.
    ['after-its-own-end-a-change-behind-any-savepoint-waits-for-save', async ({ host, edit, consoleRun, now }) => {
        const wrong = [];
        for (const again of ['SAVEPOINT "s"', 'SAVEPOINT"s"', 'SAVEPOINT[s]']) {
            await edit('x', 'y');
            const run = await consoleRun(`COMMIT; BEGIN; SAVEPOINT s; UPDATE t SET v = 'W' WHERE id = 1; ${again}; UPDATE t SET v = 'Z' WHERE id = 2; ROLLBACK TO s`);
            const after = await now();
            await host.saveToDisk();
            const saved = await now();
            if (run.error || after.db !== 'W,y' || after.file !== 'x,y' || after.unsaved !== true || saved.file !== 'W,y') wrong.push([again, run.error ?? null, after, saved]);
        }
        return [wrong.length === 0, JSON.stringify(wrong)];
    }],

    ['after-its-own-commit-an-attach-is-refused-as-before', async ({ host, edit, consoleRun, now }) => {
        const wrong = [];
        for (const sql of ["ATTACH ':memory:' AS other", 'DETACH other']) {
            await edit('x', 'y');
            const alone = await consoleRun(sql);
            const run = await consoleRun('COMMIT; ' + sql);
            const after = await now();
            if (!run.error || run.error.replace('statement 2: ', '') !== alone.error.replace('statement 1: ', '')
                || !same(after, { db: 'x,y', file: 'x,y', unsaved: false, others: 'free' })) wrong.push([sql, alone.error, run.error, after]);
            await edit('a', 'b');
            await host.saveToDisk();
        }
        return [wrong.length === 0, JSON.stringify(wrong)];
    }],
    ['after-its-own-commit-a-write-is-saved-with-the-run-under-auto-commit', async ({ consoleRun, now }) => {
        const run = await consoleRun("COMMIT; UPDATE t SET v = 'later' WHERE id = 2");
        const outcome = [run.error ?? null, await now()];
        return [same(outcome, [null, { db: 'a,later', file: 'a,later', unsaved: false, others: 'free' }]), JSON.stringify(outcome)];
    }, { instantCommit: 'always' }],

    // Behind a write in the same run they meet the open session, as in a run
    // that starts with that write: refused or ignored, and the write is kept.
    ['after-its-own-commit-a-write-holds-back-what-needs-no-transaction', async ({ host, consoleRun, values, now }) => {
        const wrong = [];
        const foreignKeys = async () => (await consoleRun('PRAGMA foreign_keys')).results[0].rows[0][0];
        await consoleRun('COMMIT; PRAGMA foreign_keys = OFF');
        for (const [then, error, results] of [
            ['VACUUM', 'cannot VACUUM from within a transaction', []], ['BEGIN', 'cannot start a transaction within a transaction', []],
            ['PRAGMA synchronous = OFF', 'Safety level may not be changed inside a transaction', []],
            ['PRAGMA journal_mode = WAL', null, [[['delete']]]], ['PRAGMA foreign_keys = ON', null, []]
        ]) {
            for (const [first, at] of [['COMMIT; ', 3], ['', 2]]) {
                const stood = await values();
                const next = stood === 'a,b' ? 'later' : 'b';
                const run = await consoleRun(`${first}UPDATE t SET v = '${next}' WHERE id = 2; ${then}`);
                const waiting = await now();
                await host.saveToDisk();
                const saved = await now();
                if (!same([run.error ?? null, run.results.map((result) => result.rows), waiting, saved, await foreignKeys()], [
                    error === null ? null : `statement ${at}: ${error}`, results, { db: 'a,' + next, file: stood, unsaved: true, others: 'locked out' },
                    { db: 'a,' + next, file: 'a,' + next, unsaved: false, others: 'free' }, 0
                ])) wrong.push([first + then, run.error ?? null, run.results.map((result) => result.rows), waiting, saved]);
            }
        }
        return [wrong.length === 0, JSON.stringify(wrong)];
    }],

    // SQLite ignores it in the session transaction without a word, so the run
    // says so, and what it names works (worker.js ignoredForeignKeysNotice).
    ['an-ignored-foreign-keys-pragma-is-said', async ({ host, edit, consoleRun, now }) => {
        const ignored = (value) => `SQLite ignored PRAGMA foreign_keys = ${value} because a transaction was open. Change Foreign Keys in Configuration instead, while nothing is unsaved.`;
        const discarded = 'SQLite rolled back the open transaction: the unsaved changes to console-rollback-an-ignored-foreign-keys-pragma-is-said.sqlite were discarded, back to the last Save.';
        const enforced = async () => (await host.invoke('getPragmas', [])).foreign_keys;
        const configuration = async (on) => {
            const answer = await settled(host.invoke('setPragma', ['foreign_keys', on]));
            return [answer.refused ?? null, await enforced()];
        };
        const wrong = [];
        for (const [script, notice, after, error] of [
            ['PRAGMA foreign_keys = OFF', ignored('OFF'), 1],
            ['PRAGMA foreign_keys = ON', undefined, 1],
            ['PRAGMA foreign_keys; PRAGMA main.foreign_keys', undefined, 1],
            ["PRAGMA foreign_keys = off; UPDATE t SET v = 'z' WHERE id = 2; PRAGMA foreign_keys = 0", ignored('OFF'), 1],
            ['PRAGMA foreign_keys = OFF; BEGIN', ignored('OFF'), 1, 'statement 2: cannot start a transaction within a transaction'],
            ['PRAGMA foreign_keys = OFF; ROLLBACK; SELECT * FROM nope', `${ignored('OFF')} ${discarded}`, 1, 'statement 3: no such table: nope'],
            ['COMMIT; PRAGMA foreign_keys = OFF', undefined, 0],
            ['COMMIT; BEGIN; PRAGMA foreign_keys = ON; COMMIT', ignored('ON'), 0],
            ["COMMIT; UPDATE t SET v = 'z' WHERE id = 2; PRAGMA foreign_keys = ON", ignored('ON'), 0],
            // One that a later statement of the run made good was still ignored where it stood.
            ['PRAGMA foreign_keys = ON; COMMIT; PRAGMA foreign_keys = ON', ignored('ON'), 1],
            // This engine's own reading of a number.
            ['COMMIT; PRAGMA foreign_keys = 2147483648; BEGIN; PRAGMA foreign_keys = 256; COMMIT', ignored('ON'), 0],
            ['COMMIT; PRAGMA foreign_keys = 256; BEGIN; PRAGMA foreign_keys = 2147483648; COMMIT', ignored('OFF'), 1],
            ['COMMIT; PRAGMA foreign_keys = ON; BEGIN; UPDATE t SET v = v; COMMIT; PRAGMA foreign_keys(true)', undefined, 1]
        ]) {
            await edit('x', 'y');
            const run = await consoleRun(script);
            const outcome = [run.notice, await enforced(), run.error];
            await host.saveToDisk();
            if (!same(outcome, [notice, after, error])) wrong.push([script, ...outcome]);
        }
        // Alone, with nothing unsaved: no transaction is left open for it, and Configuration changes it.
        const alone = await consoleRun('PRAGMA foreign_keys = OFF');
        const left = await now();
        if (!same([alone.notice, left.unsaved, left.others], [ignored('OFF'), false, 'free'])) wrong.push(['alone', alone, left]);
        if (!same(await configuration(false), [null, 0])) wrong.push('Configuration, nothing unsaved');
        // With something unsaved it asks for a Save or a discard first, and saves nothing itself.
        await edit('p', 'q');
        const [refusal, still] = await configuration(true);
        const waiting = await now();
        if (!/^Save or discard the pending changes/.test(String(refusal)) || still !== 0 || !waiting.unsaved || waiting.file === 'p,q') wrong.push([refusal, still, waiting]);
        return [wrong.length === 0, JSON.stringify(wrong)];
    }],

    // The usual way to rebuild a table: its own transaction between the pragmas.
    ['after-its-own-commit-a-table-is-rebuilt-with-foreign-keys-off', async ({ edit, consoleRun, now, diskSql }) => {
        await consoleRun("CREATE TABLE child (t INTEGER REFERENCES t); INSERT INTO child VALUES (1), (2)");
        await edit('x', 'y');
        const run = await consoleRun(`COMMIT; PRAGMA foreign_keys = OFF; BEGIN;
            CREATE TABLE next (id INTEGER PRIMARY KEY, v TEXT NOT NULL); INSERT INTO next SELECT id, v || '!' FROM t;
            DROP TABLE t; ALTER TABLE next RENAME TO t; COMMIT; PRAGMA foreign_keys = ON`);
        const after = await now();
        const enforced = (await consoleRun('PRAGMA foreign_keys')).results[0].rows[0][0];
        const outcome = { error: run.error ?? null, after, enforced, children: diskSql('SELECT count(*) FROM child'), schema: diskSql("SELECT sql FROM sqlite_schema WHERE name = 't'") };
        return [same(outcome, {
            error: null, after: { db: 'x!,y!', file: 'x!,y!', unsaved: false, others: 'free' }, enforced: 1, children: 2,
            schema: 'CREATE TABLE "t" (id INTEGER PRIMARY KEY, v TEXT NOT NULL)'
        }), JSON.stringify(outcome)];
    }],

    // A script that fails after its own COMMIT or ROLLBACK: what was kept and what was not.
    ['after-its-own-end-a-failure-says-what-was-kept', async ({ host, edit, consoleRun, now }) => {
        await consoleRun('CREATE TABLE u (k UNIQUE ON CONFLICT ROLLBACK); INSERT INTO u VALUES (1)');
        await host.saveToDisk();
        const discarded = 'SQLite rolled back the open transaction: the unsaved changes to console-rollback-after-its-own-end-a-failure-says-what-was-kept.sqlite were discarded, back to the last Save.';
        const kept = 'What the run changed after its last COMMIT or ROLLBACK is kept, and unsaved.';
        const lost = 'SQLite rolled back what the run changed after its last COMMIT or ROLLBACK.';
        const wrong = [];
        for (const [script, db, file, note, applied] of [
            ["ROLLBACK; INSERT INTO t VALUES (1, 'taken')", 'a,b', 'a,b', discarded, true],
            ["ROLLBACK; UPDATE t SET v = 'later' WHERE id = 2; INSERT INTO t VALUES (1, 'taken')", 'a,later', 'a,b', `${discarded} ${kept}`, true],
            ["ROLLBACK; UPDATE t SET v = 'later' WHERE id = 2; SELECT * FROM nope", 'a,later', 'a,b', `${discarded} ${kept}`, true],
            ["ROLLBACK; UPDATE t SET v = 'later' WHERE id = 2; INSERT INTO u VALUES (1)", 'a,b', 'a,b', `${discarded} ${lost}`, false],
            ["COMMIT; INSERT INTO t VALUES (1, 'taken')", 'x,y', 'x,y', undefined, true],
            ["COMMIT; UPDATE t SET v = 'later' WHERE id = 2; INSERT INTO t VALUES (1, 'taken')", 'x,later', 'x,y', kept, true],
            ["COMMIT; UPDATE t SET v = 'later' WHERE id = 2; INSERT INTO u VALUES (1)", 'x,y', 'x,y', lost, false]
        ]) {
            await edit('a', 'b');
            await host.saveToDisk();
            await edit('x', 'y');
            const run = await consoleRun(script);
            const after = await now();
            await host.saveToDisk();
            const saved = await now();
            const unsaved = db !== file;
            if (!/constraint failed|no such table/.test(String(run.error)) || !same([run.notice, run.multiStatement], [note, applied])
                || !same(after, { db, file, unsaved, others: unsaved ? 'locked out' : 'free' }) || !same(saved, { db, file: db, unsaved: false, others: 'free' })) {
                wrong.push([script, run.error, run.notice, run.multiStatement, after, saved]);
            }
        }
        return [wrong.length === 0, JSON.stringify(wrong)];
    }],

    // No run leaves a transaction open that holds nothing unsaved. A program
    // that reads the file (a rollback journal's) refuses the COMMIT that ends
    // one: it is rolled back, and the run says so beside what it had read.
    ['a-transaction-that-holds-nothing-is-ended-when-its-commit-is-refused', async ({ host, edit, consoleRun, now, unread, reading, lost }) => {
        const none = "UPDATE t SET v = 'z' WHERE id = 99";
        const locked = 'database is locked (SQLITE_BUSY: another connection holds a write lock on this file)';
        await reading('CREATE TABLE keyed (id INTEGER PRIMARY KEY AUTOINCREMENT, u UNIQUE); INSERT INTO keyed (u) VALUES (1)', () => {});
        const wrong = [];
        for (const [edited, script, error, results, applied] of [
            [true, 'SELECT 7; ROLLBACK; ' + none, 'statement 3: ' + locked, [[[7]]], true],
            [false, 'COMMIT; SELECT 7; ' + none + '; SELECT 8', 'statement 3: ' + locked, [[[7]]], true],
            [false, 'COMMIT; INSERT OR IGNORE INTO keyed (u) VALUES (1)', 'statement 2: ' + locked, [], true],
            [false, 'COMMIT; PRAGMA user_version = 0', 'statement 2: ' + locked, [], true],
            // The run's own transaction: no statement of it asked for the COMMIT.
            [false, none, locked, [], false],
            [false, 'SELECT 7; ' + none, locked, [[[7]]], false],
            [false, 'CREATE TEMP TABLE gone (x); ' + none, locked, [], false],
            [false, none + '; SELECT * FROM nope', 'statement 2: no such table: nope. ' + locked, [], false],
            [true, 'ROLLBACK; BEGIN; ' + none, locked, [], false]
        ]) {
            if (edited) await edit('x', 'y');
            const run = await reading('', () => settled(consoleRun(script)));
            const after = await now();
            if (!same([run.refused ?? run.error, run.results?.map((result) => result.rows), Boolean(run.multiStatement), after, unread()],
                [error, results, applied, { db: 'a,b', file: 'a,b', unsaved: false, others: 'free' }, true])) wrong.push([script, run, after]);
            // What is changed next waits for Save, undoes, and is saved.
            await edit('p', 'q');
            const undo = await settled(host.invoke('triggerUndo', []));
            const undone = await now();
            await edit('p', 'q');
            await host.saveToDisk();
            const saved = await now();
            if (!same([undo, undone, saved], [{ performed: true }, { db: 'a,b', file: 'a,b', unsaved: false, others: 'free' },
                { db: 'p,q', file: 'p,q', unsaved: false, others: 'free' }])) wrong.push([script, undo, undone, saved]);
            await edit('a', 'b');
            await host.saveToDisk();
        }
        const temp = await consoleRun('SELECT * FROM gone');
        if (temp.error !== 'statement 1: no such table: gone') wrong.push(temp);
        if (lost.length > 0) wrong.push(lost);
        return [wrong.length === 0, JSON.stringify(wrong)];
    }],
    ['a-change-queued-behind-a-refused-commit-waits-for-save', async ({ host, edit, consoleRun, now, reading }) => {
        await edit('x', 'y');
        const [run] = await reading('', () => Promise.all([consoleRun("ROLLBACK; UPDATE t SET v = 'z' WHERE id = 99"), edit('p', 'q')]));
        const after = await now();
        const undo = await settled(host.invoke('triggerUndo', []));
        const undone = await now();
        await settled(host.invoke('triggerRedo', []));
        await host.saveToDisk();
        const outcome = { error: String(run.error).slice(0, 31), after, undo, undone, saved: await now() };
        return [same(outcome, {
            error: 'statement 2: database is locked', after: { db: 'p,q', file: 'a,b', unsaved: true, others: 'locked out' }, undo: { performed: true },
            undone: { db: 'a,b', file: 'a,b', unsaved: false, others: 'free' }, saved: { db: 'p,q', file: 'p,q', unsaved: false, others: 'free' }
        }), JSON.stringify(outcome)];
    }],
    ['a-transaction-a-script-leaves-open-with-nothing-in-it-is-ended', async ({ host, edit, consoleRun, now, unread, lost }) => {
        const none = "UPDATE t SET v = 'z' WHERE id = 99";
        const wrong = [];
        for (const [edited, script, stands, error] of [
            [false, 'COMMIT; BEGIN; ' + none, 'a,b'], [true, 'COMMIT; BEGIN; ' + none, 'x,y'], [true, 'ROLLBACK; BEGIN; SELECT * FROM t', 'a,b'],
            [true, 'COMMIT; SAVEPOINT s; ' + none, 'x,y'], [false, "UPDATE t SET v = 'y' WHERE id = 2; COMMIT; BEGIN; " + none, 'a,y'],
            [true, 'COMMIT; BEGIN; ' + none + '; SELECT * FROM nope', 'x,y', 'statement 4: no such table: nope'],
            // Refused before its first statement.
            [false, 'SELECT 1 \0', 'a,b', 'refused']
        ]) {
            if (edited) await edit('x', 'y');
            const run = await settled(consoleRun(script));
            const after = await now();
            if (!same([run.refused ? 'refused' : run.error, after, unread()], [error, { db: stands, file: stands, unsaved: false, others: 'free' }, true])) wrong.push([script, run, after]);
            await edit('a', 'b');
            await host.saveToDisk();
        }
        // By a COMMIT, which keeps what was done in TEMP.
        await consoleRun('COMMIT; BEGIN; CREATE TEMP TABLE mine (x)');
        const temp = await consoleRun('SELECT count(*) FROM mine');
        if (temp.error || !same(await now(), { db: 'a,b', file: 'a,b', unsaved: false, others: 'free' })) wrong.push(temp);
        // One that holds an unsaved change stays, whoever refuses or ends what.
        for (const script of ['SELECT 1 \0', none, 'SELECT * FROM nope', 'SAVEPOINT s; ' + none]) {
            await edit('x', 'y');
            await settled(consoleRun(script));
            const after = await now();
            if (!same(after, { db: 'x,y', file: 'a,b', unsaved: true, others: 'locked out' })) wrong.push(['kept', script, after]);
            await edit('a', 'b');
            await host.saveToDisk();
        }
        if (lost.length > 0) wrong.push(lost);
        return [wrong.length === 0, JSON.stringify(wrong)];
    }],
    ['a-pragma-with-its-name-in-quotes-waits-for-save', async ({ host, consoleRun, now, diskSql, reading }) => {
        const wrong = [];
        for (const script of ['PRAGMA "incremental_vacuum"', 'COMMIT; PRAGMA main.[incremental_vacuum](2)', "PRAGMA 'main' . `incremental_vacuum`"]) {
            await reading('PRAGMA auto_vacuum = INCREMENTAL; VACUUM; CREATE TABLE f (b); INSERT INTO f VALUES (zeroblob(50000)); DROP TABLE f', () => {});
            const pages = diskSql('PRAGMA page_count');
            const run = await consoleRun(script);
            const waiting = [run.error ?? null, host.hasUnsavedChanges(), diskSql('PRAGMA page_count') === pages];
            await host.saveToDisk();
            const after = await now();
            if (!same([...waiting, diskSql('PRAGMA page_count') < pages, after.unsaved, after.others], [null, true, true, true, false, 'free'])) wrong.push([script, ...waiting, pages, diskSql('PRAGMA page_count'), after]);
        }
        return [wrong.length === 0, JSON.stringify(wrong)];
    }],
    // By the file, whatever value SQLite still holds for it after a rollback; a value the file has is no change.
    ['a-change-of-auto-vacuum-waits-for-save', async ({ host, consoleRun, now, diskSql, reading }) => {
        const wrong = [];
        const mode = () => diskSql('PRAGMA auto_vacuum');
        // Without auto-vacuum it, and page_size, set nothing until the VACUUM behind them.
        const made = await consoleRun('COMMIT; PRAGMA auto_vacuum = FULL; PRAGMA page_size = 1024; VACUUM');
        if (!same([made.error ?? null, mode(), diskSql('PRAGMA page_size'), (await now()).unsaved], [null, 1, 1024, false])) wrong.push(['made', made.error, mode()]);
        for (const [script, before, after] of [
            ['PRAGMA auto_vacuum = INCREMENTAL', 1, 2],
            ['COMMIT; PRAGMA auto_vacuum = INCREMENTAL', 1, 2],
            ['ROLLBACK; PRAGMA "auto_vacuum"(1)', 2, 1],
            ['PRAGMA auto_vacuum = 2; ROLLBACK; PRAGMA auto_vacuum = 2', 1, 2],
            ['COMMIT; PRAGMA auto_vacuum = 2; ROLLBACK; PRAGMA main.auto_vacuum = 2', 1, 2],
            ['SAVEPOINT s; PRAGMA auto_vacuum = 1; ROLLBACK TO s; PRAGMA auto_vacuum = 1', 2, 1],
            ['PRAGMA auto_vacuum = 1', 1, 1],
            ['COMMIT; PRAGMA auto_vacuum = NONE', 1, 1],
            ['PRAGMA auto_vacuum = 2; ROLLBACK', 1, 1]
        ]) {
            await reading(`PRAGMA auto_vacuum = ${before}`, () => {});
            const run = await consoleRun(script);
            const waiting = await now();
            const kept = mode();
            await host.saveToDisk();
            const saved = await now();
            const changes = before !== after;
            if (!same([run.error ?? null, waiting.unsaved, waiting.others, kept, mode(), saved.unsaved, saved.others],
                [null, changes, changes ? 'locked out' : 'free', before, after, false, 'free'])) wrong.push([script, run.error ?? null, waiting, kept, mode(), saved]);
        }
        // SQLite would take the free pages off the file at the COMMIT, as FULL does, though the ROLLBACK TO took FULL back.
        await reading('PRAGMA auto_vacuum = 2; CREATE TABLE f (b); INSERT INTO f VALUES (zeroblob(50000)); DROP TABLE f', () => {});
        const pages = diskSql('PRAGMA page_count');
        await consoleRun('SAVEPOINT s; PRAGMA auto_vacuum = 1; ROLLBACK TO s');
        if (!same([host.hasUnsavedChanges(), diskSql('PRAGMA page_count')], [true, pages])) wrong.push(['free pages', pages, diskSql('PRAGMA page_count')]);
        return [wrong.length === 0, JSON.stringify(wrong)];
    }],
    ['the-first-page-of-an-empty-file-waits-for-save', async ({ host, consoleRun, size }) => {
        const run = await consoleRun('PRAGMA user_version = 0');
        const waiting = [run.error ?? null, host.hasUnsavedChanges(), size()];
        await host.saveToDisk();
        const outcome = [...waiting, host.hasUnsavedChanges(), size() > 0, (await consoleRun('PRAGMA user_version = 0')).mutated];
        return [same(outcome, [null, true, 0, false, true, false]), JSON.stringify(outcome)];
    }, { empty: true }]
];

/**
 * @param {string} binary
 * @param {string} scratch
 * @param {(ok: boolean, label: string, detail?: string) => void} note
 * @returns {Promise<number>} checks run
 */
export async function runConsoleRollbackCase(binary, scratch, note) {
    let checks = 0;
    for (const [name, body, caseOptions] of CASES) {
        const dbPath = path.join(scratch, 'console-rollback-' + name + '.sqlite');
        for (const suffix of ['', '-journal', '-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
        const seed = new DatabaseSync(dbPath);
        if (!caseOptions?.empty) seed.exec(SEED);
        seed.close();
        const { bridge, sidecars } = makeLaneBridge(binary, { maxUndoMemory: 50 * 1024 * 1024, queryTimeout: caseOptions?.queryTimeout });
        if (caseOptions?.instantCommit) {
            const { loadSettings } = bridge;
            bridge.loadSettings = async () => ({ ...await loadSettings(), instantCommit: caseOptions.instantCommit });
        }
        const host = createDesktopHost({ bridge, createWorker: scratchWorker });
        let refreshes = 0;
        let seen = 0;
        const lost = [];
        let outcome;
        try {
            await host.start();
            host.setWebviewMethods({ refreshContent: async () => { refreshes++; return { success: true }; }, changesLost: async (told) => { lost.push(told); } });
            await host.openFromShellPath(dbPath);
            const values = async () => (await host.invoke('runQuery', ['SELECT group_concat(v) FROM (SELECT v FROM t ORDER BY id)']))[0].rows[0][0];
            const helpers = {
                host,
                values,
                edit: (first, second) => host.invoke('updateCellBatch', ['t', [
                    { rowId: 1, column: 'v', value: first }, { rowId: 2, column: 'v', value: second }
                ], 'Edit 2 cells', 1048576]),
                consoleRun: async (sql) => {
                    seen = refreshes;
                    return host.invoke('runConsole', [sql, {}]);
                },
                size: () => fs.statSync(dbPath).size,
                // What the page was told SQLite took back by itself.
                lost,
                // The grid was asked to refresh since the last console run began.
                refreshed: () => refreshes > seen,
                // One value the file holds, as another connection reads it.
                diskSql: (sql) => {
                    const file = new DatabaseSync(dbPath, { readOnly: true });
                    try {
                        return Object.values(file.prepare(sql).get())[0];
                    } finally {
                        file.close();
                    }
                },
                // `body` while another program, after `setup`, holds a read of the file.
                reading: async (setup, body) => {
                    const other = new DatabaseSync(dbPath);
                    try {
                        other.exec(setup);
                        other.exec('BEGIN');
                        other.prepare('SELECT count(*) FROM t').all();
                        return await body();
                    } finally {
                        other.close();
                    }
                },
                // Whether nothing here still reads the file: another program could commit to it. A read under way ends by itself.
                unread: () => {
                    const other = new DatabaseSync(dbPath);
                    try {
                        other.exec('PRAGMA busy_timeout = 2000; BEGIN EXCLUSIVE; ROLLBACK');
                        return true;
                    } catch {
                        return false;
                    } finally {
                        other.close();
                    }
                },
                // The database, the file, the unsaved mark, and whether another program can write to the file.
                now: async () => {
                    const db = await values();
                    let others = 'free';
                    const other = new DatabaseSync(dbPath);
                    try {
                        other.exec('BEGIN IMMEDIATE; ROLLBACK');
                    } catch {
                        others = 'locked out';
                    } finally {
                        other.close();
                    }
                    return { db, file: helpers.disk(), unsaved: host.hasUnsavedChanges(), others };
                },
                // What the file holds, as another connection reads it.
                disk: () => {
                    const file = new DatabaseSync(dbPath, { readOnly: true });
                    try {
                        return file.prepare('SELECT group_concat(v) AS v FROM (SELECT v FROM t ORDER BY id)').get().v;
                    } finally {
                        file.close();
                    }
                }
            };
            outcome = await body(helpers);
        } catch (error) {
            outcome = [false, 'error: ' + String(error?.message ?? error).slice(0, 300)];
        } finally {
            for (const [dbId, sidecar] of [...sidecars]) {
                sidecars.delete(dbId);
                await sidecar.close();
            }
        }
        note(outcome[0] === true, 'sidecar/console-rollback/' + name, outcome[1]);
        checks++;
    }
    return checks;
}
