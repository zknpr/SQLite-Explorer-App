import { escapeIdentifier } from './sql-utils';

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
 * Where the worker takes the lines as UTF-8 bytes (`rawText`), TEXT with no
 * NUL and no C0 control character or DEL (CSV; JSON admits DEL) is also
 * SQLite's to write, as its own bytes: quoted where it holds a comma or a
 * quote, and in CSV only when it starts with a printable ASCII character
 * other than the space and the formula characters, which JavaScript's
 * formula guard stops at. Those bytes are the text JavaScript would write
 * only if they are valid UTF-8, which SQLite cannot tell (its decoder takes
 * overlong forms, surrogates and stray bytes): each such token is marked
 * with U+0003 (never part of a token), SQLite removes the marks after
 * writing the line, the worker tells a marked line by its length and
 * validates it with a fatal decoder, and it reads the export again without
 * raw tokens when one is not valid.
 */

/** Slow-cell marker: U+0001, the column index, ';', the packed cell, U+0002. */
export const SLOW_EXPORT_CELL = /\u0001(\d+);([^\u0002]*)\u0002/g;
export const SLOW_EXPORT_CELL_START = '\u0001';
export interface ExportLineOptions {
  /** TEXT beyond printable ASCII as its own bytes, marked (see above). */
  rawText?: boolean;
}

/** No NUL and none of `controls` (a GLOB class body). */
function noControls(x: string, controls: string): string {
  return `instr(CAST(${x} AS BLOB), X'00') = 0 AND ${x} NOT GLOB concat('*[', ${controls}, ']*')`;
}
const C0_AND_DEL = "char(1), '-', char(31), char(127)";
const C0 = "char(1), '-', char(31)";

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
  return `concat(char(1), '${index};', ${packed}, char(2))`;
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
  const x = escapeIdentifier(column);
  const quoted = `replace(${x}, '"', '""')`;
  return (
    `CASE typeof(${x}) ` +
    "WHEN 'null' THEN '' " +
    `WHEN 'integer' THEN CAST(${x} AS TEXT) ` +
    `WHEN 'real' THEN ${realTokenSql(x, index)} ` +
    "WHEN 'blob' THEN '[BLOB]' " +
    `WHEN 'text' THEN CASE ` +
    // The common case: no comma or quote, and no space or formula character first.
    `WHEN ${printableAscii(x, '*[^ !#-+--~]*')} AND ${x} NOT GLOB '[-=+@ ]*' THEN ${x} ` +
    `WHEN ${printableAscii(x)} THEN CASE ` +
    `WHEN substr(ltrim(${x}, ' '), 1, 1) IN ('=', '+', '-', '@') THEN concat('"''', ${quoted}, '"') ` +
    `WHEN instr(${x}, ',') > 0 OR instr(${x}, '"') > 0 THEN concat('"', ${quoted}, '"') ` +
    `ELSE ${x} END ` +
    (options.rawText
      // A printable ASCII character first that is not a space or a formula character.
      ? `WHEN ${noControls(x, C0_AND_DEL)} AND ${x} GLOB '[!-*,.-<>?A-~]*' THEN concat(char(3), CASE ` +
        `WHEN instr(${x}, ',') > 0 OR instr(${x}, '"') > 0 THEN concat('"', ${quoted}, '"') ` +
        `ELSE ${x} END) `
      : '') +
    `ELSE ${slowCellSql(index, x, 'text')} END ` +
    `ELSE ${slowCellSql(index, x, '?')} END`
  );
}

function jsonCellSql(column: string, index: number, options: ExportLineOptions): string {
  const x = escapeIdentifier(column);
  return (
    `CASE typeof(${x}) ` +
    "WHEN 'null' THEN 'null' " +
    `WHEN 'integer' THEN CAST(${x} AS TEXT) ` +
    `WHEN 'real' THEN ${realTokenSql(x, index)} ` +
    `WHEN 'blob' THEN ${slowCellSql(index, x, 'blob')} ` +
    `WHEN 'text' THEN CASE ` +
    // No quote and no backslash: nothing to escape.
    `WHEN ${printableAscii(x, '*[^] !#-[^-~]*')} THEN concat('"', ${x}, '"') ` +
    `WHEN ${printableAscii(x)} THEN concat('"', replace(replace(${x}, '\\', '\\\\'), '"', '\\"'), '"') ` +
    (options.rawText
      ? `WHEN ${noControls(x, C0)} THEN concat(char(3), '"', replace(replace(${x}, '\\', '\\\\'), '"', '\\"'), '"') `
      : '') +
    `ELSE ${slowCellSql(index, x, 'text')} END ` +
    `ELSE ${slowCellSql(index, x, '?')} END`
  );
}

/** An SQL literal as encodeSqlExportCell writes one (sql-utils.ts cellValueToSql). */
function sqlCellSql(column: string, index: number, options: ExportLineOptions): string {
  const x = escapeIdentifier(column);
  const quoted = `replace(${x}, '''', '''''')`;
  return (
    `CASE typeof(${x}) ` +
    "WHEN 'null' THEN 'NULL' " +
    `WHEN 'integer' THEN CAST(${x} AS TEXT) ` +
    `WHEN 'real' THEN ${realTokenSql(x, index, true)} ` +
    // cellValueToSql writes a BLOB's hex in lower case.
    `WHEN 'blob' THEN concat('X''', lower(hex(${x})), '''') ` +
    `WHEN 'text' THEN CASE ` +
    // ASCII with no NUL, which cellValueToSql writes as a chain, and none of the
    // markers U+0001-U+0003; every other character goes in the quotes as it is.
    `WHEN length(${x}) = octet_length(${x}) AND ${x} NOT GLOB concat('*[^', char(4), '-', char(127), ']*') ` +
    `THEN concat('''', ${quoted}, '''') ` +
    (options.rawText
      ? `WHEN instr(CAST(${x} AS BLOB), X'00') = 0 AND ${x} NOT GLOB concat('*[', char(1), '-', char(3), ']*') ` +
        `THEN concat(char(3), '''', ${quoted}, '''') `
      : '') +
    `ELSE ${slowCellSql(index, x, 'text')} END ` +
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

/** One CSV record per row: the cells joined by commas. */
export function csvExportLineSql(columns: readonly string[], options: ExportLineOptions = {}): string {
  return concatSql('concat_ws', "','", columns.map((column, index) => csvCellSql(column, index, options)));
}

/** One INSERT's VALUES list per row: the literals joined by ', '. */
export function sqlExportValuesSql(columns: readonly string[], options: ExportLineOptions = {}): string {
  return concatSql('concat_ws', "', '", columns.map((column, index) => sqlCellSql(column, index, options)));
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

/** The JSON text of one row object, indented as the export writes it, and its fixed text. */
export function jsonExportLineSql(
  columns: readonly string[],
  keys: readonly { key: string; index: number }[],
  options: ExportLineOptions = {}
): { sql: string; fixedText: string } {
  if (keys.length === 0) return { sql: "'  {}'", fixedText: '  {}' };
  const parts = ["'  {'"];
  let fixedText = '  {';
  keys.forEach(({ key, index }, keyIndex) => {
    const prefix = `${keyIndex > 0 ? ',' : ''}\n    ${JSON.stringify(key)}: `;
    fixedText += prefix;
    parts.push(sqlStringLiteral(prefix), jsonCellSql(columns[index], index, options));
  });
  parts.push("'\n  }'");
  fixedText += '\n  }';
  return { sql: concatSql('concat', null, parts), fixedText };
}

/** A line with each slow cell replaced by `encode(columnIndex, packedCell)`. */
export function resolveSlowExportCells(
  line: string,
  encode: (columnIndex: number, packed: string) => string
): string {
  return line.replace(SLOW_EXPORT_CELL, (_match, index: string, packed: string) => encode(Number(index), packed));
}
