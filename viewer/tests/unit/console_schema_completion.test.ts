/**
 * The SQL console's autocompletion inserts table, view and column names read
 * from the open database (desktop-viewer.js getConsoleSchema). lang-sql wraps a
 * name in backticks, or in the quote the user typed, without escaping it, and
 * inserts it wherever the cursor is, inside a comment, a string or a variable
 * included. A name can hold the character that closes its place, so every
 * option is checked: what is inserted stays inside the one token it lands in.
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
import { Compartment, EditorState } from '@codemirror/state';
import { CompletionContext, insertCompletionText, pickedCompletion, type Completion, type CompletionResult } from '@codemirror/autocomplete';
import { sql, SQLite } from '@codemirror/lang-sql';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';
import { consoleLanguage } from '../../core/ui/modules/console.js';

const wasmBinary = new Uint8Array(readFileSync(path.resolve(process.cwd(), 'vendor/sql.js/sql-wasm.wasm')));

const ORDINARY = ['users', 'Orders', "Customer's Name", 'order items', 'sales.2024', 'Temperature (C)', 'x'];
// Each holds the character that ends one kind of token; the comment after a name says which.
const HOSTILE = [
    'x\`; DELETE FROM victim; --',           // backtick: the default insertion
    'x"; DELETE FROM victim; --',            // after a typed double quote
    's);DELETE FROM victim;--',              // after $a( : a Tcl variable ends at ')'
    "x'); DELETE FROM victim; --",           // inside a string
    "x'; DELETE FROM victim; --",            // a stray quote in a comment, the comment then removed
    'nl\nDELETE FROM victim;',               // inside a -- comment: a line break ends it
    'bc */ DELETE FROM victim; /*',          // inside a block comment
    'x\`;DELETE FROM victim;--.y',           // a dot: lang-sql offers the part before it
    'x;DELETE FROM victim;--'                // no quote of its own: a stray quote in a comment pairs with the backticks around it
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
    ...[["'", '-- '], ['"', '-- '], ['\x60', '-- '], ["'", '/* '], ['"', '/* '], ['\x60', '/* '], ["'", '// '], ['"', '// ']].map(([stray, opener]) => ({
        route: `inside ${opener.trim()} with a stray ${stray}, then uncommented`,
        doc: `${opener}SELECT ${stray} `,
        runAs: (doc: string) => doc.slice(opener.length)
    })),
    // A long comment or string still open where the name lands.
    { route: 'inside a long block comment, then uncommented', doc: '/* ' + 'SELECT 1; '.repeat(200) + 'SELECT * FROM ', runAs: (doc) => doc.slice(3) },
    ...["'", '"', '\x60'].map((stray) => ({
        route: `inside a long -- comment with a stray ${stray}, then uncommented`,
        doc: '-- ' + 'SELECT 1; '.repeat(200) + `SELECT ${stray} `,
        runAs: (doc: string) => doc.slice(3)
    })),
    { route: 'inside a long string', doc: "SELECT * FROM pragma_table_info('" + "it''s ".repeat(300) },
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

test('a name holding two quotes in a row completes to that name, not to the one with a single quote', async () => {
    // Inside its quotes a doubled quote is one: `` a``b `` in backticks names a`b.
    const names = ['a\x60\x60b', 'a\x60b', 'a""b', 'a"b'];
    const language = consoleLanguage(Object.fromEntries(names.map((name) => [name, ['id']])));
    const db = await freshDatabase();
    try {
        for (const [i, name] of names.entries()) db.run(`CREATE TABLE ${quote(name)} (id INTEGER); INSERT INTO ${quote(name)} VALUES (${i})`);
        for (const typed of ['', '\x60', '"']) {
            const options = offered(language, 'SELECT * FROM ' + typed + 'a');
            for (const [i, name] of names.entries()) {
                const option = options.find(({ label }) => label === typed + name + typed);
                assert.ok(option, JSON.stringify(typed + name));
                assert.deepStrictEqual(db.exec(option.doc)[0].values, [[i]], option.doc);
            }
        }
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
        for (const option of expected) {
            const mineToo = actual.find((other) => other.label === option.label);
            if (!mineToo) dropped.push(`${doc} -> ${option.doc}`);
            else if (mineToo.doc !== option.doc) changed.push(`${option.doc} => ${mineToo.doc}`);
        }
    }
    // The only ordinary names left out are those whose insertion leaves the
    // token it lands in: a space or ')' after a Tcl variable's '(', a quote in
    // a string (// is no comment to SQLite: its quote opens one). The only one inserted differently is an alias lang-sql gives
    // back without its quotes. SQLite refuses every one of those scripts.
    assert.deepStrictEqual(dropped, [
        "SELECT $a(s -> SELECT $a(`Customer's Name`",
        'SELECT $a(s -> SELECT $a(`order items`',
        'SELECT $a(s -> SELECT $a(`Temperature (C)`',
        "SELECT :a(s -> SELECT :a(`Customer's Name`",
        'SELECT :a(s -> SELECT :a(`order items`',
        'SELECT :a(s -> SELECT :a(`Temperature (C)`',
        "SELECT * FROM pragma_table_info(' -> SELECT * FROM pragma_table_info('`Customer's Name`",
        "SELECT * FROM ' -> SELECT * FROM '`Customer's Name`",
        "// SELECT '  -> // SELECT ' `Customer's Name`",
        `SELECT * FROM pragma_table_info('${"it''s ".repeat(300)} -> SELECT * FROM pragma_table_info('${"it''s ".repeat(300)}\`Customer's Name\``
    ]);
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
            // One identifier now, so SQLite parses the script (and then finds no column of the table's alias).
            try { db.exec(after); } catch (error) { assert.doesNotMatch(String(error), SYNTAX, after); }
        }
    } finally {
        db.close();
    }
});

test('inside a comment or a string, a name is offered as 0.4.1 offered it, unless it holds a ";" or its quote would end the string', () => {
    const names = [...ORDINARY, 'sales;2024', 'a;b c'];
    const schema: Schema = Object.fromEntries(names.map((name) => [name, ['id']]));
    const mine = consoleLanguage(schema);
    // 0.4.1's console completed schema names with lang-sql's own source (sql({ dialect, schema })).
    const at041 = sql({ dialect: SQLite, schema });
    const long = 'SELECT a, b FROM t WHERE x = 1; '.repeat(300);
    for (const doc of ['-- see ', '/* see ', "SELECT * FROM pragma_table_info('", '-- SELECT * FROM o', "-- don't use ",
        `/* ${long}see `, `-- ${long}see `, `SELECT '${long}`, `${long}-- see `]) {
        const inString = /'[^']*$/.test(doc) && !doc.startsWith('--');
        const expected = offered(at041, doc).filter(({ label }) => !label.includes(';') && !(inString && label.includes("'")));
        assert.ok(expected.length >= 4, doc);
        assert.deepStrictEqual(offered(mine, doc).map((option) => option.doc), expected.map((option) => option.doc), doc);
    }
    // Outside a comment or a string a name holding ';' is still offered, in its quotes.
    assert.deepStrictEqual(offered(mine, 'SELECT * FROM ').filter(({ label }) => label.includes(';')).map((option) => option.doc),
        ['SELECT * FROM `sales;2024`', 'SELECT * FROM `a;b c`']);
});

test('a schema is read at the first completion, once, and a refreshed one replaces it', () => {
    const reads: string[] = [];
    const watched = (name: string, schema: Schema) => new Proxy(schema, {
        ownKeys: (target) => { reads.push(name); return Reflect.ownKeys(target); }
    });
    const compartment = new Compartment();
    let state = EditorState.create({ doc: 'SELECT * FROM ', extensions: [compartment.of(consoleLanguage(watched('first', { users: ['id'] })) as any)] });
    const labels = () => state.languageDataAt<any>('autocomplete', state.doc.length)
        .flatMap((source) => source(new CompletionContext(state, state.doc.length, true))?.options ?? [])
        .map((option: Completion) => option.label).filter((label: string) => ['users', 'orders', 'items'].includes(label));
    const refresh = (name: string, schema: Schema) => {
        state = state.update({ effects: compartment.reconfigure(consoleLanguage(watched(name, schema)) as any) }).state;
    };
    refresh('second', { users: ['id'], orders: ['id'] });
    refresh('third', { orders: ['id'], items: ['id'] });
    state = state.update({ changes: { from: state.doc.length, insert: ' ' } }).state;
    assert.deepStrictEqual(reads, []);
    assert.deepStrictEqual(labels().sort(), ['items', 'orders']);
    const built = reads.length;
    assert.ok(built > 0 && reads.every((name) => name === 'third'), reads.join());
    assert.deepStrictEqual(labels().sort(), ['items', 'orders']);
    assert.strictEqual(reads.length, built);
});
