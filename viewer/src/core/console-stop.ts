/**
 * Stopping a running console run, on both engines: the words the page and
 * the engine exchange, and the one rule that decides a stop.
 *
 * SQLite rolls back the WHOLE open transaction when a write inside it is
 * interrupted (sqlite3_interrupt, or a progress handler returning nonzero:
 * vdbeaux.c sqlite3VdbeHalt, isSpecialError), and on the native engine every
 * unsaved edit waits in that transaction until Save. An interrupted read rolls
 * nothing back. So the engine, not the page, decides whether a stop may
 * interrupt at once: it classes each statement before it runs it, and a stop
 * that is only allowed where nothing unsaved is lost (STOP_IF_SAFE) answers
 * "confirm" for a write that would take unsaved work with it. Only a stop the
 * user confirmed (STOP_FORCE) interrupts such a write. Deciding in the engine
 * keeps the class and the interrupt one step: a script that moves from a read
 * to a write between a check and an interrupt cannot be stopped mid-write by a
 * stop that was granted for the read.
 */

/** No statement is running: before the first, between two, or after the last. */
export const STATEMENT_NONE = 0;
/** A read, stepped while SQLite refuses every write: an interrupt rolls nothing back. */
export const STATEMENT_READ = 1;
/** A write whose interrupt takes back at most the run's own changes. */
export const STATEMENT_WRITE = 2;
/** A write inside a transaction that holds unsaved work from before the run. */
export const STATEMENT_WRITE_DISCARDS = 3;

/** No stop asked for. */
export const STOP_NONE = 0;
/** Stop unless the running statement is a STATEMENT_WRITE_DISCARDS. */
export const STOP_IF_SAFE = 1;
/** Stop whatever runs: the user confirmed losing the unsaved work. */
export const STOP_FORCE = 2;

/** What a stop request did: interrupted (or will before the next statement), needs the user's answer, or found no run. */
export type ConsoleStopOutcome = 'stopped' | 'confirm' | 'idle';

/**
 * The rule. 'stop' interrupts, 'confirm' leaves the statement running and
 * asks the page for the user's answer, 'none' is no request at all.
 */
export function decideConsoleStop(request: number, statementClass: number): 'stop' | 'confirm' | 'none' {
    if (request === STOP_FORCE) return 'stop';
    if (request !== STOP_IF_SAFE) return 'none';
    return statementClass === STATEMENT_WRITE_DISCARDS ? 'confirm' : 'stop';
}

/**
 * The WebAssembly engine's channel: Int32 words in memory the page and the
 * worker share (the worker blocks in sql.js while a statement runs, so no
 * message can reach it). Word 0 is the request: the progress handler has read
 * any nonzero value there as "cancel" since before this protocol, and still
 * does for every other caller; a console run with at least
 * CONSOLE_STOP_WORDS words reads it as STOP_IF_SAFE or STOP_FORCE.
 */
export const CONSOLE_STOP_WORDS = 4;
export const WORD_REQUEST = 0;
/** The statement class the worker published before running the statement. */
export const WORD_STATEMENT = 1;
/** The engine's answer to the last request: 0 none yet, else ANSWER_*. */
export const WORD_ANSWER = 2;
export const ANSWER_NONE = 0;
export const ANSWER_STOPPED = 1;
export const ANSWER_CONFIRM = 2;

/**
 * True for an Int32Array over shared memory. Asked of the buffer's own tag,
 * not `instanceof SharedArrayBuffer`: WKWebView keeps that global undefined
 * even on a cross-origin isolated page, where shared WebAssembly memory still
 * gives a buffer that crosses to a worker shared (measured on macOS 27.2,
 * WKWebView, with COOP same-origin and COEP require-corp).
 */
export function isSharedInt32Array(value: unknown): value is Int32Array {
    return value instanceof Int32Array
        && Object.prototype.toString.call(value.buffer) === '[object SharedArrayBuffer]';
}

/**
 * `count` Int32 words of shared memory, or null where the page cannot make
 * any: the SharedArrayBuffer global where it exists, else one page of shared
 * WebAssembly memory (see isSharedInt32Array). Whether they reach a worker
 * shared is a separate question, which only that worker answers
 * (answerSharedWordsProbe): `crossOriginIsolated` does not tell. WebKitGTK's
 * tauri:// page is never isolated and shares once JavaScriptCore's
 * useSharedArrayBuffer option is on; without it the clone is refused
 * (measured on WebKitGTK 2.52.6).
 */
export function allocateSharedWords(count: number): Int32Array | null {
    try {
        if (typeof SharedArrayBuffer === 'function') return new Int32Array(new SharedArrayBuffer(count * 4));
        const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
        return new Int32Array(memory.buffer, 0, count);
    } catch {
        return null;
    }
}

/**
 * The page's check that its shared memory reaches one worker shared: its own
 * message, never an RPC, posted before the worker's first RPC. It carries one
 * word of the page's shared memory and a nonce; the worker writes the nonce
 * into the word it received and answers. Shared, the page then reads the nonce
 * in its own word. A refused clone throws at the page's postMessage, a copy
 * leaves the page's word as it was, and a worker that answers an RPC first
 * never saw the check (it answers messages in the order they come).
 */
export const SHARED_WORDS_PROBE = 'shared-words-probe';
/** The words the host allocates for checks after a run's CONSOLE_STOP_WORDS, one per check in flight. */
export const PROBE_WORDS = 60;

/**
 * The worker's half of the check (SHARED_WORDS_PROBE): true when `message`
 * was the check, which is then answered through `reply`. Any Int32Array of
 * one word gets the nonce, whatever its buffer's tag says: the page's own
 * word, not the tag, decides.
 */
export function answerSharedWordsProbe(message: unknown, reply: (answer: unknown) => void): boolean {
    if (message === null || typeof message !== 'object' || (message as { channel?: unknown }).channel !== SHARED_WORDS_PROBE) return false;
    const { words, nonce } = message as { words?: unknown; nonce?: unknown };
    const valid = typeof nonce === 'number' && Number.isInteger(nonce) && nonce > 0 && nonce <= 0x7fffffff;
    if (valid && words instanceof Int32Array && words.length === 1) Atomics.store(words, 0, nonce);
    reply({ channel: SHARED_WORDS_PROBE, nonce: valid ? nonce : null });
    return true;
}

/**
 * The page's count of the messages it posted to one worker that the worker
 * has not taken yet: one word of the page's shared memory, handed to a worker
 * on its own channel once the check found its memory shared (never before,
 * and never to a worker whose check found anything else). The page adds one
 * before each message it posts after that (the hand-over itself not
 * counted), and takes it back when the post throws; the worker takes one
 * away as each message arrives (takePendingMessage). So a worker stepping a
 * long statement between messages sees a message waiting and yields to it at
 * once (worker.js keyOrderSlice).
 */
export const PENDING_WORD_CHANNEL = 'pending-word';
/** The words the host allocates after its checks' PROBE_WORDS, PENDING_WORD_LENGTH per worker holding them; past them a worker gets none. */
export const PENDING_WORDS = 64;
/**
 * A worker's pending word is three words: [0] the count above; [1] of those
 * messages, the ones that join the worker's key-order read under way
 * (countPendingMessage), which it does not stop for; [2] the table of that
 * read (keyOrderTableTag) while the worker reads it by the edit's own
 * statement, 0 otherwise (setKeyOrderReading).
 */
export const PENDING_WORD_LENGTH = 3;

/** The worker's half of the hand-over: the Int32Array of PENDING_WORD_LENGTH words `message` hands over on PENDING_WORD_CHANNEL, else null. */
export function pendingWordOf(message: unknown): Int32Array | null {
    if (message === null || typeof message !== 'object' || (message as { channel?: unknown }).channel !== PENDING_WORD_CHANNEL) return null;
    const { word } = message as { word?: unknown };
    return word instanceof Int32Array && word.length === PENDING_WORD_LENGTH ? word : null;
}

/**
 * The worker's count of one message taken, on `word`: true while the count
 * still holds. A count that was not above zero means a message the page did
 * not count, or a word that is not shared with it after all; the worker then
 * stops reading the word (and steps as it does without one). A message the
 * page counted as joining the key-order read (messageJoinsKeyOrderRead) is
 * taken off that count too.
 */
export function takePendingMessage(word: Int32Array, joining = false): boolean {
    if (Atomics.sub(word, 0, 1) < 1) return false;
    return !joining || Atomics.sub(word, 1, 1) >= 1;
}

/** The mark countPendingMessage puts on a message that joins the worker's key-order read. */
const JOINS_KEY_ORDER_READ = 'joinsKeyOrderRead';

/** The worker's half of that mark: whether the page counted `message` as joining its key-order read. */
export function messageJoinsKeyOrderRead(message: unknown): boolean {
    return message !== null && typeof message === 'object' && (message as Record<string, unknown>)[JOINS_KEY_ORDER_READ] === true;
}

/**
 * The page's half: counts `message` on its worker's `word` before it is
 * posted, and, when it is a write by key or a cell's metadata read by key of
 * the table whose key order the worker is reading by the edit's own statement
 * (word[2]), marks it and counts it as joining that read: the worker would
 * read that key order for it next (worker.js keyOrderReadJoinedBy), so the read
 * goes on to its end rather than stopping for it (worker.js
 * keyOrderAggregateSlice). Joining is counted first and the message after, so
 * the worker, which reads the count first, never finds a joining message
 * counted only as waiting. Answers the undo, for a post that throws.
 */
export function countPendingMessage(word: Int32Array, message: unknown): () => void {
    const reading = Atomics.load(word, 2);
    const table = reading === 0 ? null : keyOrderJoinTable(message);
    const joining = table !== null && keyOrderTableTag(table) === reading;
    if (joining) {
        (message as Record<string, unknown>)[JOINS_KEY_ORDER_READ] = true;
        Atomics.add(word, 1, 1);
    }
    Atomics.add(word, 0, 1);
    return () => {
        Atomics.sub(word, 0, 1);
        if (joining) {
            Atomics.sub(word, 1, 1);
            delete (message as Record<string, unknown>)[JOINS_KEY_ORDER_READ];
        }
    };
}

/** The worker's half: whether a message the page posted is waiting that does not join the key-order read (countPendingMessage). */
export function messageWaitingThatStopsKeyOrderRead(word: Int32Array): boolean {
    const waiting = Atomics.load(word, 0);
    return waiting - Atomics.load(word, 1) > 0;
}

/** The worker's half: the table whose key order it is reading by the edit's own statement, or null once it is not. */
export function setKeyOrderReading(word: Int32Array, table: string | null): void {
    Atomics.store(word, 2, table === null ? 0 : keyOrderTableTag(table));
}

/**
 * The requests that join a key-order read of the table they name, and how
 * they name it (worker.js keyOrderReadJoinedBy, which compares the same
 * names: key_order_cache.test.ts holds them in lockstep): a write by key, as
 * its first argument, and a cell's metadata read by key, as its target's table.
 */
export const KEY_ORDER_JOINING_WRITES: readonly string[] = ['updateCellBatch', 'updateCell', 'deleteRows', 'replaceOversizedCell'];
export const KEY_ORDER_JOINING_READS: readonly string[] = ['getCellMetadata'];

/** The table a posted message would join the key-order read of (KEY_ORDER_JOINING_WRITES, KEY_ORDER_JOINING_READS), else null. */
export function keyOrderJoinTable(message: unknown): string | null {
    if (message === null || typeof message !== 'object' || (message as { channel?: unknown }).channel !== 'rpc') return null;
    const content = (message as { content?: { kind?: unknown, targetMethod?: unknown, payload?: unknown } }).content;
    if (content?.kind !== 'invoke' || !Array.isArray(content.payload) || typeof content.targetMethod !== 'string') return null;
    const first: unknown = content.payload[0];
    if (KEY_ORDER_JOINING_WRITES.includes(content.targetMethod)) return typeof first === 'string' ? first : null;
    if (KEY_ORDER_JOINING_READS.includes(content.targetMethod)) {
        const table = first !== null && typeof first === 'object' ? (first as { table?: unknown }).table : undefined;
        return typeof table === 'string' ? table : null;
    }
    return null;
}

/**
 * A table's name as one nonzero 32-bit word (FNV-1a over its UTF-16 units),
 * for word[2]. Two names that share a tag only make a message for the one
 * wait for a read of the other, at most one read of that table.
 */
export function keyOrderTableTag(table: string): number {
    let hash = 0x811c9dc5;
    for (let i = 0; i < table.length; i++) {
        hash ^= table.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash | 0) || 1;
}
