/**
 * The console history's limits and its check on the way in. A module of its own
 * because the page reads the saved history as it starts, while console.js, and
 * CodeMirror with it, is evaluated at the first open of the console.
 */
export const HISTORY_CAP = 50;
export const HISTORY_ENTRY_MAX = 4096;

/**
 * Filters a persisted history list down to what the console can actually use:
 * strings, no longer than an entry the console would itself have recorded, and
 * no more of them than it would itself have kept.
 *
 * This is a trust boundary, not tidiness. The list arrives from settings.json,
 * which a user (or anything else on the machine) can edit by hand: a single
 * `null` in there used to reach `entry.length` inside the dropdown builder and
 * throw during construction, which left `createConsole` half-finished and the
 * console unopenable for the rest of the session.
 *
 * Returns the SAME `list` reference when every entry already passes and the
 * length is within cap, mirroring pushHistory's convention (console.js) so callers
 * can keep reference-comparing to detect "nothing changed".
 */
export function sanitizeHistory(list) {
    if (!Array.isArray(list)) return [];
    const usable = list.filter(entry => typeof entry === 'string' && entry.length <= HISTORY_ENTRY_MAX);
    if (usable.length === list.length && list.length <= HISTORY_CAP) return list;
    return usable.slice(0, HISTORY_CAP);
}
