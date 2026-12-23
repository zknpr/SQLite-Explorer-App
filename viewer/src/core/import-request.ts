/**
 * The page's half of a set-based import (viewer/worker/worker.js importRows):
 * the mapped rows crossing as ONE JSON text that SQLite expands with
 * jsonb_each and writes with one INSERT ... SELECT. As row objects they were
 * 100,000 objects to parse, decode, check and bind one at a time in the native
 * sidecar's QuickJS, which has no JIT.
 *
 * Only rows whose statement would be the same for every one of them are
 * encoded: plain objects that name the same columns, holding strings, numbers
 * and nulls (all a CSV or JSON source gives). encodeImportRows answers null
 * for anything else, and the caller sends the row objects, which the worker
 * writes, or refuses, a row at a time: no refusal is made here.
 *
 * A row is an array of its columns' values in the order of `columns`:
 *   - a plain column (no IMPORT_COLUMN_TAGGED) takes one place, the JSON
 *     string, integer or null itself, each of which SQLite reads back exactly;
 *   - a scaled one (IMPORT_COLUMN_SCALED), of numbers and nulls with few
 *     decimals, takes one place too: the integer the number is times a power of
 *     ten, the same for the column. SQLite divides it again, and one IEEE
 *     division of two exact operands gives the double the page checked it to;
 *   - a tagged one takes three, [tag, a, b] as history-codec.ts tags a value
 *     (engine-history.js decodeTagged): any other column that holds a number
 *     SQLite would not read back as it is bound.
 *
 * NUMBERS follow the engines' binding, not pushHistoryValue: a whole number
 * within int32 is INTEGER, and every other one REAL, also a whole number past
 * int32 (sqljs-shim.js toBindableValue, sql.js bindNumber). -0 has its own tag.
 *
 * SQLite finds a value by walking its row's array from the start, so rows of
 * many columns whose values take several such walks cost it more than they save
 * (MAX_STEPS_A_VALUE): those cross as row objects.
 *
 * The worker does not rely on these checks for its own integrity: it holds the
 * request to its structure and the import's limits, and each row to its width
 * and the edit limit. A value written otherwise than here (an array, a tag of
 * bytes) is stored as SQLite reads it, no more than a console statement may do.
 */
import { IMPORT_MAX_CELLS, IMPORT_MAX_COLUMNS, IMPORT_MAX_ROWS } from './bulk-import';
import { assertCellValuesWithinEditLimit, assertCellValueWithinEditLimit } from './cell-edit-policy';
import { decomposeDouble, HISTORY_VALUE_TAG as TAG } from './history-codec';
import { foldSqliteIdentifier } from './integer-utils';
import type { CellValue } from './types';

/** The column holds a value a column of numeric affinity may turn into a negative zero (worker.js negativeZeroFold). */
export const IMPORT_COLUMN_NEGATIVE_ZERO = 1;
/** The column's values are tagged. */
export const IMPORT_COLUMN_TAGGED = 2;
/** The column's values are integers of a power of ten: IMPORT_SCALES[kind >> IMPORT_SCALE_SHIFT]. */
export const IMPORT_COLUMN_SCALED = 4;
export const IMPORT_SCALE_SHIFT = 3;
/** Literals: each power exact, whatever an engine's ** answers. */
export const IMPORT_SCALES: readonly number[] = [1, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15];
/** A scaled integer is at most this: the double it is rounded from is then within a quarter of it. */
const MAX_SCALED = 2 ** 50;
/**
 * The array elements SQLite may pass for a value, on average over the columns.
 * Measured on the native engine: about 2 ns an element, and a row at a time
 * takes as long as one statement that passes about 330 a value.
 */
const MAX_STEPS_A_VALUE = 200;

export interface EncodedImportRows {
  columns: string[];
  /** One a column: IMPORT_COLUMN_* flags, and a scaled column's scale above them. */
  kinds: number[];
  n: number;
  /** JSON text: [[value, ...], ...], one array a row. */
  rows: string;
}

type ImportRow = Record<string, CellValue>;

const isInt32 = (value: number): boolean => value === (value | 0) && !Object.is(value, -0);

/** True of every text that may be a negative zero to a numeric column, and of few others: a minus sign, then no number away from zero. */
const mayBeNegativeZero = (text: string): boolean =>
  text < '.' && /^[\t-\r ]*-/.test(text) && !(Math.abs(Number(text)) >= 1e-300);

/** The first scale from `from` on at which `value` is an integer, or -1. */
function scaleOf(value: number, from: number): number {
  for (let scale = from; scale < IMPORT_SCALES.length; scale++) {
    const scaled = Math.round(value * IMPORT_SCALES[scale]);
    if (!(Math.abs(scaled) <= MAX_SCALED)) return -1;
    if (scaled / IMPORT_SCALES[scale] === value) return scale;
  }
  return -1;
}

/** `rows` as one request, or null where they have to cross as row objects. */
export function encodeImportRows(rows: unknown, maxEditValueBytes?: number): EncodedImportRows | null {
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > IMPORT_MAX_ROWS) return null;
  const isRow = (row: unknown): row is ImportRow =>
    row !== null && typeof row === 'object' && Object.prototype.toString.call(row) === '[object Object]';
  if (!isRow(rows[0])) return null;
  const columns = Object.keys(rows[0]);
  const width = columns.length;
  if (width === 0 || width > IMPORT_MAX_COLUMNS || width * rows.length > IMPORT_MAX_CELLS) return null;
  if (new Set(columns.map(foldSqliteIdentifier)).size !== width) return null;
  const kinds = new Array<number>(width).fill(0);
  // Of each column's numbers: the scale all have (-1: none), and the largest.
  const scales = new Array<number>(width).fill(0);
  const largest = new Array<number>(width).fill(0);
  try {
    const limit = assertCellValuesWithinEditLimit([], maxEditValueBytes);
    for (const row of rows) {
      if (!isRow(row)) return null;
      const keys = Object.keys(row);
      if (keys.length !== width) return null;
      for (let c = 0; c < width; c++) {
        const column = columns[c];
        // The same columns in another order are the same row.
        if (keys[c] !== column && !Object.prototype.hasOwnProperty.call(row, column)) return null;
        const value = row[column];
        if (typeof value === 'string') {
          // Past a third of the limit in length it may be over it in UTF-8.
          if (value.length * 3 > limit) assertCellValueWithinEditLimit(value, limit);
          if (mayBeNegativeZero(value)) kinds[c] |= IMPORT_COLUMN_NEGATIVE_ZERO;
          scales[c] = -1;
        } else if (typeof value === 'number') {
          if (!isInt32(value)) {
            kinds[c] |= Object.is(value, -0) ? IMPORT_COLUMN_TAGGED | IMPORT_COLUMN_NEGATIVE_ZERO : IMPORT_COLUMN_TAGGED;
            if (scales[c] >= 0) scales[c] = Object.is(value, -0) ? -1 : scaleOf(value, scales[c]);
          }
          if (Math.abs(value) > largest[c]) largest[c] = Math.abs(value);
        } else if (value !== null) return null;
      }
    }
  } catch {
    // A value over the edit limit, or a limit that is none: the worker's refusal to word.
    return null;
  }
  let place = 0;
  let steps = 0;
  for (let c = 0; c < width; c++) {
    const scale = scales[c];
    if ((kinds[c] & IMPORT_COLUMN_TAGGED) !== 0 && scale >= 0 && largest[c] * IMPORT_SCALES[scale] <= MAX_SCALED) {
      kinds[c] = IMPORT_COLUMN_SCALED | scale << IMPORT_SCALE_SHIFT;
    }
    steps += place * (kinds[c] === 0 ? 1 : 3) * ((kinds[c] & IMPORT_COLUMN_NEGATIVE_ZERO) !== 0 ? 4 : 1);
    place += placesOf(kinds[c]);
  }
  if (steps > width * MAX_STEPS_A_VALUE) return null;
  const encoded = rows.map((row: ImportRow) => {
    const out: unknown[] = [];
    for (let c = 0; c < width; c++) {
      const value = row[columns[c]];
      if ((kinds[c] & IMPORT_COLUMN_TAGGED) !== 0) pushTagged(out, value);
      else if (kinds[c] >= IMPORT_COLUMN_SCALED && value !== null) out.push(Math.round(value as number * IMPORT_SCALES[scales[c]]));
      else out.push(value);
    }
    return out;
  });
  return { columns, kinds, n: rows.length, rows: JSON.stringify(encoded) };
}

function pushTagged(out: unknown[], value: CellValue): void {
  if (typeof value === 'string') out.push(TAG.TEXT, value, 0);
  else if (typeof value !== 'number' || Number.isNaN(value)) out.push(TAG.NULL, 0, 0);
  else if (isInt32(value)) out.push(TAG.INTEGER, value, 0);
  else if (Object.is(value, -0)) out.push(TAG.NEG_ZERO, 0, 0);
  else if (value === Infinity) out.push(TAG.POS_INF, 0, 0);
  else if (value === -Infinity) out.push(TAG.NEG_INF, 0, 0);
  else {
    const [mantissa, exponent] = decomposeDouble(value);
    out.push(TAG.REAL, mantissa, exponent);
  }
}

/** Whether importRows was handed encodeImportRows' request rather than row objects. */
export const isEncodedImport = (value: unknown): value is EncodedImportRows =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && typeof (value as EncodedImportRows).rows === 'string';

const malformed = () => new Error('importRows takes row objects, or the request import-request.ts encodeImportRows makes');

const placesOf = (kind: number): number => ((kind & IMPORT_COLUMN_TAGGED) !== 0 ? 3 : 1);
/** The places one row of the request takes. */
export const importRowWidth = (request: EncodedImportRows): number =>
  request.kinds.reduce((places, kind) => places + placesOf(kind), 0);
const isKind = (kind: unknown): boolean => Number.isInteger(kind) && (kind as number) >= 0 && ((kind as number) < IMPORT_COLUMN_SCALED
  || ((kind as number) % (1 << IMPORT_SCALE_SHIFT) === IMPORT_COLUMN_SCALED && (kind as number) >> IMPORT_SCALE_SHIFT < IMPORT_SCALES.length));

/** Holds a request to its shape and the import's limits; its rows' text is SQLite's to check, or decodeImportRows'. */
export function assertEncodedImport(request: EncodedImportRows): void {
  const { columns, kinds, n } = request;
  if (!Array.isArray(columns) || columns.length === 0 || columns.some(column => typeof column !== 'string')
    || new Set(columns.map(foldSqliteIdentifier)).size !== columns.length
    || !Array.isArray(kinds) || kinds.length !== columns.length || !kinds.every(isKind)
    || !Number.isSafeInteger(n) || n < 1 || request.rows[0] !== '[') {
    throw malformed();
  }
  if (n > IMPORT_MAX_ROWS) throw new Error(`Import supports at most ${IMPORT_MAX_ROWS.toLocaleString('en-US')} rows`);
  if (columns.length > IMPORT_MAX_COLUMNS) throw new Error(`Import supports at most ${IMPORT_MAX_COLUMNS} columns`);
  if (n * columns.length > IMPORT_MAX_CELLS) {
    throw new Error(
      `Import supports at most ${IMPORT_MAX_CELLS.toLocaleString('en-US')} cells; split the file into smaller imports`
    );
  }
}

/** The row objects a request was made from, for the row-at-a-time import. */
export function decodeImportRows(request: EncodedImportRows): ImportRow[] {
  const { columns, kinds, n } = request;
  const width = importRowWidth(request);
  let parsed: unknown;
  try {
    parsed = JSON.parse(request.rows);
  } catch {
    throw malformed();
  }
  if (!Array.isArray(parsed) || parsed.length !== n) throw malformed();
  return parsed.map((encoded: unknown) => {
    if (!Array.isArray(encoded) || encoded.length !== width) throw malformed();
    let at = 0;
    return Object.fromEntries(columns.map((column, c) => {
      if ((kinds[c] & IMPORT_COLUMN_TAGGED) === 0) {
        const value: unknown = encoded[at++];
        if (kinds[c] >= IMPORT_COLUMN_SCALED && value !== null) {
          if (!Number.isSafeInteger(value)) throw malformed();
          return [column, (value as number) / IMPORT_SCALES[kinds[c] >> IMPORT_SCALE_SHIFT]];
        }
        if (value !== null && typeof value !== 'string' && typeof value !== 'number') throw malformed();
        return [column, value];
      }
      at += 3;
      return [column, untagged(encoded[at - 3], encoded[at - 2], encoded[at - 1])];
    }));
  });
}

function untagged(tag: unknown, a: unknown, b: unknown): CellValue {
  switch (tag) {
    case TAG.NULL: return null;
    case TAG.NEG_ZERO: return -0;
    case TAG.POS_INF: return Infinity;
    case TAG.NEG_INF: return -Infinity;
    case TAG.TEXT:
      if (typeof a === 'string') return a;
      break;
    case TAG.INTEGER:
      if (typeof a === 'number' && isInt32(a)) return a;
      break;
    case TAG.REAL:
      if (Number.isSafeInteger(a) && Number.isSafeInteger(b) && (b as number) >= -1074 && (b as number) <= 1023) {
        const mantissa = a as number;
        const exponent = b as number;
        // Two steps below 2^-1000, where 2^exponent alone is subnormal.
        return exponent < -1000 ? (mantissa * 2 ** (exponent + 100)) * 2 ** -100 : mantissa * 2 ** exponent;
      }
      break;
    default:
  }
  throw malformed();
}
