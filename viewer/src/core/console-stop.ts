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
