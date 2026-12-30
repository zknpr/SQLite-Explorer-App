/**
 * A change while another program writes the file, through the real
 * desktop-host.js over the committed sidecar bundle in the real binary.
 *
 * A write by key on a WITHOUT ROWID table first reads the table's key order
 * (worker.js primaryKeyOrder), about 30 ms a million rows natively, unless it
 * is kept. The session begins with 0.4.1's deferred BEGIN, so that read held a
 * snapshot, and the other program's commit meanwhile left the change's write
 * unable to take the lock: SQLITE_BUSY_SNAPSHOT in WAL mode, SQLITE_BUSY with
 * no busy-handler retry under a rollback journal, on every such edit, and in
 * WAL mode on every later edit of the session until a Save. So the change
 * takes the write lock right before that read (worker.js
 * lockBeforeKeyOrderScan, from keyOrderBeforeWrite at the change's first
 * write), and the read and the write are one write transaction; refused for
 * the lock, the change goes on without it and its write meets the lock as on
 * 0.4.1.
 *
 * The arms that read the key order under another program (WATCHED_ARMS) drive
 * it by an explicit handshake (startWatcher): from the moment the change is
 * sent, the other program asks for the write lock every WATCH_TICK_MS and lets
 * it go at once, until it finds the lock held; from then on it tries to commit
 * a row every tick. A try is conclusive when the lock was found held for longer
 * than the change took to take it, and the other program tried to commit
 * several times while the change ran; none of those commits may land, and the
 * change must. A try the other program could not see the lock through (its own
 * brief hold met the change's lock attempt) is not scored: the Save ends the
 * session and the change is tried again (landWatched). The rowid control keeps
 * a second process committing into another table every WRITER_INTERVAL_MS,
 * which must have committed during the arm, or the arm fails as inconclusive.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createDesktopHost } from '../../core/ui/modules/desktop-host.js';
import { makeLaneBridge, scratchWorker } from './native-large-value-lane.mjs';
import { cellEditArgs, singleWaitCeiling, startSidecar } from './native-sidecar-lane.mjs';
import { encodePrimaryKeyRecordId } from '../../src/core/row-identity.ts';

/**
 * The rows of each key-ordered table: enough that its key-order read lasts
 * past MIN_SCAN_INTERVALS writer intervals and DURING_SCAN_MS with room (the
 * calibration checks the first): about 190 ms of CPU natively, at 31 ms a million rows.
 */
const ROWS = 6000000;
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

/**
 * One statement's wait for another connection's exclusive lock under the
 * sidecar's busy timeout, timed on a connection of the lane's own (SQLite's
 * VFS for this platform), and whether that lock refused it at the end. The
 * longest of three: on GitHub's macOS runner single waits took 1.2 to 1.8 s.
 */
function timeOneLockWait(dbPath) {
    const probe = new DatabaseSync(dbPath);
    try {
        probe.exec(`PRAGMA busy_timeout = ${SIDECAR_LOCK_WAIT_MS}`);
        let ms = 0;
        let refused = true;
        for (let i = 0; i < 3; i++) {
            let locked = false;
            const t0 = performance.now();
            try {
                probe.prepare('SELECT count(*) FROM o').get();
            } catch (error) {
                locked = BUSY.test(String(error?.message));
            }
            ms = Math.max(ms, performance.now() - t0);
            refused &&= locked;
        }
        return { ms, refused };
    } finally {
        probe.close();
    }
}

const keyAs = (k) => encodePrimaryKeyRecordId([{ identifier: 'k', declaredType: 'TEXT', position: 1 }], [k]);
const keyOf = (i) => keyAs('k' + String(i).padStart(8, '0'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const outcomeOf = (promise) => promise.then(
    (answer) => (answer?.success === false ? 'refused: ' + String(answer.error ?? answer.message ?? JSON.stringify(answer)).slice(0, 120) : 'ok'),
    (error) => 'refused: ' + String(error?.message ?? error).slice(0, 120)
);

/** A WITHOUT ROWID table t of ROWS rows, a rowid table r, the writer's table o, and a rowid table u and a WITHOUT ROWID table tw with an UPDATE trigger. */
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
        CREATE TABLE tw (k TEXT PRIMARY KEY, w TEXT) WITHOUT ROWID;
        INSERT INTO tw (k, w) VALUES ('a', 'x');
        CREATE TRIGGER tw_w BEFORE UPDATE OF w ON tw BEGIN SELECT 1; END;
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

/**
 * The other program of WATCHED_ARMS, driven by the arm over stdin, one answer
 * line per command:
 * - `watch <ms>`: every <ms>, until it finds the write lock held, BEGIN
 *   IMMEDIATE and ROLLBACK at once (it holds the lock for no commit); then
 *   INSERT a row each tick with no lock wait, noting each attempt and whether
 *   it landed. Answers when it starts.
 * - `stop`: stops watching; answers what it saw (heldAt, attempts, errors).
 * - `commit <ms>`: one INSERT, waiting up to <ms> for the lock.
 * Times are performance.timeOrigin + performance.now(), the lane's clock too.
 */
const WATCHER = [
    "const { DatabaseSync } = require('node:sqlite');",
    'const db = new DatabaseSync(process.argv[1]);',
    "db.exec('PRAGMA busy_timeout = 0');",
    'const now = () => performance.timeOrigin + performance.now();',
    'const locked = (e) => /locked|busy/i.test(String(e && e.message));',
    'let watch = null; let row = 0;',
    'const tick = () => {',
    '  if (watch.heldAt === null) {',
    "    try { db.exec('BEGIN IMMEDIATE'); db.exec('ROLLBACK'); watch.free++; }",
    '    catch (e) { if (locked(e)) watch.heldAt = now(); else watch.errors.push(String(e.message)); }',
    '    return;',
    '  }',
    "  try { db.exec('INSERT INTO o (x) VALUES (' + (row++) + ')'); watch.attempts.push([now(), 1]); }",
    '  catch (e) { if (!locked(e)) watch.errors.push(String(e.message)); watch.attempts.push([now(), 0]); }',
    '};',
    "const answer = (value) => process.stdout.write(JSON.stringify(value) + '\\n');",
    "let buffered = '';",
    "process.stdin.on('data', (chunk) => {",
    '  buffered += chunk;',
    "  for (let at; (at = buffered.indexOf('\\n')) >= 0;) {",
    "    const [command, arg] = buffered.slice(0, at).split(' '); buffered = buffered.slice(at + 1);",
    "    if (command === 'watch') { watch = { started: now(), free: 0, heldAt: null, attempts: [], errors: [] }; watch.timer = setInterval(tick, Number(arg)); answer({ started: watch.started }); }",
    "    else if (command === 'stop') { clearInterval(watch.timer); const { timer, ...seen } = watch; watch = null; answer(seen); }",
    "    else if (command === 'commit') { db.exec('PRAGMA busy_timeout = ' + Number(arg)); let commit = 'ok'; try { db.exec('INSERT INTO o (x) VALUES (' + (row++) + ')'); } catch (e) { commit = String(e.message); } db.exec('PRAGMA busy_timeout = 0'); answer({ commit }); }",
    '  }',
    '});',
    "process.stdin.on('end', () => { db.close(); process.exit(0); });"
].join('\n');

/** How often the watcher asks for the lock, and how often it tries to commit once it found the lock held. */
const WATCH_TICK_MS = 5;
/** How long the arm waits for one answer from the watcher. */
const WATCHER_ANSWER_MS = 30000;
/** How many times a watched change is tried before its round is reported inconclusive. */
const WATCH_TRIES = 3;
const clock = () => performance.timeOrigin + performance.now();

async function startWatcher(dbPath) {
    const child = spawn(process.execPath, ['--no-warnings', '-e', WATCHER, dbPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    const waiting = [];
    let stderr = '';
    let buffered = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdout.on('data', (chunk) => {
        buffered += chunk;
        for (let at; (at = buffered.indexOf('\n')) >= 0;) {
            const line = buffered.slice(0, at);
            buffered = buffered.slice(at + 1);
            const waiter = waiting.shift();
            if (!waiter) continue;
            try {
                waiter.resolve(JSON.parse(line));
            } catch (error) {
                waiter.reject(new Error('the watcher answered ' + line.slice(0, 200) + ': ' + error.message));
            }
        }
    });
    exited.then(() => {
        for (const waiter of waiting.splice(0)) waiter.reject(new Error('the watcher exited: ' + stderr.slice(0, 300)));
    });
    const ask = (command) => new Promise((resolve, reject) => {
        if (child.exitCode !== null) {
            reject(new Error('the watcher exited: ' + stderr.slice(0, 300)));
            return;
        }
        const timer = setTimeout(() => reject(new Error('the watcher did not answer ' + command)), WATCHER_ANSWER_MS);
        waiting.push({
            resolve: (value) => { clearTimeout(timer); resolve(value); },
            reject: (error) => { clearTimeout(timer); reject(error); }
        });
        child.stdin.write(command + '\n');
    });
    return {
        ask,
        async close() {
            if (child.exitCode === null) child.stdin.end();
            await exited;
        }
    };
}

/** One watched try of `change` (startWatcher): its outcome, and whether the other program saw it hold the lock through its key-order read. */
async function watchedTry(watcher, change) {
    await watcher.ask('watch ' + WATCH_TICK_MS);
    const sent = clock();
    const outcome = await outcomeOf(change());
    const answered = clock();
    const seen = await watcher.ask('stop');
    const during = seen.attempts.filter(([at]) => at <= answered);
    const conclusive = seen.errors.length === 0 && seen.heldAt !== null
        && seen.heldAt - sent < answered - seen.heldAt && during.length >= MIN_SCAN_INTERVALS;
    return { outcome, conclusive, landed: during.filter(([, landed]) => landed === 1).length, errors: seen.errors };
}

/**
 * A watched change, tried again after a Save while its try is not conclusive,
 * at most WATCH_TRIES times: { outcome, landed, tries }. A change tried
 * again is the same edit, so the file ends the same either way.
 */
async function landWatched(host, watcher, change) {
    for (let tries = 1; ; tries++) {
        const watched = await watchedTry(watcher, change);
        if (watched.conclusive) return { outcome: watched.outcome, landed: watched.landed, tries };
        if (tries === WATCH_TRIES) {
            return { outcome: 'inconclusive: the other program never saw the lock held through the read', landed: watched.landed, tries, errors: watched.errors };
        }
        await outcomeOf(host.saveToDisk());
    }
}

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
 * a page envelope and before the page sees the answer; `hooks.sidecarCpuMs()`
 * is the sidecar's CPU time so far (cpuMsOf).
 */
async function withHost(binary, dbPath, body) {
    const { bridge, sidecars } = makeLaneBridge(binary, { maxUndoMemory: 64 * 1024 * 1024 });
    const hooks = {
        afterAnswer: null,
        sidecarCpuMs: () => {
            const [sidecar, ...more] = [...sidecars.values()];
            if (sidecar === undefined || more.length > 0) throw new Error('the CPU time of one sidecar was asked with ' + sidecars.size + ' open');
            return cpuMsOf(sidecar.pid);
        }
    };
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

/** How many first edits the calibration times. */
const CALIBRATIONS = 3;

/**
 * How long the first edit takes on a fresh connection with nothing writing:
 * the key-order read and the write. The arms below are conclusive only when
 * that read spans several of the writer's commits. The middle one of three
 * counts, because every arm is judged against it: on a shared machine a single
 * one took 913 ms where the same read took 300 to 420 ms in the arms, and each
 * arm that read the key order again was then told it had not.
 */
async function calibrate(binary, template, dbPath) {
    const times = [];
    for (let i = 0; i < CALIBRATIONS; i++) times.push(await timeFirstEdit(binary, template, dbPath));
    return times.sort((a, b) => a - b)[(CALIBRATIONS - 1) / 2];
}

async function timeFirstEdit(binary, template, dbPath) {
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

/** How many times a WAL writer arm attempts a round before it reports the round's last refusal. */
const ROUND_ATTEMPTS = 20;

/**
 * The waits of one WAL writer arm, one call per wait (after each attempt and
 * between rounds): four writer intervals and a part of a fifth that moves on
 * by the golden ratio's fraction each call, so no wait is a whole or half
 * multiple of the writer's interval. With waits that were (100 ms after an
 * attempt that landed, 112.5 ms after a refused one), 0.4.1's attempts on
 * Windows were refused 4 of 40 times first, 20 of 59 times after one that
 * landed and 11 of 21 times after a refused one (241, 60 attempts per arm
 * per build, alternating).
 */
function writerArmWaits() {
    let calls = 0;
    return () => WRITER_INTERVAL_MS * (4 + ((++calls * 0.6180339887) % 1));
}

/**
 * One round of a WAL writer arm, tried again as a user would when its edit is
 * refused for the lock. `attempt()` makes the edit and its Save (or COMMIT) and
 * answers [edit, save] in outcomeOf's words; `unchanged()` reads the file;
 * `wait()` is the arm's writerArmWaits.
 *
 * An edit whose lock meets the writer mid-commit goes on without it, as
 * 0.4.1's write did, and SQLite refuses its write with SQLITE_BUSY when the
 * writer commits between what it read and that write. The session keeps that
 * read's snapshot, so every later write in it is refused too until the Save
 * ends it; the user's retry that lands is the one after the Save. 0.4.1 is
 * refused as often: 8 of 135 edits in WAL on Linux; on Windows (241, these
 * two arms' frames with no retries, 60 attempts per arm per build,
 * alternating) 0.4.1 18 rowid and 17 frame-begin edits, this code before it
 * kept the key order through a refusal for the lock 14 and 17, with a writer
 * commit ending during 62 of those 66.
 *
 * So a round is attempted up to ROUND_ATTEMPTS times. There, an attempt right
 * after a refused one was refused at up to 0.69 (22 of 32, 0.4.1's bundle on
 * the runtime pinned here); at that rate twenty attempts are all refused
 * about four times in ten thousand rounds. Only an edit refused for the lock whose
 * Save succeeded is tried again. Every refused edit must leave the row as it
 * was before it, the last one too: one that changed it ends the round as
 * that. Anything else ends the round as it is: an edit refused for another
 * reason, a failed Save, the last attempt. How many attempts were refused is
 * reported, not compared.
 */
async function landRound(attempt, unchanged, wait) {
    for (let refused = 0; ; refused++) {
        const [edit, save] = await attempt();
        if (edit !== 'ok' && !unchanged()) return { round: 'a refused edit changed the row/' + save, refused };
        if (edit === 'ok' || !BUSY.test(edit) || save !== 'ok' || refused + 1 === ROUND_ATTEMPTS) return { round: edit + '/' + save, refused };
        await sleep(wait());
    }
}

/** The arms through the real host, the page's own BEGIN opening each session: each [name, journal, body(host, dbPath, writer)]. */
const WATCHED_ARMS = [
    // The first round's edit opens a session and reads the key order while the
    // other program tries to commit (landWatched): none of those commits may
    // land, and the change must. Each Save lets the other program in, and its
    // commit of rows keeps the key order (keyOrderTables), so the later
    // rounds' edits read none and land with nothing else writing.
    ...['WAL', 'DELETE'].map((journal) => ['edits-by-key-under-a-writer-' + journal.toLowerCase(), journal, async (host, dbPath, watcher) => {
        const rounds = [];
        const tries = [];
        let landed = 0;
        for (let i = 0; i < 3; i++) {
            let edit;
            if (i === 0) {
                const watched = await landWatched(host, watcher, () => editKey(host, 100 + i, 'w' + i));
                edit = watched.outcome;
                landed += watched.landed;
                tries.push(watched.tries);
            } else {
                edit = await outcomeOf(editKey(host, 100 + i, 'w' + i));
            }
            const save = await outcomeOf(host.saveToDisk());
            const { commit } = await watcher.ask('commit ' + FILE_READ_WAIT_MS);
            rounds.push(edit + '/' + save + '/' + commit);
        }
        const file = fileValues(dbPath, "SELECT v FROM t WHERE k IN ('k00000100', 'k00000101', 'k00000102') ORDER BY k");
        return { rounds, landedWhileTheChangeRan: landed, file, tries };
    }, { rounds: ['ok/ok/ok', 'ok/ok/ok', 'ok/ok/ok'], landedWhileTheChangeRan: 0, file: ['w0', 'w1', 'w2'] }]),

    // A deferred session kept the snapshot of its failed edit: every later
    // edit failed until a Save, after the other program had stopped too.
    ['edits-after-the-writer-stops-wal', 'WAL', async (host, dbPath, watcher) => {
        const running = await landWatched(host, watcher, () => editKey(host, 200, 'a'));
        const after = [await outcomeOf(editKey(host, 201, 'b')), await outcomeOf(editKey(host, 202, 'c'))];
        const save = await outcomeOf(host.saveToDisk());
        return {
            running: running.outcome,
            landedWhileTheChangeRan: running.landed,
            after,
            save,
            file: fileValues(dbPath, "SELECT v FROM t WHERE k IN ('k00000200', 'k00000201', 'k00000202') ORDER BY k"),
            tries: running.tries
        };
    }, { running: 'ok', landedWhileTheChangeRan: 0, after: ['ok', 'ok'], save: 'ok', file: ['a', 'b', 'c'] }]
];

const HOST_ARMS = [
    // The control: a rowid table's edit reads no key order, and passes either
    // way. A round refused for the lock is tried again (landRound).
    ['rowid-edits-under-a-writer-wal', 'WAL', async (host, dbPath) => {
        const rounds = [];
        const retries = [];
        const wait = writerArmWaits();
        for (let i = 0; i < 3; i++) {
            const { round, refused } = await landRound(
                async () => [await outcomeOf(editRow(host, 10 + i, 'r' + i)), await outcomeOf(host.saveToDisk())],
                () => fileValues(dbPath, `SELECT v FROM r WHERE id = ${10 + i}`)[0] === 'v' + (10 + i),
                wait
            );
            rounds.push(round);
            retries.push(refused);
            await sleep(wait());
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

/**
 * Another program's write lock with a write of its own in it (sql), committed
 * `ms` from now; done answers 'committed', or the refusal of that COMMIT, after
 * which it rolls back.
 */
function holdAWriteAndCommitAfter(dbPath, ms, sql) {
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 0');
    db.exec('BEGIN IMMEDIATE');
    db.exec(sql);
    const done = sleep(ms).then(() => {
        try {
            db.exec('COMMIT');
            return 'committed';
        } catch (error) {
            db.exec('ROLLBACK');
            return BUSY.test(String(error?.message)) ? 'refused for the lock' : String(error?.message).slice(0, 80);
        } finally {
            db.close();
        }
    });
    return { done };
}

/** Whether another program can write the file at once, `ms` from now. */
function outsideWriteAfter(dbPath, ms) {
    return new Promise((resolve) => setTimeout(() => resolve(outsideWriteGoesThrough(dbPath)), ms));
}

/**
 * Another program that takes the exclusive lock when asked ('hold <busy
 * timeout ms>': BEGIN EXCLUSIVE and a row of o, uncommitted; it answers once it
 * holds it, with how long it waited) and lets it go ('release': ROLLBACK), in
 * a process of its own, so the lane goes on while it waits for the lock.
 */
const HOLDER = [
    "const { DatabaseSync } = require('node:sqlite');",
    'const db = new DatabaseSync(process.argv[1]);',
    "const answer = (value) => process.stdout.write(JSON.stringify(value) + '\\n');",
    "let buffered = '';",
    "process.stdin.on('data', (chunk) => {",
    '  buffered += chunk;',
    "  for (let at; (at = buffered.indexOf('\\n')) >= 0;) {",
    "    const [command, arg] = buffered.slice(0, at).split(' '); buffered = buffered.slice(at + 1);",
    "    if (command === 'hold') { const t0 = performance.now(); try { db.exec('PRAGMA busy_timeout = ' + Number(arg)); db.exec(\"BEGIN EXCLUSIVE; INSERT INTO o (x) VALUES ('held')\"); answer({ held: true, waitedMs: performance.now() - t0 }); } catch (e) { answer({ held: String(e.message), waitedMs: performance.now() - t0 }); } }",
    "    else if (command === 'ready') answer({ ready: true });",
    "    else if (command === 'release') { try { db.exec('ROLLBACK'); answer({ released: true }); } catch (e) { answer({ released: String(e.message) }); } }",
    '  }',
    '});',
    "process.stdin.on('end', () => { db.close(); process.exit(0); });"
].join('\n');

function startHolder(dbPath) {
    const child = spawn(process.execPath, ['--no-warnings', '-e', HOLDER, dbPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    const waiting = [];
    let stderr = '';
    let buffered = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdout.on('data', (chunk) => {
        buffered += chunk;
        for (let at; (at = buffered.indexOf('\n')) >= 0;) {
            const line = buffered.slice(0, at);
            buffered = buffered.slice(at + 1);
            waiting.shift()?.(JSON.parse(line));
        }
    });
    exited.then(() => {
        for (const waiter of waiting.splice(0)) waiter({ error: 'the holder exited: ' + stderr.slice(0, 300) });
    });
    return {
        ask: (command) => new Promise((resolve) => {
            if (child.exitCode !== null) {
                resolve({ error: 'the holder exited: ' + stderr.slice(0, 300) });
                return;
            }
            waiting.push(resolve);
            child.stdin.write(command + '\n');
        }),
        async close() {
            if (child.exitCode === null) child.stdin.end();
            await exited;
        }
    };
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
        // The console's ROLLBACK drops the kept key order; its last BEGIN
        // leaves a deferred transaction the next edit adopts.
        const run = await host.invoke('runConsole', ['COMMIT; BEGIN; ROLLBACK; BEGIN', {}]);
        const outside = outsideWriteAfter(dbPath, DURING_SCAN_MS);
        const adopted = await outcomeOf(editKey(host, 21, 'b'));
        const outsideDuringRead = await outside;
        const save = await outcomeOf(host.saveToDisk());
        return {
            first, console: run?.error ?? 'ran', adopted, outsideDuringRead, save,
            file: fileValues(dbPath, "SELECT v FROM t WHERE k IN ('k00000020', 'k00000021') ORDER BY k")
        };
    }, { first: 'ok', console: 'ran', adopted: 'ok', outsideDuringRead: false, save: 'ok', file: ['a', 'b'] }],

    // A change adopted into a console transaction that has read, under a lock
    // another program holds when the change starts and lets go 50 ms later
    // with nothing written: the write lock it asks for right before its
    // key-order read is refused at once, the change goes on without it, and
    // its write, after that read, finds the lock free, as 0.4.1's write did
    // after its own reads. The console's ROLLBACK TO drops the kept key order
    // first, so the change reads it.
    ...['WAL', 'DELETE'].map((journal) => ['an-adopted-edit-whose-lock-is-refused-lands-once-the-other-program-lets-go-' + journal.toLowerCase(), journal, async (host, dbPath) => {
        const first = await outcomeOf(editKey(host, 50, 'a'));
        const run = await host.invoke('runConsole', ['COMMIT; BEGIN; SELECT count(*) FROM r; SAVEPOINT s; ROLLBACK TO s; RELEASE s', {}]);
        const holder = holdTheLock(dbPath);
        const released = sleep(50).then(() => holder.release());
        let adopted;
        try {
            adopted = await outcomeOf(editKey(host, 51, 'b'));
        } finally {
            await released;
            holder.release();
        }
        const save = await outcomeOf(host.saveToDisk());
        return {
            first, console: run?.error ?? 'ran', adopted: BUSY.test(adopted) ? 'refused for the lock' : adopted, save,
            file: fileValues(dbPath, "SELECT v FROM t WHERE k IN ('k00000050', 'k00000051') ORDER BY k")
        };
    }, { first: 'ok', console: 'ran', adopted: 'ok', save: 'ok', file: ['a', 'b'] }]),

    // The same, with the other program committing a write of its own 50 ms
    // in, during the change's key-order read. In WAL mode that commit lands
    // and leaves the change's snapshot behind: SQLite refuses the change's
    // write (SQLITE_BUSY_SNAPSHOT), as it refused 0.4.1's after a commit
    // since its reads. Under a rollback journal the change's read lock keeps
    // that commit out, and the change's write lands once the other program
    // has rolled back. Either way no write lands on a read another commit
    // overtook.
    ...[['WAL', 'committed', 'refused for the lock', ['a', 'v51', 'other']], ['DELETE', 'refused for the lock', 'ok', ['a', 'b', 'v52']]].map(([journal, other, adopted, file]) => ['an-adopted-edit-whose-lock-is-refused-never-writes-over-a-commit-during-its-read-' + journal.toLowerCase(), journal, async (host, dbPath) => {
        const first = await outcomeOf(editKey(host, 50, 'a'));
        const run = await host.invoke('runConsole', ['COMMIT; BEGIN; SELECT count(*) FROM r; SAVEPOINT s; ROLLBACK TO s; RELEASE s', {}]);
        const holder = holdAWriteAndCommitAfter(dbPath, 50, "UPDATE t SET v = 'other' WHERE k = 'k00000052'");
        const outcome = await outcomeOf(editKey(host, 51, 'b'));
        const committed = await holder.done;
        const save = await outcomeOf(host.saveToDisk());
        return {
            first, console: run?.error ?? 'ran', other: committed, adopted: BUSY.test(outcome) ? 'refused for the lock' : outcome, save,
            file: fileValues(dbPath, "SELECT v FROM t WHERE k IN ('k00000050', 'k00000051', 'k00000052') ORDER BY k")
        };
    }, { first: 'ok', console: 'ran', other, adopted, save: 'ok', file }]),

    // The native build has no sqlite_dbpage, whose writes would put pages in
    // place with no b-tree write (worker.js consoleStatementKeepsKeyOrder
    // keeps the key order across a console write of rows).
    ['the-native-build-has-no-sqlite-dbpage', 'WAL', async (host) => {
        const run = await host.invoke('runConsole', ['SELECT count(*) FROM sqlite_dbpage', {}]);
        return { dbpage: /no such table: sqlite_dbpage/.test(String(run?.error)) || String(run?.error ?? 'ran') };
    }, { dbpage: true }],

    // A first change refused before it writes (an UPDATE of a WITHOUT ROWID
    // table under an applicable trigger) takes no write lock: its key-order
    // read and that lock wait for its first write, which never comes, and
    // another program can still take the lock, as on 0.4.1.
    ...['WAL', 'DELETE'].map((journal) => ['a-change-refused-before-it-writes-takes-no-write-lock-' + journal.toLowerCase(), journal, async (host, dbPath) => {
        const refused = await outcomeOf(host.invoke('updateCellBatch', ['tw', [{ rowId: keyAs('a'), column: 'w', value: 'y' }], 'Edit 1 cell', EDIT_LIMIT]));
        return {
            refused: /^refused: Cannot update tw while an applicable UPDATE trigger/.test(refused) || refused,
            outsideCanTakeTheLock: outsideCanTakeTheLock(dbPath),
            file: fileValues(dbPath, "SELECT w FROM tw WHERE k = 'a'")
        };
    }, { refused: true, outsideCanTakeTheLock: true, file: ['x'] }]),

    // A change under a lock another program holds is refused at once, as on
    // 0.4.1: its deferred session has read before the change writes, and
    // SQLite gives such a write no wait.
    ...['WAL', 'DELETE'].map((journal) => ['a-change-under-a-held-lock-is-refused-at-once-' + journal.toLowerCase(), journal, async (host, dbPath) => {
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
    // value is the one saved, as on 0.4.1.
    ...['WAL', 'DELETE'].map((journal) => ['two-same-tick-edits-of-one-cell-keep-their-order-' + journal.toLowerCase(), journal, async (host, dbPath, hooks) => {
        const holder = holdTheLock(dbPath);
        hooks.afterAnswer = (envelope) => {
            const content = envelope?.content;
            if (content?.targetMethod !== 'runQuery' || content.payload?.[0] !== 'BEGIN') return;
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
 * right after a Save, in the session the page's BEGIN opened for it
 * (a runQuery the key order is kept across, worker.js keepsKeyOrder), and a
 * write refused for another program's lock (SQLITE_BUSY). Read
 * again: a refusal with no SQLite code (the worker's own: u has an UPDATE
 * trigger), a table whose key order was first read inside the refused message
 * (t2), and another program's schema change before the refusal, or after a
 * refusal for its lock (schema_version moved). Another program's commit of
 * rows keeps it.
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
        name: 'another-programs-commit-before-a-refusal-after-a-save-keeps-the-key-order',
        afterSave: true,
        before: (host, dbPath) => outsideWriteGoesThrough(dbPath),
        fail: (host) => editCell(host, 31, 'n', null),
        refusal: /^refused: NOT NULL constraint failed: t\.n/,
        steps: { before: true },
        kept: [true]
    },
    {
        name: 'another-programs-schema-change-before-a-refusal-after-a-save-reads-the-key-order-again',
        afterSave: true,
        before: (host, dbPath) => outsideWriteGoesThrough(dbPath, 'CREATE TABLE o2 (x)'),
        fail: (host) => editCell(host, 31, 'n', null),
        refusal: /^refused: NOT NULL constraint failed: t\.n/,
        steps: { before: true },
        kept: [false]
    },
    // The edit meets another program's write lock, held through it and then
    // let go; a Save ends the refused session, as the user's would. The
    // control: that program creates a table before it lets go, so the next
    // edit finds schema_version moved (WAL only: under a rollback journal the
    // refused session's shared lock keeps that commit out until the Save).
    ...['WAL', 'DELETE'].map((journal) => ({
        name: 'another-programs-lock-refusing-a-write-after-a-save-keeps-the-key-order' + (journal === 'WAL' ? '' : '-delete'),
        journal,
        afterSave: true,
        fail: (host, dbPath) => underAnotherProgramsLock(dbPath, () => editCell(host, 31, 'v', 'x'), 'ROLLBACK'),
        refusal: /^refused: database is locked/,
        between: (host) => outcomeOf(host.saveToDisk()),
        steps: { between: 'ok' },
        kept: [true]
    })),
    {
        name: 'another-programs-read-refusing-a-save-keeps-the-key-order-delete',
        journal: 'DELETE',
        fail: (host, dbPath) => whileAnotherProgramReads(dbPath, () => host.saveToDisk()),
        refusal: /^refused: Another program is using "/,
        kept: [true]
    },
    {
        name: 'another-programs-schema-change-after-its-lock-refused-a-write-reads-the-key-order-again',
        afterSave: true,
        fail: (host, dbPath) => underAnotherProgramsLock(dbPath, () => editCell(host, 31, 'v', 'x'), 'CREATE TABLE o9 (x); COMMIT'),
        refusal: /^refused: database is locked/,
        between: (host) => outcomeOf(host.saveToDisk()),
        steps: { between: 'ok' },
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
 * host's COMMIT), and a console write of rows (it goes through SQLite's own
 * b-tree writes). The controls: a console schema statement and a console
 * ROLLBACK TO between them read it again. Each read answers 'ok' or what
 * refused it.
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
    { name: 'a-console-write-of-rows-between-edits-keeps-the-key-order', read: async (send) => consoleAnswerOf(await send('runConsole', ['INSERT INTO o (x) VALUES (1)', { nativeSession: { begin: false } }])), kept: true },
    { name: 'a-console-schema-statement-between-edits-reads-the-key-order-again', read: async (send) => consoleAnswerOf(await send('runConsole', ['CREATE TABLE o3 (x)', { nativeSession: { begin: false } }])), kept: false },
    { name: 'a-console-rollback-to-between-edits-reads-the-key-order-again', read: async (send) => consoleAnswerOf(await send('runConsole', ['SAVEPOINT s; ROLLBACK TO s; RELEASE s', { nativeSession: { begin: false } }])), kept: false }
];

/** A page of table as the grid asks for one, its record ids first. */
const showPage = (host, table) => host.invoke('fetchTableData', [table, { columns: ['rowid', 'k', 'v'], limit: 100, offset: 0 }]);
/** A table opened as the page opens it (grid-data.js): its first page, then its count one frame (16 ms) later. */
const openTable = async (host, table) => {
    const page = await outcomeOf(showPage(host, table));
    await sleep(16);
    const count = await outcomeOf(host.invoke('fetchTableCount', [table, {}]));
    return page === 'ok' && count === 'ok' ? 'ok' : { page, count };
};
/** The page's word that table is about to be edited (worker.js startKeyOrderRead): its answer, or the refusal. */
const tellAhead = (host, table) => host.invoke('startKeyOrderRead', [table]).then((answer) => answer, (error) => 'refused: ' + String(error?.message ?? error).slice(0, 120));
/** worker.js KEY_ORDER_IDLE_MS: how long the engine is idle before it reads a shown table's key order. */
const ENGINE_IDLE_MS = 100;
/** Long enough for that read of t to start and end (calibrated first edit, plus room). */
const settleMs = (scanMs) => ENGINE_IDLE_MS + 3 * scanMs;
/** A second WITHOUT ROWID table of ROWS rows. */
function addT2(dbPath) {
    const db = new DatabaseSync(dbPath);
    try {
        db.exec(`CREATE TABLE t2 (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID;
            WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ${ROWS})
                INSERT INTO t2 (k, v) SELECT printf('k%08d', i), 'v' || i FROM c;`);
    } finally {
        db.close();
    }
}

/** A third WITHOUT ROWID table of ROWS rows, t3, under BINARY, with 'A' and 'a' among its keys (twins under NOCASE). */
function addT3(dbPath) {
    const db = new DatabaseSync(dbPath);
    try {
        db.exec(`CREATE TABLE t3 (k TEXT, v TEXT, PRIMARY KEY (k)) WITHOUT ROWID;
            WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ${ROWS})
                INSERT INTO t3 (k, v) SELECT printf('k%08d', i), 'v' || i FROM c;
            INSERT INTO t3 VALUES ('A', 'upper A'), ('a', 'lower a');`);
    } finally {
        db.close();
    }
}

/**
 * When the page read of the arm that stops a read between requests is sent,
 * after t2's page answered (cpu: hooks.sidecarCpuMs, atShown its value then):
 * inside t2's key-order read, once the read has taken 2 x READ_CPU_MS of CPU
 * (about a quarter of it), or, for the controls, at once (before it starts:
 * the engine is idle ENGINE_IDLE_MS first) and once it has ended (it took
 * READ_CPU_MS and then nothing for READ_ENDED_QUIET_MS). Waited for on the CPU
 * time rather than a time set from the calibration, which a machine whose load
 * rises after it outruns. Where the CPU time cannot be read, the same moments
 * by the calibration.
 */
const PAGE_READ_AT = {
    'mid-read': (cpu, atShown, scanMs) => untilCpu(cpu, atShown, (used) => used >= 2 * READ_CPU_MS, ENGINE_IDLE_MS + Math.round(scanMs / 2)),
    'before-the-read': async () => {},
    'after-the-read': (cpu, atShown, scanMs) => untilCpu(cpu, atShown, (used, quietMs) => used >= READ_CPU_MS && quietMs >= READ_ENDED_QUIET_MS, settleMs(scanMs))
};
/** How long the CPU time of a read that ended stays still before the control takes it as ended. */
const READ_ENDED_QUIET_MS = 150;
/** The longest a page read waits for its moment. */
const CPU_WAIT_LIMIT_MS = 10000;

/**
 * Until done(CPU ms taken since `start`, ms since it last rose) holds, polling
 * cpu, at most CPU_WAIT_LIMIT_MS; or, where the CPU time cannot be read
 * (start null), `fallbackMs`.
 */
async function untilCpu(cpu, start, done, fallbackMs) {
    if (start === null) {
        await sleep(fallbackMs);
        return;
    }
    let last = start;
    let rose = performance.now();
    for (const end = performance.now() + CPU_WAIT_LIMIT_MS; !done(last - start, performance.now() - rose) && performance.now() < end;) {
        await sleep(5);
        const now = cpu();
        if (now !== last) {
            last = now;
            rose = performance.now();
        }
    }
}
/**
 * How long after the page read's answer the sidecar is watched for a read
 * going on, with a request every PAUSE_PING_MS meanwhile: each one starts the
 * engine's idle wait (ENGINE_IDLE_MS) again, so a stopped read does not start
 * again inside the watch however late the lane's own timers fire.
 */
const PAUSE_WATCH_MS = 60;
/**
 * How long after a first page and its count the lane watches the sidecar's CPU
 * time for a read started at once: well inside the engine's idle time
 * (ENGINE_IDLE_MS), before which no other read starts.
 */
const AT_ONCE_WATCH_MS = 60;
const PAUSE_PING_MS = 10;
/** worker.js KEY_ORDER_NOW_STARTS: the reads of a table's key order a connection starts at once. */
const KEY_ORDER_NOW_STARTS = 3;
/** Whether the lane reads a sidecar's CPU time here (cpuMsOf). */
const cpuMeasured = process.platform === 'linux' || process.platform === 'darwin';
/** When the same word goes, and the metadata read, as shares of a whole read's CPU time: well inside the read. */
const SAME_WORD_AT = 0.6;
const JOIN_AT = 0.5;
/**
 * The CPU time of one whole read, as shares of the reference (wholeReadCpuMs):
 * a read of t is 0.85-1.15 of t2's in the same sidecar; one stopped by the
 * same word and started again takes 1 + SAME_WORD_AT (1.6), one stopped and
 * not started again SAME_WORD_AT (0.6). A metadata read that joins takes what
 * the read had left (1 - JOIN_AT, 0.5), one that stopped it reads the whole
 * table again (1).
 */
const ONE_READ_SHARE = [0.75, 1.3];
const JOINED_SHARE = 0.8;
/**
 * How often an arm judged by such a share (its `share`) runs when the share alone
 * is off. A busy machine adds CPU time to a read (a metadata read that joined took
 * 0.83 of a whole one on a CI Mac), while a read started again takes its whole time
 * in every try.
 */
const SHARE_TRIES = 3;

/**
 * The CPU time a key-order read of t2 takes in this sidecar: the reference
 * for a whole read of t (addT2 gives t2 as many rows, under the same key),
 * read by the word for t2 and waited for until its CPU time stands still; null
 * where the CPU time cannot be read. The word's read of t2 runs once per
 * connection under a rollback journal too, and leaves t unread.
 */
async function wholeReadCpuMs(host, cpu) {
    await showPage(host, 't2');
    const start = cpu();
    if (start === null) return null;
    await tellAhead(host, 't2');
    await untilCpu(cpu, start, (used, quietMs) => used >= READ_CPU_MS && quietMs >= READ_ENDED_QUIET_MS);
    return cpu() - start;
}

/** How often an arm runs before a time between "kept" and "read again" counts as its answer (onlyBetween). */
const TIMED_TRIES = 3;

/**
 * Whether an outcome differs from the expected one only where an edit's time
 * fell between "kept" and "read again". Such a time says neither (a shared
 * machine that stalls once does it: 159 ms for an edit that takes 5 to 24 ms,
 * where a read takes 290 or more), so the arm runs again. A time that says the
 * opposite of what is expected fails at once.
 */
function onlyBetween(checked, expected) {
    const times = [checked.kept].flat();
    if (!times.includes('between')) return false;
    const wanted = [expected.kept].flat();
    const read = times.map((kept, i) => (kept === 'between' ? wanted[i] : kept));
    return JSON.stringify({ ...checked, kept: Array.isArray(checked.kept) ? read : read[0] }) === JSON.stringify(expected);
}

/** Whether an edit found the key order kept, from its CPU time against a whole read's: kept takes at most READ_CPU_MS, a read of the table half a whole read or more. */
function keptByCpu(editCpuMs, whole) {
    return editCpuMs <= READ_CPU_MS ? true : editCpuMs >= whole / 2 ? false : 'between';
}

/**
 * CPU time a key-order read of t2 takes in a stretch it ran through (two clock
 * ticks; the whole read takes about 190 ms), and at most what the sidecar takes
 * through PAUSE_WATCH_MS answering its pings (a read going on through it
 * would take about PAUSE_WATCH_MS).
 */
const READ_CPU_MS = 20;
const IDLE_CPU_MS = 20;

/**
 * Whether the page read met t2's key-order read running and stopped it, from
 * the sidecar's CPU time (ms, null where it cannot be read) at t2's page, the
 * page read's send and answer, PAUSE_WATCH_MS later, and around the settle
 * wait: the read ran before the page read was sent, ran no more after its
 * answer, and was read again whole once the engine was idle (a read that had
 * ended is kept, and nothing reads t2 again). A read between requests runs on
 * the runtime's thread pool and answers nothing until it ends, so its CPU
 * time is what shows how far it got.
 */
function readMetByThePageRead(atShown, beforePage, afterPage, paused, beforeSettle, afterSettle) {
    if ([atShown, beforePage, afterPage, paused, beforeSettle, afterSettle].includes(null)) return { met: 'unmeasured', cpu: {} };
    const cpu = { readCpuBeforePageMs: beforePage - atShown, readCpuAfterPageMs: paused - afterPage, readAgainCpuMs: afterSettle - beforeSettle };
    const met = cpu.readCpuBeforePageMs >= READ_CPU_MS && cpu.readCpuAfterPageMs <= IDLE_CPU_MS && cpu.readAgainCpuMs >= READ_CPU_MS;
    return { met, cpu };
}

/**
 * The CPU time, user and system, a process has taken so far, in ms; null on
 * Windows, which offers it to another process only through PowerShell or WMI,
 * each slower than the reads timed here. Linux reads /proc/<pid>/stat (clock
 * ticks); macOS asks ps ([[dd-]hh:]mm:ss.cc).
 */
function cpuMsOf(pid) {
    if (process.platform === 'linux') {
        const fields = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
        const after = fields.slice(fields.lastIndexOf(')') + 2).split(' ');
        // utime and stime, the stat line's 14th and 15th fields (11th and 12th after the name).
        return (Number(after[11]) + Number(after[12])) * 1000 / LINUX_CLOCK_TICKS;
    }
    if (process.platform === 'darwin') {
        const text = execFileSync('ps', ['-o', 'time=', '-p', String(pid)], { encoding: 'utf8' }).trim();
        const [days, clock] = text.includes('-') ? text.split('-') : ['0', text];
        const parts = clock.split(':').map(Number);
        const seconds = parts.reduce((total, part) => total * 60 + part, 0);
        if (!Number.isFinite(seconds)) throw new Error('ps answered ' + JSON.stringify(text) + ' for the CPU time of ' + pid);
        return Math.round((Number(days) * 86400 + seconds) * 1000);
    }
    return null;
}
/** sysconf(_SC_CLK_TCK) on every Linux the lane runs on: USER_HZ, which the kernel's ABI fixes at 100. */
const LINUX_CLOCK_TICKS = 100;

/**
 * The key order read between requests (worker.js startKeyOrderBackground):
 * once a page of a WITHOUT ROWID table is shown and the engine has been idle
 * for a moment, it reads that table's key order on the runtime's thread pool,
 * so the first edit after finds it kept (kept: under a quarter of the
 * calibrated first edit, read again over half). Natively, with no transaction
 * open, only in WAL mode: under a rollback journal the read's shared lock
 * would hold another program's commit, so the first edit reads it as before.
 * A request arriving meanwhile stops it (holdKeyOrderBackground) and leaves the
 * session as it was. Each { name, journal, setup?, body(host, dbPath, kept,
 * scanMs), expected }; an outcome's *Ms fields are reported, not compared.
 */
const BACKGROUND_ARMS = [
    {
        name: 'a-first-edit-after-a-page-and-idle-time-finds-the-key-order-read-wal',
        journal: 'WAL',
        body: async (host, dbPath, kept, scanMs) => {
            const page = await outcomeOf(showPage(host, 't'));
            await sleep(settleMs(scanMs));
            const edit = await timedEdit(host, 't', 30, 'a');
            const save = await outcomeOf(host.saveToDisk());
            return { page, edit: edit.outcome, kept: kept(edit.ms), save, file: fileValues(dbPath, "SELECT v FROM t WHERE k = 'k00000030'"), editMs: Math.round(edit.ms) };
        },
        expected: { page: 'ok', edit: 'ok', kept: true, save: 'ok', file: ['a'] }
    },
    {
        name: 'a-first-edit-with-no-idle-time-reads-the-key-order-itself-wal',
        journal: 'WAL',
        body: async (host, dbPath, kept) => {
            const page = await outcomeOf(showPage(host, 't'));
            const edit = await timedEdit(host, 't', 30, 'a');
            const save = await outcomeOf(host.saveToDisk());
            return { page, edit: edit.outcome, kept: kept(edit.ms), save, file: fileValues(dbPath, "SELECT v FROM t WHERE k = 'k00000030'"), editMs: Math.round(edit.ms) };
        },
        expected: { page: 'ok', edit: 'ok', kept: false, save: 'ok', file: ['a'] }
    },
    {
        // Under a rollback journal neither the first page nor the idle time
        // starts a read (only the page's word does, below): the edit reads the
        // key order itself.
        name: 'a-first-edit-under-a-rollback-journal-after-a-page-and-idle-time-reads-the-key-order-itself-delete',
        journal: 'DELETE',
        body: async (host, dbPath, kept, scanMs) => {
            const page = await outcomeOf(showPage(host, 't'));
            await sleep(settleMs(scanMs));
            const edit = await timedEdit(host, 't', 30, 'a');
            const save = await outcomeOf(host.saveToDisk());
            return { page, edit: edit.outcome, kept: kept(edit.ms), save, file: fileValues(dbPath, "SELECT v FROM t WHERE k = 'k00000030'"), editMs: Math.round(edit.ms) };
        },
        expected: { page: 'ok', edit: 'ok', kept: false, save: 'ok', file: ['a'] }
    },
    // Another program committing with a 100 ms busy timeout while the engine
    // is idle after a page: in WAL mode the reads between requests run and no
    // commit waits on them. Under a rollback journal no read runs after a page,
    // and no commit waits.
    ...['WAL', 'DELETE'].map((journal) => ({
        name: 'another-programs-commit-while-the-engine-is-idle-after-a-page-goes-through-' + journal.toLowerCase(),
        journal,
        body: async (host, dbPath, kept, scanMs) => {
            const page = await outcomeOf(showPage(host, 't'));
            const commits = [];
            for (let at = ENGINE_IDLE_MS + 20; at < settleMs(scanMs); at += 60) {
                await sleep(60);
                const db = new DatabaseSync(dbPath);
                try {
                    db.exec('PRAGMA busy_timeout = 100');
                    db.exec('INSERT INTO o (x) VALUES (1)');
                    commits.push('ok');
                } catch (error) {
                    commits.push(BUSY.test(String(error?.message)) ? 'refused for the lock' : String(error?.message).slice(0, 80));
                } finally {
                    db.close();
                }
            }
            return { page, refused: commits.filter((c) => c !== 'ok'), commitCount: commits.length };
        },
        expected: { page: 'ok', refused: [] }
    })),
    // A page read arriving while the engine reads t2's key order between
    // requests, in a session that holds an unsaved edit of t: the read stops,
    // the session and its edit stay (the file shows t's old value until Save),
    // and t's key order stays kept (no schemaGeneration move), as does what
    // the stopped read would have found: t2's is read again once idle.
    // metRunningRead (readMetByThePageRead) shows the page read met the read
    // running and stopped it; the controls send the page read before the read
    // starts and after it ended, where there is none to meet. t2's first page
    // starts its read at once, and a request that stops that read starts it
    // again as it ends (restartNow) while t2 has starts left: during the watch
    // after the page read such a read would run between the lane's pings, as
    // long as they are apart (10-20 ms of CPU at the usual gaps, 40 at 40 ms
    // gaps), which is no read going on. Requests sent back to back first use
    // those starts up, so the read the page read meets is the one between
    // requests, which only the engine's idle time starts.
    ...[['WAL', 'mid-read'], ['DELETE', 'mid-read'], ['WAL', 'before-the-read'], ['WAL', 'after-the-read']].map(([journal, when]) => ({
        name: when === 'mid-read'
            ? 'a-page-read-stops-the-read-between-requests-and-leaves-the-session-' + journal.toLowerCase()
            : 'the-control-a-page-read-' + when + '-between-requests-meets-no-read-' + journal.toLowerCase(),
        journal,
        setup: addT2,
        body: async (host, dbPath, kept, scanMs, hooks) => {
            const first = await outcomeOf(editKey(host, 40, 'a'));
            let t0 = performance.now();
            await showPage(host, 't');
            const quietPageMs = performance.now() - t0;
            const shown = await outcomeOf(showPage(host, 't2'));
            for (let n = 0; n < KEY_ORDER_NOW_STARTS; n++) await host.invoke('ping', []);
            const cpu = hooks.sidecarCpuMs;
            const atShown = cpu();
            await PAGE_READ_AT[when](cpu, atShown, scanMs);
            const beforePage = cpu();
            t0 = performance.now();
            const page = await outcomeOf(showPage(host, 't'));
            const stoppingPageMs = performance.now() - t0;
            const afterPage = cpu();
            const watched = performance.now();
            while (performance.now() - watched < PAUSE_WATCH_MS) {
                await host.invoke('ping', []);
                await sleep(PAUSE_PING_MS);
            }
            const paused = cpu();
            const pauseWatchMs = performance.now() - watched;
            const onFileBefore = fileValues(dbPath, "SELECT v FROM t WHERE k = 'k00000040'");
            const next = await timedEdit(host, 't', 41, 'b');
            const beforeSettle = cpu();
            await sleep(settleMs(scanMs));
            const afterSettle = cpu();
            const t2Edit = await timedEdit(host, 't2', 42, 'c');
            const save = await outcomeOf(host.saveToDisk());
            const met = readMetByThePageRead(atShown, beforePage, afterPage, paused, beforeSettle, afterSettle);
            return {
                first, shown, page, metRunningRead: met.met, onFileBefore, next: next.outcome, kept: kept(next.ms), t2Edit: t2Edit.outcome, t2Kept: kept(t2Edit.ms), save,
                file: fileValues(dbPath, "SELECT v FROM t WHERE k IN ('k00000040', 'k00000041') UNION ALL SELECT v FROM t2 WHERE k = 'k00000042'"),
                ...met.cpu, pauseWatchMs: Math.round(pauseWatchMs), quietPageMs: Math.round(quietPageMs * 10) / 10, stoppingPageMs: Math.round(stoppingPageMs * 10) / 10
            };
        },
        expected: {
            first: 'ok', shown: 'ok', page: 'ok', metRunningRead: process.platform === 'win32' ? 'unmeasured' : when === 'mid-read',
            onFileBefore: ['v40'], next: 'ok', kept: true, t2Edit: 'ok', t2Kept: true, save: 'ok', file: ['a', 'b', 'c']
        }
    })),
    // Another program relabels t3's key NOCASE (moving schema_version) while
    // the engine reads its key order under BINARY between requests: in order
    // as read, but not kept, so the edit of 'A' reads it again under NOCASE,
    // where 'A' and 'a' are twins, and is refused.
    {
        name: 'another-programs-relabel-during-the-read-between-requests-is-not-kept-wal',
        journal: 'WAL',
        setup: addT3,
        body: async (host, dbPath, kept, scanMs) => {
            const page = await outcomeOf(host.invoke('fetchTableData', ['t3', { columns: ['rowid', 'k', 'v'], limit: 100, offset: 0 }]));
            await sleep(ENGINE_IDLE_MS + Math.round(scanMs / 4));
            const other = new DatabaseSync(dbPath, { defensive: false });
            let relabel;
            try {
                other.exec('PRAGMA busy_timeout = 5000');
                const version = Number(other.prepare('PRAGMA schema_version').get().schema_version);
                other.exec(`BEGIN; PRAGMA writable_schema = ON;
                    UPDATE sqlite_schema SET sql = 'CREATE TABLE t3 (k TEXT, v TEXT, PRIMARY KEY (k COLLATE NOCASE)) WITHOUT ROWID' WHERE name = 't3';
                    PRAGMA schema_version = ${version + 1}; PRAGMA writable_schema = OFF; COMMIT;`);
                relabel = 'ok';
            } catch (error) {
                relabel = String(error?.message).slice(0, 80);
            } finally {
                other.close();
            }
            await sleep(settleMs(scanMs));
            const t0 = performance.now();
            const edit = await outcomeOf(host.invoke('updateCellBatch', ['t3', [{ rowId: keyAs('A'), column: 'v', value: 'edited' }], 'Edit 1 cell', EDIT_LIMIT]));
            const editMs = performance.now() - t0;
            return { page, relabel, edit: /not in primary-key order/.test(edit) ? 'refused: not in key order' : edit, editMs: Math.round(editMs) };
        },
        expected: { page: 'ok', relabel: 'ok', edit: 'refused: not in key order' }
    },
    // Another program holding an exclusive lock while the engine is idle after
    // a page whose key order its first page read, and a request every 150 ms
    // (the engine is idle 100 ms before it reads). Under a rollback journal a
    // ping's SELECT 1 meets the lock in the shim's column probe (probeStamp
    // reads the schema cookie), waits out the sidecar's lock wait once and
    // answers false, as on 0.4.1 (measured on macOS: 657-716 ms); it waits no
    // longer, since nothing between requests reads that table again with no
    // transaction open, nor any table a page did not just show or the page did
    // not name (keyOrderBackgroundCandidate), nor waits for a lock (runQuietly).
    // What one wait takes is the platform's: on Windows SQLite tries the
    // pending byte three times, 1 ms apart, at every lock attempt the busy
    // handler makes, and the system timer rounds each sleep up. So the bound is
    // the sidecar lane's ceiling (singleWaitCeiling) on one wait timed beside
    // the pings, under the same lock, on a connection of the lane's own with
    // the sidecar's busy timeout (timeOneLockWait); two waits exceed it. In WAL
    // mode the lock holds no reader and a ping answers at once.
    ...['WAL', 'DELETE'].map((journal) => ({
        name: 'a-request-while-another-program-holds-an-exclusive-lock-waits-no-longer-than-the-lock-wait-' + journal.toLowerCase(),
        journal,
        body: async (host, dbPath, kept, scanMs) => {
            const page = await outcomeOf(showPage(host, 't'));
            await sleep(settleMs(scanMs));
            const other = new DatabaseSync(dbPath);
            const pings = [];
            let oneWait = null;
            try {
                other.exec("BEGIN EXCLUSIVE; INSERT INTO o (x) VALUES ('held')");
                for (let i = 0; i < 6; i++) {
                    await sleep(150);
                    const t0 = performance.now();
                    const answer = await outcomeOf(host.invoke('ping', []));
                    pings.push({ answer, ms: performance.now() - t0 });
                }
                if (journal === 'DELETE') oneWait = timeOneLockWait(dbPath);
                other.exec('ROLLBACK');
            } finally {
                other.close();
            }
            const slowestMs = Math.max(...pings.map((p) => p.ms));
            const bound = journal === 'WAL' ? 100 : singleWaitCeiling(Math.max(SIDECAR_LOCK_WAIT_MS, oneWait.ms));
            return {
                page, answers: [...new Set(pings.map((p) => p.answer))], withinBound: slowestMs < bound,
                ...(oneWait === null ? {} : { controlRefused: oneWait.refused, oneWaitMs: Math.round(oneWait.ms) }),
                slowestMs: Math.round(slowestMs * 10) / 10
            };
        },
        expected: { page: 'ok', answers: ['ok'], withinBound: true, ...(journal === 'DELETE' ? { controlRefused: true } : {}) }
    })),
    // The same lock taken by another program (with a busy timeout, so it waits
    // for the shared lock a read holds) while a first page's read runs, or
    // under a rollback journal, where a first page starts none, the read of
    // the page's word ('in-flight': asked before the count the page sends,
    // which then meets it; under a rollback journal it waits out the lock wait
    // and is refused, as on 0.4.1), or while that read runs again after the
    // count stopped it ('restarting': the first request goes 20 ms after the
    // lock is asked for, and under a rollback journal the lock lands only after
    // it was sent, since the restarted read's shared lock held it off). Each
    // request waits at most one lock wait: a read started again meets the lock
    // with no wait (runQuietly), and nothing waits behind it. The bound is the
    // settled arm's: the ceiling on one wait timed under the same lock
    // (timeOneLockWait).
    ...['WAL', 'DELETE'].flatMap((journal) => ['in-flight', 'restarting'].map((when) => ({
        name: journal === 'WAL'
            ? 'a-request-under-an-exclusive-lock-taken-while-a-first-pages-read-is-' + when + '-waits-no-longer-than-the-lock-wait-wal'
            : 'a-request-under-an-exclusive-lock-taken-while-the-words-read-is-' + when + '-waits-no-longer-than-the-lock-wait-delete',
        journal,
        body: async (host, dbPath) => {
            const holder = startHolder(dbPath);
            const ready = await holder.ask('ready');
            const timed = [];
            const time = async (what, call) => {
                const t0 = performance.now();
                const answer = await outcomeOf(call());
                timed.push({ what, answer: BUSY.test(String(answer)) ? 'refused: locked' : answer, ms: performance.now() - t0 });
            };
            try {
                const page = await outcomeOf(showPage(host, 't'));
                if (journal === 'DELETE') await tellAhead(host, 't');
                let heldAt = null;
                const askHold = () => holder.ask('hold 5000').then((held) => {
                    heldAt = performance.now();
                    return held;
                });
                let holding = when === 'in-flight' ? askHold() : null;
                await sleep(16);
                await time('count', () => host.invoke('fetchTableCount', ['t', {}]));
                holding ??= askHold();
                await sleep(20);
                const firstPingAt = performance.now();
                await time('ping', () => host.invoke('ping', []));
                for (let i = 0; i < 3; i++) {
                    await sleep(150);
                    await time('ping', () => host.invoke('ping', []));
                }
                const held = await holding;
                const oneWait = journal === 'DELETE' && held.held === true ? timeOneLockWait(dbPath) : null;
                const released = await holder.ask('release');
                const slowestMs = Math.max(...timed.map((t) => t.ms));
                const bound = journal === 'WAL' ? 100 : singleWaitCeiling(Math.max(SIDECAR_LOCK_WAIT_MS, oneWait?.ms ?? 0));
                return {
                    ready: ready.ready, page, held: held.held, released: released.released,
                    count: timed[0].answer, pings: [...new Set(timed.slice(1).map((t) => t.answer))], withinBound: slowestMs < bound,
                    ...(journal === 'DELETE' && when === 'restarting' ? { lockLandedAfterTheFirstRequest: heldAt > firstPingAt } : {}),
                    ...(oneWait === null ? {} : { controlRefused: oneWait.refused, oneWaitMs: Math.round(oneWait.ms) }),
                    slowestMs: Math.round(slowestMs * 10) / 10, holderWaitedMs: Math.round(held.waitedMs ?? -1),
                    heldAfterTheFirstRequestMs: Math.round(heldAt - firstPingAt)
                };
            } finally {
                await holder.close();
            }
        },
        expected: {
            ready: true, page: 'ok', held: true, released: true,
            count: journal === 'DELETE' && when === 'in-flight' ? 'refused: locked' : 'ok', pings: ['ok'], withinBound: true,
            ...(journal === 'DELETE' && when === 'restarting' ? { lockLandedAfterTheFirstRequest: true } : {}),
            ...(journal === 'DELETE' ? { controlRefused: true } : {})
        }
    }))),

    // A replay joins a read between requests only when its entry writes the
    // table being read (worker.js historyEntryTables): an undo of another
    // table's edit stops the read, as any other request does.
    {
        name: 'an-undo-of-another-tables-edit-during-a-read-between-requests-is-not-held-by-it-wal',
        journal: 'WAL',
        body: async (host, dbPath, kept, scanMs) => {
            const first = await outcomeOf(editRow(host, 3, 'edited'));
            await showPage(host, 't');
            await sleep(ENGINE_IDLE_MS + Math.round(scanMs / 4));
            const t0 = performance.now();
            const undo = await outcomeOf(host.invoke('triggerUndo', []));
            const undoMs = performance.now() - t0;
            const save = await outcomeOf(host.saveToDisk());
            return { first, undo, notHeld: undoMs < scanMs / 4, save, file: fileValues(dbPath, 'SELECT v FROM r WHERE id = 3'), undoMs: Math.round(undoMs) };
        },
        expected: { first: 'ok', undo: 'ok', notHeld: true, save: 'ok', file: ['v3'] }
    },

    // In WAL mode a table's first page starts the read of its key order as
    // its message ends (worker.js noteKeyOrderFirstShown), and the count the
    // page sends one frame later, which stops that read, starts it again as it
    // ends (keyOrderBackground.restartNow). Told by the reads started, not by
    // time: the sidecar takes CPU time within AT_ONCE_WATCH_MS of the page and
    // its count, before the engine's idle time could start one. The edit, once
    // that CPU time stands still, finds the key order kept. Under a rollback
    // journal neither starts a read: no such CPU time, another program's write
    // with no wait goes through 20 ms after the count (no shared lock held; on
    // every platform), and the edit reads the key order itself. Where the CPU
    // time cannot be read (Windows), the edit after the settle time.
    ...['WAL', 'DELETE'].map((journal) => ({
        name: journal === 'WAL' ? 'a-first-page-and-its-count-read-the-key-order-at-once-wal' : 'a-first-page-and-its-count-start-no-read-under-a-rollback-journal-delete',
        journal,
        body: async (host, dbPath, kept, scanMs, hooks) => {
            const cpu = cpuMeasured ? hooks.sidecarCpuMs : () => null;
            const opened = await openTable(host, 't');
            const atOpen = cpu();
            const outside = journal === 'DELETE' ? outsideWriteAfter(dbPath, Math.min(20, Math.round(scanMs / 4))) : null;
            await sleep(AT_ONCE_WATCH_MS);
            const watched = cpu();
            await untilCpu(cpu, atOpen, (used, quietMs) => used >= READ_CPU_MS && quietMs >= READ_ENDED_QUIET_MS, settleMs(scanMs));
            const edit = await timedEdit(host, 't', 30, 'a');
            const save = await outcomeOf(host.saveToDisk());
            return {
                opened, readAtOnce: atOpen === null ? 'unmeasured' : watched - atOpen >= READ_CPU_MS,
                ...(outside === null ? {} : { outsideWriteRefused: !(await outside) }),
                edit: edit.outcome, kept: kept(edit.ms), save, file: fileValues(dbPath, "SELECT v FROM t WHERE k = 'k00000030'"),
                readCpuAtOnceMs: atOpen === null ? null : watched - atOpen, editMs: Math.round(edit.ms)
            };
        },
        expected: {
            opened: 'ok', readAtOnce: cpuMeasured ? journal === 'WAL' : 'unmeasured', ...(journal === 'DELETE' ? { outsideWriteRefused: false } : {}),
            edit: 'ok', kept: journal === 'WAL', save: 'ok', file: ['a']
        }
    })),
    // That read with no transaction open holds for a write only while no other
    // program committed since (data_version): after such a commit the edit
    // reads the key order again, under its lock. (Under a rollback journal the
    // word's read: the-word-leaves-no-lock-and-another-programs-commit-after-its-read-is-read-again-delete.)
    ...['WAL'].map((journal) => ({
        name: 'another-programs-commit-after-a-first-pages-read-is-read-again-' + journal.toLowerCase(),
        journal,
        body: async (host, dbPath, kept, scanMs) => {
            const opened = await openTable(host, 't');
            await sleep(settleMs(scanMs));
            const outside = outsideWriteGoesThrough(dbPath);
            const edit = await timedEdit(host, 't', 30, 'a');
            const save = await outcomeOf(host.saveToDisk());
            return { opened, outside, edit: edit.outcome, kept: kept(edit.ms), save, file: fileValues(dbPath, "SELECT v FROM t WHERE k = 'k00000030'"), editMs: Math.round(edit.ms) };
        },
        expected: { opened: 'ok', outside: true, edit: 'ok', kept: false, save: 'ok', file: ['a'] }
    })),
    // Under a rollback journal a first page starts no read, so no shared lock
    // outlives its message: another program's write with no lock wait goes
    // through a third of a read's time after it, as after it.
    {
        name: 'another-programs-write-with-no-wait-after-a-first-page-goes-through-under-a-rollback-journal-delete',
        journal: 'DELETE',
        body: async (host, dbPath, kept, scanMs) => {
            const page = await outcomeOf(showPage(host, 't'));
            const during = await outsideWriteAfter(dbPath, Math.round(scanMs / 3));
            await sleep(settleMs(scanMs));
            const after = outsideWriteGoesThrough(dbPath);
            const edit = await timedEdit(host, 't', 30, 'a');
            const save = await outcomeOf(host.saveToDisk());
            return { page, during, after, edit: edit.outcome, save, file: fileValues(dbPath, "SELECT v FROM t WHERE k = 'k00000030'"), editMs: Math.round(edit.ms) };
        },
        expected: { page: 'ok', during: true, after: true, edit: 'ok', save: 'ok', file: ['a'] }
    },

    // The page's word that a table is about to be edited (worker.js
    // startKeyOrderRead): the read of its key order starts at once, under a
    // rollback journal too (KEY_ORDER_NOW_STARTS times a table per connection), changes no session
    // state, and holds for a write only while no other program committed since
    // it read (data_version), else the write reads it again under its lock.
    {
        name: 'an-edit-told-ahead-under-a-rollback-journal-finds-the-key-order-read-delete',
        journal: 'DELETE',
        body: async (host, dbPath, kept, scanMs) => {
            const page = await outcomeOf(showPage(host, 't'));
            const told = await tellAhead(host, 't');
            await sleep(settleMs(scanMs));
            const edit = await timedEdit(host, 't', 30, 'a');
            const save = await outcomeOf(host.saveToDisk());
            return { page, told, edit: edit.outcome, kept: kept(edit.ms), save, file: fileValues(dbPath, "SELECT v FROM t WHERE k = 'k00000030'"), editMs: Math.round(edit.ms) };
        },
        expected: { page: 'ok', told: true, edit: 'ok', kept: true, save: 'ok', file: ['a'] }
    },
    {
        // Under a rollback journal the first word's read is the first of a
        // table's three reads (worker.js KEY_ORDER_NOW_STARTS; a first page
        // starts none there); each word after a schema statement dropped the
        // key order starts one more, and the fourth starts none.
        name: 'the-reads-of-a-table-are-bounded-per-connection-under-a-rollback-journal-delete',
        journal: 'DELETE',
        body: async (host, dbPath, kept, scanMs) => {
            await showPage(host, 't');
            const told = [await tellAhead(host, 't')];
            await sleep(settleMs(scanMs));
            const edits = [await timedEdit(host, 't', 30, 'a')];
            const saves = [await outcomeOf(host.saveToDisk())];
            for (const [i, value] of ['b', 'c', 'd'].entries()) {
                // A schema statement drops the key order; saved, no transaction is open.
                saves.push(await outcomeOf(host.invoke('runConsole', ['CREATE TABLE z' + i + ' (a)', {}])));
                saves.push(await outcomeOf(host.saveToDisk()));
                await showPage(host, 't');
                told.push(await tellAhead(host, 't'));
                await sleep(settleMs(scanMs));
                edits.push(await timedEdit(host, 't', 31 + i, value));
                saves.push(await outcomeOf(host.saveToDisk()));
            }
            return {
                told, edits: edits.map((edit) => edit.outcome), kept: edits.map((edit) => kept(edit.ms)), saves: [...new Set(saves)],
                file: fileValues(dbPath, "SELECT v FROM t WHERE k IN ('k00000030', 'k00000031', 'k00000032', 'k00000033') ORDER BY k"),
                editMs: edits.map((edit) => Math.round(edit.ms))
            };
        },
        expected: {
            told: [true, true, true, true], edits: ['ok', 'ok', 'ok', 'ok'], kept: [true, true, true, false], saves: ['ok'], file: ['a', 'b', 'c', 'd']
        }
    },
    ...['WAL', 'DELETE'].map((journal) => ({
        name: 'the-word-leaves-no-lock-and-another-programs-commit-after-its-read-is-read-again-' + journal.toLowerCase(),
        journal,
        body: async (host, dbPath, kept, scanMs) => {
            await showPage(host, 't');
            const told = await tellAhead(host, 't');
            await sleep(settleMs(scanMs));
            const lock = outsideCanTakeTheLock(dbPath);
            const outside = outsideWriteGoesThrough(dbPath);
            const edit = await timedEdit(host, 't', 30, 'a');
            const save = await outcomeOf(host.saveToDisk());
            return { told, lock, outside, edit: edit.outcome, kept: kept(edit.ms), save, file: fileValues(dbPath, "SELECT v FROM t WHERE k = 'k00000030'"), editMs: Math.round(edit.ms) };
        },
        expected: { told: true, lock: true, outside: true, edit: 'ok', kept: false, save: 'ok', file: ['a'] }
    })),
    {
        // The word does not read again a key order a first page read before
        // another program committed: the edit does, under its lock. (A first
        // page starts that read in WAL mode only.)
        name: 'another-programs-commit-between-a-first-pages-read-and-the-word-is-read-again-by-the-edit-wal',
        journal: 'WAL',
        body: async (host, dbPath, kept, scanMs) => {
            await showPage(host, 't');
            await sleep(settleMs(scanMs));
            const outside = outsideWriteGoesThrough(dbPath);
            const told = await tellAhead(host, 't');
            await sleep(settleMs(scanMs));
            const edit = await timedEdit(host, 't', 30, 'a');
            const save = await outcomeOf(host.saveToDisk());
            return { outside, told, edit: edit.outcome, kept: kept(edit.ms), save, file: fileValues(dbPath, "SELECT v FROM t WHERE k = 'k00000030'"), editMs: Math.round(edit.ms) };
        },
        expected: { outside: true, told: true, edit: 'ok', kept: false, save: 'ok', file: ['a'] }
    },
    {
        // WAL: another program commits while the read runs, which the read's
        // snapshot does not see; the edit reads it again.
        name: 'another-programs-commit-during-the-words-read-is-read-again-wal',
        journal: 'WAL',
        body: async (host, dbPath, kept, scanMs) => {
            await showPage(host, 't');
            const told = await tellAhead(host, 't');
            const outside = await outsideWriteAfter(dbPath, Math.round(scanMs / 3));
            await sleep(settleMs(scanMs));
            const edit = await timedEdit(host, 't', 30, 'a');
            const save = await outcomeOf(host.saveToDisk());
            return { told, outside, edit: edit.outcome, kept: kept(edit.ms), save, file: fileValues(dbPath, "SELECT v FROM t WHERE k = 'k00000030'"), editMs: Math.round(edit.ms) };
        },
        expected: { told: true, outside: true, edit: 'ok', kept: false, save: 'ok', file: ['a'] }
    },
    {
        // Under a rollback journal the read holds the shared lock while it
        // runs: another program's write with no lock wait is refused then, as
        // during an edit's own read, and goes through once it ends.
        name: 'another-programs-write-with-no-wait-during-the-words-read-meets-its-shared-lock-delete',
        journal: 'DELETE',
        body: async (host, dbPath, kept, scanMs) => {
            await showPage(host, 't');
            const told = await tellAhead(host, 't');
            const during = await outsideWriteAfter(dbPath, Math.round(scanMs / 3));
            await sleep(settleMs(scanMs));
            const after = outsideWriteGoesThrough(dbPath);
            const edit = await timedEdit(host, 't', 30, 'a');
            const save = await outcomeOf(host.saveToDisk());
            return { told, during, after, edit: edit.outcome, save, file: fileValues(dbPath, "SELECT v FROM t WHERE k = 'k00000030'"), editMs: Math.round(edit.ms) };
        },
        expected: { told: true, during: false, after: true, edit: 'ok', save: 'ok', file: ['a'] }
    },
    // The same word while its read runs is answered without stopping it: the
    // read goes on after the answer, it is the one read of t (its CPU time is
    // one whole read's: stopped, it would start again and take more, or under
    // a rollback journal, where a table's reads are bounded per connection
    // (worker.js KEY_ORDER_NOW_STARTS), use up its starts), and the
    // edit after it ends finds the key order kept. The second word goes once
    // the read has taken SAME_WORD_AT of a whole read's CPU (wholeReadCpuMs).
    ...['WAL', 'DELETE'].map((journal) => ({
        name: 'the-same-word-during-its-read-leaves-the-read-running-' + journal.toLowerCase(),
        journal,
        setup: addT2,
        share: 'oneWholeRead',
        body: async (host, dbPath, kept, scanMs, hooks) => {
            const cpu = hooks.sidecarCpuMs;
            const whole = await wholeReadCpuMs(host, cpu);
            await showPage(host, 't');
            const atWord = cpu();
            const told = await tellAhead(host, 't');
            await untilCpu(cpu, atWord, (used) => used >= SAME_WORD_AT * whole, Math.round(scanMs * 0.8));
            const beforeAgain = cpu();
            const t0 = performance.now();
            const again = await tellAhead(host, 't');
            const againMs = performance.now() - t0;
            const afterAgain = cpu();
            await untilCpu(cpu, afterAgain, (used, quietMs) => quietMs >= READ_ENDED_QUIET_MS, Math.round(scanMs * 0.55));
            const ended = cpu();
            const edit = await timedEdit(host, 't', 30, 'a');
            const afterEdit = cpu();
            const save = await outcomeOf(host.saveToDisk());
            const measured = whole !== null;
            return {
                told, again,
                answeredWhileReading: measured ? beforeAgain - atWord >= 2 * READ_CPU_MS && ended - afterAgain >= READ_CPU_MS : 'unmeasured',
                oneWholeRead: measured ? ended - atWord >= ONE_READ_SHARE[0] * whole && ended - atWord <= ONE_READ_SHARE[1] * whole : 'unmeasured',
                edit: edit.outcome, kept: measured ? keptByCpu(afterEdit - ended, whole) : kept(edit.ms), save,
                file: fileValues(dbPath, "SELECT v FROM t WHERE k = 'k00000030'"),
                ...(measured ? { wholeReadCpuMs: whole, readCpuBeforeWordMs: beforeAgain - atWord, readCpuAfterWordMs: ended - afterAgain, editCpuMs: afterEdit - ended } : {}),
                againMs: Math.round(againMs), editMs: Math.round(edit.ms)
            };
        },
        expected: {
            told: true, again: true, answeredWhileReading: cpuMeasured || 'unmeasured', oneWholeRead: cpuMeasured || 'unmeasured',
            edit: 'ok', kept: true, save: 'ok', file: ['a']
        }
    })),
    // The page's edit of a cell reads the cell's metadata by key first
    // (desktop-api.js updateCell): sent while the word's read runs (once it
    // has taken JOIN_AT of a whole read's CPU), it waits for that read to end
    // rather than stop it and read the table again: the read goes on, and the
    // CPU the metadata read takes is what the read had left, not a whole read.
    ...['WAL', 'DELETE'].map((journal) => ({
        name: 'a-cell-metadata-read-during-the-words-read-joins-it-' + journal.toLowerCase(),
        journal,
        setup: addT2,
        share: 'joined',
        body: async (host, dbPath, kept, scanMs, hooks) => {
            const cpu = hooks.sidecarCpuMs;
            const whole = await wholeReadCpuMs(host, cpu);
            await showPage(host, 't');
            const atWord = cpu();
            const told = await tellAhead(host, 't');
            await untilCpu(cpu, atWord, (used) => used >= JOIN_AT * whole, Math.round(scanMs / 2));
            const beforeMeta = cpu();
            const t0 = performance.now();
            const meta = await outcomeOf(host.invoke('getCellMetadata', [{ table: 't', rowId: keyOf(30), column: 'v' }]));
            const metaMs = performance.now() - t0;
            const afterMeta = cpu();
            const edit = await timedEdit(host, 't', 30, 'a');
            const afterEdit = cpu();
            const save = await outcomeOf(host.saveToDisk());
            const measured = whole !== null;
            return {
                told, meta,
                joined: measured
                    ? beforeMeta - atWord >= 2 * READ_CPU_MS && afterMeta - beforeMeta >= READ_CPU_MS && afterMeta - beforeMeta <= JOINED_SHARE * whole
                    : metaMs < scanMs * 0.75,
                edit: edit.outcome, kept: measured ? keptByCpu(afterEdit - afterMeta, whole) : kept(edit.ms), save,
                file: fileValues(dbPath, "SELECT v FROM t WHERE k = 'k00000030'"),
                ...(measured ? { wholeReadCpuMs: whole, readCpuBeforeMetaMs: beforeMeta - atWord, metaCpuMs: afterMeta - beforeMeta, editCpuMs: afterEdit - afterMeta } : {}),
                metaMs: Math.round(metaMs), editMs: Math.round(edit.ms)
            };
        },
        expected: { told: true, meta: 'ok', joined: true, edit: 'ok', kept: true, save: 'ok', file: ['a'] }
    })),
    ...['WAL', 'DELETE'].map((journal) => ({
        // The host's BEGIN and the edit sent right after the word join its read.
        name: 'an-edit-right-after-the-word-joins-its-read-' + journal.toLowerCase(),
        journal,
        body: async (host, dbPath) => {
            await showPage(host, 't');
            const told = await tellAhead(host, 't');
            const edit = await timedEdit(host, 't', 30, 'a');
            const again = await timedEdit(host, 't', 31, 'b');
            const save = await outcomeOf(host.saveToDisk());
            return { told, edit: edit.outcome, again: again.outcome, save, file: fileValues(dbPath, "SELECT v FROM t WHERE k IN ('k00000030', 'k00000031') ORDER BY k"), editMs: Math.round(edit.ms), againMs: Math.round(again.ms) };
        },
        expected: { told: true, edit: 'ok', again: 'ok', save: 'ok', file: ['a', 'b'] }
    })),
    // Another program's commits after the word's read leave A and a twins
    // under the key. The edit compares data_version once it holds the lock,
    // finds that another program committed, reads the key order again and
    // refuses.
    ...['WAL', 'DELETE'].map((journal) => ({
        name: 'twins-another-program-made-after-the-words-read-are-refused-' + journal.toLowerCase(),
        journal,
        setup: (dbPath) => {
            const db = new DatabaseSync(dbPath);
            db.exec("CREATE TABLE f (a TEXT, v TEXT, PRIMARY KEY (a COLLATE NOCASE)) WITHOUT ROWID; INSERT INTO f VALUES ('A', 'upper A'), ('b', 'lower b')");
            db.close();
        },
        body: async (host, dbPath) => {
            await host.invoke('fetchTableData', ['f', { columns: ['rowid', 'a', 'v'], limit: 100, offset: 0 }]);
            const told = await tellAhead(host, 'f');
            await sleep(ENGINE_IDLE_MS * 3);
            const relabel = (collation) => "PRAGMA writable_schema = ON; UPDATE sqlite_schema SET sql = 'CREATE TABLE f (a TEXT, v TEXT, PRIMARY KEY (a" +
                collation + ")) WITHOUT ROWID' WHERE name = 'f'; PRAGMA writable_schema = OFF;";
            for (const sql of [relabel(''), "INSERT INTO f VALUES ('a', 'lower a')", relabel(' COLLATE NOCASE')]) {
                const other = new DatabaseSync(dbPath, { defensive: false });
                try {
                    other.exec('PRAGMA busy_timeout = 5000');
                    other.exec(sql);
                } finally {
                    other.close();
                }
            }
            const edit = await outcomeOf(host.invoke('updateCellBatch', ['f', [{ rowId: encodePrimaryKeyRecordId([{ identifier: 'a', declaredType: 'TEXT', position: 1 }], ['A']), column: 'v', value: 'edited' }], 'Edit 1 cell', EDIT_LIMIT]));
            const save = await outcomeOf(host.saveToDisk());
            return {
                told, edit: /row not in PRIMARY KEY order/.test(edit) || edit, save,
                file: fileValues(dbPath, "SELECT a || '=' || v FROM f ORDER BY CAST(a AS BLOB)")
            };
        },
        expected: { told: true, edit: true, save: 'ok', file: ['A=upper A', 'a=lower a', 'b=lower b'] }
    }))
];

/** 'ok', or the refusal a frame's answer carries. */
const answerOf = (reply) => (reply.success ? 'ok' : 'refused: ' + String(reply.errorMessage).slice(0, 120));
/** answerOf for a console run, whose answer succeeds with the error of the statement that failed in its data. */
const consoleAnswerOf = (reply) => (reply.success && reply.data?.error !== undefined ? 'refused: ' + String(reply.data.error).slice(0, 120) : answerOf(reply));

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

/** Whether another program can write the file at once (no wait for a lock): a row of o, or sql. */
function outsideWriteGoesThrough(dbPath, sql = 'INSERT INTO o (x) VALUES (-1)') {
    const db = new DatabaseSync(dbPath);
    try {
        db.exec('PRAGMA busy_timeout = 0');
        db.exec(sql);
        return true;
    } catch (error) {
        return BUSY.test(String(error?.message)) ? false : 'error: ' + String(error?.message).slice(0, 80);
    } finally {
        db.close();
    }
}

/**
 * change(), run while another program holds the write lock (BEGIN IMMEDIATE
 * and a row of o, not committed), which then ends its transaction with end:
 * ROLLBACK, or statements that end with COMMIT.
 */
async function underAnotherProgramsLock(dbPath, change, end) {
    const db = new DatabaseSync(dbPath);
    try {
        db.exec('BEGIN IMMEDIATE; INSERT INTO o (x) VALUES (-2)');
        try {
            return await change();
        } finally {
            db.exec(end);
        }
    } finally {
        db.close();
    }
}

/** change(), run while another program has a read of the file open. */
async function whileAnotherProgramReads(dbPath, change) {
    const db = new DatabaseSync(dbPath);
    try {
        db.exec('BEGIN');
        db.prepare('SELECT count(*) FROM o').get();
        return await change();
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
/**
 * Whether the sidecar of `session` reads a table's key order during the next
 * `windowMs`: under a rollback journal another program's exclusive lock with
 * no wait, tried every `everyMs` from `everyMs` on, is refused while it does
 * (the read's shared lock), and where the CPU time can be read the sidecar
 * takes READ_CPU_MS or more of it. The tries write nothing: one that commits
 * after a read ended inside the window has the next edit read the key order
 * again, and the arms check that it was kept. NO_READ_WATCH_MS covers a read
 * started once the engine has been idle (ENGINE_IDLE_MS) as well as one started
 * at once.
 */
async function readsDuringTheWatch(session, dbPath, windowMs, everyMs) {
    const cpu = () => (cpuMeasured ? cpuMsOf(session.child.pid) : null);
    const before = cpu();
    const end = performance.now() + windowMs;
    let refused = 0;
    for (let at = performance.now() + everyMs; at <= end; at += everyMs) {
        await sleep(Math.max(0, at - performance.now()));
        if (!outsideWriteGoesThrough(dbPath, 'BEGIN EXCLUSIVE; ROLLBACK')) refused += 1;
    }
    await sleep(Math.max(0, end - performance.now()));
    const after = cpu();
    return { outsideWritesRefused: refused > 0, cpu: before === null ? 'unmeasured' : after - before >= READ_CPU_MS ? 'reading' : 'idle' };
}
const NO_READ_WATCH_MS = 400;
/** Long enough for a read the word started to take READ_CPU_MS of CPU on a loaded machine (the CPU time moves in 10 ms steps on macOS). */
const WORD_READ_WATCH_MS = 150;
const NO_READ = { outsideWritesRefused: false, cpu: cpuMeasured ? 'idle' : 'unmeasured' };
const READING = { outsideWritesRefused: true, cpu: cpuMeasured ? 'reading' : 'unmeasured' };
const valueOf = (reply) => (reply.success ? reply.data : 'refused: ' + String(reply.errorMessage).slice(0, 120));

/** Until the sidecar of `session` has read t's key order after its first page (its CPU time stands still), or 1.5 s. */
async function untilTheFirstPagesReadEnded(session) {
    const cpu = () => (cpuMeasured ? cpuMsOf(session.child.pid) : null);
    await untilCpu(cpu, cpu(), (used, quietMs) => used >= READ_CPU_MS && quietMs >= READ_ENDED_QUIET_MS, 1500);
}

const FRAME_ARMS = [
    // A first page on a sidecar with nothing watched, read or scheduled: the
    // frame starts idle and is dispatched with no hold (native-host.js
    // __sqliteExplorerBackgroundIdle), and ends with the page's table watched
    // and its read due, so the frame's end asks again and does what a release
    // does, with no hold to give back (__sqliteExplorerAfterIdleFrame): in WAL
    // mode the read starts at once, with no count or other frame after it; a
    // request during the read still stops it, it starts again after
    // (restartNow), and the edit once it ended finds the key order kept (the
    // sidecar spends no read's CPU time on it). Under a rollback journal no read
    // starts, at once or once the engine has been idle (NO_READ_WATCH_MS covers
    // both), and the edit reads the key order itself.
    ...['WAL', 'DELETE'].map((journal) => [journal === 'WAL' ? 'a-first-page-alone-on-an-idle-sidecar-starts-its-read-at-once-wal' : 'a-first-page-and-the-idle-time-start-no-read-under-a-rollback-journal-delete', journal, async (send, dbPath, writer, session) => {
        const cpu = () => (cpuMeasured ? cpuMsOf(session.child.pid) : null);
        const page = answerOf(await send('fetchTableData', ['t', { columns: ['rowid', 'k', 'v'], limit: 100, offset: 0 }]));
        const atPage = await readsDuringTheWatch(session, dbPath, journal === 'WAL' ? 60 : NO_READ_WATCH_MS, journal === 'WAL' ? 20 : 25);
        const ping = answerOf(await send('ping', []));
        await untilTheFirstPagesReadEnded(session);
        const before = cpu();
        const edit = answerOf(await send('updateCellBatch', cellEditArgs('t', [{ rowId: keyOf(30), column: 'v', value: 'a' }]), { inSession: true }));
        const editCpuMs = before === null ? null : cpu() - before;
        return { page, atPage, ping, edit, kept: editCpuMs === null ? 'unmeasured' : editCpuMs < READ_CPU_MS, editCpuMs };
    }, {
        page: 'ok',
        atPage: journal === 'DELETE' ? NO_READ : { outsideWritesRefused: false, cpu: cpuMeasured ? 'reading' : 'unmeasured' },
        ping: 'ok', edit: 'ok', kept: cpuMeasured ? journal === 'WAL' : 'unmeasured'
    }]),
    // Under a rollback journal the page's word alone starts the read: none at
    // the first page or in the idle time after it, then the word's, and the
    // edit once it ended finds the key order kept.
    ['under-a-rollback-journal-the-word-alone-starts-the-read-delete', 'DELETE', async (send, dbPath, writer, session) => {
        const cpu = () => (cpuMeasured ? cpuMsOf(session.child.pid) : null);
        const page = answerOf(await send('fetchTableData', ['t', { columns: ['rowid', 'k', 'v'], limit: 100, offset: 0 }]));
        const atPage = await readsDuringTheWatch(session, dbPath, NO_READ_WATCH_MS, 25);
        const word = valueOf(await send('startKeyOrderRead', ['t']));
        const atWord = await readsDuringTheWatch(session, dbPath, WORD_READ_WATCH_MS, 25);
        await untilTheFirstPagesReadEnded(session);
        const before = cpu();
        const edit = answerOf(await send('updateCellBatch', cellEditArgs('t', [{ rowId: keyOf(30), column: 'v', value: 'a' }]), { inSession: true }));
        const editCpuMs = before === null ? null : cpu() - before;
        return { page, atPage, word, atWord, edit, kept: editCpuMs === null ? 'unmeasured' : editCpuMs < READ_CPU_MS, editCpuMs };
    }, { page: 'ok', atPage: NO_READ, word: true, atWord: READING, edit: 'ok', kept: cpuMeasured ? true : 'unmeasured' }],
    // A request that stops the word's read (the page's count, which does not
    // join it) starts it again as it ends under a rollback journal too
    // (restartNow; worker.js keyOrderBackground.restartWord), within the
    // table's starts: the read runs again after the count, ends, and the edit
    // after it finds the key order kept. The count goes once the word's read
    // has taken twice READ_CPU_MS of CPU (stoppedMidRead).
    ['a-request-that-stops-the-words-read-starts-it-again-under-a-rollback-journal-delete', 'DELETE', async (send, dbPath, writer, session) => {
        const cpu = () => (cpuMeasured ? cpuMsOf(session.child.pid) : null);
        const page = answerOf(await send('fetchTableData', ['t', { columns: ['rowid', 'k', 'v'], limit: 100, offset: 0 }]));
        const atWord = cpu();
        const word = valueOf(await send('startKeyOrderRead', ['t']));
        await untilCpu(cpu, atWord, (used) => used >= 2 * READ_CPU_MS, ENGINE_IDLE_MS);
        const beforeCount = cpu();
        const count = answerOf(await send('fetchTableCount', ['t', {}]));
        const afterCount = await readsDuringTheWatch(session, dbPath, WORD_READ_WATCH_MS, 25);
        await untilTheFirstPagesReadEnded(session);
        const before = cpu();
        const edit = answerOf(await send('updateCellBatch', cellEditArgs('t', [{ rowId: keyOf(30), column: 'v', value: 'a' }]), { inSession: true }));
        const editCpuMs = before === null ? null : cpu() - before;
        return {
            page, word, stoppedMidRead: atWord === null ? 'unmeasured' : beforeCount - atWord >= 2 * READ_CPU_MS, count, afterCount,
            edit, kept: editCpuMs === null ? 'unmeasured' : editCpuMs < READ_CPU_MS, editCpuMs
        };
    }, {
        page: 'ok', word: true, stoppedMidRead: cpuMeasured || 'unmeasured', count: 'ok', afterCount: READING,
        edit: 'ok', kept: cpuMeasured ? true : 'unmeasured'
    }],
    // A console's PRAGMA journal_mode holds from the next start on (the mode is
    // asked each time: worker.js keyOrderBackgroundCandidate). In WAL mode t's
    // first page starts its read; once the console has set DELETE, t2's first
    // page starts none, and the word for t2 does.
    ['a-switch-from-wal-to-a-rollback-journal-stops-first-page-reads-wal-to-delete', 'WAL', async (send, dbPath, writer, session) => {
        const page = answerOf(await send('fetchTableData', ['t', { columns: ['rowid', 'k', 'v'], limit: 100, offset: 0 }]));
        const atPage = await readsDuringTheWatch(session, dbPath, NO_READ_WATCH_MS, 25);
        await untilTheFirstPagesReadEnded(session);
        const switched = await send('runConsole', ['PRAGMA journal_mode = DELETE', {}]);
        const mode = switched.success ? String(switched.data?.results?.[0]?.rows?.[0]?.[0]) : 'refused: ' + String(switched.errorMessage).slice(0, 120);
        const page2 = answerOf(await send('fetchTableData', ['t2', { columns: ['rowid', 'k', 'v'], limit: 100, offset: 0 }]));
        const atPage2 = await readsDuringTheWatch(session, dbPath, NO_READ_WATCH_MS, 25);
        const word = valueOf(await send('startKeyOrderRead', ['t2']));
        const atWord = await readsDuringTheWatch(session, dbPath, WORD_READ_WATCH_MS, 25);
        return { page, atPage, mode, page2, atPage2, word, atWord };
    }, {
        page: 'ok', atPage: { outsideWritesRefused: false, cpu: cpuMeasured ? 'reading' : 'unmeasured' }, mode: 'delete',
        page2: 'ok', atPage2: NO_READ, word: true, atWord: READING
    }, { setup: addT2 }],
    // A read-only session starts no read of a table's key order, at its first
    // page or at the word: no edit can be made there, and under a rollback
    // journal the read would only hold other programs' commits.
    ['a-read-only-session-reads-no-key-order-at-a-first-page-or-the-word-delete', 'DELETE', async (send, dbPath, writer, session) => {
        const page = answerOf(await send('fetchTableData', ['t', { columns: ['rowid', 'k', 'v'], limit: 100, offset: 0 }]));
        const atPage = await readsDuringTheWatch(session, dbPath, NO_READ_WATCH_MS, 25);
        const word = valueOf(await send('startKeyOrderRead', ['t']));
        const atWord = await readsDuringTheWatch(session, dbPath, NO_READ_WATCH_MS, 25);
        return { page, atPage, word, atWord };
    }, { page: 'ok', atPage: NO_READ, word: false, atWord: NO_READ }, { mode: 'ro' }],
    // Under query_only, which a console can set (it refuses the grid's own page
    // read there, as on 0.4.1), the word starts no read: no edit can be made.
    // The page comes first, with query_only off (under a rollback journal it
    // starts no read); setting it drops any key order kept (a pragma that sets
    // something). Once it is off again, the word starts the read (the control).
    ['under-query-only-the-word-starts-no-key-order-read-delete', 'DELETE', async (send, dbPath, writer, session) => {
        const page = answerOf(await send('fetchTableData', ['t', { columns: ['rowid', 'k', 'v'], limit: 100, offset: 0 }]));
        await untilTheFirstPagesReadEnded(session);
        const set = answerOf(await send('runConsole', ['PRAGMA query_only = 1', {}]));
        const word = valueOf(await send('startKeyOrderRead', ['t']));
        const atWord = await readsDuringTheWatch(session, dbPath, NO_READ_WATCH_MS, 25);
        const cleared = answerOf(await send('runConsole', ['PRAGMA query_only = 0', {}]));
        const again = valueOf(await send('startKeyOrderRead', ['t']));
        const atWordAgain = await readsDuringTheWatch(session, dbPath, 60, 30);
        return { page, set, word, atWord, cleared, again, atWordAgain };
    }, { page: 'ok', set: 'ok', word: true, atWord: NO_READ, cleared: 'ok', again: true, atWordAgain: READING }],
    // The page's word changes no session state: a frame of it that asks for
    // the session transaction is refused, and opens none.
    ['the-word-never-opens-the-session-transaction-delete', 'DELETE', async (send, dbPath) => {
        await send('fetchTableData', ['t', { columns: ['rowid', 'k', 'v'], limit: 100, offset: 0 }]);
        const asked = answerOf(await send('startKeyOrderRead', ['t'], { inSession: true }));
        const lock = outsideCanTakeTheLock(dbPath);
        const begin = answerOf(await send('runQuery', ['BEGIN']));
        const commit = answerOf(await send('runQuery', ['COMMIT']));
        return { asked: /startKeyOrderRead never runs in the session transaction/.test(asked) || asked, lock, begin, commit };
    }, { asked: true, lock: true, begin: 'ok', commit: 'ok' }],
    // A cell read session that expires (its timer runs between frames, at 1 ms
    // here) ends its own savepoint and nothing else: the session's unsaved edit
    // stays and is saved. The first one expires with no table shown; the second
    // is opened over the read t's first page started, in a transaction that
    // holds work, where a stopped read starts again as the frame ends: none
    // does while the session is open (worker.js keyOrderBackgroundCandidate).
    ['a-cell-read-session-that-expires-keeps-the-unsaved-edit-wal', 'WAL', async (send, dbPath, writer, session) => {
        const unsaved = answerOf(await send('updateCellBatch', cellEditArgs('r', [{ rowId: 30, column: 'v', value: 'unsaved' }]), { inSession: true }));
        const expire = async () => {
            const opened = await send('openCellReadSession', [{ table: 'r', rowId: 30, column: 'v' }]);
            await sleep(60);
            const chunk = answerOf(await send('readCellChunk', [opened.data?.sessionId, 0, 64]));
            const read = await send('runConsole', ['SELECT v FROM r WHERE id = 30', {}]);
            return {
                expired: /is closed or expired/.test(chunk) || chunk,
                read: read.success ? read.data?.results?.[0]?.rows?.[0]?.[0] : 'refused: ' + String(read.errorMessage).slice(0, 80)
            };
        };
        const alone = await expire();
        const page = answerOf(await send('fetchTableData', ['t', { columns: ['rowid', 'k', 'v'], limit: 100, offset: 0 }]));
        const overTheRead = await expire();
        const edit = answerOf(await send('updateCellBatch', cellEditArgs('t', [{ rowId: keyOf(30), column: 'v', value: 'a' }]), { inSession: true }));
        const save = answerOf(await send('runQuery', ['COMMIT']));
        return {
            unsaved, alone, page, overTheRead, edit, save,
            file: fileValues(dbPath, "SELECT v FROM r WHERE id = 30 UNION ALL SELECT v FROM t WHERE k = 'k00000030'"),
            expiryFailed: /Failed to expire cell read session/.test(session.stderr)
        };
    }, {
        unsaved: 'ok', alone: { expired: true, read: 'unsaved' }, page: 'ok', overTheRead: { expired: true, read: 'unsaved' },
        edit: 'ok', save: 'ok', file: ['unsaved', 'a'], expiryFailed: false
    }, { config: { cellReadSessionIdleTimeoutMs: 1 } }],

    // A round refused for the lock is tried again (landRound).
    ['frame-begin-edits-under-a-writer-wal', 'WAL', async (send, dbPath) => {
        const rounds = [];
        const retries = [];
        const value = () => fileValues(dbPath, "SELECT v FROM t WHERE k = 'k00000008'")[0];
        const wait = writerArmWaits();
        for (let i = 0; i < 3; i++) {
            const before = value();
            const { round, refused } = await landRound(async () => {
                const edit = await send('updateCellBatch', goodEdit('f' + i), { inSession: true });
                // A refused edit with nothing unsaved ends the session it began: there is no COMMIT to make.
                const save = edit.nativeSession?.heldNothing ? 'ok' : answerOf(await send('runQuery', ['COMMIT']));
                return [edit.success ? 'ok' : 'refused: ' + String(edit.errorMessage).slice(0, 80), save];
            }, () => value() === before, wait);
            rounds.push(round);
            retries.push(refused);
            await sleep(wait());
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

    // A change in a session its own frame begins (a change sent inSession
    // with no session open) under a lock another program holds is refused at
    // once too, as on 0.4.1: that BEGIN is deferred, and the change reads
    // before it writes.
    ...['WAL', 'DELETE'].map((journal) => ['a-change-in-its-own-frame-session-under-a-held-lock-is-refused-at-once-' + journal.toLowerCase(), journal, async (send, dbPath) => {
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

    // That BEGIN takes no lock: under a rollback journal another program's
    // EXCLUSIVE lock, let go 150 ms in, is waited out by the change's first
    // read, as on 0.4.1.
    ['a-change-in-its-own-frame-session-waits-out-an-exclusive-lock-delete', 'DELETE', async (send, dbPath) => {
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

    // A change frame (inSession, with no page BEGIN: the session its own frame
    // opens) refused for another program's lock keeps the key order the
    // connection kept: the next change reads none (under a quarter of the first
    // change, which read it), and the refused one left its row as it was and no
    // session open. ms is reported, not compared.
    ...['WAL', 'DELETE'].map((journal) => ['a-change-frame-refused-for-another-programs-lock-keeps-the-key-order-' + journal.toLowerCase(), journal, async (send, dbPath) => {
        const change = async (i, value) => {
            const t0 = performance.now();
            const answer = answerOf(await send('updateCellBatch', cellEditArgs('t', [{ rowId: keyOf(i), column: 'v', value }]), { inSession: true }));
            return { answer, ms: performance.now() - t0 };
        };
        const first = await change(30, 'a');
        const commit = answerOf(await send('runQuery', ['COMMIT']));
        const refused = await underAnotherProgramsLock(dbPath, () => change(31, 'x'), 'ROLLBACK');
        const free = outsideCanTakeTheLock(dbPath);
        const next = await change(32, 'b');
        const save = answerOf(await send('runQuery', ['COMMIT']));
        return {
            first: first.answer, commit, refused: BUSY.test(refused.answer) || refused.answer, free, next: next.answer, save,
            kept: next.ms < first.ms / 4 ? true : next.ms > first.ms / 2 ? false : 'between',
            file: fileValues(dbPath, "SELECT v FROM t WHERE k IN ('k00000030', 'k00000031', 'k00000032') ORDER BY k"),
            ms: { first: Math.round(first.ms), refused: Math.round(refused.ms), next: Math.round(next.ms) }
        };
    }, { first: 'ok', commit: 'ok', refused: true, free: true, next: 'ok', save: 'ok', kept: true, file: ['a', 'v31', 'b'] }])
];

/**
 * Refresh From Disk while another program holds an exclusive lock, under a
 * rollback journal (in WAL mode the lock holds no reader). The database read
 * again by its own sidecar is refused for the lock as an open is, and becomes
 * the copy an open under that lock gives, with its notice; a Refresh of that
 * copy asks the native engine again, so it stays the copy while the lock is
 * held and is the live file after it. The WebAssembly engine is the lane's
 * stand-in (scratchWorker): what is checked is the lock, the engine and that
 * the refused sidecars are gone.
 *
 * @returns {Promise<number>} checks run
 */
export async function runRefreshUnderALockCase(binary, directory, note) {
    const dbPath = path.join(directory, 'refresh-lock.sqlite');
    removeArm(dbPath);
    const seed = new DatabaseSync(dbPath);
    seed.exec("PRAGMA journal_mode = DELETE; CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('one'); CREATE TABLE o (x)");
    seed.close();
    const { bridge, sidecars } = makeLaneBridge(binary, { maxUndoMemory: 64 * 1024 * 1024 });
    bridge.readDatabaseBytes = async (file) => new Uint8Array(fs.readFileSync(file));
    let shown = null;
    const host = createDesktopHost({ bridge, createWorker: scratchWorker });
    const step = async (run) => {
        const t0 = performance.now();
        const outcome = await outcomeOf(run());
        return {
            outcome, open: host.listDatabases().map((database) => database.name + ' ' + database.engine),
            notice: /^Another program has this database locked/.test(shown?.openNotice ?? ''), sidecars: sidecars.size,
            ms: Math.round(performance.now() - t0)
        };
    };
    const name = path.basename(dbPath);
    const live = { outcome: 'ok', open: [name + ' native'], notice: false, sidecars: 1 };
    const copy = { outcome: 'ok', open: [name + ' wasm'], notice: true, sidecars: 0 };
    // In a process of its own: a file read here and closed lets go of every lock this process has on it.
    const holder = startHolder(dbPath);
    let checks = 0;
    const check = (label, seen, expected) => {
        const { ms, ...compared } = seen;
        note(JSON.stringify(compared) === JSON.stringify(expected), 'sidecar/session-lock/' + label, JSON.stringify(seen));
        checks++;
    };
    try {
        await host.start();
        host.setWebviewMethods({ refreshContent: async (_name, connection) => { shown = connection; return { success: true }; } });
        await host.openFromShellPath(dbPath);
        const { held } = await holder.ask('hold 0');
        if (held !== true) throw new Error('the lock was not taken: ' + held);
        check('refresh-of-a-live-database-under-another-programs-lock-shows-the-copy', await step(() => host.refreshFromDisk()), copy);
        check('refresh-of-that-copy-under-the-same-lock-shows-a-new-one', await step(() => host.refreshFromDisk()), copy);
        await holder.ask('release');
        const back = await step(() => host.refreshFromDisk());
        const edit = await outcomeOf(host.invoke('updateCellBatch', ['t', [{ rowId: 1, column: 'v', value: 'two' }], 'Edit 1 cell', EDIT_LIMIT]));
        const save = await outcomeOf(host.saveToDisk());
        check('refresh-of-that-copy-once-the-lock-is-gone-is-the-live-file', { ...back, edit, save, file: fileValues(dbPath, 'SELECT v FROM t') },
            { ...live, edit: 'ok', save: 'ok', file: ['two'] });
    } finally {
        await holder.close();
        for (const [dbId, sidecar] of [...sidecars]) {
            sidecars.delete(dbId);
            await sidecar.close();
        }
        removeArm(dbPath);
    }
    return checks;
}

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
    checks += await runRefreshUnderALockCase(binary, directory, note);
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

        for (const [name, journal, body, expected] of WATCHED_ARMS) {
            copyOf(templates[journal], armPath);
            const watcher = await startWatcher(armPath);
            let outcome;
            try {
                outcome = await withHost(binary, armPath, (host) => body(host, armPath, watcher));
            } catch (error) {
                outcome = { error: String(error?.message ?? error).slice(0, 300) };
            } finally {
                await watcher.close();
                removeArm(armPath);
            }
            // A watched arm's tries are reported, not compared (landWatched).
            const { tries, ...compared } = outcome ?? {};
            note(JSON.stringify(compared) === JSON.stringify(expected), 'sidecar/session-lock/' + name, JSON.stringify(outcome));
            checks++;
        }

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
            const expected = {
                first: 'ok', ...expectedSteps, refused: true, next: kept.map(() => 'ok'), save: 'ok', kept, file: ['a', 'b']
            };
            const outcomes = [];
            let checked;
            do {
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
                        const failed = await outcomeOf(fail(host, armPath));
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
                outcomes.push(outcome);
                const { nextMs, ...compared } = outcome;
                checked = compared;
            } while (outcomes.length < TIMED_TRIES && onlyBetween(checked, expected));
            note(JSON.stringify(checked) === JSON.stringify(expected), 'sidecar/session-lock/' + name,
                outcomes.map((outcome) => JSON.stringify(outcome)).join(' then ') + ` against a first edit of ${scanMs.toFixed(0)} ms`);
            checks++;
        }

        for (const { name, afterSave, read, kept } of KEY_ORDER_READ_ARMS) {
            const expected = { first: 'ok', between: 'ok', next: 'ok', save: 'ok', kept, file: ['a', 'b'] };
            const outcomes = [];
            let checked;
            do {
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
                    if (await session.untilExit() === 'TIMEOUT') session.child.kill('SIGKILL');
                    removeArm(armPath);
                }
                outcomes.push(outcome);
                const { nextMs, ...compared } = outcome;
                checked = compared;
            } while (outcomes.length < TIMED_TRIES && onlyBetween(checked, expected));
            note(JSON.stringify(checked) === JSON.stringify(expected), 'sidecar/session-lock/' + name,
                outcomes.map((outcome) => JSON.stringify(outcome)).join(' then ') + ` against a first edit of ${scanMs.toFixed(0)} ms`);
            checks++;
        }

        for (const { name, journal, setup, body, expected, share } of BACKGROUND_ARMS) {
            const kept = (ms) => (ms < scanMs / 4 ? true : ms > scanMs / 2 ? false : 'between');
            const outcomes = [];
            let checked;
            do {
                copyOf(templates[journal], armPath);
                setup?.(armPath);
                let outcome;
                try {
                    outcome = await withHost(binary, armPath, (host, hooks) => body(host, armPath, kept, scanMs, hooks));
                } catch (error) {
                    outcome = { error: String(error?.message ?? error).slice(0, 300) };
                } finally {
                    removeArm(armPath);
                }
                outcomes.push(outcome);
                checked = Object.fromEntries(Object.entries(outcome).filter(([key]) => !key.endsWith('Ms') && key !== 'commitCount'));
            } while ((outcomes.length < TIMED_TRIES && onlyBetween(checked, expected))
                || (share !== undefined && outcomes.length < SHARE_TRIES && checked[share] === false
                    && JSON.stringify({ ...checked, [share]: true }) === JSON.stringify(expected)));
            note(JSON.stringify(checked) === JSON.stringify(expected), 'sidecar/session-lock/' + name,
                outcomes.map((outcome) => JSON.stringify(outcome)).join(' then ') + ` against a first edit of ${scanMs.toFixed(0)} ms`);
            checks++;
        }

        for (const [name, journal, body, expected, options] of FRAME_ARMS) {
            copyOf(templates[journal], armPath);
            options?.setup?.(armPath);
            const writer = options?.writer ? await startWriter(armPath) : null;
            const mode = options?.mode ?? 'rw';
            const session = startSidecar(binary, armPath, mode);
            const send = frames(session);
            let outcome;
            let commits = null;
            try {
                const init = await send('initializeDatabase', [path.basename(armPath), { path: armPath, readOnlyMode: mode === 'ro', queryTimeout: 60000, ...options?.config }]);
                if (!init.success) throw new Error('initializeDatabase: ' + init.errorMessage);
                outcome = await body(send, armPath, writer, session);
            } catch (error) {
                outcome = { error: String(error?.message ?? error).slice(0, 300) };
            } finally {
                session.endStdin();
                if (await session.untilExit() === 'TIMEOUT') session.child.kill('SIGKILL');
                if (writer) commits = await writer.stop();
                removeArm(armPath);
            }
            const ran = commits === null || commits.ok >= MIN_WRITER_COMMITS;
            // A WAL writer arm's retries (landRound) and an arm's ms are reported, not compared.
            const { retries, ms, editCpuMs, ...compared } = outcome ?? {};
            const ok = ran && JSON.stringify(compared) === JSON.stringify(expected);
            note(ok, 'sidecar/session-lock/' + name, (ran ? '' : 'INCONCLUSIVE: the writer committed ' + commits?.ok + ' times; ') + JSON.stringify({ outcome, commits }));
            checks++;
        }
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
    return checks;
}
