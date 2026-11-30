/**
 * containUnrepresentableTextCells (src/core/cell-containment.ts) passes a
 * row of only verified TEXT slots without looking at its cells, by identity:
 * decodeRawTextColumns gives every such row one shared row. It must still
 * find the one row that needs its pass among many that share it, wherever
 * that row is, and answer an all-verified page with the page it was given.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { containUnrepresentableTextCells, decodeRawTextColumns, VERIFIED_TEXT_BYTES, type RawTextSlot } from '../../src/core/cell-containment';
import type { CellValue } from '../../src/core/types';

const checked = { rawTextColumnStart: 3, rawTextColumnCount: 2, transportColumnCount: 5, rawTextTransport: 'checked' as const, effectiveInlineCellBytes: 1024 };

describe('verified raw-TEXT rows', () => {
  it('are passed by identity, and the row that needs the pass is still found', () => {
    for (const at of [0, 5, 99]) {
      const sourceRows: CellValue[][] = Array.from({ length: 100 }, (_, index) => ['a' + index, 'b' + index]);
      // A NUL-bearing value whose stored bytes are not what the string re-encodes to.
      sourceRows[at] = ['x\u0000', 'b' + at];
      const transport = sourceRows.map((row, index) => [...row, null, index === at ? new Uint8Array([0x78, 0x00, 0x01]) : null, null]);
      const rawTextRows = decodeRawTextColumns(transport, checked);
      // Every other row is one shared row of verified slots.
      assert.equal(new Set(rawTextRows.filter((_, index) => index !== at)).size, 1);
      const contained = { rows: sourceRows.map((row) => [...row]) };
      const page = containUnrepresentableTextCells({ sourceRows, rawTextRows, rawTextColumnIndices: [0, 1], textEncoding: 'utf-8', contained, decodedWithinBudget: true });
      assert.notEqual(page, contained, 'row ' + at);
      assert.deepEqual(page.oversizedCells, { [at]: { 0: { storageClass: 'text', byteLength: 3 } } }, 'row ' + at);
      assert.deepEqual(page.rows[at][0], new Uint8Array([0x78, 0x00, 0x01]));
      assert.equal(page.rows[at === 0 ? 1 : 0][0], at === 0 ? 'a1' : 'a0');
    }
  });

  it('answer an all-verified page with the page they were given', () => {
    const sourceRows: CellValue[][] = Array.from({ length: 10 }, (_, index) => ['a' + index, index]);
    const rawTextRows: (readonly RawTextSlot[])[] = sourceRows.map(() => [VERIFIED_TEXT_BYTES, VERIFIED_TEXT_BYTES]);
    const contained = { rows: sourceRows.map((row) => [...row]) };
    assert.equal(containUnrepresentableTextCells({ sourceRows, rawTextRows, rawTextColumnIndices: [0, 1], textEncoding: 'utf-8', contained, decodedWithinBudget: true }), contained);
  });
});
