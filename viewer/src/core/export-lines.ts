import { escapeColumnReference, escapeIdentifier, SQL_CHAR_CHAIN_MAX } from './sql-utils';

/**
 * Table export lines built inside SQLite.
 *
 * CSV, JSON and SQL exports used to read every cell as a packed ASCII envelope
 * (storage class, byte length, hex bytes) and decode and encode it in
 * JavaScript. On the native engine that JavaScript runs in QuickJS, which has
 * no JIT: 15,000 rows x 51 columns took 2.4 s (CSV) and 3.5 s (JSON) there.
 * Here SQLite writes each row's whole line itself, and a cell that SQLite can
 * not encode exactly as the JavaScript encoders would (export-encoding.ts)
 * is left in the line as its packed envelope inside a slow-cell marker, which
 * the worker replaces with the JavaScript encoder's token. So every cell is
 * either a token SQLite produced under conditions where it is provably the
 * same text, or the very token the JavaScript path produces.
 *
 * What SQLite encodes:
 * - NULL, INTEGER (its canonical decimal text), and a BLOB in CSV ([BLOB]);
 * - TEXT made only of printable ASCII (U+0020-U+007E) with no NUL: the CSV
 *   quoting and formula guard, or the JSON string. In that alphabet the only
 *   character the formula guard skips is the space, and JSON escapes only
 *   the quote and the backslash. length() counts characters before the first
 *   NUL while octet_length() counts every byte, so the two agree only for a
 *   value without NUL whose bytes are all single-byte characters; GLOB reads a
 *   byte at or above 0x80 as a character outside the range. A UTF-16 database
 *   stores two bytes a character, so only its empty strings pass;
 * - a REAL that is integral and under 1e15 in magnitude (the integer's digits,
 *   exactly what Number.prototype.toString prints for it), or one in
 *   [1e-4, 1e15) whose %!.15g text reads back as the same double. There %g
 *   prints positional notation, as JavaScript does, with no trailing zeros
 *   for a non-integral value. Decimals of 15 significant digits are spaced
 *   wider than the doubles that round to one value, so at most one of them
 *   reads back as a given double, and the shortest text JavaScript prints is
 *   that one less its trailing zeros: the text holds whether or not SQLite's
 *   printf rounds the 15th digit correctly. 16 and 17 digits do not have that
 *   property (SQLite's 17th digit differed from JavaScript's in testing), so
 *   those values are slow cells.
 *
 * Everything else (other TEXT, a REAL outside that range or not read back, a
 * BLOB in JSON) is a slow cell, decoded and encoded by the JavaScript path.
 *
 * Where the runtime's cell helpers apply (`textCheck`: a UTF-8 database),
 * SQLite writes any TEXT that sqlite_explorer_cell_text_check() finds plain:
 * valid UTF-8, which SQLite itself cannot tell (its decoder takes overlong
 * forms, surrogates and stray bytes), with no NUL and no leading BOM. Those
 * bytes are the text JavaScript would write:
 * - JSON: json_quote() escapes what JSON.stringify escapes and spells it the
 *   same (the short forms, \u00xx in lower case);
 * - CSV: TEXT that starts with a printable ASCII character other than the
 *   space and the formula characters, or with a letter of CSV_LETTER_RANGES,
 *   which JavaScript's formula guard stops at, quoted where it holds a comma,
 *   a quote, a tab or a line break;
 * - SQL: quote() doubles the quote and nothing else.
 * CSV and SQL leave out TEXT holding the slow-cell marker's U+0001. These are
 * scans in C, a fraction of the cost of the GLOB class that tells printable
 * ASCII, which takes about 150 instructions a character.
 */

/**
 * Slow-cell marker: U+0001, the column index, ':', the packed cell, U+0002.
 * No ';' (quoteSemicolonTokens reads a line only where it finds one).
 */
export const SLOW_EXPORT_CELL = /\u0001(\d+):([^\u0002]*)\u0002/g;
export const SLOW_EXPORT_CELL_START = '\u0001';
export interface ExportLineOptions {
  /** The runtime's sqlite_explorer_cell_text_check can be called (see above). */
  textCheck?: boolean;
}

/** Valid UTF-8 with no NUL and no leading BOM (query-plan.c is_plain_utf8), of any length. */
function plainUtf8(x: string): string {
  return `sqlite_explorer_cell_text_check(${x}, 2147483647) ISNULL`;
}
/**
 * GLOB ranges of letters no formula guard skips or stops at (White_Space, Cc,
 * Cf, a full-width sign): Latin, Greek and Cyrillic, Hebrew, Arabic, the
 * Indic scripts to Thai, kana, CJK ideographs, Hangul.
 */
export const CSV_LETTER_RANGES =
  '\u00C0-\u024F\u0370-\u052F\u05D0-\u05EA\u0620-\u064A\u0900-\u0E7F\u3041-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7A3';
/** No U+0001, which starts a slow cell. */
function noMarker(x: string): string {
  return `instr(${x}, char(1)) = 0`;
}

/** Function arguments per concat()/concat_ws() call (SQLite allows 127 by default). */
const CONCAT_ARGUMENTS = 100;

/** The packed ASCII envelope of one cell; the worker's parseWebDemoExportCell reads it. */
export function packedExportCellSql(identifier: string, includeBlobBytes: boolean): string {
  const storageClass = `typeof(${identifier})`;
  const byteLength = `octet_length(${identifier})`;
  return (
    `CASE ${storageClass} ` +
    `WHEN 'null' THEN 'n:0:' ` +
    `WHEN 'integer' THEN 'i:0:' || CAST(${identifier} AS TEXT) ` +
    `WHEN 'real' THEN 'r:0:' || printf('%!.17g', ${identifier}) ` +
    `WHEN 'text' THEN 't:' || CAST(${byteLength} AS TEXT) || ':' || ` +
    `hex(CAST(${identifier} AS BLOB)) ` +
    `WHEN 'blob' THEN 'b:' || CAST(${byteLength} AS TEXT) || ':' || ` +
    (includeBlobBytes ? `hex(${identifier}) ` : `'' `) +
    'END'
  );
}

function sqlStringLiteral(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

/**
 * A slow cell's marker, its packed text exactly as packedExportCellSql builds
 * it for that storage class. `'?'` stands for a storage class there is no
 * other branch for, which parseWebDemoExportCell refuses: a cell can never
 * drop out of its line unnoticed.
 */
function slowCellSql(index: number, x: string, storageClass: 'real' | 'text' | 'blob' | '?'): string {
  const packed = storageClass === 'real'
    ? `'r:0:', printf('%!.17g', ${x})`
    : storageClass === 'text'
      ? `'t:', CAST(octet_length(${x}) AS TEXT), ':', hex(CAST(${x} AS BLOB))`
      : storageClass === 'blob'
        ? `'b:', CAST(octet_length(${x}) AS TEXT), ':', hex(${x})`
        : "'?:0:'";
  return `concat(char(1), '${index}:', ${packed}, char(2))`;
}

/**
 * `sqlLiteral`: the REAL as an SQL export writes it (export-encoding.ts
 * realSqlLiteral), where a whole value keeps a `.0` and a zero keeps its sign,
 * which SQLite's text does not tell apart: zero is a slow cell there.
 */
function realTokenSql(x: string, index: number, sqlLiteral = false): string {
  const slow = slowCellSql(index, x, 'real');
  return (
    (sqlLiteral
      ? `CASE WHEN ${x} = CAST(${x} AS INTEGER) AND ${x} <> 0 AND abs(${x}) < 1e15 ` +
        `THEN concat(CAST(CAST(${x} AS INTEGER) AS TEXT), '.0') `
      : `CASE WHEN ${x} = CAST(${x} AS INTEGER) AND abs(${x}) < 1e15 THEN CAST(CAST(${x} AS INTEGER) AS TEXT) `) +
    `WHEN abs(${x}) >= 1e-4 AND abs(${x}) < 1e15 ` +
    `AND CAST(printf('%!.15g', ${x}) AS REAL) = ${x} THEN printf('%!.15g', ${x}) ` +
    `ELSE ${slow} END`
  );
}

/** Printable ASCII with no NUL; a narrower `glob` class narrows the alphabet. */
function printableAscii(x: string, glob = '*[^ -~]*'): string {
  return `length(${x}) = octet_length(${x}) AND ${x} NOT GLOB '${glob}'`;
}

function csvCellSql(column: string, index: number, options: ExportLineOptions): string {
  const x = escapeColumnReference(column);
  const quoted = `replace(${x}, '"', '""')`;
  // A printable ASCII character first that is not a space or a formula character.
  const plainStart = `${x} GLOB '[!-*,.-<>?A-~]*'`;
  const holds = (character: string) => `instr(${x}, ${character}) > 0`;
  return (
    // TEXT first, here and in the other formats: a cell pays a string comparison
    // for each class named before its own.
    `CASE typeof(${x}) ` +
    `WHEN 'text' THEN CASE ` +
    (options.textCheck
      // The common case: json_quote() adds its two quotes and nothing else, so
      // the value holds no quote, backslash or control character.
      ? `WHEN ${plainStart} AND instr(${x}, ',') = 0 ` +
        `AND octet_length(json_quote(${x})) = octet_length(${x}) + 2 AND ${plainUtf8(x)} THEN ${x} ` +
        // GLOB reads a whole class for each value: the letters are only here.
        `WHEN ${x} GLOB '[!-*,.-<>?A-~${CSV_LETTER_RANGES}]*' AND ${plainUtf8(x)} AND ${noMarker(x)} THEN CASE ` +
        `WHEN ${[`','`, `'"'`, 'char(9)', 'char(10)', 'char(13)'].map(holds).join(' OR ')} ` +
        `THEN concat('"', ${quoted}, '"') ELSE ${x} END `
      : '') +
    // The common case: no comma or quote, and no space or formula character first.
    // The branches above take all of these but the empty string, which the next
    // one writes the same.
    // A token left unquoted, here or above, that holds a ';' is quoted after the
    // line is read (quoteSemicolonTokens). A tab is not printable ASCII: its
    // value is a slow cell here, so the JavaScript encoder quotes it.
    (options.textCheck
      ? ''
      : `WHEN ${printableAscii(x, '*[^ !#-+--~]*')} AND ${x} NOT GLOB '[-=+@ ]*' THEN ${x} `) +
    `WHEN ${printableAscii(x)} THEN CASE ` +
    `WHEN substr(ltrim(${x}, ' '), 1, 1) IN ('=', '+', '-', '@') THEN concat('"''', ${quoted}, '"') ` +
    `WHEN instr(${x}, ',') > 0 OR instr(${x}, '"') > 0 THEN concat('"', ${quoted}, '"') ` +
    `ELSE ${x} END ` +
    `ELSE ${slowCellSql(index, x, 'text')} END ` +
    "WHEN 'null' THEN '' " +
    `WHEN 'integer' THEN CAST(${x} AS TEXT) ` +
    `WHEN 'real' THEN ${realTokenSql(x, index)} ` +
    "WHEN 'blob' THEN '[BLOB]' " +
    `ELSE ${slowCellSql(index, x, '?')} END`
  );
}

function jsonCellSql(column: string, index: number, options: ExportLineOptions): string {
  const x = escapeColumnReference(column);
  return (
    `CASE typeof(${x}) ` +
    `WHEN 'text' THEN CASE ` +
    (options.textCheck
      // The casts keep the bytes and drop the subtype of a value a JSON function
      // made (a virtual generated column's), which json_quote() would write as JSON.
      ? `WHEN ${plainUtf8(x)} THEN json_quote(CAST(CAST(${x} AS BLOB) AS TEXT)) `
      // No quote and no backslash: nothing to escape.
      : `WHEN ${printableAscii(x, '*[^] !#-[^-~]*')} THEN concat('"', ${x}, '"') ` +
        `WHEN ${printableAscii(x)} THEN concat('"', replace(replace(${x}, '\\', '\\\\'), '"', '\\"'), '"') `) +
    `ELSE ${slowCellSql(index, x, 'text')} END ` +
    "WHEN 'null' THEN 'null' " +
    `WHEN 'integer' THEN CAST(${x} AS TEXT) ` +
    `WHEN 'real' THEN ${realTokenSql(x, index)} ` +
    `WHEN 'blob' THEN ${slowCellSql(index, x, 'blob')} ` +
    `ELSE ${slowCellSql(index, x, '?')} END`
  );
}

/** An SQL literal as encodeSqlExportCell writes one (sql-utils.ts cellValueToSql). */
function sqlCellSql(column: string, index: number, options: ExportLineOptions): string {
  const x = escapeColumnReference(column);
  // No NUL, which cellValueToSql writes as char(), and none of the markers;
  // every other character goes in the quotes as it is, but a CR (sql-utils.ts sqlTextOfChars).
  const whole = options.textCheck
    ? `${plainUtf8(x)} AND ${noMarker(x)}`
    // ASCII only.
    : `length(${x}) = octet_length(${x}) AND ${x} NOT GLOB concat('*[^', char(3), '-', char(127), ']*')`;
  const literal = options.textCheck ? `quote(${x})` : `concat('''', replace(${x}, '''', ''''''), '''')`;
  const returns = `length(${x}) - length(replace(${x}, char(13), ''))`;
  return (
    `CASE typeof(${x}) ` +
    `WHEN 'text' THEN CASE ` +
    `WHEN ${whole} AND instr(${x}, char(13)) = 0 THEN ${literal} ` +
    `WHEN ${whole} AND ${returns} <= ${SQL_CHAR_CHAIN_MAX} ` +
    `THEN concat('(', replace(${literal}, char(13), ''' || char(13) || '''), ')') ` +
    `ELSE ${slowCellSql(index, x, 'text')} END ` +
    "WHEN 'null' THEN 'NULL' " +
    `WHEN 'integer' THEN CAST(${x} AS TEXT) ` +
    `WHEN 'real' THEN ${realTokenSql(x, index, true)} ` +
    // cellValueToSql writes a BLOB's hex in lower case.
    `WHEN 'blob' THEN concat('X''', lower(hex(${x})), '''') ` +
    `ELSE ${slowCellSql(index, x, '?')} END`
  );
}

function concatSql(fn: 'concat' | 'concat_ws', separator: string | null, parts: string[]): string {
  const call = (args: string[]) => `${fn}(${separator === null ? '' : separator + ', '}${args.join(', ')})`;
  if (parts.length <= CONCAT_ARGUMENTS) return call(parts);
  const groups: string[] = [];
  for (let start = 0; start < parts.length; start += CONCAT_ARGUMENTS) {
    groups.push(call(parts.slice(start, start + CONCAT_ARGUMENTS)));
  }
  return concatSql(fn, separator, groups);
}

/**
 * A line's SQL as what it concatenates: each part a column's cell (`columns`:
 * its index) or fixed text (-1).
 */
interface LineParts {
  fn: 'concat' | 'concat_ws';
  separator: string | null;
  parts: string[];
  columns: number[];
}

const lineSql = (line: LineParts): string => concatSql(line.fn, line.separator, line.parts);

function csvLineParts(columns: readonly string[], options: ExportLineOptions): LineParts {
  return {
    fn: 'concat_ws', separator: "','",
    parts: columns.map((column, index) => csvCellSql(column, index, options)),
    columns: columns.map((_column, index) => index)
  };
}

function sqlValuesParts(columns: readonly string[], options: ExportLineOptions): LineParts {
  return {
    fn: 'concat_ws', separator: "', '",
    parts: columns.map((column, index) => sqlCellSql(column, index, options)),
    columns: columns.map((_column, index) => index)
  };
}

/** One CSV record per row: the cells joined by commas. */
export function csvExportLineSql(columns: readonly string[], options: ExportLineOptions = {}): string {
  return lineSql(csvLineParts(columns, options));
}

/** One INSERT's VALUES list per row: the literals joined by ', '. */
export function sqlExportValuesSql(columns: readonly string[], options: ExportLineOptions = {}): string {
  return lineSql(sqlValuesParts(columns, options));
}

/**
 * The keys of a JSON export row and the column each takes its value from,
 * as the rows were written before: an object built by assigning every column
 * in turn, so a repeated name keeps its first position and its last column's
 * value, and integer-like names come first (Object.keys order).
 */
export function jsonExportKeys(headers: readonly string[]): { key: string; index: number }[] {
  const lastIndex: Record<string, number> = Object.create(null);
  for (let index = 0; index < headers.length; index++) lastIndex[headers[index]] = index;
  return Object.keys(lastIndex).map((key) => ({ key, index: lastIndex[key] }));
}

function jsonLineParts(
  columns: readonly string[],
  keys: readonly { key: string; index: number }[],
  options: ExportLineOptions
): LineParts & { fixedText: string } {
  if (keys.length === 0) return { fn: 'concat', separator: null, parts: ["'  {}'"], columns: [-1], fixedText: '  {}' };
  const parts = ["'  {'"];
  const partColumns = [-1];
  let fixedText = '  {';
  keys.forEach(({ key, index }, keyIndex) => {
    const prefix = `${keyIndex > 0 ? ',' : ''}\n    ${JSON.stringify(key)}: `;
    fixedText += prefix;
    parts.push(sqlStringLiteral(prefix), jsonCellSql(columns[index], index, options));
    partColumns.push(-1, index);
  });
  parts.push("'\n  }'");
  partColumns.push(-1);
  fixedText += '\n  }';
  return { fn: 'concat', separator: null, parts, columns: partColumns, fixedText };
}

/** The JSON text of one row object, indented as the export writes it, and its fixed text. */
export function jsonExportLineSql(
  columns: readonly string[],
  keys: readonly { key: string; index: number }[],
  options: ExportLineOptions = {}
): { sql: string; fixedText: string } {
  const line = jsonLineParts(columns, keys, options);
  // One part, the empty object: the text itself, as before.
  return { sql: line.parts.length === 1 ? line.parts[0] : lineSql(line), fixedText: line.fixedText };
}

/**
 * An export line for a source some of whose columns can be a new value at
 * each mention (`readOnce[index]`): the line mentions a column many times,
 * the typeof() that picks a branch, then the text that branch writes, and a
 * view read straight is flattened into the line's query, which evaluates the
 * column once a mention. Each such column is read once a row in a subquery
 * the caller keeps SQLite from flattening (a co-routine), under its
 * positional name ("c0", "c1", ...), and its cell is written from that one
 * value. The cells of the other columns, which read one value at every
 * mention, are written inside that subquery, straight from the source, a run
 * of them at a time ("r0", "r1", ...): read through the subquery too, each
 * of their mentions would copy the value (1.2-1.3 times the straight read's
 * time for a view of fifty columns with one clock column; a run's text is
 * copied once).
 *
 * `select` is the subquery's select list, over the source; `line` is the
 * line, over the subquery's columns. A run joins its cells as the line joins
 * them: concat_ws() skips no part, since no cell is NULL.
 */
export function exportLineReadingOnce(
  format: 'csv' | 'json' | 'sql',
  columns: readonly string[],
  readOnce: readonly boolean[],
  keys: readonly { key: string; index: number }[] | null,
  options: ExportLineOptions = {}
): { select: string[]; line: string } {
  const names = columns.map((column, index) => (readOnce[index] ? `c${index}` : column));
  const parts = format === 'json'
    ? jsonLineParts(names, keys ?? [], options)
    : format === 'sql' ? sqlValuesParts(names, options) : csvLineParts(names, options);
  const select: string[] = [];
  const outer: string[] = [];
  let run: string[] = [];
  let runReadsColumn = false;
  const endRun = () => {
    if (runReadsColumn) {
      const name = escapeIdentifier(`r${select.length}`);
      select.push(`${concatSql(parts.fn, parts.separator, run)} AS ${name}`);
      outer.push(name);
    } else {
      outer.push(...run);
    }
    run = [];
    runReadsColumn = false;
  };
  parts.parts.forEach((part, at) => {
    const column = parts.columns[at];
    if (column >= 0 && readOnce[column]) {
      endRun();
      outer.push(part);
    } else {
      run.push(part);
      if (column >= 0) runReadsColumn = true;
    }
  });
  endRun();
  columns.forEach((column, index) => {
    if (readOnce[index]) select.push(`${escapeColumnReference(column)} AS ${escapeIdentifier(names[index])}`);
  });
  return { select, line: concatSql(parts.fn, parts.separator, outer) };
}

const SEMICOLON = 0x3b;
const QUOTE = 0x22;
const COMMA = 0x2c;
const SLOW_CELL_START = 0x01;
const SLOW_CELL_END = 0x02;

/**
 * A CSV line SQLite wrote (csvExportLineSql), with each token it left
 * unquoted that holds a ';' in quotes, as the per-cell encoder writes such a
 * value (no such token holds a quote to double). The line's SQL quotes a
 * comma and a quote itself; a ';' is quoted here, in one scan of a line that
 * holds one, because a class or a scan more in that SQL costs every TEXT cell
 * of every export: GLOB reads its whole class at every character.
 *
 * A token's first character tells its kind: a quote starts a quoted token,
 * which ends at the quote that is not doubled; U+0001 a slow cell, which ends
 * at U+0002 (and is encoded later, by the per-cell encoder, which quotes a ';'
 * itself); any other is unquoted and holds no comma or quote, so it ends at
 * the next comma. A line that is not so is refused.
 * The UTF-8 bytes of a line read the same way (quoteSemicolonTokenBytes): no
 * byte of a multi-byte character is an ASCII one.
 */
export function quoteSemicolonTokens(line: string): string {
  let semicolon = line.indexOf(';');
  if (semicolon === -1) return line;
  const length = line.length;
  let quoted = '';
  let copied = 0;
  // The next quote at or after a token being quoted: none may be inside it.
  let quote = -2;
  let at = 0;
  while (semicolon !== -1) {
    const first = line.charCodeAt(at);
    let stop: number;
    if (first === QUOTE) {
      stop = at + 1;
      for (;;) {
        const end = line.indexOf('"', stop);
        if (end === -1) throw malformedCsvLine('a quoted token that does not end');
        if (line.charCodeAt(end + 1) === QUOTE) {
          stop = end + 2;
          continue;
        }
        stop = end + 1;
        break;
      }
    } else if (first === SLOW_CELL_START) {
      const end = line.indexOf('\u0002', at);
      if (end === -1) throw malformedCsvLine('a slow cell that does not end');
      stop = end + 1;
    } else {
      stop = line.indexOf(',', at);
      if (stop === -1) stop = length;
      if (semicolon < stop) {
        if (quote !== -1 && quote < at) quote = line.indexOf('"', at);
        if (quote !== -1 && quote < stop) throw malformedCsvLine('a quote inside an unquoted token');
        quoted += `${line.slice(copied, at)}"${line.slice(at, stop)}"`;
        copied = stop;
      }
    }
    if (stop >= length) break;
    if (line.charCodeAt(stop) !== COMMA) throw malformedCsvLine('a token that is not followed by a comma');
    at = stop + 1;
    if (semicolon < at) semicolon = line.indexOf(';', at);
  }
  return copied === 0 ? line : quoted + line.slice(copied);
}

/** quoteSemicolonTokens for the UTF-8 bytes of a line. */
export function quoteSemicolonTokenBytes(line: Uint8Array): Uint8Array {
  let semicolon = line.indexOf(SEMICOLON);
  if (semicolon === -1) return line;
  const length = line.length;
  // [start, stop) of each token to quote.
  const tokens: number[] = [];
  let quote = -2;
  let at = 0;
  while (semicolon !== -1) {
    const first = line[at];
    let stop: number;
    if (first === QUOTE) {
      stop = at + 1;
      for (;;) {
        const end = line.indexOf(QUOTE, stop);
        if (end === -1) throw malformedCsvLine('a quoted token that does not end');
        if (line[end + 1] === QUOTE) {
          stop = end + 2;
          continue;
        }
        stop = end + 1;
        break;
      }
    } else if (first === SLOW_CELL_START) {
      const end = line.indexOf(SLOW_CELL_END, at);
      if (end === -1) throw malformedCsvLine('a slow cell that does not end');
      stop = end + 1;
    } else {
      stop = line.indexOf(COMMA, at);
      if (stop === -1) stop = length;
      if (semicolon < stop) {
        if (quote !== -1 && quote < at) quote = line.indexOf(QUOTE, at);
        if (quote !== -1 && quote < stop) throw malformedCsvLine('a quote inside an unquoted token');
        tokens.push(at, stop);
      }
    }
    if (stop >= length) break;
    if (line[stop] !== COMMA) throw malformedCsvLine('a token that is not followed by a comma');
    at = stop + 1;
    if (semicolon < at) semicolon = line.indexOf(SEMICOLON, at);
  }
  if (tokens.length === 0) return line;
  // The line goes in whole, then from the last token back each tail and token
  // moves right by the quotes still to come before it, which are written in
  // the gaps: memmoves within one array, where a subarray a piece cost the
  // native engine's interpreter an object each (0.8 us a line against 0.55).
  const quoted = new Uint8Array(length + tokens.length);
  quoted.set(line);
  let shift = tokens.length;
  let end = length;
  for (let index = tokens.length - 2; index >= 0; index -= 2) {
    const start = tokens[index];
    const stop = tokens[index + 1];
    quoted.copyWithin(stop + shift, stop, end);
    quoted[stop + shift - 1] = QUOTE;
    shift--;
    quoted.copyWithin(start + shift, start, stop);
    quoted[start + shift - 1] = QUOTE;
    shift--;
    end = start;
  }
  return quoted;
}

const malformedCsvLine = (what: string) => new Error(`SQLite wrote a CSV line with ${what}`);

/** A line with each slow cell replaced by `encode(columnIndex, packedCell)`. */
export function resolveSlowExportCells(
  line: string,
  encode: (columnIndex: number, packed: string) => string
): string {
  return line.replace(SLOW_EXPORT_CELL, (_match, index: string, packed: string) => encode(Number(index), packed));
}
