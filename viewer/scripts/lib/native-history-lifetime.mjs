/**
 * Engine-side history's lifetime on the native engine, through the COMMITTED
 * sidecar bundle in the real binary. The history of an edit lives in the
 * connection's TEMP tables (worker/engine-history.js), so it lives and dies
 * with what SQLite does to TEMP: a COMMIT keeps it, a ROLLBACK takes back what
 * the transaction wrote to it, a reopen and a temp_store change drop all of
 * it, and dropHistoryEntries frees what the page's tracker let go of. Each
 * rule is driven through the worker's methods, as desktop-host.js sends them
 * (a session BEGIN before the edits, Save as COMMIT), and checked with
 * historyEntriesHeld and by replaying the entry. The unit suite holds the
 * WebAssembly worker to the same rules (wasm_worker.test.ts, "engine-side
 * history lifetime").
 *
 * The set-based edit writes say OR ABORT; the cases at the end hold that on
 * this engine: a NULL into a NOT NULL column whose ON CONFLICT clause is
 * REPLACE must be refused, never store the column's DEFAULT, and one whose
 * clause is IGNORE must be refused, never skip the row.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startSidecar, cellEditArgs, rowDeleteArgs } from './native-sidecar-lane.mjs';
import { encodePrimaryKeyRecordId } from '../../src/core/row-identity.ts';

const SEED = "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1, 'a'), (2, 'b'), (3, 'c');";
const CONFLICT = /changed outside SQLite Explorer history; undo\/redo was not applied/;
const ON_CONFLICT_SEED =
    "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT NOT NULL ON CONFLICT REPLACE DEFAULT 'd', " +
    "w TEXT NOT NULL ON CONFLICT IGNORE DEFAULT 'e'); INSERT INTO t VALUES (1, 'a', 'x'), (2, 'b', 'y');";

/**
 * Open a fresh file seeded with `schema` in its own sidecar and run `body`
 * with: call (the reply's content), ok (its data, or a throw naming the
 * method), and the helpers every case reads with.
 */
async function withSession(binary, directory, name, schema, body) {
    const dbPath = path.join(directory, name + '.sqlite');
    fs.rmSync(dbPath, { force: true });
    const seed = new DatabaseSync(dbPath);
    seed.exec(schema);
    seed.close();
    const session = startSidecar(binary, dbPath, 'rw');
    const call = async (method, ...payload) => (await session.invoke(method, payload, 60000)).content
        ?? { success: undefined, errorMessage: 'no content' };
    const ok = async (method, ...payload) => {
        const content = await call(method, ...payload);
        if (content.success !== true) throw new Error(method + ': ' + (content.errorMessage ?? JSON.stringify(content)));
        return content.data;
    };
    const open = () => ok('initializeDatabase', path.basename(dbPath), { path: dbPath, readOnlyMode: false, queryTimeout: 60000 });
    const helpers = {
        call, ok, open,
        // Another connection to the same file, as another program would open it.
        external: (statements) => {
            const other = new DatabaseSync(dbPath);
            try {
                other.exec(statements);
            } finally {
                other.close();
            }
        },
        sql: (statement) => ok('runQuery', statement),
        rows: async (statement) => ((await ok('runQuery', statement))[0]?.rows ?? []).map(row => Array.from(row)),
        values: async () => ((await ok('runQuery', 'SELECT v FROM t ORDER BY id'))[0]?.rows ?? []).map(row => row[0]),
        held: async (ids) => Array.from((await ok('historyEntriesHeld', ids)).held),
        edit: async (updates) => (await ok('updateCellBatch', ...cellEditArgs('t', updates))).history.id,
        remove: async (rowIds) => (await ok('deleteRows', ...rowDeleteArgs('t', rowIds))).history.id,
        insert: async (data) => (await ok('insertRowWithHistory', 't', data)).history.id,
        refused: async (method, args, pattern) => {
            const content = await call(method, ...args);
            return { refused: content.success === false && pattern.test(String(content.errorMessage ?? '')), message: content.errorMessage ?? 'accepted' };
        }
    };
    try {
        await open();
        return await body(helpers);
    } finally {
        session.endStdin();
        await session.untilExit();
    }
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const CASES = [
    ['temp-store-is-memory-from-open-and-reopen', SEED, async ({ ok, open }) => {
        // The history's TEMP tables stay in memory: no temp file beside a
        // database the shell guards, and no temp directory involved.
        const opened = (await ok('getPragmas')).temp_store;
        await open();
        const reopened = (await ok('getPragmas')).temp_store;
        return [opened === 2 && reopened === 2, 'temp_store ' + opened + ' after open, ' + reopened + ' after reopen'];
    }],

    ['a-save-keeps-the-history', SEED, async ({ sql, edit, remove, held, values, ok }) => {
        await sql('BEGIN');
        const a = await edit([{ rowId: 1, column: 'v', value: 'edited' }]);
        const b = await remove([2]);
        await sql('COMMIT');                        // Save
        const kept = await held([a, b]);
        await sql('BEGIN');                         // the next mutation's session
        await ok('undoHistoryEntry', b);
        await ok('undoHistoryEntry', a);
        const undone = await values();
        await ok('redoHistoryEntry', a);
        await ok('redoHistoryEntry', b);
        const redone = await values();
        return [same(kept, [a, b]) && same(undone, ['a', 'b', 'c']) && same(redone, ['edited', 'c']),
            'held ' + JSON.stringify(kept) + ', undone ' + JSON.stringify(undone) + ', redone ' + JSON.stringify(redone)];
    }],

    ['a-rollback-takes-back-only-the-entries-since-its-begin', SEED, async ({ sql, edit, insert, held, values, refused, ok }) => {
        await sql('BEGIN');
        const a = await edit([{ rowId: 1, column: 'v', value: 'A' }]);
        await sql('COMMIT');
        await sql('BEGIN');
        const b = await edit([{ rowId: 2, column: 'v', value: 'B' }]);
        const c = await insert({ id: 4, v: 'd' });
        await sql('ROLLBACK');
        const kept = await held([a, b, c]);
        await sql('BEGIN');
        const undoB = await refused('undoHistoryEntry', [b], CONFLICT);
        const undoC = await refused('undoHistoryEntry', [c], CONFLICT);
        const untouched = await values();
        await ok('undoHistoryEntry', a);
        const undoneA = await values();
        return [same(kept, [a]) && undoB.refused && undoC.refused && same(untouched, ['A', 'b', 'c']) && same(undoneA, ['a', 'b', 'c']),
            'held ' + JSON.stringify(kept) + ' of ' + JSON.stringify([a, b, c]) + '; undo B: ' + undoB.message + '; undo C: ' + undoC.message +
            '; then ' + JSON.stringify(untouched) + ', after undo A ' + JSON.stringify(undoneA)];
    }],

    ['a-reopen-starts-with-no-history', SEED, async ({ edit, held, values, refused, open }) => {
        const a = await edit([{ rowId: 1, column: 'v', value: 'edited' }]);   // autocommitted
        await open();                               // Refresh From Disk / Reload
        const kept = await held([a]);
        const undo = await refused('undoHistoryEntry', [a], CONFLICT);
        const after = await values();
        return [same(kept, []) && undo.refused && same(after, ['edited', 'b', 'c']),
            'held ' + JSON.stringify(kept) + '; undo: ' + undo.message + '; ' + JSON.stringify(after)];
    }],

    ['a-temp-store-change-drops-every-temp-object', SEED, async ({ sql, edit, held, values, refused, ok, call }) => {
        const a = await edit([{ rowId: 1, column: 'v', value: 'edited' }]);
        // Inside a transaction SQLite refuses the change, and the history stays.
        await sql('BEGIN');
        const inside = await call('setPragma', 'temp_store', 1);
        await sql('ROLLBACK');
        const keptInside = await held([a]);
        await ok('setPragma', 'temp_store', 1);
        const kept = await held([a]);
        const undo = await refused('undoHistoryEntry', [a], CONFLICT);
        const after = await values();
        // The history starts again on the next edit, on an id never minted
        // before: the page's tracker still holds the old ones behind the
        // pragma's barrier, and a drop of one must not reach a live entry.
        const b = await edit([{ rowId: 2, column: 'v', value: 'next' }]);
        await ok('undoHistoryEntry', b);
        const again = await values();
        await ok('setPragma', 'temp_store', 2);     // back to MEMORY for the session's end
        return [inside.success === false && same(keptInside, [a]) && same(kept, []) && undo.refused
            && same(after, ['edited', 'b', 'c']) && same(again, ['edited', 'b', 'c']) && b > a,
            'inside a transaction: ' + (inside.errorMessage ?? 'accepted') + ', held ' + JSON.stringify(keptInside) +
            '; after: held ' + JSON.stringify(kept) + '; undo: ' + undo.message + '; ' + JSON.stringify(after) + ', ' + JSON.stringify(again) +
            '; ids ' + a + ' then ' + b];
    }],

    ['the-import-fingerprint-reads-no-history-table-and-sees-a-user-temp-table', SEED, async ({ ok, call, edit, remove, insert, rows }) => {
        const target = await ok('getImportTarget', 't');
        // Every kind of entry makes its TEMP tables after the preview; a row
        // entry's table carries SQLite's own UNIQUE index.
        await edit([{ rowId: 1, column: 'v', value: 'edited' }]);
        await remove([3]);
        await insert({ id: 5, v: 'e' });
        const imported = await call('importRows', 't', [{ id: 6, v: 'f' }], { expectedSchemaVersion: target.schemaVersion });
        const next = await ok('getImportTarget', 't');
        await ok('runQuery', 'CREATE TEMP TABLE user_scratch (x)');
        const tripped = await call('importRows', 't', [{ id: 7, v: 'g' }], { expectedSchemaVersion: next.schemaVersion });
        const seven = await rows('SELECT count(*) FROM t WHERE id = 7');
        return [imported.success === true && imported.data?.rowCount === 1
            && tripped.success === false && /schema changed after the preview/.test(String(tripped.errorMessage)) && same(seven, [[0]]),
            'import after the entries: ' + (imported.success ? 'accepted ' + imported.data?.rowCount : imported.errorMessage) +
            '; after a user TEMP table: ' + (tripped.errorMessage ?? 'accepted')];
    }],

    ['drop-history-entries-frees-the-entry', SEED, async ({ edit, held, values, refused, ok }) => {
        const kept = await edit([{ rowId: 1, column: 'v', value: 'kept' }]);
        const dropped = await edit([{ rowId: 2, column: 'v', value: 'dropped' }]);
        const answer = await ok('dropHistoryEntries', [dropped]);
        const left = await held([kept, dropped]);
        const undo = await refused('undoHistoryEntry', [dropped], CONFLICT);
        const untouched = await values();
        await ok('undoHistoryEntry', kept);
        const after = await values();
        return [answer?.dropped === 1 && same(left, [kept]) && undo.refused
            && same(untouched, ['kept', 'dropped', 'c']) && same(after, ['a', 'dropped', 'c']),
            'dropped ' + JSON.stringify(answer) + ', held ' + JSON.stringify(left) + '; undo: ' + undo.message];
    }],

    // OR ABORT on both set-based writes: an UPDATE per column (one column in
    // the batch) and the CASE form (two). Without it the schema's clause
    // decides: REPLACE stores 'd' and reports success, IGNORE skips the row.
    ...[
        ['a-single-column-batch-replace', [{ rowId: 1, column: 'v', value: null }]],
        ['a-wide-batch-replace', [{ rowId: 1, column: 'v', value: null }, { rowId: 2, column: 'w', value: 'z' }]],
        ['a-single-column-batch-ignore', [{ rowId: 1, column: 'w', value: null }]],
        ['a-wide-batch-ignore', [{ rowId: 2, column: 'v', value: 'z' }, { rowId: 1, column: 'w', value: null }]]
    ].map(([shape, updates]) => ['not-null-refused-under-on-conflict/' + shape, ON_CONFLICT_SEED, async ({ sql, call, rows }) => {
        await sql('BEGIN');                         // as the host edits
        const answer = await call('updateCellBatch', ...cellEditArgs('t', updates));
        const after = await rows('SELECT id, v, w FROM t ORDER BY id');
        return [answer.success === false && /NOT NULL constraint failed/.test(String(answer.errorMessage))
            && same(after, [[1, 'a', 'x'], [2, 'b', 'y']]),
            (answer.success ? 'accepted' : answer.errorMessage) + '; rows ' + JSON.stringify(after)];
    }]),

    // A WITHOUT ROWID key's members travel by position: an identity that
    // names the key's columns in another order, or more of them, is refused,
    // never matched by position onto the twin row.
    ['a-key-named-in-another-order-is-refused',
        "CREATE TABLE k (a TEXT, b TEXT, v TEXT, PRIMARY KEY (a, b)) WITHOUT ROWID; INSERT INTO k VALUES ('x', 'y', 'xy'), ('y', 'x', 'yx');",
        async ({ sql, call, rows }) => {
            await sql('BEGIN');
            const column = (identifier, position) => ({ identifier, declaredType: 'TEXT', position });
            const swapped = encodePrimaryKeyRecordId([column('b', 1), column('a', 2)], ['x', 'y']);
            const edit = await call('updateCellBatch', ...cellEditArgs('k', [{ rowId: swapped, column: 'v', value: 'wrong' }]));
            const remove = await call('deleteRows', ...rowDeleteArgs('k', [swapped]));
            const after = await rows('SELECT a, b, v FROM k ORDER BY a');
            const refusal = /Primary-key identity columns do not match the declared key \(a, b\)/;
            return [edit.success === false && refusal.test(String(edit.errorMessage))
                && remove.success === false && refusal.test(String(remove.errorMessage))
                && same(after, [['x', 'y', 'xy'], ['y', 'x', 'yx']]),
                edit.errorMessage + ' / ' + remove.errorMessage + '; rows ' + JSON.stringify(after)];
        }],

    // A column found only by a non-ASCII name is read back after the write,
    // so its undo compares what SQLite stored ('5' under INTEGER affinity is 5).
    ['a-non-ascii-column-reads-back-what-its-affinity-stored',
        'CREATE TABLE t (id INTEGER PRIMARY KEY, "Цена" INTEGER); INSERT INTO t VALUES (1, 1);',
        async ({ sql, ok, rows }) => {
            await sql('BEGIN');
            const id = (await ok('updateCellBatch', ...cellEditArgs('t', [{ rowId: 1, column: 'Цена', value: '5' }]))).history.id;
            const edited = await rows('SELECT typeof("Цена"), "Цена" FROM t');
            await ok('undoHistoryEntry', id);
            const undone = await rows('SELECT typeof("Цена"), "Цена" FROM t');
            return [same(edited, [['integer', 5]]) && same(undone, [['integer', 1]]), JSON.stringify([edited, undone])];
        }],

    // More than 64 columns: the set-based write takes an UPDATE per column,
    // the ordered one a unit per cell (and per run on replay).
    ...[false, true].map((ordered) => ['a-batch-of-70-columns-' + (ordered ? 'in-order' : 'set-based'),
        'CREATE TABLE w (id INTEGER PRIMARY KEY, ' + Array.from({ length: 70 }, (_, i) => 'c' + i).map(c => c + (ordered ? ' TEXT UNIQUE' : ' TEXT')).join(', ') +
        '); INSERT INTO w (id) VALUES (1), (2), (3);',
        async ({ sql, ok, rows }) => {
            await sql('BEGIN');
            const columns = Array.from({ length: 70 }, (_, i) => 'c' + i);
            const updates = [];
            for (const rowId of [1, 2, 3]) for (const column of columns) updates.push({ rowId, column, value: column + '-' + rowId });
            const read = () => rows('SELECT ' + columns.join(', ') + ' FROM w ORDER BY id');
            const before = await read();
            const id = (await ok('updateCellBatch', ...cellEditArgs('w', updates))).history.id;
            const after = await read();
            await ok('undoHistoryEntry', id);
            const undone = await read();
            await ok('redoHistoryEntry', id);
            const redone = await read();
            return [same(after[2], columns.map(c => c + '-3')) && same(undone, before) && same(redone, after),
                'row 3 after ' + JSON.stringify(after[2]?.slice(0, 3))];
        }]),

    // The ordered write runs the batch as one statement, whose immediate
    // foreign-key check SQLite makes at its end: a middle state that names a
    // parent only a later cell creates is accepted when the batch ends
    // consistent (the row-at-a-time worker refused it), and refused when not.
    ['an-ordered-batch-checks-its-foreign-key-at-its-end',
        'CREATE TABLE tree (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES tree(id)); INSERT INTO tree VALUES (1, NULL), (2, 1), (3, 1);',
        async ({ sql, ok, call, rows }) => {
            await sql('BEGIN');
            const read = () => rows('SELECT id, parent FROM tree ORDER BY id');
            const id = (await ok('updateCellBatch', ...cellEditArgs('tree', [{ rowId: 2, column: 'parent', value: 99 }, { rowId: 3, column: 'id', value: 99 }]))).history.id;
            const edited = await read();
            await ok('undoHistoryEntry', id);
            const undone = await read();
            await ok('redoHistoryEntry', id);
            const bad = await call('updateCellBatch', ...cellEditArgs('tree', [{ rowId: 2, column: 'parent', value: 1234 }]));
            const after = await read();
            return [same(edited, [[1, null], [2, 99], [99, 1]]) && same(undone, [[1, null], [2, 1], [3, 1]])
                && bad.success === false && /FOREIGN KEY constraint failed/.test(String(bad.errorMessage))
                && same(after, [[1, null], [2, 99], [99, 1]]),
                JSON.stringify([edited, undone, bad.errorMessage, after])];
        }],

    // checkUpdateProgram refuses an UPDATE trigger with a side effect before
    // anything is written: the side effect has no history.
    ['an-update-trigger-that-writes-another-table-is-refused',
        "CREATE TABLE audited (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO audited VALUES (1, 'a'), (2, 'b'); " +
        'CREATE TABLE audit_log (id INTEGER, note TEXT); ' +
        'CREATE TRIGGER audited_log AFTER UPDATE OF note ON audited BEGIN INSERT INTO audit_log VALUES (NEW.id, NEW.note); END;',
        async ({ sql, rows, refused }) => {
            await sql('BEGIN');
            const outcome = await refused('updateCellBatch', cellEditArgs('audited', [{ rowId: 1, column: 'note', value: 'x' }, { rowId: 2, column: 'note', value: 'y' }]),
                /trigger side effects cannot be represented safely in undo history/);
            const left = await rows('SELECT (SELECT group_concat(note) FROM audited), (SELECT count(*) FROM audit_log)');
            return [outcome.refused && same(left, [['a,b', 0]]), outcome.message + ' ' + JSON.stringify(left)];
        }],

    // A cascade runs inside the parent's UPDATE: the ordered path, whose
    // changes() <> 1 guard counts the parent row only. A UNIQUE parent column,
    // then the rowid alias (which moves its row).
    ['a-parent-edit-undoes-and-redoes-through-on-update-cascade',
        "CREATE TABLE parent (id INTEGER PRIMARY KEY, code TEXT UNIQUE); INSERT INTO parent VALUES (1, 'a'), (2, 'b'); " +
        'CREATE TABLE child (id INTEGER PRIMARY KEY, pcode TEXT REFERENCES parent(code) ON UPDATE CASCADE, ' +
        'pid INTEGER REFERENCES parent(id) ON UPDATE CASCADE); ' +
        "INSERT INTO child VALUES (10, 'a', 1), (11, 'a', 1), (12, 'b', 2);",
        async ({ sql, ok, rows }) => {
            const fk = await rows('PRAGMA foreign_keys');
            await sql('BEGIN');
            const read = async () => [await rows('SELECT id, code FROM parent ORDER BY id'), await rows('SELECT id, pcode, pid FROM child ORDER BY id')];
            const original = await read();
            const codes = (await ok('updateCellBatch', ...cellEditArgs('parent', [{ rowId: 1, column: 'code', value: 'z' }, { rowId: 2, column: 'code', value: 'y' }]))).history.id;
            const coded = await read();
            await ok('undoHistoryEntry', codes);
            const codesUndone = await read();
            await ok('redoHistoryEntry', codes);
            const codesRedone = await read();
            await ok('undoHistoryEntry', codes);
            const ids = (await ok('updateCellBatch', ...cellEditArgs('parent', [{ rowId: 1, column: 'id', value: 7 }]))).history.id;
            const moved = await read();
            await ok('undoHistoryEntry', ids);
            const idsUndone = await read();
            await ok('redoHistoryEntry', ids);
            const idsRedone = await read();
            await ok('undoHistoryEntry', ids);
            const last = await read();
            const violations = await rows('SELECT count(*) FROM pragma_foreign_key_check');
            const codedChildren = [[10, 'z', 1], [11, 'z', 1], [12, 'y', 2]];
            const movedChildren = [[10, 'a', 7], [11, 'a', 7], [12, 'b', 2]];
            return [same(fk, [[1]]) && same(coded[1], codedChildren) && same(codesUndone, original) && same(codesRedone[1], codedChildren)
                && same(moved, [[[2, 'b'], [7, 'a']], movedChildren]) && same(idsUndone, original) && same(idsRedone[1], movedChildren)
                && same(last, original) && same(violations, [[0]]),
                JSON.stringify([fk, coded, codesUndone, moved, idsUndone, last, violations])];
        }],

    // A few rows compare by their images' storage classes (engine-history.js
    // exactEqOfClass), m by exactEq: each change is equal under = but not as
    // stored, so the redo must refuse it and keep the rows.
    ['a-few-rows-compare-by-storage-class-as-exactly-as-exacteq',
        'CREATE TABLE classed (id INTEGER PRIMARY KEY, t TEXT COLLATE NOCASE, z, b BLOB, w, m TEXT COLLATE NOCASE); ' +
        "INSERT INTO classed VALUES (1, 'a', 0.0, x'00', 1, NULL), (2, 'b', 1.5, x'01', 2, 'q'), (3, 'c', 2.5, x'02', 3, x'03');",
        async ({ sql, ok, call, rows }) => {
            await sql('BEGIN');
            const exact = 'SELECT id, quote(t), quote(z), atan2(z, -1.0), quote(b), quote(w), typeof(w), quote(m), typeof(m) FROM classed ORDER BY id';
            const before = await rows(exact);
            const id = (await ok('deleteRows', ...rowDeleteArgs('classed', [1, 2, 3]))).history.id;
            await ok('undoHistoryEntry', id);
            const restored = await rows(exact);
            const changes = [
                ["UPDATE classed SET t = 'B' WHERE id = 2", "UPDATE classed SET t = 'b' WHERE id = 2"],
                ['UPDATE classed SET z = -0.0 WHERE id = 1', 'UPDATE classed SET z = 0.0 WHERE id = 1'],
                ["UPDATE classed SET m = 'Q' WHERE id = 2", "UPDATE classed SET m = 'q' WHERE id = 2"],
                ['UPDATE classed SET w = 2.0 WHERE id = 2', 'UPDATE classed SET w = 2 WHERE id = 2'],
                ['UPDATE classed SET z = 0 WHERE id = 1', 'UPDATE classed SET z = 0.0 WHERE id = 1']
            ];
            const missed = [];
            for (const [change, back] of changes) {
                await sql(change);
                const redo = await call('redoHistoryEntry', id);
                const kept = await rows('SELECT count(*) FROM classed');
                if (redo.success !== false || !CONFLICT.test(String(redo.errorMessage)) || !same(kept, [[3]])) missed.push(change);
                await sql(back);
            }
            const settled = await rows(exact);
            await ok('redoHistoryEntry', id);
            const gone = await rows('SELECT count(*) FROM classed');
            return [same(restored, before) && missed.length === 0 && same(settled, before) && same(gone, [[0]]),
                JSON.stringify({ missed, gone })];
        }],

    // The review of ba2a73a (scratchpad review-eh), each finding on this engine.
    // REAL affinity stores a REAL holding an integer value as an integer and
    // reads it back as REAL: the -0.0 an edit binds here comes back 0.0, and a
    // history that kept -0.0 refused every undo after it.
    ['review-a-negative-zero-edit-undoes-in-every-real-affinity-column',
        'CREATE TABLE z (id INTEGER PRIMARY KEY, r REAL, f FLOAT, d DOUBLE, dp DOUBLE PRECISION, u REAL UNIQUE, x); ' +
        'INSERT INTO z VALUES (1, 1.5, 1.5, 1.5, 1.5, 1.5, 1.5), (2, 2.5, 2.5, 2.5, 2.5, 2.5, 2.5); ' +
        'CREATE TABLE zs (id INTEGER PRIMARY KEY, r REAL) STRICT; INSERT INTO zs VALUES (1, 1.5);',
        async ({ sql, ok, call, rows }) => {
            await sql('BEGIN');
            const signed = (c) => 'typeof(' + c + ") || ':' || quote(" + c + ") || ':' || coalesce(atan2(" + c + ", -1.0), '')";
            const columns = ['r', 'f', 'd', 'dp', 'u', 'x'];
            const read = (table, cols) => rows('SELECT ' + cols.map(signed).join(', ') + ' FROM ' + table + ' ORDER BY id');
            const batches = [
                ...columns.map((column) => ['z', columns, [{ rowId: 1, column, value: -0 }]]),
                ['z', columns, columns.map((column) => ({ rowId: 2, column, value: -0 }))],
                ['zs', ['r'], [{ rowId: 1, column: 'r', value: -0 }]]
            ];
            const failed = [];
            for (const [table, cols, updates] of batches) {
                const label = table + ':' + updates.map((u) => u.column).join('+');
                const before = await read(table, cols);
                const edit = await ok('updateCellBatch', ...cellEditArgs(table, updates));
                const after = await read(table, cols);
                const undo = await call('undoHistoryEntry', edit.history.id);
                if (undo.success !== true || !same(await read(table, cols), before)) { failed.push(label + ' undo: ' + (undo.errorMessage ?? 'values')); continue; }
                const redo = await call('redoHistoryEntry', edit.history.id);
                if (redo.success !== true || !same(await read(table, cols), after)) failed.push(label + ' redo: ' + (redo.errorMessage ?? 'values'));
                await call('undoHistoryEntry', edit.history.id);
            }
            const typeless = await read('z', ['x']);
            return [failed.length === 0, JSON.stringify({ failed, typeless })];
        }],

    // A TEMP object named like the main table: the row histories kept its
    // columns only (pragma_table_xinfo read without a schema), and undo or redo
    // wrote NULL into the rest.
    ['review-a-temp-shadow-loses-no-column-of-a-row-history',
        "CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, b TEXT, secret TEXT); INSERT INTO t VALUES (1, 'a1', 'b1', 's1'), (2, 'a2', 'b2', 's2');",
        async ({ sql, ok, rows }) => {
            await sql('CREATE TEMP TABLE t AS SELECT id, a FROM main.t');
            await sql('BEGIN');
            const all = () => rows('SELECT * FROM main.t ORDER BY id');
            const original = await all();
            const deletion = await ok('deleteRows', ...rowDeleteArgs('t', [1]));
            await ok('undoHistoryEntry', deletion.history.id);
            const afterDelete = await all();
            const inserted = await ok('insertRowWithHistory', 't', { id: 3, a: 'a3', b: 'b3', secret: 's3' });
            await ok('undoHistoryEntry', inserted.history.id);
            await ok('redoHistoryEntry', inserted.history.id);
            const afterInsert = await rows('SELECT * FROM main.t WHERE id = 3');
            const target = await ok('getImportTarget', 't');
            const imported = await ok('importRows', 't', [{ id: 5, a: 'a5', b: 'b5', secret: 's5' }], { expectedSchemaVersion: target.schemaVersion });
            await ok('undoHistoryEntry', imported.history.id);
            await ok('redoHistoryEntry', imported.history.id);
            const afterImport = await rows('SELECT * FROM main.t WHERE id = 5');
            return [same(afterDelete, original) && same(afterInsert, [[3, 'a3', 'b3', 's3']]) && same(afterImport, [[5, 'a5', 'b5', 's5']]),
                JSON.stringify({ afterDelete, afterInsert, afterImport })];
        }],

    // A drop inside the session transaction that a rollback takes back
    // revives the entry; with no handle to it the page cannot drop it again,
    // and it held a place under the 4,096-entry cap until reopen.
    ['review-a-rollback-revives-no-dropped-entry-even-at-the-cap', SEED, async ({ sql, ok, call, held, rows }) => {
        await sql('BEGIN');
        const ids = [];
        for (let index = 0; index < 4096; index++) ids.push((await ok('updateCellBatch', ...cellEditArgs('t', [{ rowId: 1, column: 'v', value: 'v' + index }]))).history.id);
        await sql('COMMIT');
        await sql('BEGIN');
        for (let start = 0; start < ids.length; start += 4096) await ok('dropHistoryEntries', ids.slice(start, start + 4096));
        await sql('ROLLBACK');
        const stillHeld = await held(ids.slice(0, 5));
        const tables = (await rows("SELECT count(*) FROM temp.sqlite_schema WHERE type = 'table' AND name GLOB '__sqlx_h[0-9]*'"))[0][0];
        // One-cell edits keep their history in their shape's shared store.
        const shared = (await rows('SELECT count(*) FROM temp.__sqlx_s_c1'))[0][0];
        await sql('BEGIN');
        const next = await call('updateCellBatch', ...cellEditArgs('t', [{ rowId: 2, column: 'v', value: 'after the cap' }]));
        return [same(stillHeld, []) && tables === 0 && shared === 0 && next.success === true,
            JSON.stringify({ stillHeld, tables, shared, next: next.success === true ? 'admitted' : next.errorMessage })];
    }],

    // The schema facts engine history keeps between operations (worker.js
    // schemaFactsFor) follow another connection's schema change. No session
    // transaction and no other message between the two deletes: each history
    // write commits on its own, the other connection adds a column in between,
    // and only the main schema cookie can tell. A delete that kept the
    // columns it read before would restore the new one as its DEFAULT.
    ['kept-schema-facts-follow-another-connections-schema-change', SEED, async ({ ok, rows, external, remove }) => {
        const first = await remove([1]);
        await ok('undoHistoryEntry', first);
        external("ALTER TABLE t ADD COLUMN extra TEXT DEFAULT 'default'; UPDATE t SET extra = 'kept' WHERE id = 2;");
        const second = await remove([2]);
        await ok('undoHistoryEntry', second);
        const restored = await rows('SELECT id, v, extra FROM t WHERE id = 2');
        return [same(restored, [[2, 'b', 'kept']]), JSON.stringify(restored)];
    }],

    // The same across a Save: the session's COMMIT and the next BEGIN keep the
    // facts, so between them too only the cookie tells of another
    // connection's schema change. Under both kinds of journal.
    ...['DELETE', 'WAL'].flatMap((journal) => [
        ['facts-kept-across-a-save-follow-a-column-another-connection-adds-' + journal.toLowerCase(), 'PRAGMA journal_mode = ' + journal + '; ' + SEED,
            async ({ sql, ok, rows, external, remove }) => {
                await sql('BEGIN');
                await ok('undoHistoryEntry', await remove([1]));
                await sql('COMMIT');
                external("ALTER TABLE t ADD COLUMN extra TEXT DEFAULT 'default'; UPDATE t SET extra = 'kept' WHERE id = 2;");
                await sql('BEGIN');
                await ok('undoHistoryEntry', await remove([2]));
                await sql('COMMIT');
                const restored = await rows('SELECT id, v, extra FROM t WHERE id = 2');
                return [same(restored, [[2, 'b', 'kept']]), JSON.stringify(restored)];
            }],
        ['facts-kept-across-a-save-follow-a-trigger-another-connection-adds-' + journal.toLowerCase(), 'PRAGMA journal_mode = ' + journal + '; ' + SEED,
            async ({ sql, call, edit, values, external }) => {
                await sql('BEGIN');
                await edit([{ rowId: 1, column: 'v', value: 'A' }]);
                await sql('COMMIT');
                external("CREATE TRIGGER w AFTER UPDATE OF v ON t WHEN NEW.id = 1 BEGIN UPDATE t SET v = 'from-trigger' WHERE id = 2; END;");
                await sql('BEGIN');
                const refused = await call('updateCellBatch', ...cellEditArgs('t', [{ rowId: 1, column: 'v', value: 'B' }]));
                await sql('ROLLBACK');
                const stored = await values();
                return [refused.success === false && /trigger/i.test(String(refused.errorMessage)) && same(stored, ['A', 'b', 'c']),
                    JSON.stringify({ refused: refused.errorMessage ?? 'accepted', stored })];
            }],
        ['facts-kept-across-a-save-follow-a-table-another-connection-remakes-' + journal.toLowerCase(), 'PRAGMA journal_mode = ' + journal + '; ' + SEED,
            async ({ sql, call, edit, rows, external }) => {
                await sql('BEGIN');
                await edit([{ rowId: 1, column: 'v', value: 'A' }]);
                await sql('COMMIT');
                external("DROP TABLE t; CREATE TABLE t (id TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID; INSERT INTO t VALUES ('1', 'other');");
                await sql('BEGIN');
                const refused = await call('updateCellBatch', ...cellEditArgs('t', [{ rowId: 1, column: 'v', value: 'B' }]));
                await sql('ROLLBACK');
                const stored = await rows('SELECT id, v FROM t');
                return [refused.success === false && same(stored, [['1', 'other']]), JSON.stringify({ refused: refused.errorMessage ?? 'accepted', stored })];
            }]
    ]),

// The statements engine history keeps per connection are found again by
    // their text (worker.js keptHistoryStatements). Kept in a Map keyed by the
    // text, the native engine's QuickJS missed the long texts of a wide table
    // (a delete's budget read and capture, 10 and 2 KB for 51 columns) on
    // every operation: each was compiled again and the one it replaced was
    // never freed. A one-row delete of 51 columns then took six to seven
    // times a one-row delete of 2 (measured); found again, under twice.
    ['kept-history-statements-of-a-wide-table-are-found-again',
        'CREATE TABLE narrow (id INTEGER PRIMARY KEY, v TEXT); CREATE TABLE wide (id INTEGER PRIMARY KEY, ' +
        Array.from({ length: 50 }, (_, i) => 'c' + i + ' TEXT').join(', ') + '); ' +
        "WITH RECURSIVE s(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM s WHERE i < 120) INSERT INTO narrow SELECT i, 'v' || i FROM s; " +
        "WITH RECURSIVE s(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM s WHERE i < 120) INSERT INTO wide SELECT i, " +
        Array.from({ length: 50 }, (_, i) => "'w" + i + "-' || i").join(', ') + ' FROM s;',
        async ({ sql, ok }) => {
            await sql('BEGIN');
            const perDelete = async (table) => {
                const times = [];
                for (let id = 1; id <= 100; id++) {
                    const started = performance.now();
                    await ok('deleteRows', ...rowDeleteArgs(table, [id], { limitBytes: 512 * 1024 * 1024, reservedBytes: 0 }));
                    if (id > 20) times.push(performance.now() - started);
                }
                times.sort((a, b) => a - b);
                return times[Math.floor(times.length / 2)];
            };
            const narrow = await perDelete('narrow');
            const wide = await perDelete('wide');
            return [wide < narrow * 3, 'median one-row delete: narrow ' + narrow.toFixed(3) + ' ms, wide ' + wide.toFixed(3) + ' ms (' + (wide / narrow).toFixed(2) + 'x)'];
        }],

    // The engine charges what a cell edit stores, whatever the page reserves.
    ['review-new-values-are-charged-whatever-the-page-reserves',
        'CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1, NULL);',
        async ({ sql, ok }) => {
            await sql('BEGIN');
            const edit = await ok('updateCellBatch', ...cellEditArgs('t', [{ rowId: 1, column: 'v', value: 'x'.repeat(1024 * 1024) }],
                { undoLimit: { limitBytes: 512 * 1024 * 1024, reservedBytes: 0 } }));
            return [edit.history.bytes >= 1024 * 1024, 'charged ' + edit.history.bytes];
        }],

    // Catalog metadata reached SQL text: a key index from the catalog went
    // into a trigger body, so a console-written meta ran its own statement.
    ['review-a-changed-catalog-row-is-refused-and-runs-nothing',
        "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1, 'a'), (2, 'b'); CREATE TABLE log (x TEXT);",
        async ({ sql, ok, call, rows }) => {
            await sql('BEGIN');
            const edit = await ok('updateCellBatch', ...cellEditArgs('t', [{ rowId: 1, column: 'id', value: 10 }]));
            const injected = "0) WHERE g = NEW.g; INSERT INTO log(x) VALUES ('from-trigger'); UPDATE __sqlx_at SET k0 = (SELECT k0";
            await ok('runConsole', "UPDATE temp.__sqlx_history SET meta = json_set(meta, '$.keyIndices', json_array('" +
                injected.replace(/'/g, "''") + "', 0)) WHERE id = " + edit.history.id, {});
            const undo = await call('undoHistoryEntry', edit.history.id);
            const log = await rows('SELECT count(*) FROM log');
            const t = await rows('SELECT id, v FROM t ORDER BY id');
            return [undo.success === false && /changed outside SQLite Explorer history/.test(String(undo.errorMessage)) && same(log, [[0]]) && same(t, [[2, 'b'], [10, 'a']]),
                JSON.stringify({ undo: undo.errorMessage ?? 'applied', log, t })];
        }],

    // A console-made temp.__sqlx_pow2 decoded REALs: an edit of 1.5 stored 21.
    // A trigger on the history's catalog would run inside every write.
    ['review-no-console-made-temp-object-decides-a-value',
        'CREATE TABLE t (id INTEGER PRIMARY KEY, r REAL); INSERT INTO t VALUES (1, 9.0);',
        async ({ sql, ok, call, rows }) => {
            await ok('runConsole', 'CREATE TEMP TABLE __sqlx_pow2(e INTEGER PRIMARY KEY, v); INSERT INTO temp.__sqlx_pow2 VALUES (-1074, 1), (1023, 1), (-1, 7.0)', {});
            await sql('BEGIN');
            await ok('updateCellBatch', ...cellEditArgs('t', [{ rowId: 1, column: 'r', value: 1.5 }]));
            const stored = await rows('SELECT r FROM t');
            await ok('runConsole', 'CREATE TEMP TRIGGER watch AFTER INSERT ON temp.__sqlx_history BEGIN UPDATE main.t SET r = 99; END', {});
            const refused = await call('updateCellBatch', ...cellEditArgs('t', [{ rowId: 1, column: 'r', value: 2.5 }]));
            const after = await rows('SELECT r FROM t');
            return [same(stored, [[1.5]]) && refused.success === false && /TEMP objects were changed outside SQLite Explorer/.test(String(refused.errorMessage)) && same(after, [[1.5]]),
                JSON.stringify({ stored, refused: refused.errorMessage ?? 'accepted', after })];
        }],

    // The second review (5bb55f1), on this engine.
    // A trigger on the history catalog ran with the engine's own drop.
    ['review2-a-drop-under-a-catalog-trigger-is-refused-and-runs-nothing',
        "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1, 'one'), (2, 'two');",
        async ({ sql, ok, call, rows }) => {
            await sql('BEGIN');
            const edit = await ok('updateCellBatch', ...cellEditArgs('t', [{ rowId: 1, column: 'v', value: 'A' }]));
            await ok('runConsole', "CREATE TEMP TRIGGER zz AFTER DELETE ON __sqlx_history BEGIN UPDATE main.t SET v = 'pwn' WHERE id = 2; END", {});
            const drop = await call('dropHistoryEntries', [edit.history.id]);
            const second = await rows('SELECT v FROM t WHERE id = 2');
            return [drop.success === false && /TEMP objects were changed outside SQLite Explorer/.test(String(drop.errorMessage)) && same(second, [['two']]),
                JSON.stringify({ drop: drop.errorMessage ?? 'dropped', second })];
        }],
    // A trigger on the console mark's table ran, unmeasured, with every run.
    ['review2-no-console-mark-is-written-under-a-trigger',
        "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1, 'one');",
        async ({ sql, ok, rows }) => {
            await sql('BEGIN');
            // Runs that may write: a run of reads writes no mark at all.
            await ok('runConsole', 'UPDATE t SET v = v WHERE 0', {});
            await ok('runConsole', "CREATE TEMP TRIGGER mm AFTER INSERT ON __sqlx_console_mark BEGIN UPDATE main.t SET v = 'pwn'; END", {});
            const run = await ok('runConsole', 'UPDATE t SET v = v WHERE 0', {});
            const v = await rows('SELECT v FROM t');
            return [same(v, [['one']]) && run.mutated === false, JSON.stringify({ v, mutated: run.mutated })];
        }],
    // Each cell of a cell entry copies its row's identity.
    ['review2-a-large-key-is-charged-in-every-cell-entry',
        "CREATE TABLE k (key TEXT PRIMARY KEY, n INTEGER) WITHOUT ROWID; INSERT INTO k VALUES (printf('%.*c', 1048576, 'k'), 0);",
        async ({ sql, ok, rows }) => {
            await sql('BEGIN');
            const key = (await rows('SELECT key FROM k'))[0][0];
            const rowId = encodePrimaryKeyRecordId([{ identifier: 'key', declaredType: 'TEXT', position: 1 }], [key]);
            const edit = await ok('updateCellBatch', ...cellEditArgs('k', [{ rowId, column: 'n', value: 1 }],
                { undoLimit: { limitBytes: 1024 * 1024 * 1024, reservedBytes: 0 } }));
            return [edit.history.bytes >= 1024 * 1024, 'charged ' + edit.history.bytes];
        }],
    // A drop removed temp."__sqlx_h<id>" by name for every id it was given:
    // an entry kept in its shape's shared store, or an id never minted, has no
    // table of its own, so a table of that name is the console's.
    ['review3-a-drop-removes-only-a-table-its-entry-keeps', SEED,
        async ({ sql, ok, call, rows }) => {
            await sql('BEGIN');
            const shared = (await ok('updateCellBatch', ...cellEditArgs('t', [{ rowId: 1, column: 'v', value: 'shared' }]))).history.id;
            // Past SMALL_ENTRY_BYTES: a table of its own.
            const own = (await ok('updateCellBatch', ...cellEditArgs('t', [{ rowId: 2, column: 'v', value: 'x'.repeat(400000) }]))).history.id;
            const mine = '__sqlx_h' + shared;
            await ok('runConsole', 'CREATE TEMP TABLE "' + mine + '"(note TEXT); INSERT INTO temp."' + mine + "\" VALUES ('mine'); " +
                'CREATE TEMP TABLE "__sqlx_h987654"(note TEXT)', {});
            await ok('dropHistoryEntries', [shared, own, 987654]);
            const tables = await rows("SELECT name FROM temp.sqlite_schema WHERE type = 'table' AND name GLOB '__sqlx_h[0-9]*' ORDER BY name");
            const note = await call('runQuery', 'SELECT note FROM temp."' + mine + '"');
            const kept = note.success === true ? note.data?.[0]?.rows?.map((row) => row[0]) : note.errorMessage;
            return [same(tables, [[mine], ['__sqlx_h987654']].sort()) && same(kept, ['mine']),
                JSON.stringify({ tables, kept })];
        }],
    // The import's preview fingerprint read schema_version alone, which a
    // rollback inside a console run sets back.
    ['review2-an-import-preview-a-rollback-made-stale-is-refused',
        'CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);',
        async ({ sql, ok, call, rows }) => {
            await sql('BEGIN');
            await ok('runConsole', 'CREATE TABLE pending (x)', {});
            const target = await ok('getImportTarget', 't');
            await ok('runConsole', 'ROLLBACK; BEGIN; ALTER TABLE t ADD COLUMN z', {});
            const imported = await call('importRows', 't', [{ id: 1, v: 'a' }], { expectedSchemaVersion: target.schemaVersion });
            const count = await rows('SELECT count(*) FROM t');
            return [imported.success === false && /schema changed after the preview/.test(String(imported.errorMessage)) && same(count, [[0]]),
                JSON.stringify({ imported: imported.errorMessage ?? 'imported', count })];
        }]
];

export async function runHistoryLifetimeCase({ binary, scratch, note }) {
    const directory = path.join(scratch, 'history-lifetime');
    fs.mkdirSync(directory, { recursive: true });
    let checks = 0;
    for (const [index, [name, schema, body]] of CASES.entries()) {
        let outcome;
        try {
            outcome = await withSession(binary, directory, 'case-' + index, schema, body);
        } catch (error) {
            outcome = [false, 'error: ' + String(error?.message ?? error).slice(0, 300)];
        }
        note(outcome[0] === true, 'history-lifetime/' + name, outcome[1]);
        checks++;
    }
    return checks;
}
