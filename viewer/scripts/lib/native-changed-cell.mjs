/**
 * A change held against the rows its page showed (src/core/shown-rows.ts),
 * through the real desktop-host.js over the built sidecar bundle in the real
 * binary, with another program committing while the page is on screen: asked
 * about where the rows it names no longer hold what the page showed, and never
 * because that program committed something else. WebAssembly edits its own copy
 * of the file, so only this engine has the check.
 */
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createDesktopHost } from '../../core/ui/modules/desktop-host.js';
import { describeRowsChanged } from '../../src/core/rows-changed.ts';
import { shownRowsGuard } from '../../src/core/shown-rows.ts';
import { makeLaneBridge, scratchWorker } from './native-large-value-lane.mjs';

const EDIT_LIMIT = 1048576;
const PEOPLE = "INSERT INTO p VALUES (1, 'alice', '111'), (2, 'bob', '222'), (3, 'carol', '333'), (4, 'dave', '444'), (5, 'erin', '555');";
const PLAIN = 'CREATE TABLE p(name TEXT, phone TEXT);';
const UNKEYED_PEOPLE = PEOPLE.replace(/\(\d, /g, '(');
const KEYED = 'CREATE TABLE p(id INTEGER PRIMARY KEY, name TEXT, phone TEXT);';
const NO_ROWID = 'CREATE TABLE p(id INTEGER PRIMARY KEY, name TEXT, phone TEXT) WITHOUT ROWID;';
const RENUMBER = "DELETE FROM p WHERE name = 'alice'; VACUUM;";
// The last row's id is given out again, to one whose phone is the same.
const REUSE = "DELETE FROM p WHERE name = 'erin'; INSERT INTO p(id, name, phone) VALUES (5, 'zoe', '555');";
const DEVICES = 'CREATE TABLE p(id INTEGER PRIMARY KEY, name TEXT, phone TEXT, a, b, c, last_seen INTEGER);'
    + "INSERT INTO p(name, phone, a, b, c, last_seen) VALUES ('alice', '111', 1, 2, 3, 100), ('bob', '222', 4, 5, 6, 100), ('carol', '333', 7, 8, NULL, 100);";
const OTHER_TABLE = ' CREATE TABLE o(a);';
const COMMIT_ELSEWHERE = 'INSERT INTO o VALUES (1)';

/** Expressions of every kind of value a cell can show, in a column that keeps them as they are. */
const VALUES = [
    'NULL', "''", "' '", "'text'", "'007'", "'n\u00e9 \u20ac \ud83d\ude00'", "'a' || char(0) || 'b'", "char(65279) || 'mark'", "'line' || char(13, 10) || 'end'",
    '0', '-1', '9007199254740991', '9007199254740993', '9223372036854775807', '-9223372036854775807 - 1',
    '0.0', '-0.0', '1.0', '0.1', '-2.5', '1e20', '1e300', '4.9e-324', '9e999', '-9e999',
    "CAST(x'ff41' AS TEXT)", "'a' || char(65533)", "x'00ff'", "x''", "printf('%.*c', 20000, 'x')", '\'{"a":[1,2]}\''
];
const EVERY_KIND = 'CREATE TABLE z(id INTEGER PRIMARY KEY, v, t TEXT, i INTEGER, r REAL, n NUMERIC, g AS (v), s AS (i) STORED);' + OTHER_TABLE
    + VALUES.map(value => `INSERT INTO z(v, t, i, r, n) VALUES (${value}, ${value}, ${value}, ${value}, ${value});`).join('');

const people = (other) => other.prepare("SELECT group_concat(name || ':' || phone, ' ') AS people FROM p").get().people;
const expect = (condition, what) => { if (!condition) throw new Error(typeof what === 'string' ? what : JSON.stringify(what)); };
const expectMade = (outcome) => expect(outcome.made, 'not made: ' + outcome.message);
/** What the question says of a refused change, or the refusal's message where nothing is asked. */
const told = (outcome) => (outcome.code === 'ERR_ROWS_CHANGED'
    ? describeRowsChanged(outcome).map(part => (typeof part === 'string' ? part : part.name)).join('')
    : outcome.message);
const expectAsked = (outcome, pattern = /./) => {
    expect(!outcome.made, 'made without a question');
    expect(outcome.code === 'ERR_ROWS_CHANGED' && pattern.test(told(outcome)), 'not asked: ' + told(outcome));
};
const expectHistoryRefused = (outcome) => expect(!outcome.made && /(Cell|Row) changed outside SQLite Explorer history/.test(outcome.message), 'not refused: ' + (outcome.message ?? 'made'));
const at = (page, name) => page.rows.findIndex(row => row.includes(name));

/** Each: the tables, and what the page's user and the other program do. */
const CASES = [
    // The rows a change names are not the ones shown, or not as shown.
    ...[
        ['a row whose id was given to a new one', KEYED, REUSE, 'erin'],
        ['a row whose key was given to a new one, WITHOUT ROWID', NO_ROWID, REUSE, 'erin'],
        ['a row VACUUM renumbered', PLAIN, RENUMBER, 'carol']
    ].flatMap(([what, ddl, commit, who]) => [
        ['delete', ({ del }, page) => (options) => del(page, [at(page, who)], options)],
        ['batch edit', ({ batch }, page) => (options) => batch(page, [[0, 'phone', '1'], [at(page, who), 'phone', '9']], options)],
        ['edit of one cell', ({ edit }, page) => (options) => edit(page, at(page, who), 'phone', '9', options)],
        ['JSON merge', ({ batch }, page) => (options) => batch(page, [[0, 'phone', '{"a":1}', 'json_patch'], [at(page, who), 'phone', '{"a":1}', 'json_patch']], options)]
    ].map(([action, prepare]) => ({
        name: `asked: ${action} of ${what}`,
        ddl: ddl + (ddl === PLAIN ? UNKEYED_PEOPLE : PEOPLE),
        async run(lane) {
            const { read, save, other } = lane;
            const change = prepare(lane, await read('p'));
            other.exec(commit);
            const before = people(other);
            const asked = await change();
            expectAsked(asked);
            // Nothing was changed, nothing is held against the other program, and the page read again shows its commits.
            other.exec(ddl === PLAIN ? "INSERT INTO p VALUES ('frank', '666')" : "INSERT INTO p VALUES (6, 'frank', '666')");
            expect(at(await read('p'), 'frank') >= 0, 'the page read again is an old one');
            await save();
            expect(people(other) === before + ' frank:666', people(other));
            expectMade(await change({ anyway: asked.question }));
            await save();
            expect(people(other) !== before + ' frank:666', 'nothing was changed after all');
        }
    }))),
    {
        name: 'asked: a delete of a row another program changed, with what is different',
        ddl: KEYED + PEOPLE,
        async run({ read, del, other }) {
            const page = await read('p');
            other.exec("UPDATE p SET phone = '334' WHERE name = 'carol'");
            const asked = await del(page, [0, 2, 3]);
            expectAsked(asked, /^1 of 3 rows has changed since it was shown\. Column "phone" showed "333" and is now "334"\.$/);
            expect(asked.rows === 3 && asked.changed === 1 && asked.column === 'phone' && asked.shown === '"333"' && asked.now === '"334"', asked);
        }
    },
    {
        name: 'one column that changes is asked about by a delete and by its own edit, not by an edit beside it',
        ddl: DEVICES,
        async run({ read, del, batch, edit, save, other }) {
            const page = await read('p');
            other.exec('UPDATE p SET last_seen = last_seen + 1');
            expectAsked(await del(page, [1]), /Column "last_seen" showed 100 and is now 101/);
            expectAsked(await edit(page, 1, 'last_seen', 5), /Column "last_seen"/);
            expectAsked(await batch(page, [[0, 'phone', '1'], [1, 'last_seen', 5]]), /^1 of 2 rows/);
            expectMade(await edit(page, 0, 'phone', '1'));
            expectMade(await batch(page, [[1, 'phone', '2'], [2, 'phone', '3']]));
            await save();
            expect(people(other) === 'alice:1 bob:2 carol:3', people(other));
        }
    },
    {
        name: 'an edit is asked about where more than half of the other columns that hold something changed',
        ddl: DEVICES,
        async run({ read, edit, other }) {
            const page = await read('p');
            // Bob: 3 of name, a, b, c, last_seen. Carol: 2 of the 4 that are not NULL both times.
            other.exec("UPDATE p SET a = 0, b = 0, last_seen = 0 WHERE name = 'bob'; UPDATE p SET a = 0, b = 0 WHERE name = 'carol'");
            expectAsked(await edit(page, 1, 'phone', '9'));
            expectMade(await edit(page, 2, 'phone', '9'));
        }
    },
    {
        name: 'rows of two pages are each held to the page they were shown on',
        ddl: KEYED + PEOPLE + OTHER_TABLE,
        async run({ host, read, guardOf, save, other }) {
            const first = await read('p', { limit: 2 });
            other.exec(COMMIT_ELSEWHERE);
            const second = await read('p', { limit: 2, offset: 2 });
            const picks = [[first, 1], [second, 0]];
            const del = (anyway) => host.invoke('deleteRows', ['p', picks.map(([page, index]) => page.rows[index][0]), guardOf(picks, { anyway })]).then(() => ({ made: true }), error => error);
            other.exec("UPDATE p SET name = 'bobby' WHERE name = 'bob'");
            await read('p', { limit: 2, offset: 2 });
            expectAsked(await del(), /^1 of 2 rows.*Column "name" showed "bob" and is now "bobby"/);
            other.exec("UPDATE p SET name = 'bob' WHERE name = 'bobby'");
            expectMade(await del());
            await save();
            expect(people(other) === 'alice:111 dave:444 erin:555', people(other));
        }
    },
    {
        name: 'asked: a row the page has no values of, though nobody committed',
        ddl: KEYED + PEOPLE,
        async run({ host, read, guardOf }) {
            const page = await read('p');
            const guard = guardOf([[page, 0], [page, 1]], { unknown: [1] });
            const asked = await host.invoke('deleteRows', ['p', [page.rows[0][0], page.rows[1][0]], guard]).then(() => ({ made: true }), error => error);
            expectAsked(asked, /^1 of 2 rows cannot be compared/);
        }
    },
    {
        name: 'a commit between the question and its answer is asked about only where it changes more',
        ddl: DEVICES,
        async run({ read, del, save, other }) {
            const page = await read('p');
            other.exec("UPDATE p SET last_seen = 101 WHERE name = 'alice'");
            const first = await del(page, [0, 1]);
            expectAsked(first, /^1 of 2 rows/);
            // The same column of the same row again: what the user agreed to go over.
            other.exec("UPDATE p SET last_seen = 102 WHERE name = 'alice'; UPDATE p SET name = 'bobby' WHERE name = 'bob'");
            const second = await del(page, [0, 1], { anyway: first.question });
            expectAsked(second, /^2 of 2 rows.*olumn "name" showed "bob"/);
            other.exec("UPDATE p SET last_seen = 103 WHERE name = 'alice'");
            expectMade(await del(page, [0, 1], { anyway: second.question }));
            await save();
            expect(people(other) === 'carol:333', people(other));
        }
    },
    {
        name: 'a row that is gone is refused as before, also beside a changed one',
        ddl: KEYED + PEOPLE,
        async run({ read, del, edit, batch, other }) {
            const page = await read('p');
            other.exec("DELETE FROM p WHERE name = 'bob'; UPDATE p SET phone = '334' WHERE name = 'carol'");
            for (const outcome of [await del(page, [1, 2]), await edit(page, 1, 'phone', '9'), await batch(page, [[1, 'phone', '9'], [2, 'phone', '9']])]) {
                expect(!outcome.made && /row identit(y|ies) no longer exist|no longer exists/.test(outcome.message), outcome.message ?? 'made');
            }
        }
    },
    {
        name: 'asked: replacing an oversized value in a row whose id was given to a new one',
        ddl: "CREATE TABLE p(id INTEGER PRIMARY KEY, name TEXT, phone TEXT); INSERT INTO p VALUES (1, 'erin', printf('%.*c', 2000000, 'x'));",
        async run({ host, read, guardOf, save, other }) {
            const page = await read('p');
            const replace = (anyway) => host.invoke('replaceOversizedCell', [
                'p', page.rows[0][0], 'phone', '555', { storageClass: 'text', byteLength: 2000000 }, EDIT_LIMIT, guardOf([[page, 0]], { anyway })
            ]).then(() => ({ made: true }), error => error);
            other.exec("UPDATE p SET name = 'zoe'");
            const asked = await replace();
            expectAsked(asked, /Column "name" showed "erin" and is now "zoe"/);
            expectMade(await replace(asked.question));
            await save();
            expect(people(other) === 'zoe:555', people(other));
        }
    },
    {
        name: 'a question keeps the unsaved work, its undo and what the console made',
        ddl: KEYED + PEOPLE,
        async run({ host, read, edit, del, save, other }) {
            const page = await read('p');
            expectMade(await edit(page, 0, 'phone', '1'));
            await save();
            other.exec("UPDATE p SET phone = '334' WHERE name = 'carol'");
            const console = async (sql) => {
                const answer = await host.invoke('runConsole', [sql, { maxRows: 10 }]);
                expect(!answer.error, answer);
                return JSON.stringify(answer);
            };
            await console('CREATE TEMP TABLE noted(kept)');
            expectAsked(await del(page, [2]));
            expect((await console('SELECT * FROM noted')).includes('kept'), 'the console table is gone');
            // Bob is as shown: his edit holds the file from here on, and stays through the next question.
            expectMade(await edit(page, 1, 'phone', '2'));
            const asked = await del(page, [2]);
            expectAsked(asked);
            expectMade(await del(page, [2], { anyway: asked.question }));
            await save();
            expect(people(other) === 'alice:1 bob:2 dave:444 erin:555', people(other));
            const undone = await host.invoke('triggerUndo', []);
            expect(undone?.performed === true, undone);
            await save();
            expect(people(other) === 'alice:1 bob:2 carol:334 dave:444 erin:555', people(other));
        }
    },
    {
        name: 'Auto-Commit: a question writes nothing, its answer is saved at once',
        ddl: KEYED + PEOPLE,
        settings: { instantCommit: 'always' },
        async run({ read, del, edit, other }) {
            const page = await read('p');
            other.exec("UPDATE p SET phone = '334' WHERE name = 'carol'");
            const [made, asked] = await Promise.all([edit(page, 0, 'phone', '1'), del(page, [2])]);
            expectMade(made);
            expectAsked(asked);
            expect(people(other) === 'alice:1 bob:222 carol:334 dave:444 erin:555', people(other));
            expectMade(await del(page, [2], { anyway: asked.question }));
            expect(people(other) === 'alice:1 bob:222 dave:444 erin:555', people(other));
        }
    },
    {
        name: 'made: the user\'s own edits, saved, undone and redone, while the other program commits elsewhere',
        ddl: KEYED + PEOPLE + OTHER_TABLE,
        async run({ host, read, edit, batch, del, save, other }) {
            const page = await read('p');
            for (const value of ['1', '2']) {
                other.exec(COMMIT_ELSEWHERE);
                expectMade(await batch(page, [[0, 'phone', value], [1, 'phone', value]]));
                // As the page shows its own edits before it reads them again.
                for (const index of [0, 1]) page.rows[index][3] = value;
                await save();
            }
            other.exec(COMMIT_ELSEWHERE);
            expectMade(await edit(page, 0, 'phone', '3'));
            await save();
            for (const [steps, shown, next] of [[['triggerUndo'], '2', '5'], [['triggerUndo', 'triggerRedo'], '5', '6']]) {
                for (const step of steps) {
                    expect((await host.invoke(step, []))?.performed === true, step);
                    await save();
                }
                for (const index of [0, 1]) page.rows[index][3] = shown;
                other.exec(COMMIT_ELSEWHERE);
                expectMade(await batch(page, [[0, 'phone', next], [1, 'phone', next]]));
                for (const index of [0, 1]) page.rows[index][3] = next;
                await save();
            }
            other.exec(COMMIT_ELSEWHERE);
            expectMade(await del(page, [0, 1]));
            await save();
            expect(people(other) === 'carol:333 dave:444 erin:555', people(other));
        }
    },
    ...['UTF-8', 'UTF-16le'].flatMap(encoding => [
        {
            name: 'made: edits over every kind of value, the other program committing before each, ' + encoding,
            encoding,
            ddl: EVERY_KIND,
            async run({ read, edit, save, other }) {
                const page = await read('z');
                expect(page.rows.length === VALUES.length, 'read ' + page.rows.length + ' rows');
                for (const index of page.rows.keys()) {
                    for (const column of ['v', 't', 'i', 'r', 'n']) {
                        other.exec(COMMIT_ELSEWHERE);
                        const outcome = await edit(page, index, column, 'edited');
                        expect(outcome.made, VALUES[index] + ' in ' + column + ': ' + outcome.message);
                        // As the page shows it: the generated columns are not known until it is read again.
                        page.rows[index][page.headers.indexOf(column)] = 'edited';
                        delete page.oversizedCells?.[index]?.[page.headers.indexOf(column)];
                        for (const own of ['g', 's']) page.rows[index][page.headers.indexOf(own)] = undefined;
                        await save();
                    }
                }
                const { n } = other.prepare("SELECT count(*) AS n FROM z WHERE 'edited' = v AND 'edited' = t AND 'edited' = i AND 'edited' = r AND 'edited' = n").get();
                expect(n === VALUES.length, n + ' rows edited');
            }
        },
        {
            name: 'made: deletes of every kind of value, the other program committing before each, ' + encoding,
            encoding,
            ddl: EVERY_KIND,
            async run({ read, del, save, other }) {
                const page = await read('z');
                for (const index of page.rows.keys()) {
                    other.exec(COMMIT_ELSEWHERE);
                    const outcome = await del(page, [index]);
                    expect(outcome.made, VALUES[index] + ': ' + outcome.message);
                    await save();
                }
                expect(other.prepare('SELECT count(*) AS n FROM z').get().n === 0, 'rows left');
            }
        },
        {
            name: 'asked: a delete where any kind of value became another one, ' + encoding,
            encoding,
            ddl: EVERY_KIND,
            async run({ read, del, other }) {
                const page = await read('z');
                for (const index of VALUES.keys()) {
                    other.exec(`UPDATE z SET v = ${VALUES[index] === 'NULL' ? "'x'" : 'NULL'} WHERE id = ${page.rows[index][0]}`);
                    const outcome = await del(page, [index]);
                    expect(!outcome.made && /Column "v"/.test(told(outcome)), VALUES[index] + ': ' + (told(outcome) ?? 'made'));
                }
                // One past 2^53 to its neighbour, which the page holds as the same number.
                const big = VALUES.indexOf('9007199254740993');
                other.exec(`UPDATE z SET v = 9007199254740992 WHERE id = ${page.rows[big][0]}`);
                expectAsked(await del(page, [big]), /Column "v" showed 9007199254740993 and is now 9007199254740992/);
            }
        }
    ]),
    // Bytes, and values the grid shows the start of: by their size and by what it shows.
    ...['UTF-8', 'UTF-16le'].flatMap(encoding => [
        ['a BLOB, another of the same size', "x'0001'", "x'0002'", /showed a BLOB of 2 bytes and is now a different BLOB of 2 bytes/],
        ['a BLOB, now longer', "x'00'", "x'0000'", /showed a BLOB of 1 byte and is now a BLOB of 2 bytes/],
        ['a BLOB, now text', "x'61'", "'a'", /showed a BLOB of 1 byte and is now "a"/],
        ['text that does not decode', "CAST(x'61ff62ff' AS TEXT)", "CAST(x'61ff63ff' AS TEXT)", /showed a text of 4 bytes and is now/],
        ['a text, now one with half a surrogate pair', "'plain'", "CAST(x'61edb08062' AS TEXT)", /showed "plain" and is now "a[\ufffd\ud800-\udfff]+b"/],
        ['a text with a stored replacement mark', "char(65533) || 'a'", "char(65533) || 'b'", /showed "\ufffda" and is now "\ufffdb"/],
        ['a very large BLOB, at its start', "zeroblob(3000000)", "CAST(x'01' || zeroblob(2999999) AS BLOB)", /showed a BLOB of 3,000,000 bytes and is now a different BLOB of 3,000,000 bytes/],
        ['a very large BLOB, longer', "zeroblob(3000000)", "zeroblob(3000001)", /3,000,000 bytes and is now a BLOB of 3,000,001 bytes/],
        ['a very large text, at its start', "printf('%.*c', 3000000, 'x')", "'y' || printf('%.*c', 2999999, 'x')", /showed "x+…" and is now "yx+…"/],
        ['a very large text, longer', "printf('%.*c', 3000000, 'x')", "printf('%.*c', 3000001, 'x')", /showed a text of 3,000,000 bytes and is now a text of 3,000,001 bytes/]
    ].filter(([what]) => encoding === 'UTF-8' || !/longer|decode|surrogate/.test(what)).map(([what, was, now, words]) => ({
        name: `asked: a delete where only ${what} changed, ${encoding}`,
        encoding,
        ddl: `CREATE TABLE p(id INTEGER PRIMARY KEY, v); INSERT INTO p(v) VALUES (${was}), (${was});${OTHER_TABLE}`,
        async run({ read, del, edit, save, other }) {
            const page = await read('p');
            other.exec(COMMIT_ELSEWHERE);
            expectMade(await del(page, [0]));
            await save();
            other.exec(`UPDATE p SET v = ${now} WHERE id = 2`);
            expectAsked(await del(page, [1]), words);
            expectAsked(await edit(page, 1, 'v', 'mine'), words);
        }
    }))),
    {
        name: 'asked: a delete where only the BLOB in the last of 1,201 columns changed',
        ddl: `CREATE TABLE p(id INTEGER PRIMARY KEY, ${Array.from({ length: 1200 }, (_, n) => 'c' + n).join(', ')}); INSERT INTO p(c0, c399, c400, c1199) VALUES (x'01', x'02', x'03', x'04'), (x'01', x'02', x'03', x'04');${OTHER_TABLE}`,
        async run({ read, del, save, other }) {
            const page = await read('p');
            other.exec(COMMIT_ELSEWHERE);
            expectMade(await del(page, [0]));
            await save();
            other.exec("UPDATE p SET c1199 = x'05' WHERE id = 2");
            expectAsked(await del(page, [1]), /Column "c1199" showed a BLOB of 1 byte and is now a different BLOB of 1 byte/);
        }
    },
    {
        name: 'made: a delete where a very large value changed behind what the grid shows of it',
        ddl: `CREATE TABLE p(id INTEGER PRIMARY KEY, v); INSERT INTO p(v) VALUES (zeroblob(3000000)), (printf('%.*c', 3000000, 'x'));`,
        async run({ read, del, other }) {
            const page = await read('p');
            other.exec("UPDATE p SET v = CAST(zeroblob(2999999) || x'01' AS BLOB) WHERE id = 1; UPDATE p SET v = printf('%.*c', 2999999, 'x') || 'y' WHERE id = 2");
            expectMade(await del(page, [0, 1]));
        }
    },
    // An undo or a redo of a saved edit, where the row is another one now and holds what the replay expects in the edited cell.
    ...[
        ['a row whose id was given to a new one', KEYED],
        ['a row whose key was given to a new one, WITHOUT ROWID', NO_ROWID],
        ['a row VACUUM renumbered', PLAIN]
    ].flatMap(([what, ddl]) => [
        ['edit of one cell', '9', ({ edit }, page) => edit(page, 2, 'phone', '9')],
        ['batch edit', '9', ({ batch }, page) => batch(page, [[1, 'phone', '9'], [2, 'phone', '9']])],
        ['JSON merge', '{"a":1}', ({ batch }, page) => batch(page, [[2, 'phone', '{"a":1}', 'json_patch']])]
    ].flatMap(([action, value, change]) => ['undo', 'redo'].map(phase => ({
        name: `refused: ${phase} of a saved ${action} of ${what}`,
        ddl: ddl + (ddl === PLAIN ? UNKEYED_PEOPLE : PEOPLE),
        async run(lane) {
            const { read, save, undo, redo, other } = lane;
            expectMade(await change(lane, await read('p')));
            await save();
            if (phase === 'redo') {
                expectMade(await undo());
                await save();
            }
            const [bob, carol] = phase === 'redo' ? ['222', '333'] : [action === 'batch edit' ? value : '222', value];
            other.exec(ddl === PLAIN
                ? `UPDATE p SET phone = '${bob}' WHERE name = 'carol'; UPDATE p SET phone = '${carol}' WHERE name = 'dave'; ${RENUMBER}`
                : `DELETE FROM p WHERE name = 'carol'; INSERT INTO p(id, name, phone) VALUES (3, 'zoe', '${carol}')`);
            const before = people(other);
            const step = phase === 'undo' ? undo : redo;
            expectHistoryRefused(await step());
            // Nothing was changed, and nothing is held against the other program.
            other.exec(ddl === PLAIN
                ? "UPDATE p SET name = 'carol' WHERE rowid = 3; UPDATE p SET name = 'bob' WHERE rowid = 2"
                : "UPDATE p SET name = 'carol' WHERE id = 3");
            await save();
            expect(people(other).replace(/[a-z]+:/g, '') === before.replace(/[a-z]+:/g, ''), people(other));
            // The step stays: it is made once the row is the one it was.
            expectMade(await step());
            await save();
            expect(people(other).includes('carol:' + (phase === 'undo' ? '333' : value)), people(other));
        }
    })))),
    {
        name: 'an undo is refused where more than half of the other columns that hold something changed, as an edit asks',
        ddl: DEVICES,
        async run({ read, batch, edit, undo, redo, save, other }) {
            expectMade(await batch(await read('p'), [[0, 'phone', '1'], [1, 'phone', '2'], [2, 'phone', '3']]));
            await save();
            // Bob: 2 of name, a, b, c, last_seen. Carol: 2 of the 4 that are not NULL both times.
            other.exec("UPDATE p SET a = 0, last_seen = 0 WHERE name = 'bob'; UPDATE p SET a = 0, b = 0 WHERE name = 'carol'");
            expectMade(await undo());
            await save();
            other.exec("UPDATE p SET b = 0 WHERE name = 'bob'");
            expectHistoryRefused(await redo());
            other.exec("UPDATE p SET b = 5 WHERE name = 'bob'");
            expectMade(await redo());
            await save();
            expect(people(other) === 'alice:1 bob:2 carol:3', people(other));
        }
    },
    {
        name: 'an edit made with "Go on anyway" is undone as it was, whatever the row holds',
        ddl: KEYED + PEOPLE + OTHER_TABLE,
        async run({ read, edit, undo, save, other }) {
            const page = await read('p');
            other.exec(REUSE);
            const asked = await edit(page, 4, 'phone', '9');
            expectAsked(asked);
            expectMade(await edit(page, 4, 'phone', '9', { anyway: asked.question }));
            await save();
            other.exec(COMMIT_ELSEWHERE);
            expectMade(await undo());
            await save();
            expect(people(other).endsWith('zoe:555'), people(other));
        }
    },
    // The user's own work is undone and redone while the other program commits elsewhere before every step.
    ...[
        ['edits of one row', KEYED + PEOPLE + OTHER_TABLE],
        ['edits of one row, WITHOUT ROWID', NO_ROWID + PEOPLE + OTHER_TABLE],
        ['edits of a row with generated columns', "CREATE TABLE p(id INTEGER PRIMARY KEY, name TEXT, phone TEXT, a AS (phone || '!'), b AS (phone || '?') STORED, c AS (length(phone) || phone));" + PEOPLE.replace('p VALUES', 'p(id, name, phone) VALUES') + OTHER_TABLE]
    ].map(([what, ddl]) => ({
        name: `made: undo and redo to and fro, ${what}`,
        ddl,
        async run({ read, edit, batch, undo, redo, save, other }) {
            const states = [];
            const state = () => JSON.stringify(other.prepare('SELECT id, name, phone FROM p').all());
            const page = await read('p');
            const changes = [
                [[2, 'phone', '9']], [[2, 'name', 'cleo']], [[2, 'phone', '8'], [1, 'phone', '8']], [[2, 'phone', '7'], [2, 'name', 'clara']], [[1, 'name', 'ben']]
            ];
            states.push(state());
            for (const cells of changes) {
                other.exec(COMMIT_ELSEWHERE);
                expectMade(await (cells.length === 1 ? edit(page, ...cells[0]) : batch(page, cells)));
                // As the page shows its own edits before it reads them again: the generated columns are not known until then.
                for (const [row, column, value] of cells) {
                    page.rows[row][page.headers.indexOf(column)] = value;
                    for (const own of ['a', 'b', 'c']) if (page.headers.includes(own)) page.rows[row][page.headers.indexOf(own)] = undefined;
                }
                await save();
                states.push(state());
            }
            let place = changes.length;
            for (const [steps, by] of [[5, -1], [5, 1], [3, -1], [2, 1], [4, -1], [5, 1], [5, -1]]) {
                for (let step = 0; step < steps; step++) {
                    other.exec(COMMIT_ELSEWHERE);
                    const outcome = await (by < 0 ? undo() : redo());
                    expect(outcome.made, `${by < 0 ? 'undo' : 'redo'} at ${place}: ${outcome.message}`);
                    place += by;
                    await save();
                    expect(state() === states[place], `at ${place}: ${state()}`);
                }
            }
        }
    })),
    {
        name: 'made: undo of an edit beside a foreign key that was updated with its parent and back',
        ddl: 'CREATE TABLE q(id INTEGER PRIMARY KEY, name TEXT COLLATE NOCASE UNIQUE); CREATE TABLE p(id INTEGER PRIMARY KEY, name TEXT REFERENCES q(name) ON UPDATE CASCADE, phone TEXT);'
            + " INSERT INTO q VALUES (1, 'alice'); INSERT INTO p VALUES (1, 'Alice', '111');" + OTHER_TABLE,
        async run({ read, edit, undo, save, other }) {
            expectMade(await edit(await read('p'), 0, 'phone', '9'));
            await save();
            expectMade(await edit(await read('q'), 0, 'name', 'ann'));
            await save();
            for (const expected of ['alice:9', 'alice:111']) {
                other.exec(COMMIT_ELSEWHERE);
                expectMade(await undo());
                await save();
                expect(people(other) === expected, people(other));
            }
        }
    },
    ...['Save', 'Auto-Commit'].map(saving => ({
        name: `made: undo of two edits of one row sent together, ${saving}`,
        ddl: KEYED + PEOPLE + OTHER_TABLE,
        settings: saving === 'Save' ? {} : { instantCommit: 'always' },
        async run({ read, edit, undo, save, other }) {
            const page = await read('p');
            // The page shows neither when the second is answered.
            for (const outcome of await Promise.all([edit(page, 2, 'name', 'cleo'), edit(page, 2, 'phone', '9')])) expectMade(outcome);
            await save();
            for (const expected of ['cleo:333', 'carol:333']) {
                other.exec(COMMIT_ELSEWHERE);
                expectMade(await undo());
                await save();
                expect(people(other).includes(expected), people(other));
            }
        }
    })),
    ...['UTF-8', 'UTF-16le'].map(encoding => ({
        name: 'made: undo and redo beside every kind of value, the other program committing before each, ' + encoding,
        encoding,
        ddl: EVERY_KIND + "INSERT INTO z(v, t) VALUES (printf('%.*c', 15000, char(1)), 'escaped');",
        async run({ read, edit, undo, redo, save, other }) {
            const page = await read('z');
            const all = () => JSON.stringify(other.prepare('SELECT quote(v) AS v, quote(t) AS t, quote(i) AS i, quote(r) AS r, quote(n) AS n FROM z').all());
            const before = all();
            for (const index of page.rows.keys()) {
                for (const column of ['v', 't']) {
                    expectMade(await edit(page, index, column, 'edited'));
                    await save();
                    for (const step of [undo, redo, undo]) {
                        other.exec(COMMIT_ELSEWHERE);
                        const outcome = await step();
                        expect(outcome.made, (VALUES[index] ?? 'escaped') + ' in ' + column + ': ' + outcome.message);
                        await save();
                    }
                }
            }
            expect(all() === before, 'not as before');
        }
    })),
    {
        name: 'made: a cell shown as it was typed, not yet as it is stored',
        ddl: 'CREATE TABLE z(id INTEGER PRIMARY KEY, t TEXT, i INTEGER, r REAL); INSERT INTO z VALUES (1, NULL, NULL, NULL);' + OTHER_TABLE,
        async run({ read, edit, save, other }) {
            const page = await read('z');
            for (const [column, typed] of [['t', 12], ['t', 1.5], ['i', '007'], ['i', '1e3'], ['i', '9007199254740993'], ['r', '2'], ['r', 7]]) {
                const index = page.headers.indexOf(column);
                for (const value of [typed, null]) {
                    const outcome = await edit(page, 0, column, value);
                    expect(outcome.made, typed + ' in ' + column + ': ' + outcome.message);
                    page.rows[0][index] = value;
                    await save();
                    other.exec(COMMIT_ELSEWHERE);
                }
            }
        }
    },
    {
        name: 'asked: a delete of a row the user edited, where the other program changed another column',
        ddl: 'CREATE TABLE p(id INTEGER PRIMARY KEY, name TEXT, phone TEXT, last_seen INTEGER);' + PEOPLE.replace('p VALUES', 'p(id, name, phone) VALUES') + OTHER_TABLE,
        async run({ read, edit, del, save, other }) {
            const page = await read('p');
            expectMade(await edit(page, 0, 'phone', '9'));
            await save();
            // As the page has the row until it reads it again.
            page.rows[0][3] = '9';
            other.exec('UPDATE p SET last_seen = 1 WHERE id = 1');
            expectAsked(await del(page, [0, 1]), /^1 of 2 rows.*Column "last_seen" showed NULL and is now 1/);
        }
    },
    {
        name: 'refused as before: an edit with a trigger that writes its table, which alone could change a cell beside it unseen',
        ddl: KEYED + PEOPLE + ' CREATE TRIGGER other AFTER UPDATE OF phone ON p BEGIN UPDATE p SET name = upper(name) WHERE id = NEW.id; END;' + OTHER_TABLE,
        async run({ read, edit }) {
            const page = await read('p');
            const outcome = await edit(page, 0, 'phone', '9');
            expect(!outcome.made && /trigger can write the target table/.test(outcome.message), outcome.message ?? 'made');
        }
    },
    ...[
        ['a trigger', "CREATE TRIGGER other AFTER UPDATE ON q BEGIN UPDATE p SET name = upper(name); END;", KEYED],
        ['a foreign key', '', 'CREATE TABLE p(id INTEGER PRIMARY KEY, name TEXT REFERENCES q(name) ON UPDATE SET NULL, phone TEXT);']
    ].map(([by, more, ddl]) => ({
        name: `refused as before: an edit of another table that writes this one by ${by}, which alone could keep the user's own undo from its row`,
        ddl: "CREATE TABLE q(id INTEGER PRIMARY KEY, name TEXT UNIQUE); INSERT INTO q VALUES (1, 'alice');" + ddl + "INSERT INTO p VALUES (1, 'alice', '111');" + more,
        async run({ read, edit }) {
            const outcome = await edit(await read('q'), 0, 'name', 'ann');
            expect(!outcome.made && /Cannot update q while/.test(outcome.message), outcome.message ?? 'made');
        }
    })),
    {
        name: 'the shown rows of a large selection cross in pieces',
        ddl: "CREATE TABLE p(id INTEGER PRIMARY KEY, name TEXT, phone TEXT); INSERT INTO p(name, phone) SELECT printf('%.*c', 15000, 'n') || value, value FROM (WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM n WHERE value < 1500) SELECT value FROM n);" + OTHER_TABLE,
        async run({ host, read, guardOf, save, other }) {
            const picks = [];
            for (let offset = 0; offset < 1500; offset += 250) {
                const page = await read('p', { limit: 250, offset });
                picks.push(...page.rows.map((_, index) => [page, index]));
            }
            const del = (anyway) => host.invoke('deleteRows', ['p', picks.map(([page, index]) => page.rows[index][0]), guardOf(picks, { anyway })]).then(() => ({ made: true }), error => error);
            other.exec("UPDATE p SET phone = 'changed' WHERE id = 1400");
            expectAsked(await del(), /^1 of 1,500 rows.*Column "phone" showed "1400" and is now "changed"/);
            other.exec("UPDATE p SET phone = '1400' WHERE id = 1400");
            expectMade(await del());
            await save();
            expect(other.prepare('SELECT count(*) AS n FROM p').get().n === 0, 'rows left');
        }
    },
    {
        name: 'malformed shown rows are refused and change nothing',
        ddl: KEYED + PEOPLE,
        async run({ host, read, other, save }) {
            const page = await read('p');
            other.exec("UPDATE p SET phone = '334' WHERE name = 'carol'");
            const id = page.rows[2][0];
            const send = (shown, more = {}) => host.invoke('deleteRows', ['p', [id], { readAt: null, shown: () => shown, ...more }]);
            for (const [shown, more] of [
                [{ columns: ['name'], rows: '{}' }], [{ columns: ['name'], rows: '[1]' }], [{ columns: ['name'], rows: 'no JSON' }], [{ columns: 'name', rows: '[]' }],
                [{ columns: ['name'] }], [{ rows: '[]' }], [{ columns: ['name'], rows: '[[3,[8,"00"]]]' }], [{ columns: ['name'], rows: '[[3,[6,1]]]' }],
                [{ columns: ['name'], rows: '[[3,[6,"carol"],[6,"333"]]]' }], [{ columns: ['name'], rows: '[]', sql: 'x' }],
                [{ columns: ['name'], rows: '[]' }, { anyway: 'yes' }], [{ columns: ['name'], rows: '[]' }, { readAt: 5 }]
            ]) {
                const outcome = await send(shown, more).then(() => 'made', error => String(error?.message ?? error));
                expect(outcome !== 'made' && !/ERR_|no longer/.test(outcome), JSON.stringify([shown, more]) + ': ' + outcome);
            }
            // A row left out, a column the table lacks and an answer to no question of this row are each asked about.
            for (const [shown, more] of [
                [{ columns: ['name'], rows: '[]' }], [{ columns: ['name"; DROP TABLE p; --'], rows: '[[3,[6,"carol"]]]' }], [{ columns: ['phone'], rows: '[[3,[6,"333"]]]' }, { anyway: 77 }]
            ]) expectAsked(await send(shown, more).then(() => ({ made: true }), error => error));
            await save();
            expect(people(other) === 'alice:111 bob:222 carol:334 dave:444 erin:555', people(other));
        }
    }
];

/** Answers the number of checks. */
export async function runChangedCellCases({ binary, scratch, note, only }) {
    let checks = 0;
    for (const journal of ['WAL', 'DELETE']) {
        for (const [index, { name, ddl, encoding = 'UTF-8', settings = {}, run }] of CASES.entries()) {
            const label = `changed-cell/${name}, ${journal}`;
            if (only && !only.test(label)) continue;
            checks++;
            const dbPath = path.join(scratch, `changed-cell-${journal}-${index}.db`);
            const other = new DatabaseSync(dbPath);
            const { bridge, sidecars } = makeLaneBridge(binary, { maxUndoMemory: 52428800 });
            bridge.loadSettings = async () => ({ maxUndoMemory: 52428800, ...settings });
            const host = createDesktopHost({ bridge, createWorker: scratchWorker });
            try {
                other.exec(`PRAGMA encoding = '${encoding}'; PRAGMA journal_mode = ${journal}; ${ddl}`);
                await host.start();
                host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
                await host.openFromShellPath(dbPath);
                const opened = await host.invoke('initialize', []);
                if (opened?.engine !== 'native') throw new Error('not opened natively');
                /** What the page sends with a change of rows it showed: [page, row index] each. */
                const guardOf = (picks, { anyway, unknown = [] } = {}) => ({
                    ...shownRowsGuard(picks[0][0].headers.slice(1), picks.map(([page, row], pick) => ({
                        rowId: page.rows[row][0],
                        ...(unknown.includes(pick) ? {} : { values: page.rows[row] }),
                        readAt: page.dataVersion,
                        exactTexts: page.exactIntegerTexts?.[row],
                        oversized: page.oversizedCells?.[row]
                    }))),
                    ...(anyway === undefined ? {} : { anyway })
                });
                const send = (method, args) => host.invoke(method, args).then(() => ({ made: true }), error => error);
                const step = (method) => host.invoke(method, []).then(answer => (answer?.performed === true ? { made: true } : { message: JSON.stringify(answer) }), error => error);
                await run({
                    host,
                    other,
                    guardOf,
                    read: async (table, { limit = 100, offset = 0 } = {}) => {
                        const columns = other.prepare(`SELECT name FROM pragma_table_xinfo('${table}')`).all().map(column => column.name);
                        const page = await host.invoke('fetchTableData', [table, { columns: ['rowid', ...columns], limit, offset, maxPageResponseBytes: 64 * 1024 * 1024 }]);
                        return { ...page, table };
                    },
                    del: (page, rows, options) => send('deleteRows', [page.table, rows.map(row => page.rows[row][0]), guardOf(rows.map(row => [page, row]), options)]),
                    batch: (page, cells, options) => send('updateCellBatch', [
                        page.table,
                        cells.map(([row, column, value, operation]) => ({ rowId: page.rows[row][0], column, value, ...(operation ? { operation } : {}) })),
                        'Batch', EDIT_LIMIT, guardOf([...new Set(cells.map(([row]) => row))].map(row => [page, row]), options)
                    ]),
                    edit: (page, row, column, value, options) => send('updateCell', [
                        page.table, page.rows[row][0], column, value, undefined, EDIT_LIMIT, guardOf([[page, row]], options)
                    ]),
                    undo: () => step('triggerUndo'),
                    redo: () => step('triggerRedo'),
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
