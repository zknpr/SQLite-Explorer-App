/**
 * What the user is told, sees and can undo when SQLite takes the unsaved
 * changes back, against a twin that never loses them: the real host
 * (desktop-host.js) over the real sidecar, with random edits, deletes, inserts,
 * imports, undo, redo, Save, Auto-Commit on and off, console runs, schema
 * changes, Refresh From Disk, closing and opening again, some of them asked for
 * at once. The subject's sidecar loses its session transaction at random calls
 * (native-losing-bundle.mjs), also inside a restore; another connection writes
 * between a loss and its restore, or an answer of the restore is lost, or the
 * disk is full (`mount`).
 *
 * Every step that took effect is on a list, which the twin's host runs. When
 * the user is told that only the first n changes are left, or none, the list is
 * cut there and the twin starts over, so what is compared is what the user was
 * told: the tables, the file, whether it is Edited, and what undo and redo do.
 * A change that is missing without a word, or called saved, is a difference.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createDesktopHost } from '../../core/ui/modules/desktop-host.js';
import { encodePrimaryKeyRecordId } from '../../src/core/row-identity.ts';
import { dump, generator } from './native-kept-random.mjs';
import { makeLaneBridge, scratchWorker } from './native-large-value-lane.mjs';
import { losingBundle } from './native-losing-bundle.mjs';
import { runHostDriveCase } from './native-host-drive.mjs';

const EDIT_LIMIT = 16 * 1048576;
const KEY = [{ identifier: 'k1', declaredType: 'TEXT', position: 1 }, { identifier: 'k2', declaredType: 'INTEGER', position: 2 }];
const SCHEMA = "CREATE TABLE a(id INTEGER PRIMARY KEY, v, w TEXT); CREATE TABLE k(k1 TEXT, k2 INTEGER, v, PRIMARY KEY(k1, k2)) WITHOUT ROWID;" +
    'CREATE TABLE q(id INTEGER PRIMARY KEY, code TEXT UNIQUE); CREATE TABLE theirs(id INTEGER PRIMARY KEY, v);' +
    "INSERT INTO a VALUES (1, 'one', 'w1'), (2, 2, 'w2'), (3, 3.25, NULL), (4, x'00ff', 'w4'), (5, NULL, 'w5'), (6, 6, '');" +
    "INSERT INTO k VALUES ('a', 1, 'x'), ('a', 2, 'y'), ('b', 1, NULL); INSERT INTO q VALUES (1, 'A'), (2, 'B'), (3, 'C'); INSERT INTO theirs VALUES (1, 0);";
/** What a call fails with for a loss or for changes that are held, and not for what it asked. */
const FOR_A_LOSS = /disk I\/O error|disk is full|unable to open database file|took it back|has to wait for the unsaved changes|lost meanwhile|was not saved|no transaction is active|The request did not run|The file cannot be read right now/;
const NOTHING_LEFT = /were discarded|Committing the changes failed/;
const FORGOTTEN = /undo history was cleared/;
/** The engine's calls that one operation of the page comes down to. */
const CHANGES = new Set(['updateCell', 'updateCellBatch', 'deleteRows', 'insertRowWithHistory', 'importRows', 'undoHistoryEntry', 'redoHistoryEntry',
    'undoModification', 'redoModification', 'runConsole', 'createTable', 'createView']);
const messageOf = (error) => String(error?.message ?? error);

/** The rows only one of two dumps has, cut short. */
function differences(a, b) {
    const only = (rows, others) => rows.filter(row => !others.includes(row)).map(row => row.slice(0, 90)).slice(0, 6).join(' ');
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(name => a[name] !== b[name]).map(name => {
        const [left, right] = [a[name], b[name]].map(text => JSON.parse(text ?? '[]').map(row => JSON.stringify(row)));
        return name + ': only here ' + only(left, right) + '\n         only there ' + only(right, left);
    });
}

/** A host with `file` open in its sidecar, and what it tells its page. */
async function openSide(binary, file, { script, intercept, tell = () => {} } = {}) {
    const { bridge, sidecars, exits } = makeLaneBridge(binary, { maxUndoMemory: 52428800, script, intercept });
    const host = createDesktopHost({ bridge, createWorker: scratchWorker, confirmAction: async () => true });
    await host.start();
    const page = () => host.invoke('fetchTableData', ['a', { columns: ['rowid', 'v', 'w'], limit: 50, offset: 0 }]);
    host.setWebviewMethods({
        refreshContent: async () => { await page().catch(() => {}); return { success: true }; },
        changesLost: async (notice) => tell('lost', notice),
        changesPartlyBack: async (notice) => tell('part', notice),
        changesHeld: async (notice) => tell(notice.held ? 'held' : 'released', notice),
        changeNotSaved: async (notice) => tell('notSaved', notice)
    });
    await host.openFromShellPath(file);
    if ((await host.invoke('initialize', []))?.engine !== 'native') throw new Error('not opened natively');
    const other = new DatabaseSync(file, { timeout: 2000 });
    const rows = async (sql) => (await host.invoke('runQuery', [sql]))[0]?.rows ?? [];
    let last;
    return {
        host, file, other, page, rows,
        /** The one it runs on, or the last one it had. */
        sidecar: () => (last = [...sidecars.values()].at(-1) ?? last),
        unsaved: () => host.hasUnsavedChanges(),
        tables: () => dump(rows),
        inFile: () => dump(async (sql) => other.prepare(sql).all().map(row => Object.values(row))),
        async close() {
            other.close();
            for (const sidecar of sidecars.values()) await sidecar.close();
            await Promise.all(exits);
        }
    };
}

/** One random run. Answers what it did; throws, naming the step, where subject and twin differ. */
export async function runHostRandomCase({ binary, scratch, seed, steps = 40, mount = null, trace = null }) {
    const { below, chance, pick } = generator(seed);
    const counts = { operations: 0, losses: 0, back: 0, partly: 0, gone: 0, late: 0, held: 0, conflicts: 0, full: 0, saves: 0, discards: 0, together: 0, inRestore: 0, cut: 0, pastCut: 0 };
    const fresh = path.join(scratch, 'host-' + seed + '.db');
    const made = [];
    const remove = (file) => { for (const suffix of ['', '-wal', '-shm', '-journal']) fs.rmSync(file + suffix, { force: true }); };
    const copyTo = (file) => { remove(file); fs.copyFileSync(fresh, file); made.push(file); return file; };
    remove(fresh);
    made.push(fresh);
    const db = new DatabaseSync(fresh);
    db.exec('PRAGMA journal_mode = ' + (seed % 2 === 0 ? 'WAL' : 'DELETE') + '; ' + SCHEMA);
    db.close();

    let step = '';
    const fail = (what, detail = '') => { throw new Error('seed ' + seed + ', ' + step + ': ' + what + (detail ? '\n      ' + detail : '')); };
    const same = (actual, expected, what) => {
        if (JSON.stringify(actual) !== JSON.stringify(expected)) fail(what, JSON.stringify(actual) + ', expected ' + JSON.stringify(expected));
    };

    /**
     * What took effect, for the twin. counts: the engine has it on its list of unsaved changes;
     * stops: a restore cannot go past it, and why; saves: the file holds everything up to it.
     */
    let list = [];
    /** Where the last Save stands in it, and where the open transaction begins. */
    let saved = 0;
    let begun = 0;
    /** After a loss the page may have less to redo than the twin. */
    let redoLess = false;
    // Entries that had been undone and cut from redo before a partial restore.
    const cut = new Set();
    function retained(items) {
        if (cut.size === 0) return items;
        const absent = new Set();
        return items.filter(item => {
            const entry = item.target ?? item;
            if (item.counts && cut.has(entry)) {
                if (item.step && !item.redo) absent.delete(entry);
                else absent.add(entry);
                return false;
            }
            // A refused edit was checked when it ran. Between an omitted
            // delete and its undo, for instance, the row would now exist.
            return !(absent.size > 0 && item.failedEdit && item.compared);
        });
    }
    const events = [];

    // ---- the subject, and what goes wrong in it -----------------------------
    /** What another connection wrote between the loss and its restore: {sql, back}; `back` null where nothing of the session's is in its way. */
    let theirs = null;
    let filler = null;
    let quiet = false;
    /** The lost sessions its answers have told of. */
    let heard = 0;
    // The test talks straight to the sidecar to inspect a held database.
    // A restore can run at a page's request or on a timer. Keep its writes
    // and injected error together, entirely before or after that inspection.
    let inspecting = Promise.resolve();
    function alone(run) {
        const next = inspecting.then(run);
        inspecting = next.then(() => {}, () => {});
        return next;
    }
    const subject = await openSide(binary, copyTo(path.join(mount ?? scratch, 'host-' + seed + '-subject.db')), {
        script: losingBundle(scratch),
        tell: (kind, notice) => events.push({ kind, notice }),
        async intercept(json, send) {
            const { targetMethod: method, payload } = JSON.parse(json).content;
            if (method !== 'restoreUnsavedChanges') {
                const text = await send();
                const content = JSON.parse(text).content;
                const lossy = (content.sessionsLost ?? 0) > heard;
                // The host does not listen for one there (followPart): the next answer tells it.
                if (method !== 'historyEntriesHeld') heard = content.sessionsLost ?? heard;
                if (method === 'initializeDatabase') heard = 0;
                if (CHANGES.has(method)) events.push({ kind: 'change', method, content, lossy, id: payload?.[0] });
                else if (method === 'runQuery' && payload[0] === 'COMMIT' && content.success) events.push({ kind: 'committed' });
                else if (method === 'runQuery' && payload[0] === 'ROLLBACK') events.push({ kind: 'given up' });
                return text;
            }
            return alone(async () => {
                if (theirs === null && filler === null && !quiet && chance(0.3)) await writeBeside();
                if (!quiet && chance(0.3)) {
                    await arm('any:' + (2 + below(80)));
                    counts.inRestore++;
                }
                const answer = await send();
                heard = JSON.parse(answer).content.sessionsLost ?? heard;
                const dropped = !quiet && chance(0.1);
                events.push({ kind: 'answer', data: { ...JSON.parse(answer).content.data, dropped } });
                if (dropped) throw new Error('ERR_NATIVE_RPC_TIMEOUT: restoreUnsavedChanges');
                return answer;
            });
        }
    });
    const quoted = (value) => (value === null ? 'NULL' : value instanceof Uint8Array ? "x'" + Buffer.from(value).toString('hex') + "'"
        : typeof value === 'string' ? "'" + value.replaceAll("'", "''") + "'" : String(value));
    async function writeBeside() {
        const unsaved = chance(0.5) ? await twin.rows('SELECT id, hex(v) || typeof(v) FROM a') : [];
        const differing = unsaved.filter(([id, v]) => {
            const row = subject.other.prepare('SELECT hex(v) || typeof(v) AS v FROM a WHERE id = ?').get(Number(id));
            return row !== undefined && row.v !== v;
        });
        if (differing.length > 0) {
            const id = Number(pick(differing)[0]);
            const before = subject.other.prepare('SELECT v FROM a WHERE id = ?').get(id).v;
            theirs = { sql: 'UPDATE a SET v = ' + quoted('theirs ' + below(1000)) + ' WHERE id = ' + id, back: 'UPDATE a SET v = ' + quoted(before) + ' WHERE id = ' + id };
        } else theirs = { sql: 'UPDATE theirs SET v = v + 1', back: null };
        try {
            subject.other.exec(theirs.sql);
        } catch (error) {
            // An undone transaction that holds its lock: nothing was written.
            if (!/locked/.test(error.message)) throw error;
            theirs = null;
        }
    }
    const lossesSoFar = () => subject.sidecar().stderr.split('[lane] lost at').length - 1;
    let armings = 0;
    /** Whether something in this step was to fail: what the sidecar says of it may come after its answer. */
    let armed = false;
    const arm = async (what) => {
        armed ||= what !== 'off:0';
        await subject.sidecar().rpc(JSON.stringify({ channel: 'rpc', content: { kind: 'invoke', messageId: 'lane_' + (++armings), targetMethod: 'runQuery', payload: ["SELECT 'lose:" + what + "'"] } }));
    };
    function fillDisk() {
        filler = path.join(mount, 'filler');
        const fd = fs.openSync(filler, 'w');
        try {
            for (let size = 1048576; size >= 512; size /= 2) {
                try {
                    for (;;) fs.writeSync(fd, Buffer.alloc(size, 1));
                } catch (error) {
                    if (error.code !== 'ENOSPC') throw error;
                }
            }
        } finally {
            fs.closeSync(fd);
        }
    }
    const freeDisk = () => {
        if (filler !== null) fs.rmSync(filler);
        filler = null;
    };

    // ---- the twin -----------------------------------------------------------
    let twin = null;
    let twinHas = [];
    let twins = 0;
    let playing;
    async function recordTwinId(json, send) {
        const item = playing;
        if (!item?.counts || item.step || !item.sends.test(JSON.parse(json).content.targetMethod)) return send();
        const answer = await send();
        const id = JSON.parse(answer).content.data?.history?.id;
        if (Number.isSafeInteger(id)) item.twinId = id;
        return answer;
    }
    // An Undo queued beside the partial restore can get its turn before the
    // comparison. The twin still offers the entry the page has let go of.
    // Ask its engine for the preceding entry, chosen from the operation list.
    async function stepPastCut(item) {
        const id = item.target.twinId;
        if (!Number.isSafeInteger(id)) fail('no twin entry for ' + item.target.name);
        const { content } = JSON.parse(await twin.sidecar().rpc(JSON.stringify({ channel: 'rpc', content: {
            kind: 'invoke', messageId: 'lane_step_' + (++armings), inSession: true,
            targetMethod: item.redo ? 'redoHistoryEntry' : 'undoHistoryEntry', payload: [id]
        } })));
        if (!content.success) throw new Error(content.errorMessage);
        return content.data;
    }
    async function syncTwin() {
        const plan = retained(list);
        if (twin === null || twinHas.some((item, at) => item !== plan[at])) {
            await twin?.close();
            twin = await openSide(binary, copyTo(path.join(scratch, 'host-' + seed + '-twin-' + (++twins) + '.db')), { intercept: recordTwinId });
            twinHas = [];
        }
        for (const item of plan.slice(twinHas.length)) {
            playing = item;
            const outcome = await (item.pastCut ? stepPastCut(item) : item.run(twin)).then(value => item.brief?.(value) ?? 'ok', messageOf);
            twinHas.push(item);
            if (JSON.stringify(outcome) !== JSON.stringify(item.outcome ?? 'ok')) {
                fail('the twin answers "' + item.name + '" otherwise', JSON.stringify(outcome) + ', the subject ' + JSON.stringify(item.outcome ?? 'ok'));
            }
            item.compared = true;
        }
    }

    // ---- what the user is told ----------------------------------------------
    const add = (item) => {
        list.push(item);
        if (item.saves) {
            saved = list.length;
            begun = list.length;
        }
    };
    const FORGET = { name: 'the history is gone', run: async ({ host }) => { await host.refreshFromDisk(); }, saves: true, forgets: true };
    const SAVE = { name: 'a Save', run: async ({ host }) => { await host.saveToDisk(); }, saves: true };
    function backToSave(forget) {
        list = list.slice(0, saved);
        begun = list.length;
        redoLess = true;
        if (forget) add({ ...FORGET });
    }
    const unsavedItems = () => list.slice(begun).filter(item => item.counts);
    /** How many of them a restore reaches, and what stops it. */
    function reach() {
        let n = 0;
        for (const item of list.slice(begun)) {
            if (item.stops) return { n, why: item.stops };
            if (item.counts) n++;
        }
        return { n, why: null };
    }
    let noEntry = false;
    /** The undo history a list leaves. */
    function history(items) {
        const done = [];
        let undone = [];
        for (const item of retained(items)) {
            if (item.forgets) { done.length = 0; undone = []; }
            if (!item.counts || (item.target ?? item).noHandle) continue;
            if (item.redo) done.push(undone.pop());
            else if (item.step) undone.push(done.pop());
            else { done.push(item); undone = []; }
        }
        return { done, undone };
    }
    // Omit an undone edit and its matching steps together. Removing that
    // branch can expose an earlier one which was itself cut from redo.
    // An undone saved entry is still held for a rollback.
    function keepRedo(held) {
        const had = new Set([...held, ...history(list.slice(0, saved)).done]);
        for (;;) {
            const still = history(list);
            const extra = still.undone.filter(item => !had.has(item));
            if (extra.length === 0) return { had, still };
            for (const item of extra) {
                if (!item || cut.has(item)) fail('the undone entry has no matching edit');
                trace?.('      cut from redo', item.name);
                cut.add(item);
                counts.cut++;
            }
        }
    }
    /** What another program wrote is in the file below everything unsaved. */
    function takeTheirs() {
        if (theirs === null) return;
        const { sql } = theirs;
        theirs = null;
        list = [...list.slice(0, saved), { name: 'another program writes', run: async ({ other }) => { other.exec(sql); } }, ...list.slice(saved)];
        saved++;
        begun++;
    }
    /** The last answer of a restore in this step; `dropped`: the host never got it. And whether one said that none of them are back. */
    let answer = null;
    let noneBack = false;
    let late = false;
    let autoCommit = false;
    let held = null;
    let together = false;
    /** `at`: where on the list the loss was; what came behind it stands, also where the user was told later. */
    function gone(forget, at = list.length) {
        const behind = list.slice(at);
        list = list.slice(0, at);
        const { n } = reach();
        const all = unsavedItems().length;
        // Even a later change cannot excuse a missing recoverable prefix.
        if (late) counts.late++;
        if (n > 0 && !(all === 1 && noneBack)) fail('told as lost, and ' + n + ' could be put back', JSON.stringify(answer));
        counts.gone++;
        backToSave(forget);
        for (const item of flying) item.lostAt = Math.min(item.lostAt ?? 0, list.length);
        for (const item of behind) add(item);
    }
    /** The engine holds nothing unsaved any more, and nobody is told where that was only what had been undone again. */
    let emptied = false;
    const settleEmptied = () => {
        if (emptied) begun = list.length;
        emptied = false;
    };
    function follow() {
        for (const event of events.splice(0)) {
            if (event.kind === 'lost') emptied = false;
            settleEmptied();
            if (event.kind === 'given up' || (event.kind === 'answer' && event.data.state === 'nothing' && !event.data.dropped)) emptied = true;
            trace?.('      ' + event.kind, JSON.stringify(event.notice ?? event.data ?? event.content ?? event.error ?? event.outcome ?? '').slice(0, 300));
            switch (event.kind) {
                case 'answer':
                    answer = event.data;
                    // The host holds what it has not heard the answer for, and gives this one up once it has.
                    if (answer.state === 'standing' && answer.dropped && behindLoss !== null) {
                        behindLoss.item.unheard = true;
                        behindLoss = null;
                    }
                    // A Save that is out, asked for or Auto-Commit's, tells of this loss once it is answered, maybe behind a later change.
                    if (answer.state !== 'restored' || answer.restored < answer.of) for (const item of flying) item.lostAt = list.length;
                    noneBack ||= answer.state === 'restored' && answer.restored === 0;
                    late ||= answer.state === 'standing' || answer.state === 'lost' || (answer.state === 'nothing' && endedByARun());
                    // Nothing was unsaved, and what had been undone went with a loss nobody is told of.
                    if (answer.state !== 'restored') redoLess = true;
                    // What stands behind a loss comes after the word of it ('lost').
                    if (answer.state !== 'standing') standing();
                    // A second loss can restore all of a shorter list before
                    // the host has heard what stopped the first restore.
                    if (answer.state === 'restored' && answer.restored === answer.of && answer.of === unsavedItems().length) {
                        for (const item of list.slice(begun)) if (!item.counts) item.stops = null;
                    }
                    break;
                case 'held': held = event.notice; break;
                case 'released': held = null; break;
                case 'given up':
                    // Everything was undone, so the host rolled a partial replay
                    // back. The entries made inside that transaction went with it.
                    if (answer?.state === 'restored' && answer.restored < answer.of) {
                        keepRedo(history(list).undone.filter(item => list.indexOf(item) < begun));
                    }
                    break;
                case 'lost': gone(true); if (answer?.state === 'standing') standing(); break;
                case 'part': {
                    const { n, why } = reach();
                    const { restored, of, stoppedBy } = event.notice;
                    const all = unsavedItems().length;
                    if (of !== all) fail('of how many changes the user is told', of + ', expected ' + all + ' of ' + list.map(({ name, counts: counted, stops }, at) => at + (counted ? '+' : '-') + (stops ?? '') + name.slice(0, 20)).join(', ') + '; begun ' + begun + ', saved ' + saved);
                    // The last one went before its copy was made.
                    const gap = stoppedBy === 'unknown' && restored === all - 1 && restored <= n;
                    if (!gap) same([restored, stoppedBy], [n, why], 'how many changes the user is told of');
                    const before = history(list);
                    let kept = 0;
                    list = list.filter((item, at) => at < begun || (kept < restored && (!item.counts || ++kept <= restored)));
                    redoLess = false;
                    counts.partly++;
                    const { had, still } = keepRedo([...before.done, ...before.undone]);
                    for (const item of still.done) if (!had.has(item)) {
                        trace?.('      applied without a handle', item.name);
                        item.noHandle = true;
                        noEntry = true;
                    }
                    break;
                }
                case 'committed': standing(); add({ ...SAVE }); counts.saves++; break;
                case 'change': {
                    const item = flying.find(({ refused }) => refused === event.content.messageId)
                        ?? flying.find(({ sends, answered }) => !answered && sends.test(event.method));
                    if (item === undefined) fail('an answer nobody waits for', event.method);
                    item.answered = true;
                    if (event.content.error?.code === 'ERR_NATIVE_SESSION_LOST_BEFORE_CALL') {
                        // It is still the same call if the page sends it after the restore.
                        item.refused = event.content.messageId;
                        break;
                    }
                    item.refused = null;
                    standing();
                    if (item.step) {
                        const { done, undone } = history(list);
                        item.target = (item.redo ? undone : done).at(-1);
                        if (noEntry && item.target?.id !== undefined && list.slice(begun).some(change => change.noHandle)) {
                            same(event.id, item.target.id, 'the step past an entry without a handle');
                            item.pastCut = true;
                            counts.pastCut++;
                        }
                    } else item.id = event.content.data?.history?.id;
                    item.lostAt = list.length;
                    // The transaction of a refused change could not be ended: the history may go, and nothing with it.
                    if (event.method !== 'runConsole' && !event.lossy && !event.content.success && event.content.nativeSession?.open === false
                        && !event.content.nativeSession.heldNothing) noEntry = true;
                    if (event.lossy) behindLoss = { item, content: event.content, method: event.method };
                    else engineTook(item, event.content, event.method);
                    break;
                }
                case 'settled': standing(); settled(event); break;
                default:
            }
        }
        settleEmptied();
    }

    // ---- operations ---------------------------------------------------------
    /** What the connection shows, past the host: it answers no such query while changes are held. */
    const shown = () => dump(async (sql) => {
        const { content } = JSON.parse(await subject.sidecar().rpc(JSON.stringify({ channel: 'rpc', content: { kind: 'invoke', messageId: 'lane_' + (++armings), targetMethod: 'runQuery', payload: [sql] } })));
        if (!content.success) fail('reading what is shown', content.errorMessage);
        return content.data[0]?.rows ?? [];
    });
    /** What was asked for and is not answered yet, in that order. */
    let flying = [];
    /** Asks the subject for `item`. Its effect is taken in the order of the engine's answers, its outcome as the page gets it. */
    function ask(asked) {
        const item = { ...asked };
        const before = lossesSoFar();
        flying.push(item);
        const excused = () => armed || lossesSoFar() > before || filler !== null || held !== null || answer !== null;
        return item.run(subject).then(
            value => events.push({ kind: 'settled', item, excused, value, outcome: item.brief?.(value) ?? 'ok' }),
            error => events.push({ kind: 'settled', item, excused, error: messageOf(error) })
        );
    }
    /** A change whose answer told of a loss: it stands only where it came after that loss. */
    let behindLoss = null;
    function standing() {
        if (behindLoss === null) return;
        const { item, content, method } = behindLoss;
        behindLoss = null;
        if (!content.success || answer === null) return;
        const { state, restored, of, dropped } = answer;
        // The user's own ROLLBACK, and what was lost before it was to go as well.
        if (state === 'nothing' && item.console && content.data.rolledBackTo === 'transaction' && content.data.rolledBackBy !== 'error') {
            engineTook(item, content, method);
            return;
        }
        // It failed on the file without the unsaved changes, and left nothing.
        if (content.data?.error !== undefined) return;
        // An undo or redo is taken back where its history goes.
        if (state === 'standing' && item.step) return;
        // Kept, or there; what the host never heard it goes on to ask for.
        if (state === 'standing' ? !dropped : state === 'refused' || (state === 'restored' && (dropped || restored === of))) {
            engineTook(item, { ...content, nativeSession: undefined }, method);
        }
    }
    /** Whether the run behind the loss was a COMMIT or ROLLBACK of its own: it came before the restore, as another change can. */
    const endedByARun = () => {
        const run = behindLoss?.item.console ? behindLoss.content.data : undefined;
        return run?.committed === true || (run?.rolledBackTo === 'transaction' && run.rolledBackBy !== 'error');
    };
    /** The engine's answer to what `item` asked. A failure for a loss left nothing. */
    function engineTook(item, { success, errorMessage, data, nativeSession }, method) {
        if (FOR_A_LOSS.test(errorMessage ?? data?.error ?? nativeSession?.commitError?.message ?? '') || data?.rolledBackBy === 'error') return;
        item.made = true;
        const made = success && data?.error === undefined;
        item.failedEdit = !made && !item.console && !item.step;
        // A statement that failed in the console may have written all the same.
        Object.assign(item, made ? item.effect(item.console ? data : { performed: true }) : { stops: item.console && item.effect({}).stops });
        // A view's history is its definitions, which a restore does not replay.
        if (/^(un|re)doModification$/.test(method)) item.stops = 'view';
        add(item);
        if (item.counts && !item.step) redoLess = false;
        // Nothing is in effect any more: the engine ended the transaction.
        if (success && nativeSession?.open === false) begun = list.length;
        // The engine could not keep what a redo needs (docs/internals/engines.md, historyLost).
        if (nativeSession?.historyLost) redoLess = true;

    }
    function settled({ item, excused, error, value, outcome }) {
        flying = flying.filter(other => other !== item);
        if (item.made) {
            // The run failed by itself, and closing its transaction failed after it.
            // What a run changed is read behind it: where that failed it counts as a change.
            if (/^console: (COMMIT|ROLLBACK)/.test(item.name) && outcome?.mutated && excused()) {
                item.run = ({ host }) => host.invoke('runConsole', ['UPDATE theirs SET v = v; ' + item.name.slice('console: '.length), {}]);
            }
            if (item.console && outcome?.error && excused()) outcome.error = outcome.error.replace(/\. disk I\/O error \(SQLITE_IOERR\).*$/, '');
            // Made, and its Save on the spot told of the loss.
            if (NOTHING_LEFT.test(error) && list.includes(item)) gone(FORGOTTEN.test(error), item.lostAt);
            item.outcome = error !== undefined && !(excused() && (NOTHING_LEFT.test(error) || FOR_A_LOSS.test(error))) ? error : outcome;
            return;
        }
        if (error !== undefined) {
            if (NOTHING_LEFT.test(error) && excused()) gone(FORGOTTEN.test(error), item.lostAt);
            else if (!(excused() && (item.answered || FOR_A_LOSS.test(error)))) fail(item.name + ' failed', error);
        } else if (item.console) {
            if (value.rolledBackTo === 'transaction' && value.rolledBackBy === 'error') gone(FORGOTTEN.test(value.notice), item.lostAt);
            else if (value.mutated && !/This run changed nothing/.test(value.notice ?? '') && !answer?.dropped && !item.unheard && !(excused() && FOR_A_LOSS.test(value.error ?? ''))) fail('what became of the run', JSON.stringify(value));
        } else if (item.step) {
            if (value.performed) fail('an undo or redo that the engine did not make');
            // What another step asked for at once did first, or came too late for, the twin cannot say.
            if (!together && !(item.redo && redoLess)) add(Object.assign(item, { outcome }));
        } else if (item.answered && !answer?.dropped && !item.unheard) fail('a change is answered as made, and is not', JSON.stringify(answer));
    }
    const long = (n) => String.fromCharCode(97 + below(26)).repeat(n);
    const value = () => pick([() => null, () => below(100), () => below(1000) / 8, () => '', () => 'text ' + below(1000), () => long(1 + below(3000)),
        () => long(mount ? 300000 : 20000), () => new Uint8Array(Array.from({ length: below(40) }, () => below(256)))])();
    const some = (from, most) => {
        const rest = [...from];
        const out = [];
        for (let n = 1 + below(most); n > 0 && rest.length > 0; n--) out.push(...rest.splice(below(rest.length), 1));
        return out;
    };
    const ids = async (table) => (await twin.rows('SELECT id FROM ' + table + ' ORDER BY id')).map(([id]) => Number(id));
    const keys = async () => (await twin.rows('SELECT k1, k2 FROM k ORDER BY k1, k2')).map(([k1, k2]) => encodePrimaryKeyRecordId(KEY, [k1, BigInt(k2)]));
    const change = (name, method, ...args) => ({
        name: name + ' ' + JSON.stringify(args).slice(0, 80), run: ({ host }) => host.invoke(method, args), effect: () => ({ counts: true }),
        sends: new RegExp('^' + (method === 'insertRow' ? 'insertRowWithHistory' : method === 'updateCell' ? 'updateCell(Batch)?' : method) + '$')
    });
    const consoleRun = (sql, effect) => ({
        name: 'console: ' + sql, console: true, sends: /^runConsole$/, run: ({ host }) => host.invoke('runConsole', [sql, {}]), effect,
        brief: ({ error, mutated, committed, rolledBack }) => ({ error, mutated, committed, rolledBack })
    });
    const replay = (method) => ({
        name: method, step: true, redo: method === 'triggerRedo', sends: method === 'triggerRedo' ? /^redo/ : /^undo/, run: ({ host }) => host.invoke(method, []),
        brief: ({ performed, reason }) => ({ performed, reason }), effect: () => ({ counts: true })
    });
    const aPage = { name: 'a page', sends: /^$/, run: ({ page }) => page() };
    const aSave = { ...SAVE, sends: /^$/ };
    let names = 0;
    const OPERATIONS = [
        [14, async () => { const [id] = some(await ids('a'), 1); return id === undefined ? null : change('an edit', 'updateCell', 'a', id, pick(['v', 'w']), value(), undefined, EDIT_LIMIT); }],
        [8, async () => { const rows = some(await ids('a'), 5); return rows.length === 0 ? null : change('a batch edit', 'updateCellBatch', 'a', rows.map(rowId => ({ rowId, column: pick(['v', 'w']), value: value() })), 'Edit', EDIT_LIMIT); }],
        [4, async () => { const rows = some(await keys(), 2); return rows.length === 0 ? null : change('an edit by key', 'updateCellBatch', 'k', rows.map(rowId => ({ rowId, column: 'v', value: value() })), 'Edit', EDIT_LIMIT); }],
        [3, async () => { const [id] = some(await ids('q'), 1); return id === undefined ? null : change('an edit of a UNIQUE column', 'updateCell', 'q', id, 'code', pick(['A', 'B', 'C', 'D', 'E']), undefined, EDIT_LIMIT); }],
        [6, async () => { const table = pick(['a', 'q']); const rows = some(await ids(table), 2); return rows.length === 0 ? null : change('a delete', 'deleteRows', table, rows); }],
        [6, async () => { const [table, row] = pick([['a', { v: value(), w: 'new' }], ['q', { code: pick(['A', 'F', 'G']) }], ['k', { k1: 'n' + below(5), k2: below(9), v: value() }]]); return change('an insert', 'insertRow', table, row, EDIT_LIMIT); }],
        [4, async () => change('an import', 'importRows', 'a', Array.from({ length: pick([1, 3, 80]) }, (_, n) => ({ v: 'imported ' + n, w: long(3) })), {})],
        [14, async () => replay('triggerUndo')],
        [10, async () => replay('triggerRedo')],
        [7, async () => aSave],
        [6, async () => aPage],
        [4, async () => consoleRun(pick(['SELECT count(*), group_concat(v) FROM a', 'SELECT k1 FROM k WHERE v IS NULL; SELECT 1']), () => ({ counts: false }))],
        [3, async () => consoleRun(pick(["UPDATE a SET w = 'console " + below(99) + "' WHERE id % 2 = 0", 'DELETE FROM q WHERE id > 5', "INSERT INTO q(code) VALUES ('A')", 'UPDATE a SET w = w WHERE 0']),
            ({ mutated }) => ({ counts: mutated === true, stops: 'console' }))],
        [1, async () => consoleRun('COMMIT', () => ({ saves: true }))],
        [1, async () => consoleRun('ROLLBACK', () => ({ saves: true }))],
        [1, async () => ({ ...change('a new table', 'createTable', 'made' + (++names), [{ name: 'x', type: 'TEXT' }]), effect: () => ({ counts: true, stops: 'schema' }) })],
        [1, async () => ({ ...change('a new view', 'createView', 'view' + (++names), 'SELECT id FROM a'), effect: () => ({ counts: true, stops: 'view' }) })]
    ];
    const weight = OPERATIONS.reduce((sum, [n]) => sum + n, 0);
    async function operation() {
        for (;;) {
            let at = below(weight);
            const [, make] = OPERATIONS.find(([n]) => (at -= n) < 0);
            const item = await make();
            if (item !== null) return item;
        }
    }

    // ---- changes that are held ------------------------------------------------
    async function settleHeld() {
        for (let tries = 0; held !== null; tries++) {
            if (tries > 12) fail('the changes stay held', held.text);
            counts.held++;
            const { choices } = held;
            const { before, beside } = await alone(async () => ({ before: await subject.inFile(), beside: theirs }));
            same([subject.unsaved(), subject.host.listDatabases().some(({ isDirty }) => isDirty)], [true, true], 'Edited while changes are held');
            // Without a choice it is tried again by itself, maybe now.
            for (const method of choices ? ['triggerUndo', 'insertRow', 'exportTable'] : []) {
                const args = method === 'insertRow' ? ['a', { v: 'too early' }, EDIT_LIMIT] : method === 'exportTable' ? [{ table: 'a' }, ['v'], {}, null, null] : [];
                const said = await subject.host.invoke(method, args).then(({ performed }) => (performed === false ? 'has to wait for the unsaved changes' : 'ok'), messageOf);
                if (!/has to wait for the unsaved changes/.test(said)) fail('changes are held, and ' + method + ' is answered', said);
            }
            const sample = await alone(async () => {
                await arm('off:0');
                follow();
                if (held === null) return null;
                return { table: await shown(), file: await subject.inFile() };
            });
            if (sample === null) break;
            const { table, file } = sample;
            // Back, and its answer was lost: asked again, it says so.
            const unheard = answer?.dropped && ['restored', 'standing'].includes(answer.state);
            if (!unheard && differences(table, file).length > 0) fail('what is shown while changes are held is not the file', differences(table, file).join('\n      '));
            if (theirs === beside && differences(before, file).length > 0) fail('the file changed while changes are held', differences(before, file).join('\n      '));
            const conflict = theirs !== null && theirs.back !== null;
            if (choices && conflict) counts.conflicts++;
            if (choices && !conflict && filler === null && !/could not be put back/.test(held.text)) fail('a refusal without a reason', held.text);
            const id = subject.host.activeDatabaseId();
            quiet ||= tries > 3;
            const way = pick(choices ? ['try', 'save', 'discard', 'refresh', 'reopen'] : ['try', 'try', 'save', 'page']);
            trace?.('      held: ' + way);
            if (way === 'try' || way === 'save') {
                freeDisk();
                // Where they are back unheard, SQLite holds the file for them, and there is no conflict.
                if (conflict && !unheard) {
                    subject.other.exec(theirs.back);
                    theirs = null;
                }
            }
            if (way === 'try') await subject.host.tryHeldChanges(id);
            else if (way === 'page') await subject.page().catch(error => { if (!FOR_A_LOSS.test(messageOf(error))) throw error; });
            else if (way === 'save') await ask(aSave);
            else {
                counts.discards++;
                if (way === 'discard') same(await subject.host.discardHeldChanges(id), { discarded: true }, 'Discard changes');
                else if (way === 'refresh') await subject.host.refreshFromDisk();
                else await reopen();
                follow();
                same([held, subject.unsaved()], [null, false], 'after ' + way);
                backToSave(way !== 'discard');
                takeTheirs();
                if (way !== 'discard') {
                    // What they wrote is below the reopened database, and the history starts there.
                    list = [...list.slice(0, saved - 2), list[saved - 1], list[saved - 2], ...list.slice(saved)].filter(Boolean);
                }
            }
            follow();
        }
    }
    async function reopen() {
        await subject.host.closeDatabase(subject.host.activeDatabaseId());
        await subject.host.openFromShellPath(subject.file);
        if ((await subject.host.invoke('initialize', []))?.engine !== 'native') fail('not opened natively again');
    }

    async function compare(what) {
        for (let round = 0; ; round++) {
            const losses = lossesSoFar();
            quiet = round > 2;
            await alone(() => arm('off:0'));
            await subject.page().catch(error => { if (!FOR_A_LOSS.test(messageOf(error))) throw error; });
            follow();
            await settleHeld();
            freeDisk();
            if (lossesSoFar() === losses && round > 0) break;
        }
        quiet = true;
        // A retry can arm a later failure even when it had nothing to restore.
        // The last page and both table dumps must all succeed without injection.
        await alone(() => arm('off:0'));
        await subject.page();
        quiet = false;
        follow();
        if (held !== null) fail('held again with nothing in the way', held.text);
        takeTheirs();
        await syncTwin();
        const wrong = [...differences(await subject.tables(), await twin.tables()).map(text => 'shown: ' + text),
            ...differences(await subject.inFile(), await twin.inFile()).map(text => 'in the file: ' + text)];
        if (wrong.length > 0) fail(what + ': the tables differ', wrong.join('\n      '));
        same([subject.unsaved(), subject.host.listDatabases().some(({ isDirty }) => isDirty)], [twin.unsaved(), twin.unsaved()], what + ': Edited');
        if (noEntry) {
            noEntry = false;
            await subject.host.saveToDisk();
            await subject.host.refreshFromDisk();
            events.length = 0;
            add({ ...SAVE });
            add({ ...FORGET });
            await syncTwin();
        }
    }

    try {
        await syncTwin();
        for (let n = 1; n <= steps; n++) {
            const items = [await operation()];
            if (chance(0.25)) {
                items.push(await operation());
                counts.together++;
            }
            step = 'step ' + n + ' (' + items.map(({ name }) => name).join(', and at once ') + ')' + (autoCommit ? ' with Auto-Commit' : '');
            trace?.(step);
            counts.operations += items.length;
            const before = lossesSoFar();
            armed = false;
            answer = null;
            noneBack = late = false;
            together = items.length > 1;
            if (chance(0.06)) {
                autoCommit = !autoCommit;
                await subject.host.invoke('updateExtensionSetting', ['autoCommit', autoCommit]);
            }
            if (mount !== null && chance(0.3)) {
                fillDisk();
                counts.full++;
            } else if (chance(0.45)) {
                await arm(items.some(({ saves }) => saves) && chance(0.6) ? 'commit:1' : chance(0.1) ? 'keep:1' : 'any:' + (2 + below(chance(0.3) ? 200 : 60)));
            }
            await Promise.all(items.map(ask));
            follow();
            await compare('after it');
            const lost = lossesSoFar() - before;
            counts.losses += lost;
            if (answer?.state === 'restored') counts.back++;
            if (chance(0.04)) {
                const how = pick(['Refresh From Disk', 'closed and opened again']);
                step = 'step ' + n + ' (' + how + ')';
                trace?.(step);
                counts.discards++;
                if (how === 'Refresh From Disk') await subject.host.refreshFromDisk();
                else await reopen();
                backToSave(true);
                follow();
                await compare('after it');
            }
        }
        // What undo and redo do from here to both ends, and what a Save then writes.
        for (const method of ['triggerUndo', 'triggerRedo']) {
            for (let n = 1; ; n++) {
                step = method + ' ' + n + ' at the end';
                answer = null;
                noneBack = late = false;
                together = false;
                const at = list.length;
                await ask(replay(method));
                follow();
                await compare('after it');
                if (list[at]?.outcome?.performed !== true) break;
            }
            if (chance(0.5)) {
                step = 'a Save at the end';
                await ask(aSave);
                follow();
                await compare('after it');
            }
        }
    } catch (error) {
        trace?.('the sidecar said:\n' + subject.sidecar()?.stderr.split('\n').slice(-12).map(line => line.slice(0, 200)).join('\n'));
        trace?.('on the list: ' + list.map(({ name, counts, stops }, at) => at + (counts ? '+' : '-') + (stops ?? '') + ' ' + name.slice(0, 24)).join(', ') + '; begun ' + begun + ', saved ' + saved);
        throw error;
    } finally {
        freeDisk();
        await subject.close();
        await twin?.close();
        for (const file of made) remove(file);
    }
    return counts;
}

/** `run` with the path of a disk of 8 MB it can fill: a disk image, which needs no rights on macOS. */
async function onSmallDisk(scratch, run) {
    const mount = path.join(scratch, 'host-disk');
    fs.mkdirSync(mount, { recursive: true });
    execFileSync('hdiutil', ['create', '-quiet', '-size', '8m', '-fs', 'HFS+', '-volname', 'sqlx-lane-host', mount + '.dmg']);
    execFileSync('hdiutil', ['attach', '-quiet', '-nobrowse', '-noautoopen', '-mountpoint', mount, mount + '.dmg']);
    try {
        return await run(mount);
    } finally {
        execFileSync('hdiutil', ['detach', '-quiet', '-force', mount]);
    }
}

/** The native lane's fixed seeds, on macOS also on a small disk. Answers the number of checks. */
export async function runHostRandomCases({ binary, scratch, note }) {
    const check = async (name, run, least, runCase = runHostRandomCase) => {
        const label = 'host-random/' + name;
        try {
            const sum = {};
            await run(async (seed, options) => {
                const counts = await runCase({ binary, scratch, seed, steps: 30, ...options });
                if (counts.late > 0) throw new Error('seed ' + seed + ': a change came before a pending restore');
                for (const [what, count] of Object.entries(counts)) sum[what] = (sum[what] ?? 0) + count;
            });
            for (const [what, count] of Object.entries(least)) if (!(sum[what] >= count)) throw new Error('too little happened: ' + JSON.stringify(sum));
            note(true, label, JSON.stringify(sum));
        } catch (error) {
            note(false, label, String(error?.message ?? error));
        }
    };
    const first = n => Array.from({ length: n }, (_, i) => i + 1);
    async function batch(seeds, one) {
        const results = await Promise.allSettled(first(4).map(async () => { while (seeds.length) await one(seeds.shift()); }));
        for (const result of results) if (result.status === 'rejected') throw result.reason;
    }
    await check('random runs of the host against a twin that loses nothing', async (one) => {
        await batch([...first(24), 67, 271, 5631, 5653, 5896, 5994, 6045, 6342, 6642, 7808, 8209, 8284, 8405],
            seed => one(seed, { steps: seed === 8209 ? 60 : 30 }));
        await batch([8496, 8593, 8663, 8771, 8921, 9150], seed => one(seed, { steps: 80 }));
    }, { losses: 100, back: 40, partly: 4, gone: 10, held: 8, saves: 100, cut: 1 });
    await check('the file goes away during a read, a change or a Save', async one => {
        await batch([...first(32), 37, 89, 97, 225, 282, 1158], one);
        for (const seed of [12, 23]) await one(seed, { shellRefusal: true });
        await one(12, { tabs: true });
    }, { clean: 4, auto: 4, waiting: 4, two: 3, discard: 1, close: 1, refresh: 1, retry: 1, shell: 2 }, runHostDriveCase);
    if (process.platform !== 'darwin') return 2;
    await check('random runs on a disk that is full now and then', (one) => onSmallDisk(scratch, async (mount) => {
        for (let seed = 1; seed <= 6; seed++) await one(seed, { mount });
    }), { full: 30, back: 10 });
    return 3;
}
