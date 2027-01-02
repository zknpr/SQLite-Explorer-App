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

// First: every stack this process builds is formatted without the runtime's
// source-map lookup (plain-stack-traces.js). This module is the first of the
// bundle to run (native-engine-inject.js imports it ahead of the entry).
import './plain-stack-traces.js';
import * as tjsSqlite from 'tjs:sqlite';
import path from 'tjs:path';
import { createShimDatabase } from './sqljs-shim.js';
import { createStdioTransport } from './stdio-transport.js';
import {
  FRAME_CELL_WIRE,
  MAX_FRAME_BYTES,
  NATIVE_FRAME_TOO_LARGE,
  NATIVE_SESSION_LOST_BEFORE_CALL,
  encodeFrame,
  encodeFrameValue,
  encodeResponseFrame,
  encodeResponseFrameParts,
  frameErrorResponse,
  isNativeFrameError,
  toFrameErrorData
} from './frame-codec.js';
import { decodeBoundPathArgument } from './bound-path-argument.js';
import {
  assertOpenedAtItsName,
  assertSameFileAsFirst,
  fileIdentityAt,
  folderByIdentity,
  isPinnedFolder,
  namesPinnedFile,
  openNamedFile,
  parseFolderArgument,
  parseIdentityArgument,
  parsePinnedFolder,
  parsePinnedIdentity
} from './opened-file.js';
import { CONSOLE_LINES_NOT_UTF8, encodeConsoleAnswerParts, readConsoleJsonLines } from './console-json-rows.js';
import { encodePackedPageFrame } from './packed-page-frame.js';
import { createParentWatch } from './parent-watch.js';
import { STATEMENT_NONE, STOP_FORCE, STOP_IF_SAFE, decideConsoleStop } from '../../src/core/console-stop.ts';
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
 * The longest an exit waits for the statement it has just interrupted to let go
 * of the connection (closeDatabaseForExit). Within the two seconds the shell
 * waits before it kills the sidecar (native.rs SHUTDOWN_WAIT), with room for the
 * rollback after it.
 */
const EXIT_INTERRUPT_WAIT_MS = 1000;

/**
 * busy_timeout for the sidecar's connection, in milliseconds. With SQLite's
 * default of 0, any lock another process held at the wrong moment failed the
 * request outright: a Save's COMMIT while a reader had the file open, a page
 * read during another writer's commit. 600 ms rides out the short locks such
 * programs normally take. The shim spends it once per request
 * (restoreLockWait, called below as each message arrives), because a
 * sleeping busy handler is not interrupted by the query deadline.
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
if (!startedUnbound && ((args.length !== 3 && args.length !== 4) || args[0] === '' || (args[1] !== 'ro' && args[1] !== 'rw')
  || parseIdentityArgument(args[2]) === null || (args.length === 4 && parseFolderArgument(args[3]) === null))) {
  console.error(
    `[native-worker] bad argv ${JSON.stringify(args)}; ` +
    `usage: tjs run native-worker-desktop.js <dbPath> ro|rw --identity=<dev>:<ino> [--folder=<dev>:<ino>], or ${UNBOUND_ARGUMENT}`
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
/**
 * The folder the shell found the file in (native.rs admit_file), when it pinned
 * one: the database is opened through it by its identity where the system can
 * name a folder so (`databaseOpenPath`), and SQLite then names the journals
 * under that too.
 */
let pinnedFolder = null;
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
  pinnedFolder = args.length === 4 ? parseFolderArgument(args[3]) : null;
}

/**
 * The shell's bind, for a sidecar started `--unbound`: `{ channel: 'shell',
 * content: { kind: 'bind', path, mode, identity, folder } }`, the first frame it reads and the
 * only one. `path` is the canonical path the shell resolved, allowlisted and
 * pinned (native.rs open_inner, as for the argv it would have spawned with),
 * taken as the argv path is: compared by exact string equality, never
 * normalised here; `mode` is `ro` or `rw`; `identity` the pin, as the argv's
 * `--identity=`; `folder` the database's folder as the argv's `--folder=`, or null
 * where the shell pinned none. Only the shell writes this
 * process's stdin, and it never forwards a page's envelope that is not
 * channel 'rpc' (gate_envelope). True when the frame bound the process.
 */
function bindFromShell(content) {
  const { path, mode, identity, folder } = content ?? {};
  if (typeof path !== 'string' || path === '' || path.includes('\0') || (mode !== 'ro' && mode !== 'rw')) return false;
  const pinned = parsePinnedIdentity(identity);
  if (pinned === null) return false;
  const pinnedIn = folder === null || folder === undefined ? null : parsePinnedFolder(folder);
  if (pinnedIn === null && folder !== null && folder !== undefined) return false;
  boundPath = path;
  boundReadOnly = mode === 'ro';
  pinnedIdentity = pinned;
  pinnedFolder = pinnedIn;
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
 * Whether this process checks which file its open reached (opened-file.js
 * `openNamedFile`, from the runtime's tjs:sqlite `mainFileIdentity`): Unix. On
 * Windows the shell holds the pinned file at its name instead, with a handle it
 * takes for each frame on which this process may open the file (native.rs PinHold).
 */
const checksOpenedFile = path.sep !== '\\';

const { Database } = tjsSqlite;
/**
 * The runtime's folder pin (pinFolder), where it has one and the system is not
 * macOS: a database opened at a name inside a pinned folder is reached, with its
 * journals, through the folder's descriptor (`databaseOpenPath`). Null in a
 * runtime without it. On macOS the sidecar does not open the database's folder
 * itself: for a folder the system's privacy settings guard (Documents, Desktop)
 * that open asks the user for access to the whole folder, where opening the
 * picked file in it does not (measured). There the folder is named by its
 * identity instead (`databaseOpenPath`'s second route).
 */
const onMacOS = /** @type {any} */ (globalThis).navigator?.userAgentData?.platform === 'macOS';
const pinFolder = !onMacOS && typeof tjsSqlite.pinFolder === 'function' ? tjsSqlite.pinFolder : null;
/**
 * The runtime's folder flush map (mapFolderFlush), where it has one: SQLite
 * flushes the folder of a journal it has just made by opening the folder by
 * name, which for a database opened inside its folder's identity name is that
 * name. Mapped, the flush opens the folder's path instead, by name and
 * read-only, as for a database opened at its path (`databaseOpenPath`). Null in
 * a runtime without it.
 */
const mapFolderFlush = typeof tjsSqlite.mapFolderFlush === 'function' ? tjsSqlite.mapFolderFlush : null;
/**
 * The runtime's identity hold (pinFolderByIdentity), where it has one and the
 * system is macOS: SQLite opens a database at a name inside the held folder by
 * that name and keeps it (PRAGMA database_list, the journal names it derives),
 * and opens, looks up and removes it and its journals through the folder's
 * identity name; its flush of a journal's folder opens the folder by its path
 * (`databaseOpenPath`). Null in a runtime without it.
 */
const pinFolderByIdentity = onMacOS && typeof tjsSqlite.pinFolderByIdentity === 'function'
  ? tjsSqlite.pinFolderByIdentity
  : null;
/**
 * The name the database's files are reached by once the runtime holds its folder
 * by its identity name (`databaseOpenPath`), or null. The hold is the process's
 * for its life, so every later open of the bound path goes through it whatever
 * a later lookup finds.
 */
let heldIoPath = null;
/** Whether this process has mapped its database's folder flush (once: it is bound once). */
let folderFlushMapped = false;
/**
 * `folderByIdentity`'s answer for the folder the shell pinned, `{ key, folder }`,
 * keyed on that folder's identity and kept once an open through it has succeeded,
 * so a refresh does not look the folder up again. The shell holds the folder for
 * this process's life (native.rs FolderPin), so its identity names no other folder
 * meanwhile. Only the lookup is kept: every open still runs, through the name, and
 * is checked, and meets whatever refuses it then (search permission along the
 * folder's current path, the privacy layer). Once the folder's volume was away the
 * identity can name another volume's folder: before and after every frame the shell
 * then compares the volume too. Only a lookup that found the folder is
 * kept: one that refused, or found none (the bound path is then opened), is not,
 * and an open that fails drops the one it went through, so the next open looks again.
 */
let folderIdentityLookup = null;
/** The lookup the open in progress went through (`databaseOpenPath`), or null. */
let folderLookupInUse = null;
/** The runtime's lstat, as opened-file.js `folderByIdentity` looks a folder up. */
const folderFileSystem = {
  lstat: (target) => tjs.lstat(target)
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
 * The name this process's own lookups of the active database's files go
 * through (`databaseOpenPath`'s `ioPath`): the folder's identity name where
 * the database is reached through it, else the name it was opened by.
 */
let activeIoPath = null;

/**
 * Whether the active engine's open found no -wal beside the database. Only
 * then can a -wal at exit be one this session created (closeDatabaseForExit).
 */
let activeOpenFoundNoWal = false;

/** Windows: the file this process's first open reached (`fileIdentityAt`), for the open that stands in for it. */
let firstOpenedFile = null;

/**
 * Whether the frame that is running has the shell's word to open the file again
 * (`openAgain`, which the shell admits from no page): what there is was opened
 * while nobody held the file at its name (native.rs submit_opening), so that it
 * answers says nothing. Until the file is opened.
 */
let mustOpenAgain = false;

/** How many connections createNativeEngine has handed out. */
let connectionsMade = 0;

/**
 * The call being served, if the file may be opened in it (native.rs
 * OPENING_METHODS): its messageId, and connectionsMade as it came.
 */
let openingCall = null;

/**
 * `message`, and if it answers that call what became of the connection in it:
 * `new`, `none` (there is none now), or `kept` (the one there was, if nothing
 * else is known). The shell believes a connection on this word (native.rs
 * assert_held_through), so it is made here, from what createNativeEngine did,
 * and goes beside the content, which is the worker's and the page's.
 */
function withConnectionWord(message) {
  if (openingCall === null || message?.channel !== 'rpc' || message.content?.messageId !== openingCall.messageId) return message;
  const connection = activeDb === null ? 'none' : connectionsMade === openingCall.before ? 'kept' : 'new';
  return { ...message, connection };
}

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
 *
 * `again`: the open stands in for the one before it, whose file no longer
 * answered (worker.js openAgain). It takes the same way and meets the same
 * checks, and must reach the same file.
 */
export async function createNativeEngine(config, again = false) {
  // Whatever happens next, the engine we handed out before this call is gone:
  // worker.js closes it before asking for a new one.
  activeDb = null;
  activeOpenFoundNoWal = false;
  mustOpenAgain = false;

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

  // The name the database is opened by (`databaseOpenPath`), and whether a
  // -wal is there, looked at before the open, which creates a -wal beside a WAL
  // database. The open must reach the file the shell checked, and only that
  // file: the runtime names the connection's file (opened-file.js).
  const { openPath, ioPath } = await databaseOpenPath();
  const foundNoWal = await walIsAbsent(ioPath);
  // `create: false`: the shell admitted an existing file, so the open never
  // creates one.
  const open = () => createShimDatabase({ path: openPath, readOnly, lockWaitMs: LOCK_WAIT_MS, create: false }, shimDeps);
  // Before any statement reads the file: no -wal, -shm or journal of whatever
  // the open reached is opened, and no journal played back.
  const close = (connection) => connection.close();
  const db = checksOpenedFile ? openNamedFile(open, close, pinnedIdentity, boundPath) : open();
  if (checksOpenedFile) {
    try { assertOpenedAtItsName(mainDatabaseFile(db), openPath, boundPath); }
    catch (error) {
      db.close();
      throw error;
    }
  } else {
    const reached = await fileIdentityAt(boundPath, tjs);
    if (!again) firstOpenedFile = reached;
    else {
      try { assertSameFileAsFirst(firstOpenedFile, reached, boundPath); }
      catch (error) {
        db.close();
        throw error;
      }
    }
  }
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
  connectionsMade += 1;
  activeIoPath = ioPath;
  folderIdentityLookup = folderLookupInUse;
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
    consoleStop,
    fileAnswers() {
      if (mustOpenAgain || !fileAnswers(db)) return false;
      if (askedFile.db === db && !askedFile.answers) {
        // A temporary read error can leave the very same transaction open.
        askedFile.answers = true;
        globalThis.__sqliteExplorerKeptChanges?.fileAnswered();
      }
      return true;
    }
  };
}

/**
 * Whether the file of `db` still answers a read through SQLite's own file
 * (query-plan.c file_read). A drive that was pulled out, or a share that was
 * taken away, leaves a connection whose file never answers again, also once it
 * is back, while SQLite goes on answering what it has in its cache. True too
 * where the connection cannot be asked (a read on the thread pool holds it, no
 * memory): that says nothing of the file.
 */
function fileAnswers(db) {
  try {
    const statement = db.backingDatabase.prepare('SELECT sqlite_explorer_file_read() AS code');
    try {
      return !(Number(statement.all()[0]?.code) > 0);
    } finally {
      statement.finalize();
    }
  } catch {
    return true;
  }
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
 * The name the bound database is opened by, where the shell pinned its folder.
 * SQLite names the -wal, -shm and -journal after it and opens them by name
 * whenever it needs them, long after the open was checked; each route below
 * keeps them in the folder the shell pinned, whatever a name on the bound path
 * comes to mean since.
 *
 * - A runtime with a folder pin (`pinFolder`; never on macOS): the folder is opened here (by
 *   its identity where the system names folders so, else by its path),
 *   checked to be the one the shell pinned (which the shell holds for this
 *   process's life, so its identity names no other folder meanwhile), and
 *   pinned; the bound path is then reached through its descriptor, and kept as
 *   the name. A folder this process cannot open to read (the descriptor is
 *   what SQLite flushes it through) takes the next route.
 * - Otherwise, where the system names folders by their identity
 *   (`/.vol/<dev>/<ino>`, opened-file.js `folderByIdentity`; macOS, APFS and
 *   HFS+) and the runtime holds a folder by that name (`pinFolderByIdentity`):
 *   the bound path, which SQLite keeps as the name (PRAGMA database_list, the
 *   journal names), while it opens the database and its journals through the
 *   folder's identity name; its flush of a journal's folder opens the bound
 *   folder by its path. The lookup's rules are the next route's.
 * - Otherwise, with a runtime that has `mapFolderFlush`, inside the folder named
 *   by its identity
 *   (`/.vol/<dev>/<ino>/<name>`, opened-file.js `folderByIdentity`), where the
 *   system names folders so (macOS, APFS and HFS+). A lookup refused with EACCES, or answered by another folder,
 *   refuses the open; every other failure (ENOENT where the system has no such
 *   names, EPERM from the privacy layer) opens the bound path as before. SQLite's
 *   flush of a journal's folder then opens the bound folder by its path
 *   (`mapFolderFlush`), not this name. A lookup that found the folder is kept
 *   while opens through it succeed (`folderIdentityLookup`).
 * - Otherwise the bound path.
 */
async function databaseOpenPath() {
  folderLookupInUse = null;
  // `openPath` is the name SQLite opens and keeps; `ioPath` the name this
  // process's own lookups of the database's files use.
  const plain = { openPath: boundPath, ioPath: boundPath };
  if (pinnedFolder === null) return plain;
  if (pinFolder !== null && await pinDatabaseFolder()) return plain;
  // Only with a runtime that holds the folder by its identity name or flushes the
  // folder by its path: otherwise the bound path, as before.
  if (pinFolderByIdentity === null && mapFolderFlush === null) return plain;
  // The lookup a successful open kept, or a new one. Taken out for this open, and
  // kept again only once it succeeds (createNativeEngine).
  const key = `${pinnedFolder.devText}:${pinnedFolder.inoText}`;
  folderLookupInUse = folderIdentityLookup?.key === key
    ? folderIdentityLookup
    : { key, folder: await folderByIdentity(pinnedFolder, folderFileSystem) };
  folderIdentityLookup = null;
  const { folder } = folderLookupInUse;
  if (folder === null) {
    // Not kept: the next open looks again, and may find the folder (a privacy
    // setting changed since, say).
    folderLookupInUse = null;
    return heldIoPath === null ? plain : { openPath: boundPath, ioPath: heldIoPath };
  }
  const ioPath = `${folder}/${path.basename(boundPath)}`;
  // Before the open. False, or a refusal (logged): the runtime holds nothing, and
  // the next route is taken.
  if (pinFolderByIdentity !== null && holdFolderByIdentity(folder)) {
    heldIoPath = ioPath;
    return { openPath: boundPath, ioPath };
  }
  if (mapFolderFlush === null) {
    folderLookupInUse = null;
    return plain;
  }
  // Before the open: the flush of a journal's folder opens the bound folder by its
  // path, as it does for a database opened at the bound path.
  if (!folderFlushMapped) {
    mapFolderFlush(folder, path.dirname(boundPath));
    folderFlushMapped = true;
  }
  return { openPath: ioPath, ioPath };
}

/**
 * True once the runtime holds the database's folder by its identity name
 * `folder` (`pinFolderByIdentity`), which the lookup has just found and checked:
 * the runtime makes no call on that name itself. False where it holds nothing (it
 * answers false, or refuses, which is logged).
 */
function holdFolderByIdentity(folder) {
  try {
    return pinFolderByIdentity(path.dirname(boundPath), folder) === true;
  } catch (error) {
    console.error(`[native-worker] the database's folder is not held by its identity name: ${error?.message ?? error}`);
    return false;
  }
}

/**
 * `databaseOpenPath`'s first route: true once the folder is pinned in the
 * runtime. The folder is opened by its identity where the system names folders
 * so (`folderByIdentity`), else by its path.
 */
async function pinDatabaseFolder() {
  const folderPath = path.dirname(boundPath);
  const byIdentity = await folderByIdentity(pinnedFolder, folderFileSystem);
  let handle;
  try {
    handle = await tjs.open(byIdentity ?? folderPath, 'r');
  } catch (error) {
    if (error?.code === 'EACCES' || error?.code === 'EPERM') return false;
    throw error;
  }
  try {
    const st = await handle.stat();
    if (!st.isDirectory || !isPinnedFolder(st, pinnedFolder)) {
      throw new Error(
        `ERR_NATIVE_FILE_CHANGED: the folder of the database file at ${boundPath} is not the one the shell checked: ` +
        'it was replaced, or reached through a link, while it was being opened'
      );
    }
    // False: the runtime pinned nothing (a volume whose locks name the database
    // by its path), and the next route is taken.
    if (!pinFolder(folderPath, handle.fileno())) return false;
    return true;
  } finally {
    await handle.close();
  }
}

/** The main database's file as SQLite names it, read without reading the database. */
function mainDatabaseFile(db) {
  const statement = db.backingDatabase.prepare('PRAGMA database_list');
  try {
    return statement.all().find((row) => row?.name === 'main')?.file;
  } finally {
    statement.finalize();
  }
}

/**
 * True only when the database's -wal (beside `ioPath`, the name its files are
 * reached by) is known not to exist. Any other answer, a failed stat included, counts
 * as a -wal that may be there, which keeps the database open at exit.
 */
async function walIsAbsent(ioPath) {
  try {
    await tjs.stat(`${ioPath}-wal`);
    return false;
  } catch (error) {
    return error?.code === 'ENOENT';
  }
}

/**
 * True unless another file, or none, is at the name the active database was
 * opened by. Windows is not asked: SQLite's own handle there keeps the file from
 * being renamed or deleted while it is open.
 */
async function boundNameHoldsOpenedFile() {
  if (!checksOpenedFile) return true;
  try {
    return namesPinnedFile(await tjs.lstat(activeIoPath), pinnedIdentity);
  } catch {
    return false;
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
 * untouched, which is what every exit did before. An empty -wal closes in a
 * millisecond or two, far inside the two seconds the shell waits before it
 * kills the sidecar.
 *
 * A rollback-journal database has no -wal, and is closed when a transaction is
 * open: the close rolls it back. Once a change outgrows the page cache part of
 * it is in the main file, and only the -journal beside it takes it back; left
 * so, a copy of the file alone is damaged, and another file put at its name is
 * overwritten from that journal. Not when another file is at the name by now:
 * SQLite removes the -journal by name, and it may be the other file's. A
 * rollback the shell's kill ends leaves the -journal, as a crash does, and the
 * next program that opens the file finishes it.
 *
 * Never throws: the exit that follows must happen regardless.
 */
export async function closeDatabaseForExit() {
  // A console statement on the runtime's thread pool holds the connection
  // (every synchronous call, close included, is refused as busy until it
  // ends): interrupt it. The exit that follows happens either way.
  for (const run of consoleRuns.values()) stopConsoleRun(run);
  if (consoleRuns.size > 0) {
    let timer;
    const waited = new Promise((resolve) => { timer = setTimeout(resolve, EXIT_INTERRUPT_WAIT_MS); });
    await Promise.race([frameChain, waited]);
    clearTimeout(timer);
  }
  // The same for a key-order read between requests (worker.js
  // holdKeyOrderBackground); none starts after this.
  try {
    await globalThis.__sqliteExplorerHoldBackground?.();
  } catch (error) {
    console.error(`[native-worker] stopping the read between requests at exit failed: ${error?.message ?? error}`);
  }
  const db = activeDb;
  if (db === null || !activeOpenFoundNoWal) return;
  let walBytes = null;
  try {
    walBytes = (await tjs.stat(`${activeIoPath}-wal`)).size;
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.error(`[native-worker] leaving the database open at exit: ${error?.message ?? error}`);
      return;
    }
  }
  if (walBytes === null ? !db.inTransaction || !(await boundNameHoldsOpenedFile()) : walBytes !== 0) return;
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

/**
 * Whether a refusal of the frame being served says if the session transaction
 * is still open (dispatchFrame): a change run in it, and a Save's COMMIT.
 * SQLite ends the whole transaction with some failures. A change queued behind
 * such a frame opens the next one, so the host's question after it came too
 * late and was answered for that one (desktop-host.js endSessionTxn,
 * reconcileTxnAfterMutationFailure).
 */
let refusalNamesSession = false;
/** Whether the frame being served is a change run in the session transaction (dispatchFrame). */
let servesSessionChange = false;

/**
 * The transactions SQLite ended by itself on this process's connection. It
 * rolls the whole session back when a statement fails with an I/O error (or
 * runs out of memory or disk), a plain read included, and the page takes its
 * unsaved changes for pending until it hears of it. The answer of the statement
 * that failed is not enough: it can come too late to be taken, a key-order read
 * between frames has none, and an export's goes to the shell. So this only
 * grows, and every answer after the first loss carries it (`sessionsLost`):
 * the page compares it with what it knows (desktop-host.js hearOfLoss).
 * A file that no longer answers counts too, once (fileNoLongerAnswers).
 */
let sessionsLost = 0;
/** Wait for the page to restore or discard. A reply can be lost on the way. */
let restorePending = false;
/** Whether a transaction was open when the last frame ended, or since this one began it. */
let sessionWasOpen = false;
/**
 * Whether that transaction is one a cell read session's own savepoint began
 * (worker.js openCellReadSession), as the last frame left it. Only its reads
 * run in it, so its end, by the session's close or expiry or by SQLite, loses
 * no change. Asked anew after every frame: a session that expired between two
 * must not pass for the one a later change opens.
 */
let readBeganSession = false;
/**
 * Whether the frame being served may end the transaction itself: 'never',
 * 'answered' (unless it is refused) or 'always'; 'unserved' between frames,
 * where a read may hold the connection and an answer given beside it (the
 * page's word, __sqliteExplorerAnswerKeyOrderIntent) asks it nothing.
 */
let frameEndsSession = 'unserved';
/** A runQuery of the page's that ends no transaction, so one that is gone behind it is lost. */
const READ_SQL = /^\s*(?:SELECT|VALUES|PRAGMA|EXPLAIN)\b/i;
/**
 * Whether a transaction is open; null where the connection cannot say, closed
 * by the worker or held by a read that did not stop. It refuses the question
 * then, and an answer must not be lost over it.
 */
function sessionIsOpen() {
  try {
    return activeDb?.inTransaction === true;
  } catch {
    return null;
  }
}
function noteLostSession(checkFile = false) {
  // What puts the changes back (worker/kept-changes.js) tells a loss by its own rule.
  globalThis.__sqliteExplorerKeptChanges?.settle();
  const fileLost = fileNoLongerAnswers(checkFile);
  const sessionLost = sessionWasOpen && activeDb !== null && sessionIsOpen() === false;
  if (fileLost || (sessionLost && !readBeganSession)) {
    sessionsLost += 1;
    restorePending = true;
  }
  if (sessionLost) sessionWasOpen = false;
}
/** The connection whose file was last asked for (fileNoLongerAnswers), how many of its calls had failed then, and whether it answered. */
let askedFile = { db: null, failures: 0, answers: true };
/**
 * True once for a connection whose file is found not to answer any more, asked
 * only behind a call that failed as they do then. Its transaction still stands,
 * so nothing else tells the page that it has lost it: no Save can write it. Counted
 * also with nothing unsaved, since every read of the file fails from here on.
 * Either way restoreUnsavedChanges opens the file again.
 */
function fileNoLongerAnswers(checkFile) {
  if (activeDb === null) return false;
  if (askedFile.db !== activeDb) askedFile = { db: activeDb, failures: 0, answers: true };
  if (!askedFile.answers || (!checkFile && activeDb.fileFailures === askedFile.failures)) return false;
  askedFile.failures = activeDb.fileFailures;
  askedFile.answers = fileAnswers(activeDb);
  return !askedFile.answers;
}
/** What every answer says of them; nothing while there is none. */
const lostSessions = () => (sessionsLost === 0 ? undefined : { sessionsLost });
/**
 * Whether only that kept an answer out of its frame. It stays for good, so such
 * an answer would fail each time it is asked for: it goes without the count,
 * and the next one says it.
 */
const onlyLostSessionsOver = (error) => sessionsLost > 0 && isNativeFrameError(error) && error.code === NATIVE_FRAME_TOO_LARGE
  && error.actualBytes - error.limitBytes <= `,"sessionsLost":${sessionsLost}`.length;

/**
 * An answer with what the page has to know of the session: the transactions
 * lost so far, and on a refusal that names it whether one is open. A refused
 * change in a transaction that holds nothing leaves none open (worker.js
 * endEmptyTransaction), and `heldNothing` tells the host that SQLite rolled no
 * work back.
 */
const withSessionState = (message) => {
  const kind = message?.channel === 'rpc' ? message.content?.kind : undefined;
  if (kind !== 'response' && kind !== 'transfer') return message;
  const refused = message.content.success === false;
  // A session change leaves the transaction open, or says that it ended it (worker.js endUndoneTransaction).
  if (!refused && servesSessionChange && message.content.nativeSession?.open !== false) frameEndsSession = 'never';
  if (frameEndsSession === 'never' || (refused && frameEndsSession === 'answered')) noteLostSession();
  let nativeSession;
  if (refused && refusalNamesSession) {
    const heldNothing = servesSessionChange && globalThis.__sqliteExplorerEndEmptyTransaction?.() === true;
    if (heldNothing) sessionWasOpen = false;
    nativeSession = { open: sessionIsOpen() ?? sessionWasOpen, ...(heldNothing ? { heldNothing } : {}) };
  }
  if (nativeSession === undefined && sessionsLost === 0) return message;
  return { ...message, content: { ...message.content, ...(nativeSession === undefined ? {} : { nativeSession }), ...lostSessions() } };
};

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
  let reply = withConnectionWord(withSessionState(message));
  for (let round = 0; ; round++) {
    let failure;
    try {
      transport.postMessage(reply);
      return;
    } catch (error) {
      failure = error;
    }
    if (reply?.content?.sessionsLost !== undefined && onlyLostSessionsOver(failure)) {
      const { sessionsLost: _lost, ...content } = reply.content;
      reply = { ...reply, content };
      continue;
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
      const bounded = frameErrorResponse(nameEngineFailure(failure), messageIdOf(message));
      transport.postMessage(withConnectionWord({ ...bounded, content: { ...bounded.content, ...lostSessions() } }));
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
  const json = message?.channel === 'rpc' ? message.content?.data?.[NATIVE_JSON_ANSWER] : undefined;
  if (json !== undefined) {
    sendJsonAnswer(messageIdOf(message), json);
    return;
  }
  sendGuarded(message);
};

/** The key of an answer worker.js has as its frame's JSON text already (fetchSchema). */
const NATIVE_JSON_ANSWER = Symbol.for('sqlite-explorer.native-json-answer');

/** Such an answer, written into its frame as it is; one over the cap is answered as sendGuarded answers it. */
function sendJsonAnswer(messageId, json) {
  noteLostSession();
  try {
    let frame;
    try {
      frame = encodeResponseFrame(messageId, json, undefined, lostSessions());
    } catch (error) {
      if (!onlyLostSessionsOver(error)) throw error;
      frame = encodeResponseFrame(messageId, json);
    }
    transport.postFrame(frame);
  } catch (error) {
    sendGuarded(frameErrorResponse(nameEngineFailure(error), messageId));
  }
}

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
  noteLostSession();
  try {
    transport.postFrame(encodePackedPageFrame(
      { messageId, ...page.head, ...lostSessions() }, page.rows, page.chunkCount, page.chunkBytes, MAX_FRAME_BYTES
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
 *       "args": <array>                   // exportTable's positional worker args;
 *     } }                                 //   omitted/ignored for exportDatabase
 *
 * or, for an exportDatabase on the shell's held route (native.rs HeldExport:
 * macOS, a volume that ignores ownership), `held` in place of `tempPath`:
 *
 *       "held": { "folder": <string>,     // dest's folder, canonical: no link on it
 *                 "dev": <string>,        // its identity as decimal text, as the
 *                 "ino": <string>,        //   runtime's mainFileIdentity spells one
 *                 "name": <string> }      // .sqlite-export-<32 hex>, made there
 *
 * The runtime's vacuumIntoFolder opens that folder with no link followed,
 * checks it is the one named, and makes `name` in it exclusively, through its
 * own descriptor. A runtime without it answers ERR_EXPORT_FOLDER_UNSUPPORTED
 * before making anything, and one that refuses the folder
 * ERR_EXPORT_FOLDER_REFUSED; the shell then stages the export.
 *
 * Reply (sidecar → shell), one small frame — the export BYTES never cross
 * the pipe, only this path-sized result does:
 *
 *   { "channel": "shell",
 *     "content": {
 *       "kind": "export-result",
 *       "messageId": <echoed>,
 *       "success": true,  "bytesWritten": <number> } }        on success
 *   { ... "success": false, "error": {name, message, code?, errno?} }  on failure
 *
 * SECURITY: `channel:'shell'` is the trust boundary marker. The Rust shell
 * refuses to forward a webview-built shell envelope (its L3 gate), and this
 * dispatch never routes a `{channel:'rpc'}` envelope here — so `tempPath` is
 * always a path the SHELL constructed inside a fresh 0700 folder of its own
 * staging root (native.rs StagingRoot), a folder no other account can reach,
 * or in a folder made in dest's folder on the routes that admit it, and
 * `held` names the user's own dest folder; never a webview-named one. The sidecar writes to exactly that path and
 * nothing else; on failure the partial temp is the shell's to clean up
 * (it removes the whole temp directory). `args`, by contrast, carries the
 * same webview-authored export options the rpc route already accepts —
 * exportTable treats them as untrusted exactly as it always has.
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
    // The shell's own frame can arrive before recovery or after a refused
    // restore. Neither the table nor a database copy is ready in that state.
    if (restorePending || globalThis.__sqliteExplorerKeptChanges?.awaitingRestore()) {
      throw new Error('The database connection was interrupted. Check the table and try exporting again.');
    }

    let bytesWritten;
    if (content.held !== undefined) {
      if (method !== 'exportDatabase' || tempPath !== undefined) {
        throw new Error('a held shell export is a database export naming no tempPath');
      }
      const held = heldExportTarget(content.held);
      if (!activeDb) throw new Error('No database initialized');
      // The runtime's first vacuumIntoFolder puts its system-call overrides into
      // SQLite's table (unless pinFolder or pinFolderByIdentity already did:
      // databaseOpenPath calls them inside an open's frame, before that open's
      // connection exists; once in, nothing installs them again), which SQLite
      // reads with no lock, so no other thread may be inside SQLite then. None
      // is: this process opens one connection (createShimDatabase); only its
      // allAsync statements leave this thread: a console statement's, inside the
      // frame that sent it, which awaits it, and a key-order read's between
      // frames (worker.js startKeyOrderBackground), which a frame stops, or
      // joins, and waits out before it is dispatched (holdKeyOrderBackground,
      // from transport.onmessage; an export never joins it); the runtime
      // settles each promise in its after-work callback on this thread, once the
      // pool thread has left SQLite (an abort interrupts the statement and still
      // settles there); and frameChain starts this frame only after the one
      // before has ended. Behind that, the runtime refuses the call as busy,
      // before it installs anything, while the connection is lent to the pool,
      // as it can still be where the hold itself threw and the frame was
      // dispatched all the same (reportBackgroundStopFailure; a stop that
      // rejects does so only after the read has settled). The native lane sends
      // an export while a console statement runs on the pool and checks it is
      // answered after it.
      if (typeof activeDb.exportIntoFolder !== 'function') {
        const unsupported = new Error('this runtime cannot write an export through a held folder');
        unsupported.code = 'ERR_EXPORT_FOLDER_UNSUPPORTED';
        throw unsupported;
      }
      bytesWritten = await activeDb.exportIntoFolder(held.folder, { dev: held.dev, ino: held.ino }, held.name);
    } else if (typeof tempPath !== 'string' || tempPath.length === 0) {
      throw new Error('shell export request carries no tempPath');
    } else if (method === 'exportDatabase') {
      if (!activeDb) throw new Error('No database initialized');
      // VACUUM INTO the shell's temp path: the image streams to disk inside
      // SQLite; no read-back, nothing held in memory, nothing framed.
      await activeDb.exportToPath(tempPath);
      bytesWritten = (await tjs.stat(tempPath)).size;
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
      bytesWritten = await writeChunksToPath(tempPath, chunks);
    }
    sendGuarded({
      channel: 'shell',
      content: { kind: 'export-result', messageId, success: true, bytesWritten }
    });
  } catch (error) {
    sendGuarded({
      channel: 'shell',
      content: {
        kind: 'export-result', messageId, success: false, error: toFrameErrorData(nameEngineFailure(error))
      }
    });
  }
}

/**
 * The held export's target as the shell built it (the CONTRACT above), checked
 * field by field: an absolute folder path, its identity as decimal text, and
 * the shell's own name shape.
 */
function heldExportTarget(held) {
  const decimal = (value) => typeof value === 'string' && /^-?[0-9]{1,20}$/.test(value);
  if (held === null || typeof held !== 'object'
    || typeof held.folder !== 'string' || !held.folder.startsWith('/') || held.folder.includes('\0')
    || !decimal(held.dev) || !decimal(held.ino)
    || typeof held.name !== 'string' || !/^\.sqlite-export-[0-9a-f]{32}$/.test(held.name)) {
    throw new Error('a held shell export names its folder, identity and file as the shell does');
  }
  return held;
}

/**
 * Create `tempPath` and append each export chunk (strings, or UTF-8 bytes
 * for CSV and JSON). Returns total bytes written.
 * `'wx'` = O_EXCL create: a pre-existing file at the shell's fresh temp path
 * is a protocol violation and fails closed rather than being truncated.
 * No sync here: the shell (native.rs ExportStage::publish, lib.rs
 * publish_export on Windows) syncs the file it publishes before it renames it
 * into place and the folder after, and nothing is published before that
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
    return bytesWritten;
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
// worker.js keyOrderBackgroundCandidate: no read between requests while a
// transfer is open (a parked write waits in its savepoint for the next frames).
globalThis.__sqliteExplorerBackgroundAllowed = () => openTransfer === null;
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
  globalThis.__sqliteExplorerKeptChanges?.takenBack();
  try {
    return rollbackReplySavepoint(startedTxn);
  } catch (error) {
    console.error(`[native-worker] rolling back ${why} failed: ${error?.message ?? error}`);
  }
  try {
    globalThis.__sqliteExplorerKeptChanges?.sessionGoes();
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
/** A restore that stopped part way and could not be taken back (worker.js keptChanges): the same end, before a Save could write the part. */
globalThis.__sqliteExplorerCannotRollBack = () => tjs.exit(EXIT_TRANSPORT_FATAL);

/** End the open transfer without completing it: free it, and take a parked write back. */
function abandonOpenTransfer() {
  const transfer = openTransfer;
  openTransfer = null;
  if (transfer?.kind !== 'reply') return;
  discardParkedWrite(transfer.startedTxn, 'a write whose answer was not taken');
  // Where the write's savepoint could not be taken back alone, the session went with it.
  if (transfer.startedTxn) sessionWasOpen = false;
  else noteLostSession();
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
  // A decoded Error marker is a new Error, and its backtrace (ten frames that
  // each name the bundle: 2.2 KB an Error measured where they gave its path,
  // against 230 bytes without) is in no text the structure count read. A page's
  // Error carries no stack worth keeping, so the decode records none.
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
        frame = encodeResponseFrame(messageId, text, undefined, lostSessions());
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
 * host used to send as three more round trips around the run. The host always
 * asks for `begin`: a Save queued ahead of the run may end the transaction it
 * still takes for open.
 *
 *   - before the run, a BEGIN when none is open; an open one is adopted, as
 *     the host's BEGIN adopted one ("cannot start a transaction within a
 *     transaction"), without asking SQLite to refuse it;
 *   - after it, `inTransaction` (sqlite3_get_autocommit) in place of the
 *     host's probe, a BEGIN that failed exactly when a transaction was open;
 *   - and the end of a transaction that holds nothing unsaved, since it would
 *     lock other programs out with nothing for the user to save: the one this
 *     frame began, when the run changed nothing, and one the script left open
 *     after it had ended the session itself. By COMMIT, or by ROLLBACK where
 *     that is refused (console-session.ts endUnusedTransaction), and by
 *     ROLLBACK alone behind a run that was refused before it began.
 *
 * A script that ends the transaction itself has the worker open it again for
 * its next change (worker.js runConsole openSessionAgain).
 *
 * The answer's content carries `nativeSession: { open }` (and `commitError`,
 * the run's failure, when that COMMIT was refused), on a refusal too, so the
 * host's flag is always the engine's state after the frame. None of these
 * statements runs on a read-only connection, where runQuery refuses them: such
 * a request is refused before anything runs. A payload that is not this shape
 * is the worker's to answer, unchanged.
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

  consoleReply = { reserveBytes: NATIVE_SESSION_RESERVE_BYTES, measured: null };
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
      sessionWasOpen = true;
      globalThis.__sqliteExplorerTransactionBegan?.();
      began = true;
    }
    if (activeDb.inTransaction) activeDb.holdSession(true);
    // The run's stop channel for the worker (consoleStop), for exactly as long as it runs.
    activeConsoleRun = consoleRuns.get(messageId) ?? null;
    try {
      captured = await captureWorkerResponse('runConsole', args);
    } finally {
      activeConsoleRun = null;
    }
  } catch (error) {
    noteLostSession();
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

  // The end of a transaction that no statement of the run asked for is SQLite's:
  // of a failed or an explained statement, or of a run refused before its first.
  // Counted also where the answer names it, which may never arrive.
  const ran = captured.success === true ? captured.data : undefined;
  const asked = ran?.committed === true || ran?.rolledBack === null
    || (ran?.rolledBackTo === 'transaction' && ran.rolledBackBy !== 'error');
  if (!asked) noteLostSession();
  let nativeSession;
  if (session !== undefined) {
    nativeSession = sessionState();
    const itsOwn = began || ran?.committed === true || ran?.rolledBackTo === 'transaction';
    if (nativeSession.open && itsOwn && !(ran?.pendingAtEnd ?? ran?.mutated)) {
      try {
        globalThis.__sqliteExplorerEndConsoleTransaction(captured.success === true ? 'COMMIT' : 'ROLLBACK');
        nativeSession = sessionState();
      } catch (error) {
        nativeSession = { ...sessionState(), commitError: toFrameErrorData(error) };
      }
    }
  }
  const more = nativeSession === undefined ? lostSessions() : { nativeSession, ...lostSessions() };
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
  refusalNamesSession = servesSessionChange = false;
  frameEndsSession = 'never';
  // First, so that every answer to it has the word, one to a call that fails below too.
  const called = envelope?.channel === 'rpc' && envelope.content?.kind === 'invoke' ? envelope.content : undefined;
  openingCall = called !== undefined && (called.targetMethod === 'initializeDatabase' || called.targetMethod === 'restoreUnsavedChanges')
    ? { messageId: called.messageId, before: connectionsMade } : null;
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
    let content = envelope?.channel === 'rpc' ? envelope.content : undefined;
    // Each request gets one lock wait, whichever route serves it, but the COMMIT
    // of a Save the page tries again and again (desktop-host.js waitToSave).
    activeDb?.restoreLockWait(content?.lockWait === false && content.targetMethod === 'runQuery'
      && content.payload?.[0] === 'COMMIT' ? 0 : undefined);
    const transferOp = content?.kind === 'invoke' && content.targetMethod === NATIVE_TRANSFER_METHOD
      ? (Array.isArray(content.payload) ? content.payload[0] : undefined)
      : null;
    // An open transfer survives only the frames that continue it. Any other
    // frame, rpc or shell, ends it BEFORE it runs: a parked write goes back.
    // When the shell could not reach the file, the connection may have
    // heard nothing of it. A SELECT from SQLite's cache would say too little.
    noteLostSession(called?.targetMethod === 'ping' && called.payload?.[0] === 'file');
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
    // The page's word that a table is about to be edited (worker.js
    // startKeyOrderRead) changes no session state: it never opens one.
    if (content?.kind === 'invoke' && content.targetMethod === 'startKeyOrderRead' && content.inSession !== undefined) {
      throw new Error('startKeyOrderRead never runs in the session transaction');
    }
    // It begins the transaction itself, and says so when one stands.
    if (content?.kind === 'invoke' && content.targetMethod === 'restoreUnsavedChanges' && content.inSession !== undefined) {
      throw new Error('restoreUnsavedChanges begins its own session transaction');
    }
    mustOpenAgain = false;
    if (content?.kind === 'invoke' && content.openAgain !== undefined) {
      if (content.targetMethod !== 'restoreUnsavedChanges' || content.openAgain !== true) {
        throw new Error('only restoreUnsavedChanges is told to open the file again');
      }
      mustOpenAgain = true;
    }
    // A transfer has delivered its arguments, but nothing of this call has
    // run yet, even the BEGIN. Only here may the page be told to send it again.
    if (openingCall !== null || (called?.targetMethod === 'runQuery' && called.payload?.[0] === 'ROLLBACK')) restorePending = false;
    else if (restorePending && content?.kind === 'invoke' && (
      content.inSession === true || content.targetMethod === 'runConsole' || content.targetMethod === 'setPragma'
      || (content.targetMethod === 'runQuery' && ['BEGIN', 'COMMIT'].includes(content.payload?.[0]))
    )) {
      const error = new Error('The request did not run because the database connection was interrupted.');
      error.code = NATIVE_SESSION_LOST_BEFORE_CALL;
      sendGuarded(frameErrorResponse(error, content.messageId));
      return;
    }
    servesSessionChange = activeDb !== null && content?.kind === 'invoke' && content.inSession === true;
    refusalNamesSession = servesSessionChange || (activeDb !== null && content?.kind === 'invoke'
      && content.targetMethod === 'runQuery' && (content.payload?.[0] === 'COMMIT' || content.payload?.[0] === 'ROLLBACK'));
    if (content?.kind === 'invoke') {
      // A console run may end it itself: runConsoleInFrame tells that from a loss.
      // A restore that fails ends its own, and its answer says so.
      if (content.targetMethod === 'runConsole' || content.targetMethod === 'initializeDatabase'
        || content.targetMethod === 'restoreUnsavedChanges') frameEndsSession = 'always';
      else if (servesSessionChange || (content.targetMethod === 'runQuery' && !READ_SQL.test(content.payload?.[0]))) frameEndsSession = 'answered';
    }
    // A change the page runs inside its session transaction (desktop-host.js
    // callMutationGuarded) opens one when none is open, here in its own frame:
    // a console run or a Save the page queued before it may have ended the
    // transaction its BEGIN opened, and a change run with none open is written
    // to the file at once, before any Save.
    if (content?.kind === 'invoke' && content.inSession === true && activeDb !== null
      && !activeDb.isReadOnly && !activeDb.inTransaction) {
      activeDb.run('BEGIN');
      sessionWasOpen = true;
      globalThis.__sqliteExplorerTransactionBegan?.();
    }
    if (servesSessionChange && !activeDb.isReadOnly) activeDb.holdSession(true);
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
    if (yieldsToAStop(content)) {
      // The count's stop channel for the worker (consoleStop), for exactly as long as it runs.
      activeConsoleRun = consoleRuns.get(content.messageId) ?? null;
      try {
        await globalThis.onmessage?.(event);
      } finally {
        activeConsoleRun = null;
      }
      return;
    }
    await globalThis.onmessage?.(event);
  } catch (error) {
    sendGuarded(frameErrorResponse(nameEngineFailure(error), messageIdOf(envelope)));
  } finally {
    activeDb?.holdSession(false);
    // An export's answer goes to the shell: what it lost is told by the next one.
    if (frameEndsSession === 'never') noteLostSession();
    sessionWasOpen = sessionIsOpen() ?? sessionWasOpen;
    readBeganSession = sessionWasOpen && globalThis.__sqliteExplorerReadBeganTransaction?.() === true;
    frameEndsSession = 'unserved';
    const keptChanges = globalThis.__sqliteExplorerKeptChanges;
    if (keptChanges?.frameEnded(openTransfer?.kind === 'reply') === true) {
      // Copied behind the answer, which the page then does not wait for, and before the next frame.
      await transport.flush();
      if (transport.lastFrameBytes > PIPE_BUFFER_BYTES) await nextFrameOr(LARGE_ANSWER_MS);
      keptChanges.keep();
      noteLostSession();
    }
  }
}

// ---------------------------------------------------------------------------
// Console stop (src/core/console-stop.ts)
// ---------------------------------------------------------------------------

/**
 * The console runs, and the row counts that give way to a stop
 * (yieldsToAStop), this sidecar has received and not yet finished, by
 * messageId: registered as each frame arrives (transport.onmessage), before it
 * waits for its turn, so a stop also finds a run that has not started, and
 * forgotten when its dispatch ends. A stop naming any other id finds nothing
 * and answers 'idle': a stop that arrives after its run ended cannot touch
 * the run after it, whose id is another.
 * @type {Map<string, { controller: AbortController, statement: number, stopped: boolean, forced: boolean }>}
 */
const consoleRuns = new Map();
/** The run whose runConsole the worker is executing (runConsoleInFrame), or the count it reads (dispatchFrame). */
let activeConsoleRun = null;

/** worker.js consoleStopControl's native channel: the run in the frame now, or null. */
function consoleStop() {
  const run = activeConsoleRun;
  if (run === null) return null;
  return {
    signal: run.controller.signal,
    get stopped() { return run.stopped; },
    /** The user gave the unsaved changes up for it. */
    get discards() { return run.forced; },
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
    if (force) run.forced = true;
    outcome = decision === 'stop' ? 'stopped' : 'confirm';
  }
  sendGuarded({ channel: 'shell', content: { kind: 'stop-console-result', messageId, outcome } });
  return true;
}

/**
 * A row count the page asked for with `yields` (worker.js fetchTableCount): it
 * runs on the thread pool as a console statement does, and a stop that names
 * it ends it for the request that waits behind it at the page (desktop-host.js
 * countGivesWay). It only reads, so a stop is never held to an answer.
 */
function yieldsToAStop(content) {
  return content?.kind === 'invoke' && content.targetMethod === 'fetchTableCount'
    && Array.isArray(content.payload) && content.payload[1]?.yields === true;
}

/** Registers an arriving runConsole frame, or a count's that yields (consoleRuns); its messageId, or null for any other frame. */
function noteConsoleRun(envelope) {
  const content = envelope?.channel === 'rpc' ? envelope.content : undefined;
  if (content?.kind !== 'invoke' || (content.targetMethod !== 'runConsole' && !yieldsToAStop(content)) || !isWorkerMessageId(content.messageId)
    || consoleRuns.has(content.messageId)) return null;
  consoleRuns.set(content.messageId, { controller: new AbortController(), statement: STATEMENT_NONE, stopped: false, forced: false });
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
//
// While no frame is being served, the worker reads the key order of the
// tables a page showed (worker.js startKeyOrderBackground) on the runtime's
// thread pool. Every frame stops that read and waits for it to stop before
// anything touches the connection (holdKeyOrderBackground), and lets the next
// one start once the chain is idle (releaseKeyOrderBackground); a write by key
// of the table it reads, a replay, and the host's BEGIN after the page said
// that table is about to be edited wait for it to end instead
// (keyOrderReadJoinedBy), and the page's word for that same table is answered
// without touching it (answerKeyOrderIntentWhileReading).
/** The frame is served regardless; a read still on the pool refuses its statements as busy, which the frame answers in band. */
function reportBackgroundStopFailure(error) {
  console.error(`[native-worker] stopping the read between requests failed: ${error?.message ?? error}`);
}

/** What a pipe takes at once: a larger answer is still leaving when transport.flush resolves. */
const PIPE_BUFFER_BYTES = 65536;
const LARGE_ANSWER_MS = 50;
/** Ends nextFrameOr's wait. */
let frameArrived = null;
/**
 * Lets a large answer leave before the loop is held: until the page, which has it then, sends its next frame, or `ms`.
 * The runtime's timers count from the start of the loop's turn, which a long change has used up: a turn goes first.
 */
function nextFrameOr(ms) {
  return new Promise((resolve) => {
    let timer = setTimeout(() => { timer = setTimeout(resolve, ms); }, 0);
    frameArrived = () => { clearTimeout(timer); resolve(); };
  }).finally(() => { frameArrived = null; });
}

let frameChain = Promise.resolve();
transport.onmessage = (event) => {
  // A console stop skips the chain (answerConsoleStop).
  if (answerConsoleStop(event?.data)) return undefined;
  frameArrived?.();
  const consoleRunId = noteConsoleRun(event?.data);
  let held = false;
  let idle = false;
  // With no read under way the hold answers undefined and the frame is
  // dispatched as it was before these reads existed, with no promise between:
  // an async wrapper around the dispatch cost every frame about 1 us a ping
  // (measured against this, 12 alternating builds).
  const run = frameChain.then(() => {
    // Nothing watched, read or scheduled (worker.js): no word to answer and
    // nothing to hold. Asked again as the frame ends, so a frame that leaves
    // something to start or schedule (a first page) still releases.
    idle = globalThis.__sqliteExplorerBackgroundIdle?.() === true;
    if (idle) return dispatchFrame(event);
    const content = event?.data?.channel === 'rpc' ? event.data.content : undefined;
    // The page's word for the table whose key order is being read now
    // (worker.js startKeyOrderRead) is answered without stopping that read.
    if (globalThis.__sqliteExplorerAnswerKeyOrderIntent?.(content) === true) return undefined;
    held = true;
    let stopping;
    try {
      stopping = globalThis.__sqliteExplorerHoldBackground?.(content);
    } catch (error) {
      reportBackgroundStopFailure(error);
    }
    if (stopping === undefined) return dispatchFrame(event);
    return stopping.then(() => dispatchFrame(event), (error) => {
      reportBackgroundStopFailure(error);
      return dispatchFrame(event);
    });
  }).finally(() => {
    if (held) globalThis.__sqliteExplorerReleaseBackground?.();
    else if (idle && globalThis.__sqliteExplorerBackgroundIdle?.() === false) globalThis.__sqliteExplorerAfterIdleFrame?.();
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
