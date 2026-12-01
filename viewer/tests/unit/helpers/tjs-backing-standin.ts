/**
 * A `node:sqlite` adapter that presents the FORK's `tjs:sqlite` contract.
 *
 * The shim (`core/native/sqljs-shim.js`) takes its backing module as a
 * constructor dependency precisely so the same file can be exercised in CI,
 * where the tjs binary is not runnable, and in the sidecar, where it is. This
 * adapter is the CI half: node:sqlite drives real SQLite, and everywhere its
 * surface differs from the fork's, the adapter reshapes it to the FORK's
 * behaviour so the shim is never accidentally written against node semantics.
 *
 * Divergences encoded here (all established by probing the fork's binary):
 *
 *   | behaviour                | node:sqlite                        | tjs:sqlite (encoded)              |
 *   |--------------------------|------------------------------------|-----------------------------------|
 *   | positional params        | `all(...values)` only              | `all([values])` accepted          |
 *   | bare named params        | allowed by default                 | rejected; sigil is part of the key|
 *   | int64                    | throws unless `setReadBigInts`     | number < 2^53, BigInt at/above    |
 *   | `run()` result           | `{changes, lastInsertRowid}`       | `undefined`                       |
 *   | `finalize()`             | absent (GC-managed)                | present + idempotent              |
 *   | trivia-only `prepare()`  | throws ERR_INVALID_STATE           | dead statement, `toString() === ''`|
 *   | error identity           | `errcode` (extended), `code`       | non-enumerable primary `errno`    |
 *   | BigInt within int32      | binds INTEGER                      | refused: "Invalid bound parameter type" |
 *
 * The one divergence deliberately NOT encoded is error message text: node
 * reports `near "SELEC": syntax error` where the fork reports the nonspecific
 * `SQL logic error`. Tests assert on `errno`, which is what the fork actually
 * makes classifiable, and keep node's better message for debuggability.
 */

import { DatabaseSync, StatementSync } from 'node:sqlite';
import type { NativeValue } from '../../../core/native/sqljs-shim.js';

type ForkRow = Record<string, NativeValue>;

/** SQLite's primary result code — the fork exposes this, node exposes the extended one. */
const PRIMARY_RESULT_CODE_MASK = 0xff;

interface NodeSqliteError extends Error {
    errcode?: number;
    code?: string;
}

/** Reshape a node:sqlite error into the fork's shape: primary code on a non-enumerable `errno`. */
function asForkError(error: unknown): unknown {
    const candidate = error as NodeSqliteError;
    if (!(candidate instanceof Error) || typeof candidate.errcode !== 'number') return error;
    if (Object.prototype.hasOwnProperty.call(candidate, 'errno')) return error;
    Object.defineProperty(candidate, 'errno', {
        value: candidate.errcode & PRIMARY_RESULT_CODE_MASK,
        enumerable: false,
        writable: true,
        configurable: true
    });
    return error;
}

function rethrowAsFork(error: unknown): never {
    throw asForkError(error);
}

/** node returns every integer as BigInt once `setReadBigInts` is on; the fork only does so at 2^53. */
function toForkValue(value: unknown): unknown {
    if (typeof value === 'bigint' && Number.isSafeInteger(Number(value))) return Number(value);
    if (value instanceof Uint8Array && value.constructor !== Uint8Array) {
        // Buffer is a Uint8Array subclass; the fork hands back a plain one.
        return new Uint8Array(value);
    }
    return value;
}

function toForkRow(row: Record<string, unknown>): ForkRow {
    const out: ForkRow = {};
    for (const key of Object.keys(row)) out[key] = toForkValue(row[key]) as NativeValue;
    return out;
}

/**
 * The fork's binder rejects a BigInt between -2^31 and 2^31 - 1 (QuickJS
 * keeps those in a representation the binder does not handle) and binds
 * larger ones as INTEGER. Same range, same message, positions from 1.
 */
function refuseShortBigInts(params: unknown): void {
    const values = Array.isArray(params)
        ? params
        : params !== null && typeof params === 'object' ? Object.values(params) : [];
    values.forEach((value, index) => {
        if (typeof value === 'bigint' && BigInt.asIntN(32, value) === value) {
            throw new TypeError(`Invalid bound parameter type at position ${index + 1}`);
        }
    });
}

/** The fork's error for any use of a finalized statement. */
function finalizedError(): Error {
    return new Error('Statement has been finalized');
}

class StandInStatement {
    #statement: StatementSync | null;
    readonly #source: string;

    constructor(statement: StatementSync | null, source: string) {
        this.#statement = statement;
        this.#source = source;
    }

    /** The fork reports EXPANDED sql (parameters substituted), of the consumed statement only. */
    toString(): string {
        if (this.#statement === null) return this.#source;
        try {
            return this.#statement.expandedSQL;
        } catch (error) {
            return rethrowAsFork(error);
        }
    }

    all(params?: unknown): ForkRow[] {
        const statement = this.#require();
        refuseShortBigInts(params);
        try {
            const rows = (Array.isArray(params)
                ? statement.all(...(params as never[]))
                : params === undefined
                    ? statement.all()
                    : statement.all(params as never)) as Record<string, unknown>[];
            return rows.map(toForkRow);
        } catch (error) {
            return rethrowAsFork(error);
        }
    }

    run(params?: unknown): void {
        this.all(params);
    }

    finalize(): void {
        // node:sqlite statements are GC-managed and have no finalize; the fork's
        // is idempotent, so dropping the reference reproduces both properties.
        this.#statement = null;
    }

    #require(): StatementSync {
        if (this.#statement === null) throw finalizedError();
        return this.#statement;
    }
}

class StandInDatabase {
    #database: DatabaseSync | null = null;

    constructor(path?: string, options?: { readOnly?: boolean; create?: boolean }) {
        try {
            // `create` is the fork's opt-in for create-on-open (any options
            // object disables it there); node creates by default, so the flag
            // needs no translation beyond being accepted.
            // defensive: false, as the fork opens: node:sqlite turns SQLite's
            // defensive mode on by default from Node 24.20 (SQLITE_DBCONFIG_DEFENSIVE),
            // which ignores PRAGMA schema_version = N, while the fork's
            // tjs:sqlite stores it (probed on the pinned runtime, SQLite 3.54.1).
            this.#database = new DatabaseSync(path ?? ':memory:', {
                readOnly: options?.readOnly === true,
                defensive: false
            });
        } catch (error) {
            rethrowAsFork(error);
        }
    }

    exec(sql: string): void {
        try {
            this.#require().exec(sql);
        } catch (error) {
            rethrowAsFork(error);
        }
    }

    prepare(sql: string): StandInStatement {
        const database = this.#require();
        try {
            const statement = database.prepare(sql);
            statement.setReadBigInts(true);
            statement.setAllowBareNamedParameters(false);
            return new StandInStatement(statement, statement.sourceSQL);
        } catch (error) {
            // The fork answers trivia-only SQL with an already-finalized
            // statement whose text is empty (sqlite3_prepare_v2 yielding NULL).
            // node answers it one of two ways, depending on the release: a
            // statement every access to which raises ERR_INVALID_STATE (the
            // configuration calls above included; 24.12.0), or a refusal at
            // prepare (ERR_INVALID_ARG_VALUE, "no statements"; 24.22.3). Any
            // other invalid argument is still an error.
            const { code, message } = error as NodeSqliteError;
            if (code === 'ERR_INVALID_STATE'
                || (code === 'ERR_INVALID_ARG_VALUE' && message === 'The SQL query contains no statements.')) {
                return new StandInStatement(null, '');
            }
            return rethrowAsFork(error);
        }
    }

    get inTransaction(): boolean {
        return this.#require().isTransaction;
    }

    /** The fork's statement-scoped snapshot; node has no authorizer to scope. */
    vacuumInto(path: string): void {
        if (typeof path !== 'string' || path.length === 0 || path.includes('\0')) {
            throw new TypeError('A VACUUM INTO destination must be a non-empty path without NUL characters');
        }
        try {
            this.#require().prepare('VACUUM main INTO ?').run(path);
        } catch (error) {
            rethrowAsFork(error);
        }
    }

    close(): void {
        // The fork tolerates a double close; node throws.
        if (this.#database === null) return;
        const database = this.#database;
        this.#database = null;
        database.close();
    }

    #require(): DatabaseSync {
        if (this.#database === null) throw new Error('Invalid DB');
        return this.#database;
    }
}

/** `deps.sqlite` for the shim, backed by node:sqlite but shaped like `tjs:sqlite`. */
export const standInSqliteModule = { Database: StandInDatabase };
