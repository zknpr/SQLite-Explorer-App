/**
 * What a refused change leaves behind, through the real desktop-host.js over the
 * built sidecar bundle in the real binary: no open transaction when nothing is
 * unsaved (worker.js endEmptyTransaction), so other programs can write and the
 * page reads what they wrote, and everything that is unsaved, or that the undo
 * history names, when something is. WebAssembly has no session transaction.
 */
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createDesktopHost } from '../../core/ui/modules/desktop-host.js';
import { makeLaneBridge, scratchWorker } from './native-large-value-lane.mjs';
import { encodePrimaryKeyRecordId } from '../../src/core/row-identity.ts';

const EDIT_LIMIT = 1048576;
const TABLES = 'CREATE TABLE t(id INTEGER PRIMARY KEY, code TEXT UNIQUE, n INTEGER CHECK (n < 100));' +
    "INSERT INTO t VALUES (1, 'a', 1), (2, 'b', 2), (3, 'c', 3);" +
    'CREATE TABLE k(name TEXT PRIMARY KEY, v CHECK (v < 100)) WITHOUT ROWID;' +
    "INSERT INTO k VALUES ('x', 1), ('y', 2);" +
    'CREATE TABLE child(id INTEGER PRIMARY KEY, t_id INTEGER REFERENCES t(id)); INSERT INTO child VALUES (1, 1);' +
    'CREATE VIEW w AS SELECT code FROM t;';

const same = (actual, expected, what) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${what}: ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
};

/** The refused changes, each alone in a session that holds nothing. */
const REFUSED = [
    ['a cell edit', ({ edit }) => edit(1, 'code', 'b'), /UNIQUE/],
    ['an edit by key', ({ call }) => call('updateCellBatch', 'k', [{ rowId: encodePrimaryKeyRecordId([{ identifier: 'name', declaredType: 'TEXT', position: 1 }], ['x']), column: 'v', value: 900 }], 'Edit', EDIT_LIMIT), /CHECK/],
    ['a batch edit', ({ call }) => call('updateCellBatch', 't', [{ rowId: 1, column: 'n', value: 5 }, { rowId: 2, column: 'n', value: 500 }], 'Edit 2 cells', EDIT_LIMIT), /CHECK/],
    ['an added row', ({ call }) => call('insertRow', 't', { code: 'a' }, EDIT_LIMIT), /UNIQUE/],
    ['an import', ({ call }) => call('importRows', 't', [{ code: 'new' }, { code: 'a' }]), /UNIQUE/],
    ['a new column', ({ call }) => call('addColumn', 't', 'code', 'TEXT', null), /duplicate column name/],
    ['a new table', ({ call }) => call('createTable', 't', [{ name: 'a', type: 'TEXT' }]), /already exists/],
    ['a new view', ({ call }) => call('createView', 'w', 'SELECT 1 AS one'), /already exists/]
];

const CASES = [
    ...REFUSED.map(([what, change, reason]) => ({
        name: `${what} leaves the file to other programs`,
        async run(lane) {
            const outcome = await change(lane);
            if (outcome === 'ok' || !reason.test(outcome)) throw new Error('not refused as expected: ' + outcome);
            await lane.leftNothing();
        }
    })),
    {
        name: 'a change refused for another program\'s lock can be made once that program is done',
        async run({ edit, other, codes, save }) {
            other.exec("BEGIN IMMEDIATE; UPDATE t SET code = 'theirs' WHERE id = 3");
            const refused = await edit(1, 'code', 'mine');
            if (!/database is locked/.test(refused)) throw new Error('not refused: ' + refused);
            other.exec('COMMIT');
            same(await edit(1, 'code', 'mine'), 'ok', 'the same edit again');
            await save();
            same(codes(), 'mine b theirs', 'the file');
        }
    },
    {
        name: 'the unsaved changes before it are kept and saved',
        async run({ host, edit, other, codes, save }) {
            same(await edit(1, 'code', 'mine'), 'ok', 'the first edit');
            if (!/UNIQUE/.test(await edit(2, 'code', 'c'))) throw new Error('not refused');
            same([host.hasUnsavedChanges(), codes()], [true, 'a b c'], 'before the Save');
            await save();
            same([host.hasUnsavedChanges(), codes()], [false, 'mine b c'], 'after the Save');
            other.exec("INSERT INTO t(code) VALUES ('later')");
        }
    },
    {
        name: 'an undone change can be made again after it',
        async run({ host, edit, codes, save }) {
            same(await edit(1, 'code', 'mine'), 'ok', 'the edit');
            same((await host.invoke('triggerUndo', [])).performed, true, 'the undo');
            if (!/UNIQUE/.test(await edit(2, 'code', 'c'))) throw new Error('not refused');
            same((await host.invoke('triggerRedo', [])).performed, true, 'the redo');
            await save();
            same(codes(), 'mine b c', 'the file');
        }
    },
    {
        name: 'a saved change can be undone after it',
        async run({ host, edit, codes, save }) {
            same(await edit(1, 'code', 'mine'), 'ok', 'the edit');
            await save();
            if (!/UNIQUE/.test(await edit(2, 'code', 'c'))) throw new Error('not refused');
            same((await host.invoke('triggerUndo', [])).performed, true, 'the undo');
            await save();
            same(codes(), 'a b c', 'the file');
        }
    },
    {
        name: 'a refused undo leaves the file to other programs, and is still there to undo',
        async run({ host, edit, other, codes, save, leftNothing }) {
            same(await edit(1, 'code', 'mine'), 'ok', 'the edit');
            await save();
            other.exec("UPDATE t SET code = 'theirs' WHERE id = 1");
            const undone = await host.invoke('triggerUndo', []).then(() => 'ok', error => String(error?.message ?? error));
            if (undone === 'ok') throw new Error('undid another program\'s value');
            await leftNothing();
            other.exec("UPDATE t SET code = 'mine' WHERE id = 1");
            same((await host.invoke('triggerUndo', [])).performed, true, 'the undo again');
            await save();
            if (!codes().startsWith('a b c')) throw new Error(codes());
        }
    },
    {
        name: 'a console transaction stays open, with what it holds',
        async run({ host, edit, codes, save }) {
            const run = async (sql) => {
                const answer = await host.invoke('runConsole', [sql, { maxRows: 10 }]);
                if (answer.error) throw new Error(sql + ': ' + JSON.stringify(answer.error));
                return JSON.stringify(answer.results);
            };
            await run("UPDATE t SET code = 'console' WHERE id = 3; CREATE TEMP TABLE noted(kept)");
            if (!/UNIQUE/.test(await edit(1, 'code', 'b'))) throw new Error('not refused');
            if (!(await run('SELECT * FROM noted')).includes('kept')) throw new Error('the TEMP table is gone');
            same(codes(), 'a b c', 'before the Save');
            await save();
            same(codes(), 'a b console', 'after the Save');
        }
    }
];

/** Answers the number of checks. */
export async function runRefusedChangeCases({ binary, scratch, note, only }) {
    let checks = 0;
    for (const journal of ['WAL', 'DELETE']) {
        for (const [index, { name, run }] of CASES.entries()) {
            const label = `refused-change/${name}, ${journal}`;
            if (only && !only.test(label)) continue;
            checks++;
            const dbPath = path.join(scratch, `refused-change-${journal}-${index}.db`);
            const other = new DatabaseSync(dbPath, { timeout: 0 });
            const { bridge, sidecars } = makeLaneBridge(binary, { maxUndoMemory: 52428800 });
            const host = createDesktopHost({ bridge, createWorker: scratchWorker });
            try {
                other.exec(`PRAGMA journal_mode = ${journal}; ${TABLES}`);
                await host.start();
                host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
                await host.openFromShellPath(dbPath);
                if ((await host.invoke('initialize', []))?.engine !== 'native') throw new Error('not opened natively');
                const page = async () => (await host.invoke('fetchTableData', ['t', { columns: ['rowid', 'code'], limit: 100, offset: 0 }]))
                    .rows.map(row => row[1]).join(' ');
                await page();
                const call = (method, ...args) => host.invoke(method, args).then(() => 'ok', error => String(error?.message ?? error));
                const codes = () => other.prepare("SELECT group_concat(code, ' ') AS codes FROM (SELECT code FROM t ORDER BY id)").get().codes;
                await run({
                    host, other, call, codes,
                    edit: (id, column, value) => call('updateCell', 't', id, column, value, undefined, EDIT_LIMIT),
                    save: () => host.saveToDisk(),
                    /** The page reads after the refusal; the other program writes at its first try, and the page reads that. */
                    async leftNothing() {
                        await page();
                        other.exec("INSERT INTO t(code) VALUES ('later')");
                        same(await page(), codes(), 'the page after the other program wrote');
                        same(host.hasUnsavedChanges(), false, 'unsaved');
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
    }
    return checks;
}
