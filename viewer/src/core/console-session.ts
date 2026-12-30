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

/** A pragma that writes to the file, inside a transaction as outside one: a header value set, statistics, free pages. */
const SESSION_PRAGMA = /^PRAGMA\s*(?:[^\s.=(;]+\s*\.\s*)?(?:(?:user_version|application_id|schema_version)\s*[=(]|(?:optimize|incremental_vacuum)\b)/i;

/** `text`: one statement that is no read (read-statement.ts), from its first word and without comments. */
export function belongsInSession(text: string): boolean {
    const word = /^[A-Za-z]+/.exec(text)?.[0].toUpperCase() ?? '';
    // SQLite takes a pragma's names quoted as well.
    return SESSION_WORDS.has(word) || (word === 'PRAGMA' && SESSION_PRAGMA.test(text.replace(/["'`[\]]/g, '')));
}
