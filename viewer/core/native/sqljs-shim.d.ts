/**
 * Types for sqljs-shim.js — the sql.js-shaped `Database` the desktop native
 * sidecar runs the existing worker method layer against.
 *
 * The shapes below describe the FORK's `tjs:sqlite` API (probe-verified), not
 * stock txiki.js and not node:sqlite: `Statement` has no cursor, `run()`
 * returns nothing, and the read-only option key is `readOnly`.
 */

/** A value as the fork's binding hands it back: int64 beyond 2^53 arrives as bigint. */
export type NativeValue = null | number | bigint | string | Uint8Array;

/** Parameters accepted by the backing binding. Always wrap positional params in an array. */
export type NativeBindParams = readonly NativeValue[] | Record<string, NativeValue>;

/** The fork's `Statement`: materialising only — `{finalize, toString, all, run}`. */
export interface NativeStatement {
    all(params?: NativeBindParams): Record<string, NativeValue>[];
    run(params?: NativeBindParams): void;
    finalize(): void;
    toString(): string;
}

/** The fork's sync `Database`. Optional members are absent on some backings. */
export interface NativeDatabase {
    exec(sql: string): void;
    prepare(sql: string): NativeStatement;
    close(): void;
    readonly inTransaction?: boolean;
    interrupt?(): void;
    setQueryDeadline?(ms: number): void;
    clearQueryDeadline?(): void;
    loadExtension?(path: string, entryPoint: string): void;
}

/**
 * `readOnly` and `create` are mutually exclusive on the fork (together they
 * raise SQLITE_MISUSE), and passing any options object at all disables the
 * implicit create-on-open a bare `new Database(path)` performs.
 */
export interface NativeDatabaseConstructor {
    new(path?: string, options?: { readOnly?: boolean } | { create?: boolean }): NativeDatabase;
}

/**
 * Filesystem hooks used only by `export()` / `exportAsync()`.
 *
 * Each may be synchronous or promise-returning; `export()` requires the
 * synchronous flavour, `exportAsync()` accepts either.
 */
export interface ShimFileSystem {
    /**
     * Create a fresh directory and return its path.
     *
     * CONTRACT: the directory MUST be newly created, uniquely named, and
     * owner-only (mode 0700). `export()` writes a complete copy of the database
     * into it, so a shared or predictable directory would expose the user's data
     * to any other local process — and a pre-existing path would let a planted
     * symlink redirect the copy. `fs.mkdtempSync` and `tjs.makeTempDir` both
     * satisfy this; do not substitute a fixed path.
     */
    makeTempDir(): string | Promise<string>;
    readFile(path: string): Uint8Array | Promise<Uint8Array>;
    /** Remove a path recursively. */
    remove(path: string): void | Promise<void>;
}

export interface ShimDeps {
    sqlite: { Database: NativeDatabaseConstructor };
    fs?: ShimFileSystem;
    /**
     * Called when a best-effort cleanup fails (dropping a column-probe view,
     * removing an export temp directory). These never become the caller's error
     * — the hook exists so the sidecar can log them instead of losing them.
     * Throwing from the hook is swallowed.
     */
    onCleanupFailure?(error: unknown, context: string): void;
}

/**
 * `{ path, readOnly }` opens a file, `{}` opens an in-memory database.
 * `content` exists for sql.js signature parity and is always rejected — the
 * fork cannot deserialize bytes.
 */
export interface ShimConfig {
    path?: string;
    readOnly?: boolean;
    /**
     * `false`: open the writable file at `path` without creating it (the native
     * host's open of the file the shell admitted). Otherwise a writable open
     * creates a missing file, as sql.js does.
     */
    create?: boolean;
    content?: Uint8Array;
    /**
     * Busy timeout in milliseconds: the longest a statement waits on another
     * connection's lock (PRAGMA busy_timeout). Default 0, as in SQLite; a
     * request spends it once, see `restoreLockWait`.
     */
    lockWaitMs?: number;
}

/** sql.js's `get()`/`exec()` value options. */
export interface ShimValueConfig {
    useBigInt?: boolean;
}

/** One statement's result set, in sql.js's `exec()` shape. */
export interface ShimExecResult {
    columns: string[];
    values: NativeValue[][];
}

/** The sql.js `Statement` surface the worker method layer uses. */
export interface ShimStatement {
    bind(values?: NativeBindParams | null): boolean;
    step(): boolean;
    /**
     * The current row, or `[]` until `step()` has produced one. Reading the
     * current row executes nothing; passing `params` is sql.js's bind-and-step
     * overload, which does execute the statement.
     */
    get(params?: NativeBindParams | null, config?: ShimValueConfig): NativeValue[];
    /**
     * Column names, resolved without executing the statement wherever possible
     * (TEMP VIEW probe over the statement's parameter-free expansion). Returns
     * `[]` for statements that can be neither viewed nor safely run — notably
     * DML with a RETURNING clause, which sql.js would name.
     */
    getColumnNames(): string[];
    run(values?: NativeBindParams | null): boolean;
    reset(): boolean;
    /** The statement's own source text, matching sql.js's `sqlite3_sql` contract. */
    getSQL(): string;
    free(): boolean;
}

/** sql.js's `StatementIterator`. */
export interface ShimStatementIterator extends Iterable<ShimStatement> {
    next(): { value: ShimStatement; done: false } | { done: true; value?: undefined };
    /** Un-executed remainder of the original SQL, including trailing trivia. */
    getRemainingSQL(): string;
}

export interface ShimDatabase {
    exec(sql: string, params?: NativeBindParams | null, config?: ShimValueConfig): ShimExecResult[];
    /** Without `params` this executes EVERY statement in `sql`, discarding rows. */
    run(sql: string, params?: NativeBindParams | null): ShimDatabase;
    /** Compiles only the FIRST statement in `sql`. */
    prepare(sql: string, params?: NativeBindParams | null): ShimStatement;
    iterateStatements(sql: string): ShimStatementIterator;
    getRowsModified(): number;
    /** Requires a synchronous `deps.fs`; throws otherwise (see `exportAsync`). */
    export(): Uint8Array;
    exportAsync(): Promise<Uint8Array>;
    /**
     * `VACUUM INTO target` directly — no read-back, no image in memory, no
     * `deps.fs` needed. Do NOT rely on VACUUM INTO to refuse a planted target:
     * SQLite refuses only a NON-EMPTY existing file; a zero-byte file is
     * written into and a symlink is followed. The caller's own 0700 temp
     * directory is the boundary that makes planting impossible. Desktop sidecar
     * only: reachable solely from the shell-originated export handler in
     * native-host.js, never as a worker method.
     */
    exportToPath(target: string): Promise<void>;
    /**
     * `exportToPath` into the file `name` the runtime makes in `folder` through
     * its own descriptor on it, opened with no link followed and checked against
     * `identity` (the runtime's `vacuumIntoFolder`). Resolves the size written.
     * Present only where the runtime has `vacuumIntoFolder`.
     */
    exportIntoFolder?(folder: string, identity: { dev: string; ino: string }, name: string): Promise<number>;
    /** Recorded for the sidecar; the fork has no per-row callback. */
    progress_handler(interval: number | null, callback?: (() => boolean) | null): undefined;
    readonly progressHandler: { interval: number; callback: () => boolean } | null;
    setQueryDeadline(ms: number): void;
    clearQueryDeadline(): void;
    interrupt(): void;
    readonly inTransaction: boolean;
    /** Calls that failed as they do where the database's file no longer answers. */
    readonly fileFailures: number;
    /** True for a connection opened read-only or escalated by enforceReadOnly(). */
    readonly isReadOnly: boolean;
    /**
     * Moves on a ROLLBACK, a schema_version or writable_schema write, or a
     * statement that failed while it ran: whenever the schema may have moved
     * behind its cookie. worker.js drops its kept schema facts when it moves.
     */
    readonly schemaGeneration: number;
    /**
     * Escalate an open writable session to read-only. Not part of the sql.js
     * surface — callers duck-type it, because sql.js has no read-only state of
     * its own and arms `PRAGMA query_only` directly. Here the flag also decides
     * whether the column probe may lift `query_only` for its own TEMP VIEW, so
     * arming the pragma without this leaves the shim reporting no columns at
     * all. Idempotent; throws (and poisons the connection) if enforcement
     * cannot be armed.
     */
    enforceReadOnly(): boolean;
    /**
     * Run `read` with `PRAGMA query_only` held (the worker's read boundary).
     * Not part of the sql.js surface; the worker duck-types it. The shim arms
     * the flag itself so its column probe can lift it for its own TEMP VIEW.
     * A read-only session, a nested call, or a flag armed elsewhere is left
     * as it is.
     */
    readRefusingWrites<T>(read: () => T): T;
    /**
     * Give the next statement the full `lockWaitMs` again. Not part of the
     * sql.js surface: after a lock refusal the connection stops waiting until
     * this is called, which the sidecar does as each request arrives.
     */
    restoreLockWait(): void;
    /**
     * A read of the worker's own text on the runtime's thread pool, between
     * requests: no lock wait while it runs, stopped by `signal`, and an
     * interrupt that left the transaction as it was is not a failed run. Not
     * part of the sql.js surface.
     */
    backgroundReadAsync(sql: string, signal?: AbortSignal): Promise<Record<string, unknown>[]>;
    /** fn with no lock wait; a read that fails with the transaction as it found it is not a failed run. */
    runQuietly<T>(fn: () => T): T;
    /** main's schema_version, as text, through one statement kept for it. */
    schemaVersion(): string;
    /** main's data_version, as text, through one statement kept for it. */
    dataVersion(): string;
    /** The main database's journal mode, read with no lock. */
    journalModeUnlocked(): string;
    /**
     * The one result column of `sql`'s first statement, row by row, with no
     * column probe. Not part of the sql.js surface: for a statement whose
     * single column the caller wrote (the console's JSON lines).
     */
    readFirstColumn(sql: string, params?: NativeBindParams | null): NativeValue[];
    /** readFirstColumn on the runtime's thread pool, interrupted by `signal` (a console Stop). */
    readFirstColumnAsync(sql: string, params?: NativeBindParams | null, signal?: AbortSignal): Promise<NativeValue[]>;
    /** EXPLAIN `sql`'s first statement, as rows of [addr, opcode, p1, p2, p3, p4, p5], without the column probe. */
    explainProgram(sql: string): NativeValue[][];
    close(): void;
    /** Not part of the sql.js surface; for the sidecar entry only. */
    readonly backingDatabase: NativeDatabase;
}

export function createShimDatabase(config?: ShimConfig, deps?: ShimDeps): ShimDatabase;

/**
 * Error `code` stamped on the ATTACH/DETACH refusal (see `createShimDatabase`).
 * ATTACH/DETACH is rejected engine-level, at the compile chokepoint, because it
 * can reach a database file outside the session's bound path — defeating the
 * desktop path sandbox. The refusal carries no `errno` (it is a shim policy,
 * not a SQLite result code).
 */
export const NATIVE_SQL_ATTACH_BLOCKED: 'ERR_NATIVE_SQL_ATTACH_BLOCKED';

/**
 * Error `code` stamped on the `VACUUM ... INTO` refusal (see `createShimDatabase`).
 * VACUUM INTO writes a full copy of the bound database to an arbitrary path,
 * the last SQL→filesystem write vector after ATTACH; it is rejected at the same
 * compile chokepoint. In-place `VACUUM` is unaffected. No `errno` (shim policy).
 */
export const NATIVE_SQL_VACUUM_INTO_BLOCKED: 'ERR_NATIVE_SQL_VACUUM_INTO_BLOCKED';
export const NATIVE_SQL_PRAGMA_BLOCKED: 'ERR_NATIVE_SQL_PRAGMA_BLOCKED';

/** Copies a SQLite error's non-enumerable `errno` onto a replacement error. */
export function copyErrno<T extends Error>(target: T, source: unknown): T;

/**
 * Characters of `source` consumed when the binding compiled `compiled`
 * (the statement's own SQL text). Returns -1 when the two cannot be aligned.
 */
export function consumedSourceLength(source: string, compiled: string): number;
