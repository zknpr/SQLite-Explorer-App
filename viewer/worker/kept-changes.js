/**
 * What puts the unsaved changes back when SQLite takes the session transaction
 * back (native engine only: the WebAssembly engine keeps no session).
 *
 * SQLite ends the whole transaction when a statement in it meets a failed read
 * or write, a full disk or no memory, and the undo history, which stands in
 * TEMP, goes with it. So each change's history entry is copied into a second,
 * in-memory database beside the connection (src/runtime/query-plan.c, the
 * sqlite_explorer_keep_* functions; engine-history.js keepEntry) once its
 * answer is sent, and the operations are listed here in their order.
 * restore() begins a transaction, writes the entries back and runs the list
 * through the worker's own undo and redo, which write only where the recorded
 * value still stands.
 *
 * What is on the list is a state the transaction had. The first thing that
 * cannot be replayed (a console statement that is no read, a schema or view
 * change, a pragma the file stores, an entry that was not copied) is the
 * barrier: nothing after it is listed. The copy goes with a COMMIT that
 * succeeded and with the user's own discard, and with nothing else; a restore
 * keeps it, since the next loss needs it again. It never leaves this process's
 * memory.
 */

/** Operations listed at most; past it a change is "too large to keep". */
export const MAX_KEPT_OPERATIONS = 100_000;

/** The charged bytes of history the copy gives back at most when an undone transaction is ended (worker.js endUndoneTransaction). */
export const MAX_KEPT_HISTORY_BYTES = 64 * 1024 * 1024;

/**
 * @param {object} env
 *   history: engine-history.js's keepEntry, restoreKept, heldEntries, dropEntries;
 *   callKept(name, token): one of the copy's functions that take the token alone, which touches no database file;
 *   inTransaction(): whether one is open, null where the connection cannot say;
 *   failures(): how many statements have failed on the connection and left none open;
 *   begin(), rollBack(): the restore's own transaction (rollBack never returns with one open);
 *   replay(id, phase): the worker's undo ('undo') or redo ('redo') of an entry;
 *   refusalOf(error, whether the transaction is open, or null): conflict | unreadable | full | failed; messageOf(error); warn(text).
 */
export function createKeptChanges(env) {
  /** What the copy's functions answer to: a console statement that names them holds no such value. */
  const token = crypto.getRandomValues(new Uint8Array(32));
  let available = false;
  /** Made new at each open; an entry copied under another is another connection's and is never replayed. */
  let mark = 0;
  /** The entries the copy holds: id -> { mark, bytes, editedRows }. */
  const copies = new Map();
  /** The copy is to be emptied, and the entry to copy next, once the frame's answer is out. */
  let clearDue = false;
  let copyDue = null;
  /** What the frame being served did, until it is known to stand (frameEnded). */
  let noted = [];
  /**
   * The open transaction, or the last one SQLite took back (lost).
   * operations: [entry id, 'done' | 'undone' | 'redone'] in their order, up to the barrier;
   * count: every operation, those past the barrier too; own: those of them the message that lost it had made itself; first: each entry's first operation,
   * which says what it was before; dropped: entries the page let go of since.
   */
  const noChanges = () => ({ operations: [], count: 0, own: 0, barrier: null, first: new Map(), dropped: new Set(), lost: false });
  let changes = noChanges();
  /** The operations of a lost transaction that cannot be put back any more. */
  let givenUp = 0;
  let failuresSeen = 0;
  /** The last restore's answer, while nothing was done since: one that got lost on its way is asked for again. */
  let told = null;
  /**
   * What the last answers said is gone for good, while nothing was done since: the next answer says it again as
   * `before`, for a page that never got one of them (by its number, `said`). restored: null where what is gone
   * came before all that is there.
   */
  let missing = [];
  let said = 0;

  const isEmpty = () => changes.count === 0 && changes.barrier === null;

  function empty() {
    changes = noChanges();
    told = null;
    missing = [];
    noted = [];
    givenUp = 0;
    copyDue = null;
    if (copies.size > 0) clearDue = true;
    copies.clear();
  }

  function giveUp() {
    const gone = givenUp + changes.count;
    empty();
    givenUp = gone;
  }

  /** Where entry `id` is first named on the list. */
  const operationOf = (id) => changes.operations.findIndex(([listed]) => listed === id);

  /** Nothing from operation `index` on can be replayed. */
  function cut(index, reason) {
    changes.operations.length = index;
    changes.barrier = reason;
    copyDue = null;
  }

  function add({ id, operation, reason, counted }) {
    told = null;
    missing = [];
    if (counted) changes.count += 1;
    if (id !== undefined && !changes.first.has(id)) changes.first.set(id, operation);
    // The entry before it was never copied: a gap.
    if (copyDue !== null && copyDue !== id) cut(operationOf(copyDue), 'unknown');
    if (changes.barrier !== null) return;
    if (reason !== undefined) {
      changes.barrier = reason;
    } else if (!available || changes.operations.length >= MAX_KEPT_OPERATIONS) {
      changes.barrier = available ? 'size' : 'unknown';
    } else {
      changes.operations.push([id, operation]);
      if (!copies.has(id)) copyDue = id;
    }
  }

  /**
   * Whether the transaction the list is of has ended under it. An ending of
   * the worker's own is named where it is made (emptied, heldNothing); any
   * other counts as SQLite's only where a statement failed and left no
   * transaction open. Without that the list could be of changes that were
   * saved, so it is given up and the page is told of a loss as ever.
   */
  function settle() {
    if (changes.lost || (isEmpty() && noted.length === 0) || env.inTransaction() !== false) return;
    const byFailure = env.failures() !== failuresSeen;
    // What the frame did before the loss went with it.
    const own = byFailure ? noted.filter(item => item.counted) : [];
    for (const item of own) add(item);
    noted = [];
    if (isEmpty()) return;
    if (!byFailure) {
      env.warn('The session transaction ended in a way the kept changes do not know; they are given up.');
      giveUp();
      return;
    }
    if (copyDue !== null) cut(operationOf(copyDue), 'unknown');
    changes.lost = true;
    changes.own = own.length;
    told = null;
  }

  return {
    /** A connection was opened: nothing of another one's is replayed on it. */
    opened() {
      empty();
      mark += 1;
      failuresSeen = env.failures();
      try {
        available = Number(env.callKept('claim', token)) === 1;
      } catch (error) {
        available = false;
        env.warn('Unsaved changes are not kept beside the connection: ' + env.messageOf(error));
      }
    },
    /** The same file was opened anew (worker.js openAgain) and its history started empty: the list and the copies, the process's, are what is left. */
    reopened() {
      failuresSeen = env.failures();
    },
    /** The same file answered again, without losing the transaction. Preserve
     * an earlier answer until the page can hear it, as for a replay. */
    fileAnswered() {
      if (!changes.lost && !isEmpty() && givenUp === 0 && missing.length === 0 && env.inTransaction() === true) {
        told ??= { state: 'intact' };
      }
    },
    /**
     * The open transaction is about to be given up though nobody asked for it: with its connection, whose file does not
     * answer any more (worker.js openAgain), or because a write in it could not be taken back alone
     * (core/native/native-host.js discardParkedWrite). To be called before, while it still says how it stands.
     */
    sessionGoes() {
      settle();
      if (changes.lost || isEmpty()) return;
      if (copyDue !== null) cut(operationOf(copyDue), 'unknown');
      changes.lost = true;
    },
    /** The answer of a restore that could not begin: the file cannot be opened. */
    unreadable: (message) => refused('unreadable', message),
    /** A COMMIT succeeded, or the user gave the changes up. */
    emptied: empty,
    /** The worker ended a transaction that held nothing: none of the list is in effect, and the copy may serve a redo. */
    heldNothing() {
      if (changes.lost) return;
      changes = noChanges();
      told = null;
      missing = [];
      noted = [];
      copyDue = null;
    },
    /** An entry was made ('done'), undone or redone. */
    note(id, operation) {
      noted.push({ id, operation, counted: true });
    },
    /** Something ran that cannot be replayed; `counted`: it succeeded, so it is missing where the rest comes back. */
    noteBarrier(reason, counted) {
      noted.push({ reason, counted });
    },
    /** The page let go of these entries: a restore replays them, as their changes are unsaved, and drops them again. */
    noteDropped(ids) {
      if (!isEmpty()) {
        for (const id of ids) changes.dropped.add(id);
        return;
      }
      for (const id of ids) if (copies.delete(id) && copies.size === 0) clearDue = true;
    },
    /** core/native/native-host.js took the frame's write back to its reply savepoint. */
    takenBack() {
      noted = [];
    },
    settle,
    awaitingRestore: () => changes.lost,
    /** A frame was served. `parked`: its write waits for the page to take the answer. True when keep() has work. */
    frameEnded(parked) {
      settle();
      if (parked) return false;
      if (noted.length > 0 && env.inTransaction() === true) {
        // A change after a loss that was not restored: the two halves were never one state.
        const made = noted;
        if (changes.lost) giveUp();
        for (const item of made) add(item);
      }
      noted = [];
      if (!changes.lost) failuresSeen = env.failures();
      return clearDue || copyDue !== null;
    },
    /** Empties the copy, or copies the entry the last change made: after its answer, before the next frame. */
    keep() {
      if (clearDue) {
        try {
          env.callKept('clear', token);
          clearDue = false;
        } catch (error) {
          env.warn('The kept changes could not be emptied: ' + env.messageOf(error));
        }
      }
      if (copyDue === null || env.inTransaction() !== true) return;
      const id = copyDue;
      try {
        copies.set(id, { mark, ...env.history.keepEntry(id, token, changes.first.get(id) === 'undone') });
        copyDue = null;
      } catch (error) {
        const message = env.messageOf(error);
        env.warn('The history entry ' + id + ' was not kept beside the connection: ' + message);
        cut(operationOf(id), /the copy is full/.test(message) ? 'size' : 'unknown');
      }
    },
    /** Of these entries those the copy can give back, with their charged bytes, and the others; one the page let go of is neither. */
    sortEntries(ids) {
      const sorted = { kept: [], bytes: 0, others: [] };
      for (const id of ids) {
        const copy = copies.get(id);
        if (changes.dropped.has(id)) continue;
        if (copy === undefined || copy.mark !== mark) {
          sorted.others.push(id);
        } else {
          sorted.kept.push(id);
          sorted.bytes += copy.bytes;
        }
      }
      return sorted;
    },
    /** Writes an entry into TEMP again, in the caller's savepoint. */
    restoreEntry(id) {
      env.history.restoreKept(id, token);
    },
    /**
     * Puts the unsaved changes back in a transaction of their own (worker.js
     * restoreUnsavedChanges): the answer, with `operations` and `written` beside it for the worker's own count of the transaction.
     */
    async restore() {
      settle();
      const open = env.inTransaction();
      // Said once: a later loss is not to be told with what this one cost.
      const gone = givenUp;
      givenUp = 0;
      if (open === true) {
        if (gone > 0) missing = [{ said: ++said, restored: null }];
        return { answer: told ?? { state: 'standing', lost: gone, ...(missing.length > 0 ? { said } : {}) } };
      }
      if (!changes.lost) {
        if (open === null && !isEmpty()) return { answer: refused('unreadable', 'The database is not open.') };
        return { answer: gone > 0 ? { state: 'lost', of: gone } : { state: 'nothing' } };
      }
      if (gone > 0) {
        // Lost a second time before the first was told: what is on the list came after what is gone, and was never one state with it.
        const of = gone + changes.count;
        empty();
        return { answer: { state: 'lost', of } };
      }
      const { operations, dropped, first } = changes;
      const last = new Map(operations.map(([id, operation], index) => [id, { operation, index }]));
      let held = new Set();
      // The entries TEMP has from the copy: only this transaction holds them (worker.js transactionHistory).
      const written = new Set();
      try {
        if (operations.length > 0) env.begin();
        held = heldOf([...first.keys()]);
        const checked = new Set();
        for (let index = 0; index < operations.length; index++) {
          const [id, operation] = operations[index];
          if (!held.has(id)) {
            if (copies.get(id)?.mark !== mark) throw new Error('The history entry ' + id + ' is not kept.');
            env.history.restoreKept(id, token);
            written.add(id);
            held.add(id);
          }
          await env.replay(id, operation === 'undone' ? 'undo' : 'redo');
          const editedRows = copies.get(id)?.editedRows;
          if (editedRows && !checked.has(id)) {
            env.history.checkEditedRows(id, token, editedRows);
            checked.add(id);
          }
          if (dropped.has(id) && last.get(id).index === index) {
            env.history.dropEntries([id]);
            held.delete(id);
          }
        }
        if (operations.length > 0 && env.inTransaction() !== true) throw new Error('The transaction of the restored changes is gone.');
      } catch (error) {
        const answer = refused(env.refusalOf(error, env.inTransaction()), env.messageOf(error));
        env.rollBack();
        return { answer };
      }
      const applied = [];
      const redoable = [];
      let others = 0;
      for (const [id, operation] of first) {
        // One the list does not reach is as the transaction found it; one made past the barrier is gone.
        const found = { undone: 'done', redone: 'undone' }[operation];
        const now = last.get(id)?.operation ?? found;
        if (dropped.has(id)) {
          if (now !== undefined && (now !== 'undone') !== (found === 'done')) others += 1;
        } else if (now !== undefined && held.has(id)) {
          (now === 'undone' ? redoable : applied).push(id);
        }
      }
      const ascending = (a, b) => a - b;
      const answer = {
        state: 'restored', restored: operations.length, of: changes.count, own: changes.own, stoppedBy: changes.barrier,
        applied: applied.sort(ascending), redoable: redoable.sort(ascending), others
      };
      if (missing.length > 0) answer.before = missing;
      if (operations.length < changes.count) {
        missing = [...missing, { said: ++said, restored: operations.length, of: changes.count, stoppedBy: changes.barrier }];
      }
      if (missing.length > 0) answer.said = said;
      told = answer;
      changes.lost = false;
      changes.own = 0;
      changes.count = operations.length;
      changes.barrier = null;
      for (const id of [...first.keys()]) if (!last.has(id)) first.delete(id);
      failuresSeen = env.failures();
      return { answer, written, operations: operations.map(([id, operation]) => [id, operation]) };
    }
  };

  function refused(code, message) {
    return { state: 'refused', code, message, of: changes.count, own: changes.own };
  }

  function heldOf(ids) {
    const held = new Set();
    for (let start = 0; start < ids.length; start += 4096) {
      for (const id of env.history.heldEntries(ids.slice(start, start + 4096))) held.add(id);
    }
    return held;
  }
}
