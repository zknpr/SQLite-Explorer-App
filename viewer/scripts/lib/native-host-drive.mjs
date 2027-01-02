/**
 * A host over real sidecars as one connection stops answering. Only the calls
 * of tjs:sqlite see the simulated drive failure (native-losing-bundle.mjs).
 * Keep the expected rows from what the user asked for and was told, separately
 * for the page and the file. Check both again after the next edit and Save.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { handleDatabaseShortcut, initDatabaseTabs } from '../../core/ui/modules/db-tabs.js';
import { createDesktopHost } from '../../core/ui/modules/desktop-host.js';
import { generator } from './native-kept-random.mjs';
import { makeLaneBridge, scratchWorker } from './native-large-value-lane.mjs';
import { losingBundle } from './native-losing-bundle.mjs';

const FIRST = ['a', 'b', 'c'];
const TABLE = "PRAGMA journal_mode=DELETE; CREATE TABLE t(id INTEGER PRIMARY KEY, code TEXT); INSERT INTO t VALUES (1,'a'),(2,'b'),(3,'c')";
const PAGE = ['t', { columns: ['rowid', 'code'], limit: 10, offset: 0 }];
const ROWS = 'SELECT id, code FROM t ORDER BY id';
const expected = codes => codes.map((code, index) => [index + 1, code]);
const read = db => db.prepare(ROWS).all().map(row => [row.id, row.code]);

function makeFile(file) {
    const db = new DatabaseSync(file);
    db.exec(TABLE);
    return db;
}

/** Only the serial two-tab case installs the page's Close command. No tab strip is drawn. */
async function closeTab(host, discard) {
    const active = host.listDatabases().find(db => db.isActive);
    const asked = [];
    const headless = typeof document === 'undefined';
    if (headless) globalThis.document = { getElementById: () => null };
    try {
        initDatabaseTabs({ host, confirmClose: async ({ message }) => {
            asked.push(message[0][1].name);
            return discard;
        } });
        const closed = await handleDatabaseShortcut({ ctrlKey: true, key: 'w', preventDefault() {} });
        if (closed !== discard || asked.length !== 1 || asked[0] !== active.name) {
            throw new Error('Close on ' + active.name + ' asked about ' + JSON.stringify(asked) + ', answered ' + closed);
        }
    } finally {
        initDatabaseTabs({ host: null });
        if (headless) delete globalThis.document;
    }
}

export async function runHostDriveCase({ binary, scratch, seed, trace = null, shellRefusal = false, tabs = false }) {
    const { below, pick, chance } = generator(seed);
    const action = ['page', 'edit', 'undo', 'clean', 'save', 'auto', 'delete', 'waiting'][seed % 8];
    const how = ['immediate', 'away', 'other', 'readonly'][Math.floor(seed / 8) % 4];
    // On Windows an open file keeps its name. Run the shell's refusal there.
    const shell = how !== 'immediate' && (shellRefusal || process.platform === 'win32' || (how === 'readonly' && process.getuid?.() === 0));
    const mode = pick(['die', 'die-cached']);
    const position = action === 'waiting' ? 1 : action === 'save' ? 1 + below(3)
        : action === 'auto' && chance(0.5) ? 65 : 1 + below(75);
    const counts = { [action]: 1, [shell ? 'shell' : how]: 1, [mode]: 1 };
    const fail = what => { throw new Error('seed ' + seed + ' (' + [action, how, mode, position].join(', ') + '): ' + what); };
    const same = (actual, wanted, what) => {
        if (JSON.stringify(actual) !== JSON.stringify(wanted)) fail(what + ': ' + JSON.stringify(actual) + ', expected ' + JSON.stringify(wanted));
    };
    const dir = fs.mkdtempSync(path.join(scratch, 'drive-'));
    const file = path.join(dir, 'one.db');
    const aside = file + '.away';
    const substitute = path.join(dir, 'other.db');
    const observer = makeFile(file);
    const initial = fs.readFileSync(file);
    const permissions = fs.statSync(file).mode & 0o777;
    let other;
    let absent = false;
    let restores = 0;
    function leave() {
        absent = true;
        if (shell) return;
        if (how === 'readonly') fs.chmodSync(file, 0o444);
        else fs.renameSync(file, aside);
        if (how === 'other') {
            const replacement = makeFile(file);
            replacement.exec("UPDATE t SET code = 'other'");
            replacement.close();
            other = fs.readFileSync(file);
        }
    }
    function checkName() {
        if (!absent || shell) return;
        if (how === 'away') same(fs.existsSync(file), false, 'a new file under the old name');
        if (how === 'other') same(fs.readFileSync(file).equals(other), true, 'the other file');
        same(fs.existsSync(file + '-journal'), false, 'a journal under that name');
    }
    function bringBack() {
        if (absent && !shell) {
            if (how === 'readonly') fs.chmodSync(file, permissions);
            else {
                if (how === 'other') fs.renameSync(file, substitute);
                fs.renameSync(aside, file);
            }
        }
        absent = false;
    }

    const { bridge, sidecars, exits } = makeLaneBridge(binary, {
        maxUndoMemory: 52428800, script: losingBundle(scratch),
        async intercept(json, send) {
            const { targetMethod, payload } = JSON.parse(json).content;
            const restore = targetMethod === 'restoreUnsavedChanges';
            if (restore && ++restores === 1 && how !== 'immediate') leave();
            if (restore && absent && shell) throw new Error('ERR_NATIVE_FILE_UNREACHABLE: file away');
            const answer = await send();
            const { content, connection } = JSON.parse(answer);
            trace?.(targetMethod === 'runQuery' ? payload[0] : targetMethod, connection, content.sessionsLost,
                content.success ? JSON.stringify(content.data)?.slice(0, 220) : content.errorMessage);
            return answer;
        }
    });
    let shellCount;
    bridge.setUnsavedState = async (dirty, n) => { shellCount = [dirty, n]; };
    const confirmations = [];
    const host = createDesktopHost({ bridge, createWorker: scratchWorker, confirmAction: async ({ title }) => {
        confirmations.push(title);
        return true;
    } });
    const notices = [];
    const partial = [];
    let held = false;
    const progress = [];
    const ended = Promise.withResolvers();
    const tell = kind => async notice => {
        trace?.(kind, JSON.stringify(notice));
        notices.push(kind);
        if (kind === 'part') partial.push([notice.restored, notice.of, notice.stoppedBy]);
        if (kind === 'held') held = notice.held;
        if (kind === 'progress') {
            progress.push(notice.state);
            if (notice.state !== 'waiting') ended.resolve();
        }
    };
    const open = async name => {
        await host.openFromShellPath(name);
        same((await host.invoke('initialize', [])).engine, 'native', 'engine');
        return host.activeDatabaseId();
    };
    const page = async () => (await host.invoke('fetchTableData', PAGE)).rows;
    const edit = (id, value) => host.invoke('updateCell', ['t', id, 'code', value, undefined, 16777216]);
    const save = async () => same((await host.saveToDisk()).success, true, 'Save');
    function edited(ids) {
        const dirty = host.listDatabases().filter(db => db.isDirty).map(db => db.dbId);
        same(dirty, ids, 'Edited');
        same(host.listDatabases().filter(db => host.hasUnsavedWork(db.dbId)).map(db => db.dbId), ids, 'Close');
        same([host.hasUnsavedChanges(), ...shellCount], [ids.length > 0, ids.length > 0, ids.length], 'Quit');
    }
    const interrupted = async work => {
        try {
            return { value: await work() };
        } catch (error) {
            trace?.('refused', error.message);
            if (!/took it back|cannot be read|has to wait|was not saved|reopened|The request did not run/i.test(error.message)) throw error;
            return { error };
        }
    };
    let shown = [...FIRST];
    let disk = [...FIRST];
    const dirty = () => shown.length !== disk.length || shown.some((code, i) => code !== disk[i]);
    // The failure can fall between the answer to the second change and
    // making its copy. Only a notice naming that exact gap allows it to go.
    function followNotice() {
        if (partial.length === 0) return;
        if (!['edit', 'auto', 'delete'].includes(action)) fail('unexpected partial restore');
        same(partial, [[1, 2, 'unknown']], 'the partial restore');
        shown = ['first ' + seed, 'b', 'c'];
        counts.partial = 1;
    }
    let id;
    let second;
    try {
        await host.start();
        host.setWebviewMethods({
            refreshContent: async () => ({ success: true }), changesLost: tell('lost'), changesPartlyBack: tell('part'),
            changesHeld: tell('held'), changeNotSaved: tell('unsaved'), saveProgress: tell('progress')
        });
        id = await open(file);
        const sidecar = [...sidecars.values()][0];
        if (action !== 'clean') {
            shown[0] = 'first ' + seed;
            await edit(1, shown[0]);
            if (action === 'undo') {
                shown[2] = 'undo me';
                await edit(3, shown[2]);
            }
        }
        if (action === 'auto') await host.invoke('updateExtensionSetting', ['autoCommit', true]);
        same(read(observer), expected(disk), 'before the failure');
        if (action === 'waiting') {
            observer.exec('BEGIN; SELECT * FROM t');
            try {
                same((await host.saveToDisk(id, undefined, { waitForLock: true })).reason, 'waiting', 'the other reader');
            } finally { observer.exec('ROLLBACK'); }
        }
        trace?.(action, how, mode, position);
        await sidecar.rpc(JSON.stringify({ channel: 'rpc', content: { kind: 'invoke', messageId: 'drive', targetMethod: 'runQuery',
            payload: ["SELECT 'lose:" + mode + ':' + position + "'"] } }));
        if (action === 'waiting') {
            const timeout = setTimeout(() => ended.reject(new Error('Save kept waiting')), 10000);
            try { await ended.promise; } finally { clearTimeout(timeout); }
            same(progress, ['waiting', how === 'immediate' ? 'stopped' : 'ended'], 'the waiting Save');
        } else if (action === 'edit' || action === 'auto') {
            const value = 'next ' + seed;
            if (!(await interrupted(() => edit(2, value))).error) {
                shown[1] = value;
                if (action === 'auto' && !held && !notices.includes('unsaved')) disk = [...shown];
            }
            if (action === 'auto') await host.invoke('updateExtensionSetting', ['autoCommit', false]);
        } else if (action === 'undo') {
            if ((await interrupted(() => host.invoke('triggerUndo', []))).value?.performed) shown[2] = FIRST[2];
        } else if (action === 'delete') {
            if (!(await interrupted(() => host.invoke('deleteRows', ['t', [3]]))).error) shown.pop();
        } else if (action === 'save') {
            if ((await interrupted(() => host.saveToDisk())).value?.success) disk = [...shown];
        }
        // A position beyond the change lands on a following page read.
        for (let n = 0; !restores && n < 8; n++) {
            const { value } = await interrupted(page);
            followNotice();
            if (value) same(value, expected(held ? disk : shown), 'the page');
        }
        if (!restores) fail('no restore was asked for');
        followNotice();
        edited(dirty() ? [id] : []);
        if (absent) {
            same(held, dirty(), 'holding the changes');
            checkName();
            for (let n = 1 + below(3); n > 0; n--) {
                if (dirty() && chance(0.5)) same(await host.tryHeldChanges(id), false, 'still away');
                else if (dirty()) same(Boolean((await interrupted(() => host.saveToDisk())).error), true, 'Save while away');
                else same(Boolean((await interrupted(page)).error), true, 'the clean file while away');
                checkName();
                edited(dirty() ? [id] : []);
            }
        }
        // A refused open in the shell can leave the pending writer's lock in place.
        if (shell && absent && action === 'waiting') same(fs.readFileSync(file).equals(initial), true, 'the locked file');
        else same(read(observer), expected(disk), 'before the return');
        if (tabs && !held) fail('no held tab');
        if (held && (tabs || chance(0.5))) {
            counts.two = 1;
            const next = path.join(dir, 'two.db');
            second = makeFile(next);
            const live = await open(next);
            await edit(2, 'two');
            edited([id, live]);
            if (tabs) await closeTab(host, false);
            await host.setActiveDb(id);
            edited([id, live]);
            if (tabs) await closeTab(host, false);
            await host.setActiveDb(live);
            same(await page(), expected(['a', 'two', 'c']), 'the other tab');
            same(read(second), expected(FIRST), 'its file');
            await save();
            same(read(second), expected(['a', 'two', 'c']), 'its Save');
            edited([id]);
            await host.setActiveDb(id);
            checkName();
        }
        const way = tabs ? 'close' : held ? pick(['retry', 'retry', 'saveHeld', 'refresh', 'discard', 'close']) : 'read';
        counts[way] = 1;
        trace?.('return', way);
        if (way === 'close') {
            if (tabs) await closeTab(host, true);
            else await host.closeDatabase(id);
            edited([]);
            checkName();
        }
        bringBack();
        if (way === 'saveHeld') {
            const { error, value } = await interrupted(() => host.saveToDisk());
            if (partial.length) same(/was not saved.*only 1 of its 2/.test(error?.message), true, 'the refused Save');
            else {
                if (error) throw error;
                same(value.success, true, 'the Save on return');
                disk = [...shown];
            }
        } else if (way === 'retry') same(await host.tryHeldChanges(id), true, 'putting them back');
        else if (way === 'discard' || way === 'refresh' || way === 'close') {
            if (way === 'close') id = await open(file);
            else {
                if (way === 'discard') same((await host.discardHeldChanges(id)).discarded, true, 'Discard');
                else await host.refreshFromDisk();
                same(confirmations.length, 1, 'confirming the discard');
            }
            shown = [...disk];
        }
        const rows = await page();
        followNotice();
        same(rows, expected(shown), 'after the return');
        same(read(observer), expected(disk), 'the file after the return');
        edited(dirty() ? [id] : []);
        same(notices.includes('lost'), false, 'changes missing');
        if (way !== 'close') same(held, false, 'no longer held');
        shown[0] = 'last ' + seed;
        await edit(1, shown[0]);
        same(await page(), expected(shown), 'another edit');
        same(read(observer), expected(disk), 'before Save');
        edited([id]);
        await save();
        same(read(observer), expected(shown), 'after Save');
        const saved = new DatabaseSync(file, { readOnly: true });
        try {
            same(read(saved), expected(shown), 'the saved file by name');
            same(saved.prepare('PRAGMA integrity_check').get().integrity_check, 'ok', 'the saved database');
        } finally { saved.close(); }
        if (other) same(fs.readFileSync(substitute).equals(other), true, 'the other file after Save');
        if (second) same(read(second), expected(['a', 'two', 'c']), 'the other tab after Save');
        edited([]);
        if (partial.length && !sidecar.stderr.includes('The history entry 2 was not kept')) fail('no interrupted copy');
    } catch (error) {
        trace?.([...sidecars.values()][0]?.stderr.slice(-1300));
        throw error;
    } finally {
        if (id) host.cancelSave(id);
        for (const db of host.listDatabases()) await host.closeDatabase(db.dbId);
        for (const sidecar of sidecars.values()) await sidecar.close();
        await Promise.all(exits);
        observer.close();
        second?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
    return counts;
}
