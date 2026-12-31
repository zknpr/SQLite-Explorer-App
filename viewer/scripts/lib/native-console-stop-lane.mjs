/**
 * The console's Stop on the native engine, through the real desktop-host.js
 * over the committed sidecar bundle in the real binary, with the shell's stop
 * (src-tauri native.rs native_stop_console) played by the lane's shell
 * (native-large-value-lane.mjs stopConsole). A console statement runs on the
 * runtime's thread pool (sqljs-shim.js materializeAsync), so the sidecar reads
 * the stop while it runs and decides it out of band (native-host.js
 * answerConsoleStop, src/core/console-stop.ts):
 *
 *   - a read stops at once and rolls nothing back: the unsaved edits survive;
 *   - a write with nothing unsaved stops at once and takes back only the run;
 *   - a write that would discard unsaved edits answers 'confirm' and keeps
 *     running until the user confirms, then the history goes back to the
 *     last Save with the session transaction;
 *   - a stop that arrives after its run ended reaches nothing, at the shell
 *     and at the sidecar, and the next run goes on;
 *   - stdin EOF while a statement is on the pool still exits cleanly.
 *
 * The unit suite drives the WebAssembly engine's shared-memory channel
 * (wasm_worker.test.ts, "console stop").
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createDesktopHost } from '../../core/ui/modules/desktop-host.js';
import { makeLaneBridge, scratchWorker } from './native-large-value-lane.mjs';

const SEED = "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1, 'a'), (2, 'b'); CREATE TABLE big (i INTEGER);";
const ENDLESS_READ = 'WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c) SELECT count(*) FROM c';
const ENDLESS_WRITE = 'WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c) INSERT INTO big SELECT i FROM c';
const finiteWrite = (n) => `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c LIMIT ${n}) INSERT INTO big SELECT i FROM c`;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const settled = (promise) => promise.then((value) => value, (error) => ({ refused: String(error?.message ?? error).slice(0, 160) }));
/** Every stop's latency, from the request to the run's answer, in ms: the lane prints their median and range. */
export const STOP_TIMINGS = { read: [], write: [] };

/** Stops the run in flight `afterMs` after it was sent; the stop's answer and when it was asked. */
async function stopAfter(host, afterMs, force) {
    await sleep(afterMs);
    const askedAt = performance.now();
    return { ...(await host.stopConsoleRun(force)), askedAt };
}

const CASES = [
    ['a-stopped-read-keeps-the-unsaved-edits', async ({ host, edit, consoleRun, values, disk }) => {
        await edit('x', 'y');
        const running = consoleRun(ENDLESS_READ);
        const stop = await stopAfter(host, 300, false);
        const run = await running;
        STOP_TIMINGS.read.push(performance.now() - stop.askedAt);
        const after = { db: await values(), unsaved: host.hasUnsavedChanges() };
        await host.saveToDisk();
        const outcome = { stop: stop.outcome, stopped: run.stopped, error: run.error, rolledBack: run.rolledBack, after, disk: disk() };
        return [same(outcome, { stop: 'stopped', stopped: true, error: 'statement 1: Stopped', rolledBack: false, after: { db: 'x,y', unsaved: true }, disk: 'x,y' }),
            JSON.stringify(outcome)];
    }],

    ['a-stopped-write-with-nothing-unsaved-takes-back-only-the-run', async ({ host, consoleRun, values, scalar, disk }) => {
        const running = consoleRun("INSERT INTO t VALUES (3, 'c'); " + ENDLESS_WRITE);
        const stop = await stopAfter(host, 300, false);
        const run = await running;
        STOP_TIMINGS.write.push(performance.now() - stop.askedAt);
        const outcome = {
            stop: stop.outcome, stopped: run.stopped, error: run.error, rolledBackTo: run.rolledBackTo,
            db: await values(), big: await scalar('SELECT count(*) FROM big'), unsaved: host.hasUnsavedChanges(), disk: disk(),
            notice: /had no unsaved changes/.test(String(run.notice))
        };
        return [same(outcome, { stop: 'stopped', stopped: true, error: 'statement 2: Stopped', rolledBackTo: 'transaction', db: 'a,b', big: 0, unsaved: false, disk: 'a,b', notice: true }),
            JSON.stringify(outcome)];
    }],

    ['a-stopped-write-with-unsaved-edits-asks-then-goes-back-to-the-save', async ({ host, edit, consoleRun, values, scalar, disk, refreshed }) => {
        await edit('x', 'y');
        const running = consoleRun(ENDLESS_WRITE);
        const ask = await stopAfter(host, 300, false);
        await sleep(200);
        const stillRunning = host.consoleRunState().running;
        const stop = await host.stopConsoleRun(true);
        const askedAt = performance.now();
        const run = await running;
        STOP_TIMINGS.write.push(performance.now() - askedAt);
        const after = { db: await values(), big: await scalar('SELECT count(*) FROM big'), unsaved: host.hasUnsavedChanges(), refreshed: refreshed() };
        const undo = await settled(host.invoke('triggerUndo', []));
        const outcome = {
            ask: ask.outcome, edits: ask.edits, engine: ask.engine, stillRunning, stop: stop.outcome, stopped: run.stopped,
            rolledBackTo: run.rolledBackTo, after, undo, disk: disk(),
            notice: /the unsaved changes to .+ were discarded, back to the last Save/.test(String(run.notice))
        };
        return [same(outcome, {
            ask: 'confirm', edits: 1, engine: 'native', stillRunning: true, stop: 'stopped', stopped: true, rolledBackTo: 'transaction',
            after: { db: 'a,b', big: 0, unsaved: false, refreshed: true }, undo: { performed: false, reason: 'empty' }, disk: 'a,b', notice: true
        }), JSON.stringify(outcome)];
    }],

    // The script ended the session itself: what it changed since is its own, so
    // a stop does not ask, and the notice says what became of it.
    ['a-stop-after-the-scripts-own-commit-or-rollback-says-what-was-kept', async ({ host, edit, consoleRun, values, disk }) => {
        const wrong = [];
        for (const [end, tail, saved, kept] of [
            ['COMMIT', ENDLESS_WRITE, 'x,y', false], ['ROLLBACK', ENDLESS_WRITE, 'a,b', false], ['COMMIT', ENDLESS_READ, 'x,y', true], ['ROLLBACK', ENDLESS_READ, 'a,b', true]
        ]) {
            await edit('a', 'b');
            await host.saveToDisk();
            await edit('x', 'y');
            const running = consoleRun(`${end}; UPDATE t SET v = 'later' WHERE id = 2; ${tail}`);
            const stop = await stopAfter(host, 300, false);
            const run = await running;
            const db = kept ? saved.split(',')[0] + ',later' : saved;
            const outcome = [stop.outcome, run.error, await values(), disk(), host.hasUnsavedChanges()];
            const notice = String(run.notice);
            const said = [/unsaved changes to .+ were discarded, back to the last Save/.test(notice), /COMMIT or ROLLBACK is kept, and unsaved\.$/.test(notice),
                /SQLite rolled back what the run changed after its last COMMIT or ROLLBACK\.$/.test(notice)];
            if (!same([outcome, said], [['stopped', 'statement 3: Stopped', db, saved, kept], [end === 'ROLLBACK', kept, !kept]])) wrong.push([end, outcome, notice]);
            await host.saveToDisk();
        }
        return [wrong.length === 0, JSON.stringify(wrong)];
    }],

    ['keep-running-the-write-completes-and-the-edits-survive', async ({ host, edit, consoleRun, values, scalar, disk }) => {
        await edit('x', 'y');
        const running = consoleRun(finiteWrite(6000000));
        const ask = await stopAfter(host, 150, false);
        // Keep running: no second request.
        const run = await running;
        const after = { error: run.error ?? null, stopped: run.stopped ?? false, db: await values(), big: await scalar('SELECT count(*) FROM big'), unsaved: host.hasUnsavedChanges() };
        await host.saveToDisk();
        const outcome = { ask: ask.outcome, after, disk: disk() };
        return [same(outcome, { ask: 'confirm', after: { error: null, stopped: false, db: 'x,y', big: 6000000, unsaved: true }, disk: 'x,y' }), JSON.stringify(outcome)];
    }],

    // The run's unsavedEdits is the page's history when the run is issued
    // (desktop-host.js startConsoleRun). A grid edit issued just before it has
    // opened the session transaction and run in it, but its answer has not
    // reached the page: the run waits its turn behind it (runNativeTurn) with
    // the page's history holding nothing unsaved.
    ['a-write-issued-while-an-edit-awaits-its-answer-asks-before-it-discards-the-edit', async ({ host, edit, consoleRun, values, scalar, disk, holdAnswer }) => {
        const held = holdAnswer('updateCellBatch');
        const editing = edit('x', 'y');
        await held.answered;
        const unsavedWhenIssued = host.listDatabases()[0].isDirty;
        const running = consoleRun(ENDLESS_WRITE);
        held.release();
        await editing;
        const ask = await stopAfter(host, 300, false);
        await sleep(200);
        const stillRunning = host.consoleRunState().running;
        const stop = await host.stopConsoleRun(true);
        const run = await running;
        const outcome = {
            unsavedWhenIssued, ask: ask.outcome, edits: ask.edits, stillRunning, stop: stop.outcome, rolledBackTo: run.rolledBackTo,
            db: await values(), big: await scalar('SELECT count(*) FROM big'), disk: disk(),
            notice: /the unsaved changes to .+ were discarded, back to the last Save/.test(String(run.notice))
        };
        return [same(outcome, {
            unsavedWhenIssued: false, ask: 'confirm', edits: 1, stillRunning: true, stop: 'stopped', rolledBackTo: 'transaction',
            db: 'a,b', big: 0, disk: 'a,b', notice: true
        }), JSON.stringify(outcome)];
    }],

    // The same with an edit that fails in the engine: it leaves nothing in
    // the transaction, so the write stops with no question.
    ['a-write-issued-while-a-failing-edit-awaits-its-answer-does-not-ask', async ({ host, consoleRun, values, disk, holdAnswer }) => {
        const held = holdAnswer('updateCellBatch');
        const editing = host.invoke('updateCellBatch', ['t', [{ rowId: 99, column: 'v', value: 'z' }], 'Edit 1 cell', 1048576])
            .then(() => 'applied', () => 'refused');
        await held.answered;
        const running = consoleRun(ENDLESS_WRITE);
        held.release();
        const stop = await stopAfter(host, 300, false);
        const run = await running;
        const outcome = { stop: stop.outcome, stopped: run.stopped, edit: await editing, db: await values(), disk: disk() };
        return [same(outcome, { stop: 'stopped', stopped: true, edit: 'refused', db: 'a,b', disk: 'a,b' }), JSON.stringify(outcome)];
    }],

    // A change waits its turn behind the console run in flight (runNativeTurn),
    // its session transaction decided when it was issued (ensureSessionTxn):
    // open, so no BEGIN. A run that ends that transaction before the change's
    // turn (Stop and discard, a ROLLBACK, the frame's COMMIT of a read) left
    // the change to run with no transaction open: written to the file at once,
    // before any Save. It runs in a session transaction its own frame opens
    // (native-host.js), pending until Save.
    ['an-edit-queued-behind-a-stopped-write-reaches-the-file-only-at-save', async ({ host, edit, consoleRun, values, disk }) => {
        await edit('x', 'y');
        const running = consoleRun(ENDLESS_WRITE);
        await sleep(300);
        const editing = settled(host.invoke('updateCellBatch', ['t', [{ rowId: 1, column: 'v', value: 'during' }], 'Edit 1 cell', 1048576]));
        const ask = await host.stopConsoleRun(false);
        const stop = await host.stopConsoleRun(true);
        const run = await running;
        const edited = await editing;
        const beforeSave = { db: await values(), unsaved: host.hasUnsavedChanges(), disk: disk() };
        await host.saveToDisk();
        const outcome = { ask: ask.outcome, stop: stop.outcome, rolledBackTo: run.rolledBackTo, edited: edited?.refused ?? 'applied', beforeSave, afterSave: disk() };
        return [same(outcome, {
            ask: 'confirm', stop: 'stopped', rolledBackTo: 'transaction', edited: 'applied',
            beforeSave: { db: 'during,b', unsaved: true, disk: 'a,b' }, afterSave: 'during,b'
        }), JSON.stringify(outcome)];
    }],

    ['an-edit-queued-behind-a-console-rollback-reaches-the-file-only-at-save', async ({ host, edit, consoleRun, values, disk }) => {
        await edit('x', 'y');
        const running = consoleRun(finiteWrite(3000000) + '; ROLLBACK');
        await sleep(150);
        const editing = settled(host.invoke('updateCellBatch', ['t', [{ rowId: 1, column: 'v', value: 'during' }], 'Edit 1 cell', 1048576]));
        const run = await running;
        const edited = await editing;
        const beforeSave = { db: await values(), unsaved: host.hasUnsavedChanges(), disk: disk() };
        await host.saveToDisk();
        const outcome = { error: run.error ?? null, rolledBackTo: run.rolledBackTo, edited: edited?.refused ?? 'applied', beforeSave, afterSave: disk() };
        return [same(outcome, {
            error: null, rolledBackTo: 'transaction', edited: 'applied',
            beforeSave: { db: 'during,b', unsaved: true, disk: 'a,b' }, afterSave: 'during,b'
        }), JSON.stringify(outcome)];
    }],

    // The same behind a Save: its COMMIT ends the session while the change
    // waits its turn.
    ['an-edit-queued-behind-a-save-reaches-the-file-only-at-the-next-save', async ({ host, edit, values, disk, holdAnswer }) => {
        await edit('x', 'y');
        const held = holdAnswer('runQuery');
        const saving = host.saveToDisk();
        await held.answered;
        const editing = settled(host.invoke('updateCellBatch', ['t', [{ rowId: 1, column: 'v', value: 'during' }], 'Edit 1 cell', 1048576]));
        held.release();
        await saving;
        const edited = await editing;
        const afterFirstSave = { db: await values(), unsaved: host.hasUnsavedChanges(), disk: disk() };
        await host.saveToDisk();
        const outcome = { edited: edited?.refused ?? 'applied', afterFirstSave, afterSecondSave: disk() };
        return [same(outcome, {
            edited: 'applied', afterFirstSave: { db: 'during,y', unsaved: true, disk: 'x,y' }, afterSecondSave: 'during,y'
        }), JSON.stringify(outcome)];
    }],

    // A console read issued, with the page believing no session open, while a
    // change it queued behind a ROLLBACK is on its way: the change's frame
    // opened the session transaction (inSession) and ran in it, and the
    // read's frame found that transaction open. It must not commit what it did
    // not begin.
    ['a-read-after-a-change-reopened-the-session-leaves-it-pending', async ({ host, edit, consoleRun, values, disk, holdAnswer }) => {
        await edit('x', 'y');
        const rollingBack = consoleRun(finiteWrite(3000000) + '; ROLLBACK');
        await sleep(150);
        const held = holdAnswer('updateCellBatch');
        const editing = settled(host.invoke('updateCellBatch', ['t', [{ rowId: 1, column: 'v', value: 'during' }], 'Edit 1 cell', 1048576]));
        // The page sees the ROLLBACK end the session; the change has not answered.
        const rollback = await rollingBack;
        await held.answered;
        const reading = consoleRun('SELECT 1');
        held.release();
        const edited = await editing;
        const read = await reading;
        const beforeSave = { db: await values(), unsaved: host.hasUnsavedChanges(), disk: disk() };
        await host.saveToDisk();
        const outcome = { rolledBackTo: rollback.rolledBackTo, edited: edited?.refused ?? 'applied', read: read.error ?? null, beforeSave, afterSave: disk() };
        return [same(outcome, {
            rolledBackTo: 'transaction', edited: 'applied', read: null,
            beforeSave: { db: 'during,b', unsaved: true, disk: 'a,b' }, afterSave: 'during,b'
        }), JSON.stringify(outcome)];
    }],

    // The session's BEGIN is on its way when a console read is issued: the
    // read is sent before the edit (which waits for the BEGIN's answer), with
    // the frame told to begin a transaction for it; it finds the edit's open
    // and, the read changing nothing, commits it.
    ['an-edit-whose-begin-a-console-read-commits-reaches-the-file-only-at-save', async ({ host, edit, consoleRun, values, disk, holdAnswer }) => {
        const held = holdAnswer('runQuery');
        const editing = settled(edit('x', 'y'));
        await held.answered;
        const running = consoleRun('SELECT 1');
        held.release();
        const run = await running;
        const edited = await editing;
        const beforeSave = { db: await values(), unsaved: host.hasUnsavedChanges(), disk: disk() };
        await host.saveToDisk();
        const outcome = { error: run.error ?? null, edited: edited?.refused ?? 'applied', beforeSave, afterSave: disk() };
        return [same(outcome, {
            error: null, edited: 'applied', beforeSave: { db: 'x,y', unsaved: true, disk: 'a,b' }, afterSave: 'x,y'
        }), JSON.stringify(outcome)];
    }],

    // A console run waits its turn behind a slow call (runNativeTurn). The
    // shell knows nothing of it until it is sent, so a stop meanwhile was
    // answered 'idle' (native_stop_console) until the page gave up
    // (STOP_RETRIES), and the script ran once the call ahead ended.
    ['a-stop-while-the-run-waits-its-turn-keeps-it-from-running', async ({ host, edit, consoleRun, values, scalar, holdAnswer }) => {
        const held = holdAnswer('updateCellBatch');
        const editing = edit('x', 'y');
        await held.answered;
        const running = consoleRun('INSERT INTO big VALUES (1)');
        await sleep(100);
        const askedAt = performance.now();
        const stop = await host.stopConsoleRun(false);
        const stopMs = performance.now() - askedAt;
        // The call ahead is still running well past the page's retries.
        await sleep(Math.max(0, 1500 - stopMs));
        held.release();
        await editing;
        const run = await running;
        const outcome = {
            stop: stop.outcome, stopped: run.stopped ?? false, error: run.error ?? null,
            notice: /none of it ran/.test(String(run.notice)), big: await scalar('SELECT count(*) FROM big'), db: await values()
        };
        return [same(outcome, { stop: 'stopped', stopped: true, error: 'Stopped before statement 1', notice: true, big: 0, db: 'x,y' }),
            JSON.stringify({ ...outcome, stopMs: Math.round(stopMs) })];
    }],

    // A script of short writes: a stop lands in one of them (the sidecar
    // reads it only while a statement runs on the pool), and the session
    // transaction this run began takes the run back; or, when the statement
    // it landed in had already ended, the run stops before the next one and
    // what ran stays pending. What ran stays too when the stop meets a statement
    // SQLite has not begun to run (it is still compiling it): that one is named,
    // and nothing was there to take back (seen on a slow CI machine).
    ['a-script-of-short-writes-stops-and-says-where', async ({ host, consoleRun, scalar }) => {
        const script = Array.from({ length: 20000 }, (_, i) => `INSERT INTO big VALUES (${i + 1});`).join('\n');
        const running = consoleRun(script);
        const stop = await stopAfter(host, 300, false);
        const run = await running;
        const match = /^(?:Stopped before statement (\d+)|statement (\d+): Stopped)$/.exec(String(run.error));
        const big = await scalar('SELECT count(*) FROM big');
        const between = match?.[1] !== undefined;
        const at = Number(match?.[1] ?? match?.[2]);
        const consistent = match !== null && at > 1 && at <= 20000 && (between || run.rolledBack === false
            ? big === at - 1 && run.rolledBack === false && host.hasUnsavedChanges() === true
            : big === 0 && run.rolledBackTo === 'transaction' && host.hasUnsavedChanges() === false);
        const outcome = { stop: stop.outcome, stopped: run.stopped, consistent };
        return [same(outcome, { stop: 'stopped', stopped: true, consistent: true }), JSON.stringify({ ...outcome, error: run.error, big, rolledBack: run.rolledBack })];
    }],

    ['a-late-stop-hits-nothing', async ({ host, edit, consoleRun, values, scalar, runIds, dbId, bridge, sidecar }) => {
        await consoleRun('SELECT 1');
        const finished = runIds.at(-1);
        const atTheShell = await bridge.nativeStopConsole(dbId, finished, true);
        const byTheHost = (await host.stopConsoleRun(true)).outcome;
        await edit('x', 'y');
        const running = consoleRun(finiteWrite(3000000));
        await sleep(150);
        const next = runIds.at(-1);
        // The sidecar's own rule, past the shell's: an id it holds no run for.
        const atTheSidecar = await sidecar.stopConsole(finished, true, { unchecked: true });
        const stillRunning = host.consoleRunState().running;
        const run = await running;
        const outcome = {
            distinct: finished !== next, atTheShell, byTheHost, atTheSidecar, stillRunning,
            error: run.error ?? null, big: await scalar('SELECT count(*) FROM big'), db: await values(), unsaved: host.hasUnsavedChanges()
        };
        return [same(outcome, { distinct: true, atTheShell: 'idle', byTheHost: 'idle', atTheSidecar: 'idle', stillRunning: true, error: null, big: 3000000, db: 'x,y', unsaved: true }),
            JSON.stringify(outcome)];
    }],

    ['stdin-eof-while-a-statement-is-on-the-pool-exits-cleanly', async ({ consoleRun, sidecar, sidecars, dbId }) => {
        const running = settled(consoleRun(ENDLESS_READ));
        await sleep(300);
        const closedAt = performance.now();
        sidecars.delete(dbId);
        const code = await sidecar.close();
        const exitMs = Math.round(performance.now() - closedAt);
        const run = await running;
        // The exit interrupts the statement first (closeDatabaseForExit): the
        // run answers as stopped, or its call fails with the sidecar gone.
        const outcome = { code, quick: exitMs < 5000, ended: run.stopped === true || typeof run.refused === 'string' };
        return [same(outcome, { code: 0, quick: true, ended: true }), JSON.stringify({ ...outcome, exitMs, run: run.refused ?? run.error ?? null })];
    }]
];

/**
 * @param {string} binary
 * @param {string} scratch
 * @param {(ok: boolean, label: string, detail?: string) => void} note
 * @returns {Promise<number>} checks run
 */
export async function runConsoleStopCase(binary, scratch, note) {
    let checks = 0;
    for (const [name, body] of CASES) {
        const dbPath = path.join(scratch, 'console-stop-' + name + '.sqlite');
        for (const suffix of ['', '-journal', '-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
        const seed = new DatabaseSync(dbPath);
        seed.exec(SEED);
        seed.close();
        // Every runConsole's messageId, as the page sent it.
        const runIds = [];
        // A case's hold on one method's answer: the sidecar has run the call,
        // and its answer reaches the page only once released.
        const holds = new Map();
        const intercept = async (json, forward) => {
            const content = JSON.parse(json)?.content;
            if (content?.targetMethod === 'runConsole') runIds.push(content.messageId);
            const hold = holds.get(content?.targetMethod);
            if (hold === undefined) return forward();
            holds.delete(content.targetMethod);
            const answer = await forward();
            hold.reached();
            await hold.released;
            return answer;
        };
        const holdAnswer = (method) => {
            const hold = {};
            hold.answered = new Promise((resolve) => { hold.reached = resolve; });
            hold.released = new Promise((resolve) => { hold.release = resolve; });
            holds.set(method, hold);
            return { answered: hold.answered, release: () => hold.release() };
        };
        // A query timeout no case meets: a read stops by the user's stop here, not the deadline.
        const { bridge, sidecars } = makeLaneBridge(binary, { maxUndoMemory: 50 * 1024 * 1024, intercept, queryTimeout: 120000 });
        const host = createDesktopHost({ bridge, createWorker: scratchWorker });
        let refreshes = 0;
        let seen = 0;
        let outcome;
        try {
            await host.start();
            host.setWebviewMethods({ refreshContent: async () => { refreshes++; return { success: true }; } });
            await host.openFromShellPath(dbPath);
            const [dbId, sidecar] = [...sidecars][0];
            const scalar = async (sql) => (await host.invoke('runQuery', [sql]))[0].rows[0][0];
            outcome = await body({
                host,
                bridge,
                sidecar,
                sidecars,
                dbId,
                runIds,
                holdAnswer,
                scalar,
                values: () => scalar('SELECT group_concat(v) FROM (SELECT v FROM t ORDER BY id)'),
                edit: (first, second) => host.invoke('updateCellBatch', ['t', [
                    { rowId: 1, column: 'v', value: first }, { rowId: 2, column: 'v', value: second }
                ], 'Edit 2 cells', 1048576]),
                consoleRun: (sql) => {
                    seen = refreshes;
                    return host.invoke('runConsole', [sql, {}]);
                },
                refreshed: () => refreshes > seen,
                disk: () => {
                    const file = new DatabaseSync(dbPath, { readOnly: true });
                    try {
                        return file.prepare('SELECT group_concat(v) AS v FROM (SELECT v FROM t ORDER BY id)').get().v;
                    } finally {
                        file.close();
                    }
                }
            });
        } catch (error) {
            outcome = [false, 'error: ' + String(error?.stack ?? error?.message ?? error).slice(0, 600)];
        } finally {
            for (const [dbId, sidecar] of [...sidecars]) {
                sidecars.delete(dbId);
                await sidecar.close();
            }
        }
        note(outcome[0] === true, 'sidecar/console-stop/' + name, outcome[1]);
        checks++;
    }
    const spread = (xs) => {
        if (xs.length === 0) return 'unmeasured';
        const sorted = [...xs].sort((a, b) => a - b);
        return `median ${sorted[Math.floor(sorted.length / 2)].toFixed(1)} ms [${sorted[0].toFixed(1)}-${sorted.at(-1).toFixed(1)}], n=${xs.length}`;
    };
    console.log(`   stop to answer: read ${spread(STOP_TIMINGS.read)}; write ${spread(STOP_TIMINGS.write)}`);
    return checks;
}
