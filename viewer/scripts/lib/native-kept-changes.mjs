/**
 * The unsaved changes after SQLite took the session transaction back
 * (worker/kept-changes.js, worker.js restoreUnsavedChanges), at the level of
 * the sidecar: what comes back and what does not, and that nothing but a Save
 * puts a change into the file. The failures are SQLite's own where a test can
 * bring them about (a log cut short, a full disk, another program's lock); the
 * others come from native-losing-bundle.mjs. native-kept-random.mjs compares
 * random runs with a twin that never lost anything.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { encodePrimaryKeyRecordId } from '../../src/core/row-identity.ts';
import { cellEditArgs, rowDeleteArgs } from './native-sidecar-lane.mjs';
import { client, runKeptRandomCase } from './native-kept-random.mjs';
import { withoutLog } from './native-lost-session.mjs';

const TABLES = 'PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;' +
    "CREATE TABLE t(id INTEGER PRIMARY KEY, code TEXT); INSERT INTO t VALUES (1, 'a'), (2, 'b'), (3, 'c');" +
    'CREATE TABLE u(x); CREATE TABLE big(id INTEGER PRIMARY KEY, v TEXT);' +
    'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400) INSERT INTO big SELECT i, hex(randomblob(3000)) FROM n;';
const same = (actual, expected, what) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${what}: ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
};
const restored = (restored, of, stoppedBy, applied, redoable = [], { own = 0, others = 0 } = {}) =>
    ({ state: 'restored', restored, of, own, stoppedBy, applied, redoable, others, open: restored > 0 });
/** What a refusal says, without its message, which is SQLite's. */
const refusal = ({ message, own, ...rest }) => {
    if (typeof message !== 'string' || message === '' || own !== 0) throw new Error('not a refusal: ' + JSON.stringify({ message, own, ...rest }));
    return rest;
};

const CASES = [
    ...['edit', 'JSON merge'].map(operation => ({
        name: 'the rows of a restored ' + operation + ' which moved a composite key and an undo after Save',
        async run({ change, side, other, lose, restore, save, undo }) {
            other.exec("CREATE TABLE k(a TEXT COLLATE NOCASE, b INTEGER, doc TEXT, note, PRIMARY KEY(a, b)) WITHOUT ROWID;" +
                "INSERT INTO k VALUES ('alpha', 7, '{}', 'blue'), ('alpha', 8, '{}', 'red')");
            const rowId = encodePrimaryKeyRecordId([
                { identifier: 'a', declaredType: 'TEXT', position: 1 },
                { identifier: 'b', declaredType: 'INTEGER', position: 2 }
            ], ['alpha', 7n]);
            await change('updateCellBatch', cellEditArgs('k', [
                { rowId, column: 'b', value: 9 },
                { rowId, column: 'doc', value: '{"a":1}', ...(operation === 'JSON merge' ? { operation: 'json_patch' } : {}) }
            ]));
            const row = () => side.rows("SELECT b, doc, note FROM k WHERE b <> 8");
            for (const before of [7, 9]) {
                if (before === 9) await undo(1);
                await lose();
                other.exec("UPDATE k SET note = 'green' WHERE b = " + before);
                same(refusal(await restore()), { state: 'refused', code: 'conflict', of: 1, open: false }, 'changed row');
                same(await row(), [[before, before === 7 ? '{}' : '{"a":1}', 'green']], 'the other change');
                other.exec("UPDATE k SET note = 'blue' WHERE b = " + before);
                same(await restore(), restored(1, 1, null, before === 7 ? [1] : [], before === 7 ? [] : [1]), 'same row');
                same(await row(), [[before === 7 ? 9 : 7, before === 7 ? '{"a":1}' : '{}', 'blue']], 'the change put back');
                await save();
            }
        }
    })),
    {
        name: 'rows with no key across a batch, a JSON merge, repeated losses and an undo of a saved change',
        async run({ change, side, other, lose, restore, save, undo }) {
            const padding = Array.from({ length: 100 }, (_, i) => 'x' + i).join(', ');
            other.exec('CREATE TABLE bills(v, doc, ' + padding + ', proof);' +
                "INSERT INTO bills(rowid, v, doc, proof) VALUES (1, 0, '{}', x'8182'), (9007199254740993, 0, '{}', x'8384')");
            const rows = () => side.rows('SELECT v, doc, hex(proof) FROM bills ORDER BY rowid');
            const batch = updates => change('updateCellBatch', cellEditArgs('bills', updates));
            await batch([{ rowId: 1, column: 'v', value: 1 }, { rowId: 1, column: 'doc', value: '{"a":1}' }]);
            await batch([{ rowId: 9007199254740993n, column: 'doc', value: '{"b":1}', operation: 'json_patch' }]);
            const after = [[1, '{"a":1}', '8182'], [0, '{"b":1}', '8384']];
            same(await rows(), after, 'both edits');
            for (const [id, proof] of [['1', '8182'], ['9007199254740993', '8384']]) {
                await lose();
                other.exec("UPDATE bills SET proof = x'0000' WHERE rowid = " + id);
                same(refusal(await restore()), { state: 'refused', code: 'conflict', of: 2, open: false }, 'a different row');
                same((await rows()).map(row => row.slice(0, 2)), [[0, '{}'], [0, '{}']], 'no partial restore');
                other.exec("UPDATE bills SET proof = x'" + proof + "' WHERE rowid = " + id);
                same(await restore(), restored(2, 2, null, [1, 2]), 'the same rows');
                same(await rows(), after, 'both edits again');
            }
            await save();
            await undo(2);
            await lose();
            other.exec("UPDATE bills SET proof = x'0000' WHERE rowid = 9007199254740993");
            same(refusal(await restore()), { state: 'refused', code: 'conflict', of: 1, open: false }, 'saved undo');
        }
    },
    ...[
        ['rowid alias', 'k1', 'k2', false],
        ['declared key', 'k1', 'k2', true],
        ['key order', 'k1, k2', 'k2, k1', true],
        ['key collation', 'k1, k2', 'k1 COLLATE NOCASE, k2', true]
    ].flatMap(([name, from, to, without]) => ['edit', 'JSON merge', 'delete', 'insert'].map(operation => ({
        name: 'the ' + name + ' of a restored ' + operation,
        async run({ change, side, other, lose, restore, save }) {
            const create = key => 'CREATE TABLE k(k1 INTEGER, k2 INTEGER, v TEXT, PRIMARY KEY(' + key + '))' +
                (without ? ' WITHOUT ROWID' : '') + "; INSERT INTO k VALUES (1, 2, '{}'), (2, 1, '{}')";
            const disk = () => other.prepare('SELECT * FROM k ORDER BY k1').all().map(row => Object.values(row));
            const initial = [[1, 2, '{}'], [2, 1, '{}']];
            other.exec(create(from));
            const names = from.split(', ');
            const id = without ? encodePrimaryKeyRecordId(names.map((identifier, index) =>
                ({ identifier, declaredType: 'INTEGER', position: index + 1 })), names.map((_, index) => BigInt(index + 1))) : 1;
            if (operation === 'delete') await change('deleteRows', rowDeleteArgs('k', [id]));
            else if (operation === 'insert') await change('insertRowWithHistory', ['k', { k1: 3, k2: 4, v: 'new' }]);
            else await change('updateCellBatch', cellEditArgs('k', [{ rowId: id, column: 'v', value: '{"a":1}',
                ...(operation === 'JSON merge' ? { operation: 'json_patch' } : {}) }]));
            const expected = await side.rows('SELECT * FROM k ORDER BY k1');
            await lose();
            other.exec('DROP TABLE k; ' + create(to));
            same(refusal(await restore()), { state: 'refused', code: 'conflict', of: 1, open: false }, 'changed key');
            same(disk(), initial, 'the file');
            other.exec('DROP TABLE k; ' + create(from));
            same(await restore(), restored(1, 1, null, [1]), 'original key');
            same(disk(), initial, 'before Save');
            await save();
            same(disk(), expected, 'after Save');
        }
    }))),
    {
        name: 'edits, a delete, an insert, an import and an undo come back, and the next Save writes them',
        async run({ edit, change, undo, codes, lose, restore, save, file }) {
            await edit([[1, 'one'], [2, 'two']]);
            await change('deleteRows', rowDeleteArgs('t', [3]));
            await change('insertRowWithHistory', ['t', { code: 'new' }]);
            await change('importRows', ['t', [{ id: 10, code: 'ten' }, { id: 11, code: 'eleven' }], {}]);
            await edit([[1, 'undone']]);
            await undo(5);
            await lose();
            same(await codes(), 'a b c', 'after the loss');
            same(await restore(), restored(6, 6, null, [1, 2, 3, 4], [5]), 'the restore');
            same([await codes(), file()], ['one two new ten eleven', 'a b c'], 'after the restore');
            await change('redoHistoryEntry', [5]);
            await save();
            same([file(), await restore()], ['undone two new ten eleven', { state: 'nothing', open: false }], 'after the Save');
        }
    },
    {
        name: 'a second and a third loss bring the same back, with what was made between them',
        async run({ edit, undo, codes, lose, restore }) {
            await edit([[1, 'one']]);
            for (const [index, code] of ['two', 'three'].entries()) {
                await lose();
                same(await restore(), restored(index + 1, index + 1, null, [1, 2].slice(0, index + 1)), 'the restore');
                await edit([[index + 2, code]]);
            }
            await lose();
            same([await restore(), await codes()], [restored(3, 3, null, [1, 2, 3]), 'one two three'], 'the last restore');
            for (const id of [3, 2, 1]) await undo(id);
            same(await codes(), 'a b c', 'after the undos');
        }
    },
    {
        name: 'a change from before the last Save, undone: its undo comes back',
        async run({ edit, undo, codes, lose, restore, save, file }) {
            await edit([[1, 'one']]);
            await edit([[2, 'two']]);
            await save();
            await undo(2);
            await lose();
            same([await codes(), await restore(), await codes()], ['one two c', restored(1, 1, null, [], [2]), 'one b c'], 'the restore');
            await save();
            same(file(), 'one b c', 'the file');
        }
    },
    ...[
        ['console', ({ side }) => side.console("INSERT INTO u VALUES (1)")],
        ['schema', ({ change }) => change('createTable', ['made', [{ name: 'x', type: 'TEXT' }]])],
        ['schema', ({ change }) => change('addColumn', ['u', 'y', 'TEXT'])],
        ['view', ({ change }) => change('createView', ['seen', 'SELECT id FROM t'])],
        ['pragma', ({ side }) => side.call('setPragma', ['auto_vacuum', 2])]
    ].map(([reason, run], index) => ({
        name: `what cannot be replayed stops the restore before it: ${reason} (${index + 1})`,
        async run(lane) {
            await lane.edit([[1, 'one']]);
            const answer = await run(lane);
            if (answer.success !== true) throw new Error(answer.errorMessage);
            await lane.edit([[2, 'two']]);
            await lane.lose();
            same([await lane.restore(), await lane.codes()], [restored(1, 3, reason, [1]), 'one b c'], 'the restore');
            await lane.lose();
            same(await lane.restore(), restored(1, 1, null, [1]), 'the next restore');
        }
    })),
    {
        name: 'a console script that commits and goes on: what it saved is in the file, the rest stops the restore',
        async run({ edit, side, codes, lose, restore, file }) {
            await edit([[1, 'one']]);
            const run = await side.console("COMMIT; BEGIN; UPDATE t SET code = 'two' WHERE id = 2");
            same([run.data.committed, run.data.mutated, file()], [true, true, 'one b c'], 'the run');
            await edit([[3, 'three']]);
            await lose();
            same([await restore(), await codes()], [restored(0, 2, 'console', []), 'one b c'], 'the restore');
        }
    },
    {
        name: 'what the user gives up stays gone: a console ROLLBACK, and a ROLLBACK of the page',
        async run({ edit, side, restore, codes, lose }) {
            for (const give of [() => side.console('ROLLBACK'), () => side.call('runQuery', ['ROLLBACK'])]) {
                await edit([[1, 'one']]);
                await give();
                same(await restore(), { state: 'nothing', open: false }, 'the restore');
            }
            await edit([[2, 'two']]);
            await lose();
            same([await restore(), await codes()], [restored(1, 1, null, [3]), 'a two c'], 'a change after them');
        }
    },
    {
        name: 'a console script that only reads stands in no change\'s way',
        async run({ edit, side, restore, codes, lose }) {
            await edit([[1, 'one']]);
            await side.console('SELECT * FROM t; SELECT 1');
            await edit([[2, 'two']]);
            await lose();
            same([await restore(), await codes()], [restored(2, 2, null, [1, 2]), 'one two c'], 'the restore');
        }
    },
    {
        name: 'an entry the page let go of is replayed and dropped again',
        async run({ edit, side, restore, codes, lose }) {
            for (const code of ['one', 'two', 'three']) await edit([[1, code]]);
            await side.call('dropHistoryEntries', [[1, 2]]);
            await lose();
            same([await restore(), await codes()], [restored(3, 3, null, [3], [], { others: 2 }), 'three b c'], 'the restore');
            same((await side.call('historyEntriesHeld', [[1, 2, 3]])).data.held, [3], 'the entries held');
            await lose();
            same([await restore(), await codes()], [restored(3, 3, null, [3], [], { others: 2 }), 'three b c'], 'the next restore');
        }
    },
    {
        name: 'a restore asked for again, its answer lost on the way, says the same until something else is done',
        async run({ edit, restore, lose }) {
            await edit([[1, 'one']]);
            await lose();
            const answer = restored(1, 1, null, [1]);
            same([await restore(), await restore()], [answer, answer], 'the restore');
            await edit([[2, 'two']]);
            same(await restore(), { state: 'standing', lost: 0, open: true }, 'after a change');
        }
    },
    {
        name: 'what the run that lost the changes had done itself is counted apart',
        async run({ edit, side, restore, codes, failing }) {
            await edit([[1, 'one']]);
            const run = await failing(() => side.console("UPDATE t SET code = 'two' WHERE id = 2; SELECT max(v) FROM big"));
            same([run.data.rolledBackBy, run.data.multiStatement], ['error', true], 'the run');
            same([await restore(), await codes()], [restored(1, 2, 'console', [1], [], { own: 1 }), 'one b c'], 'the restore');
        }
    },
    {
        name: 'changes wait for the restore even when earlier answers carried the count',
        async run({ edit, restore, codes, lose, side }) {
            await edit([[1, 'one']]);
            await edit([[1, 'two']]);
            await lose();
            for (const action of [
                () => side.change('insertRowWithHistory', ['t', { code: 'another' }]),
                () => side.call('setPragma', ['user_version', 5]),
                () => side.call('runQuery', ['BEGIN']),
                () => side.call('runQuery', ['COMMIT']),
                () => side.console('COMMIT')
            ]) {
                const answer = await action();
                same([answer.success, answer.error?.code, answer.sessionsLost], [false, 'ERR_NATIVE_SESSION_LOST_BEFORE_CALL', 1], 'before the restore');
            }
            same([await restore(), await codes()], [restored(2, 2, null, [1, 2]), 'two b c'], 'the restore');
            await edit([[2, 'after']]);
            await lose();
            same([await restore(), await codes()], [restored(3, 3, null, [1, 2, 3]), 'two after c'], 'the next restore');
        }
    },
    {
        name: 'an explicit discard still works when the shell never sent the restore',
        async run({ edit, restore, codes, lose, side }) {
            await edit([[1, 'one']]);
            await lose();
            await side.call('runQuery', ['ROLLBACK']);
            await edit([[2, 'after']]);
            same([await restore(), await codes()], [{ state: 'standing', lost: 0, open: true }, 'a after c'], 'after discard');
        }
    },
    {
        name: 'another program changed something else: both are there',
        async run({ edit, restore, codes, lose, other, save, file }) {
            await edit([[1, 'one']]);
            await lose();
            other.exec("UPDATE t SET code = 'theirs' WHERE id = 2; INSERT INTO t VALUES (9, 'nine')");
            same([await restore(), await codes()], [restored(1, 1, null, [1]), 'one theirs c nine'], 'the restore');
            await save();
            same(file(), 'one theirs c nine', 'the file');
        }
    },
    {
        name: 'another program changed the same cell: refused whole, and there again once it is as it was',
        async run({ edit, restore, codes, lose, other, file }) {
            await edit([[2, 'two']]);
            await edit([[1, 'one']]);
            await lose();
            other.exec("UPDATE t SET code = 'theirs' WHERE id = 1");
            for (let asked = 0; asked < 2; asked++) {
                same([refusal(await restore()), await codes(), file()], [{ state: 'refused', code: 'conflict', of: 2, open: false }, 'theirs b c', 'theirs b c'], 'the restore');
            }
            other.exec("UPDATE t SET code = 'a' WHERE id = 1");
            same([await restore(), await codes()], [restored(2, 2, null, [1, 2]), 'one two c'], 'the restore after it');
        }
    },
    {
        name: 'another program holds the file, or a read fails again: refused, and there again after',
        async run({ edit, restore, codes, lose, other, failing }) {
            await edit([[1, 'one']]);
            await lose();
            other.exec('BEGIN IMMEDIATE');
            same(refusal(await restore()), { state: 'refused', code: 'unreadable', of: 1, open: false }, 'the restore beside a writer');
            other.exec('ROLLBACK');
            same(refusal(await failing(restore)), { state: 'refused', code: 'unreadable', of: 1, open: false }, 'the restore that cannot read');
            same([await restore(), await codes()], [restored(1, 1, null, [1]), 'one b c'], 'the restore after them');
        }
    },
    {
        name: 'history past the old limit of an undone transaction: it ends, and the redo has it',
        async run({ edit, side, undo, codes, lose, restore, other }) {
            const long = 'x'.repeat(3 * 1048576);
            await edit([[1, long]]);
            same((await undo(1)).nativeSession, { open: false }, 'the undo');
            other.exec("UPDATE t SET code = 'theirs' WHERE id = 3");
            await side.change('redoHistoryEntry', [1]);
            same((await codes()).length, long.length + 1 + 'b theirs'.length, 'the redo');
            await lose();
            same([await restore(), (await codes()).length], [restored(1, 1, null, [1]), long.length + 9], 'the restore');
        }
    },
    {
        name: 'past 256 MiB the next change stops the restore, and what was copied before it stays',
        async run({ side, other, change, lose, restore, save }) {
            other.exec('CREATE TABLE blobs(id INTEGER PRIMARY KEY, v BLOB, note TEXT); ' +
                'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 9) INSERT INTO blobs SELECT i, zeroblob(40000000), NULL FROM n');
            const remove = async (ids) => {
                const answer = await side.change('deleteRows', rowDeleteArgs('blobs', ids, 1000000000));
                if (answer.success !== true) throw new Error(answer.errorMessage);
            };
            await remove([1]);
            await remove([2, 3, 4, 5, 6, 7, 8]);
            await change('insertRowWithHistory', ['t', { code: 'after' }]);
            await lose();
            same(await restore(), restored(1, 3, 'size', [1]), 'the restore');
            same((await side.rows('SELECT count(*) FROM blobs'))[0][0], 8, 'the rows');
            await save();
            // Save checkpointed the log. Put the next page to read back in it.
            other.exec('UPDATE big SET v = hex(randomblob(3000))');
            await change('updateCellBatch', cellEditArgs('blobs', [2, 3, 4, 5, 6, 7, 8, 9].map(rowId => ({ rowId, column: 'note', value: 'yes' }))));
            await lose();
            same(await restore(), restored(0, 1, 'size', []), 'the other values of the edited rows also count');
            same((await side.rows('SELECT count(note) FROM blobs'))[0][0], 0, 'the edit');
        }
    },
    {
        name: 'the method takes nothing, and the copy answers no console statement',
        async run({ edit, side, lose, restore }) {
            await edit([[1, 'one']]);
            for (const payload of [[1], [[]], [null]]) same((await side.call('restoreUnsavedChanges', payload)).success, false, 'a payload');
            same((await side.change('restoreUnsavedChanges', [])).success, false, 'inside the session');
            for (const call of ['clear(x\'00\')', 'claim(zeroblob(32))', 'rollback(zeroblob(32))', 'value(zeroblob(32), 1, 0, 0, 0)']) {
                const run = await side.console('SELECT sqlite_explorer_keep_' + call);
                same(typeof run.data?.error === 'string', true, call);
            }
            await lose();
            same(await restore(), restored(1, 1, null, [1]), 'the restore');
        }
    },
    {
        name: 'the answer of a large import does not wait for its copy',
        async run({ change, side, lose, restore }) {
            await side.call('runQuery', ["SELECT 'lose:slow:1000'"]);
            // Its answer names every row: past the 64 KiB a pipe takes at once.
            const { history } = (await change('importRows', ['big', Array.from({ length: 30000 }, (_, i) => ({ id: 1000 + i, v: 'x' })), {}])).data;
            const answered = performance.now();
            await side.call('ping');
            const copied = performance.now() - answered;
            if (copied < 700) throw new Error(`the copy of 1000 ms ended ${Math.round(copied)} ms after the answer`);
            await lose();
            same(await restore(), restored(1, 1, null, [history.id]), 'the restore');
        }
    },
    {
        name: 'a loss between an answer and its copy: everything before it comes back',
        async run({ edit, side, restore, codes }) {
            await edit([[1, 'one']]);
            await side.call('runQuery', ["SELECT 'lose:keep:1'"]);
            await edit([[2, 'two']]);
            same([await restore(), await codes()], [restored(1, 2, 'unknown', [1]), 'one b c'], 'the restore');
        }
    },
    {
        name: 'a loss while copying the rows of an undo after Save',
        async run({ change, side, other, lost, restore, save, undo }) {
            other.exec('CREATE TABLE edits(id INTEGER PRIMARY KEY, a, b); INSERT INTO edits VALUES (1, 2, 3)');
            await change('updateCellBatch', cellEditArgs('edits', [
                { rowId: 1, column: 'a', value: 4 }, { rowId: 1, column: 'b', value: 5 }
            ]));
            // A console COMMIT also clears the cached column names.
            const commit = await side.console('COMMIT');
            same([commit.success, commit.data?.error], [true, undefined], 'the commit');
            await side.call('runQuery', ["SELECT 'lose:copy-drop:1'"]);
            await undo(1);
            same(await lost(), 1, 'the transaction ended during the copy');
            same(await restore(), restored(0, 1, 'unknown', [1]), 'the saved edit is still applied');
            const disk = () => Object.values(other.prepare('SELECT * FROM edits').get());
            same(disk(), [1, 4, 5], 'the saved row');
            await undo(1);
            same(await side.rows('SELECT * FROM edits'), [[1, 2, 3]], 'a new undo');
            same(disk(), [1, 4, 5], 'before Save');
            await save();
            same(disk(), [1, 2, 3], 'after Save');
        }
    },
    {
        name: 'a loss after the answer blocks a change until the page hears what could be put back',
        async run({ edit, side, lose, restore, codes, file }) {
            await side.call('runQuery', ["SELECT 'lose:keep:1'"]);
            await edit([[1, 'one']]);
            const refused = await side.change('updateCellBatch', cellEditArgs('t', [{ rowId: 2, column: 'code', value: 'two' }]));
            same([refused.success, refused.error?.code, refused.sessionsLost], [false, 'ERR_NATIVE_SESSION_LOST_BEFORE_CALL', 1], 'the next change');
            same([await restore(), await codes()], [restored(0, 1, 'unknown', []), 'a b c'], 'the restore');
            same((await restore()).state, 'nothing', 'asked again');
            await edit([[3, 'three']]);
            await lose();
            const { state, restored: back } = await restore();
            same([state, back, await codes(), file()], ['restored', 1, 'a b three', 'a b c'], 'the next one');
        }
    },
    {
        name: 'what an answer said is gone is said again until something is done: that answer may be lost',
        async run({ edit, side, lose, ask }) {
            const answers = async () => {
                await lose();
                const { restored, of, said, before } = await ask();
                return [restored, of, said, before];
            };
            await edit([[1, 'one']]);
            await side.console("UPDATE t SET code = 'console' WHERE id = 3");
            same(await answers(), [1, 2, 1, undefined], 'a part');
            const part = { said: 1, restored: 1, of: 2, stoppedBy: 'console' };
            same(await answers(), [1, 1, 1, [part]], 'lost again');
            same(await answers(), [1, 1, 1, [part]], 'and again');
            await edit([[2, 'two']]);
            same(await answers(), [2, 2, undefined, undefined], 'after a change');
            await lose();
            same((await side.console('COMMIT')).error?.code, 'ERR_NATIVE_SESSION_LOST_BEFORE_CALL', 'a run came first');
            same([(await ask()).restored, (await ask()).restored], [2, 2], 'still repeated');
        }
    },
    {
        name: 'a loss at any call of a change, a console write or a Save leaves the file as it was',
        async run({ side, codes, file, restore, edit }) {
            let losses = 0;
            for (const send of [
                () => side.change('updateCellBatch', cellEditArgs('t', [{ rowId: 2, column: 'code', value: 'two' }])),
                () => side.change('deleteRows', rowDeleteArgs('t', [3])),
                () => side.console("UPDATE t SET code = 'console' WHERE id = 3")
            ]) {
                for (let at = 1; ; at++) {
                    await edit([[1, 'one']]);
                    const before = (await side.call('ping')).sessionsLost ?? 0;
                    await side.call('runQuery', [`SELECT 'lose:any:${at}'`]);
                    await send();
                    const told = (await side.call('ping')).sessionsLost ?? 0;
                    await side.call('runQuery', ["SELECT 'lose:off:0'"]);
                    same(file(), 'a b c', `the file after a loss at call ${at}`);
                    if (told === before) {
                        await side.call('runQuery', ['ROLLBACK']);
                        if (at < 20) throw new Error('no loss at call ' + at);
                        break;
                    }
                    same(told, before + 1, `the losses told of at call ${at}`);
                    losses++;
                    const answer = await restore();
                    // The arming read lost it, or the change did: the edit before it comes back either way.
                    if (answer.state === 'restored') same((await codes()).split(' ')[0], 'one', 'the edit before it');
                    else if (answer.state !== 'standing') throw new Error(JSON.stringify(answer));
                    await side.call('runQuery', ['ROLLBACK']);
                }
            }
            if (losses < 100) throw new Error('only ' + losses + ' losses');
        }
    }
];

/** A Save on a full disk: a small disk image on macOS, which needs no rights; elsewhere the COMMIT fails by the losing bundle. */
async function fullDiskCase(binary, scratch) {
    const mount = path.join(scratch, 'small-disk');
    const image = path.join(scratch, 'small-disk.dmg');
    const real = process.platform === 'darwin';
    fs.mkdirSync(mount, { recursive: true });
    if (real) {
        execFileSync('hdiutil', ['create', '-quiet', '-size', '8m', '-fs', 'HFS+', '-volname', 'sqlx-lane', image]);
        execFileSync('hdiutil', ['attach', '-quiet', '-nobrowse', '-noautoopen', '-mountpoint', mount, image]);
    }
    try {
        await withLane(binary, scratch, path.join(mount, 'kept.db'), async ({ edit, side, lost, codes, restore, save, file }) => {
            const filler = path.join(mount, 'filler');
            await edit([[1, 'one']]);
            await edit([[2, 'x'.repeat(1000000)]]);
            if (real) {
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
            } else {
                await side.call('runQuery', ["SELECT 'lose:commit:1'"]);
            }
            const refused = await side.call('runQuery', ['COMMIT']);
            same([refused.success, real ? /full/.test(refused.errorMessage) : true, file()], [false, true, 'a b c'], 'the Save: ' + refused.errorMessage);
            same(await lost(), 1, 'the losses told of');
            const back = restored(2, 2, null, [1, 2]);
            same([await restore(), (await codes()).length], [back, 1000006], 'the restore on the full disk');
            if (real) fs.rmSync(filler);
            await save();
            same(file().length, 1000006, 'the file after the next Save');
        });
    } finally {
        if (real) execFileSync('hdiutil', ['detach', '-quiet', '-force', mount]);
    }
}

/** One database, its sidecar on the losing bundle, and what the cases do with them. */
export async function withLane(binary, scratch, dbPath, run, { tables = TABLES } = {}) {
    const other = new DatabaseSync(dbPath, { timeout: 0 });
    let side = null;
    try {
        other.exec(tables);
        side = client(binary, dbPath, scratch);
        const ok = async (answer) => {
            const content = await answer;
            if (content.success !== true) throw new Error(content.errorMessage);
            return content;
        };
        await ok(side.call('initializeDatabase', ['x.db', { path: dbPath, readOnlyMode: false }]));
        const change = (method, payload) => ok(side.change(method, payload));
        const CODES = "SELECT coalesce(group_concat(code, ' '), '') AS codes FROM (SELECT code FROM t ORDER BY id)";
        const lost = async () => (await side.call('ping')).sessionsLost ?? 0;
        const failing = (action) => withoutLog(dbPath, action);
        const ask = async () => (await ok(side.call('restoreUnsavedChanges'))).data;
        let reads = 0;
        await run({
            side, other, change, lost, failing,
            edit: (updates) => change('updateCellBatch', cellEditArgs('t', updates.map(([rowId, value]) => ({ rowId, column: 'code', value })))),
            undo: (id) => change('undoHistoryEntry', [id]),
            codes: async () => (await side.rows(CODES))[0][0],
            file: () => other.prepare(CODES).get().codes,
            save: () => ok(side.call('runQuery', ['COMMIT'])),
            /** `said` and `before` have a case of their own. */
            async restore() {
                const { said, before, ...answer } = await ask();
                return answer;
            },
            ask,
            /** SQLite's own failure: a page is read from a log that was cut short. */
            async lose() {
                const before = await lost();
                // A page of `big` the connection has not read yet.
                const page = ['big', { columns: ['rowid', 'v'], limit: 20, offset: 360 - 60 * ++reads }];
                const read = await failing(() => side.call('fetchTableData', page));
                same([read.success, read.sessionsLost], [false, before + 1], 'the read that fails: ' + read.errorMessage);
            }
        });
    } finally {
        other.close();
        await side?.close();
    }
}

/** Answers the number of checks. */
export async function runKeptChangesCases({ binary, scratch, note, only }) {
    let checks = 0;
    const check = async (name, run) => {
        const label = 'kept-changes/' + name;
        if (only && !only.test(label)) return;
        checks++;
        await run().then((detail) => note(true, label, detail ?? ''), error => note(false, label, String(error?.message ?? error)));
    };
    for (const [index, { name, run }] of CASES.entries()) {
        await check(name, () => withLane(binary, scratch, path.join(scratch, `kept-changes-${index}.db`), run));
    }
    await check('a Save on a full disk', () => fullDiskCase(binary, scratch));
    await check('random runs against a twin that loses nothing', async () => {
        const sum = {};
        let seed = 0;
        await Promise.all([1, 2, 3, 4].map(async () => {
            while (seed < 24) {
                for (const [name, count] of Object.entries(await runKeptRandomCase({ binary, scratch, seed: ++seed }))) sum[name] = (sum[name] ?? 0) + count;
            }
        }));
        if (sum.losses < 50 || sum.restored < 100) throw new Error('too little was lost: ' + JSON.stringify(sum));
        return JSON.stringify(sum);
    });
    return checks;
}
