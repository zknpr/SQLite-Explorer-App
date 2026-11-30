/**
 * A packed grid page's rows must reach the host as arrays V8 holds packed:
 * structured clone (worker to host) copies a holey array element by element,
 * as it does a sparse one, which measured 3-5 times as long for a 5,000-row
 * page. CellPackDecoder.decodeRow built each row with new Array(width), an
 * array that stays holey after every slot is filled; every later stage
 * (normalizeIntegerRowsForTransport, the containment) copies rows with
 * slice(), which keeps that. v8.serialize writes the tag structured clone
 * uses: 'A' for a dense array, 'a' for a sparse one.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { serialize } from 'node:v8';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';
import { buildCellContainmentQuery, decodeCellContainment } from '../../src/core/cell-containment';
import { cellPackApplies, CellPackDecoder, decodeCellPackRows, buildCellPackWrappedQuery } from '../../src/core/cell-pack';
import { normalizeIntegerRowsForTransport } from '../../src/core/integer-utils';

const DENSE_ARRAY_TAG = 0x41;
// v8.serialize: 0xFF, the format version, then the value's tag.
const tagOf = (value: unknown) => serialize(value)[2];

describe('packed grid rows', () => {
  it('stay dense arrays from the decoder to the contained page', async () => {
    const SQL = await initSqlJs();
    // The vendored build's runtime functions (src/runtime/query-plan.c).
    assert.equal((SQL as unknown as { _sqlite_explorer_register_query_plan(): number })._sqlite_explorer_register_query_plan(), 0);
    const db = new SQL.Database();
    try {
      db.exec("CREATE TABLE t (a INTEGER, b TEXT, c REAL, d BLOB, e); INSERT INTO t VALUES (1, 'one', 1.5, x'01', NULL), (2, 'two', 2.25, NULL, 'x'), (3, NULL, 11.0, x'', 3)");
      const source = 'SELECT * FROM t LIMIT 10 OFFSET 0';
      const query = buildCellContainmentQuery(source, 5, { limit: 10 }, [0, 1, 2, 3, 4], 'checked', true, true);
      assert.ok(cellPackApplies(query));
      const packed = db.exec(buildCellPackWrappedQuery(source, query, true))[0].values;
      const decoder = new CellPackDecoder(query);
      const rows = decodeCellPackRows(packed, query, decoder);
      assert.equal(rows.length, 3);
      for (const row of rows) assert.equal(tagOf(row), DENSE_ARRAY_TAG);
      const normalized = normalizeIntegerRowsForTransport(rows, undefined, undefined, undefined, undefined, undefined, decoder.exactTexts);
      for (const row of normalized.rows) assert.equal(tagOf(row), DENSE_ARRAY_TAG);
      const contained = decodeCellContainment(normalized.rows, 5, normalized.exactIntegerTexts, undefined, query.metadataMayBeNull);
      for (const row of contained.rows) assert.equal(tagOf(row), DENSE_ARRAY_TAG);
      assert.deepEqual(contained.rows.map((row) => Array.from(row)), [[1, 'one', 1.5, new Uint8Array([1]), null], [2, 'two', 2.25, null, 'x'], [3, null, 11, new Uint8Array(0), 3]]);
    } finally {
      db.close();
    }
  });
});
