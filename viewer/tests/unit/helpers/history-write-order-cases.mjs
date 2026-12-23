/**
 * The ordered write of engine-side history (engine-history.js orderedPass),
 * watched from inside SQLite: every table here has triggers that log each
 * write as it happens (the row before it, the row after it, and each column
 * its UPDATE names), or a UNIQUE index, a CHECK or a key chain that takes one
 * order of the writes and refuses another. A batch arrives in each of the
 * shapes the ordered write tells apart: whole rows, whole columns, runs of
 * some columns, rows with cells missing, cells in no order.
 *
 * The app refuses an edit that would run an UPDATE trigger, as SQLite's own
 * compiled UPDATE tells it (worker.js checkUpdateProgram). The two runners cut
 * the triggers' programs out of that answer (withoutTriggerPrograms), and
 * nothing else: the write is then the shipped one, with the triggers running.
 *
 * Each case is an edit, its undo and redo, and what the engine answered, the
 * log and the whole table after every step. The traces of the worker before
 * its unit queries were split by shape (2b866fb) are frozen in
 * fixtures/history-write-order-expected.json: the same writes, in the same
 * order, on both engines. engine_history_write_order.test.ts runs them on
 * WebAssembly, scripts/lib/native-history-write-order.mjs in the native lane.
 */
import { digest } from './history-oracle-cases.mjs';

/** The probe whose answer the runners cut. */
export const UPDATE_PROBE = /^EXPLAIN UPDATE OR ABORT /;
/** An EXPLAIN answer's own program, without the trigger programs listed after it; opcode(row) names a row's opcode. */
export function withoutTriggerPrograms(rows, opcode) {
  const next = rows.findIndex((row, i) => i > 0 && opcode(row) === 'Init');
  return next === -1 ? rows : rows.slice(0, next);
}

/** One stored value, exactly: its class, its text, and a zero's sign. */
const shown = (v) => "typeof(" + v + ") || ':' || quote(" + v + ") || CASE WHEN typeof(" + v + ") = 'real' AND " + v + " = 0 THEN (CASE WHEN atan2(" + v + ", -1.0) < 0 THEN '-' ELSE '+' END) ELSE '' END";
const shownRow = (columns, alias) => 'concat_ws(\'|\', ' + columns.map((c) => shown(alias + c)).join(', ') + ')';

const TYPES = ['TEXT', 'INTEGER', 'REAL', '', 'NUMERIC'];
const valueColumns = (C) => Array.from({ length: C }, (_, c) => 'c' + c);

/** Values of every class, in turn: conversions by the columns' types included. (-0 has a case of its own: the engines store it differently.) */
const VALUES = [null, 0, 'text', 1.5, '42', 9007199254740993n, '', '-0.0', '1e3', 0.1, 'Ünï \u{1F600}', new Uint8Array([0, 255, 7]), '3.0', -7, 1e300];
const LITERALS = ['NULL', '0.0', "'old'", '-0.0', '7', "x'00ff'", '2.5', "''", '9223372036854775807', "'12'", '-1.25'];
const valueAt = (r, c) => VALUES[(r * 5 + c * 3 + (r * c) % 7) % VALUES.length];
const literalAt = (r, c) => LITERALS[(r * 3 + c * 7 + (r * c) % 5) % LITERALS.length];

/** The triggers: every write's row before and after it, and each column the UPDATE names. */
function logTriggers(all, written) {
  return 'CREATE TABLE log (n INTEGER PRIMARY KEY, what TEXT); ' +
    "CREATE TRIGGER t_before BEFORE UPDATE ON t BEGIN INSERT INTO log(what) VALUES ('before ' || " + shownRow(all, 'OLD.') + "); END; " +
    "CREATE TRIGGER t_after AFTER UPDATE ON t BEGIN INSERT INTO log(what) VALUES ('after ' || " + shownRow(all, 'NEW.') + "); END; " +
    written.map((c) => 'CREATE TRIGGER t_of_' + c + ' AFTER UPDATE OF ' + c + " ON t BEGIN INSERT INTO log(what) VALUES ('" + c + "'); END").join('; ');
}

/** A table of R rows named by tag r0, r1, ... and C value columns: a rowid table, or WITHOUT ROWID under a two-member key. */
function table(kind, R, C, { log = true, cell = literalAt } = {}) {
  const values = valueColumns(C);
  const declared = values.map((c, i) => c + ' ' + TYPES[i % TYPES.length]).join(', ');
  const all = kind === 'rowid' ? ['id', 'tag', ...values] : ['a', 'b', 'tag', ...values];
  const rows = Array.from({ length: R }, (_, r) => '(' + [
    ...(kind === 'rowid' ? [r + 1] : ["'" + (r % 2 ? 'Key' : 'key') + (r % 3) + "'", r + 1]),
    "'r" + r + "'", ...values.map((_, c) => cell(r, c))
  ].join(', ') + ')').join(', ');
  return {
    table: 't', columns: all,
    schema: (kind === 'rowid'
      ? 'CREATE TABLE t (id INTEGER PRIMARY KEY, tag TEXT, ' + declared + ')'
      : 'CREATE TABLE t (a TEXT COLLATE NOCASE, b INTEGER, tag TEXT, ' + declared + ', PRIMARY KEY (a, b)) WITHOUT ROWID') +
      '; INSERT INTO t VALUES ' + rows + (log ? '; ' + logTriggers(all, values.slice(0, 8)) : '')
  };
}

/** The order a batch names its cells in: (R, C) -> [[row, column], ...]. */
const grid = (R, C) => Array.from({ length: R * C }, (_, i) => [Math.floor(i / C), i % C]);
export const SHAPES = {
  'row by row': grid,
  'row by row, the last row first': (R, C) => grid(R, C).map(([r, c]) => [R - 1 - r, c]),
  'row by row, every other row from its last column': (R, C) => grid(R, C).map(([r, c]) => [r, r % 2 ? C - 1 - c : c]),
  'column by column': (R, C) => grid(C, R).map(([c, r]) => [r, c]),
  'column by column, two columns at a time': (R, C) => Array.from({ length: Math.ceil(C / 2) }, (_, p) => grid(R, 2).map(([r, c]) => [r, 2 * p + c])).flat().filter(([, c]) => c < C),
  'column by column, then row by row': (R, C) => [...grid(2, R).map(([c, r]) => [r, c]), ...grid(R, C - 2).map(([r, c]) => [r, c + 2])],
  'row by row, some cells missing': (R, C) => grid(R, C).filter(([r, c]) => (r * 7 + c * 3) % 5 !== 1),
  'row by row, the last cell missing': (R, C) => grid(R, C).slice(0, -1),
  'column by column, some cells missing': (R, C) => grid(C, R).map(([c, r]) => [r, c]).filter(([r, c]) => (r * 7 + c * 3) % 5 !== 1),
  'in no order': (R, C) => {
    const cells = grid(R, C);
    for (let i = cells.length - 1, x = 12345; i > 0; i--) {
      x = (x * 1103515245 + 12345) % 2147483648;
      const j = x % (i + 1);
      [cells[i], cells[j]] = [cells[j], cells[i]];
    }
    return cells;
  }
};

const edit = (cells, value = valueAt) => ({ edit: cells.map(([r, c]) => ['r' + r, typeof c === 'number' ? 'c' + c : c, value(r, c)]) });
const THERE_AND_BACK = [{ undo: true }, { redo: true }, { undo: true }, { redo: true }];
const NAMES = { rowid: 'a rowid table', keyed: 'a WITHOUT ROWID table' };

export const WRITE_ORDER_CASES = [];
for (const kind of ['rowid', 'keyed']) {
  const on = ' on ' + NAMES[kind];
  // 12 rows of 5 columns: at most 64 cells, an entry in the shared tables.
  for (const [shape, cellsOf] of Object.entries(SHAPES)) {
    WRITE_ORDER_CASES.push({ name: shape + on, ...table(kind, 12, 5), steps: [edit(cellsOf(12, 5)), ...THERE_AND_BACK] });
  }
  // Past 64 cells: an entry in a table of its own.
  for (const shape of ['row by row', 'column by column', 'row by row, some cells missing', 'in no order']) {
    WRITE_ORDER_CASES.push({ name: shape + ', 40 rows' + on, ...table(kind, 40, 7), steps: [edit(SHAPES[shape](40, 7)), ...THERE_AND_BACK] });
  }
  // Few rows, one column, and SQLite's join limit from both sides.
  for (const [R, C] of [[1, 5], [3, 4], [9, 3], [10, 3], [12, 1], [11, 2], [11, 59], [11, 60], [11, 61], [11, 64], [11, 65]]) {
    WRITE_ORDER_CASES.push({ name: R + ' rows of ' + C + ' columns, row by row' + on, ...table(kind, R, C), steps: [edit(grid(R, C)), { undo: true }, { redo: true }] });
  }
  WRITE_ORDER_CASES.push({ name: '11 rows of 61 columns, column by column' + on, ...table(kind, 11, 61), steps: [edit(SHAPES['column by column'](11, 61)), { undo: true }, { redo: true }] });
  // A key of 20 members: whole rows of it, past the depth SQLite takes a join's terms at.
  if (kind === 'keyed') {
    const members = Array.from({ length: 20 }, (_, i) => 'k' + i);
    const values = valueColumns(50);
    WRITE_ORDER_CASES.push({
      name: '11 rows of 50 columns under a key of 20 members', table: 't', columns: ['tag', ...members, ...values],
      schema: 'CREATE TABLE t (tag TEXT, ' + [...members, ...values].join(', ') + ', PRIMARY KEY (' + members.join(', ') + ')) WITHOUT ROWID; INSERT INTO t VALUES ' +
        Array.from({ length: 11 }, (_, r) => "('r" + r + "', " + [...members.map((_, i) => (i === 19 ? r : i)), ...values.map((_, c) => literalAt(r, c))].join(', ') + ')').join(', '),
      steps: [edit(grid(11, 50)), { undo: true }, { redo: true }]
    });
  }
  // With statistics, and in a UTF-16 database.
  const analyzed = table(kind, 40, 5);
  WRITE_ORDER_CASES.push({ name: 'row by row, analyzed' + on, ...analyzed, schema: analyzed.schema + '; ANALYZE', steps: [edit(grid(40, 5)), ...THERE_AND_BACK] });
  const wide = table(kind, 12, 5);
  WRITE_ORDER_CASES.push({ name: 'row by row, UTF-16' + on, ...wide, schema: "PRAGMA encoding = 'UTF-16le'; " + wide.schema, steps: [edit(grid(12, 5)), ...THERE_AND_BACK] });
  WRITE_ORDER_CASES.push({ name: 'negative zeros, row by row' + on, ...table(kind, 12, 5), steps: [edit(grid(12, 5), () => -0), ...THERE_AND_BACK] });

  for (const shape of ['row by row', 'column by column', 'row by row, some cells missing']) {
    const cells = SHAPES[shape](12, 5);
    const base = table(kind, 12, 5);
    // The guard: a cell changed, a zero's sign changed, a row gone; refused with nothing written, and applied once all is back.
    WRITE_ORDER_CASES.push({
      name: 'refused after a change outside history, ' + shape + on, ...base,
      steps: [edit(cells, (r, c) => (r === 4 && c === 3 ? 1.5 : valueAt(r, c))),
        { sql: "UPDATE t SET c3 = 'outside' WHERE tag = 'r4'" }, { undo: true }, { sql: "UPDATE t SET c3 = 1.5 WHERE tag = 'r4'" },
        { sql: "CREATE TABLE gone AS SELECT * FROM t WHERE tag = 'r7'" }, { sql: "DELETE FROM t WHERE tag = 'r7'" }, { undo: true },
        { sql: 'INSERT INTO t SELECT * FROM gone' }, { undo: true },
        { sql: "UPDATE t SET c0 = 'outside' WHERE tag = 'r11'" }, { redo: true }]
    });
    WRITE_ORDER_CASES.push({
      name: "refused after a zero's sign changed, " + shape + on, ...table(kind, 12, 5, { cell: (r, c) => (c === 3 ? (r % 2 ? '-0.0' : '0.0') : literalAt(r, c)) }),
      steps: [edit(cells), { undo: true }, { sql: "UPDATE t SET c3 = -0.0 WHERE tag = 'r6'" }, { redo: true }, { sql: "UPDATE t SET c3 = 0.0 WHERE tag = 'r6'" }, { redo: true }]
    });
    // A trigger that stops the writes says after how many of them; one that skips a write is a refusal.
    const stop = "CREATE TRIGGER stop BEFORE UPDATE OF c2 ON t WHEN OLD.tag = 'r5' BEGIN SELECT RAISE(ABORT, 'stopped after ' || (SELECT count(*) FROM log)); END";
    WRITE_ORDER_CASES.push({ name: 'an edit a trigger stops, ' + shape + on, ...base, schema: base.schema + '; ' + stop, steps: [edit(cells)] });
    WRITE_ORDER_CASES.push({ name: 'a replay a trigger stops, ' + shape + on, ...base, steps: [edit(cells), { sql: stop }, { undo: true }, { sql: 'DROP TRIGGER stop' }, { undo: true }, { sql: stop }, { redo: true }] });
    WRITE_ORDER_CASES.push({
      name: 'a replay whose write a trigger skips, ' + shape + on, ...base,
      steps: [edit(cells), { sql: "CREATE TRIGGER skip BEFORE UPDATE OF c2 ON t WHEN OLD.tag = 'r5' BEGIN SELECT RAISE(IGNORE); END" }, { undo: true }, { sql: 'DROP TRIGGER skip' }, { undo: true }]
    });
    // The triggers come after the edit.
    const quiet = table(kind, 12, 5, { log: false });
    if (kind === 'keyed') WRITE_ORDER_CASES.push({
      name: 'a replay under triggers made after the edit, ' + shape + on, ...quiet,
      steps: [edit(cells), ...logTriggers(base.columns, valueColumns(5)).split(/(?<=END); |(?<=TEXT\)); /).map((sql) => ({ sql })), { undo: true }, { redo: true }]
    });
    // A UNIQUE column whose values move down a row, from the last row (each value free when it is taken) and from the first (none is).
    for (const [first, up] of [['last', true], ['first', false]]) {
      const unique = table(kind, 12, 5, { cell: (r, c) => (c === 1 ? String(100 + r) : literalAt(r, c)) });
      WRITE_ORDER_CASES.push({
        name: 'UNIQUE values handed down a row, the ' + first + ' row first, ' + shape + on, ...unique, schema: unique.schema + '; CREATE UNIQUE INDEX t_c1 ON t(c1)',
        steps: [edit(cells.map(([r, c]) => [up ? 11 - r : r, c]), (r, c) => (c === 1 ? 101 + r : valueAt(r, c))), ...THERE_AND_BACK]
      });
    }
    // A CHECK over two columns: holds after each cell, after each run, or only after the row.
    for (const [columns, rises] of [[['lo', 'hi'], false], [['hi', 'lo'], true]]) {
      const key = kind === 'rowid' ? 'id INTEGER PRIMARY KEY, tag TEXT, lo INTEGER, hi INTEGER, CHECK (lo < hi)' : 'a TEXT, b INTEGER, tag TEXT, lo INTEGER, hi INTEGER, CHECK (lo < hi), PRIMARY KEY (a, b)';
      const all = kind === 'rowid' ? ['id', 'tag', 'lo', 'hi'] : ['a', 'b', 'tag', 'lo', 'hi'];
      WRITE_ORDER_CASES.push({
        name: 'a CHECK between two columns, ' + (rises ? 'the higher written first, ' : 'the lower written first, ') + shape + on, table: 't', columns: all,
        schema: 'CREATE TABLE t (' + key + ')' + (kind === 'rowid' ? '' : ' WITHOUT ROWID') + '; INSERT INTO t VALUES ' +
          Array.from({ length: 12 }, (_, r) => '(' + (kind === 'rowid' ? r + 1 : "'k', " + r) + ", 'r" + r + "', 1, 2)").join(', ') + '; ' + logTriggers(all, ['lo', 'hi']),
        steps: [edit(SHAPES[shape](12, 2).map(([r, c]) => [r, columns[c]]), (r, c) => (c === 'lo' ? 5 : 6)), ...THERE_AND_BACK]
      });
    }
    // Rows whose key the batch writes: moved apart, and each onto the key the row after it gave up.
    const keys = kind === 'rowid' ? ['id'] : ['b', 'a'];
    for (const written of kind === 'rowid' ? [['id', 'c0', 'c1'], ['c0', 'id', 'c1']] : [['b', 'c0', 'c1'], ['c0', 'b', 'a', 'c1'], ['c0', 'c1', 'a']]) {
      for (const [how, moved] of [['moved apart', (r) => 1000 + 7 * r], ['handed down a row', (r) => r + 2]]) {
        const start = table(kind, 12, 3);
        WRITE_ORDER_CASES.push({
          name: 'keys ' + how + ' (' + written.join(', ') + '), ' + shape + on, ...start,
          steps: [edit(SHAPES[shape](12, written.length).map(([r, c]) => [11 - r, written[c]]),
            (r, c) => (c === keys[0] ? moved(r) : c === keys[1] ? 'moved' : valueAt(r, Number(c.slice(1))))), ...THERE_AND_BACK]
        });
      }
    }
  }
}

export const LATER_INDEX_SCHEMA = 'CREATE TABLE t (id INTEGER PRIMARY KEY, c0 TEXT, c1 TEXT, c2 TEXT)';

/**
 * An edit of a table whose writes nothing orders, then a UNIQUE index made in
 * the console, which orders its undo and redo: both still find the edit's
 * cells, and still refuse one changed since. In each shape, in a shared history
 * table and in one of its own. Calls check(name, got, want) for each step.
 */
export async function runLaterIndexCases(invoke, encodeCellEdits, check) {
  const all = async () => (await invoke('runQuery', "SELECT group_concat(concat_ws(',', id, c0, c1, c2), ' ' ORDER BY id) FROM t"))[0].rows[0][0];
  for (const [shape, cellsOf] of Object.entries(SHAPES)) {
    for (const R of [4, 90]) {
      const name = shape + ', ' + R + ' rows';
      await invoke('runQuery', 'DROP INDEX IF EXISTS later; DELETE FROM t; INSERT INTO t WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ' + R + ") SELECT i, 'a' || i, 'b' || i, 'c' || i FROM n");
      const before = await all();
      const edits = cellsOf(R, 3).map(([r, c]) => ({ rowId: r + 1, column: 'c' + c, value: 'new ' + r + '/' + c }));
      const { history } = await invoke('updateCellBatch', 't', encodeCellEdits('t', edits), null, null, null, null, null);
      const after = await all();
      await invoke('runConsole', 'CREATE UNIQUE INDEX later ON t(c0)', {});
      const step = async (method) => {
        try { await invoke(method, history.id); } catch (error) { return String(error?.message ?? error); }
        return all();
      };
      check(name + ', undone', await step('undoHistoryEntry'), before);
      check(name + ', redone', await step('redoHistoryEntry'), after);
      const { rowId, column } = edits[edits.length - 1];
      await invoke('runQuery', 'UPDATE t SET ' + column + " = 'since' WHERE id = " + rowId);
      const since = await all();
      check(name + ', a cell changed since', /changed outside SQLite Explorer history/.test(await step('undoHistoryEntry')), true);
      check(name + ', nothing written by the refusal', await all(), since);
    }
  }
}

/**
 * Run one case through invoke(method, ...payload), which answers the method's
 * data or throws with the worker's message; the schema is already in place.
 * Answers the trace: [step, outcome, log, table] for every step, the log being
 * what that step wrote.
 */
export async function runWriteOrderCase(invoke, kase, encodeCellEdits) {
  const read = async (sql) => String((await invoke('runQuery', sql))[0]?.rows?.[0]?.[0] ?? '');
  const logged = async () => (Number(await read("SELECT count(*) FROM sqlite_schema WHERE name = 'log'")) === 0 ? 'no log'
    : digest(await read("SELECT count(*) || ':' || coalesce(group_concat(what, char(10) ORDER BY n), '') FROM log")));
  const page = await invoke('fetchTableData', kase.table, { columns: ['rowid', 'tag'], limit: 1000, offset: 0 });
  const at = new Map(page.rows.map((row) => [row[1], row[0]]));
  const trace = [];
  let id = null;
  for (const step of kase.steps) {
    const name = Object.keys(step)[0];
    let outcome = 'ok';
    try {
      if (name === 'edit') {
        const answer = await invoke('updateCellBatch', kase.table, encodeCellEdits(kase.table, step.edit.map(([row, column, value]) => ({ rowId: at.get(row), column, value }))), null, null, null, null, null);
        id = answer.history.id;
        outcome = 'ok ' + digest(JSON.stringify([answer.history.cells, answer.history.rows, answer.history.bytes, answer.moved], (_, v) => (typeof v === 'bigint' ? String(v) : v)));
      } else if (name === 'sql') await invoke('runQuery', step.sql);
      else await invoke(name === 'undo' ? 'undoHistoryEntry' : 'redoHistoryEntry', id);
    } catch (error) {
      outcome = String(error?.message ?? error).slice(0, 200);
    }
    trace.push([name, outcome, await logged(), digest(await read('SELECT group_concat(' + shownRow(kase.columns, '') + ', char(10) ORDER BY tag) FROM t'))]);
    if (await logged() !== 'no log') await invoke('runQuery', 'DELETE FROM log');
    if (name === 'edit' && id === null) break;
  }
  return trace;
}
