/**
 * What the grid reads of a table, page by page, on both engines: every page a
 * keyset seek answers must be the page OFFSET answers, whichever way the walk
 * reached it.
 *
 * Shared by table_reads.test.ts (WebAssembly) and the native lane
 * (scripts/lib/native-table-reads.mjs). An engine is {invoke, page, transports}:
 * invoke(method, ...payload) answers the method's data, page(table, options)
 * answers fetchTableData's page as rows, whatever options.pageTransport carried
 * it, and transports lists the values of pageTransport the engine's host sends.
 * WebAssembly's also has scans(), the COUNT(*) statements run so far.
 */
import { formatCellValueAsText, parseGridInputValue, storedEditValue } from '../../../core/ui/modules/utils.js';
import { encodeRowIds } from '../../../src/core/history-codec.ts';
import { resultCsv } from '../../../src/core/sql-workspace.ts';
import { WIDE_ROW_CASES } from './wide-row-cases.mjs';

const expect = (condition, message) => { if (!condition) throw new Error(message); };
const show = (value) => String(JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? `${item}n` : item))).slice(0, 300);

const ROWS = 53;
const PAGE = 7;
/** The visible columns of the walked tables; all but the first can be sorted by. */
const COLUMNS = ['id', 's', 'n', 'u', 'x'];
const row = "i, CASE WHEN i % 9 = 0 THEN NULL ELSE 'v' || (i % 6) END, CASE i % 5 WHEN 0 THEN NULL WHEN 1 THEN i % 4 WHEN 2 THEN (i % 3) + 0.5 ELSE i % 7 END, " +
  "CASE i % 6 WHEN 0 THEN NULL WHEN 1 THEN x'0' || (i % 3) WHEN 2 THEN '' || (i % 4) ELSE i % 5 END, 'x' || (i * 31 % 53)";

/**
 * Ties, NULLs and every storage class under each sort, by an index (s, u) and
 * without one (n, x): with an INTEGER PRIMARY KEY, whose name SQLite gives an
 * unaliased rowid, and without one.
 */
export const TABLE_READ_SCHEMA = ['alias', 'plain'].map((table) =>
  `CREATE TABLE ${table} (id INTEGER${table === 'alias' ? ' PRIMARY KEY' : ''}, s TEXT, n REAL, u, x TEXT);` +
  `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ${ROWS}) INSERT INTO ${table} SELECT ${row.replace("x'0' || (i % 3)", "CAST('b' || (i % 3) AS BLOB)")} FROM c;` +
  `CREATE INDEX ${table}_s ON ${table}(s); CREATE INDEX ${table}_u ON ${table}(u);`).join('') +
  'CREATE TABLE far (id INTEGER PRIMARY KEY, s TEXT);' +
  "INSERT INTO far VALUES (9007199254740993, 'b'), (9007199254740995, 'a'), (3, 'c'), (-9007199254740993, 'd');";

const request = (columns, options) => ({
  columns: ['rowid', ...columns], globalFilterColumns: columns, orderDir: 'ASC', filters: [], ...options
});

/** Walks every page forward, from the last back to the first, and each again in place. */
async function walkSortedPages(engine, table, sort, expected) {
  const label = `${table} ${show(sort)}`;
  const page = (options) => engine.page(table, request(COLUMNS, { limit: PAGE, pageSize: PAGE, offset: 0, ...sort, ...options }));
  const pages = [];
  do pages.push((await page({ offset: pages.length * PAGE })).rows.map(show)); while (pages.at(-1).length === PAGE);
  const count = pages.length;
  const rows = pages.flat().length;
  expect(rows === new Set(pages.flat()).size && (expected ?? rows) === rows && rows % PAGE > 0 && count > 2,
    `${label}: the OFFSET pages hold ${rows} rows`);
  const same = (answer, index, how) => {
    expect(answer.headers[0] === 'rowid', `${label}: ${how} page ${index} is headed ${show(answer.headers)}`);
    expect(show(answer.rows.map(show)) === show(pages[index]) && answer.rows.length === pages[index].length,
      `${label}: ${how} page ${index} is ${show(answer.rows)} and by OFFSET ${show(pages[index])}`);
    expect(answer.keysetAnchors?.first && answer.keysetAnchors?.last, `${label}: ${how} page ${index} has the anchors ${show(answer.keysetAnchors)}`);
    return answer;
  };
  // A seek is asked for at an OFFSET past every row, so one that fell back is empty.
  const seek = (keyset) => page({ offset: 1e6, keyset });
  let at = same(await seek({ mode: 'first' }), 0, 'first');
  for (let index = 1; index < count; index++) at = same(await seek({ mode: 'after', anchor: at.keysetAnchors.last }), index, 'after');
  at = same(await seek({ mode: 'last', lastPageRowCount: rows - (count - 1) * PAGE }), count - 1, 'last');
  for (let index = count - 2; index >= 0; index--) {
    at = same(await seek({ mode: 'before', anchor: at.keysetAnchors.first }), index, 'before');
    same(await seek({ mode: 'atOrAfter', anchor: at.keysetAnchors.first }), index, 'atOrAfter');
  }
}

/** What an unfiltered count reads: tables with a trigger, a cascade and no rowid, and what is no table. */
export const TABLE_COUNT_SCHEMA = 'CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); CREATE TABLE child (id INTEGER PRIMARY KEY AUTOINCREMENT, t REFERENCES t(id) ON DELETE CASCADE);' +
  'CREATE TABLE audit (n); CREATE TABLE src (id INTEGER PRIMARY KEY, v TEXT); CREATE TRIGGER src_insert AFTER INSERT ON src BEGIN INSERT INTO audit VALUES (1), (2); END;' +
  'CREATE TABLE own (id INTEGER PRIMARY KEY, v TEXT); CREATE VIEW seen AS SELECT * FROM own;' +
  'CREATE TABLE wr (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID;' +
  "WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 10) INSERT INTO t SELECT i, 'v' || i FROM c;" +
  "INSERT INTO child (t) SELECT id FROM t UNION ALL SELECT id FROM t; INSERT INTO wr SELECT 'k' || id, v FROM t; INSERT INTO own SELECT * FROM t;";

/** Asks for a table's count, as the grid does when it holds none, and again: both must be rows. */
export async function expectCount(engine, table, rows, when) {
  for (const time of ['first', 'second']) {
    const answer = await engine.invoke('fetchTableCount', table, { columns: ['id'], filters: [] });
    expect(answer.count === rows && answer.isExact === true, `${table} ${when}: the ${time} count is ${show(answer)}, not ${rows}`);
  }
}
/** The refusal a call answers, or what it answered instead. */
const refusalOf = (call) => call.then((answer) => `no refusal but ${show(answer?.rows ?? answer?.contentChunks ?? answer)}`, (error) => String(error?.message ?? error));

const NAMES = ['a"b', 'a`b', '`', 'a]b', '[x]', 'Order', 'stra\u00dfe', '\ufeffmark', 'with space', '?1', 'k0'];
const quoted = (name) => `"${name.replaceAll('"', '""')}"`;
const latinTableSql = Array.from('CREATE TABLE latin (id INTEGER PRIMARY KEY, stra\u00dfe REAL)', (char) => char.charCodeAt(0).toString(16).padStart(2, '0')).join('');
/** Reads that name a column. SQLite takes a double-quoted name no column has for a string: such a read must be refused instead. */
const COLUMN_NAME_CASES = [
  {
    name: 'a read that names a column the table does not have is refused, by that name',
    schema: "CREATE TABLE t (id INTEGER PRIMARY KEY, kept TEXT); INSERT INTO t VALUES (1, 'gone'), (2, 'b');" +
      "CREATE TABLE k (id TEXT PRIMARY KEY, kept TEXT) WITHOUT ROWID; INSERT INTO k VALUES ('gone', 'gone'); CREATE VIEW v AS SELECT * FROM t;",
    async run(engine) {
      const wrong = [];
      const refuses = async (what, call) => {
        const refusal = await refusalOf(call);
        // A sorted read names it with its table.
        if (!/no such column: (\w+\.)*gone$/.test(refusal)) wrong.push(`${what}: ${refusal}`);
      };
      for (const table of ['t', 'k', 'v']) {
        const columns = (names) => (table === 'v' ? names : ['rowid', ...names]);
        for (const pageTransport of engine.transports) {
          const page = (options) => engine.page(table, { columns: columns(['id', 'kept']), limit: 10, offset: 0, filters: [], pageTransport, ...options });
          const by = `${table} by ${pageTransport ?? 'rows'}`;
          expect((await page({ orderBy: 'kept', globalFilter: 'gone' })).rows.length === 1, `${by}: the control page is not one row`);
          await refuses(`${by}, a page`, page({ columns: columns(['id', 'gone']) }));
          await refuses(`${by}, a filter`, page({ filters: [{ column: 'gone', value: 'on' }] }));
          await refuses(`${by}, a search`, page({ globalFilter: 'on', globalFilterColumns: ['kept', 'gone'] }));
          await refuses(`${by}, a sort`, page({ orderBy: 'gone' }));
        }
        const count = (options) => engine.invoke('fetchTableCount', table, { columns: ['id', 'kept'], filters: [], ...options });
        await refuses(`${table}, a filtered count`, count({ filters: [{ column: 'gone', value: 'on' }] }));
        await refuses(`${table}, a searched count`, count({ globalFilter: 'on', globalFilterColumns: ['kept', 'gone'] }));
        for (const format of ['csv', 'json', 'sql']) {
          for (const utf8Chunks of [false, true]) {
            await refuses(`${table}, an export as ${format}`, engine.invoke('exportTable', { table }, ['id', 'gone'], {}, {}, { format, utf8Chunks }));
          }
        }
      }
      await refuses('a cell\'s size', engine.invoke('getCellMetadata', { table: 't', rowId: 1, column: 'gone' }));
      await refuses('a cell\'s value', engine.invoke('openCellReadSession', { table: 't', rowId: 1, column: 'gone' }));
      await refuses('an edit', engine.invoke('updateCell', 't', 1, 'gone', 'x'));
      expect(wrong.length === 0, wrong.join('; '));
    }
  },
  {
    name: 'a column whose name is not UTF-8 is refused with the reason, and the console reads it',
    // The table's text in Latin-1, as an old program may have written it.
    schema: "CREATE TABLE latin (id INTEGER PRIMARY KEY, street REAL); INSERT INTO latin VALUES (1, 9.5); PRAGMA writable_schema = ON;" +
      `UPDATE sqlite_schema SET sql = CAST(X'${latinTableSql}' AS TEXT) WHERE name = 'latin'; PRAGMA writable_schema = OFF;`,
    async run(engine) {
      const name = (await engine.invoke('getTableInfo', 'latin'))[1].identifier;
      for (const [what, call] of [
        ['a page', () => engine.page('latin', { columns: ['rowid', 'id', name], limit: 10, offset: 0, filters: [] })],
        ['an export', () => engine.invoke('exportTable', { table: 'latin' }, ['id', name], {}, {}, { format: 'csv' })]
      ]) {
        const refusal = await refusalOf(call());
        expect(/^no such column: .*encoding other than UTF-8.*SELECT \*/.test(refusal), `${what}: ${refusal}`);
      }
      const read = await engine.invoke('runConsole', 'SELECT * FROM latin', {});
      expect(show(read.results[0].rows) === '[[1,9.5]]', `the console: ${show(read.results)}`);
    }
  },
  {
    name: 'a column is read, searched, sorted and exported by whatever name it has',
    schema: `CREATE TABLE t (id INTEGER PRIMARY KEY, ${NAMES.map(quoted).join(', ')}); INSERT INTO t VALUES (1, ${NAMES.map((_, i) => `'one${i}'`).join(', ')}), ` +
      `(2, ${NAMES.map((_, i) => `'two${i}'`).join(', ')}); CREATE VIEW v AS SELECT * FROM t; CREATE TABLE k (${NAMES.map(quoted).join(', ')}, PRIMARY KEY (${NAMES.map(quoted).join(', ')})) WITHOUT ROWID;` +
      `INSERT INTO k SELECT ${NAMES.map(quoted).join(', ')} FROM t;`,
    async run(engine) {
      const row = (word) => NAMES.map((_, i) => word + i);
      for (const table of ['t', 'k', 'v']) {
        const at = table === 'v' ? 0 : 1;
        const columns = table === 'v' ? NAMES : ['rowid', ...NAMES];
        for (const pageTransport of engine.transports) {
          const page = async (options) => {
            const answer = await engine.page(table, { columns, globalFilterColumns: NAMES, limit: 10, offset: 0, filters: [], pageTransport, ...options });
            expect(show(answer.headers.slice(at)) === show(NAMES), `${table} is headed ${show(answer.headers)}`);
            return answer.rows.map((cells) => Array.from(cells).slice(at));
          };
          expect(show(await page({})) === show([row('one'), row('two')]), `${table}: ${show(await page({}))}`);
          for (const [i, name] of NAMES.entries()) {
            expect(show(await page({ filters: [{ column: name, value: 'two' + i }] })) === show([row('two')]), `${table}, a filter of ${name}`);
            expect(show(await page({ orderBy: name, orderDir: 'DESC' })) === show([row('two'), row('one')]), `${table}, a sort by ${name}`);
          }
          expect(show(await page({ globalFilter: 'one10' })) === show([row('one')]), `${table}, a search`);
        }
        const exported = await engine.invoke('exportTable', { table }, NAMES, {}, {}, { format: 'csv', header: false });
        expect(Array.from(exported.contentChunks).join('') === `${row('one').join(',')}\n${row('two').join(',')}`, `${table}, an export: ${show(exported.contentChunks)}`);
      }
    }
  }
];

/** A console run, whatever it answers: a statement that fails is part of some cases. */
const console_ = (engine, sql) => engine.invoke('runConsole', sql, {}).catch(() => {});

const COUNT_CASES = [
  {
    name: 'a count follows the session\'s own changes, triggers and cascades included',
    async run(engine) {
      await expectCount(engine, 'own', 10, 'at first');
      const inserted = await engine.invoke('insertRowWithHistory', 'own', { v: 'new' }, null, null);
      await expectCount(engine, 'own', 11, 'after an insert');
      await expectCount(engine, 'seen', 11, 'after an insert into its table');
      await engine.invoke('undoHistoryEntry', inserted.history.id);
      await expectCount(engine, 'own', 10, 'after its undo');
      await engine.invoke('redoHistoryEntry', inserted.history.id);
      await expectCount(engine, 'own', 11, 'after its redo');
      const deleted = await engine.invoke('deleteRows', 'own', encodeRowIds([1, 3]), null);
      await expectCount(engine, 'own', 9, 'after deleteRows');
      await engine.invoke('undoHistoryEntry', deleted.history.id);
      await expectCount(engine, 'own', 11, 'after its undo');
      await expectCount(engine, 'wr', 10, 'at first');
      await engine.invoke('insertRow', 'wr', { k: 'new' });
      await expectCount(engine, 'wr', 11, 'after an insert');
      await expectCount(engine, 'audit', 0, 'at first');
      await console_(engine, "INSERT INTO src (v) VALUES ('a')");
      await expectCount(engine, 'audit', 2, 'after a trigger wrote to it');
      await expectCount(engine, 't', 10, 'at first');
      await expectCount(engine, 'child', 20, 'at first');
      await expectCount(engine, 'sqlite_sequence', 1, 'at first');
      await console_(engine, 'DELETE FROM t WHERE id IN (3, 4)');
      await expectCount(engine, 'child', 16, 'after a cascade');
      await expectCount(engine, 't', 8, 'after a console delete');
      await console_(engine, 'DELETE FROM t');
      await expectCount(engine, 't', 0, 'after a delete of every row');
    }
  },
  {
    name: 'a count follows a rollback, of a transaction, a savepoint or a failed statement',
    async run(engine) {
      const more = "INSERT INTO t (v) VALUES ('x')";
      await expectCount(engine, 't', 10, 'at first');
      await console_(engine, `BEGIN; ${more}`);
      await expectCount(engine, 't', 11, 'in a console transaction');
      await console_(engine, 'ROLLBACK');
      await expectCount(engine, 't', 10, 'after its rollback');
      await console_(engine, `BEGIN; SAVEPOINT s; ${more}`);
      await expectCount(engine, 't', 11, 'in a savepoint');
      await console_(engine, 'ROLLBACK TO s');
      await expectCount(engine, 't', 10, 'after ROLLBACK TO');
      await console_(engine, `${more}; ${more}`);
      await expectCount(engine, 't', 12, 'after two more');
      await console_(engine, 'INSERT OR ROLLBACK INTO t (id) VALUES (1)');
      await expectCount(engine, 't', 10, 'after a statement that rolled the transaction back');
      await engine.invoke('runQuery', 'BEGIN');
      await engine.invoke('insertRowWithHistory', 't', { v: 'unsaved' }, null, null);
      await expectCount(engine, 't', 11, 'with an unsaved insert');
      await engine.invoke('runQuery', 'ROLLBACK');
      await expectCount(engine, 't', 10, 'after the session\'s rollback');
    }
  },
  {
    name: 'a count follows the table of its name',
    async run(engine) {
      const empty = 'DROP TABLE wr; CREATE TABLE wr (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID';
      await expectCount(engine, 'wr', 10, 'at first');
      await console_(engine, `BEGIN; ${empty}`);
      await expectCount(engine, 'wr', 0, 'after another took its place');
      await console_(engine, 'ROLLBACK');
      await expectCount(engine, 'wr', 10, 'after the rollback');
      await console_(engine, empty);
      await expectCount(engine, 'wr', 0, 'after another took its place for good');
      await console_(engine, 'ALTER TABLE wr RENAME TO old; ALTER TABLE src RENAME TO spare; ALTER TABLE t RENAME TO wr');
      await expectCount(engine, 'wr', 10, 'after a rename');
    }
  },
  {
    name: 'a count is read once while the table is the same',
    async run(engine) {
      if (!engine.scans) return;
      const scanned = async (table, rows) => { const before = engine.scans(); await expectCount(engine, table, rows, 'unchanged'); return engine.scans() - before; };
      expect(await scanned('t', 10) === 1, 'the count of t was read twice');
      await engine.invoke('getTableInfo', 'wr');
      await engine.page('t', request(['id', 'v'], { limit: 5, offset: 0, orderBy: 'v', filters: [{ column: 'v', value: '1' }] }));
      expect(await scanned('t', 10) === 0, 'the count of t was read again after a page');
      expect(await scanned('wr', 10) === 1, 'the count of wr was read twice');
      // What a view answers, and the rows SQLite writes for itself, no change count shows.
      expect(await scanned('seen', 10) === 2, 'the count of a view was kept');
      expect(await scanned('sqlite_sequence', 1) === 2, 'the count of sqlite_sequence was kept');
    }
  }
].map((kase) => ({ schema: TABLE_COUNT_SCHEMA, ...kase }));

/**
 * Columns that declare a collation only their own program registers, as
 * Android's LOCALIZED: what the app reads of them, against the same rows under
 * a collation SQLite has.
 */
const COLLATION_SCHEMA = ['known', 'own'].map((name) =>
  `CREATE TABLE ${name} (id INTEGER PRIMARY KEY, name TEXT COLLATE RTRIM, n INTEGER, big);` +
  `INSERT INTO ${name} VALUES (1, 'zoë', 5, 9007199254740993), (2, 'Abe', 7, 1.5), (3, NULL, 6, x'01'), (4, 7, 5, 'it''s');` +
  `CREATE INDEX ${name}_name ON ${name}(name); CREATE INDEX ${name}_n ON ${name}(n);` +
  `CREATE TABLE ${name}_key (k TEXT COLLATE RTRIM PRIMARY KEY, v) WITHOUT ROWID; INSERT INTO ${name}_key VALUES ('a', 1), ('b', 2);`).join('') +
  "PRAGMA writable_schema = ON; UPDATE sqlite_schema SET sql = replace(sql, 'RTRIM', 'LOCALIZED') WHERE tbl_name LIKE 'own%'; PRAGMA writable_schema = OFF;";
const COLLATION_CASES = [
  {
    name: 'a table with a column under a collation of its own program is shown page by page',
    schema: COLLATION_SCHEMA,
    async run(engine) {
      const columns = ['id', 'name', 'n', 'big'];
      const requests = [
        {}, { orderBy: 'n', orderDir: 'DESC' }, { limit: 2, offset: 2 }, { filters: [{ column: 'n', value: '5' }] },
        { filters: [{ column: 'name', value: 'b' }] }, { globalFilter: 'zoë' }, { orderBy: 'n', filters: [{ column: 'name', value: 'e' }] }
      ];
      for (const pageTransport of engine.transports) {
        const read = (table, names, options) => engine.page(table, request(names, { limit: 10, offset: 0, pageTransport, ...options }));
        for (const options of requests) {
          const [known, own] = [await read('known', columns, options), await read('own', columns, options)];
          expect(own.rows.length > 0 && show([own.headers, own.rows]) === show([known.headers, known.rows]), `${show(options)} answers ${show(own.rows)}`);
        }
        // What would order by the collation says which one it lacks.
        expect(/no such collation sequence: LOCALIZED/.test(await refusalOf(read('own', columns, { orderBy: 'name' }))), 'a sort by the column is not refused with the reason');
        expect(/no such collation sequence: LOCALIZED/.test(await refusalOf(read('own_key', ['k', 'v'], {}))), 'a key under the collation is not refused with the reason');
      }
    }
  },
  {
    name: 'a table with a column under a collation of its own program is exported',
    schema: COLLATION_SCHEMA,
    async run(engine) {
      for (const format of ['csv', 'json', 'sql', 'excel']) {
        for (const utf8Chunks of [false, true]) {
          for (const rowIds of [null, [1, 4]]) {
            const text = async (table) => (await engine.invoke('exportTable', { table }, ['id', 'name', 'n', 'big'], {}, {}, { format, utf8Chunks, rowIds }))
              .contentChunks.map((chunk) => (typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk))).join('').replaceAll(`"${table}"`, 'table');
            const [known, own] = [await text('known'), await text('own')];
            expect(own === known && own.includes('zoë') && own.includes('9007199254740993'), `${format} writes ${show(own)}`);
          }
        }
      }
    }
  }
];

const NAMED_LIKE_SQLITE = ['SQLiteNotes', 'sqlite', 'sqlite-x', 'sqlite3_users', 'sqlite3wr', 'sqliteman'];
const NAMED_LIKE_SQLITE_CASE = {
  name: 'a table and an index whose name starts as SQLite\'s own names do are listed, and SQLite\'s own are not',
  schema: NAMED_LIKE_SQLITE.map((name) => `CREATE TABLE "${name}" (id INTEGER PRIMARY KEY${name.endsWith('wr') ? '' : ' AUTOINCREMENT'}, v UNIQUE)${name.endsWith('wr') ? ' WITHOUT ROWID' : ''};`).join('') +
    'CREATE INDEX sqliteidx ON sqliteman(v); INSERT INTO sqliteman (v) VALUES (1); ANALYZE;',
  async run(engine) {
    const { tables, indexes } = await engine.invoke('fetchSchema');
    const listed = (items) => items.map((item) => item.identifier).sort();
    expect(show(listed(tables)) === show(NAMED_LIKE_SQLITE), `the tables listed are ${show(listed(tables))}`);
    expect(show(listed(indexes)) === show(['sqliteidx']), `the indexes listed are ${show(listed(indexes))}`);
    const kinds = tables.filter((table) => table.identity.kind === 'primaryKey').map((table) => table.identifier);
    expect(show(kinds) === show(['sqlite3wr']), `the tables without rowids are ${show(kinds)}`);
  }
};

/**
 * Text whose line ends or NULs a reader of a SQL script would change, with few
 * and with many of them: the sqlite3 command line drops the CR of a CR LF.
 */
const LINE_END_TEXTS = [
  'first line\r\nsecond line', 'a lone \r, a lone \n and a last \r', "it's\r\nü", '\r', 'plain', 'nul \0 and \r\n', 'nul \0 alone',
  "it's\r\nü \uE000c \uE000 \0".repeat(40), 'x\r\n'.repeat(100), 'x\r\n'.repeat(101), "a 'line'\r\n".repeat(20000)
];
const LINE_END_CASES = ['UTF-8', 'UTF-16le'].map((encoding) => ({
  name: `a SQL export holds no CR and gives back every one (${encoding})`,
  schema: `PRAGMA encoding = '${encoding}'; CREATE TABLE lines (id INTEGER PRIMARY KEY, v TEXT);`,
  async run(engine) {
    for (const text of LINE_END_TEXTS) await engine.invoke('runQuery', 'INSERT INTO lines (v) VALUES (?)', [text]);
    const stored = async () => (await engine.invoke('runConsole', 'SELECT id, typeof(v), hex(v) FROM lines ORDER BY id')).results[0].rows.map(String);
    const before = await stored();
    expect(before.length === LINE_END_TEXTS.length, `the table holds ${before.length} rows`);
    for (const utf8Chunks of [false, true]) {
      const { contentChunks } = await engine.invoke('exportTable', { table: 'lines' }, ['id', 'v'], {}, {}, { format: 'sql', utf8Chunks });
      const script = contentChunks.map((chunk) => (typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk))).join('');
      expect(!/[\r\0]/.test(script), `the script holds ${show(/.{0,40}[\r\0].{0,20}/s.exec(script)?.[0])}`);
      await engine.invoke('runQuery', 'DELETE FROM lines');
      const { error } = await engine.invoke('runConsole', script);
      expect(!error, `the script does not run: ${show(error)}`);
      const after = await stored();
      after.forEach((row, index) => expect(row === before[index], `${show(LINE_END_TEXTS[index])} came back as ${row.slice(0, 200)}`));
      expect(after.length === before.length, `${after.length} rows came back`);
    }
  }
}));

/**
 * A console answer as the page gets it, and the text its CSV and its cells
 * hold: an INTEGER past 2^53 keeps its digits and a REAL stays a REAL.
 */
const CONSOLE_INTEGERS = [
  ['9007199254740991', 9007199254740991], ['9007199254740992', 9007199254740992n], ['9007199254740993', 9007199254740993n],
  ['-9007199254740993', -9007199254740993n], ['9223372036854775807', 9223372036854775807n], ['-9223372036854775807 - 1', -9223372036854775808n],
  ['9007199254740992.0', 9007199254740992], ['1e300', 1e300], ['-5', -5], ["'9007199254740993'", '9007199254740993'], ['NULL', null]
];
const consoleIntegerCase = (encoding) => ({
  name: `the console shows and exports an integer past 2^53 as stored (${encoding})`,
  schema: `PRAGMA encoding = '${encoding}'; CREATE TABLE big (id INTEGER PRIMARY KEY, v); ` +
    `INSERT INTO big (v) VALUES ${CONSOLE_INTEGERS.map(([sql]) => `(${sql})`).join(', ')};`,
  async run(engine) {
    const values = CONSOLE_INTEGERS.map(([, value]) => value);
    const text = values.map((value) => (value === null ? 'NULL' : String(value)));
    const runs = {
      'a read': 'SELECT v FROM big ORDER BY id',
      'a read of one row': `SELECT ${CONSOLE_INTEGERS.map(([sql]) => sql).join(', ')}`,
      'a RETURNING clause': 'UPDATE big SET v = v RETURNING v'
    };
    for (const [what, sql] of Object.entries(runs)) {
      const { results: [result], error } = await engine.invoke('runConsole', sql);
      expect(!error, `${what}: ${error}`);
      expect(show(result.rows.flat()) === show(values), `${what} answers ${show(result.rows.flat())}`);
      expect(show(result.rows.flat().map((value) => formatCellValueAsText(value))) === show(text), `${what} shows other text`);
      const csv = resultCsv(result, result.rows.length).split('\r\n').slice(1).join(',');
      expect(csv === text.map((cell) => `"${cell}"`).join(','), `${what} exports ${csv}`);
    }
  }
});

export const TABLE_READ_CASES = [
  ...['alias', 'plain'].map((table) => ({
    name: `sorted pages of the table ${table} seek to the rows OFFSET reads`,
    async run(engine) {
      for (const orderBy of COLUMNS.slice(1)) {
        for (const orderDir of ['ASC', 'DESC']) {
          for (const pageTransport of engine.transports) {
            const sort = { orderBy, orderDir, pageTransport };
            await walkSortedPages(engine, table, sort, ROWS);
            // A page of two ranges binds its filters twice.
            await walkSortedPages(engine, table, { ...sort, filters: [{ column: 'x', value: '1' }] });
            await walkSortedPages(engine, table, { ...sort, filters: [{ column: 'x', value: 'x' }], globalFilter: '4' });
          }
        }
      }
    }
  })),
  {
    name: 'filtered pages under an indexed sort hold the rows a sort without the index finds',
    // Long enough for filtered-sort.ts to choose its read: far matches only, some, and none.
    schema: 'CREATE TABLE long (id INTEGER PRIMARY KEY, s TEXT, x TEXT);' +
      'WITH RECURSIVE c(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM c WHERE i < 59999) INSERT INTO long ' +
      "SELECT i * 3 - 90000, CASE WHEN i % 11 = 0 THEN NULL ELSE printf('%05d', i * 7919 % 60000 / 4) END, " +
      "CASE WHEN i % 997 = 5 THEN 'rare' WHEN i * 7919 % 60000 BETWEEN 45000 AND 45080 THEN 'far' ELSE 'x' || (i % 10) END FROM c;" +
      'CREATE TABLE bare AS SELECT id AS n, s, x FROM long; CREATE INDEX long_s ON long(s);',
    async run(engine) {
      const page = async (table, options) => engine.page(table, request([table === 'long' ? 'id' : 'n', 's', 'x'], { limit: 20, pageSize: 20, offset: 0, orderBy: 's', ...options }));
      const rows = (answer) => answer.rows.map((cells) => show(cells.slice(1)));
      for (const pageTransport of engine.transports) {
        for (const orderDir of ['ASC', 'DESC']) {
          for (const [value, matches] of [['rare', 61], ['far', 81], ['none', 0], ['x3', 100]]) {
            const sort = { orderDir, pageTransport, filters: [{ column: 'x', value }] };
            // bare is in the order of long's rowids and has no index, so its pages are plain sorts.
            const expected = [];
            for (let index = 0; index < 5; index++) expected.push(rows(await page('bare', { ...sort, offset: index * 20 })));
            expect(expected.flat().length === matches, `${value}: ${expected.flat().length} matches`);
            const same = (answer, index, how) => {
              expect(show(rows(answer)) === show(expected[index]) && answer.rows.length === expected[index].length,
                `${value} ${orderDir}: ${how} page ${index} is ${show(rows(answer))}, by a sort ${show(expected[index])}`);
              return answer.keysetAnchors;
            };
            if (value === 'far') await engine.invoke('fetchTableCount', 'long', { columns: ['id', 's', 'x'], filters: [] });
            const anchors = [same(await page('long', sort), 0, 'first')];
            for (let index = 1; index * 20 < matches; index++) {
              anchors.push(same(await page('long', { ...sort, offset: 1e6, keyset: { mode: 'after', anchor: anchors.at(-1).last } }), index, 'after'));
            }
            for (let index = anchors.length - 1; index > 0; index--) {
              same(await page('long', { ...sort, offset: 1e6, keyset: { mode: 'before', anchor: anchors[index].first } }), index - 1, 'before');
            }
          }
        }
      }
    }
  },
  {
    name: 'a sorted page keeps a rowid past 2^53 exact',
    async run(engine) {
      const rowIds = async (options) => (await engine.page('far', request(['id', 's'], { limit: 10, offset: 0, ...options }))).rows.map((cells) => String(cells[0]));
      for (const pageTransport of engine.transports) {
        const unsorted = await rowIds({ pageTransport });
        expect(show(unsorted) === show(['-9007199254740993', '3', '9007199254740993', '9007199254740995']), `unsorted ${show(unsorted)}`);
        const sorted = await rowIds({ pageTransport, orderBy: 's' });
        expect(show(sorted) === show(['9007199254740995', '9007199254740993', '3', '-9007199254740993']), `sorted ${show(sorted)}`);
      }
    }
  },
  {
    name: 'an edit of a column declared ANY shows the value a page then reads, in a STRICT table and in any other',
    schema: ['', ' STRICT'].map((options) => `CREATE TABLE "any${options}" (id INTEGER PRIMARY KEY, "V" ANY, w any, i INTEGER)${options}; INSERT INTO "any${options}" VALUES (1, 'v', 'w', 1);`).join(''),
    async run(engine) {
      for (const table of ['any', 'any STRICT']) {
        const info = await engine.invoke('getTableInfo', table);
        const strict = info.filter((column) => column.isStrictAny).map((column) => column.identifier);
        expect(show(strict) === show(table === 'any' ? [] : ['V', 'w']), `${table}: ${show(info)}`);
        for (const { identifier, declaredType, isStrictAny } of info.slice(1)) {
          const column = { name: identifier, type: declaredType, isStrictAny };
          for (const text of ['007', '+5', '1e3', '12']) {
            const sent = parseGridInputValue(text, column);
            await engine.invoke('updateCell', table, 1, identifier, sent);
            const [[, stored]] = (await engine.page(table, request([identifier], { limit: 1, offset: 0 }))).rows;
            const shown = storedEditValue(sent, column);
            expect(shown === stored, `${table}.${identifier}: ${text} shows ${show(shown)} and is stored as ${show(stored)}`);
          }
        }
      }
    }
  },
  ...COUNT_CASES,
  ...COLUMN_NAME_CASES,
  ...WIDE_ROW_CASES,
  NAMED_LIKE_SQLITE_CASE,
  ...COLLATION_CASES,
  ...LINE_END_CASES,
  consoleIntegerCase('UTF-8'),
  consoleIntegerCase('UTF-16le')
];
