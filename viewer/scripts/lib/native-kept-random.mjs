/**
 * The unsaved changes a restore brings back, against a twin that never lost
 * them: the same random operations (edits, batch edits, JSON merges, deletes,
 * inserts, imports, undo, redo, evictions, drops, Save, console reads, writes,
 * COMMIT, ROLLBACK and Stop, schema and pragma changes) go to two sidecars of
 * the shipped bundle. One loses its session transaction at random calls
 * (native-losing-bundle.mjs): inside an operation, between an answer and the
 * copy behind it, inside a restore. After each loss it is restored, and every
 * table, the answer, what undo and redo then do and what a Save writes are
 * compared. The twin sets a savepoint before each operation, so that it can go
 * back to the operation a restore says it reached.
 *
 * `pulledOut`: most of the losses are of the file itself, which the restore opens
 * again (native-file-away.mjs). The history of what was saved before is gone then.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { cellEditArgs, rowDeleteArgs, startSidecar } from './native-sidecar-lane.mjs';
import { losingBundle } from './native-losing-bundle.mjs';
import { encodePrimaryKeyRecordId } from '../../src/core/row-identity.ts';

const SCHEMA = [
    'CREATE TABLE a(id INTEGER PRIMARY KEY, v, w TEXT, n INTEGER CHECK(n IS NULL OR n < 1000000))',
    'CREATE TABLE k(k1 TEXT, k2 INTEGER, v, u, PRIMARY KEY(k1, k2)) WITHOUT ROWID',
    'CREATE TABLE q(id INTEGER PRIMARY KEY, code TEXT UNIQUE, v)',
    'CREATE TABLE au(id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)',
    'CREATE TABLE j(id INTEGER PRIMARY KEY, doc TEXT)',
    'CREATE TABLE tr(id INTEGER PRIMARY KEY, v)',
    'CREATE TABLE log(seq INTEGER PRIMARY KEY, what)',
    'CREATE TRIGGER tr_log AFTER UPDATE ON tr BEGIN INSERT INTO log(what) VALUES (old.v); END'
];
const KEY = [{ identifier: 'k1', declaredType: 'TEXT', position: 1 }, { identifier: 'k2', declaredType: 'INTEGER', position: 2 }];
const keyId = ([k1, k2]) => encodePrimaryKeyRecordId(KEY, [k1, BigInt(k2)]);

export function generator(seed) {
    let s = (seed * 2654435761 + 12345) >>> 0;
    const next = () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const below = (n) => Math.floor(next() * n);
    return { below, chance: (p) => next() < p, pick: (list) => list[below(list.length)] };
}

/** One sidecar and the calls the page makes of it. */
export function client(binary, dbPath, scratch, trace = null) {
    const session = startSidecar(binary, dbPath, 'rw', { script: losingBundle(scratch) });
    let sequence = 0;
    const call = async (method, payload = [], fields = {}) => {
        const [answer] = await session.sendTogether([{
            channel: 'rpc', content: { kind: 'invoke', messageId: 'k' + (++sequence), targetMethod: method, payload, ...fields }
        }], 30000);
        trace?.(method, JSON.stringify(payload).slice(0, 90), JSON.stringify(answer.content, (_key, value) => (typeof value === 'bigint' ? value + 'n' : value)).slice(40, 330));
        return answer.content;
    };
    return {
        session, call,
        change: (method, payload) => call(method, payload, { inSession: true }),
        console: (sql, options = {}) => call('runConsole', [sql, { ...options, nativeSession: { begin: true } }]),
        nextId: () => 'k' + (sequence + 1),
        async rows(sql) {
            const answer = await call('runQuery', [sql]);
            if (answer.success !== true) throw new Error('reading failed: ' + answer.errorMessage);
            return answer.data[0]?.rows ?? [];
        },
        async close() {
            session.endStdin();
            await session.untilExit();
        }
    };
}

const exact = (column) => "typeof(" + column + ") || ':' || CASE typeof(" + column + ") WHEN 'real' THEN printf('%!.20g', " + column +
    ") || (atan2(" + column + ", -1.0) < 0) WHEN 'null' THEN '' ELSE hex(CAST(" + column + ' AS BLOB)) END';

/** Every table's rows, exactly, and the schema, as one text a table. */
const TABLES_SQL = "SELECT name FROM sqlite_schema WHERE type = 'table' AND (name NOT LIKE 'sqlite_%' OR name = 'sqlite_sequence') ORDER BY name";
export async function dump(read) {
    const out = {};
    out['(schema)'] = JSON.stringify(await read("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY name"));
    for (const [table] of await read(TABLES_SQL)) {
        const columns = (await read('SELECT name FROM pragma_table_info(\'' + table + '\') ORDER BY cid')).map(([name]) => '"' + name + '"');
        out[table] = JSON.stringify(await read('SELECT ' + columns.map(exact).join(" || '|' || ") + ' FROM "' + table + '" ORDER BY 1'));
    }
    return out;
}
export function differences(a, b) {
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(name => a[name] !== b[name])
        .map(name => name + ':\n      subject ' + String(a[name]).slice(0, 700) + '\n      twin    ' + String(b[name]).slice(0, 700));
}

/** One random run. Answers what it did; throws, naming the step, where the two differ. */
export async function runKeptRandomCase({ binary, scratch, seed, steps = 40, trace = null, pulledOut = false }) {
    const { below, chance, pick } = generator(seed);
    const counts = { operations: 0, losses: 0, restored: 0, partly: 0, refusals: 0, gaps: 0, saves: 0, discards: 0, historyLost: 0, left: 0, ...(pulledOut ? { reopened: 0 } : {}) };
    const encoding = ['UTF-8', 'UTF-16le', 'UTF-16be'][seed % 3];
    const journal = seed % 2 === 0 ? 'WAL' : 'DELETE';
    const paths = ['subject', 'twin'].map(name => path.join(scratch, 'kept-' + seed + '-' + name + '.db'));
    for (const file of paths) {
        for (const suffix of ['', '-wal', '-shm', '-journal']) fs.rmSync(file + suffix, { force: true });
        const db = new DatabaseSync(file);
        db.exec("PRAGMA encoding = '" + encoding + "'; PRAGMA journal_mode = " + journal + '; ' + SCHEMA.join('; ') + ';' +
            "INSERT INTO a VALUES (1, 'one', 'w1', 1), (2, 2, 'w2', 2), (3, 3.25, NULL, 3), (4, x'00ff', 'w4', 4), (5, NULL, 'w5', 5), (6, 9007199254740995, '', 6);" +
            "INSERT INTO k VALUES ('a', 1, 'x', 1), ('a', 2, 'y', 2), ('b', 1, NULL, 3), ('c', 7, 1.5, 4);" +
            "INSERT INTO q VALUES (1, 'A', 1), (2, 'B', 2), (3, 'C', 3); INSERT INTO au(v) VALUES ('first'), ('second');" +
            "INSERT INTO j VALUES (1, '{\"a\":1}'), (2, '{\"a\":{\"b\":2}}'); INSERT INTO tr VALUES (1, 'x'), (2, 'y');");
        db.close();
    }
    const subject = client(binary, paths[0], scratch, trace);
    const twin = client(binary, paths[1], scratch);
    const file = new DatabaseSync(paths[0]);

    // What the page would hold: entries as {s, t}, the ids of the two sides.
    let tracker = { done: [], undone: [] };
    let saved = { done: [], undone: [] };
    let gone = new Set();
    /** The operations of the open transaction: the savepoint the twin set before each, and the tracker then. */
    let made = [];
    /** How many of them stand before the first that cannot be replayed, and why; null: all can. */
    let barrier = null;
    let savepoints = 0;
    let lossesKnown = 0;
    let armed = false;
    /** The file itself is to go, or went: its transaction still stands. */
    let goes = false;
    let reopened = 0;
    let failedAt = null;
    let step = '';
    const fail = (what, detail = '') => {
        throw new Error('seed ' + seed + ', ' + step + ': ' + what + (detail ? '\n      ' + detail : ''));
    };
    const same = (actual, expected, what) => {
        if (JSON.stringify(actual) !== JSON.stringify(expected)) fail(what, JSON.stringify(actual) + ', expected ' + JSON.stringify(expected));
    };
    const copyOf = ({ done, undone }) => ({ done: [...done], undone: [...undone] });
    const without = ({ done, undone }) => ({ done: done.filter(e => !gone.has(e.s)), undone: undone.filter(e => !gone.has(e.s)) });

    async function compareTables(what) {
        const read = (side) => (sql) => side.rows(sql);
        const differing = differences(await dump(read(subject)), await dump(read(twin)));
        if (differing.length > 0) fail(what, differing.join('\n      '));
    }
    const emptied = () => {
        made = [];
        barrier = null;
    };
    async function twinSavepoint() {
        const name = 'lane_' + (++savepoints);
        const set = await twin.call('runQuery', ['SAVEPOINT ' + name]);
        if (set.success !== true) fail('the twin refused a savepoint', set.errorMessage);
        return name;
    }
    /** The losses this answer tells of beyond those known. */
    function lostIn(answer) {
        const count = answer.sessionsLost ?? 0;
        if (count === lossesKnown) return false;
        if (count !== lossesKnown + 1) fail('more than one loss told at once', String(count));
        lossesKnown = count;
        return true;
    }

    /**
     * After a loss, with the twin holding every operation that succeeded. gapPossible:
     * the last of them was answered before the loss, so its copy may be missing.
     */
    async function restore(gapPossible) {
        if (chance(0.08) && made.length > 0 && !goes) {
            await goOnWithout();
            return;
        }
        let told = await restoreOnce(gapPossible);
        // What was armed for the restore and did not fire there takes the restored transaction back.
        while (armed) {
            const answer = await subject.call('runQuery', ["SELECT 'lose:off:0'"]);
            armed = goes = false;
            if (lostIn(answer)) told = await restoreOnce(false);
        }
        goes = false;
        for (const entry of [...tracker.done, ...tracker.undone]) {
            const held = await subject.call('historyEntriesHeld', [[entry.s]]);
            same(held.data.held, [entry.s], 'an entry the page holds is held');
        }
        await compareTables('after a restore (' + told + ')');
    }
    /** The page makes a change before it asks: what was lost stays lost, and the change is the first of a new list. */
    async function goOnWithout() {
        counts.losses++;
        counts.left++;
        const lost = made.length;
        await twin.call('runQuery', ['ROLLBACK']);
        back(saved);
        emptied();
        const before = { savepoint: null, tracker: copyOf(tracker) };
        const answers = [];
        for (const side of [subject, twin]) {
            if (side === twin) before.savepoint = await twinSavepoint();
            answers.push(await side.change('insertRowWithHistory', ['a', { v: 'after a loss', w: null }]));
        }
        if (answers.some(answer => answer.success !== true)) fail('the change after a loss', JSON.stringify(answers));
        entry(...answers);
        made.push(before);
        const asked = await subject.call('restoreUnsavedChanges');
        const { said, ...answer } = asked.data;
        same([answer, Number.isSafeInteger(said)], [{ state: 'standing', lost, ...(reopened > 0 ? { reopened } : {}), open: true }, true], 'a restore asked for too late');
        await compareTables('after a loss that was left');
    }
    /** Back to what the page held then; what it has told the engine to drop stays gone. */
    function back(to) {
        tracker = without(to);
        const held = new Set([...tracker.done, ...tracker.undone].map(({ s }) => s));
        unheld = unheld.filter(({ s }) => !held.has(s));
    }
    async function restoreOnce(gapPossible) {
        counts.losses++;
        // One this connection has lost already has nothing more to lose.
        if (chance(0.35)) {
            goes = pulledOut && chance(0.7);
            await subject.call('runQuery', ["SELECT 'lose:" + (goes ? pick(['die', 'die-cached']) : 'any') + ':' + (1 + below(80)) + "'"]);
            armed = true;
        }
        let answer;
        for (let attempt = 0; ; attempt++) {
            answer = await subject.call('restoreUnsavedChanges');
            if (answer.success !== true) fail('the restore failed', answer.errorMessage);
            // A file that went inside a restore is counted with the next answer.
            if (pulledOut) lossesKnown = answer.sessionsLost ?? 0;
            same(answer.sessionsLost ?? 0, lossesKnown, 'a loss in a restore is told as its refusal alone');
            if (answer.data.state !== 'refused') break;
            counts.refusals++;
            same([answer.data.code, answer.data.open], ['unreadable', false], 'a refused restore');
            if (attempt > 2) fail('the restore is refused again and again', answer.data.message);
        }
        const { state, restored, of, stoppedBy, applied, redoable } = answer.data;
        if ((answer.data.reopened ?? 0) !== reopened) {
            counts.reopened += answer.data.reopened - reopened;
            ({ reopened } = answer.data);
            await withoutOlderHistory(new Set([...applied ?? [], ...redoable ?? []]));
        }
        if (made.length === 0 && state === 'nothing') {
            // Nothing was in effect in it; the twin's still has the history.
            emptied();
            return 'nothing unsaved';
        }
        // A console run that failed as the file went can have left something, for all the engine knows.
        same([state, failedAt === 'console' && of === made.length + 1 ? of - 1 : of], ['restored', made.length], 'the restore');
        const reach = barrier === null ? made.length : barrier.at;
        let expected = [reach, barrier === null ? null : barrier.reason];
        if (gapPossible && restored === made.length - 1 && made.length - 1 < reach) {
            counts.gaps++;
            expected = [made.length - 1, 'unknown'];
        }
        // A console run that left nothing stops a restore only where something came after it.
        if (restored === made.length && (stoppedBy === null || stoppedBy === failedAt)) expected[1] = stoppedBy;
        same([restored, stoppedBy], expected, 'how far the restore reached');
        if (restored < made.length) {
            counts.partly++;
            const undone = await twin.call('runQuery', ['ROLLBACK TO ' + made[restored].savepoint]);
            if (undone.success !== true) fail('the twin could not go back', undone.errorMessage);
            back(made[restored].tracker);
        }
        counts.restored += restored;
        made.length = restored;
        barrier = null;
        // Every entry the answer names stands as the page has it, or the page let go of it and has not said so yet.
        for (const [ids, list, word] of [[applied, tracker.done, 'applied'], [redoable, tracker.undone, 'redoable']]) {
            for (const id of ids) if (![...list, ...unheld].some(e => e.s === id)) fail('an entry called ' + word + ' that the page does not hold so', String(id));
        }
        const ended = restored > 0 && answer.data.open === false;
        if (ended) await nothingInEffect();
        if (!armed && chance(0.3)) {
            const again = await subject.call('restoreUnsavedChanges');
            same(again.data, restored === 0 || ended ? { state: 'nothing', ...(reopened > 0 ? { reopened } : {}), open: false } : answer.data, 'a second restore');
        }
        return restored + ' of ' + of;
    }

    /** The subject's transaction ended with everything in it undone: it is back at the file, where a trigger's rows and a sequence went back too. */
    async function nothingInEffect() {
        const [last] = Object.values(file.prepare('SELECT coalesce(max(seq), 0) FROM log').get());
        const [sequence] = Object.values(file.prepare("SELECT coalesce(max(seq), 0) FROM sqlite_sequence WHERE name = 'au'").get());
        await twin.call('runQuery', ['DELETE FROM log WHERE seq > ' + last]);
        await twin.call('runQuery', ["UPDATE sqlite_sequence SET seq = " + sequence + " WHERE name = 'au'"]);
        emptied();
    }

    /** The file was opened again: what the page holds of the history is what the restore put back, `listed`, and nothing older. */
    async function withoutOlderHistory(listed) {
        // The page's trackers of before each operation too: a restore goes back to one of them.
        const entries = [...new Map([tracker, saved, ...made.map((before) => before.tracker)]
            .flatMap(({ done, undone }) => [...done, ...undone]).map((entry) => [entry.s, entry])).values()].filter(({ s }) => !gone.has(s));
        // Where the next loss is this read's, the answer of the restore has to do.
        const held = new Set((await subject.call('historyEntriesHeld', [entries.map(({ s }) => s)])).data?.held ?? listed);
        for (const { s } of entries) {
            if (held.has(s) !== listed.has(s)) fail('an entry is held and not named, or named and not held', String(s));
            if (!held.has(s)) gone.add(s);
        }
        tracker = without(tracker);
        // What a ROLLBACK goes back to: every entry that is held now is in the transaction, and would go with it.
        saved = { done: [], undone: [] };
        for (const before of made) before.tracker = without(before.tracker);
    }

    /** Has a call from now on fail. One of this read's own can be the one. */
    async function arm(what) {
        armed = true;
        goes = pulledOut && /any/.test(what) && chance(0.7);
        if (goes) what = what.replace('any', pick(['die', 'die-cached']));
        const answers = [await subject.call('runQuery', ['SELECT ' + what]), await subject.call('ping')];
        if (answers.map(lostIn).includes(true)) {
            armed = false;
            await restore(false);
        } else if (answers[0].success !== true) armed = false;
    }

    async function armSometimes() {
        if (armed || !chance(0.3)) return;
        await arm(chance(0.25) ? "'lose:keep:1'" : "'lose:any:" + (1 + below(130)) + "'");
    }

    /**
     * One operation on both sides. send(side, id) sends it; took(answerS, answerT): the page's own books.
     * kind: 'entry' (the restore can replay it), or why it cannot.
     */
    async function operate(kind, send, took, mayArm = armSometimes) {
        counts.operations++;
        await mayArm();
        const trackerBefore = copyOf(tracker);
        const answer = await send(subject, 's');
        // A console run whose change went with the transaction behind it says so, as one that failed does.
        const failed = answer.success !== true || answer.data?.error !== undefined || answer.data?.rolledBackBy === 'error';
        let lost = lostIn(answer);
        trace?.('   ' + step, lost ? 'LOST' : '');
        if (lost && failed) {
            armed = false;
            // On a file that went nothing could take a half of it back, so the engine cannot rule it out.
            failedAt = goes && kind !== 'entry' ? kind : null;
            await restore(false);
            failedAt = null;
            return;
        }
        // Nothing was unsaved, so the failure took nothing with it.
        if (failed && made.length === 0 && /disk I\/O error|took it back/.test(String(answer.errorMessage ?? answer.data?.error))) {
            armed = false;
            return;
        }
        const savepoint = await twinSavepoint();
        const twinAnswer = await send(twin, 't');
        const twinFailed = twinAnswer.success !== true || twinAnswer.data?.error !== undefined;
        if (failed !== twinFailed) {
            fail('one side refused what the other did', JSON.stringify([answer.errorMessage ?? answer.data?.error, twinAnswer.errorMessage ?? twinAnswer.data?.error]));
        }
        const ended = !lost && answer.nativeSession?.open === false;
        const counted = kind === 'console' ? answer.data?.mutated === true && !ended : !failed;
        if (!failed) took?.(answer, twinAnswer);
        if (counted) made.push({ savepoint, tracker: trackerBefore });
        if (kind !== 'entry' && barrier === null && !ended && (counted || kind === 'console')) barrier = { at: made.length - (counted ? 1 : 0), reason: kind };
        // Whatever the loss behind the answer was, the next one tells of it.
        if (!lost) lost = lostIn(await subject.call('ping'));
        if (ended && (goes || !lost)) {
            await nothingInEffect();
            if (answer.nativeSession.historyLost === true) {
                counts.historyLost++;
                back(saved);
            }
        }
        if (lost) {
            armed = false;
            await restore(kind === 'entry' && !failed && !ended);
        }
    }

    const long = (n) => String.fromCharCode(97 + below(26)).repeat(n);
    const value = () => pick([
        () => null, () => below(100), () => 2 ** 53 + 1 + below(1000) * 2, () => below(1000) / 8, () => -0.5, () => '',
        () => 'text ' + below(1000), () => 'nul\u0000\u{1F600}' + below(9), () => long(1 + below(3000)),
        () => new Uint8Array(Array.from({ length: below(40) }, () => below(256))), () => '\u{FEFF}' + below(9)
    ])();
    const ids = async (table) => (await twin.rows('SELECT id FROM ' + table + ' ORDER BY id')).map(([id]) => Number(id));
    const keys = async () => (await twin.rows('SELECT k1, k2 FROM k ORDER BY k1, k2'));
    const some = (list, most) => {
        const from = [...list];
        const out = [];
        for (let n = 1 + below(most); n > 0 && from.length > 0; n--) out.push(...from.splice(below(from.length), 1));
        return out;
    };
    const entry = (answer, twinAnswer) => {
        const made = { s: answer.data.history.id, t: twinAnswer.data.history.id };
        const cut = tracker.undone;
        tracker = { done: [...tracker.done, made], undone: [] };
        unheld.push(...cut);
    };
    /** Entries the page let go of and has not told the engine of yet. */
    let unheld = [];
    const edit = (table, updates) => operate('entry', (side) => side.change('updateCellBatch', cellEditArgs(table, updates)), entry);

    const OPERATIONS = [
        [14, 'an edit', async () => { const [id] = some(await ids('a'), 1); if (id !== undefined) await edit('a', [{ rowId: id, column: pick(['v', 'w', 'n']), value: value() }]); }],
        [8, 'a batch edit', async () => {
            const rows = some(await ids('a'), 5);
            if (rows.length > 0) await edit('a', rows.flatMap(rowId => pick([['v'], ['v', 'w'], ['w']]).map(column => ({ rowId, column, value: value() }))));
        }],
        [3, 'an edit of a rowid', async () => { const [id] = some(await ids('a'), 1); if (id !== undefined) await edit('a', [{ rowId: id, column: 'id', value: 100 + below(50) }]); }],
        [6, 'an edit by key', async () => { const rows = some(await keys(), 3); if (rows.length > 0) await edit('k', rows.map(row => ({ rowId: keyId(row), column: pick(['v', 'u']), value: value() }))); }],
        [2, 'an edit of a key', async () => { const [row] = some(await keys(), 1); if (row) await edit('k', [{ rowId: keyId(row), column: 'k2', value: 50 + below(40) }]); }],
        [4, 'an edit of a UNIQUE column', async () => { const [id] = some(await ids('q'), 1); if (id !== undefined) await edit('q', [{ rowId: id, column: 'code', value: pick(['A', 'B', 'C', 'D', 'E' + below(9)]) }]); }],
        [4, 'an edit with a trigger', async () => { const [id] = some(await ids('tr'), 1); if (id !== undefined) await edit('tr', [{ rowId: id, column: 'v', value: value() }]); }],
        [4, 'a JSON merge', async () => { const [id] = some(await ids('j'), 1); if (id !== undefined) await edit('j', [{ rowId: id, column: 'doc', value: '{"m' + below(4) + '":' + below(99) + '}', operation: 'json_patch' }]); }],
        [6, 'a delete', async () => { const table = pick(['a', 'q', 'au', 'tr']); const rows = some(await ids(table), 2); if (rows.length > 0) await operate('entry', (side) => side.change('deleteRows', rowDeleteArgs(table, rows)), entry); }],
        [3, 'a delete by key', async () => { const rows = some(await keys(), 2); if (rows.length > 0) await operate('entry', (side) => side.change('deleteRows', rowDeleteArgs('k', rows.map(keyId))), entry); }],
        [6, 'an insert', async () => {
            const [table, row] = pick([['a', { v: value(), w: 'new' }], ['au', { v: 'auto ' + below(99) }], ['q', { code: pick(['A', 'F', 'G' + below(9)]), v: value() }], ['k', { k1: 'n' + below(5), k2: below(9), v: value() }]]);
            await operate('entry', (side) => side.change('insertRowWithHistory', [table, row]), entry);
        }],
        [4, 'an import', async () => {
            const n = pick([1, 3, 80]);
            const rows = Array.from({ length: n }, (_, index) => ({ v: 'imported ' + index, w: long(3) }));
            await operate('entry', (side) => side.change('importRows', ['a', rows, {}]), entry);
        }],
        [3, 'a large edit', async () => {
            const rows = await ids('a');
            if (rows.length > 0) await edit('a', rows.map(rowId => ({ rowId, column: 'v', value: value() })));
        }],
        [16, 'an undo', async () => {
            // First: a file that is opened again there has less history.
            await armSometimes();
            const last = tracker.done.at(-1);
            if (last) {
                await operate('entry', (side, id) => side.change('undoHistoryEntry', [last[id]]),
                    () => { tracker = { done: tracker.done.slice(0, -1), undone: [...tracker.undone, last] }; }, () => {});
            }
        }],
        [12, 'a redo', async () => {
            await armSometimes();
            const last = tracker.undone.at(-1);
            if (last) {
                await operate('entry', (side, id) => side.change('redoHistoryEntry', [last[id]]),
                    () => { tracker = { done: [...tracker.done, last], undone: tracker.undone.slice(0, -1) }; }, () => {});
            }
        }],
        [5, 'an eviction', async () => {
            if (tracker.done.length > 1) {
                unheld.push(tracker.done[0]);
                tracker = { done: tracker.done.slice(1), undone: tracker.undone };
            }
        }],
        [5, 'a drop of what the page let go of', async () => {
            if (unheld.length === 0) return;
            const answer = await subject.call('dropHistoryEntries', [unheld.map(({ s }) => s)]);
            // One that failed is made later: the page has let go of them.
            await side2(twin, 'dropHistoryEntries', [unheld.map(({ t }) => t)]);
            for (const { s } of unheld) gone.add(s);
            unheld = [];
            if (answer.success !== true && !/disk I\/O error/.test(answer.errorMessage) && (answer.sessionsLost ?? 0) === lossesKnown) {
                fail('a drop failed', answer.errorMessage);
            }
            if (lostIn(answer)) {
                armed = false;
                await restore(false);
            }
        }],
        [6, 'a Save', async () => {
            if (made.length === 0 && barrier === null) return;
            if (!armed && chance(0.3)) await arm("'lose:any:" + (1 + below(20)) + "'");
            if (made.length === 0 && barrier === null) return;
            const answer = await subject.call('runQuery', ['COMMIT']);
            if (lostIn(answer)) {
                armed = false;
                if (answer.success === true) fail('a Save that lost its changes succeeded');
                await restore(false);
                return;
            }
            if (answer.success !== true) fail('the Save failed', answer.errorMessage);
            await side2(twin, 'runQuery', ['COMMIT']);
            counts.saves++;
            emptied();
            saved = copyOf(tracker);
        }],
        [4, 'a console read', async () => { await operateRead(); }],
        [3, 'a console write', async () => {
            const sql = pick(["UPDATE a SET w = 'console " + below(99) + "' WHERE id % 2 = 0", "INSERT INTO log(what) VALUES ('console')", 'DELETE FROM q WHERE id > 5',
                "INSERT INTO q(code) VALUES ('A')", 'UPDATE a SET w = w WHERE 0', 'CREATE TABLE made' + (++savepoints) + '(x)']);
            await operate('console', (side) => side.console(sql));
        }],
        [2, 'a schema change', async () => { const name = 'extra' + (++savepoints); await operate('schema', (side) => side.change('createTable', [name, [{ name: 'x', type: 'TEXT' }]])); }],
        [1, 'a view', async () => { const name = 'view' + (++savepoints); await operate('view', (side) => side.change('createView', [name, 'SELECT id FROM a'])); }],
        [2, 'a console ROLLBACK', async () => {
            if (made.length === 0) return;
            await settleArmed();
            await discard(async (side) => side.console('ROLLBACK'));
        }],
        [2, 'a console COMMIT', async () => {
            if (made.length === 0) return;
            await settleArmed();
            for (const side of [subject, twin]) {
                const answer = await side.console('COMMIT');
                if (answer.data?.committed !== true) fail('the console did not commit', JSON.stringify(answer).slice(0, 300));
            }
            counts.saves++;
            emptied();
            saved = copyOf(tracker);
        }],
        [1, 'a Stop that discards', async () => {
            if (made.length === 0) return;
            await settleArmed();
            await discard(stopped);
        }]
    ];
    const side2 = async (side, method, payload) => {
        const answer = await side.call(method, payload);
        if (side === subject && lostIn(answer)) {
            armed = false;
            await restore(false);
        } else if (answer.success !== true) fail(method + ' failed', answer.errorMessage);
        return answer;
    };
    async function operateRead() {
        const sql = pick(['SELECT count(*) FROM a', "SELECT what FROM log", 'PRAGMA page_count']);
        if (sql.startsWith('PRAGMA')) { await operate('console', (side) => side.console(sql)); return; }
        const answer = await subject.console(sql);
        if (lostIn(answer)) {
            armed = false;
            await restore(false);
        }
    }
    /** Nothing armed is left for what is asked next. */
    async function settleArmed() {
        if (!armed) return;
        const answer = await subject.call('runQuery', ["SELECT 'lose:off:0'"]);
        armed = false;
        if (lostIn(answer)) await restore(false);
    }
    async function discard(by) {
        if (made.length === 0) return;
        for (const side of [subject, twin]) await by(side);
        counts.discards++;
        back(saved);
        emptied();
        const nothing = await subject.call('restoreUnsavedChanges');
        // A Stop that discards is counted with them.
        lossesKnown = nothing.sessionsLost ?? 0;
        same([nothing.data?.state, nothing.data?.open], ['nothing', false], 'what the user discarded is not restored');
        await twin.call('runQuery', ['ROLLBACK']);
        await compareTables('after a discard');
    }
    async function stopped(side) {
        const run = side.nextId();
        const answer = side.console('UPDATE a SET n = (WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 200000000) SELECT max(i) % 10 FROM c)', { unsavedEdits: true });
        for (let tries = 0; ; tries++) {
            await new Promise(resolve => setTimeout(resolve, 15));
            const [stop] = await side.session.sendTogether([{ channel: 'shell', content: { kind: 'stop-console', messageId: '__shell_stop_' + run + '_' + tries, run, force: true } }]);
            if (stop.content.outcome === 'stopped') break;
            if (tries > 200) fail('the run could not be stopped', stop.content.outcome);
        }
        const { data } = await answer;
        same([data?.stopped, data?.rolledBackTo], [true, 'transaction'], 'the stopped run');
    }

    try {
        for (const side of [subject, twin]) {
            const opened = await side.call('initializeDatabase', ['x.db', { path: side === subject ? paths[0] : paths[1], readOnlyMode: false }]);
            if (opened.success !== true) throw new Error(opened.errorMessage);
        }
        const total = OPERATIONS.reduce((sum, [weight]) => sum + weight, 0);
        for (let index = 0; index < steps; index++) {
            let at = below(total);
            const [, name, run] = OPERATIONS.find(([weight]) => (at -= weight) < 0);
            step = 'step ' + index + ' (' + name + ')';
            await run();
            if (chance(0.1)) { await settleArmed(); await compareTables('the tables after it'); }
        }
        step = 'the last Save';
        await settleArmed();
        await compareTables('the tables before it');
        if (made.length > 0 || barrier !== null) {
            for (const side of [subject, twin]) await side2(side, 'runQuery', ['COMMIT']);
        } else {
            await twin.call('runQuery', ['COMMIT']);
        }
        const files = [];
        for (const name of paths) {
            const db = new DatabaseSync(name);
            const check = Object.values(db.prepare('PRAGMA integrity_check').get())[0];
            if (check !== 'ok') fail('a file is damaged', check);
            files.push(await dump(async (sql) => {
                const statement = db.prepare(sql);
                statement.setReturnArrays(true);
                return statement.all();
            }));
            db.close();
        }
        const differing = differences(files[0], files[1]);
        if (differing.length > 0) fail('the files', differing.join('\n      '));
        return counts;
    } catch (error) {
        error.stderr = subject.session.stderr;
        throw error;
    } finally {
        file.close();
        await Promise.all([subject.close(), twin.close()]);
    }
}
