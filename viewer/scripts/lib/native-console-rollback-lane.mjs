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
 * ROLLBACK").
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
    ['review2-an-on-conflict-rollback-is-clean', async ({ host, edit, consoleRun, values, disk }) => {
        await consoleRun('CREATE TABLE u (k UNIQUE ON CONFLICT ROLLBACK)');
        await host.saveToDisk();
        await edit('x', 'y');
        const run = await consoleRun('INSERT INTO u VALUES (1); INSERT INTO u VALUES (1)');
        const outcome = { mutated: run.mutated, rolledBackTo: run.rolledBackTo, unsaved: host.hasUnsavedChanges(), db: await values(), file: disk() };
        return [same(outcome, { mutated: false, rolledBackTo: 'transaction', unsaved: false, db: 'a,b', file: 'a,b' }), JSON.stringify(outcome)];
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
    }, { queryTimeout: 200 }]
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
        seed.exec(SEED);
        seed.close();
        const { bridge, sidecars } = makeLaneBridge(binary, { maxUndoMemory: 50 * 1024 * 1024, queryTimeout: caseOptions?.queryTimeout });
        const host = createDesktopHost({ bridge, createWorker: scratchWorker });
        let refreshes = 0;
        let seen = 0;
        let outcome;
        try {
            await host.start();
            host.setWebviewMethods({ refreshContent: async () => { refreshes++; return { success: true }; } });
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
