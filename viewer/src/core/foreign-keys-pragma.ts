/**
 * What a console statement asks PRAGMA foreign_keys to be. Inside a transaction
 * SQLite ignores the change without a word, so the console compares this with
 * the value the pragma has afterwards (worker.js runConsole).
 *
 * SQLite takes the pragma's names and its value quoted as well; a quoted value is read as it stands.
 */
const SETS_FOREIGN_KEYS =
    /^PRAGMA\s*(?:[^\s.=(;]+\s*\.\s*)?["'`[]?foreign_keys["'`\]]?\s*[=(]\s*(?:"([^"]*)"|'([^']*)'|\[([^\]]*)\]|`([^`]*)`|\+?\s*([^\s);]*))/i;

/**
 * `text`: one statement, from its first word and without comments. Null when it does
 * not set foreign_keys; else its value as SQLite reads a flag's (sqlite3GetBoolean):
 * a number is on from 1 to 2^31-1, a word when it is on, yes or true.
 */
export function foreignKeysAsked(text: string): boolean | null {
    const value = SETS_FOREIGN_KEYS.exec(text)?.slice(1).find(each => each !== undefined);
    if (value === undefined) return null;
    if (!/^[0-9]/.test(value)) return /^(?:on|yes|true)$/i.test(value);
    const number = Number.parseInt(value);
    return number > 0 && number <= 0x7fffffff;
}
