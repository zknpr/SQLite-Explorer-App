/**
 * A session transaction SQLite ends by itself in a call that is no change and
 * no Save, through the real desktop-host.js over the built sidecar bundle in the
 * real binary: the host hears of it with the next answer it takes and has the
 * changes put back, or tells the user, and never calls lost changes saved
 * (native-host.js sessionsLost, desktop-host.js hearOfLoss). The error is
 * SQLite's own: the file is in WAL mode with its pages in the log, and the log
 * is cut short while the read runs. The changes cannot be put back then either:
 * they are held until the page reads the file again. WebAssembly has its file
 * in memory, and no session transaction.
 */
import path from 'node:path';
import { closeSync, existsSync, openSync, readFileSync, truncateSync, writeSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createDesktopHost } from '../../core/ui/modules/desktop-host.js';
import { nativePageResponse } from '../../core/native/native-page.js';
import { parsePackedPagePayload } from '../../core/native/packed-page-frame.js';
import { shownRowsGuard } from '../../src/core/shown-rows.ts';
import { encodePrimaryKeyRecordId } from '../../src/core/row-identity.ts';
import { makeLaneBridge, scratchWorker } from './native-large-value-lane.mjs';
import { startSidecar } from './native-sidecar-lane.mjs';
import { losingBundle } from './native-losing-bundle.mjs';

const EDIT_LIMIT = 1048576;
const TABLES = 'PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;' +
    "CREATE TABLE t(id INTEGER PRIMARY KEY, code TEXT); INSERT INTO t VALUES (1, 'a'), (2, 'b'), (3, 'c');" +
    "CREATE VIRTUAL TABLE words USING fts5(word); INSERT INTO words VALUES ('one');" +
    'CREATE TABLE big(id INTEGER PRIMARY KEY, v TEXT);' +
    'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400) INSERT INTO big SELECT i, hex(randomblob(3000)) FROM n;';

const same = (actual, expected, what) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${what}: ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
};
const refusedFor = (outcome, reason, what) => {
    if (outcome === 'ok' || !reason.test(outcome)) throw new Error(`${what} was not refused as expected: ${outcome}`);
};
/** Rows of `big` at a page the connection has not read yet. */
const BIG_PAGE = ['big', { columns: ['rowid', 'v'], limit: 20, offset: 300 }];

/**
 * An edit, and a DDL statement taken back: SQLite then opens each virtual table
 * again when a statement first names it, and a full-text table reads its own
 * tables for that, as the statement compiles. The small cache holds none of them.
 */
async function editThenForgetSchema({ host, edit }) {
    await host.invoke('runConsole', ['PRAGMA cache_size = 10', {}]);
    same(await edit(1, 'first'), 'ok', 'the edit');
    const run = await host.invoke('runConsole', ['SAVEPOINT s; CREATE TABLE later(x); ROLLBACK TO s; RELEASE s; SELECT sum(length(v)) FROM big', {}]);
    same([run.error, run.mutated, host.hasUnsavedChanges()], [undefined, false, true], 'the DDL taken back');
}

/** An unsaved change that is not put back: the next loss takes it for good. */
const consoleChange = ({ host }) => host.invoke('runConsole', ["UPDATE t SET code = 'first' WHERE id = 1", {}]).then(run => (run.mutated ? 'ok' : JSON.stringify(run)));

const CASES = [
    {
        name: 'a page that fails: the edit is kept, back once the file is read again, and the next Save writes it',
        async run({ host, edit, call, failing, page, told, held, codes }) {
            same(await edit(1, 'first'), 'ok', 'the first edit');
            refusedFor(await failing(() => call('fetchTableData', ...BIG_PAGE)), /disk I\/O error/, 'the read');
            same([host.hasUnsavedChanges(), told.length, held()], [true, 0, true], 'after the read');
            refusedFor(await edit(2, 'early'), /has to wait for the unsaved changes.*cannot be read right now/, 'an edit before they are back');
            same([await page(), held(), codes()], ['first b c', false, 'a b c'], 'the page');
            same(await edit(2, 'second'), 'ok', 'the second edit');
            for (const performed of [true, true, false]) same((await host.invoke('triggerUndo', [])).performed, performed, 'an undo');
            for (const performed of [true, true, false]) same((await host.invoke('triggerRedo', [])).performed, performed, 'a redo');
            await host.saveToDisk();
            same([codes(), host.hasUnsavedChanges(), told.length], ['first second c', false, 0], 'after the Save');
        }
    },
    {
        name: 'one failed read, and the file is well: the edit is back before the next call',
        losing: true,
        async run({ host, edit, call, page, told, held, codes, loseNext }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            await loseNext();
            const [read, second] = await Promise.all([call('fetchTableData', ...BIG_PAGE), edit(2, 'second')]);
            refusedFor(read, /disk I\/O error/, 'the read');
            same([second, await page(), told.length, held()], ['ok', 'first second c', 0, false], 'the edit sent behind it');
            await host.saveToDisk();
            same(codes(), 'first second c', 'the file');
        }
    },
    ...['same row', 'other row', 'renumbered', 'reused', 'reused alias', 'reused primary key'].map(end => ({
        name: 'the row of a restored edit, ' + end,
        async run({ host, bridge, other, held, told }) {
            const without = end === 'reused primary key';
            const keyed = without || end === 'reused alias';
            const key = keyed ? 'id' : 'rowid';
            other.exec('CREATE TABLE bills(' + (keyed ? 'id INTEGER PRIMARY KEY, ' : '') +
                'name TEXT, paid INTEGER, city TEXT)' + (without ? ' WITHOUT ROWID' : '') +
                '; INSERT INTO bills(' + key + ", name, paid, city) VALUES (1, 'Alice', 0, 'Rome'), (2, 'Bob', 0, 'London'), (3, 'Claire', 0, 'Madrid')");
            const columns = [...(keyed ? ['id'] : []), 'name', 'paid', 'city'];
            const page = await host.invoke('fetchTableData', ['bills', { columns: without ? columns : ['rowid', ...columns], limit: 3, offset: 0 }]);
            const rowId = without ? encodePrimaryKeyRecordId([{ identifier: 'id', declaredType: 'INTEGER', position: 1 }], [2n]) : 2;
            const guard = shownRowsGuard(columns, [{ rowId, readAt: page.dataVersion, values: page.rows[1] }]);
            await host.invoke('updateCell', ['bills', rowId, 'paid', 1, 0, EDIT_LIMIT, guard]);
            const { nativeRpc } = bridge;
            let first = true;
            bridge.nativeRpc = async (id, json) => {
                if (first && JSON.parse(json).content.targetMethod === 'restoreUnsavedChanges') {
                    first = false;
                    if (end === 'renumbered') other.exec('DELETE FROM bills WHERE rowid = 1; VACUUM');
                    if (end.startsWith('reused')) other.exec('DELETE FROM bills WHERE ' + key + ' = 2; INSERT INTO bills(' + key + ", name, paid, city) VALUES (2, 'Dan', 0, 'Paris')");
                    if (end === 'other row') other.exec("UPDATE bills SET city = 'Paris' WHERE rowid = 3");
                }
                return nativeRpc(id, json);
            };
            await host.invoke('runConsole', ["INSERT OR ROLLBACK INTO t VALUES (2, 'x')", {}]);
            const moved = end === 'renumbered' || end.startsWith('reused');
            const paid = () => other.prepare('SELECT name FROM bills WHERE paid = 1').all().map(row => row.name);
            same([first, paid(), told, host.hasUnsavedChanges()], [false, [], [], true], 'before Save');
            const save = await host.saveToDisk().then(answer => answer.success, error => error.message);
            same(paid(), moved ? [] : ['Bob'], 'rows paid after Save');
            same(held(), moved, 'held');
            if (moved) refusedFor(save, /changed the same data/, 'Save');
            else same(save, true, 'Save');
        }
    })),
    ...['Refresh', 'a new connection'].map(how => ({
        name: 'an edit from the previous page after ' + how,
        losing: how !== 'Refresh',
        async run({ host, call, other, codes, loseNext, page }) {
            const shown = await host.invoke('fetchTableData', ['t', { columns: ['rowid', 'code'], limit: 3, offset: 0 }]);
            const guard = shownRowsGuard(['code'], [{ rowId: 2, readAt: shown.dataVersion, values: shown.rows[1] }]);
            other.exec("UPDATE t SET code = 'theirs' WHERE id = 2");
            if (how === 'Refresh') await host.refreshFromDisk();
            else await loseNext('die');
            same(await page(), 'a theirs c', 'the new page');
            const edit = await call('updateCell', 't', 2, 'code', 'second', 'b', EDIT_LIMIT, guard);
            await host.saveToDisk();
            same(codes(), 'a theirs c', 'the file');
            refusedFor(edit, /changed since it was shown/, 'the edit');
            const unchanged = shownRowsGuard(['code'], [{ rowId: 1, readAt: shown.dataVersion, values: shown.rows[0] }]);
            same(await call('updateCell', 't', 1, 'code', 'first', 'a', EDIT_LIMIT, unchanged), 'ok', 'the unchanged row');
            await host.saveToDisk();
            same(codes(), 'first theirs c', 'the file after the edit');
        }
    })),
    ...['ok', 'already closed', 'away once', 'away', 'refused', 'unanswered'].map(end => ({
        name: 'the rollback of an undone edit after a partial restore is ' + end,
        async run({ host, edit, bridge, page, codes, other }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            await host.invoke('runConsole', ["UPDATE t SET code = 'unused' WHERE 0", {}]);
            same((await host.invoke('triggerUndo', [])).performed, true, 'Undo');
            same([await page(), host.hasUnsavedChanges()], ['a b c', false], 'before the loss');
            const { nativeRpc } = bridge;
            let rollbacks = 0;
            bridge.nativeRpc = async (id, json) => {
                const { targetMethod, payload, messageId } = JSON.parse(json).content;
                if (end === 'already closed' && targetMethod === 'restoreUnsavedChanges') {
                    other.exec("UPDATE t SET code = 'theirs' WHERE id = 1");
                }
                if (targetMethod === 'runQuery' && payload[0] === 'ROLLBACK') {
                    rollbacks++;
                    if (end === 'away' || (end === 'away once' && rollbacks === 1)) throw new Error('ERR_NATIVE_FILE_UNREACHABLE: file away');
                    if (end === 'refused') return JSON.stringify({ channel: 'rpc', content: {
                        kind: 'response', messageId, success: false, errorMessage: 'disk I/O error', nativeSession: { open: true }
                    } });
                    if (end === 'unanswered') {
                        await nativeRpc(id, json);
                        throw new Error('ERR_NATIVE_RPC_TIMEOUT: no answer');
                    }
                }
                return nativeRpc(id, json);
            };
            const run = await host.invoke('runConsole', ["INSERT OR ROLLBACK INTO t VALUES (2, 'x')", {}])
                .then(() => 'ok', error => error.message);
            const first = end === 'already closed' ? 'theirs' : 'a';
            same(codes(), first + ' b c', 'the file after the loss');
            if (end === 'ok' || end === 'already closed' || end === 'away once') {
                same([run, await page(), host.hasUnsavedChanges()], ['ok', first + ' b c', false], 'after the rollback');
                same(await edit(3, 'last'), 'ok', 'another edit');
                same((await host.saveToDisk()).success, true, 'Save');
                same(codes(), first + ' b last', 'only the new edit');
            } else {
                refusedFor(run, /Reload Database/, 'the interrupted run');
                refusedFor(await edit(3, 'last'), /Reload Database/, 'another edit');
                same((await host.saveToDisk()).success, false, 'Save');
                same(codes(), 'a b c', 'the file');
            }
            same(rollbacks, end.startsWith('away') ? 2 : 1, 'attempts');
        }
    })),
    ...[false, true].map(partial => ({
        name: 'the notice before confirmation of a ' + (partial ? 'partial' : 'full') + ' restore',
        async run({ host, edit, losing, page, codes, heldNotice, partly }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            if (partial) await host.invoke('runConsole', ["UPDATE t SET code = 'second' WHERE id = 2", {}]);
            await losing('restoreUnsavedChanges', async () => {
                await host.invoke('runConsole', ["INSERT OR ROLLBACK INTO t VALUES (2, 'x')", {}]);
                same([await page(), codes(), host.hasUnsavedChanges()], ['first b c', 'a b c', true], 'while waiting');
                const { text, held, choices } = heldNotice();
                same([held, choices, text.includes('may be missing from the table')], [true, false, true], text);
                same(partly, [], 'still waiting for the answer');
            });
            await host.tryHeldChanges(host.activeDatabaseId());
            same([heldNotice().held, heldNotice().back, host.hasUnsavedChanges()], [false, !partial, true], 'confirmed');
            same(partly.map(({ restored, of }) => [restored, of]), partial ? [[1, 2]] : [], 'the notice');
            await host.saveToDisk();
            same(codes(), 'first b c', 'the file');
        }
    })),
    ...['back', 'away', 'replaced', 'stopped'].map(end => ({
        name: 'Save while waiting for changes and the file or its engine is ' + end,
        async run({ host, edit, bridge, other, codes, held }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            const { nativeRpc } = bridge;
            let restores = 0;
            bridge.nativeRpc = async (id, json) => {
                if (JSON.parse(json).content.targetMethod === 'restoreUnsavedChanges') {
                    if (++restores === 1) other.exec("UPDATE t SET code = 'theirs' WHERE id = 1");
                    else if (end === 'back') other.exec("UPDATE t SET code = 'a' WHERE id = 1");
                    else if (end === 'away') throw new Error('ERR_NATIVE_FILE_UNREACHABLE: file away');
                    else if (end === 'replaced') throw new Error('ERR_NATIVE_FILE_CHANGED: another file');
                    else throw new Error('ERR_NATIVE_SIDECAR_EXITED: ended');
                }
                return nativeRpc(id, json);
            };
            await host.invoke('runConsole', ["INSERT OR ROLLBACK INTO t VALUES (2, 'x')", {}]);
            same([held(), host.hasUnsavedChanges(), codes()], [true, true, 'theirs b c'], 'a conflict');
            const result = await host.saveToDisk().then(answer => answer.success, error => error.message);
            if (end === 'back') same(result, true, 'Save');
            else refusedFor(result, end === 'away' ? /cannot be read/ : new RegExp(end), 'Save');
            same(codes(), end === 'back' ? 'first b c' : 'theirs b c', 'the file');
        }
    })),
    {
        name: 'a Save that stopped while checking the file waits for a new Save',
        losing: true,
        rollbackJournal: true,
        async run({ host, edit, call, other, page, codes, bridge, loseNext, progress, dbPath }) {
            const before = readFileSync(dbPath);
            const { nativeRpc } = bridge;
            let commits = 0;
            let away = false;
            bridge.nativeRpc = async (id, json) => {
                if (away) throw new Error('ERR_NATIVE_FILE_UNREACHABLE: file away');
                if (JSON.parse(json).content.payload?.[0] === 'COMMIT') commits++;
                return nativeRpc(id, json);
            };
            same(await edit(1, 'first'), 'ok', 'the edit');
            other.exec('BEGIN; SELECT * FROM t');
            try {
                same((await host.saveToDisk(null, undefined, { waitForLock: true })).reason, 'waiting', 'the reader');
                away = true;
                refusedFor(await call('getTableInfo', 't'), /file away/, 'while away');
                away = false;
                await loseNext('header');
            } finally { other.exec('ROLLBACK'); }
            for (const end = Date.now() + 10000; progress.length < 2; await new Promise(resolve => setTimeout(resolve, 40))) {
                if (Date.now() > end) throw new Error('Save kept waiting');
            }
            same(await page(), 'first b c', 'the edit after the check');
            // SQLite can keep the pending lock after the refusal, which keeps out a new reader.
            same([progress, commits, readFileSync(dbPath).equals(before), host.hasUnsavedChanges()],
                [['waiting', 'stopped'], 1, true, true], 'before the next Save');
            await host.saveToDisk();
            same([commits, codes()], [2, 'first b c'], 'after the next Save');
        }
    },
    {
        name: 'the file answers again on the same connection, with the entire transaction intact',
        losing: true,
        async run({ host, edit, page, codes, told, partly, loseNext, bridge }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            const run = await host.invoke('runConsole', ["UPDATE t SET code = 'two' WHERE id = 2", {}]);
            same(run.mutated, true, 'the run');
            const { nativeRpc } = bridge;
            const answers = [];
            for (let n = 0; n < 2; n++) {
                bridge.nativeRpc = async () => { throw new Error('ERR_NATIVE_FILE_UNREACHABLE: file away'); };
                refusedFor(await page().then(() => 'ok', error => error.message), /file away/, 'while away');
                bridge.nativeRpc = async (...args) => {
                    const reply = await nativeRpc(...args);
                    if (JSON.parse(args[1]).content.targetMethod === 'restoreUnsavedChanges') {
                        answers.push(JSON.parse(reply).content.data.state);
                    }
                    return reply;
                };
                await loseNext('header');
                same([await page(), host.hasUnsavedChanges(), codes()], ['first two c', true, 'a b c'], 'on return');
            }
            same(answers, ['intact', 'intact'], 'the two checks of the same handle');
            same([told, partly], [[], []], 'no loss');
            same((await host.saveToDisk()).success, true, 'Save');
            same([codes(), host.hasUnsavedChanges()], ['first two c', false], 'the file');
        }
    },
    ...['heard', 'missed'].map(how => ({
        name: 'the file answers again after a partial restore, first answer ' + how,
        losing: true,
        async run({ host, edit, page, call, partly, codes, told, held, loseNext, bridge }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            await host.invoke('runConsole', ["UPDATE t SET code = 'two' WHERE id = 2", {}]);
            const { nativeRpc } = bridge;
            let first = true;
            bridge.nativeRpc = async (id, json) => {
                const reply = await nativeRpc(id, json);
                if (first && JSON.parse(json).content.targetMethod === 'restoreUnsavedChanges') {
                    first = false;
                    if (how === 'missed') throw new Error('ERR_NATIVE_RPC_TIMEOUT: no restore answer');
                }
                return reply;
            };
            await loseNext();
            refusedFor(await call('fetchTableData', ...BIG_PAGE), /disk I\/O error/, 'the read');
            same([partly.length, held()], how === 'missed' ? [0, true] : [1, false], 'after the first restore');
            if (held()) await host.tryHeldChanges(host.activeDatabaseId());
            same([partly.length, held()], [1, false], 'after hearing the answer');
            bridge.nativeRpc = async () => { throw new Error('ERR_NATIVE_FILE_UNREACHABLE: file away'); };
            refusedFor(await page().then(() => 'ok', error => error.message), /file away/, 'while away');
            bridge.nativeRpc = nativeRpc;
            await loseNext('header');
            same([await page(), host.hasUnsavedChanges(), codes()], ['first b c', true, 'a b c'], 'on return');
            same([partly.map(({ restored, of }) => [restored, of]), told], [[[1, 2]], []], 'one notice');
            same((await host.saveToDisk()).success, true, 'Save');
            same([codes(), host.hasUnsavedChanges()], ['first b c', false], 'the file');
        }
    })),
    ...['no interruption', 'restored', 'held at the check', 'held at the read', 'held while away', 'held for a conflict', 'console held while away'].map(what => ({
        name: 'the first edit without an answer, ' + what,
        losing: true,
        async run({ host, edit, bridge, codes, page, held, loseNext, other, told, call }) {
            const { nativeRpc } = bridge;
            const consoleRun = what.startsWith('console');
            const away = what.endsWith('while away');
            const waiting = what.includes('held');
            const conflict = what === 'held for a conflict';
            let first = true;
            let read;
            let back = false;
            bridge.nativeRpc = async (id, json) => {
                const { targetMethod, payload } = JSON.parse(json).content;
                if (first && targetMethod === (consoleRun ? 'runConsole' : 'updateCellBatch')) {
                    first = false;
                    await nativeRpc(id, json);
                    if (what !== 'no interruption') {
                        await loseNext('page');
                        read = host.invoke('fetchTableData', BIG_PAGE).then(() => 'ok', error => error.message);
                    }
                    throw new Error('ERR_NATIVE_RPC_TIMEOUT: no edit answer');
                }
                if (targetMethod === 'fetchTableData' && payload[0] === 'big' && what !== 'held at the read' && !away) {
                    await nativeRpc(id, json);
                    throw new Error('ERR_NATIVE_RPC_TIMEOUT: no page answer');
                }
                if (!back && (targetMethod === 'restoreUnsavedChanges' || (away && !first && targetMethod === 'ping'))) {
                    if (conflict) other.exec("UPDATE t SET code = 'theirs' WHERE id = 1");
                    else if (waiting) throw new Error('ERR_NATIVE_FILE_UNREACHABLE: file away');
                }
                return nativeRpc(id, json);
            };
            const result = consoleRun ? await call('runConsole', "UPDATE t SET code = 'first' WHERE id = 1", {}) : await edit(1, 'first');
            await read;
            back = true;
            same([held(), host.hasUnsavedChanges(), told, codes()], [waiting, true, [], conflict ? 'theirs b c' : 'a b c'], 'after the edit');
            refusedFor(result, /no usable answer/, 'the edit');
            if (conflict) other.exec("UPDATE t SET code = 'a' WHERE id = 1");
            if (waiting) await host.tryHeldChanges(host.activeDatabaseId());
            if (consoleRun) {
                same([await page(), host.hasUnsavedChanges(), held(), codes(), told.length], ['a b c', false, false, 'a b c', 1], 'the run cannot be put back');
                return;
            }
            same([await page(), host.hasUnsavedChanges(), held(), codes()], ['first b c', true, false, 'a b c'], 'still unsaved');
            same(await edit(3, 'last'), 'ok', 'another edit');
            await host.saveToDisk();
            same([codes(), host.hasUnsavedChanges()], ['first b last', false], 'after Save');
        }
    })),
    ...['close', 'file check', 'edit'].map(what => ({
        name: 'the edit and its undo history after a missed answer to the ' + what,
        async run({ host, edit, bridge, call, codes, page }) {
            same(await edit(1, 'first'), 'ok', 'the original edit');
            const { nativeRpc } = bridge;
            let away = what !== 'edit';
            let missed = false;
            let edits = 0;
            const target = what === 'edit' ? 'updateCellBatch' : what === 'close' ? 'closeCellReadSession' : 'ping';
            bridge.nativeRpc = async (id, json) => {
                const { targetMethod } = JSON.parse(json).content;
                if (away && (targetMethod === 'getTableInfo' || targetMethod === 'closeCellReadSession')) {
                    away = false;
                    throw new Error('ERR_NATIVE_FILE_UNREACHABLE: file away');
                }
                if (targetMethod === 'updateCellBatch') edits++;
                const answer = await nativeRpc(id, json);
                if (!missed && targetMethod === target) {
                    missed = true;
                    throw new Error('ERR_NATIVE_RPC_TIMEOUT: no answer');
                }
                return answer;
            };
            if (what === 'close') {
                const { sessionId } = await host.invoke('openCellReadSession', [{ table: 't', rowId: 1, column: 'code' }]);
                refusedFor(await call('closeCellReadSession', sessionId), /file away/, 'the close');
            }
            if (what === 'file check') refusedFor(await call('getTableInfo', 't'), /file away/, 'while away');
            const result = await edit(2, 'second');
            const sent = what === 'edit';
            same([missed, edits, await page(), codes()], [true, sent ? 1 : 0, sent ? 'first second c' : 'first b c', 'a b c'], 'what ran');
            same((await host.invoke('triggerUndo', [])).performed, !sent, 'undo of the first edit');
            refusedFor(result, sent ? /may have been applied/ : /TIMEOUT/, 'the second edit');
        }
    })),
    ...['read', 'close', 'close twice', 'Save Full read', 'Save Full close', 'Save Full lost answer'].map(what => ({
        name: 'close the snapshot before checking the file after an interruption of ' + what,
        async run({ host, edit, bridge, call, codes }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            const { nativeRpc } = bridge;
            const order = [];
            let dialogs = 0;
            let remaining = what === 'close twice' ? 2 : 1;
            bridge.saveFileAs = async name => { dialogs++; return name; };
            bridge.nativeRpc = async (id, json) => {
                const { targetMethod, payload } = JSON.parse(json).content;
                order.push(targetMethod === 'runQuery' ? payload[0] : targetMethod);
                if (remaining > 0 && targetMethod === (what.endsWith('read') ? 'readCellChunk' : 'closeCellReadSession')) {
                    remaining--;
                    if (what.endsWith('lost answer')) {
                        await nativeRpc(id, json);
                        throw new Error('ERR_NATIVE_RPC_TIMEOUT: no answer');
                    }
                    throw new Error('ERR_NATIVE_FILE_UNREACHABLE: file away');
                }
                return nativeRpc(id, json);
            };
            if (what.startsWith('Save Full')) {
                refusedFor(await call('openCellEditor', { table: 't' }, 1, 'code', null, { download: true }),
                    what.endsWith('lost answer') ? /no answer/ : /file away/, 'download');
            } else {
                const { sessionId } = await host.invoke('openCellReadSession', [{ table: 't', rowId: 1, column: 'code' }]);
                if (what === 'read') refusedFor(await call('readCellChunk', sessionId, 0, 100), /file away/, 'the read');
                else refusedFor(await call('closeCellReadSession', sessionId), /file away/, 'the close');
                if (what === 'close twice') {
                    refusedFor(await host.saveToDisk().then(() => 'ok', error => error.message), /file away/, 'Save while away');
                } else same(await call('closeCellReadSession', sessionId), 'ok', 'the close on return');
            }
            same([remaining, codes(), host.hasUnsavedChanges(), dialogs], [0, 'a b c', true, 0], 'before Save');
            same((await host.saveToDisk()).success, true, 'Save');
            const close = order.lastIndexOf('closeCellReadSession');
            if (!what.endsWith('lost answer')) same(order.slice(close), ['closeCellReadSession', 'ping', 'COMMIT'], 'the file check');
            same([codes(), host.hasUnsavedChanges()], ['first b c', false], 'after Save');
            bridge.nativeExportDatabase = async () => ({ success: false });
            same((await host.invoke('exportDb', ['x.db'])).cancelled, true, 'the database export can open its dialog');
        }
    })),
    {
        name: 'acknowledging the close of an earlier snapshot leaves the current one open',
        async run({ host, call, bridge }) {
            const open = () => host.invoke('openCellReadSession', [{ table: 't', rowId: 1, column: 'code' }]);
            const first = await open();
            await host.invoke('closeCellReadSession', [first.sessionId]);
            const second = await open();
            await host.invoke('closeCellReadSession', [first.sessionId]);
            bridge.nativeExportDatabase = async () => ({ success: false });
            refusedFor(await call('exportDb', 'x.db'), /snapshot is active/, 'the database export');
            await host.invoke('closeCellReadSession', [second.sessionId]);
            same((await host.invoke('exportDb', ['x.db'])).cancelled, true, 'after the second snapshot');
        }
    },
    ...['restored', 'held', 'partly restored'].map(outcome => ({
        name: 'Save Full queued while the changes are being ' + outcome,
        async run({ host, edit, bridge, other, codes, held, partly }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            if (outcome === 'partly restored') await host.invoke('runConsole', ["UPDATE t SET code = 'two' WHERE id = 2", {}]);
            const { nativeRpc } = bridge;
            const saved = [];
            bridge.saveFileAs = async (name, bytes) => { saved.push(new TextDecoder().decode(bytes)); return name; };
            const download = () => host.invoke('openCellEditor', [{ table: 't' }, 1, 'code', null, { download: true }])
                .then(answer => answer.success, error => error.message);
            let queued;
            bridge.nativeRpc = async (id, json) => {
                if (!queued && JSON.parse(json).content.targetMethod === 'restoreUnsavedChanges') {
                    if (outcome === 'held') other.exec("UPDATE t SET code = 'theirs' WHERE id = 1");
                    queued = download();
                }
                return nativeRpc(id, json);
            };
            await host.invoke('runConsole', ["INSERT OR ROLLBACK INTO t VALUES (2, 'x')", {}]);
            const result = await queued;
            same(saved, outcome === 'restored' ? ['first'] : [], 'at the dialog');
            if (outcome === 'restored') same(result, true, 'download');
            else refusedFor(result, outcome === 'held' ? /changed the same data/ : /Nothing was exported/, 'download');
            same([held(), partly.length, codes(), host.hasUnsavedChanges()],
                [outcome === 'held', outcome === 'partly restored' ? 1 : 0, outcome === 'held' ? 'theirs b c' : 'a b c', true], 'file and tab');
            if (outcome === 'held') {
                refusedFor(await download(), /changed the same data/, 'another download');
                other.exec("UPDATE t SET code = 'a' WHERE id = 1");
            }
            await host.saveToDisk();
            same(codes(), 'first b c', 'a new Save');
        }
    })),
    ...['page', 'cell'].map(read => ({
        name: 'the first ' + read + ' read after an interrupted copy sees the restored rows',
        losing: true,
        async run({ host, edit, page, partly, codes, loseNext }) {
            same(await edit(1, 'first'), 'ok', 'the first edit');
            await loseNext('keep');
            same(await edit(2, 'second'), 'ok', 'the second edit');
            if (read === 'cell') {
                const { sessionId } = await host.invoke('openCellReadSession', [{ table: 't', rowId: 1, column: 'code' }]);
                const { bytes } = await host.invoke('readCellChunk', [sessionId, 0, 100]);
                await host.invoke('closeCellReadSession', [sessionId]);
                same(new TextDecoder().decode(bytes), 'first', 'the cell');
            }
            same([await page(), codes()], ['first b c', 'a b c'], 'what is shown and the file');
            same(partly.map(({ restored, of, stoppedBy }) => [restored, of, stoppedBy]), [[1, 2, 'unknown']], 'the notice');
            await host.saveToDisk();
            same(codes(), 'first b c', 'after Save');
        }
    })),
    {
        name: 'a Save whose COMMIT fails: not saved, still there, and the next Save writes it',
        losing: true,
        async run({ host, edit, told, codes, loseNext }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            await loseNext('commit');
            const save = await host.saveToDisk().then(() => 'ok', error => String(error?.message ?? error));
            refusedFor(save, /^lost-session-\d+\.db was not saved: disk I\/O error.*\. Your changes are still there, unsaved\.$/, 'the Save');
            same([codes(), host.hasUnsavedChanges(), told.length], ['a b c', true, 0], 'after it');
            await host.saveToDisk();
            same([codes(), host.hasUnsavedChanges()], ['first b c', false], 'the next Save');
        }
    },
    {
        name: 'a console write between two edits: the edit before it is back, and the user is told of the rest',
        losing: true,
        async run({ host, edit, call, page, told, partly, codes, loseNext }) {
            same(await edit(1, 'first'), 'ok', 'the first edit');
            await host.invoke('runConsole', ["UPDATE t SET code = 'console' WHERE id = 3", {}]);
            same(await edit(2, 'second'), 'ok', 'the second edit');
            await loseNext();
            refusedFor(await call('fetchTableData', ...BIG_PAGE), /disk I\/O error/, 'the read');
            same([await page(), told.length, partly.map(({ restored, of, stoppedBy }) => [restored, of, stoppedBy])], ['first b c', 0, [[1, 3, 'console']]], 'after it');
            same([(await host.invoke('triggerUndo', [])).performed, (await host.invoke('triggerUndo', [])).performed, await page()], [true, false, 'a b c'], 'the undo');
            await host.invoke('triggerRedo', []);
            await host.saveToDisk();
            same([codes(), host.hasUnsavedChanges()], ['first b c', false], 'the file');
        }
    },
    {
        name: 'another program changed the same cell meanwhile: nothing of it is overwritten, and both ways out work',
        async run({ host, edit, call, failing, page, held, codes, other }) {
            for (const out of ['try again', 'discard']) {
                same(await edit(1, 'first'), 'ok', 'the edit');
                refusedFor(await failing(() => call('fetchTableData', ...BIG_PAGE)), /disk I\/O error/, 'the read');
                const before = codes().split(' ')[0];
                other.exec("UPDATE t SET code = 'theirs' WHERE id = 1");
                same([await page(), held(), host.hasUnsavedChanges()], ['theirs b c', true, true], 'the page');
                refusedFor(await call('exportTable', { table: 't' }, ['code'], {}, null, null), /another program has changed the same data/, 'an export');
                refusedFor(await host.saveToDisk().then(() => 'ok', error => error.message), /was not saved.*another program has changed the same data/, 'a Save');
                const id = host.activeDatabaseId();
                if (out === 'discard') {
                    same([await host.discardHeldChanges(id), held(), host.hasUnsavedChanges(), await page()], [{ discarded: true }, false, false, 'theirs b c'], 'Discard changes');
                    same([await edit(2, 'second'), (await host.invoke('triggerUndo', [])).performed], ['ok', true], 'an edit after it');
                    refusedFor(await failing(() => call('fetchTableData', ...BIG_PAGE)), /disk I\/O error/, 'a later read');
                    same([await page(), held()], ['theirs b c', false], 'what was discarded does not come back');
                } else {
                    same(await host.tryHeldChanges(id), false, 'Try again too early');
                    other.prepare('UPDATE t SET code = ? WHERE id = 1').run(before);
                    same([await host.tryHeldChanges(id), await page()], [true, 'first b c'], 'Try again');
                    await host.refreshFromDisk();
                    same([host.hasUnsavedChanges(), await page()], [false, 'a b c'], 'a Refresh From Disk discards them');
                }
            }
        }
    },
    {
        name: 'a Save asked for behind that page is no Save',
        async run({ host, edit, call, failing, codes, told }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            const [read, save] = await failing(() => Promise.all([
                call('fetchTableData', ...BIG_PAGE),
                host.saveToDisk().then(() => 'ok', error => String(error?.message ?? error))
            ]));
            refusedFor(read, /disk I\/O error/, 'the read');
            refusedFor(save, /has to wait for the unsaved changes/, 'the Save');
            same([codes(), host.hasUnsavedChanges(), told.length], ['a b c', true, 0], 'after it');
            await host.saveToDisk();
            same([codes(), host.hasUnsavedChanges()], ['first b c', false], 'the next one puts the edit back first');
        }
    },
    {
        name: 'a Save asked for behind a page that took a change for good is no Save',
        async run({ host, call, failing, codes, told }) {
            same(await consoleChange({ host }), 'ok', 'the change');
            const [read, save] = await failing(() => Promise.all([
                call('fetchTableData', 'big', { columns: ['rowid', 'v'], limit: 400, offset: 0 }),
                host.saveToDisk().then(() => 'ok', error => String(error?.message ?? error))
            ]));
            refusedFor(read, /disk I\/O error/, 'the read');
            refusedFor(save, /was not saved.*were discarded/, 'the Save');
            same([codes(), host.hasUnsavedChanges(), told.length], ['a b c', false, 1], 'after it');
        }
    },
    {
        name: 'a page whose answer never came: both changes survive the next edit',
        async run({ host, edit, call, failing, losing, page, codes, told }) {
            same(await edit(1, 'first'), 'ok', 'the first edit');
            refusedFor(await failing(() => losing('fetchTableData', () => call('fetchTableData', ...BIG_PAGE))), /TIMEOUT/, 'the read');
            same([host.hasUnsavedChanges(), told.length], [true, 0], 'nothing can be known yet');
            same(await edit(2, 'second'), 'ok', 'the second edit');
            same([host.hasUnsavedChanges(), told.length], [true, 0], 'after the second edit');
            same(await page(), 'first second c', 'the page');
            same((await host.invoke('triggerUndo', [])).performed, true, 'the undo of the second edit');
            same([await page(), (await host.invoke('triggerUndo', [])).performed, await page()], ['first b c', true, 'a b c'], 'the first edit too');
            for (let i = 0; i < 2; ++i) same((await host.invoke('triggerRedo', [])).performed, true, 'redo');
            await host.saveToDisk();
            same([codes(), told.length], ['first second c', 0], 'after the Save');
        }
    },
    {
        name: 'the same, and the next thing asked for is the Save',
        async run({ host, edit, call, failing, losing, codes }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            await failing(() => losing('fetchTableData', () => call('fetchTableData', ...BIG_PAGE)));
            await host.saveToDisk();
            same([codes(), host.hasUnsavedChanges()], ['first b c', false], 'after it: the edit was put back and saved');
        }
    },
    {
        name: 'the same, and the next thing asked for is the undo: put back and undone once',
        async run({ host, edit, call, failing, losing, codes, told }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            await failing(() => losing('fetchTableData', () => call('fetchTableData', ...BIG_PAGE)));
            same((await host.invoke('triggerUndo', [])).performed, true, 'the undo');
            same([host.hasUnsavedChanges(), told.length], [false, 0], 'after it');
            same((await host.invoke('triggerUndo', [])).performed, false, 'nothing else to undo');
            same(host.hasUnsavedChanges(), false, 'after that');
            await host.saveToDisk();
            same(codes(), 'a b c', 'the file');
        }
    },
    ...['kept', 'uninterrupted', 'COMMIT', 'ROLLBACK', 'statement error', 'COMMIT then error', 'mark', 'COMMIT then mark'].map(how => ({
        name: 'the last read of a console write after Redo was cleared, ' + how,
        losing: true,
        async run({ host, edit, page, codes, told, partly, held, side }) {
            same([await edit(1, 'first'), await edit(2, 'old')], ['ok', 'ok'], 'two edits');
            same((await host.invoke('triggerUndo', [])).performed, true, 'undo');
            same(await edit(3, 'third'), 'ok', 'a new edit clears redo');
            // Send the drop of the second entry now, without waiting for a full batch.
            const drop = await side.rpc(JSON.stringify({ channel: 'rpc', content: {
                kind: 'invoke', messageId: 'lane_drop', targetMethod: 'dropHistoryEntries', payload: [[2]]
            } }));
            same(JSON.parse(drop).content.success, true, 'forget the undone edit');
            const commit = how.startsWith('COMMIT');
            const rollback = how === 'ROLLBACK';
            const lose = how !== 'uninterrupted';
            const end = commit ? 'COMMIT; ' : rollback ? 'ROLLBACK; ' : '';
            const at = how.endsWith('mark') ? 'mark' : 'drops';
            const write = "UPDATE t SET code = 'two' WHERE id = 2" + (lose ? " AND 'lose:" + at + ":1' <> ''" : '');
            const sql = end + write + (how.endsWith('error') ? '; SELECT * FROM absent' : '');
            const run = await host.invoke('runConsole', [sql, {}]);
            if (lose) {
                const why = at === 'mark' ? /rolled back the transaction/ : /disk I\/O error/;
                refusedFor(run.error ?? 'ok', how.endsWith('error') ? /no such table/ : why, 'the console result');
                refusedFor(run.notice ?? 'ok', end ? /rolled back what the run changed after/ : /This run changed nothing/, 'the notice');
            } else same([run.error, run.mutated], [undefined, true], 'the write');
            const expected = rollback ? 'a b c' : lose ? 'first b third' : 'first two third';
            same([run.committed, run.pendingAtEnd, host.hasUnsavedChanges(), await page(), codes()],
                [commit, !lose, !end, expected, commit ? 'first b third' : 'a b c'], 'after the run');
            same([told, partly, held()], [[], [], false], 'no other loss');
            await host.saveToDisk();
            same([codes(), host.hasUnsavedChanges()], [expected, false], 'after Save');
        }
    })),
    ...['', 'COMMIT', 'ROLLBACK'].flatMap(end => ['counters', 'lines', 'uninterrupted'].map(at => ({
        name: 'two console writes with a read between them, ' + (end || 'session') + ', ' + at,
        losing: true,
        async run({ host, edit, page, codes, told, partly, held }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            const sql = (end ? end + '; ' : '') +
                "UPDATE t SET code = 'two' WHERE id = 2" + (at === 'uninterrupted' ? '' : " AND 'lose:" + at + ":1' <> ''") +
                "; SELECT * FROM t; UPDATE t SET code = 'third' WHERE id = 3";
            const run = await host.invoke('runConsole', [sql, {}]);
            const both = at === 'uninterrupted';
            const expected = (end === 'ROLLBACK' ? 'a' : 'first') + (both ? ' two third' : ' b c');
            same([await page(), codes(), host.hasUnsavedChanges()], [expected, end === 'COMMIT' ? 'first b c' : 'a b c', both || !end],
                'the page and file before Save');
            same([run.committed, run.pendingAtEnd, !!run.error], [end === 'COMMIT', both, !both], 'the console result');
            if (!both) refusedFor(run.notice ?? 'ok', end ? /rolled back what the run changed after/ : /This run changed nothing/, 'the notice');
            same([told, partly, held()], [[], [], false], 'no other loss');
            await host.saveToDisk();
            same([codes(), host.hasUnsavedChanges()], [expected, false], 'after Save');
        }
    }))),
    ...['counters', 'pages', 'uninterrupted'].map(at => ({
        name: 'a console change of the file header waits for Save, ' + at,
        losing: true,
        async run({ host, other, edit, page, codes, told, partly, held, loseNext }) {
            const version = () => other.prepare('PRAGMA user_version').get().user_version;
            same(await edit(1, 'first'), 'ok', 'the edit');
            const changed = at === 'uninterrupted';
            // The first two calls prepare and read the baseline counters.
            if (!changed) await loseNext(at, at === 'counters' ? 3 : 1);
            const run = await host.invoke('runConsole', ['PRAGMA user_version = 77', {}]);
            same([version(), codes(), await page(), host.hasUnsavedChanges()], [0, 'a b c', 'first b c', true], 'before Save');
            same([!!run.error, run.mutated], [!changed, changed], 'the console result');
            if (!changed) refusedFor(run.notice ?? 'ok', /This run changed nothing/, 'the notice');
            same([told, partly, held()], [[], [], false], 'no other loss');
            await host.saveToDisk();
            same([version(), codes(), host.hasUnsavedChanges()], [changed ? 77 : 0, 'first b c', false], 'after Save');
        }
    })),
    ...['before', 'after', 'autocommit', 'uninterrupted'].map(when => ({
        name: 'reading the setting of auto_vacuum, ' + when,
        losing: true,
        async run({ host, call, other, dbPath, edit, page, codes, told, partly, held, loseNext }) {
            other.exec('PRAGMA auto_vacuum = FULL; VACUUM');
            const mode = () => {
                const file = new DatabaseSync(dbPath, { readOnly: true });
                try { return file.prepare('PRAGMA auto_vacuum').get().auto_vacuum; }
                finally { file.close(); }
            };
            const session = when !== 'autocommit';
            const kept = !session || when === 'uninterrupted';
            if (session) same(await edit(1, 'first'), 'ok', 'the edit');
            same(mode(), 1, 'FULL before the change');
            // Preparing and reading the first report are calls one and two.
            if (when !== 'uninterrupted') await loseNext('vacuum', when === 'before' ? 1 : 3);
            if (kept) {
                const outcome = await host.invoke('setPragma', ['auto_vacuum', 2]);
                same([outcome.previous, outcome.value], [1, session ? 2 : undefined], 'the setting');
            } else refusedFor(await call('setPragma', 'auto_vacuum', 2), /disk I\/O error/, 'the setting');
            same([mode(), codes(), await page(), host.hasUnsavedChanges(), told, partly, held()],
                [session ? 1 : 2, 'a b c', session ? 'first b c' : 'a b c', session, [], [], false], 'before Save');
            await host.saveToDisk();
            same([mode(), codes(), host.hasUnsavedChanges()], [kept ? 2 : 1, session ? 'first b c' : 'a b c', false], 'after Save');
        }
    })),
    ...['standalone', 'COMMIT', 'ROLLBACK', 'new transaction'].map(how => ({
        name: 'export after a completed write, ' + how,
        async run({ host, call, bridge, side, dbPath, codes, told, held, partly }) {
            const csv = dbPath + '.csv';
            const pending = how === 'new transaction';
            const saved = how === 'COMMIT' || pending;
            if (how === 'standalone') {
                const seed = "CREATE TABLE u(n); WITH RECURSIVE s(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM s WHERE i<10) INSERT INTO u SELECT i FROM s";
                same(await call('runQuery', seed), 'ok', 'the standalone query');
            } else {
                const end = pending ? "COMMIT; UPDATE t SET code = 'two' WHERE id = 2" : how;
                const run = await host.invoke('runConsole', ["UPDATE t SET code = 'first' WHERE id = 1; " + end + "; SELECT * FROM absent", {}]);
                refusedFor(run.error, /no such table/, 'the last statement');
            }
            bridge.nativeExportTable = async (_id, json) => {
                await side.exportTable(JSON.parse(json), csv);
                return { success: true, savedAs: 't.csv' };
            };
            same([codes(), host.hasUnsavedChanges(), told, partly, held()], [saved ? 'first b c' : 'a b c', pending, [], [], false], 'before export');
            same(await call('exportTable', { table: 't' }, [], null, null, { format: 'csv', header: false }), 'ok', 'the export');
            same(readFileSync(csv, 'utf8').trim().split(/\r?\n/), [saved ? '1,first' : '1,a', pending ? '2,two' : '2,b', '3,c'], 'the CSV');
        }
    })),
    {
        name: 'the shell waits to export a table while changes are held for a conflict',
        async run({ host, edit, loseByExport, other, page, held, side, dbPath }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            await loseByExport();
            other.exec("UPDATE t SET code = 'theirs' WHERE id = 1");
            same([await page(), held()], ['theirs b c', true], 'the conflict');
            const csv = dbPath + '.csv';
            const run = () => side.exportTable([{ table: 't' }, [], null, null, { format: 'csv', header: false }], csv);
            refusedFor(await run().then(() => 'ok', error => error.message), /interrupted/, 'the export');
            same(existsSync(csv), false, 'no CSV');
            other.exec("UPDATE t SET code = 'a' WHERE id = 1");
            await host.saveToDisk();
            await run();
            same(readFileSync(csv, 'utf8').trim().split(/\r?\n/)[0], '1,first', 'after the conflict');
        }
    },
    {
        name: 'the next export after an interrupted export and two missed checks of the session',
        async run({ host, edit, call, failing, bridge, side, dbPath, codes }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            const csv = dbPath + '.csv';
            const { nativeRpc } = bridge;
            let missed = 0;
            let exports = 0;
            bridge.nativeRpc = async (id, json) => {
                if (exports === 1 && missed < 2 && JSON.parse(json).content.targetMethod === 'ping') {
                    missed++;
                    throw new Error('ERR_NATIVE_FILE_UNREACHABLE: file away');
                }
                return nativeRpc(id, json);
            };
            bridge.nativeExportTable = async (_id, json) => {
                exports++;
                await side.exportTable(JSON.parse(json), csv);
                return { success: true, savedAs: 't.csv' };
            };
            const run = table => call('exportTable', { table }, [], null, null, { format: 'csv', header: false });
            refusedFor(await failing(() => run('big')), /disk I\/O/, 'the interrupted export');
            const next = await run('t');
            same([missed, exports, existsSync(csv), codes(), host.hasUnsavedChanges()], [2, 1, false, 'a b c', true], 'before recovery');
            refusedFor(next, /file away/, 'without a session check');
            same(await run('t'), 'ok', 'export again');
            same([exports, readFileSync(csv, 'utf8').trim().split(/\r?\n/), codes(), host.hasUnsavedChanges()],
                [2, ['1,first', '2,b', '3,c'], 'a b c', true], 'the CSV and the database');
        }
    },
    ...['edit', 'Save', 'console change', 'console COMMIT'].map(what => ({
        name: `after an export loses the transaction, restore before the next ${what}`,
        async run({ host, edit, loseByExport, page, codes, told, refused }) {
            same(await edit(1, 'first'), 'ok', 'the first edit');
            await loseByExport();
            same([host.hasUnsavedChanges(), codes(), told.length], [true, 'a b c', 0], 'nothing has told the host');
            if (what === 'edit') same(await edit(2, 'second'), 'ok', 'the next edit');
            else if (what === 'Save') await host.saveToDisk();
            else {
                const sql = what === 'console change' ? "UPDATE t SET code = code || '!' WHERE id = 2" : 'COMMIT';
                const result = await host.invoke('runConsole', [sql, {}]);
                same(result.error, undefined, 'the run');
            }
            const saved = what === 'Save' || what === 'console COMMIT';
            const expected = saved ? 'first b c' : what === 'edit' ? 'first second c' : 'first b! c';
            same(refused, [what === 'edit' ? 'updateCellBatch' : what === 'Save' ? 'runQuery' : 'runConsole'], 'refused before running');
            same([await page(), codes(), host.hasUnsavedChanges(), told.length], [expected, saved ? expected : 'a b c', !saved, 0], 'after the next call');
            if (!saved) await host.saveToDisk();
            same(codes(), expected, 'after Save');
        }
    })),
    {
        name: 'an edit that fails says its own error, and the one before it is kept',
        async run({ host, edit, call, failing, page, codes, told }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            const outcome = await failing(() => call('updateCellBatch', 'big', [{ rowId: 350, column: 'v', value: 'x' }], 'Edit', EDIT_LIMIT));
            refusedFor(outcome, /^disk I\/O error \(SQLITE_IOERR\)$/, 'the edit');
            same([host.hasUnsavedChanges(), told.length, await page()], [true, 0, 'first b c'], 'after it');
            same(await edit(2, 'second'), 'ok', 'the next edit');
            await host.saveToDisk();
            same([codes(), told.length], ['first second c', 0], 'the file');
        }
    },
    {
        name: 'a change made in the console cannot be put back, and is told of',
        async run({ host, edit, call, failing, page, codes, told }) {
            const run = await host.invoke('runConsole', ["UPDATE t SET code = 'first' WHERE id = 1", {}]);
            same([run.mutated, host.hasUnsavedChanges()], [true, true], 'the console change');
            refusedFor(await failing(() => call('fetchTableData', 'big', { columns: ['rowid', 'v'], limit: 400, offset: 0 })), /disk I\/O error/, 'the page');
            same([host.hasUnsavedChanges(), told.length, await page()], [false, 1, 'a b c'], 'after it');
            same(await edit(2, 'second'), 'ok', 'an edit after it');
            await host.saveToDisk();
            same([codes(), told.length], ['a second c', 1], 'the file');
        }
    },
    {
        name: 'a console query that fails',
        async run({ host, edit, failing, page, codes, told }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            const run = await failing(() => host.invoke('runConsole', ['SELECT v FROM big WHERE id > 300', { maxRows: 50 }]));
            refusedFor(run.error ?? 'ok', /disk I\/O error/, 'the query');
            same(run.notice, 'This run changed nothing. The unsaved changes are on hold because the file cannot be read right now. '
                + 'SQLite Explorer will try again automatically.', 'the notice');
            same([host.hasUnsavedChanges(), told.length, await page()], [true, 0, 'first b c'], 'after it');
            same(await edit(2, 'second'), 'ok', 'an edit after it');
            await host.saveToDisk();
            same([codes(), told.length], ['first second c', 0], 'the file');
        }
    },
    // The table cannot be read again either, so it still shows the lost change.
    ...Object.entries({
        'a console query': ({ host }) => host.invoke('runConsole', ['SELECT v FROM big WHERE id > 300', { maxRows: 50 }]).then(JSON.stringify),
        'an edit': ({ call }) => call('updateCellBatch', 'big', [{ rowId: 350, column: 'v', value: 'x' }], 'Edit', EDIT_LIMIT)
    }).map(([what, lose]) => ({
        name: `${what} that fails beside a table that stays unread: the next Save is none, until the table is read`,
        async run({ host, call, failing, codes }) {
            same(await consoleChange({ host }), 'ok', 'the change');
            let unread = true;
            host.setWebviewMethods({ refreshContent: async () => ({ success: !unread }) });
            refusedFor(await failing(() => lose({ host, call })), /disk I\/O error.*were discarded/, what);
            const save = () => host.saveToDisk().then(() => 'ok', error => String(error?.message ?? error));
            refusedFor(await save(), /disk I\/O error/, 'a Save while the table is unread');
            unread = false;
            refusedFor(await save(), /disk I\/O error/, 'the Save that reads it');
            same([await save(), codes()], ['ok', 'a b c'], 'after it');
        }
    })),
    {
        name: 'a Save asked for behind that query is no Save',
        async run({ host, failing, codes }) {
            same(await consoleChange({ host }), 'ok', 'the change');
            const [run, save] = await failing(() => Promise.all([
                host.invoke('runConsole', ['SELECT v FROM big WHERE id > 300', { maxRows: 50 }]),
                host.saveToDisk().then(() => 'ok', error => String(error?.message ?? error))
            ]));
            refusedFor(JSON.stringify(run), /disk I\/O error.*were discarded/, 'the query');
            refusedFor(save, /was not saved.*were discarded/, 'the Save');
            await host.saveToDisk();
            same([codes(), host.hasUnsavedChanges()], ['a b c', false], 'after it');
        }
    },
    // editThenForgetSchema: the statement below fails as it compiles.
    ...['SELECT * FROM words', "INSERT INTO words VALUES ('two')", "UPDATE t SET code = 'third' WHERE id = 3; SELECT * FROM words"].map((sql) => ({
        name: `a console statement that fails before it runs: ${sql}`,
        async run({ host, edit, failing, page, codes }) {
            await editThenForgetSchema({ host, edit });
            const run = await failing(() => host.invoke('runConsole', [sql, {}]));
            refusedFor(JSON.stringify(run), /vtable constructor failed.*This run changed nothing/, 'the statement');
            same([run.rolledBackTo, run.multiStatement, host.hasUnsavedChanges(), await page()], [undefined, false, true, 'first b c'], 'after it');
            same(await edit(2, 'second'), 'ok', 'an edit after it');
            await host.saveToDisk();
            same(codes(), 'first second c', 'the file');
        }
    })),
    {
        name: 'a console query that fails and whose answer never came',
        async run({ host, edit, failing, losing, page, codes, told }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            const run = await failing(() => losing('runConsole', () => host.invoke('runConsole', ['SELECT v FROM big WHERE id > 300', { maxRows: 50 }])
                .then(() => 'ok', error => String(error?.message ?? error))));
            if (run === 'ok') throw new Error('the run was answered');
            same([told.length, host.hasUnsavedChanges(), await page()], [0, true, 'first b c'], 'after it');
            same(await edit(2, 'second'), 'ok', 'an edit after it');
            await host.saveToDisk();
            same([codes(), told.length], ['first second c', 0], 'the file');
        }
    },
    {
        name: 'an edit during the check after a console timeout stays unsaved until Save',
        async run({ host, edit, losing, page, codes, atCheck }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            let second;
            atCheck(() => { second = edit(2, 'second'); });
            const run = await losing('runConsole', () => host.invoke('runConsole', ['ROLLBACK', {}])
                .then(() => 'ok', error => error.message));
            refusedFor(run, /no usable answer/, 'the console');
            same(await second, 'ok', 'the edit during the check');
            same([codes(), await page(), host.hasUnsavedChanges()], ['a b c', 'a second c', true], 'before Save');
            await host.saveToDisk();
            same([codes(), host.hasUnsavedChanges()], ['a second c', false], 'after Save');
        }
    },
    {
        name: 'closing a value beside an unsaved edit while the file cannot be read loses nothing',
        async run({ host, edit, call, failing, page, codes, told }) {
            await host.invoke('runConsole', ['PRAGMA cache_size = 10', {}]);
            same(await edit(1, 'first'), 'ok', 'the edit');
            const { sessionId } = await host.invoke('openCellReadSession', [{ table: 'big', rowId: 350, column: 'v' }]);
            same(await failing(() => call('closeCellReadSession', sessionId)), 'ok', 'its close');
            same([host.hasUnsavedChanges(), told.length, await page()], [true, 0, 'first b c'], 'after it');
            await host.saveToDisk();
            same(codes(), 'first b c', 'the file');
        }
    },
    {
        name: 'an explained statement that fails',
        async run({ host, edit, failing, page, codes, told }) {
            await editThenForgetSchema({ host, edit });
            const run = await failing(() => host.invoke('runConsole', ['SELECT * FROM words', { explain: true }]));
            refusedFor(run.error ?? 'ok', /vtable constructor failed/, 'the plan');
            same([host.hasUnsavedChanges(), told.length, await page()], [true, 0, 'first b c'], 'after it');
            same(await edit(2, 'second'), 'ok', 'an edit after it');
            await host.saveToDisk();
            same([codes(), told.length], ['first second c', 0], 'the file');
        }
    },
    {
        name: 'a console script that ends the transaction itself loses nothing',
        async run({ host, edit, page, codes, told }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            await host.invoke('runConsole', ['COMMIT', {}]);
            same([codes(), host.hasUnsavedChanges(), told.length], ['first b c', false, 0], 'after a COMMIT');
            same(await edit(2, 'second'), 'ok', 'an edit after it');
            await host.invoke('runConsole', ['ROLLBACK', {}]);
            same([await page(), host.hasUnsavedChanges(), told.length], ['first b c', false, 0], 'after a ROLLBACK');
            await host.invoke('runConsole', ['ROLLBACK', {}]);
            same([await edit(3, 'third'), told.length], ['ok', 0], 'an edit after a ROLLBACK of nothing');
            await host.saveToDisk();
            same(codes(), 'first b third', 'the file');
        }
    },
    {
        name: 'a read session beside an unsaved edit: the edit is kept, and the database stays open',
        async run({ host, edit, call, failing, page, codes, told, other }) {
            await host.invoke('runConsole', ['PRAGMA cache_size = 10', {}]);
            other.exec('UPDATE big SET v = hex(zeroblob(200000)) WHERE id = 350');
            same(await edit(1, 'first'), 'ok', 'the first edit');
            const { sessionId } = await host.invoke('openCellReadSession', [{ table: 'big', rowId: 350, column: 'v' }]);
            refusedFor(await failing(() => call('readCellChunk', sessionId, 100000, 1000)), /disk I\/O error/, 'its read');
            same(await call('closeCellReadSession', sessionId), 'ok', 'its close');
            same([host.hasUnsavedChanges(), told.length, await page()], [true, 0, 'first b c'], 'after it');
            same(await edit(2, 'second'), 'ok', 'the second edit');
            await host.saveToDisk();
            same(codes(), 'first second c', 'the file');
        }
    },
    {
        name: 'a read session that fails as it opens leaves the database open',
        async run({ host, edit, call, failing, page, told }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            refusedFor(await failing(() => call('openCellReadSession', { table: 'big', rowId: 350, column: 'v' })), /disk I\/O error/, 'the session');
            same([host.hasUnsavedChanges(), told.length, await page()], [true, 0, 'first b c'], 'after it');
        }
    },
    {
        name: 'a read session with nothing unsaved: nothing is lost, and the history stays',
        async run({ host, edit, call, failing, page, codes, told, other }) {
            await host.invoke('runConsole', ['PRAGMA cache_size = 10', {}]);
            same(await edit(1, 'first'), 'ok', 'the edit');
            await host.saveToDisk();
            // The Save moved the log into the file. This value is in the log again, and longer than the page cache.
            other.exec('UPDATE big SET v = hex(zeroblob(200000)) WHERE id = 350');
            const { sessionId } = await host.invoke('openCellReadSession', [{ table: 'big', rowId: 350, column: 'v' }]);
            refusedFor(await failing(() => call('readCellChunk', sessionId, 100000, 1000)), /disk I\/O error/, 'its read');
            refusedFor(await call('readCellChunk', sessionId, 0, 1000), /closed or expired/, 'a read after it');
            same(await call('closeCellReadSession', sessionId), 'ok', 'its close');
            same([host.hasUnsavedChanges(), told.length], [false, 0], 'after it');
            same((await host.invoke('triggerUndo', [])).performed, true, 'the undo');
            await host.saveToDisk();
            same([await page(), codes()], ['a b c', 'a b c'], 'the page and the file');
        }
    }
];

/** `action` while the log of `dbPath` is cut short: the pages it held cannot be read. */
export async function withoutLog(dbPath, action) {
    const log = readFileSync(`${dbPath}-wal`);
    truncateSync(`${dbPath}-wal`, 32);
    try {
        return await action();
    } finally {
        const file = openSync(`${dbPath}-wal`, 'r+');
        writeSync(file, log, 0, log.length, 0);
        closeSync(file);
    }
}

/**
 * The shell's export, whose answer the page never sees, at the sidecar itself:
 * every answer after it says so, a packed page (the shell's native_read_page) included.
 */
async function exportCase(binary, scratch) {
    const dbPath = path.join(scratch, 'lost-session-export.db');
    const other = new DatabaseSync(dbPath, { timeout: 0 });
    other.exec(TABLES);
    const session = startSidecar(binary, dbPath, 'rw');
    try {
        const ask = async (method, payload) => {
            const answer = await session.invoke(method, payload);
            return (answer.packed ? nativePageResponse(answer.packed, parsePackedPagePayload(answer.packed).head.messageId) : answer).content;
        };
        const pageOf = (transport) => ask('fetchTableData', ['t', { columns: ['rowid', 'code'], limit: 10, offset: 0, ...transport }]);
        await ask('initializeDatabase', ['x.db', { path: dbPath, readOnlyMode: false }]);
        await ask('runQuery', ['BEGIN']);
        await ask('runQuery', ["UPDATE t SET code = 'first' WHERE id = 1"]);
        same('sessionsLost' in await pageOf({ pageTransport: 'packed' }), false, 'a page before it says nothing');
        const exported = await withoutLog(dbPath, () => session.shellExport('exportTable', path.join(scratch, 'lost-session.csv'),
            [{ table: 'big' }, [], null, null, { format: 'csv', header: false, maxExportBytes: 1 << 24 }]));
        same(exported.content?.success, false, 'the export');
        const files = [];
        for (const method of ['exportTable', 'exportDatabase']) {
            const target = path.join(scratch, method + '-interrupted');
            const result = await session.shellExport(method, target, method === 'exportDatabase' ? undefined :
                [{ table: 't' }, [], null, null, { format: 'csv', header: false }]);
            files.push([result.content?.success, existsSync(target)]);
        }
        same(files, [[false, false], [false, false]], 'the table and database exports before recovery');
        const packed = await session.invoke('fetchTableData', ['t', { columns: ['rowid', 'code'], limit: 10, offset: 0, pageTransport: 'packed' }]);
        same([packed.packed !== undefined, nativePageResponse(packed.packed, parsePackedPagePayload(packed.packed).head.messageId).content.sessionsLost], [true, 1], 'a packed page');
        same((await ask('fetchSchema', [])).sessionsLost, 1, 'the list of tables');
        same([(await pageOf({})).sessionsLost, (await ask('runQuery', ['COMMIT'])).sessionsLost], [1, 1], 'a page of rows, and a refused COMMIT');
        await ask('runQuery', ['BEGIN']);
        same((await ask('runQuery', ['ROLLBACK'])).sessionsLost, 1, 'a transaction the host ends is none of them');
    } finally {
        other.close();
        session.endStdin();
        await session.untilExit();
    }
}

/**
 * The connection cannot be asked for its transaction while the key order of a
 * table is read between frames (worker.js startKeyOrderBackground): the page's
 * word for that table, answered beside the read, has to be answered all the same.
 */
async function answerBesideReadCase(binary, scratch) {
    const dbPath = path.join(scratch, 'lost-session-beside.db');
    const other = new DatabaseSync(dbPath, { timeout: 0 });
    other.exec(TABLES + `; CREATE TABLE keyed (k TEXT PRIMARY KEY, v) WITHOUT ROWID;
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400000) INSERT INTO keyed SELECT printf('%08d', i), i FROM n`);
    other.close();
    const session = startSidecar(binary, dbPath, 'rw');
    try {
        const ask = async (method, payload) => (await session.invoke(method, payload, 10000)).content;
        await ask('initializeDatabase', ['x.db', { path: dbPath, readOnlyMode: false }]);
        await ask('runConsole', ["BEGIN; UPDATE t SET code = 'first' WHERE id = 1", {}]);
        await ask('fetchTableData', ['keyed', { columns: ['rowid', 'v'], limit: 10, offset: 0 }]);
        for (let asked = 0; asked < 5; asked++) same(await ask('startKeyOrderRead', ['keyed']).then(answer => answer.data), true, 'the word');
        same((await ask('runQuery', ['COMMIT'])).success, true, 'the COMMIT');
    } finally {
        session.endStdin();
        await session.untilExit();
    }
}

/** A read session ends the transaction it began as its time runs out, between two frames: the next one is a change's, and its loss counts. */
async function expiredReadSessionCase(binary, scratch) {
    const dbPath = path.join(scratch, 'lost-session-expired.db');
    const other = new DatabaseSync(dbPath, { timeout: 0 });
    const session = startSidecar(binary, dbPath, 'rw');
    try {
        other.exec(TABLES);
        const ask = async (method, payload) => (await session.invoke(method, payload, 10000)).content;
        await ask('initializeDatabase', ['x.db', { path: dbPath, readOnlyMode: false, cellReadSessionIdleTimeoutMs: 1 }]);
        same((await ask('openCellReadSession', [{ table: 't', rowId: 1, column: 'code' }])).success, true, 'the read session');
        await new Promise(resolve => setTimeout(resolve, 60));
        const run = await ask('runConsole', ["BEGIN; UPDATE t SET code = 'first' WHERE id = 1", {}]);
        same([run.data?.mutated, run.sessionsLost], [true, undefined], 'the change after it');
        const read = await withoutLog(dbPath, () => ask('fetchTableData', BIG_PAGE));
        same([read.success, read.sessionsLost], [false, 1], 'the read that fails');
    } finally {
        other.close();
        session.endStdin();
        await session.untilExit();
    }
}

/** The count stays for good, so an answer that fits its frame without it only would fail each time it is asked for. */
async function fullFrameCase(binary, scratch) {
    const dbPath = path.join(scratch, 'lost-session-full-frame.db');
    const other = new DatabaseSync(dbPath, { timeout: 0 });
    const session = startSidecar(binary, dbPath, 'rw');
    try {
        other.exec(TABLES + '; CREATE TABLE "x"(a)');
        const ask = async (method, payload = []) => (await session.invoke(method, payload, 20000)).content;
        await ask('initializeDatabase', ['x.db', { path: dbPath, readOnlyMode: false }]);
        const size = (content) => Buffer.byteLength(JSON.stringify({ channel: 'rpc', content }));
        const small = await ask('fetchSchema');
        const longer = 16 * 1048576 - 8 - size(small);
        other.exec(`ALTER TABLE "x" RENAME TO "${'x'.repeat(longer + 1)}"`);
        same(size(await ask('fetchSchema')), 16 * 1048576 - 8, 'the frame of the list of tables');
        await ask('runConsole', ["BEGIN; UPDATE t SET code = 'first' WHERE id = 1", {}]);
        same((await withoutLog(dbPath, () => ask('fetchTableData', BIG_PAGE))).sessionsLost, 1, 'the read that fails');
        for (let asked = 0; asked < 2; asked++) {
            const schema = await ask('fetchSchema');
            same([schema.success, schema.errorMessage, schema.sessionsLost], [true, undefined, undefined], 'the list of tables after it');
        }
        // The usual way an answer is sent.
        const query = (units) => ask('runQuery', [`SELECT substr(hex(zeroblob(${units})), 1, ${units}) AS v`]);
        const { sessionsLost, ...answer } = await query(1);
        same([answer.success, sessionsLost], [true, 1], 'a query');
        const full = 16 * 1048576 - 8 - size(answer) + 1;
        const filled = await query(full);
        same([filled.success, filled.errorMessage, filled.sessionsLost], [true, undefined, undefined], 'a query that fills its frame');
        same((await query(full + 100)).sessionsLost, 1, 'the refusal of one that does not fit');
        same((await ask('fetchTableCount', ['t', {}])).sessionsLost, 1, 'the next answer');
    } finally {
        other.close();
        session.endStdin();
        await session.untilExit();
    }
}

/** Answers the number of checks. */
export async function runLostSessionCases({ binary, scratch, note, only }) {
    let checks = 0;
    for (const [name, run] of [
        ['an export that fails is told by the answers after it', exportCase],
        ['an answer given while a read between frames holds the connection', answerBesideReadCase],
        ['a change made after a read session expired', expiredReadSessionCase],
        ['an answer that fills its frame goes without the count, which the next one carries', fullFrameCase]
    ]) {
        const label = 'lost-session/' + name;
        if (only && !only.test(label)) continue;
        checks++;
        await run(binary, scratch).then(() => note(true, label, ''), error => note(false, label, String(error?.message ?? error)));
    }
    for (const [index, { name, run, losing, rollbackJournal }] of CASES.entries()) {
        const label = `lost-session/${name}`;
        if (only && !only.test(label)) continue;
        checks++;
        const dbPath = path.join(scratch, `lost-session-${index}.db`);
        const other = new DatabaseSync(dbPath, { timeout: 0 });
        let lost = null;
        let atCheck = null;
        const refused = [];
        const { bridge, sidecars } = makeLaneBridge(binary, {
            maxUndoMemory: 52428800,
            ...(losing ? { script: losingBundle(scratch) } : {}),
            // The shell gives up on a call the sidecar still serves: the answer is dropped.
            intercept: async (json, send) => {
                if (atCheck) {
                    const { targetMethod, payload } = JSON.parse(json).content;
                    if (targetMethod === 'ping' || (targetMethod === 'runQuery' && payload[0] === 'BEGIN')) {
                        atCheck();
                        atCheck = null;
                        // Queue the edit while the host is still awaiting the answer.
                        await new Promise(resolve => setImmediate(resolve));
                    }
                }
                const answer = await send();
                if (JSON.parse(answer).content.error?.code === 'ERR_NATIVE_SESSION_LOST_BEFORE_CALL') refused.push(JSON.parse(json).content.targetMethod);
                if (lost !== null && JSON.parse(json).content.targetMethod === lost) throw new Error(`ERR_NATIVE_RPC_TIMEOUT: ${lost}`);
                return answer;
            }
        });
        const host = createDesktopHost({ bridge, createWorker: scratchWorker, confirmAction: async () => true });
        const told = [];
        const partly = [];
        const progress = [];
        let heldNotice = { held: false };
        try {
            other.exec(TABLES);
            if (rollbackJournal) other.exec('PRAGMA journal_mode = DELETE');
            await host.start();
            host.setWebviewMethods({ refreshContent: async () => ({ success: true }), changesLost: async (notice) => { told.push(notice); },
                saveProgress: async (notice) => { progress.push(notice.state); },
                changesPartlyBack: async (notice) => { partly.push(notice); }, changesHeld: async (notice) => { heldNotice = notice; } });
            await host.openFromShellPath(dbPath);
            if ((await host.invoke('initialize', []))?.engine !== 'native') throw new Error('not opened natively');
            const call = (method, ...args) => host.invoke(method, args).then(() => 'ok', error => String(error?.message ?? error));
            const page = async () => (await host.invoke('fetchTableData', ['t', { columns: ['rowid', 'code'], limit: 100, offset: 0 }]))
                .rows.map(row => row[1]).join(' ');
            same(await page(), 'a b c', 'the first page');
            await run({
                host, call, page, told, partly, other, refused, bridge, progress, dbPath, side: [...sidecars.values()].at(-1),
                atCheck: (action) => { atCheck = action; },
                // Only the shell gets this answer. Nothing on the page sees the loss yet.
                async loseByExport() {
                    const side = [...sidecars.values()].at(-1);
                    const args = [{ table: 'big' }, [], null, null, { format: 'csv', header: false, maxExportBytes: 1 << 24 }];
                    const result = await withoutLog(dbPath, () => side.exportTable(args, dbPath + '.csv').then(() => 'ok', error => error.message));
                    refusedFor(result, /disk I\/O error/, 'the export');
                },
                held: () => heldNotice.held,
                heldNotice: () => heldNotice,
                /** The next call on the connection fails and takes the transaction (native-losing-bundle.mjs). */
                loseNext: (what = 'page', at = 1) => [...sidecars.values()].at(-1).rpc(JSON.stringify({ channel: 'rpc', content: {
                    kind: 'invoke', messageId: 'lane_arm', targetMethod: 'runQuery', payload: [`SELECT 'lose:${what}:${at}'`]
                } })),
                edit: (id, value) => call('updateCell', 't', id, 'code', value, undefined, EDIT_LIMIT),
                codes: () => other.prepare("SELECT group_concat(code, ' ') AS codes FROM (SELECT code FROM t ORDER BY id)").get().codes,
                failing: (action) => withoutLog(dbPath, action),
                async losing(method, action) {
                    lost = method;
                    try {
                        return await action();
                    } finally {
                        lost = null;
                    }
                }
            });
            note(true, label, '');
        } catch (error) {
            note(false, label, String(error?.message ?? error));
        } finally {
            other.close();
            for (const [dbId, sidecar] of [...sidecars]) {
                sidecars.delete(dbId);
                await sidecar.close();
            }
        }
    }
    return checks;
}
