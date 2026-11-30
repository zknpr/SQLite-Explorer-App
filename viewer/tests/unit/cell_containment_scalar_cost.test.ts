/**
 * containCells (src/core/cell-containment.ts) costs a number or NULL without
 * looking it up: 8 bytes on the webview, the wire's own scalar cost where it
 * has one, and a row whose metadata is NULL parses no token. These pin the
 * page at the aggregate budget's edge, where one scalar's cost decides
 * whether the last string keeps its preview.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { decodeCellContainment, WEBVIEW_GRID_RESPONSE_HEADROOM_BYTES, type CellWireModel } from '../../src/core/cell-containment';
import type { CellValue } from '../../src/core/types';

// One row: a number, a NULL, a string of `length` ASCII characters, then
// NULL metadata.
const page = (rows: number, length: number) => Array.from({ length: rows }, (_, index) => [index, null, 'x'.repeat(length), null]);

// estimateRowsWireBytes' shape: brackets and commas, then each cell.
const pageBytes = (rows: number, length: number, scalar: number) =>
  2 + (rows - 1) + rows * (2 + 2 + scalar + scalar + length + 2);

function contain(rows: unknown[][], wire: CellWireModel) {
  return decodeCellContainment(rows, 3, undefined, 16 * 1024 * 1024, true, wire);
}

describe('containCells scalar costs', () => {
  for (const [name, scalar, extra] of [['webview', 8, {}], ['a wire with its own scalar cost', 20, { scalarBytes: (_value: CellValue) => 20 }]] as const) {
    it('keeps every preview of a page at exactly the budget on ' + name, () => {
      const rows = 3;
      const length = 100;
      const wire: CellWireModel = { limitBytes: WEBVIEW_GRID_RESPONSE_HEADROOM_BYTES + pageBytes(rows, length, scalar), ...extra };
      const contained = contain(page(rows, length), wire);
      assert.equal(contained.oversizedCells, undefined);
      assert.deepEqual(contained.rows, page(rows, length).map((row) => row.slice(0, 3)));
    });

    it('empties the last preview of a page one byte over the budget on ' + name, () => {
      const rows = 3;
      const length = 100;
      const wire: CellWireModel = { limitBytes: WEBVIEW_GRID_RESPONSE_HEADROOM_BYTES + pageBytes(rows, length, scalar) - 1, ...extra };
      const contained = contain(page(rows, length), wire);
      assert.deepEqual(contained.oversizedCells, { 2: { 2: { storageClass: 'text', byteLength: length } } });
      assert.equal(contained.rows[2][2], '');
      assert.equal(contained.rows[1][2], 'x'.repeat(length));
      assert.equal(contained.rows[2][0], 2);
      assert.equal(contained.rows[2][1], null);
    });
  }

  it('still reads oversized metadata when the row has some', () => {
    const rows = [[1, 'ab', null, '|t70000|']];
    const contained = contain(rows, { limitBytes: 64 * 1024 * 1024 });
    assert.deepEqual(contained.oversizedCells, { 0: { 1: { storageClass: 'text', byteLength: 70000 } } });
    assert.deepEqual(contained.rows, [[1, 'ab', null]]);
  });
});
