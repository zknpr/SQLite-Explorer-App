/**
 * Which statements of a console script belong in the native engine's session
 * transaction, where every change waits for Save. A run starts in it. Once a
 * statement of the run has ended it (its COMMIT, END or ROLLBACK), the rest of
 * the script is in autocommit, and the worker opens the session again before
 * the next of these (worker.js runConsole).
 *
 * A list of what goes in, never of what stays out: any other statement runs in
 * autocommit, as written. SQLite refuses or ignores VACUUM, ATTACH, DETACH and
 * most pragmas inside a transaction, a BEGIN or SAVEPOINT there is the user's
 * own transaction, and a read needs none.
 */
const SESSION_WORDS = new Set(['INSERT', 'REPLACE', 'UPDATE', 'DELETE', 'WITH', 'CREATE', 'DROP', 'ALTER', 'REINDEX', 'ANALYZE']);

const firstWord = (text: string) => /^[A-Za-z]+/.exec(text)?.[0].toUpperCase() ?? '';

/** What a pragma statement does, from its name on; SQLite takes the names quoted as well. */
const pragma = (text: string) => (firstWord(text) !== 'PRAGMA' ? ''
    : text.replace(/["'`[\]]/g, '').replace(/^PRAGMA\s*(?:[^\s.=(;]+\s*\.\s*)?/i, ''));

/** A pragma that writes pages: statistics, free pages. */
const PAGES_PRAGMA = /^(?:optimize|incremental_vacuum)\b/i;
/** One that sets a value in the file's header. */
const HEADER_PRAGMA = /^(user_version|application_id|schema_version|auto_vacuum|default_cache_size)\s*[=(]/i;

/** `text`: one statement that is no read (read-statement.ts), from its first word and without comments. */
export function belongsInSession(text: string): boolean {
    return SESSION_WORDS.has(firstWord(text)) || PAGES_PRAGMA.test(pragma(text)) || HEADER_PRAGMA.test(pragma(text));
}

/** Whether a statement, given as belongsInSession takes it, writes pages that no change counter sees (worker.js trackConsoleTransaction). */
export function writesUncounted(text: string): boolean {
    return ['ANALYZE', 'REINDEX'].includes(firstWord(text)) || PAGES_PRAGMA.test(pragma(text));
}

/**
 * The pragma whose value, read before and after a statement given as
 * belongsInSession takes it, tells that it changed the file's header where the
 * change counters do not: its own for auto_vacuum and default_cache_size, the
 * page count for the others, whose values the counters see, but not the first
 * page that setting one gives an empty file. Null for any other statement.
 */
export function headerMeasure(text: string): string | null {
    const name = HEADER_PRAGMA.exec(pragma(text))?.[1].toLowerCase();
    if (name === undefined) return null;
    return ['auto_vacuum', 'default_cache_size'].includes(name) ? name : 'page_count';
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Ends a transaction that holds nothing unsaved, so that it keeps no lock with
 * nothing for the user to save. By COMMIT, which keeps what was done in TEMP;
 * a program that reads the file can refuse that, and then the transaction is
 * rolled back, TEMP with it, and the refusal thrown. By ROLLBACK alone where
 * nothing in it is to stay. `run` runs one statement, `isOpen` says whether a
 * transaction is open. Where the ROLLBACK fails too, the error says so.
 */
export function endUnusedTransaction(run: (sql: string) => void, isOpen: () => boolean, by: 'COMMIT' | 'ROLLBACK' = 'COMMIT'): void {
    let refusal: unknown = null;
    if (by === 'COMMIT') {
        try {
            run('COMMIT');
            return;
        } catch (error) {
            refusal = error;
        }
    }
    try {
        if (isOpen()) run('ROLLBACK');
    } catch (error) {
        if (isOpen()) {
            throw new Error((refusal === null ? '' : `${messageOf(refusal)}. `)
                + `The transaction could not be rolled back (${messageOf(error)}): save to unlock the file for other programs`, { cause: refusal ?? error });
        }
    }
    if (refusal !== null) throw refusal;
}
