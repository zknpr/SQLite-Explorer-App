/**
 * What the grid reads of a table, page by page, on both engines: every page a
 * keyset seek answers must be the page OFFSET answers, whichever way the walk
 * reached it.
 *
 * Shared by table_reads.test.ts (WebAssembly) and the native lane
 * (scripts/lib/native-table-reads.mjs). An engine is {page, transports}:
 * page(table, options) answers fetchTableData's page as rows, whatever
 * options.pageTransport carried it, and transports lists the values of
 * pageTransport the engine's host sends.
 */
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
  }
];
