/**
 * A plain grid page's columns (GridPageColumns): what the WebAssembly worker
 * sends the host in place of a page's rows when the plain-page reader takes
 * every cell (cell-pack.ts readPlainRow, worker.js fetchTableData), and how the host
 * rebuilds the rows (desktop-host.js). Its own module so that the page's
 * bundle takes this and nothing of the reader.
 */
import type { CellValue } from './types';

/** What a cell of a plain grid page is (GridPageColumns.kinds). */
export const PLAIN_CELL_NULL = 0;
export const PLAIN_CELL_INTEGER = 1;
export const PLAIN_CELL_REAL = 2;
export const PLAIN_CELL_TEXT = 3;
/** An INTEGER outside Number's safe range: its Number in the rows, its text beside them (exactIntegerTexts). */
export const PLAIN_CELL_BIG_INTEGER = 4;
/** Such an INTEGER as the row's rowid: its decimal text in the rows, which RecordId takes. */
export const PLAIN_CELL_BIG_ROWID = 5;
export const PLAIN_CELL_BLOB = 6;

/**
 * A grid page whose every cell is NULL, an INTEGER, a REAL, plain UTF-8 TEXT
 * or a BLOB, as the WebAssembly worker sends it to the host in place of its
 * rows: each cell's kind, the numbers, the TEXT cells' UTF-16 lengths, the
 * INTEGERs no Number holds and the BLOBs' lengths and bytes in typed arrays
 * the worker transfers, and every TEXT cell's string, in cell order, in one
 * string. Structured clone then copies one string and moves the buffers,
 * where a page of rows cost it a value at a time: in the app 23-27 ms for a
 * 5,000-row, 51-column page, against 3 ms to rebuild its rows from this
 * (rowsFromGridPageColumns).
 */
export interface GridPageColumns {
  rowCount: number;
  columnCount: number;
  /** One per cell, row by row: PLAIN_CELL_*. */
  kinds: Uint8Array;
  /** One per PLAIN_CELL_INTEGER or PLAIN_CELL_REAL cell, in cell order. */
  numbers: Float64Array;
  /** One per TEXT cell, in cell order: its string's UTF-16 length in `text`. */
  units: Uint32Array;
  text: string;
  /** One per PLAIN_CELL_BIG_INTEGER or PLAIN_CELL_BIG_ROWID cell, in cell order: the INTEGER itself. */
  integers: BigInt64Array;
  /** One per BLOB cell, in cell order: its length in `blobs`. */
  blobLengths: Uint32Array;
  /** The BLOB cells' bytes, end to end in cell order. */
  blobs: Uint8Array;
}

/**
 * The rows of a plain page (GridPageColumns), as the WebAssembly worker's
 * page would have carried them: NULL, a number, a TEXT cell's string, a big
 * rowid's decimal text, or a BLOB cell's bytes, each its own array; each row
 * a dense array. Throws, building nothing, when the columns do not describe
 * exactly rowCount x columnCount cells: every number, length, character and
 * byte must be used, none read past its array.
 */
export function rowsFromGridPageColumns(columns: GridPageColumns): CellValue[][] {
  const { rowCount, columnCount, kinds, numbers, units, text, integers, blobLengths, blobs } = columns ?? ({} as GridPageColumns);
  if (
    !Number.isSafeInteger(rowCount) || rowCount < 0
    || !Number.isSafeInteger(columnCount) || columnCount < 0
    || !(kinds instanceof Uint8Array) || kinds.length !== rowCount * columnCount
    || !(numbers instanceof Float64Array) || !(units instanceof Uint32Array) || typeof text !== 'string'
    || !(integers instanceof BigInt64Array) || !(blobLengths instanceof Uint32Array) || !(blobs instanceof Uint8Array)
  ) {
    throw new Error('Grid page columns are malformed');
  }
  const rows: CellValue[][] = new Array(rowCount);
  let cell = 0;
  let number = 0;
  let unit = 0;
  let position = 0;
  let integer = 0;
  let blob = 0;
  let blobPosition = 0;
  for (let rowIndex = 0; rowIndex < rowCount; rowIndex++) {
    const row: CellValue[] = [];
    for (let column = 0; column < columnCount; column++) {
      const kind = kinds[cell++];
      if (kind === PLAIN_CELL_TEXT) {
        if (unit >= units.length) throw new Error('Grid page columns are malformed');
        const end = position + units[unit++];
        if (end > text.length) throw new Error('Grid page columns are malformed');
        row.push(text.slice(position, end));
        position = end;
      } else if (kind === PLAIN_CELL_INTEGER || kind === PLAIN_CELL_REAL) {
        if (number >= numbers.length) throw new Error('Grid page columns are malformed');
        row.push(numbers[number++]);
      } else if (kind === PLAIN_CELL_NULL) {
        row.push(null);
      } else if (kind === PLAIN_CELL_BLOB) {
        if (blob >= blobLengths.length) throw new Error('Grid page columns are malformed');
        const end = blobPosition + blobLengths[blob++];
        if (end > blobs.length) throw new Error('Grid page columns are malformed');
        // Its own bytes, as in a page of rows: a view would keep the page's
        // every BLOB for as long as one cell's value is held.
        row.push(blobs.slice(blobPosition, end));
        blobPosition = end;
      } else if (kind === PLAIN_CELL_BIG_INTEGER || kind === PLAIN_CELL_BIG_ROWID) {
        if (integer >= integers.length) throw new Error('Grid page columns are malformed');
        const value = integers[integer++];
        row.push(kind === PLAIN_CELL_BIG_ROWID ? value.toString() : Number(value));
      } else {
        throw new Error('Grid page columns are malformed');
      }
    }
    rows[rowIndex] = row;
  }
  if (
    number !== numbers.length || unit !== units.length || position !== text.length
    || integer !== integers.length || blob !== blobLengths.length || blobPosition !== blobs.length
  ) {
    throw new Error('Grid page columns are malformed');
  }
  return rows;
}

/**
 * A page answer as fetchTableData's callers read it: a plain page's columns
 * rebuilt into its rows, in the place and key order rows have in every other
 * answer. Any other answer as it came.
 */
export function withGridPageRows<T>(answer: T): T {
  if (!answer || typeof answer !== 'object' || !('columns' in answer)) return answer;
  const { headers, columns, ...rest } = answer as unknown as { headers: unknown; columns: GridPageColumns };
  return { headers, rows: rowsFromGridPageColumns(columns), ...rest } as unknown as T;
}

/**
 * Row `rowIndex` of a plain page as decodeRow's source row would hold it
 * (an INTEGER as a BigInt): what keyset anchors are minted from.
 */
export function gridPageSourceRow(columns: GridPageColumns, rowIndex: number): (CellValue | bigint)[] {
  const { columnCount, kinds, numbers, units, integers, blobLengths, blobs } = columns;
  // The numbers, lengths, characters and bytes of the rows before this one.
  let number = 0;
  let unit = 0;
  let position = 0;
  let integer = 0;
  let blob = 0;
  let blobPosition = 0;
  for (let cell = 0; cell < rowIndex * columnCount; cell++) {
    const kind = kinds[cell];
    if (kind === PLAIN_CELL_TEXT) position += units[unit++];
    else if (kind === PLAIN_CELL_INTEGER || kind === PLAIN_CELL_REAL) number++;
    else if (kind === PLAIN_CELL_BLOB) blobPosition += blobLengths[blob++];
    else if (kind !== PLAIN_CELL_NULL) integer++;
  }
  const row: (CellValue | bigint)[] = [];
  for (let cell = rowIndex * columnCount; cell < (rowIndex + 1) * columnCount; cell++) {
    const kind = kinds[cell];
    if (kind === PLAIN_CELL_TEXT) {
      const end = position + units[unit++];
      row.push(columns.text.slice(position, end));
      position = end;
    } else if (kind === PLAIN_CELL_INTEGER) {
      row.push(BigInt(numbers[number++]));
    } else if (kind === PLAIN_CELL_REAL) {
      row.push(numbers[number++]);
    } else if (kind === PLAIN_CELL_BIG_INTEGER || kind === PLAIN_CELL_BIG_ROWID) {
      row.push(integers[integer++]);
    } else if (kind === PLAIN_CELL_BLOB) {
      const end = blobPosition + blobLengths[blob++];
      row.push(blobs.slice(blobPosition, end));
      blobPosition = end;
    } else {
      row.push(null);
    }
  }
  return row;
}

