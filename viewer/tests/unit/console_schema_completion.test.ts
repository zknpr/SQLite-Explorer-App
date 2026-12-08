/**
 * The SQL console's autocompletion inserts table, view and column names read
 * from the open database (desktop-viewer.js getConsoleSchema). lang-sql wraps a
 * name in backticks, or in the quote the user typed, without escaping it, and
 * inserts it wherever the cursor is, inside a comment, a string or a variable
 * included. A name holding the closing character then puts the rest of itself
 * into the script as SQL, which Run executes statement by statement.
 *
 * Each test completes a name in the real editor state (console.js
 * consoleLanguage, lang-sql, the autocomplete package's own insertion), runs
 * the resulting script on sql.js against a database that holds the names, and
 * checks that the table the hostile names aim at still has its rows. Ordinary
 * names must complete exactly as lang-sql completes them.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { EditorState } from '@codemirror/state';
import { CompletionContext, insertCompletionText, pickedCompletion, type Completion, type CompletionResult } from '@codemirror/autocomplete';
import { sql, SQLite } from '@codemirror/lang-sql';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';
import { consoleLanguage } from '../../core/ui/modules/console.js';

const wasmBinary = new Uint8Array(readFileSync(path.resolve(process.cwd(), 'vendor/sql.js/sql-wasm.wasm')));

const ORDINARY = ['users', 'Orders', "Customer's Name", 'order items', 'sales.2024', 'Temperature (C)', 'x'];
// Each aims at the rows of "victim"; the comment after a name says where it breaks out.
const HOSTILE = [
    'x\`; DELETE FROM victim; --',           // backtick: the default insertion
    'x"; DELETE FROM victim; --',            // after a typed double quote
    's);DELETE FROM victim;--',              // after $a( : a Tcl variable ends at ')'
    "x'); DELETE FROM victim; --",           // inside a string
    "x'; DELETE FROM victim; --",            // a stray quote in a comment, the comment then removed
    'nl\nDELETE FROM victim;',               // inside a -- comment: a line break ends it
    'bc */ DELETE FROM victim; /*',          // inside a block comment
    'x\`;DELETE FROM victim;--.y'            // a dot: lang-sql offers the part before it
];

type Schema = Record<string, string[]>;
const SCHEMA: Schema = Object.fromEntries([...ORDINARY, ...HOSTILE].map((name) => [name, ['id']]));

const quote = (name: string) => '"' + name.replace(/"/g, '""') + '"';

async function freshDatabase() {
    const SQL = await initSqlJs({ wasmBinary: wasmBinary.buffer });
    const db = new SQL.Database();
    db.run('CREATE TABLE victim (a INTEGER, b TEXT); INSERT INTO victim VALUES (1, \'one\'), (2, \'two\')');
    // The part of the dotted name lang-sql offers on its own, so a script that
    // selects from it compiles.
    db.run('CREATE TABLE x (id INTEGER)');
    for (const name of [...ORDINARY, ...HOSTILE]) {
        if (name !== 'x') db.run(`CREATE TABLE ${quote(name)} (id INTEGER)`);
    }
    return db;
}

/** Runs the script as the console would (every statement in turn, stopping at the first error); the victim's row count after. */
async function victimRowsAfter(script: string): Promise<number> {
    const db = await freshDatabase();
    try {
        try { db.exec(script); } catch { /* a failing statement stops the run, as in the console */ }
        return Number(db.exec('SELECT count(*) FROM victim')[0].values[0][0]);
    } finally {
        db.close();
    }
}

function completions(language: unknown, doc: string, explicit: boolean) {
    const pos = doc.length;
    const state = EditorState.create({ doc, selection: { anchor: pos }, extensions: [language as any] });
    const results: CompletionResult[] = [];
    for (const source of state.languageDataAt<any>('autocomplete', pos)) {
        if (typeof source !== 'function') continue;
        const result = source(new CompletionContext(state, pos, explicit));
        if (result && typeof result.then !== 'function') results.push(result);
    }
    return { state, pos, results };
}

/** The document after accepting \`option\`, the way the autocomplete package applies one. */
function accept(state: EditorState, pos: number, result: CompletionResult, option: Completion): string {
    let current = state;
    const view: any = { get state() { return current; }, dispatch(spec: any) { current = current.update(spec).state; } };
    const to = result.to ?? pos;
    const apply = option.apply ?? option.label;
    if (typeof apply === 'string') {
        view.dispatch({ ...insertCompletionText(current, apply, result.from, to), annotations: pickedCompletion.of(option) });
    } else {
        apply(view, option, result.from, to);
    }
    return current.doc.toString();
}

/** Every schema option offered at the end of \`doc\` (keywords excluded), with the document accepting it leaves. */
function offered(language: unknown, doc: string, explicit = true) {
    const { state, pos, results } = completions(language, doc, explicit);
    const out: Array<{ label: string; doc: string }> = [];
    for (const result of results) {
        for (const option of result.options) {
            if (option.type === 'keyword') continue;
            out.push({ label: option.label, doc: accept(state, pos, result, option) });
        }
    }
    return out;
}

const ROUTES: Array<{ route: string; doc: string; explicit?: boolean; runAs?: (doc: string) => string }> = [
    { route: 'the default insertion', doc: 'SELECT * FROM x' },
    { route: 'after a typed double quote', doc: 'SELECT * FROM "x' },
    { route: 'after a typed backtick', doc: 'SELECT * FROM \`x' },
    { route: 'after a $a( Tcl variable', doc: 'SELECT $a(s' },
    { route: 'after a :a( Tcl variable', doc: 'SELECT :a(s' },
    { route: 'inside a string', doc: "SELECT * FROM pragma_table_info('" },
    { route: 'inside a string, its quote then removed', doc: "SELECT * FROM '", runAs: (doc) => doc.replace("FROM '", 'FROM ') },
    { route: 'inside a -- comment', doc: '-- SELECT * FROM ' },
    { route: 'inside a block comment', doc: '/* SELECT * FROM ' },
    { route: 'inside a -- comment, then uncommented', doc: '-- SELECT * FROM ', runAs: (doc) => doc.replace(/^-- /, '') },
    { route: 'inside a block comment, then uncommented', doc: '/* SELECT * FROM ', runAs: (doc) => doc.replace(/^\/\* /, '') },
    // A quote the comment holds pairs, once the comment is taken away, with a
    // quote the completion brought: a name's own, or the ones around it.
    ...[["'", '-- '], ['"', '-- '], ["'", '/* '], ['"', '/* '], ["'", '// '], ['"', '// ']].map(([stray, opener]) => ({
        route: `inside ${opener.trim()} with a stray ${stray}, then uncommented`,
        doc: `${opener}SELECT ${stray} `,
        runAs: (doc: string) => doc.slice(opener.length)
    })),
    { route: 'a dotted name', doc: 'SELECT * FROM x' },
    // lang-sql strips an alias's quotes and offers it again, bare: here the
    // alias a backticked completion of a hostile name left in the script.
    { route: 'an alias offered again', doc: 'SELECT a FROM victim \`a; DELETE FROM victim; --\` WHERE a' },
    { route: 'a column after table.', doc: 'SELECT * FROM users WHERE users.' }
];

test('no completed name runs a statement of its own, wherever it is completed', async () => {
    const language = consoleLanguage(SCHEMA);
    const breaches: string[] = [];
    for (const { route, doc, explicit = true, runAs = (text: string) => text } of ROUTES) {
        for (const option of offered(language, doc, explicit)) {
            const script = runAs(option.doc);
            if (await victimRowsAfter(script) !== 2) breaches.push(`${route}: ${JSON.stringify(option.label)} -> ${JSON.stringify(script)}`);
        }
    }
    assert.deepStrictEqual(breaches, []);
});

test('a name holding its quote is offered escaped as one identifier, not dropped', async () => {
    const language = consoleLanguage(SCHEMA);
    const plain = offered(language, 'SELECT * FROM x').find((option) => option.label === HOSTILE[0]);
    assert.ok(plain, 'the backtick name is still offered');
    assert.strictEqual(plain.doc, 'SELECT * FROM \`x\`\`; DELETE FROM victim; --\`');
    const typed = offered(language, 'SELECT * FROM "x').find((option) => option.label === '"' + HOSTILE[1] + '"');
    assert.ok(typed, 'the double-quote name is still offered after a typed quote');
    assert.strictEqual(typed.doc, 'SELECT * FROM "x""; DELETE FROM victim; --"');
    // It selects from the table of that name.
    const db = await freshDatabase();
    try {
        db.run(`INSERT INTO ${quote(HOSTILE[0])} VALUES (7)`);
        assert.deepStrictEqual(db.exec(plain.doc)[0].values, [[7]]);
    } finally {
        db.close();
    }
});

test('an option is checked again against the document it is applied to', () => {
    // The list may be reused while the user types; if the text before the
    // insertion point changed meanwhile, the place is judged again.
    const language = consoleLanguage({ "Customer's Name": [] });
    const { state, pos, results } = completions(language, 'SELECT * FROM Cus', false);
    const result = results.find((candidate) => candidate.options.some((option) => option.label === "Customer's Name"))!;
    const option = result.options.find((candidate) => candidate.label === "Customer's Name")!;
    assert.strictEqual(accept(state, pos, result, option), "SELECT * FROM `Customer's Name`");
    // The same place, now inside a string the name's quote would close.
    const moved = EditorState.create({ doc: "SELECT 'abcdefCus", selection: { anchor: 17 }, extensions: [language as any] });
    assert.strictEqual(moved.doc.sliceString(0, result.from), "SELECT 'abcdef");
    assert.strictEqual(accept(moved, 17, result, option), "SELECT 'abcdefCus");
});

test('ordinary names complete as lang-sql completes them, wherever that inserts a working name', async () => {
    const ordinary: Schema = Object.fromEntries(ORDINARY.map((name) => [name, ['id', 'Full Name', "owner's id"]]));
    const mine = consoleLanguage(ordinary);
    const langSql = sql({ dialect: SQLite, schema: ordinary });
    const dropped: string[] = [];
    const changed: string[] = [];
    // Inside a comment or a string (a quote left open) only a name that needs
    // no quotes is offered, and bare: once the comment or the string's quote
    // is taken away, a quote the completion brought could pair with one the
    // comment held.
    const quietDropped: string[] = [];
    const quietChanged: string[] = [];
    const BARE = /^[A-Za-z_\u0080-\uffff][A-Za-z0-9_$\u0080-\uffff]*$/;
    for (const { doc, explicit = true } of [
        ...ROUTES.filter(({ route }) => route !== 'an alias offered again'),
        { doc: 'SELECT * FROM o', explicit: false },
        { doc: 'SELECT * FROM "Cus' },
        { doc: 'SELECT "Full' },
        { doc: 'SELECT * FROM "order items" AS oi WHERE oi.' },
        { doc: 'SELECT * FROM users u WHERE u' },
        { doc: 'SELECT * FROM users AS "my alias" WHERE my' },
        { doc: '-- see ' },
        { doc: "-- don't use " }
    ]) {
        const expected = offered(langSql, doc, explicit);
        const actual = offered(mine, doc, explicit);
        assert.deepStrictEqual(actual.map((option) => option.label).filter((label) => !expected.some((other) => other.label === label)), [], doc);
        if (/^(--|\/\*)/.test(doc) || /'[^']*$/.test(doc)) {
            for (const option of expected) {
                const mineToo = actual.find((other) => other.label === option.label);
                if (!BARE.test(option.label)) {
                    assert.strictEqual(mineToo, undefined, `${doc} offers ${option.label}`);
                    quietDropped.push(option.label);
                } else {
                    assert.strictEqual(mineToo?.doc, doc + option.label, doc);
                    if (option.doc !== mineToo.doc) quietChanged.push(`${option.doc} => ${mineToo.doc}`);
                }
            }
            continue;
        }
        for (const option of expected) {
            const mineToo = actual.find((other) => other.label === option.label);
            if (!mineToo) dropped.push(`${doc} -> ${option.doc}`);
            else if (mineToo.doc !== option.doc) changed.push(`${option.doc} => ${mineToo.doc}`);
        }
    }
    // The only ordinary names left out are those whose insertion leaves the
    // token it lands in: a space or ')' after a Tcl variable's '(', a quote in
    // a string. The only one inserted differently is an alias lang-sql gives
    // back without its quotes. SQLite refuses every one of those scripts.
    assert.deepStrictEqual(dropped, [
        "SELECT $a(s -> SELECT $a(`Customer's Name`",
        'SELECT $a(s -> SELECT $a(`order items`',
        'SELECT $a(s -> SELECT $a(`Temperature (C)`',
        "SELECT :a(s -> SELECT :a(`Customer's Name`",
        'SELECT :a(s -> SELECT :a(`order items`',
        'SELECT :a(s -> SELECT :a(`Temperature (C)`'
    ]);
    // In a comment or a string: the names that need quotes are left out, and
    // Orders, which lang-sql quotes for its capital, is inserted bare.
    assert.deepStrictEqual([...new Set(quietDropped)].sort(), ["Customer's Name", 'Temperature (C)', 'order items']);
    assert.ok(quietChanged.length > 0 && quietChanged.every((line) => {
        const [langSqlDoc, mineDoc] = line.split(' => ');
        return langSqlDoc.endsWith('`Orders`') && mineDoc.endsWith('Orders') && !mineDoc.endsWith('`Orders`');
    }), quietChanged.join('\n'));
    assert.deepStrictEqual(changed, [
        'SELECT * FROM users AS "my alias" WHERE my alias => SELECT * FROM users AS "my alias" WHERE `my alias`'
    ]);
    const db = await freshDatabase();
    try {
        const SYNTAX = /syntax error|unrecognized token|incomplete input/;
        for (const line of dropped) assert.throws(() => db.exec(line.split(' -> ')[1]), SYNTAX, line);
        for (const line of changed) {
            const [before, after] = line.split(' => ');
            assert.throws(() => db.exec(before), SYNTAX, before);
            // One identifier now: SQLite reads the script and resolves the name.
            try { db.exec(after); } catch (error) { assert.doesNotMatch(String(error), SYNTAX, after); }
        }
    } finally {
        db.close();
    }
});
