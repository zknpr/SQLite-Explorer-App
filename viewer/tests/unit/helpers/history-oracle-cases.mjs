// The engine-side history oracle (viewer/worker/engine-history.js), ported
// from the spike that proved the shape (spike/engine-bulk,
// viewer/scripts/bench/spike/oracle-cases.mjs at a5980ca): the essential cases
// of the history fixes fcaf24e and 8400679, of wasm_worker.test.ts's conflict,
// REAL-zero and ON CONFLICT tests, and a value-fidelity set, as data. One
// runner drives each case through a driver and records a trace, step by step;
// the traces the worker gave before engine-side history (479c706) are frozen
// in tests/unit/fixtures/history-oracle-expected.json, and the unit suite
// (WebAssembly) and the native lane (tjs) hold today's worker to them.
//
// A case: schema SQL, then steps. Rows are named by a column (by), and each
// driver maps names to its own row identity (a rowid, or the worker's pk:
// record id).
//   { edit: name, rows: [[rowName, column, value], ...] }
//   { undo: name } / { redo: name }
//   { del: name, rows: [rowName, ...] }
//   { sql: '...' }            a change outside history
// After every step the driver reads { cols, order } back, exactly.

const SHAPES = [
  ['a UNIQUE column', 'CREATE TABLE t (id INTEGER PRIMARY KEY, code TEXT UNIQUE, note TEXT)'],
  ['a UNIQUE index', 'CREATE TABLE t (id INTEGER PRIMARY KEY, code TEXT, note TEXT); CREATE UNIQUE INDEX t_code ON t(code)'],
  ['a partial UNIQUE index', 'CREATE TABLE t (id INTEGER PRIMARY KEY, code TEXT, note TEXT); CREATE UNIQUE INDEX t_code ON t(code) WHERE code IS NOT NULL'],
  ['a UNIQUE expression index', 'CREATE TABLE t (id INTEGER PRIMARY KEY, code TEXT, note TEXT); CREATE UNIQUE INDEX t_code ON t(lower(code))'],
  ['a TEXT PRIMARY KEY of a rowid table', 'CREATE TABLE t (id INTEGER NOT NULL UNIQUE, code TEXT PRIMARY KEY, note TEXT)'],
  ['a WITHOUT ROWID table', 'CREATE TABLE t (id INTEGER PRIMARY KEY, code TEXT UNIQUE, note TEXT) WITHOUT ROWID']
];
const seedAbc = (schema) => schema + '; ' + (schema.includes('WITHOUT ROWID')
  ? "INSERT INTO t (id, code) VALUES (1, 'a'), (2, 'b'), (3, 'c')"
  : "INSERT INTO t (rowid, id, code) VALUES (1, 1, 'a'), (2, 2, 'b'), (3, 3, 'c')");
const codeNote = { table: 't', by: 'id', cols: ['code', 'note'], order: 'id' };

export const CASES = [];
for (const [shape, schema] of SHAPES) {
  CASES.push({
    name: 'chain a->b, b->c, c->d through ' + shape, schema: seedAbc(schema), ...codeNote,
    steps: [{ edit: 'e', rows: [[3, 'code', 'd'], [2, 'code', 'c'], [1, 'code', 'b']] }, { undo: 'e' }, { redo: 'e' }, { undo: 'e' }]
  });
  CASES.push({
    name: 'swap through a temporary value over two entries, through ' + shape, schema: seedAbc(schema), ...codeNote,
    steps: [{ edit: 'first', rows: [[1, 'code', 'tmp']] }, { edit: 'second', rows: [[2, 'code', 'a'], [1, 'code', 'b']] },
      { undo: 'second' }, { undo: 'first' }, { redo: 'first' }, { redo: 'second' }]
  });
  CASES.push({
    name: 'a row written on both sides of another row, through ' + shape, schema: seedAbc(schema), ...codeNote,
    steps: [{ edit: 'e', rows: [[1, 'note', 'first'], [2, 'code', 'w'], [1, 'code', 'b']] }, { undo: 'e' }, { redo: 'e' }, { undo: 'e' }]
  });
  CASES.push({
    name: 'a chain whose first row is written on both sides of the rest, through ' + shape, schema: seedAbc(schema), ...codeNote,
    steps: [{ edit: 'e', rows: [[1, 'note', 'first'], [3, 'code', 'd'], [2, 'code', 'c'], [1, 'code', 'b']] }, { undo: 'e' }, { redo: 'e' }, { undo: 'e' }]
  });
  CASES.push({
    name: 'a swap whose second step writes a row on both sides of another, through ' + shape, schema: seedAbc(schema), ...codeNote,
    steps: [{ edit: 'first', rows: [[1, 'code', 'tmp']] }, { edit: 'second', rows: [[1, 'note', 'swapped'], [2, 'code', 'a'], [1, 'code', 'b']] },
      { undo: 'second' }, { undo: 'first' }, { redo: 'first' }, { redo: 'second' }]
  });
}
CASES.push({
  name: 'a chain of moved rowids', schema: "CREATE TABLE t (id INTEGER PRIMARY KEY, code TEXT); INSERT INTO t VALUES (1, 'a'), (2, 'b'), (3, 'c')",
  table: 't', by: 'code', cols: ['id', 'code'], order: 'id',
  steps: [{ edit: 'e', rows: [['c', 'id', 4], ['b', 'id', 3], ['a', 'id', 2]] }, { undo: 'e' }, { redo: 'e' }, { undo: 'e' }]
});
for (const suffix of ['', ' WITHOUT ROWID']) {
  const pkTable = 'CREATE TABLE t (code TEXT PRIMARY KEY, note TEXT)' + suffix;
  const keyed = { table: 't', by: 'code', cols: ['code', 'note'], order: 'code' };
  CASES.push({
    name: 'a primary key takes the key another row gave up, the row written on both sides of it' + suffix,
    schema: pkTable + "; INSERT INTO t (code) VALUES ('a'), ('b'), ('c')", ...keyed,
    steps: [{ edit: 'e', rows: [['a', 'note', 'first'], ['b', 'code', 'w'], ['a', 'code', 'b']] }, { undo: 'e' }, { redo: 'e' }, { undo: 'e' }]
  });
  CASES.push({
    name: 'a chain of primary keys whose first row is written on both sides of the rest' + suffix,
    schema: pkTable + "; INSERT INTO t (code) VALUES ('a'), ('b'), ('c')", ...keyed, order: 'note, code',
    steps: [{ edit: 'e', rows: [['a', 'note', '1'], ['c', 'code', 'd'], ['b', 'code', 'c'], ['a', 'code', 'b']] }, { undo: 'e' }, { redo: 'e' }, { undo: 'e' }]
  });
  CASES.push({
    name: 'a row written again where its first write moved its primary key' + suffix,
    schema: pkTable + "; INSERT INTO t (code) VALUES ('a'), ('b')", ...keyed,
    steps: [{ edit: 'e', rows: [['a', 'code', 'z'], ['b', 'note', 'second'], ['a', 'note', 'moved']] }, { undo: 'e' }, { redo: 'e' }, { undo: 'e' }]
  });
  // Not in wasm_worker.test.ts: SQLite sees the order through a two-column
  // CHECK. A WITHOUT ROWID edit writes a row's run as one write; a rowid edit
  // writes a cell at a time and so refuses this batch.
  CASES.push({
    name: 'a run that only holds the CHECK as one write' + suffix,
    schema: 'CREATE TABLE t (id INTEGER PRIMARY KEY, a INTEGER, b INTEGER, CHECK (a < b))' + suffix + '; INSERT INTO t VALUES (1, 1, 2), (2, 3, 4)',
    table: 't', by: 'id', cols: ['a', 'b'], order: 'id',
    // a first: a cell at a time passes through (5, 2), which the CHECK refuses.
    steps: [{ edit: 'e', rows: [[1, 'a', 5], [1, 'b', 6]] }, { undo: 'e' }, { redo: 'e' }, { undo: 'e' }]
  });
}
for (const suffix of ['', ' WITHOUT ROWID']) {
  CASES.push({
    name: 'a REAL zero handed between rows' + suffix,
    schema: 'CREATE TABLE z (id INTEGER PRIMARY KEY, r REAL UNIQUE)' + suffix + '; INSERT INTO z VALUES (1, 0.0), (2, 2.5)',
    table: 'z', by: 'id', cols: ['r'], order: 'id',
    steps: [{ edit: 'e', rows: [[1, 'r', 1.5], [2, 'r', 0]] }, { undo: 'e' }, { redo: 'e' }]
  });
  CASES.push({
    name: 'a negative zero handed between rows, keeping its sign' + suffix,
    schema: 'CREATE TABLE z (id INTEGER PRIMARY KEY, r UNIQUE)' + suffix + '; INSERT INTO z VALUES (1, -0.0), (2, 2.5)',
    table: 'z', by: 'id', cols: ['r'], order: 'id',
    steps: [{ edit: 'e', rows: [[1, 'r', 1.5], [2, 'r', 0]] }, { undo: 'e' }, { redo: 'e' }]
  });
}
const chain = (rows) => ({
  name: 'a ' + rows + '-row chain through a UNIQUE column',
  schema: 'CREATE TABLE t (id INTEGER PRIMARY KEY, code TEXT UNIQUE); WITH RECURSIVE s(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM s WHERE i < ' + rows + ") INSERT INTO t SELECT i, 'k' || i FROM s",
  table: 't', by: 'id', cols: ['code'], order: 'id', summary: "SELECT sum(code = 'k' || id), sum(code = 'k' || (id + 1)) FROM t",
  steps: [{ edit: 'e', rows: Array.from({ length: rows }, (_, i) => [rows - i, 'code', 'k' + (rows - i + 1)]) }, { undo: 'e' }, { redo: 'e' }]
});
CASES.push(chain(2000));
CASES.push({
  name: 'a column-major batch on a table without UNIQUE',
  schema: "CREATE TABLE batch_rows (id INTEGER PRIMARY KEY, label TEXT, n INTEGER); WITH RECURSIVE s(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM s WHERE i < 400) INSERT INTO batch_rows SELECT i, 'row ' || i, i FROM s",
  table: 'batch_rows', by: 'id', cols: ['label', 'n'], order: 'id', summary: "SELECT sum(label = 'row ' || id), sum(n = id), sum(label = 'edited ' || id), sum(n = -id) FROM batch_rows",
  steps: [{ edit: 'e', rows: [...Array.from({ length: 400 }, (_, i) => [i + 1, 'label', 'edited ' + (i + 1)]), ...Array.from({ length: 400 }, (_, i) => [i + 1, 'n', -(i + 1)])] }, { undo: 'e' }, { redo: 'e' }]
});
CASES.push({
  name: 'an undo whose cell changed outside history, then a row that is gone',
  schema: "CREATE TABLE batch_rows (id INTEGER PRIMARY KEY, label TEXT); WITH RECURSIVE s(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM s WHERE i < 30) INSERT INTO batch_rows SELECT i, 'row ' || i FROM s",
  table: 'batch_rows', by: 'id', cols: ['label'], order: 'id',
  steps: [{ edit: 'e', rows: Array.from({ length: 30 }, (_, i) => [i + 1, 'label', 'edited ' + (i + 1)]) },
    { sql: "UPDATE batch_rows SET label = 'outside' WHERE id = 17" }, { undo: 'e' },
    { sql: "UPDATE batch_rows SET label = 'edited 17' WHERE id = 17" }, { sql: 'DELETE FROM batch_rows WHERE id = 30' }, { undo: 'e' }]
});
for (const [stored, outside] of [['0.0', '-0.0'], ['-0.0', '0.0']]) {
  CASES.push({
    name: 'a delete redo whose ' + stored + ' became ' + outside + ' outside history',
    schema: "CREATE TABLE signed (id INTEGER PRIMARY KEY, v); INSERT INTO signed VALUES (1, " + stored + "), (2, 'other')",
    table: 'signed', by: 'id', cols: ['v'], order: 'id',
    steps: [{ del: 'd', rows: [1] }, { undo: 'd' }, { sql: 'UPDATE signed SET v = ' + outside + ' WHERE id = 1' }, { redo: 'd' }]
  });
  CASES.push({
    name: 'a cell undo whose prior ' + stored + ' is restored with its sign, and a redo refused after ' + outside,
    schema: 'CREATE TABLE signed (id INTEGER PRIMARY KEY, v); INSERT INTO signed VALUES (1, ' + stored + "), (2, 'other')",
    table: 'signed', by: 'id', cols: ['v'], order: 'id',
    steps: [{ edit: 'e', rows: [[1, 'v', 'x']] }, { undo: 'e' }, { sql: 'UPDATE signed SET v = ' + outside + ' WHERE id = 1' }, { redo: 'e' }]
  });
}
// A JavaScript edit can write a REAL zero only as -0 (0 is INTEGER); the
// reference worker on WebAssembly stores -0 as INTEGER 0 (page-codec.mjs).
CASES.push({
  name: 'an undo whose -0.0 post state became 0.0 outside history',
  schema: "CREATE TABLE signed (id INTEGER PRIMARY KEY, v); INSERT INTO signed VALUES (1, 'a'), (2, 'b'), (3, 'c')",
  table: 'signed', by: 'id', cols: ['v'], order: 'id',
  steps: [{ edit: 'e', rows: [[1, 'v', -0], [2, 'v', -0], [3, 'v', -0]] }, { sql: 'UPDATE signed SET v = 0.0 WHERE id = 3' }, { undo: 'e' }]
});
for (const suffix of ['', ' WITHOUT ROWID']) {
  CASES.push({
    name: 'a delete and its undo and redo, through a UNIQUE column' + suffix,
    schema: 'CREATE TABLE t (id INTEGER PRIMARY KEY, code TEXT UNIQUE)' + suffix + "; INSERT INTO t VALUES (1, 'a'), (2, 'b'), (3, 'c')",
    table: 't', by: 'id', cols: ['id', 'code'], order: 'id',
    steps: [{ del: 'd', rows: [2, 1] }, { undo: 'd' }, { redo: 'd' }, { undo: 'd' }]
  });
  CASES.push({
    name: 'a delete undo refused when its row identity is taken outside history' + suffix,
    schema: 'CREATE TABLE t (id INTEGER PRIMARY KEY, code TEXT UNIQUE)' + suffix + "; INSERT INTO t VALUES (1, 'a'), (2, 'b')",
    table: 't', by: 'id', cols: ['id', 'code'], order: 'id',
    steps: [{ del: 'd', rows: [1] }, { sql: "INSERT INTO t VALUES (1, 'outside')" }, { undo: 'd' }]
  });
}
for (const clause of ['REPLACE', 'IGNORE']) {
  const replaceTable = 'CREATE TABLE t (id INTEGER PRIMARY KEY, k TEXT UNIQUE ON CONFLICT ' + clause + ", v TEXT); INSERT INTO t VALUES (1, 'x', 'keep'), (2, 'y', 'other')";
  const all = { table: 't', by: 'id', cols: ['id', 'k', 'v'], order: 'id' };
  CASES.push({ name: 'a batch edit that collides under ON CONFLICT ' + clause, schema: replaceTable, ...all, steps: [{ edit: 'e', rows: [[2, 'k', 'x']] }] });
  CASES.push({ name: 'a two-cell batch edit that collides under ON CONFLICT ' + clause, schema: replaceTable, ...all, steps: [{ edit: 'e', rows: [[2, 'v', 'changed'], [2, 'k', 'x']] }] });
  CASES.push({
    name: 'an undo whose old value now collides under ON CONFLICT ' + clause, schema: replaceTable, ...all,
    steps: [{ edit: 'e', rows: [[2, 'k', 'w']] }, { sql: "INSERT INTO t (id, k, v) VALUES (3, 'y', 'external')" }, { undo: 'e' }]
  });
}
CASES.push({
  name: 'a WITHOUT ROWID key edit onto a PRIMARY KEY ON CONFLICT REPLACE key',
  schema: "CREATE TABLE t (k TEXT PRIMARY KEY ON CONFLICT REPLACE, v TEXT) WITHOUT ROWID; INSERT INTO t VALUES ('a', 'keep'), ('b', 'other')",
  table: 't', by: 'k', cols: ['k', 'v'], order: 'k', steps: [{ edit: 'e', rows: [['b', 'k', 'a']] }]
});
CASES.push({
  name: 'a rowid-alias edit onto an INTEGER PRIMARY KEY ON CONFLICT REPLACE key',
  schema: "CREATE TABLE t (id INTEGER PRIMARY KEY ON CONFLICT REPLACE, v TEXT); INSERT INTO t VALUES (1, 'keep'), (2, 'other')",
  table: 't', by: 'v', cols: ['id', 'v'], order: 'id', steps: [{ edit: 'e', rows: [['other', 'id', 1]] }]
});

// A schema NOT NULL ... ON CONFLICT REPLACE / IGNORE on a table with no
// UNIQUE: the set-based path. worker.js writes OR ABORT, so NULL is refused,
// never replaced by the default nor skipped.
for (const clause of ['REPLACE', 'IGNORE']) {
  const notNull = 'CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT NOT NULL ON CONFLICT ' + clause + " DEFAULT 'd', w TEXT); INSERT INTO t VALUES (1, 'a', 'x'), (2, 'b', 'y')";
  const all = { table: 't', by: 'id', cols: ['id', 'v', 'w'], order: 'id' };
  CASES.push({ name: 'NULL into NOT NULL ON CONFLICT ' + clause + ', set based', schema: notNull, ...all, steps: [{ edit: 'e', rows: [[1, 'v', null]] }] });
  CASES.push({ name: 'a batch with NULL into NOT NULL ON CONFLICT ' + clause + ' beside a valid cell', schema: notNull, ...all,
    steps: [{ edit: 'e', rows: [[1, 'w', 'changed'], [2, 'v', null], [1, 'v', 'kept?']] }] });
}
// The ordered path's own guard (the trigger's exact comparison and its
// changes() check): outside changes, a gone row and a zero's sign on tables
// whose written column is UNIQUE, rowid and WITHOUT ROWID.
for (const suffix of ['', ' WITHOUT ROWID']) {
  CASES.push({
    name: 'ordered: an undo whose cell changed outside history, then a row that is gone' + suffix,
    schema: 'CREATE TABLE batch_u (id INTEGER PRIMARY KEY, label TEXT UNIQUE)' + suffix + "; WITH RECURSIVE s(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM s WHERE i < 30) INSERT INTO batch_u SELECT i, 'row ' || i FROM s",
    table: 'batch_u', by: 'id', cols: ['label'], order: 'id',
    steps: [{ edit: 'e', rows: Array.from({ length: 30 }, (_, i) => [i + 1, 'label', 'edited ' + (i + 1)]) },
      { sql: "UPDATE batch_u SET label = 'outside' WHERE id = 17" }, { undo: 'e' },
      { sql: "UPDATE batch_u SET label = 'edited 17' WHERE id = 17" }, { sql: 'DELETE FROM batch_u WHERE id = 30' }, { undo: 'e' },
      { sql: "INSERT INTO batch_u VALUES (30, 'edited 30')" }, { undo: 'e' }, { sql: "UPDATE batch_u SET label = 'changed again' WHERE id = 2" }, { redo: 'e' }]
  });
  for (const [stored, outside] of [['0.0', '-0.0'], ['-0.0', '0.0']]) {
    CASES.push({
      name: 'ordered: a cell undo whose prior ' + stored + ' is restored with its sign, and a redo refused after ' + outside + suffix,
      schema: 'CREATE TABLE signed_u (id INTEGER PRIMARY KEY, v UNIQUE)' + suffix + '; INSERT INTO signed_u VALUES (1, ' + stored + "), (2, 'other')",
      table: 'signed_u', by: 'id', cols: ['v'], order: 'id',
      steps: [{ edit: 'e', rows: [[1, 'v', 'x']] }, { undo: 'e' }, { sql: 'UPDATE signed_u SET v = ' + outside + ' WHERE id = 1' }, { redo: 'e' }]
    });
  }
  CASES.push({
    name: 'ordered: an undo whose -0.0 post state became 0.0 outside history' + suffix,
    schema: 'CREATE TABLE signed_u (id INTEGER PRIMARY KEY, v UNIQUE)' + suffix + "; INSERT INTO signed_u VALUES (1, 'a'), (2, 'b')",
    table: 'signed_u', by: 'id', cols: ['v'], order: 'id',
    steps: [{ edit: 'e', rows: [[1, 'v', -0]] }, { sql: 'UPDATE signed_u SET v = 0.0 WHERE id = 1' }, { undo: 'e' }]
  });
}

/** The class of a refusal, comparable across engines and paths. */
export function outcomeOf(error) {
  if (!error) return 'ok';
  const message = String(error?.message ?? error);
  if (/changed outside SQLite Explorer history/i.test(message)) return 'refused: changed outside history';
  if (/UNIQUE constraint failed/i.test(message)) return 'refused: UNIQUE';
  if (/CHECK constraint failed/i.test(message)) return 'refused: CHECK';
  if (/NOT NULL constraint failed/i.test(message)) return 'refused: NOT NULL';
  if (/no longer exist/i.test(message)) return 'refused: row gone';
  return 'error: ' + message.slice(0, 160);
}

/** Two FNV-1a passes with different seeds: a digest of a long rendering. */
export function digest(text) {
  if (text.length <= 160) return text;
  let a = 0x811c9dc5; let b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x01000193 + 2) >>> 0;
  }
  return 'len=' + text.length + ':' + a.toString(16) + b.toString(16);
}

/** One exact rendering of a read value: storage class and value (sign of zero included). */
export function render(storageClass, value) {
  if (storageClass === 'null') return 'null';
  if (storageClass === 'integer') return 'i:' + BigInt(value).toString();
  if (storageClass === 'real') return 'r:' + (Object.is(value, -0) ? '-0' : String(value));
  // The fidelity reads hand TEXT and BLOB over as hex text, compared as such.
  if (typeof value === 'string') return (storageClass === 'text' ? 's:' : 'b:') + digest(value);
  let hex = '';
  for (const byte of value) hex += (byte < 16 ? '0' : '') + byte.toString(16);
  return 'b:' + hex;
}

export function readSql(kase) {
  if (kase.summary) return kase.summary;
  if (kase.read) return kase.read;
  return 'SELECT ' + kase.cols.map((c) => 'typeof("' + c + '"), "' + c + '"').join(', ') + ' FROM "' + kase.table + '" ORDER BY ' + kase.order;
}

/**
 * Run one case through a driver:
 *   setup(sql), identities(table, by) -> Map(name -> identity), edit(table, cells) -> handle,
 *   undo(handle), redo(handle), del(table, identities) -> handle, sql(sql), read(sql, summary) -> rows of strings
 */
export async function runCase(driver, kase) {
  await driver.setup(kase.schema);
  const handles = new Map();
  const trace = [];
  let names = await driver.identities(kase.table, kase.by);
  for (const step of kase.steps) {
    let error = null;
    let label;
    try {
      if (step.edit) {
        label = 'edit ' + step.edit;
        names = await driver.identities(kase.table, kase.by);
        const cells = step.rows.map(([row, column, value]) => {
          if (!names.has(row)) throw new Error('case names no row ' + row);
          return { rowId: names.get(row), column, value };
        });
        handles.set(step.edit, await driver.edit(kase.table, cells));
      } else if (step.undo) {
        label = 'undo ' + step.undo;
        if (!handles.has(step.undo)) { trace.push({ step: label, outcome: 'skipped: its edit was refused', rows: await driver.read(readSql(kase), Boolean(kase.summary)) }); continue; }
        await driver.undo(handles.get(step.undo));
      } else if (step.redo) {
        label = 'redo ' + step.redo;
        if (!handles.has(step.redo)) { trace.push({ step: label, outcome: 'skipped: its edit was refused', rows: await driver.read(readSql(kase), Boolean(kase.summary)) }); continue; }
        await driver.redo(handles.get(step.redo));
      } else if (step.del) {
        label = 'delete ' + step.del;
        names = await driver.identities(kase.table, kase.by);
        handles.set(step.del, await driver.del(kase.table, step.rows.map((row) => names.get(row))));
      } else if (step.sql) {
        label = 'outside: ' + step.sql.slice(0, 60);
        await driver.sql(step.sql);
      }
    } catch (caught) {
      error = caught;
    }
    trace.push({ step: label, outcome: outcomeOf(error), rows: await driver.read(readSql(kase), Boolean(kase.summary)) });
  }
  return trace;
}

// ----------------------------------------------------------------- fidelity
// Every value class through the encoding and back: the edit stores the new
// value (A), a second edit captures it as a prior (B), and undo B must give
// it back exactly from the history alone; then undo A, redo A, redo B.
// Reads TEXT and BLOB as hex, so the bytes are compared, not a decoding.

const HEX_UPPER = Array.from({ length: 256 }, (_, i) => (i < 16 ? '0' : '') + i.toString(16).toUpperCase());
const hexUpper = (bytes) => { let s = ''; for (const b of bytes) s += HEX_UPPER[b]; return s; };
function utf8(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    let c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) { c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00); i++; }
    }
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return out;
}
/** What the value must store in a typeless column, by worker.js's rules (page-codec.mjs). */
export function expectedRender(value) {
  if (value === null || (typeof value === 'number' && Number.isNaN(value))) return 'null';
  if (typeof value === 'bigint') return 'i:' + value.toString();
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return 'r:-0';
    return Number.isSafeInteger(value) ? 'i:' + value : 'r:' + String(value);
  }
  if (typeof value === 'string') return 's:' + digest(hexUpper(utf8(value)));
  return 'b:' + digest(hexUpper(value));
}
const bigBlob = Uint8Array.from({ length: 1024 * 1024 + 4099 }, (_, i) => (i * 131 + (i >>> 9)) & 255);
// INTEGER as its decimal text: the worker's runQuery answers numbers, and an
// int64 past 2^53 would read back rounded whatever was stored.
const FIDELITY_READ = "SELECT typeof(v), CASE typeof(v) WHEN 'text' THEN hex(CAST(v AS BLOB)) WHEN 'blob' THEN hex(v) WHEN 'integer' THEN CAST(v AS TEXT) ELSE v END FROM fid ORDER BY id";
export const FIDELITY_VALUES = [
  ['NULL', null], ['INTEGER 0', 0], ['INTEGER 1', 1], ['INTEGER -1', -1], ['INTEGER 2^31', 2147483648], ['INTEGER 2^53-1', 9007199254740991],
  ['INTEGER 2^53+1 (bigint)', 9007199254740993n], ['INTEGER -(2^53+1) (bigint)', -9007199254740993n],
  ['INTEGER 2^63-1', 9223372036854775807n], ['INTEGER -2^63', -9223372036854775808n],
  ['REAL 1.5', 1.5], ['REAL 0.1', 0.1], ['REAL -0.1', -0.1], ['REAL pi', Math.PI], ['REAL 1e21 (whole, unsafe)', 1e21],
  ['REAL smallest subnormal', 5e-324], ['REAL largest subnormal', 2.225073858507201e-308], ['REAL smallest normal', 2.2250738585072014e-308],
  ['REAL largest', 1.7976931348623157e308], ['REAL -largest', -1.7976931348623157e308],
  ['REAL +Infinity', Infinity], ['REAL -Infinity', -Infinity], ['REAL -0.0 (new value)', -0], ['NaN', NaN],
  ['TEXT empty', ''], ['TEXT plain', 'plain'], ['TEXT with NUL', 'a\u0000b'], ['TEXT only NUL', '\u0000'],
  ['TEXT emoji', 'emoji \u{1F600} e\u0301'], ['TEXT JSON object', '{"a":1}'], ['TEXT JSON array', '[1,2]'],
  ['TEXT JSON string', '"quoted"'], ['TEXT null', 'null'], ['TEXT 123', '123'], ['TEXT true', 'true'], ['TEXT spaced number', ' 42 '],
  ['TEXT escapes', '\\"\n\t\r\u0001'], ['TEXT lone high surrogate', '\ud800x'], ['TEXT lone low surrogate', 'x\udc00'],
  ['TEXT 100k', 'x'.repeat(100000)],
  ['BLOB empty', new Uint8Array(0)], ['BLOB with zero bytes', Uint8Array.from([0, 1, 255, 0])], ['BLOB over 1 MiB', bigBlob]
];
// Three tables per value: typeless v written set based; v UNIQUE, so the
// ordered trigger path writes it (a cell at a time, NEW.v); and WITHOUT ROWID
// with v UNIQUE, where the units pass the value through max().
const FIDELITY_TABLES = [
  ['', 'CREATE TABLE fid (id INTEGER PRIMARY KEY, v)'],
  [' (ordered)', 'CREATE TABLE fid (id INTEGER PRIMARY KEY, v UNIQUE)'],
  [' (ordered, WITHOUT ROWID)', 'CREATE TABLE fid (id INTEGER PRIMARY KEY, v UNIQUE) WITHOUT ROWID']
];
for (const [suffix, table] of FIDELITY_TABLES) for (const [label, value] of FIDELITY_VALUES) {
  CASES.push({
    name: 'fidelity' + suffix + ': ' + label, fidelity: expectedRender(value),
    schema: table + "; INSERT INTO fid VALUES (1, 'seed')",
    table: 'fid', by: 'id', read: FIDELITY_READ,
    steps: [{ edit: 'A', rows: [[1, 'v', value]] }, { edit: 'B', rows: [[1, 'v', 'other']] }, { undo: 'B' }, { undo: 'A' }, { redo: 'A' }, { redo: 'B' }]
  });
}
// Priors JavaScript cannot write: they reach the history only from the table.
for (const [label, literal] of [['REAL 1.0', '1.0'], ['REAL -0.0', '-0.0'], ['REAL 0.0', '0.0'], ['TEXT with NUL', "CAST(x'610062' AS TEXT)"],
  ['BLOB empty', "x''"], ['INTEGER 2^63-1', '9223372036854775807'], ['REAL 1e308 * 10 (Infinity)', '1e308 * 10'], ['NULL', 'NULL']]) {
  CASES.push({
    name: 'fidelity of a prior: ' + label,
    schema: 'CREATE TABLE fid (id INTEGER PRIMARY KEY, v); INSERT INTO fid VALUES (1, ' + literal + ')',
    table: 'fid', by: 'id', read: FIDELITY_READ,
    steps: [{ edit: 'A', rows: [[1, 'v', 'other']] }, { undo: 'A' }, { redo: 'A' }, { undo: 'A' }]
  });
}
CASES.push({
  name: 'fidelity: affinity conversions read back as stored',
  schema: 'CREATE TABLE typed (id INTEGER PRIMARY KEY, i INTEGER, r REAL, t TEXT, n NUMERIC, b BLOB); INSERT INTO typed (id) VALUES (1), (2)',
  table: 'typed', by: 'id', cols: ['i', 'r', 't', 'n', 'b'], order: 'id',
  steps: [{ edit: 'A', rows: [[1, 'i', '42'], [1, 'r', 3], [1, 't', 5], [1, 'n', '3.0'], [1, 'b', '7'], [2, 'i', 1.5], [2, 'r', '2.5'], [2, 't', 1.25], [2, 'n', '1e3'], [2, 'b', 7]] },
    { edit: 'B', rows: [[1, 'i', 'z'], [1, 'r', 'z'], [1, 't', 'z'], [1, 'n', 'z'], [1, 'b', 'z'], [2, 'i', 'z'], [2, 'r', 'z'], [2, 't', 'z'], [2, 'n', 'z'], [2, 'b', 'z']] },
    { undo: 'B' }, { undo: 'A' }, { redo: 'A' }, { redo: 'B' }]
});
CASES.push({
  name: 'fidelity: a UTF-16le database, NUL-bearing and astral TEXT',
  schema: "PRAGMA encoding = 'UTF-16le'; CREATE TABLE fid (id INTEGER PRIMARY KEY, v); INSERT INTO fid VALUES (1, 'seed'), (2, CAST(x'610062' AS TEXT))",
  table: 'fid', by: 'id', read: FIDELITY_READ,
  steps: [{ edit: 'A', rows: [[1, 'v', 'a\u0000b\u{1F600}'], [2, 'v', 'other']] }, { undo: 'A' }, { redo: 'A' }, { undo: 'A' }]
});
