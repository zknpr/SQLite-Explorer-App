/**
 * A database whose file no longer answers (a drive that was pulled out, a share
 * that was taken away) and is there again: restoreUnsavedChanges opens it again
 * (worker.js openAgain, native-host.js fileAnswers) and puts the unsaved changes
 * back. native-losing-bundle.mjs brings the state about at any call and on every
 * system; on macOS disk images that are detached by force do, through the
 * shipped image. native-kept-changes.mjs has the restore itself.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { cellEditArgs, rowDeleteArgs, runOpenedFileCase, startSidecar } from './native-sidecar-lane.mjs';
import { withLane } from './native-kept-changes.mjs';
import { runKeptRandomCase } from './native-kept-random.mjs';
import { losingBundle } from './native-losing-bundle.mjs';
import { runMethodSweep } from './native-method-sweep.mjs';

const ROWS = "CREATE TABLE t(id INTEGER PRIMARY KEY, code TEXT); INSERT INTO t VALUES (1, 'a'), (2, 'b'), (3, 'c');" +
    'CREATE TABLE u(x); CREATE TABLE big(id INTEGER PRIMARY KEY, v TEXT);' +
    'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400) INSERT INTO big SELECT i, hex(randomblob(3000)) FROM n;';
const TABLES = 'PRAGMA journal_mode = DELETE; PRAGMA recursive_triggers = 1;' + ROWS;
const CODES = "SELECT coalesce(group_concat(code, ' '), '') AS codes FROM (SELECT code FROM t ORDER BY id)";

const same = (actual, expected, what) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${what}: ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
};
/** What an answer says of the changes, and how often the file was opened again. */
const said = ({ state, code, restored, of, stoppedBy, applied, redoable, reopened, open }) =>
    JSON.parse(JSON.stringify({ state, code, restored, of, stoppedBy, applied, redoable, reopened, open }));
const back = (restored, of, applied, { stoppedBy = null, redoable = [], reopened = 1 } = {}) =>
    ({ state: 'restored', restored, of, stoppedBy, applied, redoable, reopened, open: restored > 0 });
const CELL = ['big', 1, 'v'];
const PAGE = ['t', { columns: ['rowid', 'code'], limit: 10, offset: 0 }];

/** From here on the file does not answer; `mode`: native-losing-bundle.mjs. The read that asks for it is the first to meet it, and says so. */
async function pullOut(side, mode = 'die') {
    const before = (await side.call('ping')).sessionsLost ?? 0;
    const read = await side.call('runQuery', [`SELECT 'lose:${mode}:1'`]);
    // From the cache the same read is then answered where the worker asks twice.
    same([mode === 'die' && read.success, read.sessionsLost], [false, before + 1], 'the read that fails: ' + read.errorMessage);
}

const CASES = [
    {
        name: 'edits, a delete, an insert, an import and an undo are back once it is open again, and the next Save writes them',
        async run({ edit, change, undo, codes, side, restore, save, file, lost }) {
            await edit([[1, 'one'], [2, 'two']]);
            await change('deleteRows', rowDeleteArgs('t', [3]));
            await change('insertRowWithHistory', ['t', { code: 'new' }]);
            await change('importRows', ['t', [{ id: 10, code: 'ten' }, { id: 11, code: 'eleven' }], {}]);
            await edit([[1, 'undone']]);
            await undo(5);
            await pullOut(side);
            same((await side.call('fetchTableData', PAGE)).success, false, 'a read before the restore');
            same(said(await restore()), back(6, 6, [1, 2, 3, 4], { redoable: [5] }), 'the restore');
            same([await codes(), file(), await lost()], ['one two new ten eleven', 'a b c', 1], 'after the restore');
            await change('redoHistoryEntry', [5]);
            await save();
            same([file(), said(await restore())], ['undone two new ten eleven', { state: 'nothing', reopened: 1, open: false }], 'after the Save');
            for (const id of [5, 4, 3, 2, 1]) await undo(id);
            await save();
            same(file(), 'a b c', 'after every undo');
        }
    },
    {
        name: 'a Save that finds it gone fails, and the next one writes everything',
        async run({ edit, codes, side, restore, save, file, lost }) {
            await edit([[1, 'one']]);
            await edit([[2, 'two']]);
            await pullOut(side, 'die-cached');
            const refused = await side.call('runQuery', ['COMMIT']);
            same([refused.success, refused.error?.code, await lost(), file()], [false, 'ERR_NATIVE_SESSION_LOST_BEFORE_CALL', 1, 'a b c'], 'the Save');
            same([said(await restore()), await codes(), file()], [back(2, 2, [1, 2]), 'one two c', 'a b c'], 'the restore');
            await save();
            same(file(), 'one two c', 'the next Save');
        }
    },
    {
        name: 'the undo of what was saved before is gone with the connection, that of the unsaved changes is not',
        async run({ edit, undo, codes, side, restore, save }) {
            await edit([[1, 'one']]);
            await edit([[2, 'two']]);
            await edit([[3, 'three']]);
            await save();
            await undo(3);
            await edit([[1, 'uno']]);
            await pullOut(side);
            same([said(await restore()), await codes()], [back(2, 2, [4], { redoable: [3] }), 'uno two c'], 'the restore');
            same((await side.call('historyEntriesHeld', [[1, 2, 3, 4]])).data.held, [3, 4], 'the entries held');
            await undo(4);
            await side.change('redoHistoryEntry', [3]);
            same(await codes(), 'one two three', 'the undo and the redo');
            same((await edit([[2, 'dos']])).data.history.id, 5, 'the next entry');
        }
    },
    {
        name: 'with nothing unsaved it is opened again too, and is read and edited as before',
        async run({ edit, codes, side, restore, save, file }) {
            await edit([[1, 'one']]);
            await save();
            for (const reopened of [1, 2]) {
                await pullOut(side);
                same(said(await restore()), { state: 'nothing', reopened, open: false }, 'the restore');
                same(await codes(), reopened === 1 ? 'one b c' : 'one two c', 'a read');
                await edit([[reopened + 1, ['two', 'three'][reopened - 1]]]);
                await save();
            }
            same(file(), 'one two three', 'the file');
        }
    },
    {
        name: 'even with everything in the cache, further edits wait for the file to open again',
        async run({ edit, codes, side, restore, file }) {
            await edit([[1, 'one']]);
            await pullOut(side, 'die-cached');
            const refused = await side.change('updateCellBatch', cellEditArgs('t', [{ rowId: 2, column: 'code', value: 'two' }]));
            same([refused.success, refused.error?.code], [false, 'ERR_NATIVE_SESSION_LOST_BEFORE_CALL'], 'the edit');
            same([said(await restore()), await codes(), file()], [back(1, 1, [1]), 'one b c', 'a b c'], 'the restore');
            await edit([[2, 'two']]);
            await edit([[3, 'three']]);
            same([await codes(), file()], ['one two three', 'a b c'], 'the next edits');
        }
    },
    {
        name: 'the barrier of the list stays: what came after a console write is not put back',
        async run({ edit, codes, side, restore }) {
            await edit([[1, 'one']]);
            await side.console("UPDATE t SET code = 'console' WHERE id = 3");
            await edit([[2, 'two']]);
            await pullOut(side);
            same([said(await restore()), await codes()], [back(1, 3, [1], { stoppedBy: 'console' }), 'one b c'], 'the restore');
            await pullOut(side);
            same(said(await restore()), back(1, 1, [1], { reopened: 2 }), 'the next one');
        }
    },
    {
        name: 'the pragmas the user set for the session are set again, and the app\'s own are as after any open',
        async run({ side, edit, restore, file, save }) {
            const read = async () => {
                const out = {};
                for (const name of ['foreign_keys', 'synchronous', 'cache_size', 'recursive_triggers', 'journal_mode', 'temp_store', 'query_only', 'busy_timeout']) {
                    out[name] = (await side.rows('SELECT * FROM pragma_' + name))[0][0];
                }
                return out;
            };
            const first = await read();
            await pullOut(side);
            await restore();
            same(await read(), first, 'the pragmas of an open nobody changed');
            for (const [pragma, value] of [['foreign_keys', false], ['synchronous', 1], ['cache_size', -3000], ['journal_mode', 'TRUNCATE']]) {
                same((await side.call('setPragma', [pragma, value])).success, true, pragma);
            }
            await side.console('PRAGMA recursive_triggers = ON');
            await edit([[1, 'one']]);
            const before = await read();
            same([before.foreign_keys, before.synchronous, before.cache_size, before.recursive_triggers, before.journal_mode].map(String),
                ['0', '1', '-3000', '1', 'truncate'], 'the pragmas as set');
            await pullOut(side);
            same(said(await restore()), back(1, 1, [1], { reopened: 2 }), 'the restore');
            same(await read(), before, 'the pragmas after it');
            await save();
            same(file(), 'one b c', 'the file');
        }
    },
    {
        name: 'a cell that is being read in pieces does not stand in the way, wherever the file goes',
        async run({ side, edit, codes, restore }) {
            let met = 0;
            let lost = 0;
            for (let at = 1; at <= 30; at++) {
                await edit([[1, 'one']]);
                await side.call('runQuery', [`SELECT 'lose:die:${at}'`]);
                const opened = await side.call('openCellReadSession', CELL);
                if (opened.success === true) await side.call('readCellChunk', [opened.data.sessionId, 0, 3]);
                let answer = await restore();
                // It went inside the restore, whose answer says so or the next one does.
                if (answer.state === 'refused') answer = await restore();
                const told = (await side.call('ping')).sessionsLost ?? 0;
                await side.call('runQuery', ["SELECT 'lose:off:0'"]);
                if (((await side.call('ping')).sessionsLost ?? 0) > lost) answer = await restore();
                lost = (await side.call('ping')).sessionsLost ?? 0;
                if (told > lost) throw new Error('the count of losses went back');
                met = answer.reopened ?? 0;
                same([answer.open, await codes()], [true, 'one b c'], `the restore, call ${at}`);
                await side.call('runQuery', ['ROLLBACK']);
            }
            if (met < 3) throw new Error('the file went only ' + met + ' times');
        }
    },
    {
        name: 'another program changed the same cell meanwhile: refused whole, and there again once it is as it was',
        async run({ edit, side, codes, restore, other, file }) {
            await edit([[2, 'two']]);
            await edit([[1, 'one']]);
            // The transaction first, and the lock with it, as a drive that went lets go of them.
            await side.call('runQuery', ["SELECT 'lose:any:1'"]);
            await side.call('fetchTableData', PAGE);
            other.exec("UPDATE t SET code = 'theirs' WHERE id = 1");
            await pullOut(side);
            for (let asked = 0; asked < 2; asked++) {
                same([said(await restore()), file()], [{ state: 'refused', code: 'conflict', of: 2, reopened: 1, open: false }, 'theirs b c'], 'the restore');
            }
            other.exec("UPDATE t SET code = 'a' WHERE id = 1");
            same([said(await restore()), await codes()], [back(2, 2, [1, 2]), 'one two c'], 'the restore after it');
        }
    },
    {
        name: 'refused while it is away, with no database meanwhile; another file under its name is refused and left as it is',
        skip: process.platform === 'win32' && 'an open file keeps its name on Windows',
        async run({ edit, side, codes, restore, save, file, dbPath }) {
            const aside = dbPath + '.aside';
            const away = { state: 'refused', code: 'unreadable', of: 2, open: false };
            await edit([[1, 'one']]);
            await edit([[2, 'two']]);
            await pullOut(side);
            fs.renameSync(dbPath, aside);
            for (let asked = 0; asked < 2; asked++) same(said(await restore()), away, 'the restore while it is away');
            same([fs.existsSync(dbPath), fs.existsSync(dbPath + '-journal')], [false, false], 'nothing is made under the name');
            for (const method of [['fetchTableData', PAGE], ['runQuery', ['COMMIT']], ['runQuery', ['SELECT 1']]]) {
                same((await side.call(...method)).success, false, method[0] + ' with no database');
            }
            same((await side.change('updateCellBatch', cellEditArgs('t', [{ rowId: 3, column: 'code', value: 'x' }]))).success, false, 'an edit with no database');
            fs.copyFileSync(aside, dbPath);
            const other = fs.readFileSync(dbPath);
            const refused = await restore();
            same([said(refused), /^ERR_NATIVE_FILE_CHANGED: /.test(refused.message)], [away, true], 'another file: ' + refused.message);
            same([fs.readFileSync(dbPath).equals(other), fs.existsSync(dbPath + '-journal')], [true, false], 'the other file');
            fs.renameSync(aside, dbPath);
            same([said(await restore()), await codes(), file()], [back(2, 2, [1, 2]), 'one two c', 'a b c'], 'the restore');
            await save();
            same(file(), 'one two c', 'the file');
        }
    },
    {
        // What the shell says where it cannot vouch for what the connection was opened on (native.rs submit_opening).
        name: 'told to open it again, a restore does so though the file answers, and nothing else is told so',
        async run({ edit, side, codes, restore, save, file, other, lost }) {
            const told = async () => {
                const answer = await side.call('restoreUnsavedChanges', [], { openAgain: true });
                if (answer.success !== true) throw new Error(answer.errorMessage);
                return said(answer.data);
            };
            const big = () => Object.values(other.prepare('SELECT sum(length(v)) FROM big').get())[0];
            const saved = big();
            const fill = () => side.change('updateCellBatch', cellEditArgs('big', Array.from({ length: 200 }, (_, i) => ({ rowId: i + 1, column: 'v', value: 'y'.repeat(7000) }))));
            await side.call('setPragma', ['cache_size', 20]);
            await edit([[1, 'one'], [2, 'two']]);
            await side.call('openCellReadSession', CELL);
            same([await told(), await codes()], [back(1, 1, [1]), 'one two c'], 'with a transaction that stood');
            same([file(), said(await restore()), await lost()], ['a b c', back(1, 1, [1]), 0], 'the restore after it');
            await side.call('runQuery', ["SELECT 'lose:any:1'"]);
            await side.call('fetchTableData', PAGE);
            same([await told(), await codes()], [back(1, 1, [1], { reopened: 2 }), 'one two c'], 'with one SQLite took back');
            // More than the cache holds, so a part of it is in the file.
            await fill();
            same([await told(), await codes()], [back(2, 2, [1, 2], { reopened: 3 }), 'one two c'], 'with a part of it in the file');
            await side.call('runQuery', ['ROLLBACK']);
            same([file(), big()], ['a b c', saved], 'the file after a ROLLBACK');
            await edit([[1, 'one'], [2, 'two']]);
            await fill();
            for (const [method, payload, openAgain] of [
                ['restoreUnsavedChanges', [], false], ['restoreUnsavedChanges', [], 'x'], ['restoreUnsavedChanges', [], null],
                ['runQuery', ['SELECT 1'], true], ['fetchTableData', PAGE, true]
            ]) {
                same((await side.call(method, payload, { openAgain })).success, false, method + ' with openAgain ' + openAgain);
            }
            same((await restore()).reopened, 3, 'said of one frame only');
            await save();
            same([file(), big() === saved], ['one two c', false], 'the Save');
            same(await told(), { state: 'nothing', reopened: 4, open: false }, 'with nothing unsaved');
            await edit([[3, 'three']]);
            await save();
            same(file(), 'one two three', 'an edit after it');
        }
    },
    {
        // The shell believes a connection on this word (native.rs assert_held_through).
        name: 'the answer to an open or a restore says what became of the connection, also where the worker never saw the call',
        async run({ side, dbPath }) {
            let sent = 0;
            const ask = async (method, payload = [], fields = {}) => {
                const [answer] = await side.session.sendTogether([{
                    channel: 'rpc', content: { kind: 'invoke', messageId: 'w' + (++sent), targetMethod: method, payload, ...fields }
                }], 30000);
                return [answer.content.success, answer.connection ?? null];
            };
            const open = ['x.db', { path: dbPath, readOnlyMode: false }];
            same(await ask('restoreUnsavedChanges'), [true, 'kept'], 'a restore that opens nothing');
            same(await ask('initializeDatabase', open), [true, 'new'], 'an open');
            same(await ask('restoreUnsavedChanges', [], { inSession: true }), [false, 'kept'], 'a restore the worker never saw');
            same(await ask('initializeDatabase', open, { openAgain: true }), [false, 'kept'], 'an open the worker never saw');
            same(await ask('restoreUnsavedChanges', [], { openAgain: true }), [true, 'new'], 'a restore that is told to open');
            await pullOut(side);
            same(await ask('restoreUnsavedChanges'), [true, 'new'], 'a restore whose file did not answer');
            same(await ask('initializeDatabase', ['x.db', { path: dbPath + '-other', readOnlyMode: false }]), [false, 'none'], 'an open that failed');
            same(await ask('restoreUnsavedChanges', [], { inSession: true }), [false, 'none'], 'with no connection');
            same(await ask('initializeDatabase', open), [true, 'new'], 'the next open');
            same(await ask('fetchTableData', PAGE), [true, null], 'any other call');
        }
    },
    {
        name: 'refused while it can only be read, and put back once it can be written',
        skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'its mode does not keep this user from writing',
        async run({ edit, side, codes, restore, dbPath }) {
            await edit([[1, 'one']]);
            await pullOut(side);
            fs.chmodSync(dbPath, 0o444);
            const refused = await restore();
            same([said(refused), /read-only/.test(refused.message)], [{ state: 'refused', code: 'unreadable', of: 1, open: false }, true], 'the restore: ' + refused.message);
            fs.chmodSync(dbPath, 0o644);
            same([said(await restore()), await codes()], [back(1, 1, [1]), 'one b c'], 'the restore after it');
        }
    },
    {
        name: 'it goes at any call of a change, a console write, a read, a Save or a restore: nothing is written, everything that stood is back',
        async run({ side, codes, file, restore, edit }) {
            let times = 0;
            for (const mode of ['die', 'die-cached']) {
                for (const [name, send, done] of [
                    ['an edit', () => side.change('updateCellBatch', cellEditArgs('t', [{ rowId: 2, column: 'code', value: 'two' }])), 'one two c'],
                    ['a delete', () => side.change('deleteRows', rowDeleteArgs('t', [3])), 'one b'],
                    ['a console write', () => side.console("UPDATE t SET code = 'console' WHERE id = 3"), 'one b c'],
                    ['a read', () => side.call('fetchTableData', PAGE), 'one b c'],
                    ['a Save', () => side.call('runQuery', ['COMMIT']), 'one b c'],
                    ['a restore', restore, 'one b c']
                ]) {
                    for (let at = 1; ; at++) {
                        const where = `${name}, ${mode} at call ${at}`;
                        await edit([[1, 'one']]);
                        if (name === 'a restore') {
                            await side.call('runQuery', ["SELECT 'lose:any:1'"]);
                            await side.call('fetchTableData', PAGE);
                        }
                        const before = (await side.call('ping')).sessionsLost ?? 0;
                        await side.call('runQuery', [`SELECT 'lose:${mode}:${at}'`]);
                        const answer = await send();
                        const told = (await side.call('ping')).sessionsLost ?? 0;
                        await side.call('runQuery', ["SELECT 'lose:off:0'"]);
                        const saved = name === 'a Save' && answer.success === true;
                        same(file(), saved ? 'one b c' : 'a b c', 'the file, ' + where);
                        if (told > before) {
                            // A Save on a file that is known to be gone already ends the transaction too.
                            if (told > before + (name === 'a Save' ? 2 : 1)) throw new Error('the losses told of, ' + where + ': ' + told);
                            times++;
                            const given = await restore();
                            // An answer the page missed is given again until something changes.
                            same([given.state, given.open, given.reopened], [saved ? 'nothing' : 'restored', !saved, times], where);
                            // The change that met it is there whole or not at all.
                            const now = await codes();
                            if (now !== 'one b c' && now !== done) throw new Error(where + ': ' + now);
                        }
                        if (saved) {
                            await edit([[1, 'a']]);
                            await side.call('runQuery', ['COMMIT']);
                        } else {
                            await side.call('runQuery', ['ROLLBACK']);
                        }
                        if (told === before) break;
                        if (at > 400) throw new Error('no end: ' + where);
                    }
                }
            }
            if (times < 200) throw new Error('only ' + times + ' times');
            return times + ' positions';
        }
    }
];

const run = promisify(execFile);

/** A disk image with one database on it, attached and detached by force. macOS. */
class Drive {
    constructor(scratch, name, fsType) {
        this.image = path.join(scratch, name + '.dmg');
        this.folder = path.join(scratch, name);
        this.fsType = fsType;
        this.at = null;
    }
    async create() {
        await run('hdiutil', ['create', '-quiet', '-size', '24m', '-fs', this.fsType, '-volname', 'SQLXLANE', this.image]);
    }
    async attach(folder = this.folder) {
        fs.mkdirSync(folder, { recursive: true });
        await run('hdiutil', ['attach', '-quiet', '-nobrowse', '-noautoopen', '-mountpoint', folder, this.image]);
        this.at = folder;
    }
    async pull() {
        const { at } = this;
        this.at = null;
        if (at !== null) await run('hdiutil', ['detach', '-quiet', '-force', at]);
    }
}

/**
 * The shipped sidecar on a database on a disk image: edit, detach by force, a
 * read fails, attach again, restore, compare, Save. `spill`: the changes
 * outgrow the page cache, so a part of them was in the file, with the journal
 * that takes it back, as the drive went. `elsewhere`: it is attached under
 * another folder in between; only for a system without volfs, whose names reach
 * the folder wherever it is, where it is the shell that refuses the call
 * (native.rs FolderMark). False where the image came back under
 * another device number, which something else that was attached meanwhile can
 * bring about: to the sidecar it is another file then.
 */
async function driveCase(binary, scratch, name, fsType, { spill = false, elsewhere = false } = {}) {
    const drive = new Drive(scratch, name, fsType);
    await drive.create();
    let session = null;
    try {
        await drive.attach();
        const dbPath = path.join(drive.folder, 'x.db');
        const made = new DatabaseSync(dbPath);
        made.exec(TABLES);
        made.close();
        session = startSidecar(binary, dbPath, 'rw');
        const ask = async (method, payload = [], fields = {}) => {
            const [answer] = await session.sendTogether([{
                channel: 'rpc', content: { kind: 'invoke', messageId: 'd' + Math.random(), targetMethod: method, payload, ...fields }
            }]);
            return answer.content;
        };
        const must = async (...args) => {
            const answer = await ask(...args);
            if (answer.success !== true) throw new Error(args[0] + ': ' + answer.errorMessage);
            return answer.data;
        };
        const edit = (table, updates) => must('updateCellBatch', cellEditArgs(table, updates), { inSession: true });
        const sum = async () => (await must('runQuery', ['SELECT (' + CODES + ") || (SELECT sum(length(v)) FROM big)"]))[0].rows[0][0];
        await must('initializeDatabase', ['x.db', { path: dbPath, readOnlyMode: false }]);
        if (spill) await must('setPragma', ['cache_size', 20]);
        await edit('t', [{ rowId: 1, column: 'code', value: 'one' }, { rowId: 2, column: 'code', value: 'two' }]);
        await must('deleteRows', rowDeleteArgs('t', [3]), { inSession: true });
        const long = spill ? 'y'.repeat(7000) : 'y';
        await edit('big', Array.from({ length: spill ? 200 : 2 }, (_, index) => ({ rowId: index + 1, column: 'v', value: long })));
        const expected = await sum();
        const pinned = fs.statSync(dbPath).dev;
        const journal = dbPath + '-journal';
        if (spill && !(fs.existsSync(journal) && fs.statSync(journal).size > 100000)) throw new Error('nothing of it was written to the file');
        // So that the read that fails is one of the file, not of the cache.
        await must('setPragma', ['cache_size', 20]);
        await drive.pull();
        const page = (offset) => ask('fetchTableData', ['big', { columns: ['rowid', 'v'], limit: 20, offset }]);
        const failed = await page(300);
        same([failed.success, failed.sessionsLost], [false, 1], 'a read while it is away: ' + failed.errorMessage);
        const away = { state: 'refused', code: 'unreadable', of: 3, open: false };
        if (elsewhere) {
            same(said(await must('restoreUnsavedChanges')), away, 'the restore while it is away');
            await drive.attach(drive.folder + '-elsewhere');
            same(said(await must('restoreUnsavedChanges')), away, 'the restore while it is under another folder');
            same((await page(0)).success, false, 'a read with no database');
            await drive.pull();
            await drive.attach();
        } else {
            await drive.attach();
            const still = await page(300);
            same([still.success, still.sessionsLost], [false, 1], 'a read once it is back: ' + still.errorMessage);
        }
        const answer = await must('restoreUnsavedChanges');
        if (fs.statSync(dbPath).dev !== pinned) {
            same([said(answer), /^ERR_NATIVE_FILE_CHANGED: /.test(answer.message)], [away, true], 'the restore under another device number');
            return false;
        }
        same(said(answer), back(3, 3, [1, 2, 3]), 'the restore: ' + answer.message);
        same(await sum(), expected, 'what was unsaved');
        await must('runQuery', ['COMMIT']);
        session.endStdin();
        same(await session.untilExit(), 0, 'the sidecar: ' + session.stderr.slice(-300));
        const file = new DatabaseSync(dbPath);
        try {
            same([Object.values(file.prepare('PRAGMA integrity_check').get())[0], Object.values(file.prepare(CODES).get())[0]], ['ok', 'one two'], 'the file');
            same([file.prepare('SELECT v FROM big WHERE id = 1').get().v === long, fs.existsSync(journal)], [true, false], 'the file\'s other table');
        } finally {
            file.close();
        }
        return true;
    } finally {
        if (session !== null && session.exitCode === null) {
            session.child.kill('SIGKILL');
            await session.untilExit();
        }
        await drive.pull();
    }
}

/** Answers the number of checks. */
export async function runFileAwayCases({ binary, scratch, note, only }) {
    let checks = 0;
    const check = async (name, runCase) => {
        const label = 'file-away/' + name;
        if (only && !only.test(label)) return;
        checks++;
        await runCase().then((detail) => note(true, label, detail ?? ''), error => note(false, label, String(error?.message ?? error)));
    };
    for (const [index, { name, skip, run: runCase }] of CASES.entries()) {
        if (skip) {
            if (!only) console.log(`  --   file-away/${name}: not run, ${skip}`);
            continue;
        }
        const dbPath = path.join(scratch, `file-away-${index}.db`);
        await check(name, () => withLane(binary, scratch, dbPath, (lane) => runCase({ ...lane, dbPath }), { tables: TABLES }));
    }
    if (process.platform === 'darwin') {
        // One after the other: two volumes that come and go at once trade their device numbers.
        for (const [label, name, fsType, options] of [
            ['HFS+', 'drive-hfs', 'HFS+', {}], ['HFS+, with a part of it in the file', 'drive-hfs-spill', 'HFS+', { spill: true }],
            ['APFS, with a part of it in the file', 'drive-apfs', 'APFS', { spill: true }], ['exFAT', 'drive-exfat', 'ExFAT', {}], ['FAT', 'drive-fat', 'MS-DOS', { elsewhere: true }]
        ]) {
            await check('a disk image detached by force and attached again: ' + label, async () => {
                for (let attempt = 1; ; attempt++) {
                    if (await driveCase(binary, scratch, name + attempt, fsType, options)) return attempt === 1 ? '' : 'try ' + attempt;
                    if (attempt === 3) throw new Error('the image came back under another device number three times');
                }
            });
        }
    } else {
        console.log('  --   file-away/a disk image detached by force: not run, macOS only');
    }
    await check('random runs against a twin whose file always answers', async () => {
        const sum = {};
        let seed = 0;
        await Promise.all([1, 2, 3, 4].map(async () => {
            while (seed < 24) {
                for (const [name, count] of Object.entries(await runKeptRandomCase({ binary, scratch, seed: 500 + ++seed, pulledOut: true }))) sum[name] = (sum[name] ?? 0) + count;
            }
        }));
        if (sum.reopened < 50 || sum.restored < 100) throw new Error('too little was lost: ' + JSON.stringify(sum));
        return JSON.stringify(sum);
    });
    if (!only || only.test('file-away/opened-file')) checks += await runOpenedFileCase(binary, scratch, note, losingBundle(scratch));
    if (!only) {
        // Every method, on a connection that stands in for the one the host opened.
        checks += await runMethodSweep({
            binary, scratch, note, label: 'file-away/sweep',
            script: losingBundle(scratch),
            async opened(session) {
                await session.invoke('runQuery', ["SELECT 'lose:die:1'"]);
                await session.invoke('fetchTableData', ['people', { columns: ['rowid', 'name'], limit: 10, offset: 0 }]);
                const answer = await session.invoke('restoreUnsavedChanges');
                same(said(answer.content.data ?? {}), { state: 'nothing', reopened: 1, open: false }, 'the file opened again');
            }
        });
    }
    return checks;
}
