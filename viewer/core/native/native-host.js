/**
 * Runtime surface the desktop native sidecar installs BEFORE the worker
 * method layer loads: argv binding, the tjs:sqlite engine factory, the framed
 * stdio transport, the `self` global worker.js expects, the
 * shell-originated export-to-path route (see the CONTRACT block below), and
 * the transfers that carry a value larger than one frame (the transfer
 * CONTRACT block, with native-transfer.js). The lifecycle (importing worker.js, then start/flush/exit) lives in
 * native-entry.js.
 *
 * This split is load-bearing, not cosmetic. worker.js's module body reads
 * `self`, so everything here must initialise first — and the engine seam's
 * injected binding (core/native/native-engine-inject.js) makes worker.js
 * depend on this module. If the factory lived in the entry alongside its
 * top-level awaits, that dependency would put a top-level-await module inside
 * an import cycle, which esbuild can only express by wrapping it lazily —
 * and a lazily-wrapped module cannot legally contain top-level await (the
 * bundle it emits fails to parse). Keeping this module synchronous and
 * cycle-free is what keeps the bundle valid.
 *
 * See native-entry.js for the argv contract and exit codes.
 */

import { Database } from 'tjs:sqlite';
import path from 'tjs:path';
import { createShimDatabase } from './sqljs-shim.js';
import { createStdioTransport } from './stdio-transport.js';
import {
  FRAME_CELL_WIRE,
  MAX_FRAME_BYTES,
  NATIVE_FRAME_TOO_LARGE,
  encodeFrame,
  encodeFrameValue,
  encodeResponseFrame,
  encodeResponseFrameParts,
  frameErrorResponse,
  isNativeFrameError,
  toFrameErrorData
} from './frame-codec.js';
import { decodeBoundPathArgument } from './bound-path-argument.js';
import { freeDescriptor, openPinnedFile, parseIdentityArgument, parsePinnedIdentity } from './opened-file.js';
import { inStagingFolder, stagingFolderOf } from './export-stage.js';
import { CONSOLE_LINES_NOT_UTF8, encodeConsoleAnswerParts, readConsoleJsonLines } from './console-json-rows.js';
import { encodePackedPageFrame } from './packed-page-frame.js';
import { createParentWatch } from './parent-watch.js';
import { STATEMENT_NONE, STOP_FORCE, STOP_IF_SAFE, decideConsoleStop } from '../../src/core/console-stop.ts';
import { CHANGE_SESSION_BEGIN, CHANGE_SESSION_BEGIN_DEFERRED } from '../../src/core/session-transaction.ts';
import {
  MAX_NATIVE_TRANSFER_STRUCTURE_BYTES,
  MAX_NATIVE_TRANSFER_UNITS,
  NATIVE_TRANSFER_METHOD,
  NATIVE_TRANSFER_ROLLED_BACK,
  NATIVE_TRANSFER_TOO_COMPLEX,
  NATIVE_TRANSFER_UNKNOWN,
  REPLY_TRANSFER_METHODS,
  REQUEST_TRANSFER_METHODS,
  TRANSFER_PIECE_UNITS,
  TRANSFER_SLOT_BYTES,
  createTransferStructureCounter,
  decodeTransferText,
  encodeTransferText,
  isTransferId,
  maxTransferStructureBytes,
  transferPieceBounds,
  transferStructureBytes,
  wirePieceUnits
} from './native-transfer.js';

export const EXIT_CLEAN = 0;
export const EXIT_TRANSPORT_FATAL = 1;
export const EXIT_USAGE = 2;
export const EXIT_ORPHANED = 3;
/** The argv of a sidecar the shell starts before it knows its database (native.rs UNBOUND_ARGUMENT). */
export const UNBOUND_ARGUMENT = '--unbound';

/** Mirrors DEFAULT_QUERY_TIMEOUT_MS in worker.js (which the seam cannot export). */
const DEFAULT_QUERY_TIMEOUT_MS = 30000;
const PPID_WATCHDOG_INTERVAL_MS = 1000;

/**
 * busy_timeout for the sidecar's connection, in milliseconds. With SQLite's
 * default of 0, any lock another process held at the wrong moment failed the
 * request outright: a Save's COMMIT while a reader had the file open, a page
 * read during another writer's commit. 600 ms rides out the short locks such
 * programs normally take. The shim spends it once per request
 * (restoreLockWait, called below as each message arrives), because a
 * sleeping busy handler is not interrupted by the query deadline. A change's
 * BEGIN IMMEDIATE alone runs without it (beginChangeSession).
 */
const LOCK_WAIT_MS = 600;

// ---------------------------------------------------------------------------
// argv
// ---------------------------------------------------------------------------

// tjs.args is [exe, ...runtime options, 'run', script, ...script args]. The
// shell passes no runtime option; the native lane runs this bundle under
// --memory-limit, so the arguments are the ones after the script.
const runAt = tjs.args.indexOf('run', 1);
const args = runAt === -1 ? [] : tjs.args.slice(runAt + 2);
// `--unbound`: a sidecar the shell starts ahead of an open (native.rs
// spawn_unbound), bound by the first frame it reads, the shell's bind
// (bindFromShell). Until then no database can open.
const startedUnbound = args.length === 1 && args[0] === UNBOUND_ARGUMENT;
if (!startedUnbound && (args.length !== 3 || args[0] === '' || (args[1] !== 'ro' && args[1] !== 'rw')
  || parseIdentityArgument(args[2]) === null)) {
  console.error(
    `[native-worker] bad argv ${JSON.stringify(args)}; ` +
    `usage: tjs run native-worker-desktop.js <dbPath> ro|rw --identity=<dev>:<ino>, or ${UNBOUND_ARGUMENT}`
  );
  tjs.exit(EXIT_USAGE);
}
/** The one database this process may open, or null while it waits for the shell's bind. */
let boundPath = null;
/** Read-only until bound: an unbound sidecar opens nothing either way. */
let boundReadOnly = true;
/**
 * The file the shell checked at `boundPath` (native.rs admit_file), as
 * `<dev>:<ino>`: the one file this process's open may reach (opened-file.js).
 */
let pinnedIdentity = null;
if (!startedUnbound) {
  try {
    boundPath = decodeBoundPathArgument(args[0]);
    if (!boundPath) throw new Error('database path is empty');
  } catch (error) {
    console.error(`[native-worker] invalid bound path: ${error.message}`);
    tjs.exit(EXIT_USAGE);
  }
  boundReadOnly = args[1] === 'ro';
  pinnedIdentity = parseIdentityArgument(args[2]);
}

/**
 * The shell's bind, for a sidecar started `--unbound`: `{ channel: 'shell',
 * content: { kind: 'bind', path, mode, identity } }`, the first frame it reads and the
 * only one. `path` is the canonical path the shell resolved, allowlisted and
 * pinned (native.rs open_inner, as for the argv it would have spawned with),
 * taken as the argv path is: compared by exact string equality, never
 * normalised here; `mode` is `ro` or `rw`; `identity` the pin, as the argv's
 * `--identity=`. Only the shell writes this
 * process's stdin, and it never forwards a page's envelope that is not
 * channel 'rpc' (gate_envelope). True when the frame bound the process.
 */
function bindFromShell(content) {
  const { path, mode, identity } = content ?? {};
  if (typeof path !== 'string' || path === '' || path.includes('\0') || (mode !== 'ro' && mode !== 'rw')) return false;
  const pinned = parsePinnedIdentity(identity);
  if (pinned === null) return false;
  boundPath = path;
  boundReadOnly = mode === 'ro';
  pinnedIdentity = pinned;
  return true;
}

// ---------------------------------------------------------------------------
// Engine factory (the worker.js seam's `__desktopNativeCreateEngine`)
// ---------------------------------------------------------------------------

// TMPDIR is the user-private temp root on macOS; Windows supplies TEMP/TMP.
// The /tmp fallback is for Unix environments without TMPDIR. makeTempDir guarantees the fresh,
// uniquely named, owner-only directory the shim's export contract requires.
const tempRoot = (tjs.env.TMPDIR ?? tjs.env.TEMP ?? tjs.env.TMP ?? '/tmp').replace(/[\\/]+$/, '');

/**
 * Whether this process can ask which file its open reached (opened-file.js):
 * Unix, through /dev/fd. On Windows the shell keeps the pinned file from being
 * renamed until the open has it instead (native.rs admit_file).
 */
const checksOpenedFile = path.sep !== '\\';
/** The runtime's filesystem, as opened-file.js reads it. */
const openedFileSystem = {
  readDir: (target) => tjs.readDir(target),
  open: (target, mode) => tjs.open(target, mode)
};

const shimDeps = {
  sqlite: { Database },
  fs: {
    makeTempDir: () => tjs.makeTempDir(`${tempRoot}/sqlite-explorer-export-XXXXXX`),
    readFile: (path) => tjs.readFile(path),
    remove: (path) => tjs.remove(path, { recursive: true })
  },
  onCleanupFailure: (error, context) => {
    console.error(`[native-worker] cleanup failed (${context}): ${error?.message ?? error}`);
  }
};

/**
 * The engine the factory last produced, or null before the first successful
 * `initializeDatabase` and after a refused one. Only the `exportDatabase`
 * interception below reads it; worker.js owns the engine's lifecycle (it
 * closes the previous instance before every re-initialisation).
 */
let activeDb = null;

/**
 * Whether the active engine's open found no -wal beside the database. Only
 * then can a -wal at exit be one this session created (closeDatabaseForExit).
 */
let activeOpenFoundNoWal = false;

/** The shell installs the pinned reader beside the executable, never at a page-supplied path. */
async function loadQueryPlanReader(db) {
  const directory = path.dirname(tjs.exePath);
  for (const name of ['query-plan.dylib', 'query-plan.so', 'query-plan.dll']) {
    const library = path.join(directory, name);
    try { await tjs.stat(library); }
    catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw error;
    }
    // A present but incompatible library is a broken installation. Never
    // continue with the unbounded native EXPLAIN implementation after failure.
    db.backingDatabase.loadExtension(library, 'sqlite3_sqliteexplorer_init');
    return;
  }
  throw new Error('Missing bundled query-plan reader beside the native runtime.');
}

/**
 * Engine factory called by worker.js's engine seam with the raw
 * `initializeDatabase` config. Returns `{ SQL, db, measureReply, cellWire }`:
 * `db` is the sql.js-shaped shim over `tjs:sqlite`, `SQL` is an inert marker —
 * the only WASM-build code that reaches into `SQL` (the paged-open ladder) is
 * unreachable here because native configs carry a path, never a File handle —
 * `measureReply` is the frame check below, and `cellWire` is what a cell
 * costs in the frame (frame-codec.js FRAME_CELL_WIRE), against which a page
 * whose answer comes out over the frame is contained again (sendGuarded,
 * worker.js offerFrameContainment). `SQL.consoleLines` reads a console read's
 * rows as SQLite's JSON lines (console-json-rows.js), which
 * encodeConsoleAnswerParts writes into the answer as they are.
 *
 * PATH BINDING (layer 2 of the desktop's three-layer path authority; layers
 * 1 and 3 live in the Rust shell): the open is refused unless `config.path`
 * strictly equals the argv path, and a session spawned `ro` refuses a
 * writable open. This holds even if the Rust layers are bypassed, because
 * this factory is the only code in the process that opens databases.
 * Refusals throw; worker.js's dispatch catch turns them into a structured
 * `{ success: false, errorMessage }` response for the caller.
 */
export async function createNativeEngine(config) {
  // Whatever happens next, the engine we handed out before this call is gone:
  // worker.js closes it before asking for a new one.
  activeDb = null;
  activeOpenFoundNoWal = false;

  if (boundPath === null) throw new Error('refusing to open a database: this sidecar is not bound to one yet');
  if (config?.path !== boundPath) {
    throw new Error(
      'refusing to open a database other than the one this sidecar was ' +
      `bound to at spawn (got ${JSON.stringify(config?.path ?? null)})`
    );
  }
  // `readOnlyMode` is the same key worker.js consumes for its own read-only
  // state, so worker guards and engine enforcement cannot diverge. A stricter
  // open than the session (ro over an rw spawn) is harmless and allowed; a
  // writable open of an `ro` session would be privilege escalation and is
  // refused rather than silently downgraded.
  const readOnly = config.readOnlyMode === true;
  if (boundReadOnly && !readOnly) {
    throw new Error(
      'refusing a writable open: this sidecar was spawned for a read-only session'
    );
  }

  // Looked at before the open, which creates a -wal beside a WAL database. The
  // open must reach the file the shell checked, and only that file: the
  // descriptor it will take, to read what it reached (opened-file.js). Both at
  // once: a stat makes no descriptor.
  const [foundNoWal, freeNumber] = await Promise.all([
    walIsAbsent(),
    checksOpenedFile ? freeDescriptor(openedFileSystem) : null
  ]);
  // `create: false`: the shell admitted an existing file; a link swapped in for
  // it must not have SQLite create one where the link points.
  const open = () => createShimDatabase({ path: boundPath, readOnly, lockWaitMs: LOCK_WAIT_MS, create: false }, shimDeps);
  // Before any statement reads the file: no -wal, -shm or journal of whatever
  // the open reached is opened, and no journal played back.
  const db = freeNumber === null
    ? open()
    : await openPinnedFile(openedFileSystem, freeNumber, open, (connection) => connection.close(), pinnedIdentity, boundPath);
  try { await loadQueryPlanReader(db); }
  catch (error) {
    db.close();
    throw new Error(`Unable to initialize the bounded query-plan reader: ${error?.message ?? error}`, { cause: error });
  }

  // Query-timeout wiring. worker.js arms `db.progress_handler(interval, cb)`
  // immediately before every bounded synchronous operation and disarms it in
  // a `finally`; on the fork the callback is inert (queries run as one
  // synchronous native call, so no JS can observe progress), which would
  // leave the timeout dead. Translate arm/disarm into the fork's native
  // statement deadline instead. The budget mirrors worker.js's own
  // computation (armed-at + queryTimeout); an expiry surfaces as SQLite's
  // "interrupted" (errno 9) rather than the WASM timeout message.
  // Cancellation flags cannot arrive here at all: they require a
  // SharedArrayBuffer, which the JSON frame codec cannot carry.
  const queryTimeoutMs = Number.isFinite(config.queryTimeout) && config.queryTimeout > 0
    ? config.queryTimeout
    : DEFAULT_QUERY_TIMEOUT_MS;
  const recordProgressHandler = db.progress_handler.bind(db);
  db.progress_handler = (interval, callback) => {
    // Keep the shim's own recording (its `progressHandler` inspection hook).
    recordProgressHandler(interval, callback);
    if (interval != null && typeof callback === 'function') {
      db.setQueryDeadline(queryTimeoutMs);
    } else {
      db.clearQueryDeadline();
    }
    return undefined;
  };

  activeDb = db;
  activeOpenFoundNoWal = foundNoWal;
  // A database the runtime writes no console lines for (one that is not
  // UTF-8, refused once it holds rows, whose encoding is then fixed) is read
  // the usual way from then on, with no refused line read first.
  let consoleLinesRefused = false;
  return {
    SQL: Object.freeze({
      engine: 'tjs-native',
      queryPlanReaderActive: true,
      consoleLines: async (body, columnCount, maxRows, params, signal) => {
        if (consoleLinesRefused) return null;
        const read = await readConsoleJsonLines(db, body, columnCount, maxRows, params, signal, true);
        if (read !== CONSOLE_LINES_NOT_UTF8) return read;
        consoleLinesRefused = true;
        return null;
      }
    }),
    db,
    measureReply,
    cellWire: FRAME_CELL_WIRE,
    consoleStop
  };
}

/**
 * The longest messageId worker.js reflects (256 code units), as the characters
 * JSON spells longest (`\u0000`, six bytes each): a reply measured with it is
 * at least as large as the same reply to any request the worker answers.
 */
const LONGEST_REPLY_MESSAGE_ID = '\u0000'.repeat(256);

/**
 * The characters of a success response's JSON around its data, for that
 * messageId: what encodeResponseFrame writes besides the data's own text.
 */
const LONGEST_REPLY_ENVELOPE_CHARS =
  `{"channel":"rpc","content":{"kind":"response","messageId":${JSON.stringify(encodeFrameValue(LONGEST_REPLY_MESSAGE_ID))},"success":true,"data":}}`.length;

/**
 * Set while one of REPLY_TRANSFER_METHODS runs inside runWithReplyTransfer:
 * its answer may cross as a transfer (native-transfer.js), so measureReply
 * holds it to the transfer ceiling instead of the frame, and keeps the text
 * it encoded so the transfer does not encode the answer a second time.
 * @type {null | { measured: null | { data: unknown, text: string } }}
 */
let replyTransfer = null;

/**
 * Set while a runConsole runs inside runConsoleInFrame: worker.js measures the
 * console's whole answer before it returns it (fitConsoleAnswer), and
 * measureReply keeps the text it encoded for that, so the answer is sent as
 * that text instead of being encoded a second time (a 1,000-row SELECT * was
 * about a quarter of its sidecar time in the second encode). The parts are
 * encodeConsoleAnswerParts's: rows SQLite wrote as JSON lines
 * (console-json-rows.js) go in as they are, as their UTF-8 bytes where SQLite
 * gave those. `reserveBytes` is room kept for what runConsoleInFrame adds
 * after the data (`nativeSession`).
 * @type {null | { reserveBytes: number, measured: null | { data: unknown, parts: Array<string | Uint8Array> } }}
 */
let consoleReply = null;

/**
 * worker.js's measure of one success reply carrying `data`: null when the
 * frame the transport would write for it fits the cap less `reserveBytes`,
 * else the encoded size and that limit. It encodes exactly as
 * `transport.postMessage` does, so the worker can refuse a write whose answer
 * the frame would refuse while the write's savepoint is still open
 * (worker.js assertWriteAnswerFits). The reserve is room the caller keeps for
 * what the host adds when it sends the answer back as an undo or redo request.
 *
 * For REPLY_TRANSFER_METHODS only (replyTransfer set), the limit is the
 * transfer ceiling in encoded characters: such an answer crosses in pieces,
 * and its undo request can too. Every other caller keeps the frame: its
 * answer is sent in one frame after its write was released, so a limit past
 * the frame would leave the write in place behind a frame error.
 */
function measureReply(data, reserveBytes = 0) {
  if (replyTransfer !== null) {
    const limit = MAX_NATIVE_TRANSFER_UNITS - reserveBytes;
    const text = encodeTransferText(data);
    if (text.length > limit) return { bytes: text.length, limitBytes: Math.max(0, limit), unit: 'characters' };
    // The answer comes back as its undo request, a request transfer the push
    // holds to the structure budget (native-transfer.js WHAT A TRANSFER COSTS
    // ONCE PARSED). What the host adds around it is labels, keys and row ids,
    // never more than a slot a character of the reserve.
    // A text too short to reach the limit is not counted (null).
    const structureLimit = MAX_NATIVE_TRANSFER_STRUCTURE_BYTES - reserveBytes * TRANSFER_SLOT_BYTES;
    const structureBytes = maxTransferStructureBytes(text.length) <= structureLimit ? null : transferStructureBytes(text);
    if (structureBytes !== null && structureBytes > structureLimit) {
      return { bytes: structureBytes, limitBytes: Math.max(0, structureLimit), unit: 'structure' };
    }
    replyTransfer.measured = { data, text, structureBytes };
    return null;
  }
  const limitBytes = MAX_FRAME_BYTES - reserveBytes - (consoleReply?.reserveBytes ?? 0);
  if (!(limitBytes > 0)) return { bytes: reserveBytes, limitBytes: 0 };
  try {
    if (consoleReply !== null) {
      // The same frame, built from the parts it is then sent as (frame-codec.js
      // encodeResponseFrameParts: byte for byte what encodeFrame writes). No
      // character takes more than three bytes, so a frame whose characters fit
      // the limit at three bytes each, and its byte parts as they are, fits it
      // without being built, the bound frameOfJson itself settles most frames with.
      const parts = encodeConsoleAnswerParts(data);
      let bound = LONGEST_REPLY_ENVELOPE_CHARS * 3;
      for (const part of parts) bound += typeof part === 'string' ? part.length * 3 : part.length;
      if (bound > limitBytes) {
        encodeResponseFrameParts(LONGEST_REPLY_MESSAGE_ID, parts, { maxFrameBytes: limitBytes });
      }
      consoleReply.measured = { data, parts };
      return null;
    }
    encodeFrame({
      channel: 'rpc',
      content: { kind: 'response', messageId: LONGEST_REPLY_MESSAGE_ID, success: true, data }
    }, { maxFrameBytes: limitBytes });
    return null;
  } catch (error) {
    if (isNativeFrameError(error) && error.code === NATIVE_FRAME_TOO_LARGE) {
      return { bytes: error.actualBytes, limitBytes };
    }
    throw error;
  }
}

/**
 * True only when the bound database's -wal is known not to exist. Any other
 * answer, a failed stat included, counts as a -wal that may be there, which
 * keeps the database open at exit.
 */
async function walIsAbsent() {
  try {
    await tjs.stat(`${boundPath}-wal`);
    return false;
  } catch (error) {
    return error?.code === 'ENOENT';
  }
}

/**
 * Called before every deliberate exit (stdin EOF, a fatal transport error,
 * the orphan watchdog). It closes the database only when doing so restores
 * the folder this session found.
 *
 * In WAL mode, opening and reading a database creates <db>-wal and <db>-shm,
 * and SQLite deletes them only when the last connection closes, after
 * copying the -wal's committed pages into the main file. If the -wal did not
 * exist before this session opened the file and is still zero bytes, that
 * copy is empty and closing just deletes the two files. In every other case
 * -- a -wal some other program left behind, or one that now holds this
 * session's committed edits -- closing would rewrite the main file, so the
 * connection is left for the process exit to drop and all files stay
 * untouched, which is what every exit did before. A rollback-journal database
 * has no -wal and is never closed here. An empty -wal closes in a millisecond
 * or two, far inside the two seconds the shell waits before it kills the
 * sidecar.
 *
 * Never throws: the exit that follows must happen regardless.
 */
export async function closeDatabaseForExit() {
  // A console statement on the runtime's thread pool holds the connection
  // (every synchronous call, close included, is refused as busy until it
  // ends): interrupt it. The exit that follows happens either way.
  for (const run of consoleRuns.values()) stopConsoleRun(run);
  const db = activeDb;
  if (db === null || !activeOpenFoundNoWal) return;
  let walBytes;
  try {
    walBytes = (await tjs.stat(`${boundPath}-wal`)).size;
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.error(`[native-worker] leaving the database open at exit: ${error?.message ?? error}`);
    }
    return;
  }
  if (walBytes !== 0) return;
  try {
    db.close();
  } catch (error) {
    console.error(`[native-worker] closing the database at exit failed: ${error?.message ?? error}`);
  }
}

// ---------------------------------------------------------------------------
// Transport + the worker's `self` surface
// ---------------------------------------------------------------------------

/** Set by onEof exactly once; consulted after start() resolves to pick the exit code. */
let shutdownReason = { kind: 'eof' };
export const getShutdownReason = () => shutdownReason;

export const transport = createStdioTransport({
  onEof: (reason) => { shutdownReason = reason; },
  onTransportError: (error) => {
    console.error(`[native-worker] transport error: ${error?.message ?? error}`);
  }
});

/** The sidecar ran out of heap: the page shows the sentence after the code. */
export const NATIVE_OUT_OF_MEMORY = 'ERR_NATIVE_OUT_OF_MEMORY';

/**
 * The error a failure is reported as. QuickJS throws null when its heap is too
 * full to build the error for an allocation that failed: measured under tjs
 * --memory-limit 128 MiB, a request of a million empty objects being parsed
 * and a deleteRows of 200,000 rows both answered "null", and the session went
 * on working. Such a failure is named here and, through worker.js's engine
 * seam (__desktopNativeNameFailure), in the worker's own answers. A large
 * allocation that fails leaves room for the error: QuickJS then throws an
 * InternalError that no catch or finally sees, and the process exits 1 (the
 * shell reports the sidecar gone): one reason the shell sets no memory limit.
 */
export function nameEngineFailure(error) {
  if (error !== null) return error;
  const named = new Error(
    `${NATIVE_OUT_OF_MEMORY}: the native engine ran out of memory before it could answer. The database is ` +
    'still open; try again with less at a time.'
  );
  named.code = NATIVE_OUT_OF_MEMORY;
  return named;
}

/** The key of worker.js's offer to contain a page answer again (offerFrameContainment). */
const CONTAIN_AGAIN = Symbol.for('sqlite-explorer.contain-again');
/** Each round measures the last; a page past this still fails with the frame's error. */
const MAX_CONTAIN_AGAIN_ROUNDS = 4;

const messageIdOf = (message) => {
  const id = message?.content?.messageId;
  return typeof id === 'string' || typeof id === 'number' ? id : null;
};

/**
 * The cap-safe send every reply goes through. `transport.postMessage` throws
 * synchronously on an over-cap frame, and two of worker.js's three send sites
 * (the unknown-method reply, which interpolates the caller-supplied method
 * name, and the catch-branch reply) call it unguarded — so the worker layer is
 * handed THIS instead: on a cap error the response is replaced by a bounded
 * error response for the same messageId, and the pending RPC still resolves.
 * The fallback send is itself guarded because this function must never throw
 * back into worker.js.
 */
const sendGuarded = (message) => {
  let reply = message;
  for (let round = 0; ; round++) {
    let failure;
    try {
      transport.postMessage(reply);
      return;
    } catch (error) {
      failure = error;
    }
    // A page is contained as the WebAssembly worker contains it, a string at
    // its UTF-8 bytes, while the frame writes a control character as six, so
    // its answer can come out over the cap. Such an answer carries worker.js's
    // offer to contain it again within what this encode measured
    // (offerFrameContainment); the next encode measures that, and the last
    // failure is the one sent back.
    const containAgain = reply?.content?.data?.[CONTAIN_AGAIN];
    if (round < MAX_CONTAIN_AGAIN_ROUNDS && typeof containAgain === 'function'
      && isNativeFrameError(failure) && failure.code === NATIVE_FRAME_TOO_LARGE) {
      try {
        reply = { ...reply, content: { ...reply.content, data: containAgain(failure.actualBytes, failure.limitBytes) } };
        continue;
      } catch (error) {
        failure = error;
      }
    }
    try {
      transport.postMessage(frameErrorResponse(nameEngineFailure(failure), messageIdOf(message)));
    } catch (secondary) {
      console.error(
        `[native-worker] failed to send bounded error response: ${secondary?.message ?? secondary}`
      );
    }
    return;
  }
};

// worker.js's `self` global: in the tjs runtime `self === globalThis`, so the
// process global IS the worker-scope surface, exactly like a real
// DedicatedWorkerGlobalScope — worker.js's `self.onmessage = ...` lands on
// globalThis, and its `self.postMessage(...)` resolves to the send installed
// here. This is not a stylistic choice: tjs pins `self` behind a fixed
// accessor, so a replacement surface object assigned to `globalThis.self`
// would be silently discarded and the worker would wire itself to nothing.
// The transfer list worker.js passes on export responses is a WASM-side
// memory optimisation with no meaning on a byte-copying pipe; accepted and
// ignored. In-process captures (the shell-export route's way of calling a
// worker method without its result crossing the pipe) are checked FIRST — a
// captured response must never reach the frame codec, where its size could
// exceed the cap the whole route exists to avoid.
globalThis.postMessage = (message, _transferList) => {
  if (deliverToInProcessCapture(message)) return;
  const packed = message?.channel === 'rpc' && message.content?.kind === 'response' && message.content.success === true
    ? message.content.data?.[NATIVE_PACKED_PAGE]
    : undefined;
  if (packed !== undefined) {
    sendPackedPage(messageIdOf(message), packed);
    return;
  }
  sendGuarded(message);
};

/** The key of worker.js's native packed page answer (fetchTableData, pageTransport 'packed'). */
const NATIVE_PACKED_PAGE = Symbol.for('sqlite-explorer.native-packed-page');

/**
 * A packed page goes as the one frame that is bytes, not JSON
 * (packed-page-frame.js), which only the shell's native_read_page accepts.
 * worker.js sent it only after measuring it within the frame; a frame that
 * still does not fit, or a page that is not what it counted, is answered as
 * the failure it is, for the same messageId.
 */
function sendPackedPage(messageId, page) {
  try {
    transport.postFrame(encodePackedPageFrame(
      { messageId, ...page.head }, page.rows, page.chunkCount, page.chunkBytes, MAX_FRAME_BYTES
    ));
  } catch (error) {
    sendGuarded(frameErrorResponse(nameEngineFailure(error), messageId));
  }
}

// ---------------------------------------------------------------------------
// In-process worker-method calls (for the shell-originated export route)
// ---------------------------------------------------------------------------

/**
 * In-flight in-process response captures, keyed by internal messageId. Ids
 * carry a random suffix so a webview rpc invoke cannot predict one and race a
 * forged same-id response into a pending capture (worst case would be a
 * structurally rejected export, not a wrong file — but the suffix closes even
 * that).
 */
const inProcessCaptures = new Map();
let inProcessSequence = 0;

/** Divert a worker response to its in-process capture. True when diverted. */
const deliverToInProcessCapture = (message) => {
  if (message?.channel !== 'rpc' || message?.content?.kind !== 'response') return false;
  const capture = inProcessCaptures.get(message.content.messageId);
  if (capture === undefined) return false;
  inProcessCaptures.delete(message.content.messageId);
  capture(message.content);
  return true;
};

/**
 * Run one worker method IN PROCESS, through the worker's own dispatch
 * (`globalThis.onmessage`, i.e. worker.js's `self.onmessage`) — same envelope
 * validation, same cell-read-session guard, same error wrapping — but with
 * the response captured here instead of framed onto the pipe. worker.js posts
 * the response before its onmessage promise resolves, so the capture is
 * always settled once the await returns; a missing capture is a structural
 * failure, not a hang.
 *
 * Resolves with the response's content exactly as the worker posted it,
 * success or failure (its typed `error` data included).
 */
async function captureWorkerResponse(targetMethod, args) {
  const captureId =
    `__in_process_${++inProcessSequence}_${Math.random().toString(36).slice(2)}`;
  let captured = null;
  inProcessCaptures.set(captureId, (content) => { captured = content; });
  try {
    if (typeof globalThis.onmessage !== 'function') {
      throw new Error('worker method layer is not loaded (no onmessage handler)');
    }
    await globalThis.onmessage({
      data: {
        channel: 'rpc',
        content: { kind: 'invoke', messageId: captureId, targetMethod, payload: args }
      }
    });
  } finally {
    inProcessCaptures.delete(captureId);
  }
  if (captured === null) {
    throw new Error(`in-process ${targetMethod} completed without posting a response`);
  }
  return captured;
}

/**
 * captureWorkerResponse, resolving with the method's `data`; rejects with the
 * response's error (message + code/errno restored) when the method failed.
 */
async function invokeWorkerMethodInProcess(targetMethod, args) {
  const captured = await captureWorkerResponse(targetMethod, args);
  if (captured.success !== true) {
    const error = new Error(captured.errorMessage || `${targetMethod} failed`);
    if (typeof captured.error?.code === 'string') error.code = captured.error.code;
    if (Number.isSafeInteger(captured.error?.errno)) error.errno = captured.error.errno;
    throw error;
  }
  return captured.data;
}

/**
 * `exportDatabase`, served at this dispatch layer instead of worker.js's own
 * handler: that handler calls `db.export()`, which requires a synchronous
 * filesystem the fork does not have. The shim's `exportAsync()` (VACUUM INTO
 * a fresh temp file, read, remove) is the native equivalent. A result larger
 * than the frame cap becomes `sendGuarded`'s bounded error response by
 * design — the out-of-band large-export route is a later host decision.
 *
 * Accepted parity gap: the worker-side cell-read-session guard
 * (`assertCellReadSessionAllowsMethod`) is not consulted here; the host
 * closes read sessions before exporting.
 */
async function handleExportDatabase(messageId) {
  try {
    if (!activeDb) throw new Error('No database initialized');
    const bytes = await activeDb.exportAsync();
    sendGuarded({
      channel: 'rpc',
      content: { kind: 'response', messageId, success: true, data: bytes }
    });
  } catch (error) {
    sendGuarded(frameErrorResponse(nameEngineFailure(error), messageId));
  }
}

// ---------------------------------------------------------------------------
// Shell-originated export-to-path (the out-of-band large-export route)
// ---------------------------------------------------------------------------

/**
 * CONTRACT — pinned verbatim; the Tauri shell's Rust (the only legitimate
 * sender) constructs the request and matches the reply EXACTLY as follows.
 *
 * Request (shell → sidecar), one frame:
 *
 *   { "channel": "shell",
 *     "content": {
 *       "kind": "export",
 *       "messageId": <string|number>,
 *       "method": "exportDatabase" | "exportTable",
 *       "tempPath": <string>,             // shell-owned fresh path; must not exist
 *       "stage": {dev, ino} | null,       // tempPath's folder as the shell's own
 *                                         //   descriptor reports it, as decimal
 *                                         //   strings; null on Windows only
 *       "args": <array>                   // exportTable's positional worker args;
 *     } }                                 //   omitted/ignored for exportDatabase
 *
 * Reply (sidecar → shell), one small frame — the export BYTES never cross
 * the pipe, only this path-sized result does:
 *
 *   { "channel": "shell",
 *     "content": {
 *       "kind": "export-result",
 *       "messageId": <echoed>,
 *       "success": true,  "bytesWritten": <number>,
 *       "fileDev": <string>, "fileIno": <string> } }             on success
 *                                         // the file this process made, as the
 *                                         //   runtime reports it (a number, as a
 *                                         //   decimal string); only when "stage"
 *                                         //   was sent, which on Unix it always is
 *   { ... "success": false, "error": {name, message, code?, errno?} }  on failure
 *
 * SECURITY: `channel:'shell'` is the trust boundary marker. The Rust shell
 * refuses to forward a webview-built shell envelope (its L3 gate), and this
 * dispatch never routes a `{channel:'rpc'}` envelope here — so `tempPath` is
 * always a path the SHELL constructed inside its own 0700 temp directory,
 * never a webview-named one. `args`, by contrast, carries the same
 * webview-authored export options the rpc route already accepts — exportTable
 * treats them as untrusted exactly as it always has.
 *
 * That folder sits in the destination's folder, so whoever can rename entries
 * there can rename it away and put their own folder, or a link, at its name
 * before this runs; written by path, the export would then land in their folder
 * or through their link. So on Unix the file is made only inside the folder
 * `stage` names (export-stage.js `inStagingFolder`). On macOS that folder is named by its
 * identity, `/.vol/<dev>/<ino>` (`folderByIdentity`), which a swap of its name
 * in dest's folder did not redirect in measurement, for this process or for
 * SQLite, which resolves every component of the path VACUUM INTO opens and finds
 * no link along it.
 * Where that does not answer (another system; exFAT, FAT32), this process
 * changes into the folder by its path and then checks the folder it is IN ('.',
 * not the path again) against `stage`; every name after that is relative to
 * that folder, which a rename cannot change. Either way the export file is
 * created there exclusively (O_EXCL: nothing at the name, a link included).
 * exportTable then writes through that descriptor: no window is left.
 * exportDatabase's VACUUM INTO on the path route names the file relative to the
 * folder too, but SQLite turns it into a full path (getcwd, which names this
 * same folder wherever it now is) and opens that: someone who moves the folder
 * and puts a link at its new name between those two steps inside SQLite still
 * redirects the write. That window is SQLite's alone, and a file written
 * elsewhere is noticed (the one made here stays empty, or the name no longer
 * holds it) and the export fails; the bytes may still have been written where
 * the link led. Afterwards the folder at the path must still be the one `stage`
 * names, or the export fails. The reply names the file made here, and the shell
 * publishes only that file. On failure the partial file is the shell's to clean
 * up.
 */
async function handleShellExport(content) {
  const messageId = typeof content?.messageId === 'string' || typeof content?.messageId === 'number'
    ? content.messageId
    : null;
  if (messageId === null) {
    // Nothing to route a reply to; a trusted-sender message without an id is
    // a shell bug, and silence would strand its await.
    console.error('[native-worker] shell export request without a messageId; dropped');
    return;
  }
  try {
    const method = content.method;
    const tempPath = content.tempPath;
    if (method !== 'exportDatabase' && method !== 'exportTable') {
      throw new Error(`unknown shell export method ${JSON.stringify(method ?? null)}`);
    }
    if (typeof tempPath !== 'string' || tempPath.length === 0) {
      throw new Error('shell export request carries no tempPath');
    }
    const stage = stagingFolderOf(content);

    // `written`: { bytesWritten, made }, `made` the stat of the file this process
    // created (null on Windows, where it is written by path).
    let written;
    if (method === 'exportDatabase') {
      if (!activeDb) throw new Error('No database initialized');
      if (stage === null) {
        // Windows: by path, as before (see the contract above).
        await activeDb.exportToPath(tempPath);
        written = { bytesWritten: (await tjs.stat(tempPath)).size, made: null };
      } else {
        written = await inStagingFolder(tempPath, stage, (name) => vacuumIntoHere(name), stageFileSystem, path);
      }
    } else {
      if (!Array.isArray(content.args)) {
        throw new Error('shell exportTable request carries no args array');
      }
      // The worker's own exportTable, run in process (its result is bounded
      // by args' maxExportBytes, held briefly here, never framed) — then its
      // chunks land at the shell's temp path. Export first, create the file
      // second: a failed export leaves no file behind. UTF-8 chunks: the file
      // takes each line's bytes as SQLite wrote them, with no string to encode.
      const args = [...content.args];
      args[4] = { ...(args[4] ?? {}), utf8Chunks: true };
      const result = await invokeWorkerMethodInProcess('exportTable', args);
      const chunks = result?.contentChunks;
      if (!Array.isArray(chunks)) {
        throw new Error('exportTable returned no contentChunks array');
      }
      written = stage === null
        ? await writeChunksToPath(tempPath, chunks)
        : await inStagingFolder(tempPath, stage, (name) => writeChunksToPath(name, chunks), stageFileSystem, path);
    }
    const reply = { kind: 'export-result', messageId, success: true, bytesWritten: written.bytesWritten };
    if (stage !== null) {
      // The file this process made, so the shell publishes that file and no other
      // (native.rs ExportStage::publish). As the runtime reports them: numbers,
      // exact below 2^53.
      reply.fileDev = String(written.made.dev);
      reply.fileIno = String(written.made.ino);
    }
    sendGuarded({ channel: 'shell', content: reply });
  } catch (error) {
    sendGuarded({
      channel: 'shell',
      content: {
        kind: 'export-result', messageId, success: false, error: toFrameErrorData(nameEngineFailure(error))
      }
    });
  }
}

// tjs's file system and path module, for export-stage.js.
const stageFileSystem = {
  lstat: (target) => tjs.lstat(target),
  stat: (target) => tjs.stat(target),
  chdir: (target) => tjs.chdir(target),
  cwd: () => tjs.cwd
};

/**
 * VACUUM INTO `name` inside the staging folder (`inStagingFolder`): the file is
 * made there first, exclusively (a link or anything else at the name refuses), and
 * SQLite writes into that empty file. Returns its size and stat, read through the
 * file made here after the write; refuses when that file is not what SQLite wrote.
 */
async function vacuumIntoHere(name) {
  // 0644 before the umask: the mode SQLite gives a database file it creates
  // (SQLITE_DEFAULT_FILE_PERMISSIONS), so the export has the mode a VACUUM INTO
  // of a new path gave it.
  const handle = await tjs.open(name, 'wx+', 0o644);
  try {
    await activeDb.exportToPath(name);
    // Identified through the file made here once SQLite has written it, never while
    // it is empty: FAT32 and exFAT give an empty file a stand-in inode number and its
    // own only once it holds data (measured).
    const written = await handle.stat();
    const there = await tjs.lstat(name);
    if (there.dev !== written.dev || there.ino !== written.ino || written.size === 0) {
      throw new Error('the export file was replaced while it was written');
    }
    return { bytesWritten: written.size, made: written };
  } finally {
    await handle.close();
  }
}

/**
 * Create `tempPath` and append each export chunk (strings, or UTF-8 bytes
 * for CSV and JSON). Returns the total bytes written and the stat of the file
 * it created, taken after the write.
 * `'wx'` = O_EXCL create: a pre-existing file at the shell's fresh temp path
 * is a protocol violation and fails closed rather than being truncated.
 * No sync here: the shell (native.rs ExportStage::publish, move_atomically on
 * Windows) syncs this file before it renames it into place and the folder
 * after, and nothing is published before that
 * (the_shell_syncs_what_it_renames_into_place pins it). A sync here was a
 * second full flush of the same file, 4-7 ms an export.
 */
async function writeChunksToPath(tempPath, chunks) {
  const handle = await tjs.open(tempPath, 'wx');
  let bytesWritten = 0;
  let failure = null;
  try {
    const encoder = new TextEncoder();
    for (const chunk of chunks) {
      let view;
      if (typeof chunk === 'string') view = encoder.encode(chunk);
      else if (chunk instanceof Uint8Array) view = chunk;
      else throw new Error(`exportTable produced an unwritable chunk (${typeof chunk})`);
      // pos omitted → current file offset; loop on the returned count so a
      // short write can never silently truncate the export.
      while (view.length > 0) {
        const wrote = await handle.write(view);
        if (!Number.isInteger(wrote) || wrote <= 0) {
          throw new Error(`short write to export temp file (wrote ${wrote})`);
        }
        bytesWritten += wrote;
        view = view.subarray(wrote);
      }
    }
    // Identified once it holds the bytes (see vacuumIntoHere).
    return { bytesWritten, made: await handle.stat() };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      await handle.close();
    } catch (closeError) {
      // Never mask the original failure with a close failure; a close failure
      // after clean writes IS the caller's error, though.
      if (failure === null) throw closeError;
      console.error(
        `[native-worker] failed to close export temp file: ${closeError?.message ?? closeError}`
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Transfers: values larger than one frame (native-transfer.js)
// ---------------------------------------------------------------------------

/**
 * CONTRACT — the page half is exchangeNativeCall in native-transfer.js.
 *
 *   push    invoke nativeTransfer ['push', id, index, parts, length, piece]
 *           -> response { id, index }        (request pieces, in order)
 *   invoke  { kind:'invoke', messageId, targetMethod, payloadTransfer:{id, length, parts} }
 *           -> the method runs on the assembled payload, for
 *              REQUEST_TRANSFER_METHODS only, or nothing runs
 *   answer  { kind:'transfer', messageId, transfer:{id, length, parts} }
 *           (REPLY_TRANSFER_METHODS: the write is held in a savepoint)
 *   pull    invoke nativeTransfer ['pull', id, index] -> response { id, index, piece }
 *   commit  invoke nativeTransfer ['commit', id] -> response { id, committed:true }
 *           (RELEASE; idempotent for the last committed id). A transfer that
 *           is not open is refused with error.code ERR_NATIVE_TRANSFER_ROLLED_BACK
 *           when this sidecar rolled it back, else ERR_NATIVE_TRANSFER_UNKNOWN
 *
 * At most one transfer is open per connection: a request being assembled or
 * an answer being pulled, never both, and its memory is freed when it
 * completes, when any frame arrives that does not continue it, or with the
 * process. A parked answer that does not complete takes its write back with
 * it (abandonOpenTransfer), so no write stays in the session without the
 * history the page records to undo it. Pieces name no path and carry no SQL:
 * a short id, counts and opaque JSON text, decoded with the frame codec and
 * handed to the very method the real envelope names, which the shell's
 * layer 3 has already admitted.
 */

/** The outer savepoint a reply-transfer write runs inside. */
const REPLY_SAVEPOINT = 'native_host_reply';

/**
 * The open transfer, or null:
 *   { kind: 'request', id, length, parts, pieces: string[], units, structure }
 *   { kind: 'reply', id, text, bounds, nextIndex, startedTxn }
 */
let openTransfer = null;
/**
 * The answer transfers this sidecar last committed and last rolled back.
 * Facts about ids that are never reused (reply_<n>), kept until a later
 * transfer replaces them, whatever frames arrive in between: a commit retried
 * after its first answer was lost is told what happened. For an id it no
 * longer remembers, the sidecar says it does not know, never that it rolled
 * the write back.
 */
let lastCommittedReplyId = null;
let lastAbandonedReplyId = null;
let replySequence = 0;

/** The worker's own correlation-id rule (worker.js onmessage); it drops anything else. */
const isWorkerMessageId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 256;

/**
 * Take back everything since the reply savepoint. Throws when SQLite refuses.
 * True when it went back to the savepoint itself, in the transaction the
 * write ran in: the connection is then where the write found it.
 */
function rollbackReplySavepoint(startedTxn) {
  // An abort-class failure (SQLITE_FULL, IOERR, the query deadline's
  // INTERRUPT) already rolled the whole transaction back, savepoint included.
  if (!activeDb?.inTransaction) return false;
  if (startedTxn) {
    activeDb.run('ROLLBACK');
    return false;
  }
  activeDb.run(`ROLLBACK TO ${REPLY_SAVEPOINT}`);
  activeDb.run(`RELEASE ${REPLY_SAVEPOINT}`);
  return true;
}

/**
 * The write whose answer did not complete must not stay: roll it back, and if
 * SQLite refuses that, the whole session (the page's reconcile probe then
 * finds autocommit and resets its history). If even that fails, nothing in
 * this process can take the write back, so the process ends: an uncommitted
 * transaction never outlives it, and the shell fans the death out. True only
 * when the write went back to its reply savepoint (rollbackReplySavepoint).
 */
function discardParkedWrite(startedTxn, why) {
  try {
    return rollbackReplySavepoint(startedTxn);
  } catch (error) {
    console.error(`[native-worker] rolling back ${why} failed: ${error?.message ?? error}`);
  }
  try {
    if (activeDb?.inTransaction) activeDb.run('ROLLBACK');
    return false;
  } catch (error) {
    console.error(
      `[native-worker] rolling the session back failed too: ${error?.message ?? error}; ` +
      `exiting (code ${EXIT_TRANSPORT_FATAL}) so the write cannot outlive its history`
    );
  }
  tjs.exit(EXIT_TRANSPORT_FATAL);
}

/** End the open transfer without completing it: free it, and take a parked write back. */
function abandonOpenTransfer() {
  const transfer = openTransfer;
  openTransfer = null;
  if (transfer?.kind !== 'reply') return;
  discardParkedWrite(transfer.startedTxn, 'a write whose answer was not taken');
  lastAbandonedReplyId = transfer.id;
}

/** Whether `content` is the next frame of `transfer`. */
function continuesOpenTransfer(transfer, content) {
  if (content?.kind !== 'invoke') return false;
  if (content.targetMethod === NATIVE_TRANSFER_METHOD) {
    const [op, id, index] = Array.isArray(content.payload) ? content.payload : [];
    if (id !== transfer.id) return false;
    if (transfer.kind === 'request') return op === 'push' && index === transfer.pieces.length && index > 0;
    if (op === 'pull') return index === transfer.nextIndex && index < transfer.bounds.length - 1;
    return op === 'commit' && transfer.nextIndex === transfer.bounds.length - 1;
  }
  return transfer.kind === 'request' && content.payloadTransfer?.id === transfer.id;
}

/** One nativeTransfer frame (dispatchFrame has already ended any transfer it does not continue). */
function handleTransferOp(content) {
  const { messageId, payload } = content;
  const answer = (data) => sendGuarded({ channel: 'rpc', content: { kind: 'response', messageId, success: true, data } });
  const refuse = (message, code) => {
    const error = new Error(message);
    if (code !== undefined) error.code = code;
    sendGuarded(frameErrorResponse(error, messageId));
  };
  // What became of a transfer that is not open, as far as this sidecar knows.
  const notOpen = (id) => (id === lastAbandonedReplyId
    ? refuse(`Native transfer ${id} is not open; the write it carried was rolled back`, NATIVE_TRANSFER_ROLLED_BACK)
    : refuse(
      `Native transfer ${id} is not open, and this sidecar cannot tell whether the write it carried ` +
      'was committed or rolled back', NATIVE_TRANSFER_UNKNOWN));
  if (!Array.isArray(payload)) return refuse('nativeTransfer payload must be an array');
  const [op, id] = payload;
  if (!isTransferId(id)) return refuse('nativeTransfer needs a transfer id');

  if (op === 'push') {
    const [, , index, parts, length, piece] = payload;
    if (!Number.isSafeInteger(length) || length < 1 || length > MAX_NATIVE_TRANSFER_UNITS
      || !Number.isSafeInteger(parts) || parts < 1 || parts > length
      || !Number.isSafeInteger(index) || index < 0 || index >= parts
      // Counted as the shell's gate counts it: the piece as it crossed, its
      // codec escape of a leading `~` included (native-transfer.js).
      || typeof piece !== 'string' || piece.length === 0 || wirePieceUnits(piece) > TRANSFER_PIECE_UNITS) {
      openTransfer = null;
      return refuse(`Native transfer ${id}: malformed request piece; the request was discarded`);
    }
    if (index === 0) {
      // A request too short to reach the budget is not counted (null).
      const structure = maxTransferStructureBytes(length) <= MAX_NATIVE_TRANSFER_STRUCTURE_BYTES
        ? null
        : createTransferStructureCounter();
      openTransfer = { kind: 'request', id, length, parts, pieces: [], units: 0, structure };
    }
    const transfer = openTransfer;
    if (transfer?.kind !== 'request' || transfer.id !== id || transfer.pieces.length !== index
      || transfer.length !== length || transfer.parts !== parts || transfer.units + piece.length > length) {
      openTransfer = null;
      return refuse(`Native transfer ${id}: request piece ${index + 1} is out of order; the request was discarded`);
    }
    // Counted before the piece is kept: past the budget, nothing of the
    // request is held, joined or parsed (native-transfer.js WHAT A TRANSFER
    // COSTS ONCE PARSED).
    const structureBytes = transfer.structure?.add(piece) ?? 0;
    if (structureBytes > MAX_NATIVE_TRANSFER_STRUCTURE_BYTES) {
      openTransfer = null;
      return refuse(
        `This request holds more than the native engine decodes at once: by piece ${index + 1} of ${parts}, about ` +
        `${structureBytes} bytes of objects, arrays and values once parsed, over the ` +
        `${MAX_NATIVE_TRANSFER_STRUCTURE_BYTES}-byte limit. Nothing ran; change fewer cells or rows at a time.`,
        NATIVE_TRANSFER_TOO_COMPLEX
      );
    }
    transfer.pieces.push(piece);
    transfer.units += piece.length;
    return answer({ id, index });
  }

  if (op === 'pull') {
    const transfer = openTransfer;
    if (transfer?.kind !== 'reply' || transfer.id !== id) return notOpen(id);
    const index = transfer.nextIndex;
    transfer.nextIndex += 1;
    return answer({ id, index, piece: transfer.text.slice(transfer.bounds[index], transfer.bounds[index + 1]) });
  }

  if (op === 'commit') {
    const transfer = openTransfer;
    if (transfer?.kind === 'reply' && transfer.id === id) {
      openTransfer = null;
      if (!activeDb?.inTransaction) {
        // The engine rolled the whole transaction back underneath it.
        lastAbandonedReplyId = id;
        return notOpen(id);
      }
      try {
        activeDb.run(`RELEASE ${REPLY_SAVEPOINT}`);
      } catch (error) {
        // RELEASE fails only when it is the COMMIT of a transaction this
        // savepoint began (busy): nothing of the write may stay.
        discardParkedWrite(transfer.startedTxn, 'a write whose commit failed');
        lastAbandonedReplyId = id;
        return refuse(
          `Committing native transfer ${id} failed (${error?.message ?? error}); the write was rolled back`,
          NATIVE_TRANSFER_ROLLED_BACK
        );
      }
      lastCommittedReplyId = id;
      return answer({ id, committed: true });
    }
    if (transfer === null && id === lastCommittedReplyId) return answer({ id, committed: true });
    return notOpen(id);
  }

  return refuse(`unknown nativeTransfer operation ${JSON.stringify(op ?? null).slice(0, 64)}`);
}

/** The assembled payload an invoke names in place of `payload`; consumes the open request. */
function takeAssembledPayload(content) {
  const transfer = openTransfer;
  openTransfer = null;
  const reference = content.payloadTransfer;
  if (!REQUEST_TRANSFER_METHODS.has(content.targetMethod)) {
    throw new Error(`${String(content.targetMethod).slice(0, 64)} cannot take its payload in pieces; nothing ran`);
  }
  if (transfer?.kind !== 'request' || reference?.id !== transfer.id || reference.length !== transfer.length
    || reference.parts !== transfer.parts || transfer.pieces.length !== transfer.parts
    || transfer.units !== transfer.length) {
    throw new Error(`The pieces of this ${content.targetMethod} request did not all arrive; nothing ran`);
  }
  // A decoded Error marker is a new Error, and its backtrace (ten frames of
  // bundle paths: 2.2 KB an Error measured, against 230 bytes without) is in
  // no text the structure count read. A page's Error carries no stack worth
  // keeping, so the decode records none.
  const stackTraceLimit = Error.stackTraceLimit;
  Error.stackTraceLimit = 0;
  let payload;
  try {
    payload = decodeTransferText(transfer.pieces.join(''));
  } finally {
    Error.stackTraceLimit = stackTraceLimit;
  }
  if (!Array.isArray(payload)) throw new Error(`${content.targetMethod}: an assembled payload must be an array`);
  return payload;
}

/**
 * Run one of REPLY_TRANSFER_METHODS inside an outer savepoint. An answer that
 * fits one frame is released and sent as always. A larger one is parked with
 * the savepoint still open and announced as a transfer; the page's commit
 * releases it, and anything else rolls it back. A failure rolls the outer
 * savepoint back and forwards the worker's response content as it is
 * (errorMessage and the typed refusal data the host rebuilds).
 */
async function runWithReplyTransfer(content) {
  const { messageId, targetMethod } = content;
  const startedTxn = !activeDb.inTransaction;
  activeDb.run(`SAVEPOINT ${REPLY_SAVEPOINT}`);
  replyTransfer = { measured: null };
  let captured;
  let measured;
  try {
    captured = await captureWorkerResponse(targetMethod, content.payload);
  } catch (error) {
    discardParkedWrite(startedTxn, `a ${targetMethod} that posted no answer`);
    throw error;
  } finally {
    measured = replyTransfer?.measured ?? null;
    replyTransfer = null;
  }
  if (captured.success !== true) {
    // Back at the reply savepoint, the connection is where the failed write
    // found it, so the key order the worker had read before the write holds
    // again when the write failed at statement level (worker.js
    // keyOrderAfterSavepointRollback). Every other take-back drops it: the
    // abandon, commit and send failures below, and a whole-session ROLLBACK.
    if (discardParkedWrite(startedTxn, `a failed ${targetMethod}`)) {
      globalThis.__sqliteExplorerKeyOrderAfterSavepointRollback?.();
    }
    sendGuarded({ channel: 'rpc', content: { ...captured, messageId } });
    return;
  }

  // Until it is released, handed to the open transfer or rolled back, the
  // write is parked here, and a failure below must take it back: no later
  // frame would, since no transfer is open (a thrown null, QuickJS out of
  // memory encoding the answer, included).
  let parked = true;
  try {
    const reused = measured?.data === captured.data ? measured : null;
    const text = reused ? reused.text : encodeTransferText(captured.data);
    const structureBytes = reused ? reused.structureBytes
      : maxTransferStructureBytes(text.length) <= MAX_NATIVE_TRANSFER_STRUCTURE_BYTES ? null : transferStructureBytes(text);
    if (structureBytes !== null && structureBytes > MAX_NATIVE_TRANSFER_STRUCTURE_BYTES) {
      // worker.js refuses this by name first (assertWriteAnswerFits); a backstop.
      parked = false;
      discardParkedWrite(startedTxn, `a ${targetMethod} whose answer is over the structure limit`);
      throw new Error(
        `${targetMethod} needs about ${structureBytes} bytes of native engine memory to decode the values undo ` +
        `restores, over the ${MAX_NATIVE_TRANSFER_STRUCTURE_BYTES}-byte limit of one native engine request. Nothing was changed.`
      );
    }
    // An answer that fits one frame is sent as the frame of the text
    // measureReply already encoded (frame-codec.js encodeResponseFrame: byte
    // for byte what encodeFrame writes), sized before the write is released,
    // rather than encoded twice more: for a 10,000-cell answer (2.3 M units),
    // 5 ms instead of 100 in QuickJS.
    let frame = null;
    // Characters never outnumber bytes, so a longer text cannot fit a frame.
    if (text.length <= MAX_FRAME_BYTES) {
      try {
        frame = encodeResponseFrame(messageId, text);
      } catch (error) {
        if (!(isNativeFrameError(error) && error.code === NATIVE_FRAME_TOO_LARGE)) {
          parked = false;
          discardParkedWrite(startedTxn, `a ${targetMethod} whose answer could not be encoded`);
          throw error;
        }
      }
    }
    if (frame !== null) {
      try {
        activeDb.run(`RELEASE ${REPLY_SAVEPOINT}`);
        parked = false;
      } catch (error) {
        parked = false;
        discardParkedWrite(startedTxn, `a ${targetMethod} whose release failed`);
        throw error;
      }
      transport.postFrame(frame);
      return;
    }
    if (text.length > MAX_NATIVE_TRANSFER_UNITS) {
      // worker.js refuses this by name first (assertWriteAnswerFits); a backstop.
      parked = false;
      discardParkedWrite(startedTxn, `a ${targetMethod} whose answer is over the transfer limit`);
      throw new Error(
        `${targetMethod} needs ${text.length} encoded characters to return the values undo restores, over the ` +
        `${MAX_NATIVE_TRANSFER_UNITS}-character limit of one native engine answer. Nothing was changed.`
      );
    }
    const id = `reply_${++replySequence}`;
    const bounds = transferPieceBounds(text);
    openTransfer = { kind: 'reply', id, text, bounds, nextIndex: 0, startedTxn };
    parked = false;
    sendGuarded({
      channel: 'rpc',
      content: { kind: 'transfer', messageId, transfer: { id, length: text.length, parts: bounds.length - 1 } }
    });
  } catch (error) {
    if (parked) discardParkedWrite(startedTxn, `a ${targetMethod} whose answer could not be sent`);
    throw error;
  }
}

/**
 * The most the `nativeSession` runConsoleInFrame sends after a console answer
 * encodes to: two booleans and, after a failed COMMIT, its error data (a name
 * and a message toFrameErrorData bounds at 512 characters, six bytes each at
 * most, a code and an errno). The answer is measured with this room kept, so
 * answer and session always fit one frame together.
 */
const NATIVE_SESSION_RESERVE_BYTES = 8192;

/**
 * runConsole in one frame, whatever the host asked of it (desktop-host.js
 * runConsole). Its answer is sent as the text worker.js measured it as
 * (consoleReply), and a run on a writable database carries its session
 * transaction with it: `options.nativeSession = { begin }` asks for what the
 * host used to send as three more round trips around the run. `begin` is the
 * host's "no session transaction is open" (its beganForThisRun):
 *
 *   - before the run, a BEGIN when none is open; an open one is adopted, as
 *     the host's BEGIN adopted one ("cannot start a transaction within a
 *     transaction"), without asking SQLite to refuse it;
 *   - after it, `inTransaction` (sqlite3_get_autocommit) in place of the
 *     host's probe, a BEGIN that failed exactly when a transaction was open;
 *   - and when `begin` was asked and the run changed nothing, the COMMIT of the
 *     transaction still open (the host's endSessionTxn after its probe).
 *
 * The answer's content carries `nativeSession: { open }` (and `commitError`
 * when that COMMIT failed), on a refusal too, so the host's flag is always the
 * engine's state after the frame. No statement runs here that the host did not
 * already send as runQuery, and none on a read-only connection, where runQuery
 * refuses them: such a request is refused before anything runs. A payload that
 * is not this shape is the worker's to answer, unchanged.
 */
async function runConsoleInFrame(content) {
  const { messageId } = content;
  const [sql, options, ...rest] = content.payload;
  const session = isPlainOptions(options) ? options.nativeSession : undefined;
  let args = content.payload;
  if (session !== undefined) {
    const keys = isPlainOptions(session) ? Object.keys(session) : null;
    if (keys === null || keys.length !== 1 || typeof session.begin !== 'boolean') {
      sendGuarded(frameErrorResponse(new Error('runConsole nativeSession must be { begin: boolean }'), messageId));
      return;
    }
    if (activeDb.isReadOnly) {
      sendGuarded(frameErrorResponse(new Error(
        'The console session transaction is unavailable because the database is read-only'
      ), messageId));
      return;
    }
    // The worker's guard first, as it met the host's BEGIN (a runQuery): with
    // a cell read snapshot open, nothing runs and no state is reported, so the
    // host keeps its flag (the snapshot's own savepoint is not the session's).
    try {
      globalThis.__sqliteExplorerAssertMethodAllowed?.('runQuery');
    } catch (error) {
      sendGuarded(frameErrorResponse(nameEngineFailure(error), messageId));
      return;
    }
    const { nativeSession: _session, ...runOptions } = options;
    args = [sql, runOptions, ...rest];
  }
  const sessionState = () => ({ open: activeDb?.inTransaction === true });

  consoleReply = { reserveBytes: session === undefined ? 0 : NATIVE_SESSION_RESERVE_BYTES, measured: null };
  let captured;
  let measured;
  // Whether this frame's BEGIN ran: only a transaction it began is its to
  // commit. One already open is someone else's (a change whose own frame
  // opened the session, desktop-host.js callMutationGuarded inSession), and
  // committing it would write that change to the file before any Save.
  let began = false;
  try {
    if (session?.begin === true && !activeDb.inTransaction) {
      activeDb.run('BEGIN');
      began = true;
    }
    // The run's stop channel for the worker (consoleStop), for exactly as long as it runs.
    activeConsoleRun = consoleRuns.get(messageId) ?? null;
    try {
      captured = await captureWorkerResponse('runConsole', args);
    } finally {
      activeConsoleRun = null;
    }
  } catch (error) {
    sendGuarded({
      channel: 'rpc',
      content: {
        ...frameErrorResponse(nameEngineFailure(error), messageId).content,
        ...(session === undefined ? {} : { nativeSession: sessionState() })
      }
    });
    return;
  } finally {
    measured = consoleReply?.measured ?? null;
    consoleReply = null;
  }

  let nativeSession;
  if (session !== undefined) {
    nativeSession = sessionState();
    if (captured.success === true && began && !captured.data?.mutated && nativeSession.open) {
      try {
        activeDb.run('COMMIT');
        nativeSession = sessionState();
      } catch (error) {
        nativeSession = { ...sessionState(), commitError: toFrameErrorData(error) };
      }
    }
  }
  const more = nativeSession === undefined ? undefined : { nativeSession };
  if (captured.success === true) {
    let frame = null;
    try {
      const parts = measured?.data === captured.data ? measured.parts : encodeConsoleAnswerParts(captured.data);
      frame = encodeResponseFrameParts(messageId, parts, undefined, more);
    } catch {
      // Over the cap (or not encodable): sent the usual way below, which
      // answers with the bounded refusal for the same messageId.
    }
    if (frame !== null) {
      transport.postFrame(frame);
      return;
    }
  }
  sendGuarded({ channel: 'rpc', content: { ...captured, messageId, ...more } });
}

/** A runConsole options object (or its nativeSession) as a plain object. */
const isPlainOptions = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.getPrototypeOf(value) === Object.prototype;

/**
 * A change frame's own session BEGIN (dispatchFrame), as the page's for a
 * change (desktop-host.js beginSessionForChange, src/core/session-transaction.ts):
 * IMMEDIATE, so what the change reads before its first write and the write are
 * one write transaction, and with no lock wait, as the page's
 * (answerChangeSessionBegin):
 * 0.4.1's deferred BEGIN took no lock and never waited, and a BEGIN that waits
 * holds every call queued behind it (a grid read, a Save) through the wait. A
 * lock another program holds refuses it at once; DEFERRED when SQLite refuses
 * it for anything but an open transaction (that lock, query_only), so the
 * change meets the refusal as it always did, with the request's one wait given
 * back to it (watchLockRefusals dropped it on the refusal), as 0.4.1's change
 * had it after its BEGIN.
 */
function beginChangeSession() {
  activeDb.dropLockWait();
  let refusal = null;
  try {
    activeDb.run(CHANGE_SESSION_BEGIN);
  } catch (error) {
    refusal = error;
  } finally {
    activeDb.restoreLockWait();
  }
  if (refusal === null) return;
  if (activeDb.inTransaction) throw refusal;
  activeDb.run(CHANGE_SESSION_BEGIN_DEFERRED);
}

/**
 * SQLite's two refusals of a change's BEGIN IMMEDIATE that the deferred BEGIN
 * does not share, as the worker words them (core/native/sqlite-errors.js): the
 * write lock another program holds (SQLITE_BUSY) and a connection that may not
 * write (SQLITE_READONLY, query_only). Tested only against that fixed
 * literal's own answer.
 */
const IMMEDIATE_REFUSED_FOR_ITS_LOCK = /database is locked|attempt to write a readonly database/i;

/**
 * The page's session BEGIN for a change (desktop-host.js beginSessionForChange,
 * a runQuery of CHANGE_SESSION_BEGIN), answered in its one frame with the
 * fallback inside, as the frame's own (beginChangeSession). The page sends one
 * BEGIN, as 0.4.1 did, so nothing it issues meanwhile (a second change, a Save,
 * a console run) can run between an IMMEDIATE refused for its lock and the
 * DEFERRED behind it, nor open the session ahead of the change that asked.
 *
 * - A transaction already open: the worker runs 0.4.1's BEGIN, whose nesting
 *   refusal the page adopts. A nested BEGIN IMMEDIATE asks for the write lock
 *   before SQLite looks for the open transaction (OP_Transaction), so under
 *   another program's lock it answered "database is locked" instead.
 * - Otherwise IMMEDIATE with no lock wait. Refused for its lock with none
 *   open, the request's wait is given back and DEFERRED answers in its place,
 *   so the change meets the lock itself, as on 0.4.1. Any other refusal (the
 *   worker's own) is the answer, as 0.4.1's BEGIN met it.
 */
async function answerChangeSessionBegin(content) {
  const [, ...rest] = content.payload;
  let answer;
  if (activeDb.inTransaction) {
    answer = await captureWorkerResponse('runQuery', ['BEGIN', ...rest]);
  } else {
    activeDb.dropLockWait();
    try {
      answer = await captureWorkerResponse('runQuery', content.payload);
    } finally {
      activeDb.restoreLockWait();
    }
    if (answer.success !== true && !activeDb.inTransaction
      && IMMEDIATE_REFUSED_FOR_ITS_LOCK.test(String(answer.errorMessage ?? ''))) {
      answer = await captureWorkerResponse('runQuery', [CHANGE_SESSION_BEGIN_DEFERRED, ...rest]);
    }
  }
  sendGuarded({ channel: 'rpc', content: { ...answer, messageId: content.messageId } });
}

// Dispatch: shell-originated messages are routed to the shell-export handler
// (and ONLY messages already marked `channel:'shell'` — an rpc envelope can
// never become a shell export, whatever its content claims); exportDatabase
// invokes are intercepted; everything else flows to the unchanged worker
// method layer (its `self.onmessage` assignment — the globalThis read below).
// Async (and try/caught) so no malformed envelope or handler failure can
// throw synchronously into the transport's read loop — a dispatch-level
// failure answers in band instead. worker.js has registered its onmessage by
// the time any frame can arrive: native-entry.js imports it before calling
// transport.start().
async function dispatchFrame(event) {
  const envelope = event?.data;
  try {
    // A sidecar started unbound reads the shell's bind first, and once: any
    // other first frame, or a second bind, is a shell bug and ends the process
    // (the shell then sees EOF and starts one bound by its argv).
    if (envelope?.channel === 'shell' && envelope.content?.kind === 'bind') {
      if (startedUnbound && boundPath === null && bindFromShell(envelope.content)) return;
      console.error('[native-worker] refusing a bind: this sidecar is bound already, was bound by its argv, or the bind is malformed');
      tjs.exit(EXIT_USAGE);
    }
    if (boundPath === null) {
      console.error('[native-worker] a frame before the shell bound this sidecar; exiting');
      tjs.exit(EXIT_USAGE);
    }
    // Each request gets one lock wait, whichever route serves it.
    activeDb?.restoreLockWait();
    let content = envelope?.channel === 'rpc' ? envelope.content : undefined;
    const transferOp = content?.kind === 'invoke' && content.targetMethod === NATIVE_TRANSFER_METHOD
      ? (Array.isArray(content.payload) ? content.payload[0] : undefined)
      : null;
    // An open transfer survives only the frames that continue it. Any other
    // frame, rpc or shell, ends it BEFORE it runs: a parked write goes back.
    if (openTransfer !== null && !continuesOpenTransfer(openTransfer, content)) abandonOpenTransfer();
    if (envelope?.channel === 'shell') {
      if (envelope.content?.kind === 'export') {
        await handleShellExport(envelope.content);
      } else {
        // Trusted sender, unknown kind: version skew. There is no defined
        // reply shape for it, so say so where the shell's logs can see it.
        console.error(
          `[native-worker] unknown shell message kind ${JSON.stringify(envelope.content?.kind ?? null)}; dropped`
        );
      }
      return;
    }
    if (transferOp !== null) {
      if (!isWorkerMessageId(content.messageId)) {
        console.warn('[native-worker] nativeTransfer frame with an invalid correlation ID; dropped');
        return;
      }
      handleTransferOp(content);
      return;
    }
    if (content?.kind === 'invoke' && content.payloadTransfer !== undefined) {
      content = {
        kind: 'invoke',
        messageId: content.messageId,
        targetMethod: content.targetMethod,
        payload: takeAssembledPayload(content),
        ...(content.inSession === true ? { inSession: true } : {})
      };
      event = { data: { channel: 'rpc', content } };
    }
    // A change the page runs inside its session transaction (desktop-host.js
    // callMutationGuarded) opens one when none is open, here in its own frame:
    // a console run or a Save the page queued before it may have ended the
    // transaction its BEGIN opened, and a change run with none open is written
    // to the file at once, before any Save. It begins as the page's does
    // (beginChangeSession).
    if (content?.kind === 'invoke' && content.inSession === true && activeDb !== null
      && !activeDb.isReadOnly && !activeDb.inTransaction) {
      beginChangeSession();
    }
    if (content?.kind === 'invoke' && content.targetMethod === 'exportDatabase') {
      await handleExportDatabase(content.messageId);
      return;
    }
    if (content?.kind === 'invoke' && REPLY_TRANSFER_METHODS.has(content.targetMethod) && activeDb !== null
      && isWorkerMessageId(content.messageId) && Array.isArray(content.payload)) {
      await runWithReplyTransfer(content);
      return;
    }
    if (content?.kind === 'invoke' && content.targetMethod === 'runConsole' && activeDb !== null
      && isWorkerMessageId(content.messageId) && Array.isArray(content.payload)) {
      await runConsoleInFrame(content);
      return;
    }
    if (content?.kind === 'invoke' && content.targetMethod === 'runQuery' && activeDb !== null
      && isWorkerMessageId(content.messageId) && Array.isArray(content.payload)
      && content.payload[0] === CHANGE_SESSION_BEGIN) {
      await answerChangeSessionBegin(content);
      return;
    }
    await globalThis.onmessage?.(event);
  } catch (error) {
    sendGuarded(frameErrorResponse(nameEngineFailure(error), messageIdOf(envelope)));
  }
}

// ---------------------------------------------------------------------------
// Console stop (src/core/console-stop.ts)
// ---------------------------------------------------------------------------

/**
 * The console runs this sidecar has received and not yet finished, by
 * messageId: registered as each frame arrives (transport.onmessage), before it
 * waits for its turn, so a stop also finds a run that has not started, and
 * forgotten when its dispatch ends. A stop naming any other id finds nothing
 * and answers 'idle': a stop that arrives after its run ended cannot touch
 * the run after it, whose id is another.
 * @type {Map<string, { controller: AbortController, statement: number, stopped: boolean }>}
 */
const consoleRuns = new Map();
/** The run whose runConsole the worker is executing (runConsoleInFrame). */
let activeConsoleRun = null;

/** worker.js consoleStopControl's native channel: the run in the frame now, or null. */
function consoleStop() {
  const run = activeConsoleRun;
  if (run === null) return null;
  return {
    signal: run.controller.signal,
    get stopped() { return run.stopped; },
    pending() { return run.stopped; },
    publish(statementClass) { run.statement = statementClass; },
    poll() { return run.stopped; }
  };
}

/** Grant a stop: the statement on the thread pool is interrupted, and the run ends at its next check. */
function stopConsoleRun(run) {
  if (run.stopped) return;
  run.stopped = true;
  run.controller.abort();
}

/**
 * A shell-originated stop, `{channel:'shell', content:{kind:'stop-console',
 * messageId, run, force}}` (src-tauri native.rs native_stop_console), answered
 * at once and out of band: frameChain would hold it behind the very statement
 * it is meant to stop. That statement runs on the runtime's thread pool
 * (sqljs-shim.js materializeAsync), so this thread reads the request
 * meanwhile, and the worker's own code, which publishes each statement's class
 * before it runs it, is never running when this does. True when the frame was
 * one; anything else is left to the chain.
 */
function answerConsoleStop(envelope) {
  if (envelope?.channel !== 'shell' || envelope.content?.kind !== 'stop-console') return false;
  const { messageId, run: runId, force } = envelope.content;
  if (typeof messageId !== 'string' || !messageId.startsWith('__shell') || !isWorkerMessageId(runId) || typeof force !== 'boolean') {
    // Trusted sender, malformed request: version skew, as for an unknown kind.
    console.error('[native-worker] malformed stop-console request; dropped');
    return true;
  }
  const run = consoleRuns.get(runId);
  let outcome = 'idle';
  if (run !== undefined) {
    const decision = run.stopped ? 'stop' : decideConsoleStop(force ? STOP_FORCE : STOP_IF_SAFE, run.statement);
    if (decision === 'stop') stopConsoleRun(run);
    outcome = decision === 'stop' ? 'stopped' : 'confirm';
  }
  sendGuarded({ channel: 'shell', content: { kind: 'stop-console-result', messageId, outcome } });
  return true;
}

/** Registers an arriving runConsole frame (consoleRuns); its messageId, or null for any other frame. */
function noteConsoleRun(envelope) {
  const content = envelope?.channel === 'rpc' ? envelope.content : undefined;
  if (content?.kind !== 'invoke' || content.targetMethod !== 'runConsole' || !isWorkerMessageId(content.messageId)
    || consoleRuns.has(content.messageId)) return null;
  consoleRuns.set(content.messageId, { controller: new AbortController(), statement: STATEMENT_NONE, stopped: false });
  return content.messageId;
}

// Frames run one at a time, in arrival order, each to completion: what the
// WebAssembly worker gives the page for free, since each of its messages is
// its own task and its handlers wait only on microtasks. The frame reader
// calls onmessage synchronously for every frame a pipe read holds, so without
// this chain the handlers of one read's frames would interleave at their
// awaits: a grid read sent after an edit ran first and showed the old rows,
// two writes' savepoints could cross, and a shell export behind a write
// exported the table as it was before it. Shell frames (the export route)
// queue with the rest: an export is bounded by the shell's 120 s export
// timeout, well inside the 600 s an rpc queued behind it may wait.
let frameChain = Promise.resolve();
transport.onmessage = (event) => {
  // A console stop skips the chain (answerConsoleStop).
  if (answerConsoleStop(event?.data)) return undefined;
  const consoleRunId = noteConsoleRun(event?.data);
  const run = frameChain.then(() => dispatchFrame(event)).finally(() => {
    if (consoleRunId !== null) consoleRuns.delete(consoleRunId);
  });
  frameChain = run.then(() => undefined, () => undefined);
  return run;
};

// ---------------------------------------------------------------------------
// Orphan watchdog
// ---------------------------------------------------------------------------

// stdin EOF is the PRIMARY orphan signal (transport.start() resolving in the
// entry). This poll is the backstop for the write end having been inherited
// by some other process, which would keep the pipe open after the parent
// died: on Unix the ppid changing, on Windows, which never reparents, the
// parent's PID no longer naming a process (parent-watch.js, with its limits).
// Captured at boot: if the parent died even earlier, ppid never changes again
// (and on Windows the watch never arms), and the EOF path is the one that fires.
const bootPpid = tjs.ppid;
const parentGone = createParentWatch({
  windows: path.sep === '\\',
  bootPpid,
  readPpid: () => tjs.ppid,
  kill: (pid, signal) => tjs.kill(pid, signal),
  warn: (message) => console.error(message)
});
let orphanExitStarted = false;
setInterval(() => {
  if (orphanExitStarted) return;
  const gone = parentGone();
  if (gone !== null) {
    orphanExitStarted = true;
    // The code is named in the breadcrumb because an orphan's real wait-status
    // is not reap-able by any surviving relative (Unix reparents it to the OS
    // reaper, launchd/init; on Windows its parent is the process that died) —
    // the log line is the only channel that carries the numeric exit code out.
    console.error(
      `[native-worker] parent process ${bootPpid} vanished without closing ` +
      `stdin (${gone}); exiting (code ${EXIT_ORPHANED})`
    );
    closeDatabaseForExit().finally(() => tjs.exit(EXIT_ORPHANED));
  }
}, PPID_WATCHDOG_INTERVAL_MS);
