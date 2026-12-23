/** Types for console-json-rows.js: the SQL console's rows as SQLite's JSON lines. */

/** The statement that reads `body` as at most `limit` JSON lines of `columnCount` cells. */
export function consoleJsonRowSql(body: string, columnCount: number, limit: number, options?: { bytes?: boolean }): string;

/**
 * The lines with their marked cells written as the codec writes them, or null
 * when they must be read the usual way; `decodeTexts` gives the strings the
 * binding makes of the TEXT marks' bytes.
 */
export function resolveConsoleJsonRows(
  lines: readonly unknown[],
  decodeTexts?: (bytes: Uint8Array[]) => unknown[] | null
): Array<string | Uint8Array> | null;

/** The database readConsoleJsonLines reads through: the shim's one-column reads. */
type ConsoleLinesDatabase = {
    readFirstColumn(sql: string, params?: readonly unknown[] | null): unknown[];
    readFirstColumnAsync?(sql: string, params?: readonly unknown[] | null, signal?: AbortSignal): Promise<unknown[]>;
};

/** A console read's rows as SQLite's JSON lines, or null when they must be read the usual way. */
export function readConsoleJsonLines(
    db: ConsoleLinesDatabase,
    body: string,
    columnCount: number,
    maxRows: number,
    params: readonly unknown[],
    signal?: AbortSignal,
    rowFunction?: false
): Promise<{ rows: ConsoleJsonRows; truncated: boolean } | null>;
/** With the runtime's row function: CONSOLE_LINES_NOT_UTF8 for a database it refuses. */
export function readConsoleJsonLines(
    db: ConsoleLinesDatabase,
    body: string,
    columnCount: number,
    maxRows: number,
    params: readonly unknown[],
    signal: AbortSignal | undefined,
    rowFunction: true
): Promise<{ rows: ConsoleJsonRows; truncated: boolean } | typeof CONSOLE_LINES_NOT_UTF8 | null>;

/** readConsoleJsonLines's answer, with rowFunction, for a database the runtime refuses (not UTF-8). */
export const CONSOLE_LINES_NOT_UTF8: unique symbol;

/** consoleJsonRowSql's statement with each line written by the native runtime's sqlite_explorer_console_row. */
export function consoleRowFunctionSql(body: string, columnCount: number, limit: number): string;

/** A result set's rows as their JSON lines; JSON.stringify gives the rows themselves. */
export class ConsoleJsonRows {
    constructor(lines: Array<string | Uint8Array>);
    readonly lines: Array<string | Uint8Array>;
    readonly length: number;
    slice(start?: number, end?: number): ConsoleJsonRows;
    toJSON(): unknown[][];
}

/** The parts whose UTF-8 is JSON.stringify(encodeFrameValue(answer)), each ConsoleJsonRows written as its lines. */
export function encodeConsoleAnswerParts(answer: unknown): Array<string | Uint8Array>;
