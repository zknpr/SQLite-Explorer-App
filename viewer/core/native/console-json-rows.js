/**
 * The SQL console's rows, written by SQLite as the frame's own JSON.
 *
 * A console read of a wide table spent most of its sidecar time in the
 * interpreter: the binding built an object per row, the shim made it an array
 * and get() a copy, and the frame codec walked and encoded every value (a
 * 1,000-row SELECT * of a 51-column table took 16.8 ms in the sidecar, 3.7 of
 * them in SQLite). Here SQLite writes each row as its JSON array, each cell the
 * text encodeFrameValue and JSON.stringify write for the value get() returns,
 * and the answer's text takes those lines as they are (encodeConsoleAnswerText).
 * A cell SQLite cannot write as exactly that text is marked in its line with
 * what its value is made from, and resolveConsoleJsonRows writes the codec's
 * text for that value in its place. SQLite writes:
 *
 * - NULL, and an INTEGER within +/-(2^53 - 1), which get() returns as that
 *   number: its decimal digits;
 * - a REAL that is +0, or integral, non-zero and under 1e15 in magnitude (its
 *   integer's digits, what Number.prototype.toString prints for it), or one in
 *   [1e-4, 1e15) whose %!.15g text reads back as the same double: there %g
 *   prints positional notation with no trailing zeros, as JavaScript does, and
 *   at most one 15-digit decimal reads back as a given double, which is then
 *   the shortest text JavaScript prints (export-lines.ts makes the same
 *   argument). No text SQLite writes for a REAL tells -0 from +0;
 *   atan2(x, -1) takes the zero's sign;
 * - TEXT that is plain UTF-8 (the runtime's sqlite_explorer_cell_text_check:
 *   shortest-form scalar values, no NUL, no leading BOM, neither U+FFFE nor
 *   U+FFFF), as json_quote writes it: it escapes what JSON.stringify escapes,
 *   the same way (the quote, the backslash, \b \t \n \f \r, every other C0
 *   control as \u00xx in lower case), and leaves the rest as it is. Any
 *   decoder makes the same string of plain UTF-8, the binding's included.
 *   The value is concatenated first, which drops a JSON subtype (a
 *   json_object() column), under which json_quote writes the text unquoted;
 *   and one that starts with '~' gains one, as escapeJsonSafeNumberString
 *   writes it.
 *
 * Marked: an INTEGER past 2^53 (its decimal, which the row's get() returns as
 * a BigInt: worker.js consoleRow), any other REAL (the bytes of its double, from
 * sqlite_explorer_cell_pack), a BLOB (its bytes) and TEXT that is not plain
 * UTF-8 (its bytes as the database stores them): the string the binding makes
 * of such bytes is its own, so the binding makes it, of a TEXT cast from the
 * same bytes (decodeTexts).
 *
 * A mark is U+0001, a letter, its payload (hex digits or a decimal) and
 * U+0002. Nothing else in a line holds either character: json_quote writes
 * them as \u0001 and \u0002, and every other token is digits, a sign, a
 * decimal point or JSON punctuation. A line whose marks do not read as one of
 * these is refused, never guessed at. A line read as text that holds either
 * character comes with one more U+0001 in front of it (consoleJsonRowSql).
 */
import { encodeFrameValue } from './frame-codec.js';

/** The CTE the statement's rows are read from, its columns named by position. */
const ROWS_NAME = '__sqlx_console_rows';
/** The one column the line statement returns. */
const LINE_NAME = '__sqlx_console_line';
/** Function arguments per concat() call (SQLite allows 127 by default). */
const CONCAT_ARGUMENTS = 100;

/** A mark's SQL: U+0001, its letter, the payload's SQL and U+0002, as literals. */
const mark = (kind, payload) => payload === undefined
  ? `'\u0001${kind}\u0002'`
  : `'\u0001${kind}' || ${payload} || '\u0002'`;

/**
 * One cell's JSON token, or its mark. Written short on purpose: every console
 * read compiles one of these per column (the read boundary's query_only
 * toggle expires every prepared statement, so none is kept), and SQLite's
 * compile time follows the text.
 */
function cellSql(x) {
  return (
    `CASE typeof(${x}) ` +
    `WHEN 'text' THEN iif(sqlite_explorer_cell_text_check(${x}, 2147483647) ISNULL, ` +
    `json_quote(iif(${x} GLOB '~*', '~', '') || ${x}), ${mark('t', `hex(CAST(${x} AS BLOB))`)}) ` +
    `WHEN 'integer' THEN iif(${x} BETWEEN -9007199254740991 AND 9007199254740991, CAST(${x} AS TEXT), ${mark('i', `CAST(${x} AS TEXT)`)}) ` +
    `WHEN 'real' THEN iif(${x} = CAST(${x} AS INTEGER) AND abs(${x}) < 1e15 AND (${x} <> 0 OR atan2(${x}, -1) > 0), ` +
    `CAST(CAST(${x} AS INTEGER) AS TEXT), iif(abs(${x}) >= 1e-4 AND abs(${x}) < 1e15 AND CAST(printf('%!.15g', ${x}) AS REAL) = ${x}, ` +
    `printf('%!.15g', ${x}), ${mark('r', `hex(sqlite_explorer_cell_pack(1, 1, ${x}))`)})) ` +
    `WHEN 'null' THEN 'null' ELSE ${mark('b', `hex(${x})`)} END`
  );
}

function concatSql(parts) {
  if (parts.length <= CONCAT_ARGUMENTS) return `concat(${parts.join(', ')})`;
  const groups = [];
  for (let start = 0; start < parts.length; start += CONCAT_ARGUMENTS) {
    groups.push(`concat(${parts.slice(start, start + CONCAT_ARGUMENTS).join(', ')})`);
  }
  return concatSql(groups);
}

/** Cells per sqlite_explorer_console_row call (the runtime's CONSOLE_ROW_MAX_CELLS). */
const ROW_FUNCTION_CELLS = 100;

/** The line as the native runtime's sqlite_explorer_console_row writes it (consoleRowFunctionSql). */
function rowFunctionLine(columnCount) {
  const calls = [];
  for (let start = 0; start < columnCount; start += ROW_FUNCTION_CELLS) {
    const end = Math.min(columnCount, start + ROW_FUNCTION_CELLS);
    const flags = (start === 0 ? 1 : 0) | (end === columnCount ? 2 : 0);
    const cells = Array.from({ length: end - start }, (_, index) => `c${start + index}`).join(', ');
    calls.push(`sqlite_explorer_console_row(${flags}, (SELECT encoding FROM pragma.pragma_encoding), ${cells})`);
  }
  return calls.length === 1 ? calls[0] : `concat(${calls.join(', ')})`;
}

/**
 * The column list and the line expressions for `columnCount` columns, kept for
 * the last few counts: they depend on the count alone, and building the 40 KB
 * of a 51-column line was a tenth of a one-row read.
 */
const linesByColumnCount = new Map();
function linesOfColumns(columnCount) {
  let entry = linesByColumnCount.get(columnCount);
  if (entry === undefined) {
    const names = Array.from({ length: columnCount }, (_, index) => `c${index}`);
    const parts = ["'['"];
    names.forEach((name, index) => {
      if (index > 0) parts.push("','");
      parts.push(cellSql(name));
    });
    parts.push("']'");
    entry = { names: names.join(', '), line: concatSql(parts), rowFunction: rowFunctionLine(columnCount) };
    if (linesByColumnCount.size >= 8) linesByColumnCount.delete(linesByColumnCount.keys().next().value);
    linesByColumnCount.set(columnCount, entry);
  }
  return entry;
}

/**
 * The statement that reads `body` (a read's text, as a view body takes it) as
 * at most `limit` lines, one per row: the console's bounded read,
 * `SELECT * FROM (body) LIMIT limit`, through a CTE whose column list names
 * its `columnCount` columns by position, so neither a duplicate nor an
 * integer-like name can move a value. A body with any other column count does
 * not compile, nor does one that names the CTE (a circular reference). The
 * OFFSET keeps SQLite from flattening the CTE into the line's query, which
 * would evaluate a column once per mention, so that a random() would not be
 * the value its type was tested on; it runs as a co-routine, a row at a time.
 * With `bytes` each line is cast to a BLOB: its UTF-8 in a UTF-8 database,
 * which goes into the frame as it is, with no string to encode again (a UTF-16
 * database casts to UTF-16, and is read as text: readConsoleJsonLines); its
 * mark characters are found by the bytes' own indexOf. A text line holding
 * either mark character comes back with a U+0001 in front instead, the line's
 * query kept apart from the CTE's as the CTE is from the body, so that no
 * other line is scanned again in JavaScript, whose string search is a
 * character at a time.
 */
export function consoleJsonRowSql(body, columnCount, limit, { bytes = false } = {}) {
  if (!Number.isSafeInteger(columnCount) || columnCount < 1) throw new RangeError('console rows need at least one column');
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('console rows need a positive row limit');
  const { names, line } = linesOfColumns(columnCount);
  const rows = `WITH "${ROWS_NAME}"(${names}) AS (SELECT * FROM (\n${body}\n) LIMIT ${limit} OFFSET 0) `;
  if (bytes) return `${rows}SELECT CAST(${line} AS BLOB) AS "${LINE_NAME}" FROM "${ROWS_NAME}"`;
  return `${rows}SELECT iif(instr(l, char(1)) OR instr(l, char(2)), char(1) || l, l) AS "${LINE_NAME}" ` +
    `FROM (SELECT ${line} AS l FROM "${ROWS_NAME}" LIMIT -1 OFFSET 0)`;
}

/**
 * consoleJsonRowSql's statement with each line written by the native
 * runtime's sqlite_explorer_console_row (src/runtime/query-plan.c), one call
 * per 100 columns, each cell the text cellSql writes for it: the expression
 * compiled at about 9 us a column, most of a small read of a wide table, and
 * a call compiles as one. As bytes; the runtime refuses any database that is
 * not UTF-8, whose rows are read the usual way (readConsoleJsonLines).
 */
export function consoleRowFunctionSql(body, columnCount, limit) {
  if (!Number.isSafeInteger(columnCount) || columnCount < 1) throw new RangeError('console rows need at least one column');
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('console rows need a positive row limit');
  const { names, rowFunction } = linesOfColumns(columnCount);
  return `WITH "${ROWS_NAME}"(${names}) AS (SELECT * FROM (\n${body}\n) LIMIT ${limit} OFFSET 0) ` +
    `SELECT CAST(${rowFunction} AS BLOB) AS "${LINE_NAME}" FROM "${ROWS_NAME}"`;
}

/** The runtime's refusal of a database that is not UTF-8. */
const ROW_FUNCTION_NOT_UTF8 = /sqlite_explorer_console_row reads a UTF-8 database only/;
/** readConsoleJsonLines's answer, with `rowFunction`, for a database the runtime refuses: read its rows the usual way. */
export const CONSOLE_LINES_NOT_UTF8 = Symbol('console lines: not a UTF-8 database');

const MARK = /\u0001([birt])([^\u0001\u0002]*)\u0002/g;
const UTF8_ENCODER = new TextEncoder();
/** Fatal: a line SQLite wrote in a UTF-8 database is UTF-8, and a line that is not is refused. ignoreBOM: txiki's decoder keeps U+FEFF only with it. */
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const DECIMAL = /^-?[0-9]+$/;
const HEX = /^(?:[0-9A-F]{2})*$/;

function bytesOfHex(hex) {
  if (typeof Uint8Array.fromHex === 'function') return Uint8Array.fromHex(hex);
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++) bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}

/** sqlite_explorer_cell_pack's one REAL: version 1, one value, the text offset, tag 2, the double (little-endian). */
function realOfPack(bytes) {
  if (bytes.length < 16 || bytes[0] !== 1 || bytes[1] !== 1 || bytes[6] !== 2) return undefined;
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getFloat64(7, true);
}

/**
 * The value get() returns for a marked cell; undefined when its line must not
 * be read this way. TEXT ('t') is the next of `texts`: the strings the
 * binding made of the marks' bytes, in the order the marks come.
 */
function markedValue(kind, payload, texts) {
  if (kind === 'i') return DECIMAL.test(payload) ? BigInt(payload) : undefined;
  if (!HEX.test(payload)) return undefined;
  if (kind === 'b') return bytesOfHex(payload);
  if (kind === 'r') return realOfPack(bytesOfHex(payload));
  if (kind === 't') {
    const step = texts?.next();
    return step !== undefined && !step.done && typeof step.value === 'string' ? step.value : undefined;
  }
  return undefined;
}

/** The codec's text of a BLOB, before and after its base64. */
const [BLOB_TEXT_HEAD, BLOB_TEXT_TAIL] = JSON.stringify(encodeFrameValue(new Uint8Array(1))).split('AA==').map((text) => UTF8_ENCODER.encode(text));
/** 'a' to 'f': digits fromHex takes and SQLite's hex() never writes. */
const LOWER_HEX_LETTERS = [0x61, 0x62, 0x63, 0x64, 0x65, 0x66];

/**
 * A line of bytes whose only marks are BLOBs, with each replaced as
 * resolveConsoleJsonRows replaces it, by the runtime's own hex and base64: a
 * megabyte of BLOB read as a string and matched by a pattern cost the
 * interpreter hundreds of millions of instructions. Undefined for a line that
 * holds anything else, or in a runtime without them: that line is read as
 * text, which resolves or refuses it.
 */
function blobMarksResolved(line) {
  if (typeof Uint8Array.fromHex !== 'function' || typeof Uint8Array.prototype.toBase64 !== 'function') return undefined;
  if (line[0] !== 0x5b) return undefined;
  const parts = [];
  let from = 0;
  try {
    for (;;) {
      const start = line.indexOf(1, from);
      const end = line.indexOf(2, from);
      const between = line.subarray(from, start < 0 ? line.length : start);
      UTF8_DECODER.decode(between);
      parts.push(between);
      if (start < 0 && end < 0) break;
      if (start < 0 || end < start + 2 || line[start + 1] !== 0x62) return undefined;
      const hex = line.subarray(start + 2, end);
      if (LOWER_HEX_LETTERS.some((letter) => hex.indexOf(letter) >= 0)) return undefined;
      parts.push(BLOB_TEXT_HEAD, UTF8_ENCODER.encode(Uint8Array.fromHex(UTF8_DECODER.decode(hex)).toBase64()), BLOB_TEXT_TAIL);
      from = end + 1;
    }
  } catch {
    return undefined;
  }
  return concatBytes(parts);
}

function concatBytes(parts) {
  const joined = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}

/**
 * Each line with its marks replaced by the codec's text for the values they
 * stand for (JSON.stringify of encodeFrameValue, as the frame writes a value
 * get() returned). `decodeTexts(bytes[])` gives the strings the binding makes
 * of the TEXT marks' bytes, in order. Null when a mark does not read, the
 * decode fails or a stray mark character is left: those rows are read the
 * usual way.
 */
export function resolveConsoleJsonRows(lines, decodeTexts) {
  // A marked line's source text, and each 't' mark's bytes, before any is
  // resolved: the binding decodes all of them in one call.
  const sources = new Map();
  const textBytes = [];
  const resolved = new Array(lines.length);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const bytes = line instanceof Uint8Array;
    if (!bytes && typeof line !== 'string') return null;
    if (bytes ? line.indexOf(1) < 0 && line.indexOf(2) < 0 : line.charCodeAt(0) !== 1) continue;
    if (bytes && (resolved[index] = blobMarksResolved(line)) !== undefined) continue;
    let source;
    try {
      source = bytes ? UTF8_DECODER.decode(line) : line.slice(1);
    } catch {
      return null;
    }
    sources.set(index, source);
    for (const [, kind, payload] of source.matchAll(MARK)) {
      if (kind !== 't') continue;
      if (!HEX.test(payload)) return null;
      textBytes.push(bytesOfHex(payload));
    }
  }
  let texts;
  if (textBytes.length > 0) {
    const decoded = decodeTexts?.(textBytes);
    if (!Array.isArray(decoded) || decoded.length !== textBytes.length) return null;
    texts = decoded[Symbol.iterator]();
  }
  for (let index = 0; index < lines.length; index++) {
    if (resolved[index] !== undefined) continue;
    const line = lines[index];
    // A line with neither mark character is the row's text as it is: bytes
    // say so through their own indexOf, a text line by SQLite's leading
    // U+0001 when it holds either (consoleJsonRowSql).
    const source = sources.get(index);
    if (source === undefined) {
      resolved[index] = line;
      continue;
    }
    const bytes = line instanceof Uint8Array;
    let refused = false;
    const text = source.replace(MARK, (_match, kind, payload) => {
      const value = refused ? undefined : markedValue(kind, payload, texts);
      if (value === undefined) {
        refused = true;
        return '';
      }
      return JSON.stringify(encodeFrameValue(value));
    });
    if (refused || text.indexOf('\u0001') >= 0 || text.indexOf('\u0002') >= 0) return null;
    resolved[index] = bytes ? UTF8_ENCODER.encode(text) : text;
  }
  return resolved;
}

/** Bound values per decode statement, well within SQLite's 32,766. */
const DECODE_BATCH = 500;

/**
 * The strings the binding makes of TEXT with these bytes: each bound as a
 * BLOB and cast to TEXT, which takes the bytes as the database's encoding
 * holds them, so the TEXT is the value they came from and the binding decodes
 * it as it decodes that value. A read's TEXT marks go in a statement per 500.
 */
function decodeTexts(db, list) {
  const out = [];
  for (let start = 0; start < list.length; start += DECODE_BATCH) {
    const chunk = list.slice(start, start + DECODE_BATCH);
    const rows = chunk.map((_, index) => `(${index}, ?)`).join(', ');
    const texts = db.readFirstColumn(`SELECT CAST(column2 AS TEXT) FROM (VALUES ${rows}) ORDER BY column1`, chunk);
    if (texts.length !== chunk.length) return null;
    for (const text of texts) out.push(text);
  }
  return out;
}

/** A line cast to its UTF-8 bytes: neither of its first two bytes is zero, as in UTF-16 one of them is. */
const isUtf8Line = (line) => line instanceof Uint8Array && line.length >= 2 && line[0] !== 0 && line[1] !== 0;

/**
 * A console read's rows as SQLite's JSON lines, `{ rows: ConsoleJsonRows,
 * truncated }` as worker.js's bounded read answers (at most `maxRows` rows,
 * truncated when there were more), or null when they must be read the usual
 * way: a body the line statement does not compile for, any failure while it
 * runs or while the binding decodes a TEXT mark. The caller then reads them as
 * it always has, and answers or fails exactly as before; both are reads under
 * the same boundary. `db` is the shim (sqljs-shim.js readFirstColumn), `params`
 * the run's bind values. With `signal` (the console's stop) the line statement
 * runs on the runtime's thread pool (readFirstColumnAsync), where a stop
 * interrupts it as it does any console statement, and an interrupted read is
 * the run's failure, never read again. Decoding TEXT marks reads only values
 * the line read already returned, so it runs where it is. With `rowFunction`
 * (the native engine, whose runtime has it) the lines are written by
 * sqlite_explorer_console_row (consoleRowFunctionSql), and a database that is
 * not UTF-8, which it refuses, answers CONSOLE_LINES_NOT_UTF8. Without it they
 * are the SQL expression's (consoleJsonRowSql), the function's oracle.
 */
export async function readConsoleJsonLines(db, body, columnCount, maxRows, params, signal, rowFunction = false) {
  const bound = params.length > 0 ? params : null;
  const read = signal !== undefined && typeof db.readFirstColumnAsync === 'function'
    ? (sql) => db.readFirstColumnAsync(sql, bound, signal)
    : (sql) => db.readFirstColumn(sql, bound);
  let lines;
  try {
    if (rowFunction) {
      lines = await read(consoleRowFunctionSql(body, columnCount, maxRows + 1));
    } else {
      lines = await read(consoleJsonRowSql(body, columnCount, maxRows + 1, { bytes: true }));
      // A UTF-16 database casts a line to UTF-16, whose ASCII has a zero byte
      // beside every character and which no UTF-8 line holds: there the lines
      // are read again as text, as a read of the same snapshot.
      if (lines.length > 0 && !isUtf8Line(lines[0])) lines = await read(consoleJsonRowSql(body, columnCount, maxRows + 1));
    }
  } catch (error) {
    if (signal?.aborted === true) throw error;
    // The runtime reads a UTF-8 database only. The expression's lines would
    // cost a wide read of any other its compile and a second read as text,
    // twice the usual read's time, so those rows are read the usual way.
    if (rowFunction && ROW_FUNCTION_NOT_UTF8.test(String(error?.message ?? error))) return CONSOLE_LINES_NOT_UTF8;
    return null;
  }
  const truncated = lines.length > maxRows;
  const rows = resolveConsoleJsonRows(truncated ? lines.slice(0, maxRows) : lines, (bytes) => {
    try {
      return decodeTexts(db, bytes);
    } catch {
      return null;
    }
  });
  return rows === null ? null : { rows: new ConsoleJsonRows(rows), truncated };
}

/**
 * A result set's rows as their JSON lines (`[cell,...]`, as text or as its
 * UTF-8 bytes), each the text JSON.stringify(encodeFrameValue(row)) writes for
 * the row get() returned. encodeConsoleAnswerParts writes them as they are;
 * anything else that encodes an answer holding them gets the rows themselves
 * (toJSON), whose JSON is the same text. The tag keeps encodeFrameValue from
 * copying this as a plain object.
 */
export class ConsoleJsonRows {
  constructor(lines) {
    this.lines = lines;
  }

  get length() {
    return this.lines.length;
  }

  slice(start, end) {
    return new ConsoleJsonRows(this.lines.slice(start, end));
  }

  toJSON() {
    return JSON.parse(`[${this.lines.map((line) => typeof line === 'string' ? line : UTF8_DECODER.decode(line)).join(',')}]`);
  }

  get [Symbol.toStringTag]() {
    return 'ConsoleJsonRows';
  }
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.getPrototypeOf(value) === Object.prototype;

const valueText = (value) => JSON.stringify(encodeFrameValue(value));

/** Lines joined by commas, as one string when every line is one, else as UTF-8 bytes. */
function joinedLines(lines) {
  if (lines.every((line) => typeof line === 'string')) return lines.join(',');
  const parts = lines.map((line) => typeof line === 'string' ? UTF8_ENCODER.encode(line) : line);
  let length = Math.max(0, parts.length - 1);
  for (const part of parts) length += part.length;
  const joined = new Uint8Array(length);
  let offset = 0;
  for (let index = 0; index < parts.length; index++) {
    if (index > 0) joined[offset++] = 0x2c;
    joined.set(parts[index], offset);
    offset += parts[index].length;
  }
  return joined;
}

/**
 * Text and byte parts whose UTF-8, one after the other, is
 * JSON.stringify(encodeFrameValue(value)), each `text(key, value)` giving a
 * value's parts or undefined (JSON.stringify leaves such a key out).
 */
function objectParts(value, out, text) {
  let first = true;
  out.push('{');
  for (const key of Object.keys(value)) {
    const at = out.length;
    out.push(`${first ? '' : ','}${JSON.stringify(key)}:`);
    if (text(key, value[key], out) === undefined) {
      out.length = at;
      continue;
    }
    first = false;
  }
  out.push('}');
}

function resultParts(result, out) {
  if (!isPlainObject(result) || !(result.rows instanceof ConsoleJsonRows)) {
    out.push(valueText(result));
    return;
  }
  objectParts(result, out, (key, value, parts) => {
    if (value instanceof ConsoleJsonRows) {
      parts.push('[', joinedLines(value.lines), ']');
      return true;
    }
    const encoded = valueText(value);
    if (encoded === undefined) return undefined;
    parts.push(encoded);
    return true;
  });
}

/**
 * The console answer as the parts of its frame's data, text and UTF-8 bytes
 * (frame-codec.js encodeResponseFrameParts writes them as they are), whose
 * UTF-8 is JSON.stringify(encodeFrameValue(answer)): each ConsoleJsonRows is
 * written as its lines instead of being parsed and encoded again. Built from
 * the answer's own keys in their order, never by finding a placeholder in
 * text: column names and values come from the database. An answer with no
 * such rows is one text part, its whole JSON.
 */
export function encodeConsoleAnswerParts(answer) {
  if (!isPlainObject(answer) || !Array.isArray(answer.results)
    || !answer.results.some((result) => result?.rows instanceof ConsoleJsonRows)) {
    return [valueText(answer)];
  }
  const parts = [];
  objectParts(answer, parts, (key, value, out) => {
    if (key === 'results' && Array.isArray(value)) {
      out.push('[');
      value.forEach((result, index) => {
        if (index > 0) out.push(',');
        resultParts(result, out);
      });
      out.push(']');
      return true;
    }
    const encoded = valueText(value);
    if (encoded === undefined) return undefined;
    out.push(encoded);
    return true;
  });
  // Adjacent text parts as one: the frame encodes each text part on its own.
  const merged = [];
  for (const part of parts) {
    if (typeof part === 'string' && typeof merged[merged.length - 1] === 'string') merged[merged.length - 1] += part;
    else merged.push(part);
  }
  return merged;
}
