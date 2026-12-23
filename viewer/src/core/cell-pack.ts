import { escapeIdentifier } from './sql-utils';
import {
  HELPER_METADATA_CHUNK_COLUMNS,
  MAX_UTF8_BYTES_PER_CODE_POINT,
  type CellContainmentQuery
} from './cell-containment';
import {
  PLAIN_CELL_BIG_INTEGER,
  PLAIN_CELL_BIG_ROWID,
  PLAIN_CELL_BLOB,
  PLAIN_CELL_INTEGER,
  PLAIN_CELL_NULL,
  PLAIN_CELL_REAL,
  PLAIN_CELL_TEXT,
  type GridPageColumns
} from './grid-page-columns';
import type { CellValue, ExactIntegerTextMap, OversizedCellMap } from './types';

/**
 * Row-packed transport for 'checked' grid pages, ported from the SQLite
 * Explorer extension's engines (same runtime function, same format). One
 * sqlite_explorer_cell_pack() call per 100 value columns returns a BLOB with
 * everything the four grid cell helpers return for those values; see the
 * format comment above cell_pack in src/runtime/query-plan.c (identical in
 * both repositories). The decoder
 * rebuilds the exact transport row of the 'checked' containment query, so
 * every later stage runs unchanged.
 */

export const CELL_PACK_FUNCTION = 'sqlite_explorer_cell_pack';
const PACK_SOURCE_ALIAS = '__sqlite_explorer_cell_pack_source';
const PACK_VALUE_PREFIX = '__sqlite_explorer_cell_pack_value_';
const PACK_CHUNK_PREFIX = '__sqlite_explorer_cell_pack_';
const PACK_VERSION = 1;
const PACK_HEADER_BYTES = 6;
const MAX_SQLITE_BYTES = 0x7fffffff;

/** Whether a containment query's transport row can be rebuilt from packed rows. */
export function cellPackApplies(query: CellContainmentQuery): boolean {
  return query.rawTextTransport === 'checked'
    && query.metadataMayBeNull
    && !query.metadataTrailer;
}

/**
 * One pack call per chunk of at most 100 value expressions. A direct select
 * leaves the calls unaliased: its ORDER BY and WHERE names could bind to an
 * alias instead of the table column they name.
 */
export function buildCellPackSelectList(
  valueExpressions: readonly string[],
  query: Pick<CellContainmentQuery, 'effectiveInlineCellBytes' | 'valueColumnCount'>,
  aliased = false
): string {
  if (valueExpressions.length !== query.valueColumnCount || valueExpressions.length < 1) {
    throw new Error('Cell packing requires one expression per value column');
  }
  const characters = Math.floor(query.effectiveInlineCellBytes / MAX_UTF8_BYTES_PER_CODE_POINT);
  const calls: string[] = [];
  for (let offset = 0; offset < valueExpressions.length; offset += HELPER_METADATA_CHUNK_COLUMNS) {
    const chunk = valueExpressions.slice(offset, offset + HELPER_METADATA_CHUNK_COLUMNS);
    // An unaliased call is named by its whole text, about 4,000 characters
    // for 100 values. The native binding builds each row as an object keyed
    // by column name and hashes that name again for every row.
    calls.push(
      `${CELL_PACK_FUNCTION}(${query.effectiveInlineCellBytes}, ${characters}, ${chunk.join(', ')})` +
      (aliased ? ` AS ${escapeIdentifier(`${PACK_CHUNK_PREFIX}${calls.length}`)}` : '')
    );
  }
  return calls.join(', ');
}

/**
 * The packed statement over the containment query's own source, as one
 * co-routine. Correct for every source the containment query accepts.
 */
export function buildCellPackWrappedQuery(
  sourceSql: string,
  query: CellContainmentQuery,
  sourceEndsWithOffset: boolean
): string {
  if (sourceEndsWithOffset && !/ OFFSET \d+$/.test(sourceSql)) {
    throw new Error('Cell pack source does not end with an OFFSET clause');
  }
  const names = Array.from({ length: query.valueColumnCount }, (_, index) => (
    escapeIdentifier(`${PACK_VALUE_PREFIX}${index}`)
  ));
  const source = escapeIdentifier(PACK_SOURCE_ALIAS);
  return `WITH ${source} (${names.join(', ')}) AS (\n` +
    (sourceEndsWithOffset ? `${sourceSql}\n)\n` : `SELECT * FROM (\n${sourceSql}\n) LIMIT -1 OFFSET 0\n)\n`) +
    // Nothing after the select list names a column here, so aliases are safe.
    `SELECT ${buildCellPackSelectList(names, query, true)} FROM ${source}`;
}

// sql.js getString(): Emscripten's UTF8ToString over the stored byte length
// is a default TextDecoder, which keeps NUL, replaces malformed bytes with
// U+FFFD and, as build-query-plan.mjs makes the glue, keeps a leading BOM.
// Values must match it, lossy or not.
// txiki's binding decodes differently (it keeps a leading BOM, emits one
// U+FFFD per byte of a truncated sequence and lone surrogates for encoded
// ones), so a native caller re-reads a page that has any such value.
const valueDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
// The text area holds only bytes the runtime found plain; a fatal decoder
// fails the page instead of trusting a wrong verdict.
const plainDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

type TransportValue = CellValue | bigint;

function malformed(rowIndex: number, chunk: number, detail: string): Error {
  return new Error(`Packed cell row ${rowIndex}, chunk ${chunk} is malformed: ${detail}`);
}

function checkRealText(source: Uint8Array, start: number, end: number, rowIndex: number, chunk: number): void {
  for (let index = start; index < end; index++) {
    const code = source[index];
    // SQLite's REAL text is printable ASCII: digits, sign, '.', 'e', "Inf".
    if (code < 0x21 || code > 0x7e) throw malformed(rowIndex, chunk, 'REAL text is not ASCII');
  }
}

// Literals: every power up to 1e22 is an exact double.
const EXACT_POWERS_OF_TEN = [
  1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11,
  1e12, 1e13, 1e14, 1e15, 1e16, 1e17, 1e18, 1e19, 1e20, 1e21, 1e22
];

/**
 * Whether the bytes [start, end) are String(value), decided without
 * formatting value: 1 if they are, 0 if they are not, -1 when the bytes
 * alone cannot tell (the caller then compares with String(value)).
 *
 * Only a plain decimal "-?(0|[1-9][0-9]*)\.[0-9]*[1-9]" with at most 15
 * significant digits is decided. Its digits as an integer M are below
 * 2^53 and 10^f is exact for f <= 22, so M / 10^f is Number(text),
 * correctly rounded. If that is not value, the text is not
 * String(value), which always reads back as value: 0.
 * If it is value and the text has at most five zeros after "0.", value is
 * at least 1e-6, a normal double. A normal double's rounding interval is
 * narrower than the gap between any two decimals of at most 15
 * significant digits, so this text is the only such decimal that reads
 * back as value. String(value) uses the fewest digits that read back,
 * so it has these digits and this decimal point, and for a non-integer
 * from 1e-6 to below 1e21 it writes them in this same plain form: 1.
 */
export function realTextIsOwn(source: Uint8Array, start: number, end: number, value: number): number {
  // An integral REAL's "N.0" goes to the caller's '.0' check.
  if (start >= end || source[end - 1] === 0x30) return -1;
  let index = start;
  const negative = source[index] === 0x2d;
  if (negative) index++;
  let mantissa = 0;
  let digits = 0;
  const integerStart = index;
  while (index < end && source[index] >= 0x30 && source[index] <= 0x39) {
    mantissa = mantissa * 10 + (source[index] - 0x30);
    if (mantissa > 0) digits++;
    index++;
  }
  const integerDigits = index - integerStart;
  if (integerDigits === 0 || index === end || source[index] !== 0x2e) return -1;
  index++;
  const fractionStart = index;
  while (index < end && source[index] >= 0x30 && source[index] <= 0x39) {
    mantissa = mantissa * 10 + (source[index] - 0x30);
    if (mantissa > 0) digits++;
    index++;
  }
  const fractionDigits = index - fractionStart;
  if (index !== end || fractionDigits === 0 || digits > 15 || fractionDigits > 22) return -1;
  const parsed = mantissa / EXACT_POWERS_OF_TEN[fractionDigits];
  if ((negative ? -parsed : parsed) !== value) return 0;
  if (integerDigits > 1 && source[integerStart] === 0x30) return -1;
  // Below 1, digits after "0." beyond the fraction's significant ones are zeros.
  if (integerDigits === 1 && source[integerStart] === 0x30 && fractionDigits - digits > 5) return -1;
  return 1;
}

// Plain cells of at least this many bytes are decoded on their own. A slice
// of a shared decoded area is a SlicedString, and every later per-character
// pass over it (utf8ByteLength, wire estimates) pays the indirection; for
// short cells one decode call per cell costs more than that.
const SEPARATE_DECODE_BYTES = 256;
// Raw non-plain TEXT bytes are pooled like decodeRawTextColumns' slabs, so a
// page never holds one backing store per cell.
const RAW_SLAB_BYTES = 64 * 1024;

/**
 * Rebuilds 'checked' containment transport rows from packed chunks: values,
 * the metadata token string or NULL, then raw-TEXT slots for
 * rawTextColumnIndices. INTEGERs are BigInt, as sql.js returns them with
 * useBigInt. When the query carries REAL text, the SQLite text of each REAL
 * that differs from String(value) goes to exactTexts instead of a packed
 * REAL text column: what normalizeIntegerRowsForTransport keeps of those.
 *
 * decodeRow reads each chunk at [start, start + length) of one byte source.
 * The source may be a view of the WASM heap that is only valid until the next
 * step: nothing returned aliases it. Strings are decoded, BLOB values are
 * copied as sql.js getBlob() copies them, and raw TEXT bytes go to slabs.
 */
export class CellPackDecoder {
  readonly chunkCount: number;
  private readonly valueCount: number;
  private readonly limit: number;
  private readonly keepRealTexts: boolean;
  private readonly rawSlotOfColumn: Int32Array;
  private readonly rawStart: number;
  private readonly width: number;
  // Column, UTF-16 length, byte length and area offset of each plain cell in a chunk.
  private readonly areaColumns = new Int32Array(HELPER_METADATA_CHUNK_COLUMNS);
  private readonly areaUnits = new Int32Array(HELPER_METADATA_CHUNK_COLUMNS);
  private readonly areaLengths = new Int32Array(HELPER_METADATA_CHUNK_COLUMNS);
  private slab: Uint8Array | undefined;
  private slabOffset = 0;
  // Every row starts as a copy of this one: an array V8 holds packed, as
  // new Array(width) is not (it starts with holes and stays "holey" after
  // they are filled), and structured clone (worker to host) copies a holey
  // array element by element, as a sparse one: 3-5 times as long for a page.
  private readonly emptyRow: TransportValue[];
  /** TEXT values decoded lossily or from non-plain bytes, in sql.js's way. */
  nonPlainTextValues = 0;
  /** Row index -> value column -> SQLite text, for each REAL whose text differs from String(value). */
  exactTexts: ExactIntegerTextMap | undefined;
  /** The plain page being read (startPlainPage), or undefined. */
  private plain: PlainPageState | undefined;

  constructor(query: CellContainmentQuery) {
    if (!cellPackApplies(query)) {
      throw new Error('Cell packing requires checked transport without a metadata trailer');
    }
    this.valueCount = query.valueColumnCount;
    this.limit = query.effectiveInlineCellBytes;
    if (!Number.isSafeInteger(this.limit) || this.limit < 0 || this.limit > MAX_SQLITE_BYTES) {
      throw new Error(`Invalid cell window ${this.limit}`);
    }
    this.chunkCount = Math.ceil(this.valueCount / HELPER_METADATA_CHUNK_COLUMNS);
    const realChunkCount = query.numericTransport.packedRealTextColumnCount ?? 0;
    if (realChunkCount !== 0 && realChunkCount !== this.chunkCount) {
      throw new Error('Packed REAL text columns do not match the value chunks');
    }
    // Without the sidecar the page has no REAL text, as on the helper path.
    this.keepRealTexts = realChunkCount > 0;
    if (query.rawTextColumnStart !== this.valueCount + 1) {
      throw new Error('Raw TEXT slots must follow the metadata column');
    }
    this.rawSlotOfColumn = new Int32Array(this.valueCount).fill(-1);
    query.rawTextColumnIndices.forEach((columnIndex, slot) => { this.rawSlotOfColumn[columnIndex] = slot; });
    this.rawStart = query.rawTextColumnStart;
    this.width = this.rawStart + query.rawTextColumnCount;
    this.emptyRow = Array.from({ length: this.width }, () => null);
  }

  private keepRawBytes(source: Uint8Array, start: number, length: number): Uint8Array {
    if (length > RAW_SLAB_BYTES) return source.slice(start, start + length);
    if (!this.slab || RAW_SLAB_BYTES - this.slabOffset < length) {
      this.slab = new Uint8Array(RAW_SLAB_BYTES);
      this.slabOffset = 0;
    }
    const kept = this.slab.subarray(this.slabOffset, this.slabOffset + length);
    kept.set(source.subarray(start, start + length));
    this.slabOffset += length;
    return kept;
  }

  decodeRow(
    source: Uint8Array,
    view: DataView,
    starts: ArrayLike<number>,
    lengths: ArrayLike<number>,
    rowIndex: number
  ): TransportValue[] {
    const { valueCount, limit, keepRealTexts, rawSlotOfColumn, rawStart, areaColumns, areaUnits, areaLengths } = this;
    // Every slot starts NULL, the raw-TEXT slots' default.
    const out = this.emptyRow.slice();
    let tokens: string[] | undefined;
    let realTexts: Record<number, string> | undefined;

    for (let chunk = 0; chunk < this.chunkCount; chunk++) {
      const begin = starts[chunk];
      const size = lengths[chunk];
      const end = begin + size;
      if (!Number.isSafeInteger(begin) || !Number.isSafeInteger(size) || begin < 0 || size < 0 || end > source.length) {
        throw malformed(rowIndex, chunk, 'chunk outside its source');
      }
      const base = chunk * HELPER_METADATA_CHUNK_COLUMNS;
      const cellCount = Math.min(HELPER_METADATA_CHUNK_COLUMNS, valueCount - base);
      if (size < PACK_HEADER_BYTES || source[begin] !== PACK_VERSION || source[begin + 1] !== cellCount) {
        throw malformed(rowIndex, chunk, 'bad header');
      }
      const areaOffset = view.getUint32(begin + 2, true);
      if (areaOffset < PACK_HEADER_BYTES || areaOffset > size) throw malformed(rowIndex, chunk, 'bad text area offset');
      const areaStart = begin + areaOffset;
      let offset = begin + PACK_HEADER_BYTES;
      let areaCells = 0;
      let areaBytes = 0;

      // Hot loop: no closures, so offset stays in a register. Every length
      // is checked against the descriptor end before it is used.
      for (let cell = 0; cell < cellCount; cell++) {
        const column = base + cell;
        if (offset >= areaStart) throw malformed(rowIndex, chunk, 'missing cell');
        const tag = source[offset++];
        // Fixed descriptor bytes after the tag, before any inline bytes.
        const fixed = tag === 1 || tag === 3 || tag === 6 || tag === 8 ? 8
          : tag === 2 ? 9 : tag === 4 || tag === 7 ? 4 : tag === 5 ? 12 : 0;
        if (tag > 8) throw malformed(rowIndex, chunk, `unknown tag ${tag}`);
        if (fixed > areaStart - offset) throw malformed(rowIndex, chunk, 'truncated descriptor');
        if (tag === 3 || tag === 5) {
          let stored = 0;
          if (tag === 5) {
            stored = view.getUint32(offset, true);
            offset += 4;
          }
          const units = view.getUint32(offset, true);
          const bytes = view.getUint32(offset + 4, true);
          offset += 8;
          if (tag === 3 ? bytes > limit : stored <= limit || stored > MAX_SQLITE_BYTES || bytes > stored) {
            // A clipped preview can pass the window: one malformed
            // "character" absorbs every continuation byte after it.
            throw malformed(rowIndex, chunk, 'bad TEXT lengths');
          }
          // Plain UTF-8 needs one to three bytes per UTF-16 unit.
          if (units > bytes || bytes > units * 3) throw malformed(rowIndex, chunk, 'impossible UTF-16 length');
          areaColumns[areaCells] = column;
          areaUnits[areaCells] = units;
          areaLengths[areaCells] = bytes;
          areaCells++;
          areaBytes += bytes;
          if (tag === 5) {
            (tokens ??= new Array<string>(valueCount).fill(''))[column] = `t${stored}`;
            if (rawSlotOfColumn[column] >= 0) out[rawStart + rawSlotOfColumn[column]] = 0n;
          }
        } else if (tag === 1) {
          out[column] = view.getBigInt64(offset, true);
          offset += 8;
        } else if (tag === 0) {
          out[column] = null;
        } else if (tag === 2) {
          const value = view.getFloat64(offset, true);
          out[column] = value;
          const length = source[offset + 8];
          offset += 9;
          if (length < 1 || length > areaStart - offset) throw malformed(rowIndex, chunk, 'bad REAL text length');
          if (keepRealTexts) {
            // Decide from the bytes alone where that is exact, else compare
            // with String(value) in place; build a string only for a text
            // that differs.
            const verdict = realTextIsOwn(source, offset, offset + length, value);
            let differs = verdict === 0;
            if (verdict < 0) {
              const own = String(value);
              const ownLength = own.length;
              let same = 0;
              while (same < ownLength && same < length && source[offset + same] === own.charCodeAt(same)) same++;
              if (same === ownLength && length === ownLength + 2
                && source[offset + same] === 0x2e && source[offset + same + 1] === 0x30) {
                // An integral value: SQLite adds '.0'.
                (realTexts ??= {})[column] = `${own}.0`;
              } else {
                differs = same !== ownLength || length !== ownLength;
              }
            }
            if (differs) {
              // Printable ASCII once checked, which UTF-8 decodes as itself.
              checkRealText(source, offset, offset + length, rowIndex, chunk);
              (realTexts ??= {})[column] = plainDecoder.decode(source.subarray(offset, offset + length));
            }
          } else {
            checkRealText(source, offset, offset + length, rowIndex, chunk);
          }
          offset += length;
        } else {
          // Tags 4, 6, 7 and 8 carry their bytes inline.
          let stored = 0;
          if (tag === 6 || tag === 8) {
            stored = view.getUint32(offset, true);
            offset += 4;
          }
          const length = view.getUint32(offset, true);
          offset += 4;
          if (tag === 4 || tag === 7
            ? length > limit
            : stored <= limit || stored > MAX_SQLITE_BYTES || (tag === 6 ? length > stored : length !== limit)) {
            throw malformed(rowIndex, chunk, 'bad inline lengths');
          }
          if (length > areaStart - offset) throw malformed(rowIndex, chunk, 'length past the end');
          const start = offset;
          offset += length;
          const slot = rawSlotOfColumn[column];
          if (tag === 4) {
            out[column] = valueDecoder.decode(source.subarray(start, start + length));
            this.nonPlainTextValues++;
            if (slot >= 0) out[rawStart + slot] = this.keepRawBytes(source, start, length);
          } else if (tag === 6) {
            out[column] = valueDecoder.decode(source.subarray(start, start + length));
            this.nonPlainTextValues++;
            (tokens ??= new Array<string>(valueCount).fill(''))[column] = `t${stored}`;
            if (slot >= 0) out[rawStart + slot] = 0n;
          } else {
            // A BLOB value leaves the engine in the page, so it owns its bytes.
            out[column] = source.slice(start, start + length);
            if (tag === 8) (tokens ??= new Array<string>(valueCount).fill(''))[column] = `b${stored}`;
          }
        }
      }
      if (offset !== areaStart) throw malformed(rowIndex, chunk, 'trailing descriptor bytes');
      if (areaBytes !== end - areaStart) throw malformed(rowIndex, chunk, 'text area size mismatch');
      // Decode runs of short cells with one call each and long cells alone.
      let index = 0;
      let position = areaStart;
      while (index < areaCells) {
        let last = index;
        let runBytes = areaLengths[index];
        let runUnits = areaUnits[index];
        if (areaLengths[index] < SEPARATE_DECODE_BYTES) {
          while (last + 1 < areaCells && areaLengths[last + 1] < SEPARATE_DECODE_BYTES) {
            last++;
            runBytes += areaLengths[last];
            runUnits += areaUnits[last];
          }
        }
        let text: string;
        try {
          text = plainDecoder.decode(source.subarray(position, position + runBytes));
        } catch {
          throw malformed(rowIndex, chunk, 'text area is not UTF-8');
        }
        if (text.length !== runUnits) throw malformed(rowIndex, chunk, 'text area UTF-16 length mismatch');
        // The runtime's plain rule, held here too: a lossy or BOM-stripped
        // engine string must never be marked as verified bytes.
        if (text.includes('\0') || text.includes('￾') || text.includes('￿')) {
          throw malformed(rowIndex, chunk, 'text area holds a character plain UTF-8 excludes');
        }
        if (index === last) {
          if (runUnits > 0 && text.charCodeAt(0) === 0xfeff) throw malformed(rowIndex, chunk, 'plain TEXT starts with a BOM');
          out[areaColumns[index]] = text;
        } else {
          let unit = 0;
          for (let cell = index; cell <= last; cell++) {
            const units = areaUnits[cell];
            if (units > 0 && text.charCodeAt(unit) === 0xfeff) {
              throw malformed(rowIndex, chunk, 'plain TEXT starts with a BOM');
            }
            out[areaColumns[cell]] = text.slice(unit, unit + units);
            unit += units;
            // A cell boundary inside a surrogate pair would leave two lone halves.
            const next = text.charCodeAt(unit);
            if (next >= 0xdc00 && next <= 0xdfff) throw malformed(rowIndex, chunk, 'cell boundary splits a character');
          }
        }
        position += runBytes;
        index = last + 1;
      }
    }
    out[valueCount] = tokens ? tokens.join('|') : null;
    if (realTexts) (this.exactTexts ??= {})[rowIndex] = realTexts;
    return out;
  }

  /**
   * Read the next rows as a plain page (readPlainRow) instead of decoding
   * them. Only for a decoder that has decoded nothing yet, so that rows it
   * decodes later (decodeKeptRows) keep their page indices.
   *
   * `keepRows: false` keeps no copy of the rows read, for a caller that
   * answers a declined page some other way (the native engine's packed page
   * asks for it again, core/native/native-page.js): decodeKeptRows then
   * throws. `cells` and `textBytes`, when the caller knows them, size the
   * page's buffers once instead of doubling them as rows arrive.
   *
   * `bigRowId` is what an INTEGER outside Number's safe range is in the
   * page's first column, when that column is named rowid: 'exact' where it is
   * the table's own rowid, whose decimal text the rows then carry
   * (normalizeIntegerRowsForTransport's exactIntegerIdentityColumn), and
   * 'unknown' where the caller has not settled that: such a row is not read.
   * Without it the first column is a value like any other.
   */
  startPlainPage(options: PlainPageOptions = {}): void {
    if (this.plain || this.exactTexts || this.nonPlainTextValues !== 0) {
      throw new Error('A plain page must start before any row is decoded');
    }
    this.plain = new PlainPageState(this.valueCount, options);
  }

  /**
   * Read the row at [starts, starts + lengths) of `source`, the bytes
   * decodeRow would decode, into the plain page when every cell is NULL, an
   * INTEGER, a REAL, plain UTF-8 TEXT or a BLOB, the last two whole or as the
   * preview of a longer value (tags 0-3, 5, 7 and 8). A copy of the row's
   * chunks is kept, so that a page declined later is still decoded by
   * decodeRow (decodeKeptRows). Returns false, keeping nothing of the row,
   * for any other cell and for any byte decodeRow would not accept: the
   * caller then decodes the rows kept so far and this one with decodeRow,
   * which decides, and reports, what is wrong with them.
   */
  readPlainRow(source: Uint8Array, view: DataView, starts: ArrayLike<number>, lengths: ArrayLike<number>): boolean {
    const plain = this.plain;
    if (!plain) throw new Error('No plain page is being read');
    const { valueCount, limit, keepRealTexts } = this;
    const mark = plain.mark();
    let rowOversized: OversizedCellMap[number] | undefined;
    // REAL texts that are not String(value), and the big INTEGERs' texts.
    let exactTexts: Record<number, string> | undefined;
    for (let chunk = 0; chunk < this.chunkCount; chunk++) {
      const begin = starts[chunk];
      const size = lengths[chunk];
      const end = begin + size;
      if (!Number.isSafeInteger(begin) || !Number.isSafeInteger(size) || begin < 0 || size < 0 || end > source.length) return plain.rollBack(mark);
      const base = chunk * HELPER_METADATA_CHUNK_COLUMNS;
      const cellCount = Math.min(HELPER_METADATA_CHUNK_COLUMNS, valueCount - base);
      if (size < PACK_HEADER_BYTES || source[begin] !== PACK_VERSION || source[begin + 1] !== cellCount) return plain.rollBack(mark);
      const areaOffset = view.getUint32(begin + 2, true);
      if (areaOffset < PACK_HEADER_BYTES || areaOffset > size) return plain.rollBack(mark);
      const areaStart = begin + areaOffset;
      let offset = begin + PACK_HEADER_BYTES;
      let areaBytes = 0;
      for (let cell = 0; cell < cellCount; cell++) {
        if (offset >= areaStart) return plain.rollBack(mark);
        const tag = source[offset++];
        const fixed = tag === 1 || tag === 3 || tag === 6 || tag === 8 ? 8
          : tag === 2 ? 9 : tag === 4 || tag === 7 ? 4 : tag === 5 ? 12 : 0;
        if (tag > 8 || fixed > areaStart - offset) return plain.rollBack(mark);
        if (tag === 3 || tag === 5) {
          let stored = 0;
          if (tag === 5) {
            stored = view.getUint32(offset, true);
            offset += 4;
          }
          const units = view.getUint32(offset, true);
          const bytes = view.getUint32(offset + 4, true);
          offset += 8;
          if (tag === 3 ? bytes > limit : stored <= limit || stored > MAX_SQLITE_BYTES || bytes > stored) return plain.rollBack(mark);
          if (units > bytes || bytes > units * 3) return plain.rollBack(mark);
          plain.text(units, bytes);
          areaBytes += bytes;
          if (tag === 5) (rowOversized ??= {})[base + cell] = { storageClass: 'text', byteLength: stored };
        } else if (tag === 1) {
          // The INTEGER as Number reads it, from its two halves: no BigInt.
          // Exact whenever the result is a safe integer.
          const value = view.getInt32(offset + 4, true) * 0x100000000 + view.getUint32(offset, true);
          if (Number.isSafeInteger(value)) {
            plain.number(PLAIN_CELL_INTEGER, value);
          } else {
            const exact = view.getBigInt64(offset, true);
            const bigRowId = base + cell === 0 ? plain.bigRowId : undefined;
            if (bigRowId === 'unknown') return plain.rollBack(mark);
            if (bigRowId !== 'exact') (exactTexts ??= {})[base + cell] = exact.toString();
            plain.bigInteger(bigRowId === 'exact' ? PLAIN_CELL_BIG_ROWID : PLAIN_CELL_BIG_INTEGER, exact);
          }
          offset += 8;
        } else if (tag === 0) {
          plain.cell(PLAIN_CELL_NULL);
        } else if (tag === 2) {
          const value = view.getFloat64(offset, true);
          const length = source[offset + 8];
          offset += 9;
          if (length < 1 || length > areaStart - offset) return plain.rollBack(mark);
          // decodeRow's REAL text rule, declining where it would throw.
          if (keepRealTexts) {
            const verdict = realTextIsOwn(source, offset, offset + length, value);
            let differs = verdict === 0;
            if (verdict < 0) {
              const own = String(value);
              const ownLength = own.length;
              let same = 0;
              while (same < ownLength && same < length && source[offset + same] === own.charCodeAt(same)) same++;
              if (same === ownLength && length === ownLength + 2
                && source[offset + same] === 0x2e && source[offset + same + 1] === 0x30) {
                (exactTexts ??= {})[base + cell] = `${own}.0`;
              } else {
                differs = same !== ownLength || length !== ownLength;
              }
            }
            if (differs) {
              if (!realTextIsAscii(source, offset, offset + length)) return plain.rollBack(mark);
              (exactTexts ??= {})[base + cell] = plainDecoder.decode(source.subarray(offset, offset + length));
            }
          } else if (!realTextIsAscii(source, offset, offset + length)) {
            return plain.rollBack(mark);
          }
          plain.number(PLAIN_CELL_REAL, value);
          offset += length;
        } else if (tag === 7 || tag === 8) {
          // decodeRow's rule for a BLOB, whole or clipped, its bytes inline.
          let stored = 0;
          if (tag === 8) {
            stored = view.getUint32(offset, true);
            offset += 4;
          }
          const length = view.getUint32(offset, true);
          offset += 4;
          if (tag === 7 ? length > limit : stored <= limit || stored > MAX_SQLITE_BYTES || length !== limit) return plain.rollBack(mark);
          if (length > areaStart - offset) return plain.rollBack(mark);
          plain.blob(source, offset, length);
          offset += length;
          if (tag === 8) (rowOversized ??= {})[base + cell] = { storageClass: 'blob', byteLength: stored };
        } else {
          // Non-plain TEXT: only decodeRow carries it.
          return plain.rollBack(mark);
        }
      }
      if (offset !== areaStart || areaBytes !== end - areaStart) return plain.rollBack(mark);
    }
    plain.keep(source, starts, lengths, this.chunkCount);
    if (rowOversized) plain.oversized(rowOversized);
    if (exactTexts) plain.exact(exactTexts);
    return true;
  }

  /**
   * The plain page read so far, or undefined when its text is not exactly
   * what decodeRow would have decoded from the same bytes: then, as for a
   * page the caller declines, decodeKeptRows gives its rows. The page's TEXT
   * is decoded once, then held to decodeRow's rules: valid UTF-8 (fatal, a
   * leading BOM kept), the UTF-16 length the cells claim, no NUL, U+FFFE or
   * U+FFFF, no cell starting with a BOM or ending inside a surrogate pair,
   * and every cell's string re-encoding to exactly its own bytes, so that no
   * cell boundary falls inside a character.
   */
  finishPlainPage(): PlainPage | undefined {
    const plain = this.plain;
    if (!plain) throw new Error('No plain page is being read');
    return plain.finish(this.valueCount);
  }

  /** Every row the plain page kept, decoded by decodeRow from its copy; ends the plain page. */
  decodeKeptRows(): TransportValue[][] {
    const plain = this.plain;
    if (!plain) throw new Error('No plain page is being read');
    this.plain = undefined;
    if (!plain.keepRows) throw new Error('This plain page kept no rows to decode');
    const rows: TransportValue[][] = [];
    const view = new DataView(plain.kept.buffer, plain.kept.byteOffset, plain.kept.byteLength);
    const starts = new Array<number>(this.chunkCount);
    const lengths = new Array<number>(this.chunkCount);
    for (let row = 0; row < plain.rowCount; row++) {
      for (let chunk = 0; chunk < this.chunkCount; chunk++) {
        starts[chunk] = plain.keptStarts[row * this.chunkCount + chunk];
        lengths[chunk] = plain.keptLengths[row * this.chunkCount + chunk];
      }
      rows.push(this.decodeRow(plain.kept, view, starts, lengths, row));
    }
    return rows;
  }

  /** Ends the plain page, dropping what it kept. */
  endPlainPage(): void {
    this.plain = undefined;
  }
}

/** A plain page as finishPlainPage reads it: the columns and what the containment needs. */
export interface PlainPage {
  columns: GridPageColumns;
  /** The clipped TEXT and BLOB cells' stored lengths, as decodeCellContainment reads them from the tokens. */
  oversizedCells?: OversizedCellMap;
  /**
   * REAL texts that differ from String(value), as CellPackDecoder.exactTexts
   * holds them, and the INTEGERs outside Number's safe range, as
   * normalizeIntegerRowsForTransport adds them.
   */
  exactTexts?: ExactIntegerTextMap;
  /** Cells that are strings in the rows: TEXT, and rowids outside Number's safe range. */
  textCells: number;
  /** Those strings' UTF-8 bytes. */
  textBytes: number;
  /** NULL and REAL cells, and every other INTEGER. */
  scalarCells: number;
}

/** What startPlainPage takes. */
interface PlainPageOptions {
  keepRows?: boolean;
  cells?: number;
  textBytes?: number;
  bigRowId?: 'exact' | 'unknown';
}

/** A Uint8Array that doubles when full. */
function grownBytes(bytes: Uint8Array<ArrayBuffer>, needed: number): Uint8Array<ArrayBuffer> {
  if (needed <= bytes.length) return bytes;
  const grown = new Uint8Array(Math.max(needed, bytes.length * 2, 4096));
  grown.set(bytes);
  return grown;
}

/** A buffer size from a caller's hint: the hint when it is a sane one, else the default. */
function sizedFrom(hint: number | undefined, fallback: number): number {
  return Number.isSafeInteger(hint) && (hint as number) > 0 && (hint as number) <= 0x10000000 ? (hint as number) : fallback;
}

class PlainPageState {
  rowCount = 0;
  private kinds: Uint8Array<ArrayBuffer>;
  private kindCount = 0;
  private numbers: Float64Array<ArrayBuffer>;
  private numberCount = 0;
  private units: Uint32Array<ArrayBuffer>;
  private bytes: Uint32Array<ArrayBuffer>;
  private textCount = 0;
  private textBytes: Uint8Array<ArrayBuffer>;
  private textByteCount = 0;
  // Empty until a page has such a cell: most have none.
  private integers: BigInt64Array<ArrayBuffer> = new BigInt64Array(0);
  private integerCount = 0;
  private blobLengths: Uint32Array<ArrayBuffer> = new Uint32Array(0);
  private blobCount = 0;
  private blobs: Uint8Array<ArrayBuffer> = new Uint8Array(0);
  private blobByteCount = 0;
  kept: Uint8Array<ArrayBuffer> = new Uint8Array(64 * 1024);
  private keptByteCount = 0;
  readonly keptStarts: number[] = [];
  readonly keptLengths: number[] = [];
  private oversizedCells: OversizedCellMap | undefined;
  private exactTexts: ExactIntegerTextMap | undefined;
  // The row being read: where its cells start, to take them back.
  private rowNumber = 0;
  private rowText = 0;
  private rowTextBytes = 0;
  private rowInteger = 0;
  private rowBlob = 0;
  private rowBlobByte = 0;
  readonly keepRows: boolean;
  readonly bigRowId: 'exact' | 'unknown' | undefined;

  constructor(private readonly columnCount: number, { keepRows, cells, textBytes, bigRowId }: PlainPageOptions) {
    this.keepRows = keepRows !== false;
    this.bigRowId = bigRowId;
    this.kinds = new Uint8Array(sizedFrom(cells, 4096));
    this.numbers = new Float64Array(sizedFrom(cells, 4096));
    this.units = new Uint32Array(sizedFrom(cells, 1024));
    this.bytes = new Uint32Array(sizedFrom(cells, 1024));
    this.textBytes = new Uint8Array(sizedFrom(textBytes, 64 * 1024));
  }

  mark(): number {
    this.rowNumber = this.numberCount;
    this.rowText = this.textCount;
    this.rowTextBytes = 0;
    this.rowInteger = this.integerCount;
    this.rowBlob = this.blobCount;
    this.rowBlobByte = this.blobByteCount;
    return this.kindCount;
  }

  rollBack(mark: number): false {
    // A row taken back keeps none of its cells: the next row overwrites them.
    this.kindCount = mark;
    this.numberCount = this.rowNumber;
    this.textCount = this.rowText;
    this.integerCount = this.rowInteger;
    this.blobCount = this.rowBlob;
    this.blobByteCount = this.rowBlobByte;
    return false;
  }

  cell(kind: number): void {
    if (this.kindCount === this.kinds.length) this.kinds = grownBytes(this.kinds, this.kindCount + 1);
    this.kinds[this.kindCount++] = kind;
  }

  number(kind: number, value: number): void {
    this.cell(kind);
    if (this.numberCount === this.numbers.length) {
      const grown = new Float64Array(this.numbers.length * 2);
      grown.set(this.numbers);
      this.numbers = grown;
    }
    this.numbers[this.numberCount++] = value;
  }

  bigInteger(kind: number, value: bigint): void {
    this.cell(kind);
    if (this.integerCount === this.integers.length) {
      const grown = new BigInt64Array(Math.max(this.integers.length * 2, 1024));
      grown.set(this.integers);
      this.integers = grown;
    }
    this.integers[this.integerCount++] = value;
  }

  /** Copies the BLOB at [start, start + length) of `source`, which the caller has bounded. */
  blob(source: Uint8Array, start: number, length: number): void {
    this.cell(PLAIN_CELL_BLOB);
    if (this.blobCount === this.blobLengths.length) {
      const grown = new Uint32Array(Math.max(this.blobLengths.length * 2, 1024));
      grown.set(this.blobLengths);
      this.blobLengths = grown;
    }
    this.blobLengths[this.blobCount++] = length;
    this.blobs = grownBytes(this.blobs, this.blobByteCount + length);
    this.blobs.set(source.subarray(start, start + length), this.blobByteCount);
    this.blobByteCount += length;
  }

  text(units: number, bytes: number): void {
    this.cell(PLAIN_CELL_TEXT);
    if (this.textCount === this.units.length) {
      const units2 = new Uint32Array(this.units.length * 2);
      units2.set(this.units);
      this.units = units2;
      const bytes2 = new Uint32Array(this.bytes.length * 2);
      bytes2.set(this.bytes);
      this.bytes = bytes2;
    }
    this.units[this.textCount] = units;
    this.bytes[this.textCount++] = bytes;
    this.rowTextBytes += bytes;
  }

  /** Copies the accepted row's chunks, and their text areas into the page's text. */
  keep(source: Uint8Array, starts: ArrayLike<number>, lengths: ArrayLike<number>, chunkCount: number): void {
    if (this.keepRows) {
      let rowBytes = 0;
      for (let chunk = 0; chunk < chunkCount; chunk++) rowBytes += lengths[chunk];
      this.kept = grownBytes(this.kept, this.keptByteCount + rowBytes);
    }
    this.textBytes = grownBytes(this.textBytes, this.textByteCount + this.rowTextBytes);
    for (let chunk = 0; chunk < chunkCount; chunk++) {
      const begin = starts[chunk];
      const length = lengths[chunk];
      if (this.keepRows) {
        this.kept.set(source.subarray(begin, begin + length), this.keptByteCount);
        this.keptStarts.push(this.keptByteCount);
        this.keptLengths.push(length);
        this.keptByteCount += length;
      }
      // The area is the chunk's tail (readPlainRow checked its size).
      const areaStart = begin + (source[begin + 2] | (source[begin + 3] << 8) | (source[begin + 4] << 16) | (source[begin + 5] << 24)) >>> 0;
      this.textBytes.set(source.subarray(areaStart, begin + length), this.textByteCount);
      this.textByteCount += begin + length - areaStart;
    }
    this.rowCount++;
  }

  oversized(cells: OversizedCellMap[number]): void {
    (this.oversizedCells ??= {})[this.rowCount - 1] = cells;
  }

  exact(texts: Record<number, string>): void {
    (this.exactTexts ??= {})[this.rowCount - 1] = texts;
  }

  finish(columnCount: number): PlainPage | undefined {
    if (columnCount !== this.columnCount || this.kindCount !== this.rowCount * columnCount) {
      throw new Error('Plain page cell count does not match its rows');
    }
    let text: string;
    try {
      text = plainDecoder.decode(this.textBytes.subarray(0, this.textByteCount));
    } catch {
      return undefined;
    }
    let totalUnits = 0;
    for (let index = 0; index < this.textCount; index++) totalUnits += this.units[index];
    if (text.length !== totalUnits) return undefined;
    if (text.includes('\0') || text.includes('\ufffe') || text.includes('\uffff')) return undefined;
    // Only ASCII is one byte a UTF-16 unit: then every cell's units are its
    // bytes, and no boundary can fall inside a character.
    const ascii = text.length === this.textByteCount;
    let position = 0;
    for (let index = 0; index < this.textCount; index++) {
      const units = this.units[index];
      const end = position + units;
      if (units > 0 && text.charCodeAt(position) === 0xfeff) return undefined;
      const next = text.charCodeAt(end);
      if (next >= 0xdc00 && next <= 0xdfff) return undefined;
      if (!ascii && utf8BytesOfRange(text, position, end) !== this.bytes[index]) return undefined;
      position = end;
    }
    // A big rowid is its decimal text in the rows, and costs what TEXT costs.
    let rowIdTexts = 0;
    let rowIdTextBytes = 0;
    if (this.bigRowId === 'exact' && this.integerCount > 0) {
      let integer = 0;
      for (let cell = 0; cell < this.kindCount; cell++) {
        if (this.kinds[cell] === PLAIN_CELL_BIG_INTEGER) integer++;
        else if (this.kinds[cell] === PLAIN_CELL_BIG_ROWID) {
          rowIdTexts++;
          rowIdTextBytes += this.integers[integer++].toString().length;
        }
      }
    }
    return {
      columns: {
        rowCount: this.rowCount,
        columnCount,
        kinds: this.kinds.slice(0, this.kindCount),
        numbers: this.numbers.slice(0, this.numberCount),
        units: this.units.slice(0, this.textCount),
        text,
        integers: this.integers.slice(0, this.integerCount),
        blobLengths: this.blobLengths.slice(0, this.blobCount),
        blobs: this.blobs.slice(0, this.blobByteCount)
      },
      ...(this.oversizedCells ? { oversizedCells: this.oversizedCells } : {}),
      ...(this.exactTexts ? { exactTexts: this.exactTexts } : {}),
      textCells: this.textCount + rowIdTexts,
      textBytes: this.textByteCount + rowIdTextBytes,
      scalarCells: this.kindCount - this.textCount - rowIdTexts - this.blobCount
    };
  }
}

/** UTF-8 bytes of text[start, end): a surrogate pair is four, any other unit one to three. */
function utf8BytesOfRange(text: string, start: number, end: number): number {
  let bytes = 0;
  for (let index = start; index < end; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < end) {
      const low = text.charCodeAt(index + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        bytes += 4;
        index++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function realTextIsAscii(source: Uint8Array, start: number, end: number): boolean {
  for (let index = start; index < end; index++) {
    const code = source[index];
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

/** decodeRow over rows of one owned BLOB per chunk, as sql.js get() returns them. */
export function decodeCellPackRows(
  packedRows: readonly (readonly unknown[])[],
  query: CellContainmentQuery,
  decoder = new CellPackDecoder(query)
): TransportValue[][] {
  const starts = new Array<number>(decoder.chunkCount).fill(0);
  const lengths = new Array<number>(decoder.chunkCount);
  return packedRows.map((row, rowIndex) => {
    if (row.length !== decoder.chunkCount) {
      throw new Error(`Packed cell row ${rowIndex} has ${row.length} columns; expected ${decoder.chunkCount}`);
    }
    if (decoder.chunkCount === 1) {
      const blob = row[0];
      if (!(blob instanceof Uint8Array)) throw malformed(rowIndex, 0, 'not a BLOB');
      lengths[0] = blob.byteLength;
      return decoder.decodeRow(blob, new DataView(blob.buffer, blob.byteOffset, blob.byteLength), starts, lengths, rowIndex);
    }
    // Several chunks: lay them end to end in one buffer.
    let total = 0;
    row.forEach((blob, chunk) => {
      if (!(blob instanceof Uint8Array)) throw malformed(rowIndex, chunk, 'not a BLOB');
      starts[chunk] = total;
      lengths[chunk] = blob.byteLength;
      total += blob.byteLength;
    });
    const joined = new Uint8Array(total);
    row.forEach((blob, chunk) => joined.set(blob as Uint8Array, starts[chunk]));
    return decoder.decodeRow(joined, new DataView(joined.buffer), starts, lengths, rowIndex);
  });
}
