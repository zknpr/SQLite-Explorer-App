/**
 * A change held against the rows its page showed (docs/internals/engines.md).
 * The page half makes what goes with a change: the version of the file its rows
 * were read under and, only when the engine asks for them, the values shown.
 * The engine half compares those with what is stored. Everything the page sends
 * here is compared with stored values and reaches SQL only as bound parameters,
 * or as lengths measured here.
 */
import { encodeRowIds, HISTORY_VALUE_TAG as TAG, isShownValue, pushHistoryValue } from './history-codec';
import { QUOTED_VALUE_UNITS, SHOWN_ROWS_NEEDED_CODE } from './rows-changed';
import type { CellValue, OversizedCellMetadata, RecordId } from './types';

/**
 * The most text of shown rows one change sends. The rows past it go as rows
 * without shown values, which are asked about.
 */
export const MAX_SHOWN_ROWS_UNITS = 64 * 1024 * 1024;
/** The same for a request that has to fit one frame (replaceOversizedCell): at most three bytes a unit. */
export const MAX_SHOWN_ROW_UNITS = 4 * 1024 * 1024;

/**
 * What an undo entry keeps of the rows its edit named: at most this many, and
 * this much text. An undo sends no more either, and the shell admits no more
 * (native.rs MAX_KEPT_ROWS_UNITS).
 */
export const MAX_KEPT_ROWS = 64;
export const MAX_KEPT_ROWS_UNITS = 64 * 1024;

/** A row as a page showed it. Both sparse records are keyed as the page's: the identity is index 0, column i is i + 1. */
export interface ShownRow {
  rowId: RecordId;
  /** The version of the file the row was read under (fetchTableData dataVersion). */
  readAt?: string | null;
  /** [identity, value, ...] in the order of the columns; absent when the page no longer has it. */
  values?: readonly (CellValue | undefined)[];
  exactTexts?: Readonly<Record<number, string>>;
  oversized?: Readonly<Record<number, Partial<OversizedCellMetadata>>>;
  /** Columns whose stored value the page cannot know, since it wrote the row itself. */
  unknownColumns?: ReadonlySet<number>;
}

/** The columns and rows of a request (ShownRowsRequest). */
export interface EncodedShownRows {
  columns: string[];
  rows: string;
}

/** What was shown of an edit's rows, for its undo and redo (keptRowsRequest), and the memory it takes. */
export interface KeptShownRows {
  bytes: number;
  shown: () => EncodedShownRows;
}

/** What goes with a change inside the page; the host makes the request from it (sendHeldToPage). */
export interface ShownRowsGuard {
  readAt: string | null;
  /** The rows as they are shown when the engine asks. */
  shown: (maxUnits?: number) => EncodedShownRows | Promise<EncodedShownRows>;
  /** The rows as they are shown now, or null where there is more than an entry keeps, or a row without values. */
  keep?: () => KeptShownRows | null;
  /** The question (RowsChangedError) the user answered with "Go on anyway". */
  anyway?: number;
}

/** The request's `page`: readAt alone, or with the shown rows, and then maybe with the answered question. */
export interface ShownRowsRequest {
  readAt: string | null;
  columns?: string[];
  /** JSON text: [[identity, value, ...], ...], a value as [tag, a?, b?] or 0 where it is not compared; [identity] alone for a row not known. */
  rows?: string;
  anyway?: number;
}

export function shownRowsGuard(columns: readonly string[], rows: readonly ShownRow[]) {
  const readAt = rows[0]?.readAt ?? null;
  return {
    readAt: rows.every(row => row.values !== undefined && (row.readAt ?? null) === readAt) ? readAt : null,
    shown: (maxUnits = MAX_SHOWN_ROWS_UNITS): EncodedShownRows => {
      const identities = JSON.parse(encodeRowIds(rows.map(row => row.rowId)).ids) as unknown[][];
      const encoded: string[] = [];
      let units = 0;
      rows.forEach((row, index) => {
        const identity = JSON.stringify(identities[index][0]);
        const encode = (starts: boolean) => row.values && columns.map((_, at) => encodeShown(row, at, starts)).join(',');
        const whole = encode(true);
        // Starts are most of a request that is too long: without them the sizes and the rest are still compared.
        const values = whole !== undefined && units + whole.length > maxUnits ? encode(false) : whole;
        const known = values !== undefined && units + values.length <= maxUnits;
        if (known) units += values.length;
        encoded.push(known && columns.length > 0 ? `[${identity},${values}]` : `[${identity}]`);
      });
      return { columns: [...columns], rows: `[${encoded.join(',')}]` };
    },
    // A copy, as the page goes on writing into its rows, and not yet encoded:
    // that takes a batch of 64 rows most of its own time again.
    keep: (): KeptShownRows | null => {
      if (rows.length > MAX_KEPT_ROWS) return null;
      let units = columns.join('').length;
      const kept: ShownRow[] = [];
      for (const { rowId, values, exactTexts, oversized, unknownColumns } of rows) {
        if (values === undefined) return null;
        const compared = values.slice();
        for (const at in oversized) compared[at as unknown as number] = undefined;
        for (const at of unknownColumns ?? []) compared[at + 1] = undefined;
        for (let at = 0; at < compared.length; at++) {
          const value = compared[at];
          if (typeof value === 'string') units += value.length;
          else units += 8;
          if (value instanceof Uint8Array) compared[at] = undefined;
        }
        if (units > MAX_KEPT_ROWS_UNITS) return null;
        kept.push({ rowId, values: compared, exactTexts: exactTexts && { ...exactTexts } });
      }
      return { bytes: 2 * units, shown: () => shownRowsGuard(columns, kept).shown() };
    }
  };
}

/** The `page` of an undo or a redo, or undefined where the text of what was kept is more than one sends: quoting makes it longer. */
export function keptRowsRequest(madeUnder: string, kept: KeptShownRows): ShownRowsRequest | undefined {
  const { columns, rows } = kept.shown();
  return rows.length + columns.join('').length > MAX_KEPT_ROWS_UNITS ? undefined : { readAt: madeUnder, columns, rows };
}

/**
 * One shown value, or 0 where the page's value need not be the stored one, as
 * a whole number past 2^53 without its exact text. `starts`: with what the
 * page has of a BLOB or of a value it does not show whole (encodePart).
 */
function encodeShown({ values, exactTexts, oversized, unknownColumns }: ShownRow, at: number, starts: boolean): string {
  const value = values![at + 1];
  if (value === undefined || unknownColumns?.has(at)) return '0';
  const metadata = oversized?.[at + 1];
  if (metadata !== undefined || value instanceof Uint8Array) return encodePart(starts ? value : '', metadata?.storageClass === 'text', metadata ? metadata.byteLength : (value as Uint8Array).length);
  const element: unknown[] = [];
  if (typeof value === 'number') {
    const exact = exactTexts?.[at + 1];
    if (exact !== undefined && /^-?\d+$/.test(exact)) pushHistoryValue(element, BigInt(exact) as unknown as CellValue);
    else if (exact === undefined && Number.isInteger(value) && !Number.isSafeInteger(value)) return '0';
    else pushHistoryValue(element, value);
  } else if (value === null || (typeof value === 'string' && !/[\ufffd\ud800-\udfff]/u.test(value))) {
    pushHistoryValue(element, value);
  } else {
    return '0';
  }
  return JSON.stringify(element);
}

/** [tag, start, bytes]: what the page has of a BLOB, or of a text it does not have whole, and the size of the stored value. */
function encodePart(value: CellValue, isText: boolean, bytes: number | undefined): string {
  if (!Number.isSafeInteger(bytes)) return '0';
  const element: unknown[] = [];
  pushHistoryValue(element, value);
  const isHex = element[0] === TAG.BLOB;
  return JSON.stringify([isText ? (isHex ? TAG.TEXT_BYTES : TAG.TEXT) : TAG.BLOB, isHex || isText ? element[1] ?? '' : '', bytes]);
}

/**
 * Sends a change with its guard: the version alone first, which costs nothing
 * while nobody else commits, and with the shown rows once the engine asks for
 * them. `send` gets the request's `page`.
 */
export async function sendHeldToPage<T>(
  guard: ShownRowsGuard,
  send: (page: ShownRowsRequest) => Promise<T>,
  maxUnits?: number
): Promise<T> {
  const { readAt, anyway } = guard;
  if (anyway === undefined) {
    try {
      return await send({ readAt });
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== SHOWN_ROWS_NEEDED_CODE) throw error;
    }
  }
  return send({ readAt, ...await guard.shown(maxUnits), ...(anyway === undefined ? {} : { anyway }) });
}

const malformed = (what: string) => new Error(`Malformed shown rows in a change request: ${what}`);

/** The request's `page`, checked: the shell saw it only when it did not cross in pieces. */
export function assertShownRowsRequest(page: unknown): ShownRowsRequest {
  if (page === null || typeof page !== 'object' || Array.isArray(page)) throw malformed('not an object');
  const { readAt, columns, rows, anyway, ...rest } = page as Record<string, unknown>;
  if (Object.keys(rest).length > 0) throw malformed('an unknown field');
  if (readAt !== null && (typeof readAt !== 'string' || readAt.length < 1 || readAt.length > 64)) throw malformed('readAt');
  if ((columns === undefined) !== (rows === undefined)) throw malformed('columns and rows go together');
  if (columns !== undefined && !(Array.isArray(columns) && columns.length <= 2000 && columns.every(name => typeof name === 'string'))) {
    throw malformed('columns');
  }
  if (rows !== undefined && typeof rows !== 'string') throw malformed('rows');
  if (anyway !== undefined && (rows === undefined || !Number.isSafeInteger(anyway) || (anyway as number) < 1)) throw malformed('anyway');
  return page as ShownRowsRequest;
}

/** Row (its encoded identity) -> the columns that differ there, null for a row without shown values. */
export type RowDifferences = Map<string, Set<string> | null>;

export interface ShownRowsComparison {
  page: ShownRowsRequest;
  /** The request's own elements, [identity] of a delete or [identity, column index, ...] of an edit. Without any, the shown rows are the ones. */
  targets?: readonly unknown[];
  /** The columns an edit names; undefined for a delete. */
  editedColumns?: readonly string[];
  /** Columns that are not compared: the row's identity, by which it was found, and what a replay leaves out. */
  isLeftOut: (column: string) => boolean;
  foldName: (column: string) => string;
  decode: (element: unknown[]) => CellValue | bigint;
  /**
   * What is stored now: [index, value, ...] for each identity that names a row.
   * Integers may come as bigint; bytes come as an empty Uint8Array, a text of
   * more than `maxUnits` units (the longest shown) maybe as one of one byte,
   * and a column the table lacks as undefined. A column with `starts` comes as
   * a StoredPart.
   */
  read: (idsJson: string, columns: string[], maxUnits: number, starts: ReadonlyArray<PartStart | undefined>) => unknown[][];
  /** The differences the user said to go over. */
  accepted?: RowDifferences;
}

/** How much of a column's values to read from their start: bytes as hex, characters of a text. */
export interface PartStart {
  bytes: number;
  characters: number;
}

/** A stored value of a column the page has parts of: the value as `read` answers any, its size, and its start in either form. */
export interface StoredPart {
  value: unknown;
  bytes: number;
  hex: string | null;
  text: string | null;
}

/** What the page has of a value it does not show whole, or of a BLOB: encodePart. */
interface ShownPart {
  isBlob: boolean;
  isHex: boolean;
  start: string;
  bytes: number;
}

export interface ShownRowsFinding {
  differences: RowDifferences;
  rows: number;
  changed: number;
  unknown: number;
  column?: string;
  shown?: string;
  now?: string;
}

/** More than any number's text, which a typed number can be stored as. */
const NUMBER_TEXT_UNITS = 64;
/** Rows read and compared at a time, and how much of the starts of their values. */
const COMPARED_ROWS = 256;
const COMPARED_START_UNITS = 16 * 1024 * 1024;

/**
 * The rows of a change to ask about, or null: a delete's where any shown value
 * is another one now, an edit's where an edited cell's is or where more than
 * half of the row's other columns are, of those that can be compared and are
 * not NULL both times. A row the page has no values of is always one. Null as
 * well when a row is gone: the change itself refuses that.
 */
export function differencesFromShown(comparison: ShownRowsComparison): ShownRowsFinding | null {
  const { page, targets, editedColumns, isLeftOut, foldName, decode, read, accepted } = comparison;
  const shownRows = JSON.parse(page.rows!) as unknown;
  if (!Array.isArray(shownRows) || !shownRows.every(Array.isArray)) throw malformed('rows');
  const known = new Map<string, unknown[]>(shownRows.map(row => [JSON.stringify(row[0]), row]));
  const columns = page.columns!;
  const columnOf = new Map(columns.map((name, at) => [foldName(name), at]));
  // Each row once, with the cells edited in it.
  const rows = new Map<string, { identity: unknown; edited: Set<number> }>();
  for (const target of targets ?? shownRows) {
    if (!Array.isArray(target)) throw malformed('a row identity');
    const key = JSON.stringify(target[0]);
    let row = rows.get(key);
    if (row === undefined) rows.set(key, row = { identity: target[0], edited: new Set() });
    const editedColumn = editedColumns?.[target[1] as number];
    const edited = editedColumn === undefined ? undefined : columnOf.get(foldName(String(editedColumn)));
    if (edited !== undefined) row.edited.add(edited);
  }

  const compared = columns.flatMap((name, at) => (isLeftOut(name) ? [] : [at]));
  const differences: RowDifferences = new Map();
  let changed = 0;
  let unknown = 0;
  let first: { column: string; shown: string; now: string } | undefined;
  let toAsk = false;
  const entries = [...rows];
  const shownValuesOf = (key: string) => {
    const row = known.get(key);
    if (row === undefined || row.length < 2) return null;
    if (row.length !== columns.length + 1) throw malformed('a row of another width');
    return compared.map(at => (row[at + 1] === 0 ? undefined : decodeShown(row[at + 1], decode)));
  };
  for (let from = 0; from < entries.length;) {
    const batch: typeof entries = [];
    const shown: Array<ReturnType<typeof shownValuesOf>> = [];
    let maxUnits = NUMBER_TEXT_UNITS;
    // Each row is read as far as the longest start in every column.
    const longest: number[] = compared.map(() => 0);
    while (from < entries.length && batch.length < COMPARED_ROWS) {
      const row = shownValuesOf(entries[from][0]);
      if (row?.some(isPart)) {
        const wider = longest.map((units, i) => { const value = row[i]; return isPart(value) ? Math.max(units, value.start.length) : units; });
        if (batch.length > 0 && wider.reduce((sum, units) => sum + units, 0) * (batch.length + 1) > COMPARED_START_UNITS) break;
        longest.splice(0, longest.length, ...wider);
      }
      for (const value of row ?? []) if (typeof value === 'string') maxUnits = Math.max(maxUnits, value.length);
      batch.push(entries[from++]);
      shown.push(row);
    }
    const starts = compared.map((_, i) => startOf(shown.map(row => row?.[i])));
    const stored = read(JSON.stringify(batch.map(([, { identity }]) => [identity])), compared.map(at => columns[at]), maxUnits, starts);
    if (stored.length !== batch.length) return null;
    for (const [index, ...values] of stored) {
      const [key, { edited }] = batch[Number(index)];
      const shownValues = shown[Number(index)];
      const allowed = accepted?.get(key);
      if (shownValues === null) {
        differences.set(key, null);
        changed++;
        unknown++;
        if (allowed !== null) toAsk = true;
        continue;
      }
      const different: number[] = [];
      let others = 0;
      let otherDifferences = 0;
      let editedDifferent: number | undefined;
      compared.forEach((at, i) => {
        const was = shownValues[i];
        if (was === undefined) return;
        const part = starts[i] && (values[i] as StoredPart | undefined);
        const now = part ? part.value : values[i];
        const same = now !== undefined && (isPart(was) ? isShownPart(part!, was) : isShownValue(plainInteger(now), was));
        if (!same) different.push(i);
        if (edited.has(at)) {
          if (!same) editedDifferent ??= i;
        } else if (was !== null || now !== null) {
          others++;
          if (!same) otherDifferences++;
        }
      });
      if (editedColumns === undefined ? different.length === 0 : editedDifferent === undefined && otherDifferences * 2 <= others) continue;
      const names = different.map(i => columns[compared[i]]);
      differences.set(key, new Set(names));
      changed++;
      if (allowed === null || (allowed !== undefined && names.every(name => allowed.has(name)))) continue;
      toAsk = true;
      if (first === undefined) {
        // The first the user has not been asked about, if they have been asked at all.
        const i = allowed ? different.find(d => !allowed.has(columns[compared[d]]))! : editedDifferent ?? different[0];
        first = { column: quoted(columns[compared[i]], ''), ...describeDifference(shownValues[i], values[i], starts[i] !== undefined) };
      }
    }
  }
  return toAsk ? { differences, rows: rows.size, changed, unknown, ...first } : null;
}

function decodeShown(element: unknown, decode: ShownRowsComparison['decode']): CellValue | bigint | ShownPart {
  const tag = Array.isArray(element) ? element[0] : undefined;
  if (typeof tag !== 'number' || !(tag >= TAG.NULL && tag <= TAG.BLOB)) throw malformed('a value');
  const [, start, bytes] = element as unknown[];
  if (tag < TAG.TEXT || (tag === TAG.TEXT && bytes === undefined)) return decode(element as unknown[]);
  const isHex = tag !== TAG.TEXT;
  if (typeof start !== 'string' || !Number.isSafeInteger(bytes) || (bytes as number) < 0 || (isHex && !/^(?:[0-9a-f]{2})*$/.test(start))) throw malformed('a value');
  return { isBlob: tag === TAG.BLOB, isHex, start, bytes: bytes as number };
}

const isPart = (value: unknown): value is ShownPart => typeof value === 'object' && value !== null;

/** What has to be read of a column to compare the parts shown of it, or undefined without any. */
function startOf(values: unknown[]): PartStart | undefined {
  const parts = values.filter(isPart);
  if (parts.length === 0) return undefined;
  const longest = (isHex: boolean) => parts.reduce((units, part) => (part.isHex === isHex ? Math.max(units, part.start.length) : units), 0);
  return { bytes: longest(true) / 2, characters: longest(false) };
}

/** Text as either engine decodes bytes that are none: how many marks a run of them gives differs. */
const withoutBadRuns = (text: string) => text.replace(/[\ufffd\ud800-\udfff]+/gu, '\ufffd');

function isShownPart(stored: StoredPart, shown: ShownPart): boolean {
  if (stored.bytes !== shown.bytes || isStoredBlob(stored.value) !== shown.isBlob || !(isStoredBlob(stored.value) || isStoredText(stored.value))) return false;
  return shown.isHex
    ? stored.hex !== null && stored.hex.startsWith(shown.start)
    : stored.text !== null && withoutBadRuns(stored.text).startsWith(withoutBadRuns(shown.start.replace(/[\ud800-\udbff]$/, '')));
}

// As `read` answers them.
const isStoredBlob = (value: unknown) => value instanceof Uint8Array && value.length === 0;
const isStoredText = (value: unknown) => typeof value === 'string' || (value instanceof Uint8Array && value.length > 0);

const plainInteger = (value: unknown) =>
  (typeof value === 'bigint' && Number.isSafeInteger(Number(value)) ? Number(value) : value);

function quoted(text: string, mark: string, from = 0): string {
  // Not half a surrogate pair, at either end.
  const start = from > 0 && /[\udc00-\udfff]/.test(text.charAt(from)) ? from + 1 : from;
  const rest = (start > 0 ? '…' : '') + text.slice(start, start + QUOTED_VALUE_UNITS);
  const whole = text.length - start <= QUOTED_VALUE_UNITS ? rest : rest.replace(/[\ud800-\udbff]$/, '') + '…';
  // Nor one that is stored so: the shell takes no answer with one.
  return mark + whole.replace(/[\ud800-\udfff]/gu, '\ufffd') + mark;
}

/** Where the quotes of two texts start: at their start, unless they are alike as far as a quote goes. */
function quotedFrom(shown: unknown, now: unknown): number {
  if (typeof shown !== 'string' || typeof now !== 'string') return 0;
  let alike = 0;
  while (alike < shown.length && shown[alike] === now[alike]) alike++;
  return alike < QUOTED_VALUE_UNITS ? 0 : alike - QUOTED_VALUE_UNITS / 4;
}

/** A value as a refusal quotes it: text in quotes, so 'NULL' is not NULL and '5' is not 5. `bytes`: the size, where it is known. */
function describeValue(value: unknown, from: number, bytes?: number): string {
  if (value === undefined) return 'no value (the column is gone)';
  if (value === null) return 'NULL';
  // Grouped by hand: the native engine's runtime has no locales.
  const size = bytes === undefined ? '' : ` of ${String(bytes).replace(/\B(?=(\d{3})+$)/g, ',')} ${bytes === 1 ? 'byte' : 'bytes'}`;
  if (isStoredBlob(value)) return 'a BLOB' + size;
  if (value instanceof Uint8Array) return size ? 'a text' + size : 'a longer text';
  return typeof value === 'string' ? quoted(value, '"', from) : String(value);
}

/** Both values of a difference: texts from where they differ, and what cannot be quoted by its size. */
function describeDifference(was: unknown, stored: unknown, hasPart: boolean): { shown: string; now: string } {
  const part = hasPart ? stored as StoredPart | undefined : undefined;
  const quotable = (value: unknown, start: string | null) => (value instanceof Uint8Array && value.length > 0 && start ? start : value);
  let shown: unknown = isPart(was) ? quotable(new Uint8Array(was.isBlob ? 0 : 1), was.isHex ? null : was.start) : was;
  let now = part ? quotable(part.value, part.text) : stored;
  // Alike as far as they are shown: only their sizes tell them apart.
  if (typeof shown === 'string' && typeof now === 'string' && isPart(was) && now.startsWith(shown)) shown = now = new Uint8Array(1);
  const from = quotedFrom(shown, now);
  const texts = { shown: describeValue(shown, from, isPart(was) ? was.bytes : undefined), now: describeValue(now, from, part?.bytes) };
  if (texts.shown === texts.now) texts.now = texts.now.replace(/^a /, 'a different ');
  return texts;
}
