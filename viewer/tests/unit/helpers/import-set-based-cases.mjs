/**
 * An import's two ways in (worker.js importRows): the page's request
 * (src/core/import-request.ts encodeImportRows), written by one statement
 * where that is allowed, against the same rows as row objects, written a row
 * at a time. Each case runs both on two databases made alike, inside a
 * transaction that already holds an unsaved row, and compares everything a
 * user or the page can see: the answer (rows, their identities in order, the
 * history's bytes) or the refusal, the stored class and bytes of every value,
 * the unsaved row, and the same again after an undo and a redo.
 *
 * `oneStatement: false` marks the cases whose request never reaches the one
 * statement; every other one has to, also where the statement then leaves the
 * rows to go in one at a time (checked where the SQL can be watched, on
 * WebAssembly). `unsavedKept`: SQLite ends the transaction, and the unsaved
 * row with it, when the row's own INSERT meets this refusal, and only the
 * statement when the one statement does. `stored`: the class and quoted value
 * of each row's first columns, whichever way the rows went in. Shared by import_set_based.test.ts (WebAssembly) and the
 * native lane (scripts/lib/native-import-set-based.mjs).
 */
const TEXTS = [
  '', ' ', '0', '-0', '-0.0', ' -0', '\t-0', '\n-0e5', '-.0', '-0x', '-', '-1', '-1e-400', '-1e-300', '-1e-320', '1e400', '-1e400',
  '1', '01', '1.0', '1.50', ' 1.5 ', '+1', '1e3', '0x10', '1_000', 'NaN', 'Infinity', 'true', 'null', '9007199254740993',
  '9223372036854775807', '9223372036854775808', '-9223372036854775808', '0.1', '1e-7', 'abc', 'ABC', '{"a":1}', '[1,2]', '"q"', "it's",
  'a\u0000b', '\u0000', '\u0001\u001f\u007f', '\u00e9', '\u4e2d\u6587', '\ud83d\ude00', '\ud800', 'x\udc00y', '\u2028\u2029', '\ufeffbom', '\ufffe',
  '\\u0041', '\\', '/', 'line\nbreak\r\n\ttab\b\f', "x'00'", 'x'.repeat(5000)
];
const NUMBERS = [
  0, -0, 1, -1, 42, 2147483647, 2147483648, -2147483648, -2147483649, 3e9, 4294967296, 2 ** 53 - 1, 2 ** 53, 2 ** 53 + 2, -(2 ** 53), 2 ** 63, -(2 ** 63),
  2 ** 64, 1e21, 1e308, Number.MAX_VALUE, Number.MIN_VALUE, -Number.MIN_VALUE, 2.2250738585072014e-308, 2.225073858507201e-308, 1e-310, 0.1, 1 / 3, -1.5, 1e-7,
  0.30000000000000004, 123456789.123456789, 9.6529377952985e+282, Infinity, -Infinity, NaN
];
const AFFINITIES = 'u, t TEXT, i INTEGER, r REAL, n NUMERIC, b BLOB, d DECIMAL(10, 2), v VARCHAR(20)';
const COLUMNS = ['u', 't', 'i', 'r', 'n', 'b', 'd', 'v'];
const inEvery = (values) => values.map((value) => Object.fromEntries(COLUMNS.map((column) => [column, value])));
const count = (n, row) => Array.from({ length: n }, (_, i) => row(i));

const DECIMALS = [19.99, 20, -0.01, 0, 0.1, 1.1, 2147483647, 2147483648, -2147483648, -2147483649, 123456789.12, null, 100, 3e9, -7, 0.29, 1.005, -1.15];
// A fixed sequence of digits; column k has k decimals.
let seed = 20261223;
const digits = (n) => { let out = ''; while (out.length < n) { seed = (seed * 48271) % 2147483647; out += String(seed % 10); } return out; };
const decimal = (k) => Number((digits(1) < '5' ? '-' : '') + digits(1 + (15 - k) % 7) + (k > 0 ? '.' + digits(k) : ''));

export const IMPORT_CASES = [
  { name: 'texts in a column of every affinity', schema: `CREATE TABLE t (${AFFINITIES})`, rows: inEvery(TEXTS) },
  { name: 'numbers in a column of every affinity', schema: `CREATE TABLE t (${AFFINITIES})`, rows: inEvery(NUMBERS) },
  { name: 'texts, numbers and nulls mixed in a column of every affinity', schema: `CREATE TABLE t (${AFFINITIES})`, rows: inEvery([null, ...TEXTS, ...NUMBERS, null]) },
  { name: 'numbers of a few decimals in a column of every affinity', schema: `CREATE TABLE t (${AFFINITIES})`, rows: inEvery(DECIMALS) },
  { name: 'whole numbers past int32 in a column of every affinity', schema: `CREATE TABLE t (${AFFINITIES})`, rows: inEvery([1, 3e9, 2 ** 40, -(2 ** 45), 1700000000000, null, 0]) },
  {
    name: 'whole numbers past int32 beside decimals, texts and nulls', schema: 'CREATE TABLE t (u, t TEXT, d, x)',
    rows: [[3e9, 0.5], [-2147483649, 'x'], [2 ** 53 - 1, null], [2147483648, 1.25], [2147483647, -0], [2 ** 53, 'a\u0000b'], [1e21, 7]]
      .map(([whole, other]) => ({ u: whole, t: whole, d: other === 'x' ? 4e9 : whole > 2 ** 50 ? 1 : whole + 0.5, x: other === null ? 1700000000000 : other })),
    stored: [
      ['integer3000000000', "text'3000000000'", 'real3000000000.5', 'real0.5'],
      ['integer-2147483649', "text'-2147483649'", 'integer4000000000', "text'x'"],
      ['integer9007199254740991', "text'9007199254740991'", 'integer1', 'integer1700000000000'],
      ['integer2147483648', "text'2147483648'", 'real2147483648.5', 'real1.25'],
      ['integer2147483647', "text'2147483647'", 'real2147483647.5'],
      ['real9007199254740992.0', "text'9007199254740992.0'", 'integer1']
    ]
  },
  { name: 'numbers of up to 15 decimals', schema: 'CREATE TABLE t (' + Array.from({ length: 16 }, (_, k) => 'd' + k).join(', ') + ')', rows: count(400, () => Object.fromEntries(Array.from({ length: 16 }, (_, k) => ['d' + k, decimal(k) + 0]))) },
  { name: 'whole numbers within int32 and nulls', schema: `CREATE TABLE t (${AFFINITIES})`, rows: inEvery([null, 0, 1, -1, 2147483647, -2147483648]) },
  { name: 'only nulls', schema: `CREATE TABLE t (${AFFINITIES})`, rows: inEvery([null, null]) },
  { name: 'texts and numbers in a UTF-16 database', schema: `PRAGMA encoding = 'UTF-16le'; CREATE TABLE t (${AFFINITIES})`, rows: inEvery([...TEXTS, ...NUMBERS]) },
  { name: 'more rows than the shared history keeps', schema: 'CREATE TABLE t (a, b TEXT); CREATE INDEX t_b ON t (b)', rows: count(300, (i) => ({ a: i % 7, b: 'row ' + (299 - i) })) },
  { name: 'one row', schema: 'CREATE TABLE t (a, b TEXT)', rows: [{ b: 'x', a: 1.5 }] },
  { name: 'rows whose keys come in another order', schema: 'CREATE TABLE t (a, b, c)', rows: [{ a: 1, b: 2, c: 3 }, { c: 6, a: 4, b: 5 }] },

  // Identities.
  { name: 'ids that go down', schema: 'CREATE TABLE t (id INTEGER PRIMARY KEY, a UNIQUE)', rows: count(100, (i) => ({ id: 1000 - 7 * i, a: i })) },
  { name: 'ids that go down, where unordered reads run backwards', schema: 'CREATE TABLE t (id INTEGER PRIMARY KEY, a UNIQUE)', before: ['PRAGMA reverse_unordered_selects = ON'], rows: count(100, (i) => ({ id: 1000 - 7 * i, a: i })) },
  { name: 'ids in no order, beside rows the table has', schema: "CREATE TABLE t (id INTEGER PRIMARY KEY, a); INSERT INTO t VALUES (50, 'there'), (3, 'too')", rows: count(97, (i) => ({ id: (i * 53) % 97 + 100, a: String(i) })) },
  { name: 'ids given and left to SQLite', schema: 'CREATE TABLE t (id INTEGER PRIMARY KEY, a)', rows: [{ id: 5, a: 1 }, { id: null, a: 2 }, { id: -3, a: 3 }, { id: null, a: 4 }, { id: 100, a: 5 }, { id: null, a: 6 }] },
  { name: 'ids as text, past int32 and past 2^53', schema: 'CREATE TABLE t (id INTEGER PRIMARY KEY, a)', rows: [{ id: '9007199254740993', a: 1 }, { id: 3e9, a: 2 }, { id: '7', a: 3 }, { id: '-9223372036854775808', a: 4 }, { id: '8.0', a: 5 }, { id: -0, a: 6 }] },
  { name: 'an id that is no integer', schema: 'CREATE TABLE t (id INTEGER PRIMARY KEY, a)', rows: [{ id: 1, a: 1 }, { id: 'x', a: 2 }], refused: true },
  { name: 'AUTOINCREMENT', schema: 'CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, a); INSERT INTO t VALUES (10, 0); DELETE FROM t', rows: [{ a: 1 }, { a: 2 }] },
  { name: 'AUTOINCREMENT with no id left', schema: 'CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, a)', rows: [{ id: '9223372036854775806', a: 1 }, { id: null, a: 2 }, { id: null, a: 3 }], refused: true, unsavedKept: true },
  { name: 'a column that takes the name rowid', schema: 'CREATE TABLE t (rowid TEXT, a)', rows: [{ rowid: 'x', a: 1 }], oneStatement: false },
  { name: 'columns that take the names oid and _rowid_', schema: 'CREATE TABLE t (oid TEXT, _rowid_ TEXT, a)', rows: [{ oid: 'x', _rowid_: 'y', a: 1 }, { oid: 'z', _rowid_: null, a: 2 }] },
  { name: 'a WITHOUT ROWID table', schema: 'CREATE TABLE t (k TEXT PRIMARY KEY, a) WITHOUT ROWID', order: 'k', rows: [{ k: 'b', a: 1 }, { k: 'a', a: 2 }], oneStatement: false },

  // Names.
  { name: 'names that need quotes, and other case', schema: 'CREATE TABLE "my ""t"" [x]" ("a b", "sel""ect", "Größe", value, key, type)', table: 'my "t" [x]', rows: [{ 'A B': 1, 'sel"ect': '-0', 'Größe': 'g', value: 'v', key: 'k', type: 't' }, { 'A B': 2, 'sel"ect': 'q', 'Größe': null, value: 1.5, key: 2, type: 3 }] },
  { name: 'a table named e', schema: 'CREATE TABLE e (value, type INTEGER)', table: 'e', rows: [{ value: 1, type: '-0' }, { value: '2', type: 'x' }] },
  { name: 'a file with its own jsonb_each and pragma', schema: 'CREATE TABLE t (a); CREATE TABLE jsonb_each (value, key, type); CREATE TABLE pragma (x)', rows: [{ a: 1 }, { a: 'x' }] },
  { name: 'columns whose names are numbers', schema: 'CREATE TABLE t (b, "2", "1")', rows: [{ b: 1, 2: 'two', 1: 'one' }, { b: 2, 2: 'zwei', 1: 'eins' }] },
  { name: 'a TEMP table of the same name', schema: 'CREATE TABLE t (a, b)', before: ['CREATE TEMP TABLE t (a, b, c)'], rows: [{ a: 1, b: 2 }] },
  { name: 'a column the table does not have', schema: 'CREATE TABLE t (a)', rows: [{ a: 1, nope: '-0' }, { a: 0.5, nope: 'x' }], oneStatement: false },

  // What the table computes.
  { name: 'generated columns', schema: "CREATE TABLE t (a INTEGER, s TEXT AS (a || '!') STORED, v AS (a * 2) VIRTUAL, b); CREATE INDEX t_v ON t (v)", rows: [{ a: '3', b: 1 }, { a: '-0', b: 2 }] },
  { name: 'a value for a generated column', schema: 'CREATE TABLE t (a INTEGER, v AS (a * 2))', rows: [{ a: 1, v: 2 }], oneStatement: false },
  { name: 'columns left to their DEFAULT', schema: "CREATE TABLE t (a, b DEFAULT 'none', c REAL DEFAULT (1.0 / 3), d DEFAULT (last_insert_rowid()))", rows: count(5, (i) => ({ a: i })) },
  { name: 'a DEFAULT that asks changes()', schema: 'CREATE TABLE t (a, b DEFAULT (changes()), c DEFAULT (total_changes() > 0))', rows: count(5, (i) => ({ a: i })), oneStatement: false },
  { name: 'a CHECK that asks changes()', schema: 'CREATE TABLE t (a CHECK (changes() < 100))', rows: count(5, (i) => ({ a: i })), oneStatement: false },
  { name: 'indexes on an expression and on part of the rows', schema: "CREATE TABLE t (a, b); CREATE UNIQUE INDEX t_l ON t (lower(a)); CREATE INDEX t_p ON t (b) WHERE b > 2", rows: [{ a: 'A', b: 1 }, { a: 'B', b: 3 }] },
  { name: 'a trigger on insert', schema: 'CREATE TABLE t (a); CREATE TABLE log (a); CREATE TRIGGER t_ai AFTER INSERT ON t BEGIN INSERT INTO log VALUES (new.a); END', rows: [{ a: 1 }], oneStatement: false },
  { name: 'an FTS5 table', schema: 'CREATE VIRTUAL TABLE t USING fts5(a, b)', rows: [{ a: 'one', b: 'two' }, { a: 'three', b: 'four' }], oneStatement: false },
  { name: 'an R-tree table', schema: 'CREATE VIRTUAL TABLE t USING rtree(id, x0, x1)', order: 'id', rows: [{ id: 2, x0: 1, x1: 2 }, { id: 1, x0: 1, x1: 2 }], oneStatement: false },

  // Refusals: the same words, from the same row.
  { name: 'a UNIQUE conflict within the import', schema: 'CREATE TABLE t (a UNIQUE, b NOT NULL)', rows: [{ a: 1, b: 1 }, { a: 2, b: 1 }, { a: 1, b: 1 }, { a: 9, b: null }], refused: true },
  { name: 'a NOT NULL before a UNIQUE conflict', schema: 'CREATE TABLE t (a UNIQUE, b NOT NULL)', rows: [{ a: 1, b: 1 }, { a: 2, b: null }, { a: 1, b: 1 }], refused: true },
  { name: 'a UNIQUE conflict with a row of the table', schema: 'CREATE TABLE t (a TEXT UNIQUE COLLATE NOCASE); INSERT INTO t VALUES (\'Here\')', rows: [{ a: 'x' }, { a: 'hERE' }], refused: true },
  { name: 'an id the table has', schema: 'CREATE TABLE t (id INTEGER PRIMARY KEY, a); INSERT INTO t VALUES (2, 0)', rows: [{ id: 1, a: 1 }, { id: '2', a: 2 }], refused: true },
  { name: 'ON CONFLICT clauses of the schema', schema: 'CREATE TABLE t (a UNIQUE ON CONFLICT REPLACE, b NOT NULL ON CONFLICT IGNORE); INSERT INTO t VALUES (1, 1)', rows: [{ a: 2, b: 2 }, { a: 1, b: 3 }], refused: true },
  { name: 'a CHECK', schema: 'CREATE TABLE t (a INTEGER, b, CONSTRAINT "b is small" CHECK (b < 10))', rows: [{ a: 1, b: 1 }, { a: 2, b: 11 }], refused: true },
  { name: 'STRICT columns', schema: 'CREATE TABLE t (i INTEGER, r REAL, t TEXT, a ANY) STRICT', rows: [{ i: '12', r: '1.5', t: 'x', a: '7' }, { i: 3, r: 2, t: 'y', a: -0 }, { i: '-0', r: '-0', t: '-0', a: '-0' }, { i: null, r: null, t: null, a: 1e300 }] },
  { name: 'numbers of a few decimals in STRICT columns', schema: 'CREATE TABLE t (r REAL, a ANY, i INT) STRICT', rows: DECIMALS.map((value, i) => ({ r: value, a: value, i: i % 2 ? 4e9 : i })) },
  { name: 'a decimal a STRICT column refuses', schema: 'CREATE TABLE t (i INTEGER) STRICT', rows: [{ i: 20 }, { i: 20.5 }], refused: true },
  { name: 'a value a STRICT column refuses', schema: 'CREATE TABLE t (i INTEGER, a ANY) STRICT', rows: [{ i: 1, a: 1 }, { i: 'x', a: 2 }], refused: true },
  { name: 'a foreign key met', schema: 'CREATE TABLE p (id INTEGER PRIMARY KEY); INSERT INTO p VALUES (1), (2); CREATE TABLE t (a REFERENCES p, b UNIQUE)', before: ['PRAGMA foreign_keys = ON'], rows: [{ a: 1, b: 1 }, { a: 2, b: 2 }, { a: null, b: 3 }] },
  { name: 'a foreign key not met, before a UNIQUE conflict', schema: 'CREATE TABLE p (id INTEGER PRIMARY KEY); INSERT INTO p VALUES (1); CREATE TABLE t (a REFERENCES p, b UNIQUE)', before: ['PRAGMA foreign_keys = ON'], rows: [{ a: 1, b: 1 }, { a: 7, b: 2 }, { a: 1, b: 1 }], refused: true },
  { name: 'a deferred foreign key not met', schema: 'CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE t (a REFERENCES p DEFERRABLE INITIALLY DEFERRED)', before: ['PRAGMA foreign_keys = ON'], rows: [{ a: 7 }, { a: 8 }] },
  { name: 'a row that refers to a later row of its table', schema: 'CREATE TABLE t (id INTEGER PRIMARY KEY, up REFERENCES T)', before: ['PRAGMA foreign_keys = ON'], rows: [{ id: 1, up: 2 }, { id: 2, up: null }], oneStatement: false },

  // Limits.
  { name: 'a row over the edit limit whose values are not', schema: 'CREATE TABLE t (a, b, c)', rows: [{ a: 'x', b: 'y', c: 'z' }, { a: 'x'.repeat(900), b: 'y'.repeat(900), c: 'z' }], options: { maxEditValueBytes: 1000 } },
  { name: 'a value over the edit limit', schema: 'CREATE TABLE t (a, b)', rows: [{ a: 'x', b: 'y' }, { a: '\u4e2d'.repeat(400), b: 'y' }], options: { maxEditValueBytes: 1000 }, oneStatement: false },
  { name: 'more undo history than allowed', schema: 'CREATE TABLE t (a, b)', rows: count(50, (i) => ({ a: 'x'.repeat(100), b: i })), options: { maxUndoSnapshotBytes: 1000 }, refused: true },
  { name: 'rows that name different columns', schema: "CREATE TABLE t (a, b DEFAULT 'none')", rows: [{ a: 1, b: 2 }, { a: 3 }], oneStatement: false }
];

const render = (value) => {
  if (value === null || value === undefined) return 'NULL';
  if (value instanceof Uint8Array || Object.prototype.toString.call(value) === '[object Uint8Array]') return 'blob ' + Array.from(value).join(',');
  if (typeof value === 'number') return 'number ' + (Object.is(value, -0) ? '-0' : String(value));
  return typeof value + ' ' + JSON.stringify(String(value));
};
const quoted = (name) => '"' + name.replaceAll('"', '""') + '"';

async function trace(open, kase, payload) {
  const table = kase.table ?? 't';
  const { invoke, close } = await open(kase.schema + '; CREATE TABLE unsaved (x);');
  try {
    const query = async (sql) => ((await invoke('runQuery', sql))[0]?.rows ?? []).map((row) => Array.from(row));
    const columns = (await query('SELECT name FROM pragma_table_xinfo(' + "'" + table.replaceAll("'", "''") + "', 'main') WHERE hidden <> 1 ORDER BY cid")).map(([name]) => String(name));
    const cells = columns.map(quoted).map((c) => c + ', typeof(' + c + ') || quote(' + c + ") || ' ' || hex(CAST(" + c + ' AS BLOB))').join(', ');
    const sql = 'SELECT ' + (kase.order ? '' : 'rowid, ') + cells + ' FROM main.' + quoted(table) + ' ORDER BY ' + (kase.order ?? 'rowid');
    const steps = [];
    const step = async (name, run) => {
      let answer;
      try { answer = await run(); } catch (error) { answer = 'refused: ' + String(error?.message ?? error); }
      steps.push([name, JSON.stringify(answer, (_key, value) => (typeof value === 'bigint' ? value + 'n' : value)),
        (await query(sql)).map((row) => row.map(render).join(' | ')).join('\n'),
        JSON.stringify((await query('SELECT count(*) FROM main.unsaved')).map((row) => row.map(String)))]);
      return answer;
    };
    for (const statement of kase.before ?? []) await invoke('runQuery', statement);
    await invoke('runQuery', 'BEGIN');
    await invoke('runQuery', 'INSERT INTO unsaved VALUES (1)');
    const target = await invoke('getImportTarget', table).catch(() => null);
    const answer = await step('import', () => invoke('importRows', table, payload,
      { ...(target ? { expectedSchemaVersion: target.schemaVersion } : {}), ...kase.options }));
    if (typeof answer === 'object') {
      await step('undo', () => invoke('undoHistoryEntry', answer.history.id));
      await step('redo', () => invoke('redoHistoryEntry', answer.history.id));
    }
    return steps;
  } finally {
    await close();
  }
}

/**
 * Run one case. open(schema) answers {invoke(method, ...payload), close()} on
 * a new database; encode is encodeImportRows. Throws an Error naming the first
 * difference; answers what the import answered, for a check of its own.
 */
export async function runImportCase(open, kase, encode) {
  const request = encode(kase.rows, kase.options?.maxEditValueBytes);
  const byRow = await trace(open, kase, kase.rows);
  const asRequest = await trace(open, kase, request ?? kase.rows);
  for (const [index, want] of byRow.entries()) {
    const got = asRequest[index];
    for (const [part, what] of [[1, 'answer'], [2, 'rows'], [3, 'unsaved row']]) {
      if (got?.[part] === (part === 3 && kase.unsavedKept ? '[["1"]]' : want[part])) continue;
      const wantLines = String(want[part]).split('\n');
      const gotLines = String(got?.[part]).split('\n');
      const line = wantLines.findIndex((text, at) => text !== gotLines[at]);
      throw new Error(kase.name + ': the ' + want[0] + ' differs in its ' + what + ' (line ' + line + '): a row at a time ' +
        String(wantLines[line]).slice(0, 600) + '; as one request ' + String(gotLines[line]).slice(0, 600));
    }
  }
  if (asRequest.length !== byRow.length) throw new Error(kase.name + ': ' + asRequest.length + ' steps, not ' + byRow.length);
  for (const [row, cells] of (kase.stored ?? []).entries()) {
    const line = byRow[0][2].split('\n')[row];
    for (const cell of cells) {
      if (!line.includes(' "' + cell + ' ')) throw new Error(kase.name + ': row ' + (row + 1) + ' does not store ' + cell + ': ' + line);
    }
  }
  const refused = byRow[0][1].startsWith('"refused: ');
  if (kase.refused === true && !refused) throw new Error(kase.name + ': the import was not refused');
  return { encoded: request !== null, refused, answer: byRow[0][1] };
}
