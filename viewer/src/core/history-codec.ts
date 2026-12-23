/**
 * The page's half of engine-side history (viewer/worker/engine-history.js):
 * the request a batch edit or a row delete crosses as, ONE JSON text that
 * SQLite expands with jsonb_each and decodes exactly (decodeTagged there).
 *
 * Every value is tagged so the engine can rebuild it bit for bit; the rules
 * are the ones worker.js binds by: a safe integer (and a bigint in int64) is
 * INTEGER, any other number REAL, a string TEXT, a Uint8Array BLOB, null NULL.
 *   NULL 0 | INTEGER 1, a JSON integer or decimal text | REAL 2, an integer
 *   mantissa m (|m| < 2^53) and a binary exponent e, value m * 2^e (SQLite's
 *   decimal parse is not guaranteed to give back the double JavaScript
 *   printed) | -0 3 | +Infinity 4 | -Infinity 5 | TEXT 6, a JSON string
 *   (SQLite decodes \u0000 to a NUL inside the TEXT and a lone surrogate's
 *   escape to its 3-byte form; TEXT that looks like JSON stays TEXT) |
 *   TEXT_BYTES 7, hex of database-encoded bytes | BLOB 8, hex.
 * -0 travels as its own tag: what it stores is the engine's to decide
 * (WebAssembly binds it as INTEGER 0, the native engine as REAL -0.0; in a
 * column of INTEGER, NUMERIC or REAL affinity both store 0: engine-history.js
 * editCells).
 * NaN is NULL, as SQLite stores a NaN bind.
 *
 * The checks that refuse a request before it is sent are the ones worker.js
 * made before its first statement, with the same messages: a read-only row
 * token, mixed identity kinds, a cell named twice, a new value over the edit
 * limit. The engine checks the request's structure again and refuses anything
 * it cannot decode; it never trusts these checks for its own integrity.
 */
import { assertCellValuesWithinEditLimit } from './cell-edit-policy';
import {
  assertMutableRecordId,
  decodePrimaryKeyRecordIdWithClasses,
  isPrimaryKeyRecordId
} from './row-identity';
import { foldSqliteIdentifier } from './integer-utils';
import { validateRowId } from './sql-utils';
import type { CellUpdate, CellValue, RecordId } from './types';

export const HISTORY_VALUE_TAG = Object.freeze({
  NULL: 0, INTEGER: 1, REAL: 2, NEG_ZERO: 3, POS_INF: 4, NEG_INF: 5, TEXT: 6, TEXT_BYTES: 7, BLOB: 8
});
const TAG = HISTORY_VALUE_TAG;

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
const HEX = Array.from({ length: 256 }, (_, i) => (i < 16 ? '0' : '') + i.toString(16));

function hex(bytes: Uint8Array): string {
  // The runtime's own where it has one (WKWebView, tjs): the same lower-case
  // text, where the loop built a 16 MiB value's a byte at a time.
  const native = (Uint8Array.prototype as { toHex?: () => string }).toHex;
  if (typeof native === 'function') return native.call(bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += HEX[bytes[i]];
  return out;
}

const view = new DataView(new ArrayBuffer(8));
/** A finite nonzero double as [mantissa, exponent], value = m * 2^e, |m| < 2^53, e >= -1074. */
export function decomposeDouble(x: number): [number, number] {
  view.setFloat64(0, x);
  const hi = view.getUint32(0);
  const lo = view.getUint32(4);
  const exp = (hi >>> 20) & 0x7ff;
  const frac = (hi & 0xfffff) * 4294967296 + lo;
  let m = exp === 0 ? frac : frac + 4503599627370496;
  let e = exp === 0 ? -1074 : exp - 1075;
  while (m !== 0 && m % 2 === 0 && e < 1023) { m /= 2; e++; }
  return [hi >>> 31 ? -m : m, e];
}

function pushReal(out: unknown[], value: number): void {
  if (Object.is(value, -0)) { out.push(TAG.NEG_ZERO); return; }
  if (value === Infinity) { out.push(TAG.POS_INF); return; }
  if (value === -Infinity) { out.push(TAG.NEG_INF); return; }
  if (value === 0) { out.push(TAG.REAL, 0, 0); return; }
  const [m, e] = decomposeDouble(value);
  out.push(TAG.REAL, m, e);
}

function pushInteger(out: unknown[], value: bigint): void {
  if (value < INT64_MIN || value > INT64_MAX) {
    throw new RangeError(`Integer ${value} is outside SQLite's 64-bit INTEGER range`);
  }
  const number = Number(value);
  out.push(TAG.INTEGER, Number.isSafeInteger(number) ? number : value.toString());
}

/** Push a cell value's [tag, a?, b?] onto out. */
export function pushHistoryValue(out: unknown[], value: CellValue | undefined): void {
  if (value === null || value === undefined) { out.push(TAG.NULL); return; }
  switch (typeof value) {
    case 'number':
      if (Number.isNaN(value)) { out.push(TAG.NULL); return; }
      if (Object.is(value, -0)) { out.push(TAG.NEG_ZERO); return; }
      if (Number.isSafeInteger(value)) { out.push(TAG.INTEGER, value); return; }
      pushReal(out, value);
      return;
    case 'bigint':
      pushInteger(out, value);
      return;
    case 'string':
      out.push(TAG.TEXT, value);
      return;
    default:
      if (value instanceof Uint8Array) { out.push(TAG.BLOB, hex(value)); return; }
      throw new TypeError(`Cannot encode a ${Object.prototype.toString.call(value)} cell value`);
  }
}

/**
 * A WITHOUT ROWID key member as an edit carries it (encodeKeyIdentity), from
 * the value a page read: the classes encodePrimaryKeyValue gives a record id
 * (a bigint INTEGER, a number REAL, a string TEXT, bytes BLOB).
 */
export function pushKeyMemberValue(out: unknown[], value: CellValue | bigint): void {
  if (typeof value === 'bigint') pushInteger(out, value);
  else if (typeof value === 'number') pushReal(out, value);
  else if (typeof value === 'string') out.push(TAG.TEXT, value);
  else if (value instanceof Uint8Array) out.push(TAG.BLOB, hex(value));
  else throw new TypeError(`A primary-key member cannot be ${value === null ? 'NULL' : typeof value}`);
}

/** A rowid as the request carries it: a JSON integer when safe, else a tagged INTEGER. */
function encodeRowIdIdentity(rowId: RecordId): number | unknown[] {
  const canonical = validateRowId(rowId);
  if (typeof canonical === 'number' && Number.isSafeInteger(canonical)) return canonical;
  const nested: unknown[] = [];
  pushInteger(nested, BigInt(canonical));
  return nested;
}

/**
 * A WITHOUT ROWID record id as the request carries it: its key members in
 * declared order, each tagged by the storage class the record id names (so
 * REAL 1.0 stays REAL: the engine guards each member's class as
 * buildRecordIdentityPredicate does). The members travel by position, so
 * every record id of a request must name the same key columns in the same
 * order (keyColumns, which the worker holds to the table's declared key):
 * one that names them otherwise is refused, never matched by position.
 */
function encodeKeyIdentity(recordId: string, keyColumns: readonly string[] | undefined): { members: unknown[]; columns: string[] } {
  const decoded = decodePrimaryKeyRecordIdWithClasses(recordId);
  if (keyColumns && (decoded.columns.length !== keyColumns.length
    || decoded.columns.some((column, index) => column !== keyColumns[index]))) {
    throw new Error(
      `Primary-key identity columns do not match the declared key (${keyColumns.join(', ')})`
    );
  }
  const members = decoded.values.map((value, index) => {
    const member: unknown[] = [];
    switch (decoded.storageClasses[index]) {
      case 'integer': pushInteger(member, BigInt(value as string | number)); break;
      case 'real': pushReal(member, value as number); break;
      case 'text': member.push(TAG.TEXT, value); break;
      default: member.push(TAG.BLOB, hex(value as Uint8Array));
    }
    return member;
  });
  return { members, columns: decoded.columns };
}

export interface EncodedRowIdentities {
  /** 'rowid' or 'primaryKey', what every identity in the request is. */
  identity: 'rowid' | 'primaryKey';
  /** For a primary key: the key's column names, as the record ids name them. */
  keyColumns?: string[];
}

function identityKindOf(rowIds: readonly RecordId[]): 'rowid' | 'primaryKey' {
  const primaryKey = rowIds.some(isPrimaryKeyRecordId);
  if (primaryKey && !rowIds.every(isPrimaryKeyRecordId)) {
    throw new Error('Cannot mix rowid and primary-key row identities');
  }
  return primaryKey ? 'primaryKey' : 'rowid';
}

export interface EncodedCellEdits extends EncodedRowIdentities {
  /** The columns the edits name, each once (as first spelled); edits index into it. */
  columns: string[];
  /** JSON text: [[identity, columnIndex, tag, a?, b?], ...] in the batch's order. */
  edits: string;
  /** How many cells. */
  n: number;
  /** True when a cell is a JSON merge (operation 'json_patch'): element[5] is 1 for it. */
  patch?: boolean;
  /** An edit of one cell: the value the page showed there (encodeShownValue), [tag, a?, b?]. */
  shown?: unknown[];
}

/** The code of the answer to an edit refused because its cell no longer holds `shown` (worker.js cellChangeCheck). */
export const CHANGED_CELL_CODE = 'ERR_CHANGED_CELL';

/**
 * The value an edited cell was shown with, for the engine to hold against the
 * stored one where another program has committed since (worker.js
 * cellChangeCheck); undefined where the page's value need not be the stored
 * one: a file put in the cell (the grid may hold only the start of what it
 * replaces), an integer past 2^53, which the page holds rounded, and text with
 * bytes that did not decode. Bytes are not compared.
 */
export function encodeShownValue(value: CellValue, shown: CellValue | undefined): unknown[] | undefined {
  if (shown === undefined || value instanceof Uint8Array) return undefined;
  if (typeof shown === 'number' ? Number.isInteger(shown) && !Number.isSafeInteger(shown)
    : typeof shown === 'string' ? /[\ufffd\ud800-\udfff]/u.test(shown)
      : shown !== null) return undefined;
  const encoded: unknown[] = [];
  pushHistoryValue(encoded, shown);
  return encoded;
}

/**
 * Whether a stored value is the one the page showed. A cell shows what was
 * typed until its page is read again, so a number and the text SQLite's
 * affinity makes of it, or the reverse, are the same value.
 */
export function isShownValue(stored: unknown, shown: CellValue): boolean {
  if (stored === null || shown === null) return stored === shown;
  if (stored instanceof Uint8Array) return false;
  if (typeof stored === typeof shown) return stored === shown;
  const text = typeof stored === 'string' ? stored : String(shown);
  return text.trim() !== '' && Number(stored) === Number(shown);
}

/**
 * The batch edit as updateCellBatch takes it. Refuses, as worker.js did before
 * its first statement: a read-only row token, mixed identity kinds, a cell
 * named twice (the same row and the same column under SQLite's ASCII folding),
 * and a new value over the edit limit (when one is given).
 */
export function encodeCellEdits(
  table: string,
  updates: readonly CellUpdate[],
  maxEditValueBytes?: number | null
): EncodedCellEdits {
  for (const update of updates) assertMutableRecordId(update.rowId);
  const identity = identityKindOf(updates.map(update => update.rowId));
  const columns: string[] = [];
  const columnIndex = new Map<string, number>();
  const seen = new Set<string>();
  const edits: unknown[] = new Array(updates.length);
  let patch = false;
  let keyColumns: string[] | undefined;
  for (let i = 0; i < updates.length; i++) {
    const update = updates[i];
    if (typeof update.column !== 'string' || update.column.length === 0) {
      throw new Error('Column name is required');
    }
    const folded = foldSqliteIdentifier(update.column);
    let col = columnIndex.get(folded);
    if (col === undefined) {
      col = columns.length;
      columns.push(update.column);
      columnIndex.set(folded, col);
    }
    let encodedIdentity: unknown;
    let identityKey: string;
    if (identity === 'primaryKey') {
      const key = encodeKeyIdentity(update.rowId as string, keyColumns);
      encodedIdentity = key.members;
      keyColumns ??= key.columns;
      identityKey = `primary-key:${String(update.rowId)}`;
    } else {
      encodedIdentity = encodeRowIdIdentity(update.rowId);
      identityKey = `rowid:${String(validateRowId(update.rowId))}`;
    }
    const target = identityKey + '\u0000' + col;
    if (seen.has(target)) {
      throw new Error(
        `Batch update for ${table} contains a duplicate row identity/column target: ` +
        `${String(update.rowId)} / ${update.column}`
      );
    }
    seen.add(target);
    const element: unknown[] = [encodedIdentity, col];
    pushHistoryValue(element, update.value);
    if ((update.operation ?? 'set') === 'json_patch') {
      while (element.length < 5) element.push(0);
      element.push(1);
      patch = true;
    } else if (update.operation !== undefined && update.operation !== 'set') {
      throw new Error(`Unsupported cell update operation: ${String(update.operation)}`);
    }
    edits[i] = element;
  }
  // Every new value, under the default limit when none is given (a null
  // limit is the JSON lane's absent one), as worker.js checked them.
  assertCellValuesWithinEditLimit(updates.map(update => update.value), maxEditValueBytes ?? undefined);
  const shown = updates.length === 1 && !patch ? encodeShownValue(updates[0].value, updates[0].shown) : undefined;
  return {
    identity,
    ...(keyColumns ? { keyColumns } : {}),
    columns,
    edits: JSON.stringify(edits),
    n: updates.length,
    ...(patch ? { patch: true } : {}),
    ...(shown ? { shown } : {})
  };
}

export interface EncodedRowIds extends EncodedRowIdentities {
  /** JSON text: [[identity], ...] in the request's order (an element's identity first, as an edit's). */
  ids: string;
  n: number;
  /**
   * What the identities cost the undo tracker as the page names them
   * (estimateUndoMemoryBytes: 8 a number, 2 a UTF-16 unit of a record id):
   * the delete's undo budget counts them (delete-history.ts).
   */
  identityBytes: number;
}

/** A delete's row identities as deleteRows takes them. */
export function encodeRowIds(rowIds: readonly RecordId[]): EncodedRowIds {
  for (const rowId of rowIds) assertMutableRecordId(rowId);
  const identity = identityKindOf(rowIds);
  let keyColumns: string[] | undefined;
  let identityBytes = 0;
  const ids = rowIds.map(rowId => {
    identityBytes += typeof rowId === 'string' ? rowId.length * 2 : 8;
    if (identity === 'rowid') return [encodeRowIdIdentity(rowId)];
    const key = encodeKeyIdentity(rowId as string, keyColumns);
    keyColumns ??= key.columns;
    return [key.members];
  });
  return {
    identity,
    ...(keyColumns ? { keyColumns } : {}),
    ids: JSON.stringify(ids),
    n: rowIds.length,
    identityBytes
  };
}
