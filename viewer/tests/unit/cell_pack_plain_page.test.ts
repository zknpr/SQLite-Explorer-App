/**
 * The plain grid page (src/core/cell-pack.ts readPlainRow, finishPlainPage;
 * src/core/grid-page-columns.ts) must never answer what decodeRow and the
 * containment would not: it reads a row only when decodeRow would decode it,
 * to the same values, and its budget check (plainPageFitsContainment) agrees
 * with decodeCellContainment on whether a page keeps every value.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';
import { buildCellContainmentQuery, decodeCellContainment, plainPageFitsContainment, type CellWireModel, WEBVIEW_GRID_RESPONSE_HEADROOM_BYTES } from '../../src/core/cell-containment';
import { buildCellPackWrappedQuery, CellPackDecoder } from '../../src/core/cell-pack';
import {
  rowsFromGridPageColumns, gridPageSourceRow, PLAIN_CELL_BIG_INTEGER, PLAIN_CELL_BIG_ROWID, PLAIN_CELL_BLOB, PLAIN_CELL_TEXT, type GridPageColumns
} from '../../src/core/grid-page-columns';
import { normalizeIntegerRowsForTransport } from '../../src/core/integer-utils';
import type { CellValue, OversizedCellMap } from '../../src/core/types';

function rng(seed: number) {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13; state >>>= 0;
    state ^= state >> 17;
    state ^= state << 5; state >>>= 0;
    return state / 0x100000000;
  };
}

async function packedPage(setup: string, source: string, columnCount: number, maxInlineCellBytes = 24) {
  const SQL = await initSqlJs();
  assert.equal((SQL as unknown as { _sqlite_explorer_register_query_plan(): number })._sqlite_explorer_register_query_plan(), 0);
  const db = new SQL.Database();
  try {
    db.exec(setup);
    const query = buildCellContainmentQuery(source, columnCount, { limit: 100, maxInlineCellBytes }, Array.from({ length: columnCount }, (_, i) => i), 'checked', true, true);
    const packs = db.exec(buildCellPackWrappedQuery(source, query, true))[0].values.map((row) => row.map((blob) => blob as Uint8Array));
    return { query, packs };
  } finally {
    db.close();
  }
}

/** One row's chunks laid end to end, as decodeCellPackRows lays them. */
function joined(row: Uint8Array[]) {
  const starts: number[] = [];
  const lengths: number[] = [];
  let total = 0;
  for (const blob of row) { starts.push(total); lengths.push(blob.length); total += blob.length; }
  const bytes = new Uint8Array(total);
  row.forEach((blob, chunk) => bytes.set(blob, starts[chunk]));
  return { bytes, view: new DataView(bytes.buffer), starts, lengths };
}

type Query = Awaited<ReturnType<typeof packedPage>>['query'];

/**
 * decodeRow and the stages after it, for one page: the values, oversized cells
 * and exact texts. With `rowId` the first column is the table's own rowid.
 */
function eager(query: Query, rows: Uint8Array[][], rowId = false) {
  const decoder = new CellPackDecoder(query);
  try {
    const decoded = rows.map((row, index) => { const j = joined(row); return decoder.decodeRow(j.bytes, j.view, j.starts, j.lengths, index); });
    const normalized = normalizeIntegerRowsForTransport(decoded, undefined, undefined, rowId ? 0 : undefined, undefined, undefined, decoder.exactTexts);
    const contained = decodeCellContainment(normalized.rows, query.valueColumnCount, normalized.exactIntegerTexts, undefined, query.metadataMayBeNull);
    return { ok: true as const, rows: contained.rows, oversizedCells: contained.oversizedCells, exactIntegerTexts: contained.exactIntegerTexts, decoded };
  } catch (error) {
    return { ok: false as const, error: (error as Error).message };
  }
}

/** The plain page for the same rows, or why there is none. */
function plain(query: Query, rows: Uint8Array[][], bigRowId?: 'exact' | 'unknown') {
  const decoder = new CellPackDecoder(query);
  decoder.startPlainPage({ bigRowId });
  for (const row of rows) {
    const j = joined(row);
    if (!decoder.readPlainRow(j.bytes, j.view, j.starts, j.lengths)) return { page: undefined, kept: decoder };
  }
  const page = decoder.finishPlainPage();
  return { page, kept: decoder };
}

const SETUP = "CREATE TABLE t (a INTEGER, b TEXT, c REAL, d, e TEXT); INSERT INTO t VALUES " +
  "(1, 'one', 1.5, NULL, 'x'), (-9007199254740991, '', 11.0, 2, 'ÄÖÜ'), (0, '東京😀', 1e21, 'tail', printf('%.*c', 40, 'y')), " +
  "(9007199254740991, 'a|b', -0.0, 2.5, NULL), (NULL, NULL, 0.1, x'01', 'z'), (7, char(65279) || 'bom', 3.25, 'q', 'w'), " +
  "(8, 'nul' || char(0), 4.5, 'r', 's'), (9007199254740992, 'big', 5.5, 't', 'u'), " +
  // BLOBs: empty, one byte, at the 24-byte window and past it, alone and beside clipped TEXT.
  "(9, x'', 1.0, x'ff', 'v'), (10, zeroblob(24), 2.0, zeroblob(25), x'00'), " +
  "(-9007199254740992, randomblob(24), 1.5, 9007199254740993, printf('%.*c', 40, 'y')), " +
  "(9223372036854775807, x'0102', 2.5, -9223372036854775808, randomblob(300)), (-9007199254740993, NULL, NULL, 9007199254740991, x'c3a9')";
const SOURCE = 'SELECT * FROM t LIMIT 100 OFFSET 0';
/** Rows of SETUP the plain page does not read: BOM-leading and NUL-bearing TEXT. */
const NOT_PLAIN = [5, 6];

describe('plain grid pages', () => {
  it('read a row only when decodeRow decodes it, to the same values', async () => {
    const { query, packs } = await packedPage(SETUP, SOURCE, 5);
    for (const rowId of [false, true]) {
      for (const [index, row] of packs.entries()) {
        const expected = eager(query, [row], rowId);
        const { page } = plain(query, [row], rowId ? 'exact' : undefined);
        assert.equal(page !== undefined, !NOT_PLAIN.includes(index), 'row ' + index);
        if (!page) continue;
        assert.ok(expected.ok);
        assert.deepEqual(rowsFromGridPageColumns(page.columns), expected.rows, 'row ' + index);
        assert.deepEqual(page.oversizedCells, expected.oversizedCells, 'row ' + index);
        assert.deepEqual(page.exactTexts, expected.exactIntegerTexts, 'row ' + index);
        assert.deepEqual(gridPageSourceRow(page.columns, 0), expected.decoded[0].slice(0, 5), 'row ' + index);
      }
    }
  });

  it('reads a whole page of them as decodeRow does, its first and last rows as they are stored', async () => {
    const { query, packs } = await packedPage(SETUP, SOURCE, 5);
    const rows = packs.filter((_, index) => !NOT_PLAIN.includes(index));
    for (const rowId of [false, true]) {
      const expected = eager(query, rows, rowId);
      const { page } = plain(query, rows, rowId ? 'exact' : undefined);
      assert.ok(page && expected.ok);
      const rebuilt = rowsFromGridPageColumns(page.columns);
      assert.deepEqual(rebuilt, expected.rows);
      assert.deepEqual(page.oversizedCells, expected.oversizedCells);
      assert.deepEqual(page.exactTexts, expected.exactIntegerTexts);
      for (const index of rows.keys()) {
        assert.deepEqual(gridPageSourceRow(page.columns, index), expected.decoded[index].slice(0, 5), 'row ' + index);
      }
      const blobs = rebuilt.flat().filter((value) => value instanceof Uint8Array);
      assert.ok(blobs.length > 8);
      for (const blob of blobs) assert.equal(blob.buffer.byteLength, blob.byteLength, 'a BLOB owns its bytes');
      // The budgets count such a page as the containment counts its rows, to the byte.
      const normalized = normalizeIntegerRowsForTransport(expected.decoded, undefined, undefined, rowId ? 0 : undefined, undefined, undefined, page.exactTexts);
      const fits = (maxPageResponseBytes: number | undefined, wire?: CellWireModel) => plainPageFitsContainment({
        ...page.columns, textCells: page.textCells, textBytes: page.textBytes, scalarCells: page.scalarCells,
        oversizedCells: page.oversizedCells, exactIntegerTexts: page.exactTexts, maxPageResponseBytes, wire
      });
      const keeps = (maxPageResponseBytes: number | undefined, wire?: CellWireModel) => {
        try {
          const contained = decodeCellContainment(normalized.rows, 5, normalized.exactIntegerTexts, maxPageResponseBytes, true, wire);
          assert.equal(contained.rows.length, rows.length);
          return contained.rows.every((row, r) => row.every((value, c) => (
            value instanceof Uint8Array ? value.length === (rebuilt[r][c] as Uint8Array).length : Object.is(value, rebuilt[r][c]))));
        } catch {
          return false;
        }
      };
      const edge = (reaches: (size: number) => boolean) => { let size = 1; while (!reaches(size)) size++; return size; };
      assert.equal(edge((size) => fits(size)), edge((size) => keeps(size)));
      const wire = (size: number): CellWireModel => ({ limitBytes: WEBVIEW_GRID_RESPONSE_HEADROOM_BYTES + size });
      assert.equal(edge((size) => fits(undefined, wire(size))), edge((size) => keeps(undefined, wire(size))));
      // A rowid past 2^53 is its text, any other column's INTEGER its Number with the text beside it.
      assert.equal(typeof rebuilt.at(-1)![0], rowId ? 'string' : 'number');
      assert.equal(page.exactTexts?.[rows.length - 1]?.[0], rowId ? undefined : '-9007199254740993');
    }
  });

  it('declines a big INTEGER in a first column it cannot tell from the rowid, and only that', async () => {
    const { query, packs } = await packedPage(SETUP, SOURCE, 5);
    for (const [index, row] of packs.entries()) {
      // Rows 7, 10, 11 and 12 hold one there; row 10 and 11 hold one elsewhere too.
      const readable = !NOT_PLAIN.includes(index) && ![7, 10, 11, 12].includes(index);
      assert.equal(plain(query, [row], 'unknown').page !== undefined, readable, 'row ' + index);
    }
    const { query: other, packs: elsewhere } = await packedPage(
      'CREATE TABLE s (a, b); INSERT INTO s VALUES (1, 9007199254740993);', 'SELECT * FROM s LIMIT 100 OFFSET 0', 2
    );
    const { page } = plain(other, elsewhere, 'unknown');
    assert.ok(page);
    assert.deepEqual(gridPageSourceRow(page.columns, 0), [1n, 9007199254740993n]);
  });

  it('keeps nothing of a row it refuses after reading some of its cells', async () => {
    const { query, packs } = await packedPage(
      "CREATE TABLE s (a, b, c, d); INSERT INTO s VALUES (1, x'0102', 9007199254740993, 'one'), " +
      "(9007199254740995, x'aabbcc', 'gone', 'nul' || char(0)), (2.5, x'03', -9007199254740993, 'two');",
      'SELECT * FROM s LIMIT 100 OFFSET 0', 4
    );
    const decoder = new CellPackDecoder(query);
    decoder.startPlainPage();
    const read = packs.map((row) => { const j = joined(row); return decoder.readPlainRow(j.bytes, j.view, j.starts, j.lengths); });
    assert.deepEqual(read, [true, false, true]);
    const page = decoder.finishPlainPage();
    const expected = eager(query, [packs[0], packs[2]]);
    assert.ok(page && expected.ok);
    assert.deepEqual(rowsFromGridPageColumns(page.columns), expected.rows);
    assert.deepEqual(page.exactTexts, expected.exactIntegerTexts);
  });

  it('never accepts a mutated row decodeRow refuses, nor reads one differently', async () => {
    const { query, packs } = await packedPage(SETUP, SOURCE, 5);
    const readable = packs.filter((_, index) => !NOT_PLAIN.includes(index));
    const random = rng(7);
    let accepted = 0;
    let refused = 0;
    for (let trial = 0; trial < 12000; trial++) {
      const original = readable[Math.floor(random() * readable.length)][0];
      const bytes = original.slice();
      const flips = 1 + Math.floor(random() * 3);
      for (let flip = 0; flip < flips; flip++) {
        const at = Math.floor(random() * bytes.length);
        const pick = random();
        bytes[at] = pick < 0.3 ? bytes[at] ^ (1 << Math.floor(random() * 8)) : pick < 0.6 ? (bytes[at] + (random() < 0.5 ? 1 : 255)) & 0xff : Math.floor(random() * 256);
      }
      const mutated = random() < 0.1 ? bytes.subarray(0, Math.floor(random() * bytes.length)) : bytes;
      const expected = eager(query, [[mutated]]);
      const { page } = plain(query, [[mutated]]);
      if (!page) { refused++; continue; }
      accepted++;
      assert.ok(expected.ok, 'trial ' + trial + ': the plain page accepted what decodeRow refuses: ' + (expected.ok ? '' : expected.error));
      assert.deepEqual(rowsFromGridPageColumns(page.columns), expected.rows, 'trial ' + trial);
      assert.deepEqual(page.oversizedCells, expected.oversizedCells, 'trial ' + trial);
      assert.deepEqual(page.exactTexts, expected.exactIntegerTexts, 'trial ' + trial);
      assert.deepEqual(gridPageSourceRow(page.columns, 0), expected.decoded[0].slice(0, 5), 'trial ' + trial);
    }
    // Both outcomes occurred: the mutations reached the reader's decisions.
    assert.ok(accepted > 100 && refused > 100, accepted + ' accepted, ' + refused + ' refused');
  });

  it('decodes the rows it kept with decodeRow when a later row is not plain', async () => {
    const { query, packs } = await packedPage(SETUP, SOURCE, 5);
    const decoder = new CellPackDecoder(query);
    decoder.startPlainPage();
    const order = [0, 1, 4, 7, 5];
    const read = order.map((index) => { const j = joined(packs[index]); return decoder.readPlainRow(j.bytes, j.view, j.starts, j.lengths); });
    assert.deepEqual(read, [true, true, true, true, false]);
    const kept = decoder.decodeKeptRows();
    const reference = new CellPackDecoder(query);
    assert.deepEqual(kept, order.slice(0, 4).map((index, row) => { const j = joined(packs[index]); return reference.decodeRow(j.bytes, j.view, j.starts, j.lengths, row); }));
    assert.deepEqual(decoder.exactTexts, reference.exactTexts);
  });

  it('declines a page whose cell boundaries do not fall between characters', async () => {
    // Two cells with one character's bytes split across them: each cell's
    // lengths are possible and the page's text decodes. decodeRow decodes
    // the two short cells as one run, so it reads the same two strings here
    // (and refuses when the cells are decoded apart); the plain page reads
    // neither case, and the page goes as decodeRow's rows.
    const { query, packs } = await packedPage("CREATE TABLE s (a TEXT, b TEXT); INSERT INTO s VALUES ('xé', 'éx');", 'SELECT * FROM s LIMIT 100 OFFSET 0', 2);
    const row = packs[0][0].slice();
    const text = new TextDecoder().decode(row);
    assert.ok(text.includes('xé'));
    // Move the first cell's last byte (the second of 'é') into the second cell: bytes 3 -> 2 and 3 -> 4, units 2 -> 2 and 2 -> 2.
    const view = new DataView(row.buffer);
    // Descriptors: tag, units, bytes per cell after the 6-byte header.
    assert.equal(row[6], 3);
    view.setUint32(6 + 1 + 4, 2, true);
    assert.equal(row[6 + 9], 3);
    view.setUint32(6 + 9 + 1 + 4, 4, true);
    const { page } = plain(query, [[row]]);
    assert.equal(page, undefined);
    const expected = eager(query, [[row]]);
    assert.ok(expected.ok);
    assert.deepEqual(expected.rows, [['xé', 'éx']]);
  });

  it('declines a plain TEXT cell that starts with a BOM, as decodeRow refuses it', async () => {
    const { query, packs } = await packedPage("CREATE TABLE s (a TEXT, b TEXT); INSERT INTO s VALUES ('one', 'two');", 'SELECT * FROM s LIMIT 100 OFFSET 0', 2);
    const row = packs[0][0].slice();
    const view = new DataView(row.buffer);
    // The first cell's three bytes become U+FEFF (EF BB BF): one UTF-16 unit.
    assert.equal(row[6], 3);
    view.setUint32(6 + 1, 1, true);
    const area = view.getUint32(2, true);
    row.set([0xef, 0xbb, 0xbf], area);
    const expected = eager(query, [[row]]);
    assert.equal(expected.ok, false);
    assert.match((expected as { error: string }).error, /BOM/);
    assert.equal(plain(query, [[row]]).page, undefined);
  });

  it('agrees with decodeCellContainment on whether a plain page keeps every value', () => {
    const random = rng(11);
    let fits = 0;
    let declines = 0;
    for (let trial = 0; trial < 3000; trial++) {
      const rowCount = 1 + Math.floor(random() * 6);
      const columnCount = 1 + Math.floor(random() * 5);
      const values: CellValue[][] = [];
      const oversizedCells: OversizedCellMap = {};
      let textCells = 0;
      let textBytes = 0;
      let blobBytes = 0;
      const blobLengths: number[] = [];
      const tokens: (string | null)[] = [];
      for (let r = 0; r < rowCount; r++) {
        const row: CellValue[] = [];
        const rowTokens = Array<string>(columnCount).fill('');
        for (let c = 0; c < columnCount; c++) {
          const pick = random();
          if (pick < 0.15) row.push(null);
          else if (pick < 0.3) row.push(Math.floor(random() * 1e6) / 7);
          else if (pick < 0.55) {
            const blob = new Uint8Array(Math.floor(random() * 40));
            row.push(blob);
            blobLengths.push(blob.length);
            blobBytes += blob.length;
            if (random() < 0.15) {
              (oversizedCells[r] ??= {})[c] = { storageClass: 'blob', byteLength: 1000 + Math.floor(random() * 1000) };
              rowTokens[c] = 'b' + oversizedCells[r][c].byteLength;
            }
          } else {
            const text = 'é'.repeat(Math.floor(random() * 4)) + 'x'.repeat(Math.floor(random() * 30));
            row.push(text);
            textCells++;
            textBytes += Buffer.byteLength(text, 'utf8');
            if (random() < 0.15) {
              (oversizedCells[r] ??= {})[c] = { storageClass: 'text', byteLength: 1000 + Math.floor(random() * 1000) };
              rowTokens[c] = 't' + oversizedCells[r][c].byteLength;
            }
          }
        }
        values.push(row);
        tokens.push(rowTokens.some((token) => token !== '') ? rowTokens.join('|') : null);
      }
      const exactIntegerTexts = random() < 0.3 ? { 0: { 0: '1.50' } } : undefined;
      const maxPageResponseBytes = random() < 0.5 ? Math.floor(random() * (textBytes + blobBytes + 20)) + 1 : undefined;
      const wire: CellWireModel = { limitBytes: WEBVIEW_GRID_RESPONSE_HEADROOM_BYTES + Math.floor(random() * 600) + 50 };
      let keeps: boolean;
      try {
        const contained = decodeCellContainment(values.map((row, r) => [...row, tokens[r]]), columnCount, exactIntegerTexts, maxPageResponseBytes, true, wire);
        keeps = JSON.stringify(contained.rows) === JSON.stringify(values)
          && JSON.stringify(contained.oversizedCells ?? {}) === JSON.stringify(oversizedCells);
      } catch {
        keeps = false;
      }
      const answer = plainPageFitsContainment({
        rowCount, columnCount, textCells, textBytes, blobLengths, scalarCells: rowCount * columnCount - textCells - blobLengths.length,
        oversizedCells: Object.keys(oversizedCells).length ? oversizedCells : undefined,
        exactIntegerTexts, maxPageResponseBytes, wire
      });
      assert.equal(answer, keeps, 'trial ' + trial);
      if (keeps) fits++; else declines++;
    }
    assert.ok(fits > 300 && declines > 300, fits + ' fit, ' + declines + ' declined');
  });

  it('rebuilds rows only from columns that describe every cell exactly', () => {
    const none = { integers: new BigInt64Array(0), blobLengths: new Uint32Array(0), blobs: new Uint8Array(0) };
    const good: GridPageColumns = { rowCount: 2, columnCount: 2, kinds: new Uint8Array([PLAIN_CELL_TEXT, 1, 0, PLAIN_CELL_TEXT]), numbers: new Float64Array([5]), units: new Uint32Array([2, 1]), text: 'abc', ...none };
    assert.deepEqual(rowsFromGridPageColumns(good), [['ab', 5], [null, 'c']]);
    const wide: GridPageColumns = {
      rowCount: 2, columnCount: 2, kinds: new Uint8Array([PLAIN_CELL_BIG_ROWID, PLAIN_CELL_BLOB, PLAIN_CELL_BIG_INTEGER, PLAIN_CELL_BLOB]),
      numbers: new Float64Array(0), units: new Uint32Array(0), text: '',
      integers: new BigInt64Array([2n ** 53n + 1n, -(2n ** 63n)]), blobLengths: new Uint32Array([0, 2]), blobs: new Uint8Array([7, 8])
    };
    assert.deepEqual(rowsFromGridPageColumns(wide), [['9007199254740993', new Uint8Array(0)], [-(2 ** 63), new Uint8Array([7, 8])]]);
    const bad: Array<Partial<GridPageColumns>> = [
      { kinds: new Uint8Array([3, 1, 0]) },
      { kinds: new Uint8Array([3, 9, 0, 3]) },
      { numbers: new Float64Array([]) },
      { numbers: new Float64Array([5, 6]) },
      { units: new Uint32Array([2, 5]) },
      { units: new Uint32Array([2]) },
      { units: new Uint32Array([2, 1, 1]) },
      { text: 'abcd' },
      { text: 'ab' },
      { rowCount: -1 },
      { rowCount: 1.5 },
      { numbers: [5] as unknown as Float64Array },
      { units: new Int32Array([2, 1]) as unknown as Uint32Array },
      { text: 7 as unknown as string },
      { integers: new BigInt64Array(1) },
      { blobLengths: new Uint32Array(1) },
      { blobs: new Uint8Array(1) },
      { integers: undefined as unknown as BigInt64Array },
      { blobLengths: [] as unknown as Uint32Array },
      { blobs: '' as unknown as Uint8Array }
    ];
    const badWide: Array<Partial<GridPageColumns>> = [
      { integers: new BigInt64Array(1) },
      { integers: new BigInt64Array(3) },
      { integers: new Float64Array(2) as unknown as BigInt64Array },
      { blobLengths: new Uint32Array([2]) },
      { blobLengths: new Uint32Array([0, 1]) },
      { blobLengths: new Uint32Array([0, 3]) },
      { blobLengths: new Uint32Array([4294967295, 2]) },
      { blobLengths: new Uint32Array([0, 2, 0]) },
      { blobs: new Uint8Array(1) },
      { blobs: new Uint8Array(3) }
    ];
    for (const change of badWide) {
      assert.throws(() => rowsFromGridPageColumns({ ...wide, ...change }), /Grid page columns are malformed/, JSON.stringify(Object.keys(change)));
    }
    for (const change of bad) {
      assert.throws(() => rowsFromGridPageColumns({ ...good, ...change }), /Grid page columns are malformed/, JSON.stringify(Object.keys(change)));
    }
  });
});
