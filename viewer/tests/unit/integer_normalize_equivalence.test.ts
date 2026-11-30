/**
 * normalizeIntegerRowsForTransport runs for every cell of every grid page, on
 * both engines (src/core/integer-utils.ts). Its loop was rewritten for speed:
 * slice() then a BigInt pass instead of a push per cell with an `in` test,
 * and the packed REAL texts read in place instead of through
 * parsePackedRealTexts' Map. This holds the new loop to the one it replaced,
 * kept here verbatim as the reference, over generated rows: packed and
 * per-column REAL texts, rows without a value count (the cell pack's),
 * holes, safe and unsafe BigInts, the exact identity column, and every kind
 * of malformed packed text, which must fail with the same message.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeIntegerRowsForTransport, parsePackedRealTexts } from '../../src/core/integer-utils';
import type { CellValue, ExactIntegerTextMap } from '../../src/core/types';

// The implementation the rewrite replaced, verbatim apart from its name.
function referenceNormalize(
  sourceRows: readonly (readonly unknown[])[],
  valueColumnCount?: number,
  transportedExactTexts?: ExactIntegerTextMap,
  exactIntegerIdentityColumn?: number,
  realTextColumnCount = valueColumnCount,
  packedRealTextColumnCount?: number,
  decodedExactTexts?: ExactIntegerTextMap
): { rows: CellValue[][]; exactIntegerTexts?: ExactIntegerTextMap } {
  if (packedRealTextColumnCount !== undefined) {
    if (valueColumnCount === undefined || !Number.isInteger(packedRealTextColumnCount) || packedRealTextColumnCount < 1) {
      throw new Error(`Invalid packed REAL text column count: ${packedRealTextColumnCount}`);
    }
    realTextColumnCount = 0;
  } else if (
    valueColumnCount !== undefined
    && (!Number.isInteger(realTextColumnCount) || realTextColumnCount! < 1
      || realTextColumnCount! > valueColumnCount)
  ) {
    throw new Error(`Invalid exact numeric text column count: ${realTextColumnCount}`);
  }
  const sidecarColumnCount = packedRealTextColumnCount ?? realTextColumnCount ?? 0;
  let exactIntegerTexts: ExactIntegerTextMap | undefined = decodedExactTexts;
  const setExactText = (rowIndex: number, columnIndex: number, text: string) => {
    exactIntegerTexts ??= {};
    exactIntegerTexts[rowIndex] ??= {};
    exactIntegerTexts[rowIndex][columnIndex] = text;
  };

  const rows = sourceRows.map((sourceRow, rowIndex) => {
    const logicalColumnCount = valueColumnCount ?? sourceRow.length;
    if (valueColumnCount !== undefined && sourceRow.length < valueColumnCount + sidecarColumnCount) {
      throw new Error(
        `Exact numeric text row ${rowIndex} has ${sourceRow.length} values; ` +
        `expected at least ${valueColumnCount + sidecarColumnCount}`
      );
    }
    const packedTexts = packedRealTextColumnCount !== undefined
      ? parsePackedRealTexts(
          sourceRow.slice(valueColumnCount, valueColumnCount! + packedRealTextColumnCount),
          valueColumnCount!,
          rowIndex
        )
      : undefined;

    // A loop, not slice().map(): this runs for every cell of every page.
    // Rows are built by push so they stay packed arrays, which structured
    // clone (worker to host) copies densely; map() also returned packed rows.
    const normalizedRow: CellValue[] = [];
    for (let columnIndex = 0; columnIndex < logicalColumnCount; columnIndex++) {
      // map() left a hole where the source row has one.
      if (!(columnIndex in sourceRow)) {
        normalizedRow.length = columnIndex + 1;
        continue;
      }
      const value = sourceRow[columnIndex];
      let normalizedValue = value as CellValue | bigint;
      if (typeof value === 'bigint') {
        const numericValue = Number(value);
        if (!Number.isSafeInteger(numericValue)) {
          const exactText = value.toString();
          if (columnIndex === exactIntegerIdentityColumn) {
            // RecordId already accepts strings. Keeping an unsafe rowid exact in
            // the value slot makes every downstream selection/mutation/history
            // path use the same lossless identity without a parallel lookup.
            normalizedValue = exactText;
          } else {
            setExactText(rowIndex, columnIndex, exactText);
            normalizedValue = numericValue;
          }
        } else {
          normalizedValue = numericValue;
        }
      }

      if (valueColumnCount !== undefined && (packedTexts || columnIndex < realTextColumnCount!)) {
        const exactRealText = packedTexts
          ? packedTexts.get(columnIndex)
          : sourceRow[valueColumnCount + columnIndex];
        if (exactRealText !== null && exactRealText !== undefined) {
          if (typeof exactRealText !== 'string') {
            throw new Error(
              `Exact numeric text at row ${rowIndex}, column ${columnIndex} is not text`
            );
          }
          if (exactRealText !== String(normalizedValue)) {
            setExactText(rowIndex, columnIndex, exactRealText);
          }
        }
      }
      normalizedRow.push(normalizedValue as CellValue);
    }
    return normalizedRow;
  });

  if (transportedExactTexts) {
    for (const [rowIndexText, exactRow] of Object.entries(transportedExactTexts)) {
      const rowIndex = Number(rowIndexText);
      if (
        !Number.isInteger(rowIndex) ||
        rowIndex < 0 ||
        exactRow === null ||
        typeof exactRow !== 'object'
      ) {
        throw new Error(`Invalid exact numeric text row index: ${rowIndexText}`);
      }
      for (const [columnIndexText, exactText] of Object.entries(exactRow)) {
        const columnIndex = Number(columnIndexText);
        if (!Number.isInteger(columnIndex) || columnIndex < 0 || typeof exactText !== 'string') {
          throw new Error(
            `Invalid exact numeric text entry at row ${rowIndexText}, column ${columnIndexText}`
          );
        }
        const value = rows[rowIndex]?.[columnIndex];
        if (value === undefined) {
          throw new Error(
            `Exact numeric text entry is outside row ${rowIndexText}, column ${columnIndexText}`
          );
        }
        if (exactText !== String(value)) {
          setExactText(rowIndex, columnIndex, exactText);
        }
      }
    }
  }

  return exactIntegerTexts ? { rows, exactIntegerTexts } : { rows };
}

/** A small deterministic generator, so a failure names its seed. */
function rng(seed: number) {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13; state >>>= 0;
    state ^= state >> 17;
    state ^= state << 5; state >>>= 0;
    return state / 0x100000000;
  };
}

const REALS = [0.1, 1.5, -5.3, 799.67, 11, 1e21, 1e-7, 123456789.123, -0, 2.5e-5, 0.30000000000000004, 41.38];

function realText(value: number, random: () => number): string {
  // SQLite's text for a REAL: often String(value), sometimes not (17 digits,
  // a trailing '.0', an exponent form).
  const pick = random();
  if (Number.isInteger(value) && pick < 0.5) return value + '.0';
  if (pick < 0.7) return String(value);
  if (pick < 0.85) return value.toPrecision(17);
  return value.toExponential();
}

function cell(random: () => number, realColumn: boolean): unknown {
  const pick = random();
  if (realColumn) return REALS[Math.floor(random() * REALS.length)];
  if (pick < 0.15) return null;
  if (pick < 0.3) return 'text ' + Math.floor(random() * 1000);
  if (pick < 0.45) return Math.floor(random() * 1000) - 500;
  if (pick < 0.55) return BigInt(Math.floor(random() * 1e6));
  if (pick < 0.62) return 2n ** 60n + BigInt(Math.floor(random() * 1000));
  if (pick < 0.66) return -(2n ** 63n);
  if (pick < 0.7) return 0n;
  if (pick < 0.75) return new Uint8Array([1, 2, 3]);
  return random() * 100;
}

interface Case {
  rows: unknown[][];
  args: [number | undefined, ExactIntegerTextMap | undefined, number | undefined, number | undefined, number | undefined, ExactIntegerTextMap | undefined];
}

function generate(seed: number): Case {
  const random = rng(seed);
  const mode = seed % 3;
  const valueCount = 2 + Math.floor(random() * 9);
  const rowCount = 1 + Math.floor(random() * 8);
  const realColumns = new Set(Array.from({ length: valueCount }, (_, i) => i).filter(() => random() < 0.3));
  const identity = random() < 0.3 ? 0 : undefined;
  const holes = random() < 0.25;
  const rows: unknown[][] = [];
  if (mode === 0) {
    // Packed REAL texts after the values: valueColumnCount names the values
    // and their private columns, as the native helper transport does.
    const privateCount = Math.floor(random() * 3);
    const packedCount = 1 + Math.floor(random() * 2);
    const width = valueCount + privateCount;
    for (let r = 0; r < rowCount; r++) {
      const row: unknown[] = Array.from({ length: width }, (_, c) => cell(random, realColumns.has(c)));
      const entries = [...realColumns].filter(() => random() < 0.8).map((c) => c + ':' + realText(row[c] as number, random));
      const packed: unknown[] = Array(packedCount).fill(null);
      if (entries.length) packed[Math.floor(random() * packedCount)] = entries.join('|');
      row.push(...packed);
      if (holes && random() < 0.5) delete row[Math.floor(random() * width)];
      rows.push(row);
    }
    return { rows, args: [width, undefined, identity, undefined, packedCount, undefined] };
  }
  if (mode === 1) {
    // One SQLite text column per value (the 'blob' and 'hex' transports).
    const textCount = 1 + Math.floor(random() * valueCount);
    for (let r = 0; r < rowCount; r++) {
      const row: unknown[] = Array.from({ length: valueCount }, (_, c) => cell(random, realColumns.has(c)));
      for (let c = 0; c < textCount; c++) row.push(realColumns.has(c) && random() < 0.8 ? realText(row[c] as number, random) : null);
      if (holes && random() < 0.5) delete row[Math.floor(random() * valueCount)];
      rows.push(row);
    }
    return { rows, args: [valueCount, undefined, identity, textCount, undefined, undefined] };
  }
  // No value count: the cell pack decoder's rows, with its REAL texts taken over.
  for (let r = 0; r < rowCount; r++) {
    const row: unknown[] = Array.from({ length: valueCount + Math.floor(random() * 3) }, (_, c) => cell(random, realColumns.has(c)));
    if (holes && random() < 0.5) delete row[Math.floor(random() * valueCount)];
    rows.push(row);
  }
  const decoded: ExactIntegerTextMap | undefined = random() < 0.5 ? { 0: { 1: '1.50' } } : undefined;
  const transported: ExactIntegerTextMap | undefined = random() < 0.3 ? { 0: { 0: 'x' } } : undefined;
  return { rows, args: [undefined, transported, identity, undefined, undefined, decoded] };
}

function run(fn: typeof normalizeIntegerRowsForTransport, c: Case) {
  // Each side gets its own copy: the sidecar maps are written in place.
  const rows = c.rows.map((row) => { const copy = row.slice(); return copy; });
  const [valueCount, transported, identity, realTextCount, packedCount, decoded] = c.args;
  const clone = (map: ExactIntegerTextMap | undefined) => (map ? structuredClone(map) : undefined);
  try {
    return { result: fn(rows as unknown[][], valueCount, clone(transported), identity, realTextCount, packedCount, clone(decoded)), rows };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

function sameRows(actual: CellValue[][], expected: CellValue[][]) {
  assert.equal(actual.length, expected.length);
  actual.forEach((row, index) => {
    assert.equal(row.length, expected[index].length, 'row ' + index + ' length');
    // Holes stay holes: own keys, not only values.
    assert.deepEqual(Object.keys(row), Object.keys(expected[index]), 'row ' + index + ' holes');
    assert.deepEqual(row, expected[index], 'row ' + index);
  });
}

describe('normalizeIntegerRowsForTransport', () => {
  it('answers what the loop it replaced answered, for generated rows', () => {
    for (let seed = 1; seed <= 3000; seed++) {
      const c = generate(seed);
      const actual = run(normalizeIntegerRowsForTransport, c);
      const expected = run(referenceNormalize as typeof normalizeIntegerRowsForTransport, c);
      if ('error' in expected) {
        assert.deepEqual(actual, expected, 'seed ' + seed);
        continue;
      }
      assert.ok('result' in actual, 'seed ' + seed + ': ' + (actual as { error?: string }).error);
      sameRows(actual.result!.rows, expected.result!.rows);
      assert.deepEqual(actual.result!.exactIntegerTexts, expected.result!.exactIntegerTexts, 'seed ' + seed);
      // The source rows are the caller's (keyset anchors read their BigInts).
      assert.deepEqual(actual.rows, c.rows.map((row) => row.slice()), 'seed ' + seed + ' source rows');
      actual.result.rows.forEach((row, index) => assert.notEqual(row, actual.rows[index]));
    }
  });

  it('refuses every malformed packed REAL text as parsePackedRealTexts does', () => {
    const malformed: unknown[] = [
      '', 7, '01:1.5', ':1.5', '1:', '1', '1:1.5|', '|1:1.5', '1:1.5||2:2.5', '2:2.5|1:1.5', '1:1.5|1:2.5',
      '9:1.5', '1x:1.5', '-1:1.5', '1.0:1.5', '+1:1.5', ' 1:1.5', '12345678901234567890:1', '0x1:1', '1e0:1',
      '١:1.5', '1:a:b', '0:0.5|3:1:2'
    ];
    for (const packed of malformed) {
      const row: unknown[] = [1.5, 2.5, 3.5, 4.5, packed];
      const actual = run(normalizeIntegerRowsForTransport, { rows: [row], args: [4, undefined, undefined, undefined, 1, undefined] });
      const expected = run(referenceNormalize as typeof normalizeIntegerRowsForTransport, { rows: [row], args: [4, undefined, undefined, undefined, 1, undefined] });
      assert.deepEqual(actual, expected, JSON.stringify(packed));
      let parseError: string | undefined;
      try { parsePackedRealTexts([packed], 4, 0); } catch (error) { parseError = (error as Error).message; }
      assert.equal('error' in actual ? actual.error : undefined, parseError, JSON.stringify(packed));
    }
  });
});
