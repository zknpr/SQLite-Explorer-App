/**
 * A plain grid page's columns (GridPageColumns): what the WebAssembly worker
 * sends the host in place of a page's rows when every cell is plain
 * (cell-pack.ts readPlainRow, worker.js fetchTableData), and how the host
 * rebuilds the rows (desktop-host.js). Its own module so that the page's
 * bundle takes this and nothing of the reader.
 */
import type { CellValue } from './types';

/** What a cell of a plain grid page is (GridPageColumns.kinds). */
export const PLAIN_CELL_NULL = 0;
export const PLAIN_CELL_INTEGER = 1;
export const PLAIN_CELL_REAL = 2;
export const PLAIN_CELL_TEXT = 3;

/**
 * A grid page whose every cell is NULL, a safe INTEGER, a REAL or plain UTF-8
 * TEXT, as the WebAssembly worker sends it to the host in place of its rows:
 * each cell's kind, the numbers and the TEXT cells' UTF-16 lengths in typed
 * arrays the worker transfers, and every TEXT cell's string, in cell order,
 * in one string. Structured clone then copies one string and moves three
 * buffers, where a page of rows cost it a value at a time: in the app 23-27
 * ms for a 5,000-row, 51-column page, against 3 ms to rebuild its rows from
 * this (rowsFromGridPageColumns).
 */
export interface GridPageColumns {
  rowCount: number;
  columnCount: number;
  /** One per cell, row by row: PLAIN_CELL_*. */
  kinds: Uint8Array;
  /** One per INTEGER or REAL cell, in cell order. */
  numbers: Float64Array;
  /** One per TEXT cell, in cell order: its string's UTF-16 length in `text`. */
  units: Uint32Array;
  text: string;
}

/**
 * The rows of a plain page (GridPageColumns), as the WebAssembly worker's
 * page would have carried them: NULL, a number, or a TEXT cell's string,
 * each row a dense array. Throws, building nothing, when the columns do not
 * describe exactly rowCount x columnCount cells: every number, length and
 * character must be used, none read past its array.
 */
export function rowsFromGridPageColumns(columns: GridPageColumns): CellValue[][] {
  const { rowCount, columnCount, kinds, numbers, units, text } = columns ?? ({} as GridPageColumns);
  if (
    !Number.isSafeInteger(rowCount) || rowCount < 0
    || !Number.isSafeInteger(columnCount) || columnCount < 0
    || !(kinds instanceof Uint8Array) || kinds.length !== rowCount * columnCount
    || !(numbers instanceof Float64Array) || !(units instanceof Uint32Array) || typeof text !== 'string'
  ) {
    throw new Error('Grid page columns are malformed');
  }
  const rows: CellValue[][] = new Array(rowCount);
  let cell = 0;
  let number = 0;
  let unit = 0;
  let position = 0;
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
      } else {
        throw new Error('Grid page columns are malformed');
      }
    }
    rows[rowIndex] = row;
  }
  if (number !== numbers.length || unit !== units.length || position !== text.length) {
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
  const { columnCount, kinds, numbers, units } = columns;
  // The numbers, lengths and characters of the rows before this one.
  let number = 0;
  let unit = 0;
  let position = 0;
  for (let cell = 0; cell < rowIndex * columnCount; cell++) {
    const kind = kinds[cell];
    if (kind === PLAIN_CELL_TEXT) position += units[unit++];
    else if (kind !== PLAIN_CELL_NULL) number++;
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
    } else {
      row.push(null);
    }
  }
  return row;
}

