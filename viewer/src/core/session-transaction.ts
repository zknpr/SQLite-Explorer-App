/**
 * How the desktop host opens its native session transaction for a change
 * (desktop-host.js beginSessionForChange, and a change frame's own BEGIN in
 * core/native/native-host.js dispatchFrame). The console's bracket and the
 * host's transaction probe keep the bare `BEGIN`.
 *
 * IMMEDIATE takes the write lock at the BEGIN, with no lock wait (native-host.js
 * beginChangeSession: 0.4.1's deferred BEGIN never waited, and the calls queued
 * behind a BEGIN that waits wait with it), so what a change reads before its first
 * write and the write itself are one write transaction. A deferred BEGIN held a
 * read snapshot there instead, and the key-order scan a write by key on a
 * WITHOUT ROWID table runs first (worker.js primaryKeyInOrder: 0.35 s at a
 * million rows) left time for another program to commit, after which the write
 * could not take the lock: SQLITE_BUSY_SNAPSHOT in WAL mode, SQLITE_BUSY with
 * no busy-handler retry under a rollback journal. Refused for its lock (one another
 * program holds, PRAGMA query_only), the sidecar begins DEFERRED in the same
 * frame (native-host.js answerChangeSessionBegin for the page's, which the page
 * sends once, and beginChangeSession for the frame's own), so the change meets
 * that refusal with the words it always had; the page's BEGIN refused for
 * anything else (the host's or the worker's own refusal) fails the change as
 * 0.4.1's BEGIN did, and the frame's, which meets only SQLite's own refusals,
 * begins DEFERRED on any but a transaction already open. The page's BEGIN in an
 * open transaction runs as 0.4.1's `BEGIN`, whose nesting refusal the page
 * adopts. worker.js keeps its key-order verdict across both, as across the bare
 * BEGIN (keepsKeyOrder).
 */
export const CHANGE_SESSION_BEGIN = 'BEGIN IMMEDIATE';
export const CHANGE_SESSION_BEGIN_DEFERRED = 'BEGIN DEFERRED';

/** Whether `sql` is one of the two statements above, exactly as the host sends it. */
export function isChangeSessionBegin(sql: unknown): boolean {
    return sql === CHANGE_SESSION_BEGIN || sql === CHANGE_SESSION_BEGIN_DEFERRED;
}
