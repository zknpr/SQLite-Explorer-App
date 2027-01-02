/**
 * Desktop host — owns the open databases, their engines, undo/redo history,
 * settings, and file I/O for the Tauri desktop build. The webview page IS the
 * host (no iframe), so desktop-api.js calls invoke() directly; the only
 * serialization boundaries are worker postMessage (structured clone) and the
 * shell bridge.
 *
 * N databases are open at once. Each is a `DbEntry` in the registry below with
 * its OWN engine instance (a `Worker` for WASM, a shell-issued sidecar id for
 * native), its own undo history, its own session transaction, and its own
 * snapshot of the viewer's per-database UI state. Every existing host method
 * operates on the ACTIVE entry, so the viewer's call sites are unchanged.
 */
import {
    WEBVIEW_TRANSPORT_SURFACES,
    assertWebviewTransportPayload
} from './transport.js';
// The native transport's value codec. The sidecar's stdio transport encodes
// response envelopes with exactly this codec (BigInt/Uint8Array/Error markers,
// ~-escaped scalar sentinels), and the Rust proxy forwards the payload JSON
// verbatim — importing the same module keeps the two ends incapable of drift.
import { NATIVE_SESSION_LOST_BEFORE_CALL, encodeFrameValue } from '../../native/frame-codec.js';
// Values larger than one native frame cross in pieces, inside the call's turn
// of its database's chain (runNativeTurn): see native-transfer.js.
import {
    MAX_NATIVE_TRANSFER_UNITS,
    REQUEST_TRANSFER_METHODS,
    answerWasLost,
    endsTheSession,
    exchangeNativeCall,
    noteLostAnswer
} from '../../native/native-transfer.js';
import { createPerDbStateSnapshot, restorePerDbState, snapshotPerDbState } from './db-ui-state.js';
import { currentRowOrder } from './count-cache.js';
import { historyContentChange } from './desktop-history-change.js';
import { ModificationTracker, estimateUndoMemoryBytes } from '../../../src/core/undo-history.ts';
// Batch edits cross to the engine as one JSON text and their history stays
// there (viewer/worker/engine-history.js): the page keeps a handle.
import { encodeCellEdits, encodeRowIds } from '../../../src/core/history-codec.ts';
import { encodeImportRows } from '../../../src/core/import-request.ts';
import { validateRowId } from '../../../src/core/sql-utils.ts';
import { isPrimaryKeyRecordId } from '../../../src/core/row-identity.ts';
// The worker reports its typed cell-edit refusals as structured `error` data
// beside the message; rebuilding the typed error is what lets desktop-api.js
// re-enter the oversized-replacement confirmation instead of failing the edit.
import { fromCellEditRpcErrorData } from '../../../src/core/cell-edit-policy.ts';
import { keptRowsRequest, MAX_SHOWN_ROW_UNITS, sendHeldToPage } from '../../../src/core/shown-rows.ts';
// The typed refusal the VS Code host raises when a native handle no longer
// names the file the user opened; the desktop raises the same one so the shared
// UI's Reload Database flow (state.reloadRequiredReason) reads identically.
import { DatabaseFileChangedError } from '../../../src/core/database-file-changed.ts';
import {
    ANSWER_CONFIRM,
    ANSWER_NONE,
    ANSWER_STOPPED,
    CONSOLE_STOP_WORDS,
    PENDING_WORDS,
    PENDING_WORD_CHANNEL,
    PENDING_WORD_LENGTH,
    PROBE_WORDS,
    SHARED_WORDS_PROBE,
    STOP_FORCE,
    STOP_IF_SAFE,
    WORD_ANSWER,
    WORD_REQUEST,
    allocateSharedWords,
    countPendingMessage
} from '../../../src/core/console-stop.ts';
import { FILE_IMAGE_CHANNEL } from '../../../src/core/file-image.ts';
import { MAX_CELL_READ_CHUNK_BYTES } from '../../../src/core/cell-read.ts';
import { DATABASE_LOCKED, findTablesWithMissingModules, WASM_ONLY_VIRTUAL_TABLE_MODULES } from '../../../src/core/virtual-table-modules.ts';
import { MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES } from '../../../src/core/webview-transport.ts';
// A plain grid page reaches the page as columns, which become its rows here.
import { withGridPageRows } from '../../../src/core/grid-page-columns.ts';
// The native engine's grid page as packed bytes (bridge.nativeReadPage).
import { NATIVE_PAGE_DECLINED, exchangeNativePage } from '../../native/native-page.js';

/**
 * The reason a database is retired when its sidecar is gone (the shell
 * answers ERR_NATIVE_SIDECAR_EXITED, or no longer knows the id). The session
 * transaction died with the process and SQLite's journal rolls it back, so
 * the unsaved edits are lost, not saved: this says so, and names the remedy.
 */
class NativeEngineStoppedError extends Error {
    constructor(cause) {
        super(
            `The native engine for this database stopped (${cause?.message ?? cause}). `
            + 'Changes that were not saved are lost; use Reload Database to open the file again. '
            + 'The previous undo/redo history has been invalidated.',
            { cause }
        );
        this.name = 'NativeEngineStoppedError';
        this.code = 'ERR_NATIVE_ENGINE_STOPPED';
    }
}

/**
 * The reason a console run failed when its answer was lost with the sidecar
 * still answering: its statements may have written. `keptOpen` is what the
 * transaction probe found after it.
 */
class ConsoleOutcomeUnknownError extends Error {
    constructor(cause, keptOpen) {
        super(
            `The console run got no usable answer (${cause?.message ?? cause}), so its statements may have changed the database. `
            + (keptOpen
                ? 'What the run did not commit or roll back itself is kept as unsaved: Save keeps it, File > Refresh discards it.'
                : 'No transaction is open any more: its changes, and any made before it and not saved, are in the file or were '
                    + 'rolled back. The table now shows what the file holds.'),
            { cause }
        );
        this.name = 'ConsoleOutcomeUnknownError';
        this.code = 'ERR_CONSOLE_OUTCOME_UNKNOWN';
    }
}

/**
 * The reason an edit, an undo or a redo failed when its answer was lost with
 * the sidecar still answering: it may have been applied. The probe after it
 * found the session open, so whatever happened is pending.
 */
class MutationOutcomeUnknownError extends Error {
    constructor(cause, method) {
        // A cell edit's undo and redo send its engine-history handle
        // (undoHistoryEntry / redoHistoryEntry); every other entry's, the entry.
        const what = method === 'undoModification' || method === 'undoHistoryEntry' ? 'undo'
            : method === 'redoModification' || method === 'redoHistoryEntry' ? 'redo' : 'change';
        super(
            `The ${what} got no usable answer (${cause?.message ?? cause}), so it may have been applied. `
            + 'Whatever happened is kept as unsaved: Save keeps it, File > Refresh discards it.',
            { cause }
        );
        this.name = 'MutationOutcomeUnknownError';
        this.code = 'ERR_MUTATION_OUTCOME_UNKNOWN';
    }
}

/**
 * Shell refusals made before the envelope is queued for the sidecar
 * (src-tauri/src/native.rs: the envelope gate, which is where a native
 * FRAME_TOO_LARGE comes from, and submit's full write queue and duplicate
 * id): the request never ran. A transport failure that is none of these, and
 * does not end the session, leaves its outcome unknown -- RPC_TIMEOUT above
 * all, which abandons a request the sidecar goes on running.
 */
const REFUSED_BEFORE_SENDING = [
    'ERR_NATIVE_FRAME_TOO_LARGE',
    'ERR_NATIVE_ENVELOPE_MALFORMED',
    'ERR_NATIVE_METHOD_UNLISTED',
    'ERR_NATIVE_PATH_MISMATCH',
    'ERR_NATIVE_QUERY_TIMEOUT_INVALID',
    'ERR_NATIVE_DUPLICATE_MESSAGE_ID',
    'ERR_NATIVE_WRITE_BACKPRESSURE'
];

const DEFAULT_SETTINGS = Object.freeze({
    // MiB. Enforced by the SHELL at open on BOTH engines (native_open and
    // read_database_bytes both refuse a larger file before spawning or
    // reading anything), like the VS Code host's maxFileSize, which refuses
    // before choosing an engine: a user-selected limit that changing engine
    // cannot lift. The desktop's default is the setting's ceiling
    // (MAX_FILE_SIZE_MB) rather than the extension's 200: its primary engine
    // maps the file instead of inhaling it, so a 400 MiB database is the
    // flagship case, not the failure case. 0 = unlimited.
    maxFileSize: 4000,
    defaultPageSize: 5000,
    instantCommit: 'never',
    doubleClickBehavior: 'inline',
    fileOperations: 'native',
    queryTimeout: 30000,
    maxInlineCellBytes: 1048576,
    // 0 = "never dragged"; initSidebarResize keeps its own default then.
    sidebarWidth: 0,
    maxUndoMemory: 52428800,
    theme: 'system',
    // SQL console history, newest first (see `pushHistory` in the console
    // module: capped at 50 entries of <=4096 chars). Frozen because
    // Object.freeze is shallow — without it a caller mutating the array in
    // place would corrupt the default for the whole session.
    consoleHistory: Object.freeze([])
});

// Worker methods whose successful result must be recorded for undo. The
// worker keeps cell and row history itself (viewer/worker/engine-history.js)
// and answers a handle, which every entry here carries: `updateCell` and
// `insertRow` are therefore never sent as themselves — `invoke` routes them
// through `updateCellBatch` / `insertRowWithHistory`, the two methods that
// keep that history (the route hostBridge.ts takes in VS Code). DDL and
// pragma changes cannot be replayed at all, so they insert barriers instead
// (undo stops there until the next save).

const UNDOABLE_METHODS = new Set([
    'updateCellBatch', 'insertRowWithHistory', 'importRows', 'deleteRows',
    'createView', 'editView', 'dropView'
]);
// A call that carries an undo limit (updateCellBatch, insertRowWithHistory,
// importRows, deleteRows, as invoke builds them) is not held on the
// WebAssembly engine to the 32 MiB a single webview message may hold. The page
// and its worker are one trust domain and the shell never sees these messages;
// the worker refuses such a call, before it writes, when its entry would not fit
// maxUndoMemory, so what the request carries is bounded by that budget. Held to
// the message bound, an import or a paste the budget admitted was refused. The
// aggregate of these messages is then not checked at all; every binary value
// keeps its own bound, and the native engine's requests keep theirs
// (callWorker). Their undo and redo carry an id (undoHistoryEntry).
const UNDO_BUDGETED_CALL = Object.freeze({ undoBudgeted: true });
/**
 * When the host sends the engine the history entries its tracker let go of
 * (dropEngineHistory): once this many ids wait, or once the entries waiting
 * hold this many bytes of engine history (history.bytes, what the tracker
 * charged them).
 */
const HISTORY_DROP_BATCH = 64;
const HISTORY_DROP_BYTES = 1024 * 1024;
const BARRIER_METHODS = new Set([
    'addColumn', 'deleteColumns', 'createTable', 'setPragma', 'replaceOversizedCell',
    // No live webview call site invokes insertRowBatch today; barrier-by-default
    // keeps dirty-tracking honest until someone designs its undo/redo replay.
    'insertRowBatch'
]);

/** How long a change is out before the shell is told of it (watchChangesOnTheirWay). */
const CHANGE_REPORT_MS = 200;
/** The time between two tries of a Save that another program's lock refused (waitToSave). */
const SAVE_RETRY_MS = 500;
/** How long until changes that wait for their file are tried again (waitForHeld): a minute long, and from then on. */
const HELD_RETRY_MS = 2000;
const HELD_SLOW_RETRY_MS = 10000;
const HELD_SLOW_AFTER_MS = 60000;
/**
 * What a database whose unsaved changes are kept beside it, and not in it
 * (holdChanges), still answers: reads of what it shows, and what puts the
 * changes back or ends them. Everything else would change the file without
 * them or hand out their absence. A ROLLBACK is the user's word that they go.
 */
const ANSWERED_WHILE_HELD = new Set([
    'restoreUnsavedChanges', 'initializeDatabase', 'ping', 'fetchTableData', 'fetchTableCount', 'fetchSchema', 'getTableInfo',
    'getPragmas', 'getCellMetadata', 'openCellReadSession', 'readCellChunk', 'closeCellReadSession', 'executeReadQuery',
    'getViewDefinition', 'validateViewDefinition', 'previewViewDefinition', 'findDependentIndexes', 'getImportTarget',
    'historyEntriesHeld', 'dropHistoryEntries', 'startKeyOrderRead'
]);
/** Reads that can start again from the same arguments on a new connection. A chunk belongs to the old snapshot. */
const READ_AGAIN = new Set([
    'fetchTableData', 'fetchTableCount', 'fetchSchema', 'getTableInfo', 'getPragmas', 'getCellMetadata', 'openCellReadSession',
    'executeReadQuery', 'getViewDefinition', 'validateViewDefinition', 'previewViewDefinition', 'findDependentIndexes', 'getImportTarget'
]);
const FILE_NOT_READY = 'The file cannot be read right now. Try again when it is available.';
const OLD_HANDLE_ERROR = /database disk image is malformed|SQLITE_CORRUPT|No database initialized|Cell containment requires a positive column count, got 0/i;
/** The calls that undo or redo: what they write is a step of a history, and nothing without it. */
const REPLAYS = new Set(['undoHistoryEntry', 'redoHistoryEntry', 'undoModification', 'redoModification']);
/** The failure of a change SQLite took back before it was answered as made (putBack), in the words of sqljs-shim.js. */
const CHANGE_NOT_KEPT = 'The change could not be made: an error while the file was read or written took it back.';
/** What a change can fail with that went on after the loss: it names nothing the user did. */
const AFTER_A_LOSS = /^no such (savepoint: |table: (temp\.)?"?__sqlx_)/;
/** A refresh of the page that leaves its pinned rows on their records: nothing it shows has changed. */
const NOTHING_CHANGED = { rowIdentity: { table: null, removedRowIds: [], movedRowIds: [] } };

/** One statement that can only read. Any other console text, a WITH or a leading comment included, may write. */
const ONLY_READS = /^\s*(?:select|values|explain)\b[^;]*(?:;\s*)?$/i;

// The web demo's 16 MiB export cap is a browser-download-path policy (the
// worker RPC can't stream), not a native limit here: the desktop already
// moves whole DB images through saveToDisk. exportTable below assembles the
// chunked result with join('') then re-encodes it with TextEncoder, which
// momentarily holds both the joined string and its encoded bytes at once —
// 512 MiB keeps that worst case to ~1 GiB in-page, matching the worker's own
// 1 GiB hard sanity ceiling on maxExportBytes.
const DESKTOP_EXPORT_MAX_BYTES = 512 * 1024 * 1024;

/**
 * A table export's file from the worker's chunks: UTF-8 bytes, a chunk of which
 * may end inside a character, or strings (a database in another encoding).
 */
function exportFileBytes(chunks) {
    if (!chunks.every((chunk) => chunk instanceof Uint8Array)) return new TextEncoder().encode(chunks.join(''));
    const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
    }
    return bytes;
}

// What a native request that may cross in pieces is checked against before it
// is encoded, in place of the single-frame web transport limits: the largest
// BLOB whose base64 fits one transfer, and a generous bound on the estimated
// encoding. exchangeNativeCall then holds the encoded text to the transfer
// ceiling exactly.
const NATIVE_TRANSFER_MAX_BINARY_BYTES = Math.floor(MAX_NATIVE_TRANSFER_UNITS / 4) * 3;
const NATIVE_TRANSFER_MAX_AGGREGATE_BYTES = 2 * MAX_NATIVE_TRANSFER_UNITS;
// The longest text an import's rows cross as (import-request.ts): JSON inside
// the request's JSON takes at most twice its length, and the rest of the
// request is names. Longer rows cross as objects, which one transfer may hold.
const MAX_IMPORT_TEXT_UNITS = MAX_NATIVE_TRANSFER_UNITS / 2 - 4 * 1024 * 1024;

// Rust canonicalization returns Windows extended paths; native dialogs return
// ordinary drive/UNC paths. Compare those equivalent spellings without changing
// the path sent to the shell. Verbatim-only names must stay distinct: Win32 trims
// trailing dots/spaces and interprets reserved device names in ordinary paths.
function databasePathKey(path) {
    if (typeof path !== 'string') return path;
    let ordinary;
    if (path.startsWith('\\\\?\\UNC\\')) ordinary = '\\\\' + path.slice(8);
    else if (/^\\\\\?\\[A-Za-z]:\\/.test(path)) ordinary = path.slice(4);
    else return path;
    const parts = ordinary.replace(/^[A-Za-z]:\\/, '').split('\\').filter(Boolean);
    if (parts.some(part => /[ .]$|[<>:"|?*]/.test(part)
        || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) return path;
    return ordinary;
}

const STARTUP_DB_NAME = 'untitled.db';

/**
 * How a desktop user raises the undo memory limit, as an undo-budget refusal
 * names it. The desktop's Configuration modal has no undo-memory field; the
 * value lives under this key in the shell's settings.json (DEFAULT_SETTINGS
 * above, persisted by updateExtensionSetting), and the shell names its own
 * file limit the same way ("Configure 'maxFileSize' in settings.json").
 * VS Code's `sqliteExplorer.maxUndoMemory` is not a setting the desktop has.
 */
const UNDO_MEMORY_SETTING = "'maxUndoMemory' in settings.json";

/** sqliteExplorer.maxUndoMemory's bounds in package.json, which the desktop's setting mirrors. */
const MIN_UNDO_MEMORY_BYTES = 1048576;
const MAX_UNDO_MEMORY_BYTES = 536870912;

/** The largest maxFileSize a user can express, in MiB (src/config.ts MAX_FILE_SIZE_MB). */
const MAX_FILE_SIZE_MB = 4000;
const MIB = 1024 * 1024;
/**
 * The most a file that switches to the WebAssembly engine for its FTS3/FTS4
 * tables may hold (see wasmEntryForMissingModules): the desktop's buffered
 * limit, as for exports. A larger file stays on native.
 */
const WASM_SWITCH_MAX_BYTES = 512 * MIB;

// Structured refusals the shell answers with a stable code prefix. The host
// branches on the code; the user sees the sentence after it.
const SHELL_ERROR_CODE = /^ERR_[A-Z_]+:\s*/;
const errorText = (error) => String(error?.message ?? error);
const shellErrorText = (error) => errorText(error).replace(SHELL_ERROR_CODE, '');
const isShellError = (error, code) => {
    const text = errorText(error);
    return text === code || text.startsWith(`${code}:`);
};
/** A save the shell refused with the edits kept, as its sentence alone, which names the remedies; any other error as it came. */
const saveError = (error) => (['ERR_FILE_CHANGED', 'ERR_FILE_READ_ONLY', 'ERR_DATABASE_LOCKED', 'ERR_FILE_UNCHECKED', 'ERR_FILE_UNRESOLVABLE'].some(code => isShellError(error, code))
    ? new Error(shellErrorText(error), { cause: error })
    : error);
/** Why a WebAssembly database is open read-only when the shell says so (writeAccess); the native engine words its own (worker.js classifyWriteRefusal). */
const FILE_READ_ONLY_REASON = 'This database file cannot be written by this process, so it is open read-only.';
/**
 * A WebAssembly open of a file whose native open another program's lock refused (lockedByAnotherProgram), for the
 * page. That program may have written changes it has not finished into the file already, which the copy then shows.
 */
const LOCKED_COPY_NOTICE = 'Another program has this database locked. This copy may hold its unfinished changes. Close that program, then use File > Refresh From Disk.';
/**
 * Whether the shell sent a call nowhere because it could not look at the file (runNativeTurn): nobody knows of a
 * change, the engine never saw the call and its session is as it was.
 */
const fileUnreachable = (error) => error?.code === 'ERR_NATIVE_FILE_UNREACHABLE';
/** Why a database is without an engine when the file could not be looked at after a Refresh From Disk had discarded its changes. */
const UNREACHABLE_RELOAD_REASON = 'SQLite Explorer could not look at the file, so it could not be read again. Use Reload Database when it can be reached.';
/** Why a live database is without an engine after a Refresh From Disk that such a lock refused, when its copy cannot be read either. */
const LOCKED_RELOAD_REASON = 'Another program has this database locked, so it could not be read again. Close that program, then use Reload Database.';
/** An open or a reload the shell refused, as its sentence alone, which the page shows, with its code on the error for callers; any other error as it came. */
const shellRefusal = (error) => {
    const code = SHELL_ERROR_CODE.exec(errorText(error))?.[0].split(':')[0];
    return code ? Object.assign(new Error(shellErrorText(error), { cause: error }), { code }) : error;
};

// The two host methods a RETIRED database (its engine is gone — see
// retireEntry) still answers: one reports the reason, the other is the
// recovery. Every engine-bound method throws the reason instead.
const RETIRED_ENTRY_METHODS = new Set(['initialize', 'refreshFile']);

/**
 * How many databases may be open at once.
 *
 * Every open database costs a whole engine: a WASM one is its own `Worker`
 * holding its own full copy of the file in memory, a native one is its own
 * sidecar process. Nothing bounded the WASM lane — the shell caps native
 * sidecars at 16 (`MAX_NATIVE_SIDECARS`, src-tauri/src/native.rs), and once
 * tabs made opening a one-click habit an unbounded registry was one held ⌘O
 * away from N workers and N copies of the data.
 *
 * The number is deliberately the SHELL's: one cap for both engines means the
 * refusal never depends on which engine served the open, and a native open
 * can't be silently downgraded to WASM by hitting the shell's cap first (a
 * failed `nativeOpen` falls back to bytes on purpose — see tryOpenNative).
 * Enforced at the two lanes that CREATE an entry, after the dedupe, so
 * switching to an already-open file always works at the cap.
 */
export const MAX_OPEN_DATABASES = 16;

/**
 * The answer when nobody can be asked. A destructive host operation (Refresh
 * over unsaved edits, the save an export needs first) asks through
 * `confirmAction`, which the desktop entry fills with the in-page
 * `confirmDestructiveAction`. `window.confirm` cannot stand in: in the shell
 * it is the dialog plugin's async replacement, whose IPC the capabilities
 * refuse, so it never presents and answers a Promise. Without a way to ask,
 * the answer is no.
 */
async function askNobody() {
    return false;
}

/**
 * The file images a window keeps for reopens (keepFileImages): the bytes the shell's
 * read handed a WebAssembly open, kept by its worker while the database is open and by
 * the page for KEPT_IMAGE_TTL_MS after a clean close. One image at most
 * KEPT_IMAGE_MAX_BYTES; all a window keeps, open and closed together, at most
 * KEPT_IMAGES_MAX_BYTES (the oldest closed one goes first; past that an open keeps
 * none). At a close the worker has KEPT_IMAGE_TAKE_MS to hand its image back.
 */
const KEPT_IMAGE_MAX_BYTES = 64 * 1024 * 1024;
const KEPT_IMAGES_MAX_BYTES = 128 * 1024 * 1024;
const KEPT_IMAGE_TTL_MS = 5 * 60 * 1000;
const KEPT_IMAGE_TAKE_MS = 250;

export function createDesktopHost({ bridge, createWorker, confirmAction = askNobody, prepareSpareWorker = false, keepFileImages = false }) {
    // ---- app-global state ---------------------------------------------------
    // Everything here is app-wide by design: one settings store, one webview,
    // one pending-call map. Anything that belongs to a single open database
    // lives on its DbEntry instead.
    let settings = { ...DEFAULT_SETTINGS };
    // Read again when another window changed one (readSettingsAgain): the
    // saves this window sent, how many, and the reads, one after the other.
    let settingsSaved = Promise.resolve();
    let settingsSaves = 0;
    let settingsRead = Promise.resolve();
    let webviewMethods = {};

    let messageCounter = 0;
    /**
     * The console run in flight, or null: the console runs one at a time (its
     * Run is disabled meanwhile), whichever database it was started on.
     * stopConsoleRun reaches it there, not through the database's call chain,
     * which holds every later call behind the run.
     */
    let consoleRun = null;
    // ONE map for every open database and both transports. Ids are globally
    // unique; each entry is tagged with the `dbId` that issued it (and the
    // transport that will answer it) so a response, a worker crash, or a
    // sidecar death can only ever settle or fail its OWN database's calls.
    const pendingCalls = new Map();

    // ---- the registry -------------------------------------------------------
    /** @type {Map<string, object>} dbId -> DbEntry */
    const databases = new Map();
    /** @type {Map<string, Promise<boolean>>} in-flight opens, by requested path */
    const openRequests = new Map();
    /**
     * Opens that have passed the {@link MAX_OPEN_DATABASES} check but have not
     * put their entry in `databases` yet. Counted by the cap so concurrent
     * opens cannot all pass a check against a registry that is still short —
     * see assertRoomForAnotherDatabase.
     */
    let openingEntries = 0;
    let activeId = null;
    let dbIdCounter = 0;

    // Host-issued registry key. Deliberately NOT the shell's native DbId: that
    // token names a sidecar and only exists for native entries, while this one
    // names an open document of either engine. The `db#` spelling cannot be
    // confused with the shell's `db_<n>` in a log line.
    const nextDbId = () => `db#${++dbIdCounter}`;

    const activeEntry = () => (activeId === null ? null : databases.get(activeId) ?? null);

    function requireActiveEntry() {
        const entry = activeEntry();
        if (!entry) throw new Error('No database is open yet');
        return entry;
    }

    /** The open database with this id, which need not be the active one. */
    function requireOpenEntry(dbId) {
        const entry = databases.get(dbId);
        if (!entry) throw new Error('The database was closed before the change was made. Nothing was changed.');
        return entry;
    }

    /**
     * @param {object} init
     * @returns {object} a DbEntry — the complete per-database state.
     */
    /**
     * Forget the engine-side history of entries the tracker let go of
     * (viewer/worker/engine-history.js keeps it in the connection's TEMP
     * tables; the tracker holds only handles). Not a mutation: it opens no
     * transaction and dirties nothing. A database whose engine is gone has
     * nothing to forget. Evicted and cut entries wait until HISTORY_DROP_BATCH
     * ids or HISTORY_DROP_BYTES of their history do (any other discard sends
     * them at once): past its 100 entries the tracker evicts one with every
     * edit, and a drop each was a second round trip for every edit (1,000
     * inserts: 1,999 native calls). A dropped entry is unreachable already, so
     * small ones may wait; one evicted for undo memory is large and goes with
     * the edit that evicted it, so the engine never keeps more than about a
     * MiB of history the limit already let go.
     */
    function dropEngineHistory(entry, entries, { now = false } = {}) {
        entry.pendingHistoryDrops ??= [];
        for (const modification of entries) {
            const id = modification?.history?.id;
            if (!Number.isSafeInteger(id)) continue;
            const bytes = modification.history.bytes;
            entry.pendingHistoryDrops.push(id);
            entry.pendingHistoryDropBytes = (entry.pendingHistoryDropBytes ?? 0) + (Number.isFinite(bytes) && bytes > 0 ? bytes : 0);
        }
        if (entry.pendingHistoryDrops.length === 0) return;
        if (!now && entry.pendingHistoryDrops.length < HISTORY_DROP_BATCH
            && (entry.pendingHistoryDropBytes ?? 0) < HISTORY_DROP_BYTES) return;
        const pending = entry.pendingHistoryDrops;
        entry.pendingHistoryDrops = [];
        entry.pendingHistoryDropBytes = 0;
        if (entry.invalidatedError) return;
        if (entry.engine === 'native' ? entry.nativeDbId === null : entry.worker === null) return;
        for (let start = 0; start < pending.length; start += 4096) {
            try {
                callWorker(entry, 'dropHistoryEntries', [pending.slice(start, start + 4096)]).catch(error => {
                    console.warn('Dropping engine history failed:', error);
                });
            } catch (error) {
                console.warn('Dropping engine history failed:', error);
            }
        }
    }

    /** A fresh undo history for entry, whose discarded entries' engine history is dropped. */
    function newTracker(entry) {
        return new ModificationTracker(100, maxUndoMemoryBytes(), {
            // Evictions come one an edit once the history is full, and a new
            // edit after an undo cuts the redo entries: both batched. A
            // checkpoint, a reset or a revert is rare and sent at once.
            onDiscard: (entries, reason) => dropEngineHistory(entry, entries, { now: reason !== 'evicted' && reason !== 'cut' }),
            // No change is refused, or left out, for the history's limits.
            neverReplayed: true
        });
    }

    /**
     * Replace entry's undo history. dropOld: the connection lives on, so the
     * old entries' engine history is dropped too; a reopen or a retirement
     * already took it.
     */
    function replaceTracker(entry, { dropOld }) {
        const old = entry.tracker;
        entry.tracker = newTracker(entry);
        // A reopen or a retirement took the connection's history with it,
        // drops not yet sent included.
        if (!dropOld) {
            entry.pendingHistoryDrops = [];
            entry.pendingHistoryDropBytes = 0;
        }
        else if (old) dropEngineHistory(entry, old.allEntries(), { now: true });
    }

    function createEntry({ engine, nativeDbId, nativeBoundPath, canonicalPath, currentPath, currentName, isScratch }) {
        const dbId = nextDbId();
        const created = {
            dbId,
            engine,
            // WASM: this database's own Worker (its own sql.js instance and its
            // own in-memory image). Native: null — the engine lives in a
            // sidecar process the shell owns.
            worker: null,
            // WASM: what the check for shared memory found for that worker
            // (probeSharedWords); its console runs carry stop words only when
            // it found them shared.
            sharedWords: null,
            // The shell's opaque sidecar token. Passed back VERBATIM to
            // nativeRpc/nativeClose/nativeExport*; never constructed or parsed
            // here, never reused after close.
            nativeDbId: nativeDbId ?? null,
            // Tail of this database's native call chain (runNativeTurn): the
            // next native call is sent only once this settles.
            nativeQueue: Promise.resolve(),
            // Canonical path this sidecar is bound to (nativeOpen's RETURNED
            // boundPath — layer 3 and the sidecar compare exact strings, so
            // reopen/refresh must reuse this spelling, never the user's).
            nativeBoundPath: nativeBoundPath ?? null,
            // The same path, kept once the sidecar is closed: how the file is
            // found again under another spelling (findEntryByPath). Null when
            // the shell never bound one.
            canonicalPath: canonicalPath ?? nativeBoundPath ?? null,
            tracker: null,
            // The row count asked for and not answered yet (countRows), or null.
            count: null,
            connectionInfo: { isReadOnly: false },
            // On WebAssembly for its FTS3/FTS4 tables (wasmEntryForMissingModules),
            // which a file in WAL mode does not get (wasmOnlyTables).
            leftNativeForTables: false,
            // On WebAssembly because another program had the file locked: Refresh From
            // Disk asks the native engine again (refreshFile), until that engine takes
            // the file or cannot read its tables, whatever refuses it in between.
            copyOfLocked: false,
            // Advances on every (re)initialisation of this database's engine
            // session — open, refresh, fallback — and rides every connection
            // result. The page's async intents (a confirmation left open, an
            // in-flight edit) capture it and refuse to complete against a
            // replaced connection; the VS Code host reports its document
            // generation the same way. Per entry, because each open database
            // is its own connection: a global counter would let a reload of
            // one database invalidate what another's modal captured.
            connectionGeneration: 0,
            // Set when this database's connection was RETIRED: the shell
            // refused an envelope because the file the sidecar was bound to
            // is no longer the file at that path (device/inode differ), or a
            // reopen failed. The engine is gone (worker/nativeDbId null), the
            // history was discarded, and every engine-bound method answers
            // with this error until refreshFile reopens the file — the page
            // shows its message beside a Reload Database button
            // (state.reloadRequiredReason). Null while the connection is live.
            invalidatedError: null,
            // The teardown of a retirement started from a call's failure
            // handler, which cannot await it (retireEntry). A reopen waits for
            // it, so the closing of the old sidecar never runs beside the open
            // of the new one.
            retirement: null,
            currentPath: currentPath ?? null,   // absolute path on disk (null = no write-back target)
            currentName: currentName,
            // The session transaction: the native engine executes against the
            // REAL file, so "edits are pending until Save" is SQLite's own
            // transaction — first mutation BEGINs, Save COMMITs, refresh/close
            // ROLLBACK. WASM gets the same contract from its in-memory image.
            nativeTxnOpen: false,
            // The session BEGIN on its way (ensureSessionTxn), or null.
            sessionBegin: null,
            // Native: why changes that the grid may still show are gone, and whether
            // before any COMMIT, until the page has read it again (reloadWithout), or null.
            failedCommit: null,
            // Native: the error that says so of the last unsaved changes SQLite took
            // back, or null. A Save asked for before it saves none of them (saveToDisk).
            loss: null,
            // Native: the transactions this sidecar said SQLite ended by itself (hearOfLoss).
            lostSessions: { nativeDbId: null, count: 0 },
            // A restore can open the same file again before it can put the changes back.
            reopened: { count: 0, awaitingHistory: false },
            // A restore or Refresh still to confirm, or a file the shell could not reach.
            retryOpen: null,
            // Changes that got no answer, while the host asks whether they could still be pending.
            checkingChanges: 0,
            // Native: the unsaved changes are kept beside the database and could not be
            // put back yet: why, and the next try (holdChanges), or null.
            held: null,
            // The undo or redo whose entry the history has moved already, until it is
            // answered: { back(), unsaved } (stepOut), or null.
            step: null,
            // Loads of the page under way that follow a loss (showAgain).
            showingAgain: 0,
            // WASM: the write of the file under way (saveToDisk), or null.
            fileWrite: null,
            // The changes, undo and redo steps and Saves asked for and not ended (takeTurn).
            turns: new Set(),
            // The changes the page is about to ask for (host.changeComing).
            comingChanges: new Set(),
            // A Save that another program's lock refused and that is finished
            // here once it can be (waitToSave), or null; which line the page
            // shows of it (tellSave), or null; and the questions to close this
            // database that are open, behind which nothing is saved (host.holdSave).
            saveWait: null,
            saveLine: null,
            saveHolds: 0,
            // While a change is on its way (watchChangesOnTheirWay): the timer
            // set as the first began, and whether the shell was told of it.
            changeTimer: null,
            changeReported: false,
            // What its rows stood by as another database was put in front (rowsMark), or null.
            parkedRows: null,
            // Replica of the worker dispatch's cell-read-session guard, tracked
            // here because the sidecar serves exportDatabase ABOVE that guard:
            // the host refuses native exports while a session is open, with the
            // worker's own message, so both engines answer identically.
            cellReadSession: null,
            // The boot placeholder: an empty in-memory database nobody asked
            // for. Replaced (not accumulated) by the first real open.
            isScratch: isScratch === true,
            // A typed cell text the engine does not hold yet; see noteCellDraft.
            hasCellDraft: false,
            // This database's slice of the viewer's `state` singleton, parked
            // here while another database is active. See setActiveDb. `dbId` is
            // stamped into it so asynchronous UI work can tell which database
            // the state it is about to commit into was fetched for.
            uiState: { ...createPerDbStateSnapshot(), dbId }
        };
        created.tracker = newTracker(created);
        return created;
    }

    /** What an engine and its open session give an entry (createEntry, initializeWorkerDatabase); the rest is the tab's own. */
    const ENGINE_SESSION_FIELDS = ['engine', 'worker', 'sharedWords', 'nativeDbId', 'nativeBoundPath', 'canonicalPath',
        'connectionInfo', 'leftNativeForTables', 'copyOfLocked', 'moduleCandidates', 'queryTimeoutMs', 'rowPageTables',
        'cellReadSession', 'nativeTxnOpen', 'sessionBegin', 'failedCommit', 'lostSessions', 'reopened', 'retryOpen'];

    const hasNativeBridge = () =>
        typeof bridge.nativeAvailable === 'function'
        && typeof bridge.nativeOpen === 'function'
        && typeof bridge.nativeRpc === 'function'
        && typeof bridge.nativeClose === 'function';

    /**
     * The configured open bound in BYTES, 0 meaning unlimited — the value both
     * shell open paths receive. settings.json is webview-writable and may hold
     * anything: a non-number, NaN, Infinity or a negative value would disable
     * every `size > limit` comparison, so those fall back to the default
     * (src/config.ts getMaximumFileSizeBytes applies the same rule), and the
     * ceiling is the largest value the setting can express.
     */
    function maxFileSizeBytes() {
        const configured = settings.maxFileSize;
        if (typeof configured !== 'number' || !Number.isFinite(configured) || configured < 0) {
            return DEFAULT_SETTINGS.maxFileSize * MIB;
        }
        return Math.min(configured, MAX_FILE_SIZE_MB) * MIB;
    }

    /**
     * The undo memory limit in BYTES, as the VS Code host reads its
     * sqliteExplorer.maxUndoMemory (src/config.ts getMaxUndoMemoryBytes, whose
     * schema in package.json is a number from 1 MiB to 512 MiB, default 50 MiB;
     * 0 has no meaning there and is below the minimum). settings.json is
     * webview-writable and hand-editable: a value that is not a finite number
     * ("52428800" in quotes, null) is the default, and a number is floored and
     * clamped into the range. Every undo limit, tracker and refusal uses this
     * figure. A value read differently from how it was written is reported
     * once, on the console (the desktop has no settings-error surface; a bad
     * maxFileSize falls back silently), with what is used instead.
     */
    function maxUndoMemoryBytes() {
        const configured = settings.maxUndoMemory;
        if (Number.isSafeInteger(configured)
            && configured >= MIN_UNDO_MEMORY_BYTES && configured <= MAX_UNDO_MEMORY_BYTES) {
            return configured;
        }
        const used = typeof configured !== 'number' || !Number.isFinite(configured)
            ? DEFAULT_SETTINGS.maxUndoMemory
            : Math.min(MAX_UNDO_MEMORY_BYTES, Math.max(MIN_UNDO_MEMORY_BYTES, Math.floor(configured)));
        const shown = typeof configured === 'string' ? JSON.stringify(configured) : String(configured);
        if (!reportedUndoMemorySettings.has(shown)) {
            reportedUndoMemorySettings.add(shown);
            console.warn(
                `settings.json: maxUndoMemory ${shown.slice(0, 80)} is not a whole number of bytes from `
                + `${MIN_UNDO_MEMORY_BYTES} to ${MAX_UNDO_MEMORY_BYTES}; using ${used}.`
            );
        }
        return used;
    }
    /** The invalid maxUndoMemory values already reported, so each is reported once. */
    const reportedUndoMemorySettings = new Set();

    /** The reload-required half of a connection result — present only for a retired entry. */
    const reloadRequired = (entry) => (
        entry.invalidatedError ? { reloadRequiredReason: entry.invalidatedError.message } : {}
    );

    // ---- worker RPC ---------------------------------------------------------

    /**
     * Shared response routing for BOTH transports and every open database —
     * one pending map, one settle path, whichever side produced the envelope.
     * `sourceDbId` is the database whose transport delivered it.
     */
    // The code of a rejected call's in-band response, for its outcome
    // (runOutcomeUnknown); native-transfer.js marks a lost answer.
    const inBandRefusalCodes = new WeakMap();
    /** Whether `error` is a native open refused because another program holds the file's lock (worker.js names it). */
    const lockedByAnotherProgram = (error) => inBandRefusalCodes.get(error) === 'ERR_NATIVE_DATABASE_LOCKED';
    /** Whether `error` is a COMMIT refused because another program has the file locked, with the changes still pending. */
    const saveLocked = (error) => inBandRefusalCodes.get(error) === 'ERR_NATIVE_COMMIT_LOCKED';
    /** The errors of a Save that left its changes pending, so the next one writes them (saveOnChange). */
    const keptPending = new WeakSet();
    /** Why a Save failed, without what its error says of the changes (notSaved). */
    const saveReasons = new WeakMap();

    function settleFromEnvelope(envelope, sourceDbId) {
        if (envelope?.channel !== 'rpc' || envelope.content?.kind !== 'response') return;
        const { messageId, success, data, errorMessage, error } = envelope.content;
        const pending = pendingCalls.get(messageId);
        if (!pending) return;
        if (pending.dbId !== sourceDbId) {
            // A transport answered with another database's messageId. Refusing
            // (rather than settling) is the fail-closed choice: no engine may
            // ever hand a different database's caller its rows. The call stays
            // pending and settles from its own transport — or dies with its own
            // database's fanout.
            console.warn(
                `Refused a ${pending.method} response delivered by ${sourceDbId}: `
                + `the call belongs to ${pending.dbId}`
            );
            return;
        }
        pendingCalls.delete(messageId);
        if (success) pending.resolve(data);
        else {
            const failure = fromCellEditRpcErrorData(error)
                ?? new Error(errorMessage || `Worker call failed: ${pending.method}`);
            inBandRefusalCodes.set(failure, typeof error?.code === 'string' ? error.code : null);
            pending.reject(failure);
        }
    }

    function rejectPending(messageId, error) {
        const pending = pendingCalls.get(messageId);
        if (!pending) return;
        pendingCalls.delete(messageId);
        pending.reject(error);
    }

    /** Fails every in-flight call belonging to ONE database, and only those. */
    function failEntryPendingCalls(entry, error) {
        for (const [messageId, pending] of [...pendingCalls]) {
            if (pending.dbId !== entry.dbId) continue;
            pendingCalls.delete(messageId);
            pending.reject(error);
        }
    }

    /**
     * `entry`'s engine: a new worker, asked whether shared memory reaches it
     * (probeSharedWords), or `taken` (adoptPlaceholderWorker), a placeholder's
     * worker with the answer that worker gave, which is the worker's own; its
     * answers and errors are this entry's.
     */
    function bootWorkerFor(entry, taken = null) {
        entry.workerFailure = null;
        const worker = taken?.worker ?? createWorker();
        entry.worker = worker;
        // Whether this worker gets the console's stop words (probeSharedWords),
        // asked before its first RPC; the answer is this worker's alone.
        const sharing = taken?.sharing ?? probeSharedWords(worker);
        entry.sharedWords = sharing;
        entry.worker.onmessage = (event) => {
            if (sharing.state === 'pending' || event.data?.channel === SHARED_WORDS_PROBE) {
                if (settleSharedWordsCheck(sharing, event.data)) {
                    handOverPendingWord(worker, sharing);
                    return;
                }
            }
            if (event.data?.channel === FILE_IMAGE_CHANNEL) {
                entry.fileImageAnswer?.(event.data);
                return;
            }
            settleFromEnvelope(event.data, entry.dbId);
        };
        entry.worker.onerror = (error) => {
            const failure = new Error(`Worker crashed: ${error?.message ?? error}`);
            // Kept for a WebAssembly open's first call: its worker starts
            // while the shell reads the file (openEngineFor), when a failure
            // has no call to fail yet.
            entry.workerFailure ??= failure;
            // Only THIS database's WASM calls die with THIS worker. The pending
            // map is shared across every open database and both transports:
            // another database's worker call, and any in-flight native RPC
            // alive on bridge.nativeRpc, must settle from their own responses
            // rather than be spuriously failed by this crash.
            for (const [messageId, pending] of [...pendingCalls]) {
                if (pending.dbId !== entry.dbId || pending.transport !== 'wasm') continue;
                pendingCalls.delete(messageId);
                pending.reject(failure);
            }
        };
    }

    const closedEntryError = (entry, method) => new Error(
        `Cannot run ${method}: the database "${entry.currentName}" is closed`
    );

    /**
     * The turn of one operation on a database: a 'change' (an edit, DDL, an
     * import), a 'console' run, a 'step' (an undo or a redo), a 'save' or a
     * 'refresh' (from disk). A step
     * takes the newest change the history holds, and a change or a Save on its
     * way is not in it yet: undo would take back the change before it, or have
     * its result called saved. A Save that did not wait for such a change would
     * find nothing unsaved and answer "Saved". A console run is to read and
     * write what those changes left, and a change that has begun may still wait
     * for its BEGIN, with nothing sent. A refresh discards every change, and
     * asks first, so it has to see them all. So these wait for everything asked
     * for before them to end, and what is asked for after a step or a refresh
     * waits for it: until a refresh ends the engine holds what it is about to
     * replace. Changes do not wait for each other, nor for a Save or a run that
     * has begun, and begin in the order they were asked for.
     *
     * `ready` is null when nothing is waited for, and otherwise rejects when
     * the database was closed, retired or reloaded meanwhile: the operation was
     * meant for what the page showed then. The caller calls `begun` once it has
     * issued its call and `end` when it is over, however it ended. A turn must
     * not ask for another: a Save on every change is part of that change's
     * (saveToDisk).
     */
    function takeTurn(entry, kind, method, mayChange = kind !== 'save' && kind !== 'refresh') {
        const waits = [...entry.turns]
            .map(turn => (kind !== 'change' || turn.kind === 'step' || turn.kind === 'refresh' ? turn.ended : turn.waiting))
            .filter(wait => wait !== null);
        const generation = entry.connectionGeneration;
        let begun = () => {};
        let end;
        const turn = {
            kind,
            mayChange,
            waiting: waits.length === 0 ? null : new Promise(resolve => { begun = resolve; }),
            ended: new Promise(resolve => { end = resolve; })
        };
        entry.turns.add(turn);
        watchChangesOnTheirWay(entry);
        // A waiting Save is not to write this change. Auto-Commit saves again at
        // the end of it, so the page is told then, if that Save told it nothing.
        if (mayChange && endSaveWait(entry) && settings.instantCommit !== 'always') tellSave(entry, 'changed');
        return {
            /** Whether a change beside this one is on its way. */
            besideChange: () => changeOnItsWay(entry, turn),
            ready: waits.length === 0 ? null
                : Promise.all(waits).then(() => assertSameConnection(entry, generation, kind, method)),
            begun() {
                turn.waiting = null;
                begun();
            },
            end() {
                entry.turns.delete(turn);
                watchChangesOnTheirWay(entry);
                if (entry.saveLine === 'waiting' && entry.saveWait === null && !changeOnItsWay(entry)) {
                    tellSave(entry, entry.tracker.hasUncommittedChanges() ? 'changed' : 'ended');
                }
                begun();
                end();
            }
        };
    }

    /** After a wait: throws unless entry still is the connection it was at `generation`. */
    function assertSameConnection(entry, generation, kind, method) {
        // A Save says itself what a retired database means for it, and a refresh
        // opens it again.
        if (entry.invalidatedError && kind !== 'save' && kind !== 'refresh') throw entry.invalidatedError;
        if (databases.get(entry.dbId) !== entry) throw closedEntryError(entry, method);
        if (kind !== 'refresh' && entry.connectionGeneration !== generation && !entry.invalidatedError) {
            throw new Error(`Cannot run ${method}: the database "${entry.currentName}" was reloaded meanwhile`);
        }
    }

    /** What is about to take its turn as a change or a run (inTurn waits for it); the answer says it has. */
    function announceChange(entry) {
        let asked;
        const coming = new Promise(resolve => { asked = resolve; });
        entry.comingChanges.add(coming);
        watchChangesOnTheirWay(entry);
        return () => {
            entry.comingChanges.delete(coming);
            watchChangesOnTheirWay(entry);
            asked();
        };
    }

    /**
     * `run` in its turn (takeTurn): called at once when nothing is waited for,
     * and `onWaiting` when something is. A step and a Save first wait for the
     * changes the page is about to ask for (host.changeComing), which take
     * their turns before them.
     */
    async function inTurn(entry, kind, method, run, onWaiting) {
        if (kind !== 'change' && entry.comingChanges.size > 0) {
            onWaiting?.();
            const generation = entry.connectionGeneration;
            await Promise.all(entry.comingChanges);
            assertSameConnection(entry, generation, kind, method);
        }
        const turn = takeTurn(entry, kind, method);
        try {
            if (turn.ready) {
                onWaiting?.();
                await turn.ready;
            }
            // Opening the file again changes which undo and redo entries exist.
            if (kind === 'step' && entry.retryOpen) await runNativeTurn(entry, method, () => {});
            const running = run();
            turn.begun();
            return await running;
        } finally {
            turn.end();
        }
    }

    /**
     * The boot placeholder whose worker a WebAssembly open can take, or null:
     * clean (the open replaces it, commitEntry), on the WebAssembly engine
     * with a live worker, and idle, with no call in flight and no console run.
     * That worker has loaded sql.js and opened a connection, which a new
     * worker spends 11-21 ms on, much of it after the shell's read of a large
     * file (the module comes through the scheme handler that delivers the
     * file).
     */
    function idlePlaceholder() {
        for (const candidate of databases.values()) {
            // The active one only: an open's commit replaces the placeholder
            // it moves away from (commitEntry), and a placeholder kept as a
            // tab beside another database (edited, then undone) is the user's.
            if (candidate.dbId !== activeId) continue;
            if (!candidate.isScratch || candidate.engine !== 'wasm' || candidate.worker === null) continue;
            if (candidate.invalidatedError || candidate.workerFailure || candidate.tracker.hasUncommittedChanges()) continue;
            if (consoleRun?.entry === candidate) continue;
            let busy = false;
            for (const pending of pendingCalls.values()) if (pending.dbId === candidate.dbId) busy = true;
            if (!busy) return candidate;
        }
        return null;
    }

    /**
     * `entry` takes `placeholder`'s worker, which the placeholder reaches no
     * more: until the open commits (and commitEntry removes it) a call on it
     * is refused as on a closed database. initializeDatabase closes the
     * placeholder's connection and opens the new database in the same worker,
     * as a Refresh From Disk reopens in place; what stays in the worker is its
     * module (sql.js, the progress handler's pointer), not the connection's.
     */
    function adoptPlaceholderWorker(entry, placeholder) {
        // The check for shared memory went to this worker at its boot and
        // stays true of it: it travels with the worker, so a console run on
        // the new database carries stop words exactly when the placeholder's
        // would have.
        const taken = { worker: placeholder.worker, sharing: placeholder.sharedWords };
        placeholder.worker = null;
        placeholder.sharedWords = null;
        bootWorkerFor(entry, taken);
    }

    /**
     * A WebAssembly worker started ahead, holding no database: it loads sql.js
     * as it starts and opens and closes an empty connection (worker.js
     * startSqlJsLoad), and is asked about shared memory at its boot
     * (probeSharedWords). A WebAssembly open that finds no clean placeholder
     * takes it once the shell's read has answered (takeSpareWorker), so its
     * sql.js is ready when its bytes arrive: started with the open, the
     * module waits out a large file's delivery and the first connection pays
     * the module's start (an open of 60 MB beside another database: 36 ms
     * against 29 in the placeholder's worker, in the app). Kept, one at most,
     * while the window holds a WebAssembly database that the next open does
     * not replace: one that is not a clean placeholder (reconcileSpareWorker).
     * A window with native databases only, or only the boot placeholder,
     * keeps none.
     */
    let spareWorker = null;
    /** Set once a spare reported an error: none is started again (a worker that cannot load would fail each time), and opens start their own. */
    let spareWorkerFailed = false;

    /**
     * Closed WebAssembly databases' file images, by the path as the page opened it:
     * `{ image, timer }`, the bytes the shell's read of that path handed its open,
     * exactly (the worker kept them; sql.js opened a copy). A reopen of the path
     * takes its image and opens it anew, in a new connection, when the shell says
     * the file is still exactly what that read took (bridge.databaseUnchanged: the
     * read's checks, then this window's record of a read under this spelling at the
     * generation the file has now); any other answer reads the file as before. Kept
     * only for a database closed with nothing unsaved and no transaction open
     * (keepImageOnClose); dropped when the path is read, opened or saved again, after
     * KEPT_IMAGE_TTL_MS, and first when the window's budget needs the room.
     */
    const keptImages = new Map();
    /**
     * The entries whose worker keeps an image (`entry.imageBytes`), from the
     * moment an open is admitted, before its initializeDatabase is sent: opens in
     * flight together (a Finder multi-selection) count against the budget too,
     * not only the databases already registered.
     */
    const imageHolders = new Set();

    /** The bytes of every image this window keeps: its workers', open or opening, and the closed databases'. */
    function heldImageBytes() {
        let held = 0;
        for (const entry of imageHolders) held += entry.imageBytes ?? 0;
        for (const { image } of keptImages.values()) held += image.byteLength;
        return held;
    }

    /** `entry`'s worker keeps no image any more (or never will): it leaves the budget. */
    function releaseImage(entry) {
        entry.imageBytes = 0;
        imageHolders.delete(entry);
    }

    /** Whether an open's image of `size` bytes may be kept, letting the oldest closed ones go to make room. */
    function admitImage(size) {
        if (!keepFileImages || size > KEPT_IMAGE_MAX_BYTES) return false;
        for (const path of keptImages.keys()) {
            if (heldImageBytes() + size <= KEPT_IMAGES_MAX_BYTES) break;
            dropKeptImage(path);
        }
        return heldImageBytes() + size <= KEPT_IMAGES_MAX_BYTES;
    }

    function dropKeptImage(path) {
        const kept = keptImages.get(path);
        if (!kept) return;
        clearTimeout(kept.timer);
        keptImages.delete(path);
    }

    /** The closed database's image kept for `path`, which is let go here: it serves one open at most. */
    function takeKeptImage(path) {
        const kept = keptImages.get(path);
        dropKeptImage(path);
        return kept?.image ?? null;
    }

    /**
     * At a close: `entry`'s worker hands back the image it kept (src/core/file-image.ts)
     * when the database has nothing unsaved and no transaction open; the page keeps it
     * for the path. Nothing is asked while a call or a console run is in flight
     * on it (the take would wait behind it), and a worker that does not answer
     * within KEPT_IMAGE_TAKE_MS keeps it from being kept, never the close from
     * going on.
     */
    async function keepImageOnClose(entry) {
        const size = entry.imageBytes ?? 0;
        // Counted until the page keeps it or nobody does.
        try {
            await takeImageOnClose(entry, size);
        } finally {
            releaseImage(entry);
        }
    }

    async function takeImageOnClose(entry, size) {
        if (size === 0 || entry.engine !== 'wasm' || !entry.currentPath || entry.worker === null
            || entry.workerFailure || entry.invalidatedError || entry.tracker.hasUncommittedChanges()
            || consoleRun?.entry === entry) return;
        // A worker still answering a call would answer the take only after it:
        // the close does not wait behind work (a grid page on 60 MB took 80 ms).
        for (const pending of pendingCalls.values()) if (pending.dbId === entry.dbId) return;
        const answer = await new Promise((resolve) => {
            const timer = setTimeout(() => resolve(null), KEPT_IMAGE_TAKE_MS);
            entry.fileImageAnswer = (data) => { clearTimeout(timer); resolve(data); };
            try {
                postToWorker(entry.worker, entry.sharedWords, { channel: FILE_IMAGE_CHANNEL, op: 'take' });
            } catch {
                clearTimeout(timer);
                resolve(null);
            }
        });
        entry.fileImageAnswer = null;
        const image = answer?.image;
        if (!(image instanceof Uint8Array) || image.byteLength !== size || answer.inTransaction !== false) return;
        dropKeptImage(entry.currentPath);
        const timer = setTimeout(() => dropKeptImage(entry.currentPath), KEPT_IMAGE_TTL_MS);
        // A timer must not hold a test process open (Node); a page's is a number.
        timer?.unref?.();
        keptImages.set(entry.currentPath, { image, timer });
    }

    /** `entry`'s worker lets its image go: the file is about to change (a Save, a Save As). */
    function dropWorkerImage(entry) {
        if (!entry.imageBytes) return;
        releaseImage(entry);
        try {
            if (entry.worker) postToWorker(entry.worker, entry.sharedWords, { channel: FILE_IMAGE_CHANNEL, op: 'drop' });
        } catch (error) {
            console.warn('Dropping the kept file image failed:', error);
        }
    }

    /**
     * Whether the image kept for `path` is still exactly the file (bridge.databaseUnchanged).
     * Anything but a yes, a refusal included, is no: the read that follows then
     * refuses, or reads, as it always did.
     */
    async function keptImageStillCurrent(path, maxBytes) {
        if (typeof bridge.databaseUnchanged !== 'function') return false;
        try {
            return await bridge.databaseUnchanged(path, maxBytes) === true;
        } catch {
            return false;
        }
    }

    /**
     * What opening the file at `path` on the WebAssembly engine adds when this
     * process cannot write it (bridge.databaseWritable): a read-only session, as
     * the native engine opens such a file by itself. That engine finds out by
     * writing; this one holds a copy, so the shell is asked, beside every read
     * and every reopen of a kept image, never after it. No answer adds nothing:
     * the shell checks again at a Save.
     */
    async function writeAccess(path) {
        if (typeof bridge.databaseWritable !== 'function') return {};
        let writable;
        try {
            writable = await bridge.databaseWritable(path);
        } catch (error) {
            console.warn(`Whether ${path} can be written is not known:`, error);
            return {};
        }
        return writable === false ? { readOnlyMode: true, readOnlyReason: FILE_READ_ONLY_REASON } : {};
    }

    /** Every WebAssembly read of a database file: what was kept for the path is not the file any more once it is read again. */
    function readFile(path, maxBytes) {
        dropKeptImage(path);
        return bridge.readDatabaseBytes(path, maxBytes);
    }

    function reconcileSpareWorker() {
        // The app's page asks for it (desktop-viewer.js); a host made
        // without it never starts one.
        if (!prepareSpareWorker) return;
        if (spareWorker?.failed) {
            const { worker, sharing } = spareWorker;
            spareWorker = null;
            try { worker.terminate(); } catch { /* already gone */ }
            releasePendingWord(sharing);
        }
        let wanted = false;
        for (const candidate of databases.values()) {
            if (candidate.engine === 'wasm' && !(candidate.isScratch && !candidate.tracker.hasUncommittedChanges())) wanted = true;
        }
        if (spareWorkerFailed) wanted = false;
        if (wanted && spareWorker === null) {
            const worker = createWorker();
            const spare = { worker, sharing: probeSharedWords(worker), failed: false };
            worker.onmessage = (event) => {
                if ((spare.sharing.state === 'pending' || event.data?.channel === SHARED_WORDS_PROBE)
                    && settleSharedWordsCheck(spare.sharing, event.data)) handOverPendingWord(worker, spare.sharing);
            };
            worker.onerror = () => {
                spare.failed = true;
                spareWorkerFailed = true;
            };
            spareWorker = spare;
        } else if (!wanted && spareWorker !== null) {
            const { worker, sharing } = spareWorker;
            spareWorker = null;
            try {
                worker.terminate();
            } catch (error) {
                console.warn('Worker terminate failed:', error);
            }
            releasePendingWord(sharing);
        }
    }

    /** `entry` takes the spare worker (and its answer about shared memory), if a healthy one is there. */
    function takeSpareWorker(entry) {
        const spare = spareWorker;
        if (spare === null) return false;
        spareWorker = null;
        if (spare.failed) {
            try { spare.worker.terminate(); } catch { /* already gone */ }
            releasePendingWord(spare.sharing);
            return false;
        }
        bootWorkerFor(entry, { worker: spare.worker, sharing: spare.sharing });
        return true;
    }

    /**
     * After an open that took the placeholder's worker failed: the worker is
     * gone with the open, and the placeholder, if it is still there, gets a
     * new one and its empty database again, as at boot.
     */
    async function restorePlaceholder(placeholder) {
        if (databases.get(placeholder.dbId) !== placeholder || placeholder.worker !== null) return;
        bootWorkerFor(placeholder);
        try {
            await initializeWorkerDatabase(placeholder, placeholder.currentName, {});
        } catch (error) {
            console.warn('The boot placeholder could not reopen after a failed open:', error);
        }
    }

    /**
     * Sends one native call for `entry` only after the previous one settled.
     * The shell runs every native_rpc body as its own task on tauri's
     * multi-thread runtime, so two calls sent together can reach the sidecar's
     * stdin in the other order, and the sidecar executes frames in arrival
     * order: an edit and the read after it, or an edit and an export, could
     * run swapped. Nothing in the shell orders them, so the order is kept
     * here. The sidecar runs one frame at a time anyway; only the round trip
     * between two calls is lost.
     *
     * `send(nativeDbId)` runs at the call's turn, after the closed and retired
     * checks callWorker makes at enqueue are made again: while the call waited
     * the entry may have been retired, closed, moved to the WebAssembly engine
     * or bound to another sidecar, and a call is never sent to a connection
     * other than the one it was issued against. The chain advances when the
     * call's own promise settles (an answer, a transport refusal, or the
     * close/retire fanout), so a failed call never holds up the ones behind it.
     * A row count in flight gives way to the call (countGivesWay). A call the
     * shell did not send because it could not look at the file fails with the
     * shell's sentence alone (fileUnreachable), as an error of its own: the one
     * it came as is marked a lost answer, which may have run.
     */
    function runNativeTurn(entry, method, send, args = []) {
        countGivesWay(entry, method, args);
        const issuedTo = entry.nativeDbId;
        let started = false;
        const run = () => {
            if (entry.invalidatedError) throw entry.invalidatedError;
            if (entry.engine !== 'native' || entry.nativeDbId === null || entry.nativeDbId !== issuedTo) {
                throw closedEntryError(entry, method);
            }
            // At its turn, not when it was asked for: a call before it may have lost the changes.
            if (entry.held && !ANSWERED_WHILE_HELD.has(method) && !(method === 'runQuery' && args[0] === 'ROLLBACK')) {
                throw refusedWhileHeld(entry);
            }
            started = true;
            return send(issuedTo);
        };
        const closing = method === 'closeCellReadSession';
        const checked = () => {
            // A snapshot refuses the file check itself. Close it first, leaving
            // the check due before the next ordinary call on this connection.
            if (entry.retryOpen && !closing && runsOn(entry, issuedTo) && method !== 'initializeDatabase' && method !== 'restoreUnsavedChanges') {
                return retryOpening(entry, issuedTo).then(run);
            }
            return run();
        };
        const turn = entry.nativeQueue.then(() => {
            if (entry.cellReadSession?.retry && !closing && method !== 'initializeDatabase' && runsOn(entry, issuedTo)) {
                return finishCellClose(entry, issuedTo, entry.cellReadSession).then(checked);
            }
            return checked();
        }).catch((error) => {
            if (closing && answerWasLost(error) && runsOn(entry, issuedTo) && entry.cellReadSession?.id === args[0]
                && typeof args[0] === 'string') entry.cellReadSession.retry = true;
            if (!isShellError(error, 'ERR_NATIVE_FILE_UNREACHABLE')) {
                // A missing answer to the close or file check is not a
                // missing answer to a change that never reached send().
                if (!started && answerWasLost(error)) throw new Error(errorText(error), { cause: error });
                throw error;
            }
            // The sidecar may never have seen the drive go. Check the handle
            // before a new change can run entirely from SQLite's cache.
            if (runsOn(entry, issuedTo) && !entry.held) entry.retryOpen ??= 'check';
            throw shellRefusal(error);
        });
        entry.nativeQueue = turn.then(() => undefined, () => undefined);
        return turn;
    }

    /**
     * The inspector and Save Full both release their snapshot even on a failed
     * read. If that close got no answer, finish it in the next native turn.
     * The worker acknowledges an already closed or expired session by id.
     */
    async function finishCellClose(entry, nativeDbId, session) {
        const method = 'closeCellReadSession';
        let reply;
        try {
            reply = await callInTurn(entry, nativeDbId, method, [session.id]);
        } catch (error) {
            throw nativeCallFailed(entry, nativeDbId, method, error);
        }
        await hearOfLoss(entry, nativeDbId, reply, method);
        if (reply.success !== true) throw new Error(reply.errorMessage || FILE_NOT_READY);
        if (entry.cellReadSession === session) entry.cellReadSession = null;
    }

    /** A close already requested can finish in the next turn. */
    const snapshotActive = entry => entry.cellReadSession !== null && !entry.cellReadSession.retry;

    // ---- row counts --------------------------------------------------------
    // COUNT(*) can read a whole table, and an engine answers one call at a
    // time. So a count gives way: the next call on its database stops it, and
    // it is asked again once the database is idle. The calls and their order
    // are those of a count that ran to its end; only its read is cut short. The
    // stop is the shell's out-of-band native_stop_console; on WebAssembly the
    // worker sees the call waiting (worker.js countStopControl).

    /** How often a count gives way. The next run is not stopped, so a count ends while the user keeps working. */
    const COUNT_STOPS = 3;
    /** How long a database is without a call before a stopped count is asked again. */
    const COUNT_IDLE_MS = 100;
    /** The longest a stopped count waits for that. */
    const COUNT_WAIT_MAX_MS = 1000;
    /** What a count resolves to when the page left the rows it counts, or asked for another. */
    const COUNT_SUPERSEDED = Object.freeze({ superseded: true });
    /** A stopped count's turn came with nothing sent yet (its beforeSend). */
    const COUNT_NOT_SENT = Symbol('row count gave way before it was sent');

    /** The rows a count, or a page read, names of its table. */
    const rowsNamed = (options) => JSON.stringify([
        options?.filters ?? [], options?.globalFilter ?? null, options?.globalFilter ? options.globalFilterColumns ?? null : null
    ]);

    /**
     * fetchTableCount: its answer, or COUNT_SUPERSEDED. One count a database: a
     * request for the same one joins it, any other takes its place.
     */
    function countRows(entry, args) {
        const key = JSON.stringify(args);
        const before = entry.count;
        if (before !== null) {
            if (before.key === key && !before.left) return before.answer;
            before.left = true;
            stopCount(entry, before);
        }
        const count = { key, table: args[0], rows: rowsNamed(args[1]), stops: 0, run: null, left: false, called: false, editing: false, answer: null };
        entry.count = count;
        count.answer = runCount(entry, count, args).finally(() => {
            if (entry.count === count) entry.count = null;
        });
        return count.answer;
    }

    /**
     * The engine refuses a count beside an open cell read session, which so
     * waits and is asked again. The flag can outlast a session the engine
     * expired, so countWaits still ends and the engine decides.
     */
    const besideSnapshot = (entry) => snapshotActive(entry) && !entry.invalidatedError && databases.has(entry.dbId);

    async function runCount(entry, count, [table, options]) {
        for (let again = false; ; again = true) {
            if (!count.left && (again || besideSnapshot(entry))) await countWaits(entry, count);
            if (count.left) return COUNT_SUPERSEDED;
            const native = entry.engine === 'native';
            // Natively the page decides whether a run is stopped, on WebAssembly the worker.
            const yields = native ? typeof bridge.nativeStopConsole === 'function' : count.stops < COUNT_STOPS;
            const run = { messageId: null, nativeDbId: entry.nativeDbId, sent: false, ended: false, stopping: false };
            count.run = run;
            try {
                const result = await callWorker(entry, 'fetchTableCount', [table, yields ? { ...options, yields } : options], {
                    onMessageId: (id) => { run.messageId = id; },
                    ...(native ? {
                        beforeSend: () => {
                            if (run.stopping) throw COUNT_NOT_SENT;
                            run.sent = true;
                        }
                    } : {})
                });
                if (result?.stopped !== true) return result;
            } catch (error) {
                if (error !== COUNT_NOT_SENT && !besideSnapshot(entry)) throw error;
            } finally {
                run.ended = true;
                count.run = null;
            }
            count.stops += 1;
        }
    }

    /**
     * Until a stopped count may be asked again: no call for COUNT_IDLE_MS and
     * none in flight, at most COUNT_WAIT_MAX_MS. The page's word that an edit is
     * coming (startKeyOrderRead) started a read that the edit needs and the
     * count would stop, so it waits that long then.
     */
    async function countWaits(entry, count) {
        const since = performance.now();
        for (;;) {
            count.called = false;
            await new Promise(resolve => setTimeout(resolve, COUNT_IDLE_MS));
            if (count.left) return;
            if (performance.now() - since >= COUNT_WAIT_MAX_MS) break;
            if (!besideSnapshot(entry) && !count.called && !count.editing && ![...pendingCalls.values()].some(call => call.dbId === entry.dbId)) break;
        }
        count.editing = false;
    }

    /** A call on `entry` is about to queue behind its count, which stops for it unless it has done so COUNT_STOPS times. */
    function countGivesWay(entry, method, args) {
        const count = entry.count;
        if (count === null || method === 'fetchTableCount') return;
        count.called = true;
        if (method === 'startKeyOrderRead') count.editing = true;
        // The page went to another table, or to other rows of this one: nobody waits for this count.
        if ((method === 'getTableInfo' || method === 'fetchTableData')
            && (args[0] !== count.table || (method === 'fetchTableData' && rowsNamed(args[1]) !== count.rows))) count.left = true;
        if (count.left || count.stops < COUNT_STOPS) stopCount(entry, count);
    }

    /** Ends the count's run, natively; what it does not reach runs to its end, as every count did. */
    async function stopCount(entry, count) {
        const { run } = count;
        if (run === null || run.stopping || entry.engine !== 'native' || typeof bridge.nativeStopConsole !== 'function') return;
        run.stopping = true;
        if (!run.sent) return;
        try {
            // 'idle' until the shell has the count's own request pending.
            for (let attempt = 0; attempt < STOP_RETRIES && !run.ended; attempt++) {
                if (await bridge.nativeStopConsole(run.nativeDbId, run.messageId, false) !== 'idle') return;
                await new Promise(resolve => setTimeout(resolve, Math.min(STOP_RETRY_MS, 5 * 2 ** attempt)));
            }
        } catch (error) {
            if (!run.ended) console.warn('Stopping a row count failed; it runs to its end:', error);
        }
    }

    function callWorker(entry, method, args, { maxBinaryBytes, maxAggregateBytes, transfer, undoBudgeted, nativePage, nativeContent, onMessageId, inSession, unsaved, beforeSend, lockWait } = {}) {
        // A retired connection answers every call with the reason it was
        // retired (the VS Code host rethrows its invalidated error the same
        // way) — never "closed", which would read as a host bug.
        if (entry.invalidatedError) throw entry.invalidatedError;
        // Refuse BEFORE a pending entry is registered. A closed database's
        // transport is gone (worker terminated / sidecar id surrendered), and
        // discovering that inside the Promise executor below would reject the
        // caller while leaving its entry stranded in the shared pending map
        // forever. Reachable when work started before a close awakes after it.
        if (entry.engine === 'native' ? entry.nativeDbId === null : entry.worker === null) {
            throw closedEntryError(entry, method);
        }
        const messageId = `rpc_${++messageCounter}_${Date.now()}`;
        // The console's stop names its run by this id (stopConsoleRun).
        onMessageId?.(messageId);
        const message = {
            channel: 'rpc',
            content: {
                kind: 'invoke', messageId, targetMethod: method, payload: args,
                // Run inside the session transaction, which the sidecar opens
                // in this frame when none is open (callMutationGuarded).
                ...(inSession === true && entry.engine === 'native' ? { inSession: true } : {}),
                // Refused at once by another program's lock (waitToSave).
                ...(lockWait === false && entry.engine === 'native' ? { lockWait: false } : {})
            }
        };
        assertWebviewTransportPayload(message, {
            surface: WEBVIEW_TRANSPORT_SURFACES.demoWorkerRequest,
            ...(entry.engine === 'native' && REQUEST_TRANSFER_METHODS.has(method)
                ? { maxBinaryBytes: NATIVE_TRANSFER_MAX_BINARY_BYTES, maxAggregateBytes: NATIVE_TRANSFER_MAX_AGGREGATE_BYTES }
                : {
                    ...(maxBinaryBytes ? { maxBinaryBytes } : {}),
                    ...(maxAggregateBytes ? { maxAggregateBytes }
                        : undoBudgeted && entry.engine === 'wasm'
                            ? { maxAggregateBytes: Number.MAX_SAFE_INTEGER }
                            : {})
                })
        });
        // Encode before registering the pending entry so a codec failure (like
        // the assertion above) throws to the caller instead of stranding an
        // entry in the map. Transfer lists don't apply to JSON — the only
        // transfer-bearing call is the WASM bytes open, which never runs native.
        const nativeJson = entry.engine === 'native'
            ? JSON.stringify(encodeFrameValue(message))
            : null;
        // Registered only when the call is actually sent: a native call waits
        // its turn first (runNativeTurn), and one refused there never enters
        // the map.
        const register = (resolve, reject) => pendingCalls.set(messageId, {
            method,
            // Tags the OWNER of this entry: which database issued it, and
            // which transport will answer it. Both are consulted before any
            // settle or fanout.
            dbId: entry.dbId,
            transport: nativeJson !== null ? 'native' : 'wasm',
            resolve,
            reject
        });
        if (nativeJson !== null) {
            // `beforeSend` runs at the call's turn, before anything is sent,
            // and may throw to send nothing (a console run stopped while queued).
            return runNativeTurn(entry, method, (nativeDbId) => (beforeSend?.(), new Promise((resolve, reject) => {
                register(resolve, reject);
                // The sidecar is addressed by its shell-issued id, never by
                // "whatever is current" — that is what keeps DB-A's path-less
                // envelopes (runQuery, mutations, undo) off DB-B's connection.
                // A request or answer larger than one frame crosses in pieces,
                // every frame of it within this turn; the exchange stops as
                // soon as this call is failed (close, retire).
                // A page read may be answered as bytes (nativePage): the
                // same envelope over native_read_page, one round trip.
                const exchange = () => nativePage
                    ? exchangeNativePage({
                        method,
                        messageId,
                        envelopeJson: nativeJson,
                        read: (json) => bridge.nativeReadPage(nativeDbId, json),
                        alive: () => pendingCalls.has(messageId)
                    })
                    : exchangeNativeCall({
                        method,
                        messageId,
                        args,
                        inSession: inSession === true,
                        envelopeJson: nativeJson,
                        send: (json) => bridge.nativeRpc(nativeDbId, json),
                        alive: () => pendingCalls.has(messageId)
                    });
                const receive = (envelope, repeated = false) => {
                    const settle = () => {
                        // What the response carries besides its data, for the
                        // caller that asked (runConsole's nativeSession), before
                        // the call settles.
                        if (nativeContent && envelope?.channel === 'rpc' && envelope.content?.messageId === messageId) {
                            nativeContent(envelope.content);
                        }
                        settleFromEnvelope(envelope, entry.dbId);
                        // The Rust proxy routes by dbId + messageId, so the
                        // response is ours; if it somehow wasn't, fail this call
                        // loudly rather than hanging it (no-op after a normal
                        // settle).
                        rejectPending(messageId, noteLostAnswer(new Error(
                            `Native RPC response for ${method} did not settle its own call `
                            + '(foreign messageId or database)'
                        )));
                    };
                    // Before the call settles: what its caller records next belongs to the session after the loss,
                    // and the next call of this database is sent only then.
                    const count = entry.reopened.count;
                    const tracker = entry.tracker;
                    const content = envelope?.channel === 'rpc' && envelope.content?.messageId === messageId ? envelope.content : null;
                    const follow = (kept) => {
                        if (!pendingCalls.has(messageId)) return;
                        const reopened = entry.reopened.count > count;
                        const waiting = entry.held?.code === 'unreadable' || entry.retryOpen === 'restore';
                        // Only the sidecar's refusal before dispatch proves the call never ran.
                        // A waiting Save stops on recovery. A step belongs to its original history.
                        if (!repeated && content?.kind === 'response' && content.success === false
                            && content.error?.code === NATIVE_SESSION_LOST_BEFORE_CALL
                            && (kept === 'all' || kept === 'nothing') && !entry.retryOpen && !entry.held
                            && lockWait !== false && (!REPLAYS.has(method) || tracker === entry.tracker)
                            && (method !== 'runConsole' || (consoleRun?.messageId === messageId && !consoleRun.stopRequested))) {
                            return exchange().then(reply => receive(reply, true));
                        }
                        // Even a successful read came before the restore. It may show
                        // too much from cache, or too little after SQLite rolled back.
                        // The restore closes a cell session begun since the loss too.
                        if (kept && content?.kind === 'response' && READ_AGAIN.has(method) && (reopened || content.success === true)) {
                            if (!repeated && !waiting) return exchange().then(reply => receive(reply, true));
                            Object.assign(content, { success: false, data: undefined, errorMessage: FILE_NOT_READY });
                        } else if (content?.success === false && (reopened || waiting) && OLD_HANDLE_ERROR.test(content.errorMessage)) {
                            content.errorMessage = waiting ? FILE_NOT_READY : inSession ? CHANGE_NOT_KEPT : 'The file was reopened. Try again.';
                        } else if (method === 'runConsole' && (reopened || waiting) && OLD_HANDLE_ERROR.test(content?.data?.error)) {
                            content.data.error = waiting ? FILE_NOT_READY : 'The file was reopened during the run.';
                        }
                        settle();
                    };
                    const answered = hearOfLoss(entry, nativeDbId, content, method, unsaved);
                    return answered === null ? follow() : answered.then(follow);
                };
                exchange().then(receive).catch(error => rejectPending(messageId, nativeCallFailed(entry, nativeDbId, method, error)));
            })), args);
        }
        countGivesWay(entry, method, args);
        beforeSend?.();
        return new Promise((resolve, reject) => {
            register(resolve, reject);
            postToWorker(entry.worker, entry.sharedWords, message, transfer);
        });
    }

    /**
     * The error a native call without an answer fails with, its database
     * retired first where the failure says that its sidecar or its file is not
     * what it was. The retirement is not awaited (entry.retirement).
     */
    function nativeCallFailed(entry, nativeDbId, method, error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        if (isShellError(failure, 'ERR_NATIVE_FILE_CHANGED')) {
            // The shell refused to forward: the file at the
            // bound path is not the file this sidecar opened.
            // Retire synchronously-first so the caller's own
            // failure handling (the txn reconcile probe
            // included) sees a retired entry rather than
            // racing another envelope at the dead sidecar.
            // Not for initializeDatabase, as below: a reload
            // falls back to WebAssembly on this same entry.
            const changed = new DatabaseFileChangedError({ cause: failure });
            if (method !== 'initializeDatabase') {
                entry.retirement = retireEntry(entry, changed).catch(retireError => {
                    console.warn('Retiring a replaced database failed:', retireError);
                });
            }
            return changed;
        }
        if (endsTheSession(failure) && method !== 'initializeDatabase' && runsOn(entry, nativeDbId)) {
            // The sidecar this call went to is gone, and its
            // session transaction with it. Whatever the call
            // was (a read, a Save's COMMIT, a page refresh),
            // the database is retired as a stopped engine, so
            // the page offers Reload Database instead of
            // answering every later call with the raw refusal.
            // Only for the sidecar the database still runs on:
            // a reload that closed it to move to WebAssembly
            // already replaced it. Not for initializeDatabase:
            // an open or a reload owns that call's failure and
            // falls back to WebAssembly, which retiring the
            // entry here would refuse.
            const stopped = new NativeEngineStoppedError(failure);
            entry.retirement = retireEntry(entry, stopped).catch(retireError => {
                console.warn('Retiring a database whose engine stopped failed:', retireError);
            });
            return stopped;
        }
        if (failure.code === 'ERR_NATIVE_TRANSFER_UNCONFIRMED') {
            // An answer in pieces whose commit got no answer
            // twice: the write may or may not be in the
            // session. Closing the connection rolls the
            // session back, which is the only state that can
            // be vouched for (native-transfer.js).
            entry.retirement = retireEntry(entry, failure).catch(retireError => {
                console.warn('Retiring a database after an unconfirmed commit failed:', retireError);
            });
        }
        return failure;
    }

    /** Whether `entry` still runs on the sidecar a call of it went to. */
    const runsOn = (entry, nativeDbId) => entry.engine === 'native' && nativeDbId !== null
        && entry.nativeDbId === nativeDbId && !entry.invalidatedError;

    /**
     * `readOnlyReason`: why the caller opens it read-only, for the page; the engine's own reason goes first.
     * `locked`: it is the copy a database another program has locked opens as, which the page says once
     * (ui.js tellOpenNotice), with the read-only reason, whose line it takes.
     */
    async function initializeWorkerDatabase(entry, name, { readOnlyReason, locked = false, ...config }) {
        // A new connection replaces the image the old one kept.
        releaseImage(entry);
        const keepImage = config.content instanceof Uint8Array && typeof entry.currentPath === 'string'
            && entry.currentPath.length > 0 && admitImage(config.content.byteLength);
        if (keepImage) {
            entry.imageBytes = config.content.byteLength;
            imageHolders.add(entry);
        }
        const fullConfig = { queryTimeout: settings.queryTimeout, ...config, ...(keepImage ? { keepImage: true } : {}) };
        // Database bytes may legitimately exceed the standard 16 MiB inline cap;
        // bound them by the user's maxFileSize setting instead (0 = unlimited).
        // The shell already refused a larger read; this is the in-page belt.
        const capBytes = maxFileSizeBytes() || Number.MAX_SAFE_INTEGER;
        const transfer = fullConfig.content ? [fullConfig.content.buffer] : undefined;
        // The deadline this connection's engine applies (the console's live notice).
        entry.queryTimeoutMs = fullConfig.queryTimeout;
        let result;
        try {
            result = await callWorker(entry, 'initializeDatabase', [name, fullConfig], {
                maxBinaryBytes: capBytes,
                // The image crosses by transfer, not as text, so the aggregate bound
                // has to admit what the binary bound admits: the image as the
                // estimator counts it (base64) plus the ordinary allowance for the
                // rest of the message. Left at the default, every database over
                // 24 MiB failed to open on this engine.
                maxAggregateBytes: Math.min(
                    Number.MAX_SAFE_INTEGER,
                    Math.ceil(capBytes / 3) * 4 + MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES
                ),
                transfer
            });
        } catch (error) {
            // A worker that did not open the bytes keeps none.
            releaseImage(entry);
            throw error;
        }
        openedDatabase(entry, result, readOnlyReason, locked);
        return result;
    }

    function openedDatabase(entry, result, readOnlyReason, locked) {
        const isReadOnly = result?.isReadOnly === true;
        entry.connectionInfo = { isReadOnly, readOnlyReason: result?.readOnlyReason ?? (isReadOnly ? readOnlyReason : undefined) };
        entry.copyOfLocked = entry.engine === 'wasm' && (locked || entry.copyOfLocked);
        if (locked) entry.connectionInfo.openNotice = [LOCKED_COPY_NOTICE, entry.connectionInfo.readOnlyReason].filter(Boolean).join(' ');
        // Natively, how many tables of the file might use a module only the
        // WebAssembly engine has (worker.js countModuleCandidates); null when
        // the engine did not say.
        entry.moduleCandidates = Number.isSafeInteger(result?.moduleCandidates) && result.moduleCandidates >= 0 ? result.moduleCandidates : null;
        entry.connectionGeneration += 1;
        entry.reopened = { count: 0, awaitingHistory: false };
        entry.retryOpen = null;
        // A new connection tries packed native pages again (fetchTableData).
        entry.rowPageTables = undefined;
        // A new connection holds none of the old one's history.
        replaceTracker(entry, { dropOld: false });
        // initializeDatabase closes any open cell read session worker-side and
        // opens a fresh engine session with no transaction.
        entry.cellReadSession = null;
        entry.nativeTxnOpen = false;
        entry.sessionBegin = null;
        entry.failedCommit = null;
        // Opened again: the engine gave up what it kept of the connection before.
        releaseHeld(entry);
    }

    /** Check the connection before the next call, inside that call's turn. */
    async function retryOpening(entry, nativeDbId) {
        if (entry.retryOpen === 'restore') {
            await putBack(entry, nativeDbId);
            if (entry.retryOpen) throw new Error(FILE_NOT_READY);
            return;
        }
        // A refusal of an ordinary call leaves the session alone. Only an unconfirmed
        // Refresh of a clean tab may need a new open when even the ping cannot be sent.
        const checking = entry.retryOpen === 'check';
        let ping;
        try {
            ping = await callInTurn(entry, nativeDbId, 'ping', ['file']);
        } catch (error) {
            if (checking || !isShellError(error, 'ERR_NATIVE_FILE_UNREACHABLE')) throw nativeCallFailed(entry, nativeDbId, 'ping', error);
            if (!runsOn(entry, nativeDbId)) return;
        }
        if (ping?.success === true) {
            entry.retryOpen = null;
            const loss = entry.loss;
            await hearOfLoss(entry, nativeDbId, ping, 'ping');
            if (entry.loss !== loss) throw entry.loss;
            if (entry.retryOpen) throw new Error(FILE_NOT_READY);
            return;
        }
        if (checking) throw new Error(ping?.errorMessage || FILE_NOT_READY);
        const config = { queryTimeout: settings.queryTimeout, path: entry.nativeBoundPath, readOnlyMode: false };
        let content;
        try {
            content = await callInTurn(entry, nativeDbId, 'initializeDatabase', [entry.currentName, config]);
        } catch (error) {
            throw nativeCallFailed(entry, nativeDbId, 'refreshFile', error);
        }
        if (content.success !== true) throw new Error(content.errorMessage || FILE_NOT_READY);
        if (!runsOn(entry, nativeDbId)) return;
        countLosses(entry, nativeDbId, content);
        openedDatabase(entry, content.data);
        void showAgain(entry);
    }

    // ---- native session transaction -----------------------------------------
    // BEGIN/COMMIT/ROLLBACK travel as ordinary runQuery envelopes: the worker's
    // method layer has no transaction method, the shim blocks only
    // ATTACH/DETACH/VACUUM INTO, and worker.js's own mutations use SAVEPOINTs
    // exclusively, which nest cleanly inside the session transaction.
    //
    // The console can run raw transaction SQL underneath the host (a script
    // containing BEGIN or COMMIT), so both helpers tolerate exactly the two
    // "already in that state" engine answers and adopt reality instead of
    // failing the user's action; every other failure propagates.

    // Engine answers meaning "a transaction is already open" for a bare
    // BEGIN. Classic engines answer contextually ("cannot start a transaction
    // within a transaction"); the fork's messages are per-errno generic
    // strings (sqlite3_errstr) and errno never crosses the RPC wire — probed
    // ground truth from the bundled binary: nested BEGIN, txn-less
    // COMMIT/ROLLBACK and even missing tables ALL answer "SQL logic error"
    // (errno 1). Matching that generic string is sound ONLY because the SQL
    // tested here is the fixed literal 'BEGIN', whose sole errno-1 failure
    // mode is the transaction-nesting refusal. Never reuse this pattern for
    // any other statement's errors.
    const BEGIN_ALREADY_IN_TXN = /within a transaction|SQL logic error/i;

    /** A read queued before this ping may report a loss first. Until the
     * answer, recovery has to account for a change the history cannot see yet. */
    async function probeTxnOpen(entry, unansweredChange = false) {
        let session;
        if (unansweredChange) entry.checkingChanges++;
        try {
            await callWorker(entry, 'ping', [], { nativeContent: (content) => { session = content.nativeSession; } });
        } catch (error) {
            // A restore already holds the possible change. The file may still be away.
            if (unansweredChange && entry.held && !entry.invalidatedError) return false;
            throw error;
        } finally {
            if (unansweredChange) entry.checkingChanges--;
        }
        if (!isNativeSessionState(session)) throw new Error('The database did not say whether a transaction was open.');
        return session.open;
    }

    /**
     * Changes asked for at once share one BEGIN. With one each, the first
     * answer marked the session open, and a change asked for then was sent
     * ahead of the ones whose own BEGIN still waited. So one on its way is
     * waited for even where the session is open: a change sent behind a Save
     * opens it in its own frame (callMutationGuarded).
     */
    async function ensureSessionTxn(entry) {
        if (entry.engine !== 'native' || (entry.nativeTxnOpen && entry.sessionBegin === null)) return;
        if (entry.sessionBegin === null) {
            const begin = beginSessionTxn(entry).finally(() => {
                if (entry.sessionBegin === begin) entry.sessionBegin = null;
            });
            entry.sessionBegin = begin;
        }
        await entry.sessionBegin;
    }

    async function beginSessionTxn(entry) {
        let heard;
        try {
            await callWorker(entry, 'runQuery', ['BEGIN'], { nativeContent: (content) => { heard = content; } });
        } catch (error) {
            // A console script may have left a transaction open — adopt it.
            // Any other failure propagates and the mutation never executes.
            if (!BEGIN_ALREADY_IN_TXN.test(error?.message ?? '')) throw error;
        }
        entry.nativeTxnOpen = heard?.kept === undefined || heard.nativeSession.open;
    }

    /**
     * The error for a COMMIT that failed and left no transaction open, with the
     * grid reloaded from the file. SQLite answers one result code (an I/O error)
     * both when it rolled the changes back and when it had written them and only
     * its journal, removed or moved by another program, could not be deleted: the
     * message claims neither.
     */
    async function commitEndedTransaction(entry, cause) {
        // Nothing is left to commit, so the history goes back to the last Save
        // with the engine, before anything can be recorded after it. Left as it
        // was, the next Save found no transaction, called that saved, and none
        // of these changes was in the file.
        entry.tracker.revertToCheckpoint();
        updateTitle();
        return entry.loss = await failedCommit(entry, cause);
    }

    /**
     * The error commitEndedTransaction answers, after the grid's reload. While
     * the grid could not be reloaded it still shows the changes as if they
     * were there, so the next Save says it again (saveToDisk).
     */
    async function failedCommit(entry, cause, lost = false) {
        const next = await reloadWithout(entry, cause, lost)
            ? 'The table now shows what the file holds: check it before you go on.'
            : 'Use Refresh From Disk to see what the file holds.';
        const reason = cause?.message ?? cause;
        const ended = new Error(lost ? `The unsaved changes were lost before this Save (${reason}). ${next}`
            : `Committing the changes failed (${reason}). They may or may not be in the database file. ${next}`);
        ended.cause = cause;
        return ended;
    }

    /**
     * Reloads a grid that still shows changes that are gone, and answers whether
     * it did. Until the page has read the table, which can take as long as a
     * drive that went away, `entry.failedCommit` says so to a Save. `lost`: they
     * went before any COMMIT. A tab behind another is read when it comes forward
     * (activateEntry).
     */
    async function reloadWithout(entry, cause, lost) {
        const mark = { cause, lost };
        entry.failedCommit = mark;
        try {
            if (entry.dbId !== activeId) return false;
            await reloadGrid(entry);
        } catch (uiError) {
            console.warn('UI refresh after lost changes failed:', uiError);
            return false;
        }
        if (entry.failedCommit === mark) entry.failedCommit = null;
        return true;
    }

    /**
     * The one way a loss is noticed. An answer of `entry`'s sidecar, whatever it
     * answers, says how many session transactions SQLite has ended by itself
     * (native-host.js sessionsLost), one it names itself included. With one the
     * host has not heard of, the changes since the last Save are gone from the
     * database: taken for pending, the next Save committed only what came after
     * them and called everything saved. So the sidecar is asked at once to put
     * them back (putBack), in the turn of the call that said so and before that
     * call settles: a change that got in first would have them given up. Null
     * where `content` says nothing new. `unsaved`: whether anything was unsaved
     * before the call, where the history has moved already (an undo or redo).
     */
    function hearOfLoss(entry, nativeDbId, content, method, unsaved) {
        const raised = countLosses(entry, nativeDbId, content);
        if (raised === 0) return null;
        // A reload gives up what was unsaved, in the engine too.
        if (method === 'initializeDatabase') {
            noteLostSession(entry, content, method, unsaved, raised);
            return null;
        }
        return putBack(entry, nativeDbId, { content, method, unsaved, raised }).catch(async (error) => {
            console.warn('Following a lost session failed:', error);
            if (!runsOn(entry, nativeDbId)) return;
            // Nothing may stand in the engine that the history does not know.
            if (!await rollBackUntracked(entry, nativeDbId)) return;
            dropLostChanges(entry, unsaved);
        });
    }

    /** How many lost sessions `content` counts that the host had not heard of. */
    function countLosses(entry, nativeDbId, content) {
        const count = content?.sessionsLost;
        if (!Number.isSafeInteger(count) || !runsOn(entry, nativeDbId)) return 0;
        const known = entry.lostSessions.nativeDbId === nativeDbId ? entry.lostSessions.count : 0;
        if (count <= known) return 0;
        entry.lostSessions = { nativeDbId, count };
        return count - known;
    }

    /**
     * One call of a native turn that is under way (runNativeTurn), whose answer
     * that turn waits for: through callWorker it would wait for the turn. Answers
     * the response's content.
     */
    async function callInTurn(entry, nativeDbId, method, args) {
        const messageId = `rpc_${++messageCounter}_${Date.now()}`;
        const envelope = await exchangeNativeCall({
            method, messageId, args,
            envelopeJson: JSON.stringify(encodeFrameValue({
                channel: 'rpc', content: { kind: 'invoke', messageId, targetMethod: method, payload: args }
            })),
            send: (json) => bridge.nativeRpc(nativeDbId, json),
            alive: () => runsOn(entry, nativeDbId)
        });
        const content = envelope?.channel === 'rpc' ? envelope.content : undefined;
        if (content?.kind !== 'response' || content.messageId !== messageId) {
            throw noteLostAnswer(new Error(`Native RPC response for ${method} did not settle its own call`));
        }
        return content;
    }

    /**
     * The history cannot represent what is open. Only a confirmed rollback
     * lets us keep this session. A refusal before dispatch can be tried once
     * in the same turn, while nothing else can start another transaction.
     */
    async function rollBackUntracked(entry, nativeDbId) {
        let cause;
        for (let attempt = 0; attempt < 2; attempt++) {
            let reply;
            try {
                reply = await callInTurn(entry, nativeDbId, 'runQuery', ['ROLLBACK']);
            } catch (error) {
                if (attempt === 0 && runsOn(entry, nativeDbId) && isShellError(error, 'ERR_NATIVE_FILE_UNREACHABLE')) continue;
                cause = nativeCallFailed(entry, nativeDbId, 'runQuery', error);
                break;
            }
            if (!runsOn(entry, nativeDbId)) return false;
            countLosses(entry, nativeDbId, reply);
            if (reply.success === true && reply.nativeSession?.open !== true) return true;
            if (reply.nativeSession?.open === false && /no transaction is active/i.test(reply.errorMessage)) return true;
            cause = new Error(reply.errorMessage || 'The transaction is still open.');
            break;
        }
        if (runsOn(entry, nativeDbId)) {
            const stopped = new NativeEngineStoppedError(new Error('The rollback could not be confirmed.', { cause }));
            entry.retirement = retireEntry(entry, stopped).catch(error => {
                console.warn('Closing a database after an unconfirmed rollback failed:', error);
            });
        }
        return false;
    }

    /**
     * Has the sidecar put the unsaved changes back that SQLite took (worker.js
     * restoreUnsavedChanges), follows its answer, and answers what came of it:
     * - 'all': they are there and unsaved as before. Nobody is told of a loss;
     *   what failed fails with its own error, and the page is loaded again.
     * - 'part': the first of them are. The history goes back to there (followPart),
     *   a Save asked for before is refused, and the user is told (changesPartlyBack).
     * - 'held': none could be put back yet, and the sidecar keeps them (holdChanges).
     * - 'nothing': nothing was unsaved.
     * - 'lost': as before there was anything to ask (noteLostSession). An answer
     *   that is not understood is this one.
     *
     * In a native turn. `content`: the answer that told of the loss. It gets what
     * came of it as `kept`, and `nativeSession` says what is open now; a call
     * whose changes are back is then like one that failed by itself.
     */
    async function putBack(entry, nativeDbId, { content = null, method = null, unsaved, raised = 1 } = {}) {
        let answer;
        try {
            const back = await callInTurn(entry, nativeDbId, 'restoreUnsavedChanges', []);
            countLosses(entry, nativeDbId, back);
            answer = back.success === true ? back.data
                : /^Unknown method/.test(back.errorMessage ?? '') ? null
                    : { state: 'refused', code: 'failed', message: back.errorMessage, of: 0, own: 0, open: false };
        } catch (error) {
            const failure = nativeCallFailed(entry, nativeDbId, 'restoreUnsavedChanges', error);
            // The sidecar may already have restored some or all of them.
            // A later refusal before dispatch leaves that answer unknown.
            const unconfirmed = !isShellError(failure, 'ERR_NATIVE_FILE_UNREACHABLE') || entry.held?.unconfirmed === true;
            answer = isShellError(failure, 'ERR_NATIVE_METHOD_UNLISTED') ? null
                : { state: 'refused', code: 'unreadable', unconfirmed, message: errorText(failure), of: 0, own: 0, open: false };
        }
        // Closed or retired meanwhile, which told the user what it had to.
        if (!runsOn(entry, nativeDbId)) return 'gone';
        if (Number.isSafeInteger(answer?.reopened) && answer.reopened > entry.reopened.count) {
            entry.reopened = { count: answer.reopened, awaitingHistory: true };
            entry.connectionGeneration += 1;
            entry.rowPageTables = undefined;
            entry.cellReadSession = null;
        }
        answer = withUnheard(entry, nativeDbId, answer);
        if (answer?.state === 'standing' && answer.open && REPLAYS.has(method)) {
            // An undo or redo of a history that goes with the loss: standing alone it would be a change nobody knows of.
            if (!await rollBackUntracked(entry, nativeDbId)) return 'gone';
            answer = { state: 'lost', of: answer.lost, open: false };
        }
        if (madeAndGone(content, method, answer)) {
            if (method === 'runConsole') {
                // As the engine answers a run whose change it knew to be gone.
                Object.assign(content.data, { mutated: false, rolledBack: true, rolledBackTo: 'transaction', rolledBackBy: 'error', error: CHANGE_NOT_KEPT });
            } else Object.assign(content, { success: false, data: undefined, errorMessage: CHANGE_NOT_KEPT });
        } else if (content?.success === false && AFTER_A_LOSS.test(content.errorMessage)) {
            content.errorMessage = CHANGE_NOT_KEPT;
        }
        const had = unsaved ?? entry.step?.unsaved ?? entry.tracker.hasUncommittedChanges();
        const failed = entry.held ? entry.held.failed
            : content !== null && (content.success === false || (method === 'runConsole' && content.data?.rolledBackBy === 'error'));
        const clean = !had && !entry.checkingChanges && !answersChange(content, method);
        if (clean && answer?.state === 'refused' && answer.code === 'unreadable') {
            // There may be no connection for a ROLLBACK and no further loss to hear about.
            entry.retryOpen = 'restore';
            entry.nativeTxnOpen = false;
            if (content) {
                content.kept = 'nothing';
                content.nativeSession = { open: false, heldNothing: true };
                if (content.success === false) content.errorMessage = FILE_NOT_READY;
            }
            return 'nothing';
        }
        entry.retryOpen = null;
        if (clean && (answer?.state === 'refused' || (answer?.state === 'restored' && keptBy(answer, had, failed) !== 'all'))) {
            // Only changes that were all undone: not worth waiting for, and with a part of them back there would be
            // something unsaved. What was made before the last Save can be undone as before.
            if (!await rollBackUntracked(entry, nativeDbId)) return 'gone';
            answer = { state: 'restored', restored: 0, of: 0, own: 0, stoppedBy: null, applied: [], redoable: [], others: 0, open: false };
            if (runsOn(entry, nativeDbId)) await followPart(entry, nativeDbId, answer);
            if (!runsOn(entry, nativeDbId)) return 'gone';
        }
        const kept = keptBy(answer, had, failed);
        const say = () => {
            if (content === null || typeof answer?.open !== 'boolean') return;
            content.kept = kept;
            content.nativeSession = { ...content.nativeSession, open: answer.open, ...(kept === 'lost' ? {} : { heldNothing: !answer.open }) };
        };
        // Whether a loss names itself is read from the answer as it came.
        if (kept !== 'lost') say();
        if (kept === 'held') {
            // A COMMIT in the console that came first ended a transaction of its own: it saved none of them.
            if (method === 'runConsole' && content?.data?.committed === true) content.data.committed = false;
            holdChanges(entry, answer, failed);
            return kept;
        }
        const wasHeld = entry.held !== null;
        if (kept === 'lost' && wasHeld && answer?.open) {
            // A change came in before the restore that was asked for first, whose answer was lost: the history has no
            // entry for what stands there, and the user is about to be told that nothing does.
            if (!await rollBackUntracked(entry, nativeDbId)) return 'gone';
        }
        releaseHeld(entry, kept === 'all');
        if (kept === 'lost') {
            if (content !== null) noteLostSession(entry, content, method, unsaved, raised);
            else dropLostChanges(entry, had);
            if (entry.reopened.awaitingHistory && !had) replaceTracker(entry, { dropOld: false });
            entry.reopened.awaitingHistory = false;
            say();
            return kept;
        }
        const reopened = entry.reopened.awaitingHistory;
        if (reopened && kept === 'nothing') {
            replaceTracker(entry, { dropOld: false });
        } else if (kept === 'part' || reopened) {
            // A successful edit is recorded by its caller after this turn.
            const recording = kept === 'all' && content?.success ? content.data?.history?.id : undefined;
            await followPart(entry, nativeDbId, answer, recording);
            if (!runsOn(entry, nativeDbId)) return 'gone';
        }
        entry.reopened.awaitingHistory = false;
        entry.nativeTxnOpen = answer.open;
        if (kept === 'part') {
            const of = answer.of - (failed ? answer.own : 0);
            entry.loss = new Error(`${entry.currentName} was not saved: only ${answer.restored} of its ${of} unsaved changes are still there.`);
            if (endSaveWait(entry)) tellSave(entry, 'ended');
            notifyWebview('changesPartlyBack', [{ dbId: entry.dbId, name: entry.currentName, restored: answer.restored, of, stoppedBy: answer.stoppedBy }])
                .catch(notifyError => console.warn('changesPartlyBack notification failed:', notifyError));
            void reloadWithout(entry, 'SQLite ended the transaction', true);
        } else {
            // It does not go on by itself: the user looks at what is there first.
            if (endSaveWait(entry)) tellSave(entry, 'stopped');
            void showAgain(entry, wasHeld || reopened ? undefined : NOTHING_CHANGED);
        }
        updateTitle();
        return kept;
    }

    /** Whether `content` answers a change as made. */
    function answersChange(content, method) {
        if (content?.success !== true || method === 'runQuery' || ANSWERED_WHILE_HELD.has(method)) return false;
        return method !== 'runConsole' || content.data?.mutated === true;
    }

    /**
     * Whether such a change is not there any more: it went before its answer
     * did, and was not put back. One that is kept may come back with the rest,
     * and an answer of 'standing' says that it stands.
     */
    function madeAndGone(content, method, answer) {
        return answersChange(content, method) && (answer?.state === 'lost' || (answer?.state === 'restored' && answer.restored < answer.of));
    }

    /**
     * An answer may come after one that got lost on its way. Its `before` is
     * what such ones said is gone (kept-changes.js), each with its number, and
     * is missing still.
     */
    function withUnheard(entry, nativeDbId, answer) {
        const heard = entry.heardMissing?.nativeDbId === nativeDbId ? entry.heardMissing.said : 0;
        // A file check can return the very same partial restore while its
        // transaction is still open. Another loss of changes has a new number.
        if (heard > 0 && answer?.said === heard && answer.state === 'restored' && answer.open && answer.restored < answer.of) {
            return { ...answer, of: answer.restored, own: 0, stoppedBy: null };
        }
        if (Number.isSafeInteger(answer?.said)) entry.heardMissing = { nativeDbId, said: answer.said };
        const unheard = answer?.state === 'restored' && Array.isArray(answer.before) ? answer.before.filter(({ said }) => !(said <= heard)) : [];
        if (unheard.length === 0) return answer;
        // What is gone came before what is back: that is no state the user ever had.
        if (unheard.some(({ restored }) => restored === null)) return { state: 'lost', of: answer.of, open: answer.open };
        return {
            ...answer, of: unheard.reduce((sum, { of, restored }) => sum + of - restored, answer.of),
            stoppedBy: answer.restored < answer.of ? answer.stoppedBy : unheard.at(-1).stoppedBy
        };
    }

    /** What an answer of restoreUnsavedChanges means (putBack); `failed`: what the failed call had done itself is not missed. */
    function keptBy(answer, had, failed) {
        const counts = (...values) => values.every(value => Number.isSafeInteger(value) && value >= 0);
        const ids = (value) => Array.isArray(value) && value.every(id => Number.isSafeInteger(id));
        if (answer?.state === 'refused') return 'held';
        if (answer?.state === 'nothing') return had ? 'lost' : 'nothing';
        if (answer?.state === 'intact' && answer.open === true) return 'all';
        if (answer?.state !== 'restored' || typeof answer.open !== 'boolean' || !counts(answer.restored, answer.of, answer.own, answer.others)
            || !ids(answer.applied) || !ids(answer.redoable)) return 'lost';
        // Nothing unsaved stands there although something was: they are not back, whatever it counts.
        if (had && !answer.open) return 'lost';
        if (answer.restored >= answer.of - (failed ? answer.own : 0)) return 'all';
        return answer.restored > 0 ? 'part' : 'lost';
    }

    /** Has the undo history stand where the engine stopped (undo-history.ts followPartialRestore). In a native turn. */
    async function followPart(entry, nativeDbId, { applied, redoable, others, open }, recording) {
        // A new connection started empty. Only the restore's entries exist on it.
        const reopened = entry.reopened.awaitingHistory;
        const ids = reopened ? [] : entry.tracker.allEntries().map(modification => modification?.history?.id).filter(Number.isSafeInteger);
        let held = new Set();
        try {
            for (let start = 0; start < ids.length; start += 4096) {
                const content = await callInTurn(entry, nativeDbId, 'historyEntriesHeld', [ids.slice(start, start + 4096)]);
                if (content.success !== true) throw new Error(content.errorMessage);
                for (const id of content.data.held) held.add(id);
            }
        } catch (error) {
            console.warn('Reading which history entries are back failed:', error);
            held = null;
        }
        // The step that is out was not made, or went with the rest: the answer names where its entry stands.
        entry.step?.back();
        // A history of its own, by which a Save or a step that is out sees that it is not the one it began with.
        entry.tracker = Object.assign(newTracker(entry), entry.tracker);
        const back = new Set(applied);
        back.delete(recording);
        entry.tracker.followPartialRestore({ held, applied: back, redoable: new Set(redoable), others, open, reopened });
        entry.reopened.awaitingHistory = false;
    }

    /**
     * The changes since the last Save are gone although no change and no Save
     * failed. The history goes at once, and the user is told. An answer that
     * names its own loss is left to its caller, which knows what it was for: a
     * refusal (reconcileTxnAfterMutationFailure, endSessionTxn) and a console
     * run's (reconcileConsoleRun). A refused console run has none that does.
     */
    function noteLostSession(entry, content, method, unsaved, raised) {
        const refused = content.success === false;
        const named = isNativeSessionState(content.nativeSession) && (method === 'runConsole'
            ? !refused && content.data?.rolledBackBy === 'error'
            : refused && !content.nativeSession.open && content.nativeSession.heldNothing !== true);
        if (named && raised === 1) return;
        dropLostChanges(entry, unsaved, refused ? content.errorMessage : undefined);
    }

    function dropLostChanges(entry, unsaved = entry.step?.unsaved ?? entry.tracker.hasUncommittedChanges(), reason) {
        // Only a cell read session's own transaction: it held no change.
        if (!entry.nativeTxnOpen && !unsaved) return;
        entry.nativeTxnOpen = false;
        if (unsaved) noteLoss(entry);
        replaceTracker(entry, { dropOld: true });
        updateTitle();
        void showLostSession(entry, unsaved, reason);
    }

    /** Unsaved changes of `entry` are gone that no Save and no user ended: a Save asked for before is refused. */
    function noteLoss(entry) {
        entry.loss = new Error(`${entry.currentName} was not saved. ${unsavedDiscarded(entry)}`);
    }

    /**
     * Loads the page again behind a call whose turn may wait for nothing of the
     * page. One at a time: what it reads may fail again and be put back again,
     * which is then no reason for another.
     */
    async function showAgain(entry, contentChange) {
        if (entry.showingAgain > 0) return;
        entry.showingAgain += 1;
        try {
            await refreshUi(entry, contentChange);
        } catch (uiError) {
            console.warn('UI refresh after a lost session failed:', uiError);
        } finally {
            entry.showingAgain -= 1;
        }
    }

    // ---- changes kept beside the database ------------------------------------

    /**
     * The unsaved changes could not be put back: the sidecar keeps them, and the
     * database in front of the user is the file without them, unless only
     * the reply went missing. The history, and
     * with it every mark and question of unsaved changes, stays as it is. Until
     * they are back or given up nothing may change, save or export the file
     * (runNativeTurn). `failed`: whether the call that lost them had failed (keptBy).
     */
    function holdChanges(entry, { code, message, unconfirmed = false }, failed) {
        entry.nativeTxnOpen = false;
        const first = entry.held === null;
        entry.held ??= { since: Date.now(), timer: null, trying: null, failed };
        Object.assign(entry.held, { code, message, unconfirmed });
        if (endSaveWait(entry)) tellSave(entry, 'ended');
        entry.saveLine = null;
        notifyWebview('changesHeld', [{
            dbId: entry.dbId, name: entry.currentName, held: true,
            text: code === 'unreadable' ? whyHeld(entry, `The unsaved changes to ${entry.currentName}`)
                : `The unsaved changes to ${entry.currentName} are not in what is shown. ${whyHeld(entry, 'They')}`,
            // One the file's return ends by itself needs no answer.
            choices: code !== 'unreadable'
        }]).catch(notifyError => console.warn('changesHeld notification failed:', notifyError));
        waitForHeld(entry);
        if (first) {
            updateTitle();
            void showAgain(entry);
        }
    }

    /** Why the changes are not back, and what to do. */
    function whyHeld({ held: { code, message, unconfirmed } }, they = 'The unsaved changes') {
        switch (code) {
            case 'unreadable': return unconfirmed
                ? `${they} may be missing from the table. SQLite Explorer will check again automatically.`
                : `${they} are on hold because the file cannot be read right now. SQLite Explorer will try again automatically.`;
            case 'conflict': return `${they} are kept: another program has changed the same data in the file. Choose Try again or Discard changes below the table.`;
            case 'full': return `${they} are kept: there is no room for them on the disk. Make room, then choose Try again below the table, or Discard changes.`;
            default: return `${they} are kept, but could not be put back (${String(message).replace(/[.\s]+$/, '')}). Choose Try again or Discard changes below the table.`;
        }
    }

    /** The refusal of everything that has to wait for them. */
    const refusedWhileHeld = (entry) => {
        const error = new Error(`This has to wait for the unsaved changes to ${entry.currentName}. ${whyHeld(entry, 'They')}`);
        keptPending.add(error);
        return error;
    };

    /** The next try by itself, where only the file's return is waited for. */
    function waitForHeld(entry) {
        const { held } = entry;
        clearTimeout(held.timer);
        held.timer = null;
        if (held.code !== 'unreadable') return;
        held.timer = setTimeout(() => {
            tryHeld(entry).catch(error => console.warn('Putting the unsaved changes back failed:', error));
        }, Date.now() - held.since < HELD_SLOW_AFTER_MS ? HELD_RETRY_MS : HELD_SLOW_RETRY_MS);
        held.timer.unref?.();
    }

    /** Asks for the held changes again, one try at a time. Answers what putBack does. */
    function tryHeld(entry) {
        const { held } = entry;
        if (held === null) return Promise.resolve('all');
        clearTimeout(held.timer);
        held.timer = null;
        held.trying ??= runNativeTurn(entry, 'restoreUnsavedChanges', async (nativeDbId) => {
            // A read ahead of this turn can hear of another rollback and
            // restore this very hold. Only that open transaction counts.
            if (entry.held === null && held.restored === entry.lostSessions && entry.nativeTxnOpen) return 'all';
            const kept = entry.held === held ? await putBack(entry, nativeDbId) : 'gone';
            // Retirement releases the hold and clears the history too. A Save
            // waiting for this answer must still hear why the session ended.
            if (entry.invalidatedError) throw entry.invalidatedError;
            if (!runsOn(entry, nativeDbId)) throw closedEntryError(entry, 'Restore unsaved changes');
            if (kept === 'gone') throw new Error('The database changed while its unsaved changes were being restored. Try again.');
            return kept;
        })
            .finally(() => {
                held.trying = null;
                if (entry.held === held) waitForHeld(entry);
            });
        return held.trying;
    }

    /** They are `back`, or gone for good. */
    function releaseHeld(entry, back = false) {
        if (entry.held === null) return;
        clearTimeout(entry.held.timer);
        if (back) entry.held.restored = entry.lostSessions;
        entry.held = null;
        notifyWebview('changesHeld', [{ dbId: entry.dbId, name: entry.currentName, held: false, back }])
            .catch(notifyError => console.warn('changesHeld notification failed:', notifyError));
    }

    /**
     * Gives the held changes up, once the user said so. The engine gives up its
     * copy with a ROLLBACK the page sends, also where no transaction is open
     * and the ROLLBACK itself fails for that (worker.js noteForKeptChanges).
     */
    async function discardHeld(entry) {
        return inTurn(entry, 'refresh', 'Discard changes', async () => {
            const { held } = entry;
            if (held === null) return { discarded: false };
            const discard = await confirmAction({
                title: 'Discard changes',
                message: [['Discard the unsaved changes to "', { name: entry.currentName }, '"?'], 'They are gone then. The file stays as it was last saved.'],
                confirmLabel: 'Discard changes'
            });
            // Back meanwhile: the user sees them now, and may still undo or refresh.
            if (discard !== true || entry.held !== held) return { discarded: false };
            let session;
            try {
                await callWorker(entry, 'runQuery', ['ROLLBACK'], { nativeContent: (content) => { session = content; } });
            } catch (error) {
                if (session === undefined && !fileUnreachable(error)) throw error;
                if (!/no transaction is active/i.test(errorText(error))) {
                    // A restore can leave no database at all. Only the bound open can finish the discard then.
                    await reinitializeOrClose(entry, { path: entry.nativeBoundPath, readOnlyMode: false });
                }
            }
            // The shell may have refused the restore before the sidecar could
            // replace a dead handle. Even that handle can roll back from cache.
            if (entry.held?.code === 'unreadable') entry.retryOpen = 'restore';
            releaseHeld(entry);
            entry.nativeTxnOpen = false;
            if (entry.reopened.awaitingHistory) {
                replaceTracker(entry, { dropOld: false });
                entry.reopened.awaitingHistory = false;
            } else entry.tracker.revertToCheckpoint();
            updateTitle();
            await refreshUi(entry);
            return { discarded: true };
        });
    }

    /** Tells the user of the changes dropLostChanges found gone, and reloads the grid that still shows them. */
    async function showLostSession(entry, discarded, reason) {
        if (discarded) {
            notifyWebview('changesLost', [{ dbId: entry.dbId, name: entry.currentName, ...(typeof reason === 'string' ? { reason } : {}) }])
                .catch(notifyError => console.warn('changesLost notification failed:', notifyError));
        }
        await reloadAfterLoss(entry, discarded, reason);
    }

    /** The grid after a transaction that ended without a Save, and took unsaved changes with it (`discarded`) or none. */
    async function reloadAfterLoss(entry, discarded, reason) {
        if (discarded) {
            await reloadWithout(entry, reason ?? 'SQLite ended the transaction', true);
            return;
        }
        try {
            await refreshUi(entry);
        } catch (uiError) {
            console.warn('UI refresh after a lost session failed:', uiError);
        }
    }

    /**
     * Ends the session transaction. A COMMIT succeeds only by ending one, or
     * where the history holds nothing unsaved: with unsaved changes it is sent
     * whatever the flag says, and "no transaction is active" then means the
     * engine ended theirs some other way, which is no Save.
     *
     * @param {'COMMIT' | 'ROLLBACK'} statement
     * @param {{ ended: Error }} [wait] The waiting Save whose turn this is.
     */
    async function endSessionTxn(entry, statement, wait) {
        if (entry.engine !== 'native') return;
        if (wait && entry.saveWait !== wait) throw wait.ended;
        const unsaved = () => statement === 'COMMIT' && entry.tracker.hasUncommittedChanges();
        const hadUnsaved = unsaved();
        if (!entry.nativeTxnOpen && !hadUnsaved) return;
        const { tracker, loss } = entry;
        let session;
        let kept;
        let sent = false;
        try {
            await callWorker(entry, 'runQuery', [statement], {
                lockWait: wait ? false : undefined,
                nativeContent: (content) => { ({ nativeSession: session, kept } = content); },
                beforeSend: () => {
                    // A check of the file can end the wait in this very turn.
                    if (wait && entry.saveWait !== wait) throw wait.ended;
                    // A call ahead of it lost some of the changes: what is left is not what was to be saved.
                    if (statement === 'COMMIT' && hadUnsaved && entry.loss !== loss) throw entry.loss;
                    sent = true;
                }
            });
        } catch (error) {
            // Never sent: the transaction and its changes are as they were.
            if (!sent && wait && entry.saveWait !== wait) throw wait.ended;
            if (fileUnreachable(error)) {
                keptPending.add(error);
                throw error;
            }
            if (!sent && (error === entry.loss || entry.held)) throw error;
            if (statement === 'COMMIT' && kept !== undefined && kept !== 'lost') {
                entry.nativeTxnOpen = session.open;
                // Undone changes alone, and nothing for a Save to write.
                if (!hadUnsaved && !session.open) return;
                throw notSaved(entry, error, kept);
            }
            // Three failure families share this catch and MUST diverge: "no
            // transaction is active" (nothing left to end: tolerated when
            // nothing is unsaved either); a genuine failure with the
            // transaction KEPT open (SQLite's default — flag stays true so
            // the user can retry); and a genuine COMMIT failure where the
            // engine ROLLED THE TRANSACTION BACK itself (documented for
            // SQLITE_FULL/IOERR/NOMEM/INTERRUPT — and autocommit after a
            // failed COMMIT is the documented way to DETECT it). The ENGINE
            // state decides, as the COMMIT's own frame reports it
            // (native-host.js refusalNamesSession). Probed only when no
            // answer said: a change queued behind the COMMIT opens a
            // transaction of its own, which a probe would take for this one.
            const none = /no transaction is active/i.test(error?.message ?? '');
            const open = isNativeSessionState(session) ? session.open : !none && await probeTxnOpen(entry);
            if (open) {
                entry.nativeTxnOpen = true;
                // SQLite's own words name a writer; under a rollback journal
                // a program that only reads refuses a COMMIT as well.
                let kept = error;
                if (saveLocked(error)) {
                    kept = new Error(
                        `Another program is using "${entry.currentName}", so its changes are not saved. `
                        + 'They are kept: save again when that program is done.', { cause: error }
                    );
                    inBandRefusalCodes.set(kept, inBandRefusalCodes.get(error));
                }
                keptPending.add(kept);
                throw kept;
            }
            // Two Auto-Commit saves sent together: the first one's COMMIT took both
            // changes, and the second, which finds none, has nothing left to fail.
            const lost = hadUnsaved && entry.tracker !== tracker;
            if (statement === 'COMMIT' && (!none || lost || unsaved())) {
                // The engine ended the transaction while failing the
                // save, most often by rolling the pending changes back.
                // Reporting success here (checkpoint, clean title) could
                // silently lose them — the save must fail loudly, and
                // the grid must show what the file holds.
                entry.nativeTxnOpen = false;   // nothing left to commit against
                // They went before this COMMIT was sent (hearOfLoss).
                if (entry.tracker !== tracker) {
                    throw new Error(`${entry.currentName} was not saved. ${unsavedDiscarded(entry)}`, { cause: error });
                }
                throw await commitEndedTransaction(entry, error);
            }
            // ROLLBACK: the discard intent was fulfilled by the engine's
            // own rollback — tolerate and fall through.
        }
        entry.nativeTxnOpen = false;
    }

    /**
     * The error of a Save whose COMMIT failed and took the unsaved changes with
     * it, which are back, or kept (putBack). `reason` on it is the COMMIT's own,
     * for Auto-Commit's line (saveOnChange). With only a part of them back the
     * change of that turn may be gone, so it is no change that stays pending.
     */
    function notSaved(entry, cause, kept) {
        if (kept === 'part') return Object.assign(entry.loss, { cause });
        const none = cause === null || /no transaction is active/i.test(errorText(cause));
        const reason = none ? '' : errorText(cause).replace(/[.\s]+$/, '');
        const error = new Error(`${entry.currentName} was not saved${none ? '' : `: ${reason}`}. `
            + (kept === 'held' ? whyHeld(entry) : 'Your changes are still there, unsaved.'), { cause });
        if (!none) saveReasons.set(error, reason);
        keptPending.add(error);
        return error;
    }

    /**
     * Post-console flag reconciliation. The console is the ONE path raw SQL
     * reaches the engine (no UI module issues runQuery; the sidecar's own
     * methods are SAVEPOINT-only), and a script's bare COMMIT/ROLLBACK/END
     * changes the engine's autocommit state while reporting mutated:false —
     * so nothing above would notice. A stale-true flag is the dangerous
     * direction: ensureSessionTxn would early-return and every later grid
     * mutation would autocommit straight into the user's real file
     * (persist-without-Save), while a later Save would "succeed" through the
     * COMMIT tolerance path writing nothing. After every console run the flag
     * is therefore re-derived from the engine's actual state.
     *
     * The history is reconciled here only when the run could not say whether
     * it rolled anything back (rolledBack null: worker markConsoleRun could
     * not write its mark); reconcileConsoleRun handles the rest.
     */
    async function reconcileConsoleTxnState(entry, rolledBack) {
        if (entry.engine !== 'native') return;
        const wasOpen = entry.nativeTxnOpen;
        entry.nativeTxnOpen = await probeTxnOpen(entry);
        if (rolledBack === null && wasOpen && !entry.nativeTxnOpen) await reconcileHistoryAfterSessionEnded(entry);
    }

    /**
     * What a console run did to the history, from what the worker read
     * statement by statement (trackConsoleTransaction, with markConsoleRun's
     * TEMP mark as the cross-check). A run that rolled back work done before it
     * started took back changes the undo history lists, with their engine
     * history; one that committed the native session wrote them to the file.
     * The transaction probe alone could not see either: `ROLLBACK; BEGIN`
     * leaves a transaction open, and the WebAssembly engine has no session
     * transaction to probe. Left as it was, the history kept rolled-back
     * entries (their undo refused as a conflict) and undone-since-Save ones as
     * undone, the grid kept showing rolled-back values, and Save then wrote the
     * engine's state and called it clean.
     *
     * Natively, a rollback of the whole session transaction (rolledBackTo
     * 'transaction') leaves the database the file as of the last Save, so the
     * history goes back there (revertToCheckpoint); a COMMIT of it makes the
     * file the database as of that COMMIT, a new checkpoint (as a Save makes
     * one). On the WebAssembly engine a rollback goes back to a console BEGIN no
     * history entry marks. Where that BEGIN found the database as the file has
     * it, and no Save came since (`rolledBackToFile`: the worker's
     * transactionBeganAtFile), that is the last Save too. Otherwise (any other
     * one, or a rollback to a savepoint) where
     * the database stands against the history is not known, so the run is a
     * barrier, as a mutating run is: no undo or redo across it.
     *
     * `settle`: after the barrier is recorded, the database is the file
     * again (the session transaction ended, committed or rolled back, and the
     * run left no change of its own uncommitted in a transaction open now),
     * so the title is clean, never before then: a run that wrote after its
     * COMMIT (`COMMIT; BEGIN; UPDATE ...`) stays unsaved.
     */
    async function reconcileConsoleRun(entry, result) {
        const native = entry.engine === 'native';
        const wholeRollback = result?.rolledBack === true && result.rolledBackTo === 'transaction';
        const toLastSave = wholeRollback && (native || result.rolledBackToFile === true);
        if (toLastSave) entry.tracker.revertToCheckpoint();
        if (native && result?.committed === true) await entry.tracker.createCheckpoint();
        const unmapped = result?.rolledBack === true && !toLastSave;
        const ended = native && (result?.committed === true || wholeRollback);
        return {
            barrier: result?.mutated === true || unmapped,
            settle: ended && !(entry.nativeTxnOpen && result?.pendingAtEnd !== false)
        };
    }

    /**
     * The answer of a run in which a failure took the session transaction back,
     * once what was unsaved before it is put back or kept (putBack): the run left
     * nothing, and took nothing. Not so for a run the user stopped with nothing
     * unsaved before it: that its own changes went is what consoleStopNotice says.
     */
    function withChangesKept(entry, result, kept, unsaved) {
        if (result?.stopped === true && !unsaved) return result;
        if (result?.rolledBack !== true || result.rolledBackTo !== 'transaction' || result.rolledBackBy !== 'error') return result;
        const { rolledBackTo: _to, rolledBackBy: _by, ...rest } = result;
        const before = !unsaved || kept === 'part' ? null
            : kept === 'held' ? whyHeld(entry) : 'The unsaved changes made before it are still there.';
        return {
            ...rest, rolledBack: false, mutated: false, multiStatement: false,
            notice: [result.notice, 'This run changed nothing.', before].filter(Boolean).join(' ')
        };
    }

    /**
     * Whether a setPragma left anything for Save to write, from what the
     * engine answered (worker.js setPragma: SQLite's report before and after).
     *
     * Natively a pragma runs outside the session transaction when none is
     * open, in autocommit: journal_mode's header and auto_vacuum's flag are on
     * the file when it answers, and the rest (foreign_keys, synchronous,
     * cache_size, locking_mode, temp_store) are the connection's. Inside an
     * open transaction what it writes joins the session, which Save commits.
     *
     * The WebAssembly engine is a copy of the file in memory, and Save writes
     * what exportDatabase makes of it: the header says WAL exactly when the
     * connection is in WAL mode, and the incremental-vacuum flag is the
     * database's. So a journal_mode change is pending when it crosses WAL,
     * an auto_vacuum one when SQLite took it (it keeps the old value on a
     * database with tables unless the change is between FULL and
     * INCREMENTAL), and the rest never. An answer without both reports is
     * unknown, and pending.
     */
    function pragmaChangePending(entry, pragma, change) {
        if (entry.engine === 'native') return entry.nativeTxnOpen;
        const previous = change?.previous;
        const value = change?.value;
        if (previous === undefined || previous === null || value === undefined || value === null) return true;
        if (pragma === 'journal_mode') {
            const wal = (mode) => String(mode).toLowerCase() === 'wal';
            return wal(previous) !== wal(value);
        }
        if (pragma === 'auto_vacuum') return previous !== value;
        return false;
    }

    /**
     * The console ended the session transaction behind the host (its COMMIT
     * or ROLLBACK). A COMMIT kept every entry's engine history; a ROLLBACK
     * took back the history of the entries made since the last Save, with
     * their changes. Asked, never guessed: when one of those entries' history
     * is gone, the database is at its last saved state, so the history goes
     * back there too (ModificationTracker.revertToCheckpoint): the entries
     * made since are dropped, and the ones undone since are applied again.
     * An undo of a dropped entry could only have been refused as a conflict.
     */
    async function reconcileHistoryAfterSessionEnded(entry) {
        // Every handle, undone ones included: the entries before the last
        // Save are held whatever ended the transaction.
        const ids = entry.tracker.allEntries()
            .map(modification => modification?.history?.id)
            .filter(id => Number.isSafeInteger(id))
            .slice(0, 4096);
        if (ids.length === 0) return;
        let held;
        try {
            held = new Set((await callWorker(entry, 'historyEntriesHeld', [ids]))?.held ?? []);
        } catch (error) {
            console.warn('Reading which history entries survive failed:', error);
            return;
        }
        if (ids.every(id => held.has(id))) return;
        entry.tracker.revertToCheckpoint();
        updateTitle();
    }

    /**
     * Opens the stop channel of a console run on `entry` (stopConsoleRun).
     * `unsaved` is what the engine classes each write by
     * (src/core/console-stop.ts): whether unsaved edits wait in the
     * transaction open when the run starts, as the history says when the run
     * is issued. A change issued before it and not answered yet is not in the
     * history then; the engine counts what it saw land in the transaction
     * (worker.js transactionHoldsWork), and the run's answer updates this. The WebAssembly engine's channel is
     * shared memory, sent only to a worker that showed it receives it shared
     * (probeSharedWords); otherwise `words` is null and the run cannot be
     * stopped there, but runs as usual.
     */
    function startConsoleRun(entry) {
        const run = {
            entry,
            engine: entry.engine,
            nativeDbId: entry.nativeDbId,
            messageId: null,
            unsaved: entry.tracker.hasUncommittedChanges(),
            // One run at a time shares the host's words; a run started while
            // another is in flight (the console never does) gets its own, of
            // the same kind. Never to a worker the check did not find shared.
            words: entry.engine !== 'wasm' || entry.sharedWords?.state !== 'shared' ? null
                : consoleRun === null ? sharedStopWords() : allocateSharedWords(CONSOLE_STOP_WORDS),
            ended: false,
            // Whether the run was sent (its turn came), and a Stop that came
            // first (stopConsoleRun), which keeps it from being sent.
            sent: false,
            stopRequested: false,
            stoppedBeforeSent: false,
            takeOutOfQueue: null
        };
        // A run starts with no request and no answer. Nothing writes an
        // earlier run's request after its answer arrived (stopConsoleRun
        // writes only the run in flight, at once), so clearing here is all a
        // late stop needs to never reach this run.
        if (run.words !== null) for (let word = 0; word < CONSOLE_STOP_WORDS; word++) Atomics.store(run.words, word, 0);
        consoleRun = run;
        return run;
    }

    /**
     * The shared memory the WebAssembly engine's console runs stop through,
     * allocated once, for the first worker (the scratch database's, booted
     * before any open): a run's CONSOLE_STOP_WORDS words, then PROBE_WORDS
     * words for the checks of probeSharedWords, then PENDING_WORDS times
     * PENDING_WORD_LENGTH words, for each worker's count of messages waiting
     * (postToWorker). In WKWebView the
     * SharedArrayBuffer global is absent, so they are a page of shared
     * WebAssembly memory, which costs about 1 ms each time one is created
     * (measured in the app: 1.32 ms against 0.26 ms a console COUNT(*)). null
     * where the page cannot make shared memory.
     */
    let hostSharedWords;
    let consoleStopWords = null;
    function sharedWords() {
        if (hostSharedWords === undefined) {
            hostSharedWords = allocateSharedWords(CONSOLE_STOP_WORDS + PROBE_WORDS + PENDING_WORDS * PENDING_WORD_LENGTH);
            if (hostSharedWords !== null) consoleStopWords = hostSharedWords.subarray(0, CONSOLE_STOP_WORDS);
        }
        return hostSharedWords;
    }
    function sharedStopWords() {
        sharedWords();
        return consoleStopWords;
    }

    /** Checks begun: each check's nonce; its word is CONSOLE_STOP_WORDS + nonce % PROBE_WORDS. */
    let sharedWordsChecks = 0;

    /**
     * Asks `worker` whether the page's shared memory reaches it shared
     * (SHARED_WORDS_PROBE, src/core/console-stop.ts), before its first RPC.
     * Nothing waits for the answer: the worker answers messages in order, so
     * it is in before the worker's first RPC answer (an open's
     * initializeDatabase), and settleSharedWordsCheck reads it as it arrives.
     * Each check in flight has its own word, apart from a run's, so a
     * database that opens during a run, or two that open together, each read
     * their own worker's write. Only 'shared' lets a console run on that
     * worker carry stop words (startConsoleRun): the worker refuses a third
     * argument that is not shared memory, and a refused clone would fail the
     * run itself.
     */
    function probeSharedWords(worker) {
        const area = sharedWords();
        if (area === null) return { state: 'unavailable' };
        sharedWordsChecks = (sharedWordsChecks % 0x7fffffff) + 1;
        const nonce = sharedWordsChecks;
        const slot = CONSOLE_STOP_WORDS + (nonce % PROBE_WORDS);
        Atomics.store(area, slot, 0);
        const check = { state: 'pending', nonce, slot, detail: '' };
        try {
            worker.postMessage({ channel: SHARED_WORDS_PROBE, nonce, words: area.subarray(slot, slot + 1) });
        } catch (error) {
            // WebKitGTK without JavaScriptCore's useSharedArrayBuffer: "The
            // object can not be cloned." The console runs without a Stop.
            check.state = 'refused';
            check.detail = messageOf(error);
        }
        return check;
    }

    /**
     * True when `data`, from the check's worker, is the check's answer. The
     * nonce in the page's own word is the worker's write seen here: shared.
     * Any other message while the check waits answers a later one, so the
     * worker never saw the check.
     */
    function settleSharedWordsCheck(check, data) {
        if (data?.channel === SHARED_WORDS_PROBE) {
            if (check.state === 'pending' && data.nonce === check.nonce) {
                check.state = Atomics.load(hostSharedWords, check.slot) === check.nonce ? 'shared' : 'copied';
            }
            return true;
        }
        if (check.state === 'pending') check.state = 'unanswered';
        return false;
    }

    /**
     * The words of hostSharedWords a worker's count of messages waiting can
     * take (PENDING_WORD_CHANNEL): never handed out yet, then given back by a
     * terminated worker (releasePendingWord), oldest first, so a terminated
     * worker's last count lands in a word no other worker holds yet.
     */
    let pendingWordsHandedOut = 0;
    const pendingWordsFree = [];

    /**
     * Once `check` finds `worker`'s memory shared: hands the worker its
     * count of messages waiting, PENDING_WORD_LENGTH words of hostSharedWords
     * at 0, on its own channel. From then on postToWorker counts every message posted to it.
     * None when the words have run out or the post throws; the worker then
     * steps its reads between messages in shorter slices.
     */
    function handOverPendingWord(worker, check) {
        if (check.state !== 'shared' || check.pendingWord !== undefined) return;
        check.pendingWord = null;
        const slot = pendingWordsHandedOut < PENDING_WORDS
            ? CONSOLE_STOP_WORDS + PROBE_WORDS + PENDING_WORD_LENGTH * pendingWordsHandedOut++
            : pendingWordsFree.shift();
        if (slot === undefined) return;
        const word = hostSharedWords.subarray(slot, slot + PENDING_WORD_LENGTH);
        for (let i = 0; i < PENDING_WORD_LENGTH; i++) Atomics.store(word, i, 0);
        try {
            worker.postMessage({ channel: PENDING_WORD_CHANNEL, word });
        } catch (error) {
            pendingWordsFree.push(slot);
            console.warn('Handing a worker its pending-message word failed:', error);
            return;
        }
        check.pendingWord = slot;
        check.pendingWordView = word;
    }

    /** Gives back the word `check`'s worker held (handOverPendingWord), once that worker is terminated. */
    function releasePendingWord(check) {
        const slot = check?.pendingWord;
        if (typeof slot !== 'number') return;
        check.pendingWord = null;
        check.pendingWordView = null;
        pendingWordsFree.push(slot);
    }

    /**
     * Posts `message` to `worker`, counted on its pending word when it holds
     * one (`check`, its handOverPendingWord; countPendingMessage, which also
     * counts a message that joins the worker's key-order read): before the
     * post, so the worker reads it as soon as the message is on its way, and
     * taken back if the post throws.
     */
    function postToWorker(worker, check, message, transfer = null) {
        const word = typeof check?.pendingWord === 'number' ? check.pendingWordView : null;
        const uncount = word ? countPendingMessage(word, message) : null;
        try {
            if (transfer?.length) {
                worker.postMessage(message, transfer);
            } else {
                worker.postMessage(message);
            }
        } catch (error) {
            uncount?.();
            throw error;
        }
    }

    /** Why a run on a worker whose check did not find shared memory cannot be stopped: true on every OS. */
    function sharedWordsReason(check) {
        const needs = 'Stopping a statement on the WebAssembly engine needs memory shared with its worker';
        switch (check?.state) {
            case 'unavailable': return `${needs}, and this window cannot create any.`;
            case 'refused': return `${needs}, and this window cannot send it any (${check.detail}).`;
            case 'copied': return `${needs}, and what this window sent it arrived as a copy.`;
            case 'unanswered': return `${needs}, and the worker did not answer the check for it.`;
            default: return `${needs}, and the worker has not answered the check for it yet.`;
        }
    }

    function endConsoleRun(run) {
        run.ended = true;
        if (consoleRun === run) consoleRun = null;
    }

    /**
     * runConsole's arguments with the run's stop channel: `unsavedEdits` in its
     * options, the shared words third. `atFile`, for the WebAssembly engine: the
     * database is as the file has it when the run is sent. A change on its way,
     * which the history does not hold yet, may reach the engine before the run.
     * It does not count in `unsavedEdits`, which is for the stop: the engine
     * counts itself what landed in the transaction a stop would take back.
     */
    function withConsoleStop(args, run, atFile) {
        const options = args[1] ?? {};
        if (!isPlainRunOptions(options)) return args;
        return [args[0], { ...options, unsavedEdits: run.unsaved, ...(run.engine === 'wasm' ? { atFile } : {}) }, ...(run.words === null ? args.slice(2) : [run.words])];
    }

    /**
     * The console's line for a run the user stopped: whether the stop took
     * work back with it, from what the run reported (worker.js runConsole's
     * rolledBack) after the history followed it.
     */
    function consoleStopNotice(entry, result, run) {
        const name = entry.currentName;
        const later = changedAfterOwnEnd(entry, result);
        if (result.rolledBack === true && result.rolledBackTo === 'transaction') {
            if (entry.engine !== 'native') {
                return `Stopped. SQLite rolled back the open transaction: every change to ${name} since its BEGIN was discarded.`;
            }
            if (later !== null) return ['Stopped.', run.unsaved ? unsavedDiscarded(entry) : null, later].filter(Boolean).join(' ');
            return run.unsaved
                ? `Stopped. ${unsavedDiscarded(entry)}`
                : `Stopped. SQLite rolled back the open transaction, with this run's changes; ${name} had no unsaved changes.`;
        }
        if (later !== null) return `Stopped. ${later}`;
        return 'Stopped. Nothing before the stopped statement was rolled back; the statements after it did not run.';
    }

    /**
     * What became of what a native run changed after its own COMMIT or
     * ROLLBACK, where it ended early (worker.js openSessionAgain): kept for
     * Save, or taken back by the failure. Null where it changed nothing after one.
     */
    function changedAfterOwnEnd(entry, result) {
        if (entry.engine !== 'native') return null;
        if (result.rolledBackLater === true) return 'SQLite rolled back what the run changed after its last COMMIT or ROLLBACK.';
        const endedIt = result.committed === true || (result.rolledBackTo === 'transaction' && result.rolledBackBy !== 'error');
        if (!endedIt || result.pendingAtEnd !== true) return null;
        return `What the run changed after its last COMMIT or ROLLBACK is kept${entry.tracker.hasUncommittedChanges() ? ', and unsaved' : ''}.`;
    }

    /** What a console run's wait resolves to when a Stop took it out of the queue before it was sent. */
    const QUEUED_RUN_STOPPED = Symbol('console run stopped before it was sent');

    /** How often a stop asks again for a run whose frame has not reached the sidecar yet, and for how long. */
    const STOP_RETRY_MS = 50;
    const STOP_RETRIES = 20;
    /** How often the page reads the WebAssembly engine's answer to a stop. */
    const STOP_POLL_MS = 10;

    /**
     * Ask the engine to stop the console run in flight (src/core/console-stop.ts).
     * `force` false stops it unless the running statement is a write that
     * would discard unsaved work, which answers 'confirm' and keeps running;
     * `force` true is the user's confirmation. Never queued behind the run:
     * natively it is the shell's out-of-band native_stop_console, on
     * WebAssembly the run's shared words. Resolves
     * `{ outcome: 'stopped' | 'confirm' | 'idle' | 'unavailable', engine,
     * databaseName, edits }`: 'idle' when no run is in flight (it ended),
     * 'unavailable' when this run has no stop channel.
     */
    async function stopConsoleRun(force) {
        const run = consoleRun;
        if (run === null) return { outcome: 'idle' };
        const info = { engine: run.engine, databaseName: run.entry.currentName, edits: run.entry.tracker.uncommittedCount() };
        if (run.engine === 'native' && typeof bridge.nativeStopConsole !== 'function') return { outcome: 'unavailable', ...info };
        if (run.ended) return { outcome: 'idle', ...info };
        // The run still waits its turn behind the database's earlier changes
        // (takeTurn), or natively its earlier calls (runNativeTurn), and neither
        // the shell nor the worker knows of it. Nothing of the run has executed,
        // so it is taken out of the queue, never sent.
        if (!run.sent) {
            run.stoppedBeforeSent = true;
            run.takeOutOfQueue?.();
            return { outcome: 'stopped', ...info };
        }
        if (run.engine === 'native') {
            run.stopRequested = true;
            // Sent, and the shell may not have it pending yet: it answers
            // 'idle' until it does.
            for (let attempt = 0; ; attempt++) {
                if (run.ended) return { outcome: 'idle', ...info };
                const outcome = run.messageId === null
                    ? 'idle'
                    : await bridge.nativeStopConsole(run.nativeDbId, run.messageId, force === true);
                if (outcome !== 'idle' || run.ended || attempt >= STOP_RETRIES) return { outcome, ...info };
                await new Promise(resolve => setTimeout(resolve, STOP_RETRY_MS));
            }
        }
        if (run.words === null) return { outcome: 'unavailable', ...info };
        Atomics.store(run.words, WORD_ANSWER, ANSWER_NONE);
        Atomics.store(run.words, WORD_REQUEST, force === true ? STOP_FORCE : STOP_IF_SAFE);
        // The worker answers from its progress handler, or before its next
        // statement; a run that ends first answered nothing.
        for (;;) {
            const answer = Atomics.load(run.words, WORD_ANSWER);
            if (answer === ANSWER_STOPPED) return { outcome: 'stopped', ...info };
            if (answer === ANSWER_CONFIRM) return { outcome: 'confirm', ...info };
            if (run.ended) return { outcome: 'idle', ...info };
            await new Promise(resolve => setTimeout(resolve, STOP_POLL_MS));
        }
    }

    /** runConsole options the native frame can carry its session in (an object literal). */
    const isPlainRunOptions = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
        && Object.getPrototypeOf(value) === Object.prototype;

    /** The `nativeSession` a console run's frame answers with (native-host.js runConsoleInFrame). */
    const isNativeSessionState = (value) => value !== null && typeof value === 'object' && typeof value.open === 'boolean';

    /**
     * The answer of a console run whose frame was refused the COMMIT of a
     * transaction that held nothing unsaved (native-host.js runConsoleInFrame):
     * the run's failure, behind its own if it had one, beside what it read.
     * TEMP went back with the transaction, so statements are called applied
     * only where the script committed a change itself.
     */
    function withCommitRefused(result, commitError) {
        const refusal = typeof commitError.message === 'string' ? commitError.message : 'COMMIT failed';
        return {
            ...result,
            error: result?.error ? `${String(result.error).replace(/\.$/, '')}. ${refusal}` : refusal,
            multiStatement: result?.mutated === true
        };
    }

    /**
     * Post-mutation-failure reconciliation — the grid twin of endSessionTxn's
     * COMMIT auto-rollback branch. An abort-class failure inside the session
     * transaction (SQLITE_FULL/IOERR/NOMEM, or SQLITE_INTERRUPT from the
     * sidecar's query deadline) rolls the WHOLE transaction back while the
     * mutation rejects, discarding every pending edit underneath the flag.
     * Stale-true is the dangerous direction: the grid keeps showing the
     * discarded (phantom) edits, and the NEXT edit's ensureSessionTxn
     * early-returns, so its SAVEPOINT/RELEASE commits straight into the real
     * file (persist-without-Save) — a later discard's txn-less ROLLBACK then
     * no-ops. The fork's per-errno generic messages make string
     * classification impossible, so the ENGINE decides via the usual probe:
     * still open ⇒ statement-level failure, edits so far remain validly
     * pending, flag stays true; autocommit ⇒ adopt engine truth — flag,
     * tracker, title and grid all reset to the last-saved state. No replay
     * of the discarded edits into a fresh transaction (and no
     * rollbackToCheckpoint redo-stack resurrection of them): safe-and-honest
     * over clever-and-risky — the user redoes from a known-good state, and
     * is told so: the error then says that the changes made before this one went
     * too. `session` is what the refusal's own frame reported
     * (native-host.js refusalNamesSession). Without it the engine is probed,
     * which cannot tell this transaction from one a change queued behind has
     * opened since. `unsaved`: whether anything was unsaved before the change.
     * Never throws by design: the mutation's own error comes first, and
     * secondary probe/refresh failures are logged, never propagated.
     */
    async function reconcileTxnAfterMutationFailure(entry, error, method, session, unsaved) {
        // A retired connection has no engine to probe and no pending edits
        // left to describe — the retirement already reset both.
        if (entry.invalidatedError) return error;
        // An answer lost after the call was sent: it may have been applied, also
        // where a refusal ahead of it ended the transaction, which it then began.
        const unknown = runOutcomeUnknown(error);
        const wasOpen = entry.nativeTxnOpen;
        if (entry.engine !== 'native' || (!wasOpen && !unknown)) return error;
        const issuedTo = entry.nativeDbId;
        let open;
        try {
            open = isNativeSessionState(session) ? session.open : await probeTxnOpen(entry, unknown);
        } catch (probeError) {
            if (unknown) return retireUnanswered(entry, probeError, issuedTo);
            // A sidecar that is gone took the session transaction with it:
            // retire rather than keep pending edits that no longer exist.
            if (await retireIfSessionEnded(entry, probeError, issuedTo) !== probeError) return error;
            // Keep the flag as it is until the next check can ask the engine.
            console.warn('Post-mutation-failure txn probe failed:', probeError);
            return error;
        }
        // A probe that heard of the loss: the changes are kept, this one maybe among them (putBack).
        if (entry.held) {
            if (!unknown) return error;
            await recordUnknownOutcome(entry, method);
            return new MutationOutcomeUnknownError(error, method);
        }
        if (open) {
            entry.nativeTxnOpen = true;
            if (!unknown) return error;
            // Pending either way: the barrier keeps undo and redo from
            // replaying across a change nobody knows the result of.
            await recordUnknownOutcome(entry, method);
            return new MutationOutcomeUnknownError(error, method);
        }
        // Not applied, and nothing was unsaved that could have gone with it.
        if (!wasOpen) return error;
        // Auto-rollback: the engine discarded the whole session transaction.
        // The connection lives on, holding the history of the entries made
        // before the last Save: dropped with the tracker.
        entry.nativeTxnOpen = false;
        // Not where the sidecar ended it, holding nothing (worker.js endEmptyTransaction).
        if (session?.heldNothing === true) return error;
        const leavesUnsaved = entry.tracker.hasUncommittedChanges();
        const discarded = unsaved ?? leavesUnsaved;
        if (discarded) noteLoss(entry);
        replaceTracker(entry, { dropOld: true });
        updateTitle();
        await reloadAfterLoss(entry, discarded, error?.message);
        if (!discarded) return error;
        // The lost answer of an undo or redo that was to leave nothing unsaved:
        // it ended the transaction itself (worker.js endUndoneTransaction), or
        // failed and took it along. The file is as the user asked for either way.
        const stands = unknown && !leavesUnsaved ? `${entry.currentName} is as it was last saved.` : unsavedDiscarded(entry);
        return new Error(
            `${String(error?.message ?? error).replace(/\.$/, '')}. ${stands} The undo history was cleared.`,
            { cause: error }
        );
    }

    /**
     * What the user has to know besides `message` when a statement met a damaged
     * page while the native session holds unsaved changes, or null. SQLite
     * then refuses every write of that transaction and turns its COMMIT into a
     * ROLLBACK; the grid cannot read other tables either (its column probe
     * writes a TEMP view), but a console SELECT can. Damage inside a full-text index reads the same here and does
     * not do that, so it is only said that a Save may be refused.
     */
    function damageWarning(entry, message) {
        if (entry?.engine !== 'native' || !entry.nativeTxnOpen || !entry.tracker.hasUncommittedChanges()
            || !String(message).includes('(SQLITE_CORRUPT)')) return null;
        return `The file is damaged, and SQLite may now refuse to save the unsaved changes to ${entry.currentName}. `
            + 'A SELECT in the SQL console still reads them: copy what you need before you save.';
    }

    /** What SQLite's own rollback of the native session transaction took from the user. */
    const unsavedDiscarded = (entry) => 'SQLite rolled back the open transaction: '
        + `the unsaved changes to ${entry.currentName} were discarded, back to the last Save.`;

    /**
     * callWorker for mutation-bearing methods: any rejection runs the txn
     * reconcile above before the error propagates, netted so
     * nothing secondary can displace the error the user needs. EVERY native
     * mutation path must ride this — grid mutations, the barrier DDL/pragma
     * lane, and the undo/redo replays (which layer their history
     * compensation outside, keyed on tracker identity). The console lane is
     * the deliberate exception: execution-phase script errors RESOLVE by
     * design (worker runConsole), so it reconciles on the resolve path via
     * reconcileConsoleTxnState instead.
     */
    async function callMutationGuarded(entry, method, args, callOptions, unsaved) {
        // Natively every change but setPragma runs inside the session
        // transaction. ensureSessionTxn decided whether to BEGIN when the change
        // was issued, but a console run or a Save queued ahead of it can end
        // that transaction before its turn (Stop and discard, a ROLLBACK, a
        // read's frame COMMIT, a Save's COMMIT), and a change run with no
        // transaction open is written to the file at once. So the change's own
        // frame asks the sidecar to open one if none is open (native-host.js),
        // and once it is answered the session is open.
        const inSession = entry.engine === 'native' && method !== 'setPragma';
        let session;
        try {
            const answer = await callWorker(entry, method, args, inSession
                ? { ...callOptions, inSession: true, unsaved, nativeContent: (content) => { session = content.nativeSession; } }
                : callOptions);
            if (inSession) {
                // An undo or redo that left nothing in the transaction ended it
                // (worker.js endUndoneTransaction); where it could not write the
                // undone changes' history again, there is nothing to redo.
                entry.nativeTxnOpen = isNativeSessionState(session) ? session.open : true;
                if (session?.historyLost === true && !entry.tracker.hasUncommittedChanges()) entry.tracker.revertToCheckpoint();
            }
            return answer;
        } catch (error) {
            // The failure may have taken the whole session transaction with
            // it — reconcile BEFORE the error surfaces so the grid the user
            // sees next tells the truth. The reconcile names the error to
            // throw: this one, this one with what a rollback took besides, or
            // what an unknown outcome became.
            let failure = error;
            try {
                failure = await reconcileTxnAfterMutationFailure(entry, error, method, session, unsaved);
            } catch (reconcileError) {
                console.warn('Txn reconciliation after a failed mutation failed:', reconcileError);
            }
            throw failure;
        }
    }

    /**
     * callMutationGuarded for a change of rows the page showed: natively it is
     * held against them (shown-rows.ts), and where the engine asks for the
     * values shown, it is sent again with them in the same turn. WebAssembly
     * edits its own copy of the file.
     */
    function callHeldToPage(entry, method, args, callOptions, guard) {
        if (!guard || entry.engine !== 'native') return callMutationGuarded(entry, method, args, callOptions);
        const oversized = method === 'replaceOversizedCell';
        return sendHeldToPage(
            guard,
            (page) => callMutationGuarded(entry, method, oversized
                ? [...args, page]
                : [args[0], { ...args[1], page }, ...args.slice(2)], callOptions),
            oversized ? MAX_SHOWN_ROW_UNITS : undefined
        );
    }

    // ---- modification recording --------------------------------------------

    function buildModification(method, args, result) {
        switch (method) {
            case 'updateCellBatch': {
                const [table, request, label] = args;
                const summaryLabel = label || `Edit ${request.n} cells`;
                // The history itself stays in the engine (engine-history.js):
                // the entry is its handle, the bytes the engine charged for it,
                // and the identities the edit moved, which the refresh after an
                // undo or redo names (desktop-history-change.js).
                return {
                    label: summaryLabel,
                    description: summaryLabel,
                    modificationType: 'cell_update',
                    targetTable: table,
                    history: result.history,
                    movedRowIds: result.movedRowIds ?? [],
                    // What the page showed of the rows, natively (replayPayload).
                    shownRows: result.shownRows
                };
            }
            case 'insertRowWithHistory': {
                const [table] = args;
                // The row's image stays in the engine (engine-history.js); the
                // entry is its handle and the row's identity, which the refresh
                // after an undo names as removed.
                return {
                    label: 'Insert row',
                    description: 'Insert row',
                    modificationType: 'row_insert',
                    targetTable: table,
                    targetRowId: result.rowId,
                    history: result.history,
                    insertedRowIds: [result.rowId]
                };
            }
            case 'importRows': {
                const [table] = args;
                // One import, one entry: its rows' images stay in the engine.
                // The rows' identities come back when the page can use them
                // (worker.js answers them up to the refresh's own cap).
                const count = result.rowCount;
                return {
                    label: `Import ${count} rows`,
                    description: `Import ${count} rows into ${table}`,
                    modificationType: 'row_insert',
                    targetTable: table,
                    history: result.history,
                    ...(Array.isArray(result.rowIds) ? { insertedRowIds: result.rowIds } : { insertedRowIdsUnknown: true })
                };
            }
            case 'deleteRows': {
                const [table] = args;
                // The history stays in the engine; the entry is its handle and
                // the identities the delete removed.
                return {
                    label: 'Delete rows',
                    description: 'Delete rows',
                    modificationType: 'row_delete',
                    targetTable: table,
                    history: result.history,
                    deletedRowIds: result.deletedRowIds
                };
            }
            case 'createView': {
                const [view] = args;
                return {
                    label: `Create view ${view}`,
                    description: `Create view ${view}`,
                    modificationType: 'view_create',
                    targetTable: view,
                    // The worker's createView() return IS the post-create
                    // ViewDefinition (it fetches one internally via
                    // getViewDefinition) — required so the undo-path CAS guard
                    // (assertViewDefinitionStateCurrent) compares real stored
                    // sqlite_schema SQL, not the user's raw SELECT body string.
                    viewDefAfter: result
                };
            }
            // editView/dropView build their modification directly in
            // invokeMutation from the worker's own {before, after} / before
            // result (see below) — no separate pre-fetch needed.
            default:
                return null;
        }
    }

    /**
     * The undo memory limit one history entry is held to, in the form the
     * worker takes (resolveUndoBudget): the configured maxUndoMemory, and what
     * `shape` (the entry without the stored values the worker reads) already
     * costs the tracker. The worker refuses the write before it reads a single
     * stored value when the whole entry would not fit, and says what the entry
     * needs against the configured limit, not what is left of it.
     */
    const undoLimit = (shape) => {
        const limitBytes = maxUndoMemoryBytes();
        return {
            limitBytes,
            reservedBytes: estimateUndoMemoryBytes(shape),
            setting: UNDO_MEMORY_SETTING,
            // At the setting's maximum a refusal must not advise raising it.
            ...(limitBytes >= MAX_UNDO_MEMORY_BYTES ? { raisable: false } : {})
        };
    };

    /**
     * updateCellBatch's undo limit. The worker measures the PRIOR values it
     * reads; everything else the entry buildModification makes will hold is
     * known before the edit and reserved here — the cells' identities and
     * columns, and each new value twice (`newValue` and `postState.value`,
     * separate copies once decoded). Each cell's newRowId is reserved as the
     * row's current identity; what a changed key adds (a new primary-key
     * record id, a moved rowid) the worker counts, since only it knows which
     * columns are the key (worker.js changedIdentityUndoBytes).
     */
    function cellBatchUndoBudget(table, updates, label) {
        const summaryLabel = label || `Edit ${updates.length} cells`;
        return undoLimit({
            label: summaryLabel,
            description: summaryLabel,
            modificationType: 'cell_update',
            targetTable: table,
            affectedCells: updates.map(update => ({
                rowId: update.rowId,
                newRowId: update.rowId,
                columnName: update.column,
                newValue: update.value,
                priorState: { storageClass: 'null', value: null },
                postState: { storageClass: 'text', value: update.value },
                operation: update.operation ?? 'set'
            }))
        });
    }

    /** One undoable change, in its turn, recorded in the history once the engine applied it. */
    function invokeMutation(entry, method, args, callOptions, readAnswer) {
        return inTurn(entry, 'change', method, () => applyMutation(entry, method, args, callOptions, readAnswer));
    }

    async function applyMutation(entry, method, args, { guard, ...callOptions } = {}, readAnswer) {
        await ensureSessionTxn(entry);
        const answer = await callHeldToPage(entry, method, args, callOptions, guard);
        const result = readAnswer ? readAnswer(answer) : answer;
        if (result && typeof result === 'object' && result.cancelled === true) return result;

        let modification = buildModification(method, args, result);
        if (method === 'editView') {
            // editView's own result already carries {before, after} as real
            // ViewDefinition objects (worker.js editView / types.ts
            // ViewEditResult) — using args[1] (the raw SELECT body string) here
            // would make the undo-path CAS guard
            // (assertViewDefinitionStateCurrent) compare a bare SELECT fragment
            // against sqlite_schema's stored CREATE VIEW text and always fail.
            modification = {
                label: `Edit view ${args[0]}`, description: `Edit view ${args[0]}`,
                modificationType: 'view_edit', targetTable: args[0],
                viewDefBefore: result.before, viewDefAfter: result.after
            };
        } else if (method === 'dropView') {
            // dropView's own result IS the pre-drop ViewDefinition.
            modification = {
                label: `Drop view ${args[0]}`, description: `Drop view ${args[0]}`,
                modificationType: 'view_drop', targetTable: args[0],
                viewDefBefore: result
            };
        }
        if (modification) {
            entry.tracker.record(modification);
        }

        await saveOnChange(entry);
        updateTitle();
        return result;
    }

    /**
     * A batch edit (and a single cell, which rides it): the request encoded
     * once on the page (history-codec.ts, which also makes the refusals the
     * worker made before its first statement), the worker's answer a history
     * handle and the rows the edit moved; the page's answer, one outcome a
     * cell, is rebuilt here from the request. `guard`: what the page showed of
     * the rows (callHeldToPage).
     */
    async function invokeCellBatch(entry, table, updates, label, maxEditValueBytes, guard) {
        if (updates.length === 0) return [];
        const request = encodeCellEdits(table, updates, maxEditValueBytes);
        const rowKey = (rowId) => (isPrimaryKeyRecordId(rowId) ? rowId : String(validateRowId(rowId)));
        const movedTo = new Map();
        // Behind another change or a step the page can show a row as it was before that one.
        const keepsShownRows = guard?.keep !== undefined && guard.anyway === undefined && entry.turns.size === 0;
        await invokeMutation(entry, 'updateCellBatch', [
            table, request, label, maxEditValueBytes, undefined, undefined,
            cellBatchUndoBudget(table, updates, label)
        ], { ...UNDO_BUDGETED_CALL, guard }, (result) => {
            // The worker names a moved row by the index of its first cell.
            const movedRowIds = [];
            for (const [index, newRowId] of result?.moved ?? []) {
                const before = updates[index]?.rowId;
                if (before === undefined) throw new Error('The engine named a moved row the batch does not hold');
                movedTo.set(rowKey(before), newRowId);
                if (newRowId !== before) movedRowIds.push([before, newRowId]);
            }
            // Read before the page writes the edit into its rows. The engine names the version natively alone.
            const kept = keepsShownRows && movedRowIds.length === 0 && result?.madeUnder !== undefined ? guard.keep() : null;
            if (kept === null) return { ...result, movedRowIds };
            return { ...result, movedRowIds, shownRows: { ...kept, madeUnder: result.madeUnder } };
        });
        return updates.map(update => ({
            rowId: update.rowId,
            newRowId: movedTo.get(rowKey(update.rowId)) ?? update.rowId,
            columnName: update.column
        }));
    }

    /** What the undo or redo of an entry the engine keeps is sent with: its id and, of a cell edit, what the page showed of the rows. */
    function replayPayload({ history, shownRows }) {
        const page = shownRows && keptRowsRequest(shownRows.madeUnder, shownRows);
        return page ? [history.id, page] : [history.id];
    }

    /**
     * The history has moved for an undo or redo that is not answered yet: a loss
     * noticed meanwhile counts from before it (putBack), and `back` takes the step
     * back. Answers what refuses to send it once the history is another one.
     */
    function stepOut(entry, done, back, unsaved) {
        const { tracker } = entry;
        entry.step = { back, unsaved };
        return () => {
            if (entry.tracker !== tracker) throw new Error(`Nothing was ${done}: unsaved changes were lost meanwhile. Look at the table first.`);
        };
    }

    // ---- host-answered methods ---------------------------------------------

    async function notifyWebview(methodName, parameters) {
        const method = webviewMethods[methodName];
        if (typeof method === 'function') return method(...parameters);
        return undefined;
    }

    /**
     * Whether a change of `entry`, but the one of the turn `except`, is asked for
     * and not answered: it may be made, and the history does not hold it yet. A
     * console run counts unless its text can only read (ONLY_READS).
     */
    const changeOnItsWay = (entry, except = null) => entry.comingChanges.size > 0 || [...entry.turns].some(turn => turn !== except && turn.mayChange);
    /** What a close, a window's or the tab's, would lose. The title and the edited marks show the history alone. */
    const hasUnsavedWork = (entry) => entry.hasCellDraft || entry.tracker.hasUncommittedChanges() || changeOnItsWay(entry);
    /** The same as told to the shell, which hears of a change on its way only once it takes long. */
    const reportedUnsaved = (entry) => entry.hasCellDraft || entry.tracker.hasUncommittedChanges() || entry.changeReported;

    /**
     * Called as a change is asked for and as one ends, however it ended: tells
     * the shell of one that is out for CHANGE_REPORT_MS, and that it is over,
     * where that changes what the shell knows. A quick edit costs no message.
     */
    function watchChangesOnTheirWay(entry) {
        if (changeOnItsWay(entry)) {
            entry.changeTimer ??= setTimeout(() => {
                const known = reportedUnsaved(entry);
                entry.changeReported = true;
                if (!known) notifyDatabasesChanged({ shellOnly: true });
            }, CHANGE_REPORT_MS);
            return;
        }
        if (entry.changeTimer === null) return;
        clearTimeout(entry.changeTimer);
        entry.changeTimer = null;
        if (!entry.changeReported) return;
        entry.changeReported = false;
        if (databases.get(entry.dbId) === entry && !reportedUnsaved(entry)) notifyDatabasesChanged({ shellOnly: true });
    }

    /**
     * The registry changed shape, active pointer, or dirty state. Optional
     * webview hook: the tab strip and the sidebar overview render from it.
     * Never propagates — a broken renderer must not fail a save.
     */
    function notifyDatabasesChanged({ shellOnly = false } = {}) {
        const list = listDatabases();
        // Push the window's whole registry summary to the shell on this one
        // signal. It is the only place that sees every transition:
        // `updateTitle` calls it on every dirty-state change (it renders the
        // " — Edited" suffix from the same flag), and the registry lifecycle
        // calls it on open/close/switch.
        //
        // unsaved — the shell needs it SYNCHRONOUSLY when the OS asks whether
        // a window may close (it cannot await the page at that moment), so the
        // answer has to already be there. A text still in a cell editor counts
        // as an edit does, and so does a change that is out for a while
        // (watchChangesOnTheirWay). Like `hasUnsavedChanges` this walks every
        // entry, including the retained scratch placeholder that no tab can
        // reach.
        //
        // paths — which files this window has open, whichever engine serves
        // them. The shell has no visible open/close pair for the WASM engine,
        // so THIS is how it learns; it replaces this window's set wholesale
        // and refuses a second window opening any of them, because two
        // editable copies of one database silently overwrite each other. A
        // path-less database (the boot placeholder, a dropped file) reports
        // null and is dropped here — it has no file to collide over.
        const unsaved = [...databases.values()].filter(reportedUnsaved).length;
        const paths = list
            .map(database => database.path)
            .filter(path => typeof path === 'string' && path.length > 0);
        bridge.setUnsavedState?.(unsaved > 0, unsaved, paths)
            ?.catch(error => console.warn('setUnsavedState failed:', error));
        if (shellOnly) return;
        notifyWebview('databasesChanged', [list])
            .catch(error => console.warn('databasesChanged notification failed:', error));
        reconcileSpareWorker();
    }

    /**
     * Tell the page to re-render from `entry`. Only the ACTIVE database owns
     * the single rendered sidebar/grid/console: a background database's
     * late-completing operation must not repaint the page with data from a
     * file the user is not looking at.
     */
    /**
     * The outcome of a dialog-mediated write, in the shape the shared UI
     * reads (export.js, blob-inspector.js — the VS Code host's saveFile
     * contract): `{ success: false, cancelled: true }` when the user dismissed
     * the dialog and nothing was written, `{ success: true, savedAs }` naming
     * the file otherwise. A genuine failure REJECTS before reaching here.
     */
    function dialogOutcome(target) {
        if (target === null || target === undefined) return { success: false, cancelled: true };
        return { success: true, savedAs: basename(target) };
    }

    function checkExport(entry, nativeDbId, loss, method) {
        if (entry.invalidatedError) throw entry.invalidatedError;
        if (!runsOn(entry, nativeDbId)) throw closedEntryError(entry, method);
        if (entry.held) throw refusedWhileHeld(entry);
        if (entry.loss !== loss) throw new Error('Nothing was exported: unsaved changes were lost meanwhile. Look at the table, then export again.');
    }

    /**
     * An export the shell carries out with a frame of its own, whose answer says
     * nothing of a lost session. So the sidecar is asked before it, or the file
     * would lack the unsaved changes and nobody would say so, and behind one that
     * failed, which may have been the loss.
     */
    function exportInTurn(entry, method, send) {
        const { loss } = entry;
        return runNativeTurn(entry, method, async (nativeDbId) => {
            const check = await askForLosses(entry, nativeDbId);
            checkExport(entry, nativeDbId, loss, method);
            if (entry.tracker.hasUncommittedChanges() && (check?.data !== true || check.nativeSession?.open !== true)) {
                throw new Error('The database did not confirm the unsaved changes. Try exporting again.');
            }
            try {
                return await send(nativeDbId);
            } catch (error) {
                // Preserve the export's own error if the check behind it fails too.
                await askForLosses(entry, nativeDbId).catch(failure => {
                    if (isShellError(failure, 'ERR_NATIVE_FILE_UNREACHABLE') && runsOn(entry, nativeDbId)) entry.retryOpen ??= 'check';
                    console.warn('Checking the session after a failed export failed:', failure);
                });
                throw error;
            }
        });
    }

    /** Hears of a loss without waiting for the next call. In a native turn. */
    async function askForLosses(entry, nativeDbId) {
        if (!entry.tracker.hasUncommittedChanges() || !runsOn(entry, nativeDbId)) return;
        let check;
        try {
            check = await callInTurn(entry, nativeDbId, 'ping', []);
        } catch (error) {
            throw nativeCallFailed(entry, nativeDbId, 'ping', error);
        }
        await hearOfLoss(entry, nativeDbId, check, 'ping');
        if (check.success !== true) throw new Error(check.errorMessage || FILE_NOT_READY);
        return check;
    }

    /** Same contract for the shell's out-of-band native export routes, whose `{success:false}` is a clean dialog cancel. */
    function shellDialogOutcome(result) {
        if (result?.success !== true) return { success: false, cancelled: true };
        return { success: true, savedAs: result.savedAs };
    }

    /**
     * Whether a refresh may go ahead: it discards pending edits (a native
     * ROLLBACK, a WASM re-read), so with any it asks first, on every entry
     * point (File > Refresh, Cmd+R / Ctrl+R, the sidebar's reload button). A
     * retired database's edits went with its engine and a database with no
     * file has nothing to re-read, so neither asks. The question is async: a
     * database closed while it was up is not refreshed.
     */
    async function confirmRefreshDiscard(entry) {
        if (entry.invalidatedError || !entry.currentPath || !entry.tracker.hasUncommittedChanges()) return true;
        const discard = await confirmAction({
            title: 'Unsaved changes',
            // The file's own name is a `{name}` part (modals.js
            // confirmDestructiveAction), never text spliced into the app's.
            message: [
                ['"', { name: entry.currentName }, '" has unsaved changes.'],
                'Refreshing from disk discards them. Refresh without saving?'
            ],
            confirmLabel: 'Discard and refresh'
        });
        return discard === true && databases.get(entry.dbId) === entry;
    }

    /**
     * What tells later that no row of the database has moved since: its
     * history and its connection. Null while a change is on its way.
     */
    const rowsMark = (entry) => (entry.turns.size > 0 || entry.comingChanges.size > 0 ? null
        : { tracker: entry.tracker, revision: entry.tracker.getMutationRevision(), connection: entry.connectionGeneration });

    /** `rowsUnmoved`: it was behind another database, and nothing changed it meanwhile (activateEntry). */
    async function refreshUi(entry, contentChange, rowsUnmoved = false) {
        if (entry.dbId !== activeId) return;
        if (contentChange) {
            // An undo or redo leaves the connection as it was. Like the VS Code
            // host (editorController.ts onDidChangeContent), the refresh then
            // carries no connection object and names the history entry, so the
            // page keeps its pins on their records (desktop-history-change.js).
            await notifyWebview('refreshContent', [entry.currentName, undefined, contentChange]);
            return;
        }
        return notifyWebview('refreshContent', [
            entry.currentName,
            {
                connected: true,
                engine: entry.engine,
                connectionGeneration: entry.connectionGeneration,
                ...entry.connectionInfo,
                ...reloadRequired(entry),
                ...(rowsUnmoved ? { rowsUnmoved } : {})
            }
        ]);
    }

    /** refreshUi that fails where the page could not read the grid again; one a newer refresh or load replaced did not fail. */
    async function reloadGrid(entry) {
        if (unread(await refreshUi(entry))) throw new Error('the page could not read the table again');
    }

    /** Whether the page's answer to a refresh says that it could not read the grid. */
    const unread = (answer) => answer?.success === false && !answer.superseded && !answer.reloadRequired;

    /**
     * Retires ONE database's connection: the shell refused an envelope with
     * ERR_NATIVE_FILE_CHANGED because the file at the sidecar's bound path is
     * no longer the file it opened — its device/inode differ (an atomic
     * rename over it, a move, a delete). The sidecar's descriptor still
     * points at the OLD inode, so every further statement — a COMMIT above
     * all — would land where the user can never see it. The VS Code host's
     * answer (nativeWorker.ts retireConnection, databaseModel.ts
     * #observeConnectionInvalidation) is reproduced here: the engine is
     * closed, the undo/redo history is discarded (it describes a file that is
     * gone), the connection generation advances so open modals refuse to
     * complete, and the page is told the reason so it can offer Reload
     * Database. Idempotent — the first refusal wins; in-flight calls fail
     * with the same error.
     *
     * Ordinary external writes never reach here: another process's DML, a
     * WAL checkpoint or a VACUUM keep the inode, and the shell compares
     * device+inode ONLY — deliberately not size or mtime, which change on
     * every ordinary SQLite write.
     */
    async function retireEntry(entry, error) {
        if (entry.invalidatedError) return;
        entry.invalidatedError = error;
        entry.connectionGeneration += 1;
        entry.connectionInfo = { isReadOnly: true };
        // The engine and its history are gone (dropEngineHistory sees the
        // invalidated entry and sends nothing).
        replaceTracker(entry, { dropOld: false });
        entry.nativeTxnOpen = false;
        entry.cellReadSession = null;
        failEntryPendingCalls(entry, error);
        // The sidecar's open transaction targeted the orphaned inode; closing
        // it rolls that back by journal semantics and releases the shell's
        // native hold. The page's own hold (the open-path push) keeps the
        // file reserved for this window until Reload or close.
        await disposeEntryTransport(entry);
        updateTitle();
        await refreshUi(entry);
    }

    /**
     * `error` failed a native call: when it says the sidecar is gone, retire
     * the database (NativeEngineStoppedError) so its history, dirty mark and
     * session flag stop describing a transaction that no longer exists, and a
     * Save reports the loss instead of trying a COMMIT. Returns the error to
     * throw: the retirement's, or `error` itself. callWorker already retires
     * on such a refusal from any call; the console and mutation lanes also
     * call this for the probes and refusals that reach them otherwise. `issuedTo` is the sidecar
     * the failed call went to: a refusal for one the host has since closed or
     * replaced (a reload moving the database to WebAssembly) says nothing
     * about the database's current engine.
     */
    async function retireIfSessionEnded(entry, error, issuedTo) {
        if (entry.engine !== 'native' || entry.nativeDbId === null || entry.nativeDbId !== issuedTo
            || entry.invalidatedError || !endsTheSession(error)) return error;
        const stopped = new NativeEngineStoppedError(error);
        try {
            await retireEntry(entry, stopped);
        } catch (retireError) {
            console.warn('Retiring a database whose engine stopped failed:', retireError);
        }
        return stopped;
    }

    /**
     * Whether a rejected native call may have run. A well-formed in-band
     * refusal is the worker's own, made before it ran anything -- except the
     * sidecar's frame refusal of an answer too large to send, which comes
     * after. A lost answer (answerWasLost) ran unless the shell refused the
     * frame before queueing it (REFUSED_BEFORE_SENDING) or the session ended
     * with it. Every other failure, a transfer's pieces included, has a known
     * outcome.
     */
    function runOutcomeUnknown(error) {
        if (inBandRefusalCodes.has(error)) return inBandRefusalCodes.get(error) === 'ERR_NATIVE_FRAME_TOO_LARGE';
        if (!answerWasLost(error) || endsTheSession(error)) return false;
        const message = String(error?.message ?? '');
        return !REFUSED_BEFORE_SENDING.some(code => message === code || message.startsWith(`${code}:`));
    }

    /**
     * A console run that may have written without the host being told:
     * re-derive the session transaction from the engine once the sidecar
     * answers again (frames run in order, so the probe waits for the run),
     * then record it as a mutating run is recorded -- the history barrier, the
     * unsaved mark, a refresh -- but do not save it under instantCommit, which
     * would commit writes nobody has seen. No answer to the probe retires the
     * database as a stopped engine does. Always throws: the run's failure,
     * named as unknown, or the retirement's.
     */
    async function recordUnknownConsoleRun(entry, error, issuedTo) {
        let keptOpen;
        try {
            keptOpen = await probeTxnOpen(entry, true);
        } catch (probeError) {
            throw await retireUnanswered(entry, probeError, issuedTo);
        }
        entry.nativeTxnOpen = keptOpen;
        // Held (putBack): no transaction is open, and what the run may have left is kept with the rest.
        const unsaved = keptOpen || entry.held !== null;
        await recordUnknownOutcome(entry, 'runConsole', { inFile: !unsaved });
        throw new ConsoleOutcomeUnknownError(error, unsaved);
    }

    /**
     * The probe after a call of unknown outcome failed: the sidecar did not
     * answer it, so nothing about the session can be known. Retire the
     * database as a stopped engine is retired, unless the probe's own failure
     * already did, or the database no longer runs on `issuedTo`. Returns the
     * error to throw.
     */
    async function retireUnanswered(entry, probeError, issuedTo) {
        if (entry.invalidatedError) return entry.invalidatedError;
        const retired = await retireIfSessionEnded(entry, probeError, issuedTo);
        if (retired !== probeError) return retired;
        if (entry.engine !== 'native' || entry.nativeDbId !== issuedTo) return probeError;
        const stopped = new NativeEngineStoppedError(probeError);
        try {
            await retireEntry(entry, stopped);
        } catch (retireError) {
            console.warn('Retiring a database whose engine did not answer failed:', retireError);
        }
        return stopped;
    }

    /**
     * A call of unknown outcome, recorded as a barrier: the history cannot
     * replay across whatever it did, the file is marked unsaved, and the page
     * re-reads the database. `inFile`: it left no transaction open, so the
     * database is the file and nothing is left to save.
     */
    async function recordUnknownOutcome(entry, label, { inFile = false } = {}) {
        entry.tracker.record({
            label,
            description: label,
            modificationType: label,
            undoPolicy: 'barrier'
        });
        if (inFile) await entry.tracker.createCheckpoint();
        updateTitle();
        try {
            await refreshUi(entry);
        } catch (uiError) {
            console.warn(`Refreshing after a ${label} of unknown outcome failed:`, uiError);
        }
    }

    /** The title the shell was last asked to show; null before the first and after one it refused. */
    let requestedTitle = null;

    function updateTitle() {
        const entry = activeEntry();
        const name = entry ? entry.currentName : STARTUP_DB_NAME;
        const dirty = entry?.tracker.hasUncommittedChanges() ? ' — Edited' : '';
        const title = `${name}${dirty} — SQLite Explorer`;
        // Every edit comes through here and nearly all leave the title as it
        // is: setting it again is a call to the shell's main thread for each.
        if (title !== requestedTitle) {
            requestedTitle = title;
            bridge.setTitle(title).catch(error => {
                if (requestedTitle === title) requestedTitle = null;
                console.warn('setTitle failed:', error);
            });
        }
        notifyDatabasesChanged();
    }

    /**
     * Writes `entry` back to ITS OWN file. Requires a path: a path-less
     * database is the Save As lane ({@link saveEntryAs}), and returning a quiet
     * `false` here is what made ⌘S a silent no-op on the boot placeholder.
     * Every internal caller (instant-commit, the barrier methods, the native
     * export's save-first) already guards on `entry.currentPath`; the public
     * `host.saveToDisk` routes the path-less case to Save As instead.
     */
    async function saveToDisk(entry, { wait, loss = entry.loss } = {}) {
        if (!entry.currentPath) {
            throw new Error(
                `"${entry.currentName}" has no file on disk yet — use Save As (host.saveToDisk `
                + 'routes a path-less database there).'
            );
        }
        if (entry.engine === 'native') {
            // Native edits already live in the real file inside the session
            // transaction — Save IS the COMMIT. No byte export, no file
            // rewrite; SQLite's journal makes the commit atomic.
            if (entry.held) {
                // The file may be back: the Save goes on only with everything in it.
                const kept = await tryHeld(entry);
                if (entry.held) throw notSaved(entry, null, 'held');
                if (kept === 'part' || kept === 'lost') throw entry.loss;
            }
            if (entry.failedCommit) {
                // The grid may still show changes that are gone: reload it,
                // and with nothing else to save, this Save saves nothing.
                const unsaved = entry.tracker.hasUncommittedChanges();
                const failure = await failedCommit(entry, entry.failedCommit.cause, entry.failedCommit.lost);
                if (!unsaved) throw failure;
            }
            // Lost since it was asked for, while it waited its turn or for the
            // grid: with nothing left unsaved it would be called saved.
            if (entry.loss !== loss) throw entry.loss;
            await endSessionTxn(entry, 'COMMIT', wait);
            await entry.tracker.createCheckpoint();
            updateTitle();
            endSaveWait(entry);
            // Of a try the page hears in any case: it may have ended the wait since.
            if (entry.saveLine !== null || wait) tellSave(entry, 'saved');
            return true;
        }
        // One write at a time: two images of one database written side by side
        // could leave the older one in the file and call the newer one saved.
        const ahead = entry.fileWrite;
        let written;
        const write = new Promise((resolve) => { written = resolve; });
        entry.fileWrite = write;
        try {
            if (ahead) await ahead;
            // The file is about to change: the image read from it is not it any more.
            dropWorkerImage(entry);
            let image;
            try {
                image = await exportForSave(entry);
            } catch (error) {
                // The worker answered with a refusal, so it still has the changes.
                if (inBandRefusalCodes.has(error)) keptPending.add(error);
                throw error;
            }
            try {
                await bridge.saveDatabase(entry.currentPath, image.bytes);
            } catch (error) {
                // The shell refuses to write over a file whose on-disk generation
                // moved since this window read (or last wrote) it — the in-memory
                // image predates another writer's changes, and writing it back
                // would silently discard them. The image and its history are
                // intact; only the write was refused, and the sentence names
                // both remedies (export a copy, or reload). A file that became
                // read-only since it was opened is refused the same way.
                const named = saveError(error);
                const refused = named instanceof Error ? named : new Error(errorText(named));
                if (entry.worker !== null && !entry.workerFailure) keptPending.add(refused);
                throw refused;
            }
            image.checkpoint();
        } finally {
            written();
            if (entry.fileWrite === write) entry.fileWrite = null;
        }
        updateTitle();
        return true;
    }

    /**
     * The Save on every change (instantCommit), in that change's own turn, once
     * the history holds it. A refused one that left the change pending is not
     * the change's failure: answered as one, the user made the change again and
     * the next Save wrote both. The page is told apart from the change's answer
     * (changeNotSaved), and the caller's updateTitle tells the title and the
     * shell. Any other failure rejects: the change may be lost. An undo or a
     * redo can lead back to what the file holds, which leaves nothing to write
     * but, natively, a transaction to end.
     */
    async function saveOnChange(entry) {
        if (settings.instantCommit !== 'always' || !entry.currentPath) return;
        if (!entry.nativeTxnOpen && !entry.tracker.hasUncommittedChanges()) return;
        try {
            await saveToDisk(entry);
        } catch (error) {
            if (!keptPending.has(error)) throw error;
            if (saveLocked(error)) {
                waitToSave(entry);
                return;
            }
            // The line of changes that are held says it already.
            if (!entry.tracker.hasUncommittedChanges() || entry.held) return;
            entry.saveLine = null;
            notifyWebview('changeNotSaved', [{ dbId: entry.dbId, name: entry.currentName, reason: saveReasons.get(error) ?? errorText(error) }])
                .catch(notifyError => console.warn('changeNotSaved notification failed:', notifyError));
        }
    }

    /**
     * Finishes by itself a Save that another program's lock refused with its
     * changes still pending, native only: the COMMIT is sent again every
     * SAVE_RETRY_MS until it goes through or the wait is ended. It writes what
     * was there when Save was pressed and nothing else, or only ends the
     * transaction an undo left open with nothing unsaved: whatever may change the
     * database ends the wait as it is asked for (takeTurn), a try takes a turn
     * of its own when no other is held, and one that finds the history moved
     * (a change asked for while the refused COMMIT was out) sends nothing. A try
     * does not wait for the lock in SQLite, where every call of this database
     * waited behind it, and leaves the way free while one is out.
     */
    function waitToSave(entry) {
        endSaveWait(entry);
        const { tracker } = entry;
        const revision = tracker.getMutationRevision();
        const wait = { timer: null, ended: new Error('The waiting Save ended.') };
        entry.saveWait = wait;
        tellSave(entry, 'waiting');
        const later = () => { wait.timer = setTimeout(() => { void tryAgain(); }, SAVE_RETRY_MS); };
        const tryAgain = async () => {
            // A cell read session's own transaction refuses a COMMIT.
            if (entry.turns.size > 0 || entry.comingChanges.size > 0 || entry.saveHolds > 0 || snapshotActive(entry)
                || [...pendingCalls.values()].some(call => call.dbId === entry.dbId)) {
                later();
                return;
            }
            if (entry.tracker !== tracker || tracker.getMutationRevision() !== revision) {
                endSaveWait(entry);
                tellSave(entry, entry.tracker.hasUncommittedChanges() ? 'changed' : 'ended');
                return;
            }
            try {
                await inTurn(entry, 'save', 'Save', () => saveToDisk(entry, { wait }));
            } catch (error) {
                if (error === wait.ended) return;
                if (saveLocked(error)) {
                    if (entry.saveWait === wait) later();
                    return;
                }
                // Recovery already told the page why this wait ended. No COMMIT ran.
                if (entry.saveWait !== wait && inBandRefusalCodes.get(error.cause) === NATIVE_SESSION_LOST_BEFORE_CALL) return;
                endSaveWait(entry);
                if (databases.get(entry.dbId) === entry) {
                    // The line names the database itself.
                    tellSave(entry, 'failed', errorText(error).replace(`${entry.currentName} was not saved: `, ''));
                }
            }
        };
        later();
    }

    /** Ends `entry`'s waiting Save without saving; answers whether there was one. A try that is out ends as it does. */
    function endSaveWait(entry) {
        if (entry.saveWait === null) return false;
        clearTimeout(entry.saveWait.timer);
        entry.saveWait = null;
        return true;
    }

    /** Tells the page where a Save that had to wait stands (saveProgress in desktop-host.d.ts). */
    function tellSave(entry, state, reason) {
        entry.saveLine = state === 'waiting' || state === 'changed' ? state : null;
        notifyWebview('saveProgress', [{ dbId: entry.dbId, name: entry.currentName, state, ...(reason === undefined ? {} : { reason }) }])
            .catch(notifyError => console.warn('saveProgress notification failed:', notifyError));
    }

    /**
     * The WebAssembly image a Save writes, and `checkpoint` to call once it is
     * in the file: it marks as saved the history as it stood when the image was
     * taken. A change made while the file is being written, or while the user
     * picks one, is not in that image and stays unsaved. The engine answers in
     * order, so every change in the image is recorded by the time it arrives.
     */
    async function exportForSave(entry) {
        const bytes = await callWorker(entry, 'exportDatabase', [entry.currentName]);
        const tracker = entry.tracker;
        const position = tracker.getCurrentPosition();
        return {
            bytes,
            // A Refresh meanwhile replaced the database and its history.
            checkpoint: () => { if (entry.tracker === tracker) tracker.createCheckpointAt(position); }
        };
    }

    /**
     * Save As: writes a path-less database to a dialog-picked file and makes
     * that file the database's home, so every later ⌘S is an ordinary in-place
     * save.
     *
     * Why a dedicated bridge call and not `saveFileAs`: the shell only lets the
     * webview write paths on the session allowlist, and `saveFileAs` (the
     * EXPORT route) deliberately does not add its destination to it — an
     * exported CSV must not become silently overwritable for the rest of the
     * session. `saveDatabaseAs` is the same dialog plus that grant, which is
     * exactly what "this file is now my database" means and exactly the grant
     * `pickDatabase` already makes. Without it the adopted path would be
     * refused by the very next save.
     *
     * Only WASM databases can reach this: a native entry exists only for a path
     * the shell already bound a sidecar to.
     */
    async function saveEntryAs(entry) {
        if (entry.engine === 'native') {
            throw new Error(
                `"${entry.currentName}" is served by the native engine, which is always bound to a `
                + 'file — Save As is only for databases that have none.'
            );
        }
        if (typeof bridge.saveDatabaseAs !== 'function') {
            // Fail loudly rather than fall back to `saveFileAs`: that would
            // write the bytes and then leave the database unable to save to the
            // file the user just chose, which is the silent-ish half-success
            // this whole lane exists to remove.
            throw new Error(
                'This app build cannot Save As: the shell bridge has no saveDatabaseAs. '
                + 'Update SQLite Explorer, or use File > Export Database to write a copy.'
            );
        }
        dropWorkerImage(entry);
        const { bytes, checkpoint } = await exportForSave(entry);
        let target;
        try {
            target = await bridge.saveDatabaseAs(entry.currentName, bytes);
        } catch (error) {
            throw saveError(error);
        }
        if (target === null || target === undefined) return { success: false, reason: 'cancelled' };
        // The picked file now holds this image, not whatever was kept for it.
        dropKeptImage(target);

        const name = basename(target);
        // One file, one entry — the same invariant the open lanes' dedupe
        // keeps. Adopting a path another database already owns would give one
        // file two writable engines with independent session transactions,
        // which is precisely the lost-update hazard `findEntryByPath` exists to
        // prevent. The bytes ARE on disk (the user picked that file in a save
        // dialog and confirmed the overwrite); what is refused is the LINK.
        const conflict = findEntryByPath(target);
        if (conflict && conflict !== entry) {
            throw new Error(
                `Wrote ${name}, but that file is already open in another tab, so `
                + `"${entry.currentName}" was not linked to it — one file must not have two `
                + `writable engines. Close the other tab, then reopen ${name}.`
            );
        }
        entry.currentPath = target;
        entry.currentName = name;
        // It has a file now, so it is a document like any other. Left set, the
        // next open would see a clean `isScratch` entry and `commitEntry` would
        // delete the database the user just saved.
        entry.isScratch = false;
        checkpoint();
        updateTitle();
        return { success: true, savedAs: name };
    }

    // ---- registry lifecycle -------------------------------------------------

    function listDatabases() {
        return [...databases.values()].map(entry => ({
            dbId: entry.dbId,
            name: entry.currentName,
            path: entry.currentPath,
            engine: entry.engine,
            isDirty: entry.tracker.hasUncommittedChanges(),
            isActive: entry.dbId === activeId
        }));
    }

    /**
     * Is this file already open? Both spellings are compared: the path the
     * caller handed us and the canonical path the shell bound its sidecar to,
     * also once the database moved to WebAssembly — one file reached through
     * two spellings must still resolve to one entry.
     */
    function findEntryByPath(path) {
        if (path === null || path === undefined) return null;
        const key = databasePathKey(path);
        for (const entry of databases.values()) {
            if (databasePathKey(entry.currentPath) === key
                || databasePathKey(entry.canonicalPath) === key) return entry;
        }
        return null;
    }

    /**
     * Shuts an entry's engine down for good. `nativeClose` is deliberately NOT
     * idempotent shell-side (a close that silently did nothing would hide a
     * double-close bug), so the id is taken out of the entry FIRST: exactly one
     * close per sidecar, whatever calls this.
     */
    async function disposeEntryTransport(entry) {
        endSaveWait(entry);
        entry.saveLine = null;
        // The sidecar takes what it kept with it.
        releaseHeld(entry);
        if (entry.engine === 'native') {
            const nativeDbId = entry.nativeDbId;
            entry.nativeDbId = null;
            entry.nativeBoundPath = null;
            entry.nativeTxnOpen = false;
            if (nativeDbId === null) return;
            try {
                // Shutting the sidecar down rolls its open session transaction
                // back by SQLite journal semantics — unsaved edits are
                // discarded, which is why closeDatabase's caller prompts first.
                await bridge.nativeClose(nativeDbId);
            } catch (error) {
                // The sidecar may already be gone (crash fanout); the shell also
                // force-kills survivors on app exit. Not fatal, not silent.
                console.warn(`nativeClose(${nativeDbId}) failed:`, error);
            }
            return;
        }
        const worker = entry.worker;
        entry.worker = null;
        // The image goes with the worker (keepImageOnClose took it first, if it could).
        releaseImage(entry);
        if (!worker) return;
        try {
            worker.terminate();
        } catch (error) {
            console.warn('Worker terminate failed:', error);
        }
        releasePendingWord(entry.sharedWords);
    }

    /** Removes an entry from the registry and tears its engine down. */
    async function removeEntry(entry) {
        databases.delete(entry.dbId);
        // Anything still in flight against a closed database can never settle:
        // fail it here, and ONLY it.
        failEntryPendingCalls(entry, new Error(`Database "${entry.currentName}" was closed`));
        await disposeEntryTransport(entry);
    }

    /**
     * Swap-on-switch. `state` (state.js) keeps its module identity and stays
     * the single object the 21 UI importers render from: the outgoing
     * database's per-database fields are snapshotted OUT of it and the
     * incoming database's are restored back IN, then the page re-renders.
     *
     * The refreshUi at the end is load-bearing beyond repainting: its
     * refreshContent invalidates the module-scoped row-count cache
     * (count-cache.js), which is keyed by table name and would otherwise serve
     * one database's counts for another's identically named table.
     */
    async function activateEntry(entry, { snapshotOutgoing }) {
        const outgoing = activeEntry();
        if (outgoing && outgoing.dbId === entry.dbId) {
            // Already active (a dedupe hit): no swap, but still a re-render
            // request — bring the live session's schema and grid up to date.
            updateTitle();
            await refreshUi(entry);
            return;
        }
        if (snapshotOutgoing && outgoing) {
            // Sent now, while `outgoing` is active: no cell editor survives the swap.
            notifyWebview('leavingDatabase', []).catch(error => console.warn('leavingDatabase notification failed:', error));
            outgoing.uiState = snapshotPerDbState();
            // Only where its page was read after the last change.
            outgoing.parkedRows = outgoing.uiState.keysetAnchors?.rowOrder === currentRowOrder() ? rowsMark(outgoing) : null;
        }
        activeId = entry.dbId;
        restorePerDbState(entry.uiState);
        updateTitle();
        // The swap cannot reach DOM. Static controls that mirror per-database
        // state (#tableNameLabel, the two filter inputs), open modals and the
        // rendered grid have to be re-synced by the page before the reload
        // below repaints.
        //
        // Never allowed to abort the switch: `activeId` and `state` have
        // already moved, so a throwing page handler would leave the host on the
        // incoming database with the outgoing one's grid never reloaded — a
        // half-applied switch, strictly worse than a stale control. The reload
        // runs regardless and the failure is reported, not swallowed.
        try {
            await notifyWebview('databaseSwitched', [entry.dbId]);
        } catch (error) {
            console.warn('databaseSwitched notification failed:', error);
        }
        // The refresh drops the counts, and with them the word that the page on
        // screen starts where it did. Kept where nothing changed, since a page
        // deep in a table is read many times faster from its own first row.
        const [parked, now] = [entry.parkedRows, rowsMark(entry)];
        entry.parkedRows = null;
        const gone = entry.failedCommit;
        const answer = await refreshUi(entry, undefined, parked !== null && now !== null
            && parked.tracker === now.tracker && parked.revision === now.revision && parked.connection === now.connection);
        if (entry.failedCommit === gone && !unread(answer)) entry.failedCommit = null;
    }

    /** Boots the empty in-memory database the app starts (and ends) with. */
    async function bootScratchEntry() {
        const entry = createEntry({ engine: 'wasm', currentName: STARTUP_DB_NAME, isScratch: true });
        bootWorkerFor(entry);
        databases.set(entry.dbId, entry);
        try {
            await initializeWorkerDatabase(entry, entry.currentName, {});
        } catch (error) {
            await removeEntry(entry);
            throw error;
        }
        return entry;
    }

    /**
     * Another window saved a setting (bridge.onSettingsChanged): this one goes by
     * it from here on, auto-commit above all, which would otherwise go on
     * writing into the file after the user turned it off. What was read is
     * taken only if this window sent no save of its own meanwhile and had none
     * unanswered, since it may not hold that one yet. Never saves. The console's
     * history stays each window's own until the next launch.
     */
    async function readSettingsAgain() {
        let stored;
        let sent;
        do {
            sent = settingsSaves;
            await settingsSaved;
            stored = await bridge.loadSettings();
        } while (sent !== settingsSaves);
        const before = settings;
        settings = { ...DEFAULT_SETTINGS, ...stored };
        if (settings.doubleClickBehavior !== before.doubleClickBehavior) {
            await notifyWebview('updateCellEditBehavior', [settings.doubleClickBehavior]);
        }
        if (settings.theme !== before.theme) await notifyWebview('updateTheme', [settings.theme]);
    }

    /**
     * Whether the shell holds a file for this window's page
     * (bridge.opensWaiting): a launch from the file manager. Any other answer,
     * a failure or a shell without the question included, is no, and the
     * window starts with the placeholder.
     */
    async function opensWaiting() {
        if (typeof bridge.opensWaiting !== 'function') return false;
        try {
            return await bridge.opensWaiting() === true;
        } catch (error) {
            console.warn('Whether files wait to be opened is not known:', error);
            return false;
        }
    }

    /**
     * The placeholder for a window whose start left it out (start) and whose
     * files did not open. Nothing where a database was ever active, and nothing
     * while an open is under way: that one calls this itself if it fails.
     */
    async function ensureDatabase() {
        if (activeId !== null || databases.size + openingEntries > 0) return;
        const entry = await bootScratchEntry();
        if (activeId === null) {
            await activateEntry(entry, { snapshotOutgoing: false });
        } else if (activeId !== entry.dbId) {
            // A file opened while the placeholder started, which replaces it.
            await removeEntry(entry);
            notifyDatabasesChanged();
        }
    }

    async function closeDatabaseById(dbId) {
        const entry = databases.get(dbId);
        if (!entry) throw new Error(`closeDatabase: unknown database id ${String(dbId)}`);
        endSaveWait(entry);
        await keepImageOnClose(entry);
        await removeEntry(entry);
        // Asked once the close is done, not before: both steps above wait (the
        // worker handing back its image, a sidecar closing), and a database the
        // user made active meanwhile stays active. Only when the closed one is
        // still the active one does another take its place.
        if (activeId !== entry.dbId) {
            updateTitle();
            return true;
        }
        // Its uiState died with it — there is nothing left to snapshot out.
        activeId = null;
        const next = databases.values().next().value ?? await bootScratchEntry();
        await activateEntry(next, { snapshotOutgoing: false });
        return true;
    }

    /**
     * Re-initialize an entry's engine IN PLACE. Refresh is the only operation
     * that does this — every other lane builds a fresh entry and commits it only
     * on success.
     *
     * A failure here is the dangerous shape: `initializeDatabase` tears the
     * previous image/session down BEFORE it can refuse, so the engine no longer
     * holds the document the entry's path, name and tracker still describe. A
     * later Save would then COMMIT an empty native session (reporting "saved"
     * having written nothing) or export whatever the worker now holds over the
     * real file. So a failed re-init CLOSES that database, and the user opens
     * the file again.
     */
    async function reinitializeOrClose(entry, config) {
        try {
            await initializeWorkerDatabase(entry, entry.currentName, config);
        } catch (error) {
            if (fileUnreachable(error) && !entry.held && !entry.tracker.hasUncommittedChanges()) entry.retryOpen = 'initialize';
            // The file was replaced, or another program has it locked: refreshFile opens it again.
            // Or nothing was sent, and the engine still holds what it held.
            if (error instanceof DatabaseFileChangedError || lockedByAnotherProgram(error) || fileUnreachable(error)) throw error;
            const name = entry.currentName;
            try {
                await closeDatabaseById(entry.dbId);
            } catch (closeError) {
                console.warn(`Closing "${name}" after a failed refresh failed:`, closeError);
            }
            const failed = new Error(
                `Refreshing "${name}" failed and its session could not be recovered, so it was closed (${error?.message ?? error})`
            );
            failed.cause = error;
            throw failed;
        }
    }

    /** Adds a fully-initialized entry to the registry and makes it active. */
    async function commitEntry(entry, takenFrom = null) {
        const previous = activeEntry();
        databases.set(entry.dbId, entry);
        await activateEntry(entry, { snapshotOutgoing: true });
        // The boot placeholder is not a document anybody asked for: replace it
        // rather than leaving an empty "untitled.db" behind every open. One the
        // user actually edited is KEPT — it has no path, so it cannot be saved
        // and dropping it would silently destroy work.
        if (previous && previous.isScratch && !hasUnsavedWork(previous)) {
            await removeEntry(previous);
            notifyDatabasesChanged();
        }
        // The placeholder whose worker this open took (adoptPlaceholderWorker)
        // has no engine left: removed even when another database became active
        // while the open ran, never left as a tab whose every call is refused.
        if (takenFrom && takenFrom !== previous && databases.get(takenFrom.dbId) === takenFrom && takenFrom.worker === null) {
            await removeEntry(takenFrom);
            notifyDatabasesChanged();
        }
    }


    // ---- engine choice for FTS3/FTS4 files ------------------------------------

    const messageOf = (error) => (error instanceof Error ? error.message : String(error));

    /**
     * Forces SQLite to read the schema: it does at the first statement that
     * needs it, not at the open. Sent through the read workspace
     * (executeReadQuery), not runQuery: the WebAssembly engine a read-only
     * native session moves to is opened read-only, and refuses runQuery.
     */
    const SCHEMA_PROBE_SQL = 'SELECT count(*) FROM main.sqlite_schema';

    /**
     * The tables of a native session whose module only the WebAssembly engine
     * has (the native build leaves FTS3 and FTS4 out on purpose; see
     * src/core/virtual-table-modules.ts), as one line for the console, when the
     * file should move to that engine: `tables`, null to stay native. A file in
     * WAL mode stays: the WebAssembly engine reads the main file only.
     * `unknown` says that this null is no answer ('locked' by another program,
     * or 'failed'): an open stays native then, and a copy on the WebAssembly
     * engine stays there (moveCopyToNative).
     */
    async function wasmOnlyTables(nativeEntry, name) {
        // The engine read the check's first query with the open (worker.js
        // countModuleCandidates): no table that might use one of these
        // modules, nothing to check. Any other answer, or none, runs the check.
        const native = { tables: null, unknown: null };
        if (nativeEntry.moduleCandidates === 0) return native;
        const failed = (error) => ({ tables: null, unknown: messageOf(error) === DATABASE_LOCKED ? 'locked' : 'failed' });
        // Reads through the read workspace, as the extension's check reads
        // through its read call: the worker's runQuery refuses every statement
        // on a read-only session, which kept a read-only FTS3/FTS4 file on the
        // engine that cannot read those tables. The workspace runs
        // one SELECT, so a compile check is the table's SELECT with LIMIT 0 (it
        // fails on a missing module as EXPLAIN does), and the journal mode is
        // read through its table-valued pragma.
        const readRows = async (sql) => (await callWorker(nativeEntry, 'executeReadQuery', [sql, '[]']))?.rows ?? [];
        let check;
        try {
            check = await findTablesWithMissingModules({
                queryRows: (sql) => readRows(sql),
                // One at a time: EXPLAIN compiles a statement without running it,
                // and each table's answer is its own.
                compileStatements: async (statements) => {
                    const errors = [];
                    for (const statement of statements) {
                        try {
                            await readRows(`${statement.replace(/^EXPLAIN\s+/i, '')} LIMIT 0`);
                            errors.push(undefined);
                        } catch (error) {
                            errors.push(messageOf(error));
                        }
                    }
                    return errors;
                }
            }, WASM_ONLY_VIRTUAL_TABLE_MODULES);
        } catch (error) {
            console.warn(`"${name}": the virtual-table module check failed; staying on the native engine:`, error);
            return failed(error);
        }
        if (!check.checked) {
            console.warn(`"${name}": virtual-table modules not checked (${check.reason}); staying on the native engine.`);
            return { tables: null, unknown: check.locked ? 'locked' : 'failed' };
        }
        if (check.tables.length === 0) return native;
        const tables = check.tables.map(({ table, module }) => `${table} (${module})`).join(', ');
        let journalMode;
        try {
            // SQLite's pragma schema: by its bare name, a file's own table of
            // that name would answer for it.
            journalMode = (await readRows('SELECT journal_mode FROM pragma.pragma_journal_mode'))?.[0]?.[0];
        } catch (error) {
            console.warn(`"${name}" stays on the native engine (its journal mode could not be read: ${messageOf(error)}); these tables cannot be read there: ${tables}`);
            return failed(error);
        }
        if (String(journalMode).toLowerCase() === 'wal') {
            console.warn(`"${name}" stays on the native engine (it is in WAL mode, which the WebAssembly engine cannot read); these tables cannot be read there: ${tables}`);
            return native;
        }
        return { tables, unknown: null };
    }

    function wasmSwitchBound() {
        const limit = maxFileSizeBytes();
        return limit > 0 ? Math.min(limit, WASM_SWITCH_MAX_BYTES) : WASM_SWITCH_MAX_BYTES;
    }

    /**
     * Opens on the WebAssembly engine a file whose native session has tables
     * native cannot read (wasmOnlyTables), as the extension does since 1.9.0.
     * Native stays open until the WebAssembly engine has the file and its
     * schema loaded — the shell admits this window's read while its native
     * hold stands, so the file is never unheld — and every failure keeps it.
     * Its worker is taken as the WebAssembly branch of an open takes one: the
     * clean boot placeholder's or the spare, once the bytes are there, else one
     * of its own started before the read. Resolves `{ entry, placeholder }`:
     * the WebAssembly entry that replaces `nativeEntry` (whose transport is
     * then closed) and the placeholder whose worker it took, which
     * commitEntry removes; or, to keep native, null, or `{ entry: null,
     * placeholder }` when the WebAssembly open failed in the placeholder's
     * worker (the native commit then removes the placeholder).
     */
    async function wasmEntryForMissingModules(nativeEntry, path, name, kept = null) {
        const { tables } = await wasmOnlyTables(nativeEntry, name);
        if (tables === null) return null;
        const stay = (why) => {
            console.warn(`"${name}" stays on the native engine (${why}); these tables cannot be read there: ${tables}`);
            return null;
        };
        const entry = createEntry({ engine: 'wasm', canonicalPath: nativeEntry.canonicalPath, currentPath: path, currentName: name });
        if (idlePlaceholder() === null && (spareWorker === null || spareWorker.failed)) bootWorkerFor(entry);
        let bytes;
        try {
            // What a clean close of this file kept, as an open that reaches the
            // WebAssembly engine directly would take it (openEngineFor).
            bytes = kept !== null && await keptImageStillCurrent(path, wasmSwitchBound()) ? kept : await readFile(path, wasmSwitchBound());
        } catch (error) {
            await disposeEntryTransport(entry);
            return stay(isShellError(error, 'ERR_FILE_TOO_LARGE')
                ? 'it is larger than the WebAssembly engine is given to hold'
                : `it could not be read: ${messageOf(error)}`);
        }
        // Its worker, as the WebAssembly branch of an open takes one
        // (openEngineFor): the clean boot placeholder's or the spare, both with
        // sql.js loaded and their answer about shared memory, taken once the
        // bytes are there; else one of its own, started before the read.
        let placeholder = null;
        if (entry.worker === null) {
            placeholder = idlePlaceholder();
            if (placeholder) adoptPlaceholderWorker(entry, placeholder);
            else if (!takeSpareWorker(entry)) bootWorkerFor(entry);
        }
        try {
            if (entry.workerFailure) throw entry.workerFailure;
            await initializeWorkerDatabase(entry, name, {
                content: bytes,
                ...(nativeEntry.connectionInfo?.isReadOnly
                    ? { readOnlyMode: true, readOnlyReason: nativeEntry.connectionInfo.readOnlyReason } : {})
            });
            await callWorker(entry, 'executeReadQuery', [SCHEMA_PROBE_SQL, '[]']);
        } catch (error) {
            await disposeEntryTransport(entry);
            stay(`the WebAssembly engine could not open it: ${messageOf(error)}`);
            // Native keeps the file and is committed, which replaces the
            // placeholder as any open does (commitEntry removes the one whose
            // worker was taken, active or not): a worker given back to it
            // would end at that commit, so none is.
            return placeholder ? { entry: null, placeholder } : null;
        }
        // Only now: native keeps the file until the WebAssembly engine has it.
        await disposeEntryTransport(nativeEntry);
        entry.leftNativeForTables = true;
        console.info(`"${name}" opened with the WebAssembly engine, which can read these tables: ${tables}`);
        return { entry, placeholder };
    }

    // ---- engine selection ---------------------------------------------------

    /**
     * Tries to serve `path` with the native engine, as a NEW entry. Resolves to
     * the entry on success, or null on any failure — in which case the caller
     * proceeds down the WASM lane with no half-open sidecar left behind.
     */
    async function tryOpenNative(path, name) {
        const opened = await bindNativeSidecar(path);
        if (!opened) return { entry: null, locked: false };
        const entry = createEntry({
            engine: 'native',
            nativeDbId: opened.dbId,
            nativeBoundPath: opened.boundPath,
            currentPath: path,
            currentName: name
        });
        try {
            await initializeWorkerDatabase(entry, name, { path: opened.boundPath, readOnlyMode: false });
            return { entry, locked: false };
        } catch (error) {
            console.warn(`Native initializeDatabase failed for ${path}; falling back to the WASM engine:`, error);
            // Never leave a half-open sidecar behind the fallback.
            await disposeEntryTransport(entry);
            return { entry: null, locked: lockedByAnotherProgram(error) };
        }
    }

    /**
     * The bridge half of a native open: the shell binds a NEW sidecar to
     * `path` and hands back its routing token plus the canonical path it is
     * bound to. Resolves null on every failure the WASM lane can still serve
     * (allowlist refusal, symlinked final component, spawn/handshake failure,
     * the shell's open cap, version skew) — and THROWS on the one it cannot:
     * size and ownership refusals bind both engines, so falling back cannot
     * make the file admissible (the VS
     * Code host refuses before choosing an engine for the same reason).
     */
    let nativeAvailableSeen = false;
    async function bindNativeSidecar(path) {
        // The shell's artifacts do not come and go while it runs: once it has
        // said the native engine is there, an open does not ask again (one
        // round trip less). A "no" is asked again. Should the engine be gone
        // after all, nativeOpen fails and the open falls back as it would.
        if (!nativeAvailableSeen) {
            let available = false;
            try {
                available = await bridge.nativeAvailable() === true;
            } catch (error) {
                console.warn('nativeAvailable failed; using the WASM engine:', error);
                return null;
            }
            if (!available) return null;
            nativeAvailableSeen = true;
        }

        let opened;
        try {
            // The host always requests a writable session, matching the WASM
            // desktop (which never opens read-only; read-only-ness is reported
            // by the engine, not requested by the user).
            opened = await bridge.nativeOpen(path, false, maxFileSizeBytes());
        } catch (error) {
            if (isShellError(error, 'ERR_FILE_TOO_LARGE')) throw shellRefusal(error);
            // Ownership applies to both engines. Falling back here can create a
            // second editable snapshot in this same window under another spelling.
            if (isShellError(error, 'ERR_NATIVE_DB_ALREADY_OPEN')) throw shellRefusal(error);
            // Allowlist refusal, symlinked final component, spawn/handshake
            // failure, the shell's open cap — all fall back to bytes. Nothing
            // was registered, so there is nothing to clean up.
            console.warn(`Native open failed for ${path}; falling back to the WASM engine:`, error);
            return null;
        }

        if (typeof opened?.dbId !== 'string' || typeof opened?.boundPath !== 'string') {
            // Version skew: a shell older than this viewer answers nativeOpen
            // with a bare canonical path and has no per-database ids at all.
            // Without an id nothing can be routed, so refuse the native lane —
            // and best-effort close whatever it just spawned (an older shell's
            // zero-arg nativeClose shuts its single sidecar; this shell answers
            // ERR_NATIVE_UNKNOWN_DB, which the catch below swallows).
            console.warn('nativeOpen did not return {dbId, boundPath}; the shell bridge predates '
                + 'multi-database routing — using the WASM engine.');
            try {
                await bridge.nativeClose(opened?.dbId);
            } catch (error) {
                console.warn('nativeClose after a version-skewed nativeOpen failed:', error);
            }
            return null;
        }
        return opened;
    }

    /**
     * The WASM lane's read, bounded by the same maxFileSize the native lane
     * is: the shell refuses a larger file BEFORE reading it (fstat on the
     * descriptor, no allocation), so the cap is not "read it all, then
     * refuse" for either engine.
     */
    async function readDatabaseBytes(path) {
        try {
            return await readFile(path, maxFileSizeBytes());
        } catch (error) {
            throw shellRefusal(error);
        }
    }

    /**
     * Reload of a RETIRED database (see retireEntry): the engine is gone, so
     * this is a fresh open — the same native-then-WASM selection every open
     * takes, through the same shell gates (the allowlist the original pick or
     * OS delivery made, the one-editable-copy registry) — bound to the SAME
     * entry so its tab, dbId and parked UI state survive. A fresh open is a
     * fresh history and no session transaction (initializeWorkerDatabase
     * resets both). A failed reopen keeps the entry retired with the NEW
     * reason, exactly as the VS Code host's #retryInitialConnection does:
     * nothing live was lost, and the user can retry once the cause is fixed.
     */
    async function reopenRetiredEntry(entry) {
        const retired = entry.invalidatedError;
        if (!entry.currentPath) throw retired;
        // A retirement started from a failed call may still be closing the
        // old sidecar; the reopen binds a new one only after it.
        await entry.retirement;
        // callWorker refuses a retired entry, and the reopen IS its recovery.
        entry.invalidatedError = null;
        try {
            await reopenEngineInPlace(entry);
        } catch (error) {
            entry.invalidatedError = error instanceof Error ? error : new Error(String(error));
            throw error;
        }
        updateTitle();
    }

    /**
     * After each wait of a reload: a database closed meanwhile takes no engine.
     * Its close found none to end, so what the reload just bound or started ends
     * here; left, it would hold the file with no tab to close.
     */
    async function endReloadIfClosed(entry) {
        if (databases.get(entry.dbId) === entry) return;
        await disposeEntryTransport(entry);
        throw closedEntryError(entry, 'Refresh From Disk');
    }

    /**
     * The reload of a retired database takes the same engine choice as an
     * open (wasmEntryForMissingModules), on the entry it reuses. That entry
     * cannot hold both transports, so native is closed first (the entry's
     * own open-path report keeps the file held for this window) and opened
     * again when the WebAssembly engine cannot take the file.
     */
    async function reopenOnWasmForMissingModules(entry, path, name) {
        const { tables } = await wasmOnlyTables(entry, name);
        if (tables === null) return;
        const { isReadOnly: readOnly, readOnlyReason } = entry.connectionInfo ?? {};
        await disposeEntryTransport(entry);
        try {
            const bytes = await readFile(path, wasmSwitchBound());
            await endReloadIfClosed(entry);
            entry.engine = 'wasm';
            bootWorkerFor(entry);
            await initializeWorkerDatabase(entry, name, { content: bytes, ...(readOnly === true ? { readOnlyMode: true, readOnlyReason } : {}) });
            await callWorker(entry, 'executeReadQuery', [SCHEMA_PROBE_SQL, '[]']);
            entry.leftNativeForTables = true;
            console.info(`"${name}" opened with the WebAssembly engine, which can read these tables: ${tables}`);
        } catch (error) {
            if (entry.engine === 'wasm') await disposeEntryTransport(entry);
            await endReloadIfClosed(entry);
            console.warn(`"${name}" stays on the native engine (the WebAssembly engine could not take it: ${messageOf(error)}); these tables cannot be read there: ${tables}`);
            const again = await bindNativeSidecar(path);
            if (!again) throw shellRefusal(error);
            entry.engine = 'native';
            entry.worker = null;
            entry.nativeDbId = again.dbId;
            entry.nativeBoundPath = entry.canonicalPath = again.boundPath;
            await endReloadIfClosed(entry);
            try {
                await initializeWorkerDatabase(entry, name, { path: again.boundPath, readOnlyMode: false });
            } catch (initError) {
                // As the first native init's failure path does: a sidecar left
                // bound keeps its hold, and the next Reload could not bind again.
                await disposeEntryTransport(entry);
                throw initError;
            }
        }
    }

    async function reopenEngineInPlace(entry) {
        const { currentPath: path, currentName: name } = entry;
        let locked = false;
        if (hasNativeBridge()) {
            const opened = await bindNativeSidecar(path);
            if (opened) {
                entry.engine = 'native';
                entry.worker = null;
                entry.nativeDbId = opened.dbId;
                entry.nativeBoundPath = entry.canonicalPath = opened.boundPath;
                await endReloadIfClosed(entry);
                let initialized = false;
                try {
                    await initializeWorkerDatabase(entry, name, { path: opened.boundPath, readOnlyMode: false });
                    initialized = true;
                } catch (error) {
                    locked = lockedByAnotherProgram(error);
                    await disposeEntryTransport(entry);
                    await endReloadIfClosed(entry);
                    console.warn(`Native initializeDatabase failed for ${path}; falling back to the WASM engine:`, error);
                }
                if (initialized) {
                    await reopenOnWasmForMissingModules(entry, path, name);
                    return;
                }
            }
        }
        const [bytes, access] = await Promise.all([readDatabaseBytes(path), writeAccess(path)]);
        await endReloadIfClosed(entry);
        entry.engine = 'wasm';
        entry.nativeDbId = null;
        entry.nativeBoundPath = entry.canonicalPath = null;
        bootWorkerFor(entry);
        try {
            await initializeWorkerDatabase(entry, name, { content: bytes, ...access, locked });
        } catch (error) {
            await disposeEntryTransport(entry);
            throw error;
        }
    }

    /**
     * Refresh From Disk of a copy that is one because another program had the
     * file locked (copyOfLocked): asks the native engine again, as the open
     * did, and moves the tab to it when it takes the file. The session opens on
     * an entry of its own, so until it is there the copy, its edits and its
     * worker are as they were. Resolves whether the tab `moved`; if not,
     * whether the file is still `locked`, or again, and the `tables` only the
     * WebAssembly engine can read (wasmOnlyTables), for the read that follows.
     * Where that is not known the copy stays, and the next refresh asks again.
     */
    async function moveCopyToNative(entry) {
        const { currentPath: path, currentName: name } = entry;
        const { entry: native, locked } = await tryOpenNative(path, name);
        const { tables, unknown } = native ? await wasmOnlyTables(native, name) : { tables: null, unknown: null };
        const closed = databases.get(entry.dbId) !== entry;
        if (!native || tables !== null || unknown !== null || closed || native.invalidatedError) {
            if (native) await disposeEntryTransport(native);
            if (closed) throw closedEntryError(entry, 'Refresh From Disk');
            return { moved: false, locked: locked || unknown === 'locked', tables };
        }
        // Nothing waits between the old engine's end and the new one's fields:
        // a call or a close in between would find neither. What the page asked
        // of the copy meanwhile is over with it.
        failEntryPendingCalls(entry, new Error(`The database "${name}" was reloaded meanwhile`));
        const ended = disposeEntryTransport(entry);
        for (const field of ENGINE_SESSION_FIELDS) entry[field] = native[field];
        entry.connectionGeneration += 1;
        replaceTracker(entry, { dropOld: false });
        await ended;
        return { moved: true };
    }

    /**
     * Engine-selecting open shared by the dialog and shell-path entries. Native
     * first when the bridge offers it; otherwise (or on any native failure) the
     * WASM bytes path, including the worker-reported read-only notice (WAL et
     * al.) and the dialog's maxFileSize cap, which only ever applied to byte
     * inhaling.
     *
     * ADDS a database — it never replaces one. Two consequences:
     * - Dedupe: a file that is already open switches to its entry instead of
     *   opening a second one. The shell does not de-duplicate, so without this
     *   one file would get two writable sidecars with independent session
     *   transactions (SQLITE_BUSY, and a save through either one silently
     *   racing the other).
     * - A failed open can no longer damage the database that was open before
     *   it: everything happens on a NEW entry with its own engine, and a
     *   failure disposes that entry and rethrows. There is no shared worker to
     *   leave holding a stale image, which is what the old single-document host
     *   needed its invalidate-the-document recovery for.
     */
    async function openFromPath(path, name) {
        // The dedupe below cannot see an open that has not finished yet, and
        // shell-delivered opens genuinely arrive back to back (an impatient
        // double-click on a Finder file, Open Recent twice). Two concurrent
        // opens of one path would both miss and spawn two writable sidecars on
        // it — so a second request for a path already being opened joins the
        // first instead of racing it. Windows extended prefixes share a key;
        // for other aliases, two
        // DIFFERENT spellings racing still fall through to the post-open
        // boundPath dedupe, one open later.
        const key = databasePathKey(path);
        const inFlight = openRequests.get(key);
        if (inFlight) return inFlight;
        const request = openPathOnce(path, name)
            .catch(async (error) => {
                await ensureDatabase().catch(failure => console.error('The empty database did not start:', failure));
                throw error;
            })
            .finally(() => { openRequests.delete(key); });
        openRequests.set(key, request);
        return request;
    }

    /**
     * Refuses an open that would exceed {@link MAX_OPEN_DATABASES}. Called
     * AFTER the dedupe on every lane that creates an entry: re-opening a file
     * that is already open only switches to it, so the cap can never wall the
     * user off from a database they already have.
     *
     * Counts the opens that have PASSED this check but have not registered
     * their entry yet, not just `databases.size`. Without that the cap is a
     * check-then-act across the whole async engine boot: a Finder
     * multi-selection, an OS file drop and a dialog open all land through
     * different callers, and any two of them in flight together read a
     * registry that is still short. The shell's `MAX_NATIVE_SIDECARS` is the
     * same number enforced SYNCHRONOUSLY in Rust, so an overshoot here does
     * not fail loudly — it silently downgrades the surplus database to the
     * WASM engine, which is the one lane that holds the whole file in
     * renderer memory. Two caps over the same resource must agree or one of
     * them lies.
     *
     * The error's `windowFull` is the refused file's name, which the page says
     * in a message of its own (db-tabs.js tellWindowFull).
     */
    function assertRoomForAnotherDatabase(name) {
        if (databases.size + openingEntries < MAX_OPEN_DATABASES) return;
        throw Object.assign(new Error(
            `Cannot open "${name}": ${MAX_OPEN_DATABASES} databases are already open. `
            + 'Close one first.'
        ), { windowFull: name });
    }

    async function openPathOnce(path, name) {
        const alreadyOpen = findEntryByPath(path);
        if (alreadyOpen) {
            // A native engine that stopped since this database's last call is
            // only found out by a call (callWorker then retires the database),
            // so ask once, with a read that changes nothing. Any other failure
            // of it is left to the refresh below to report.
            if (!alreadyOpen.invalidatedError && alreadyOpen.engine === 'native') {
                try {
                    // callWorker throws synchronously for a closed entry, so
                    // the await is inside the try.
                    await callWorker(alreadyOpen, 'fetchSchema', []);
                } catch {
                    // Reported by the refresh below if it still matters.
                }
            }
            // Opening a RETIRED database again is the user asking for it back:
            // reopen it in place rather than switching to its error state. In a
            // refresh's turn, since both bind an engine to the one entry.
            if (alreadyOpen.invalidatedError) {
                await inTurn(alreadyOpen, 'refresh', 'Open', async () => {
                    if (alreadyOpen.invalidatedError) await reopenRetiredEntry(alreadyOpen);
                });
            }
            await activateEntry(alreadyOpen, { snapshotOutgoing: true });
            return true;
        }
        // Before the engine work, not after: refusing here spawns no sidecar,
        // boots no worker and reads no bytes.
        assertRoomForAnotherDatabase(name);
        // Reserved in the SAME synchronous step as the check above (no await
        // between them, so no other open can interleave) and released only
        // once this open has either registered its entry or given up. The
        // reservation is held ACROSS commitEntry, so the count never dips
        // between "no longer reserved" and "in the registry".
        openingEntries++;
        try {
            return await openEngineFor(path, name);
        } finally {
            openingEntries--;
        }
    }

    /**
     * The engine work of an open, from a cap reservation already taken to a
     * committed entry. Split out only so the reservation has an exception-safe
     * release around every exit of it.
     */
    async function openEngineFor(path, name) {
        // What was kept for this path serves this open or none: either engine.
        const kept = takeKeptImage(path);
        let locked = false;
        if (hasNativeBridge()) {
            const native = await tryOpenNative(path, name);
            const nativeEntry = native.entry;
            locked = native.locked;
            if (nativeEntry) {
                // Second dedupe pass on the CANONICAL spelling: the same file
                // reached as /tmp/x.db and /private/tmp/x.db only collides here.
                const duplicate = findEntryByPath(nativeEntry.nativeBoundPath);
                if (duplicate) {
                    await disposeEntryTransport(nativeEntry);
                    await activateEntry(duplicate, { snapshotOutgoing: true });
                    return true;
                }
                const moved = await wasmEntryForMissingModules(nativeEntry, path, name, kept);
                await commitEntry(moved?.entry ?? nativeEntry, moved?.placeholder ?? null);
                return true;
            }
        }

        // The engine: a clean boot placeholder's worker, which has sql.js
        // loaded and is taken once the bytes are there (a read the shell
        // refuses leaves the placeholder as it was), else the spare worker
        // (spareWorker), taken the same way; without either, a worker of
        // the entry's own, started while the shell reads the file: its script
        // and sql.js's module load as it starts (worker.js startSqlJsLoad),
        // which after the read took 11-12 ms of a 60 MB open (in the app). The
        // entry is registered only once the database opened (commitEntry), so
        // a read that fails has only that worker to end. The maxFileSize
        // refusal happens inside the shell for this lane as for the native one
        // (see readDatabaseBytes), so no size check lives here.
        const entry = createEntry({ engine: 'wasm', currentPath: path, currentName: name });
        if (idlePlaceholder() === null && (spareWorker === null || spareWorker.failed)) bootWorkerFor(entry);
        let bytes;
        let access;
        try {
            const asked = writeAccess(path);
            // The image a clean close kept, when the file is still exactly what
            // its read took; else the file, read as always.
            bytes = kept !== null && await keptImageStillCurrent(path, maxFileSizeBytes()) ? kept : await readDatabaseBytes(path);
            access = await asked;
        } catch (error) {
            await disposeEntryTransport(entry);
            throw error;
        }
        // Checked again with nothing awaited before initializeDatabase is
        // sent: the placeholder may have been closed, edited or called since.
        let placeholder = null;
        if (entry.worker === null) {
            placeholder = idlePlaceholder();
            if (placeholder) adoptPlaceholderWorker(entry, placeholder);
            else if (!takeSpareWorker(entry)) bootWorkerFor(entry);
        }
        try {
            // A worker that failed during the read: the open fails as when
            // the failure reached its first call.
            if (entry.workerFailure) throw entry.workerFailure;
            await initializeWorkerDatabase(entry, name, { content: bytes, ...access, locked });
        } catch (error) {
            await disposeEntryTransport(entry);
            if (placeholder) await restorePlaceholder(placeholder);
            // The read above made the shell hold this file for this window
            // (its cross-window guard cannot wait for a push that has not
            // happened yet). The open failed, so say so: the registry never
            // gained the entry, and pushing the unchanged list is what
            // releases the hold instead of leaving it to time out.
            notifyDatabasesChanged();
            throw error;
        }
        await commitEntry(entry, placeholder);
        return true;
    }

    // Save-dialog results report the full picked path; only the filename is
    // status-bar-worthy (and the only part VS Code's webContents.postMessage
    // equivalent would ever have had access to).
    const basename = (p) => {
        const path = String(p);
        // Backslashes are separators in drive/UNC paths, but literal filename
        // characters on Unix. Shell paths are absolute, so keep that distinction.
        return path.split(/^(?:[A-Za-z]:[\\/]|\\\\)/.test(path) ? /[\\/]/ : '/').pop();
    };

    // Methods answered by the host itself, against the ACTIVE database.
    const databaseMethods = {
        async initialize(entry) {
            return {
                connected: true,
                isReadOnly: entry.connectionInfo.isReadOnly === true,
                filename: entry.currentName,
                engine: entry.engine,
                connectionGeneration: entry.connectionGeneration,
                ...reloadRequired(entry)
            };
        },
        async exportDb(entry, filename) {
            if (entry.engine === 'native') {
                // The sidecar answers exportDatabase at its dispatch layer,
                // above the worker's cell-read-session guard — replicate the
                // refusal here so both engines answer identically.
                if (snapshotActive(entry)) {
                    throw new Error('A cell read snapshot is active; close it before another database operation');
                }
                if (entry.nativeTxnOpen) {
                    // The export is VACUUM INTO on the sidecar's connection,
                    // which cannot run inside the open session transaction —
                    // and silently committing (or exporting a state the user
                    // hasn't saved) would both lie. One modal, honest.
                    const { loss } = entry;
                    const saveFirst = await confirmAction({
                        title: 'Unsaved changes',
                        message: 'This database has unsaved changes. Exporting requires saving them first.\n\n'
                            + 'Save the pending changes and continue the export?',
                        confirmLabel: 'Save and export'
                    });
                    if (saveFirst !== true) return { success: false, cancelled: true };
                    await inTurn(entry, 'save', 'exportDb', () => saveToDisk(entry, { loss }));
                }
                // Out-of-band file route: the sidecar VACUUM INTOs the whole-DB
                // image to a shell-owned temp and the shell atomically moves it
                // to the dialog-picked dest — the bytes NEVER cross the 16 MiB
                // stdio frame cap a framed exportDatabase would hit (a framed
                // export > 16 MiB fails on native where WASM's structured-clone
                // path does 512 MiB; this gives native the same reach). The
                // shell owns the dialog and returns savedAs already basenamed;
                // { success:false } is a clean dialog-cancel no-op. It takes
                // its turn with the database's other native calls, so the
                // export frame the shell builds cannot overtake an edit sent
                // before it (the turn spans the shell's dialog).
                const result = await exportInTurn(entry, 'exportDatabase',
                    (nativeDbId) => bridge.nativeExportDatabase(nativeDbId));
                return shellDialogOutcome(result);
            }
            const bytes = await callWorker(entry, 'exportDatabase', [entry.currentName]);
            return dialogOutcome(await bridge.saveFileAs(filename || entry.currentName, bytes));
        },
        async openCellEditor(entry, params, rowId, column, _columnTypes, options = {}) {
            if (options.download !== true) {
                return { success: false, message: 'Use the cell inspector to view this value, or Save Full to download its stored bytes.' };
            }
            // An inspector may read the file while edits are held. Save Full
            // needs the requested state, including after a queued snapshot or
            // a loss reported by its close.
            const { nativeDbId, loss } = entry;
            const ready = entry.engine === 'native' ? () => checkExport(entry, nativeDbId, loss, 'Save Full') : undefined;
            ready?.();
            // Bind the complete read to this entry, even if the active tab changes.
            const session = await callWorker(entry, 'openCellReadSession', [{ table: params?.table, rowId, column }], { beforeSend: ready });
            entry.cellReadSession = { id: session.sessionId };
            let bytes;
            let readError;
            try {
                ready?.();
                const size = session.metadata?.byteLength;
                if (!Number.isSafeInteger(size) || size < 0 || size > DESKTOP_EXPORT_MAX_BYTES) {
                    throw new Error('Cell download exceeds the 512 MiB limit or has an invalid byte length.');
                }
                bytes = new Uint8Array(size);
                let offset = 0;
                while (offset < size) {
                    // The most the worker answers at once: each call makes SQLite load the
                    // whole value again, and the session ends 5 minutes after it opened.
                    const wanted = Math.min(MAX_CELL_READ_CHUNK_BYTES, size - offset);
                    const chunk = await callWorker(entry, 'readCellChunk', [session.sessionId, offset, wanted]);
                    if (chunk.byteOffset !== offset || !(chunk.bytes instanceof Uint8Array)
                        || chunk.bytes.byteLength === 0 || chunk.bytes.byteLength > wanted
                        || (chunk.done && offset + chunk.bytes.byteLength !== size)) {
                        throw new Error('Cell download returned an incomplete or invalid byte window.');
                    }
                    bytes.set(chunk.bytes, offset);
                    offset += chunk.bytes.byteLength;
                    if (offset === size && chunk.done !== true) {
                        throw new Error('Cell download returned an incomplete snapshot.');
                    }
                }
            } catch (error) {
                readError = error;
            }
            // Release the snapshot before the OS dialog. Failed cleanup stays
            // visible and keeps the native export guard armed.
            try {
                await callWorker(entry, 'closeCellReadSession', [session.sessionId]);
                if (entry.cellReadSession?.id === session.sessionId) entry.cellReadSession = null;
            } catch (error) {
                if (readError) throw new AggregateError([readError, error], `${readError.message}; snapshot close failed: ${error.message}`);
                throw error;
            }
            if (readError) throw readError;
            ready?.();
            const extension = /^[a-z0-9]{1,8}$/i.test(options.type?.ext ?? '') ? options.type.ext
                : session.metadata.storageClass === 'text' ? 'txt' : 'bin';
            const basename = `${params.table}_${column}`.replace(/[\\/:\x00-\x1f]/g, '_');
            const result = dialogOutcome(await bridge.saveFileAs(`${basename}.${extension}`, bytes));
            return result.success ? { ...result, mode: 'download' } : result;
        },
        async exportTable(entry, ...args) {
            // Host policy overrides anything UI-passed (nothing passes one today):
            // raise the worker's default web-demo cap to the desktop ceiling.
            // Injected BEFORE the native route serializes the args: the sidecar
            // runs exportTable IN-PROCESS, so the worker's 16 MiB web-demo cap
            // bites without it (the whole-DB VACUUM INTO export has no such arg
            // and is uncapped).
            args = [...args];
            args[4] = { ...(args[4] ?? {}), maxExportBytes: DESKTOP_EXPORT_MAX_BYTES };
            if (entry.engine === 'native') {
                // Out-of-band file route: the sidecar runs the (byte-frozen)
                // exportTable in-process and writes the chunks to a shell-owned
                // temp; only a path crosses the pipe, beating the 16 MiB frame
                // cap the assembled bytes would hit. An empty table is a 0-byte
                // file with success:true — a successful (empty) export, not an
                // error; { success:false } is a clean dialog-cancel no-op. The
                // shell owns the dialog and returns savedAs already basenamed.
                // Ordered with the database's other native calls, as above.
                const argsJson = JSON.stringify(args);
                const result = await exportInTurn(entry, 'exportTable',
                    (nativeDbId) => bridge.nativeExportTable(nativeDbId, argsJson));
                return shellDialogOutcome(result);
            }
            // The file's bytes as SQLite wrote them, as native-host.js asks for them.
            args[4].utf8Chunks = true;
            const result = await callWorker(entry, 'exportTable', args);
            return dialogOutcome(await bridge.saveFileAs(result.filename, exportFileBytes(result.contentChunks)));
        },
        /**
         * Answers the VS Code host's contract (hostBridge.ts refreshFile):
         * "refreshed connection capabilities for immediate webview gating" —
         * { connected, filename, readOnly }. The sidebar's Reload button gates
         * on `connected === true` before calling applyConnectionResult
         * (sidebar.js reloadFromDisk), so a bare { success:true } made that
         * button the one refresh entry point that never re-applied read-only
         * state: a file that came back read-only kept offering edits. The ⌘R /
         * File > Refresh path goes through host.refreshFromDisk → refreshUi and
         * always carried the real flags.
         *
         * A failed re-init CLOSES the database and throws (reinitializeOrClose),
         * so reaching a return here always means a live connection.
         */
        async refreshFile(entry) {
            return inTurn(entry, 'refresh', 'Refresh From Disk', async () => {
                if (!(await confirmRefreshDiscard(entry))) return { cancelled: true };
                if (endSaveWait(entry)) tellSave(entry, 'ended');
                const connectionResult = () => ({
                    connected: true,
                    filename: entry.currentName,
                    readOnly: entry.connectionInfo.isReadOnly === true,
                    connectionGeneration: entry.connectionGeneration,
                    ...(entry.connectionInfo.openNotice ? { openNotice: entry.connectionInfo.openNotice } : {}),
                    ...reloadRequired(entry)
                });
                // A retired database has no engine to roll back or re-init: the
                // reload is a fresh open of the same file, in place. Its failure
                // propagates with the entry still retired (new reason).
                if (entry.invalidatedError) {
                    await reopenRetiredEntry(entry);
                    return connectionResult();
                }
                // Nothing on disk to re-read (the boot placeholder, a dropped
                // file): report the capabilities it still has rather than pretend
                // a reload happened.
                if (!entry.currentPath) return connectionResult();
                if (entry.engine === 'native') {
                    // Refresh discards pending edits (WASM parity: the re-read
                    // replaces the in-memory image): roll the session transaction
                    // back, then reopen the SAME bound path on this database's
                    // sidecar — the file is live, so no bytes ride the bridge.
                    const wasOpen = entry.nativeTxnOpen;
                    try {
                        await endSessionTxn(entry, 'ROLLBACK');
                        await reinitializeOrClose(entry, { path: entry.nativeBoundPath, readOnlyMode: false });
                    } catch (error) {
                        // Another file is at the path now, which this sidecar never
                        // opens, or another program has this one locked: reloaded as
                        // a retired database is, which it stays when the file cannot
                        // be opened. Under the lock that reload opens a copy.
                        // So is one whose file could not be looked at once its
                        // changes were rolled back; before that it stays as it is.
                        const locked = lockedByAnotherProgram(error);
                        const discarded = fileUnreachable(error) && entry.nativeTxnOpen !== wasOpen;
                        if (!locked && !discarded && !(error instanceof DatabaseFileChangedError)) throw error;
                        const reason = locked ? LOCKED_RELOAD_REASON : discarded ? UNREACHABLE_RELOAD_REASON : null;
                        await retireEntry(entry, reason ? new Error(reason, { cause: error }) : error);
                        await reopenRetiredEntry(entry);
                        return connectionResult();
                    }
                    try {
                        // The file may have got tables only the WebAssembly
                        // engine can read since it was opened.
                        await reopenOnWasmForMissingModules(entry, entry.currentPath, entry.currentName);
                    } catch (error) {
                        // Neither engine has it any more.
                        await retireEntry(entry, error instanceof Error ? error : new Error(String(error)));
                        throw error;
                    }
                    updateTitle();
                    return connectionResult();
                }
                let copy = { moved: false, locked: false, tables: null };
                if (entry.copyOfLocked && hasNativeBridge()) copy = await moveCopyToNative(entry);
                if (copy.moved) {
                    updateTitle();
                    return connectionResult();
                }
                // Read BEFORE the engine is touched: a read failure must leave the
                // document exactly as it was, which is why this is not inside
                // reinitializeOrClose's fail-closed handling. Bounded by
                // maxFileSize like every other WebAssembly read (readDatabaseBytes):
                // the file may have grown or been replaced since it was opened, and
                // the shell refuses a larger one before it allocates. From this
                // read on the shell takes a Save of the image it replaces for
                // one of the file as it is now, and an image kept at a close
                // for the file's own: so no change or Save runs before the new
                // image is there (takeTurn), and a close keeps none.
                dropWorkerImage(entry);
                const [bytes, access] = await Promise.all([readDatabaseBytes(entry.currentPath), writeAccess(entry.currentPath)]);
                await reinitializeOrClose(entry, { content: bytes, ...access, locked: copy.locked });
                if (copy.tables !== null) {
                    entry.leftNativeForTables = true;
                    entry.copyOfLocked = false;
                }
                updateTitle();
                return connectionResult();
            });
        },
        async triggerUndo(entry) {
            const step = await inTurn(entry, 'step', 'undo', async () => {
                // A barrier and an empty stack both refuse the step, and until the
                // page could tell them apart ⌘Z on a DDL/console change looked
                // exactly like a keystroke that did nothing. `reason` is what lets
                // the viewer name the operation that walled the history off.
                const blocking = entry.tracker.undoBlockingEntry;
                const unsaved = entry.tracker.hasUncommittedChanges();
                const entryToUndo = entry.tracker.stepBack();
                if (!entryToUndo) {
                    return blocking
                        ? {
                            performed: false,
                            reason: 'barrier',
                            barrierDescription: blocking.description ?? blocking.modificationType
                        }
                        : { performed: false, reason: 'empty' };
                }
                // Replay is a mutation like any other: it runs inside the open
                // session transaction, or opens a fresh one after a save. A BEGIN
                // failure means the replay never executed — put the history entry
                // back so tracker and database stay in step.
                const trackerBeforeReplay = entry.tracker;
                const sameHistory = stepOut(entry, 'undone', () => trackerBeforeReplay.stepForward(), unsaved);
                try {
                    await ensureSessionTxn(entry);
                } catch (error) {
                    entry.step = null;
                    if (entry.tracker === trackerBeforeReplay) entry.tracker.stepForward();
                    throw error;
                }
                // A failed replay composes TWO compensations, order-sensitive:
                // the txn reconcile runs first (inside callMutationGuarded)
                // because on auto-rollback it REPLACES the tracker — the whole
                // history died with the discarded session, and pushing the
                // stepped entry into the fresh tracker would resurrect a
                // phantom. Identity (not the nativeTxnOpen flag) decides,
                // so the WASM path — no txn model, but a failed replay still
                // means the entry was not applied — puts its history back too.
                // A replay of unknown outcome settled the history itself: its
                // barrier dropped the stepped entry with the redo stack, so the
                // entry is not put back on a side it may have left.
                try {
                    if (entryToUndo.history) await callMutationGuarded(entry, 'undoHistoryEntry', replayPayload(entryToUndo), { beforeSend: sameHistory }, unsaved);
                    else await callMutationGuarded(entry, 'undoModification', [entryToUndo], { beforeSend: sameHistory }, unsaved);
                } catch (error) {
                    if (entry.tracker === trackerBeforeReplay && !(error instanceof MutationOutcomeUnknownError)) {
                        entry.tracker.stepForward();
                    }
                    throw error;
                } finally {
                    entry.step = null;
                }
                // Past the replay: a refused Save does not put the step back.
                await saveOnChange(entry);
                return { performed: true, modification: entryToUndo };
            });
            if (!step.performed) return step;
            updateTitle();
            await refreshUi(entry, historyContentChange(step.modification, 'undo'));
            return { performed: true };
        },
        async triggerRedo(entry) {
            const step = await inTurn(entry, 'step', 'redo', async () => {
                const unsaved = entry.tracker.hasUncommittedChanges();
                const entryToRedo = entry.tracker.stepForward();
                // No barrier case: a barrier clears the future stack when it is
                // recorded, so "nothing to redo" is the only refusal here.
                if (!entryToRedo) return { performed: false, reason: 'empty' };
                const trackerBeforeReplay = entry.tracker;
                const sameHistory = stepOut(entry, 'redone', () => trackerBeforeReplay.stepBack(), unsaved);
                try {
                    await ensureSessionTxn(entry);
                } catch (error) {
                    entry.step = null;
                    if (entry.tracker === trackerBeforeReplay) entry.tracker.stepBack();
                    throw error;
                }
                // Mirror of triggerUndo's composition — see the comment there. A
                // redo of unknown outcome stays applied behind its barrier.
                try {
                    if (entryToRedo.history) await callMutationGuarded(entry, 'redoHistoryEntry', replayPayload(entryToRedo), { beforeSend: sameHistory }, unsaved);
                    else await callMutationGuarded(entry, 'redoModification', [entryToRedo], { beforeSend: sameHistory }, unsaved);
                } catch (error) {
                    if (entry.tracker === trackerBeforeReplay && !(error instanceof MutationOutcomeUnknownError)) {
                        entry.tracker.stepBack();
                    }
                    throw error;
                } finally {
                    entry.step = null;
                }
                await saveOnChange(entry);
                return { performed: true, modification: entryToRedo };
            });
            if (!step.performed) return step;
            updateTitle();
            await refreshUi(entry, historyContentChange(step.modification, 'forward'));
            return { performed: true };
        }
    };

    // Methods with no database of their own: settings, save-as, UI no-ops.
    // Answered even before start() has booted the first database.
    const globalMethods = {
        /** The console's Stop (stopConsoleRun): answered here, never behind the run. */
        stopConsoleRun: (force) => stopConsoleRun(force === true),
        /**
         * Whether a console run started now on the active database could be
         * stopped, why not when it could not, and the query timeout that
         * database's engine was opened with (the console's live notice).
         */
        consoleStopAvailability() {
            const entry = activeEntry();
            const queryTimeoutMs = entry?.queryTimeoutMs ?? settings.queryTimeout;
            if (!entry) return { stoppable: false, reason: 'No database is open.', queryTimeoutMs };
            if (entry.engine === 'native') {
                return typeof bridge.nativeStopConsole === 'function'
                    ? { stoppable: true, queryTimeoutMs }
                    : { stoppable: false, reason: 'This shell cannot stop a statement on the native engine.', queryTimeoutMs };
            }
            // What the check found for this database's worker (probeSharedWords):
            // read, never awaited, so asking costs a run nothing.
            return entry.sharedWords?.state === 'shared'
                ? { stoppable: true, queryTimeoutMs }
                : { stoppable: false, reason: sharedWordsReason(entry.sharedWords), queryTimeoutMs };
        },
        async getExtensionSettings() {
            // Wire-shape parity with the VS Code host (hostBridge.ts
            // getExtensionSettings): the settings panel reads `autoCommit` and
            // `cellEditBehavior`; the persisted store keeps the config keys
            // `instantCommit` and `doubleClickBehavior`.
            return {
                autoCommit: settings.instantCommit === 'always',
                cellEditBehavior: settings.doubleClickBehavior,
                fileOperations: settings.fileOperations,
                // The settings panel builds its double-click picker from this
                // list (the hosts own it since 1.7.2): the desktop has no VS
                // Code editor tab to open a cell in, so 'vscode' is not offered.
                cellEditBehaviorOptions: ['inline', 'modal'],
                // Auto-commit is real here (instantCommit → saveToDisk), unlike
                // the web demo, which has no file to commit into.
                autoCommitSupported: true,
                theme: settings.theme,
                // Declared in DEFAULT_SETTINGS since the port and never
                // delivered to anyone, so both read as inert: the page could not
                // see defaultPageSize (VS Code seeds it through an HTML template
                // the desktop has no equivalent of) and nothing consumed
                // maxInlineCellBytes at all. They are answers now — see
                // desktop-viewer.js's startup page size and the fetchTableData
                // injection in `invoke`.
                defaultPageSize: settings.defaultPageSize,
                maxInlineCellBytes: settings.maxInlineCellBytes,
                // Restores the dragged sidebar width across a relaunch. The
                // shell has a real settings store, so this belongs there rather
                // than in the localStorage the desktop never read back.
                sidebarWidth: settings.sidebarWidth,
                // Desktop-only; the VS Code host has no console. `?? []` covers
                // a settings file written before this key existed.
                consoleHistory: settings.consoleHistory ?? []
            };
        },
        async updateExtensionSetting(key, value) {
            // Same key translation the VS Code host performs, and the same push:
            // there, a doubleClickBehavior config change fans out
            // updateCellEditBehavior to every webview (editorController.ts).
            const stored = key === 'autoCommit' ? 'instantCommit' : key;
            const next = key === 'autoCommit' ? (value ? 'always' : 'never') : value;
            const previous = settings;
            settings = { ...settings, [stored]: next };
            settingsSaves += 1;
            // Persist only what changed, and only deviations from defaults, to
            // keep the file readable: null takes the key out. This window's
            // other settings stay out of the save, since another window, or the
            // user in the file itself, may have changed them since it read them.
            // The comparison is by reference, so an object-valued setting
            // (consoleHistory) always persists once written — including an
            // empty array, which is not the frozen default array. Harmless:
            // `"consoleHistory": []` in the file round-trips identically.
            const save = (async () => {
                if (key === 'doubleClickBehavior') await notifyWebview('updateCellEditBehavior', [value]);
                await bridge.saveSettings({ [stored]: next === DEFAULT_SETTINGS[stored] ? null : next });
            })();
            settingsSaved = Promise.allSettled([settingsSaved, save]);
            try {
                await save;
            } catch (error) {
                // Fail CLOSED: a setting the shell refused to persist must not
                // stay live. Left applied, `autoCommit` is the dangerous one —
                // the user sees the error, yet every later edit really would
                // commit straight into their file with no ⌘S, and the next
                // launch would silently revert to manual. Only this key goes
                // back: another may have been saved meanwhile.
                settings = { ...settings, [stored]: previous[stored] };
                if (key === 'doubleClickBehavior') {
                    // Undo the push too, or the page keeps the rejected
                    // behaviour while the host has the old one. Secondary
                    // failure only: never allowed to mask the write error the
                    // caller is about to receive.
                    await notifyWebview('updateCellEditBehavior', [previous.doubleClickBehavior])
                        .catch(pushError => console.warn(
                            'Restoring the previous cell-edit behaviour failed:', pushError
                        ));
                }
                throw error;
            }
            return { success: true };
        },
        async saveFile(filename, data) {
            return dialogOutcome(await bridge.saveFileAs(filename, data));
        },
        /**
         * CSV/JSON import, the file half (import-data.js drives the flow). Two
         * shell calls, both dialog-mediated: the pick is a native open dialog
         * filtered to .csv/.json, and the read returns the picked file's text.
         * The page never NAMES a file — it hands back exactly the path the
         * dialog returned, and the shell reads only paths its import dialog
         * produced this session (a separate, read-only allowlist: an import
         * source never becomes a database the page could write in place).
         * Both refuse loudly on a shell that predates them rather than falling
         * back to an in-page file input, which could not enforce the 64 MiB
         * cap before reading.
         */
        /**
         * A grid copy's ticket, asked for at its key press before any of its
         * work (bridge.copyTicket; clipboard.js requestCopyTicket): the
         * number the shell issued, or null. The bridge is called before any
         * await, so the request leaves while the copy is made.
         */
        copyTicket() {
            if (typeof bridge.copyTicket !== 'function') return Promise.resolve(null);
            return bridge.copyTicket().then(number => (Number.isSafeInteger(number) && number > 0 ? number : null));
        },
        /**
         * A grid copy that needs the text mark, whose text the page wrote and
         * whose HTML the shell adds (bridge.writeCopy; clipboard.js
         * shellCopyBody), with its ticket's number: true once the shell took
         * it, false where it did not.
         */
        async writeCopy(body, ticket) {
            return typeof bridge.writeCopy === 'function' && (await bridge.writeCopy(body, ticket)) === true;
        },
        async pickImportSource() {
            if (typeof bridge.pickImportSource !== 'function') {
                throw new Error(
                    'This app build cannot import files: the shell bridge has no pickImportSource. '
                    + 'Update SQLite Explorer.'
                );
            }
            return (await bridge.pickImportSource()) ?? null;
        },
        async readImportSource(path) {
            if (typeof bridge.readImportText !== 'function') {
                throw new Error(
                    'This app build cannot import files: the shell bridge has no readImportText. '
                    + 'Update SQLite Explorer.'
                );
            }
            if (typeof path !== 'string' || path.length === 0) {
                throw new Error('readImportSource requires the path the import dialog returned');
            }
            const text = await bridge.readImportText(path);
            if (typeof text !== 'string') {
                throw new Error('The shell did not return the import source as text');
            }
            return text;
        },
        /**
         * Persist the dragged sidebar width. Was a no-op, which is why the
         * sidebar snapped back to its default on every relaunch even though the
         * desktop has a real settings store.
         *
         * Only the left sidebar exists in this UI; an unknown side or an
         * out-of-range width is REFUSED rather than written, because this is
         * webview-supplied input landing in the one file the webview can write.
         * The bounds mirror initSidebarResize's own clamp.
         */
        async saveSidebarState(side, position) {
            if (side !== 'left') throw new Error(`Unknown sidebar: ${String(side)}`);
            const width = Number(position);
            if (!Number.isFinite(width) || width < 150 || width > 400) {
                throw new Error(`Sidebar width out of range: ${String(position)}`);
            }
            await globalMethods.updateExtensionSetting('sidebarWidth', Math.round(width));
            return undefined;
        }
    };

    // ---- public host API ----------------------------------------------------

    const host = {
        /** Whether the shell adds a grid copy's HTML (globalMethods.copyTicket, writeCopy). */
        writesCopies: typeof bridge.copyTicket === 'function' && typeof bridge.writeCopy === 'function',
        async start() {
            bridge.onSettingsChanged?.(() => {
                settingsRead = settingsRead.then(readSettingsAgain).catch(error => {
                    console.error('Reading the settings another window changed failed:', error);
                });
            });
            const loaded = bridge.loadSettings().then(stored => {
                settings = { ...DEFAULT_SETTINGS, ...stored };
            });
            settingsRead = loaded.catch(() => {}); // start() itself reports it
            const [, waiting] = await Promise.all([loaded, opensWaiting()]);
            // VS Code seeds the webview's initial cell-edit behavior through the
            // HTML template env (editorController.ts VSCODE_ENV); the desktop has
            // no template pass, so push it the way config changes arrive.
            await notifyWebview('updateCellEditBehavior', [settings.doubleClickBehavior]);
            if (waiting) {
                // The files the shell holds for this window are opened once the
                // page signals viewerReady, and the first replaces the
                // placeholder: its worker, sql.js and a first connection, took
                // half of the page's part of such a launch, for nothing. The
                // page calls ensureDatabase when those opens are done.
                return;
            }
            const entry = await bootScratchEntry();
            activeId = entry.dbId;
            // Nothing to swap OUT at boot, but the restore still runs so the
            // invariant "`state` always holds the ACTIVE entry's uiState" —
            // `state.dbId` included — holds from the first moment. Everything
            // it writes is already at its default here; initializeApp drives
            // the first render.
            restorePerDbState(entry.uiState);
            updateTitle();
        },
        /** Runs on the active database, or on `dbId` when the caller names one. */
        async invoke(method, args, dbId = null) {
            const global = globalMethods[method];
            if (global) return global(...args);

            const entry = dbId === null ? requireActiveEntry() : requireOpenEntry(dbId);
            if (entry.invalidatedError && !RETIRED_ENTRY_METHODS.has(method)) {
                // The engine is gone. Every engine-bound method answers with
                // the reason — the VS Code host throws its invalidated error
                // from every document operation the same way — so the page
                // never sees "closed" or a routing refusal for a database it
                // still shows a tab for.
                throw entry.invalidatedError;
            }
            const local = databaseMethods[method];
            if (local) return local(entry, ...args);

            if (method === 'openCellReadSession' || method === 'closeCellReadSession') {
                // Mirror of the worker's activeCellReadSession flag, consumed by
                // the native exportDb guard above. Worker-side idle expiry can
                // leave this stale-open; the inspector's eventual close (which
                // the worker tolerates for expired sessions) re-syncs it.
                const result = await callWorker(entry, method, args);
                if (method === 'openCellReadSession') entry.cellReadSession = { id: result.sessionId };
                else if (entry.cellReadSession?.id === args[0]) entry.cellReadSession = null;
                return result;
            }
            if (method === 'runConsole') {
                // A sidecar found gone at any step of the run retires the
                // database (retireIfSessionEnded): the run's writes and every
                // pending edit went with its session transaction.
                const issuedTo = entry.nativeDbId;
                // The run's stop channel (stopConsoleRun), from here until
                // its answer arrives.
                const run = startConsoleRun(entry);
                // A Stop while the run waits its turn takes it out of the queue
                // (stopConsoleRun): it answers at once, and nothing is sent.
                const takenOut = new Promise((resolve) => { run.takeOutOfQueue = () => resolve(QUEUED_RUN_STOPPED); });
                let turn = null;
                let tookTurn = () => {};
                const stoppedBeforeSent = {
                    results: [], error: 'Stopped before statement 1', stopped: true, rolledBack: false,
                    committed: false, mutated: false, changes: 0,
                    notice: 'Stopped. The run was waiting for an earlier call on this database, and none of it ran.'
                };
                try {
                    // The changes the page is about to ask for, as in inTurn; what
                    // is asked for after the run waits for it as for them.
                    if (entry.comingChanges.size > 0) {
                        const generation = entry.connectionGeneration;
                        const before = Promise.all(entry.comingChanges);
                        tookTurn = announceChange(entry);
                        if (await Promise.race([before, takenOut]) === QUEUED_RUN_STOPPED) return stoppedBeforeSent;
                        assertSameConnection(entry, generation, 'console', method);
                        run.unsaved = entry.tracker.hasUncommittedChanges();
                    }
                    turn = takeTurn(entry, 'console', method,
                        args[1]?.explain !== true && entry.connectionInfo.isReadOnly !== true && !ONLY_READS.test(args[0]));
                    tookTurn();
                    if (turn.ready) {
                        if (await Promise.race([turn.ready, takenOut]) === QUEUED_RUN_STOPPED) {
                            turn.ready.catch(() => {});
                            return stoppedBeforeSent;
                        }
                        // The history as the run finds it (startConsoleRun).
                        run.unsaved = entry.tracker.hasUncommittedChanges();
                    }
                    // EXPLAIN compiles and lists; it never executes (worker
                    // readQueryPlan). So no session transaction is opened for it —
                    // a plan lookup must not take a SHARED lock on the real file
                    // or leave a phantom "unsaved" session — and no txn probe
                    // follows it. The worker still MEASURES `mutated` for the
                    // lookup rather than assuming it, so the barrier below stays
                    // armed should a plan ever change anything.
                    const explain = args[1]?.explain === true;
                    // Nor for any run on a read-only database: the worker runs only
                    // its reads there, so nothing can be left pending, and the
                    // bracket's own BEGIN/COMMIT travel as runQuery, which the
                    // worker refuses on a read-only session — a bracketed run would
                    // fail at its BEGIN before reaching the worker.
                    const bracketed = !explain && entry.connectionInfo.isReadOnly !== true;
                    // The script may mutate, and pending-ness must be in place
                    // BEFORE its first statement executes — so the session
                    // transaction opens up front. Whether it stays open depends on
                    // what the run reports below.
                    const beganForThisRun = bracketed && entry.engine === 'native' && !entry.nativeTxnOpen;
                    // On the native engine the bracket rides the run's own frame
                    // (core/native/native-host.js runConsoleInFrame): the BEGIN
                    // when none is open, the engine's transaction state after
                    // the run in place of the probe, and the COMMIT of a run
                    // that changed nothing, which were three more round trips
                    // each. `begin` is always asked: only the frame, at its turn,
                    // knows whether one is open. nativeTxnOpen is still true while
                    // a Save's COMMIT is on its way.
                    const inFrame = bracketed && entry.engine === 'native' && isPlainRunOptions(args[1] ?? {});
                    if (bracketed && !inFrame) await ensureSessionTxn(entry);
                    let session;
                    let kept;
                    let result;
                    const runArgs = withConsoleStop(args, run, !entry.tracker.hasUncommittedChanges() && !turn.besideChange());
                    try {
                        const call = callWorker(entry, method, inFrame
                            ? [runArgs[0], { ...(runArgs[1] ?? {}), nativeSession: { begin: true } }, ...runArgs.slice(2)]
                            : runArgs, {
                            ...(inFrame ? { nativeContent: (content) => { ({ nativeSession: session, kept } = content); } } : {}),
                            onMessageId: (id) => { run.messageId = id; },
                            beforeSend: () => {
                                if (run.stoppedBeforeSent) throw new Error('The console run was stopped before it was sent');
                                run.sent = true;
                            }
                        });
                        turn.begun();
                        result = await Promise.race([call, takenOut]);
                        if (result === QUEUED_RUN_STOPPED) {
                            // Its turn throws, unawaited by anyone now.
                            call.catch(() => {});
                            return stoppedBeforeSent;
                        }
                    } catch (error) {
                        // A refusal from the frame still says what it left open,
                        // and why where it could not end its own BEGIN.
                        if (inFrame && isNativeSessionState(session)) {
                            entry.nativeTxnOpen = session.open;
                            if (session.commitError) error.message += `. ${session.commitError.message}`;
                        }
                        // Lost with the sidecar still there (the shell gave up
                        // waiting, or the answer was too large to send): the
                        // statements may have written, so the run is recorded
                        // as one that did. Unbracketed runs only read.
                        if (bracketed && entry.engine === 'native' && runOutcomeUnknown(error)) {
                            await recordUnknownConsoleRun(entry, error, issuedTo);
                        }
                        throw error;
                    } finally {
                        endConsoleRun(run);
                    }
                    // A change issued before the run was answered before it: the
                    // history holds it now, and the stop's notice says what the
                    // rollback took (consoleStopNotice).
                    if (entry.tracker.hasUncommittedChanges()) run.unsaved = true;
                    if (kept !== undefined && kept !== 'lost') result = withChangesKept(entry, result, kept, run.unsaved);
                    const rolledBack = bracketed ? (result?.rolledBack ?? null) : false;
                    const answeredInFrame = inFrame && isNativeSessionState(session);
                    if (answeredInFrame) {
                        entry.nativeTxnOpen = session.open;
                        if (session.commitError) result = withCommitRefused(result, session.commitError);
                        // A run that could not say whether it rolled anything
                        // back: the session's end, as the probe would have
                        // seen it (reconcileConsoleTxnState).
                        // One SQLite ended by itself is heard of before (putBack).
                        if (rolledBack === null && !session.open && kept === undefined) await reconcileHistoryAfterSessionEnded(entry);
                    } else {
                        // A sidecar that did not answer for the session ran the
                        // script as it came, with no BEGIN of its own (none ships
                        // so: the page and the sidecar are built together).
                        if (inFrame) console.warn('runConsole: the native engine did not report its session transaction; probing it');
                        // Runs only when runConsole RESOLVED: execution-phase script
                        // errors resolve (with {error, mutated}), so a rejection here
                        // means the script never ran (pre-execution refusal — txn
                        // state unchanged) or the transport failed (a sidecar found
                        // gone retires the database below).
                        if (bracketed) await reconcileConsoleTxnState(entry, rolledBack);
                    }
                    const outcome = bracketed ? await reconcileConsoleRun(entry, result) : { barrier: false, settle: false };
                    // The run took the unsaved changes back: by a statement whose failure made SQLite
                    // roll back the session (`discarded`), or by its own ROLLBACK.
                    const tookBack = entry.engine === 'native' && run.unsaved
                        && result?.rolledBack === true && result.rolledBackTo === 'transaction';
                    const discarded = tookBack && Boolean(result.error);
                    const followRun = () => (discarded || (tookBack && result.committed !== true)
                        ? reloadAfterLoss(entry, true, result.error || 'rolled back in the SQL console') : refreshUi(entry));
                    // Arbitrary SQL cannot be replayed by the undo engine; a mutating run
                    // barriers the history exactly like DDL does. A pure SELECT must not
                    // dirty the file or wall off the user's undo stack.
                    if (result?.mutated || outcome.barrier) {
                        entry.tracker.record({
                            label: method,
                            description: method,
                            modificationType: method,
                            undoPolicy: 'barrier'
                        });
                        // The barrier first: a run that committed what it wrote
                        // leaves the file the database, barrier included.
                        if (outcome.settle) await entry.tracker.createCheckpoint();
                        await saveOnChange(entry);
                        updateTitle();
                        await followRun();
                    } else {
                        if (outcome.settle) await entry.tracker.createCheckpoint();
                        if (rolledBack === true) {
                            // The history went back to the last Save
                            // (reconcileConsoleRun): title and grid follow it.
                            updateTitle();
                            await followRun();
                        } else if (bracketed && result?.committed === true) {
                            updateTitle();
                        }
                        // Nothing mutated: close the transaction this run opened so
                        // a pure read never leaves a SHARED lock (or a phantom
                        // "unsaved" session) dangling on the real file. Commits
                        // nothing — the run made no changes. (In the frame, the
                        // sidecar has closed it already.)
                        if (beganForThisRun && !answeredInFrame) await endSessionTxn(entry, 'COMMIT');
                    }
                    // What the stop did, said once the history and the grid
                    // follow it (the reconciliation above).
                    if (result?.stopped === true) {
                        return { ...result, notice: [consoleStopNotice(entry, result, run), result.notice].filter(Boolean).join(' ') };
                    }
                    // So does a statement whose failure made SQLite roll back
                    // the session, or may keep it from being saved: its error
                    // names only itself.
                    if (discarded && result.rolledBackBy === 'error') noteLoss(entry);
                    const loss = discarded && (result.error || result.rolledBackBy === 'error') ? unsavedDiscarded(entry)
                        : result?.error ? damageWarning(entry, result.error) : null;
                    const later = result?.error ? changedAfterOwnEnd(entry, result) : null;
                    return loss === null && later === null ? result
                        : { ...result, notice: [result.notice, loss, later].filter(Boolean).join(' ') };
                } catch (error) {
                    throw await retireIfSessionEnded(entry, error, issuedTo);
                } finally {
                    tookTurn();
                    endConsoleRun(run);
                    turn?.end();
                }
            }
            if (method === 'fetchTableCount') return countRows(entry, args);
            if (method === 'fetchTableData') {
                // The grid never asks for a cell budget; the SETTING is the one
                // the user can express, and until now nothing read it. The
                // worker clamps the value against its own
                // DEFAULT_MAX_INLINE_CELL_BYTES and ignores a non-positive or
                // unsafe one, so a hand-edited settings.json can only ever
                // LOWER the amount of cell data a page carries.
                const [table, options] = args;
                // The user looks at the file again: it may be back (holdChanges).
                if (entry.held?.code === 'unreadable' && entry.showingAgain === 0) {
                    await tryHeld(entry).catch(error => console.warn('Putting the unsaved changes back failed:', error));
                }
                if (entry.engine !== 'wasm') {
                    const pageOptions = { ...(options ?? {}), maxInlineCellBytes: settings.maxInlineCellBytes };
                    // The native engine sends a page the plain-page reader can
                    // take as packed rows (core/native/native-page.js), which
                    // cross as bytes; the caller gets the rows that page would
                    // have carried. A page the reader declines is asked for
                    // again, as rows, and so is every page of a shell whose
                    // bridge has no page route.
                    // A table one of whose pages was declined is read as rows
                    // for the rest of this connection: its pages hold what the
                    // reader declines (TEXT that is not plain) more often than
                    // not, and asking for packed rows first cost such a page
                    // about 20 ms more.
                    if (typeof bridge.nativeReadPage === 'function' && !entry.rowPageTables?.has(table)) {
                        const page = await callWorker(entry, method, [table, { ...pageOptions, pageTransport: 'packed' }], { nativePage: true });
                        if (page !== NATIVE_PAGE_DECLINED) return withGridPageRows(page);
                        (entry.rowPageTables ??= new Set()).add(table);
                    }
                    return callWorker(entry, method, [table, pageOptions]);
                }
                // The WebAssembly worker sends a page whose cells are all
                // plain as columns (src/core/grid-page-columns.ts), which
                // structured clone moves at a fraction of the rows' cost; the
                // caller gets the rows that page would have carried.
                return callWorker(entry, method, [table, {
                    ...(options ?? {}),
                    maxInlineCellBytes: settings.maxInlineCellBytes,
                    pageTransport: 'columns'
                }]).then(withGridPageRows);
            }
            if (BARRIER_METHODS.has(method)) return inTurn(entry, 'change', method, async () => {
                // setPragma stays outside the session transaction: journal_mode
                // cannot change inside one and foreign_keys is a silent no-op
                // there — pragmas are connection/file-level engine actions, not
                // row edits. With a dirty session the engine's own "cannot ...
                // within a transaction" answer surfaces to the user unchanged —
                // EXCEPT foreign_keys, which SQLite silently ignores inside any
                // open transaction (no error, no effect). A data-integrity
                // control must not silently no-op, so the host refuses it while
                // the native session transaction is open. journal_mode DOES error
                // inside a txn, but the fork answers with a generic, misleading
                // "SQL logic error (SQLITE_ERROR: a misspelled name...)" — nothing
                // is misspelled — so the host pre-empts it with the same clear
                // "save or discard first" message it gives foreign_keys.
                if (method === 'setPragma'
                    && entry.engine === 'native' && entry.nativeTxnOpen) {
                    if (args[0] === 'foreign_keys') {
                        throw new Error(
                            'Save or discard the pending changes before changing foreign-key '
                            + 'enforcement: PRAGMA foreign_keys is silently ignored by SQLite '
                            + 'while a transaction is open.'
                        );
                    }
                    if (args[0] === 'journal_mode') {
                        throw new Error(
                            'Save or discard the pending changes before changing the journal '
                            + 'mode: PRAGMA journal_mode cannot change while a transaction is open.'
                        );
                    }
                }
                if (method !== 'setPragma') {
                    await ensureSessionTxn(entry);
                }
                // Guarded like every mutation: an abort-class failure here
                // (DDL is still a write) discards the session txn underneath
                // the flag exactly like a failed grid edit would. The
                // ensureSessionTxn-less setPragma ride-along is harmless —
                // with no txn open the reconcile is a no-op, and a
                // journal_mode-inside-txn refusal probes back "still open".
                const result = method === 'replaceOversizedCell'
                    ? await callHeldToPage(entry, method, args.slice(0, 6), undefined, args[6])
                    : await callMutationGuarded(entry, method, args);
                // Read once the call has answered, not before it: an edit
                // recorded while the pragma was in flight is unsaved work the
                // checkpoint below must not call saved.
                const wasClean = !entry.tracker.hasUncommittedChanges();
                // No ModificationType union member fits a generic DDL/pragma
                // barrier (there's no "barrier"/"pragma" entry); the literal RPC
                // method name is used for modificationType/description instead.
                // This has no runtime effect: ModificationTracker.stepBack()
                // refuses to pop a barrier entry, so undoModification/
                // redoModification never destructure it.
                entry.tracker.record({
                    label: method,
                    description: method,
                    modificationType: method,
                    undoPolicy: 'barrier'
                });
                // A pragma change that left nothing for Save to write keeps a
                // clean database clean: the barrier first, then the checkpoint
                // at it, as a console run that committed settles. The barrier
                // stays either way (undo stops at a pragma change).
                if (method === 'setPragma' && wasClean && !pragmaChangePending(entry, args[0], result)) {
                    await entry.tracker.createCheckpoint();
                }
                await saveOnChange(entry);
                updateTitle();
                return result;
            });
            if (method === 'updateCell') {
                // Single-cell edits ride updateCellBatch so the history entry
                // carries the worker's exact prior/post states (see
                // UNDOABLE_METHODS). Same argument order as the worker's own
                // updateCell — (table, rowId, column, value, originalValue,
                // maxEditValueBytes), then the guard — and the same answer: the row identity
                // after the edit. The batch's unread `label` slot, an absent
                // byte cap and the two worker-internal token slots are interior
                // holes ahead of the undo budget; the JSON lane carries them as
                // null, which the worker reads as absent.
                const [table, rowId, column, value, originalValue, maxEditValueBytes, guard] = args;
                const updates = [{ rowId, column, value, originalValue }];
                const outcomes = await invokeCellBatch(entry, table, updates, undefined, maxEditValueBytes, guard);
                return outcomes?.[0]?.newRowId ?? rowId;
            }
            if (method === 'updateCellBatch') {
                // Host policy over the page's arguments, like insertRow's: the
                // undo budget for the batch's prior values (cellBatchUndoBudget).
                // Only the page's own five slots are read.
                const [table, updates, label, maxEditValueBytes, guard] = args;
                if (!Array.isArray(updates)) throw new Error('updateCellBatch takes an array of cell updates');
                return invokeCellBatch(entry, table, updates, label, maxEditValueBytes, guard);
            }
            if (method === 'deleteRows') {
                // Same: the deleted rows' images must fit what maxUndoMemory
                // leaves after the entry's own metadata.
                // The rows' images stay in the engine (engine-history.js); the
                // entry keeps the identities, which the refresh after a redo
                // names as removed (desktop-history-change.js).
                const [table, rowIds, guard] = args;
                if (!Array.isArray(rowIds)) throw new Error('deleteRows takes an array of row identities');
                if (rowIds.length === 0) return { history: null };
                return invokeMutation(entry, method, [table, encodeRowIds(rowIds), undoLimit({
                    label: 'Delete rows',
                    description: 'Delete rows',
                    modificationType: 'row_delete',
                    targetTable: table,
                    // The rows themselves are the worker's to count (as the
                    // longer DeletedRow[], an upper bound of this shape);
                    // their container and its key are reserved here.
                    deletedRowSnapshots: { columns: [], storageClassPatterns: [], rows: [] }
                })], { ...UNDO_BUDGETED_CALL, guard }, (answer) => ({ ...answer, deletedRowIds: rowIds }));
            }
            if (method === 'insertRow') {
                // Same reason: insertRowWithHistory captures the inserted row's
                // exact post-image inside the insert's own savepoint. The
                // limit reserves the entry's own metadata (buildModification);
                // the row image is what the worker measures. (The reserve used
                // to count the row's values too, on top of the worker's count
                // of them.) The entry's targetRowId copy of the row's identity
                // is not known before the insert; the worker counts it.
                const [table, data, maxEditValueBytes] = args;
                const inserted = await invokeMutation(entry, 'insertRowWithHistory', [
                    table, data, maxEditValueBytes, undoLimit({
                        label: 'Insert row',
                        description: 'Insert row',
                        modificationType: 'row_insert',
                        targetTable: table,
                        // Keys only: the worker counts the identity and image.
                        targetRowId: null,
                        insertedRow: null
                    })
                ], UNDO_BUDGETED_CALL);
                return inserted?.rowId;
            }
            if (method === 'importRows') {
                // Host policy over whatever the page sent, like exportTable's
                // maxExportBytes: the undo limit reserves the entry's own
                // metadata (mirrors insertRow), and the transport budget
                // exists only where the answer crosses a capped frame — the
                // native sidecar. A page cannot lift either.
                const [table, rows, options] = args;
                const rowCount = Array.isArray(rows) ? rows.length : 0;
                const importOptions = {
                    ...(options && typeof options === 'object' ? options : {}),
                    maxUndoSnapshotBytes: undoLimit({
                        label: `Import ${rowCount} rows`,
                        description: `Import ${rowCount} rows into ${table}`,
                        modificationType: 'row_insert',
                        targetTable: table,
                        importedRows: null   // its key; the worker counts the snapshots
                    })
                };
                // The answer carries no row images any more (they stay in the
                // engine), so no transport budget is asked for.
                delete importOptions.maxSnapshotTransportBytes;
                // To the sidecar, rows that name the same columns cross as one
                // JSON text, which SQLite writes with one statement: QuickJS
                // has no JIT, and a row at a time took four times as long. A
                // WebAssembly worker's compiled JavaScript is about as fast a
                // row at a time, and keeps no second copy of the rows' text.
                const request = entry.engine === 'native' ? encodeImportRows(rows, importOptions.maxEditValueBytes) : null;
                const encoded = request !== null && request.rows.length <= MAX_IMPORT_TEXT_UNITS;
                return invokeMutation(entry, 'importRows', [table, encoded ? request : rows, importOptions], UNDO_BUDGETED_CALL);
            }
            if (UNDOABLE_METHODS.has(method)) return invokeMutation(entry, method, args);
            return callWorker(entry, method, args);
        },
        setWebviewMethods(methods) { webviewMethods = methods; },
        async openDatabaseViaDialog() {
            const picked = await bridge.pickDatabase();
            if (!picked) return false;
            // The maxFileSize cap is enforced by the shell inside both open
            // lanes (see bindNativeSidecar / readDatabaseBytes), so the
            // dialog's `size` is not consulted here.
            return openFromPath(picked.path, picked.name);
        },
        async openFromShellPath(path) {
            const name = basename(path) || 'database.db';
            return openFromPath(path, name);
        },
        // REMOVED: openDatabaseFromFile(file). It opened a dropped `File` handle
        // as a path-less WASM database and had no call site anywhere in core/ —
        // dead since it was written, because Tauri handles OS drag-and-drop
        // natively and the page never receives an HTML5 file drop. Drag-to-open
        // now arrives as PATHS through the bridge's onDragDropPaths and goes
        // through openFromShellPath, which dedupes by canonical path, can bind a
        // native sidecar, and leaves the database saveable in place. Restoring a
        // File-handle lane would be a strict downgrade of all three.

        // ---- multi-database surface (consumed by the tab strip and the
        // ---- sidebar's Open Databases overview)

        /** Starts the placeholder in a window that has no database (see start). */
        ensureDatabase,
        /** Every open database, in open order. */
        listDatabases,
        /** The active database's registry id, or null before start(). */
        activeDatabaseId: () => activeId,
        /** Whether the active database has tables that could not be read here once its file is in WAL mode. */
        walHidesTables() {
            const entry = activeEntry();
            return entry?.engine === 'wasm' && entry.leftNativeForTables;
        },
        /**
         * Makes `dbId` active, swapping the viewer's per-database UI state.
         * Resolves false when it was already active (nothing to do); rejects on
         * an unknown id rather than silently picking another database.
         */
        async setActiveDb(dbId) {
            const entry = databases.get(dbId);
            if (!entry) throw new Error(`setActiveDb: unknown database id ${String(dbId)}`);
            if (entry.dbId === activeId) return false;
            await activateEntry(entry, { snapshotOutgoing: true });
            return true;
        },
        /**
         * Closes `dbId`: fails its in-flight calls, terminates its worker or
         * closes its sidecar, drops its UI state, and — if it was the active
         * one — activates another open database (or a fresh empty one when it
         * was the last). Unsaved changes are DISCARDED: the caller is the UI,
         * which prompts first using the `isDirty` flag from listDatabases().
         */
        closeDatabase: closeDatabaseById,

        // The menu/keyboard operations tolerate the no-database state the
        // registry can legitimately land in: `closeDatabase` boots a
        // replacement empty database, and if even THAT fails (a dead WASM
        // runtime) the registry is empty rather than holding a database whose
        // engine is gone. ⌘S and ⌘R must then be quiet no-ops — there is
        // nothing to save or refresh — not a confusing "no database is open"
        // error. `invoke` still throws there, which is correct: the page is
        // asking the engine for something.
        //
        // Answers the same { success, savedAs } contract as exportDb /
        // exportTable / saveFile so the page has one shape to report, plus a
        // `reason` for the two ways nothing gets written. `success:false` is
        // never a failure — a genuine failure REJECTS.
        //
        // The changes asked for before it are part of what the user saves, so
        // it waits for them, a console run included. `onWaiting` is called when
        // it has to. `dbId` names the database Save was asked for, which a switch
        // since then does not change; without it, the active one. `waitForLock`: a
        // Save that another program's lock refuses is finished by itself
        // (waitToSave) and answers `waiting` instead of rejecting.
        async saveToDisk(dbId = null, onWaiting = undefined, { waitForLock = false, asked } = {}) {
            const entry = dbId === null ? activeEntry() : databases.get(dbId) ?? null;
            if (!entry) return { success: false, reason: 'no-database' };
            const loss = asked === undefined ? entry.loss : asked;
            return inTurn(entry, 'save', 'Save', async () => {
                // A database with no file on disk yet (the boot placeholder, a
                // dropped file) goes to the save dialog instead of quietly doing
                // nothing — it is editable, it reports dirty, and the close prompt
                // asks about it, so it must have a way to reach disk.
                if (!entry.currentPath) return saveEntryAs(entry);
                // Retired (its file was replaced underneath the engine): nothing
                // is pending — the history died with the connection — and the
                // engine is gone. ⌘S names the reason and the remedy, never
                // "Saved".
                if (entry.invalidatedError) {
                    return {
                        success: false,
                        reason: 'read-only',
                        savedAs: entry.currentName,
                        message: entry.invalidatedError.message
                    };
                }
                // A read-only database has nothing to commit: every mutation was
                // refused before it reached the engine, so the native COMMIT below
                // would close a transaction that was never opened and report
                // "Saved <file>" for an operation that never happened — on exactly
                // the file where the user most needs to know it did not. Refuse by
                // name instead, quoting the engine's own reason. Export Database
                // still copies it somewhere writable.
                if (entry.connectionInfo.isReadOnly === true) {
                    return {
                        success: false,
                        reason: 'read-only',
                        savedAs: entry.currentName,
                        message: entry.connectionInfo.readOnlyReason
                            ?? `"${entry.currentName}" is open read-only, so there is nothing to save.`
                    };
                }
                try {
                    await saveToDisk(entry, { loss });
                } catch (error) {
                    if (waitForLock && saveLocked(error)) {
                        waitToSave(entry);
                        return { success: false, reason: 'waiting', savedAs: entry.currentName };
                    }
                    if (endSaveWait(entry)) tellSave(entry, 'ended');
                    throw error;
                }
                return { success: true, savedAs: entry.currentName };
            }, onWaiting);
        },
        /** What saveToDisk takes as `asked`, for a Save the user asked for and the page has something to do before. */
        saveAsked(dbId) {
            return databases.get(dbId)?.loss ?? null;
        },
        /** Asks for the unsaved changes of `dbId` again that could not be put back (holdChanges); answers whether that is over. */
        async tryHeldChanges(dbId) {
            const entry = databases.get(dbId);
            if (!entry) return false;
            if (entry.invalidatedError) throw entry.invalidatedError;
            if (entry.held) await tryHeld(entry);
            return !entry.held;
        },
        /** Gives them up, once the user has said so again. */
        async discardHeldChanges(dbId) {
            const entry = databases.get(dbId);
            return entry ? discardHeld(entry) : { discarded: false };
        },
        /** Ends the waiting Save of `dbId`, if it has one: its changes stay unsaved. */
        cancelSave(dbId) {
            const entry = databases.get(dbId);
            if (entry && endSaveWait(entry)) tellSave(entry, 'cancelled');
        },
        /** Keeps a waiting Save of `dbId` from finishing until the returned function is called: while the user is asked whether to close it. */
        holdSave(dbId) {
            const entry = databases.get(dbId);
            if (!entry) return () => {};
            entry.saveHolds++;
            return () => { entry.saveHolds--; };
        },
        /**
         * The page is about to ask for a change of the active database, once a
         * read it needs first is answered (backendApi.updateCell): a Save, undo
         * or redo asked for meanwhile waits for it. The page calls the function
         * this returns as soon as it has asked for the change, or will not.
         */
        changeComing() {
            const entry = activeEntry();
            return entry ? announceChange(entry) : () => {};
        },
        async refreshFromDisk() {
            const entry = activeEntry();
            if (!entry) return;
            const result = await databaseMethods.refreshFile(entry);
            if (result?.cancelled) return result;
            await refreshUi(entry);
        },
        /**
         * ANY open database, not just the active one — this is the app-level
         * "is there unsaved work" question (the quit prompt). A background tab
         * can be dirty, and the edited boot placeholder is retained while being
         * unreachable from the UI, so an active-only answer would let its edits
         * be discarded silently. Per-tab dirty marks come from
         * listDatabases()[].isDirty.
         */
        hasUnsavedChanges: () => [...databases.values()]
            .some(hasUnsavedWork),
        hasCellDraft: (dbId) => databases.get(dbId)?.hasCellDraft === true,
        /** hasUnsavedChanges for one database, before its tab is closed. */
        hasUnsavedWork: (dbId) => databases.has(dbId) && hasUnsavedWork(databases.get(dbId)),
        noteCellDraft(dbId, hasDraft) {
            const entry = databases.get(dbId);
            // Asked on every key, passed on when the answer changes.
            if (!entry || entry.hasCellDraft === hasDraft) return;
            entry.hasCellDraft = hasDraft;
            notifyDatabasesChanged();
        },
        /** Stop the console run in flight; see stopConsoleRun. */
        stopConsoleRun,
        /** Whether a console run is in flight, and whether it can be stopped. */
        consoleRunState: () => (consoleRun === null
            ? { running: false }
            : { running: true, stoppable: consoleRun.engine === 'native' ? typeof bridge.nativeStopConsole === 'function' : consoleRun.words !== null }),
        currentFilename: () => activeEntry()?.currentName ?? null
    };
    const { invoke } = host;
    host.invoke = async (method, args, dbId = null) => {
        const entry = dbId === null ? activeEntry() : databases.get(dbId) ?? null;
        try {
            return await invoke(method, args, dbId);
        } catch (error) {
            const warning = damageWarning(entry, error?.message);
            if (warning === null) throw error;
            throw new Error(`${error.message}. ${warning}`, { cause: error });
        }
    };
    return host;
}
