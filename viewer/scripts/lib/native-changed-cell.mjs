/**
 * An edit of a cell another program changed while its page was on screen,
 * through the real desktop-host.js over the built sidecar bundle in the real
 * binary: refused where the row it names no longer holds the value the page
 * showed (worker.js cellChangeCheck), and never because another program
 * committed something else. WebAssembly edits its own copy of the file, so
 * only this engine has the check.
 */
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createDesktopHost } from '../../core/ui/modules/desktop-host.js';
import { makeLaneBridge, scratchWorker } from './native-large-value-lane.mjs';

const EDIT_LIMIT = 1048576;
const REFUSED = /^Another program changed this row after it was read: "(phone|v)" no longer holds the value shown\. Nothing was changed\./;
const PEOPLE = "INSERT INTO p(name, phone) VALUES ('alice', '111'), ('bob', '222'), ('carol', '333'), ('dave', '444'), ('erin', '555');";
const PLAIN = 'CREATE TABLE p(name TEXT, phone TEXT);';
const KEYED = 'CREATE TABLE p(id INTEGER PRIMARY KEY, name TEXT, phone TEXT);';
const RENUMBER = "DELETE FROM p WHERE name = 'alice'; VACUUM;";

/** Expressions of every kind of value a cell can show, in a column that keeps them as they are. */
const VALUES = [
    'NULL', "''", "' '", "'text'", "'007'", "'n\u00e9 \u20ac \ud83d\ude00'", "'a' || char(0) || 'b'", "char(65279) || 'mark'", "'line' || char(13, 10) || 'end'",
    '0', '-1', '9007199254740991', '9007199254740993', '9223372036854775807', '-9223372036854775807 - 1',
    '0.0', '-0.0', '1.0', '0.1', '-2.5', '1e20', '1e300', '4.9e-324', '9e999', '-9e999',
    "CAST(x'ff41' AS TEXT)", "x'00ff'", "x''", "printf('%.*c', 20000, 'x')", '\'{"a":[1,2]}\''
];

const phones = (other) => other.prepare("SELECT group_concat(name || ':' || phone, ' ') AS all_phones FROM p").get().all_phones;

/** Each: the tables, and what the page's user and the other program do. */
const CASES = [
    ...[
        ['a table without a key whose rows VACUUM renumbered', PLAIN, RENUMBER, 'carol', true],
        ['a row whose id was given to a new one', KEYED, "DELETE FROM p WHERE name = 'erin'; INSERT INTO p(name, phone) VALUES ('zoe', '777');", 'erin', true],
        ['a cell the other program changed', KEYED, "UPDATE p SET phone = '334' WHERE name = 'carol';", 'carol', true],
        ['a row whose id VACUUM keeps', KEYED, RENUMBER, 'carol', false],
        ['a row of a WITHOUT ROWID table', 'CREATE TABLE p(name TEXT PRIMARY KEY, phone TEXT) WITHOUT ROWID;', RENUMBER, 'carol', false],
        ['another cell of the row', KEYED, "UPDATE p SET name = 'caroline' WHERE name = 'carol';", 'carol', false]
    ].map(([what, ddl, change, who, refused]) => ({
        name: (refused ? 'refused: ' : 'made: ') + what,
        ddl: ddl + PEOPLE,
        async run({ page, edit, save, other }) {
            const [id, , phone] = (await page('p', ['rowid', 'name', 'phone'])).find(row => row[1] === who);
            other.exec(change);
            const before = phones(other);
            const outcome = await edit('p', id, 'phone', '999', phone);
            if (!refused) {
                await save();
                if (outcome !== 'ok' || phones(other) !== before.replace(':' + phone, ':999')) throw new Error(outcome + ': ' + phones(other));
                return;
            }
            if (!REFUSED.test(outcome)) throw new Error('not refused: ' + outcome);
            if (await edit('p', id, 'phone', '999', phone) === 'ok') throw new Error('refused once, then made');
            // Nothing is held against the other program, and the page read again shows its commits.
            other.exec("INSERT INTO p(name, phone) VALUES ('frank', '666')");
            const rows = await page('p', ['rowid', 'name', 'phone']);
            if (rows.at(-1)[1] !== 'frank') throw new Error('the page read again is an old one: ' + JSON.stringify(rows));
            const target = rows.find(row => row[1] === 'dave');
            const again = await edit('p', target[0], 'phone', '999', target[2]);
            await save();
            if (again !== 'ok' || phones(other) !== before.replace('dave:444', 'dave:999') + ' frank:666') throw new Error(again + ': ' + phones(other));
        }
    })),
    {
        name: 'refused: a later edit of a page read before the other program renumbered its rows',
        ddl: PLAIN + PEOPLE,
        async run({ page, edit, save, other }) {
            const rows = await page('p', ['rowid', 'name', 'phone']);
            other.exec("DELETE FROM p WHERE name = 'bob'; VACUUM;");
            // The first row did not move, so its edit holds the file from here on.
            const outcomes = [await edit('p', rows[0][0], 'phone', '1', '111'), await edit('p', rows[2][0], 'phone', '999', '333')];
            if (outcomes[0] !== 'ok' || !REFUSED.test(outcomes[1])) throw new Error(JSON.stringify(outcomes));
            // The page read again names the row as it is now, and the first edit is still there.
            const carol = (await page('p', ['rowid', 'name', 'phone'])).find(row => row[1] === 'carol');
            const again = await edit('p', carol[0], 'phone', '999', carol[2]);
            await save();
            if (again !== 'ok' || phones(other) !== 'alice:1 carol:999 dave:444 erin:555') throw new Error(again + ': ' + phones(other));
        }
    },
    {
        name: 'made: a second edit of the row, once the first holds the file',
        ddl: KEYED + PEOPLE,
        async run({ page, edit, save, other }) {
            const [id] = (await page('p', ['rowid', 'name', 'phone'])).find(row => row[1] === 'carol');
            other.exec("INSERT INTO p(name, phone) VALUES ('frank', '666')");
            for (const [value, shown] of [['1', '333'], ['2', '1']]) {
                const outcome = await edit('p', id, 'phone', value, shown);
                if (outcome !== 'ok') throw new Error(outcome);
            }
            await save();
            if (!phones(other).includes('carol:2')) throw new Error(phones(other));
        }
    },
    {
        name: 'a refused edit keeps the undo of a saved one',
        ddl: KEYED + PEOPLE,
        async run({ host, page, edit, save, other }) {
            const rows = await page('p', ['rowid', 'name', 'phone']);
            if (await edit('p', rows[1][0], 'phone', '1', '222') !== 'ok') throw new Error('the first edit');
            await save();
            other.exec("UPDATE p SET phone = '334' WHERE name = 'carol'");
            const outcome = await edit('p', rows[2][0], 'phone', '999', '333');
            if (!REFUSED.test(outcome)) throw new Error('not refused: ' + outcome);
            const undone = await host.invoke('triggerUndo', []);
            if (undone?.performed !== true) throw new Error('not undone: ' + JSON.stringify(undone));
            await save();
            if (!phones(other).includes('bob:222 carol:334')) throw new Error(phones(other));
        }
    },
    {
        name: 'a refused edit keeps what the console made',
        ddl: KEYED + PEOPLE,
        async run({ host, page, edit, save, other }) {
            const rows = await page('p', ['rowid', 'name', 'phone']);
            other.exec("UPDATE p SET phone = '334' WHERE name = 'carol'");
            const console = async (sql) => {
                const answer = await host.invoke('runConsole', [sql, { maxRows: 10 }]);
                if (answer.error) throw new Error(sql + ': ' + JSON.stringify(answer.error));
                return JSON.stringify(answer);
            };
            await console('CREATE TEMP TABLE noted(kept)');
            const outcome = await edit('p', rows[2][0], 'phone', '999', '333');
            if (!REFUSED.test(outcome)) throw new Error('not refused: ' + outcome);
            const noted = await console('SELECT * FROM noted');
            if (!noted.includes('kept')) throw new Error(outcome + ': ' + noted);
            await save();
        }
    },
    ...['UTF-8', 'UTF-16le'].map(encoding => ({
        name: 'made: every kind of value, the other program committing before each edit, ' + encoding,
        encoding,
        ddl: 'CREATE TABLE z(id INTEGER PRIMARY KEY, v, t TEXT, i INTEGER, r REAL, n NUMERIC); CREATE TABLE o(a);' +
            VALUES.map(value => `INSERT INTO z(v, t, i, r, n) VALUES (${value}, ${value}, ${value}, ${value}, ${value});`).join(''),
        async run({ fetch, edit, save, other }) {
            const columns = ['v', 't', 'i', 'r', 'n'];
            const { rows, oversizedCells = {} } = await fetch('z', ['rowid', ...columns]);
            if (rows.length !== VALUES.length) throw new Error('read ' + rows.length + ' rows');
            for (const [index, row] of rows.entries()) {
                for (const [at, column] of columns.entries()) {
                    other.exec('INSERT INTO o VALUES (1)');
                    // The page opens no editor on a value it holds the start of.
                    const shown = oversizedCells[index]?.[at + 1] ? undefined : row[at + 1];
                    const outcome = await edit('z', row[0], column, 'edited', shown);
                    if (outcome !== 'ok') throw new Error(VALUES[index] + ' in ' + column + ': ' + outcome);
                    await save();
                }
            }
            const { n } = other.prepare("SELECT count(*) AS n FROM z WHERE 'edited' = v AND 'edited' = t AND 'edited' = i AND 'edited' = r AND 'edited' = n").get();
            if (n !== VALUES.length) throw new Error(n + ' rows edited');
        }
    })),
    {
        name: 'made: a cell shown as it was typed, not yet as it is stored',
        ddl: 'CREATE TABLE z(id INTEGER PRIMARY KEY, t TEXT, i INTEGER, r REAL); INSERT INTO z VALUES (1, NULL, NULL, NULL); CREATE TABLE o(a);',
        async run({ page, edit, save, other }) {
            await page('z', ['rowid', 't', 'i', 'r']);
            for (const [column, typed] of [['t', 12], ['t', 1.5], ['i', '007'], ['i', '1e3'], ['r', '2'], ['r', 7]]) {
                let outcome = await edit('z', 1, column, typed, undefined);
                await save();
                other.exec('INSERT INTO o VALUES (1)');
                if (outcome === 'ok') outcome = await edit('z', 1, column, null, typed);
                if (outcome !== 'ok') throw new Error(typed + ' in ' + column + ': ' + outcome);
                await save();
            }
        }
    }
];

/** Answers the number of checks. */
export async function runChangedCellCases({ binary, scratch, note, only }) {
    let checks = 0;
    for (const journal of ['WAL', 'DELETE']) {
        for (const [index, { name, ddl, encoding = 'UTF-8', run }] of CASES.entries()) {
            const label = `changed-cell/${name}, ${journal}`;
            if (only && !only.test(label)) continue;
            checks++;
            const dbPath = path.join(scratch, `changed-cell-${journal}-${index}.db`);
            const other = new DatabaseSync(dbPath);
            const { bridge, sidecars } = makeLaneBridge(binary, { maxUndoMemory: 52428800 });
            const host = createDesktopHost({ bridge, createWorker: scratchWorker });
            try {
                other.exec(`PRAGMA encoding = '${encoding}'; PRAGMA journal_mode = ${journal}; ${ddl}`);
                await host.start();
                host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
                await host.openFromShellPath(dbPath);
                const opened = await host.invoke('initialize', []);
                if (opened?.engine !== 'native') throw new Error('not opened natively');
                const fetch = (table, columns) => host.invoke('fetchTableData', [table, { columns, limit: 100, offset: 0 }]);
                await run({
                    host,
                    other,
                    fetch,
                    page: async (table, columns) => (await fetch(table, columns)).rows,
                    edit: (table, rowId, column, value, shown) => host.invoke('updateCell', [table, rowId, column, value, shown, EDIT_LIMIT])
                        .then(() => 'ok', error => String(error?.message ?? error)),
                    save: () => host.saveToDisk()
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
