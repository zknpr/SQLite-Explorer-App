/**
 * SQLite Web Worker for Browser-based Database Operations
 *
 * This worker runs sql.js (SQLite compiled to WebAssembly) in a separate
 * thread to keep the UI responsive. It communicates with the main thread
 * using the same RPC protocol as the VS Code extension.
 *
 * Architecture:
 * - Loads the repository-pinned sql.js fork from self-hosted public assets
 * - Handles RPC messages for database operations
 * - All SQL execution happens in this worker
 */

import { createCellTextDecoder } from '../src/core/cell-text-decoder.ts';
import {
  ANSWER_CONFIRM,
  ANSWER_STOPPED,
  CONSOLE_STOP_WORDS,
  STATEMENT_NONE,
  STATEMENT_READ,
  STATEMENT_WRITE,
  STATEMENT_WRITE_DISCARDS,
  STOP_IF_SAFE,
  STOP_NONE,
  WORD_ANSWER,
  WORD_REQUEST,
  WORD_STATEMENT,
  answerSharedWordsProbe,
  decideConsoleStop,
  isSharedInt32Array,
  messageJoinsKeyOrderRead,
  messageWaitingThatStopsKeyOrderRead,
  pendingWordOf,
  setKeyOrderReading,
  takePendingMessage
} from '../src/core/console-stop.ts';
import { answerFileImage } from '../src/core/file-image.ts';
import {
  assertViewDefinitionSnapshotCurrent,
  assertViewDefinitionStateCurrent,
  assertViewDefinitionIntent,
  assertViewTriggerSnapshotIsMutationSafe,
  assertViewTriggersCompatibleWithColumns,
  buildStoredTriggerValidationSql,
  buildCreateViewTriggerSql,
  buildCreateViewSql,
  extractViewColumnListSql,
  extractViewSelectSql,
  escapeMainViewIdentifier,
  explainIncludesTriggerProgram,
  mapViewTriggerRows,
  VIEW_TRIGGER_SCHEMA_QUERIES,
  normalizeViewSelectSql,
  qualifyMainTriggerTargetSql
} from '../src/core/view-utils.ts';
import {
  assertNoNewBrokenSchemaDependencies,
  captureSchemaDependencySnapshot
} from '../src/core/schema-dependency.ts';
import {
  buildCreateTableSql,
  buildIndexDependencyProbeIndexSql,
  buildIndexDependencyProbeTableSql,
  resolveIndexDependencyColumns
} from '../src/core/schema-ddl.ts';
import {
  assertUsableSqlIdentifier,
  escapeColumnReference,
  escapeIdentifier,
  escapeMainIdentifier,
  validateRowId
} from '../src/core/sql-utils.ts';
import {
  encodeCsvExportCell,
  encodeJsonExportCell,
  encodeSqlExportCell
} from '../src/core/export-encoding.ts';
import {
  csvExportLineSql,
  exportLineReadingOnce,
  jsonExportKeys,
  jsonExportLineSql,
  quoteSemicolonTokenBytes,
  quoteSemicolonTokens,
  resolveSlowExportCells,
  SLOW_EXPORT_CELL_START,
  sqlExportValuesSql
} from '../src/core/export-lines.ts';
import {
  decodeQueryPlan,
  queryPlanRequest,
  prepareReadQuery,
  parseQueryParameters,
  buildReadTransport,
  decodeReadTransport,
  SQL_RESULT_ROWS,
  SQL_MAX_COLUMNS
} from '../src/core/sql-workspace.ts';
import {
  COLUMN_DROP_DEPENDENT_OBJECT_SQL,
  executeSchemaPreservingColumnDrop,
  schemaObjectSqlMentionsColumn
} from '../src/core/column-drop.ts';
import { getActiveFilterValue } from '../src/core/filter-utils.ts';
import {
  applyMergePatch,
  planJsonPatchHistoryReplay,
  parseJsonValueForPatching,
  prepareCellUpdateForStorage
} from '../src/core/json-utils.ts';
import {
  assertStoredCellState,
  buildStoredCellStateProjection,
  buildStoredCellPredicate,
  buildStoredCellWrite,
  parseStoredCellState,
  storedCellStatesEqual,
  CellHistoryConflictError,
  LegacyCellHistoryError
} from '../src/core/cell-history.ts';
import {
  LegacyRowHistoryError,
  RowHistoryConflictError
} from '../src/core/row-history.ts';
import {
  projectDeleteSnapshotBytes,
  projectDeletedRowEntryBytes,
  undoSnapshotBudgetError
} from '../src/core/delete-history.ts';
import {
  assertBatchHistoryFitsUndoBudget,
  assertBatchPriorLimitResult,
  buildBatchHistorySizePreflight,
  buildBatchPriorLimitQueries,
  projectBatchHistoryBytes
} from '../src/core/batch-update.ts';
import {
  assertMutableRecordId,
  assertNoApplicableUpdateTriggerTargetWrites,
  assertNoUntrackedMutationPrograms,
  buildInsertTriggerProbeSql,
  buildRecordIdentityPredicateChunks,
  buildRecordIdentityPredicate,
  buildTableIdentityMap,
  buildUpdateTriggerProbeSql,
  classifyTableIdentity,
  decodePrimaryKeyRecordId,
  encodePrimaryKeyRecordId,
  isPrimaryKeyRecordId,
  isReadOnlyPrimaryKeyRecordId,
  MAIN_TABLE_ROOT_PAGE_SQL,
  parseMainTableRootPage,
  primaryKeyColumnsFromTableInfo,
  replacePrimaryKeyRecordIdValues,
  NOT_RESERVED_SQL,
  TABLE_IDENTITY_METADATA_SQL,
  schemaAnswerJsonSql,
  unresolvableTriggeredRowIdUpdateError
} from '../src/core/row-identity.ts';
import {
  bindableIntegerValue,
  buildExactNumericTextQuery,
  buildRowIdExactRealTextQueries,
  collectRowIdExactRealTexts,
  foldSqliteIdentifier,
  hasUnsafeBigIntAtColumn,
  normalizeIntegerRowsForTransport,
  parseRowIdAliasColumn,
  ROWID_ALIAS_COLUMN_SQL,
  sqliteIdentifiersEqual,
  TABLE_XINFO_WITH_ROWID_ALIAS_SQL,
  ROWID_TABLE_AUTHORITY_SQL
} from '../src/core/integer-utils.ts';
import {
  buildByteFaithfulPrimaryKeyProjection,
  buildCellContainmentQuery,
  containUnrepresentableTextCells,
  decodeRawTextColumns,
  decodeCellContainment,
  DEFAULT_MAX_INLINE_CELL_BYTES,
  DEFAULT_MAX_PAGE_RESPONSE_BYTES,
  encodeByteFaithfulPrimaryKeyRecordId,
  findUnrepresentableTextRows,
  HELPER_METADATA_CHUNK_COLUMNS,
  mergeCellContainmentMetadataRows,
  plainPageFitsContainment,
  prependCellContainmentColumn,
  remapPrimaryKeyContainment,
  remapShadowedRowIdContainment,
  WEBVIEW_CELL_WIRE,
  WEBVIEW_GRID_RESPONSE_HEADROOM_BYTES
} from '../src/core/cell-containment.ts';
import {
  assembleKeysetSelect,
  buildRowIdLookupSelect,
  computeKeysetKey,
  computeKeysetQueryTag,
  keyColumnOrderSql,
  keysetFallbackOrder,
  keysetWalk,
  mintKeysetAnchors,
  ordersBySyntheticRowId,
  primaryKeyCollations,
  resolveKeysetPlan,
  ROW_ID_LOOKUP_ROW,
  rowIdLookupApplies
} from '../src/core/keyset-pagination.ts';
import { buildFilteredSortSelect, readFilteredSort } from '../src/core/filtered-sort.ts';
import { buildFilterConditions } from '../src/core/query-builder.ts';
import { isReadStatement } from '../src/core/read-statement.ts';
import { belongsInSession, endUnusedTransaction, headerMeasure, writesUncounted } from '../src/core/console-session.ts';
import { foreignKeysAsked } from '../src/core/foreign-keys-pragma.ts';
import { normalizeTablePageOptions } from '../src/core/table-pagination.ts';
import {
  decodeCellMetadata,
  DEFAULT_CELL_READ_SESSION_ABSOLUTE_TIMEOUT_MS,
  DEFAULT_CELL_READ_SESSION_IDLE_TIMEOUT_MS,
  MAX_CELL_READ_CHUNK_BYTES,
  normalizeCellReadTimeout,
  normalizeCellTextEncoding,
  validateCellReadTarget,
  validateCellReadWindow
} from '../src/core/cell-read.ts';
import {
  assertCellValueWithinEditLimit,
  assertCellValuesWithinEditLimit,
  assertOversizedCellReplacementExpectation,
  OVERSIZED_CELL_REPLACEMENT_CONFLICT_MESSAGE,
  OversizedCellReplacementRequiredError,
  toCellEditRpcErrorData
} from '../src/core/cell-edit-policy.ts';
import {
  BUFFER_OPEN_CEILING_BYTES,
  decideOpenPlan,
  isWalMarkedHeader,
  SQLITE_HEADER_PROBE_BYTES
} from '../src/core/paged-open.ts';
import {
  buildCappedCountProbeSql,
  buildCountUpperBoundSql,
  PAGED_COUNT_PROBE_MAX_ROWS,
  resolveCappedCount,
  resolvePagedExactCountMaxFileBytes,
  resolveCountUpperBound,
  resolveFileSizeRowUpperBound,
  WITHOUT_ROWID_TABLE_SQL,
  shouldAnswerCountWithUpperBound
} from '../src/core/paged-count.ts';
import { createChunkedReadCache } from '../src/core/chunked-read-cache.ts';
import {
  buildCellPackWrappedQuery,
  cellPackApplies,
  CellPackDecoder
} from '../src/core/cell-pack.ts';
import { plainPageAnswer } from '../src/core/plain-page-answer.ts';
import { moduleCandidatesSql, WASM_ONLY_VIRTUAL_TABLE_MODULES } from '../src/core/virtual-table-modules.ts';
import {
  MAX_PACKED_PAGE_HEAD_BYTES,
  NATIVE_PACKED_PAGE_MAX_CELLS,
  PACKED_PAGE_PREFIX_BYTES,
  packedPageBodyBytes
} from '../core/native/packed-page-frame.js';
// The bulk-import contract shared with the page (parse/map limits) and the
// exact memory estimate the host's ModificationTracker charges an entry — so
// importRows refuses an undo image the tracker could not hold BEFORE the rows
// are released, instead of the tracker evicting history after the fact.
import {
  IMPORT_MAX_CELLS,
  IMPORT_MAX_COLUMNS,
  IMPORT_MAX_ROWS
} from '../src/core/bulk-import.ts';
import {
  assertEncodedImport,
  decodeImportRows,
  IMPORT_COLUMN_NEGATIVE_ZERO,
  IMPORT_COLUMN_SCALED,
  IMPORT_COLUMN_TAGGED,
  IMPORT_SCALE_SHIFT,
  IMPORT_SCALES,
  importRowWidth,
  isEncodedImport
} from '../src/core/import-request.ts';
import { estimateUndoMemoryBytes } from '../src/core/undo-history.ts';
import { encodeRowIds, HISTORY_VALUE_TAG, pushKeyMemberValue } from '../src/core/history-codec.ts';
import { RowsChangedError, ShownRowsNeededError } from '../src/core/rows-changed.ts';
import { assertShownRowsRequest, differencesFromShown } from '../src/core/shown-rows.ts';
import { assertHistoryId, createEngineHistory, hasNumericAffinity, HistoryEntryGoneError, negativeZeroSql } from './engine-history.js';
import { createKeptChanges, MAX_KEPT_HISTORY_BYTES } from './kept-changes.js';

// ============================================================================
// Configuration
// ============================================================================

const SQL_JS_GLUE_URL = './sql-wasm.js';
const SQL_JS_WASM_URL = './sql-wasm.wasm';
const DEFAULT_QUERY_TIMEOUT_MS = 30000;
const MAX_WORKER_ERROR_MESSAGE_LENGTH = 8192;
const PROGRESS_HANDLER_INTERVAL = 1000;
const WEB_DEMO_EXPORT_MAX_BYTES = 16 * 1024 * 1024;
const WEB_DEMO_EXPORT_CHUNK_CHARS = 64 * 1024;
const WEB_DEMO_EXPORT_LIMIT_DESCRIPTION = '16 MiB (16,777,216 bytes)';
// The 16 MiB cap above is policy for the web demo's non-streaming download
// path, not a physical limit -- hosts that move whole DB images another way
// (e.g. the desktop's saveToDisk) may raise it via exportOptions.maxExportBytes.
// This ceiling still bounds every caller: it's a sanity backstop against a
// pathological or malicious request, not a target for any real caller today.
const EXPORT_MAX_BYTES_HARD_CEILING = 1024 * 1024 * 1024;
const SQLITE_MAX_RESULT_COLUMNS = 2000;
// RPC payloads cannot forge this Symbol; only in-worker history restoration
// may bypass the new-value policy for a value that already existed.
const HISTORY_REPLAY_EDIT_TOKEN = Symbol('history-replay-edit');
/**
 * Passed by a caller inside this worker whose own answer is not the result it
 * gets back (updateCell keeps only the row identity), so the result never
 * crosses the transport. A Symbol cannot arrive in an RPC payload.
 */
const ANSWER_STAYS_IN_WORKER = Symbol('answer-stays-in-worker');
/**
 * Passed by engine history's JSON merge path (updateCellBatchWithEngineHistory):
 * the row-at-a-time edit's per-cell states are kept in the engine's TEMP history
 * and never answered to the page.
 */
const HISTORY_STATES_STAY_IN_WORKER = Symbol('history-states-stay-in-worker');

// ============================================================================
// State
// ============================================================================

/**
 * The active sql.js database instance.
 * @type {Object|null}
 */
let db = null;

/**
 * The sql.js module (SQL object).
 * @type {Object|null}
 */
let SQL = null;
/**
 * True once the bounded EXPLAIN QUERY PLAN reader compiled into the vendored
 * sql.js (src/runtime/query-plan.c, exported as
 * `_sqlite_explorer_register_query_plan`) has been armed on this module. Set
 * only by the WASM branch of the engine seam in initializeDatabase; the native
 * sidecar's engine never has the reader (its fork disables loadable
 * extensions), so there the console's EXPLAIN runs SQLite's own statement
 * instead -- see readQueryPlan.
 */
let queryPlanReaderActive = false;
/**
 * The engine's measure of one reply, or null when its transport carries an
 * answer of any size (WebAssembly's structured clone). The native sidecar's
 * frame is capped; its measure returns null when `data` fits that frame and
 * `{ bytes, limitBytes }` when it does not. Set by initializeDatabase.
 */
let measureEngineReply = null;
/**
 * The native engine's reply frame as a CellWireModel (src/core/cell-containment.ts),
 * null on WebAssembly: what a page's cells cost in one JSON frame, where a
 * control character is six bytes. Pages are contained as the WebAssembly
 * worker contains them, and again against this only when that answer does
 * not fit the frame (offerFrameContainment). Set by initializeDatabase.
 */
let frameCellWire = null;
/**
 * The native engine's stop channel for the console run in its frame
 * (core/native/native-host.js consoleStop), null on WebAssembly, whose
 * channel is the run's shared words. Set by initializeDatabase.
 */
let engineConsoleStop = null;
/**
 * Whether the native engine's file still answers
 * (core/native/native-host.js fileAnswers); null on WebAssembly, which reads
 * none. Set by openConnection.
 */
let engineFileAnswers = null;
/** What the host opened the database with (native engine): what openAgain opens it with. */
let openedConfig = null;
/**
 * From the moment openAgain gives the connection up until the file is open
 * again: { settings, writable } of the connection that was. There is no
 * database meanwhile, and the unsaved changes are kept for restoreUnsavedChanges.
 */
let givenUpConnection = null;
/** How often openAgain opened the file again since the host opened it. */
let openedAgain = 0;
/** What setPragma last set of CARRIED_PRAGMAS, where the connection cannot be asked any more. */
const pragmasSet = new Map();
let queryTimeout = DEFAULT_QUERY_TIMEOUT_MS;
let readOnlyMode = false;
/** User-facing explanation when safety policy forces a read-only open. */
let readOnlyReason = null;
/**
 * How the active database is backed: 'memory' (bytes in the WASM-side
 * filesystem — today's buffer path) or 'paged' (page-on-demand reads
 * through host callbacks, optionally with the fork's copy-on-write
 * overlay). Count queries consult this to keep full-table scans bounded
 * on paged storage.
 * @type {'memory' | 'paged'}
 */
let storageMode = 'memory';
/** File size behind the current paged open; 0 for buffer opens. */
let pagedFileSizeBytes = 0;
/**
 * A writable paged export materializes the complete merged database in
 * browser memory. Keep the hard ceiling at the browser buffer-path limit;
 * the page warns before every paged download because the transient peak is
 * still materially larger than the on-disk image.
 */
let pagedExportMaxBytes = BUFFER_OPEN_CEILING_BYTES;
/**
 * Exact-count gate for paged opens; policy and default live in the shared
 * src/core/paged-count.ts module (also consumed by the desktop engine).
 */
let pagedExactCountMaxFileBytes = resolvePagedExactCountMaxFileBytes(undefined);
let cellReadSessionIdleTimeoutMs = DEFAULT_CELL_READ_SESSION_IDLE_TIMEOUT_MS;
let cellReadSessionAbsoluteTimeoutMs = DEFAULT_CELL_READ_SESSION_ABSOLUTE_TIMEOUT_MS;
let activeCellReadSession = null;
/** Set when the current message's close of a cell read session ended the transaction that session began; cleared as each message arrives. */
let cellReadSessionEndedItsTransaction = false;
const closedCellReadSessionIds = new Set();

// ============================================================================
// sql.js Loading
// ============================================================================

/**
 * Load the self-hosted sql.js glue using importScripts.
 * This populates the global `initSqlJs` function.
 */
async function loadSqlJs() {
  if (SQL) return SQL;

  // Import the sql.js script
  importScripts(SQL_JS_GLUE_URL);

  // Initialize sql.js with WASM binary
  // The WASM file will be provided via initializeDatabase call
  return null;
}

/**
 * The sql.js module: its glue imported, then the module instantiated from
 * `wasmBinary` when given, else from the self-hosted file.
 */
async function loadSqlJsModule(wasmBinary) {
  // Load sql.js script
  importScripts(SQL_JS_GLUE_URL);

  // Initialize with WASM binary if provided
  const sqlConfig = {};
  if (wasmBinary) {
    sqlConfig.wasmBinary = wasmBinary;
  } else {
    sqlConfig.locateFile = () => SQL_JS_WASM_URL;
    // Read here and handed to sql.js as bytes, from the same self-hosted
    // file. Given only its URL, sql.js compiles the module from the
    // response as it streams in (WebAssembly.instantiateStreaming), which
    // in the app's WebKit, from the app's own asset protocol, took 15-16
    // ms; reading the same 837 KB and instantiating from the bytes took
    // about 3 (in the app, fresh processes). A WebAssembly open waits on
    // it: it was most of what an open spent past the shell's read. Only
    // in a worker with a location to resolve the file against: a host
    // that runs worker.js without one (the V8 bench harness, the unit
    // tests' vm) keeps sql.js's own loading.
    // A read that fails leaves the loading to sql.js too, which reads
    // the file itself, falls back on its own, and fails the open if it
    // cannot: this is a faster path, never a new way for an open to fail.
    if (typeof fetch === 'function' && typeof self.location?.href === 'string') {
      try {
        const response = await fetch(new URL(SQL_JS_WASM_URL, self.location.href));
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        sqlConfig.wasmBinary = new Uint8Array(await response.arrayBuffer());
      } catch (error) {
        console.warn(`[Worker] Could not read ${SQL_JS_WASM_URL} (${getErrorMessage(error)}); sql.js loads it itself.`);
      }
    }
  }

  const module = await self.initSqlJs(sqlConfig);
  recordSqlJsFailures(module);
  return module;
}

/**
 * What a failed sql.js call knew of its failure, which the Error it throws
 * does not carry: sql.js passes the SQLite result code of every call to
 * Database.prototype.handleError, which throws an Error of the message alone.
 * The wrapper records on that Error (under this symbol, never as `errno`,
 * which other paths read with the native engine's meaning) the code and
 * whether a transaction was still open right after the failure
 * (sqlite3_get_autocommit): whether SQLite kept the transaction or rolled it
 * back. Read by sqliteCodeOf and keyOrderAfterFailure.
 */
const SQLJS_FAILURE = Symbol('sql.js failure');

function recordSqlJsFailures(module) {
  const proto = module?.Database?.prototype;
  if (!proto || typeof proto.handleError !== 'function' || proto.handleError[SQLJS_FAILURE] === true) return;
  const handleError = proto.handleError;
  const recording = function (code) {
    if (code === 0) return null;
    try {
      return handleError.call(this, code);
    } catch (error) {
      // An Error of sql.js's own realm (a test's vm loads sql.js outside it).
      if (typeof error === 'object' && error !== null && Number.isInteger(code)) {
        let transactionOpen = null;
        try {
          transactionOpen = module._sqlite3_get_autocommit(this.db) === 0;
        } catch {
          // Not known: kept as null, which keeps nothing.
        }
        Object.defineProperty(error, SQLJS_FAILURE, { value: { code, transactionOpen }, configurable: true });
      }
      throw error;
    }
  };
  recording[SQLJS_FAILURE] = true;
  proto.handleError = recording;
}

/**
 * The module's load as this worker starts, for its first initializeDatabase
 * to take (null once taken). The page starts a WebAssembly open's worker
 * while the shell reads the file (desktop-host.js openEngineFor), so the
 * worker's script, sql.js's glue, the module's read and its instantiation
 * (11-12 ms of a 60 MB open in the app, all after the shell's 21 ms read)
 * start during the read instead. In the app the module's read still waits
 * for the delivery of a large file's bytes, which come through the same
 * scheme handler. Only where loadSqlJsModule reads the module itself: a
 * worker with a location and fetch. A load that fails is
 * initializeDatabase's to report, as when it loaded the module itself.
 */
let sqlJsLoad = null;
/** Set as initializeDatabase starts: the warm-up below then spares nobody a wait. */
let initializeDatabaseStarted = false;
/**
 * The bytes the open database was made from, exactly as the shell read them, when the
 * page asked to keep them (config.keepImage); null otherwise. Handed back on the page's
 * take when the database closes, let go on its drop (src/core/file-image.ts).
 */
let fileImage = null;

function startSqlJsLoad() {
  if (typeof fetch !== 'function' || typeof self.location?.href !== 'string') return;
  sqlJsLoad = loadSqlJsModule(undefined).then((module) => {
    // A worker the page starts ahead with no database (desktop-host.js
    // spareWorker) waits here: the module's first connection costs it about
    // 4 ms more than the next (JavaScriptCore compiling the code an open runs
    // as it first runs it; jsc shell, a 9 MB and a 60 MB database), spent now
    // on an empty connection, closed at once, while nothing waits for this
    // worker. Not once a database is waiting: the bytes of an open started
    // with its worker usually arrive first.
    if (!initializeDatabaseStarted) {
      try {
        new module.Database().close();
      } catch {
        // Only a head start: the open itself is unchanged.
      }
    }
    return module;
  });
  // Reported by the initializeDatabase that takes it, not as an unhandled rejection.
  sqlJsLoad.catch(() => {});
}

// ============================================================================
// SQL Validation Utilities
// ============================================================================

/**
 * Validate a SQL type definition to ensure it is safe.
 * Allows standard SQLite types and common variants.
 *
 * @param {string} type - The type string to validate (e.g. "INTEGER", "VARCHAR(255)")
 * @throws Error if the type is potentially unsafe
 */
function validateSqlType(type) {
  if (!type || typeof type !== 'string') {
    throw new Error('Invalid SQL type: Type must be a non-empty string');
  }

  // Check for dangerous characters that could be used for injection
  // Disallow: quotes, semicolons, dashes (comments), slashes, asterisks
  if (/['";\-\/\*]/.test(type)) {
     throw new Error(`Invalid SQL type: "${type}" contains potentially unsafe characters`);
  }

  // Strict validation pattern
  // Matches:
  // 1. Start with alphanumeric words/spaces (e.g. "INTEGER", "UNSIGNED INT")
  // 2. Optional: Parentheses with numbers/commas (e.g. "(255)", "(10, 2)")
  // 3. Optional: Trailing alphanumeric words/spaces (e.g. "UNSIGNED")
  const validPattern = /^[a-zA-Z0-9_\s]+(?:\([0-9\s,]+\)[a-zA-Z0-9_\s]*)?$/;

  if (!validPattern.test(type.trim())) {
     throw new Error(`Invalid SQL type: "${type}" does not match allowed format`);
  }
}

/**
 * Format a default value for SQL inclusion, ensuring it is properly escaped.
 *
 * @param {string|number} defaultValue - The default value to format
 * @returns {string} The safely formatted default value expression
 */
function formatDefaultValue(defaultValue) {
  const strValue = String(defaultValue);

  if (strValue.toLowerCase() === 'null') {
    return 'NULL';
  } else if (/^-?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(strValue)) {
    // Strict numeric pattern: optional sign, digits with optional decimal, optional exponent
    // This prevents hex (0x), special values, and other edge cases
    return strValue;
  } else {
    // Standard string literal - escape internal single quotes and wrap in single quotes
    return `'${strValue.replace(/'/g, "''")}'`;
  }
}

let viewSavepointCounter = 0;

function createViewSavepointName(prefix) {
  viewSavepointCounter++;
  return escapeIdentifier(`${prefix}_${viewSavepointCounter}`);
}

function prepareSingleStatement(sql) {
  const boundary = `/*sqlite_explorer_boundary_${crypto.randomUUID().replace(/-/g, '')}*/`;
  const statement = db.prepare(`${sql}\n${boundary}`);
  if (!statement.getSQL().trimEnd().endsWith(boundary)) {
    statement.free();
    throw new Error('Exactly one SQL statement is required');
  }
  return statement;
}

function runSingleStatement(sql) {
  const checkedStatement = prepareSingleStatement(sql);
  checkedStatement.free();
  const statement = db.prepare(sql);
  try {
    statement.run();
  } finally {
    statement.free();
  }
}

/**
 * Append items one push at a time. A spread makes them one call's arguments,
 * which the runtimes cap: V8 near 125,000, the native runtime at 65,535.
 */
function appendAll(target, items) {
  for (const item of items) target.push(item);
  return target;
}

/** Statements one batched call keeps prepared (createStatementCache). */
const MAX_CACHED_STATEMENTS = 32;

/** Engine-history statements a connection keeps prepared between operations (keptHistoryStatements). */
const MAX_KEPT_HISTORY_STATEMENTS = 64;
/**
 * Texts that name what one operation makes and drops (an entry's own TEMP
 * table, the ordered write's view and position table) or a savepoint minted
 * for one operation: used once, never kept.
 */
const ONE_USE_HISTORY_SQL = /__sqlx_h\d|__sqlx_unit|__sqlx_at\b|^\s*(?:SAVEPOINT|RELEASE|ROLLBACK)\b/i;
/** @type {null | {db: object, statements: Array<{sql: string, statement: object, used: number}>, next: number, uses: number}} */
let keptHistoryStatementsState = null;

/**
 * Engine history's statements, prepared once per connection: the TEMP checks,
 * the catalog's reads and writes, an edit's budget read and a row's capture
 * for one table and column list. Prepared afresh, every one-cell edit, delete,
 * insert and replay compiled them all again, and on the native engine each
 * new statement also paid the shim's column probe (a TEMP VIEW made, read and
 * dropped), which the history's own TEMP tables made miss on every operation.
 *
 * What makes a kept statement safe to run later: SQLite recompiles a prepared
 * statement whenever the schema it was compiled against has changed (both
 * engines prepare with sqlite3_prepare_v2 semantics; the native fork measured
 * so), so it always runs against the schema as it is. Nothing a statement
 * checks is skipped: each still runs, every operation. The texts name no
 * value: a value is bound, and unbound again (reset) before the statement is
 * kept. A kept statement that fails is freed, not reset and reused. The
 * statements belong to their connection: another `db` starts an empty set,
 * and closing a connection frees the ones it prepared. Bounded: past
 * MAX_KEPT_HISTORY_STATEMENTS the one used longest ago is freed.
 */
function keptHistoryStatements() {
  // An array searched with ===, not a Map keyed by the text. In the native
  // engine's QuickJS a Map lookup missed the long texts a wide table's
  // operations build: a traced sidecar showed has(sql) false before
  // db.prepare(sql) and true after it, for the same value, so every one-row
  // delete of a 51-column table recompiled its budget read and its capture,
  // and the statement each replaced was never freed. Why the lookup missed is
  // not known (three standalone tjs scripts did not reproduce it).
  if (keptHistoryStatementsState?.db !== db) keptHistoryStatementsState = { db, statements: [], next: 0, uses: 0 };
  const state = keptHistoryStatementsState;
  const { statements } = state;
  const indexOf = (sql) => {
    // From where the last search ended: an operation runs its statements in
    // one order, so a repeated one finds each at its first look.
    const { length } = statements;
    for (let step = 0, index = state.next; step < length; step++, index++) {
      if (index >= length) index = 0;
      if (statements[index].sql === sql) return index;
    }
    return -1;
  };
  return {
    take(sql) {
      const index = indexOf(sql);
      if (index < 0) return undefined;
      state.next = index + 1;
      statements[index].used = ++state.uses;
      return statements[index].statement;
    },
    keep(sql, statement) {
      if (ONE_USE_HISTORY_SQL.test(sql)) return false;
      if (statements.length >= MAX_KEPT_HISTORY_STATEMENTS) {
        const [oldest] = statements.splice(
          statements.reduce((least, entry, index) => (entry.used < statements[least].used ? index : least), 0), 1);
        try {
          oldest.statement.free();
        } catch (error) {
          console.warn('[Worker] Failed to free a kept statement:', getErrorMessage(error));
        }
      }
      statements.push({ sql, statement, used: ++state.uses });
      state.next = statements.length;
      return true;
    },
    drop(sql, statement) {
      const index = indexOf(sql);
      if (index < 0 || statements[index].statement !== statement) return;
      statements.splice(index, 1);
      try {
        statement.free();
      } catch {
        // Its failure is the one being reported.
      }
    }
  };
}

/** createStatementCache over the connection's kept history statements: what engine-history.js uses. */
function createHistoryStatementCache() {
  return createStatementCache(keptHistoryStatements());
}

/**
 * Statements prepared once for one batched call and reused for every row.
 *
 * A batch edit or a history replay runs the same few generated statements
 * once per row, and compiling each one per row was most of the call's time on
 * both engines. On the native engine every `db.exec` also paid the shim's
 * column-name probe (a TEMP VIEW created and dropped, core/native/sqljs-shim.js),
 * which a reused statement pays once. Keyed by SQL text and bounded: generated
 * SQL differs only by the storage classes a row binds, so a few texts recur,
 * and past the bound a statement is compiled for its one use. Valid for the
 * whole call because no caller changes the schema while it holds one; the
 * caller frees it (`free`) before it ends its savepoint.
 */
function createStatementCache(kept = null) {
  // An array searched with ===, not a Map: each row builds its SQL afresh, a
  // Map hashes every new text, and comparing it with the few cached texts
  // costs a fraction of that (the extension's engines measured the same).
  const statements = [];
  const acquire = (sql) => {
    const keptStatement = kept?.take(sql);
    if (keptStatement) return { statement: keptStatement, owned: false, kept: true };
    for (const entry of statements) {
      if (entry.sql === sql) return { statement: entry.statement, owned: false };
    }
    const statement = db.prepare(sql);
    if (kept?.keep(sql, statement)) return { statement, owned: false, kept: true };
    if (statements.length >= MAX_CACHED_STATEMENTS) return { statement, owned: true };
    statements.push({ sql, statement });
    return { statement, owned: false };
  };
  return {
    /** Execute a statement that returns no rows. */
    run(sql, params) {
      const acquired = acquire(sql);
      try {
        acquired.statement.run(params);
      } catch (error) {
        // A kept statement that failed is not trusted to be reset: dropped.
        if (acquired.kept) kept.drop(sql, acquired.statement);
        throw error;
      } finally {
        if (acquired.owned) acquired.statement.free();
      }
    },
    /** Every row's values: what `db.exec(sql, params, config)[0]?.values` holds, or []. */
    rows(sql, params, config) {
      const acquired = acquire(sql);
      const { statement } = acquired;
      let failed = true;
      try {
        statement.bind(params);
        const rows = [];
        while (statement.step()) rows.push(statement.get(null, config));
        failed = false;
        return rows;
      } finally {
        if (acquired.owned) statement.free();
        else if (failed && acquired.kept) kept.drop(sql, statement);
        else statement.reset();
      }
    },
    free() {
      for (const { statement } of statements) {
        try {
          statement.free();
        } catch (error) {
          console.warn('[Worker] Failed to free a cached statement:', getErrorMessage(error));
        }
      }
      statements.length = 0;
    }
  };
}

/**
 * The bound form of every parameter. Paired with `bindPlaceholder()` -- see
 * there: an unsafe BigInt crosses as its decimal text under `CAST(? AS
 * INTEGER)`, and a NUL-bearing string crosses as database-encoded bytes under
 * `CAST(? AS TEXT)`. Applied HERE, on every bind, rather than at each value
 * site, so the shared history builders (src/core/cell-history.ts,
 * row-history.ts), which already wrap TEXT writes and predicates in
 * `CAST(? AS TEXT)` and hand back the raw string, replay a NUL-bearing value
 * exactly as well as a fresh edit stores it.
 */
function normalizeBindParams(params) {
  return params?.map(value => {
    if (requiresTextBlobBinding(value)) return encodeTextForDatabase(value);
    if (typeof value !== 'bigint') return value;
    const numericValue = Number(value);
    return Number.isSafeInteger(numericValue) ? numericValue : value.toString();
  });
}

/**
 * TEXT that cannot survive being bound as a string.
 *
 * sql.js binds every string with `sqlite3_bind_text(..., -1, ...)` -- a
 * NUL-TERMINATED length -- so a value containing a NUL is stored truncated at
 * the first one, with no error: `updateCell(t, 1, c, 'a\0b')` left `'a'` on
 * disk. The native engine binds the same value faithfully, so the two engines
 * disagreed about what the user's data even is. SQLite itself has no problem
 * with the value (its strings carry an explicit length), only the bind path
 * does, so the fix is to route it around that path rather than refuse it.
 *
 * @param {*} value
 * @returns {boolean}
 */
function requiresTextBlobBinding(value) {
  return typeof value === 'string' && value.includes('\0');
}

/**
 * The SQL fragment for a bound VALUE. Paired with `normalizeBindParams()`:
 * both test the same predicates against the same value, and a value position
 * must apply BOTH or neither. (Row-identity predicates deliberately do not:
 * their placeholders come from `buildRecordIdentityPredicate`.)
 *
 * A bigint past int32 binds as a double when safe (normalizeBindParams) and
 * as decimal text when not; the CAST keeps it INTEGER in any column.
 */
function bindPlaceholder(value) {
  if (typeof value === 'bigint' && (value < -2147483648n || value > 2147483647n)) {
    return 'CAST(? AS INTEGER)';
  }
  // `normalizeBindParams` hands a NUL-bearing string over as a BLOB of the
  // database's own text encoding -- the blob bind carries an explicit byte
  // count, so nothing is lost. This CAST is what puts the TEXT storage class
  // back.
  if (requiresTextBlobBinding(value)) return 'CAST(? AS TEXT)';
  return '?';
}

/**
 * Whether a value this worker is about to bind is a negative zero to a column
 * of numeric affinity: the number -0, or text SQLite reads there as a negative
 * number whose value is zero ('-0.0', ' -0e0 ', '-1e-400'). Told from the value
 * alone wherever it can be, since an import asks it of its values (a
 * statement here would cost more than the row's insert):
 *   - text JavaScript reads as a number away from zero is no zero to SQLite
 *     either, whether or not SQLite reads it as a number;
 *   - the rest is read as util.c sqlite3AtoF reads it under a numeric affinity
 *     (the same in 3.54.1 and 3.55.0): spaces (sqlite3Isspace), a minus sign,
 *     digits with at most one point among them and at least one digit, an
 *     exponent with at least one digit, spaces, then the end of the text or its
 *     first NUL, where SQLite stops reading;
 *   - digits that are all zeros are a zero whatever the exponent (also '-0',
 *     which such a column stores as 0 either way); any others are a zero only
 *     where the exponent or their count takes the value below the smallest
 *     REAL, and there, where SQLite's rounding and JavaScript's may part,
 *     SQLite is asked (askSqlite).
 */
function isNegativeZeroToNumericAffinity(value, askSqlite) {
  if (typeof value === 'number') return value === 0 && 1 / value < 0;
  if (typeof value !== 'string') return false;
  if (Math.abs(Number(value)) >= 1e-300) return false;
  let i = 0;
  let c = value.charCodeAt(0);
  while (c === 0x20 || (c >= 0x09 && c <= 0x0d)) c = value.charCodeAt(++i);
  if (c !== 0x2d) return false;
  let digits = 0;
  let nonzero = false;
  c = value.charCodeAt(++i);
  while (c >= 0x30 && c <= 0x39) { digits++; if (c !== 0x30) nonzero = true; c = value.charCodeAt(++i); }
  if (c === 0x2e) {
    c = value.charCodeAt(++i);
    while (c >= 0x30 && c <= 0x39) { digits++; if (c !== 0x30) nonzero = true; c = value.charCodeAt(++i); }
  }
  if (digits === 0) return false;
  if (c === 0x65 || c === 0x45) {
    c = value.charCodeAt(++i);
    if (c === 0x2b || c === 0x2d) c = value.charCodeAt(++i);
    if (!(c >= 0x30 && c <= 0x39)) return false;
    do c = value.charCodeAt(++i); while (c >= 0x30 && c <= 0x39);
  }
  while (c === 0x20 || (c >= 0x09 && c <= 0x0d)) c = value.charCodeAt(++i);
  // charCodeAt past the end is NaN: the end of the text, or its first NUL.
  if (i < value.length && c !== 0) return false;
  return !nonzero || (!(Math.abs(Number(value.slice(0, i))) >= 1e-300) && askSqlite(value));
}

/** SQLite's own answer, for a value bound as the write binds it. */
function sqliteReadsNegativeZero(value) {
  const bound = bindPlaceholder(value).replace('?', '?1');
  return Number(db.exec('SELECT ' + negativeZeroSql(bound), normalizeBindParams([value]))[0]?.values?.[0]?.[0]) === 1;
}

/**
 * What this worker's own writes store for a negative zero. SQLite 3.55 keeps
 * one written to a column of INTEGER, NUMERIC or REAL affinity as REAL -0.0
 * (and refuses it in a STRICT table's INTEGER column), where 3.54 stored
 * INTEGER 0 (REAL 0.0 under REAL affinity). A cell edit, an added row and an
 * import go on storing that, on both engines: -0, and text such a column
 * would turn into a negative zero, is bound as 0. A column of no affinity,
 * TEXT or BLOB keeps the value, and so does a statement the console runs,
 * which is SQLite's own to read. engine-history.js editCells does the same
 * for the page's batch request, and a replay writes what its entry recorded.
 *
 * Only the number -0, and text that starts with a character below '.' (a
 * minus sign, or a space SQLite skips before one), can be one: importRows
 * makes that one comparison itself before it calls this for a value.
 *
 * @returns {(column: string, value: unknown) => unknown}
 */
function negativeZeroFold(table) {
  let declaredTypeOf = null;
  // Each column's answer, for the one operation this serves.
  const numeric = new Map();
  return (column, value) => {
    if (!(typeof value === 'string' ? value < '.' && value !== '' : value === 0 && 1 / value < 0)) return value;
    if (!isNegativeZeroToNumericAffinity(value, sqliteReadsNegativeZero)) return value;
    let answer = numeric.get(column);
    if (answer === undefined) {
      declaredTypeOf ??= factDeclaredColumnTypes(table);
      answer = hasNumericAffinity(declaredTypeOf(column));
      numeric.set(column, answer);
    }
    return answer ? 0 : value;
  };
}

/**
 * Encode `text` into the database's own text encoding, so that
 * `CAST(<blob> AS TEXT)` reproduces it byte for byte. `CAST` reads a blob as
 * text in the DATABASE encoding, not UTF-8, so a UTF-16 database needs UTF-16
 * bytes or the value comes back as mojibake.
 *
 * @param {string} text
 * @returns {Uint8Array}
 */
function encodeTextForDatabase(text) {
  const encoding = normalizeCellTextEncoding(
    db.exec('PRAGMA encoding')[0]?.values?.[0]?.[0]
  );
  if (encoding === 'utf-8') return new TextEncoder().encode(text);
  // JavaScript strings ARE UTF-16 code units, so this is a direct byte
  // serialisation -- lone surrogates included, which matches what SQLite
  // stores for them.
  const littleEndian = encoding === 'utf-16le';
  const bytes = new Uint8Array(text.length * 2);
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    bytes[index * 2] = littleEndian ? unit & 0xff : unit >>> 8;
    bytes[index * 2 + 1] = littleEndian ? unit >>> 8 : unit & 0xff;
  }
  return bytes;
}

function compileSingleStatement(sql) {
  const statement = prepareSingleStatement(sql);
  statement.free();
}

/**
 * Run `operation` under the query deadline (and the cancellation flag).
 * `control`, when given, gets suspendDeadline() and resumeDeadline(): the
 * console lifts the deadline around a write that runs inside an open
 * transaction, because SQLite rolls the whole transaction back when such a
 * write is interrupted (sqlite3_interrupt: "If the interrupted SQL statement
 * is an INSERT, UPDATE, or DELETE that is inside an explicit transaction,
 * then the entire transaction will be rolled back automatically"), and with
 * it every unsaved edit of the session. resumeDeadline starts a fresh budget.
 */
function executeWithProgressHandler(operation, cancellationFlag, control) {
  const watch = watchProgress(cancellationFlag, control, null);
  try {
    return operation();
  } catch (error) {
    watch.fail(error);
  } finally {
    watch.end();
  }
}

/**
 * executeWithProgressHandler for an operation that awaits: the console's, whose
 * statements run on the native runtime's thread pool so its stop can reach it
 * (consoleStopControl). `stop`, when given, is consulted before the deadline:
 * by the progress handler on the WebAssembly engine, and for the reason an
 * operation failed on both, so an interrupt the user asked for never reads as
 * a timeout (a write past its suspended deadline answers errno 9 too).
 */
async function executeWithProgressHandlerAsync(operation, cancellationFlag, control, stop) {
  const watch = watchProgress(cancellationFlag, control, stop);
  try {
    return await operation();
  } catch (error) {
    watch.fail(error);
  } finally {
    watch.end();
  }
}

/** How many runners (watchProgress) have the query deadline armed now. */
let progressWatches = 0;

/**
 * Arm the query deadline (and the cancellation flag, and a console run's stop)
 * for the two runners above. `fail(error)` rethrows an operation's failure as
 * the reason it stopped; `end()` disarms.
 */
function watchProgress(cancellationFlag, control, stop) {
  if (cancellationFlag !== undefined) {
    // The buffer's own tag (isSharedInt32Array), not `instanceof
    // SharedArrayBuffer`: WKWebView keeps that global undefined on an
    // isolated page whose shared memory still crosses to this worker.
    if (!isSharedInt32Array(cancellationFlag) || cancellationFlag.length === 0) {
      throw new Error('Invalid query cancellation flag');
    }
  }
  const isCancelled = () => cancellationFlag !== undefined &&
    Atomics.load(cancellationFlag, 0) !== 0;
  const throwCancellation = () => {
    const error = new Error('Query execution cancelled');
    error.name = 'AbortError';
    throw error;
  };
  if (isCancelled()) throwCancellation();

  let deadline = Date.now() + queryTimeout;
  // Read before the handler below arms the native engine's own deadline, and
  // on the clock that deadline is timed on (monotonic): on Windows the
  // runtime's Date.now() follows the system clock tick, so at the native
  // interrupt it still read up to 2 ms before `deadline` in 8 of 100 measured
  // deadline interrupts, each at least 200.13 ms into a 200 ms deadline.
  let monotonicDeadline = performance.now() + queryTimeout;
  let termination;
  let suspended = false;
  const handler = () => {
    if (stop?.poll() === true) {
      termination = 'stopped';
      return true;
    }
    if (isCancelled()) {
      termination = 'cancelled';
      return true;
    }
    if (suspended || Date.now() < deadline) return false;
    termination = 'timeout';
    return true;
  };
  setProgressHandler(handler);
  progressWatches++;
  if (control) {
    control.suspendDeadline = () => {
      suspended = true;
      // The native engine's deadline is its own (native-host.js arms it with
      // the handler): lift it too.
      if (typeof db.clearQueryDeadline === 'function') db.clearQueryDeadline();
    };
    control.resumeDeadline = () => {
      suspended = false;
      deadline = Date.now() + queryTimeout;
      monotonicDeadline = performance.now() + queryTimeout;
      setProgressHandler(handler);
    };
  }

  return {
    fail(error) {
      if (termination === 'stopped' || stop?.stopped === true) {
        throw error?.name === 'ConsoleStoppedError' ? error : consoleStoppedError();
      }
      // The native engine enforces the same deadline in C (native-host.js) and
      // answers SQLite's interrupt, which no JavaScript callback saw.
      const interruptedAtDeadline = error?.errno === 9 && performance.now() >= monotonicDeadline;
      if (termination === 'timeout' || interruptedAtDeadline) {
        throw new Error(`Query execution timed out after ${queryTimeout}ms`);
      }
      if (termination === 'cancelled' || isCancelled()) throwCancellation();
      throw error;
    },
    end() {
      progressWatches--;
      setProgressHandler(null);
    }
  };
}

/**
 * The handler SQLite calls every PROGRESS_HANDLER_INTERVAL VM instructions on
 * the open connection (watchProgress), or none (null).
 *
 * On sql.js it goes through one function pointer per module, made once, whose
 * callback calls the handler armed now, and is installed and removed with
 * sqlite3_progress_handler itself. sql.js's own Database.progress_handler puts
 * each callback in the WebAssembly table with Emscripten's addFunction, which
 * cannot store a JavaScript function there and so compiles and instantiates a
 * one-function WebAssembly module for it, and removes it on the next call: two
 * of those a console run were about half of a COUNT(*) in JavaScriptCore (62 of
 * 127 us, jsc shell, warm). The callback answers as sql.js's wrapper does: 1
 * (interrupt) when the handler returns true or throws, else 0.
 *
 * The native engine's shim has its own progress_handler (native-host.js arms
 * the runtime's deadline from it) and keeps it.
 */
let progressHandlerNow = null;
let progressHandlerPointer = 0;
let progressHandlerModule = null;
function setProgressHandler(handler) {
  if (typeof SQL?._sqlite3_progress_handler !== 'function' || typeof SQL.addFunction !== 'function' || typeof db?.db !== 'number') {
    if (handler === null) db.progress_handler(null);
    else db.progress_handler(PROGRESS_HANDLER_INTERVAL, handler);
    return;
  }
  if (progressHandlerModule !== SQL) {
    progressHandlerModule = SQL;
    progressHandlerPointer = SQL.addFunction(() => {
      try {
        return progressHandlerNow?.() ? 1 : 0;
      } catch {
        return 1;
      }
    }, 'ii');
  }
  progressHandlerNow = handler;
  if (handler === null) SQL._sqlite3_progress_handler(db.db, 0, 0, 0);
  else SQL._sqlite3_progress_handler(db.db, PROGRESS_HANDLER_INTERVAL, progressHandlerPointer, 0);
}

/**
 * Step a read while SQLite refuses every write on the connection. `read` is
 * synchronous, so no other request sees the flag, and callers put the
 * deadline handler inside it so the flag is restored after a timeout.
 */
function readRefusingWrites(read) {
  // The native engine's sql.js shim holds the flag itself: its column-name
  // probe writes a TEMP VIEW, and it lifts query_only for that DDL only when
  // it armed the flag (core/native/sqljs-shim.js). sql.js has no such probe.
  if (typeof db.readRefusingWrites === 'function') return db.readRefusingWrites(read);
  const queryOnly = Number(db.exec('PRAGMA query_only')[0]?.values[0]?.[0]) === 1;
  if (!queryOnly) db.exec('PRAGMA query_only = ON');
  try {
    return read();
  } finally {
    if (!queryOnly) db.exec('PRAGMA query_only = OFF');
  }
}

/** readRefusingWrites for a read that awaits (the console's): the boundary holds until it settles. */
async function readRefusingWritesAsync(read) {
  if (typeof db.readRefusingWritesAsync === 'function') return db.readRefusingWritesAsync(read);
  const queryOnly = Number(db.exec('PRAGMA query_only')[0]?.values[0]?.[0]) === 1;
  if (!queryOnly) db.exec('PRAGMA query_only = ON');
  try {
    return await read();
  } finally {
    if (!queryOnly) db.exec('PRAGMA query_only = OFF');
  }
}

/**
 * What a stopped console run reports; consoleStopControl's `stopped` says it
 * was the user's. `before`: the statement the run stopped ahead of, when it
 * stopped between two statements and interrupted nothing.
 */
function consoleStoppedError(before) {
  const error = new Error(before === undefined ? 'Stopped' : `Stopped before statement ${before}`);
  error.name = 'ConsoleStoppedError';
  if (before !== undefined) error.before = before;
  return error;
}

/**
 * The console run's stop channel (src/core/console-stop.ts), or null when it
 * has none. Natively it is the sidecar's (core/native/native-host.js): the
 * statement runs on the runtime's thread pool with `signal`, and the sidecar
 * decides a stop out of band, as the request arrives, from what `publish`
 * said of the statement. On WebAssembly it is the run's shared words: sql.js
 * blocks this worker while a statement steps, so the progress handler polls
 * them (`poll`) and decides here. Either way `stopped` is true once a stop was
 * granted, and the run ends at the next check, before any further statement.
 */
function consoleStopControl(cancellationFlag) {
  const native = engineConsoleStop?.() ?? null;
  if (native) return native;
  if (!isSharedInt32Array(cancellationFlag) || cancellationFlag.length < CONSOLE_STOP_WORDS) return null;
  const words = cancellationFlag;
  let statement = STATEMENT_NONE;
  let stopped = false;
  return {
    signal: undefined,
    get stopped() { return stopped; },
    /** A stop was asked for (and not yet answered with a question) or granted. */
    pending() { return stopped || Atomics.load(words, WORD_REQUEST) !== STOP_NONE; },
    publish(statementClass) {
      statement = statementClass;
      Atomics.store(words, WORD_STATEMENT, statementClass);
    },
    poll() {
      if (stopped) return true;
      const decision = decideConsoleStop(Atomics.load(words, WORD_REQUEST), statement);
      if (decision === 'stop') {
        stopped = true;
        Atomics.store(words, WORD_ANSWER, ANSWER_STOPPED);
        return true;
      }
      // Answered once per request: the page's next request is the user's.
      if (decision === 'confirm' && Atomics.compareExchange(words, WORD_REQUEST, STOP_IF_SAFE, STOP_NONE) === STOP_IF_SAFE) {
        Atomics.store(words, WORD_ANSWER, ANSWER_CONFIRM);
      }
      return false;
    }
  };
}

function querySingleStatement(sql, cancellationFlag) {
  return readRefusingWrites(() => executeWithProgressHandler(() => {
    const sourceStatement = prepareSingleStatement(sql);
    const headers = sourceStatement.getColumnNames();
    sourceStatement.free();
    const transportQuery = buildExactNumericTextQuery(sql, headers.length);
    const statement = prepareSingleStatement(transportQuery.sql);
    const sourceRows = [];
    try {
      while (statement.step()) {
        sourceRows.push(statement.get(null, { useBigInt: true }));
      }
      const { rows, exactIntegerTexts } = normalizeIntegerRowsForTransport(
        sourceRows,
        transportQuery.valueColumnCount
      );
      return { headers, rows, exactIntegerTexts };
    } finally {
      statement.free();
    }
  }, cancellationFlag));
}

function resolveGlobalFilterColumns(columns, globalFilterColumns) {
  if (globalFilterColumns != null) return globalFilterColumns;

  const fallbackColumns = columns ?? [];
  // Only the leading rowid that this worker prepends for table identity is
  // synthetic. An explicitly supplied list may legitimately name a declared
  // column "rowid" and must be trusted verbatim.
  return fallbackColumns[0] === 'rowid' ? fallbackColumns.slice(1) : fallbackColumns;
}

function safeRollbackSavepoint(savepointName, context) {
  try {
    runSingleStatement(`ROLLBACK TO ${savepointName}`);
    runSingleStatement(`RELEASE ${savepointName}`);
  } catch (rollbackError) {
    console.warn(
      `Failed to rollback savepoint (${context}):`,
      getErrorMessage(rollbackError)
    );
  }
}

function rememberClosedCellReadSession(sessionId) {
  closedCellReadSessionIds.add(sessionId);
  while (closedCellReadSessionIds.size > 64) {
    closedCellReadSessionIds.delete(closedCellReadSessionIds.values().next().value);
  }
}

function rollbackAndReleaseCellReadSavepoint(savepointName) {
  // SQLite ends the whole transaction with some failures (an I/O error in the
  // session's own read), the savepoint and its snapshot with it. That is no
  // damaged bracket: the database stays open.
  if (connectionInTransaction() === false) return;
  runSingleStatement(`ROLLBACK TO ${savepointName}`);
  runSingleStatement(`RELEASE ${savepointName}`);
}

function closeActiveCellReadSession(expectedSessionId) {
  const session = activeCellReadSession;
  if (!session) return false;
  if (expectedSessionId !== undefined && session.sessionId !== expectedSessionId) return false;

  activeCellReadSession = null;
  rememberClosedCellReadSession(session.sessionId);
  if (session.expiryTimer !== undefined) clearTimeout(session.expiryTimer);
  try {
    runSingleStatement(`RELEASE ${session.savepointName}`);
  } catch (releaseError) {
    try {
      rollbackAndReleaseCellReadSavepoint(session.savepointName);
    } catch (rollbackError) {
      // Closing the only connection is the final fail-closed release mechanism:
      // a damaged bracket must never retain a snapshot indefinitely.
      const cleanupErrors = [releaseError, rollbackError];
      try {
        db?.close();
      } catch (closeError) {
        cleanupErrors.push(closeError);
      } finally {
        db = null;
      }
      throw new AggregateError(
        cleanupErrors,
        'Cell read snapshot cleanup failed; the owning web database was closed'
      );
    }
  }
  // The transaction this session's own SAVEPOINT began has just ended, and
  // only the session's reads ran in it (assertCellReadSessionAllowsMethod):
  // it wrote nothing, so the key order read before it holds (onmessage).
  if (session.beganTransaction && connectionInTransaction() === false) cellReadSessionEndedItsTransaction = true;
  return true;
}

function scheduleCellReadSessionExpiry(session) {
  if (session.expiryTimer !== undefined) clearTimeout(session.expiryTimer);
  session.expiresAt = Math.min(
    session.absoluteExpiresAt,
    session.lastAccessAt + cellReadSessionIdleTimeoutMs
  );
  session.expiryTimer = setTimeout(() => {
    try {
      closeActiveCellReadSession(session.sessionId);
    } catch (error) {
      console.error('[Worker] Failed to expire cell read session:', getErrorMessage(error));
    }
  }, Math.max(1, session.expiresAt - Date.now()));
}

async function resolveCellReadSqlTarget(target) {
  validateCellReadTarget(target);
  const identity = await resolveTableIdentity(target.table);
  assertPrimaryKeyOrder(target.table, identity, 'read a cell of', false);
  const predicate = buildRecordIdentityPredicate(target.rowId, identity);
  return {
    table: target.table,
    column: target.column,
    predicateSql: predicate.sql,
    predicateParams: predicate.params
  };
}

function buildMainCellMetadataQuery(target) {
  const column = escapeColumnReference(target.column);
  return {
    sql:
      `SELECT typeof(${column}), ` +
      `CASE WHEN ${column} IS NULL THEN 0 ELSE length(CAST(${column} AS BLOB)) END ` +
      `FROM ${escapeMainIdentifier(target.table)} ` +
      `WHERE ${target.predicateSql} LIMIT 2`,
    params: target.predicateParams
  };
}

function buildMainCellChunkQuery(target) {
  const column = escapeColumnReference(target.column);
  return {
    // Offsets are bytes in SQLite's database encoding, so cast before substr.
    sql:
      `SELECT substr(CAST(${column} AS BLOB), ? + 1, ?) ` +
      `FROM ${escapeMainIdentifier(target.table)} ` +
      `WHERE ${target.predicateSql} LIMIT 2`,
    params: target.predicateParams
  };
}

function getCellTextEncoding() {
  return normalizeCellTextEncoding(db.exec('PRAGMA encoding')[0]?.values?.[0]?.[0]);
}

/** Per open database: whether the runtime's cell helpers are callable. */
const cellHelperDatabases = new WeakMap();
/** Per open database: the heap packed grid rows are read from, or false. */
const gridRowPackHeaps = new WeakMap();

/**
 * The sql.js heap and C column readers that packed grid rows are read through
 * in place (readPackedRows), when this engine has them: the WebAssembly
 * runtime exports its heap view and a statement pointer accessor, as the
 * extension's engine reads them. The native engine has neither, and decoding
 * the packed bytes in its interpreter measured no faster than its binding
 * building the helper rows (116 against 101 ms for a 5,000-row, 51-column
 * page), so its pages keep the helper transport.
 */
function gridRowPackHeap() {
  let heap = gridRowPackHeaps.get(db);
  if (heap === undefined) {
    heap = probeGridRowPack();
    gridRowPackHeaps.set(db, heap);
  }
  return heap || undefined;
}

function probeGridRowPack() {
  const module = SQL;
  if (
    !(module?.HEAPU8 instanceof Uint8Array)
    || ['_sqlite3_column_count', '_sqlite3_column_type', '_sqlite3_column_blob', '_sqlite3_column_bytes', '_sqlite3_sql', 'UTF8ToString']
      .some(name => typeof module[name] !== 'function')
  ) {
    return false;
  }
  const sql = 'SELECT sqlite_explorer_cell_pack(1, 1, 2)';
  let probe;
  try {
    probe = db.prepare(sql);
    const pointer = probe.sqliteExplorerPointer?.();
    if (typeof pointer !== 'number' || module.UTF8ToString(module._sqlite3_sql(pointer)) !== sql) return false;
    // SQLITE_BLOB
    if (!probe.step() || module._sqlite3_column_type(pointer, 0) !== 4) return false;
    return { module };
  } catch (error) {
    console.warn('[Worker] Packed grid pages are unavailable; table pages use the cell helpers:', getErrorMessage(error));
    return false;
  } finally {
    probe?.free();
  }
}

/**
 * Step a packed page statement and decode each row from the heap while its
 * column BLOBs are still valid, so no row gets a copied backing store.
 *
 * With `plainPage` (startPlainPage's options), rows are read as a plain page
 * instead (cell-pack.ts readPlainRow: their cells into columns, a copy of
 * their bytes kept) for as long as every one is plain. Returns `{ page }` when all were, with the
 * decoder still holding the copies (decodeKeptRows gives the rows if the
 * caller declines the page), and `{ rows }` otherwise: from the first row
 * that is not, every row is decodeRow's, the rows before it from their
 * copies.
 */
function readPackedRows(sql, params, heap, decoder, plainPage) {
  const { module } = heap;
  const statement = db.prepare(sql, params);
  try {
    const pointer = statement.sqliteExplorerPointer?.();
    if (typeof pointer !== 'number' || module.UTF8ToString(module._sqlite3_sql(pointer)) !== sql) {
      throw new Error('Packed page statement pointer does not name the prepared page statement');
    }
    if (module._sqlite3_column_count(pointer) !== decoder.chunkCount) {
      throw new Error('Packed page statement does not have one column per value chunk');
    }
    const starts = new Array(decoder.chunkCount);
    const lengths = new Array(decoder.chunkCount);
    let bytes = module.HEAPU8;
    let view = new DataView(bytes.buffer);
    const rows = [];
    let plain = plainPage !== undefined;
    if (plain) decoder.startPlainPage(plainPage);
    while (statement.step()) {
      for (let chunk = 0; chunk < decoder.chunkCount; chunk++) {
        // SQLITE_BLOB; sqlite3_column_blob before sqlite3_column_bytes.
        if (module._sqlite3_column_type(pointer, chunk) !== 4) {
          throw new Error(`Packed page row ${rows.length}, chunk ${chunk} is not a BLOB`);
        }
        starts[chunk] = module._sqlite3_column_blob(pointer, chunk) >>> 0;
        lengths[chunk] = module._sqlite3_column_bytes(pointer, chunk);
      }
      // A step can grow the memory, which detaches the previous view's
      // buffer; the glue then exports a view of the new one.
      if (module.HEAPU8 !== bytes) {
        bytes = module.HEAPU8;
        view = new DataView(bytes.buffer);
      }
      if (plain) {
        if (decoder.readPlainRow(bytes, view, starts, lengths)) continue;
        appendAll(rows, decoder.decodeKeptRows());
        plain = false;
      }
      rows.push(decoder.decodeRow(bytes, view, starts, lengths, rows.length));
    }
    if (plain) {
      const page = decoder.finishPlainPage();
      if (page) return { page };
      appendAll(rows, decoder.decodeKeptRows());
    }
    return { rows };
  } finally {
    statement.free();
  }
}
/** Per open database: whether the runtime has sqlite_explorer_like_any. */
const likeAnyDatabases = new WeakMap();

/** Whether a global filter can call sqlite_explorer_like_any: the cell helpers' UTF-8 rule, then a probe. */
function likeAnyApplies() {
  if (!cellHelpersApply()) return false;
  let available = likeAnyDatabases.get(db);
  if (available === undefined) {
    try {
      db.exec("SELECT sqlite_explorer_like_any('a', 'A')");
      available = true;
    } catch (error) {
      available = false;
      console.warn("[Worker] The runtime's filter function is unavailable; filters use one LIKE per column:", getErrorMessage(error));
    }
    likeAnyDatabases.set(db, available);
  }
  return available;
}

/** Filters for a page or count, as the extension's engines build them. */
function buildDemoFilterConditions(filters, globalFilter, columns, globalFilterColumns) {
  const globalFilterActive = getActiveFilterValue(globalFilter) !== undefined;
  return buildFilterConditions(
    // An entry without a column name has never filtered anything.
    (filters ?? []).filter(filter => filter.column),
    globalFilter,
    globalFilterActive ? resolveGlobalFilterColumns(columns, globalFilterColumns) : [],
    { likeAny: globalFilterActive && likeAnyApplies() }
  );
}
const cellHelperEncodingLogged = new WeakSet();

/**
 * The cell helpers read TEXT as stored, which is UTF-8 only in a UTF-8
 * database. Missing helpers and another encoding are logged once per database.
 */
function cellHelpersApply(textEncoding) {
  let available = cellHelperDatabases.get(db);
  if (available === undefined) {
    try {
      db.exec('SELECT sqlite_explorer_cell_preview(NULL, 0, 0)');
      available = true;
    } catch (error) {
      available = false;
      console.warn('[Worker] Grid cell helpers are unavailable; table pages use SQL containment:', getErrorMessage(error));
    }
    cellHelperDatabases.set(db, available);
  }
  if (!available) return false;
  const encoding = textEncoding ?? getCellTextEncoding();
  if (encoding === 'utf-8') return true;
  if (!cellHelperEncodingLogged.has(db)) {
    cellHelperEncodingLogged.add(db);
    console.warn(`[Worker] Grid cell helpers read UTF-8 only; this ${encoding} database's table pages use SQL containment`);
  }
  return false;
}

function queryCellMetadata(target, sqlTarget) {
  const query = buildMainCellMetadataQuery(sqlTarget);
  const result = db.exec(
    query.sql,
    normalizeBindParams(query.params),
    { useBigInt: true }
  );
  return decodeCellMetadata(result[0]?.values ?? [], getCellTextEncoding(), target);
}

async function getCellMetadata(target) {
  if (!db) throw new Error('No database initialized');
  const sqlTarget = await resolveCellReadSqlTarget(target);
  return queryCellMetadata(target, sqlTarget);
}

async function openCellReadSession(target) {
  if (!db) throw new Error('No database initialized');
  if (activeCellReadSession) {
    throw new Error('At most one web cell read session may be open');
  }
  const sqlTarget = await resolveCellReadSqlTarget(target);
  const savepointName = createViewSavepointName('sp_cell_read');
  // Whether this savepoint begins the transaction, which the session's close
  // then ends (closeActiveCellReadSession).
  const beganTransaction = connectionInTransaction() === false;
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    // This first read fixes sql.js's connection snapshot before returning.
    const metadata = queryCellMetadata(target, sqlTarget);
    const now = Date.now();
    const session = {
      sessionId: crypto.randomUUID(),
      target,
      sqlTarget,
      metadata,
      savepointName,
      beganTransaction,
      lastAccessAt: now,
      absoluteExpiresAt: now + cellReadSessionAbsoluteTimeoutMs,
      expiresAt: now + cellReadSessionIdleTimeoutMs,
      expiryTimer: undefined,
      nextOffset: 0,
      window: undefined
    };
    activeCellReadSession = session;
    scheduleCellReadSessionExpiry(session);
    return {
      sessionId: session.sessionId,
      metadata,
      expiresAt: session.expiresAt
    };
  } catch (error) {
    try {
      rollbackAndReleaseCellReadSavepoint(savepointName);
    } catch (cleanupError) {
      const cleanupErrors = [error, cleanupError];
      try {
        db?.close();
      } catch (closeError) {
        cleanupErrors.push(closeError);
      } finally {
        db = null;
      }
      throw new AggregateError(
        cleanupErrors,
        'Cell read session open failed; the owning web database was closed'
      );
    }
    throw error;
  }
}

/** What readCellChunk keeps of a value read from end to end: at most this much, while its session is open. */
const CELL_READ_WINDOW_BYTES = 8 * MAX_CELL_READ_CHUNK_BYTES;

async function readCellChunk(sessionId, byteOffset, maxBytes) {
  validateCellReadWindow(byteOffset, maxBytes);
  const session = activeCellReadSession;
  if (!session || session.sessionId !== sessionId) {
    throw new Error(
      closedCellReadSessionIds.has(sessionId)
        ? `Cell read session ${sessionId} is closed or expired`
        : `Unknown cell read session: ${String(sessionId)}`
    );
  }
  if (Date.now() >= session.expiresAt) {
    closeActiveCellReadSession(sessionId);
    throw new Error(`Cell read session ${sessionId} is closed or expired`);
  }
  // Each query makes SQLite load the whole value again. A chunk that begins
  // where the last one ended (Save Full, Load more) therefore reads
  // CELL_READ_WINDOW_BYTES, and the chunks after it come from those: the
  // session's snapshot does not change, and its close lets go of them.
  const { window } = session;
  const goesOn = byteOffset > 0 && byteOffset === session.nextOffset;
  session.nextOffset = Math.min(byteOffset + maxBytes, session.metadata.byteLength);
  if (window && byteOffset >= window.byteOffset && session.nextOffset <= window.byteOffset + window.bytes.byteLength
    && byteOffset < session.nextOffset) {
    return cellChunkAnswer(session, byteOffset, window.bytes.subarray(byteOffset - window.byteOffset, session.nextOffset - window.byteOffset));
  }
  const query = buildMainCellChunkQuery(session.sqlTarget);
  const result = db.exec(
    query.sql,
    normalizeBindParams([byteOffset, goesOn ? Math.max(maxBytes, CELL_READ_WINDOW_BYTES) : maxBytes, ...query.params])
  );
  const rows = result[0]?.values ?? [];
  if (rows.length !== 1) {
    throw new Error(
      rows.length === 0
        ? `Cell ${session.target.table}.${session.target.column} no longer exists in its snapshot`
        : `Cell ${session.target.table}.${session.target.column} matched more than one row`
    );
  }
  const value = rows[0][0];
  const bytes = value === null ? new Uint8Array(0) : value;
  if (!(bytes instanceof Uint8Array)) {
    throw new Error(
      `SQLite returned a non-BLOB chunk for ${session.target.table}.${session.target.column}`
    );
  }
  if (goesOn) session.window = { byteOffset, bytes };
  return cellChunkAnswer(session, byteOffset, bytes.subarray(0, maxBytes));
}

function cellChunkAnswer(session, byteOffset, bytes) {
  session.lastAccessAt = Date.now();
  scheduleCellReadSessionExpiry(session);
  return {
    byteOffset,
    bytes: bytes.slice(),
    done: byteOffset + bytes.byteLength >= session.metadata.byteLength
  };
}

async function closeCellReadSession(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new Error('Cell read session id is required');
  }
  if (!closeActiveCellReadSession(sessionId) && !closedCellReadSessionIds.has(sessionId)) {
    throw new Error(`Unknown cell read session: ${sessionId}`);
  }
}

function assertCellReadSessionAllowsMethod(targetMethod) {
  if (
    activeCellReadSession &&
    !['readCellChunk', 'closeCellReadSession', 'initializeDatabase', 'startKeyOrderRead', 'restoreUnsavedChanges'].includes(targetMethod)
  ) {
    throw new Error('A cell read snapshot is active; close it before another database operation');
  }
}

if (import.meta.env.DESKTOP_NATIVE_ENGINE) {
  // native-host.js runConsoleInFrame meets this guard before the console's
  // session BEGIN, as the host's own BEGIN (a runQuery) met it.
  self.__sqliteExplorerAssertMethodAllowed = assertCellReadSessionAllowsMethod;
  // native-host.js readBeganSession: whether the open transaction is one the cell read session's savepoint began.
  self.__sqliteExplorerReadBeganTransaction = () => activeCellReadSession?.beganTransaction === true;
}

// ============================================================================
// Database Operations
// ============================================================================

/**
 * True for File-like handles posted by the demo page. Duck-typed rather
 * than `instanceof File` so the unit harness can drive this path with a
 * stub File class from outside the worker realm.
 *
 * @param {unknown} candidate
 * @returns {candidate is File}
 */
function isFileLike(candidate) {
  return !!candidate
    && typeof candidate === 'object'
    && typeof (/** @type {File} */ (candidate).slice) === 'function'
    && typeof (/** @type {File} */ (candidate).size) === 'number';
}

/**
 * Host I/O adapter shared by both paged database variants: serves absolute-
 * offset reads of the File through FileReaderSync. Blob.slice clamps overhangs,
 * so reads at EOF come back short — the paged VFS zero-fills and reports
 * the short read to SQLite per the VFS contract. The size is pinned at
 * open time: Chromium invalidates a File snapshot whose backing file
 * changes on disk, making later reads throw, which the VFS surfaces as
 * an I/O error rather than serving torn pages.
 *
 * Reads go through the shared chunked read cache
 * (src/core/chunked-read-cache.ts): the flat FileReaderSync per-call cost
 * dominates per-4KB-page reads, so SQLite's page requests are coalesced
 * into 64KiB host reads. The cache is created per open (this function is
 * called once per initializeDatabase) and dropped with the handle.
 *
 * @param {File} file
 * @param {FileReaderSync} reader
 */
function createFileHostIo(file, reader) {
  const size = file.size;
  const read = createChunkedReadCache((offset, length) => new Uint8Array(
    reader.readAsArrayBuffer(file.slice(offset, offset + length))
  ));
  return {
    size: () => size,
    read
  };
}

/**
 * Resolve optional open-routing limit overrides from the init config.
 * Bounds tuning is compile-time (src/core/paged-open.ts); these exist so
 * tests can exercise the ladder without multi-GB fixtures.
 *
 * @param {Object} config
 * @returns {{pagedThresholdBytes?: number, bufferCeilingBytes?: number}}
 */
function resolveOpenLimits(config) {
  const limits = {};
  if (config.pagedOpenThresholdBytes !== undefined) {
    limits.pagedThresholdBytes = config.pagedOpenThresholdBytes;
  }
  if (config.bufferOpenCeilingBytes !== undefined) {
    limits.bufferCeilingBytes = config.bufferOpenCeilingBytes;
  }
  return limits;
}

/**
 * Resolve the hard merged-image download ceiling. The override is internal
 * test plumbing; production stays pinned to the measured browser ArrayBuffer
 * ceiling and callers cannot raise it beyond that bound.
 *
 * @param {unknown} value
 * @returns {number}
 */
function resolvePagedExportMaxBytes(value) {
  if (value === undefined) return BUFFER_OPEN_CEILING_BYTES;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error('pagedExportMaxBytes must be a positive safe integer');
  }
  if (value > BUFFER_OPEN_CEILING_BYTES) {
    throw new Error(
      `pagedExportMaxBytes must not exceed ${BUFFER_OPEN_CEILING_BYTES} bytes`
    );
  }
  return value;
}

/** Preserve and bound messages from worker, VM, browser, and SQLite realms. */
function getErrorMessage(error) {
  let message = 'Unknown error';
  try {
    message = error
      && typeof error === 'object'
      && typeof error.message === 'string'
      && error.message
      ? error.message
      : String(error);
  } catch {
    // A response still needs a safe scalar when coercion itself is hostile.
  }
  if (!message) message = 'Unknown error';
  if (message.length <= MAX_WORKER_ERROR_MESSAGE_LENGTH) return message;
  return message.slice(0, MAX_WORKER_ERROR_MESSAGE_LENGTH)
    + `... [truncated from ${message.length} characters]`;
}

/**
 * Initialize a new database from binary content or a File handle.
 *
 * @param {string} filename - Display name for the database
 * @param {Object} config - Configuration object
 * @param {Uint8Array} [config.content] - SQLite database binary content
 * @param {File} [config.file] - Database file handle; opens page-on-demand
 *   with a copy-on-write overlay when large and the runtime supports it,
 *   otherwise degrades through read-only paging to the buffer path
 * @param {Uint8Array} [config.wasmBinary] - Optional WASM binary
 * @returns {Promise<Object>} Database handle info
 */
async function initializeDatabase(filename, config) {
  initializeDatabaseStarted = true;
  // A new connection keeps only the image it is opened from, and only if asked.
  if (!import.meta.env.DESKTOP_NATIVE_ENGINE) fileImage = null;
  keptChanges?.emptied();
  if (import.meta.env.DESKTOP_NATIVE_ENGINE) {
    givenUpConnection = null;
    openedAgain = 0;
    pragmasSet.clear();
    openedConfig = config;
  }
  return openConnection(config);
}

/**
 * Closes the connection there is and opens one as `config` says, with nothing
 * of the other's on it. The methods that come here are the shell's
 * OPENING_METHODS (native.rs). `again` (native engine, openAgain): it stands in for
 * that one, so the unsaved changes kept beside it are not given up, and it
 * must reach the same file.
 */
async function openConnection(config, again = false) {
  // Close existing database
  closeActiveCellReadSession();
  if (db) {
    db.close();
    db = null;
  }

  queryTimeout = Number.isFinite(config.queryTimeout) && config.queryTimeout > 0
    ? config.queryTimeout
    : DEFAULT_QUERY_TIMEOUT_MS;
  readOnlyMode = config.readOnlyMode === true;
  readOnlyReason = null;
  storageMode = 'memory';
  pagedFileSizeBytes = 0;
  pagedExportMaxBytes = resolvePagedExportMaxBytes(config.pagedExportMaxBytes);
  pagedExactCountMaxFileBytes = resolvePagedExactCountMaxFileBytes(
    config.pagedExactCountMaxFileBytes
  );
  cellReadSessionIdleTimeoutMs = normalizeCellReadTimeout(
    config.cellReadSessionIdleTimeoutMs,
    DEFAULT_CELL_READ_SESSION_IDLE_TIMEOUT_MS
  );
  cellReadSessionAbsoluteTimeoutMs = normalizeCellReadTimeout(
    config.cellReadSessionAbsoluteTimeoutMs,
    DEFAULT_CELL_READ_SESSION_ABSOLUTE_TIMEOUT_MS
  );
  closedCellReadSessionIds.clear();

  // ENGINE SEAM. Exactly one of the two branches below survives into any
  // given bundle; esbuild's define-driven dead-code elimination removes the
  // other. Every WASM build (bundleWebDemoWorker in scripts/build.mjs and the
  // worker unit tests' mirrored esbuild configs) defines
  // `import.meta.env.DESKTOP_NATIVE_ENGINE` as false, which folds this whole
  // `if` away and keeps those bundles BYTE-IDENTICAL to the pre-seam output —
  // a build gate, enforced by web_demo_worker.test.ts's freshness hash. The
  // desktop-native sidecar bundle (bundleDesktopNativeWorker) defines it true
  // and `inject`s core/native/native-engine-inject.js, which binds the free
  // identifier `__desktopNativeCreateEngine` to the sidecar's engine factory
  // (a tjs:sqlite-backed sql.js shim bound to the argv-designated file). The
  // rest of this file runs unchanged against whichever engine the branch
  // produced.
  measureEngineReply = null;
  frameCellWire = null;
  engineConsoleStop = null;
  engineFileAnswers = null;
  if (import.meta.env.DESKTOP_NATIVE_ENGINE) {
    let measureReply;
    let engineCellWire;
    let consoleStop;
    let fileAnswers;
    ({ SQL, db, measureReply, cellWire: engineCellWire, consoleStop, fileAnswers } = await __desktopNativeCreateEngine(config, again));
    connectionNumber++;
    engineFileAnswers = typeof fileAnswers === 'function' ? fileAnswers : null;
    measureEngineReply = typeof measureReply === 'function' ? measureReply : null;
    frameCellWire = engineCellWire ?? null;
    engineConsoleStop = typeof consoleStop === 'function' ? consoleStop : null;
    queryPlanReaderActive = SQL.queryPlanReaderActive === true;
  } else {
    // Initialize sql.js with WASM
    if (!SQL) {
      // The load this worker started as it started (startSqlJsLoad), once;
      // a module given here, or a load that failed before, loads now.
      const started = config.wasmBinary ? null : sqlJsLoad;
      sqlJsLoad = null;
      SQL = await (started ?? loadSqlJsModule(config.wasmBinary));
      // Before the first connection: the reader installs itself as an
      // auto-extension, which only reaches connections opened AFTER this call
      // (the buffer open below and the paged open ladder alike).
      queryPlanReaderActive = registerQueryPlanReader(SQL);
    }

    // Create the database. A File handle runs the open ladder (WAL sniff,
    // then paged-vs-buffer by size — see src/core/paged-open.ts); inline
    // bytes keep today's buffer path unchanged.
    if (isFileLike(config.file)) {
      storageMode = openDatabaseFromFile(config.file, resolveOpenLimits(config));
    } else if (config.content && config.content.length > 0) {
      db = new SQL.Database(config.content);
      // sql.js copied the bytes into its own file; these stay exactly what the
      // shell read, for a reopen of the unchanged file (src/core/file-image.ts).
      if (config.keepImage === true && config.content instanceof Uint8Array) fileImage = config.content;
    } else {
      // Create empty database
      db = new SQL.Database();
    }
  }
  // Referential integrity must not depend on which engine happened to open the
  // file. SQLite's own default is OFF (sql.js inherits it) while the fork the
  // native sidecar is built on defaults it ON, so the SAME parent delete was
  // refused on native and silently orphaned children on WASM. Pinned ON here,
  // explicitly, on both: a refused delete is visible and recoverable, orphaned
  // rows are neither. Users who need the permissive behaviour still have
  // setPragma('foreign_keys', false) and the Configuration modal's control.
  //
  // Safe to force here because worker.js only ever drops columns through
  // `ALTER TABLE ... DROP COLUMN`; it never runs the rename-and-rebuild plan in
  // core/column-drop.ts (undoing a column drop is unsupported here -- see
  // undoModification), and that plan is the one that needs foreign_keys OFF to
  // keep SQLite from rewriting other tables' REFERENCES clauses. The extension's
  // own engines run it and already bracket it themselves.
  //
  // Set BEFORE query_only: this is a connection flag, not a write, but ordering
  // it first keeps it independent of how each engine enforces read-only.
  db.run('PRAGMA foreign_keys = ON');
  // A new connection holds none of the old one's history (engine-history.js).
  engineHistory.reset();
  if (again) keptChanges.reopened();
  else keptChanges?.opened();
  // The native engine's TEMP tables otherwise spill to an unlinked file in
  // TMPDIR; they hold the undo history (prior values included), which is kept
  // in memory as the WebAssembly engine keeps it (sql.js's filesystem is
  // memory). A connection flag, not a write: set before read-only is armed.
  if (import.meta.env.DESKTOP_NATIVE_ENGINE) db.run('PRAGMA temp_store = MEMORY');

  if (!readOnlyMode) {
    // A file the process cannot write (mode 0444, a read-only mount, a
    // read-only medium) opens FINE and only refuses at the first edit -- so the
    // capability report said `isReadOnly: false` and the UI offered edits that
    // were guaranteed to fail. Ask SQLite directly instead of guessing; the
    // probe is rolled back and leaves the file byte-identical.
    const refusal = probeWriteRefusal();
    if (refusal) {
      readOnlyMode = true;
      readOnlyReason = refusal;
    }
  }

  if (readOnlyMode) {
    // Defense in depth for every current and future RPC path. Public mutators
    // still fail early with operation-specific errors, while SQLite itself
    // refuses an accidentally unguarded write on this connection. Read-only
    // paged databases are additionally immutable at the VFS level.
    //
    // Through the ENGINE where the engine has read-only state of its own. The
    // native engine's sql.js shim does: it lifts `query_only` around the
    // shim-authored TEMP VIEW it uses to read a statement's column names
    // without executing it, and whether it lifts is decided by its own
    // `readOnly` flag. Arming the pragma behind its back left the two
    // disagreeing -- the lift became a no-op, SQLite refused the probe's
    // CREATE TEMP VIEW as a write, and the swallowed refusal came back as
    // "no columns", so the grid rendered an internal invariant message
    // ("positive column count, got 0") instead of rows on EVERY database this
    // probe found unwritable. sql.js has no such state, so it keeps the pragma.
    if (typeof db.enforceReadOnly === 'function') db.enforceReadOnly();
    else db.run('PRAGMA query_only = ON');
  }

  // Natively, whether a table of the file might use a module only the
  // WebAssembly engine has: the query the page's check starts with
  // (desktop-host.js wasmOnlyTables), read here with the open so that a file
  // with no such table (an ordinary database) needs no second round trip.
  // Left out when it cannot be read; the page then runs its check in full.
  const moduleCandidates = import.meta.env.DESKTOP_NATIVE_ENGINE ? countModuleCandidates() : null;

  return {
    operations: {},
    isReadOnly: readOnlyMode,
    storage: storageMode,
    ...(readOnlyReason ? { readOnlyReason } : {}),
    ...(moduleCandidates !== null ? { moduleCandidates } : {})
  };
}

/**
 * The pragmas that are the connection's alone, not the file's, and change what
 * a statement does or how a Save is written: a connection opened again has
 * them as the one before it (openAgain). journal_mode is one in the modes
 * CARRIED_JOURNAL_MODES names.
 */
const CARRIED_PRAGMAS = ['foreign_keys', 'recursive_triggers', 'ignore_check_constraints', 'trusted_schema', 'legacy_alter_table',
  'reverse_unordered_selects', 'automatic_index', 'cell_size_check', 'fullfsync', 'synchronous', 'cache_size', 'locking_mode', 'journal_mode'];
const CARRIED_JOURNAL_MODES = /^(?:truncate|persist|memory)$/i;

/** CARRIED_PRAGMAS as the connection has them; what setPragma set where it cannot say. */
function connectionSettings() {
  const settings = new Map();
  for (const pragma of CARRIED_PRAGMAS) {
    let value;
    try {
      [value] = readFirstColumnValues('PRAGMA ' + pragma);
    } catch {
      value = pragmasSet.get(pragma);
    }
    if (/^-?\w+$/.test(String(value ?? '')) && (pragma !== 'journal_mode' || CARRIED_JOURNAL_MODES.test(value))) settings.set(pragma, String(value));
  }
  return settings;
}

/** Sets on the new connection what it does not have already. */
function applyConnectionSettings(settings) {
  for (const [pragma, value] of settings) {
    try {
      if (String(readFirstColumnValues('PRAGMA ' + pragma)[0]) !== value) runSingleStatement(`PRAGMA ${pragma} = ${value}`);
    } catch (error) {
      console.warn(`[Worker] PRAGMA ${pragma} could not be set again: ${getErrorMessage(error)}`);
    }
  }
}

/**
 * Opens the database's file again where the connection's own no longer answers
 * (a drive that was pulled out, a share that was taken away: the connection
 * stays dead once it is back). The dead one is closed first: SQLite keeps one
 * lock state a file in a process, and the new connection would meet the dead
 * one's. Closing it writes nothing, and the open plays back the journal it
 * left. Nothing of it lasts but the unsaved changes kept beside it
 * (kept-changes.js) and CARRIED_PRAGMAS: the undo history of changes that were
 * saved before is gone, with every TEMP object.
 *
 * Answers null, or a refusal (restoreUnsavedChanges) while the file cannot be
 * opened, is another one, or cannot be written although it could be before;
 * then there is no database until it is asked for again.
 */
async function openAgain() {
  if (db !== null) {
    keptChanges.sessionGoes();
    givenUpConnection = { settings: connectionSettings(), writable: !readOnlyMode };
    try {
      closeActiveCellReadSession();
    } catch (error) {
      // It closed the connection, which is what comes next.
      console.warn('[Worker] ' + getErrorMessage(error));
    }
  }
  try {
    await openConnection(openedConfig, true);
    if (givenUpConnection.writable && readOnlyMode) throw new Error(readOnlyReason);
  } catch (error) {
    try {
      db?.close();
    } catch (closeError) {
      console.warn('[Worker] ' + getErrorMessage(closeError));
    }
    db = null;
    return keptChanges.unreadable(getErrorMessage(__desktopNativeNameFailure(error)));
  }
  applyConnectionSettings(givenUpConnection.settings);
  givenUpConnection = null;
  openedAgain += 1;
  return null;
}

/** The rows moduleCandidatesSql reads on this connection (0 to MAX_MODULE_CHECK_TABLES + 1), or null when it cannot be read. */
function countModuleCandidates() {
  try {
    const [count] = readFirstColumnValues(`SELECT count(*) FROM (${moduleCandidatesSql(WASM_ONLY_VIRTUAL_TABLE_MODULES)})`);
    const value = Number(count);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

/** SQLite primary result code for "attempt to write a readonly database". */
const SQLITE_READONLY = 8;

/**
 * Classify a failed write attempt.
 *
 * Only a genuine read-only refusal counts. A busy/locked database (another
 * writer holds the lock right now) is INCONCLUSIVE, not read-only: reporting it
 * as read-only would strand an editable file in a read-only session for the
 * whole run. Anything else is left alone deliberately -- the connection stays
 * writable and the real error surfaces, unmodified, at the first real write.
 *
 * The fork reports `sqlite3_errstr(errno)`, which for code 8 is exactly
 * "attempt to write a readonly database"; sql.js reports `sqlite3_errmsg`,
 * which says the same. `errno` is checked first because it is the only
 * classifier the fork exposes that is not prose.
 *
 * @param {unknown} error
 * @returns {string|null} the reason to report, or null when inconclusive
 */
function classifyWriteRefusal(error) {
  const isReadOnly = error?.errno === SQLITE_READONLY
    || /read[\s-]?only/i.test(getErrorMessage(error));
  if (!isReadOnly) return null;
  return 'This database cannot be written by this process, so it is open ' +
    'read-only (SQLite: attempt to write a readonly database).';
}

/**
 * Ask SQLite whether this connection can actually write, without changing the
 * database.
 *
 * A file the process cannot write (mode 0444, a read-only mount, a read-only
 * medium) opens perfectly happily -- SQLite falls back to a read-only
 * connection silently -- and only refuses at the first write, so the open used
 * to report `isReadOnly: false` and the UI offered edits that could not land.
 *
 * `BEGIN IMMEDIATE` is NOT enough on its own: modern SQLite defers the RESERVED
 * lock, so it succeeds on a read-only connection (verified against the shipped
 * binary). The probe therefore attempts a real write -- setting `user_version`
 * to the value it already holds -- inside a transaction that is ALWAYS rolled
 * back. A rolled-back transaction never reaches the database file: SQLite
 * stages the page in the rollback journal and discards it, so the only trace is
 * a journal file that exists for the duration of the probe.
 *
 * @returns {string|null} the reason to report, or null when writes are possible
 */
function probeWriteRefusal() {
  // Read the current value OUTSIDE the transaction: writing it back unchanged
  // is what makes this a no-op even if a rollback were ever skipped. It is
  // SQLite's own 32-bit signed integer, never caller input, so interpolating it
  // is not an injection site (`| 0` pins that).
  const currentVersion = Number(db.exec('PRAGMA user_version')[0]?.values?.[0]?.[0]) | 0;
  try {
    db.run('BEGIN');
  } catch (error) {
    // A BEGIN that fails read-only is decisive too; anything else is not, and
    // leaves no transaction to unwind.
    return classifyWriteRefusal(error);
  }
  let refusal = null;
  try {
    db.run(`PRAGMA user_version = ${currentVersion}`);
  } catch (error) {
    refusal = classifyWriteRefusal(error);
  } finally {
    // A statement that failed INSIDE the transaction leaves it open, so this
    // runs on both paths.
    db.run('ROLLBACK');
  }
  return refusal;
}

/**
 * Open a database from a File handle, choosing between the paged
 * (page-on-demand, writable when supported) and buffer (in-memory) paths.
 *
 * Sets the module-level `db`, and widens `readOnlyMode` when the chosen
 * path is a read-only one (read-only paged fallback, or WAL-marked above
 * the paged threshold). Writable paging is preferred for an editable open;
 * failure degrades to read-only openPaged, then re-enters the ladder with
 * paging unavailable. Oversized files therefore fail with one clear message
 * instead of an opaque reader error or a doomed multi-GB allocation.
 *
 * @param {File} file
 * @param {{pagedThresholdBytes?: number, bufferCeilingBytes?: number}} limits
 * @returns {'paged' | 'memory'} storage mode actually opened
 */
function openDatabaseFromFile(file, limits) {
  const reader = new FileReaderSync();
  const header = new Uint8Array(
    reader.readAsArrayBuffer(file.slice(0, SQLITE_HEADER_PROBE_BYTES))
  );
  const canOpenPagedWritable = !readOnlyMode
    && typeof SQL.Database.openPagedWritable === 'function';
  const canOpenPagedReadOnly = typeof SQL.Database.openPaged === 'function';
  const input = {
    sizeBytes: file.size,
    walMarked: isWalMarkedHeader(header),
    pagedAvailable: canOpenPagedWritable || canOpenPagedReadOnly
  };

  let plan = decideOpenPlan(input, limits);
  let pagedFailure = null;
  if (plan.mode === 'paged') {
    const writablePagedMaxBytes = Math.min(
      pagedExportMaxBytes,
      limits.bufferCeilingBytes ?? BUFFER_OPEN_CEILING_BYTES
    );
    const exceedsWritableSaveLimit = file.size > writablePagedMaxBytes;
    const forcedReadOnlyReason = !readOnlyMode && exceedsWritableSaveLimit
      ? `This database exceeds the ${writablePagedMaxBytes}-byte browser save limit ` +
        'and is open read-only so edits cannot be stranded. Use the desktop extension ' +
        'to edit and save it.'
      : null;
    // Both VFS variants use exactly the same guarded/cached reader. The
    // writable fork layers changed pages in host memory; base reads remain
    // pinned to the File snapshot captured above.
    const hostIo = createFileHostIo(file, reader);
    const failures = [];
    if (canOpenPagedWritable && !exceedsWritableSaveLimit) {
      try {
        db = SQL.Database.openPagedWritable(hostIo);
        pagedFileSizeBytes = file.size;
        return 'paged';
      } catch (error) {
        const message = getErrorMessage(error);
        failures.push(`writable paged open failed: ${message}`);
        db = null;
      }
    }
    if (canOpenPagedReadOnly) {
      try {
        db = SQL.Database.openPaged(hostIo);
        readOnlyMode = true;
        // Download is the demo's only persistence path. Publish the notice only
        // after the read-only fallback actually wins; a safe buffer fallback may
        // still remain available under test-configured limits.
        readOnlyReason = forcedReadOnlyReason;
        pagedFileSizeBytes = file.size;
        return 'paged';
      } catch (error) {
        const message = getErrorMessage(error);
        failures.push(`read-only paged open failed: ${message}`);
        db = null;
      }
    }
    // Fall back exactly as if paging were absent; keep the causes for the
    // oversized-rejection message below.
    pagedFailure = failures.length > 0 ? new Error(failures.join('; ')) : null;
    plan = decideOpenPlan({ ...input, pagedAvailable: false }, limits);
  }
  if (plan.mode === 'reject') {
    throw new Error(
      pagedFailure
        ? `${plan.message} (paged open failed: ${pagedFailure.message})`
        : plan.message
    );
  }
  db = new SQL.Database(new Uint8Array(reader.readAsArrayBuffer(file)));
  if (plan.readOnly) readOnlyMode = true;
  return 'memory';
}

/**
 * Execute a SQL query and return results.
 *
 * @param {string} sql - SQL statement to execute
 * @param {Array} [params] - Bound parameters
 * @returns {Promise<Array>} Array of result sets
 */
async function runQuery(sql, params = [], cancellationFlag) {
  if (!db) throw new Error('No database initialized');
  if (readOnlyMode) {
    // This low-level RPC hands its whole text to db.exec, which compiles and
    // runs every statement in it, so no text-level read check can admit it:
    // one that read a multi-statement text as a single SELECT would let a
    // pragma in it act while being compiled. The console's reads (runConsole)
    // and the read workspace (executeReadQuery) run on a read-only database.
    throw new Error('Ad hoc SQL execution is unavailable because the database is read-only');
  }

  try {
    const run = () => executeWithProgressHandler(
      () => db.exec(sql, params),
      cancellationFlag
    );
    const results = isReadStatement(sql) ? readRefusingWrites(run) : run();

    // Convert to our result format
    return results.map(result => ({
      headers: result.columns,
      rows: result.values
    }));
  } catch (error) {
    throw error;
  } finally {
    // The host's COMMIT, ROLLBACK and BEGIN come this way.
    settleHistoryDrops('runQuery');
  }
}

/**
 * Whether a transaction is open on the connection: the native shim's flag, or
 * sql.js's sqlite3_get_autocommit; null where neither says. No statement runs,
 * so it answers under query_only too.
 */
function connectionInTransaction() {
  if (!db) return null;
  if (typeof db.inTransaction === 'boolean') return db.inTransaction;
  if (typeof SQL?._sqlite3_get_autocommit === 'function' && typeof db.db === 'number') {
    return SQL._sqlite3_get_autocommit(db.db) === 0;
  }
  return null;
}

/**
 * Whether the transaction open now holds work a message that completed in it
 * left (RECORDED_WRITE_METHODS), or a console run left pending in it: what a
 * stop of a console write rolls back with the run, so the run classes its
 * writes as discarding it (STATEMENT_WRITE_DISCARDS) whatever the page said.
 * The page's `unsavedEdits` is its history when it issued the run: a grid
 * edit it sent just before runs here first, while its answer has not reached
 * the page. Cleared by every message that starts or ends with no transaction
 * open (onmessage), so it never outlives its transaction there.
 */
let transactionHoldsWork = false;
/**
 * Whether a console run or a pragma change ran in the open transaction. What
 * they leave is not all counted as work (a TEMP object, a pragma's own write),
 * so endEmptyTransaction leaves such a transaction open. Cleared as transactionHoldsWork is.
 */
let transactionMayHoldMore = false;
/**
 * What the open transaction holds of the history, for endUndoneTransaction.
 * applied: by entry id, how many more times it was applied in the transaction
 * (made, or redone) than undone, for every entry where the two differ; made:
 * the entries made in it, whose TEMP history a ROLLBACK takes back; unknown: a
 * message, or a console statement that is no read (runConsole), ran in it
 * whose part is not named here (countsInHistory). An entry
 * dropped or evicted while it counts stays in applied: nothing can undo it any
 * more. Cleared as transactionHoldsWork is.
 */
let transactionHistory = { applied: new Map(), made: new Set(), unknown: false };
/**
 * Whether a console PRAGMA auto_vacuum changed what SQLite holds for it in the
 * open transaction. SQLite takes the value as it compiles the statement and
 * the file's only with the next transaction, so behind a ROLLBACK TO or a
 * failure it goes on by a value the file does not have: it answers that one,
 * and its COMMIT can take free pages off the file. Cleared as
 * transactionHoldsWork is, and where a console run ends the transaction.
 */
let autoVacuumInDoubt = false;
/**
 * WebAssembly engine: whether the open transaction began on the database as
 * the file has it, so that a ROLLBACK of it leaves nothing for Save. Only a
 * console run begins one that stays open, and only what the page says of the
 * database then (`atFile`), with what the run itself did before it, can
 * tell (trackConsoleTransaction). Cleared as transactionHoldsWork is, by an
 * export (the file is another one after a Save), and wherever it is not known.
 */
let transactionBeganAtFile = false;

/** A transaction begins, or none is open. */
function forgetTransactionState() {
  transactionHoldsWork = transactionMayHoldMore = autoVacuumInDoubt = transactionBeganAtFile = false;
  transactionHistory = { applied: new Map(), made: new Set(), unknown: false };
}

// core/native/native-host.js runs the BEGIN of a frame itself, outside any message here.
if (import.meta.env.DESKTOP_NATIVE_ENGINE) self.__sqliteExplorerTransactionBegan = forgetTransactionState;

/** An entry made or redone (by 1) or undone (by -1) in the open transaction. */
function countInHistory(id, by) {
  const net = (transactionHistory.applied.get(id) ?? 0) + by;
  if (net === 0) transactionHistory.applied.delete(id);
  else transactionHistory.applied.set(id, net);
}

/** engine-history.js settleDrops, after a call that may have ended a transaction; logged, never thrown. */
function settleHistoryDrops(context) {
  try {
    engineHistory.settleDrops();
  } catch (error) {
    const message = getErrorMessage(error);
    console.warn('[Worker] settling dropped history after ' + context + ' failed:', message);
    return message;
  }
}

/** Browser SQL workspace: one read query, with the extension's transport limits. */
async function executeReadQuery(sql, parameterText = '[]', cancellationFlag) {
  if (!db) throw new Error('No database initialized');
  if (typeof sql !== 'string' || typeof parameterText !== 'string') {
    throw new TypeError('SQL and parameter JSON must be strings');
  }
  const params = parseQueryParameters(parameterText);
  const prepared = prepareReadQuery(sql, params);
  if (params.length !== prepared.parameterCount) {
    throw new Error(`Expected ${prepared.parameterCount} positional parameters.`);
  }
  const metadataView = `query_columns_${crypto.randomUUID().replace(/-/g, '')}`;
  const queryOnly = Number(db.exec('PRAGMA query_only')[0]?.values[0]?.[0]) === 1;
  let createdMetadataView = false;
  let headers;
  try {
    // Match the WASM engine: TEMP metadata DDL needs query_only lifted, but no
    // user query is stepped and no await occurs before the guard is restored.
    if (queryOnly) runSingleStatement('PRAGMA query_only = OFF');
    headers = executeWithProgressHandler(() => {
      runSingleStatement(`CREATE TEMP VIEW "${metadataView}" AS ${prepared.metadataSql}`);
      createdMetadataView = true;
      // Bound database-controlled labels before extracting them into JavaScript.
      const names = (db.exec(
        "SELECT substr(name, 1, 4097) FROM pragma.pragma_table_info(?, 'temp') ORDER BY cid LIMIT ?",
        [metadataView, SQL_MAX_COLUMNS + 1]
      )[0]?.values ?? []).map(row => String(row[0]));
      if (!names.length || names.length > SQL_MAX_COLUMNS) throw new Error('Queries support 1 to 128 result columns.');
      if (names.some(header => header.length > 4096)) throw new Error('Result column labels must be at most 4096 characters.');
      return names;
    }, cancellationFlag);
  } finally {
    try {
      if (createdMetadataView) {
        // The native shim restores query_only after its own column-name
        // probe. Lift it again for this worker-owned TEMP view's cleanup.
        if (queryOnly) runSingleStatement('PRAGMA query_only = OFF');
        runSingleStatement(`DROP VIEW temp."${metadataView}"`);
      }
    }
    finally {
      if (queryOnly) {
        try { runSingleStatement('PRAGMA query_only = ON'); }
        catch (error) {
          const failedDatabase = db;
          db = null;
          failedDatabase.close();
          throw error;
        }
      }
    }
  }
  // Match the WASM engine: query_only makes SQLite refuse every write, nested
  // statements included. Held around the user's statement only, through the
  // read boundary, which restores it outside the deadline. Natively the shim
  // holds it there and lifts it for its own column-name probe's TEMP VIEW
  // only; armed here behind its back, that CREATE was refused, and the failed
  // statement moved the shim's schemaGeneration, so the next write by key read
  // its table's whole key order again (keyOrderTables: 445 ms at a million rows).
  return readRefusingWrites(() => executeWithProgressHandler(() => {
    const transport = buildReadTransport(prepared.sql, headers.length);
    const statement = prepareSingleStatement(transport.sql);
    try {
      statement.bind(prepared.params);
      const rows = [];
      while (rows.length <= SQL_RESULT_ROWS && statement.step()) {
        rows.push(statement.get(null, { useBigInt: true }));
      }
      return containForEngine((valueWire) => decodeReadTransport(headers, rows, transport, valueWire), headers);
    } finally { statement.free(); }
  }, cancellationFlag));
}

/**
 * Clamp a caller-supplied console row cap into [1, 50000], defaulting to
 * 5000 when omitted (or non-finite). Exported inline rather than as a
 * standalone RPC method; covered indirectly by runConsole's own tests.
 *
 * @param {unknown} maxRows
 * @returns {number}
 */
function clampConsoleMaxRows(maxRows) {
  if (maxRows === undefined || maxRows === null) return 5000;
  const numeric = Number(maxRows);
  if (!Number.isFinite(numeric)) return 5000;
  return Math.min(50000, Math.max(1, Math.trunc(numeric)));
}

/**
 * Clamp a caller-supplied statement cap to a positive integer, defaulting to
 * Infinity (run the whole script). A capped run executes the first N
 * statements and reports the rest as skipped without running them (see the
 * drain in runConsole). The console's EXPLAIN used to ride this with a cap of
 * 1 -- `EXPLAIN QUERY PLAN <editor text>` only ever prefixes the FIRST
 * statement -- and now has its own single-statement path (`options.explain`),
 * so nothing in the shipped UI passes it today; it stays a supported option.
 *
 * @param {unknown} maxStatements
 * @returns {number}
 */
function clampConsoleMaxStatements(maxStatements) {
  if (maxStatements === undefined || maxStatements === null) return Infinity;
  const numeric = Number(maxStatements);
  if (!Number.isFinite(numeric)) return Infinity;
  return Math.max(1, Math.trunc(numeric));
}

// ----------------------------------------------------------------------------
// SQL console: positional parameters and query plans
// ----------------------------------------------------------------------------

/**
 * Parameter-count ceiling shared with the page's parseQueryParameters
 * (src/core/sql-workspace.ts) and the bounded reader (query-plan.c admits at
 * most 100 values after the SQL text).
 */
const MAX_CONSOLE_PARAMETERS = 100;

/**
 * Validate the console's positional parameters. Untrusted RPC input: the page
 * validates what the user typed, but the worker is the boundary that binds.
 * Only the value classes JSON can carry and both engines bind identically --
 * NUL-bearing text is refused for the same reason the SQL text is (sql.js
 * binds text NUL-terminated, so the value would silently truncate), and a
 * non-finite number has no SQLite representation.
 *
 * @param {unknown} value
 * @returns {Array<null | string | number>}
 */
function normalizeConsoleParams(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error('Console parameters must be a JSON array.');
  if (value.length > MAX_CONSOLE_PARAMETERS) {
    throw new Error(`Use at most ${MAX_CONSOLE_PARAMETERS} positional parameters.`);
  }
  // for...of visits array holes (as undefined) where every()/forEach would
  // skip them, so a sparse list cannot slip a hole past this check.
  for (const item of value) {
    if (item === null) continue;
    if (typeof item === 'string') {
      if (item.includes('\0')) {
        throw new Error('Console parameters must not contain NUL bytes; SQLite would bind the text truncated at the first one.');
      }
      continue;
    }
    if (typeof item === 'number' && Number.isFinite(item)) continue;
    if (typeof item === 'bigint' && item >= CONSOLE_INT64_MIN && item <= CONSOLE_INT64_MAX) continue;
    throw new Error('Console parameters must be null, string, finite number or 64-bit integer values.');
  }
  return value;
}

const CONSOLE_INT32_MIN = -2147483648n;
const CONSOLE_INT32_MAX = 2147483647n;
const CONSOLE_INT64_MIN = -9223372036854775808n;
const CONSOLE_INT64_MAX = 9223372036854775807n;

/**
 * The script and bind values with each parameter typed as SQLite types the
 * same literal: a BigInt is an INTEGER, exact over the 64-bit range, and a
 * number a REAL, 1.0 and 1e3 included (the console's parser returns digits
 * alone as a BigInt). sql.js binds a whole number in int32 as INTEGER, any
 * other number as REAL and a BigInt as TEXT, so a value no bind types that way
 * is bound as decimal text or as its number and converted in SQL, as the
 * extension's read workspace does (typedPlaceholder in
 * src/core/sql-workspace.ts). The unary plus drops the CAST's affinity, so the
 * value compares as a plain ? would. A placeholder is found by SQLite's lexical
 * rules: none inside quotes, bracketed or backquoted names, or comments. It is
 * numbered by SQLite's rules too: a bare ? takes one more than the largest
 * index of its statement so far, ?NNN its own, and a named parameter (:a, @a,
 * $a; the prefix is part of the name) one more than the largest on its first
 * use and that same index after. The count starts again after each top-level
 * semicolon. A named placeholder keeps its name inside the CAST, so rewriting
 * it moves no index.
 */
function typedConsoleScript(sql, params) {
  if (params.length === 0) return { sql, params, renames: [] };
  const bindable = params.map(value => typeof value !== 'bigint'
    ? value
    : value < CONSOLE_INT32_MIN || value > CONSOLE_INT32_MAX ? value.toString() : Number(value));
  const wordPart = /[A-Za-z0-9_$\u0080-\uffff]/;
  const typeFor = (value) => typeof value === 'bigint' && (value < CONSOLE_INT32_MIN || value > CONSOLE_INT32_MAX)
    ? 'INTEGER'
    : typeof value === 'number' && Number.isInteger(value) ? 'REAL' : null;
  let out = '';
  let largest = 0;
  let named = new Map();
  /** [rewrite, what was typed], to head result columns with the latter. */
  const renames = [];
  let i = 0;
  while (i < sql.length) {
    const start = i;
    const ch = sql[i];
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      const end = ch === '[' ? ']' : ch;
      i += 1;
      while (i < sql.length) {
        if (sql[i++] !== end) continue;
        if (end !== ']' && sql[i] === end) { i += 1; continue; }
        break;
      }
    } else if (sql.startsWith('--', i)) {
      while (i < sql.length && sql[i] !== '\n') i += 1;
    } else if (sql.startsWith('/*', i)) {
      const close = sql.indexOf('*/', i + 2);
      i = close < 0 ? sql.length : close + 2;
    } else if (/[A-Za-z_\u0080-\uffff]/.test(ch)) {
      i += 1;
      while (i < sql.length && wordPart.test(sql[i])) i += 1;
    } else if (ch === ';') {
      largest = 0;
      named = new Map();
      i += 1;
    } else if (ch === '?') {
      i += 1;
      while (i < sql.length && /\d/.test(sql[i])) i += 1;
      const index = i > start + 1 ? Number(sql.slice(start + 1, i)) : largest + 1;
      largest = Math.max(largest, index);
      const type = typeFor(params[index - 1]);
      if (type) renames.push([`(+CAST(?${index} AS ${type}))`, sql.slice(start, i)]);
      out += type ? ` (+CAST(?${index} AS ${type}))` : sql.slice(start, i);
      continue;
    } else if ((ch === ':' || ch === '@' || ch === '$') && i + 1 < sql.length && wordPart.test(sql[i + 1])) {
      // SQLite's tokenizer: identifier characters, Tcl's :: separators, and
      // one (...) suffix with no whitespace inside, for each of the prefixes.
      i += 1;
      for (;;) {
        if (i < sql.length && wordPart.test(sql[i])) { i += 1; continue; }
        if (sql.startsWith('::', i)) { i += 2; continue; }
        if (sql[i] === '(') {
          let close = i + 1;
          while (close < sql.length && sql[close] !== ')' && !/\s/.test(sql[close])) close += 1;
          if (sql[close] === ')') i = close + 1;
        }
        break;
      }
      const name = sql.slice(start, i);
      let index = named.get(name);
      if (index === undefined) {
        index = largest + 1;
        named.set(name, index);
        largest = index;
      }
      const type = typeFor(params[index - 1]);
      if (type) renames.push([`(+CAST(${name} AS ${type}))`, name]);
      out += type ? ` (+CAST(${name} AS ${type}))` : name;
      continue;
    } else {
      i += 1;
    }
    out += sql.slice(start, i);
  }
  return { sql: out, params: bindable, renames };
}

/**
 * A result column's name with each typed placeholder back as it was typed.
 * SQLite names an unaliased expression by its own text, which after
 * typedConsoleScript holds the rewrite (with the space it inserts) instead.
 */
function restoreConsoleHeader(header, renames) {
  let restored = String(header);
  for (const [rewrite, typed] of renames) {
    restored = restored.split(` ${rewrite}`).join(typed).split(rewrite).join(typed);
  }
  return restored;
}

/**
 * Bind the run's parameters to one statement, naming the count in the failure:
 * SQLite's own wording for a value with no placeholder is "column index out of
 * range", which reads as a result-column problem to someone who typed `[1, 2]`
 * over a one-placeholder statement.
 */
function bindConsoleParams(statement, params) {
  try {
    statement.bind(params);
  } catch (error) {
    throw new Error(consoleBindMessage(params, error));
  }
}

function consoleBindMessage(params, error) {
  return `cannot bind ${params.length} positional parameter${params.length === 1 ? '' : 's'}: `
    + getErrorMessage(error);
}

/** SQLite's answer to a value with no placeholder to land in. */
const SQLITE_RANGE = 25;

/**
 * The same naming for the native engine, whose statements bind when they run
 * (sqljs-shim.js bind() keeps the values and the runtime binds them with the
 * run), so SQLite's refusal arrives from the run, past bindConsoleParams. It is
 * the bind's: no step answers SQLITE_RANGE, which comes from sqlite3_bind_*
 * and from column reads the runtime makes only in range. The code stays on the
 * error, so nothing that reads it classes the failure differently.
 */
function namingBindFailure(error, params) {
  if (params.length === 0 || error?.errno !== SQLITE_RANGE) return error;
  const named = new Error(consoleBindMessage(params, error), { cause: error });
  Object.defineProperty(named, 'errno', { value: error.errno, configurable: true, writable: true });
  return named;
}

/**
 * Bounds mirrored from src/runtime/query-plan.c (PLAN_MAX_SQL_BYTES,
 * SQLITE_EXPLORER_PLAN_MAX_DETAIL_BYTES) so the built-in EXPLAIN path refuses
 * exactly what the bounded reader refuses, on whichever engine answers.
 */
const QUERY_PLAN_MAX_SQL_BYTES = 4 * 65536;
const QUERY_PLAN_MAX_DETAIL_BYTES = 65536;
/** EXPLAIN QUERY PLAN's fixed result shape; query-plan.c asserts the same four. */
const QUERY_PLAN_HEADERS = Object.freeze(['id', 'parent', 'notused', 'detail']);
const QUERY_PLAN_UNSUPPORTED = 'SQLite returned an unsupported query plan.';
/** Leading `PRAGMA`, after leading trivia is stripped. */
const PRAGMA_PREFIX = /^pragma\b/i;

/**
 * Arm the bounded EXPLAIN QUERY PLAN reader compiled into the vendored sql.js
 * (src/runtime/query-plan.c). The export installs `sqlite_explorer_query_plan`
 * as an auto-extension, so it must run before the first connection opens and
 * needs to run once per module. Absent on an older build (the console then
 * falls back to SQLite's own EXPLAIN on this engine too); a build that HAS
 * it and fails to register is broken rather than old, and mirrors the
 * extension host's own refusal to open (src/core/sqlite-db.ts).
 *
 * @param {{ _sqlite_explorer_register_query_plan?: () => number }} module
 * @returns {boolean} whether the reader is available on this module
 */
function registerQueryPlanReader(module) {
  const register = module?._sqlite_explorer_register_query_plan;
  if (typeof register !== 'function') {
    // The same runtime registration also installs the grid's cell helpers, so
    // say why every table page will take the SQL containment path.
    console.warn('[Worker] The sql.js runtime functions did not register:', 'missing from this build');
    return false;
  }
  if (register() !== 0) throw new Error('Unable to initialize the bounded query-plan reader.');
  return true;
}

/**
 * Skip leading whitespace, line (`--`) and block comments, so a leading
 * keyword check sees the statement's real first token. Mirrors the native
 * shim's stripLeadingTrivia (core/native/sqljs-shim.js) minus its
 * empty-statement skipping: here the text is one normalised statement.
 */
function stripLeadingSqlTrivia(text) {
  let index = 0;
  for (;;) {
    const before = index;
    while (index < text.length && /\s/.test(text[index])) index += 1;
    if (text.startsWith('--', index)) {
      const lineEnd = text.indexOf('\n', index);
      index = lineEnd < 0 ? text.length : lineEnd + 1;
    } else if (text.startsWith('/*', index)) {
      const blockEnd = text.indexOf('*/', index + 2);
      index = blockEnd < 0 ? text.length : blockEnd + 2;
    }
    if (index === before) return text.slice(index);
  }
}

/**
 * Route read-shaped SQL without compiling it outside the C reader's limits.
 * For WITH, skip each parenthesized CTE body and inspect the following
 * statement keyword. Quoted names and comments stay opaque. Ambiguous or
 * malformed WITH text goes to the reader, where SQLite rejects it safely.
 */
const QUERY_PLAN_SQL_TOKENS = /--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[A-Za-z_\u0080-\uffff][A-Za-z_0-9$\u0080-\uffff]*|[^\s]/g;

function isQueryPlanRead(sql) {
  const body = stripLeadingSqlTrivia(sql);
  const first = /^[A-Za-z]+/.exec(body)?.[0]?.toUpperCase();
  if (first !== 'WITH') return first === 'SELECT' || first === 'VALUES';
  let depth = 0;
  let awaitingBody = false;
  let inBody = false;
  let bodyEnded = false;
  for (const match of body.matchAll(QUERY_PLAN_SQL_TOKENS)) {
    const token = match[0];
    if (token.startsWith('--') || token.startsWith('/*')) continue;
    if (bodyEnded) {
      if (token === ',') { bodyEnded = false; continue; }
      return !/^(?:INSERT|UPDATE|DELETE|REPLACE)$/i.test(token);
    }
    if (token === '(') {
      if (depth === 0 && awaitingBody) { inBody = true; awaitingBody = false; }
      depth++;
    } else if (token === ')') {
      depth--;
      if (depth < 0) return true;
      if (depth === 0 && inBody) { bodyEnded = true; inBody = false; }
    } else if (depth === 0 && /^AS$/i.test(token)) {
      awaitingBody = true;
    }
  }
  return true;
}

/** Shape a list of plan rows as one console result set, capped like a read query's rows. */
function toPlanResultSet(rows) {
  return {
    headers: [...QUERY_PLAN_HEADERS],
    rows: rows.slice(0, SQL_RESULT_ROWS),
    truncated: rows.length > SQL_RESULT_ROWS
  };
}

/**
 * The plan through the bounded reader: ONE statement, the user's SQL crossing
 * as a bound value (so no character of it can escape into a second
 * statement), compiled under clamped connection limits, at most 1001 rows of
 * at most 64 KiB detail each, returned as JSON the C side already escaped.
 * The reader also binds the caller's parameters, so the planner sees the
 * values a real run would (LIKE optimisation, stat4 estimates).
 */
function readQueryPlanBounded(sql, params) {
  const request = queryPlanRequest(sql, params);
  const statement = db.prepare(request.sql);
  try {
    statement.bind(request.params);
    if (!statement.step()) throw new Error(QUERY_PLAN_UNSUPPORTED);
    return toPlanResultSet(decodeQueryPlan(statement.get()[0]).rows);
  } finally {
    statement.free();
  }
}

/**
 * SQLite's own `EXPLAIN QUERY PLAN <sql>` preserves desktop support for DML
 * plans, which the bounded read-query reader does not admit. Its display
 * limits are checked in JavaScript; read plans use the C reader on both engines.
 *
 * What the reader guaranteed structurally is re-established here piece by
 * piece: prepareSingleStatement's boundary marker refuses a second statement
 * (only the first would ever be compiled, so nothing after a `;` runs -- but
 * the user asked about their whole text, and an answer about half of it is
 * wrong); rows and detail bytes are capped to the reader's limits; and a
 * leading PRAGMA is refused BEFORE compiling, because flag pragmas take effect
 * at sqlite3_prepare time -- `EXPLAIN QUERY PLAN PRAGMA query_only = ON` would
 * arm the pragma while displaying nothing, on both engines (verified against
 * the vendored WASM build; the runConsole drain guard exists for the same
 * reason). PRAGMA is always a statement's leading token, so the leading-token
 * check is complete.
 *
 * EXPLAIN itself never executes the statement it describes: SQLite runs the
 * compiled program in listing mode, so ATTACH, VACUUM INTO and transaction
 * control inside the text are listed, not performed (the native shim's
 * leading-token guards for those see `EXPLAIN` here and stand aside, which is
 * why this path must not, and does not, execute).
 */
function readQueryPlanBuiltin(sql, params) {
  if (PRAGMA_PREFIX.test(stripLeadingSqlTrivia(sql))) {
    throw new Error(
      'PRAGMA statements have no query plan (and some pragmas take effect while being '
      + 'compiled, so they are not even prepared here). Use Run.'
    );
  }
  const statement = prepareSingleStatement(`EXPLAIN QUERY PLAN ${sql}`);
  try {
    if (params.length > 0) bindConsoleParams(statement, params);
    const rows = [];
    // One lookahead row past the display cap marks truncation, as the reader's
    // 1001-row ceiling does. Stopping early is safe here and nowhere else in
    // this file: a listing has no side effects to run to completion.
    while (rows.length <= SQL_RESULT_ROWS && statement.step()) {
      const row = statement.get();
      if (row.length !== QUERY_PLAN_HEADERS.length || typeof row[3] !== 'string') {
        throw new Error(QUERY_PLAN_UNSUPPORTED);
      }
      if (new TextEncoder().encode(row[3]).byteLength > QUERY_PLAN_MAX_DETAIL_BYTES) {
        throw new Error('Query plan detail exceeds the 65,536-byte limit.');
      }
      rows.push(row);
    }
    return toPlanResultSet(rows);
  } catch (error) {
    throw namingBindFailure(error, params);
  } finally {
    statement.free();
  }
}

/**
 * EXPLAIN QUERY PLAN for exactly one statement, by whichever mechanism this
 * engine offers:
 *
 *   - Read query on either engine: the bounded reader (readQueryPlanBounded).
 *   - Other statements: SQLite's own EXPLAIN QUERY PLAN statement
 *     (readQueryPlanBuiltin), with display limits checked in JavaScript.
 *
 * Both answer the same four columns, so the console cannot tell them apart --
 * which is the point: query plans work on both desktop engines.
 *
 * A single trailing `;` is stripped first (normalizeViewSelectSql's exact
 * job): it is conventional in a console and fatal to both mechanisms, which
 * would otherwise refuse `SELECT 1;` as a syntax error inside the reader's
 * subquery or as "two statements" at the boundary marker.
 *
 * @param {string} sql
 * @param {Array<null | string | number>} params
 * @returns {{ headers: string[], rows: unknown[][], truncated: boolean }}
 */
function readQueryPlan(sql, params) {
  if (typeof sql !== 'string' || sql.trim() === '') {
    throw new Error('Enter one SQL statement to explain.');
  }
  if (new TextEncoder().encode(sql).byteLength > QUERY_PLAN_MAX_SQL_BYTES) {
    throw new Error('Query plan SQL exceeds 262,144 UTF-8 bytes.');
  }
  const body = normalizeViewSelectSql(sql);
  for (const token of body.matchAll(QUERY_PLAN_SQL_TOKENS)) {
    if (token[0] === ';') throw new Error('Exactly one SQL statement is required');
  }
  if (queryPlanReaderActive && isQueryPlanRead(body)) return readQueryPlanBounded(body, params);
  return readQueryPlanBuiltin(body, params);
}

/** The leading keywords of a statement SQLite compiles as a SELECT (see isReadStatement). */
const READ_STATEMENT_KEYWORDS = new Set(['SELECT', 'VALUES', 'WITH']);
/** Of those, the ones that lead nothing but a read (a WITH can lead a write). */
const PURE_READ_KEYWORDS = new Set(['SELECT', 'VALUES']);

/**
 * Where the next statement in `sql` starts, read as SQLite's next prepare
 * reads it: past whitespace (SQLite's own set: tab, newline, form feed,
 * carriage return and space), `--` and block comments, and the empty
 * statements `;` makes. `sql.length` when nothing else is left, which
 * compiles to no statement. `from`: where in `sql` that prepare begins.
 */
function statementStart(sql, from = 0) {
  let index = from;
  while (index < sql.length) {
    const code = sql.charCodeAt(index);
    if (code === 32 || code === 9 || code === 10 || code === 12 || code === 13 || code === 59) {
      index += 1;
    } else if (sql.startsWith('--', index)) {
      const lineEnd = sql.indexOf('\n', index + 2);
      index = lineEnd < 0 ? sql.length : lineEnd + 1;
    } else if (sql.startsWith('/*', index)) {
      // Unterminated, it runs to the end, as SQLite reads it.
      const blockEnd = sql.indexOf('*/', index + 2);
      index = blockEnd < 0 ? sql.length : blockEnd + 2;
    } else {
      return index;
    }
  }
  return index;
}

/**
 * The first word of the next statement in `sql` (see statementStart): '' when
 * no statement is left, null when its first token is not a word.
 */
function nextStatementKeyword(sql, from = 0) {
  const start = statementStart(sql, from);
  if (start === sql.length) return '';
  // SQLite's identifier characters, as QUERY_PLAN_SQL_TOKENS spells them.
  const word = /^[A-Za-z_\u0080-\uffff][A-Za-z_0-9$\u0080-\uffff]*/.exec(sql.slice(start, start + 64));
  return word ? word[0] : null;
}

/**
 * Console statements that keep the key order the writes by key read
 * (keyOrderTables), by their first word: a read; a write of rows, which goes
 * through SQLite's own b-tree writes and keeps a strictly increasing key
 * b-tree so; and the start or end of a transaction or savepoint that takes
 * nothing back. A write of rows keeps it only while writable_schema is off
 * (consoleStatementKeepsKeyOrder): with it on, an UPDATE of sqlite_schema can
 * change a key's collation. Every other statement drops it: a ROLLBACK can
 * bring back rows the read never saw, a schema statement can put another table
 * under a name, a pragma that sets something can write the schema.
 */
const KEY_ORDER_CONSOLE_READS = new Set(['SELECT', 'VALUES']);
const KEY_ORDER_CONSOLE_ROW_WRITES = new Set(['WITH', 'INSERT', 'UPDATE', 'DELETE', 'REPLACE']);
const KEY_ORDER_CONSOLE_TRANSACTION = new Set(['BEGIN', 'COMMIT', 'END', 'SAVEPOINT', 'RELEASE']);
/** Of those, the ones whose end of a transaction is a commit: a statement that ends one otherwise rolled it back. */
const KEY_ORDER_CONSOLE_COMMITS = new Set(['COMMIT', 'END', 'RELEASE']);
/** Pragmas that only read when named bare (`PRAGMA [schema.]name`, nothing after it). */
const KEY_ORDER_READ_PRAGMAS = new Set([
  'analysis_limit', 'application_id', 'auto_vacuum', 'automatic_index', 'busy_timeout', 'cache_size', 'cache_spill',
  'cell_size_check', 'checkpoint_fullfsync', 'collation_list', 'compile_options', 'data_version', 'database_list',
  'defer_foreign_keys', 'encoding', 'foreign_keys', 'freelist_count', 'fullfsync', 'function_list', 'hard_heap_limit',
  'ignore_check_constraints', 'journal_mode', 'journal_size_limit', 'legacy_alter_table', 'locking_mode',
  'max_page_count', 'mmap_size', 'module_list', 'page_count', 'page_size', 'pragma_list', 'query_only',
  'read_uncommitted', 'recursive_triggers', 'reverse_unordered_selects', 'schema_version', 'secure_delete',
  'soft_heap_limit', 'synchronous', 'temp_store', 'threads', 'trusted_schema', 'user_version', 'wal_autocheckpoint',
  'writable_schema'
]);
/** Pragmas that only read, bare or with one argument in parentheses (a table, an index, a row limit). */
const KEY_ORDER_ARGUMENT_READ_PRAGMAS = new Set([
  'foreign_key_check', 'foreign_key_list', 'index_info', 'index_list', 'index_xinfo', 'integrity_check',
  'quick_check', 'table_info', 'table_list', 'table_xinfo'
]);
const KEY_ORDER_WORD = /[A-Za-z_\u0080-\uffff][A-Za-z_0-9$\u0080-\uffff]*/y;
/** A pragma's one argument: a signed number, a bare word, or a quoted name or string. */
const KEY_ORDER_PRAGMA_ARGUMENT = /[-+]?[0-9]+|[A-Za-z_\u0080-\uffff][A-Za-z_0-9$\u0080-\uffff]*|"(?:[^"]|"")*"|'(?:[^']|'')*'|\[[^\]]*\]|`(?:[^`]|``)*`/y;

/** Past whitespace and comments from index, as SQLite's tokenizer reads them (statementStart, without the `;`). */
function skipSqlTrivia(sql, index) {
  while (index < sql.length) {
    const code = sql.charCodeAt(index);
    if (code === 32 || code === 9 || code === 10 || code === 12 || code === 13) {
      index += 1;
    } else if (sql.startsWith('--', index)) {
      const lineEnd = sql.indexOf('\n', index + 2);
      index = lineEnd < 0 ? sql.length : lineEnd + 1;
    } else if (sql.startsWith('/*', index)) {
      const blockEnd = sql.indexOf('*/', index + 2);
      index = blockEnd < 0 ? sql.length : blockEnd + 2;
    } else {
      break;
    }
  }
  return index;
}

/**
 * Whether the next statement in `sql` (where statementStart puts it) keeps
 * the key order (KEY_ORDER_CONSOLE_READS and the sets beside it), read from
 * its text before it compiles: a pragma acts while it is prepared. An EXPLAIN
 * keeps it when what it explains is a read or a write of rows, which it
 * compiles and never runs. writableSchemaOn() answers whether writable_schema
 * is on (anything but false drops). Whatever this cannot read drops it.
 */
function consoleStatementKeepsKeyOrder(sql, writableSchemaOn, from = 0) {
  let index = statementStart(sql, from);
  const word = () => {
    KEY_ORDER_WORD.lastIndex = index;
    const match = KEY_ORDER_WORD.exec(sql);
    if (match === null) return null;
    index = skipSqlTrivia(sql, index + match[0].length);
    return match[0].toUpperCase();
  };
  const first = word();
  if (first === 'EXPLAIN') {
    const afterExplain = index;
    if (word() === 'QUERY') {
      if (word() !== 'PLAN') return false;
    } else {
      index = afterExplain;
    }
    const explained = word();
    return KEY_ORDER_CONSOLE_READS.has(explained) || KEY_ORDER_CONSOLE_ROW_WRITES.has(explained);
  }
  if (KEY_ORDER_CONSOLE_READS.has(first) || KEY_ORDER_CONSOLE_TRANSACTION.has(first)) return true;
  if (KEY_ORDER_CONSOLE_ROW_WRITES.has(first)) return writableSchemaOn() === false;
  return first === 'PRAGMA' && pragmaOnlyReads(sql, index);
}

/** The word at `index`, and where the text goes on past the whitespace and comments after it; null when none is there. */
function sqlWordAt(sql, index) {
  KEY_ORDER_WORD.lastIndex = index;
  const match = KEY_ORDER_WORD.exec(sql);
  return match === null ? null : { text: match[0], next: skipSqlTrivia(sql, index + match[0].length) };
}

/** Whether a pragma only reads (KEY_ORDER_READ_PRAGMAS and the set beside it), from its text past the word PRAGMA. */
function pragmaOnlyReads(sql, from) {
  let name = sqlWordAt(sql, from);
  if (name !== null && sql[name.next] === '.') name = sqlWordAt(sql, skipSqlTrivia(sql, name.next + 1));
  if (name === null) return false;
  let index = name.next;
  const pragma = name.text.toLowerCase();
  if (KEY_ORDER_ARGUMENT_READ_PRAGMAS.has(pragma)) {
    if (sql[index] === '(') {
      index = skipSqlTrivia(sql, index + 1);
      KEY_ORDER_PRAGMA_ARGUMENT.lastIndex = index;
      const argument = KEY_ORDER_PRAGMA_ARGUMENT.exec(sql);
      if (argument === null) return false;
      index = skipSqlTrivia(sql, index + argument[0].length);
      if (sql[index] !== ')') return false;
      index = skipSqlTrivia(sql, index + 1);
    }
  } else if (!KEY_ORDER_READ_PRAGMAS.has(pragma)) {
    return false;
  }
  return index === sql.length || sql[index] === ';';
}

/**
 * Whether the statement at `from` (statementStart) is an EXPLAIN of a pragma that
 * may set something. SQLite applies a flag pragma while it compiles it, so such an
 * EXPLAIN would set what it is only asked to list.
 */
function explainsSettingPragma(sql, from) {
  let word = sqlWordAt(sql, skipSqlTrivia(sql, statementStart(sql, from) + 'EXPLAIN'.length));
  if (word?.text.toUpperCase() === 'QUERY') {
    const plan = sqlWordAt(sql, word.next);
    word = plan === null ? null : sqlWordAt(sql, plan.next);
  }
  return word?.text.toUpperCase() === 'PRAGMA' && !pragmaOnlyReads(sql, word.next);
}

/**
 * The console's refusal, on a read-only database, of a statement that is not
 * a read, named by its first word (`keyword`, from nextStatementKeyword).
 * `compiled` marks a statement refused after it compiled: one that starts as
 * a read can (a WITH that leads into a write) and is not one.
 */
function readOnlyConsoleRefusal(keyword, compiled = false) {
  const word = typeof keyword === 'string' && /^[A-Za-z]{1,16}$/.test(keyword) ? keyword.toUpperCase() : null;
  let subject = word ?? 'This statement';
  if (compiled) subject = word === 'WITH' ? 'A WITH statement that is not a SELECT' : 'This statement';
  const pragma = subject === 'PRAGMA'
    ? '; a pragma reads through its table-valued function, as in SELECT * FROM pragma_table_info(\'t\')'
    : '';
  return new Error(
    `${subject} is unavailable because the database is read-only; the console runs only ` +
    `SELECT, VALUES and WITH ... SELECT statements on it${pragma}`
  );
}

/**
 * Whether a console run rolled back work done before it started. Engine
 * history lives in TEMP tables written in the same transaction as the changes
 * it records (engine-history.js), so a script that rolls that transaction back
 * (ROLLBACK, also when a BEGIN follows it; ROLLBACK TO a savepoint an earlier
 * run made; a trigger's RAISE(ROLLBACK)) takes back changes the page's undo
 * history still lists, with their history. A row the run writes into a TEMP
 * table before its first statement, inside whatever transaction is open, is
 * gone afterwards exactly when that happened, whatever the script's text; the
 * host reconciles its history from it (desktop-host.js, runConsole). With no
 * transaction open the row commits at once and nothing before the run can be
 * rolled back. The row and its table are not the database's: the import
 * fingerprint skips them (HISTORY_TEMP_OBJECTS_SQL).
 */
const CONSOLE_MARK_TABLE = 'temp."__sqlx_console_mark"';
let consoleMarkRun = 0;
const CONSOLE_ROLLBACK = 'SQLite rolled back the transaction during the run.';
/**
 * What a console run did, statement by statement: to the transaction open
 * when it started, and to the database. connectionInTransaction runs no
 * statement and writes nothing, so this works where the mark cannot be
 * written (query_only); it is the primary signal, the mark (markConsoleRun)
 * the cross-check.
 *
 * The transaction. The first statement after which the transaction open at
 * the start is no longer open ended it: committed when it was a COMMIT, END
 * or RELEASE that succeeded, rolled back otherwise (a ROLLBACK, or a failure
 * SQLite rolled the transaction back for: an abort-class error, a trigger's
 * RAISE(ROLLBACK), ON CONFLICT ROLLBACK). A ROLLBACK TO that succeeds while
 * it is open rolled part of it back, past the run's start unless the
 * savepoint is one this run made and still holds.
 *
 * The database. Before and after each statement the counters are read
 * (total_changes(), main's schema_version, user_version and application_id:
 * MUTATION_COUNTERS_SQL), so each statement is judged by
 * its own change: compared across the whole run, a rollback inside it sets
 * schema_version back and DDL after it lands on the starting value again
 * (`ROLLBACK; BEGIN; CREATE TABLE b(x)` read as unmutated). A change is kept
 * when it ran outside a transaction or its transaction committed, void when
 * its transaction rolled back (or the savepoint it followed did), and
 * pending while its transaction is open. `mutated` is kept or pending;
 * `pendingAtEnd` the run's changes still uncommitted in the transaction
 * open at its end.
 *
 * The file, on the WebAssembly engine. `startsAtFile`: the page says the database
 * is as the file has it when the run starts. It stays so until a change, and
 * a ROLLBACK by a statement of the run brings back what its transaction began
 * on; anything else (a savepoint, a failure, what cannot be read) is taken as
 * a difference. `state.toFile`: the transaction open at the start was rolled
 * back, and the database was the file again.
 */
function trackConsoleTransaction(countersAtStart, startsAtFile) {
  const atStart = connectionInTransaction();
  let startLive = atStart === true;
  let inTxn = atStart;
  let interrupted = false;
  // Savepoints this run made and still holds, oldest first, each with the
  // pending state it was made in (SQLite names compare ASCII-case-
  // insensitively, the most recent of a name first).
  const made = [];
  let kept = false;
  let pending = false;
  // The counters as they stood before the next statement: read once at the
  // start (the caller's baseline, just read, with nothing run since) and then
  // after each statement (nothing runs between two of them). COUNTERS_NOT_READ
  // until the caller reads them (rebase): every statement so far was a read
  // under query_only, which moves none.
  let counters = countersAtStart;
  // Before a pragma on the WebAssembly engine: whether Save would write the
  // database in WAL mode. No counter sees a journal mode that changes it.
  let savedWal = null;
  // Before a pragma that sets a value in the file's header (compiling).
  let measured = null;
  // later: a failure took back what the run changed after it had ended that transaction itself.
  const state = { known: atStart !== null, ended: null, byError: false, partial: false, later: false, toFile: false };
  let atFile = !import.meta.env.DESKTOP_NATIVE_ENGINE && startsAtFile;
  const lastIndexOf = (name) => {
    for (let index = made.length - 1; index >= 0; index--) if (made[index].name === name) return index;
    return -1;
  };
  return {
    state,
    get mutated() { return kept || pending; },
    /** The counters as the last statement left them (null when unreadable): nothing runs after it before the run answers. */
    get lastCounters() { return counters; },
    /** The counters after the run's own write between two statements (its mark), which is no statement's change. */
    rebase(now) { counters = now; },
    get pendingAtEnd() { return pending && connectionInTransaction() === true; },
    // A read of our own can fail and take the transaction with it. Only a
    // deliberate end lets the script continue in another transaction.
    assertContinues() {
      if (interrupted || (inTxn === true && connectionInTransaction() === false)) throw new Error(CONSOLE_ROLLBACK);
    },
    /**
     * Before the PRAGMA at `from` compiles, which is where some act: the value
     * that shows a change of the file's header (headerMeasure). A semicolon in
     * a comment of its own hides it here; after() then counts a change.
     */
    compiling(script, from) {
      const start = statementStart(script, from);
      const end = script.indexOf(';', start);
      measured = readHeaderMeasure(headerMeasure(stripSqlComments(script.slice(start, end < 0 ? script.length : end))));
    },
    /** Before a statement (its text) runs: its counters, unless the last statement's are still current. */
    before(rawText) {
      if (counters === null) counters = readConsoleCounters();
      const keyword = import.meta.env.DESKTOP_NATIVE_ENGINE ? undefined : nextStatementKeyword(rawText)?.toUpperCase();
      // Natively a journal mode is on the file when it answers: nothing for Save.
      savedWal = keyword === 'PRAGMA' ? savesInWalMode() : null;
      // With no journal a ROLLBACK cannot bring back every page, and says nothing of it.
      if (keyword === 'ROLLBACK' && transactionBeganAtFile && journalMode() === 'off') transactionBeganAtFile = false;
    },
    /**
     * After a statement (its text from its first token) ran: to completion
     * (succeeded) or not. `refusedWrites`: it ran with SQLite refusing every
     * write (a read, under query_only), so none of the counters can have moved
     * and they are not read again; a read that failed may have ended the
     * transaction, and they are.
     */
    after(rawText, succeeded, refusedWrites = false) {
      const text = stripSqlComments(rawText);
      const keyword = String(nextStatementKeyword(text) ?? '').toUpperCase();
      const now = connectionInTransaction();
      const ended = inTxn === true && now === false;
      const rollbackTo = succeeded && keyword === 'ROLLBACK' && /^ROLLBACK(\s+TRANSACTION)?\s+TO\b/i.test(text);
      const undoing = keyword === 'ROLLBACK' || (ended && !succeeded);
      const after = counters === COUNTERS_NOT_READ || (refusedWrites && succeeded && counters !== null)
        ? counters
        : readConsoleCounters();
      // The statement's own change, unless it took changes back.
      // Statements that write pages no counter sees (statistics, rebuilt
      // indexes) count as changes when they succeed.
      const uncounted = succeeded && writesUncounted(text);
      const crossedWal = succeeded && savedWal !== null && savesInWalMode() !== savedWal;
      // Behind the counters' read: outside a transaction SQLite takes the file's auto_vacuum with it.
      const measure = readHeaderMeasure(headerMeasure(text));
      const moved = measure !== null && (measured?.name !== measure.name || measured.value !== measure.value);
      const setsAutoVacuum = measure?.name === 'auto_vacuum';
      const setHeader = succeeded && (moved || (setsAutoVacuum && autoVacuumInDoubt));
      if (setsAutoVacuum && moved && now === true) autoVacuumInDoubt = true;
      const changed = counters === COUNTERS_NOT_READ ? false : counters === null || after === null
        ? !undoing
        : !undoing && (uncounted || crossedWal || setHeader || after.changes > counters.changes || after.schema !== counters.schema || after.header !== counters.header);
      counters = after;
      if (inTxn === false && now === true) transactionBeganAtFile = atFile;
      if (changed) {
        if (now === true) pending = true;
        else kept = true;
      }
      if (changed || rollbackTo || now === null) atFile = false;
      if (succeeded && keyword === 'SAVEPOINT') {
        // \s*: a quoted name needs no space before it.
        const name = savepointNameAfter(text, /^SAVEPOINT\s*/i);
        if (name !== null) made.push({ name, pending });
      } else if (succeeded && keyword === 'RELEASE') {
        const name = savepointNameAfter(text, /^RELEASE(\s+SAVEPOINT)?\s+/i);
        const at = name === null ? -1 : lastIndexOf(name);
        made.length = at < 0 ? 0 : at;
      }
      if (ended) {
        const committed = succeeded && (keyword === 'COMMIT' || keyword === 'END' || keyword === 'RELEASE');
        // Also behind a statement that succeeded: a failure around it that is caught on purpose (a column probe's).
        const byError = !committed && !(succeeded && keyword === 'ROLLBACK');
        if (byError) interrupted = true;
        if (!committed) atFile = transactionBeganAtFile && succeeded && keyword === 'ROLLBACK';
        transactionBeganAtFile = false;
        if (committed) kept = kept || pending;
        else if (byError && pending && !startLive) state.later = true;
        pending = autoVacuumInDoubt = false;
        made.length = 0;
        if (startLive) {
          startLive = false;
          state.ended = committed ? 'commit' : 'rollback';
          state.byError = byError;
          state.toFile = !committed && atFile;
        }
      } else if (rollbackTo) {
        const name = savepointNameAfter(text, /^ROLLBACK(\s+TRANSACTION)?\s+TO(\s+SAVEPOINT)?\s+/i);
        const at = name === null ? -1 : lastIndexOf(name);
        if (at < 0) {
          // A savepoint from before the run, or one this cannot read: the
          // worst for the history, and whatever this run changed may stand.
          if (startLive) state.partial = true;
          made.length = 0;
        } else {
          pending = made[at].pending || autoVacuumInDoubt;
          made.length = at + 1;
        }
      }
      if (now === null) {
        state.known = false;
        startLive = false;
      }
      inTxn = now;
    },
    /**
     * At the run's end: a transaction no statement above ended is one SQLite
     * rolled back between them. A statement can fail that way as it compiles
     * (a virtual table is opened then, and reads its own tables).
     */
    settle() {
      if (inTxn !== true || connectionInTransaction() !== false) return;
      inTxn = false;
      if (pending && !startLive) state.later = true;
      pending = autoVacuumInDoubt = false;
      made.length = 0;
      if (startLive) {
        startLive = false;
        state.ended = 'rollback';
        state.byError = true;
      }
    }
  };
}

/** trackConsoleTransaction's counters while a run has only read (no counter is read for it). */
const COUNTERS_NOT_READ = Symbol('console counters not read');

/** readCounters' counters; null when unreadable. */
function readConsoleCounters() {
  try {
    return readCounters();
  } catch {
    return null;
  }
}

/** What headerMeasure names, as main has it now; NaN, which equals nothing, where it cannot be read. */
function readHeaderMeasure(name) {
  if (name === null) return null;
  try {
    return { name, value: db.exec('PRAGMA main.' + name)[0]?.values?.[0]?.[0] };
  } catch {
    return { name, value: NaN };
  }
}

/**
 * The first column of every row `sql` returns. Natively it is read without
 * the shim's column-name probe (sqljs-shim.js readFirstColumn, which compiles
 * through the same chokepoint and refuses any other column count): any other
 * read of a row pays the probe's stamp, a statement of its own, and the
 * console's bookkeeping makes several such reads a run. sql.js steps it as
 * any statement.
 */
function readFirstColumnValues(sql, params) {
  if (typeof db.readFirstColumn === 'function') return db.readFirstColumn(sql, params ?? null);
  const statement = db.prepare(sql);
  try {
    if (params !== undefined) statement.bind(params);
    const values = [];
    while (statement.step()) values.push(statement.get()[0]);
    return values;
  } finally {
    statement.free();
  }
}

/**
 * `text` with its comments made spaces, outside string literals and quoted
 * identifiers, for reading a statement's words (`ROLLBACK /*x*\/ TO s`).
 */
function stripSqlComments(text) {
  const source = String(text ?? '');
  let out = '';
  let index = 0;
  while (index < source.length) {
    const ch = source[index];
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch;
      let end = index + 1;
      for (;;) {
        const found = source.indexOf(close, end);
        if (found < 0) { end = source.length; break; }
        if (close !== ']' && source[found + 1] === close) { end = found + 2; continue; }
        end = found + 1;
        break;
      }
      out += source.slice(index, end);
      index = end;
    } else if (ch === '-' && source[index + 1] === '-') {
      const end = source.indexOf('\n', index);
      out += ' ';
      index = end < 0 ? source.length : end;
    } else if (ch === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2);
      out += ' ';
      index = end < 0 ? source.length : end + 2;
    } else {
      out += ch;
      index += 1;
    }
  }
  return out.replace(/^\s+/, '');
}

/**
 * The savepoint name a statement gives after `prefix`, as SQLite compares it
 * (unquoted, ASCII case folded), or null when the text is not one this reads:
 * the caller then assumes the worst.
 */
function savepointNameAfter(text, prefix) {
  const match = prefix.exec(text);
  if (!match) return null;
  const rest = text.slice(match[0].length);
  const token = /^(?:"((?:[^"]|"")*)"|\[([^\]]*)\]|`((?:[^`]|``)*)`|'((?:[^']|'')*)'|([A-Za-z_\u0080-\uffff][A-Za-z0-9_$\u0080-\uffff]*))/.exec(rest);
  if (!token) return null;
  const name = token[1] !== undefined ? token[1].replace(/""/g, '"')
    : token[2] !== undefined ? token[2]
      : token[3] !== undefined ? token[3].replace(/``/g, '`')
        : token[4] !== undefined ? token[4].replace(/''/g, "'")
          : token[5];
  return name.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

/**
 * Whether the run changed the database, from its statements one by one
 * (trackConsoleTransaction), and whether its changes still wait uncommitted.
 * Wins over the whole-run counter comparison (mutationMetadata), which a
 * rollback inside the run can mask.
 */
function consoleMutation(tracked) {
  return { mutated: tracked.mutated, pendingAtEnd: tracked.pendingAtEnd };
}

/** The console's note for a write that ran past the query timeout untimed. */
function untimedWriteNotice(pastMs) {
  if (!(pastMs > 0)) return null;
  return 'A statement that writes ran past the ' + queryTimeout + ' ms query timeout without being stopped: ' +
    'inside the open transaction, stopping a write would also discard every unsaved change.';
}

/**
 * The console's note for a PRAGMA foreign_keys that SQLite ignored, which it
 * does without an error in an open transaction. `asked`: the value it was to
 * have, null when none was ignored. Natively every run starts in a
 * transaction, and the user's own COMMIT would save what is unsaved: the note
 * names the Configuration dialog, which asks about that itself (desktop-host.js).
 */
function ignoredForeignKeysNotice(asked) {
  if (asked === null) return null;
  return `SQLite ignored PRAGMA foreign_keys = ${asked ? 'ON' : 'OFF'} because a transaction was open. ` +
    (import.meta.env.DESKTOP_NATIVE_ENGINE
      ? 'Change Foreign Keys in Configuration instead, while nothing is unsaved.'
      : 'Run it again when no transaction is open.');
}

/**
 * The value a statement that just ran in an open transaction was to give
 * foreign_keys, when SQLite kept another; null for any other statement. The
 * statement has run, so a value that cannot be read is no failure of it.
 */
function ignoredForeignKeysValue(text) {
  const asked = foreignKeysAsked(stripSqlComments(text));
  if (asked === null) return null;
  try {
    return (db.exec('PRAGMA foreign_keys')[0].values[0][0] === 1) === asked ? null : asked;
  } catch (error) {
    console.warn('[Worker] PRAGMA foreign_keys could not be read after it was set:', getErrorMessage(error));
    return null;
  }
}

/** What a run says of itself, as its answer carries it. */
function consoleNotice(...notes) {
  const notice = notes.filter(Boolean).join(' ');
  return notice === '' ? {} : { notice };
}

/** The run's rollback and commit, from its transaction's statements first and its mark second. */
function consoleRollbackAnswer(tracked, markGone) {
  const committed = tracked.known && tracked.ended === 'commit';
  if (tracked.known) {
    if (tracked.ended === 'rollback') {
      return {
        rolledBack: true, rolledBackTo: 'transaction',
        ...(tracked.byError ? { rolledBackBy: 'error' } : {}), ...(tracked.toFile ? { rolledBackToFile: true } : {}),
        committed: false
      };
    }
    if (tracked.partial) return { rolledBack: true, rolledBackTo: 'savepoint', committed };
    // Gone with no statement to say how (the script deleted it, say): the worst.
    if (markGone === true && !committed) return { rolledBack: true, rolledBackTo: 'savepoint', committed };
    return { rolledBack: false, committed };
  }
  if (markGone === true) return { rolledBack: true, rolledBackTo: 'savepoint', committed: false };
  return { rolledBack: markGone, committed: false };
}

/**
 * What the console's mark meets in TEMP, from one read of its schema: whether
 * a trigger sits on a TEMP object named __sqlx_* (GLOB: _ is literal), and
 * whether the mark's table is there (named as SQLite compares names). A
 * trigger on the mark's table would run its own statements, unmeasured, each
 * time the mark is written or removed (engine-history.js ensureTemp refuses
 * the same for the history's objects). The table is looked up rather than
 * written to blind: a statement naming a table that is not there fails to
 * compile only after SQLite has read every schema cookie from the file, which
 * waits out another connection's lock without the refusal that ends the
 * request's one wait (native-host.js restoreLockWait). Null when unreadable.
 */
function consoleMarkState() {
  try {
    const [line] = readFirstColumnValues("SELECT (SELECT count(*) FROM temp.sqlite_schema WHERE type = 'trigger' AND tbl_name GLOB '__sqlx_*') || ',' || " +
      "(SELECT count(*) FROM temp.sqlite_schema WHERE type = 'table' AND name = '__sqlx_console_mark' COLLATE NOCASE)");
    const [triggers, tables] = String(line).split(',');
    if (tables === undefined) return null;
    return { triggers: Number(triggers) !== 0, table: Number(tables) !== 0 };
  } catch {
    return null;
  }
}

/** The run's mark, or null when it cannot be written (query_only refuses TEMP writes too) or a trigger sits on it. */
function markConsoleRun() {
  const state = consoleMarkState();
  if (state === null || state.triggers) return null;
  try {
    consoleMarkRun += 1;
    // The CREATE only where the table is not there (a connection's first run).
    if (!state.table) db.run('CREATE TEMP TABLE IF NOT EXISTS "__sqlx_console_mark"(run INTEGER PRIMARY KEY)');
    db.run('INSERT INTO ' + CONSOLE_MARK_TABLE + '(run) VALUES (?)', [consoleMarkRun]);
    return consoleMarkRun;
  } catch {
    return null;
  }
}

/** true when the mark of run `run` is gone (rolled back), false when it is there (and removes it), null when unmarked. */
function consoleRunRolledBack(run) {
  if (run === null) return null;
  const state = consoleMarkState();
  // The table itself is gone: the rollback took back its creation too.
  if (state !== null && !state.table) return true;
  // Removed and found in one statement: the row it removed is the mark. Not
  // under a trigger the run itself may have made on its table.
  if (state !== null && !state.triggers) {
    try {
      return readFirstColumnValues('DELETE FROM ' + CONSOLE_MARK_TABLE + ' WHERE run = ? RETURNING 1', [run]).length !== 1;
    } catch {
      // Refused (query_only): looked for below, and the mark that stays is
      // left for the connection's TEMP to drop on reopen.
    }
  }
  let present;
  try {
    present = Number(readFirstColumnValues('SELECT count(*) FROM ' + CONSOLE_MARK_TABLE + ' WHERE run = ?', [run])[0]) === 1;
  } catch {
    // The table itself is gone: the rollback took back its creation too.
    return true;
  }
  return !present;
}

/**
 * Execute an ad hoc, possibly multi-statement SQL script typed into a
 * console/scratchpad. Unlike runQuery (a single compiled statement plus
 * bound params), this compiles and steps every semicolon-separated
 * statement in `sql` in turn, returning one result set per SELECT-shaped
 * statement -- DML/DDL statements contribute no result set -- plus
 * aggregate mutation/timing metadata for the whole script.
 *
 * No transaction wrapping: statements before a failing one remain applied,
 * matching how the same script would behave pasted into any other sqlite3
 * client one statement at a time. Natively a script that ends the session
 * transaction it runs in has it opened again for its next change
 * (openSessionAgain).
 *
 * FAILURE IS A RESOLUTION, NOT A REJECTION -- but only once execution has
 * begun. The pre-execution guards below (no database, a NUL byte, malformed
 * parameters) still throw: nothing was applied, so there is no mutation state
 * for a caller to lose. Any error after that point (a statement error, a
 * timeout, a cancellation, a read-only refusal) resolves with the same
 * mutation/timing metadata the success path reports, plus `error`. That is
 * load-bearing, not cosmetic: `INSERT ...; SELECT * FROM nope;` really does
 * leave the INSERT applied, and a rejection would hide the `mutated: true`
 * that the desktop host needs to record an undo barrier, mark the file dirty,
 * and honour instantCommit. A rejected mutation is an untracked mutation.
 *
 * A READ-ONLY DATABASE runs reads only, as the extension's query console
 * does: each read under the session's query_only, and the first statement
 * that is not a read refused by name before it is compiled (see the loop),
 * which ends the run as any statement error does.
 *
 * POSITIONAL PARAMETERS (`options.params`) bind to EVERY statement of the
 * script, so a parameterised run is in practice a single statement: SQLite
 * refuses a value with no placeholder to land in (SQLITE_RANGE), and that
 * refusal is reported against the statement it hit rather than silently
 * dropping the value. Neither engine exposes `sqlite3_bind_parameter_count`,
 * so binding only where placeholders exist is not an option here. Fewer values
 * than placeholders leaves the rest NULL, as SQLite always has.
 *
 * EXPLAIN (`options.explain`): the plan of ONE statement, never its
 * execution -- see readQueryPlan for the two engine mechanisms. It answers the
 * same shape as a run (one result set of `id, parent, notused, detail` rows,
 * `mutated`/`changes` measured for real) plus `explain: true`, so the
 * renderer and the host need no second contract; a refused or failed plan
 * resolves with `error` like an execution-phase failure would, because the
 * page renders both through the same pane.
 *
 * @param {string} sql - One or more semicolon-separated SQL statements
 * @param {{ maxRows?: number, maxStatements?: number, params?: unknown[], explain?: boolean }} [options]
 * @param {Int32Array} [cancellationFlag] - Shared cancellation flag; mirrors runQuery
 * @returns {Promise<{
 *   results: Array<{ headers: string[], rows: unknown[][], truncated: boolean }>,
 *   mutated: boolean,
 *   changes: number,
 *   durationMs: number,
 *   statementsSkipped?: boolean,
 *   explain?: boolean,
 *   error?: string,
 *   multiStatement?: boolean,
 *   rolledBack?: boolean | null,
 *   rolledBackTo?: 'transaction' | 'savepoint',
 *   rolledBackBy?: 'error',
 *   rolledBackToFile?: true,
 *   rolledBackLater?: true,
 *   committed?: boolean,
 *   pendingAtEnd?: boolean,
 *   notice?: string
 * }>} `mutated` is judged statement by statement (trackConsoleTransaction);
 *   `pendingAtEnd` says the run's changes still wait uncommitted in the
 *   transaction open after it; `notice` is a line for the user (a write that
 *   ran past the query timeout untimed, a PRAGMA foreign_keys that SQLite ignored). `rolledBack` says the run rolled back work done before it started
 *   (trackConsoleTransaction, markConsoleRun), null when it could not tell;
 *   `rolledBackBy: 'error'` that SQLite ended that transaction over a failure and no statement asked for it;
 *   `rolledBackToFile` (WebAssembly) that the database was the file again behind that rollback;
 *   `rolledBackLater` (native) that the run ended it itself and a failure took back what it changed since;
 *   `results` beside an `error` holds what the run read when only the end of a
 *   session transaction was refused (endUnusedSession), and nothing otherwise;
 *   `rolledBackTo` how far: the whole transaction open at its start, or to a
 *   savepoint; `committed` that the run committed that transaction.
 *   `statementsSkipped` means the statement cap left part of the script
 *   unexecuted. It is exact when the tail was drained, and conservatively
 *   `true` when the tail contained a pragma and so was left untouched -- in
 *   that case statements really were skipped, they just were not counted, so
 *   a tail of `-- pragma note` reports `true` while any other comment-only
 *   tail reports `false`.
 */
/**
 * total_changes() and the schema cookie (what PRAGMA schema_version reads),
 * in one statement: on the native engine every statement the console runs
 * for itself costs a compile and a binding round of its own, and these two
 * were most of a COUNT(*)'s. One column of their decimal texts, which the
 * native shim's readFirstColumn reads without its column-name probe.
 * Each pragma is named in SQLite's `pragma` schema: SQLite resolves a bare
 * `pragma_schema_version` to a table or view of that name in the opened file
 * first, and these counters must be the connection's own: they decide whether
 * a run changed the file.
 */
const MUTATION_COUNTERS_SQL = "SELECT total_changes() || ',' || (SELECT schema_version FROM pragma.pragma_schema_version) || ',' || " +
  // Header fields a PRAGMA writes with neither counter moving.
  "(SELECT user_version FROM pragma.pragma_user_version) || ',' || (SELECT application_id FROM pragma.pragma_application_id)";
/** MUTATION_COUNTERS_SQL's line: four decimal integers. */
const MUTATION_COUNTERS_LINE = /^-?[0-9]+,-?[0-9]+,-?[0-9]+,-?[0-9]+$/;

/** @type {null | {db: object, statement: object}} */
let keptCountersStatement = null;

/**
 * MUTATION_COUNTERS_SQL's line. sql.js keeps the statement prepared on its
 * connection, on the terms of keptHistoryStatements: a console script reads the
 * counters after every statement that is no plain read, and compiling them each
 * time was a quarter of a script of short INSERTs. Reset after each read, so it
 * holds nothing open; one that fails is freed.
 */
function readCountersLine() {
  if (typeof db.readFirstColumn === 'function') return db.readFirstColumn(MUTATION_COUNTERS_SQL, null)[0];
  if (keptCountersStatement?.db !== db) keptCountersStatement = { db, statement: db.prepare(MUTATION_COUNTERS_SQL) };
  const { statement } = keptCountersStatement;
  try {
    const line = statement.step() ? statement.get()[0] : undefined;
    statement.reset();
    return line;
  } catch (error) {
    keptCountersStatement = null;
    try {
      statement.free();
    } catch {
      // Its failure is the one being reported.
    }
    throw error;
  }
}

/**
 * The counters MUTATION_COUNTERS_SQL reads; throws when they cannot be read or
 * do not read as four integers (readConsoleCounters' callers count either as
 * a change; runConsole's own read, before the first statement that may write,
 * refuses that statement, and with it the run when nothing ran before it).
 * Under the query deadline: a run's reads are under its runner's
 * (watchProgress), and a read outside every runner arms one of its own, never
 * one inside another (its end would disarm the run's).
 */
function readCounters() {
  const line = progressWatches > 0 ? readCountersLine() : executeWithProgressHandler(readCountersLine);
  if (typeof line !== 'string' || !MUTATION_COUNTERS_LINE.test(line)) {
    throw new Error('Internal error: the mutation counters read as ' + String(line));
  }
  const [changes, schema, user, application] = line.split(',');
  return { changes: Number(changes), schema: Number(schema), header: user + ':' + application };
}

/** Whether a script's first statement is one of PURE_READ_KEYWORDS'. */
function startsAsPureRead(sql) {
  return typeof sql === 'string' && PURE_READ_KEYWORDS.has(String(nextStatementKeyword(sql) ?? '').toUpperCase());
}

async function runConsole(sql, options = {}, cancellationFlag) {
  if (!db) throw new Error('No database initialized');

  // A NUL byte ends the SQL string BOTH engines hand to sqlite3_prepare_v2:
  // sql.js copies the script onto the WASM heap as a C string, and the fork's
  // binding does the same. Everything from the first NUL onwards is silently
  // never compiled -- WASM ran the prefix and dropped the rest without a word,
  // native reported a confusing leftover-SQL error. Refuse up front, on both
  // engines, with the actual reason. This is a PRE-EXECUTION guard: nothing has
  // been applied, so it throws rather than resolving (see the header).
  if (typeof sql === 'string' && sql.includes('\0')) {
    throw new Error(
      'SQL contains a NUL byte; SQLite stops compiling at the first NUL, so the ' +
      'rest of the script would be silently skipped'
    );
  }

  // PRE-EXECUTION guard too (throws): a malformed parameter list is a caller
  // error, and nothing has run yet.
  const params = normalizeConsoleParams(options.params);
  // Integers stay exact INTEGERs and numbers REALs on both engines; a plan
  // describes the text as typed, so Explain binds the same values unconverted.
  const typed = typedConsoleScript(sql, params);
  const maxRows = clampConsoleMaxRows(options.maxRows);
  const maxStatements = clampConsoleMaxStatements(options.maxStatements);
  const startedAt = Date.now();
  // The run's mark (markConsoleRun) goes in before its first statement that
  // may write (the loop below); a run that only reads needs none.
  let mark = null;
  let markDue = options.explain !== true && !readOnlyMode;
  // The counters before the run changed anything, read before the first
  // statement that may write compiles: here when the run starts with it (one
  // whose counters cannot be read is refused before anything runs), else in
  // the loop below. SELECT and VALUES run under query_only and move none, so a
  // run of them alone reads none and changed nothing.
  let countersBefore = null;
  if (options.explain === true || !startsAsPureRead(sql)) countersBefore = readCounters();

  // Read AFTER execution on both the success and the failure path, from the
  // before-values captured above: a script that failed halfway still changed
  // whatever its earlier statements changed.
  // `countersNow`: counters read since the last statement ran, if any.
  const mutationMetadata = (countersNow = null) => {
    if (countersBefore === null) return { mutated: false, changes: 0, durationMs: Date.now() - startedAt };
    const { changes: changesAfter, schema: schemaAfter } = countersNow ?? readCounters();
    return {
      mutated: changesAfter - countersBefore.changes > 0 || schemaAfter !== countersBefore.schema,
      changes: changesAfter - countersBefore.changes,
      durationMs: Date.now() - startedAt
    };
  };

  // The failure-path read of the same metadata. Unreachable today:
  // total_changes()/schema_version cannot fail on a handle that just executed
  // SQL. But if the handle ever IS wedged badly enough to refuse them, guess
  // DIRTY. That direction is the safe one -- a false "mutated" costs a
  // redundant undo barrier and a Save prompt, while a false "clean" silently
  // discards real writes, which is the exact bug this whole resolve-on-failure
  // path exists to prevent.
  const mutationMetadataAfterFailure = (countersNow = null) => {
    try {
      return mutationMetadata(countersNow);
    } catch {
      return { mutated: true, changes: 0, durationMs: Date.now() - startedAt };
    }
  };

  if (options.explain === true) {
    // Compiled, never run: an explained read or write of rows keeps the key order.
    if (typeof sql !== 'string' || !consoleStatementKeepsKeyOrder('EXPLAIN ' + sql, () => false)) keyOrderConsoleDrops += 1;
    // Measured, not assumed: a plan lookup compiles and lists and never
    // executes, and `mutated` here is what proves it to the host on every
    // run (the host skips its session-transaction bracket for EXPLAIN on the
    // strength of this contract, and still honours a `mutated: true`).
    const openBefore = connectionInTransaction() === true;
    try {
      const plan = executeWithProgressHandler(
        () => readQueryPlan(sql, typed.params),
        cancellationFlag
      );
      return { results: [plan], explain: true, statementsSkipped: false, ...mutationMetadata() };
    } catch (error) {
      // No `statement N:` prefix: a plan is always exactly one statement, and
      // the refusals below already say what is wrong with it.
      return {
        results: [],
        error: getErrorMessage(error),
        explain: true,
        multiStatement: false,
        statementsSkipped: false,
        ...mutationMetadataAfterFailure(),
        // A failure that made SQLite roll the transaction back left nothing in
        // it, though the counters may not read any more to say so.
        ...(openBefore && connectionInTransaction() === false ? { mutated: false } : {})
      };
    }
  }

  let statementIndex = 0;
  let statementsSkipped = false;
  let results;
  // The run's stop channel (consoleStopControl); a legacy one-word flag still
  // cancels as it did.
  const stop = consoleStopControl(cancellationFlag);
  const transactionAtStart = connectionInTransaction() === true;
  // Work earlier messages left in that transaction, whatever the page knew.
  const transactionWorkAtStart = transactionAtStart && transactionHoldsWork;
  // The baseline just read, with nothing run since, or none yet.
  const consoleTransaction = trackConsoleTransaction(countersBefore ?? COUNTERS_NOT_READ, options.atFile === true);
  // The mark's write is not the run's change: the baseline and the tracker
  // move past it. (A TEMP table's CREATE leaves main's schema_version.)
  const markRun = () => {
    markDue = false;
    mark = markConsoleRun();
    if (mark === null) return;
    const was = consoleTransaction.lastCounters;
    const now = readConsoleCounters();
    if (was !== null && now !== null) {
      countersBefore = { ...countersBefore, changes: countersBefore.changes + now.changes - was.changes };
    }
    consoleTransaction.rebase(now);
  };
  // The statement running, for the transaction tracker when it fails.
  let currentStatementText = null;
  // Natively the transaction open as the run starts is the session's, where a
  // change waits for Save (core/native/native-host.js runConsoleInFrame). Once
  // a statement of the run has ended it, the next one that writes
  // (belongsInSession) opens it again, or its change would be on the file at
  // once. The tracker follows that BEGIN as one of the user's.
  let openedForStatement = false;
  const runForSession = (text) => {
    consoleTransaction.before(text);
    db.run(text);
    consoleTransaction.after(text, true, true);
  };
  const openSessionAgain = (text) => {
    if (!import.meta.env.DESKTOP_NATIVE_ENGINE || consoleTransaction.state.ended === null
      || connectionInTransaction() !== false || !belongsInSession(stripSqlComments(text))) return;
    consoleTransaction.assertContinues();
    runForSession('BEGIN');
    openedForStatement = true;
  };
  // Ends it again after a statement that left nothing in it, so that what
  // follows finds the connection as the script left it, and no lock stays:
  // by COMMIT, or by ROLLBACK when the statement failed. A refused COMMIT is
  // the statement's failure, though it ran: what the run read stays in the answer.
  let endRefused = false;
  const endUnusedSession = (by) => {
    const opened = openedForStatement;
    openedForStatement = false;
    if (!opened || consoleTransaction.pendingAtEnd || connectionInTransaction() !== true) return;
    try {
      endUnusedTransaction(runForSession, () => connectionInTransaction() !== false, by);
    } catch (error) {
      endRefused = by === 'COMMIT';
      throw error;
    }
  };
  // writable_schema, read once a run, before its first write of rows
  // (consoleStatementKeepsKeyOrder): only a pragma changes it, and any pragma
  // that sets something drops the key order before it compiles.
  let writableSchema = null;
  const writableSchemaOn = () => {
    if (writableSchema === null) {
      try {
        writableSchema = Number(db.exec('SELECT writable_schema FROM pragma.pragma_writable_schema')[0]?.values?.[0]?.[0]) !== 0;
      } catch {
        writableSchema = true;
      }
    }
    return writableSchema;
  };
  // Writes run inside an open transaction without the query deadline
  // (executeWithProgressHandler): the time the longest of them took past it.
  const deadline = {};
  let untimedPastDeadlineMs = 0;
  // What the last PRAGMA foreign_keys that SQLite ignored was to set (ignoredForeignKeysNotice).
  let ignoredForeignKeys = null;
  // Natively a statement runs on the runtime's thread pool, where the stop can
  // interrupt it and the sidecar can read the stop meanwhile; sql.js steps it
  // right here, under the progress handler.
  const settle = (statement) => stop?.signal !== undefined && typeof statement.materializeAsync === 'function'
    ? statement.materializeAsync(stop.signal)
    : undefined;
  const collected = [];
  try {
    results = await executeWithProgressHandlerAsync(async () => {
      const iterator = db.iterateStatements(typed.sql);
      let capped = false;
      // The script from where SQLite compiles next (scriptAt), for the checks before
      // every statement below. getRemainingSQL() reads the whole rest of the script,
      // so it is asked once and each statement's own text taken off the front; text
      // that is not what the script holds there has it asked again.
      let script = null;
      let scriptAt = 0;
      // Advance the iterator manually (rather than `for...of`) so the index
      // reported on a prepare-time failure (e.g. "no such table") names the
      // statement that failed to prepare. `for...of` only re-enters the loop
      // body -- where a naive counter would live -- after next() has already
      // returned successfully, which under-counts by one on exactly that
      // failure class.
      for (;;) {
        // statementIndex is incremented immediately before every next(), so at
        // the top of an iteration it is exactly the number of statements
        // already executed -- no second counter needed.
        // A stop asked for between two statements ends the run before the
        // next one, and nothing is interrupted: the statements so far ran and
        // stay. With no statement left the run simply completes.
        if (stop?.pending() === true && nextStatementKeyword(iterator.getRemainingSQL()) !== '' && stop.poll() === true) {
          throw consoleStoppedError(statementIndex + 1);
        }
        if (statementIndex >= maxStatements) { capped = true; break; }
        if (script === null) {
          script = iterator.getRemainingSQL();
          scriptAt = 0;
        }
        const nextKeyword = nextStatementKeyword(script, scriptAt);
        // The mark before the first statement that may write, and before it
        // compiles (a pragma acts while it is prepared). SELECT and VALUES
        // only read, under query_only (readRefusingWritesAsync), and a read
        // takes nothing back without the transaction saying so
        // (trackConsoleTransaction), so a run of them needs no mark: its two
        // TEMP reads and two writes were a third of a native COUNT(*)'s.
        const mayWrite = nextKeyword !== '' && !PURE_READ_KEYWORDS.has(String(nextKeyword ?? '').toUpperCase());
        statementIndex++;
        // The baseline first: the mark moves it past its own write.
        if (mayWrite && countersBefore === null) {
          countersBefore = readCounters();
          consoleTransaction.rebase(countersBefore);
        }
        if (mayWrite && markDue) markRun();
        // What a statement leaves in the open transaction is known only of a
        // read: SQLite refuses its writes (readRefusingWritesAsync), also where it
        // fails or is stopped. Any other counts before it compiles, as it may act
        // there; one that starts as a read can and is none, once it is classified.
        if (nextKeyword !== '' && !READ_STATEMENT_KEYWORDS.has(nextKeyword?.toUpperCase())) transactionHistory.unknown = true;
        if (nextKeyword?.toUpperCase() === 'PRAGMA') consoleTransaction.compiling(script, scriptAt);
        // A statement that may change a key b-tree's order or take back what
        // a key-order read saw, counted before it compiles (a pragma acts while
        // it is prepared) and again below from its compiled text: a run that
        // counts none keeps the key order keyOrderTables found
        // (consoleStatementKeepsKeyOrder).
        if (nextKeyword !== '' && !consoleStatementKeepsKeyOrder(script, writableSchemaOn, scriptAt)) keyOrderConsoleDrops += 1;
        const commitsWhatItEnds = KEY_ORDER_CONSOLE_COMMITS.has(String(nextKeyword ?? '').toUpperCase());
        // READ-ONLY: a statement that is not a read is refused BEFORE it is
        // compiled, from the text where SQLite starts its next prepare. Refusing
        // only after next() would be too late: some pragmas act while being
        // prepared, on both engines (preparing `PRAGMA query_only = 0` disarms
        // the read-only guard, `PRAGMA locking_mode = EXCLUSIVE` takes effect,
        // neither needing a step). So only a statement that starts as a SELECT
        // can start -- SELECT, VALUES or WITH, none of which compiles a pragma
        // -- reaches prepare. The tail is live here: next() has not yet
        // reported `done`, the one point after which sql.js frees it.
        if (readOnlyMode) {
          const keyword = nextStatementKeyword(iterator.getRemainingSQL());
          if (keyword !== '' && !READ_STATEMENT_KEYWORDS.has(keyword?.toUpperCase())) {
            throw readOnlyConsoleRefusal(keyword);
          }
        }
        if (nextKeyword?.toUpperCase() === 'EXPLAIN' && explainsSettingPragma(script, scriptAt)) {
          throw new Error(
            'EXPLAIN is not available for a PRAGMA that can change a setting: SQLite would change it '
            + 'while compiling the statement. Run the PRAGMA without EXPLAIN to change it.'
          );
        }
        // Check before prepare as well as step. A pragma can act during either.
        if (import.meta.env.DESKTOP_NATIVE_ENGINE && mayWrite) consoleTransaction.assertContinues();
        const step = iterator.next();
        if (step.done) break;
        const statement = step.value;
        // A statement that is a read runs with SQLite refusing every write on
        // the connection, as the extension's query console does since 1.9.0:
        // the console stays a read-write console for everything else, except
        // on a read-only database, where it runs reads only.
        const stepStatement = async () => {
          if (typed.params.length > 0) bindConsoleParams(statement, typed.params);
          // Zero columns BEFORE the first step is authoritative on sql.js --
          // sqlite3_column_count is known at prepare time, so it really does
          // mean DML/DDL. It is NOT authoritative on the native shim, whose
          // binding exposes no column metadata at all: it recovers the names by
          // compiling the statement as a TEMP VIEW, which a `PRAGMA ...` or a
          // `... RETURNING` clause can never be, so those reported zero columns
          // and this loop threw their rows away without a word. Stepping once
          // and asking again is the answer that is right on both engines: a
          // step that produced a row proves the statement HAS columns, and the
          // DML branch below would have stepped anyway.
          let headers = statement.getColumnNames();
          if (import.meta.env.DESKTOP_NATIVE_ENGINE && !read) consoleTransaction.assertContinues();
          let probed = false;
          let hasRow = false;
          if (headers.length === 0) {
            await settle(statement);
            hasRow = statement.step();
            probed = true;
            if (hasRow) headers = statement.getColumnNames();
          }
          if (headers.length === 0) {
            // DML/DDL: run to completion, no result set. Guarded on the probe
            // above: sqlite3_step on a statement that already returned
            // SQLITE_DONE auto-resets and RE-RUNS it, so a second step here
            // would apply the statement twice.
            if (!probed || hasRow) {
              while (statement.step()) { /* side effects only */ }
            }
          } else {
            const rows = [];
            let truncated = false;
            const bounded = read && !probed ? await readConsoleRowsBounded(boundedReadText, headers.length) : null;
            if (bounded) {
              collected.push({ headers: headers.map(header => restoreConsoleHeader(header, typed.renames)), ...bounded });
              return;
            }
            if (!probed) {
              await settle(statement);
              hasRow = statement.step();
            }
            while (hasRow) {
              // Keep stepping past the cap without collecting: a capped
              // statement may still be mutating rows (e.g. UPDATE ...
              // RETURNING), so total_changes must reflect the full run,
              // not just the collected prefix.
              if (rows.length < maxRows) rows.push(consoleRow(statement));
              else truncated = true;
              hasRow = statement.step();
            }
            collected.push({ headers: headers.map(header => restoreConsoleHeader(header, typed.renames)), rows, truncated });
          }
        };
        const runStatement = async () => {
          try {
            await stepStatement();
          } catch (error) {
            throw namingBindFailure(error, typed.params);
          }
        };
        // A read cannot change anything (it steps under query_only), so it is
        // read only as far as the cap needs, one row past it to say it was
        // cut. Stepping it to the end, as a write must be, ran SELECT * over a
        // 7,000,000-row table to its last row: on the native engine, whose
        // binding materialises a statement's whole result at its first step,
        // that held every row in memory and took 15 s to show 5,000.
        let read = false;
        let boundedReadText = '';
        const readConsoleRowsBounded = async (text, columnCount) => {
          let body;
          try {
            body = normalizeViewSelectSql(text);
          } catch {
            return null;
          }
          // The native engine reads the rows as SQLite's JSON lines where it
          // can (its SQL.consoleLines, core/native/console-json-rows.js), on the
          // thread pool with the run's stop signal as any console statement
          // runs; whatever that read cannot answer is read below, as before.
          // Both are reads under the same boundary, and a stopped line read
          // ends the run rather than being read again.
          if (import.meta.env.DESKTOP_NATIVE_ENGINE) {
            const lines = (await SQL?.consoleLines?.(body, columnCount, maxRows, typed.params, stop?.signal)) ?? null;
            if (lines !== null) return lines;
          }
          let bounded;
          try {
            bounded = db.prepare(`SELECT * FROM (\n${body}\n) LIMIT ${maxRows + 1}`);
          } catch {
            return null;
          }
          try {
            if (typed.params.length > 0) bindConsoleParams(bounded, typed.params);
            const rows = [];
            let truncated = false;
            await settle(bounded);
            while (bounded.step()) {
              const row = consoleRow(bounded);
              // The subquery is the statement's own columns; anything else is
              // not the statement this reads for.
              if (row.length !== columnCount) return null;
              if (rows.length < maxRows) rows.push(row);
              else truncated = true;
            }
            return { rows, truncated };
          } finally {
            bounded.free();
          }
        };
        try {
          // Classified from its own first token: the compiled text also holds
          // the empty `;` statements before it (`SELECT 1;; SELECT 2`), which
          // isReadStatement does not read as a read, so the read would step
          // without the boundary.
          const text = statement.getSQL();
          if (script.startsWith(text, scriptAt)) scriptAt += text.length;
          else script = null;
          boundedReadText = text.slice(statementStart(text));
          read = isReadStatement(boundedReadText);
          if (!read) transactionHistory.unknown = true;
          // Compiled as a read's first word starts it, and not one: it runs
          // with writes allowed, so it is measured as a write is.
          if (!read && countersBefore === null) {
            countersBefore = readCounters();
            consoleTransaction.rebase(countersBefore);
          }
          if (!consoleStatementKeepsKeyOrder(boundedReadText, writableSchemaOn)) keyOrderConsoleDrops += 1;
          currentStatementText = boundedReadText;
          // Compiled (it starts as a read can) but never stepped: a WITH that
          // leads into a write. isReadStatement is not the boundary itself --
          // it can read a write as a read -- query_only is: on a read-only
          // database it is armed for the whole session, so a misread write
          // still steps with SQLite refusing it.
          if (readOnlyMode && !read) throw readOnlyConsoleRefusal(nextStatementKeyword(text), true);
          if (!read) openSessionAgain(boundedReadText);
          // The class a stop is decided by (src/core/console-stop.ts), from the
          // engine's state: a write discards unsaved work when the transaction
          // open at the run's start, which the page says holds unsaved edits,
          // is still the one open. On the WebAssembly engine that transaction
          // is a console BEGIN's, natively the session's. Work the engine saw
          // land in it counts as unsaved even where the page had not recorded
          // it yet (transactionHoldsWork).
          stop?.publish(read ? STATEMENT_READ
            : transactionAtStart && consoleTransaction.state.ended === null
              && (options.unsavedEdits === true || transactionWorkAtStart)
              && connectionInTransaction() === true ? STATEMENT_WRITE_DISCARDS : STATEMENT_WRITE);
          const openBefore = connectionInTransaction() === true;
          consoleTransaction.before(currentStatementText);
          if (read) {
            await readRefusingWritesAsync(runStatement);
          } else if (connectionInTransaction() === true) {
            // Interrupting a write inside a transaction rolls the whole
            // transaction back, the session's unsaved edits with it, and the
            // query deadline was the one thing that interrupted console
            // writes: it does not reach this one.
            const started = Date.now();
            deadline.suspendDeadline();
            try {
              await runStatement();
            } finally {
              deadline.resumeDeadline();
              untimedPastDeadlineMs = Math.max(untimedPastDeadlineMs, Date.now() - started - queryTimeout);
            }
          } else {
            await runStatement();
          }
          // A read ran under query_only (readRefusingWritesAsync): it changed nothing.
          consoleTransaction.after(currentStatementText, true, read);
          if (String(nextKeyword ?? '').toUpperCase() === 'PRAGMA' && connectionInTransaction() === true) {
            ignoredForeignKeys = ignoredForeignKeysValue(boundedReadText) ?? ignoredForeignKeys;
          }
          // A transaction this statement ended other than by a commit was
          // rolled back (a ROLLBACK, an OR ROLLBACK conflict, a trigger's
          // RAISE(ROLLBACK)), which can bring back rows a key-order read never saw.
          if (openBefore && connectionInTransaction() === false && !commitsWhatItEnds) keyOrderConsoleDrops += 1;
          currentStatementText = null;
          if (import.meta.env.DESKTOP_NATIVE_ENGINE) consoleTransaction.assertContinues();
          endUnusedSession('COMMIT');
        } finally {
          // iterateStatements()'s own next() frees the previous statement
          // lazily, right before preparing the next one -- but only on the
          // *next* call to next(). If statement.step() throws above (e.g. a
          // constraint violation), nothing would ever call next() again and
          // this statement would leak. Freeing explicitly here closes that
          // gap. The iterator then "frees" an already-freed statement
          // (this.stmt reset to NULL) on its own next() call; empirically
          // (and per the vendored Statement.prototype.free source) that is
          // a documented no-op -- sqlite3_finalize(NULL) is safe, and the
          // wrapper's own sentinel guards the JS-level bookkeeping.
          statement.free();
          stop?.publish(STATEMENT_NONE);
        }
      }
      if (capped) {
        // Release the tail without RUNNING it. Draining (rather than just
        // abandoning the iterator) is what frees its heap copy of the SQL: the
        // vendored StatementIterator releases that buffer only when it reaches
        // `done` or a prepare throws, and exposes no return()/close(), so
        // walking away would leak the script's bytes on every capped run --
        // i.e. on every EXPLAIN click.
        //
        // "Preparing does not execute" is ALMOST true, and the exception is
        // the whole reason for the guard below: some flag-setting pragmas take
        // effect at PREPARE time. Verified empirically against this vendored
        // wasm build -- draining `PRAGMA foreign_keys=ON` and `PRAGMA
        // query_only=ON` flipped both. `query_only` is the one that matters:
        // an EXPLAIN over `SELECT ...; PRAGMA query_only=ON;` would render its
        // plan, honestly report the tail as not executed, and leave the
        // connection silently write-locked.
        //
        // So: if anything in the tail even LOOKS like a pragma, do not drain
        // it. The trade is deliberate and one-directional -- a false positive
        // (the word "pragma" inside a string literal or a comment) costs one
        // leaked SQL buffer for that run and nothing else, while a false
        // negative would silently reconfigure the connection.
        const tail = iterator.getRemainingSQL?.() ?? '';
        if (/\bpragma\b/i.test(tail)) {
          statementsSkipped = true;
          return collected;
        }

        // A prepare error in the tail is swallowed deliberately: those
        // statements were not run, so their compile errors are not this run's
        // failure -- an EXPLAIN must still show its plan when a later
        // statement references a missing table. The iterator frees itself on
        // that path too (its own catch), so the buffer is released either way.
        //
        // Counting statements the drain actually yields is a stricter test
        // than inspecting leftover SQL text: a tail of nothing but whitespace
        // or comments yields none, and correctly reports nothing skipped.
        try {
          for (;;) {
            const step = iterator.next();
            if (step.done) break;
            statementsSkipped = true;
            step.value.free();
          }
        } catch {
          statementsSkipped = true;
        }
        return collected;
      }

      // NO leftover-SQL check on natural completion. There used to be one here
      // and it was unsound on both engines:
      //
      //   - sql.js's StatementIterator FREES its heap copy of the script inside
      //     the very next() call that reports `done`, but leaves its tail
      //     pointer dangling. getRemainingSQL() afterwards is a use-after-free:
      //     it decoded whatever byte the allocator had just written there, and
      //     a fresh worker running `SELECT 1` (no trailing `;`) reliably read
      //     back a stray 0x10 -- so the guard fired, and the failure path below
      //     discarded a correct, already-collected result set and reported a
      //     fabricated error instead.
      //   - the native shim's tail is a plain string slice, but its cursor does
      //     not advance past trailing trivia, so `SELECT 1; -- note` left
      //     "-- note" behind and tripped the guard on a perfectly complete run.
      //
      // Nor was it ever meaningful: BOTH iterators report `done` only when
      // sqlite3_prepare_v2 found no further statement in the tail, so by
      // construction there is no unexecuted statement left to warn about. The
      // one case that really did drop SQL -- an embedded NUL, which ends the
      // string prepare() sees -- is now refused up front, before anything runs,
      // on both engines. The CAPPED path above still inspects the tail, and is
      // safe to: it holds a live iterator.
      return collected;
    }, stop === null ? cancellationFlag : undefined, deadline, stop);
  } catch (error) {
    // Resolve, don't reject: see the header. The caller gets the failure AND
    // the mutation metadata for whatever ran before it.
    //
    // Duck-typed rather than `instanceof Error`: sql.js errors are constructed
    // in whatever realm initialized the WASM module, which in the unit-test
    // harness is not this worker's own realm, so a strict instanceof check
    // silently misses and double-wraps via String(error). Built BEFORE the
    // metadata read so a second failure there cannot lose the real one.
    let message = error?.name === 'ConsoleStoppedError' && error.before !== undefined
      ? getErrorMessage(error)
      : `statement ${statementIndex}: ${getErrorMessage(error)}`;
    // A statement that ran and failed; one that failed to prepare changed no row.
    if (currentStatementText !== null) consoleTransaction.after(currentStatementText, false);
    consoleTransaction.settle();
    try {
      endUnusedSession('ROLLBACK');
    } catch (stillOpen) {
      message += '. ' + getErrorMessage(stillOpen);
    }
    // A failed statement may have rolled the transaction back with it.
    keyOrderConsoleDrops += 1;
    const counted = mutationMetadataAfterFailure();
    const markGone = consoleRunRolledBack(mark);
    settleHistoryDrops('runConsole');
    // Again behind the last read: a failure there takes the transaction as one of the script's does.
    consoleTransaction.settle();
    const metadata = { ...counted, ...consoleMutation(consoleTransaction) };
    const rollback = consoleRollbackAnswer(consoleTransaction.state, markGone);
    const rolledBackLater = import.meta.env.DESKTOP_NATIVE_ENGINE && consoleTransaction.state.later;
    return fitConsoleAnswer({
      results: endRefused ? collected : [],
      error: message,
      // The user stopped the run (consoleStopControl).
      ...(stop?.stopped === true ? { stopped: true } : {}),
      // The host's words for a stop take the timeout's place (desktop-host.js consoleStopNotice).
      ...consoleNotice(stop?.stopped === true ? null : untimedWriteNotice(untimedPastDeadlineMs), ignoredForeignKeysNotice(ignoredForeignKeys)),
      ...rollback,
      ...(rolledBackLater ? { rolledBackLater } : {}),
      // Computed here rather than guessed by the caller from a `;` scan: the
      // worker knows how far it actually got, so the renderer's "statements
      // before the error were applied" note is only shown when statements
      // really did precede the failure, and none of them was taken back later.
      multiStatement: statementIndex > 1 && !rolledBackLater,
      statementsSkipped,
      ...metadata
    });
  }

  // The counters the tracker read after the last statement: the drain of a
  // capped run's tail compiles and runs nothing (a tail that may hold a
  // pragma is left alone), so they are still the database's. Where they could
  // not be read, they are read again, and a run they still cannot be read
  // after answers as the failure path does: its statements ran.
  const counted = mutationMetadataAfterFailure(consoleTransaction.lastCounters);
  const markGone = consoleRunRolledBack(mark);
  // Checking the history reads TEMP too. Only after it can we say which
  // changes still stand, including writes after the run's own COMMIT.
  const dropError = settleHistoryDrops('runConsole');
  consoleTransaction.settle();
  const metadata = { ...counted, ...consoleMutation(consoleTransaction) };
  const rollback = consoleRollbackAnswer(consoleTransaction.state, markGone);
  const { byError, later } = consoleTransaction.state;
  const failure = import.meta.env.DESKTOP_NATIVE_ENGINE && (byError || later)
    ? { error: dropError || CONSOLE_ROLLBACK, ...(later ? { rolledBackLater: true } : {}) }
    : {};
  const notice = consoleNotice(untimedWriteNotice(untimedPastDeadlineMs), ignoredForeignKeysNotice(ignoredForeignKeys));
  return fitConsoleAnswer({ results, statementsSkipped, ...metadata, ...notice, ...rollback, ...failure });
}

/**
 * The row a console statement stands on: get()'s values, with an INTEGER past
 * 2^53, which a number would round, as a BigInt. The page shows, copies and
 * exports its digits as they are.
 */
function consoleRow(statement) {
  // The runtime's binding makes only those a BigInt.
  if (import.meta.env.DESKTOP_NATIVE_ENGINE) return statement.get(null, { useBigInt: true });
  const row = statement.get();
  if (!row.some(value => Number.isInteger(value) && !Number.isSafeInteger(value))) return row;
  // sql.js makes every INTEGER of the row a BigInt; a REAL stays a number.
  const exact = statement.get(null, { useBigInt: true });
  return row.map((value, index) => typeof exact[index] === 'bigint' && !Number.isSafeInteger(value) ? exact[index] : value);
}

/**
 * The console's answer, cut to what this engine can return. A run writes
 * before it answers, so an answer the native frame refused would leave its
 * writes in the session with the host never told the run mutated: no undo
 * barrier, no unsaved mark. Rows are cut by halves, each cut result set marked
 * truncated as the row cap marks it, until the answer fits; the mutation
 * metadata stays whole.
 */
function fitConsoleAnswer(answer) {
  if (!measureEngineReply || !measureEngineReply(answer)) return answer;
  let keep = Math.max(0, ...answer.results.map(result => result.rows.length));
  for (;;) {
    keep = Math.floor(keep / 2);
    const cut = {
      ...answer,
      results: answer.results.map(result => result.rows.length > keep
        ? { ...result, rows: result.rows.slice(0, keep), truncated: true }
        : result)
    };
    if (keep === 0 || !measureEngineReply(cut)) return cut;
  }
}

const journalMode = () => db.exec('PRAGMA journal_mode')[0]?.values[0]?.[0];

/** Whether exportDatabase writes the database as one in WAL mode. A writable page-on-demand database is never in it. */
function savesInWalMode() {
  return !(storageMode === 'paged' && !readOnlyMode) && journalMode() === 'wal';
}

/**
 * Export the database to binary.
 *
 * @param {string} _name - Database name (ignored, uses 'main')
 * @returns {Promise<Uint8Array>} Binary database content
 */
async function exportDatabase(_name) {
  if (!db) throw new Error('No database initialized');
  const writablePaged = storageMode === 'paged' && !readOnlyMode;
  if (storageMode === 'paged' && readOnlyMode) {
    throw new Error(
      'paged databases are read-only snapshots; export() is only available ' +
      'on openPagedWritable instances'
    );
  }
  const limitError = () => new Error(
    'Cannot download this page-on-demand database: the merged image would ' +
    `exceed the ${pagedExportMaxBytes}-byte browser memory limit. Saving ` +
    'materializes the complete database in memory; use the desktop extension ' +
    'or reduce the database size.'
  );
  if (writablePaged && pagedFileSizeBytes > pagedExportMaxBytes) {
    throw limitError();
  }

  const walMode = savesInWalMode();
  let exported;
  try {
    exported = db.export();
    transactionBeganAtFile = false;
    // sql.js exports through the backup API and marks the copy as a
    // rollback-journal file; download a WAL database in WAL mode, as the
    // extension's save writes it.
    if (walMode && exported.length >= 20) {
      exported[18] = 2;
      exported[19] = 2;
    }
  } catch (error) {
    const message = getErrorMessage(error);
    if (writablePaged && /transaction is open|while a transaction/i.test(message)) {
      throw new Error(
        'Cannot save while a database transaction is open; retry after the edit completes.',
        { cause: error }
      );
    }
    throw error;
  }
  // Inserts can grow the merged image beyond the snapshotted base size. This
  // post-check cannot undo the allocation, but it prevents another oversized
  // transfer/Blob allocation and keeps the external limit exact.
  if (writablePaged && exported.byteLength > pagedExportMaxBytes) {
    throw limitError();
  }
  return exported;
}

/**
 * Export a table to various formats (CSV, JSON, SQL).
 * The worker RPC is request/response only: it cannot progressively transfer a
 * download. Keep the honest bounded fallback explicit by refusing a worst-case
 * source/output estimate above the effective cap, then return small assembly
 * chunks rather than one monolithic string. 16 MiB is a browser-download-path
 * policy default, not a physical limit -- hosts that move whole DB images
 * another way (e.g. the desktop's saveToDisk) may raise it via
 * exportOptions.maxExportBytes, up to a 1 GiB hard sanity ceiling.
 *
 * @param {Object} dbParams - Database parameters with 'table' property
 * @param {Array<string>} columns - Columns to export
 * @param {Object} _dbOptions - Database options (unused)
 * @param {Object} _tableStore - Table store (unused)
 * @param {Object} exportOptions - Export options including 'format', 'maxExportBytes'
 * @returns {Promise<Object>} Export result with contentChunks and filename
 */
async function exportTable(dbParams, columns, _dbOptions, _tableStore, exportOptions = {}) {
  if (!db) throw new Error('No database initialized');

  const table = dbParams?.table;
  if (!table) throw new Error('No table specified');

  const {
    format = 'csv',
    header = true,
    includeTableName = true,
    rowIds = null,
    maxExportBytes,
    utf8Chunks: utf8ChunksRequested
  } = exportOptions;
  if (!['csv', 'json', 'sql', 'excel'].includes(format)) {
    throw new Error(`Unsupported export format: ${format}`);
  }
  // Any positive integer cap under the hard ceiling is honored; anything else
  // (omitted, NaN, <= 0, non-integer) falls back to the web demo's own cap.
  const exportCapBytes = Number.isSafeInteger(maxExportBytes) && maxExportBytes > 0
    ? Math.min(maxExportBytes, EXPORT_MAX_BYTES_HARD_CEILING)
    : WEB_DEMO_EXPORT_MAX_BYTES;
  let predicateChunks = [{ sql: '', params: [] }];

  // Filter by rowIds if specified
  if (rowIds && rowIds.length > 0) {
    const identity = await resolveTableIdentity(table);
    if (rowIds.some(isPrimaryKeyRecordId) && !rowIds.every(isPrimaryKeyRecordId)) {
      throw new Error('Cannot mix rowid and primary-key row identities');
    }
    const seen = new Set();
    const uniqueRowIds = [];
    for (const rowId of rowIds) {
      const normalized = identity.kind === 'rowid' ? validateRowId(rowId) : rowId;
      const key = String(normalized);
      if (seen.has(key)) continue;
      seen.add(key);
      uniqueRowIds.push(normalized);
    }
    predicateChunks = buildRecordIdentityPredicateChunks(uniqueRowIds, identity);
  }

  const requestedColumns = columns && columns.length > 0
    ? columns
    : getExportProjectionColumns(table);
  const selectedColumns = format === 'sql'
    ? await withoutGeneratedColumns(table, requestedColumns)
    : requestedColumns;
  if (selectedColumns.length > SQLITE_MAX_RESULT_COLUMNS) {
    throw new Error(`Cannot export more than ${SQLITE_MAX_RESULT_COLUMNS} columns`);
  }
  const includeBlobBytes = format !== 'csv' && format !== 'excel';
  const textEncoding = normalizeCellTextEncoding(
    db.exec('PRAGMA encoding')[0]?.values?.[0]?.[0]
  );
  // Each row's CSV record, JSON object or INSERT values are written by SQLite
  // (export-lines.ts), a slow cell left packed in its line.
  const lineFormat = format === 'excel' ? 'csv' : format;
  // UTF-8 chunks (the desktop's exports on either engine) take each line's
  // bytes from SQLite as they are, with no string to encode again; a line's
  // bytes are its UTF-8 only in a UTF-8 database.
  const utf8Chunks = utf8ChunksRequested === true && textEncoding === 'utf-8';
  const jsonKeys = lineFormat === 'json' ? jsonExportKeys(selectedColumns) : null;
  const jsonFixedText = jsonKeys ? jsonExportLineSql(selectedColumns, jsonKeys).fixedText : null;
  // A table's column is what its row stores (SQLite refuses a
  // non-deterministic function in a generated column), and so is a view's
  // when its program reads the same value at every mention
  // (readsOneValueAMention): those are read straight. Any other source's
  // column (a virtual table's; a view's that calls random(), a time function
  // or a module) can be a new value at each mention: it is read once a row
  // through the cells subquery below (exportColumnsReadOnce,
  // exportLineReadingOnce). Decided in the export's savepoint, below; null
  // while every column is read straight.
  let readOnce = null;
  // One line per row stays within SQLite's 2,000-result-column ceiling. UTF-8
  // lines carry any plain TEXT (textCheck, export-lines.ts); a string line's
  // value tokens stay ASCII, which is what its byte count takes them for
  // (resolveExportLine).
  // `select`: the cells subquery's select list, or null for none.
  const lineOptions = { textCheck: utf8Chunks && cellHelpersApply(textEncoding) };
  const lineRead = () => readOnce !== null
    ? exportLineReadingOnce(lineFormat, selectedColumns, readOnce, jsonKeys, lineOptions)
    : {
      select: null,
      line: lineFormat === 'json'
        ? jsonExportLineSql(selectedColumns, jsonKeys, lineOptions).sql
        : lineFormat === 'sql'
          ? sqlExportValuesSql(selectedColumns, lineOptions)
          : csvExportLineSql(selectedColumns, lineOptions)
    };
  // A line mentions its column many times: the typeof() that picks a branch,
  // then the text that branch writes. Read straight from a view, SQLite
  // flattens the view into the line's query and evaluates the column once a
  // mention, so a random() column is a new value at each. Such a column is read
  // once a row in a subquery the OFFSET keeps SQLite from flattening (it runs
  // as a co-routine, a row at a time), so every mention reads the value that
  // was tested. The filter stays inside: it names the table's own identity
  // columns, which need not be selected.
  const cellsFrom = (select, whereSql, uncollated) => {
    // namesUnknownCollation: the columns under COLLATE BINARY, by their own names.
    const source = `${uncollated
      ? `(SELECT ${selectedColumns.map(column => `${escapeColumnReference(column)} COLLATE BINARY AS ${escapeIdentifier(column)}`).join(', ')} ` +
        `FROM ${escapeMainIdentifier(table)}${whereSql})`
      : `${escapeMainIdentifier(table)}${whereSql}`}`;
    return select !== null
      ? `FROM (SELECT ${select.join(', ')} FROM ${source} LIMIT -1 OFFSET 0)`
      : `FROM ${source}`;
  };
  const projectionOf = (line) =>
    `${utf8Chunks ? 'CAST(' : ''}${line}${utf8Chunks ? ' AS BLOB)' : ''} ` +
    `AS ${escapeIdentifier('__export_line')}`;
  const savepointName = createViewSavepointName('sp_export_rows');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  const rawRows = [];
  try {
    let estimatedBytes = 1024;
    for (const predicate of predicateChunks) {
      const whereSql = predicate.sql ? ` WHERE ${predicate.sql}` : '';
      estimatedBytes += estimateWebDemoExportBytes(
        table,
        selectedColumns,
        whereSql,
        predicate.params,
        format,
        exportCapBytes
      );
      if (!Number.isSafeInteger(estimatedBytes) || estimatedBytes > exportCapBytes) {
        throw exportLimitError(exportCapBytes);
      }
    }
    // After the estimate's read, which holds the savepoint's read lock: the
    // definition judged here is the one the lines read, even where another
    // connection can change the schema (the native engine).
    readOnce = exportColumnsReadOnce(table, selectedColumns);
    const { select, line } = lineRead();
    let uncollated = false;
    const readLines = (predicate) => {
      const whereSql = predicate.sql ? ` WHERE ${predicate.sql}` : '';
      const sql = `SELECT ${projectionOf(line)} ${cellsFrom(select, whereSql, uncollated)}`;
      return readRefusingWrites(() => db.exec(sql, predicate.params));
    };
    for (const predicate of predicateChunks) {
      let results;
      try {
        results = readLines(predicate);
      } catch (error) {
        if (uncollated || !namesUnknownCollation(error)) throw error;
        uncollated = true;
        results = readLines(predicate);
      }
      // One push per row: spreading a chunk's rows made them the arguments
      // of one call, which V8 refuses past about 125,000 and the native
      // runtime past 65,535.
      for (const row of results[0]?.values ?? []) rawRows.push(row);
    }
    runSingleStatement(`RELEASE ${savepointName}`);
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'exportTable');
    throw withUnreadableNameReason(error);
  }

  const headers = selectedColumns;
  const parseCell = (index, packed) => parseWebDemoExportCell(
    table,
    selectedColumns[index],
    packed,
    includeBlobBytes,
    textEncoding
  );
  const lines = rawRows.map((row, rowIndex) => {
    if (row.length !== 1 || !(utf8Chunks ? row[0] instanceof Uint8Array : typeof row[0] === 'string')) {
      throw new Error(`SQLite returned an invalid export line for row ${rowIndex}`);
    }
    return row[0];
  });

  const output = utf8Chunks
    ? new Utf8ExportChunkCollector(exportCapBytes)
    : new WebDemoExportChunkCollector(exportCapBytes);
  let mimeType = 'text/plain';
  let filename = `${table}.${format}`;

  switch (format) {
    case 'csv':
      exportLinesToCsv(headers, lines, header, output, parseCell);
      mimeType = 'text/csv';
      break;
    case 'json':
      exportLinesToJson(lines, jsonFixedText, output, parseCell);
      mimeType = 'application/json';
      break;
    case 'sql':
      exportLinesToSql(table, headers, lines, includeTableName, output, parseCell);
      mimeType = 'text/sql';
      break;
    case 'excel':
      // For Excel, just use CSV format (Excel can open CSV)
      exportLinesToCsv(headers, lines, header, output, parseCell);
      mimeType = 'text/csv';
      filename = `${table}.csv`;
      break;
  }

  return { contentChunks: output.finish(), filename, mimeType };
}

/**
 * @param {number} capBytes - The effective cap in force for this export (the
 *   web demo's own default, or a host-raised exportOptions.maxExportBytes).
 */
function exportLimitError(capBytes) {
  if (capBytes === WEB_DEMO_EXPORT_MAX_BYTES) {
    // Verbatim: this is the only wording a browser-hosted web demo caller
    // ever sees, and "use the desktop extension" is only true for them.
    return new Error(
      `Web demo exports are limited to ${WEB_DEMO_EXPORT_LIMIT_DESCRIPTION} because ` +
      'the worker RPC cannot stream downloads; use the desktop extension for larger exports.'
    );
  }
  const mebibytes = capBytes / (1024 * 1024);
  // The same on both engines: each gathers the whole export under this cap.
  return new Error(
    `This export is too large: it can need more than the ${mebibytes} MiB (${capBytes} bytes) ` +
    'an export may hold in memory. Choose fewer columns, or export a view that selects part of the rows.'
  );
}

function getExportProjectionColumns(table) {
  const statement = db.prepare(`SELECT * FROM ${escapeMainIdentifier(table)} LIMIT 0`);
  try {
    return statement.getColumnNames();
  } finally {
    statement.free();
  }
}

// SQLite refuses an INSERT that names a VIRTUAL or STORED generated column, so
// SQL exports list only the other columns, as sqlite3's .dump does; loading
// the file recomputes the generated values.
async function withoutGeneratedColumns(table, columns) {
  const generated = new Set(
    (await getTableInfo(table))
      .filter(column => column.isGenerated)
      .map(column => foldSqliteIdentifier(column.identifier))
  );
  const insertable = columns.filter(column => !generated.has(foldSqliteIdentifier(column)));
  if (insertable.length === 0) {
    throw new Error(
      `Cannot export ${table} as SQL: every selected column is generated, and SQLite ` +
      'computes generated values itself. Select at least one other column.'
    );
  }
  return insertable;
}

function decodeWebDemoExportHex(payload, expectedBytes, context) {
  const invalid = () => new Error(`SQLite returned invalid packed bytes for ${context}`);
  if (payload.length !== expectedBytes * 2) throw invalid();
  // Uint8Array.fromHex, where the engine has it (QuickJS and JavaScriptCore
  // do), decodes in C, 14x the loop below in QuickJS; it takes exactly the
  // hex digits of either case, which is what the test below admits.
  if (typeof Uint8Array.fromHex === 'function') {
    try {
      return Uint8Array.fromHex(payload);
    } catch {
      throw invalid();
    }
  }
  if (/[^0-9a-f]/i.test(payload)) throw invalid();
  const bytes = new Uint8Array(expectedBytes);
  for (let index = 0; index < expectedBytes; index++) {
    bytes[index] = Number.parseInt(payload.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function parseWebDemoExportCell(
  table,
  column,
  packed,
  includeBlobBytes,
  textEncoding
) {
  const context = `${table}.${column}`;
  if (typeof packed !== 'string') {
    throw new Error(`SQLite returned an invalid packed export cell for ${context}`);
  }
  const firstSeparator = packed.indexOf(':');
  const secondSeparator = packed.indexOf(':', firstSeparator + 1);
  if (firstSeparator !== 1 || secondSeparator < 0) {
    throw new Error(`SQLite returned malformed packed export metadata for ${context}`);
  }
  const storageCode = packed[0];
  const lengthText = packed.slice(firstSeparator + 1, secondSeparator);
  if (!/^(?:0|[1-9][0-9]*)$/.test(lengthText)) {
    throw new Error(`SQLite returned an unsafe byte length for ${context}`);
  }
  const byteLength = Number(lengthText);
  if (!Number.isSafeInteger(byteLength)) {
    throw new Error(`SQLite returned an unsafe byte length for ${context}`);
  }
  const payload = packed.slice(secondSeparator + 1);
  const storageClass = storageCode === 'n'
    ? 'null'
    : storageCode === 'i'
      ? 'integer'
      : storageCode === 'r'
        ? 'real'
        : storageCode === 't'
          ? 'text'
          : storageCode === 'b'
            ? 'blob'
            : null;
  if (!storageClass) {
    throw new Error(`SQLite returned an invalid storage class for ${context}`);
  }
  if (['null', 'integer', 'real'].includes(storageClass) && byteLength !== 0) {
    throw new Error(`SQLite returned invalid scalar byte metadata for ${context}`);
  }

  if (storageClass === 'null') {
    if (payload !== '') throw new Error(`SQLite returned a value for NULL cell ${context}`);
    return { storageClass, value: null };
  }
  if (storageClass === 'integer') {
    try {
      if (BigInt(payload).toString() !== payload) throw new Error();
    } catch {
      throw new Error(`SQLite returned non-canonical INTEGER text for ${context}`);
    }
    return { storageClass, value: payload };
  }
  if (storageClass === 'real') {
    const value = payload === 'Inf'
      ? Number.POSITIVE_INFINITY
      : payload === '-Inf'
        ? Number.NEGATIVE_INFINITY
        : Number(payload);
    if (Number.isNaN(value)) {
      throw new Error(`SQLite returned invalid REAL text for ${context}`);
    }
    return { storageClass, value };
  }
  if (storageClass === 'blob' && !includeBlobBytes) {
    if (payload !== '') throw new Error(`SQLite returned unexpected BLOB bytes for ${context}`);
    return { storageClass, value: null };
  }

  const bytes = decodeWebDemoExportHex(payload, byteLength, context);
  if (storageClass === 'blob') return { storageClass, value: bytes };
  try {
    return {
      storageClass,
      value: createCellTextDecoder(textEncoding).decode(bytes)
    };
  } catch {
    return {
      storageClass,
      value: bytes,
      unrepresentableTextBytes: bytes,
      textEncoding
    };
  }
}

function buildBalancedSqlSum(expressions) {
  if (expressions.length === 0) return '0';
  let level = expressions;
  while (level.length > 1) {
    const next = [];
    for (let index = 0; index < level.length; index += 2) {
      next.push(index + 1 < level.length
        ? `(${level[index]} + ${level[index + 1]})`
        : level[index]);
    }
    level = next;
  }
  return level[0];
}

function estimateWebDemoExportBytes(table, columns, whereSql, params, format, capBytes) {
  // A left-deep `a + b + ...` exceeds SQLite's expression-depth limit on wide
  // tables. A balanced sum keeps the estimate in one snapshot-consistent scan.
  // Every cell counts 64 bytes, TEXT six times its bytes more and a BLOB its
  // encoded length; octet_length() reads no overflow page.
  const estimateCells = buildBalancedSqlSum(columns.map(column => {
    const identifier = escapeColumnReference(column);
    const bytes = `octet_length(${identifier})`;
    const blobEstimate = format === 'csv' || format === 'excel'
      ? ''
      : format === 'json'
        ? `WHEN 'blob' THEN ((${bytes} + 2) / 3) * 4 `
        : `WHEN 'blob' THEN ${bytes} * 2 `;
    return `CASE typeof(${identifier}) WHEN 'text' THEN ${bytes} * 6 ${blobEstimate}ELSE 0 END`;
  }));
  const result = db.exec(
    `SELECT COUNT(*), COALESCE(SUM(${estimateCells}), 0) ` +
    `FROM ${escapeMainIdentifier(table)}${whereSql}`,
    params
  );
  const row = result[0]?.values?.[0] ?? [0, 0];
  const rowCount = Number(row[0]);
  const estimatedBytes = Number(row[1]) + rowCount * (128 + 64 * columns.length);
  if (!Number.isSafeInteger(estimatedBytes) || estimatedBytes < 0) {
    // Overflow/corruption in the SQL SUM, not a real over-cap estimate -- this
    // refuses regardless of what cap was requested, but still needs it to
    // report an accurate limit in the message.
    throw exportLimitError(capBytes);
  }
  return estimatedBytes;
}

function utf8ByteLength(value) {
  let bytes = 0;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const low = value.charCodeAt(index + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        bytes += 4;
        index++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

class WebDemoExportChunkCollector {
  constructor(capBytes = WEB_DEMO_EXPORT_MAX_BYTES) {
    this.chunks = [];
    this.pending = '';
    this.outputBytes = 0;
    this.capBytes = capBytes;
  }

  append(value) {
    this.appendCounted(value, utf8ByteLength(value));
  }

  /** Appends `value`, whose UTF-8 length the caller has counted already. */
  appendCounted(value, utf8Bytes) {
    this.outputBytes += utf8Bytes;
    if (!Number.isSafeInteger(this.outputBytes) || this.outputBytes > this.capBytes) {
      throw exportLimitError(this.capBytes);
    }

    let offset = 0;
    while (offset < value.length) {
      let take = Math.min(
        WEB_DEMO_EXPORT_CHUNK_CHARS - this.pending.length,
        value.length - offset
      );
      const boundary = offset + take;
      if (
        boundary < value.length &&
        take > 0 &&
        value.charCodeAt(boundary - 1) >= 0xd800 &&
        value.charCodeAt(boundary - 1) <= 0xdbff &&
        value.charCodeAt(boundary) >= 0xdc00 &&
        value.charCodeAt(boundary) <= 0xdfff
      ) {
        take--;
      }
      if (take === 0) {
        this.flush();
        continue;
      }
      this.pending += value.slice(offset, offset + take);
      offset += take;
      if (this.pending.length >= WEB_DEMO_EXPORT_CHUNK_CHARS) this.flush();
    }
  }

  flush() {
    if (this.pending.length > 0) {
      this.chunks.push(this.pending);
      this.pending = '';
    }
  }

  finish() {
    this.flush();
    return this.chunks;
  }
}

/** Bytes buffered before a UTF-8 export chunk is cut. */
const UTF8_EXPORT_CHUNK_BYTES = 1024 * 1024;

/**
 * WebDemoExportChunkCollector's counterpart for UTF-8 chunks (Uint8Array),
 * which the desktop's exports ask for: they are written to the file in turn
 * (native-host.js) or joined as bytes (desktop-host.js), so a chunk may hold
 * any part of a character.
 */
class Utf8ExportChunkCollector {
  constructor(capBytes) {
    this.chunks = [];
    this.buffer = new Uint8Array(UTF8_EXPORT_CHUNK_BYTES);
    this.used = 0;
    this.outputBytes = 0;
    this.capBytes = capBytes;
    this.encoder = new TextEncoder();
  }

  append(value) {
    this.appendBytes(this.encoder.encode(value));
  }

  // Counts by encoding, whatever the caller's count.
  appendCounted(value, _utf8Bytes) {
    this.append(value);
  }

  appendBytes(bytes) {
    this.outputBytes += bytes.length;
    if (!Number.isSafeInteger(this.outputBytes) || this.outputBytes > this.capBytes) {
      throw exportLimitError(this.capBytes);
    }
    if (bytes.length > this.buffer.length - this.used) {
      this.flush();
      if (bytes.length >= this.buffer.length) {
        this.chunks.push(bytes);
        return;
      }
    }
    this.buffer.set(bytes, this.used);
    this.used += bytes.length;
  }

  flush() {
    if (this.used > 0) {
      this.chunks.push(this.buffer.slice(0, this.used));
      this.used = 0;
    }
  }

  finish() {
    this.flush();
    return this.chunks;
  }
}

/**
 * A line as SQLite wrote it, or with its slow cells encoded by `encode`
 * (export-lines.ts). `asciiTokens`: every value token in it is SQLite's own,
 * which are ASCII, so its UTF-8 length needs no count. A line read as UTF-8
 * bytes with no slow cell stays `bytes`. `csv`: a ';' in a token SQLite left
 * unquoted is quoted first (export-lines.ts), tested here, with the line's type
 * told once, since the native engine's interpreter pays for every call and
 * type test a line.
 */
function resolveExportLine(line, encode, csv) {
  if (line instanceof Uint8Array) {
    if (csv && line.indexOf(0x3b) !== -1) line = quoteSemicolonTokenBytes(line);
    // U+0001 starts a slow cell and is never part of a token or a key.
    if (line.indexOf(1) === -1) return { bytes: line };
    line = utf8ExportDecoder.decode(line);
  } else if (csv && line.indexOf(';') !== -1) {
    line = quoteSemicolonTokens(line);
  }
  return line.indexOf(SLOW_EXPORT_CELL_START) === -1
    ? { text: line, asciiTokens: true }
    : { text: resolveSlowExportCells(line, encode), asciiTokens: false };
}

// ignoreBOM: txiki's decoder keeps U+FEFF only with it, wherever it stands.
const utf8ExportDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Write CSV records: the header, then each row's line.
 */
function exportLinesToCsv(headers, lines, includeHeader, output, parseCell) {
  let wroteLine = false;
  const writeLine = (text, utf8Bytes) => {
    if (wroteLine) output.appendCounted('\n', 1);
    // A record of one empty field is written as "": as a blank line it would
    // be no record at all to CSV readers at the end of the file, and to many
    // readers anywhere.
    if (text === '') output.appendCounted('""', 2);
    else if (utf8Bytes === undefined) output.append(text);
    else output.appendCounted(text, utf8Bytes);
    wroteLine = true;
  };
  if (includeHeader) {
    writeLine(headers.map(value => encodeCsvExportCell({
      storageClass: 'text',
      value
    })).join(','));
  }
  const encode = (index, packed) => encodeCsvExportCell(parseCell(index, packed));
  for (const line of lines) {
    const { bytes, text, asciiTokens } = resolveExportLine(line, encode, true);
    if (bytes === undefined) writeLine(text, asciiTokens ? text.length : undefined);
    else if (bytes.length === 0) writeLine('');
    else {
      if (wroteLine) output.appendCounted('\n', 1);
      output.appendBytes(bytes);
      wroteLine = true;
    }
  }
}

/**
 * Write the JSON array of row objects, each row's text as SQLite wrote it;
 * `fixedText` is the part of every row that is not a value (keys, indent).
 */
function exportLinesToJson(lines, fixedText, output, parseCell) {
  // SQLite's value tokens are ASCII; the keys may not be.
  const fixedExtraBytes = utf8ByteLength(fixedText) - fixedText.length;
  const encode = (index, packed) => encodeJsonExportCell(parseCell(index, packed));
  output.appendCounted('[', 1);
  for (let rowIndex = 0; rowIndex < lines.length; rowIndex++) {
    output.appendCounted(rowIndex === 0 ? '\n' : ',\n', rowIndex === 0 ? 1 : 2);
    const { bytes, text, asciiTokens } = resolveExportLine(lines[rowIndex], encode);
    if (bytes !== undefined) output.appendBytes(bytes);
    else if (asciiTokens) output.appendCounted(text, text.length + fixedExtraBytes);
    else output.append(text);
  }
  if (lines.length === 0) output.appendCounted(']', 1);
  else output.appendCounted('\n]', 2);
}

/**
 * Write SQL INSERT statements, one a row, each row's VALUES list as SQLite
 * wrote it.
 */
function exportLinesToSql(table, headers, lines, includeTableName, output, parseCell) {
  const tableName = includeTableName ? escapeIdentifier(table) : '"table_name"';
  const columnList = headers.map(escapeIdentifier).join(', ');
  const prefix = `INSERT INTO ${tableName} (${columnList}) VALUES (`;
  // The statement's head is the same text every row: counted, and for UTF-8
  // chunks encoded, once.
  const prefixBytes = new TextEncoder().encode(prefix);
  const appendPrefix = output instanceof Utf8ExportChunkCollector
    ? () => output.appendBytes(prefixBytes)
    : () => output.appendCounted(prefix, prefixBytes.length);
  const encode = (index, packed) => encodeSqlExportCell(parseCell(index, packed));
  for (let rowIndex = 0; rowIndex < lines.length; rowIndex++) {
    if (rowIndex > 0) output.appendCounted('\n', 1);
    appendPrefix();
    const { bytes, text, asciiTokens } = resolveExportLine(lines[rowIndex], encode);
    if (bytes !== undefined) output.appendBytes(bytes);
    else if (asciiTokens) output.appendCounted(text, text.length);
    else output.append(text);
    output.appendCounted(');', 2);
  }
}

/**
 * Functions that read the clock. 'now' is read once a step (sqlite3_step), so
 * the mentions of a column in one row's line, which one step evaluates, read
 * one time. A call runs once instead where its code is first reached when
 * SQLite computes it once (OP_Once): one whose arguments are all constant, or
 * one inside a subquery SQLite runs once; two mentions can then see two
 * times in one export.
 */
const CLOCK_FUNCTIONS = new Set([
  'julianday', 'unixepoch', 'date', 'time', 'datetime', 'strftime', 'timediff',
  'datedebug', 'current_date', 'current_time', 'current_timestamp'
]);
// SQLITE_DETERMINISTIC in pragma_function_list's flags.
const SQLITE_DETERMINISTIC_FLAG = 0x800;
// Per connection: whether SQLite marks every scalar overload of a function
// name deterministic. A connection's functions are those its engine
// registered at open; nothing the worker runs registers another.
const deterministicByDatabase = new WeakMap();

/**
 * Whether reading `columns` of main.`source` gives one value at every
 * mention in a row, judged from the program SQLite compiles for it: no
 * virtual table (a module answers each read of a column itself), no clock
 * function that runs once where its code is first reached (inside an
 * OP_Once block: CLOCK_FUNCTIONS), and no other scalar function but those
 * every scalar overload of whose name SQLite marks deterministic (SQLite's
 * own list: the `pragma.` schema, since a view or table of the file's named
 * pragma_function_list would answer for the bare name). Aggregate and window
 * functions are not judged: SQLite does not flatten a view that computes them
 * ("We no longer attempt to flatten aggregate subqueries"; nor one with a
 * window function), so its rows come from its own co-routine and every
 * mention reads the one result; the scalar functions in their arguments are
 * judged. A view of views is judged whole: the program is the flattened one.
 * Anything this cannot read, or an EXPLAIN that fails or answers in another
 * shape, is null: the cells are then read once a row, and that read reports
 * any error. `columns` empty judges the source's FROM and WHERE alone.
 */
function readsOneValueAMention(source, columns) {
  try {
    const program = explainProgram(`SELECT ${columns.length > 0 ? columns.map(escapeColumnReference).join(', ') : 'NULL'} FROM ${escapeMainIdentifier(source)}`);
    if (program === null) return null;
    const called = new Set();
    // [first, end) of each OP_Once block: it runs on the first pass only.
    const once = [];
    const clockCalls = [];
    for (const [addr, opcode, , p2, , p4] of program) {
      // VOpen, VFilter, VColumn, ...: a virtual table.
      if (/^V[A-Z]/.test(opcode)) return false;
      if (opcode === 'Once') {
        once.push([Number(addr) + 1, Number(p2)]);
        continue;
      }
      if (opcode !== 'Function' && opcode !== 'PureFunc') continue;
      // P4 names the function as "name(nArg)".
      const name = /^(.+)\(-?\d+\)$/.exec(String(p4))?.[1]?.toLowerCase();
      if (!name) return null;
      if (CLOCK_FUNCTIONS.has(name)) clockCalls.push(Number(addr));
      else called.add(name);
    }
    if (once.some(([first, end]) => !Number.isSafeInteger(first) || !Number.isSafeInteger(end))) return null;
    if (clockCalls.some(at => !Number.isSafeInteger(at))) return null;
    if (clockCalls.some(at => once.some(([first, end]) => at >= first && at < end))) return false;
    if (called.size === 0) return true;
    let known = deterministicByDatabase.get(db);
    if (known === undefined) deterministicByDatabase.set(db, known = new Map());
    const unknown = [...called].filter(name => !known.has(name));
    if (unknown.length > 0) {
      for (const line of readFirstColumnValues(
        `SELECT lower(name) || ',' || min((flags & ${SQLITE_DETERMINISTIC_FLAG}) <> 0) FROM pragma.pragma_function_list ` +
        `WHERE type = 's' AND lower(name) IN (${unknown.map(() => '?').join(', ')}) GROUP BY lower(name)`,
        unknown
      )) {
        const comma = String(line).lastIndexOf(',');
        known.set(String(line).slice(0, comma), String(line).slice(comma + 1) === '1');
      }
      // A name with no scalar overload (none listed) is not deterministic.
      for (const name of unknown) if (!known.has(name)) known.set(name, false);
    }
    return [...called].every(name => known.get(name) === true);
  } catch {
    return null;
  }
}

/** EXPLAINs one export may run to judge its columns apart (exportColumnsReadOnce). */
const MAX_EXPORT_JUDGEMENTS = 64;

/**
 * The columns of main.`source` an export reads once a row
 * (exportLineReadingOnce): null when it reads every one straight (a table; a
 * view whose program reads one value at every mention of each,
 * readsOneValueAMention), else, per column, true where it does not. A view's
 * columns are judged together, then its FROM and WHERE alone (where they fail,
 * every column does), then by halves down to the column, at most
 * MAX_EXPORT_JUDGEMENTS programs, past which a column not yet judged is read
 * once a row: a view of fifty columns with one clock column reads that one
 * column once a row and the rest straight. Every column is read once a row
 * when a program cannot be judged.
 *
 * Kept per connection with the history's schema facts (schemaFactsFor): the
 * decision is the view's definition's and the connection's functions', and
 * the facts are dropped when either can have changed (any message outside
 * SCHEMA_STABLE_METHODS, a failed message, the native shim's
 * schemaGeneration, the main schema cookie). One a program could not judge
 * is not kept. Called in the export's savepoint, after its first read, with
 * the cookie read again there, so what is judged or found kept is the
 * definition the lines read.
 */
function exportColumnsReadOnce(source, columns) {
  // The cookie read earlier in this message, if any, predates the savepoint's
  // read lock: read it again (schemaFactsFor reads it once a message).
  schemaFactsMessage += 1;
  const facts = schemaFactsFor();
  const key = schemaFactKey('export reads once', source, columns);
  if (facts?.has(key)) return facts.get(key);
  let settled = true;
  let judgements = 0;
  const readsOne = (subset) => {
    judgements += 1;
    const judged = readsOneValueAMention(source, subset);
    if (judged === null) settled = false;
    return judged === true;
  };
  let once = null;
  if (!factIsMainTable(source) && !readsOne(columns)) {
    once = new Array(columns.length).fill(true);
    const judge = (start, end) => {
      if (!settled || judgements >= MAX_EXPORT_JUDGEMENTS) return;
      if (readsOne(columns.slice(start, end))) {
        once.fill(false, start, end);
        return;
      }
      if (end - start === 1) return;
      const middle = (start + end) >> 1;
      judge(start, middle);
      judge(middle, end);
    };
    if (columns.length > 1 && readsOne([])) {
      const middle = columns.length >> 1;
      judge(0, middle);
      judge(middle, columns.length);
    }
    if (!settled) once.fill(true);
    Object.freeze(once);
  }
  if (facts && settled) keepSchemaFact(facts, key, once);
  return once;
}

/**
 * The rows [addr, opcode, p1, p2, p3, p4, p5] of EXPLAIN `sql`, or null when
 * EXPLAIN answers in another shape. Natively read without the shim's
 * column-name probe (sqljs-shim.js explainProgram, which compiles through the
 * same chokepoint); sql.js reads it as any statement.
 */
function explainProgram(sql) {
  if (typeof db.explainProgram === 'function') return db.explainProgram(sql);
  const program = db.exec(`EXPLAIN ${sql}`)[0];
  if (program?.columns?.[1] !== 'opcode' || program.columns[3] !== 'p2' || program.columns[5] !== 'p4') return null;
  return program.values;
}

/**
 * isMainTable, kept with the schema facts on its own: a table's exports read
 * it straight whatever columns each selects, so a new column list asks
 * nothing.
 */
const factIsMainTable = (table) => schemaFact(schemaFactKey('main table', table), () => isMainTable(table));

/** True for an ordinary table of main (not a view, a virtual or a shadow table). */
function isMainTable(table) {
  return readFirstColumnValues(
    `SELECT 1 FROM pragma.pragma_table_list ` +
    `WHERE "schema" = 'main' AND "name" = ? COLLATE NOCASE AND "type" = 'table' LIMIT 1`,
    [table]
  ).length > 0;
}

async function findTableIdentity(table) {
  const metadata = db.exec(
    `SELECT "type", "wr" FROM pragma.pragma_table_list ` +
    `WHERE "schema" = 'main' AND "name" = ? LIMIT 1`,
    [table]
  );
  if ((metadata[0]?.values.length ?? 0) === 0) return undefined;
  const kind = classifyTableIdentity(metadata[0].values[0][0], metadata[0].values[0][1]);
  if (!kind) return undefined;
  if (kind === 'rowid') return { kind: 'rowid' };
  const columns = primaryKeyColumnsFromTableInfo(await getTableInfo(table));
  if (columns.length === 0) {
    throw new Error(`WITHOUT ROWID table ${table} has no declared primary key`);
  }
  return { kind: 'primaryKey', columns };
}

async function resolveTableIdentity(table) {
  const identity = await findTableIdentity(table);
  if (!identity) throw new Error(`Table not found: ${table}`);
  if (identity.kind === 'rowid') {
    const authority = db.exec(ROWID_TABLE_AUTHORITY_SQL, [table, table]);
    if ((authority[0]?.values.length ?? 0) !== 1) {
      throw new Error(
        `Table ${table} is read-only because a declared "rowid" column ` +
        `shadows SQLite's intrinsic row identity`
      );
    }
  }
  return identity;
}

function unresolvableTriggeredPrimaryKeyUpdateError(table) {
  return new Error(
    `An UPDATE trigger changed or removed the primary-key identity in ${table}; ` +
    'the edit was rolled back because SQLite Explorer cannot safely identify the resulting row.'
  );
}

/**
 * @param {{statements?: ReturnType<typeof createStatementCache>, textEncoding?: string}} [batch]
 *   a batched caller's statement cache and the database's text encoding, read
 *   once for the batch rather than once per row
 */
function readPrimaryKeyRecordId(table, identity, predicate, missingRowError, batch = {}) {
  const sql = `SELECT ${buildByteFaithfulPrimaryKeyProjection(identity)} ` +
    `FROM ${escapeMainIdentifier(table)} WHERE ${predicate.sql} LIMIT 2`;
  const params = normalizeBindParams(predicate.params);
  const rows = batch.statements
    ? batch.statements.rows(sql, params, { useBigInt: true })
    : db.exec(sql, params, { useBigInt: true })[0]?.values ?? [];
  if (rows.length === 0) {
    throw missingRowError ?? new Error(`Updated row in ${table} no longer exists`);
  }
  if (rows.length !== 1) {
    throw new Error(`Primary-key identity for ${table} matched more than one row`);
  }
  return encodeByteFaithfulPrimaryKeyRecordId(
    identity,
    rows[0],
    batch.textEncoding ?? normalizeCellTextEncoding(db.exec('PRAGMA encoding')[0]?.values?.[0]?.[0]),
    `Cannot resolve updated identity in ${table}`
  );
}

function readRowIdAliasColumn(table) {
  const result = db.exec(ROWID_ALIAS_COLUMN_SQL, [table]);
  return parseRowIdAliasColumn(result[0]?.values ?? [], table);
}

function buildMainDeleteTriggerProbeSql(table) {
  return `EXPLAIN DELETE FROM ${escapeMainIdentifier(table)} WHERE 0`;
}

function assertUpdateHasNoTargetTableTriggerWrites(
  table,
  columns,
  hasIntrinsicRowId = true
) {
  const rootPageResult = db.exec(
    MAIN_TABLE_ROOT_PAGE_SQL,
    normalizeBindParams([table]),
    { useBigInt: true }
  );
  const rootPage = parseMainTableRootPage(
    rootPageResult[0]?.values ?? [],
    table
  );
  const result = db.exec(
    buildUpdateTriggerProbeSql(table, columns, hasIntrinsicRowId),
    normalizeBindParams(hasIntrinsicRowId ? [0] : []),
    { useBigInt: true }
  );
  assertNoApplicableUpdateTriggerTargetWrites(
    table,
    rootPage,
    result[0]?.values ?? [],
    hasIntrinsicRowId ? 'rowid' : 'primary-key'
  );
}

function assertMutationHasNoUntrackedPrograms(operation, table, columns = []) {
  const sql = operation === 'INSERT'
    ? buildInsertTriggerProbeSql(table, columns)
    : buildMainDeleteTriggerProbeSql(table);
  const result = db.exec(sql, [], { useBigInt: true });
  assertNoUntrackedMutationPrograms(operation, table, result[0]?.values ?? []);
}

function readUpdatedRowId(
  table,
  aliasColumn,
  previousRowId,
  updatedColumn,
  updatedValue
) {
  const aliasWasUpdated = aliasColumn !== undefined
    && updatedColumn !== undefined
    && sqliteIdentifiersEqual(aliasColumn, updatedColumn);
  const predicateColumn = aliasWasUpdated ? escapeIdentifier(aliasColumn) : 'rowid';
  const candidate = aliasWasUpdated ? updatedValue : previousRowId;
  const result = db.exec(
    `SELECT CAST(rowid AS TEXT) FROM ${escapeMainIdentifier(table)} ` +
    `WHERE ${predicateColumn} = ? LIMIT 2`,
    normalizeBindParams([candidate ?? null]),
    { useBigInt: true }
  );
  const rows = result[0]?.values ?? [];
  if (rows.length === 0) throw unresolvableTriggeredRowIdUpdateError(table);
  if (rows.length !== 1) {
    throw new Error(`Rowid identity for ${table} matched more than one row`);
  }
  return validateRowId(rows[0][0]);
}

function applyJsonPatchValue(currentValue, patch) {
  const patchText = typeof patch === 'string' ? patch : JSON.stringify(patch);
  const value = db.exec(
    `SELECT json_patch(COALESCE(?, '{}'), ?)`,
    normalizeBindParams([currentValue, patchText])
  )[0]?.values?.[0]?.[0];
  if (typeof value !== 'string') {
    throw new Error('SQLite returned an invalid json_patch result');
  }
  return value;
}

function updateRowIdAliasCellBatchWithinSavepoint(
  table,
  aliasColumn,
  updates,
  editLimitBytes,
  isHistoryReplay
) {
  const textEncoding = getCellTextEncoding();
  const updatesByRow = new Map();
  for (const update of updates) {
    const rowId = validateRowId(update.rowId);
    const rowUpdates = updatesByRow.get(rowId) ?? [];
    rowUpdates.push({ ...update, rowId });
    updatesByRow.set(rowId, rowUpdates);
  }

  const results = [];
  for (const [rowId, rowUpdates] of updatesByRow) {
    const columns = [...new Set(rowUpdates.map(update => update.column))];
    if (columns.length !== rowUpdates.length) {
      throw new Error(`Batch update for ${table} contains the same column more than once`);
    }
    const current = db.exec(
      `SELECT ${columns.map(buildStoredCellStateProjection).join(', ')} ` +
      `FROM ${escapeMainIdentifier(table)} WHERE rowid = ? LIMIT 2`,
      normalizeBindParams([rowId]),
      { useBigInt: true }
    )[0];
    if ((current?.values.length ?? 0) !== 1) {
      throw new Error(`Cannot update ${table}: row identity no longer exists`);
    }

    const preparedUpdates = rowUpdates.map((update, index) => {
      const priorState = parseStoredCellState(
        current.values[0][index * 2],
        current.values[0][index * 2 + 1],
        `${table}.${update.column}`,
        { textEncoding }
      );
      const priorValue = priorState.value;
      const prepared = prepareCellUpdateForStorage(
        update.value,
        priorValue,
        update.operation ?? 'set'
      );
      const storedValue = prepared.operation === 'json_patch'
        ? applyJsonPatchValue(priorValue, prepared.value)
        : prepared.value;
      if (!isHistoryReplay && prepared.operation === 'json_patch') {
        assertCellValueWithinEditLimit(storedValue, editLimitBytes);
      }
      return { update, priorValue, priorState, prepared, storedValue };
    });
    let newRowId = rowId;
    for (const preparedUpdate of preparedUpdates) {
      const escapedColumn = escapeIdentifier(preparedUpdate.update.column);
      const useNativePatch = preparedUpdate.prepared.operation === 'json_patch';
      const storedBindValue = useNativePatch
        ? (typeof preparedUpdate.prepared.value === 'string'
            ? preparedUpdate.prepared.value
            : JSON.stringify(preparedUpdate.prepared.value))
        : preparedUpdate.storedValue;
      const expression = useNativePatch
        ? `json_patch(COALESCE(${escapedColumn}, '{}'), ?)`
        : bindPlaceholder(preparedUpdate.storedValue);
      db.run(
        `UPDATE OR ABORT ${escapeMainIdentifier(table)} SET ${escapedColumn} = ${expression} ` +
        'WHERE rowid = ?',
        normalizeBindParams([storedBindValue, newRowId])
      );
      const changes = db.exec('SELECT changes()')[0]?.values?.[0]?.[0];
      if (changes !== 1) {
        throw new Error(`Cannot update ${table}: row identity no longer exists`);
      }
      newRowId = readUpdatedRowId(
        table,
        aliasColumn,
        newRowId,
        preparedUpdate.update.column,
        preparedUpdate.storedValue
      );
    }
    const post = db.exec(
      `SELECT ${columns.map(buildStoredCellStateProjection).join(', ')} ` +
      `FROM ${escapeMainIdentifier(table)} WHERE rowid = ? LIMIT 2`,
      normalizeBindParams([newRowId]),
      { useBigInt: true }
    )[0];
    if ((post?.values.length ?? 0) !== 1) {
      throw unresolvableTriggeredRowIdUpdateError(table);
    }
    for (const [index, preparedUpdate] of preparedUpdates.entries()) {
      results.push({
        rowId,
        newRowId,
        columnName: preparedUpdate.update.column,
        newValue: preparedUpdate.prepared.value,
        priorState: preparedUpdate.priorState,
        postState: parseStoredCellState(
          post.values[0][index * 2],
          post.values[0][index * 2 + 1],
          `${table}.${preparedUpdate.update.column}`,
          { textEncoding }
        ),
        operation: preparedUpdate.prepared.operation
      });
    }
  }
  return results;
}

/**
 * What gives SQLite a rowid table's rows in the order (column, rowid) without
 * a sorter, so that it stops at a page's last row: 'index', an index on the
 * column; 'table', its own b-tree (the column is its INTEGER PRIMARY KEY);
 * null when it has to sort.
 */
const factSortOrderSource = (table, column) => schemaFact(schemaFactKey('sorted by index', table, column), () => {
  const plan = db.exec(`EXPLAIN QUERY PLAN SELECT ${escapeIdentifier(column)}, "rowid" FROM ${escapeMainIdentifier(table)} ` +
    `ORDER BY ${escapeIdentifier(column)}, "rowid" LIMIT 1`)[0]?.values ?? [];
  const steps = plan.map(row => String(row[3]));
  if (steps.length === 0 || steps.some(step => step.startsWith('USE TEMP B-TREE'))) return null;
  return / USING (COVERING )?INDEX /.test(steps[0]) ? 'index' : 'table';
});

/**
 * Below this OFFSET an unfiltered page an index orders is read by OFFSET when
 * its seek would have to sort the page's keys: skipping an index entry costs
 * 120 to 210 instructions, sorting a 5,000-row page's TEXT keys 24 million
 * natively and 50 million in sql.js.
 */
const INDEX_OFFSET_MAX = 200_000;

/**
 * A rowid table's seek plan where an index supplies the sort. A walk down has
 * the NULL run ahead of an anchor outside it, and a walk up every value ahead
 * of one inside it: the plan then tells the seek to read index ranges only
 * (plan.sortIndex, buildKeysetRanges). offset is the page's when no filter is
 * active, else Infinity: near the start, a page whose seek sorts keys (one
 * read backwards, one of two ranges) answers undefined and is read by OFFSET.
 */
function keysetPlanOverIndex(table, plan, offset) {
  if (!plan.nullableSortKey || !plan.values) return plan;
  const down = (plan.direction === 'DESC') !== (plan.mode === 'before');
  const inNulls = plan.values[0] === null;
  const column = plan.keyColumns[0];
  if (down === inNulls && plan.mode !== 'before') return plan;
  const sortedBy = factSortOrderSource(table, column);
  if (sortedBy === null) return plan;
  if (sortedBy === 'index' && offset <= INDEX_OFFSET_MAX) return undefined;
  if (down === inNulls) return plan;
  const hasNulls = inNulls || Number(readRefusingWrites(() => executeWithProgressHandler(() => db.exec(
    `SELECT EXISTS (SELECT 1 FROM ${escapeMainIdentifier(table)} WHERE ${escapeIdentifier(column)} IS NULL)`
  )))[0]?.values?.[0]?.[0]) !== 0;
  return { ...plan, sortIndex: { hasNulls } };
}

/** The last exact row count read of each table, by connection: an estimate for readFilteredSort, never an answer. */
const lastRowCounts = new WeakMap();

/**
 * The read of a filtered page an index orders, when it is not SQLite's own walk
 * of that index (filtered-sort.ts), and what it reads; else undefined. key and
 * plan are the page's; a page at an OFFSET keeps SQLite's walk. snapshot.open
 * is set when this began the read transaction its reads and the page's share,
 * so that another program's commit cannot fall between them: the caller ends it.
 * Native only: sql.js has the whole file in memory, where a lookup costs little
 * more than a scan's row, and the probe made most such pages dearer.
 */
function filteredSortOverIndex(table, key, plan, offset, limit, whereClauses, filterParams, snapshot) {
  if (!import.meta.env.DESKTOP_NATIVE_ENGINE || !key?.nullableSortKey || (!plan && offset !== 0)) return undefined;
  const walk = plan ? keysetWalk(plan) : { direction: key.direction, limit };
  if (!walk || factSortOrderSource(table, key.keyColumns[0]) !== 'index') return undefined;
  const page = {
    escapedTable: escapeMainIdentifier(table), keyColumns: key.keyColumns, filterSql: whereClauses.join(' AND '), filterParams, ...walk
  };
  if (connectionInTransaction() === false) {
    db.exec('BEGIN');
    snapshot.open = true;
  }
  const read = readRefusingWrites(() => executeWithProgressHandler(() => readFilteredSort({
    ...page,
    knownRows: lastRowCounts.get(db)?.get(table),
    read: (sql, params) => db.exec(sql, params)[0].values[0],
    now: () => performance.now()
  })));
  return read && { page, read };
}

/**
 * The version of the file as this connection reads it, natively: a page's
 * answer carries it and a change of its rows brings it back (refuseChangedRows).
 * data_version counts for one connection alone. A sidecar can open the same
 * file more than once, and the new counter can start where the last one ended.
 */
const FILE_VERSION_TAG = Date.now().toString(36) + Math.random().toString(36).slice(2, 12) + '.';
let connectionNumber = 0;
const fileVersion = () => FILE_VERSION_TAG + connectionNumber + '.' + db.dataVersion();

/**
 * Fetch table data with pagination and filtering.
 *
 * @param {string} table - Table name
 * @param {Object} options - Query options
 * @returns {Promise<Object>} Result set with headers and rows
 */
async function fetchTableData(table, options = {}) {
  if (!db) throw new Error('No database initialized');

  const read = async (uncollated) => {
    const snapshot = { open: false };
    // Before the read: a commit between the two leaves the page the older one.
    const dataVersion = import.meta.env.DESKTOP_NATIVE_ENGINE ? fileVersion() : undefined;
    try {
      const page = await readTablePage(table, options, snapshot, uncollated);
      if (dataVersion !== undefined) (page[NATIVE_PACKED_PAGE]?.head ?? page).dataVersion = dataVersion;
      return page;
    } finally {
      // It wrote nothing: this ends the read, as a statement's own end does.
      if (snapshot.open && connectionInTransaction()) db.exec('COMMIT');
    }
  };
  try {
    return await read(false);
  } catch (error) {
    if (!namesUnknownCollation(error)) throw withUnreadableNameReason(error);
    return read(true);
  }
}

/**
 * SQLite's refusal of a collation this connection does not have. A program can
 * register its own (Android's LOCALIZED) and declare columns with it: SQLite
 * reads such a column, but refuses to pass it on through a subquery or to
 * compare it. The page and the export then read their columns once more under
 * COLLATE BINARY, which changes no value. No stand-in is registered: a write
 * would put rows in the wrong place in that program's indexes. What orders by
 * such a column stays refused, with this error.
 */
function namesUnknownCollation(error) {
  return /no such collation sequence: /.test(getErrorMessage(error));
}

/**
 * "no such column" with its reason where the name is one no statement can ask
 * for: bytes in the file that are not UTF-8 reach the page as U+FFFD.
 */
function withUnreadableNameReason(error) {
  const message = getErrorMessage(error);
  if (!/^no such column: .*\ufffd/s.test(message)) return error;
  return new Error(
    `${message}. This column's name is stored in the file in an encoding other than UTF-8, so its values cannot be ` +
    'asked for by name. SELECT * in the SQL console shows them.'
  );
}

/**
 * fetchTableData's read, in the transaction filteredSortOverIndex may begin
 * (snapshot), its columns under COLLATE BINARY where `uncollated` (namesUnknownCollation).
 */
async function readTablePage(table, options, snapshot, uncollated) {
  options = normalizeTablePageOptions(options, 1000);

  const {
    columns = null,
    offset,
    limit,
    orderBy = null,
    orderDir = 'ASC',
    filters = [],
    globalFilter = '',
    globalFilterColumns = null
  } = options;

  let projectionColumns = columns;
  let effectiveOrderBy = orderBy;
  let identityOrderBy = null;
  let primaryKeyContext;
  let tableIdentity;
  let isRowIdTable = false;
  let rowIdTableType;
  if (columns?.[0]?.toLowerCase() === 'rowid') {
    tableIdentity = await findTableIdentity(table);
    if (tableIdentity?.kind === 'primaryKey') {
      const identity = tableIdentity;
      const visibleColumns = columns.slice(1);
      const hiddenPrimaryKeyColumns = identity.columns
        .map(column => column.identifier)
        .filter(column => !visibleColumns.includes(column));
      projectionColumns = [...visibleColumns, ...hiddenPrimaryKeyColumns];
      primaryKeyContext = { identity, visibleColumns };
      // Its key order is read while the connection is idle (startKeyOrderBackground),
      // or, the first time, as this message ends.
      noteKeyOrderShown(table);
      noteKeyOrderFirstShown(table);
      if (ordersBySyntheticRowId({ ...options, columns })) {
        effectiveOrderBy = null;
        identityOrderBy = identity.columns.map(column => column.identifier);
      }
    } else if (tableIdentity?.kind === 'rowid') {
      // Keyset seeks and anchors require an unshadowed intrinsic rowid; a
      // declared rowid/_rowid_/oid column would make "rowid" nullable,
      // non-unique table data. The demo owns a private in-memory database,
      // so this early read matches the fetch below.
      const authority = db.exec(ROWID_TABLE_AUTHORITY_SQL, [table, table]);
      isRowIdTable = (authority[0]?.values.length ?? 0) > 0;
      rowIdTableType = authority[0]?.values[0]?.[0];
    }
  }
  const keysetIdentity = tableIdentity?.kind === 'primaryKey'
    ? tableIdentity
    : (isRowIdTable ? tableIdentity : undefined);
  const keysetKey = computeKeysetKey(options, keysetIdentity);
  const keysetTag = keysetKey ? computeKeysetQueryTag(table, options) : undefined;
  // An ordinary rowid table's sorted page sorts only its keys and reads its
  // rows by rowid, as the extension's engines do (buildRowIdLookupSelect).
  // A virtual table need not serve rowid IN without a scan.
  const rowIdLookup = isRowIdTable && rowIdTableType !== 'virtual';
  const seekPlan = keysetKey ? resolveKeysetPlan(table, options, keysetIdentity) : undefined;

  const splitSyntheticRowId = isRowIdTable
    && projectionColumns?.[0]?.toLowerCase() === 'rowid'
    && projectionColumns.length > SQLITE_MAX_RESULT_COLUMNS;
  const valueProjectionColumns = splitSyntheticRowId
    ? projectionColumns.slice(1)
    : projectionColumns;

  const valueColumn = (reference, column) =>
    uncollated ? `${reference} COLLATE BINARY AS ${escapeIdentifier(column)}` : reference;
  // Build column list - if columns specified, use them; otherwise SELECT *
  let columnList;
  if (valueProjectionColumns && valueProjectionColumns.length > 0) {
    // INTEGER PRIMARY KEY aliases make an unaliased rowid project as the PK's
    // name too. Give the synthetic identity its own name so the native shim can
    // obtain all columns before stepping a parameterized (filtered) page.
    columnList = valueProjectionColumns.map((column, index) =>
      isRowIdTable && index === 0 && column.toLowerCase() === 'rowid'
        ? `${escapeColumnReference(column)} AS ${escapeIdentifier('rowid')}`
        : valueColumn(escapeColumnReference(column), column)
    ).join(', ');
  } else {
    columnList = '*';
  }

  // Build WHERE clause from filters array and globalFilter
  const { conditions: whereClauses, params: filterParams } = buildDemoFilterConditions(
    filters, globalFilter, columns, globalFilterColumns
  );
  const keysetPlan = seekPlan && rowIdLookup
    ? keysetPlanOverIndex(table, seekPlan, whereClauses.length === 0 ? offset : Infinity)
    : seekPlan;
  const filteredSort = rowIdLookup && whereClauses.length > 0
    ? filteredSortOverIndex(table, keysetKey, keysetPlan, offset, limit, whereClauses, filterParams, snapshot)
    : undefined;
  let params;

  const buildPageQuery = (selectListSql, rowIdLookupSelectListSql) => {
    if (filteredSort && rowIdLookupSelectListSql !== undefined) {
      return buildFilteredSortSelect(filteredSort.page, filteredSort.read, rowIdLookupSelectListSql, keysetKey.direction);
    }
    if (keysetPlan) {
      // Validated seek: the shared assembly owns WHERE, ORDER BY, and LIMIT so
      // this worker cannot drift from the extension engines. Any invalid or
      // stale request resolved to no plan and takes the unchanged path below.
      return assembleKeysetSelect({
        selectListSql,
        escapedTable: escapeMainIdentifier(table),
        whereClauses,
        filterParams,
        plan: keysetPlan,
        rowIdLookupSelectListSql
      });
    }

    const whereSql = whereClauses.length > 0 ? ` WHERE ${whereClauses.join(' AND ')}` : '';
    let querySql = `SELECT ${selectListSql} FROM ${escapeMainIdentifier(table)}${whereSql}`;

    // Add ordering. One total order for both paths: an anchorable query's
    // OFFSET fallback adopts the exact keyset ORDER BY (full key columns,
    // key direction) so keyset and OFFSET pages interleave in one session
    // without skips or duplicates. keysetKey is gated on the early authority
    // read above, so shadowed-rowid tables and views keep the pre-keyset SQL
    // byte-identical.
    const fallbackOrder = keysetFallbackOrder(keysetKey, keysetPlan);
    const orderedColumns = fallbackOrder
      ? fallbackOrder.orderByColumns
      : (identityOrderBy ?? (effectiveOrderBy ? [effectiveOrderBy] : []));
    const direction = fallbackOrder
      ? fallbackOrder.orderDir
      : (orderDir === 'DESC' ? 'DESC' : 'ASC');
    const pageSql = ` LIMIT ${parseInt(limit, 10)} OFFSET ${parseInt(offset, 10)}`;
    if (rowIdLookupSelectListSql !== undefined && rowIdLookupApplies(orderedColumns)) {
      return {
        sql: buildRowIdLookupSelect({
          selectListSql: rowIdLookupSelectListSql,
          escapedTable: escapeMainIdentifier(table),
          whereSql,
          keyColumns: orderedColumns,
          innerDirection: direction,
          outerDirection: direction,
          pageSql
        }),
        params: filterParams
      };
    }
    if (orderedColumns.length > 0) {
      // Key members order under their key collations, as in buildSelectQuery.
      const keyCollations = primaryKeyCollations(tableIdentity);
      querySql += ` ORDER BY ${orderedColumns
        .map(column => `${keyColumnOrderSql(column, keyCollations.get(column))} ${direction}`)
        .join(', ')}`;
    }

    // Add pagination
    querySql += pageSql;
    return { sql: querySql, params: filterParams };
  };
  const lookupColumn = column => `${ROW_ID_LOOKUP_ROW}.${escapeIdentifier(column)}`;
  // The identity slot is named "rowid" here too, as in columnList: SQLite
  // names a bare one after an INTEGER PRIMARY KEY, and a page whose header has
  // no "rowid" mints no keyset anchor and keeps no rowid past 2^53 exact.
  const lookupColumnList = !rowIdLookup ? undefined
    : columnList === '*' ? `${ROW_ID_LOOKUP_ROW}.*`
      : valueProjectionColumns.map((column, index) => index === 0 && column.toLowerCase() === 'rowid'
        ? `${lookupColumn(column)} AS ${escapeIdentifier('rowid')}`
        : valueColumn(lookupColumn(column), column)
      ).join(', ');
  const { sql, params: pageParams } = buildPageQuery(columnList, lookupColumnList);
  params = pageParams;
  const rowIdQuery = splitSyntheticRowId
    ? buildPageQuery(escapeIdentifier('rowid'), rowIdLookup ? lookupColumn('rowid') : undefined)
    : undefined;

  const sourceStatement = db.prepare(sql, params);
  const valueHeaders = sourceStatement.getColumnNames();
  const headers = splitSyntheticRowId ? ['rowid', ...valueHeaders] : valueHeaders;
  sourceStatement.free();
  // The native shim reads the names through a view, and has none where SQLite
  // refuses the view: read as the page is, the statement fails with the reason.
  if (valueHeaders.length === 0) db.prepare(`SELECT * FROM (${sql})`).free();
  const requestedCellLimit = Number.isSafeInteger(options.maxInlineCellBytes)
    && options.maxInlineCellBytes > 0
    ? options.maxInlineCellBytes
    : DEFAULT_MAX_INLINE_CELL_BYTES;
  const requestedPageLimit = Number.isSafeInteger(options.maxPageResponseBytes)
    && options.maxPageResponseBytes > 0
    ? options.maxPageResponseBytes
    : DEFAULT_MAX_PAGE_RESPONSE_BYTES;
  const containmentOptions = {
    limit: parseInt(limit, 10),
    maxInlineCellBytes: Math.min(DEFAULT_MAX_INLINE_CELL_BYTES, requestedCellLimit),
    maxPageResponseBytes: Math.min(DEFAULT_MAX_PAGE_RESPONSE_BYTES, requestedPageLimit)
  };
  const primaryKeyColumnIndices = primaryKeyContext
    ? primaryKeyContext.identity.columns.map(column => {
        const index = headers.indexOf(column.identifier);
        if (index < 0) {
          throw new Error(`Primary-key column missing from table fetch: ${column.identifier}`);
        }
        return index;
      })
    : [];
  const keysetColumnIndices = keysetKey
    ? keysetKey.keyColumns
        .map(column => headers.indexOf(column))
        .filter(index => index >= 0)
    : [];
  const identityRawTextColumnIndices = [
    ...new Set([...primaryKeyColumnIndices, ...keysetColumnIndices])
  ];
  const identityContainmentRawTextColumnIndices = splitSyntheticRowId
    ? identityRawTextColumnIndices
        .filter(index => index > 0)
        .map(index => index - 1)
    : identityRawTextColumnIndices;
  const containmentRawTextColumnIndices =
    valueHeaders.length * 2 + 1 <= SQLITE_MAX_RESULT_COLUMNS
      ? valueHeaders.map((_, index) => index)
      : identityContainmentRawTextColumnIndices;
  const textEncoding = containmentRawTextColumnIndices.length > 0
    ? getCellTextEncoding()
    : undefined;
  const containmentQuery = buildCellContainmentQuery(
    sql,
    valueHeaders.length,
    containmentOptions,
    containmentRawTextColumnIndices,
    cellHelpersApply(textEncoding) ? 'checked' : 'blob',
    true,
    true
  );
  const transportQuery = containmentQuery.numericTransport;
  // What a plain page's reader makes of a rowid outside Number's safe range
  // (cell-pack.ts startPlainPage): the table's own is its exact text, as the
  // rows below carry it. A first column of that name that is not known to be
  // the rowid needs the authority read below, which only the rows route makes.
  const bigRowId = headers[0]?.toLowerCase() !== 'rowid' ? undefined : isRowIdTable ? 'exact' : 'unknown';
  // The native engine answers a page the WebAssembly worker would send as
  // columns (plainPageAllowed below) as packed rows instead, when the host
  // asks (pageTransport 'packed', desktop-host.js): SQLite packs each row in
  // C, and the rows cross as bytes (core/native/packed-page-frame.js), read
  // on the page by the same plain-page reader (core/native/native-page.js),
  // which declines a page it would not read as plain and asks again without
  // the option. Bounded before the read (NATIVE_PACKED_PAGE_MAX_CELLS) and
  // after it (the frame); a page over either goes the way below, as before.
  if (import.meta.env.DESKTOP_NATIVE_ENGINE
    && options.pageTransport === 'packed'
    && !splitSyntheticRowId
    && primaryKeyContext === undefined
    && !(tableIdentity?.kind === 'rowid' && headers[0]?.toLowerCase() === 'rowid' && !isRowIdTable)
    && cellPackApplies(containmentQuery)
    && containmentOptions.limit * valueHeaders.length <= NATIVE_PACKED_PAGE_MAX_CELLS) {
    const chunkCount = Math.ceil(valueHeaders.length / HELPER_METADATA_CHUNK_COLUMNS);
    const read = readRefusingWrites(() => executeWithProgressHandler(() => readNativePackedRows(
      buildCellPackWrappedQuery(sql, containmentQuery, / OFFSET \d+$/.test(sql)),
      params,
      chunkCount
    )));
    const head = {
      headers,
      inlineCellBytes: containmentQuery.effectiveInlineCellBytes,
      realTextChunks: transportQuery.packedRealTextColumnCount ?? 0,
      maxPageResponseBytes: containmentOptions.maxPageResponseBytes,
      ...(bigRowId === 'exact' ? { rowId: true } : {}),
      ...(keysetKey && keysetTag !== undefined
        ? { keysetKey: { keyColumns: keysetKey.keyColumns, nullableSortKey: keysetKey.nullableSortKey }, keysetTag }
        : {})
    };
    // The messageId the frame adds is at most 256 units, six bytes each as JSON;
    // the version fetchTableData adds is under 64 bytes, and the count of lost
    // sessions (native-host.js lostSessions) under 40.
    const headBytes = utf8ByteLength(JSON.stringify(head)) + 1700;
    if (headBytes <= MAX_PACKED_PAGE_HEAD_BYTES
      && PACKED_PAGE_PREFIX_BYTES + headBytes + packedPageBodyBytes(read.rows.length, chunkCount, read.chunkBytes)
        <= frameCellWire.limitBytes) {
      return { [NATIVE_PACKED_PAGE]: { head, rows: read.rows, chunkCount, chunkBytes: read.chunkBytes } };
    }
  }
  // Packed rows (cell-pack.ts) where the engine lets a row be read in place:
  // one sqlite_explorer_cell_pack() BLOB per 100 values instead of a value,
  // a metadata token and a raw-TEXT slot per cell, each read through sql.js's
  // per-column getters. The decoder rebuilds the exact transport row, so
  // every later stage runs unchanged.
  // Never on the native engine (gridRowPackHeap), where the build folds
  // these away, so its bundle carries no packed-page decoder.
  const packHeap = !import.meta.env.DESKTOP_NATIVE_ENGINE && !splitSyntheticRowId && cellPackApplies(containmentQuery)
    ? gridRowPackHeap()
    : undefined;
  const packDecoder = !import.meta.env.DESKTOP_NATIVE_ENGINE && packHeap ? new CellPackDecoder(containmentQuery) : undefined;
  // A page whose cells are all plain crosses to the host as columns
  // (cell-pack.ts GridPageColumns) when the host asks for that: structured
  // clone then copies one string and moves the buffers instead of a value
  // per cell, and the page skips the stages below, whose answer for such a
  // page is its values. Never for a page whose rows the identity steps
  // rewrite (a primary key's record ids, a shadowed rowid).
  const plainPageAllowed = packDecoder !== undefined
    && options.pageTransport === 'columns'
    && primaryKeyContext === undefined
    && !(tableIdentity?.kind === 'rowid' && headers[0]?.toLowerCase() === 'rowid' && !isRowIdTable);
  // Pages and counts run under the query deadline, as every read does on the
  // extension's engines since 1.9.0: a view that never finishes fails with a
  // timeout instead of holding the engine.
  // The statement the page's rows come from.
  const pageReadSql = packDecoder
    ? buildCellPackWrappedQuery(sql, containmentQuery, / OFFSET \d+$/.test(sql))
    : transportQuery.sql;
  const packedRead = packDecoder
    ? readRefusingWrites(() => executeWithProgressHandler(() => readPackedRows(
        pageReadSql,
        params,
        packHeap,
        packDecoder,
        plainPageAllowed ? { bigRowId } : undefined
      )))
    : undefined;
  if (packedRead?.page) {
    const page = packedRead.page;
    if (plainPageFitsContainment({
      rowCount: page.columns.rowCount,
      columnCount: page.columns.columnCount,
      textCells: page.textCells,
      textBytes: page.textBytes,
      scalarCells: page.scalarCells,
      blobLengths: page.columns.blobLengths,
      oversizedCells: page.oversizedCells,
      exactIntegerTexts: page.exactTexts,
      maxPageResponseBytes: containmentOptions.maxPageResponseBytes
    })) {
      packDecoder.endPlainPage();
      return plainPageAnswer(page, headers, keysetKey, keysetTag);
    }
  }
  const valueSourceRows = packDecoder
    ? packedRead.rows ?? packDecoder.decodeKeptRows()
    : mergeCellContainmentMetadataRows(
        readRefusingWrites(() => executeWithProgressHandler(
          () => db.exec(pageReadSql, params, { useBigInt: true })
        ))[0]?.values ?? [],
        undefined,
        containmentQuery
      );
  const rowIdResults = rowIdQuery
    ? readRefusingWrites(() => executeWithProgressHandler(
        () => db.exec(rowIdQuery.sql, rowIdQuery.params, { useBigInt: true })
      ))
    : undefined;
  const rowIdRows = rowIdResults?.[0]?.values;
  if (rowIdRows && rowIdRows.length !== valueSourceRows.length) {
    throw new Error('Synthetic rowid companion row count does not match the value page');
  }
  const sourceRows = rowIdRows
    ? rowIdRows.map((row, rowIndex) => {
        if (row.length !== 1) {
          throw new Error(`Synthetic rowid companion row ${rowIndex} is not one value`);
        }
        return [row[0], ...valueSourceRows[rowIndex]];
      })
    : valueSourceRows;
  const companionResults = [];
  const hasRowIdShape = headers[0]?.toLowerCase() === 'rowid';
  const needsExactRowIdIdentity = hasRowIdShape
    && hasUnsafeBigIntAtColumn(sourceRows, 0);
  const needsRowIdCompanions = transportQuery.valueColumnCount === undefined
    && hasRowIdShape;
  // The demo owns a private in-memory database, so no external process can
  // commit between the source read and this authority/companion work. The
  // early keyset-eligibility read above may have settled isRowIdTable already.
  if (
    !isRowIdTable
    && (needsRowIdCompanions || needsExactRowIdIdentity)
    && sourceRows.length > 0
  ) {
    const authority = db.exec(ROWID_TABLE_AUTHORITY_SQL, [table, table]);
    isRowIdTable = (authority[0]?.values.length ?? 0) > 0;
  }
  if (isRowIdTable && needsRowIdCompanions) {
    for (const query of buildRowIdExactRealTextQueries(
      table,
      headers,
      sourceRows.map(row => row[0])
    )) {
      const result = readRefusingWrites(() => executeWithProgressHandler(
        () => db.exec(query.sql, query.params, { useBigInt: true })
      ));
      companionResults.push({ query, rows: result[0]?.values ?? [] });
    }
  }
  const companionExactTexts = collectRowIdExactRealTexts(sourceRows, companionResults);
  // Packed rows end before any REAL text: the decoder kept the texts that
  // differ from their values.
  const normalized = packDecoder
    ? normalizeIntegerRowsForTransport(
        valueSourceRows,
        undefined,
        companionExactTexts,
        isRowIdTable && needsExactRowIdIdentity ? 0 : undefined,
        undefined,
        undefined,
        packDecoder.exactTexts
      )
    : normalizeIntegerRowsForTransport(
        valueSourceRows,
        transportQuery.valueColumnCount,
        splitSyntheticRowId ? undefined : companionExactTexts,
        !splitSyntheticRowId && isRowIdTable && needsExactRowIdIdentity ? 0 : undefined,
        transportQuery.realTextColumnCount,
        transportQuery.packedRealTextColumnCount
      );
  // Whether the key b-tree holds each row's key as read, asked once a row
  // whatever rounds the containment takes (unheldKeyRowsOf). Only a page
  // whose statement reads an index can list a key the table does not hold: one
  // that reads the table's own key b-tree reads the keys it holds.
  const keyHeld = [];
  const keysReadThroughIndex = primaryKeyContext !== undefined && statementReadsAnIndex(pageReadSql, params);
  // Natively, the REAL texts that tell a key's INTEGER from its REAL
  // (unheldKeyRowsOf), where the transport read them.
  const realTextsRead = import.meta.env.DESKTOP_NATIVE_ENGINE && transportQuery.valueColumnCount !== undefined
    ? { texts: normalized.exactIntegerTexts ?? {}, offset: rowIdRows ? 1 : 0 }
    : undefined;
  // From here on the page is contained (containForEngine): its values within
  // valueWire, the identity column it gains after them within pageWire.
  return containForEngine((valueWire, pageWire, cut, reservedAnchors) => {
    const valueContained = decodeCellContainment(
      normalized.rows,
      valueHeaders.length,
      normalized.exactIntegerTexts,
      containmentOptions.maxPageResponseBytes,
      containmentQuery.metadataMayBeNull,
      valueWire
    );
    const decodedContained = rowIdRows
      ? prependCellContainmentColumn(
          normalizeIntegerRowsForTransport(
            rowIdRows,
            undefined,
            undefined,
            needsExactRowIdIdentity ? 0 : undefined
          ).rows.map(row => row[0]),
          valueContained,
          companionExactTexts
        )
      : valueContained;
    if (cut) cut.values = emptiedValueCells(decodedContained);
    const rawTextRows = decodeRawTextColumns(normalized.rows, containmentQuery);
    const sourceRawTextColumnIndices = splitSyntheticRowId
      ? containmentQuery.rawTextColumnIndices.map(index => index + 1)
      : containmentQuery.rawTextColumnIndices;
    const contained = textEncoding
      ? containUnrepresentableTextCells({
          sourceRows,
          rawTextRows,
          rawTextColumnIndices: sourceRawTextColumnIndices,
          textEncoding,
          contained: decodedContained,
          decodedWithinBudget: !rowIdRows,
          // Prefixes within the values' budget, the page within its own: an
          // oversized entry the pass must add may take what the values left
          // the identity steps, which then check what remains.
          wire: valueWire,
          fitWire: pageWire
        })
      : decodedContained;
    const { rows, oversizedCells, exactIntegerTexts } = contained;
    const shadowedRowId = tableIdentity?.kind === 'rowid'
      && hasRowIdShape
      && !isRowIdTable
      ? remapShadowedRowIdContainment({
          rows,
          oversizedCells,
          exactIntegerTexts,
          rowOffset: parseInt(offset, 10),
          wire: pageWire
        })
      : undefined;
    // A frame round may cut key cells for room (remapGivingWayKeys); the
    // webview pass stays as the WebAssembly worker contains it.
    const remapPrimaryKey = (unheldKeyRows) => (pageWire === WEBVIEW_CELL_WIRE ? remapPrimaryKeyContainment : remapGivingWayKeys)({
      identity: primaryKeyContext.identity,
      sourceColumns: headers,
      visibleColumnCount: primaryKeyContext.visibleColumns.length,
      identityRows: sourceRows,
      rawTextBytes: rawTextRows,
      rawTextColumnIndices: sourceRawTextColumnIndices,
      rawTextValidationUnavailable: containmentQuery.rawTextValidationUnavailable,
      textEncoding,
      rows,
      oversizedCells,
      exactIntegerTexts,
      effectiveInlineCellBytes: containmentQuery.effectiveInlineCellBytes,
      rowOffset: parseInt(offset, 10),
      wire: pageWire,
      ...(unheldKeyRows ? { unheldKeyRows } : {})
    });
    let remapped = primaryKeyContext && textEncoding ? remapPrimaryKey(undefined) : undefined;
    // A row whose key the key b-tree does not hold as the page read it is
    // read-only (unheldKeyRowsOf); a sound file has none.
    if (remapped && keysReadThroughIndex) {
      const unheld = unheldKeyRowsOf(table, primaryKeyContext.identity, headers, sourceRows, remapped.rows, keyHeld, realTextsRead);
      if (unheld.size > 0) remapped = remapPrimaryKey(unheld);
    }
    const unrepresentableKeysetTextRows = keysetKey && textEncoding
      ? findUnrepresentableTextRows({
          sourceRows,
          sourceColumnIndices: keysetColumnIndices,
          rawTextRows,
          rawTextColumnIndices: sourceRawTextColumnIndices,
          textEncoding,
          rawTextValidationUnavailable: containmentQuery.rawTextValidationUnavailable
        })
      : undefined;
    // Anchors come from the exact source rows (BigInt-preserving, display order)
    // so every OFFSET or keyset page re-anchors itself.
    const mintAnchors = (clippedCells) => mintKeysetAnchors({
      tag: keysetTag,
      key: keysetKey,
      projectionColumns: headers,
      rows: sourceRows,
      oversizedCells: clippedCells,
      excludedRowIndices: unrepresentableKeysetTextRows
    });
    let keysetAnchors = keysetKey && keysetTag !== undefined ? mintAnchors(oversizedCells) : undefined;
    // A frame round cuts cells for the reply's room, a boundary row's key cell
    // among them, and that row then minted no anchor: the next page fell back
    // to OFFSET. Its source row still holds the whole key; only a cell past
    // effectiveInlineCellBytes is a SQL prefix there (cell-containment.ts
    // remapPrimaryKeyContainment tells them apart the same way), and
    // unrepresentable TEXT stays excluded above. Such anchors are kept when
    // the round's budget left room for as many anchor bytes, so that no
    // answer's cells change for them.
    if (reservedAnchors && (keysetAnchors?.first === undefined || keysetAnchors?.last === undefined)
      && keysetTag !== undefined && keysetKey && oversizedCells) {
      const clippedBySql = {};
      for (const rowIndex of [0, sourceRows.length - 1]) {
        for (const [columnIndex, metadata] of Object.entries(oversizedCells[rowIndex] ?? {})) {
          if (metadata.byteLength > containmentQuery.effectiveInlineCellBytes) {
            (clippedBySql[rowIndex] ??= {})[columnIndex] = metadata;
          }
        }
      }
      const roomAnchors = mintAnchors(clippedBySql);
      if (roomAnchors && JSON.stringify(roomAnchors).length <= JSON.stringify(reservedAnchors).length) {
        keysetAnchors = roomAnchors;
      }
    }
    if (primaryKeyContext && remapped) {
      return {
        headers: ['rowid', ...primaryKeyContext.visibleColumns],
        rows: remapped.rows,
        exactIntegerTexts: remapped.exactIntegerTexts,
        ...(remapped.oversizedCells ? { oversizedCells: remapped.oversizedCells } : {}),
        ...(remapped.readOnlyRowReasons
          ? { readOnlyRowReasons: remapped.readOnlyRowReasons }
          : {}),
        ...(keysetAnchors ? { keysetAnchors } : {})
      };
    }
    return {
      headers,
      rows: shadowedRowId?.rows ?? rows,
      exactIntegerTexts: shadowedRowId
        ? shadowedRowId.exactIntegerTexts
        : exactIntegerTexts,
      ...((shadowedRowId ? shadowedRowId.oversizedCells : oversizedCells)
        ? { oversizedCells: shadowedRowId ? shadowedRowId.oversizedCells : oversizedCells }
        : {}),
      ...(shadowedRowId?.readOnlyRowReasons
        ? { readOnlyRowReasons: shadowedRowId.readOnlyRowReasons }
        : {}),
      ...(keysetAnchors ? { keysetAnchors } : {})
    };
  }, headers);
}

/** The key of a native packed page answer, which native-host.js frames as bytes. */
const NATIVE_PACKED_PAGE = Symbol.for('sqlite-explorer.native-packed-page');

/**
 * A native packed page's rows, one cell_pack BLOB per value chunk each, and
 * their total bytes. Nothing per cell: SQLite packed every value.
 */
function readNativePackedRows(sql, params, chunkCount) {
  const rows = db.exec(sql, params)[0]?.values ?? [];
  let chunkBytes = 0;
  for (const row of rows) {
    if (row.length !== chunkCount) throw new Error('Packed page row does not have one BLOB per value chunk');
    for (let chunk = 0; chunk < chunkCount; chunk++) {
      const bytes = row[chunk];
      if (!(bytes instanceof Uint8Array)) throw new Error('Packed page chunk is not a BLOB');
      chunkBytes += bytes.length;
    }
  }
  return { rows, chunkBytes };
}

/**
 * What the containment steps answer when a page does not fit the transport
 * (src/core/cell-containment.ts: the value decode, the raw-TEXT pass and the
 * identity remaps all say it so); pinned by cell_containment_wire.test.ts.
 */
const CONTAINMENT_TRANSPORT_REFUSAL = /containment cannot fit this page within the \d+-byte transport limit/;
const MAX_CONTAINMENT_ATTEMPTS = 4;

/** The key of the offer native-host.js sendGuarded takes up (offerFrameContainment). */
const CONTAIN_AGAIN = Symbol.for('sqlite-explorer.contain-again');
/** The reply envelope beside a page answer: its keys, and the longest messageId as six-byte units. */
const FRAME_ENVELOPE_BYTES = 2048;

/**
 * A page answer contained as the WebAssembly worker contains it (the webview
 * model: a string at its UTF-8 bytes, within 32 MiB), which is what every
 * page on both engines was until a page could not fit the native frame, and
 * is still the answer for every page that does: costing a string as the frame
 * writes it means reading every character, a fifth of an ordinary page's
 * time. On the native engine the answer carries an offer to contain it again
 * against the frame, which native-host.js sendGuarded takes up only when the
 * frame comes out over its cap; a page the webview model refuses goes to the
 * frame at once.
 *
 * @param {(valueWire: object, pageWire: object, cut?: object, reservedAnchors?: object) => object} containPage
 *   contains the fetched page: its values (the decode and the raw-TEXT pass)
 *   within `valueWire`, the identity column it gains after them within
 *   `pageWire`. It must not change its inputs, since it may run again. When
 *   given `cut` (containWithinFrame), it records there, once the decode has
 *   answered and before a later step runs, how many value cells the decode
 *   emptied (`values`, by emptiedValueCells); a refusal with none recorded
 *   is the values' own. `reservedAnchors`, from the same caller, are the
 *   keyset anchors the frame budget left room for.
 * @param {string[]} headers the page's column names, which share the frame
 */
function containForEngine(containPage, headers) {
  if (frameCellWire === null) return containPage(WEBVIEW_CELL_WIRE, WEBVIEW_CELL_WIRE);
  let answer;
  let valueLimit = null;
  try {
    answer = containPage(WEBVIEW_CELL_WIRE, WEBVIEW_CELL_WIRE);
  } catch (error) {
    if (!CONTAINMENT_TRANSPORT_REFUSAL.test(getErrorMessage(error))) throw error;
    valueLimit = frameValueLimit({ headers }, frameCellWire.limitBytes);
    answer = containWithinFrame(containPage, valueLimit);
  }
  return offerFrameContainment(answer, containPage, valueLimit);
}

/**
 * Attach to `answer` (non-enumerable, so it never reaches the wire) the
 * offer native-host.js sendGuarded calls with the size the frame measured and
 * its limit. `valueLimit` is what the answer was contained in against the
 * frame, null when it was contained as the WebAssembly worker contains it:
 * then the first round gives the cells all of the frame but what the headers,
 * the keyset anchors and the envelope take; every later round gives them less
 * than the last round did and than its cells measured.
 *
 * The offer holds no reference back to the answer or to itself: such a cycle
 * outlives the reply until the engine's cycle collector runs, holding the
 * page's source rows with it, which cost an ordinary native page 2-3% of its
 * time.
 */
function offerFrameContainment(answer, containPage, valueLimit) {
  const { headers, keysetAnchors } = answer;
  return Object.defineProperty(answer, CONTAIN_AGAIN, {
    value: (frameBytes, limitBytes) => {
      const firstLimit = frameValueLimit({ headers, keysetAnchors }, limitBytes);
      // After a round that did not fit: less than both its budget and what
      // its cells measured, by the excess and by an eighth of the frame at
      // least, since a budget the cells did not fill to the byte (cells of a
      // megabyte each, or a count short of the codec's) would otherwise
      // return the same page.
      const nextLimit = valueLimit === null
        ? firstLimit
        : Math.min(valueLimit, frameBytes - (limitBytes - firstLimit))
          - Math.max(frameBytes - limitBytes + FRAME_ENVELOPE_BYTES, Math.floor(limitBytes / 8));
      return offerFrameContainment(containWithinFrame(containPage, nextLimit, keysetAnchors), containPage, nextLimit);
    }
  });
}

/** The cells of a contained page's values that their oversized entries show empty. */
function emptiedValueCells(contained) {
  let emptied = 0;
  for (const [rowIndex, cells] of Object.entries(contained.oversizedCells ?? {})) {
    for (const columnIndex of Object.keys(cells)) {
      if (contained.rows[rowIndex][columnIndex].length === 0) emptied++;
    }
  }
  return emptied;
}

/**
 * remapPrimaryKeyContainment on a frame round. When read-only identities for
 * every row still leave the page past its limit, the keys themselves filled
 * the room the values left: a control character costs six bytes in the
 * frame, and an editable identity repeats its key. Rows from the tail then
 * give up their key cells too, cut for the reply's room (an oversized entry
 * within the inline limit, which remapPrimaryKeyContainment makes read-only
 * and names so), and the rows before them keep both key and identity and
 * stay editable: as many as fit, found by halving, each try the remap
 * itself. Every row is returned (grid-data.js takes a short first page as
 * the row count and a short keyset page as the end); a page that does not
 * fit with every key cut is refused as before.
 */
function remapGivingWayKeys(input) {
  let refusal;
  try {
    return remapPrimaryKeyContainment(input);
  } catch (error) {
    if (!CONTAINMENT_TRANSPORT_REFUSAL.test(getErrorMessage(error))) throw error;
    refusal = error;
  }
  const keyColumns = input.identity.columns.map(column => input.sourceColumns.indexOf(column.identifier));
  // A whole TEXT or BLOB key cell; one with an entry already is a prefix,
  // and its row read-only.
  const cuttable = (rowIndex, columnIndex) => {
    const value = input.rows[rowIndex][columnIndex];
    return (typeof value === 'string' || value instanceof Uint8Array) && value.length > 0
      && !input.oversizedCells?.[rowIndex]?.[columnIndex];
  };
  if (!input.rows.some((_row, rowIndex) => keyColumns.some(columnIndex => cuttable(rowIndex, columnIndex)))) {
    throw refusal;
  }
  // The remapped page with the key cells of rows `from` on cut, or
  // undefined when it still does not fit.
  // A cut TEXT key is named by its stored length where its stored bytes
  // were projected (a UTF-16 database's differ from the string's UTF-8);
  // a verified slot is plain UTF-8, whose string is its stored bytes.
  const rawSlots = keyColumns.map(columnIndex => input.rawTextColumnIndices.indexOf(columnIndex));
  const remapCutFrom = (from) => {
    const rows = input.rows.slice();
    const oversizedCells = { ...input.oversizedCells };
    for (let rowIndex = from; rowIndex < rows.length; rowIndex++) {
      keyColumns.forEach((columnIndex, keyIndex) => {
        if (!cuttable(rowIndex, columnIndex)) return;
        const value = rows[rowIndex][columnIndex];
        const text = typeof value === 'string';
        const rawBytes = rawSlots[keyIndex] >= 0 ? input.rawTextBytes[rowIndex]?.[rawSlots[keyIndex]] : undefined;
        if (rows[rowIndex] === input.rows[rowIndex]) rows[rowIndex] = rows[rowIndex].slice();
        rows[rowIndex][columnIndex] = text ? '' : new Uint8Array(0);
        oversizedCells[rowIndex] = {
          ...oversizedCells[rowIndex],
          [columnIndex]: {
            storageClass: text ? 'text' : 'blob',
            byteLength: !text ? value.byteLength : rawBytes instanceof Uint8Array ? rawBytes.byteLength : utf8ByteLength(value)
          }
        };
      });
    }
    try {
      return remapPrimaryKeyContainment({ ...input, rows, oversizedCells });
    } catch (error) {
      if (!CONTAINMENT_TRANSPORT_REFUSAL.test(getErrorMessage(error))) throw error;
      return undefined;
    }
  };
  // The rows editable with room enough; a page that has to downgrade one of
  // them before `from` (the remap does so from the tail) kept too many keys.
  const withRoom = remapPrimaryKeyContainment({ ...input, wire: { ...input.wire, limitBytes: Infinity } });
  const editable = (page, from) => {
    let count = 0;
    for (let rowIndex = 0; rowIndex < from; rowIndex++) {
      if (withRoom.readOnlyRowReasons?.[rowIndex] !== undefined) continue;
      if (page.readOnlyRowReasons?.[rowIndex] !== undefined) return -1;
      count++;
    }
    return count;
  };
  let best = remapCutFrom(0);
  if (!best) throw refusal;
  // remapCutFrom(low) fits keeping every row before it editable; high does not.
  let low = 0;
  let high = input.rows.length;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    const page = remapCutFrom(middle);
    if (page && editable(page, middle) >= 0) {
      low = middle;
      best = page;
    } else {
      high = middle;
    }
  }
  // A row gives up its identity before its key: row `low` keeps its key,
  // read-only, when that alone fits (the halving found its identity cannot).
  if (high < input.rows.length) {
    const page = remapCutFrom(high);
    if (page && editable(page, low) === editable(best, low)) best = page;
  }
  return best;
}

/** What the frame leaves a page's cells and sidecars beside its headers, anchors and envelope. */
function frameValueLimit(answer, limitBytes) {
  let bytes = FRAME_ENVELOPE_BYTES;
  for (const header of answer.headers ?? []) bytes += frameCellWire.stringBytes(String(header)) + 1;
  // URI-encoded, so one byte a character.
  if (answer.keysetAnchors) bytes += JSON.stringify(answer.keysetAnchors).length + 16;
  return limitBytes - bytes;
}

/**
 * The page contained against the frame, costed as the frame writes it: the
 * identity steps check the whole of `valueLimit`, and the values give way
 * when they left the identities no room -- by an eighth of the frame each
 * time, up to MAX_CONTAINMENT_ATTEMPTS -- cutting more of them to oversized
 * cells (read-only, named as not byte-exact), never a row. Two budgets, since
 * the raw-TEXT pass spends what the values leave on byte prefixes: on the
 * whole one it would fill again what each round freed. The pass's oversized
 * entries are another matter: a page needs them, so they are checked against
 * the whole, where a value budget the decode filled had no room for them.
 * `reservedAnchors` are the keyset anchors `valueLimit` left room for (the
 * offer's answer's; none when the page went to the frame at once).
 *
 * Once the decode refuses in one budget it refuses in any (it has cut every
 * value a preview can shorten), so the page is refused at once when the
 * values themselves did not fit. A later step's refusal is not final: a
 * smaller budget cuts values only once it falls below what they cost, which
 * can take more than one attempt.
 */
function containWithinFrame(containPage, valueLimit, reservedAnchors) {
  // cell-containment.ts keeps WEBVIEW_GRID_RESPONSE_HEADROOM_BYTES of each
  // limit for what this counts in valueLimit instead.
  const wireFor = (bytes) => ({ ...frameCellWire, limitBytes: bytes + WEBVIEW_GRID_RESPONSE_HEADROOM_BYTES });
  const pageWire = wireFor(valueLimit);
  for (let attempt = 1, valueBudget = valueLimit; ; attempt++) {
    const cut = {};
    try {
      return containPage(wireFor(valueBudget), pageWire, cut, reservedAnchors);
    } catch (error) {
      if (!CONTAINMENT_TRANSPORT_REFUSAL.test(getErrorMessage(error))) throw error;
      if (cut.values === undefined) {
        throw new Error(
          `This page does not fit the native engine's ${frameCellWire.limitBytes}-byte reply frame, ` +
          'and cutting its values to previews cannot make it fit'
        );
      }
      if (attempt >= MAX_CONTAINMENT_ATTEMPTS) {
        // Said only when the last attempt did cut values.
        throw new Error(
          `This page does not fit the native engine's ${frameCellWire.limitBytes}-byte reply frame` +
          (cut.values > 0 ? ', even with its values cut to previews' : '')
        );
      }
    }
    valueBudget -= Math.floor(frameCellWire.limitBytes / 8);
  }
}

/** The unfiltered row counts read of tables, each with its rowCountStamp, by connection. */
const keptRowCounts = new WeakMap();
/** The pragma schema's own tables answer for the connection, never a table of the file with their name. */
const ROW_COUNT_STAMP_SQL = "SELECT total_changes() || ',' || (SELECT schema_version FROM pragma.pragma_schema_version) || ',' || " +
  '(SELECT data_version FROM pragma.pragma_data_version)';

/**
 * What a table's row count is good under: the same text later means that no
 * row of an ordinary table came or went. Every row this connection writes moves
 * total_changes(), a trigger's and a cascade's too; another connection's commit
 * moves data_version; another table under the name moves the schema cookie. A
 * rollback puts none of them back or forward: the shim's schemaGeneration
 * counts those, and a cookie written by hand; in WebAssembly schemaFactsEpoch,
 * which every message that could hold one moves. Null for a file another
 * connection can change under WebAssembly, whose pages it may have kept.
 */
function rowCountStamp() {
  if (!import.meta.env.DESKTOP_NATIVE_ENGINE && storageMode !== 'memory') return null;
  const generation = import.meta.env.DESKTOP_NATIVE_ENGINE ? db.schemaGeneration : schemaFactsEpoch;
  return `${generation},${db.exec(ROW_COUNT_STAMP_SQL)[0].values[0][0]}`;
}

/**
 * What ends a count for a request waiting behind it (fetchTableCount `yields`),
 * or null where nothing can. Natively it is the sidecar's stop
 * (core/native/native-host.js consoleStop), which the page sends out of band;
 * on WebAssembly the count of messages the page has posted (pendingWord), which
 * the progress handler reads.
 */
function countStopControl() {
  if (import.meta.env.DESKTOP_NATIVE_ENGINE) return engineConsoleStop?.() ?? null;
  const word = pendingWord;
  if (word === null) return null;
  return {
    signal: undefined,
    stopped: false,
    poll() { return (this.stopped ||= Atomics.load(word, 0) > 0); }
  };
}

/**
 * The count sql reads, or null when `stop` ended the read first. Only this read
 * can be ended: natively it is the one statement on the connection while it
 * runs on the runtime's thread pool, and its signal is let go as it settles.
 * SQLite rolls nothing back for an interrupted read, and it runs while SQLite
 * refuses every write.
 */
async function readCountUnlessStopped(sql, params, stop) {
  if (stop.poll()) return null;
  try {
    return await readRefusingWritesAsync(() => executeWithProgressHandlerAsync(async () => (
      import.meta.env.DESKTOP_NATIVE_ENGINE
        ? (await db.readFirstColumnQuietlyAsync(sql, params, stop.signal))[0]
        : db.exec(sql, params)[0]?.values[0]?.[0]
    ), undefined, undefined, stop));
  } catch (error) {
    if (error?.name === 'ConsoleStoppedError') return null;
    throw error;
  }
}

/**
 * Count rows in a table.
 *
 * @param {string} table - Table name
 * @param {Object} options - Query options. `yields`: the count gives way to a
 *   request that waits behind it (countStopControl) and answers `{stopped: true}`;
 *   the caller asks again (desktop-host.js countRows).
 * @returns {Promise<{count: number, isExact: boolean} | {stopped: true}>} Exact count or safe upper bound
 */
async function fetchTableCount(table, options = {}) {
  if (!db) throw new Error('No database initialized');

  const {
    columns = [],
    filters = [],
    globalFilter = '',
    globalFilterColumns = null,
    yields = false
  } = options;

  let sql = `SELECT COUNT(*) FROM ${escapeMainIdentifier(table)}`;

  // Build WHERE clause from filters array and globalFilter
  const { conditions: whereClauses, params } = buildDemoFilterConditions(
    filters, globalFilter, columns, globalFilterColumns
  );

  if (whereClauses.length > 0) {
    sql += ` WHERE ${whereClauses.join(' AND ')}`;
  }

  // Shared paged count policy (src/core/paged-count.ts, also consumed by
  // the desktop WASM engine): large paged opens answer unfiltered counts
  // without a complete b-tree scan. OP_Count never yields to the progress
  // handler and a full scan through per-page host callbacks wedges every
  // queued RPC past the webview deadline. Filtered counts stay exact.
  const countPolicyInput = {
    storage: storageMode,
    filtered: whereClauses.length > 0,
    // Stage the cheap size/filter decision before paying for authority.
    authorityConfirmedRowIdTable: true,
    pagedFileSizeBytes,
    exactCountMaxFileBytes: pagedExactCountMaxFileBytes
  };
  if (shouldAnswerCountWithUpperBound(countPolicyInput)) {
    let authorityConfirmedRowIdTable = false;
    try {
      const authority = db.exec(ROWID_TABLE_AUTHORITY_SQL, [table, table]);
      authorityConfirmedRowIdTable = (authority[0]?.values.length ?? 0) > 0;
      if (shouldAnswerCountWithUpperBound({
        ...countPolicyInput,
        authorityConfirmedRowIdTable
      })) {
        const upperBound = db.exec(buildCountUpperBoundSql(table));
        const resolvedUpperBound = resolveCountUpperBound(upperBound[0]?.values?.[0]);
        if (resolvedUpperBound !== undefined) {
          return { count: resolvedUpperBound, isExact: false };
        }
      }
    } catch {
      // A failed rowid shortcut may still be a WITHOUT ROWID table below.
    }

    if (!authorityConfirmedRowIdTable) {
      let withoutRowIdTable = false;
      try {
        const metadata = db.exec(WITHOUT_ROWID_TABLE_SQL, [table]);
        withoutRowIdTable = (metadata[0]?.values.length ?? 0) > 0;
      } catch {
        // Preserve exact semantics for views and relations we cannot classify.
      }
      if (withoutRowIdTable) {
        try {
          const probe = db.exec(
            buildCappedCountProbeSql(table),
            [PAGED_COUNT_PROBE_MAX_ROWS + 1]
          );
          const resolved = resolveCappedCount(
            probe[0]?.values?.[0]?.[0],
            pagedFileSizeBytes
          );
          if (resolved) return resolved;
        } catch {
          // Never trade a failed bounded probe for the non-interruptible scan.
        }
        return {
          count: resolveFileSizeRowUpperBound(pagedFileSizeBytes),
          isExact: false
        };
      }
    }
  }

  // Read before the rows are, never after: a commit in between then costs the
  // next call a scan, and no count is kept that it changed.
  const stamp = whereClauses.length === 0 ? rowCountStamp() : null;
  const kept = stamp === null ? undefined : keptRowCounts.get(db)?.get(table);
  if (kept?.stamp === stamp) return { count: kept.count, isExact: true };

  const stop = yields === true ? countStopControl() : null;
  const count = stop === null
    ? readRefusingWrites(() => executeWithProgressHandler(() => db.exec(sql, params)))[0]?.values[0]?.[0]
    : await readCountUnlessStopped(sql, params, stop);
  if (count === undefined) return { count: 0, isExact: true };
  if (count === null) return { stopped: true };
  // Not a view or a virtual table, whose rows may come from anywhere, nor
  // SQLite's own tables (sqlite_sequence), whose writes no change count shows.
  if (stamp !== null && !/^sqlite_/i.test(table) && factIsMainTable(table)) {
    if (!keptRowCounts.has(db)) keptRowCounts.set(db, new Map());
    if (keptRowCounts.get(db).size >= MAX_SCHEMA_FACTS) keptRowCounts.get(db).clear();
    keptRowCounts.get(db).set(table, { stamp, count });
  }
  if (whereClauses.length === 0) {
    if (!lastRowCounts.has(db)) lastRowCounts.set(db, new Map());
    lastRowCounts.get(db).set(table, Number(count));
  }
  return { count, isExact: true };
}

/** The key native-host.js finds an answer under that is already the JSON of its frame's data. */
const NATIVE_JSON_ANSWER = Symbol.for('sqlite-explorer.native-json-answer');

/**
 * schemaAnswerJsonSql's text, or null where the answer has to be read as
 * rows: SQLite found an item it does not write as the frame would, a name is
 * not well formed text, or the statement failed (the rows then name the
 * failure as they always did).
 */
function readSchemaAnswerText() {
  let text;
  try {
    [text] = db.readFirstColumn(schemaAnswerJsonSql());
  } catch {
    return null;
  }
  return typeof text === 'string' && text.isWellFormed() && !text.includes('\ufffd') ? text : null;
}

/**
 * Fetch database schema (tables, views, indexes).
 *
 * @returns {Promise<Object>} Schema snapshot
 */
async function fetchSchema() {
  if (!db) throw new Error('No database initialized');
  if (import.meta.env.DESKTOP_NATIVE_ENGINE) {
    const text = readSchemaAnswerText();
    if (text !== null) return { [NATIVE_JSON_ANSWER]: text };
  }

  // Get tables
  // Note: Property names must match VS Code extension format (identifier, parentTable, etc.)
  const tablesResult = db.exec(`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name ${NOT_RESERVED_SQL}
    ORDER BY name
  `);
  const identityResult = db.exec(TABLE_IDENTITY_METADATA_SQL);
  const identities = buildTableIdentityMap(identityResult[0]?.values || []);
  const tables = (tablesResult[0]?.values || []).map(row => {
    const identifier = row[0];
    const identity = identities.get(identifier);
    if (!identity) throw new Error(`Table not found: ${identifier}`);
    return { identifier, identity };
  });

  // Get views
  const viewsResult = db.exec(`
    SELECT name FROM sqlite_master
    WHERE type = 'view'
    ORDER BY name
  `);
  const views = (viewsResult[0]?.values || []).map(row => ({ identifier: row[0] }));

  // Get indexes
  const indexesResult = db.exec(`
    SELECT name, tbl_name FROM sqlite_master
    WHERE type = 'index' AND name ${NOT_RESERVED_SQL}
    ORDER BY name
  `);
  const indexes = (indexesResult[0]?.values || []).map(row => ({
    identifier: row[0],
    parentTable: row[1]
  }));

  return { tables, views, indexes };
}

/**
 * Get column information for a table.
 *
 * @param {string} table - Table name
 * @returns {Promise<Array>} Column metadata
 */
async function getTableInfo(table) {
  if (!db) throw new Error('No database initialized');

  const results = db.exec(TABLE_XINFO_WITH_ROWID_ALIAS_SQL, [table]);

  if (results.length === 0) {
    return [];
  }

  // Property names must match VS Code extension format
  const columns = results[0].values
    .filter(row => Number(row[6] ?? 0) !== 1)
    .map(row => ({
      ordinal: row[0],
      identifier: row[1],
      declaredType: row[2],
      isRequired: row[3],
      defaultExpression: row[4],
      primaryKeyPosition: row[5],
      isGenerated: Number(row[6] ?? 0) === 2 || Number(row[6] ?? 0) === 3,
      isRowidAlias: Number(row[7] ?? 0) === 1,
      ...(typeof row[8] === 'string' ? { primaryKeyCollation: row[8] } : {})
    }));
  // The page shows an edit as it is stored, which for ANY depends on the table.
  const declaredAny = columns.filter(column => String(column.declaredType).toUpperCase() === 'ANY');
  if (declaredAny.length > 0) {
    const typeOf = declaredColumnTypes(table);
    for (const column of declaredAny) if (typeOf(column.identifier) === '') column.isStrictAny = true;
  }
  return columns;
}

function readImportSchemaVersion() {
  // Read positional values without getColumnNames: the native shim probes
  // column names with transient TEMP views, which advance temp.schema_version.
  const read = (sql) => {
    const statement = db.prepare(sql);
    const rows = [];
    try {
      while (statement.step()) rows.push(statement.get());
      return rows;
    } finally { statement.free(); }
  };
  const main = read('PRAGMA main.schema_version')[0]?.[0];
  if (!Number.isSafeInteger(main)) throw new Error('Unable to read the destination database schema version.');
  // Persistent schema cookies also catch identical DROP/CREATE replacements.
  // The cookie alone is not enough: a rollback sets it back, and DDL after it
  // can land on the value the preview read (`ROLLBACK; BEGIN; ALTER TABLE
  // ...` in the console), so main's definitions are compared too.
  // TEMP definitions detect user schema changes without counting the shim's
  // short-lived metadata views as changes to the import destination.
  // The engine's history tables (engine-history.js) come and go with every
  // edit and are no part of the destination's schema.
  return JSON.stringify([main, read(
    'SELECT type, name, tbl_name, rootpage, sql FROM main.sqlite_schema ORDER BY type, name'
  ), read(
    'SELECT type, name, tbl_name, sql FROM temp.sqlite_schema WHERE NOT (' + HISTORY_TEMP_OBJECTS_SQL + ') ORDER BY type, name'
  )]);
}

async function getImportTarget(table) {
  if (!db) throw new Error('No database initialized');
  assertUsableSqlIdentifier(table, 'Table name');
  const savepoint = createViewSavepointName('sp_import_preview');
  runSingleStatement(`SAVEPOINT ${savepoint}`);
  try {
    const columns = await getTableInfo(table);
    if (!columns.length) throw new Error(`Table not found: ${table}`);
    const schemaVersion = readImportSchemaVersion();
    runSingleStatement(`RELEASE SAVEPOINT ${savepoint}`);
    return { columns, schemaVersion };
  } catch (error) {
    safeRollbackSavepoint(savepoint, 'getImportTarget');
    throw error;
  }
}

// Row-history columns, as getInsertableColumnNames in the WASM engine: no
// generated columns, and no FTS command, docid or rank column.
function getInsertableColumnNames(table) {
  // hidden: 0 ordinary, 1 virtual-table HIDDEN, 2 GENERATED VIRTUAL,
  // 3 GENERATED STORED. Generated columns are never insertable.
  //
  // A full-text table's hidden command column (named after the table), its
  // docid and its rank are left out as well: a delete snapshot that carried
  // them produced `INSERT INTO docs (title, body, docs, rank)`, which SQLite
  // refuses. The rowid is snapshotted separately by the caller, so dropping
  // them loses nothing an insert could have restored.
  const result = db.exec(
    // Of main's table: unqualified, the pragma reads a TEMP object of the same
    // name first, and a row's history then kept only that object's columns
    // (a delete's undo restored the others as NULL).
    "SELECT name FROM pragma.pragma_table_xinfo(?1, 'main') WHERE hidden NOT IN (2, 3) " +
    "AND NOT (hidden = 1 AND (name = ?1 COLLATE NOCASE OR name COLLATE NOCASE IN ('docid', 'rank')) " +
    "AND EXISTS (SELECT 1 FROM pragma.pragma_table_xinfo(?1, 'main') WHERE hidden = 1 AND name = ?1 COLLATE NOCASE)) " +
    'ORDER BY cid',
    [table]
  );
  return (result[0]?.values ?? []).map(row => {
    if (typeof row[0] !== 'string') {
      throw new Error(`SQLite returned invalid column metadata for ${table}`);
    }
    return row[0];
  });
}

/**
 * The undo memory an edit's history entry may take, as its caller passes it.
 *
 * The desktop host passes `{ limitBytes, reservedBytes, setting }`: the
 * configured limit, what the rest of the entry (labels, identities, new
 * values) already takes, and how its user raises the limit (the desktop has
 * no Configuration field for it, and VS Code's setting name means nothing
 * there). A refusal then states what the whole entry needs against the
 * limit the user configured. It used to state the remainder: a paste whose new
 * values alone passed the limit had none left, and was refused as exceeding
 * "the 0-byte memory budget". A bare number is the older form, still sent by
 * the web demo and direct callers: the bytes left for the stored values,
 * refused with the older message. Absent: no budget.
 *
 * @returns {null | { availableBytes: number,
 *   limit: null | { limitBytes: number, reservedBytes: number, setting?: string } }}
 */
function resolveUndoBudget(value, what) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object') return { availableBytes: value, limit: null };
  const { limitBytes, reservedBytes, setting, raisable } = value;
  if (!Number.isSafeInteger(limitBytes) || limitBytes < 0 || !Number.isSafeInteger(reservedBytes) || reservedBytes < 0) {
    throw new Error(`${what} undo memory limit needs non-negative safe integer limitBytes and reservedBytes`);
  }
  if (setting !== undefined && (typeof setting !== 'string' || setting.length === 0 || setting.length > 120)) {
    throw new Error(`${what} undo memory limit's setting must be a short description of the setting`);
  }
  // Only a host that knows its setting's range can say the limit cannot go higher.
  if (raisable !== undefined && raisable !== false) {
    throw new Error(`${what} undo memory limit's raisable must be false when given`);
  }
  return {
    availableBytes: limitBytes - reservedBytes,
    limit: {
      limitBytes,
      reservedBytes,
      ...(setting === undefined ? {} : { setting }),
      ...(raisable === undefined ? {} : { raisable })
    }
  };
}

/** Whether `valueBytes` of stored values pass what `budget` leaves for them. */
const overUndoBudget = (budget, valueBytes) => !Number.isSafeInteger(valueBytes) || valueBytes > budget.availableBytes;

/** The refusal of an edit whose history entry would need more undo memory than its limit. */
function undoMemoryRefusal(limit, subject, valueBytes, advice, outcome) {
  const setting = limit.setting ?? 'the undo memory limit';
  // A limit already at its setting's maximum cannot be raised: advising it would
  // send the user to a change that does nothing.
  return new Error(
    `${subject} needs ${limit.reservedBytes + valueBytes} bytes of undo memory; the limit is ` +
    (limit.raisable === false
      ? `${limit.limitBytes} bytes, the largest ${setting} allows. ${advice}. ${outcome}`
      : `${limit.limitBytes} bytes. ${advice}, or raise ${setting}. ${outcome}`)
  );
}

/**
 * Get current pragma values.
 *
 * @returns {Promise<Object>} Pragma key-value pairs
 */
async function getPragmas() {
  if (!db) throw new Error('No database initialized');

  const pragmas = {};
  const pragmaNames = [
    'foreign_keys',
    'journal_mode',
    'synchronous',
    'cache_size',
    'locking_mode',
    'temp_store',
    'encoding',
    'auto_vacuum'
  ];

  for (const name of pragmaNames) {
    // SQLite answers a pragma it does not know with no rows, not an error,
    // so an absent row leaves the key out and a failure is a real one: the
    // Configuration modal shows it rather than an incomplete snapshot.
    let results;
    try {
      results = db.exec(`PRAGMA ${name}`);
    } catch (error) {
      throw new Error(`PRAGMA ${name} could not be read: ${getErrorMessage(error)}`, { cause: error });
    }
    if (results.length > 0 && results[0].values.length > 0) {
      pragmas[name] = results[0].values[0][0];
    }
  }

  return pragmas;
}

/**
 * Set a pragma value.
 *
 * Answers what SQLite reports for the pragma before and after (`PRAGMA
 * <name>`): SQLite may keep another value than the one asked (auto_vacuum on
 * a database that has tables, WAL where the file cannot take it), and the host
 * decides from the two whether Save has anything to write
 * (desktop-host.js pragmaChangePending). A report that cannot be read after
 * the change is answered as undefined, which the host takes as unknown.
 *
 * @param {string} pragma - Pragma name
 * @param {*} value - Pragma value
 * @returns {Promise<{previous: *, value: *}>}
 */
async function setPragma(pragma, value) {
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('Pragma updates');

  const allowedPragmas = [
    'foreign_keys',
    'journal_mode',
    'synchronous',
    'cache_size',
    'locking_mode',
    'temp_store',
    'auto_vacuum'
  ];
  if (!allowedPragmas.includes(pragma)) {
    throw new Error(`Invalid or disallowed PRAGMA: ${pragma}`);
  }
  // Every savepoint and ROLLBACK takes a change back from the journal. SQLite
  // takes a mode by the start of its name, and `false` is written as OFF.
  if (pragma === 'journal_mode' && /^of?f?$/i.test(value === false ? 'OFF' : String(value))) {
    throw new Error('Journal Mode cannot be OFF here: Save, undo and discard need a journal.');
  }

  let sql;
  if (typeof value === 'string') {
    if (!/^[a-zA-Z0-9_-]+$/.test(value)) {
      throw new Error('Invalid PRAGMA string value: contains disallowed characters');
    }
    sql = `PRAGMA ${pragma} = '${value}'`;
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('Invalid PRAGMA numeric value: must be finite');
    }
    sql = `PRAGMA ${pragma} = ${value}`;
  } else if (typeof value === 'boolean') {
    sql = `PRAGMA ${pragma} = ${value ? 'ON' : 'OFF'}`;
  } else {
    throw new Error(`Invalid PRAGMA value type: ${typeof value}`);
  }

  // `pragma` is one of the allowlisted names above.
  const reported = () => db.exec(`PRAGMA ${pragma}`)[0]?.values?.[0]?.[0] ?? null;
  const previous = reported();
  const pending = import.meta.env.DESKTOP_NATIVE_ENGINE && pragma === 'auto_vacuum' && connectionInTransaction() === true;
  runSingleStatement(sql);
  let after;
  try {
    after = reported();
  } catch (error) {
    // The last read can take the pending header change back. In autocommit
    // it is already on disk, and connection settings survive a rollback.
    if (pending && connectionInTransaction() === false) throw error;
    console.warn(`PRAGMA ${pragma} could not be read after it was set: ${getErrorMessage(error)}`);
  }
  if (import.meta.env.DESKTOP_NATIVE_ENGINE && CARRIED_PRAGMAS.includes(pragma)) pragmasSet.set(pragma, after);
  return { previous, value: after };
}

/**
 * Update a cell value.
 *
 * @param {string} table - Table name
 * @param {string|number} rowId - Row ID (rowid)
 * @param {string} column - Column name
 * @param {*} value - New value
 */
async function updateCell(
  table,
  rowId,
  column,
  value,
  _originalValue,
  maxEditValueBytes,
  historyReplayToken
) {
  const isHistoryReplay = historyReplayToken === HISTORY_REPLAY_EDIT_TOKEN;
  // An edit's whole number past int32 stores INTEGER, as in the extension.
  if (!isHistoryReplay) value = negativeZeroFold(table)(column, bindableIntegerValue(value));
  const enforcePriorPolicy = !isHistoryReplay && maxEditValueBytes !== undefined;
  const editLimitBytes = isHistoryReplay
    ? 0
    : assertCellValuesWithinEditLimit([value], maxEditValueBytes);
  assertMutableRecordId(rowId);
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('Cell updates');

  if (isPrimaryKeyRecordId(rowId)) {
    const outcomes = await updateCellBatch(table, [{
      rowId,
      column,
      value,
      operation: 'set'
    }], undefined, maxEditValueBytes, historyReplayToken, ANSWER_STAYS_IN_WORKER);
    return outcomes[0]?.newRowId ?? rowId;
  }

  const rowIdValue = validateRowId(rowId);
  const identity = await resolveTableIdentity(table);
  if (identity.kind !== 'rowid') {
    throw new Error(`Rowid identity cannot target WITHOUT ROWID table ${table}`);
  }
  const savepointName = createViewSavepointName('sp_update_rowid_cell');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    const rowIdAliasColumn = readRowIdAliasColumn(table);
    assertUpdateHasNoTargetTableTriggerWrites(table, [column]);
    const escapedColumn = escapeIdentifier(column);
    // Every edit write in this worker says OR ABORT, as the extension's do. It
    // overrides a schema ON CONFLICT clause: REPLACE would delete a colliding
    // row history never saw, IGNORE would skip a write reported as done. The
    // shared trigger probes compile the same OR ABORT.
    db.run(
      `UPDATE OR ABORT ${escapeMainIdentifier(table)} SET ${escapedColumn} = ` +
      `${bindPlaceholder(value)} WHERE rowid = ?` +
      (enforcePriorPolicy
        ? ` AND NOT (typeof(${escapedColumn}) IN ('text', 'blob') ` +
          `AND length(CAST(${escapedColumn} AS BLOB)) > ?)`
        : ''),
      normalizeBindParams(
        enforcePriorPolicy ? [value, rowIdValue, editLimitBytes] : [value, rowIdValue]
      )
    );
    const changes = db.exec('SELECT changes()')[0]?.values?.[0]?.[0];
    if (changes !== 1) {
      if (enforcePriorPolicy) {
        const metadata = await getCellMetadata({ table, rowId: rowIdValue, column });
        if (
          (metadata.storageClass === 'text' || metadata.storageClass === 'blob')
          && metadata.byteLength > editLimitBytes
        ) {
          throw new OversizedCellReplacementRequiredError(
            table,
            column,
            metadata.storageClass,
            metadata.byteLength,
            editLimitBytes
          );
        }
      }
      throw new Error(`Cannot update ${table}.${column}: row ${rowId} no longer exists`);
    }
    const newRowId = readUpdatedRowId(
      table,
      rowIdAliasColumn,
      rowIdValue,
      column,
      value
    );
    runSingleStatement(`RELEASE ${savepointName}`);
    return newRowId;
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'updateCell');
    throw error;
  }
}

/** Exact-metadata compare-and-set that never selects the previous cell value. */
async function replaceOversizedCell(
  table,
  rowId,
  column,
  value,
  expected,
  maxEditValueBytes,
  page
) {
  const editLimitBytes = assertCellValuesWithinEditLimit(
    [value],
    maxEditValueBytes
  );
  assertOversizedCellReplacementExpectation(expected, editLimitBytes);
  assertMutableRecordId(rowId);
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('Oversized cell replacement');
  value = negativeZeroFold(table)(column, value);

  const identity = await resolveTableIdentity(table);
  assertPrimaryKeyOrder(table, identity, 'update', true);
  const predicate = buildRecordIdentityPredicate(rowId, identity);
  const escapedColumn = escapeIdentifier(column);
  const applyGuardedUpdate = () => {
    keyOrderBeforeWrite();
    db.run(
      `UPDATE OR ABORT ${escapeMainIdentifier(table)} SET ${escapedColumn} = ${bindPlaceholder(value)} ` +
      `WHERE ${predicate.sql} AND typeof(${escapedColumn}) = ? ` +
      `AND length(CAST(${escapedColumn} AS BLOB)) = ?`,
      normalizeBindParams([
        value,
        ...predicate.params,
        expected.storageClass,
        expected.byteLength
      ])
    );
    const changes = db.exec('SELECT changes()')[0]?.values?.[0]?.[0];
    if (changes !== 1) throw new Error(OVERSIZED_CELL_REPLACEMENT_CONFLICT_MESSAGE);
    if (identity.kind === 'rowid') {
      return readUpdatedRowId(
        table,
        readRowIdAliasColumn(table),
        validateRowId(rowId),
        column,
        value
      );
    }

    const keyIndex = identity.columns.findIndex(key => key.identifier === column);
    const candidateId = replacePrimaryKeyRecordIdValues(
      rowId,
      identity,
      keyIndex >= 0 ? [{ column, value }] : []
    );
    return readPrimaryKeyRecordId(
      table,
      identity,
      buildRecordIdentityPredicate(candidateId, identity, keyIndex >= 0 ? [column] : []),
      unresolvableTriggeredPrimaryKeyUpdateError(table)
    );
  };

  const savepointName = createViewSavepointName('sp_replace_oversized_cell');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    refuseChangedRows(table, identity, page, () => JSON.stringify([[JSON.parse(encodeRowIds([rowId]).ids)[0][0], 0]]), [column]);
    assertUpdateHasNoTargetTableTriggerWrites(
      table,
      [column],
      identity.kind === 'rowid'
    );
    const newRowId = applyGuardedUpdate();
    runSingleStatement(`RELEASE ${savepointName}`);
    return newRowId;
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'replaceOversizedCell');
    throw error;
  }
}

/**
 * Insert a new row.
 *
 * @param {string} table - Table name
 * @param {Object} data - Column-value pairs
 * @returns {Promise<number>} Inserted row ID
 */
async function insertRowInternal(
  table,
  data,
  maxEditValueBytes,
  historyReplayToken,
  captureHistory,
  maxUndoSnapshotBytes
) {
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('Row insertion');
  if (historyReplayToken !== HISTORY_REPLAY_EDIT_TOKEN) {
    const fold = negativeZeroFold(table);
    data = Object.fromEntries(Object.entries(data).map(([column, value]) => [column, fold(column, bindableIntegerValue(value))]));
    assertCellValuesWithinEditLimit(Object.values(data), maxEditValueBytes);
  }

  const columns = Object.keys(data);
  const values = Object.values(data);
  const identity = await factTableIdentity(table);

  let insertSql;

  if (columns.length === 0) {
    insertSql = `INSERT OR ABORT INTO ${escapeMainIdentifier(table)} DEFAULT VALUES`;
  } else {
    const columnList = columns.map(escapeIdentifier).join(', ');
    const placeholders = values.map(bindPlaceholder).join(', ');

    insertSql = `INSERT OR ABORT INTO ${escapeMainIdentifier(table)} (${columnList}) VALUES (${placeholders})`;
  }

  // The insert's own statements are kept for the connection, as engine
  // history's are (createHistoryStatementCache): an Add Row compiled its
  // INSERT, its read-back and its savepoint's (twice, through
  // runSingleStatement) every time. The savepoint's name is minted here
  // (createViewSavepointName: a counter, quoted), so it runs as it is.
  const statements = createHistoryStatementCache();
  if (identity.kind === 'primaryKey') {
    const savepointName = createViewSavepointName('sp_insert_pk_row');
    db.run(`SAVEPOINT ${savepointName}`);
    try {
      factAssertMutationHasNoUntrackedPrograms('INSERT', table, columns);
      const returned = statements.rows(
        `${insertSql} RETURNING ` +
        buildByteFaithfulPrimaryKeyProjection(identity),
        normalizeBindParams(values),
        { useBigInt: true }
      );
      if (returned.length === 0) {
        throw new Error(`Insert into ${table} did not return a primary-key identity`);
      }
      if (returned.length !== 1) {
        throw new Error(`Insert into ${table} did not return exactly one primary-key identity`);
      }
      const textEncoding = factCellTextEncoding();
      const candidateId = encodeByteFaithfulPrimaryKeyRecordId(
        identity,
        returned[0],
        textEncoding,
        `Cannot insert into ${table}`
      );
      const rowId = readPrimaryKeyRecordId(
        table,
        identity,
        buildRecordIdentityPredicate(candidateId, identity),
        undefined,
        { statements, textEncoding }
      );
      const result = captureHistory
        ? keepInsertedRowInEngine(table, identity, rowId, maxUndoSnapshotBytes)
        : rowId;
      assertWriteAnswerFits(`Inserting a row into ${table}`, result,
        captureHistory ? copiedIdentityBytes('targetRowId', rowId) : 0);
      statements.free();
      db.run(`RELEASE ${savepointName}`);
      return result;
    } catch (error) {
      statements.free();
      safeRollbackSavepoint(savepointName, 'insertPrimaryKeyRow');
      throw error;
    }
  }

  const savepointName = createViewSavepointName('sp_insert_rowid_row');
  db.run(`SAVEPOINT ${savepointName}`);
  try {
    factAssertMutationHasNoUntrackedPrograms('INSERT', table, columns);
    // The read-back below and the row's history find it by `rowid`.
    if (!factRowIdIsTheRowsOwn(table)) throw rowIdNotTheRowsOwnError(table);
    statements.run(insertSql, normalizeBindParams(values));
    // The new row's rowid, and that exactly one row has it, in one read.
    const [metadata] = statements.rows(
      'SELECT changes() AS c, CAST(last_insert_rowid() AS TEXT) AS r, ' +
      `(SELECT count(*) FROM (SELECT 1 FROM ${escapeMainIdentifier(table)} WHERE rowid = last_insert_rowid() LIMIT 2)) AS n`,
      []
    );
    if (!metadata || Number(metadata[0]) !== 1) {
      throw new Error(`Insert into ${table} did not create exactly one row`);
    }
    const rowId = validateRowId(metadata[1]);
    if (Number(metadata[2]) !== 1) {
      throw new Error(
        `Insert into ${table} did not leave one addressable row; the insert was rolled back`
      );
    }
    const result = captureHistory
      ? keepInsertedRowInEngine(table, identity, rowId, maxUndoSnapshotBytes)
      : rowId;
    assertWriteAnswerFits(`Inserting a row into ${table}`, result,
      captureHistory ? copiedIdentityBytes('targetRowId', rowId) : 0);
    statements.free();
    db.run(`RELEASE ${savepointName}`);
    return result;
  } catch (error) {
    statements.free();
    safeRollbackSavepoint(savepointName, 'insertRowIdRow');
    throw error;
  }
}

async function insertRow(table, data, maxEditValueBytes, historyReplayToken) {
  return insertRowInternal(
    table,
    data,
    maxEditValueBytes,
    historyReplayToken,
    false
  );
}

async function insertRowWithHistory(
  table,
  data,
  maxEditValueBytes,
  maxUndoSnapshotBytes
) {
  return insertRowInternal(
    table,
    data,
    maxEditValueBytes,
    undefined,
    true,
    maxUndoSnapshotBytes
  );
}

// ============================================================================
// Bulk import (CSV/JSON rows mapped by the page)
// ============================================================================

/**
 * Overhead the native frame codec adds around a value JSON cannot carry
 * directly (`{"__type":"BigInt","decimal":"…"}`, `{"__type":"Uint8Array",
 * "base64":"…"}`), counted by `estimateImportTransportBytes` so its answer stays
 * an upper bound of the encoded frame. Both markers are under 40 bytes.
 */
const IMPORT_TRANSPORT_MARKER_BYTES = 40;

/** An import answers its rows' identities up to this many characters (desktop-history-change.js's cap). */
const MAX_ANSWERED_IMPORT_IDENTITY_CHARS = 1024 * 1024;

/**
 * Validate the caller's budgets. Every budget is OPTIONAL and, when present,
 * must be a non-negative safe integer: a budget that cannot be interpreted is
 * refused rather than treated as "unlimited", because every one of them exists
 * to stop the import from producing an answer its caller cannot hold.
 */
function resolveImportOptions(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Import options must be an object');
  }
  if (options.expectedSchemaVersion !== undefined && typeof options.expectedSchemaVersion !== 'string') {
    throw new Error('Import expectedSchemaVersion must be a string');
  }
  const budget = (name) => {
    const value = options[name];
    if (value === undefined) return undefined;
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`Import ${name} must be a non-negative safe integer`);
    }
    return value;
  };
  const undo = options.maxUndoSnapshotBytes;
  const legacyUndo = undo !== null && typeof undo === 'object' ? undefined : budget('maxUndoSnapshotBytes');
  return {
    maxEditValueBytes: options.maxEditValueBytes,
    // resolveUndoBudget: a limit object from the desktop host, or the older
    // bare number of bytes left for the snapshots.
    undoBudget: resolveUndoBudget(legacyUndo ?? undo, 'Import')
    // maxSnapshotTransportBytes is no longer read: the rows' images stay in
    // the engine (engine-history.js), and the answer carries none of them.
  };
}

/**
 * Shape and limit checks for the rows, all before the first SQL statement:
 * the array bound, the shared column/cell ceilings (the same constants the
 * page's parser enforces, re-checked here because the worker is the trust
 * boundary), one plain object per row, usable column names, and every value
 * inside the per-value edit cap. Returns each row's column list so the insert
 * loop reads the keys exactly once.
 *
 * @returns {string[][]}
 */
function validateImportRows(rows, maxEditValueBytes) {
  if (!Array.isArray(rows)) throw new Error('Import rows must be an array');
  if (rows.length === 0) throw new Error('Import requires at least one row');
  if (rows.length > IMPORT_MAX_ROWS) {
    throw new Error(`Import supports at most ${IMPORT_MAX_ROWS.toLocaleString('en-US')} rows`);
  }
  const editLimit = assertCellValuesWithinEditLimit([], maxEditValueBytes);
  const rowColumns = new Array(rows.length);
  let cells = 0;
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    // A plain object only: an Error (what the native frame codec decodes an
    // Error marker to), a typed array, a Date or a Map is an object too, and
    // its keys (none, or indices) used to import as a row of DEFAULTs.
    if (row === null || Object.prototype.toString.call(row) !== '[object Object]') {
      throw new Error(`Import row ${index + 1} must be an object of column values`);
    }
    const columns = Object.keys(row);
    if (columns.length > IMPORT_MAX_COLUMNS) {
      throw new Error(`Import supports at most ${IMPORT_MAX_COLUMNS} columns`);
    }
    cells += columns.length;
    if (cells > IMPORT_MAX_CELLS) {
      throw new Error(
        `Import supports at most ${IMPORT_MAX_CELLS.toLocaleString('en-US')} cells; ` +
        'split the file into smaller imports'
      );
    }
    for (const column of columns) {
      assertUsableSqlIdentifier(column, 'Column name');
      assertCellValueWithinEditLimit(row[column], editLimit);
    }
    rowColumns[index] = columns;
  }
  return rowColumns;
}

/**
 * Whether the literal `rowid` in `table` reads the rowid SQLite gives a row,
 * the one last_insert_rowid() reports: how an insert and an import find the
 * rows they wrote (`rowid = last_insert_rowid()`) and their history names them
 * (engine-history.js). Read from how SQLite compiles it, not from the column
 * list ROWID_TABLE_AUTHORITY_SQL reads (a generated column can take the name,
 * and table_info lists none): the one value `SELECT rowid` returns must be the
 * register a Rowid or IdxRowid instruction writes just before it (an ordinary, shadow or virtual
 * table, an INTEGER PRIMARY KEY of that name), in a program that reads no
 * column (Column, VColumn) and computes no generated one (IfNullRow; a
 * generated `rowid` computed from an INTEGER PRIMARY KEY reads the key with a
 * Rowid instruction too). Compiled, never run.
 */
function rowIdIsTheRowsOwn(table) {
  const program = db.exec(`EXPLAIN SELECT rowid FROM ${escapeMainIdentifier(table)}`)[0]?.values ?? [];
  const opcodes = program.map(instruction => String(instruction[1]));
  const result = opcodes.indexOf('ResultRow');
  if (result < 1 || opcodes.indexOf('ResultRow', result + 1) !== -1) return false;
  // EXPLAIN's columns are addr, opcode, p1, p2, ...: Rowid and IdxRowid write
  // register p2; ResultRow returns p2 registers from p1.
  const read = program[result - 1];
  const returned = program[result];
  return (opcodes[result - 1] === 'Rowid' || opcodes[result - 1] === 'IdxRowid')
    && Number(read[3]) === Number(returned[2]) && Number(returned[3]) === 1
    && !opcodes.some(opcode => opcode === 'Column' || opcode === 'VColumn' || opcode === 'IfNullRow');
}

function rowIdNotTheRowsOwnError(table) {
  return new Error(`Table ${table} is read-only because its "rowid" does not read SQLite's own row id`);
}

/**
 * The INSERT for one column/placeholder signature. WITHOUT ROWID tables have no
 * `last_insert_rowid()`, so their identity comes back through RETURNING (the
 * byte-faithful projection insertRowInternal also uses); rowid tables read it
 * afterwards, which also lets the same statement serve virtual tables.
 */
function buildImportInsertSql(table, columns, placeholders, identity) {
  const target = escapeMainIdentifier(table);
  // OR ABORT, as every other edit write here: a schema ON CONFLICT REPLACE
  // would delete the row an imported row collides with, which the import's
  // undo cannot bring back, and IGNORE would skip the row.
  const insert = columns.length === 0
    ? `INSERT OR ABORT INTO ${target} DEFAULT VALUES`
    : `INSERT OR ABORT INTO ${target} (${columns.map(escapeIdentifier).join(', ')}) ` +
      `VALUES (${placeholders.join(', ')})`;
  if (identity.kind !== 'primaryKey') return insert;
  return `${insert} RETURNING ${buildByteFaithfulPrimaryKeyProjection(identity)}`;
}

/**
 * Upper bound of the bytes `value` occupies once the native frame codec has
 * JSON-encoded it (BigInt and bytes become marker objects, bytes as base64).
 * Structural, not a serialization: measuring 100,000 rows by stringifying them
 * would cost a second copy of the whole answer.
 */
function estimateImportTransportBytes(value) {
  if (value === null || value === undefined) return 4;
  switch (typeof value) {
    case 'string': {
      // Quotes, plus one escape byte for every character JSON escapes
      // (`"`, `\`) and the six-byte `\uXXXX` form for controls.
      let bytes = utf8ByteLength(value) + 2;
      for (let index = 0; index < value.length; index++) {
        const code = value.charCodeAt(index);
        if (code === 0x22 || code === 0x5c) bytes += 1;
        else if (code < 0x20) bytes += 5;
      }
      return bytes;
    }
    case 'number':
      return Number.isFinite(value) ? String(value).length : IMPORT_TRANSPORT_MARKER_BYTES;
    case 'bigint':
      return String(value).length + IMPORT_TRANSPORT_MARKER_BYTES;
    case 'boolean':
      return 5;
    case 'object': {
      if (value instanceof Uint8Array) {
        return Math.ceil(value.byteLength / 3) * 4 + IMPORT_TRANSPORT_MARKER_BYTES;
      }
      if (Array.isArray(value)) {
        let bytes = 2 + Math.max(0, value.length - 1);
        for (const item of value) bytes += estimateImportTransportBytes(item);
        return bytes;
      }
      let bytes = 2;
      for (const key of Object.keys(value)) {
        bytes += utf8ByteLength(key) + 4 + estimateImportTransportBytes(value[key]);
      }
      return bytes;
    }
    default:
      return IMPORT_TRANSPORT_MARKER_BYTES;
  }
}

/**
 * Room kept below the native frame for the label, description and type the
 * desktop host puts around an answer when it sends it back as the undo or redo
 * request for its history entry. What else the host copies into the entry is
 * passed by each caller (`hostAddedBytes`): the `newRowId` of each rowid
 * cell, an insert's `targetRowId`. The rest of the request is the answer
 * itself, so an answer that fits with this room can always be undone and redone.
 */
const HISTORY_REQUEST_RESERVE_BYTES = 4096;

/** What the host's entry adds for a copied identity: its key and the value. */
function copiedIdentityBytes(key, rowId) {
  return key.length + 4 + estimateImportTransportBytes(rowId);
}

/**
 * Refuse a write whose answer this engine cannot return. Called inside the
 * write's own savepoint, before it is released (or before the write itself),
 * so the refusal leaves nothing behind. Past the native frame, the transport
 * replaces the answer with a frame error after the write has landed: the
 * change would stay in the session with no history entry to undo it and no
 * refresh to show it, and the next Save would commit it.
 *
 * @param {string} what - the write, as the message's subject
 * @param {unknown} answer - exactly what the method is about to return
 * @param {number} [hostAddedBytes] - what the host's entry copies in besides the answer
 */
function assertWriteAnswerFits(what, answer, hostAddedBytes = 0) {
  if (!measureEngineReply) return;
  const overflow = measureEngineReply(answer, HISTORY_REQUEST_RESERVE_BYTES + hostAddedBytes);
  if (!overflow) return;
  // An answer the sidecar could not decode again as its undo request
  // (native-transfer.js WHAT A TRANSFER COSTS ONCE PARSED).
  if (overflow.unit === 'structure') {
    throw new Error(
      `${what} needs about ${overflow.bytes} bytes of native engine memory to decode the values undo restores, ` +
      `over the ${overflow.limitBytes}-byte limit of one native engine request. Nothing was changed; ` +
      'change fewer cells or rows at a time.'
    );
  }
  // A history-bearing write's answer may cross the native transport in pieces
  // (core/native/native-transfer.js); its limit is then counted in encoded
  // characters rather than frame bytes.
  const [size, limit] = overflow.unit === 'characters'
    ? ['encoded characters', 'character']
    : ['bytes', 'byte'];
  throw new Error(
    `${what} needs ${overflow.bytes} ${size} to return the values undo restores, over the ` +
    `${overflow.limitBytes}-${limit} limit of one native engine reply. Nothing was changed; ` +
    'change fewer cells or rows at a time.'
  );
}

/**
 * The placeholder of parameter `number` in a column where an import has met a
 * whole number past int32, which both engines bind as a double: INTEGER for
 * such a number, as bindableIntegerValue has an edit store it, and any other
 * value as it is bound. One text for every value, where bindPlaceholder's CAST
 * would make a statement for each mix of such numbers and others in a row.
 */
function wholeNumberPlaceholder(number) {
  const x = '?' + number;
  return `CASE WHEN typeof(${x}) = 'real' AND abs(${x}) BETWEEN 2147483648 AND 9007199254740991 AND ${x} = CAST(${x} AS INTEGER) ` +
    `THEN CAST(${x} AS INTEGER) ELSE ${x} END`;
}

/**
 * The import's rows, each its own INSERT: rows of any column sets (a JSON row
 * without a key takes that column's DEFAULT), one statement prepared per
 * column/placeholder signature and bound again per row. Returns the rows'
 * identities, in order.
 */
function importRowsOneAtATime(table, rows, rowColumns, identity) {
  const textEncoding = getCellTextEncoding();
  const rowIds = new Array(rows.length);
  const statements = new Map();
  const fold = negativeZeroFold(table);
  // The columns whose placeholder is wholeNumberPlaceholder, each from the first
  // row with such a number on: at most one more statement a column.
  const wholeColumns = new Set();
  // A file's rows name the same columns: the statement key's part for them
  // is made once per run of such rows.
  let keyedColumns = null;
  let columnsKey = '';
  let identityStatement = null;
  try {
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index];
      const columns = rowColumns[index];
      const values = new Array(columns.length);
      for (let k = 0; k < columns.length; k++) {
        const value = row[columns[k]];
        if (typeof value === 'number' && value !== (value | 0) && Number.isSafeInteger(value)) wholeColumns.add(columns[k]);
        // negativeZeroFold's own first test, made here for every value of the file.
        values[k] = (typeof value === 'string' ? value < '.' && value !== '' : value === 0 && 1 / value < 0) ? fold(columns[k], value) : value;
      }
      const placeholders = values.map(bindPlaceholder);
      if (wholeColumns.size > 0) {
        for (let k = 0; k < columns.length; k++) {
          if (placeholders[k] === '?' && wholeColumns.has(columns[k])) placeholders[k] = wholeNumberPlaceholder(k + 1);
        }
      }
      let sameColumns = keyedColumns !== null && keyedColumns.length === columns.length;
      for (let k = 0; sameColumns && k < columns.length; k++) sameColumns = keyedColumns[k] === columns[k];
      if (!sameColumns) {
        columnsKey = JSON.stringify(columns);
        keyedColumns = columns;
      }
      const signature = `${columnsKey}|${placeholders.join(',')}`;
      let statement = statements.get(signature);
      if (!statement) {
        // A trigger program writing the target table behind the insert would
        // make its post-image unreliable; refused once per column set.
        assertMutationHasNoUntrackedPrograms('INSERT', table, columns);
        statement = db.prepare(buildImportInsertSql(table, columns, placeholders, identity));
        statements.set(signature, statement);
      }
      statement.bind(normalizeBindParams(values));
      if (identity.kind === 'primaryKey') {
        if (!statement.step()) {
          throw new Error(`Import into ${table} did not return a primary-key identity`);
        }
        const returned = statement.get(null, { useBigInt: true });
        if (!returned || statement.step()) {
          throw new Error(
            `Import into ${table} did not return exactly one primary-key identity`
          );
        }
        statement.reset();
        const candidateId = encodeByteFaithfulPrimaryKeyRecordId(
          identity,
          returned,
          textEncoding,
          `Cannot import into ${table}`
        );
        rowIds[index] = readPrimaryKeyRecordId(
          table,
          identity,
          buildRecordIdentityPredicate(candidateId, identity)
        );
        continue;
      }
      statement.step();
      statement.reset();
      identityStatement ??= db.prepare('SELECT changes(), CAST(last_insert_rowid() AS TEXT)');
      identityStatement.step();
      const metadata = identityStatement.get(null, { useBigInt: true });
      identityStatement.reset();
      if (!metadata || Number(metadata[0]) !== 1) {
        throw new Error(`Import into ${table} did not create exactly one row for row ${index + 1}`);
      }
      rowIds[index] = validateRowId(metadata[1]);
    }
  } finally {
    for (const statement of statements.values()) statement.free();
    identityStatement?.free();
  }
  return rowIds;
}

const SQLITE_BUSY_CODE = 5;
const SQLITE_FULL_CODE = 13;
const SQLITE_CONSTRAINT_CODE = 19;

/**
 * An import's request (src/core/import-request.ts) written by one
 * INSERT ... SELECT over its JSON text, or null, with nothing written, where
 * the rows have to go in one at a time. The rows' identities, in order.
 *
 * What one statement stores is what an INSERT a row stores: the rows go in in
 * the request's order, each value takes its column's affinity as a bound one
 * does, and no trigger runs (assertMutationHasNoUntrackedPrograms refuses a
 * table with one before anything is written). What could differ is left to
 * the row-at-a-time import:
 *   - a WITHOUT ROWID table, whose rows are named by the key read back;
 *   - a foreign key to the table itself: SQLite checks it as a statement ends,
 *     so one statement would take a row that references a row after it;
 *   - a virtual table, whose rowid RETURNING does not read;
 *   - a DEFAULT or CHECK that asks changes() or total_changes(), which count
 *     whole statements;
 *   - a row the SELECT leaves out: not an array of the request's width, or
 *     over the edit limit as a whole (each of its values may be within it);
 *   - a refusal whose wording or order the row's own INSERT decides.
 *
 * RETURNING answers the rows as SQLite wrote them in: it keeps them in the
 * order of the inserts and reads them back so (insert.c, returning in
 * trigger.c). The SQLite documentation does not promise it, so
 * import_set_based.test.ts and the native lane hold it on both engines.
 */
function importRowsInOneStatement(table, request, identity, maxEditValueBytes, savepointName) {
  if (identity.kind !== 'rowid') return null;
  const [foreignKeys, ownForeignKeys] = db.exec(
    "SELECT count(*), coalesce(sum(\"table\" = ?1 COLLATE NOCASE), 0) FROM pragma.pragma_foreign_key_list(?1, 'main')", [table]
  )[0].values[0].map(Number);
  if (ownForeignKeys > 0) return null;
  const { columns, kinds } = request;
  assertMutationHasNoUntrackedPrograms('INSERT', table, columns);

  let place = 0;
  const values = columns.map((column, index) => {
    const tagged = (kinds[index] & IMPORT_COLUMN_TAGGED) !== 0;
    const value = tagged ? `(${engineHistory.decodeTagged('e.value', place)})` : `(e.value ->> ${place})`;
    place += tagged ? 3 : 1;
    const numeric = () => hasNumericAffinity(factDeclaredColumnTypes(table)(column));
    if (kinds[index] >= IMPORT_COLUMN_SCALED) {
      // A whole number INTEGER, any other REAL; a numeric affinity makes the
      // same of either.
      const scale = String(IMPORT_SCALES[kinds[index] >> IMPORT_SCALE_SHIFT]);
      const real = `${value} / CAST(${scale} AS REAL)`;
      return numeric() ? real
        : `CASE WHEN ${value} % ${scale} = 0 THEN ${value} / ${scale} ELSE ${real} END`;
    }
    // negativeZeroFold, by SQLite, only in a column that holds such a value.
    return (kinds[index] & IMPORT_COLUMN_NEGATIVE_ZERO) !== 0 && numeric()
      ? `CASE WHEN ${negativeZeroSql(value)} THEN 0 ELSE ${value} END`
      : value;
  });
  const sql = `INSERT OR ABORT INTO ${escapeMainIdentifier(table)} (${columns.map(escapeIdentifier).join(', ')}) ` +
    `SELECT ${values.join(', ')} FROM pragma.jsonb_each(?1) AS e ` +
    `WHERE e.type = 'array' AND json_array_length(e.value) = ${importRowWidth(request)} AND octet_length(e.value) <= ?2 ` +
    'RETURNING rowid';

  const rowIds = [];
  let statement = null;
  let failure = null;
  try {
    // EXPLAIN's columns are addr, opcode, p1, p2, p3, p4.
    const program = db.exec('EXPLAIN ' + sql)[0]?.values ?? [];
    if (program.some(row => row[1] === 'VUpdate' || /^(?:total_)?changes\(/.test(String(row[5])))) return null;
    statement = db.prepare(sql);
    statement.bind([request.rows, assertCellValuesWithinEditLimit([], maxEditValueBytes)]);
    while (statement.step()) {
      const rowId = statement.get(null, { useBigInt: true })[0];
      const number = Number(rowId);
      rowIds.push(Number.isSafeInteger(number) ? number : validateRowId(rowId));
    }
  } catch (error) {
    // A constraint names itself, and the first row that meets it is the same
    // one, unless a foreign key was waiting for the statement's end. A lock
    // another program holds is not waited for twice, nor a full disk filled
    // twice.
    const code = sqliteCodeOf(error);
    if ((code === SQLITE_CONSTRAINT_CODE && foreignKeys === 0) || code === SQLITE_BUSY_CODE || code === SQLITE_FULL_CODE) throw error;
    failure = error;
  } finally {
    statement?.free();
  }
  if (failure === null && rowIds.length === request.n) return rowIds;
  try {
    runSingleStatement(`ROLLBACK TO ${savepointName}`);
  } catch (error) {
    // The transaction went with the failure: nothing is left to import into.
    throw failure ?? error;
  }
  return null;
}

/**
 * Insert many rows as ONE guarded edit.
 *
 * Why a method of its own rather than N insertRowWithHistory calls: a
 * 100,000-row import would be 100,000 RPC round trips and 100,000 undo
 * entries, and a failure at row 60,000 would leave the first 59,999 in place.
 * Here the whole batch runs inside one SAVEPOINT — any refusal (constraint,
 * edit limit, undo budget, transport budget) rolls every row back — and the
 * answer is one compact post-image set the host records as ONE `row_insert`
 * history entry (`importedRows`). Undo deletes those exact states and redo
 * re-inserts them through the same row-history paths `deleteRows` uses.
 *
 * Rows were mapped by the page from a CSV or JSON source; the worker never
 * sees a file or a path. Rows that name the same columns cross as one JSON
 * text (src/core/import-request.ts), written by one statement where that
 * stores what an INSERT a row does (importRowsInOneStatement). Any others, and
 * every import that statement did not take, are plain `{column: value}`
 * objects written a row at a time (importRowsOneAtATime).
 *
 * @param {string} table
 * @param {Array<Record<string, CellValue>> | import('../src/core/import-request.ts').EncodedImportRows} source
 * @param {{
 *   maxEditValueBytes?: number,
 *   maxUndoSnapshotBytes?: number | {limitBytes: number, reservedBytes: number},
 *   maxSnapshotTransportBytes?: number
 * }} [options] `maxEditValueBytes` caps every value (the host passes its cell
 *   edit limit); `maxUndoSnapshotBytes` is this entry's undo memory limit
 *   (resolveUndoBudget);
 *   `maxSnapshotTransportBytes` is the largest answer the caller's transport
 *   carries (the desktop passes it for the native sidecar, whose response
 *   frame is capped). Both budgets are enforced before the savepoint is
 *   released, so a refused import leaves no rows behind.
 * @returns {Promise<{ rowCount: number, snapshots: ImportedRowSnapshots }>}
 */
async function importRows(table, source, options = {}) {
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('Row import');
  assertUsableSqlIdentifier(table, 'Table name');
  const limits = resolveImportOptions(options ?? {});
  const request = isEncodedImport(source) ? source : null;
  let rowColumns = null;
  if (request) {
    assertEncodedImport(request);
    for (const column of request.columns) assertUsableSqlIdentifier(column, 'Column name');
  } else {
    rowColumns = validateImportRows(source, limits.maxEditValueBytes);
  }
  const rowCount = request ? request.n : source.length;

  const savepointName = createViewSavepointName('sp_import_rows');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    if (options?.expectedSchemaVersion !== undefined && readImportSchemaVersion() !== options.expectedSchemaVersion) {
      throw new Error('The destination database schema changed after the preview was prepared. Start the import again.');
    }
    const identity = await resolveTableIdentity(table);
    // Its rows are found, and their history names them, by `rowid`.
    if (identity.kind === 'rowid' && !rowIdIsTheRowsOwn(table)) throw rowIdNotTheRowsOwnError(table);
    let rowIds = request ? importRowsInOneStatement(table, request, identity, limits.maxEditValueBytes, savepointName) : null;
    if (rowIds === null) {
      const rows = request ? decodeImportRows(request) : source;
      rowIds = importRowsOneAtATime(table, rows, rowColumns ?? validateImportRows(rows, limits.maxEditValueBytes), identity);
    }
    // The rows' images stay in the engine (engine-history.js keepRows). The
    // answer names the rows when the page could use their names (its refresh
    // after an undo names at most 1 MiB of record ids:
    // desktop-history-change.js MAX_ROW_IDENTITY_CHANGE_CHARS).
    const history = keepImportedRowsInEngine(table, identity, rowIds, limits);
    let identityChars = 0;
    for (const rowId of rowIds) {
      identityChars += String(rowId).length + 1;
      if (identityChars > MAX_ANSWERED_IMPORT_IDENTITY_CHARS) break;
    }
    const answer = {
      rowCount,
      history,
      ...(identityChars <= MAX_ANSWERED_IMPORT_IDENTITY_CHARS ? { rowIds } : {})
    };
    assertWriteAnswerFits(`Importing ${rowCount} rows into ${table}`, answer);
    runSingleStatement(`RELEASE ${savepointName}`);
    return answer;
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'importRows');
    throw error;
  }
}

/**
 * Delete rows by ID, keeping their images in the engine (engine-history.js).
 *
 * @param {string} table - Table name
 * @param {{identity: 'rowid' | 'primaryKey', ids: string, n: number, identityBytes: number}} request -
 *   the row identities as src/core/history-codec.ts encodeRowIds makes them
 * @param {number | {limitBytes: number, reservedBytes: number}} [maxUndoSnapshotBytes] -
 *   the entry's undo memory limit (resolveUndoBudget)
 * @returns {Promise<{history: {id: number, bytes: number, rows: number} | null}>}
 */
async function deleteRows(table, request, maxUndoSnapshotBytes) {
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('Row deletion');
  assertUsableSqlIdentifier(table, 'Table name');
  // The page's request (src/core/history-codec.ts encodeRowIds): the rows'
  // images stay in the engine (engine-history.js deleteRows).
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('deleteRows takes the request history-codec.ts encodeRowIds makes');
  }
  const { ids, n, identityBytes } = request;
  if (typeof ids !== 'string' || !Number.isSafeInteger(n) || n < 0
    || !Number.isSafeInteger(identityBytes) || identityBytes < 0
    || (request.identity !== 'rowid' && request.identity !== 'primaryKey')) {
    throw new Error('deleteRows takes the request history-codec.ts encodeRowIds makes');
  }
  if (n === 0) return { history: null };
  const identity = await factTableIdentity(table);
  if (request.identity === 'primaryKey' && identity.kind !== 'primaryKey') {
    throw new Error(`Primary-key identity cannot target rowid table ${table}`);
  }
  if (request.identity === 'rowid' && identity.kind !== 'rowid') {
    throw new Error(`Rowid identity cannot target WITHOUT ROWID table ${table}`);
  }
  if (identity.kind === 'primaryKey') assertRequestNamesTheDeclaredKey(request, identity);
  assertPrimaryKeyOrder(table, identity, 'delete from', true);
  const insertableColumns = factInsertableColumnNames(table);
  const budget = resolveUndoBudget(maxUndoSnapshotBytes, 'Delete');
  // What the tracker charged these rows held as DeletedRow objects
  // (delete-history.ts): the identities are the page's, counted there.
  const entryBytes = (valueBytes, rowCount) => identityBytes + projectDeletedRowEntryBytes({
    insertableColumns, rowIds: [], rowCount, valueBytes
  }) + (budget?.limit?.reservedBytes ?? 0);
  const answer = engineHistory.deleteRows(request, {
    refuseChangedRows: () => refuseChangedRows(table, identity, request.page, () => ids),
    table,
    identity,
    columns: insertableColumns,
    entryBytes,
    admit: budget === null ? null : (valueBytes, rowCount) => {
      if (budget.limit === null) {
        const projected = identityBytes + projectDeleteSnapshotBytes({ insertableColumns, rowIds: [], rowCount, valueBytes });
        if (!Number.isSafeInteger(projected) || projected > budget.availableBytes) {
          throw undoSnapshotBudgetError('Delete', budget.availableBytes);
        }
        return entryBytes(valueBytes, rowCount);
      }
      const projected = identityBytes + projectDeletedRowEntryBytes({ insertableColumns, rowIds: [], rowCount, valueBytes });
      if (overUndoBudget(budget, projected)) {
        throw undoMemoryRefusal(budget.limit, `Deleting ${n} ${n === 1 ? 'row' : 'rows'} from ${table}`,
          projected, 'Delete fewer rows at a time', 'Nothing was changed.');
      }
      return entryBytes(valueBytes, rowCount);
    },
    missingRows: () => new Error(`Cannot delete from ${table}: one or more row identities no longer exist`)
  });
  return { history: { id: answer.id, bytes: answer.bytes, rows: answer.rows } };
}

/**
 * Discover persistent indexes whose expressions or predicates reference any
 * selected column. SQLite itself is the parser: each stored definition is
 * recreated against a temporary table, then DROP COLUMN determines whether
 * that definition depends on the target.
 *
 * @returns {Promise<Array<{identifier: string, sql: string}>>}
 */
async function findDependentIndexes(table, columns) {
  if (!db) throw new Error('No database initialized');
  if (!Array.isArray(columns)) throw new Error('Column names must be an array');
  assertUsableSqlIdentifier(table, 'Table name');
  columns.forEach(column => assertUsableSqlIdentifier(column, 'Column name'));

  const indexResult = db.exec(
    `SELECT name, sql FROM main.sqlite_schema ` +
    `WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name`,
    [table]
  );
  const indexes = (indexResult[0]?.values ?? []).map(row => ({
    identifier: row[0],
    sql: row[1]
  }));
  if (indexes.length === 0 || columns.length === 0) return [];

  const tableInfo = db.exec(`PRAGMA main.table_xinfo(${escapeIdentifier(table)})`);
  const tableColumns = (tableInfo[0]?.values ?? []).map(row => row[1]);
  const targetColumns = resolveIndexDependencyColumns(tableColumns, columns);
  if (targetColumns.length === 0) return [];

  const suffix = crypto.randomUUID().replace(/-/g, '');
  const probeTable = `__sqlite_explorer_index_probe_${suffix}`;
  const probeIndex = `__sqlite_explorer_index_candidate_${suffix}`;
  const savepointName = createViewSavepointName('sp_index_dependencies');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    runSingleStatement(buildIndexDependencyProbeTableSql(probeTable, tableColumns));

    const baselineSavepoint = createViewSavepointName('sp_index_baseline');
    runSingleStatement(`SAVEPOINT ${baselineSavepoint}`);
    try {
      for (const column of targetColumns) {
        runSingleStatement(
          `ALTER TABLE temp.${escapeIdentifier(probeTable)} ` +
          `DROP COLUMN ${escapeIdentifier(column)}`
        );
      }
      runSingleStatement(`ROLLBACK TO ${baselineSavepoint}`);
      runSingleStatement(`RELEASE ${baselineSavepoint}`);
    } catch (error) {
      safeRollbackSavepoint(baselineSavepoint, 'findDependentIndexBaseline');
      throw new Error('Cannot establish the index dependency probe baseline', { cause: error });
    }

    const dependentIndexes = [];
    for (const index of indexes) {
      const candidateSavepoint = createViewSavepointName('sp_index_candidate');
      runSingleStatement(`SAVEPOINT ${candidateSavepoint}`);
      try {
        runSingleStatement(buildIndexDependencyProbeIndexSql(
          probeTable,
          probeIndex,
          index.sql
        ));
        let isDependent = false;
        for (const column of targetColumns) {
          try {
            runSingleStatement(
              `ALTER TABLE temp.${escapeIdentifier(probeTable)} ` +
              `DROP COLUMN ${escapeIdentifier(column)}`
            );
          } catch {
            isDependent = true;
            break;
          }
        }
        runSingleStatement(`ROLLBACK TO ${candidateSavepoint}`);
        runSingleStatement(`RELEASE ${candidateSavepoint}`);
        if (isDependent) dependentIndexes.push(index);
      } catch (error) {
        safeRollbackSavepoint(candidateSavepoint, 'findDependentIndex');
        throw new Error(
          `Cannot inspect dependency for index ${escapeIdentifier(index.identifier)}`,
          { cause: error }
        );
      }
    }

    runSingleStatement(`ROLLBACK TO ${savepointName}`);
    runSingleStatement(`RELEASE ${savepointName}`);
    return dependentIndexes;
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'findDependentIndexes');
    throw error;
  }
}

function normalizeDependentIndexConfirmation(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new Error('Dependent-index confirmation must be an array');
  }
  return value.map(entry => {
    if (
      !entry
      || typeof entry !== 'object'
      || Array.isArray(entry)
      || typeof entry.identifier !== 'string'
      || typeof entry.sql !== 'string'
    ) {
      throw new Error('Dependent-index confirmation contains an invalid definition');
    }
    assertUsableSqlIdentifier(entry.identifier, 'Index name');
    return { identifier: entry.identifier, sql: entry.sql };
  });
}

function assertDependentIndexConfirmationCurrent(table, current, confirmed) {
  if (current.length === 0 && (confirmed?.length ?? 0) === 0) return;
  if (!confirmed) {
    throw new Error(
      `Column deletion requires confirmation for dependent indexes: ` +
      current.map(index => index.identifier).join(', ')
    );
  }
  const confirmedByName = new Map(
    confirmed.map(index => [index.identifier, index.sql])
  );
  const isCurrent = confirmedByName.size === confirmed.length
    && confirmed.length === current.length
    && current.every(index => confirmedByName.get(index.identifier) === index.sql);
  if (!isCurrent) {
    throw new Error(
      `Cannot delete columns from ${table}: dependent indexes changed while the confirmation was open`
    );
  }
}

/**
 * Delete columns from a table.
 * @param {string} table - Table name
 * @param {Array<string>} columns - Columns to delete
 * @param {Array<{identifier: string, sql: string}>|undefined} dropDependentIndexes - Exact confirmed index definitions to drop first
 */
async function deleteColumns(table, columns, dropDependentIndexes) {
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('Column deletion');
  if (columns.length === 0) return;

  const savepointName = createViewSavepointName('sp_delete_columns');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    const confirmedIndexes = normalizeDependentIndexConfirmation(dropDependentIndexes);
    const currentIndexes = await findDependentIndexes(table, columns);
    assertDependentIndexConfirmationCurrent(table, currentIndexes, confirmedIndexes);
    await executeSchemaPreservingColumnDrop(
      table,
      columns,
      currentIndexes.map(index => index.identifier),
      sql => runSingleStatement(sql)
    );
    runSingleStatement(`RELEASE ${savepointName}`);
  } catch (e) {
    safeRollbackSavepoint(savepointName, 'deleteColumns');
    throw describeColumnDropFailure(e, columns);
  }
}

/**
 * Name the views/triggers that could explain a refused DROP COLUMN.
 *
 * SQLite rejects a drop that would break a view or trigger, and only one engine
 * says so usefully: sql.js reports `error in view active_logs after drop
 * column: no such column: level` while the native fork collapses the same
 * failure to `SQL logic error`. Runs ONLY after the engine has already refused,
 * so the over-inclusive name match can add a wrong name to a message but can
 * never block a drop that would have worked.
 */
function describeColumnDropFailure(error, columns) {
  let dependents;
  try {
    dependents = findDependentSchemaObjects(columns);
  } catch {
    // A diagnostic must never replace the failure it is describing.
    return error;
  }
  if (dependents.length === 0) return error;
  const original = error instanceof Error ? error.message : String(error);
  const names = dependents.map(object => `${object.type} ${object.identifier}`).join(', ');
  return new Error(
    `${original} — these schema objects mention ${columns.join(', ')} and may be blocking ` +
    `the drop: ${names}. Drop or edit them first.`,
    { cause: error }
  );
}

/** Views/triggers whose stored SQL mentions any of `columns`, by bare-word match. */
function findDependentSchemaObjects(columns) {
  const rows = db.exec(COLUMN_DROP_DEPENDENT_OBJECT_SQL)[0]?.values ?? [];
  return rows
    .filter(row => (
      typeof row[1] === 'string'
      && typeof row[2] === 'string'
      && columns.some(column => schemaObjectSqlMentionsColumn(row[2], column))
    ))
    .map(row => ({ type: row[0], identifier: row[1] }));
}

/**
 * Create a new table.
 *
 * @param {string} table - Table name
 * @param {Array<Object>} columns - Column definitions
 * @param {{ withoutRowid?: boolean }} [options] - Table-level options
 *   (absent on the JSON lane when the caller passed none; validated by
 *   buildCreateTableSql, which also refuses WITHOUT ROWID without a key)
 */
async function createTable(table, columns, options) {
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('Table creation');
  const createSql = buildCreateTableSql(table, columns, options);
  const savepointName = createViewSavepointName('sp_create_table');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    const dependenciesBefore = await captureViewDependencySnapshot();
    runSingleStatement(createSql);
    assertNoNewBrokenSchemaDependencies(
      dependenciesBefore,
      await captureViewDependencySnapshot()
    );
    runSingleStatement(`RELEASE ${savepointName}`);
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'createTable');
    throw error;
  }
}

async function findViewDefinition(view, allowUnparsed = false) {
  if (!db) throw new Error('No database initialized');
  const viewResult = db.exec(
    "SELECT sql FROM sqlite_schema WHERE type = 'view' AND name = ?",
    [view]
  );
  const createSql = viewResult[0]?.values?.[0]?.[0];
  if (typeof createSql !== 'string') return null;

  const triggerRows = VIEW_TRIGGER_SCHEMA_QUERIES.map(source => (
    db.exec(source.sql, source.params(view))[0]?.values || []
  ));
  const {
    triggers,
    ambiguousTemporaryTriggerNames,
    unqualifiedTemporaryTriggers
  } = mapViewTriggerRows(
    view,
    triggerRows
  );
  if (unqualifiedTemporaryTriggers.length > 0) {
    const columnsResult = db.exec(
      "SELECT name FROM pragma.pragma_table_xinfo(?, 'main') ORDER BY cid",
      [view]
    );
    const writableColumns = (columnsResult[0]?.values ?? []).map(row => {
      if (typeof row[0] !== 'string') {
        throw new Error(`SQLite returned invalid view column metadata for ${view}`);
      }
      return row[0];
    });
    for (const trigger of unqualifiedTemporaryTriggers) {
      if (triggers.some(candidate => (
        !candidate.temporary
        && sqliteIdentifiersEqual(candidate.identifier, trigger.identifier)
      ))) {
        ambiguousTemporaryTriggerNames.push(trigger.identifier);
        continue;
      }
      try {
        const validationSql = buildStoredTriggerValidationSql(
          trigger.sql,
          'main',
          view,
          writableColumns
        );
        if (validationSql === undefined) {
          ambiguousTemporaryTriggerNames.push(trigger.identifier);
          continue;
        }
        const probe = db.exec(validationSql);
        if (explainIncludesTriggerProgram(probe[0]?.values ?? [], trigger.identifier)) {
          triggers.push({
            ...trigger,
            sql: qualifyMainTriggerTargetSql(trigger.sql, trigger.identifier)
          });
        }
      } catch {
        ambiguousTemporaryTriggerNames.push(trigger.identifier);
      }
    }
  }

  let selectSql;
  let columnListSql;
  try {
    selectSql = extractViewSelectSql(createSql);
    columnListSql = extractViewColumnListSql(createSql);
  } catch (error) {
    if (!allowUnparsed) throw error;
    selectSql = '';
  }
  return {
    identifier: view,
    sql: createSql,
    selectSql,
    columnListSql,
    triggers,
    ...(ambiguousTemporaryTriggerNames.length > 0
      ? { ambiguousTemporaryTriggerNames }
      : {})
  };
}

async function readViewDefinition(view, allowUnparsed = false) {
  const definition = await findViewDefinition(view, allowUnparsed);
  if (!definition) throw new Error(`View not found: ${view}`);
  return definition;
}

async function getViewDefinition(view) {
  return readViewDefinition(view, false);
}

function captureViewDependencySnapshot() {
  return captureSchemaDependencySnapshot({
    queryRows: async (sql, params) => (
      db.exec(sql, normalizeBindParams(params))[0]?.values ?? []
    ),
    compileStatements: async statements => statements.map(sql => {
      try {
        compileSingleStatement(sql);
        return undefined;
      } catch (error) {
        return getErrorMessage(error);
      }
    })
  });
}

/** Resolve one canonical installed-view snapshot for intent checks and column preservation. */
function resolveExistingViewForIntent(view, intent) {
  const result = db.exec(
    "SELECT sql FROM sqlite_schema WHERE type = 'view' AND name = ?",
    [view]
  );
  const row = result[0]?.values?.[0];
  assertViewDefinitionIntent(view, row !== undefined, intent);
  const storedSql = row?.[0];
  return {
    storedSql,
    columnListSql: typeof storedSql === 'string'
      ? extractViewColumnListSql(storedSql)
      : undefined
  };
}

function assertWritableMutation(operation) {
  if (readOnlyMode) {
    throw new Error(`${operation} is unavailable because the database is read-only`);
  }
}

async function validateViewDefinition(view, selectSql, intent = 'edit') {
  assertUsableSqlIdentifier(view, 'View name');
  if (!db) throw new Error('No database initialized');
  if (readOnlyMode) {
    throw new Error('View validation is unavailable because the database is read-only');
  }
  const body = normalizeViewSelectSql(selectSql);
  const { storedSql: existingSql, columnListSql } =
    resolveExistingViewForIntent(view, intent);
  const savepointName = createViewSavepointName('sp_validate_view');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    const dependenciesBefore = await captureViewDependencySnapshot();
    if (typeof existingSql === 'string') {
      runSingleStatement(`DROP VIEW ${escapeMainViewIdentifier(view)}`);
    }
    runSingleStatement(buildCreateViewSql(view, body, columnListSql));
    compileSingleStatement(`EXPLAIN SELECT * FROM ${escapeMainViewIdentifier(view)}`);
    assertNoNewBrokenSchemaDependencies(
      dependenciesBefore,
      await captureViewDependencySnapshot()
    );
    runSingleStatement(`ROLLBACK TO ${savepointName}`);
    runSingleStatement(`RELEASE ${savepointName}`);
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'validateViewDefinition');
    throw error;
  }
}

async function previewViewDefinition(
  view,
  selectSql,
  limit = 50,
  intent = 'edit',
  cancellationFlag
) {
  assertUsableSqlIdentifier(view, 'View name');
  if (!db) throw new Error('No database initialized');
  const body = normalizeViewSelectSql(selectSql);
  const boundedLimit = Math.max(1, Math.min(100, Math.trunc(limit) || 50));
  const { storedSql: existingSql, columnListSql } =
    resolveExistingViewForIntent(view, intent);

  if (readOnlyMode) {
    // Read-only demo databases cannot run disposable schema DDL. Match WASM's
    // target-named CTE fallback; writable previews below use the exact CREATE
    // VIEW context and therefore also catch schema-qualified self-references.
    const previewSource = escapeIdentifier(view);
    if (columnListSql) {
      return offerPreviewContainment(querySingleStatement(
        `WITH ${previewSource} ${columnListSql} AS (${body}\n) ` +
        `SELECT * FROM ${previewSource} LIMIT ${boundedLimit}`,
        cancellationFlag
      ));
    }
    return offerPreviewContainment(querySingleStatement(
      `WITH ${previewSource} AS (${body}\n) ` +
      `SELECT * FROM ${previewSource} LIMIT ${boundedLimit}`,
      cancellationFlag
    ));
  }

  const savepointName = createViewSavepointName('sp_preview_view');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    const dependenciesBefore = await captureViewDependencySnapshot();
    if (typeof existingSql === 'string') {
      runSingleStatement(`DROP VIEW ${escapeMainViewIdentifier(view)}`);
    }
    runSingleStatement(buildCreateViewSql(view, body, columnListSql));
    compileSingleStatement(`EXPLAIN SELECT * FROM ${escapeMainViewIdentifier(view)}`);
    assertNoNewBrokenSchemaDependencies(
      dependenciesBefore,
      await captureViewDependencySnapshot()
    );
    const result = querySingleStatement(
      `SELECT * FROM ${escapeMainViewIdentifier(view)} LIMIT ${boundedLimit}`,
      cancellationFlag
    );
    runSingleStatement(`ROLLBACK TO ${savepointName}`);
    runSingleStatement(`RELEASE ${savepointName}`);
    return offerPreviewContainment(result);
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'previewViewDefinition');
    throw error;
  }
}

/**
 * What a view preview keeps of a long TEXT (UTF-16 units) or BLOB (bytes)
 * when the native frame cannot carry its rows: views.js shows a TEXT's first
 * 100 characters and none of a BLOB's bytes.
 */
const PREVIEW_CELL_UNITS = 256;

/**
 * A view preview answers up to 100 rows of whole values, more than the
 * native reply frame can carry when they are long. On that engine the answer
 * carries the page offer (offerFrameContainment), which native-host.js
 * sendGuarded takes up only when the frame refuses it: each value past
 * PREVIEW_CELL_UNITS cut to that prefix, with an oversized entry naming its
 * size (a TEXT's as UTF-8, as the engine read it) that views.js marks, and
 * the rows then contained as a page is. The offer works on the rows already
 * fetched: by the time the frame refuses the answer, the preview's savepoint
 * is rolled back. The WebAssembly worker answers as before.
 */
function offerPreviewContainment(result) {
  if (frameCellWire === null) return result;
  const { headers, rows, exactIntegerTexts } = result;
  let transported;
  const containPreview = (valueWire) => {
    // decodeCellContainment's input: the values, then their packed metadata.
    transported ??= rows.map(row => {
      let tokens;
      const values = row.map((value, columnIndex) => {
        if (!(typeof value === 'string' || value instanceof Uint8Array) || value.length <= PREVIEW_CELL_UNITS) {
          return value;
        }
        tokens ??= Array(row.length).fill('');
        if (value instanceof Uint8Array) {
          tokens[columnIndex] = `b${value.byteLength}`;
          return value.slice(0, PREVIEW_CELL_UNITS);
        }
        tokens[columnIndex] = `t${utf8ByteLength(value)}`;
        // Never half a surrogate pair.
        const high = value.charCodeAt(PREVIEW_CELL_UNITS - 1);
        return value.slice(0, high >= 0xd800 && high <= 0xdbff ? PREVIEW_CELL_UNITS - 1 : PREVIEW_CELL_UNITS);
      });
      return [...values, tokens ? tokens.join('|') : null];
    });
    return {
      headers,
      ...decodeCellContainment(transported, headers.length, exactIntegerTexts, DEFAULT_MAX_PAGE_RESPONSE_BYTES, true, valueWire)
    };
  };
  return offerFrameContainment(result, containPreview, null);
}

async function createView(view, selectSql) {
  assertUsableSqlIdentifier(view, 'View name');
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('View creation');
  const body = normalizeViewSelectSql(selectSql);
  const savepointName = createViewSavepointName('sp_create_view');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    const dependenciesBefore = await captureViewDependencySnapshot();
    runSingleStatement(buildCreateViewSql(view, body));
    // A raw SELECT can bind to TEMP shadows differently from a stored main
    // view. Compile the installed object, which is the definition Save creates.
    compileSingleStatement(`EXPLAIN SELECT * FROM ${escapeMainViewIdentifier(view)}`);
    const definition = await getViewDefinition(view);
    assertNoNewBrokenSchemaDependencies(
      dependenciesBefore,
      await captureViewDependencySnapshot()
    );
    assertWriteAnswerFits(`Creating view ${view}`, definition);
    runSingleStatement(`RELEASE ${savepointName}`);
    return definition;
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'createView');
    throw error;
  }
}

async function editView(
  view,
  selectSql,
  preserveTriggers = true,
  expectedSql,
  expectedTriggers
) {
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('View editing');
  const body = normalizeViewSelectSql(selectSql);
  const savepointName = createViewSavepointName('sp_edit_view');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    const before = await getViewDefinition(view);
    assertViewTriggerSnapshotIsMutationSafe(before);
    assertViewDefinitionSnapshotCurrent(
      expectedSql,
      before.sql,
      expectedTriggers,
      before.triggers
    );
    const dependenciesBefore = await captureViewDependencySnapshot();
    runSingleStatement(`DROP VIEW ${escapeMainViewIdentifier(view)}`);
    runSingleStatement(buildCreateViewSql(view, body, before.columnListSql, before.columns));
    // Validate the installed main-schema object, not the raw body in TEMP's
    // name-resolution context.
    compileSingleStatement(`EXPLAIN SELECT * FROM ${escapeMainViewIdentifier(view)}`);
    if (preserveTriggers) {
      const columnResult = db.exec(`PRAGMA main.table_info(${escapeIdentifier(view)})`);
      const columns = (columnResult[0]?.values ?? []).map(row => {
        if (typeof row[1] !== 'string') {
          throw new Error(`SQLite returned invalid column metadata for view ${view}`);
        }
        return row[1];
      });
      assertViewTriggersCompatibleWithColumns(before.triggers, columns);
      for (const trigger of before.triggers) {
        runSingleStatement(buildCreateViewTriggerSql(trigger));
      }
    }
    const after = await getViewDefinition(view);
    assertNoNewBrokenSchemaDependencies(
      dependenciesBefore,
      await captureViewDependencySnapshot()
    );
    assertWriteAnswerFits(`Editing view ${view}`, { before, after });
    runSingleStatement(`RELEASE ${savepointName}`);
    return { before, after };
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'editView');
    throw error;
  }
}

async function dropView(view, expectedSql, expectedTriggers) {
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('View deletion');
  const savepointName = createViewSavepointName('sp_drop_view');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    const before = await readViewDefinition(view, true);
    assertViewTriggerSnapshotIsMutationSafe(before);
    assertViewDefinitionSnapshotCurrent(
      expectedSql,
      before.sql,
      expectedTriggers,
      before.triggers
    );
    const dependenciesBefore = await captureViewDependencySnapshot();
    runSingleStatement(`DROP VIEW ${escapeMainViewIdentifier(view)}`);
    assertNoNewBrokenSchemaDependencies(
      dependenciesBefore,
      await captureViewDependencySnapshot()
    );
    assertWriteAnswerFits(`Dropping view ${view}`, before);
    runSingleStatement(`RELEASE ${savepointName}`);
    return before;
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'dropView');
    throw error;
  }
}

async function applyViewHistoryState(view, expectedCurrent, replacement) {
  assertWritableMutation('View history replay');
  const savepointName = createViewSavepointName('sp_restore_view');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    const current = await findViewDefinition(view, true);
    if (current) assertViewTriggerSnapshotIsMutationSafe(current);
    assertViewDefinitionStateCurrent(expectedCurrent, current);
    const dependenciesBefore = await captureViewDependencySnapshot();
    if (current) {
      runSingleStatement(`DROP VIEW ${escapeMainViewIdentifier(view)}`);
    }
    if (replacement) {
      runSingleStatement(replacement.sql);
      compileSingleStatement(
        `EXPLAIN SELECT * FROM ${escapeMainViewIdentifier(replacement.identifier)}`
      );
      for (const trigger of replacement.triggers) {
        runSingleStatement(buildCreateViewTriggerSql(trigger));
      }
    }
    assertNoNewBrokenSchemaDependencies(
      dependenciesBefore,
      await captureViewDependencySnapshot()
    );
    runSingleStatement(`RELEASE ${savepointName}`);
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'restoreViewDefinition');
    throw error;
  }
}

function readChangesCount() {
  // sqlite3_changes(), what `SELECT changes()` reads, without compiling a
  // statement for each row a batch writes (and, on the native engine, without
  // the shim's column-name probe for each).
  const raw = db.getRowsModified();
  const changes = typeof raw === 'bigint' ? Number(raw) : raw;
  if (!Number.isSafeInteger(changes) || changes < 0) {
    throw new Error('SQLite returned an invalid changes() count');
  }
  return changes;
}

function guardedCellHistoryEntries(modification) {
  const entries = modification.affectedCells ?? (
    modification.targetRowId !== undefined && modification.targetColumn
      ? [{
          rowId: modification.targetRowId,
          newRowId: modification.newTargetRowId,
          columnName: modification.targetColumn,
          newValue: modification.newValue,
          operation: modification.operation,
          priorState: modification.priorState,
          postState: modification.postState
        }]
      : []
  );
  if (entries.length === 0) throw new LegacyCellHistoryError();
  return entries.map(entry => {
    assertStoredCellState(entry.priorState);
    assertStoredCellState(entry.postState);
    return entry;
  });
}

/** Replay one cell edit as an exact-state compare-and-swap transaction. */
async function replayCellHistory(table, modification, direction, page) {
  if (modification.undoPolicy === 'barrier') {
    throw new Error('Forward-only cell history barriers cannot be replayed');
  }
  const cells = guardedCellHistoryEntries(modification);
  const usesPrimaryKey = cells.some(cell => isPrimaryKeyRecordId(cell.rowId));
  if (usesPrimaryKey && !cells.every(cell => isPrimaryKeyRecordId(cell.rowId))) {
    throw new Error('Cannot mix rowid and primary-key row identities');
  }
  const identity = await resolveTableIdentity(table);
  if (usesPrimaryKey && identity.kind !== 'primaryKey') {
    throw new Error(`Primary-key identity cannot target rowid table ${table}`);
  }
  if (!usesPrimaryKey && identity.kind !== 'rowid') {
    throw new Error(`Rowid identity cannot target WITHOUT ROWID table ${table}`);
  }
  assertPrimaryKeyOrder(table, identity, 'undo or redo an edit in', true);
  const textEncoding = getCellTextEncoding();

  const grouped = new Map();
  for (const cell of cells) {
    const row = grouped.get(cell.rowId) ?? [];
    if (row.some(existing => sqliteIdentifiersEqual(existing.columnName, cell.columnName))) {
      throw new Error(`Cell history for ${table} contains the same column more than once`);
    }
    row.push(cell);
    grouped.set(cell.rowId, row);
  }
  const groups = [...grouped.entries()];
  // The order the edit wrote in, kept wherever SQLite can see the order of a
  // replay's writes (a UNIQUE index, a CHECK, a foreign key, a trigger:
  // setBasedUpdateAllowed). SQLite judges each write against the rows as they
  // stand, so giving a row back a value before the row that took it has
  // given it up collides where the edit did not. Undo walks the edit's writes
  // backwards and redo forwards, so every state a replay passes through is
  // one the edit passed through. An edit answers its cells in the order it
  // wrote them: a plain rowid batch a cell at a time, a rowid-alias batch a
  // row at a time where its rows first appear, a WITHOUT ROWID batch a run
  // of a row's adjacent cells at a time (a row where its rows first appear
  // when SQLite cannot see the order). Each run of a row's adjacent cells
  // replays as one write.
  const runs = [];
  for (const cell of cells) {
    const rowCells = grouped.get(cell.rowId);
    const last = runs[runs.length - 1];
    if (last?.[2] === rowCells) last[1].push(cell);
    else runs.push([cell.rowId, [cell], rowCells]);
  }
  const ordered = runs.length === groups.length
    ? [...groups]
    : runs.map(([rowId, runCells]) => [rowId, runCells]);
  if (direction === 'undo') ordered.reverse();

  const savepointName = createViewSavepointName('sp_replay_cell_history');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  const statements = createStatementCache();
  try {
    refuseReplayOnOtherRows(table, identity, page, [...new Set(cells.map(cell => cell.columnName))]);
    assertUpdateHasNoTargetTableTriggerWrites(
      table,
      cells.map(cell => cell.columnName),
      identity.kind === 'rowid'
    );
    for (const [originalRowId, rowCells] of groups) {
      const recordedNewRowIds = new Set(
        rowCells.map(cell => cell.newRowId ?? cell.rowId)
      );
      if (recordedNewRowIds.size !== 1) {
        throw new Error(`Cell history for ${table} has inconsistent post-update identities`);
      }
    }
    // Only a batch with a JSON merge replays here (engine-history.js writes
    // and replays every other batch set based or in order, in SQL): its rows
    // are read, planned and written one at a time, as before.
    {
      // A row written in more than one run (a WITHOUT ROWID batch's row named
      // on both sides of another row) is found, run by run, where the run
      // before it in this replay left it. Its first run starts where the
      // replay finds the row and its last ends where the history leaves it;
      // a run between them that writes a key member moves the row to an
      // identity no cell records, which the run reads back.
      const runsLeft = new Map();
      for (const [rowId] of ordered) runsLeft.set(rowId, (runsLeft.get(rowId) ?? 0) + 1);
      const at = new Map();
      for (const [originalRowId, rowCells] of ordered) {
        const left = runsLeft.get(originalRowId) - 1;
        runsLeft.set(originalRowId, left);
        const recordedNewRowId = rowCells[0].newRowId ?? originalRowId;
        const from = at.get(originalRowId)
          ?? (direction === 'undo' ? recordedNewRowId : originalRowId);
        const to = left === 0
          ? (direction === 'undo' ? originalRowId : recordedNewRowId)
          : (writtenPrimaryKeyCells(identity, rowCells).length > 0 ? undefined : from);
        at.set(originalRowId, replayCellHistoryRow(
          table, identity, originalRowId, rowCells, direction, textEncoding, statements, { from, to }
        ));
      }
    }
    statements.free();
    runSingleStatement(`RELEASE ${savepointName}`);
  } catch (error) {
    statements.free();
    safeRollbackSavepoint(savepointName, 'replayCellHistory');
    throw error;
  }
}

/** The cells of a primary-key row that write one of its key members. */
function writtenPrimaryKeyCells(identity, rowCells) {
  if (identity.kind !== 'primaryKey') return [];
  return rowCells.filter(cell => identity.columns.some(
    keyColumn => keyColumn.identifier === cell.columnName
  ));
}

/**
 * One row of a cell-history replay: read, compare, guarded write, verify.
 * `at` is where the row is and where the write leaves it, for a row the
 * replay writes in more than one run (replayCellHistory); without it, the
 * history's own identities. A `to` left undefined is a key the run writes
 * that no cell records: the row is read back by the key members it wrote,
 * as the batch edit reads it, and its identity minted from what it stores.
 * Answers the identity the row is at after the write.
 */
function replayCellHistoryRow(
  table, identity, originalRowId, rowCells, direction, textEncoding, statements, at
) {
  const recordedNewRowId = rowCells[0].newRowId ?? originalRowId;
  const currentRowId = at ? at.from : (direction === 'undo' ? recordedNewRowId : originalRowId);
  const targetRowId = at ? at.to : (direction === 'undo' ? originalRowId : recordedNewRowId);
  const currentPredicate = buildRecordIdentityPredicate(currentRowId, identity);
  const projections = rowCells.map(cell => buildStoredCellStateProjection(cell.columnName));
  const current = statements.rows(
    `SELECT ${projections.join(', ')} FROM ${escapeMainIdentifier(table)} ` +
    `WHERE ${currentPredicate.sql} LIMIT 2`,
    normalizeBindParams(currentPredicate.params),
    { useBigInt: true }
  );
  if (current.length !== 1) {
    throw new CellHistoryConflictError(table, rowCells.map(cell => cell.columnName));
  }

  const currentStates = rowCells.map((cell, index) => parseStoredCellState(
    current[0][index * 2],
    current[0][index * 2 + 1],
    `${table}.${cell.columnName}`,
    { textEncoding }
  ));
  const targetStates = rowCells.map((cell, index) => {
    const expected = direction === 'undo' ? cell.postState : cell.priorState;
    const recordedTarget = direction === 'undo' ? cell.priorState : cell.postState;
    const currentState = currentStates[index];
    if (cell.operation !== 'json_patch') {
      if (!storedCellStatesEqual(currentState, expected)) {
        throw new CellHistoryConflictError(table, [cell.columnName]);
      }
      return recordedTarget;
    }
    if (
      currentState.storageClass !== expected.storageClass
      || cell.newValue === undefined
    ) {
      throw new CellHistoryConflictError(table, [cell.columnName]);
    }
    const plan = planJsonPatchHistoryReplay(
      currentState.value,
      cell.newValue,
      cell.priorState.value,
      cell.postState.value,
      direction
    );
    if (plan.kind === 'conflict') {
      throw new CellHistoryConflictError(table, [cell.columnName]);
    }
    return Object.is(plan.value, recordedTarget.value)
      ? recordedTarget
      : parseStoredCellState(
          'text',
          plan.value,
          `${table}.${cell.columnName} JSON replay`
        );
  });

  const writes = targetStates.map(state => buildStoredCellWrite(state, bindPlaceholder));
  const guards = currentStates.map((state, index) => buildStoredCellPredicate(
    rowCells[index].columnName,
    state,
    bindPlaceholder
  ));
  keyOrderBeforeWrite();
  statements.run(
    `UPDATE OR ABORT ${escapeMainIdentifier(table)} SET ` +
    `${rowCells.map((cell, index) => (
      `${escapeIdentifier(cell.columnName)} = ${writes[index].sql}`
    )).join(', ')} WHERE ${currentPredicate.sql} AND ` +
    guards.map(guard => `(${guard.sql})`).join(' AND '),
    normalizeBindParams([
      ...writes.flatMap(write => write.params),
      ...currentPredicate.params,
      ...guards.flatMap(guard => guard.params)
    ])
  );
  if (readChangesCount() !== 1) {
    throw new CellHistoryConflictError(table, rowCells.map(cell => cell.columnName));
  }

  const keyCells = targetRowId === undefined ? writtenPrimaryKeyCells(identity, rowCells) : [];
  const keyWidth = keyCells.length > 0 ? identity.columns.length * 2 : 0;
  const targetPredicate = keyCells.length > 0
    ? buildRecordIdentityPredicate(
        replacePrimaryKeyRecordIdValues(currentRowId, identity, keyCells.map(cell => ({
          column: cell.columnName,
          value: targetStates[rowCells.indexOf(cell)].value
        }))),
        identity,
        keyCells.map(cell => cell.columnName)
      )
    : buildRecordIdentityPredicate(targetRowId ?? currentRowId, identity);
  const actual = statements.rows(
    `SELECT ${keyWidth > 0 ? `${buildByteFaithfulPrimaryKeyProjection(identity)}, ` : ''}` +
    `${projections.join(', ')} FROM ${escapeMainIdentifier(table)} ` +
    `WHERE ${targetPredicate.sql} LIMIT 2`,
    normalizeBindParams(targetPredicate.params),
    { useBigInt: true }
  );
  if (actual.length !== 1) {
    throw new CellHistoryConflictError(table, rowCells.map(cell => cell.columnName));
  }
  const exactTarget = targetStates.every((state, index) => storedCellStatesEqual(
    state,
    parseStoredCellState(
      actual[0][keyWidth + index * 2],
      actual[0][keyWidth + index * 2 + 1],
      `${table}.${rowCells[index].columnName}`,
      { textEncoding }
    )
  ));
  if (!exactTarget) {
    throw new CellHistoryConflictError(table, rowCells.map(cell => cell.columnName));
  }
  if (keyCells.length === 0) return targetRowId ?? currentRowId;
  return encodeByteFaithfulPrimaryKeyRecordId(
    identity,
    actual[0].slice(0, keyWidth),
    textEncoding,
    `Cannot resolve replayed identity in ${table}`
  );
}

/**
 * Whether one set-based UPDATE may write these columns (engine-history.js
 * uses it to choose between its set-based and its ordered write). One UPDATE
 * applies its rows in an order SQLite picks, where the ordered write applies
 * them in the edit's (backwards for an undo). That is only invisible when
 * nothing the UPDATE runs can see another row or count its own runs: no
 * trigger or foreign-key action (Program), no foreign-key check (Fk*), no
 * UNIQUE index (NoConflict) and no CHECK (a Halt with a constraint code) on
 * the columns written. SQLite's own compiled UPDATE is asked, as the trigger
 * probes ask it. NOT NULL (HaltIfNull) judges each row on its own and is
 * allowed.
 */
/**
 * assertUpdateHasNoTargetTableTriggerWrites and setBasedUpdateAllowed over ONE
 * compiled probe (they compile the same EXPLAIN UPDATE): refuses an UPDATE
 * trigger that writes the table, and answers whether a set-based write may
 * write these columns. Engine history asks both before every write.
 */
function checkUpdateProgram(table, columns, hasIntrinsicRowId = true) {
  const rootPage = parseMainTableRootPage(
    db.exec(MAIN_TABLE_ROOT_PAGE_SQL, normalizeBindParams([table]), { useBigInt: true })[0]?.values ?? [],
    table
  );
  const program = db.exec(
    buildUpdateTriggerProbeSql(table, columns, hasIntrinsicRowId),
    normalizeBindParams(hasIntrinsicRowId ? [0] : []),
    { useBigInt: true }
  )[0]?.values ?? [];
  assertNoApplicableUpdateTriggerTargetWrites(table, rootPage, program, hasIntrinsicRowId ? 'rowid' : 'primary-key');
  return program.every(row => (
    row[1] !== 'Program'
    && row[1] !== 'NoConflict'
    && !(typeof row[1] === 'string' && row[1].startsWith('Fk'))
    && !(row[1] === 'Halt' && Number(row[2]) !== 0)
  ));
}

function setBasedUpdateAllowed(table, columns, hasIntrinsicRowId = true) {
  if (columns.length === 0) return false;
  const program = db.exec(
    buildUpdateTriggerProbeSql(table, columns, hasIntrinsicRowId),
    normalizeBindParams(hasIntrinsicRowId ? [0] : []),
    { useBigInt: true }
  )[0]?.values ?? [];
  return program.every(row => (
    row[1] !== 'Program'
    && row[1] !== 'NoConflict'
    && !(typeof row[1] === 'string' && row[1].startsWith('Fk'))
    && !(row[1] === 'Halt' && Number(row[2]) !== 0)
  ));
}

async function undoModification(modification) {
  const { modificationType, targetTable, viewDefBefore, viewDefAfter } = modification;
  if (!targetTable) return;
  switch (modificationType) {
    // Cell and row history is the engine's (engine-history.js): it is undone
    // by its id (undoHistoryEntry). An entry that carries the states itself
    // is the old wire form, which nothing sends and nothing replays.
    case 'cell_update':
      throw new LegacyCellHistoryError();
    case 'row_insert':
    case 'row_delete':
      throw new LegacyRowHistoryError();
    case 'view_create':
      if (viewDefAfter) {
        await applyViewHistoryState(targetTable, viewDefAfter, null);
      } else {
        throw new Error('Cannot undo view_create: missing view definition');
      }
      return;
    case 'view_edit':
      if (viewDefBefore && viewDefAfter) {
        await applyViewHistoryState(targetTable, viewDefAfter, viewDefBefore);
      } else {
        throw new Error('Cannot undo view_edit: missing view definition');
      }
      return;
    case 'view_drop':
      if (viewDefBefore) {
        await applyViewHistoryState(targetTable, null, viewDefBefore);
      } else {
        throw new Error('Cannot undo view_drop: missing view definition');
      }
      return;
    default:
      // Reached only if a caller records a modification type this replay engine
      // never claimed. The desktop host's BARRIER_METHODS set keeps the DDL
      // operations (column_drop included) out of the replay stack entirely, so
      // this is a contract breach, not a user-facing limit — hence "cannot",
      // and no "Demo" branding: the desktop ships this same worker.
      throw new Error(
        `${String(modificationType)} cannot be undone: this operation is recorded as a ` +
        'history barrier, not a replayable change'
      );
  }
}

async function redoModification(modification) {
  const { modificationType, targetTable, viewDefBefore, viewDefAfter } = modification;
  if (!targetTable) return;
  switch (modificationType) {
    // See undoModification: redone by id (redoHistoryEntry).
    case 'cell_update':
      throw new LegacyCellHistoryError();
    case 'row_insert':
    case 'row_delete':
      throw new LegacyRowHistoryError();
    case 'view_create':
      if (viewDefAfter) {
        await applyViewHistoryState(targetTable, null, viewDefAfter);
      } else {
        throw new Error('Cannot redo view_create: missing view definition');
      }
      return;
    case 'view_edit':
      if (viewDefBefore && viewDefAfter) {
        await applyViewHistoryState(targetTable, viewDefBefore, viewDefAfter);
      } else {
        throw new Error('Cannot redo view_edit: missing view definition');
      }
      return;
    case 'view_drop':
      if (viewDefBefore) {
        await applyViewHistoryState(targetTable, viewDefBefore, null);
      } else {
        throw new Error('Cannot redo view_drop: missing view definition');
      }
      return;
    default:
      // Mirror of undoModification's default — see the note there.
      throw new Error(
        `${String(modificationType)} cannot be redone: this operation is recorded as a ` +
        'history barrier, not a replayable change'
      );
  }
}

function assertNoDuplicateBatchTargets(table, updates) {
  const columnsByIdentity = new Map();
  for (const update of updates) {
    assertUsableSqlIdentifier(update.column, 'Column name');
    let identityKey;
    if (isPrimaryKeyRecordId(update.rowId)) {
      // Decoding proves the opaque identity is canonical before it is used as
      // a map key or any update preflight can touch SQLite.
      decodePrimaryKeyRecordId(update.rowId);
      identityKey = `primary-key:${update.rowId}`;
    } else {
      identityKey = `rowid:${String(validateRowId(update.rowId))}`;
    }
    const columns = columnsByIdentity.get(identityKey) ?? [];
    if (columns.some(column => sqliteIdentifiersEqual(column, update.column))) {
      throw new Error(
        `Batch update for ${table} contains a duplicate row identity/column target: ` +
        `${String(update.rowId)} / ${update.column}`
      );
    }
    columns.push(update.column);
    columnsByIdentity.set(identityKey, columns);
  }
}

/**
 * Refuse a batch whose prior values would not fit the undo memory left for its
 * history entry, before any prior value is read (metadata-only aggregates over
 * exactly the edited cells, src/core/batch-update.ts). The desktop host passes
 * what maxUndoMemory leaves after everything else the entry holds; without a
 * budget nothing is checked here.
 */
/**
 * What a batch's history entry holds for the row identities the edit CHANGES,
 * beyond the current identity the host reserves as every cell's newRowId
 * (desktop-host.js cellBatchUndoBudget): a primary-key edit's new record id
 * (URI-encoded JSON of the new key, up to 18 estimator bytes a character), or
 * a rowid alias moved to another rowid. Every cell of such a row keeps its own
 * copy. Only the worker can count it: it knows which columns are the key.
 */
function changedIdentityUndoBytes(updates, identity, rowIdAliasColumn) {
  // Only an edit of a key column (or of the rowid alias) changes an identity;
  // a batch that edits none of them adds nothing, whatever its size.
  const columns = new Set(updates.map(update => update.column));
  const changesIdentity = [...columns].some(column => (identity.kind === 'primaryKey'
    ? identity.columns.some(keyColumn => keyColumn.identifier === column)
    : rowIdAliasColumn !== undefined && sqliteIdentifiersEqual(column, rowIdAliasColumn)));
  if (!changesIdentity) return 0;
  const byRow = new Map();
  for (const update of updates) {
    const rowUpdates = byRow.get(update.rowId) ?? [];
    rowUpdates.push(update);
    byRow.set(update.rowId, rowUpdates);
  }
  let bytes = 0;
  for (const [rowId, rowUpdates] of byRow) {
    let newRowIdBytes;
    if (identity.kind === 'primaryKey') {
      const replacements = rowUpdates
        .filter(update => identity.columns.some(column => column.identifier === update.column))
        .map(update => ({ column: update.column, value: update.value }));
      if (replacements.length === 0) continue;
      try {
        newRowIdBytes = estimateUndoMemoryBytes(replacePrimaryKeyRecordIdValues(rowId, identity, replacements));
      } catch {
        // A key the edit itself will refuse; bound it instead: URI-encoded
        // JSON spends at most 9 characters (18 bytes) per estimated byte pair.
        newRowIdBytes = estimateUndoMemoryBytes(rowId) + 64
          + 9 * estimateUndoMemoryBytes(replacements.map(replacement => replacement.value));
      }
    } else {
      const moved = rowIdAliasColumn === undefined
        ? undefined
        : rowUpdates.find(update => sqliteIdentifiersEqual(update.column, rowIdAliasColumn));
      if (moved === undefined) continue;
      try {
        newRowIdBytes = estimateUndoMemoryBytes(validateRowId(moved.value));
      } catch {
        newRowIdBytes = 40;   // the longest rowid, as a 20-character decimal string
      }
    }
    bytes += rowUpdates.length * Math.max(0, newRowIdBytes - estimateUndoMemoryBytes(rowId));
  }
  return bytes;
}

function assertBatchPriorsFitUndoBudget(table, updates, identity, maxUndoSnapshotBytes, rowIdAliasColumn) {
  const budget = resolveUndoBudget(maxUndoSnapshotBytes, 'Batch update');
  if (budget === null) return;
  const preflight = buildBatchHistorySizePreflight(table, updates, identity);
  const resultRows = preflight.queries.map(query => db.exec(
    query.sql,
    normalizeBindParams(query.params),
    { useBigInt: true }
  )[0]?.values?.[0]);
  if (budget.limit === null) {
    assertBatchHistoryFitsUndoBudget({
      table,
      preflight,
      resultRows,
      maxPriorValueBytes: budget.availableBytes
    });
    return;
  }
  const projected = projectBatchHistoryBytes({ table, preflight, resultRows })
    + changedIdentityUndoBytes(updates, identity, rowIdAliasColumn);
  if (overUndoBudget(budget, projected)) {
    throw undoMemoryRefusal(budget.limit,
      `Editing ${updates.length === 1 ? 'a cell' : `${updates.length} cells`} in ${table}`,
      projected, 'Edit fewer cells at a time', 'Nothing was changed.');
  }
}

/**
 * Batch update cells.
 *
 * @param {string} table - Table name
 * @param {Array<Object>} updates - Array of {rowId, column, value}
 * @param {unknown} _label - unread; the host keeps the label
 * @param {number} [maxEditValueBytes]
 * @param {symbol} [historyReplayToken]
 * @param {symbol} [answerToken]
 * @param {number | {limitBytes: number, reservedBytes: number}} [maxUndoSnapshotBytes] -
 *   the entry's undo memory limit, checked against its prior values (resolveUndoBudget)
 */
async function updateCellBatch(
  table,
  updates,
  _label,
  maxEditValueBytes,
  historyReplayToken,
  answerToken,
  maxUndoSnapshotBytes
) {
  // The page's request (src/core/history-codec.ts encodeCellEdits): written set
  // based with its history kept in the engine (engine-history.js).
  if (updates !== null && typeof updates === 'object' && !Array.isArray(updates)) {
    return updateCellBatchWithEngineHistory(table, updates, maxEditValueBytes, maxUndoSnapshotBytes);
  }
  // The row-at-a-time path below is this worker's own (updateCell, and the
  // JSON merge edits engine history keeps from JavaScript): its answer carries
  // prior and post states, which never cross to the page again. Symbols cannot
  // arrive in an RPC payload.
  if (answerToken !== ANSWER_STAYS_IN_WORKER && answerToken !== HISTORY_STATES_STAY_IN_WORKER) {
    throw new Error('updateCellBatch takes the request history-codec.ts encodeCellEdits makes');
  }
  updates.forEach(update => assertMutableRecordId(update.rowId));
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('Batch cell updates');
  // The native lane is JSON: an argument the host left out ahead of a later one
  // crosses as null. Null is no limit anyone set, so it reads as absent, as it
  // does over the WebAssembly worker's structured clone.
  if (maxEditValueBytes === null) maxEditValueBytes = undefined;

  if (updates.length === 0) return [];
  assertNoDuplicateBatchTargets(table, updates);
  const isHistoryReplay = historyReplayToken === HISTORY_REPLAY_EDIT_TOKEN;
  const assertBatchAnswerFits = answerToken === ANSWER_STAYS_IN_WORKER || answerToken === HISTORY_STATES_STAY_IN_WORKER
    ? () => {}
    : (results) => assertWriteAnswerFits(
        `Editing ${updates.length === 1 ? 'a cell' : `${updates.length} cells`} in ${table}`,
        results,
        results.reduce((total, result) => total
          + (result.newRowId === undefined ? copiedIdentityBytes('newRowId', result.rowId) : 0), 0)
      );
  if (!isHistoryReplay) {
    const fold = negativeZeroFold(table);
    // A JSON merge's value is its patch, not what the cell will hold.
    updates = updates.map(update => {
      const value = bindableIntegerValue(update.value);
      return { ...update, value: (update.operation ?? 'set') === 'set' ? fold(update.column, value) : value };
    });
  }
  const editLimitBytes = isHistoryReplay
    ? 0
    : assertCellValuesWithinEditLimit(
        updates.map(update => update.value),
        maxEditValueBytes
      );
  const textEncoding = getCellTextEncoding();

  if (updates.some(update => isPrimaryKeyRecordId(update.rowId))) {
    if (!updates.every(update => isPrimaryKeyRecordId(update.rowId))) {
      throw new Error('Cannot mix rowid and primary-key row identities');
    }
    const identity = await resolveTableIdentity(table);
    if (identity.kind !== 'primaryKey') {
      throw new Error(`Primary-key identity cannot target rowid table ${table}`);
    }
    assertPrimaryKeyOrder(table, identity, 'update', true);

    const savepointName = createViewSavepointName('sp_update_pk_batch');
    runSingleStatement(`SAVEPOINT ${savepointName}`);
    const statements = createStatementCache();
    try {
      assertUpdateHasNoTargetTableTriggerWrites(
        table,
        updates.map(update => update.column),
        false
      );
      // Whether any update writes a key column. When none does, no row's
      // identity moves (no trigger writes this table: asserted above), so a
      // row named by the batch is still where the batch found it and the
      // sizes of its priors can be read for all rows at once. A batch that
      // writes a key keeps the cell-by-cell check, which refuses a row that
      // is missing before any write, even one an earlier write would move
      // into its place.
      const writesKey = updates.some(update => identity.columns.some(
        keyColumn => sqliteIdentifiersEqual(keyColumn.identifier, update.column)
      ));
      if (!isHistoryReplay && maxEditValueBytes !== undefined && !writesKey) {
        for (const query of buildBatchPriorLimitQueries(table, updates, editLimitBytes, identity)) {
          assertBatchPriorLimitResult(
            table,
            query,
            statements.rows(query.sql, normalizeBindParams(query.params), { useBigInt: true }),
            editLimitBytes
          );
        }
      } else if (!isHistoryReplay && maxEditValueBytes !== undefined) {
        // getCellMetadata's query, with the identity resolved once for the
        // batch instead of once per cell, through one compiled statement.
        for (const update of updates) {
          const target = { table, rowId: update.rowId, column: update.column };
          validateCellReadTarget(target);
          const predicate = buildRecordIdentityPredicate(update.rowId, identity);
          const query = buildMainCellMetadataQuery({
            table,
            column: update.column,
            predicateSql: predicate.sql,
            predicateParams: predicate.params
          });
          const metadata = decodeCellMetadata(
            statements.rows(query.sql, normalizeBindParams(query.params), { useBigInt: true }),
            textEncoding,
            target
          );
          if (
            (metadata.storageClass === 'text' || metadata.storageClass === 'blob')
            && metadata.byteLength > editLimitBytes
          ) {
            throw new OversizedCellReplacementRequiredError(
              table,
              update.column,
              metadata.storageClass,
              metadata.byteLength,
              editLimitBytes
            );
          }
        }
      }
      if (!isHistoryReplay) assertBatchPriorsFitUndoBudget(table, updates, identity, maxUndoSnapshotBytes);
      const updatesByRow = new Map();
      const runs = [];
      for (const update of updates) {
        const rowUpdates = updatesByRow.get(update.rowId) ?? [];
        rowUpdates.push(update);
        updatesByRow.set(update.rowId, rowUpdates);
        const run = runs[runs.length - 1];
        if (run?.[0] === update.rowId) run[1].push(update);
        else runs.push([update.rowId, [update]]);
      }
      // The writes in the order the batch names them, as the rowid path
      // writes a cell at a time: a run of adjacent cells of one row is one
      // write. A row named on both sides of another row is one write only
      // where SQLite cannot see the order of the writes (no UNIQUE index,
      // key, CHECK, foreign key or trigger on the written columns:
      // setBasedUpdateAllowed); elsewhere a write of all its cells where the
      // row first appears could take a value the other row gives up only
      // later, and was refused where the rowid path accepted the batch.
      const writes = runs.length === updatesByRow.size
        || setBasedUpdateAllowed(table, [...new Set(updates.map(update => update.column))], false)
        ? [...updatesByRow]
        : runs;
      // Where each row is now: a run that writes a key member moves it, and
      // the row's next run finds it there.
      const identities = new Map();

      const results = [];
      const keyProjection = buildByteFaithfulPrimaryKeyProjection(identity);
      const keyWidth = identity.columns.length * 2;
      for (const [rowId, rowUpdates] of writes) {
        const currentRowId = identities.get(rowId) ?? rowId;
        const oldPredicate = buildRecordIdentityPredicate(currentRowId, identity);
        const columns = [...new Set(rowUpdates.map(update => update.column))];
        if (columns.length !== rowUpdates.length) {
          throw new Error(`Batch update for ${table} contains the same column more than once`);
        }
        const current = { values: statements.rows(
          `SELECT ${columns.map(buildStoredCellStateProjection).join(', ')} ` +
          `FROM ${escapeMainIdentifier(table)} WHERE ${oldPredicate.sql} LIMIT 2`,
          normalizeBindParams(oldPredicate.params),
          { useBigInt: true }
        ) };
        if (current.values.length !== 1) {
          throw new Error(`Cannot update ${table}: row identity no longer exists`);
        }

        const preparedUpdates = rowUpdates.map((update, index) => {
          const priorState = parseStoredCellState(
            current.values[0][index * 2],
            current.values[0][index * 2 + 1],
            `${table}.${update.column}`,
            { textEncoding }
          );
          const priorValue = priorState.value;
          const prepared = prepareCellUpdateForStorage(
            update.value,
            priorValue,
            update.operation ?? 'set'
          );
          const storedValue = prepared.operation === 'json_patch'
            ? applyJsonPatchValue(priorValue, prepared.value)
            : prepared.value;
          if (!isHistoryReplay && prepared.operation === 'json_patch') {
            // The resulting JSON can exceed the limit even when the patch does not.
            assertCellValueWithinEditLimit(storedValue, editLimitBytes);
          }
          return { update, priorValue, priorState, prepared, storedValue };
        });
        const setClause = preparedUpdates.map(({ update, storedValue }) => (
          `${escapeIdentifier(update.column)} = ${bindPlaceholder(storedValue)}`
        )).join(', ');
        keyOrderBeforeWrite();
        statements.run(
          `UPDATE OR ABORT ${escapeMainIdentifier(table)} SET ${setClause} WHERE ${oldPredicate.sql}`,
          normalizeBindParams([
            ...preparedUpdates.map(update => update.storedValue),
            ...oldPredicate.params
          ])
        );
        if (readChangesCount() !== 1) {
          throw new Error(`Cannot update ${table}: row identity no longer exists`);
        }

        const primaryKeyReplacements = [];
        for (const preparedUpdate of preparedUpdates) {
          const keyIndex = identity.columns.findIndex(
            keyColumn => keyColumn.identifier === preparedUpdate.update.column
          );
          if (keyIndex >= 0) {
            primaryKeyReplacements.push({
              column: preparedUpdate.update.column,
              value: preparedUpdate.storedValue
            });
          }
        }
        // With no key member written the row is named by the predicate it
        // was found by, already decoded.
        const candidatePredicate = primaryKeyReplacements.length === 0
          ? oldPredicate
          : buildRecordIdentityPredicate(
              replacePrimaryKeyRecordIdValues(currentRowId, identity, primaryKeyReplacements),
              identity,
              primaryKeyReplacements.map(replacement => replacement.column)
            );
        // One read mints the row's identity from what it stores and takes its
        // post states: the row the candidate names is the row that identity
        // names, since the key is unique under the collations both compare
        // with. It was two reads, the second by the minted identity.
        const post = statements.rows(
          `SELECT ${keyProjection}, ${columns.map(buildStoredCellStateProjection).join(', ')} ` +
          `FROM ${escapeMainIdentifier(table)} WHERE ${candidatePredicate.sql} LIMIT 2`,
          normalizeBindParams(candidatePredicate.params),
          { useBigInt: true }
        );
        if (post.length === 0) throw unresolvableTriggeredPrimaryKeyUpdateError(table);
        if (post.length !== 1) {
          throw new Error(`Primary-key identity for ${table} matched more than one row`);
        }
        const newRowId = encodeByteFaithfulPrimaryKeyRecordId(
          identity,
          post[0].slice(0, keyWidth),
          textEncoding,
          `Cannot resolve updated identity in ${table}`
        );
        identities.set(rowId, newRowId);
        for (const [index, preparedUpdate] of preparedUpdates.entries()) {
          results.push({
            rowId,
            newRowId,
            columnName: preparedUpdate.update.column,
            newValue: preparedUpdate.prepared.value,
            priorState: preparedUpdate.priorState,
            postState: parseStoredCellState(
              post[0][keyWidth + index * 2],
              post[0][keyWidth + index * 2 + 1],
              `${table}.${preparedUpdate.update.column}`,
              { textEncoding }
            ),
            operation: preparedUpdate.prepared.operation
          });
        }
      }
      // Every cell of a row answers the identity the row ended at, as a
      // replay finds it (replayCellHistory).
      for (const result of results) result.newRowId = identities.get(result.rowId);

      assertBatchAnswerFits(results);
      statements.free();
      runSingleStatement(`RELEASE ${savepointName}`);
      return results;
    } catch (error) {
      statements.free();
      safeRollbackSavepoint(savepointName, 'updatePrimaryKeyCellBatch');
      throw error;
    }
  }

  const rowIdIdentity = await resolveTableIdentity(table);
  if (rowIdIdentity.kind !== 'rowid') {
    throw new Error(`Rowid identity cannot target WITHOUT ROWID table ${table}`);
  }

  const savepointName = createViewSavepointName('sp_update_cell_batch');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  const statements = createStatementCache();
  try {
    if (!isHistoryReplay && maxEditValueBytes !== undefined) {
      // One metadata-only query per column and identity chunk refuses a prior
      // TEXT or BLOB over the edit limit before any prior value is read. It
      // used to be getCellMetadata per cell: five statements a cell.
      for (const query of buildBatchPriorLimitQueries(table, updates, editLimitBytes)) {
        assertBatchPriorLimitResult(
          table,
          query,
          statements.rows(query.sql, normalizeBindParams(query.params), { useBigInt: true }),
          editLimitBytes
        );
      }
    }
    const rowIdAliasColumn = readRowIdAliasColumn(table);
    if (!isHistoryReplay) {
      assertBatchPriorsFitUndoBudget(table, updates, rowIdIdentity, maxUndoSnapshotBytes, rowIdAliasColumn);
    }
    assertUpdateHasNoTargetTableTriggerWrites(
      table,
      updates.map(update => update.column)
    );
    if (
      rowIdAliasColumn !== undefined
      && updates.some(update => sqliteIdentifiersEqual(update.column, rowIdAliasColumn))
    ) {
      const results = updateRowIdAliasCellBatchWithinSavepoint(
        table,
        rowIdAliasColumn,
        updates,
        editLimitBytes,
        isHistoryReplay
      );
      assertBatchAnswerFits(results);
      statements.free();
      runSingleStatement(`RELEASE ${savepointName}`);
      return results;
    }
    const rowIds = [...new Set(updates.map(update => validateRowId(update.rowId)))];
    const columns = [...new Set(updates.map(update => update.column))];
    const escapedTable = escapeMainIdentifier(table);
    const currentValues = new Map();
    const predicates = buildRecordIdentityPredicateChunks(rowIds, { kind: 'rowid' });
    const readChunk = (predicate) => statements.rows(
      `SELECT CAST(rowid AS TEXT), ${columns.map(buildStoredCellStateProjection).join(', ')} ` +
      `FROM ${escapedTable} WHERE ${predicate.sql}`,
      normalizeBindParams(predicate.params),
      { useBigInt: true }
    );
    for (const predicate of predicates) {
      for (const row of readChunk(predicate)) {
        const values = new Map();
        columns.forEach((column, index) => values.set(column, parseStoredCellState(
          row[index * 2 + 1],
          row[index * 2 + 2],
          `${table}.${column}`,
          { textEncoding }
        )));
        currentValues.set(String(validateRowId(row[0])), values);
      }
    }
    const results = [];
    const processedUpdates = updates.map(update => {
      const rowId = validateRowId(update.rowId);
      const row = currentValues.get(String(rowId));
      if (!row) {
        throw new Error(`Cannot update ${table}.${update.column}: row ${update.rowId} no longer exists`);
      }
      const priorState = row.get(update.column);
      if (!priorState) {
        throw new Error(`Cannot update ${table}.${update.column}: cell state is unavailable`);
      }
      const priorValue = priorState.value;
      const prepared = prepareCellUpdateForStorage(
        update.value,
        priorValue,
        update.operation ?? 'set'
      );
      if (!isHistoryReplay && prepared.operation === 'json_patch') {
        const storedValue = applyJsonPatchValue(priorValue, prepared.value);
        assertCellValueWithinEditLimit(storedValue, editLimitBytes);
      }
      results.push({
        rowId,
        columnName: update.column,
        newValue: prepared.value,
        priorState,
        operation: prepared.operation
      });
      return { ...update, rowId, value: prepared.value, operation: prepared.operation };
    });
    for (const update of processedUpdates) {
      const escapedColumn = escapeIdentifier(update.column);
      const isJsonPatch = update.operation === 'json_patch';
      const sql = isJsonPatch
        ? `UPDATE OR ABORT ${escapedTable} SET ${escapedColumn} = json_patch(COALESCE(${escapedColumn}, '{}'), ?) WHERE rowid = ?`
        : `UPDATE OR ABORT ${escapedTable} SET ${escapedColumn} = ${bindPlaceholder(update.value)} WHERE rowid = ?`;
      // In the request's order, each through the statement its SQL text
      // already compiled.
      statements.run(sql, normalizeBindParams([update.value, update.rowId]));
    }
    // A row the writes moved or removed has no post state below, which is
    // refused there with the same error a separate read of the surviving
    // rowids used to raise first.
    const postValues = new Map();
    for (const predicate of predicates) {
      for (const row of readChunk(predicate)) {
        const values = new Map();
        columns.forEach((column, index) => values.set(column, parseStoredCellState(
          row[index * 2 + 1],
          row[index * 2 + 2],
          `${table}.${column}`,
          { textEncoding }
        )));
        postValues.set(String(validateRowId(row[0])), values);
      }
    }
    const completedResults = results.map(result => {
      const postState = postValues.get(String(result.rowId))?.get(result.columnName);
      if (!postState) throw unresolvableTriggeredRowIdUpdateError(table);
      return { ...result, postState };
    });
    assertBatchAnswerFits(completedResults);
    statements.free();
    runSingleStatement(`RELEASE ${savepointName}`);
    return completedResults;
  } catch (e) {
    statements.free();
    safeRollbackSavepoint(savepointName, 'updateCellBatch');
    throw e;
  }
}

// ============================================================================
// Engine-side history (engine-history.js)
// ============================================================================

/**
 * The TEMP objects engine-history.js makes, by name: its catalog, its 2^e
 * table, its identity follower, every entry's table (with its index) and the
 * shared work and store tables of the small entries' shapes. Only names it
 * mints match. And every index on those tables, by the table: a row
 * entry's UNIQUE identity is SQLite's own sqlite_autoindex___sqlx_h<id>_1,
 * which no name of ours matches (a TEMP index is always on a TEMP table).
 */
const HISTORY_TEMP_OBJECTS_SQL =
  "name IN ('__sqlx_history', '__sqlx_pow2', '__sqlx_at', '__sqlx_console_mark') OR name GLOB '__sqlx_h[0-9]*'" +
  " OR name GLOB '__sqlx_[ws]_[cr][0-9]*'" +
  " OR (type = 'index' AND (tbl_name IN ('__sqlx_history', '__sqlx_pow2', '__sqlx_at', '__sqlx_console_mark') OR tbl_name GLOB '__sqlx_h[0-9]*'" +
  " OR tbl_name GLOB '__sqlx_[ws]_[cr][0-9]*'))";

/**
 * The ordered write's trigger names the table unqualified (a trigger body must),
 * and an unqualified name finds a TEMP object first.
 */
function assertNoTempShadow(table) {
  const statements = createStatementCache();
  try {
    const rows = statements.rows('SELECT count(*) FROM temp.sqlite_schema WHERE name = ? COLLATE NOCASE', [table]);
    if (Number(rows[0]?.[0] ?? 0) !== 0) {
      throw new Error(
        'Cannot write ' + table + ' in order: a TEMP object of the same name would take its place in ' +
        "SQLite's trigger program. Drop the TEMP object first."
      );
    }
  } finally {
    statements.free();
  }
}

// ============================================================================
// Schema facts kept for the history operations
// ============================================================================

/**
 * What an edit, a row delete, an insert or a replay reads about its table
 * before it writes: its identity, its rowid alias, its declared types, its
 * insertable columns, the text encoding, and whether SQLite's compiled UPDATE,
 * INSERT or DELETE for it runs a program the history cannot see
 * (checkUpdateProgram, assertMutationHasNoUntrackedPrograms). Read afresh,
 * they were most of a one-cell edit's SQL: in one V8 profile 0.8 of its 1.45
 * ms of sql.js time, and on the native engine seven column-probed reads.
 *
 * Kept per connection while nothing can have changed them, and dropped
 * (schemaFactsFor) on:
 *   - another message: every one that is not in SCHEMA_STABLE_METHODS moves
 *     schemaFactsEpoch when it ends, and nothing is kept while one is in
 *     flight (messages do not interleave today: the WebAssembly worker's
 *     handlers wait on microtasks only and the sidecar runs its frames one at
 *     a time; this holds if one ever does). That is how a console run, a DDL method, setPragma
 *     (foreign_keys changes the compiled programs), a TEMP trigger on a table
 *     or a TEMP object of its name (neither moves main's cookie), a
 *     schema_version written back, and any method added later drop them. Not
 *     the host's BEGIN and Save's COMMIT, by those exact texts: neither
 *     changes a schema or a TEMP object, a schema another connection changed
 *     between the two moves the cookie below, and the one pragma a COMMIT
 *     sets, defer_foreign_keys off, changes no answer of the compiled
 *     programs' checks (it turns a foreign key's RESTRICT action, which
 *     writes nothing, and its counters on and off);
 *   - a failed message, whose failure may have rolled the session transaction
 *     back, and with it a schema change whose cookie number a different
 *     schema can then reach again;
 *   - another connection's schema change: the main schema cookie
 *     (schema_version), read once per message, as SQLite keys its own schema
 *     cache on it (the native engine and a paged file; an in-memory
 *     WebAssembly database has no other connection);
 *   - on the native engine, the shim's schemaGeneration: a ROLLBACK, a
 *     schema_version or writable_schema write, or a statement that failed
 *     while it ran, on this connection, whoever ran it (the sidecar's own
 *     rollback of a reply it could not send included);
 *   - a new connection: the facts belong to the `db` they were read on.
 * Only a fact that was read without a refusal is kept: a refusal is asked
 * again next time.
 */
const SCHEMA_STABLE_METHODS = new Set([
  // What an edit, delete, insert, undo or redo sends, and what the grid reads
  // around them: none changes a schema, a pragma or a TEMP object a fact reads.
  // The handlers themselves, not their names: a Set of method names in the
  // native bundle is a transfer list to scripts/build-viewer.mjs's pin.
  updateCellBatch, deleteRows, insertRowWithHistory, undoHistoryEntry, redoHistoryEntry, restoreUnsavedChanges,
  dropHistoryEntries, historyEntriesHeld, getCellMetadata, fetchTableData, fetchTableCount,
  getTableInfo, ping, startKeyOrderRead,
  // An export reads, in a savepoint it releases or rolls back; its own
  // decision is kept with these facts (exportColumnsReadOnce).
  exportTable
]);
/**
 * The methods whose success leaves work in the transaction open after them:
 * what the page records as an unsaved change (desktop-host.js
 * UNDOABLE_METHODS, the barrier methods but setPragma, the cell and row
 * routes, undo and redo). The handlers, as SCHEMA_STABLE_METHODS keeps them.
 */
const RECORDED_WRITE_METHODS = new Set([
  updateCellBatch, updateCell, replaceOversizedCell, insertRowWithHistory, insertRow, importRows, deleteRows,
  deleteColumns, addColumn, createTable, createView, editView, dropView,
  undoHistoryEntry, redoHistoryEntry, undoModification, redoModification
]);
/**
 * Whether what a message leaves in the open transaction is nothing, or is an
 * entry of the engine's history: transactionHistory counts the ones made, undone
 * and redone. Everything else counts as unknown, whether it succeeds or fails.
 * Named one by one: a ROLLBACK discards what a method named here by mistake wrote.
 * A console run is named for its reads, and for a statement it explains, which
 * is compiled and never run: runConsole counts its every other statement as unknown.
 */
const COUNTED_IN_HISTORY = new Set([
  updateCellBatch, deleteRows, insertRowWithHistory, importRows, undoHistoryEntry, redoHistoryEntry,
  // These write nothing to the file: the history's own TEMP rows at most.
  restoreUnsavedChanges, dropHistoryEntries, historyEntriesHeld, getCellMetadata, fetchTableData, fetchTableCount, fetchSchema,
  getTableInfo, ping, startKeyOrderRead, exportTable, exportDatabase, openCellReadSession, readCellChunk,
  closeCellReadSession, getPragmas, getViewDefinition, getImportTarget, findDependentIndexes, executeReadQuery,
  runConsole
]);
/**
 * What a message leaves in the open transaction that the kept changes cannot
 * replay (kept-changes.js), by the reason a restore gives for stopping there.
 * Every other method outside COUNTED_IN_HISTORY is 'unknown'.
 */
const KEPT_CHANGE_BARRIERS = new Map([
  [deleteColumns, 'schema'], [addColumn, 'schema'], [createTable, 'schema'],
  [createView, 'view'], [editView, 'view'], [dropView, 'view'], [undoModification, 'view'], [redoModification, 'view'],
  // A try of a view, in a savepoint that is rolled back: nothing, where the schema is as it was.
  [validateViewDefinition, 'view'], [previewViewDefinition, 'view'],
  // Writes a value over one too large for the history.
  [replaceOversizedCell, 'size']
]);
/** The pragmas of setPragma that are the connection's alone: a ROLLBACK leaves them, and a replay needs none again. */
const CONNECTION_PRAGMAS = new Set(['foreign_keys', 'synchronous', 'cache_size', 'locking_mode']);
const countsInHistory = (handler, payload) => COUNTED_IN_HISTORY.has(handler)
  || (handler === runQuery && (payload[0] === 'BEGIN' || payload[0] === 'COMMIT'
    || (typeof payload[0] === 'string' && isReadStatement(payload[0]))));
const MAX_SCHEMA_FACTS = 512;
let schemaFactsEpoch = 0;
/** Messages in flight that are not SCHEMA_STABLE_METHODS: while any is, nothing is kept. */
let schemaFactsUnsafe = 0;
/** The message being dispatched, numbered: the cookie is read once per message. */
let schemaFactsMessage = 0;
/** @type {null | {db: object, epoch: number, generation: number, message: number, cookie: string, facts: Map<string, unknown>}} */
let schemaFacts = null;
/** @type {null | {db: object, statement: object}} */
let schemaCookieStatement = null;

function readMainSchemaCookie() {
  if (schemaCookieStatement?.db !== db) {
    // SQLite's pragma schema: the cookie is the connection's own, never the
    // answer of a table or view of that name in the file.
    schemaCookieStatement = { db, statement: db.prepare('SELECT schema_version FROM pragma.pragma_schema_version') };
  }
  const { statement } = schemaCookieStatement;
  try {
    if (!statement.step()) throw new Error('SQLite returned no schema_version');
    return String(statement.get(null, { useBigInt: true })[0]);
  } catch (error) {
    schemaCookieStatement = null;
    try { statement.free(); } catch { /* already gone with its connection */ }
    throw error;
  } finally {
    if (schemaCookieStatement !== null) statement.reset();
  }
}

/** This connection's facts, or null when none may be kept now. */
function schemaFactsFor() {
  if (!db || schemaFactsUnsafe > 0) return null;
  const generation = Number(db.schemaGeneration ?? 0);
  const current = schemaFacts;
  if (current && current.db === db && current.epoch === schemaFactsEpoch && current.generation === generation
    && current.message === schemaFactsMessage) return current.facts;
  // Only a file another connection can open changes behind this one: the
  // WebAssembly engine's in-memory copy is this connection's alone.
  const cookie = import.meta.env.DESKTOP_NATIVE_ENGINE || storageMode !== 'memory' ? readMainSchemaCookie() : '';
  if (current && current.db === db && current.epoch === schemaFactsEpoch && current.generation === generation
    && current.cookie === cookie) {
    current.message = schemaFactsMessage;
    return current.facts;
  }
  schemaFacts = { db, epoch: schemaFactsEpoch, generation, message: schemaFactsMessage, cookie, facts: new Map() };
  return schemaFacts.facts;
}

function keepSchemaFact(facts, key, value) {
  // Kept only where the facts it was read under are still this connection's.
  if (schemaFacts?.facts !== facts || schemaFactsFor() !== facts) return;
  if (facts.size >= MAX_SCHEMA_FACTS) facts.clear();
  facts.set(key, value);
}

function schemaFact(key, read) {
  const facts = schemaFactsFor();
  if (facts?.has(key)) return facts.get(key);
  const value = read();
  if (facts) keepSchemaFact(facts, key, value);
  return value;
}

async function schemaFactAsync(key, read) {
  const facts = schemaFactsFor();
  if (facts?.has(key)) return facts.get(key);
  const value = await read();
  if (facts) keepSchemaFact(facts, key, value);
  return value;
}

const schemaFactKey = (...parts) => JSON.stringify(parts);

/** An identity as resolveTableIdentity answers it, frozen: every caller of a kept one shares it. */
function frozenIdentity(identity) {
  if (identity.kind === 'primaryKey') identity.columns.forEach(column => Object.freeze(column));
  if (identity.columns) Object.freeze(identity.columns);
  return Object.freeze(identity);
}

const factTableIdentity = (table) =>
  schemaFactAsync(schemaFactKey('identity', table), async () => frozenIdentity(await resolveTableIdentity(table)));
const factRowIdAliasColumn = (table) => schemaFact(schemaFactKey('alias', table), () => readRowIdAliasColumn(table));
const factRowIdIsTheRowsOwn = (table) => schemaFact(schemaFactKey('own rowid', table), () => rowIdIsTheRowsOwn(table));
const factInsertableColumnNames = (table) =>
  schemaFact(schemaFactKey('insertable', table), () => Object.freeze(getInsertableColumnNames(table)));
const factCellTextEncoding = () => schemaFact(schemaFactKey('encoding'), getCellTextEncoding);
function factDeclaredColumnTypes(table) {
  const types = schemaFact(schemaFactKey('declared', table), () => readDeclaredColumnTypes(table));
  return (column) => types.get(foldSqliteIdentifier(column));
}
const factCheckUpdateProgram = (table, columns, hasIntrinsicRowId = true) =>
  schemaFact(schemaFactKey('update', table, columns, hasIntrinsicRowId), () => checkUpdateProgram(table, columns, hasIntrinsicRowId));
function factAssertMutationHasNoUntrackedPrograms(operation, table, columns = []) {
  schemaFact(schemaFactKey('mutation', operation, table, columns), () => {
    assertMutationHasNoUntrackedPrograms(operation, table, columns);
    return true;
  });
}

// ============================================================================
// Primary-key order: what a WITHOUT ROWID write by key relies on
// ============================================================================

/**
 * SQLite finds a WITHOUT ROWID row by binary search over the table's own key
 * b-tree, and one write searches more than once: the statement's WHERE seek,
 * then the write's own (the IdxInsert that writes the row back, the NotFound
 * before a key move's delete, the reseek after a trigger), each by its own
 * route through the tree. A file whose key b-tree is not strictly increasing
 * under the key's comparison (rows 'A' and 'a' written under BINARY and the
 * key declared COLLATE NOCASE after, a key narrowed over duplicates by
 * writable_schema, rows stored out of order) sends those searches to
 * different rows (key_twin_writes.test.ts). No term a
 * statement carries can see the row a later search lands on. So a write,
 * replay or cell read by key runs only on a table whose key b-tree was read
 * strictly increasing in physical order, through the key's own index
 * (INDEXED BY: a covering secondary index, which a crafted file can leave
 * without the twin, never answers) and compared as index_xinfo says the key
 * compares (each member's collation and direction; a NULL member fails). A
 * sound file always is: PRAGMA integrity_check reports "row not in PRIMARY
 * KEY order" otherwise, which the refusal quotes.
 *
 * The scan reads the whole table, holding one row at a time (on an
 * Apple-silicon Mac, a first edit at a million narrow rows: 0.32 s native,
 * 0.63 s on WebAssembly, medians of 10 runs; measured once each with max()
 * over the same one-row frame, at 2,000,000 rows with 105-byte keys, a
 * 292 MB file: 0.80 s and 1.85 s; the native engine peaking at 34 MiB and
 * WebAssembly growing 9-11 MiB at either size, where lag() over the whole
 * table took 83 and 910 MiB natively and grew 221 MiB and 5.2 GiB; no search
 * by a page's key can stand in for it, since a crafted tree can put the twin
 * a write's own search lands on anywhere), so what it found is kept
 * per connection and table while only KEY_ORDER_STABLE_METHODS run: they
 * read, or write through SQLite's own b-tree writes, which keep a strictly
 * increasing key b-tree so (each insert and key move is placed, and its
 * UNIQUE check made, by a search that is exact on such a tree); a cell read
 * session's ROLLBACK TO takes back no write, since none can run inside it,
 * and the savepoints getImportTarget and findDependentIndexes roll back hold
 * only their own TEMP probes. So is a console run none of whose statements
 * may change a key b-tree's order or take back what a key-order read saw
 * (keyOrderConsoleDrops, consoleStatementKeepsKeyOrder): reads, writes of rows
 * with writable_schema off, plans of either, reading pragmas, and the start or
 * commit of a transaction or savepoint. Any other message (a console ROLLBACK
 * can bring back rows the scan never saw, a writable_schema write can change
 * the key's collation), any failure (but
 * the three keyOrderAfterFailure keeps: the host's deferred BEGIN refused
 * inside a transaction, its COMMIT refused by another program's lock, and a write refused at statement level whose reply
 * savepoint the host rolls back, or on the WebAssembly engine in a transaction SQLite
 * kept through the refusal, which keeps what was read before it), a
 * message that ends with the transaction it started in gone other than by
 * the host's COMMIT (an error SQLite answers by rolling the transaction back,
 * a trigger's RAISE(ROLLBACK); not the close of a cell read session that
 * began it, in which only its reads ran; a console run judges each of its
 * statements so), the native shim's schemaGeneration and another
 * connection's schema change (schema_version) drop it. Another connection's
 * commit of rows keeps it: those rows went through SQLite's b-tree writes as
 * well. A refusal is never kept.
 */
const KEY_ORDER_STABLE_METHODS = new Set([
  ...SCHEMA_STABLE_METHODS,
  fetchSchema, exportTable, exportDatabase, updateCell, replaceOversizedCell, insertRow, importRows,
  openCellReadSession, readCellChunk, closeCellReadSession,
  getPragmas, getViewDefinition, getImportTarget, findDependentIndexes, executeReadQuery
]);
/**
 * The writes a refusal at statement level keeps the key order through on the
 * WebAssembly engine (keyOrderAfterFailure): the ones the native host runs in
 * a reply savepoint (core/native/native-transfer.js REPLY_TRANSFER_METHODS),
 * so both engines keep it after the same refusals. The handlers, as the sets
 * above keep them.
 */
const KEY_ORDER_REFUSAL_KEEPS = new Set([updateCellBatch, deleteRows, insertRowWithHistory, importRows]);
/** Console statements that drop the key order (consoleStatementKeepsKeyOrder), counted by runConsole before each compiles, and failed runs. */
let keyOrderConsoleDrops = 0;
let keyOrderEpoch = 0;
/** Messages in flight that are not KEY_ORDER_STABLE_METHODS: while any is, nothing is kept. */
let keyOrderUnsafe = 0;
/**
 * tables: those whose key order is kept. provisional: natively, the ones among
 * them read with no transaction open, with the data_version each was read
 * under, which its first write checks (keyOrderBeforeWrite).
 * @type {null | {db: object, epoch: number, generation: number, versions: string, tables: Set<string>, provisional: Map<string, string>}}
 */
let keyOrderFacts = null;

/**
 * What a failed message knew of the key order on entry, kept for the host to
 * take back once it has rolled back the savepoint it opened just before that
 * message (keyOrderAfterSavepointRollback); null when there is none. Set by the
 * dispatcher's catch, cleared when any message arrives.
 */
let keyOrderBeforeFailure = null;

/**
 * SQLite's primary result codes for a statement refused as it stood, which end
 * that statement and nothing more: SQLITE_ERROR (an unknown column, met as the
 * statement compiles; a nested BEGIN), BUSY (another connection's write lock,
 * or in WAL mode a snapshot older than its commit, refused the write; the VDBE
 * takes back the statement alone, as sqlite3VdbeHalt counts BUSY among none of
 * the errors that may roll the transaction back, and the pager keeps no error
 * state for it), READONLY (query_only), TOOBIG, CONSTRAINT (every edit write
 * here says OR ABORT, so a schema ON CONFLICT ROLLBACK clause does not apply to
 * it), MISMATCH and RANGE. Not CORRUPT, NOTADB, IOERR, FULL, NOMEM, INTERRUPT,
 * ABORT, LOCKED, nor a failure that carries no code (the worker's own
 * refusals, a thrown null). The WebAssembly engine's file has no other
 * connection, so it never meets BUSY.
 */
const STATEMENT_LEVEL_CODES = new Set([1, 5, 8, 18, 19, 20, 25]);
const SQLITE_ERROR_CODE = 1;

/** The primary SQLite result code `error` carries (the native engine's errno, what sql.js passed handleError), or null. */
function sqliteCodeOf(error) {
  try {
    const errno = typeof error !== 'object' || error === null ? undefined
      : import.meta.env.DESKTOP_NATIVE_ENGINE ? error.errno : error[SQLJS_FAILURE]?.code;
    return Number.isInteger(errno) ? errno & 0xff : null;
  } catch {
    return null;
  }
}

/**
 * The key order kept when a message begins, as {facts, size}, or null when
 * none is: only for a message that keeps the key order or the host's deferred
 * BEGIN or COMMIT. A kept set only ever grows (keyOrderTables' callers add to it), so its first
 * `size` tables are what was kept on entry; a table first read inside the
 * message is not among them.
 */
function keyOrderOnEntry(handler, payload) {
  if (!db || keyOrderUnsafe > 0) return null;
  if (!KEY_ORDER_STABLE_METHODS.has(handler) && !(handler === runQuery && (payload[0] === 'BEGIN' || payload[0] === 'COMMIT'))) return null;
  const facts = keyOrderFacts;
  if (facts === null || facts.db !== db || facts.epoch !== keyOrderEpoch
    || facts.generation !== Number(db.schemaGeneration ?? 0) || facts.tables.size === 0) return null;
  return { facts, size: facts.tables.size };
}

/**
 * Keep again what was kept on a message's entry, under the current epoch and
 * generation: only while nothing else that may change the key order runs, and
 * only with a transaction open (open), or none (a WebAssembly write that began
 * in autocommit, keyOrderAfterFailure). The versions stay as they were read,
 * so another connection's schema change since is still seen
 * (keyOrderTables).
 */
function keepKeyOrderFrom(entry, open = true) {
  if (!db || entry.facts.db !== db || keyOrderUnsafe > 0 || connectionInTransaction() !== open) return false;
  const tables = new Set([...entry.facts.tables].slice(0, entry.size));
  keyOrderFacts = {
    db,
    epoch: keyOrderEpoch,
    generation: Number(db.schemaGeneration ?? 0),
    versions: entry.facts.versions,
    tables,
    // A key order read with no transaction open is still checked at its first write (keyOrderBeforeWrite).
    provisional: new Map([...entry.facts.provisional].filter(([table]) => tables.has(table)))
  };
  return true;
}

/**
 * What the dispatcher's catch keeps of the key order (it drops what is kept on
 * every failure, keyOrderEpoch):
 *
 * - The host's deferred BEGIN (desktop-host.js probeTxnOpen, ensureSessionTxn)
 *   refused because a transaction is open ran nothing: what was kept on entry
 *   holds, at once. So does it after Save's COMMIT that another program's lock
 *   refused with the transaction kept: every row is as it was, and the page
 *   tries it again and again (desktop-host.js waitToSave).
 * - A message that keeps the key order, failing at statement level
 *   (STATEMENT_LEVEL_CODES) in the transaction it began in: it may have
 *   written before its failure, through SQLite's own b-tree writes, and a
 *   savepoint it rolled back may stand before a table it first read. So it is
 *   kept for the host only (keyOrderBeforeFailure), which takes it back after
 *   rolling back its own savepoint, opened just before the message: that
 *   rollback succeeding puts the connection, in the same transaction, where
 *   the message found it.
 *
 * On the WebAssembly engine no host wraps a write in a savepoint or a session:
 * an edit starts in autocommit and its own savepoint begins the transaction.
 * One of the writes the native host would run in a reply savepoint
 * (KEY_ORDER_REFUSAL_KEEPS), refused at statement level (STATEMENT_LEVEL_CODES,
 * from sql.js's handleError: SQLITE_FULL, IOERR, NOMEM, INTERRUPT, CORRUPT and
 * a failure that carries no code are not), in a transaction SQLite kept open
 * through that failure (sqlite3_get_autocommit at the failure: a trigger's
 * RAISE(ROLLBACK) is a constraint code that ends the transaction, though these
 * writes refuse a table with an applicable trigger before writing; an insert,
 * import or delete whose transaction ended under it still reports its
 * statement's own code), and that ends in the transaction state it began in
 * (none, or the console's: keepKeyOrderFrom's own check; one that ends with it
 * gone is dropped by the dispatcher as well), keeps what was kept on entry at
 * once. SQLite took back the refused statement; what else the
 * message wrote before it either went with the savepoint it rolled back or
 * stays as SQLite's own b-tree writes, which a write that succeeds leaves too.
 * The verdicts it read inside are not kept, as natively.
 */
function keyOrderAfterFailure(entry, handler, payload, error, openAtStart) {
  if (entry === null) return;
  if (!import.meta.env.DESKTOP_NATIVE_ENGINE) {
    if (KEY_ORDER_REFUSAL_KEEPS.has(handler) && STATEMENT_LEVEL_CODES.has(sqliteCodeOf(error))
      && error[SQLJS_FAILURE]?.transactionOpen === true) {
      keepKeyOrderFrom(entry, openAtStart);
    }
    return;
  }
  if (!openAtStart || connectionInTransaction() !== true) return;
  const code = sqliteCodeOf(error);
  if (handler === runQuery) {
    if (payload.length === 1 && payload[0] === 'BEGIN' && code === SQLITE_ERROR_CODE) keepKeyOrderFrom(entry);
    if (payload.length === 1 && payload[0] === 'COMMIT' && code === SQLITE_BUSY_CODE) keepKeyOrderFrom(entry);
    return;
  }
  if (STATEMENT_LEVEL_CODES.has(code)) keyOrderBeforeFailure = entry;
}

/**
 * core/native/native-host.js runWithReplyTransfer, after a failed write's
 * reply savepoint rolled back (ROLLBACK TO and RELEASE both went through): the
 * key order the write found on entry holds again, when the write failed at
 * statement level. True when kept.
 */
function keyOrderAfterSavepointRollback() {
  const entry = keyOrderBeforeFailure;
  keyOrderBeforeFailure = null;
  return entry !== null && keepKeyOrderFrom(entry);
}

if (import.meta.env.DESKTOP_NATIVE_ENGINE) {
  self.__sqliteExplorerKeyOrderAfterSavepointRollback = keyOrderAfterSavepointRollback;
}

/** The tables whose key order this connection found strictly increasing, or null when none may be kept now. */
function keyOrderTables() {
  if (!db || keyOrderUnsafe > 0) return null;
  const generation = Number(db.schemaGeneration ?? 0);
  // Only a file another connection can open changes behind this one, and only
  // a schema change there can change how this one compares a key.
  const versions = import.meta.env.DESKTOP_NATIVE_ENGINE
    ? db.schemaVersion()
    : storageMode !== 'memory' ? String(db.exec('SELECT schema_version FROM pragma.pragma_schema_version')[0]?.values?.[0]?.[0]) : '';
  const current = keyOrderFacts;
  if (current && current.db === db && current.epoch === keyOrderEpoch && current.generation === generation
    && current.versions === versions) return current.tables;
  keyOrderFacts = { db, epoch: keyOrderEpoch, generation, versions, tables: new Set(), provisional: new Map() };
  return keyOrderFacts.tables;
}

/** The name of main.table's key index, or null when it has not exactly one (the pragma schema: no table of the file can stand in for it). */
function primaryKeyIndexName(table) {
  const index = db.exec("SELECT name FROM pragma.pragma_index_list(?, 'main') WHERE origin = 'pk'", [table])[0]?.values ?? [];
  return index.length === 1 && typeof index[0][0] === 'string' ? index[0][0] : null;
}

/**
 * The key-order read of main.table: a statement whose one row says whether
 * its key b-tree holds a row out of order, and the connection's
 * data_version, read in the same read transaction as the rows, or null when
 * the table has no key index or a member it cannot compare (out of order).
 * It walks the key b-tree once: through the runtime library's aggregate where
 * its collations are SQLite's own, else through a window over the walk.
 * heartbeat: instead, a statement that answers a row (n, bad) every
 * KEY_ORDER_HEARTBEAT_ROWS rows and at a row out of order, for a read
 * stepped in slices (keyOrderSlice).
 */
function primaryKeyOrderScanSql(table, heartbeat = false) {
  const keyIndex = primaryKeyIndexName(table);
  if (keyIndex === null) return null;
  // Each member's name, direction and collation, the database's encoding (the
  // aggregate's spec), and whether a SELECT with no ORDER BY walks backwards.
  const members = db.exec(
    'SELECT name, "desc", coll, (SELECT encoding FROM pragma.pragma_encoding), ' +
    '(SELECT reverse_unordered_selects FROM pragma.pragma_reverse_unordered_selects) ' +
    "FROM pragma.pragma_index_xinfo(?, 'main') WHERE key = 1 ORDER BY seqno",
    [keyIndex]
  )[0]?.values ?? [];
  if (members.length === 0 || members.some(([name, , coll]) => typeof name !== 'string' || typeof coll !== 'string')) return null;
  const column = (i) => escapeIdentifier(members[i][0]);
  const collation = (i) => ' COLLATE ' + escapeIdentifier(members[i][2]);
  const descending = (i) => Number(members[i][1]) !== 0;
  // The window walks the key's own index in its own order (no sorter). Its
  // ORDER BY is the key's, which that index yields, and it is what fixes the
  // direction of the walk: with none, PRAGMA reverse_unordered_selects walked
  // the index backwards and every sound table read out of order. Its frame is
  // the one row before (ROWS BETWEEN 1 PRECEDING AND 1 PRECEDING), so SQLite
  // keeps only that row while it walks (lag() over the default frame kept the
  // whole table in an ephemeral table). first_value() over that one row is
  // the row's value, and costs less than max() over it: c is the row's member
  // without affinity, p the previous row's, NULL on the first row.
  const scan = 'SELECT ' + members.map((_, i) => '+' + column(i) + ' AS c' + i + ', first_value(' + column(i) + ') OVER w AS p' + i).join(', ') +
    ' FROM ' + escapeMainIdentifier(table) + ' INDEXED BY ' + escapeIdentifier(keyIndex) +
    ' WINDOW w AS (ORDER BY ' + members.map((_, i) => column(i) + collation(i) + (descending(i) ? ' DESC' : '')).join(', ') +
    ' ROWS BETWEEN 1 PRECEDING AND 1 PRECEDING)';
  const compare = (i, op) => 'c' + i + collation(i) + ' ' + op + ' p' + i;
  // The row is after the previous one: the first member that differs differs upwards (downwards for DESC).
  const after = (i) => {
    const step = compare(i, descending(i) ? '<' : '>');
    return i === members.length - 1 ? step : '(' + step + ' OR (' + compare(i, '=') + ' AND ' + after(i + 1) + '))';
  };
  // A NULL member is out of order (a sound key holds none); with none before
  // it, a row's p0 is NULL only on the first row.
  const bad = members.map((_, i) => 'c' + i + ' IS NULL').join(' OR ') + ' OR (p0 IS NOT NULL AND NOT ' + after(0) + ')';
  // The heartbeat counts the scan's rows in a window of its own, outside the
  // scan: a second function over w made SQLite sort the whole table into a
  // temp b-tree before the first row (measured in sql.js: 0.45 s at a million
  // rows, all in one step), where this one streams.
  if (heartbeat) {
    return 'SELECT n, bad FROM (SELECT row_number() OVER () AS n, (' + bad + ') AS bad FROM (' + scan + ')) WHERE bad OR n % ' + KEY_ORDER_HEARTBEAT_ROWS + ' = 0';
  }
  const spec = keyOrderAggregateSpec(members);
  if (spec !== null) {
    // Read as one statement, the rows go to the runtime library's aggregate
    // (query-plan.c sqlite_explorer_key_order), which compares each with the
    // one before as the window read does and answers what its EXISTS answers,
    // for about a tenth of its cost. The walk itself fixes their order: one
    // table and no ORDER BY, so SQLite steps the key's index from its first
    // entry to its last and has nothing to sort. Only PRAGMA
    // reverse_unordered_selects steps it backwards, where a sound table reads
    // out of order and one stored backwards reads in order. With it on, the
    // rows come from a subquery with the key's ORDER BY, which the key's index
    // yields (no sorter) for up to half more CPU: SQLite runs such a subquery as
    // a coroutine, a row at a time. That ORDER BY names each column through
    // its table: bare, a key column named c0 was the subquery's own alias c0
    // (+column), which SQLite sorted, and a table out of order read as in
    // order. The pragma cannot change between here and the read: only a
    // console statement sets it, and none runs beside this read (it is run at
    // once, or between requests, where a request stops it first).
    const walk = ' FROM ' + escapeMainIdentifier(table) + ' INDEXED BY ' + escapeIdentifier(keyIndex);
    const read = Number(members[0][4]) === 0
      ? "sqlite_explorer_key_order('" + spec + "', " + members.map((_, i) => '+' + column(i)).join(', ') + ')' + walk
      : "sqlite_explorer_key_order('" + spec + "', " + members.map((_, i) => 'c' + i).join(', ') + ') FROM (' +
        'SELECT ' + members.map((_, i) => '+' + column(i) + ' AS c' + i).join(', ') + walk +
        ' ORDER BY ' + members.map((_, i) => escapeMainIdentifier(table) + '.' + column(i) + collation(i) + (descending(i) ? ' DESC' : '')).join(', ') + ')';
    return 'SELECT (SELECT ' + read + '), (SELECT data_version FROM pragma.pragma_data_version)';
  }
  return 'SELECT EXISTS (SELECT 1 FROM (' + scan + ') WHERE ' + bad + '), (SELECT data_version FROM pragma.pragma_data_version)';
}

/** sqlite_explorer_key_order's codes: the database's encoding, and a member's collation (its name folded in ASCII, as SQLite folds it). */
const KEY_ORDER_ENCODING_CODES = new Map([['UTF-8', '8'], ['UTF-16le', 'l'], ['UTF-16be', 'b']]);
const KEY_ORDER_COLLATION_CODES = new Map([['BINARY', 'B'], ['NOCASE', 'N'], ['RTRIM', 'R']]);

/**
 * The spec sqlite_explorer_key_order compares members (name, desc, coll,
 * encoding) by: the encoding, then each member's collation and direction; or
 * null when a member's collation is one it does not compare, and the window
 * read stands.
 */
function keyOrderAggregateSpec(members) {
  let spec = KEY_ORDER_ENCODING_CODES.get(members[0][3]);
  if (spec === undefined) return null;
  for (const [, desc, coll] of members) {
    const code = KEY_ORDER_COLLATION_CODES.get(coll.replace(/[a-z]/g, (letter) => letter.toUpperCase()));
    if (code === undefined) return null;
    spec += code + (Number(desc) !== 0 ? '-' : '+');
  }
  return spec;
}

/**
 * Whether main.table's key b-tree holds its rows strictly increasing, in
 * physical order, under the key's comparison (inOrder), and the
 * data_version the read saw it under, as text (dataVersion).
 */
function primaryKeyOrder(table) {
  const sql = primaryKeyOrderScanSql(table);
  const row = sql === null ? undefined : db.exec(sql)[0]?.values?.[0];
  return { inOrder: row !== undefined && Number(row[0]) === 0, dataVersion: row === undefined ? null : String(row[1]) };
}

// ---------------------------------------------------------------------------
// The key order read between requests
// ---------------------------------------------------------------------------

/**
 * The WITHOUT ROWID tables pages showed lately (fetchTableData), the latest
 * last, at most KEY_ORDER_WATCHED: the key order of each is read while the
 * connection is idle (startKeyOrderBackground), so that an edit of one finds it
 * kept rather than reading it first.
 */
const KEY_ORDER_WATCHED = 4;
const keyOrderWatched = [];
/** How long the connection is idle before a read between requests starts. */
const KEY_ORDER_IDLE_MS = 100;
/**
 * On WebAssembly, the longest one slice of that read steps before it lets the
 * worker's timers run. A message the page posts meanwhile does not wait for
 * it: the slice reads the page's pending word between steps and yields at once
 * (keyOrderSlice). Long, because the next slice waits for a timer, and a
 * worker's timer set from a timer waits about 6 ms (measured in WKWebView and
 * Chrome): with 4 ms slices the read ran 40% of the time, and an edit 1 s
 * after the page's word took 386-462 ms in WKWebView at a million rows,
 * against 8.6-21 ms with 50 (0.4.1: 9.9-23 ms).
 */
const KEY_ORDER_SLICE_MS = 50;
/**
 * The same, with no pending word (memory the page cannot share with this
 * worker): a message waits for the slice, so it is short. Its next slice is
 * posted rather than set on a timer (keyOrderSliceChannel), which keeps a
 * slice this short from leaving the read idle; a worker with no
 * MessageChannel sets it on a timer, and steps 1 ms.
 */
const KEY_ORDER_SLICE_POSTED_MS = 0.25;
const KEY_ORDER_SLICE_UNWATCHED_MS = 1;
/**
 * The longest posted slices of one read run with no timer between them: the
 * next slice past it is set on a timer, once (scheduleKeyOrderSlice). A host
 * whose event loop runs the worker's own posted messages before the page's
 * then still reaches the page's within about this long.
 */
const KEY_ORDER_POSTED_RUN_MS = 50;
/**
 * The rows between two answers of a read stepped in slices
 * (primaryKeyOrderScanSql heartbeat): one step, the longest a message the
 * page posted waits. The read costs the same at 64 as at 1,024 (sql.js, a
 * million rows: 952-962 ms against 968-996), and a step of 64 is about 0.06 ms.
 */
const KEY_ORDER_HEARTBEAT_ROWS = 64;
/**
 * The messages a WebAssembly read between requests stays prepared across:
 * reads, which SQLite runs beside a statement stepped part way. Any other
 * message frees it first, and the read starts again once the connection is
 * idle again.
 */
const KEY_ORDER_BACKGROUND_COEXISTS = new Set([fetchTableData, fetchTableCount, getTableInfo, getCellMetadata, fetchSchema, ping, startKeyOrderRead]);

const keyOrderBackground = {
  /** Requests being served: while any is, no read between requests runs or starts. */
  holds: 0,
  /** A read started at once was stopped for a request: it starts again as the request ends (releaseKeyOrderBackground). */
  restartNow: false,
  /**
   * That read was the page's word's (startKeyOrderRead): it starts again as
   * the word's, so natively under a rollback journal with no transaction open
   * too (keyOrderBackgroundCandidate).
   */
  restartWord: false,
  timer: null,
  /**
   * The read under way (primaryKeyOrderScanSql): {db, table, tables, intent
   * (its table is the one the page
   * said is about to be edited, startKeyOrderRead), word (the word started
   * it, or started the read it starts again), openAtStart (a
   * transaction was open when it began), controller (native) | statement
   * and sliceTimer, its next slice, postedSince, when its slices began to be
   * posted with no timer between them (scheduleKeyOrderSlice), and rowsRead,
   * the rows its last answer counted (WebAssembly), done}.
   */
  read: null,
  /** The tables a read found out of order under the key-order facts (keyOrderFacts) of the read: not read again in between. */
  failed: { facts: null, tables: new Set() }
};

/** fetchTableData: a page of a WITHOUT ROWID table was shown. */
function noteKeyOrderShown(table) {
  const at = keyOrderWatched.indexOf(table);
  if (at >= 0) keyOrderWatched.splice(at, 1);
  keyOrderWatched.push(table);
  if (keyOrderWatched.length > KEY_ORDER_WATCHED) keyOrderWatched.shift();
}

/**
 * The tables of the connection db whose first page was shown (last: the
 * latest). The first page of each starts the read of its key order as its
 * message ends, with no idle wait (releaseKeyOrderBackground): natively, where
 * a request stops the read on the runtime's thread pool (in WAL mode, or in a
 * transaction that holds work: keyOrderBackgroundCandidate), and on WebAssembly in
 * a worker that holds the page's pending word, where a message the page posts
 * stops it. Without the word a message would wait for the read, and the read
 * waits for the connection to be idle.
 */
const keyOrderFirstShown = { db: null, tables: new Set(), last: null, now: false };

function noteKeyOrderFirstShown(table) {
  if (!import.meta.env.DESKTOP_NATIVE_ENGINE && pendingWord === null) return;
  if (keyOrderFirstShown.db !== db) {
    keyOrderFirstShown.db = db;
    keyOrderFirstShown.tables = new Set();
    keyOrderFirstShown.last = null;
  }
  if (keyOrderFirstShown.tables.has(table)) return;
  keyOrderFirstShown.tables.add(table);
  keyOrderFirstShown.last = table;
  keyOrderFirstShown.now = true;
}

/** The longest table name startKeyOrderRead takes, in UTF-16 units (src-tauri/src/native.rs MAX_KEY_ORDER_TABLE_UNITS). */
const KEY_ORDER_INTENT_MAX_UNITS = 1024;
/**
 * The table the page last said is about to be edited (startKeyOrderRead) on
 * the connection db: read first, and with no idle wait (now). starts: the
 * reads of each table's key order counted against KEY_ORDER_NOW_STARTS.
 */
const keyOrderIntent = { db: null, table: null, now: false, starts: new Map() };

/**
 * The reads of one table's key order a connection starts at once (the page's
 * word, its first page, or such a read starting again after a request stopped
 * it) and, natively under a rollback journal, the reads it starts at all
 * (each holds the shared lock while it runs): KEY_ORDER_NOW_STARTS at most per
 * table and connection, counted as each starts (keyOrderIntent.starts).
 * After that a read of it waits for the connection to be idle (WAL, and on
 * WebAssembly as the read stepped in slices), or is the edit's own (rollback).
 */
const KEY_ORDER_NOW_STARTS = 3;

function keyOrderStartsOf(table) {
  return keyOrderIntent.db === db ? keyOrderIntent.starts.get(table) ?? 0 : 0;
}

function noteKeyOrderStart(table) {
  if (keyOrderIntent.db !== db) {
    keyOrderIntent.db = db;
    keyOrderIntent.table = null;
    keyOrderIntent.starts = new Map();
  }
  keyOrderIntent.starts.set(table, keyOrderStartsOf(table) + 1);
}

/**
 * The page's word that the user is about to change main.table by key: a cell
 * editor opened, rows selected, a value clear or a delete begun on a WITHOUT
 * ROWID grid (core/ui/modules/edit.js noteEditIntent). The read of its key
 * order that a write by key owes (primaryKeyOrderScanSql) starts once this
 * message has ended (releaseKeyOrderBackground), ahead of the other tables a
 * page showed and with no idle wait, so that the write finds the key order
 * kept, or joins the read under way (keyOrderReadJoinedBy). Advisory: it
 * runs no statement and changes no session state (no BEGIN, no lock, no
 * savepoint), answers at once and never waits for the read, which runs under
 * the rules of the reads between requests (keyOrderBackgroundCandidate).
 * Only a table a page of this connection showed as a WITHOUT ROWID grid
 * (noteKeyOrderShown) is read; any other answers false. A payload other than
 * one table name of 1 to KEY_ORDER_INTENT_MAX_UNITS UTF-16 units is refused,
 * as the shell's gate refuses it.
 */
function startKeyOrderRead(...payload) {
  const [table] = payload;
  if (payload.length !== 1 || typeof table !== 'string' || table.length === 0 || table.length > KEY_ORDER_INTENT_MAX_UNITS) {
    throw new Error(`startKeyOrderRead takes one table name of 1 to ${KEY_ORDER_INTENT_MAX_UNITS} UTF-16 units`);
  }
  if (!db || readOnlyMode || storageMode === 'paged' || !keyOrderWatched.includes(table)) return false;
  noteKeyOrderIntent(table);
  return true;
}

function noteKeyOrderIntent(table) {
  if (keyOrderIntent.db !== db) keyOrderIntent.starts = new Map();
  keyOrderIntent.db = db;
  keyOrderIntent.table = table;
  noteKeyOrderShown(table);
  const read = keyOrderBackground.read;
  if (read !== null && read.db === db && read.table === table) {
    // Its read is under way: it goes on, and is joined as the page's.
    read.intent = true;
    keyOrderIntent.now = false;
  } else {
    keyOrderIntent.now = true;
  }
}

/**
 * The table each history entry this connection minted writes, by id, for a
 * replay to join only a read of that table's key order (keyOrderReadJoinedBy):
 * natively the join waits for the read to end, which for another table's
 * replay only delays it. Kept from the answer of the write that minted it,
 * dropped with the entry (dropHistoryEntries) or the connection.
 */
const historyEntryTables = { db: null, tables: new Map() };

function noteHistoryEntryTable(table, result) {
  const id = result?.history?.id;
  if (typeof table !== 'string' || !Number.isSafeInteger(id)) return;
  if (historyEntryTables.db !== db) historyEntryTables.tables = new Map();
  historyEntryTables.db = db;
  historyEntryTables.tables.set(id, table);
}

function historyEntryTable(id) {
  return historyEntryTables.db === db ? historyEntryTables.tables.get(id) : undefined;
}

/**
 * Whether a request (content: its rpc content) waits for the read between
 * requests under way to end, keeping what it finds, rather than stopping it
 * (holdKeyOrderBackground): a write by key of the table whose key order it
 * reads, which would read it next, and a read of a cell's metadata by key of
 * it, which the page's edit of a cell sends first; a replay of a history
 * entry of that table, by the table this connection minted the entry for
 * (historyEntryTables); and natively the host's deferred BEGIN, which goes before the
 * first change of a session (desktop-host.js ensureSessionTxn), when the page
 * said that table is about to be edited. Any other request stops it, and it is
 * read again once the connection is idle. The method is only ever compared
 * (scripts/build-viewer.mjs pins how the native bundle reads it).
 */
function keyOrderReadJoinedBy(read, content) {
  const payload = content?.payload;
  if (content?.kind !== 'invoke' || !Array.isArray(payload)) return false;
  if (content.targetMethod === 'updateCellBatch' || content.targetMethod === 'updateCell'
    || content.targetMethod === 'deleteRows' || content.targetMethod === 'replaceOversizedCell') return payload[0] === read.table;
  if (content.targetMethod === 'undoHistoryEntry' || content.targetMethod === 'redoHistoryEntry') return historyEntryTable(payload[0]) === read.table;
  // The page's edit of a cell reads its metadata by key first (desktop-api.js updateCell).
  if (content.targetMethod === 'getCellMetadata') return payload[0]?.table === read.table;
  return Boolean(import.meta.env.DESKTOP_NATIVE_ENGINE) && read.intent === true
    && content.targetMethod === 'runQuery' && payload.length === 1 && payload[0] === 'BEGIN';
}

/**
 * The next table whose key order to read between requests, and the facts it
 * would be kept under, or null: none on a read-only or paged database or under
 * query_only (no edit can be made there), none
 * while a message keeps the key order from being kept or a cell read session
 * is open, none in a transaction
 * that holds no work the engine saw (a read there would take the transaction's
 * snapshot, or its read lock, before the statement the page sends next).
 * Natively, with no transaction open, only in WAL mode: under a rollback
 * journal (any mode but WAL, or a mode that cannot be read) the read holds a
 * shared lock for as long as it runs (36 ms at a million rows), and another
 * program's commit waits on it; in WAL mode a commit waits on no reader, and a
 * transaction that holds work holds the write lock already. The one exception
 * is the page's word (word: this start is the word's, startKeyOrderRead): the
 * key order of the table it names, and nothing else, is read there too,
 * KEY_ORDER_NOW_STARTS times at most per table and connection
 * (keyOrderIntent.starts), each holding the shared lock for that read as the
 * edit's own read would; a request that stops such a read starts it again as
 * it ends (restartNow, restartWord), within the same count. A first page and
 * the engine's idle time start none there.
 * The mode is asked each time (journalModeUnlocked), so a console's PRAGMA
 * journal_mode holds from the next start on.
 */
function keyOrderBackgroundCandidate(word = false) {
  if (!db || readOnlyMode || storageMode === 'paged' || keyOrderUnsafe > 0 || keyOrderWatched.length === 0) return null;
  // Not while a cell read session is open: its expiry ends its savepoint on a
  // timer, outside any request that would stop the read first
  // (scheduleCellReadSessionExpiry). The request that opens one has stopped
  // the read under way.
  if (activeCellReadSession !== null) return null;
  // Natively, not while an answer is being pulled in pieces: its write is
  // parked in a savepoint the next frames commit or take back.
  if (self.__sqliteExplorerBackgroundAllowed?.() === false) return null;
  // Under query_only (a console can set it) no edit can be made, so nothing
  // reads ahead of one: under a rollback journal that read would only hold
  // other programs' commits. Asked of the connection; it reads no file.
  if (Number(db.exec('PRAGMA query_only')[0]?.values?.[0]?.[0]) !== 0) return null;
  const open = connectionInTransaction();
  if (open === true ? !transactionHoldsWork : open !== false) return null;
  const intent = keyOrderIntent.db === db ? keyOrderIntent.table : null;
  // Asked before anything that reads the file, which under a rollback
  // journal takes the shared lock (journalModeUnlocked takes none).
  let shared = null;
  if (import.meta.env.DESKTOP_NATIVE_ENGINE && open === false && journalModeOrNull() !== 'wal') {
    if (!word || intent === null || keyOrderStartsOf(intent) >= KEY_ORDER_NOW_STARTS) return null;
    shared = [intent];
  }
  const tables = keyOrderTables();
  if (tables === null) return null;
  const failed = keyOrderBackground.failed.facts === keyOrderFacts ? keyOrderBackground.failed.tables : null;
  for (let i = keyOrderWatched.length - 1; i >= 0; i--) {
    const table = keyOrderWatched[i];
    if (shared !== null && !shared.includes(table)) continue;
    if (tables.has(table) || failed?.has(table)) continue;
    return { table, tables, intent: table === intent, shared: shared !== null };
  }
  return null;
}

/** The main database's journal mode (sqljs-shim.js journalModeUnlocked), or null where it cannot be read: read as a rollback journal. */
function journalModeOrNull() {
  try {
    return db.journalModeUnlocked();
  } catch {
    return null;
  }
}

/** Starts the next read between requests once the connection has been idle KEY_ORDER_IDLE_MS. */
function scheduleKeyOrderBackground() {
  if (keyOrderBackground.holds > 0 || keyOrderBackground.read !== null || keyOrderBackground.timer !== null) return;
  if (keyOrderWatched.length === 0) return;
  keyOrderBackground.timer = setTimeout(() => {
    keyOrderBackground.timer = null;
    if (keyOrderBackground.holds === 0 && keyOrderBackground.read === null) startKeyOrderBackground();
  }, KEY_ORDER_IDLE_MS);
}

function clearKeyOrderBackgroundTimer() {
  if (keyOrderBackground.timer === null) return;
  clearTimeout(keyOrderBackground.timer);
  keyOrderBackground.timer = null;
}

/**
 * What a read between requests found: kept as an edit's read is
 * (readPrimaryKeyOrder) when the facts it started under are still the ones
 * kept, or the table noted out of order under them. dataVersion: natively,
 * the data_version a key-order read saw, which its first write checks when
 * the read ran with no transaction open (keyOrderBeforeWrite).
 */
function settleKeyOrderBackground(read, inOrder, dataVersion = null) {
  if (read.db !== db) return;
  let tables;
  try {
    tables = quietly(keyOrderTables);
  } catch {
    // Not read: the order is read again later, or by the edit.
    return;
  }
  if (tables === null || tables !== read.tables) return;
  const facts = keyOrderFacts;
  if (!inOrder) {
    if (keyOrderBackground.failed.facts !== facts) keyOrderBackground.failed = { facts, tables: new Set() };
    keyOrderBackground.failed.tables.add(read.table);
  } else {
    if (import.meta.env.DESKTOP_NATIVE_ENGINE && !read.openAtStart) {
      if (dataVersion === null) return;
      facts.provisional.set(read.table, dataVersion);
    }
    tables.add(read.table);
  }
}

/** Natively, fn as the shim's runQuietly runs it: no lock wait, and a read refused with the transaction as it was is no failed run. */
function quietly(fn) {
  return import.meta.env.DESKTOP_NATIVE_ENGINE ? db.runQuietly(fn) : fn();
}

function startKeyOrderBackground(now = false, word = false) {
  let candidate;
  let sql;
  let aggregate = false;
  try {
    candidate = quietly(() => keyOrderBackgroundCandidate(word));
    if (candidate === null) return;
    // WebAssembly, in a worker that holds the page's pending word: the key
    // order is read by the edit's own statement, in one step that a message
    // the page posts stops (keyOrderAggregateSlice), KEY_ORDER_NOW_STARTS times
    // at most; after that, and with no word, by the statement stepped in slices.
    aggregate = !import.meta.env.DESKTOP_NATIVE_ENGINE && pendingWord !== null
      && keyOrderStartsOf(candidate.table) < KEY_ORDER_NOW_STARTS;
    const heartbeat = !import.meta.env.DESKTOP_NATIVE_ENGINE && !aggregate;
    sql = quietly(() => primaryKeyOrderScanSql(candidate.table, heartbeat));
  } catch {
    // A table gone or a schema that no longer reads: an edit meets that itself.
    return;
  }
  const read = { ...candidate, db, now, word: word && candidate.intent === true, aggregate, openAtStart: connectionInTransaction() === true, controller: null, statement: null, sliceTimer: null, postedSince: null, rowsRead: 0, done: null };
  // Counted at the start: an interrupted read held the shared lock too.
  if (read.shared || now || aggregate) noteKeyOrderStart(read.table);
  if (sql === null) {
    settleKeyOrderBackground(read, false);
    scheduleKeyOrderBackground();
    return;
  }
  if (import.meta.env.DESKTOP_NATIVE_ENGINE) {
    // On the runtime's thread pool, where a request arriving interrupts it
    // (holdKeyOrderBackground) and this thread stays free meanwhile.
    read.controller = new AbortController();
    keyOrderBackground.read = read;
    read.done = db.backgroundReadAsync(sql, read.controller.signal).then(
      (rows) => {
        const first = rows[0] === undefined ? [] : Object.values(rows[0]);
        const answer = first.length === 0 ? null : Number(first[0]);
        if (keyOrderBackground.read === read) keyOrderBackground.read = null;
        if (answer === 0 || answer === 1) settleKeyOrderBackground(read, answer === 0, first[1] === undefined ? null : String(first[1]));
        if (!read.controller.signal.aborted) scheduleKeyOrderBackground();
      },
      () => {
        // Interrupted by a request: read again once the connection is idle
        // again. Failed otherwise (a statement SQLite would not run, a lock
        // another program holds): not read again under these facts, and the
        // edit or the page checks for itself.
        if (keyOrderBackground.read === read) keyOrderBackground.read = null;
        if (!read.controller.signal.aborted) settleKeyOrderBackground(read, false);
      }
    );
    return;
  }
  try {
    read.statement = db.prepare(sql);
  } catch {
    settleKeyOrderBackground(read, false);
    return;
  }
  keyOrderBackground.read = read;
  // The page counts a message for this table that would read its key order
  // next as joining this read, which then goes on to its end (countPendingMessage).
  if (aggregate && pendingWord !== null) setKeyOrderReading(pendingWord, read.table);
  scheduleKeyOrderSlice(read);
}

/**
 * WebAssembly: the next slice of read, unless one is already set: a read
 * served beside it sets one as it ends, and the slice it found waiting
 * still fires, so without this every such read added a chain of slices,
 * and a request then waited for several (9 at once after 20 page reads).
 */
function scheduleKeyOrderSlice(read) {
  if (read.sliceTimer !== null) return;
  const channel = pendingWord === null ? keyOrderSliceChannel() : null;
  if (channel !== null) {
    const now = performance.now();
    read.postedSince ??= now;
    if (now - read.postedSince < KEY_ORDER_POSTED_RUN_MS) {
      read.sliceTimer = KEY_ORDER_SLICE_POSTED;
      keyOrderSlicePosted = read;
      channel.port2.postMessage(null);
      return;
    }
    // KEY_ORDER_POSTED_RUN_MS of posted slices: this one waits for a timer.
    read.postedSince = null;
  }
  read.sliceTimer = setTimeout(() => keyOrderSlice(read), 0);
}

/**
 * WebAssembly, with no pending word: the next slice is posted on a channel of
 * the worker's own rather than set on a timer. A worker's timer set from a
 * timer waits about 6 ms (WKWebView, Chrome), so with short slices on timers
 * the read ran a small part of the time: an edit 1 s after the page's word
 * took 470 ms in WKWebView and 589 in Chrome at a million rows, and with
 * posted slices of 0.25 ms 14 and 7.9 (0.4.1: 20.5 and 17.2), with page reads
 * during the read no slower in either. That rests on the host's event loop
 * running a message the page posted before the slices posted after it. Node
 * 24's worker_threads ran 1,000 of the worker's own posted messages before
 * one of the page's, and there the longest of 20 page reads during the read
 * waited 274-287 ms.
 * So after KEY_ORDER_POSTED_RUN_MS of posted slices one slice is set on a
 * timer, with no message of the worker's waiting, and the host takes the
 * page's: there the longest waited 35-37 ms, and in WKWebView and Chrome the
 * edit and the page reads took as long as without it. With the word, a slice
 * runs up to 50 ms and yields to a message as soon as it is posted, so a timer
 * costs little.
 */
const KEY_ORDER_SLICE_POSTED = Object.freeze({ posted: true });
/** The read whose next slice is posted (scheduleKeyOrderSlice), or null. */
let keyOrderSlicePosted = null;
/** The channel slices are posted on: undefined until first asked for, null where the worker has no MessageChannel. */
let keyOrderSliceChannelMade;

function keyOrderSliceChannel() {
  if (import.meta.env.DESKTOP_NATIVE_ENGINE) return null;
  if (keyOrderSliceChannelMade === undefined) {
    keyOrderSliceChannelMade = null;
    if (typeof MessageChannel === 'function') {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        const read = keyOrderSlicePosted;
        keyOrderSlicePosted = null;
        if (read !== null && read.sliceTimer === KEY_ORDER_SLICE_POSTED) keyOrderSlice(read);
      };
      keyOrderSliceChannelMade = channel;
    }
  }
  return keyOrderSliceChannelMade;
}

/**
 * WebAssembly: one slice of a read between requests, at most
 * KEY_ORDER_SLICE_MS, while no message is being served and none the page
 * posted is waiting (pendingWord).
 */
function keyOrderSlice(read) {
  read.sliceTimer = null;
  if (keyOrderBackground.read !== read || keyOrderBackground.holds > 0) return;
  if (read.db !== db) {
    endKeyOrderSlices(read);
    return;
  }
  if (read.aggregate) {
    keyOrderAggregateSlice(read);
    return;
  }
  const word = pendingWord;
  const until = performance.now() + (word !== null ? KEY_ORDER_SLICE_MS
    : keyOrderSliceChannel() !== null ? KEY_ORDER_SLICE_POSTED_MS : KEY_ORDER_SLICE_UNWATCHED_MS);
  let inOrder = null;
  try {
    for (;;) {
      // A message the page posted is waiting: it goes first.
      if (word !== null && Atomics.load(word, 0) > 0) break;
      if (!read.statement.step()) {
        inOrder = true;
        break;
      }
      const [rowsRead, bad] = read.statement.get();
      if (Number(bad) !== 0) {
        inOrder = false;
        break;
      }
      read.rowsRead = Number(rowsRead);
      if (performance.now() >= until) break;
    }
  } catch {
    endKeyOrderSlices(read);
    settleKeyOrderBackground(read, false);
    return;
  }
  if (inOrder === null) {
    scheduleKeyOrderSlice(read);
    return;
  }
  endKeyOrderSlices(read);
  settleKeyOrderBackground(read, inOrder);
  scheduleKeyOrderBackground();
}

/**
 * WebAssembly: a read of the key order by the edit's own statement (read.aggregate),
 * stepped once under a progress handler that stops it as soon as the page has
 * posted a message (pendingWord) that does not join it: a write by key or a
 * cell's metadata read by key of this table would read it next, and the page
 * counts it apart (countPendingMessage), so the read goes on to its end and the
 * message finds it kept. A statement that only reads ends with the
 * transaction as it was. The message goes first, and the read starts again
 * from the beginning as it ends (keyOrderBackground.restartNow), while the
 * table has starts left; else it waits for the connection to be idle, and is
 * then the read stepped in slices.
 */
function keyOrderAggregateSlice(read) {
  const word = pendingWord;
  let stopped = false;
  let row;
  let failed = false;
  setProgressHandler(() => {
    if (word === null || !messageWaitingThatStopsKeyOrderRead(word)) return false;
    stopped = true;
    return true;
  });
  try {
    row = read.statement.step() ? read.statement.get() : undefined;
  } catch {
    failed = !stopped;
  } finally {
    setProgressHandler(null);
  }
  endKeyOrderSlices(read);
  if (stopped) {
    if (keyOrderStartsOf(read.table) < KEY_ORDER_NOW_STARTS) keyOrderBackground.restartNow = true;
    return;
  }
  settleKeyOrderBackground(read, !failed && row !== undefined && Number(row[0]) === 0);
  scheduleKeyOrderBackground();
}

/** WebAssembly: frees a read between requests (its statement), finished or not. */
function endKeyOrderSlices(read) {
  if (keyOrderBackground.read === read) keyOrderBackground.read = null;
  if (read.aggregate && pendingWord !== null) setKeyOrderReading(pendingWord, null);
  if (read.sliceTimer !== null) {
    // A posted slice cannot be taken back: it finds the read freed and runs nothing.
    if (read.sliceTimer !== KEY_ORDER_SLICE_POSTED) clearTimeout(read.sliceTimer);
    read.sliceTimer = null;
  }
  if (keyOrderSlicePosted === read) keyOrderSlicePosted = null;
  try {
    if (read.db === db) read.statement?.free();
  } catch {
    // A statement its database freed on close.
  }
}

/**
 * Before a request (content: its rpc content) is served:
 * no read between requests starts, and the one under way stops, unless the
 * request joins it (keyOrderReadJoinedBy). Natively it is interrupted, and
 * the promise this answers settles once it has stopped (the connection
 * refuses every other call while it runs on the thread pool); a request that
 * joins it waits the same way for it to end, and finds what it read kept. On
 * WebAssembly it stays prepared across the reads that may run beside it
 * (KEY_ORDER_BACKGROUND_COEXISTS; the page's word for another table is not
 * one of them) and across a request that joins it, whose first write to main
 * steps it to its end (keyOrderSlicesBeforeWrite); it is freed before
 * anything else, and nothing is awaited.
 */
function holdKeyOrderBackground(handler, content) {
  keyOrderBackground.holds += 1;
  clearKeyOrderBackgroundTimer();
  const read = keyOrderBackground.read;
  if (read === null) return undefined;
  const joined = keyOrderReadJoinedBy(read, content);
  if (import.meta.env.DESKTOP_NATIVE_ENGINE) {
    if (!joined) {
      // A read started at once and stopped by this request starts again as
      // soon as the request ends, while the table has starts left (in WAL
      // mode, in a transaction that holds work, or the word's read:
      // keyOrderBackgroundCandidate).
      if (read.now && keyOrderStartsOf(read.table) < KEY_ORDER_NOW_STARTS) {
        keyOrderBackground.restartNow = true;
        keyOrderBackground.restartWord ||= read.word;
      }
      read.controller.abort();
    }
    return read.done;
  }
  const coexists = handler === startKeyOrderRead
    ? Array.isArray(content?.payload) && content.payload[0] === read.table
    : KEY_ORDER_BACKGROUND_COEXISTS.has(handler);
  if (!coexists && !joined) endKeyOrderSlices(read);
  return undefined;
}

/**
 * After a request: the read stopped for it goes on, the read of the table the
 * page said is about to be edited (startKeyOrderRead), or whose first page it
 * showed (noteKeyOrderFirstShown), starts at once, or the next one starts once
 * the connection is idle.
 */
function releaseKeyOrderBackground() {
  keyOrderBackground.holds = Math.max(0, keyOrderBackground.holds - 1);
  if (keyOrderBackground.holds > 0) return;
  afterKeyOrderRequest();
}

/** What releaseKeyOrderBackground does once no request holds the background read. */
function afterKeyOrderRequest() {
  const read = keyOrderBackground.read;
  if (read !== null && !import.meta.env.DESKTOP_NATIVE_ENGINE) {
    scheduleKeyOrderSlice(read);
    return;
  }
  if (read === null && (keyOrderIntent.now || keyOrderFirstShown.now || keyOrderBackground.restartNow)) {
    // The page's word, or its read started again, which alone start a read
    // natively under a rollback journal with no transaction open
    // (keyOrderBackgroundCandidate).
    const word = keyOrderIntent.now || keyOrderBackground.restartWord;
    keyOrderIntent.now = false;
    keyOrderFirstShown.now = false;
    keyOrderBackground.restartNow = false;
    keyOrderBackground.restartWord = false;
    startKeyOrderBackground(true, word);
    return;
  }
  scheduleKeyOrderBackground();
}

/**
 * Natively, the page's word for the table whose key order is being read now
 * (startKeyOrderRead), answered here, before the frame chain would stop that
 * read: the read goes on, joined as the page's, and the connection, which
 * refuses every call while the read runs on the thread pool, is not touched.
 * False for any other frame, which is then served as usual, a malformed one
 * refused there.
 */
function answerKeyOrderIntentWhileReading(content) {
  const read = keyOrderBackground.read;
  if (read === null || read.db !== db || content?.kind !== 'invoke'
    || content.targetMethod !== 'startKeyOrderRead' || content.inSession !== undefined || content.payloadTransfer !== undefined) return false;
  const { messageId, payload } = content;
  if (typeof messageId !== 'string' || messageId.length === 0 || messageId.length > 256) return false;
  if (!Array.isArray(payload) || payload.length !== 1 || payload[0] !== read.table) return false;
  noteKeyOrderIntent(read.table);
  self.postMessage({ channel: 'rpc', content: { kind: 'response', messageId, success: true, data: true } });
  return true;
}

if (import.meta.env.DESKTOP_NATIVE_ENGINE) {
  // core/native/native-host.js holds it around every frame (content: the
  // frame's rpc content) and before the exit's close, where the connection is
  // used outside the worker's methods.
  self.__sqliteExplorerHoldBackground = (content) => holdKeyOrderBackground(null, content);
  self.__sqliteExplorerReleaseBackground = releaseKeyOrderBackground;
  // Nothing watched, read, scheduled or about to start: a frame then needs no
  // hold, and its release only if it left something to start or schedule
  // (a first page of a WITHOUT ROWID table: native-host.js asks again as the
  // frame ends).
  self.__sqliteExplorerBackgroundIdle = () => keyOrderWatched.length === 0 && keyOrderBackground.read === null
    && keyOrderBackground.timer === null && keyOrderBackground.holds === 0 && !keyOrderBackground.restartNow
    && !keyOrderIntent.now && !keyOrderFirstShown.now;
  // The end of a frame dispatched with no hold that left something to start or
  // schedule: what a release does, with no hold to give back.
  self.__sqliteExplorerAfterIdleFrame = () => {
    if (keyOrderBackground.holds === 0) afterKeyOrderRequest();
  };
  self.__sqliteExplorerAnswerKeyOrderIntent = answerKeyOrderIntentWhileReading;
}

/**
 * Whether SQLite runs sql through any index but a WITHOUT ROWID table's own
 * key b-tree: EXPLAIN QUERY PLAN names each index a plan uses ("USING INDEX
 * x", "USING COVERING INDEX x", an automatic one) and the key b-tree as
 * "USING PRIMARY KEY" or a bare SCAN. A plan it cannot read counts as one.
 */
function statementReadsAnIndex(sql, params) {
  const plan = db.exec('EXPLAIN QUERY PLAN ' + sql, params)[0]?.values ?? [];
  return plan.length === 0 || plan.some(row => typeof row[3] !== 'string' || /\bINDEX\b/.test(row[3]));
}

/**
 * The rows of a WITHOUT ROWID page (rows: remapPrimaryKeyContainment's, a
 * record id first, minted from identityRows, whose columns are sourceColumns)
 * whose key the table's key b-tree does not hold exactly as the page read it. The grid can read a page through a covering index, and a crafted
 * file's index can list a row the table does not have under a key only
 * another spelling of is stored: the row an edit finds, by the key's
 * comparison, is not the row shown. Such a row is made
 * read-only (cell-containment.ts UNHELD_PRIMARY_KEY_REASON). In a sound file
 * every index holds a copy of its row's values, so every key read is held.
 * held: an array, rowIndex -> whether it is (undefined: not asked yet),
 * filled for the editable rows not yet asked, one statement for them all
 * (engine-history.js unheldKeys). realTexts: natively, where the page read
 * each REAL's SQLite text, {texts: normalizeIntegerRowsForTransport's
 * exactIntegerTexts, offset: the identity rows' columns before the value
 * rows'}; undefined otherwise. Answers the rows found not held.
 */
function unheldKeyRowsOf(table, identity, sourceColumns, identityRows, rows, held, realTexts) {
  const asked = [];
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const recordId = rows[rowIndex][0];
    if (held[rowIndex] === undefined && isPrimaryKeyRecordId(recordId) && !isReadOnlyPrimaryKeyRecordId(recordId)) asked.push(rowIndex);
  }
  if (asked.length > 0) {
    const keyIndex = primaryKeyIndexName(table);
    // The members of each editable row's record id, from the values it was
    // minted from (remapPrimaryKeyContainment), tagged as an edit's. The
    // native engine reads an INTEGER below 2^53 as a number, as it reads a
    // REAL; where the page read each REAL's SQLite text (realTexts), an
    // integral number with none is an INTEGER: SQLite writes every REAL that
    // holds an integer with a decimal point or an exponent, which String()
    // never does, so the transport kept that text (normalizeIntegerRowsForTransport).
    const keyColumns = identity.columns.map(column => sourceColumns.indexOf(column.identifier));
    const ids = JSON.stringify(asked.map(rowIndex => {
      const members = [];
      for (const column of keyColumns) {
        const at = members.length;
        const value = identityRows[rowIndex][column];
        pushKeyMemberValue(members, realTexts !== undefined && typeof value === 'number' && Number.isInteger(value)
          && realTexts.texts[rowIndex]?.[column - realTexts.offset] === undefined ? BigInt(value) : value);
        while (members.length < at + 3) members.push(null);
      }
      return members;
    }));
    // A WITHOUT ROWID table always has its key index; without one, no row is held.
    const missing = keyIndex === null
      ? asked.map((_, seq) => seq)
      : engineHistory.unheldKeys({ ids }, { table, identity, keyIndex, classesRead: realTexts !== undefined });
    for (const rowIndex of asked) held[rowIndex] = true;
    for (const seq of missing) held[asked[seq]] = false;
  }
  const unheld = new Set();
  for (let rowIndex = 0; rowIndex < held.length; rowIndex++) if (held[rowIndex] === false) unheld.add(rowIndex);
  return unheld;
}

/**
 * The write lock, natively, before the key-order read of a write by key in an
 * open transaction. The read covers the whole table (36 ms at a million rows)
 * and the write comes after it; in a transaction that holds no write lock yet
 * (the session's deferred BEGIN, or one the console began, which the change
 * adopts), another program's commit during the read left the write unable to
 * take the lock: SQLITE_BUSY_SNAPSHOT in WAL mode, SQLITE_BUSY with no
 * busy-handler retry under a rollback journal, where SQLite gives a
 * transaction that has already read no wait. So the lock is taken first, by a
 * statement that takes it and writes nothing: a DELETE whose WHERE is false
 * opens main for writing (RESERVED, or WAL's write lock) and deletes no row,
 * so no trigger or foreign-key action runs, total_changes(), schema_version
 * and the file stay as they were (measured on SQLite 3.54.1, WAL and
 * rollback journal; changes() reads 0 after it, before the write's own
 * statement sets it), and in a transaction that already holds the lock it
 * changes nothing. It runs where the change's first write would
 * (keyOrderBeforeWrite), after the change's own reads, so it meets a lock
 * another program holds as that write did: at once, with no wait.
 *
 * Refused (another program's lock, query_only, a defensive-mode shadow table,
 * a trigger that no longer compiles), the change goes on as it did before
 * this lock: the read, then the write, which meets the lock or the refusal in
 * its own words. A write that then goes through means no other program
 * committed during the read: in WAL mode the transaction's snapshot is older
 * than such a commit and SQLite refuses the write (SQLITE_BUSY_SNAPSHOT); under
 * a rollback journal the read's shared lock keeps every commit out until the
 * transaction ends. Not for a read by key, nor outside a transaction, nor on
 * WebAssembly, whose file no other program writes.
 *
 * A lock refused because the transaction's snapshot is already older than
 * another program's commit (SQLITE_BUSY_SNAPSHOT) leaves no write of this
 * transaction able to go through, so that change could be refused here, before
 * the read. The runtime reports primary result codes only: that refusal
 * and a lock another program holds now both arrive as SQLITE_BUSY, the same
 * text, and data_version does not move inside the transaction (probed on
 * SQLite 3.54.1 and 3.55.0, two connections on one WAL file). Telling them apart needs
 * extended result codes in the runtime's next reship.
 */
function lockBeforeKeyOrderScan(table) {
  if (!import.meta.env.DESKTOP_NATIVE_ENGINE || connectionInTransaction() !== true) return false;
  try {
    db.run('DELETE FROM ' + escapeMainIdentifier(table) + ' WHERE 0', []);
    return true;
  } catch {
    // The read and the write go on as without the lock (above).
    return false;
  }
}

/**
 * The key-order reads the writes by key of the running message still owe:
 * table -> action, read by keyOrderBeforeWrite. Emptied as each message
 * arrives and ends.
 */
const keyOrderOwed = new Map();

/**
 * Refuses action (a verb phrase naming what was asked: 'update', 'delete
 * from', ...) on a WITHOUT ROWID table whose key b-tree is not strictly in
 * order; nothing for a rowid table. write: whether a write by key follows,
 * false for a read by key. A write's read waits for its first write to main
 * (keyOrderBeforeWrite), so every refusal that comes before that write (a
 * trigger guard, an oversized cell, a missing row, the undo budget) is met
 * with nothing locked and nothing read, as 0.4.1 met it.
 */
function assertPrimaryKeyOrder(table, identity, action, write) {
  if (identity.kind !== 'primaryKey') return;
  const tables = keyOrderTables();
  // A key order read with no transaction open is checked at the first write
  // it serves (keyOrderBeforeWrite); a read by key takes it as kept.
  if (tables?.has(table) && !(write === true && keyOrderFacts.provisional.has(table))) return;
  if (write === true) {
    if (!keyOrderOwed.has(table)) keyOrderOwed.set(table, action);
    return;
  }
  // On WebAssembly a read of this table's key order between requests may be
  // part way through (it runs beside reads by key): it is read to its end.
  if (keyOrderSlicesFinishedFor(table) && keyOrderTables()?.has(table)) return;
  readPrimaryKeyOrder(table, action, keyOrderTables(), connectionInTransaction() === true && transactionHoldsWork);
}

/**
 * Right before the first write to main of a message that writes by key: the
 * key-order reads it owes (assertPrimaryKeyOrder), each after the write lock
 * (lockBeforeKeyOrderScan). Every write to main on those paths calls it first:
 * worker.js's own and engine-history.js's (its beforeMainWrite).
 *
 * A key order read with no transaction open (natively: a read between
 * requests, startKeyOrderRead's included, or a read by key in autocommit) saw
 * the file as it was then, not as the write finds it. It holds for the write
 * when the write lock is taken and the connection's data_version is still
 * the one it was read under, so no other program committed since; otherwise
 * it is read again, under the lock. Once it held for a write it is kept as an
 * edit's own read is. (data_version does not move for this connection's own
 * commits, nor for the lock's DELETE; it moves for another connection's
 * commit and, in WAL mode, for its checkpoint, measured on SQLite 3.54.1.)
 */
function keyOrderBeforeWrite() {
  keyOrderSlicesBeforeWrite();
  if (keyOrderOwed.size === 0) return;
  const owed = [...keyOrderOwed];
  keyOrderOwed.clear();
  for (const [table, action] of owed) {
    const tables = keyOrderTables();
    const facts = keyOrderFacts;
    const readAt = tables !== null ? facts.provisional.get(table) : undefined;
    if (tables?.has(table) && readAt === undefined) continue;
    const locked = lockBeforeKeyOrderScan(table);
    if (readAt !== undefined) {
      if (locked && db.dataVersion() === readAt) {
        facts.provisional.delete(table);
        continue;
      }
      // Read again: what is kept now is the rest, under the same versions. A
      // new set, so what a message knew on entry (keyOrderOnEntry) stays as it was.
      const other = (name) => name !== table;
      keyOrderFacts = {
        ...facts,
        tables: new Set([...facts.tables].filter(other)),
        provisional: new Map([...facts.provisional].filter(([name]) => other(name)))
      };
    }
    readPrimaryKeyOrder(table, action, keyOrderTables(), locked || (connectionInTransaction() === true && transactionHoldsWork));
  }
}

/**
 * WebAssembly, before a write to main: the read between requests a request
 * joined (holdKeyOrderBackground) is stepped to its end when it reads the key
 * order of a table this write owes, and kept as it would have been between
 * requests; any other read still prepared is freed, so no write reaches main
 * beside it. Nothing but reads ran on the connection since it began.
 */
/**
 * WebAssembly: a read by key of table while its key order is being read
 * between requests steps that read to its end and settles it, rather than
 * read the table again. True when it did.
 */
function keyOrderSlicesFinishedFor(table) {
  const read = keyOrderBackground.read;
  if (import.meta.env.DESKTOP_NATIVE_ENGINE || read === null || read.statement === null
    || read.db !== db || read.table !== table) return false;
  const inOrder = keyOrderSlicesToEnd(read);
  if (inOrder !== null) settleKeyOrderBackground(read, inOrder);
  return true;
}

/**
 * WebAssembly: what the read stepped in slices costs a row against the
 * statement an edit runs (primaryKeyOrderScanSql's heartbeat form against
 * the runtime library's aggregate, stepped to the end in sql.js: 1.27 s
 * against 0.056 s of CPU at a million rows, medians of 10, a TEXT key; 28
 * times for an INTEGER one), rounded up: a cost set too high frees a read nearly done and the
 * request reads the table, one aggregate read, where one set too low steps
 * the rest of a read just begun.
 */
const KEY_ORDER_HEARTBEAT_COST = 23;

/**
 * WebAssembly: steps read's statement to its end and frees it; whether the
 * table is in order, or null when it was not read. A read that has less than
 * KEY_ORDER_HEARTBEAT_COST times cheaper left to step than a read of the whole
 * table by the request's own statement is freed unread instead (null), and
 * the request reads it itself: a read just begun cost about 23 times what
 * that would.
 */
function keyOrderSlicesToEnd(read) {
  if (read.rowsRead === 0 || !keyOrderSlicesWorthEnding(read)) {
    endKeyOrderSlices(read);
    return null;
  }
  let inOrder = null;
  try {
    for (;;) {
      if (!read.statement.step()) {
        inOrder = true;
        break;
      }
      if (Number(read.statement.get()[1]) !== 0) {
        inOrder = false;
        break;
      }
    }
  } catch {
    // Not read: the request reads it itself.
  }
  endKeyOrderSlices(read);
  return inOrder;
}

/** WebAssembly: whether stepping read to its end costs less than a read of the whole table by a request's own statement. */
function keyOrderSlicesWorthEnding(read) {
  try {
    // A count walks the table's pages without reading a row: about 1.5 ms at a million rows.
    const rows = Number(db.exec('SELECT count(*) FROM ' + escapeMainIdentifier(read.table))[0]?.values?.[0]?.[0]);
    return Number.isFinite(rows) && (rows - read.rowsRead) * KEY_ORDER_HEARTBEAT_COST <= rows;
  } catch {
    return false;
  }
}

function keyOrderSlicesBeforeWrite() {
  const read = keyOrderBackground.read;
  if (import.meta.env.DESKTOP_NATIVE_ENGINE || read === null || read.statement === null) return;
  if (read.db !== db || !keyOrderOwed.has(read.table)) {
    endKeyOrderSlices(read);
    return;
  }
  const inOrder = keyOrderSlicesToEnd(read);
  if (inOrder !== null) settleKeyOrderBackground(read, inOrder);
}

/**
 * Reads main.table's key order and keeps it (tables: keyOrderTables' set), or
 * refuses action. underLock: natively, whether this connection holds the write
 * lock, so no other program can commit before this transaction ends; a key
 * order read without it is checked at the first write it serves
 * (keyOrderBeforeWrite).
 */
function readPrimaryKeyOrder(table, action, tables, underLock) {
  const order = primaryKeyOrder(table);
  if (!order.inOrder) {
    throw new Error(
      `Cannot ${action} ${table}: its rows are not in primary-key order (PRAGMA integrity_check reports "row not in PRIMARY KEY order for ${table}"), so SQLite could find another row than the one named.`
    );
  }
  if (tables && keyOrderFacts?.tables === tables) {
    if (import.meta.env.DESKTOP_NATIVE_ENGINE && !underLock) keyOrderFacts.provisional.set(table, order.dataVersion);
    else keyOrderFacts.provisional.delete(table);
    tables.add(table);
  }
}

const engineHistory = createEngineHistory({
  nativeEngine: Boolean(import.meta.env.DESKTOP_NATIVE_ENGINE),
  // Unset in the app: engine-history.js's SMALL_ENTRY_LIMIT. A test sets it
  // on the worker's global before loading it, to run its cases through the
  // shared small-entry tables (a large limit) or none of them (0).
  smallEntryLimit: self.__sqliteExplorerHistorySmallEntryLimit,
  statements: createHistoryStatementCache,
  rowIdAliasColumn: factRowIdAliasColumn,
  insertableColumns: factInsertableColumnNames,
  keptRowIds: ids => encodeRowIds(ids.map(([value]) => decodeKeptCellValue(JSON.parse(value)))).ids,
  changes: readChangesCount,
  savepoint: createViewSavepointName,
  rollbackSavepoint: safeRollbackSavepoint,
  runSingleStatement,
  setBasedUpdateAllowed,
  assertUpdateHasNoTargetTableTriggerWrites,
  checkUpdateProgram: factCheckUpdateProgram,
  assertMutationHasNoUntrackedPrograms: factAssertMutationHasNoUntrackedPrograms,
  assertNoTempShadow,
  // One statement, our own text: a savepoint's RELEASE (prepareSingleStatement's
  // second compile guards text a caller hands in, which this never is).
  run: (sql) => db.run(sql),
  inTransaction: () => connectionInTransaction(),
  // Right before each write to main: the key-order read a write by key owes.
  beforeMainWrite: keyOrderBeforeWrite
});

/** A value of the request's tagged encoding as JavaScript (a key move's budget and the JSON-merge path only). */
function decodeHistoryValueForJs(element, at, textEncoding) {
  const tag = element[at];
  switch (tag) {
    case HISTORY_VALUE_TAG.NULL: return null;
    case HISTORY_VALUE_TAG.INTEGER: {
      const raw = element[at + 1];
      if (typeof raw === 'number' && Number.isSafeInteger(raw)) return raw;
      if (typeof raw !== 'string' || !/^-?\d+$/.test(raw)) throw new Error('Invalid INTEGER in a history request');
      const big = BigInt(raw);
      return Number.isSafeInteger(Number(big)) ? Number(big) : big;
    }
    case HISTORY_VALUE_TAG.REAL: {
      const m = element[at + 1];
      const e = element[at + 2];
      if (!Number.isSafeInteger(m) || !Number.isSafeInteger(e) || e < -1074 || e > 1023) throw new Error('Invalid REAL in a history request');
      // Two steps below 2^-1000, where 2^e alone is subnormal and m * 2^e would round twice.
      return e < -1000 ? (m * 2 ** (e + 100)) * 2 ** -100 : m * 2 ** e;
    }
    case HISTORY_VALUE_TAG.NEG_ZERO: return import.meta.env.DESKTOP_NATIVE_ENGINE ? -0 : 0;
    case HISTORY_VALUE_TAG.POS_INF: return Infinity;
    case HISTORY_VALUE_TAG.NEG_INF: return -Infinity;
    case HISTORY_VALUE_TAG.TEXT:
      if (typeof element[at + 1] !== 'string') throw new Error('Invalid TEXT in a history request');
      return element[at + 1];
    case HISTORY_VALUE_TAG.TEXT_BYTES:
      return createCellTextDecoder(textEncoding).decode(hexToBytesForHistory(element[at + 1]));
    case HISTORY_VALUE_TAG.BLOB: return hexToBytesForHistory(element[at + 1]);
    default: throw new Error('Invalid value tag in a history request');
  }
}

function hexToBytesForHistory(text) {
  if (typeof text !== 'string' || text.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(text)) {
    throw new Error('Invalid hex in a history request');
  }
  const bytes = new Uint8Array(text.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

/** The request's cells as CellUpdate objects (a WITHOUT ROWID key re-encoded as its record id). */
function decodeCellEditsForJs(request, identity, textEncoding) {
  const edits = JSON.parse(request.edits);
  if (!Array.isArray(edits)) throw new Error('A batch edit request must carry an array of edits');
  return edits.map(element => {
    if (!Array.isArray(element) || !Number.isSafeInteger(element[1])) throw new Error('Invalid edit in a batch edit request');
    let rowId;
    if (identity.kind === 'rowid') {
      rowId = typeof element[0] === 'number' ? element[0] : validateRowId(decodeHistoryValueForJs(element[0], 0, textEncoding));
    } else {
      const members = element[0];
      if (!Array.isArray(members) || members.length !== identity.columns.length) throw new Error('Invalid key in a batch edit request');
      rowId = encodePrimaryKeyRecordId(identity.columns, members.map(member => {
        const value = decodeHistoryValueForJs(member, 0, textEncoding);
        return member[0] === HISTORY_VALUE_TAG.INTEGER ? BigInt(value) : value;
      }));
    }
    return {
      rowId,
      column: request.columns[element[1]],
      value: decodeHistoryValueForJs(element, 2, textEncoding),
      operation: element[5] === 1 ? 'json_patch' : 'set'
    };
  });
}

function assertHistoryEditRequest(request) {
  const { columns, edits, n, identity } = request;
  if (!Array.isArray(columns) || columns.length === 0 || columns.length > SQLITE_MAX_RESULT_COLUMNS) {
    throw new Error('A batch edit request must name between 1 and 2000 columns');
  }
  columns.forEach(column => assertUsableSqlIdentifier(column, 'Column name'));
  if (new Set(columns.map(foldSqliteIdentifier)).size !== columns.length) {
    throw new Error('A batch edit request names a column twice');
  }
  if (typeof edits !== 'string') throw new Error('A batch edit request must carry its edits as JSON text');
  if (!Number.isSafeInteger(n) || n < 1) throw new Error('A batch edit request must count its cells');
  if (identity !== 'rowid' && identity !== 'primaryKey') throw new Error('A batch edit request must name its identity kind');
}

/**
 * A main table's declared column types, looked up by name as SQLite folds
 * identifiers (ASCII only, foldSqliteIdentifier); undefined for a name the
 * table does not declare, which the edit then reads back as it stored it.
 */
function declaredColumnTypes(table) {
  const types = readDeclaredColumnTypes(table);
  return (column) => types.get(foldSqliteIdentifier(column));
}

function readDeclaredColumnTypes(table) {
  // A STRICT table's ANY column has no affinity and keeps every value as it is
  // sent (stricttables.html); in any other table the name ANY gives NUMERIC.
  // It reads here as no declared type. Whether the table is STRICT is asked
  // only for a column declared ANY.
  const result = db.exec(
    "SELECT x.name, CASE WHEN upper(x.type) = 'ANY' AND " +
    "(SELECT l.strict FROM pragma.pragma_table_list(?1) AS l WHERE l.schema = 'main') THEN '' ELSE x.type END " +
    "FROM pragma.pragma_table_xinfo(?1, 'main') AS x",
    [table]
  );
  return new Map((result[0]?.values ?? []).map(([name, type]) => [foldSqliteIdentifier(String(name)), String(type ?? '')]));
}

/**
 * The key a WITHOUT ROWID request's identities name, held to the table's
 * declared key: the members travel by position (history-codec.ts), so a
 * request that names other columns, or the same in another order, is refused
 * as decodeDeclaredPrimaryKeyRecordId refused such a record id.
 */
function assertRequestNamesTheDeclaredKey(request, identity) {
  const expected = identity.columns.map(column => column.identifier);
  const named = request.keyColumns;
  if (!Array.isArray(named) || named.length !== expected.length || named.some((column, index) => column !== expected[index])) {
    throw new Error(`Primary-key identity columns do not match the declared key (${expected.join(', ')})`);
  }
}

/** The byte-faithful key projection (cell-containment.ts), over a table alias. */
function aliasedKeyProjection(identity, alias) {
  const columns = identity.columns.map(column => alias + '.' + escapeIdentifier(column.identifier));
  return [
    ...columns,
    ...columns.map(column => "CASE WHEN typeof(" + column + ") = 'text' THEN CAST(" + column + ' AS BLOB) END')
  ].join(', ');
}

/**
 * The differences of the last questions about changed rows, by the id their
 * refusal carries: the user's "Go on anyway" names one, and goes over those
 * differences alone. A commit since, which made others, is asked about again.
 */
const rowQuestions = new Map();
const MAX_ROW_QUESTIONS = 8;
let lastRowQuestion = 0;
/** Columns one read of refuseChangedRows takes: a statement answers SQLITE_MAX_RESULT_COLUMNS at most. */
const COMPARED_COLUMNS = 400;

/**
 * Refuses a change whose rows no longer hold what its page showed, natively
 * (src/core/shown-rows.ts; WebAssembly edits its own copy of the file). Another
 * program can delete, reload or renumber rows while a page is on screen (VACUUM
 * gives the rows of a table with no index new rowids, and a deleted last rowid
 * is given out again), and an identity then names another row. `page` is the
 * request's: absent, nothing is held to anything. Only where data_version is
 * not the one the rows were read under are they read; that alone refuses
 * nothing but a request without the shown rows, as any commit in any table
 * moves it.
 *
 * Called inside the change's savepoint, before anything else of it. Reading
 * data_version fixes the snapshot everything after it reads. A write that then
 * goes through means no other program committed since: SQLite refuses one from
 * an older snapshot, and under a rollback journal the read keeps every other
 * commit out. Answers the version the change is made under.
 */
function refuseChangedRows(table, identity, page, targetsJson, editedColumns) {
  if (!import.meta.env.DESKTOP_NATIVE_ENGINE || page === undefined) return undefined;
  const { readAt, rows, anyway } = assertShownRowsRequest(page);
  const version = fileVersion();
  if (readAt === version) return version;
  if (rows === undefined) throw new ShownRowsNeededError();
  const answered = rowQuestions.get(anyway);
  const found = compareWithShown(table, identity, {
    page,
    targets: JSON.parse(targetsJson()),
    editedColumns,
    accepted: answered?.table === table ? answered.differences : undefined
  });
  if (found === null) return version;
  const { differences, ...description } = found;
  const question = ++lastRowQuestion;
  rowQuestions.set(question, { table, differences });
  if (rowQuestions.size > MAX_ROW_QUESTIONS) rowQuestions.delete(rowQuestions.keys().next().value);
  throw new RowsChangedError({ question, ...description });
}

/**
 * Refuses an undo or a redo of a cell edit whose rows are other ones now, as
 * a changed cell is refused. The history compares the edited cells itself, but
 * a row that got the identity since can hold the same there. `page` is what
 * the edit's page showed of its rows and the version the edit was made under
 * (desktop-host.js replayPayload); absent, the edited cells alone decide.
 * Called inside the replay's savepoint, before it writes. More than half of
 * the other columns must differ, as for an edit. The user's own later edits of
 * the row are undone before this one, so it holds what was shown then, but for
 * columns that follow other cells, which are left out: the generated ones, and
 * a foreign key that is updated with its parent, which can come back spelled
 * as the parent is.
 */
function refuseReplayOnOtherRows(table, identity, page, columns) {
  if (!import.meta.env.DESKTOP_NATIVE_ENGINE || page === undefined) return;
  const { readAt, rows } = assertShownRowsRequest(page);
  if (rows === undefined) throw new Error('An undo or a redo was sent without the rows it is held to');
  if (readAt === fileVersion()) return;
  const leftOut = new Set(columns.map(foldSqliteIdentifier));
  const stored = new Set(factInsertableColumnNames(table).map(foldSqliteIdentifier));
  const declaredTypeOf = factDeclaredColumnTypes(table);
  for (const [column] of db.exec("SELECT \"from\" FROM pragma.pragma_foreign_key_list(?1, 'main') WHERE on_update = 'CASCADE'", [table])[0]?.values ?? []) {
    leftOut.add(foldSqliteIdentifier(column));
  }
  const isLeftOut = (column) => leftOut.has(foldSqliteIdentifier(column))
    || (!stored.has(foldSqliteIdentifier(column)) && declaredTypeOf(column) !== undefined);
  if (compareWithShown(table, identity, { page, editedColumns: [], isLeftOut }) !== null) throw new RowHistoryConflictError(table);
}

/** differencesFromShown (src/core/shown-rows.ts) against the rows stored in `table`, the identity left out. */
function compareWithShown(table, identity, { isLeftOut, ...comparison }) {
  const aliasColumn = identity.kind === 'rowid' ? factRowIdAliasColumn(table) : undefined;
  const declaredTypeOf = factDeclaredColumnTypes(table);
  return differencesFromShown({
    ...comparison,
    isLeftOut: (column) => (identity.kind === 'rowid'
      ? aliasColumn !== undefined && sqliteIdentifiersEqual(column, aliasColumn)
      : identity.columns.some(key => sqliteIdentifiersEqual(key.identifier, column))) || isLeftOut?.(column) === true,
    foldName: foldSqliteIdentifier,
    decode: (element) => decodeHistoryValueForJs(element, 0),
    read: (idsJson, columns, maxUnits, starts) => {
      // Of bytes only the start the page shows is read, and a text longer than every shown one is another: neither is copied out.
      const selects = columns.map((column, at) => {
        if (declaredTypeOf(column) === undefined) return [];
        const cell = 't.' + escapeIdentifier(column);
        const value = "CASE typeof(" + cell + ") WHEN 'blob' THEN x'' WHEN 'text' THEN CASE WHEN octet_length(" + cell + ") > ?2 THEN x'00' ELSE " +
          cell + ' END ELSE ' + cell + ' END';
        const start = starts[at];
        if (start === undefined) return [value];
        // Numbers differencesFromShown measured.
        const isBytes = "typeof(" + cell + ") IN ('blob', 'text')";
        return [
          value,
          'CASE WHEN ' + isBytes + ' THEN octet_length(' + cell + ') END',
          'CASE WHEN ' + isBytes + ' THEN lower(hex(substr(CAST(' + cell + ' AS BLOB), 1, ' + start.bytes + '))) END',
          "CASE typeof(" + cell + ") WHEN 'text' THEN substr(" + cell + ', 1, ' + start.characters + ') END'
        ];
      });
      const stored = new Map();
      for (let from = 0; from === 0 || from < columns.length; from += COMPARED_COLUMNS) {
        const part = selects.slice(from, from + COMPARED_COLUMNS);
        for (const [seq, ...values] of engineHistory.readNamedRows(table, identity, idsJson, part.flat(), 3 * maxUnits)) {
          const row = stored.get(Number(seq)) ?? [Number(seq)];
          let next = 0;
          for (const { length } of part) {
            const [value, bytes, hex, text] = values.slice(next, next + length);
            next += length;
            row.push(length > 1 ? { value, bytes: Number(bytes ?? 0), hex, text } : value);
          }
          stored.set(Number(seq), row);
        }
      }
      return [...stored.values()];
    }
  });
}

/**
 * Ends the session transaction a refused change was sent in, when it holds
 * nothing: core/native/native-host.js withSessionState, as the refusal is sent
 * and past the reply savepoint. Left open, it would keep reading the file as it
 * was, keep a lock the refused statement took, and under a rollback journal keep
 * other programs from committing, with nothing for the user to save. True when
 * ended, which the answer tells the host: nothing went with it. Never the
 * transaction of a cell read session, which its close ends.
 */
function endEmptyTransaction() {
  if (connectionInTransaction() !== true || transactionHoldsWork || transactionMayHoldMore || activeCellReadSession) return false;
  // Nothing was written in it, so the key order kept so far holds after it, as after a COMMIT.
  const keyOrder = keyOrderOnEntry(updateCellBatch);
  try {
    db.run('ROLLBACK');
  } catch (error) {
    console.error('[Worker] Could not end the empty session transaction:', getErrorMessage(error));
    return false;
  }
  if (keyOrder !== null) keepKeyOrderFrom(keyOrder, false);
  keptChanges?.heldNothing();
  settleHistoryDrops('endEmptyTransaction');
  return true;
}

if (import.meta.env.DESKTOP_NATIVE_ENGINE) {
  self.__sqliteExplorerEndEmptyTransaction = endEmptyTransaction;
  // Behind a console run, which core/native/native-host.js runConsoleInFrame knows to have left nothing in it.
  self.__sqliteExplorerEndConsoleTransaction = (by) => {
    try {
      endUnusedTransaction((sql) => db.run(sql), () => connectionInTransaction() !== false, by);
      keptChanges.heldNothing();
    } catch (error) {
      // Rolled back, with what the run did in TEMP.
      keyOrderEpoch += 1;
      settleHistoryDrops('a console run');
      throw error;
    }
  };
}

/**
 * Ends the session transaction when an undo or a redo has left nothing in it:
 * every entry made, undone and redone in it is back where the transaction found
 * it, and nothing else ran in it (transactionHistory). Left open, it would keep
 * other programs from writing, and after a refused Save under a rollback
 * journal from reading, with nothing for the user to save. By ROLLBACK, never
 * COMMIT: the file is as it was saved. TEMP goes back with it, so the history of
 * the entries made in the transaction, which a redo needs, is written again
 * after: from the copy beside the connection (kept-changes.js), or, for one that
 * is not in it, as it was read before. That runs under no more than a read lock on
 * the file (SQLite takes one for json_each, and to read a schema again).
 *
 * Answers null when the transaction stays open, also where that history is too
 * large to carry or would not come back exactly. Else what the answer tells the
 * host: no transaction is open, and historyLost when the history could not be
 * written again, none of it (another program kept the file locked past the lock
 * wait right after the ROLLBACK, or memory was full).
 */
function endUndoneTransaction() {
  if (connectionInTransaction() !== true || activeCellReadSession || transactionHistory.unknown
    || transactionHistory.applied.size > 0) return null;
  const { kept, bytes, others } = keptChanges.sortEntries(transactionHistory.made);
  if (bytes > MAX_KEPT_HISTORY_BYTES) return null;
  let carried = others.length === 0 ? engineHistory.carryEntries([]) : undefined;
  try {
    carried ??= engineHistory.carryEntries(others);
    if (carried === null) return null;
    db.run('ROLLBACK');
  } catch (error) {
    console.warn('[Worker] Could not end the undone session transaction:', getErrorMessage(error));
    // SQLite ends a transaction itself with some failures (no memory).
    if (connectionInTransaction() !== false) return null;
  }
  keptChanges.heldNothing();
  if (carried === undefined) return { open: false, historyLost: true };
  // The dispatcher drops the key order, as wherever a transaction ends so: a scan read rows in it that are gone.
  settleHistoryDrops('endUndoneTransaction');
  try {
    engineHistory.restoreCarried(carried, kept.length === 0 ? null : () => kept.forEach(keptChanges.restoreEntry));
  } catch (error) {
    console.warn('[Worker] Could not keep the history of the undone changes:', getErrorMessage(error));
    return { open: false, historyLost: true };
  }
  return { open: false };
}

async function updateCellBatchWithEngineHistory(table, request, maxEditValueBytes, maxUndoSnapshotBytes) {
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('Batch cell updates');
  assertUsableSqlIdentifier(table, 'Table name');
  if (maxEditValueBytes === null) maxEditValueBytes = undefined;
  if (request.n === 0) return { history: null, moved: [] };
  assertHistoryEditRequest(request);
  const identity = await factTableIdentity(table);
  if (request.identity === 'primaryKey' && identity.kind !== 'primaryKey') {
    throw new Error('Primary-key identity cannot target rowid table ' + table);
  }
  if (request.identity === 'rowid' && identity.kind !== 'rowid') {
    throw new Error('Rowid identity cannot target WITHOUT ROWID table ' + table);
  }
  if (identity.kind === 'primaryKey') assertRequestNamesTheDeclaredKey(request, identity);
  assertPrimaryKeyOrder(table, identity, 'update', true);
  const textEncoding = factCellTextEncoding();
  if (request.patch) return updateCellBatchKeepingJsHistory(table, request, identity, textEncoding, maxEditValueBytes, maxUndoSnapshotBytes);
  const editLimitBytes = maxEditValueBytes === undefined
    ? undefined
    : assertCellValuesWithinEditLimit([], maxEditValueBytes);
  const aliasColumn = identity.kind === 'rowid' ? factRowIdAliasColumn(table) : undefined;
  const subject = 'Editing ' + (request.n === 1 ? 'a cell' : request.n + ' cells') + ' in ' + table;
  const budget = resolveUndoBudget(maxUndoSnapshotBytes, 'Batch update');
  const movesKey = identity.kind === 'rowid'
    ? aliasColumn !== undefined && request.columns.some(column => sqliteIdentifiersEqual(column, aliasColumn))
    : request.columns.some(column => identity.columns.some(key => key.identifier === column));
  // What a moved identity adds to the entry: only the worker knows the key,
  // and only a batch that writes one needs its cells in JavaScript.
  const changedIdentityBytes = movesKey && budget?.limit
    ? changedIdentityUndoBytes(decodeCellEditsForJs(request, identity, textEncoding), identity, aliasColumn)
    : 0;
  let madeUnder;
  const answer = engineHistory.editCells(request, {
    refuseChangedRows: () => { madeUnder = refuseChangedRows(table, identity, request.page, () => request.edits, request.columns); },
    table,
    identity,
    aliasColumn,
    declaredTypeOf: factDeclaredColumnTypes(table),
    editLimitBytes,
    reservedBytes: budget?.limit?.reservedBytes ?? 0,
    changedIdentityBytes,
    admit: budget === null ? null : (valueBytes) => {
      if (budget.limit === null) {
        if (!Number.isSafeInteger(valueBytes) || valueBytes > budget.availableBytes) {
          throw new Error(
            'Batch update undo snapshot exceeds the ' + budget.availableBytes + '-byte memory budget; ' +
            'update fewer cells or increase sqliteExplorer.maxUndoMemory.'
          );
        }
        return;
      }
      const projected = valueBytes + changedIdentityBytes;
      if (overUndoBudget(budget, projected)) {
        throw undoMemoryRefusal(budget.limit, subject, projected, 'Edit fewer cells at a time', 'Nothing was changed.');
      }
    },
    oversized: (column, storageClass, byteLength) => new OversizedCellReplacementRequiredError(
      table, column, storageClass, byteLength, editLimitBytes
    ),
    // The refusals worker.js's row-at-a-time paths made: the size preflight's
    // when a budget was given, else the plain rowid path's, naming the cell.
    missingRows: (firstMissing) => {
      if (budget !== null) return new Error('Cannot update ' + table + ': one or more row identities no longer exist');
      // The plain rowid path named the cell; the rowid-alias path (a batch
      // that writes the alias) did not, whether or not the table has one.
      const first = identity.kind === 'rowid' && !movesKey ? firstMissing?.() : null;
      return first?.column && first.rowId !== null
        ? new Error('Cannot update ' + table + '.' + first.column + ': row ' + first.rowId + ' no longer exists')
        : new Error('Cannot update ' + table + ': row identity no longer exists');
    },
    unresolvable: () => (identity.kind === 'rowid'
      ? unresolvableTriggeredRowIdUpdateError(table)
      : unresolvableTriggeredPrimaryKeyUpdateError(table)),
    keyProjection: (alias) => aliasedKeyProjection(identity, alias),
    mintRecordId: (row) => (identity.kind === 'rowid'
      ? validateRowId(row[0])
      : encodeByteFaithfulPrimaryKeyRecordId(identity, row, textEncoding, 'Cannot resolve updated identity in ' + table))
  });
  const result = {
    history: { id: answer.id, bytes: answer.bytes, cells: answer.cells, rows: answer.rows },
    moved: answer.moved,
    ...(madeUnder === undefined ? {} : { madeUnder })
  };
  if (answer.moved.length > 0) assertWriteAnswerFits(subject, result);
  return result;
}

/**
 * A value of a kept cell state, losslessly as JSON: worker.js compares states
 * with Object.is (storedCellStatesEqual), so a bigint stays a bigint, -0 stays
 * -0, and a byte array stays a byte array.
 */
function encodeKeptCellValue(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return { b: value.toString() };
  if (value instanceof Uint8Array) {
    let hex = '';
    for (const byte of value) hex += (byte < 16 ? '0' : '') + byte.toString(16);
    return { u: hex };
  }
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return { n: '-0' };
    if (Number.isNaN(value)) return { n: 'nan' };
    if (!Number.isFinite(value)) return { n: value > 0 ? 'inf' : '-inf' };
    return { n: value };
  }
  if (typeof value === 'string') return { s: value };
  throw new Error('Cannot keep a ' + typeof value + ' cell value in history');
}

function decodeKeptCellValue(encoded) {
  if (encoded === null) return null;
  if ('b' in encoded) return BigInt(encoded.b);
  if ('u' in encoded) return hexToBytesForHistory(encoded.u);
  if ('s' in encoded) return encoded.s;
  const n = encoded.n;
  return n === '-0' ? -0 : n === 'nan' ? NaN : n === 'inf' ? Infinity : n === '-inf' ? -Infinity : n;
}

const keptState = (state) => ({
  storageClass: state.storageClass,
  value: encodeKeptCellValue(state.value),
  ...(state.rawTextBytes !== undefined ? { rawTextBytes: encodeKeptCellValue(state.rawTextBytes) } : {})
});
const restoredState = (state) => ({
  storageClass: state.storageClass,
  value: decodeKeptCellValue(state.value),
  ...(state.rawTextBytes !== undefined ? { rawTextBytes: decodeKeptCellValue(state.rawTextBytes) } : {})
});

/**
 * A batch with a JSON merge (operation json_patch): worker.js's row-at-a-time
 * edit, its states kept in the engine (engine-history.js keepJsCells) inside
 * one savepoint with the edit. Its replay is worker.js's too
 * (replayCellHistory), from those states: the merge plan is JavaScript.
 */
async function updateCellBatchKeepingJsHistory(table, request, identity, textEncoding, maxEditValueBytes, maxUndoSnapshotBytes) {
  const updates = decodeCellEditsForJs(request, identity, textEncoding);
  const savepointName = createViewSavepointName('sp_history_kept_edit');
  runSingleStatement('SAVEPOINT ' + savepointName);
  try {
    const madeUnder = refuseChangedRows(table, identity, request.page, () => request.edits, request.columns);
    const results = await updateCellBatch(
      table, updates, undefined, maxEditValueBytes, undefined, HISTORY_STATES_STAY_IN_WORKER, maxUndoSnapshotBytes
    );
    const cells = results.map(result => ({
      rowId: encodeKeptCellValue(result.rowId),
      newRowId: encodeKeptCellValue(result.newRowId ?? result.rowId),
      columnName: result.columnName,
      newValue: encodeKeptCellValue(result.newValue),
      operation: result.operation,
      priorState: keptState(result.priorState),
      postState: keptState(result.postState)
    }));
    // What the tracker charged such an entry when the page held it.
    const budget = resolveUndoBudget(maxUndoSnapshotBytes, 'Batch update');
    const bytes = (budget?.limit?.reservedBytes ?? 0) + estimateUndoMemoryBytes(results.map(result => [result.priorState, result.postState]));
    const kept = engineHistory.keepJsCells(table, identity, JSON.stringify(cells.map(cell => JSON.stringify(cell))), cells.length, bytes);
    // The rows whose identity moved, named by the index of their first cell.
    const firstIndex = new Map();
    updates.forEach((update, index) => { if (!firstIndex.has(String(update.rowId))) firstIndex.set(String(update.rowId), index); });
    const moved = [];
    const seen = new Set();
    for (const result of results) {
      const key = String(result.rowId);
      if (seen.has(key) || result.newRowId === undefined || result.newRowId === result.rowId) continue;
      seen.add(key);
      moved.push([firstIndex.get(key) ?? 0, result.newRowId]);
    }
    const answer = { history: { id: kept.id, bytes: kept.bytes, cells: results.length, rows: firstIndex.size }, moved, ...(madeUnder === undefined ? {} : { madeUnder }) };
    if (moved.length > 0) assertWriteAnswerFits('Editing ' + results.length + ' cells in ' + table, answer);
    runSingleStatement('RELEASE ' + savepointName);
    return answer;
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'updateCellBatchKeepingJsHistory');
    throw error;
  }
}

/**
 * Row identities as engine history's row requests carry them
 * (history-codec.ts encodeRowIds), for rows this worker just inserted: a rowid
 * straight to its JSON (an unsafe one as a tagged INTEGER), a WITHOUT ROWID
 * record id through the codec.
 */
function rowIdentitiesRequest(identity, rowIds) {
  if (identity.kind === 'primaryKey') return encodeRowIds(rowIds);
  let identityBytes = 0;
  const ids = rowIds.map((rowId) => {
    identityBytes += typeof rowId === 'string' ? rowId.length * 2 : 8;
    return typeof rowId === 'number' ? [rowId] : [[HISTORY_VALUE_TAG.INTEGER, String(validateRowId(rowId))]];
  });
  // JSON.stringify, not a string grown by +=: the native engine's binder
  // (tjs:sqlite) refused the grown text as "Invalid bound parameter type" once
  // it was long (an import of 1,000 rows; one row bound), most likely because
  // QuickJS keeps a long concatenation as a rope. The same text from
  // JSON.stringify binds.
  return { identity: 'rowid', ids: JSON.stringify(ids), n: rowIds.length, identityBytes };
}

/**
 * The inserted row's image, kept in the engine (engine-history.js keepRows)
 * inside the insert's savepoint. Its budget is the one
 * assertRowHistoryFitsUndoBudget held it to: the image, and the identity twice
 * (in the image and as the entry's targetRowId).
 */
function keepInsertedRowInEngine(table, identity, rowId, maxUndoSnapshotBytes) {
  const insertableColumns = factInsertableColumnNames(table);
  const request = rowIdentitiesRequest(identity, [rowId]);
  const budget = resolveUndoBudget(maxUndoSnapshotBytes, 'Insert');
  const identityBytes = 2 * request.identityBytes;
  const projectedOf = (valueBytes, rowCount) => identityBytes
    + projectDeletedRowEntryBytes({ insertableColumns, rowIds: [], rowCount, valueBytes });
  const kept = engineHistory.keepRows(request, {
    table,
    identity,
    columns: insertableColumns,
    entryBytes: (valueBytes, rowCount) => projectedOf(valueBytes, rowCount) + (budget?.limit?.reservedBytes ?? 0),
    admit: budget === null ? null : (valueBytes, rowCount) => {
      const projected = projectedOf(valueBytes, rowCount);
      if (budget.limit === null) {
        const legacy = request.identityBytes + projectDeleteSnapshotBytes({ insertableColumns, rowIds: [], rowCount, valueBytes });
        if (!Number.isSafeInteger(legacy) || legacy > budget.availableBytes) {
          throw undoSnapshotBudgetError('Insert', budget.availableBytes);
        }
        return projected;
      }
      if (overUndoBudget(budget, projected)) {
        throw undoMemoryRefusal(budget.limit, `Inserting a row into ${table}`, projected,
          'Insert smaller values', 'Nothing was changed.');
      }
      return projected + budget.limit.reservedBytes;
    },
    missingRows: () => new Error(`Insert into ${table} did not leave one addressable row; the insert was rolled back`)
  });
  return { rowId, history: { id: kept.id, bytes: kept.bytes, rows: kept.rows } };
}

/**
 * An import's rows, kept in the engine inside the import's savepoint. Its
 * budget is what the tracker charged its old answer (ImportedRowSnapshots,
 * estimateUndoMemoryBytes): the object and its keys, the column list, each
 * distinct storage-class pattern, and per row its object, keys, identity,
 * values array and pattern index; TEXT at 2 bytes a stored byte, an upper bound.
 */
function keepImportedRowsInEngine(table, identity, rowIds, limits) {
  const insertableColumns = getInsertableColumnNames(table);
  const request = rowIdentitiesRequest(identity, rowIds);
  const columnBytes = insertableColumns.reduce((total, column) => total + column.length * 2, 0);
  const bytesOf = (valueBytes, rowCount, patternBytes) => 94 + columnBytes + patternBytes
    + 60 * rowCount + request.identityBytes + valueBytes;
  const budget = limits.undoBudget;
  const kept = engineHistory.keepRows(request, {
    table,
    identity,
    columns: insertableColumns,
    countPatterns: true,
    entryBytes: (valueBytes, rowCount, patternBytes) => bytesOf(valueBytes, rowCount, patternBytes) + (budget?.limit?.reservedBytes ?? 0),
    admit: budget === null ? null : (valueBytes, rowCount, patternBytes) => {
      const bytes = bytesOf(valueBytes, rowCount, patternBytes);
      if (overUndoBudget(budget, bytes)) {
        if (budget.limit !== null) {
          throw undoMemoryRefusal(budget.limit, `Importing ${rowCount} rows into ${table}`, bytes,
            'Import fewer rows at a time', 'No rows were imported.');
        }
        throw new Error(
          `Import undo history for ${rowCount} rows into ${table} needs ${bytes} bytes, ` +
          `over the ${budget.availableBytes}-byte undo memory budget; import fewer rows ` +
          'at a time or increase maxUndoMemory. No rows were imported.'
        );
      }
      return bytes + (budget.limit?.reservedBytes ?? 0);
    },
    missingRows: () => new Error(`Import into ${table} inserted ${rowIds.length} rows but could not keep their history`)
  });
  return { id: kept.id, bytes: kept.bytes, rows: kept.rows };
}

/** What a replay needs to know about the table now (the rowid alias only a cell replay reads). */
async function historyReplayContext(table, kind) {
  const identity = await factTableIdentity(table);
  assertPrimaryKeyOrder(table, identity, kind === 'rows' ? 'undo or redo a row change in' : 'undo or redo an edit in', true);
  return { identity, aliasColumn: kind === 'cells' && identity.kind === 'rowid' ? factRowIdAliasColumn(table) : undefined };
}

async function replayHistoryEntry(id, phase, page) {
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('Undo and redo');
  assertHistoryId(id);
  const found = engineHistory.peek(id);
  if (!found) {
    // The entry's history is gone (a ROLLBACK took it back, or the page
    // dropped it): refused as a conflict, never applied. Named by what this
    // connection remembers of it, when it remembers.
    const known = engineHistory.describe(id);
    if (known?.kind === 'rows') throw new RowHistoryConflictError(known.table);
    if (known && known.columns.length > 0) throw new CellHistoryConflictError(known.table, known.columns);
    throw new HistoryEntryGoneError(known?.table, 'cells');
  }
  if (found.kind === 'cells-js') {
    const kept = engineHistory.readJsCells(id, await factTableIdentity(found.table));
    if (!kept) throw new CellHistoryConflictError(found.table, []);
    const affectedCells = kept.cells.map(text => {
      const cell = JSON.parse(text);
      return {
        rowId: decodeKeptCellValue(cell.rowId),
        newRowId: decodeKeptCellValue(cell.newRowId),
        columnName: cell.columnName,
        newValue: decodeKeptCellValue(cell.newValue),
        operation: cell.operation,
        priorState: restoredState(cell.priorState),
        postState: restoredState(cell.postState)
      };
    });
    await replayCellHistory(kept.table, { modificationType: 'cell_update', targetTable: kept.table, affectedCells }, phase, page);
    return { performed: true };
  }
  const context = await historyReplayContext(found.table, found.kind);
  if (found.kind === 'cells') {
    const refuseOtherRows = (columns) => refuseReplayOnOtherRows(found.table, context.identity, page, columns);
    return engineHistory.replayCells(id, phase, () => ({ ...context, refuseOtherRows }));
  }
  if (found.kind === 'rows') {
    const rowsContext = { ...context, columns: factInsertableColumnNames(found.table) };
    return engineHistory.replayRows(id, phase, () => rowsContext);
  }
  throw new Error('History entry ' + id + ' cannot be replayed');
}

/**
 * Undo the engine-history entry id (an updateCellBatch, deleteRows, insert or import answer's history.id).
 * `page`: what the page of a cell edit showed of its rows (refuseReplayOnOtherRows).
 */
async function undoHistoryEntry(id, page) {
  return replayHistoryEntry(id, 'undo', page);
}

async function redoHistoryEntry(id, page) {
  return replayHistoryEntry(id, 'redo', page);
}

/**
 * Which of ids this connection still holds. After the session transaction
 * ended behind the page (a console ROLLBACK), the host asks, and drops the
 * entries made since the last Save when their history is gone.
 */
async function historyEntriesHeld(ids) {
  if (!db) return { held: [] };
  if (!Array.isArray(ids) || ids.length > 4096) throw new Error('historyEntriesHeld takes an array of at most 4096 ids');
  ids.forEach(assertHistoryId);
  return { held: engineHistory.heldEntries(ids) };
}

/** Forget entries the page's history no longer holds (evicted, cut from redo, reset). */
async function dropHistoryEntries(ids) {
  if (!db) return { dropped: 0 };
  if (!Array.isArray(ids) || ids.length > 4096) throw new Error('dropHistoryEntries takes an array of at most 4096 ids');
  ids.forEach(assertHistoryId);
  engineHistory.dropEntries(ids);
  if (historyEntryTables.db === db) for (const id of ids) historyEntryTables.tables.delete(id);
  return { dropped: ids.length };
}

/** What keeps the unsaved changes beside the connection (kept-changes.js), on the native engine alone. */
const keptChanges = !import.meta.env.DESKTOP_NATIVE_ENGINE ? null : createKeptChanges({
  history: engineHistory,
  // Read without the shim's column probe, which reads the file's schema version: behind a Save's answer another
  // program writes, and a lock of ours would refuse it.
  callKept: (name, token) => readFirstColumnValues('SELECT sqlite_explorer_keep_' + name + '(?1)', [token])[0],
  inTransaction() {
    try {
      return connectionInTransaction();
    } catch {
      // Closed by a clean-up that failed.
      return null;
    }
  },
  failures: () => Number(db?.failuresOutsideTransaction ?? 0),
  begin() {
    settleHistoryDrops('restoreUnsavedChanges');
    db.run('BEGIN');
    db.holdSession(true);
    forgetTransactionState();
  },
  rollBack() {
    // As wherever a transaction is taken back: what was read in it may be gone.
    schemaFactsEpoch += 1;
    keyOrderEpoch += 1;
    try {
      if (connectionInTransaction() === true) db.run('ROLLBACK');
    } catch (error) {
      console.error('[Worker] Could not take a part of a restore back:', getErrorMessage(error));
      // A Save would write that part.
      self.__sqliteExplorerCannotRollBack();
    }
    settleHistoryDrops('restoreUnsavedChanges');
  },
  replay: (id, phase) => replayHistoryEntry(id, phase),
  refusalOf(error, open) {
    if (engineFileAnswers?.() === false) return 'unreadable';
    const code = sqliteCodeOf(error);
    if (code === 13) return 'full';
    if (code === 19) return 'conflict';
    // Closed, locked, or taken back at a failure that was caught on purpose: what was compared after it was the file as it is.
    if (open === null || [5, 6, 10, 14].includes(code) || (!open && !(code > 1))) return 'unreadable';
    return ['RowHistoryConflictError', 'CellHistoryConflictError'].includes(error?.name) ? 'conflict' : 'failed';
  },
  messageOf: (error) => getErrorMessage(__desktopNativeNameFailure(error)),
  warn: (text) => console.warn('[Worker] ' + text)
});
if (import.meta.env.DESKTOP_NATIVE_ENGINE) self.__sqliteExplorerKeptChanges = keptChanges;

/**
 * Puts the unsaved changes back after SQLite took the session transaction back
 * (kept-changes.js restore, which says what the answer is), in a session
 * transaction that stays open behind them. Takes nothing: what is written
 * comes from the engine's own history. The WebAssembly engine has no session.
 * A connection whose file no longer answers is first replaced (openAgain), with
 * or without changes to put back and whatever it says of its transaction;
 * `reopened` in the answer is how often that was done since the host opened the
 * database, once it was.
 */
async function restoreUnsavedChanges(...given) {
  if (given.length > 0) throw new Error('restoreUnsavedChanges takes no argument');
  if (!import.meta.env.DESKTOP_NATIVE_ENGINE) return { state: 'nothing' };
  if (!db && givenUpConnection === null) throw new Error('No database initialized');
  // The build's own flag again, so that the WebAssembly worker carries none of openAgain.
  if (import.meta.env.DESKTOP_NATIVE_ENGINE && (!db || engineFileAnswers?.() === false)) {
    const refusal = await openAgain();
    if (refusal !== null) return { ...refusal, ...timesOpenedAgain(), open: false };
  } else {
    // A cell read session begun since the loss holds a transaction of its own.
    if (activeCellReadSession?.beganTransaction === true) closeActiveCellReadSession();
    // One that holds nothing stands in no change's way.
    endEmptyTransaction();
  }
  const { answer, operations, written } = await keptChanges.restore().finally(() => db?.holdSession(false));
  if (operations?.length > 0) {
    transactionHoldsWork = true;
    for (const id of written) transactionHistory.made.add(id);
    for (const [id, operation] of operations) countInHistory(id, operation === 'undone' ? -1 : 1);
    // Everything in it was undone: nothing to keep a transaction open for.
    endUndoneTransaction();
  }
  return { ...answer, ...timesOpenedAgain(), open: connectionInTransaction() === true };
}

const timesOpenedAgain = () => (openedAgain === 0 ? {} : { reopened: openedAgain });

/** Tells the kept changes what a message left in the open transaction, or that it ended it. */
function noteForKeptChanges(handler, payload, succeeded, result, schemaBefore, consoleWrote) {
  const open = connectionInTransaction() === true;
  // An error in autocommit (even one SQLite reports during a successful
  // query) does not mean there was a session transaction to put back.
  if (handler === runQuery) {
    const [sql] = payload;
    if (sql === 'COMMIT' ? succeeded && !open : sql === 'ROLLBACK' && !open) keptChanges.emptied();
    else if (open && !countsInHistory(handler, payload) && sql !== 'ROLLBACK') keptChanges.noteBarrier('unknown', succeeded);
  } else if (handler === runConsole) {
    // A forced stop is the user's word that the unsaved changes go (native-host.js answerConsoleStop).
    if (result?.committed === true || (result?.rolledBackTo === 'transaction'
      && (result.rolledBackBy !== 'error' || engineConsoleStop?.()?.discards === true))) {
      keptChanges.emptied();
      // The run can open a new transaction after the user's COMMIT or ROLLBACK.
      if (!open) return;
    }
    if (consoleWrote && (open || result?.rolledBackBy === 'error')) {
      // A failed statement took the transaction with it: those before it in the run went too.
      keptChanges.noteBarrier('console', result?.rolledBackBy === 'error' ? result.multiStatement === true : result?.mutated !== false);
    }
  } else if (handler === setPragma) {
    if (payload[0] === 'temp_store') {
      if (succeeded) keptChanges.emptied();
    } else if (open && !CONNECTION_PRAGMAS.has(payload[0])) {
      keptChanges.noteBarrier('pragma', succeeded);
    }
  } else if (handler === dropHistoryEntries) {
    // A failed one too: the page has let go of them, and the history drops them later (settleHistoryDrops).
    if (Array.isArray(payload[0])) keptChanges.noteDropped(payload[0]);
  } else if (handler === undoHistoryEntry || handler === redoHistoryEntry) {
    if (succeeded) keptChanges.note(payload[0], handler === undoHistoryEntry ? 'undone' : 'redone');
  } else if (handler === updateCellBatch || handler === deleteRows || handler === insertRowWithHistory || handler === importRows) {
    // An edit of no cell changes nothing and has no entry.
    if (!succeeded || (handler === updateCellBatch && payload[1]?.n === 0)) return;
    if (Number.isSafeInteger(result?.history?.id)) keptChanges.note(result.history.id, 'done');
    else keptChanges.noteBarrier('unknown', true);
  } else if (!countsInHistory(handler, payload) && handler !== initializeDatabase) {
    // Each of these changes the schema or nothing, in a savepoint it takes back when it fails.
    if (schemaBefore !== null && schemaBefore === mainSchemaCookieOrNull()) return;
    keptChanges.noteBarrier(KEPT_CHANGE_BARRIERS.get(handler) ?? 'unknown', succeeded);
  }
}

/** readMainSchemaCookie, or null where it cannot be read. */
function mainSchemaCookieOrNull() {
  try {
    return readMainSchemaCookie();
  } catch {
    return null;
  }
}

/**
 * Add a column to a table.
 *
 * @param {string} table - Table name
 * @param {string} column - Column name
 * @param {string} type - Column type
 * @param {string} [defaultValue] - Default value
 */
async function addColumn(table, column, type, defaultValue) {
  assertUsableSqlIdentifier(table, 'Table name');
  assertUsableSqlIdentifier(column, 'Column name');
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('Column creation');

  validateSqlType(type);

  let sql = `ALTER TABLE ${escapeMainIdentifier(table)} ` +
    `ADD COLUMN ${escapeIdentifier(column)} ${type}`;
  if (defaultValue !== undefined && defaultValue !== null && defaultValue !== "") {
    sql += ` DEFAULT ${formatDefaultValue(defaultValue)}`;
  }

  const savepointName = createViewSavepointName('sp_add_column');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    const dependenciesBefore = await captureViewDependencySnapshot();
    runSingleStatement(sql);
    assertNoNewBrokenSchemaDependencies(
      dependenciesBefore,
      await captureViewDependencySnapshot()
    );
    runSingleStatement(`RELEASE ${savepointName}`);
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'addColumn');
    throw error;
  }
}

/**
 * Ping to check if database is responsive.
 *
 * @returns {Promise<boolean>} True if responsive
 */
async function ping() {
  if (!db) return false;
  try {
    db.exec('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

/**
 * Reject worker-local reload requests. The demo host owns the original source,
 * so only it can authoritatively replace the database with fresh source bytes.
 *
 * @returns {Promise<void>}
 */
async function refreshFile() {
  throw new Error(
    'Reload must be handled by the demo host so it can reinitialize from the original database source'
  );
}

// ============================================================================
// RPC Message Handler
// ============================================================================

/**
 * Map of method names to handler functions.
 */
const methods = {
  initializeDatabase,
  runQuery,
  runConsole,
  executeReadQuery,
  getCellMetadata,
  openCellReadSession,
  readCellChunk,
  closeCellReadSession,
  exportDatabase,
  exportTable,
  fetchTableData,
  fetchTableCount,
  fetchSchema,
  getTableInfo,
  getImportTarget,
  getPragmas,
  setPragma,
  updateCell,
  replaceOversizedCell,
  insertRow,
  insertRowWithHistory,
  importRows,
  deleteRows,
  findDependentIndexes,
  deleteColumns,
  createTable,
  getViewDefinition,
  validateViewDefinition,
  previewViewDefinition,
  createView,
  editView,
  dropView,
  undoModification,
  redoModification,
  undoHistoryEntry,
  redoHistoryEntry,
  dropHistoryEntries,
  historyEntriesHeld,
  restoreUnsavedChanges,
  updateCellBatch,
  addColumn,
  ping,
  refreshFile,
  startKeyOrderRead
};

/**
 * WebAssembly: the page's count of the messages it posted to this worker that
 * have not arrived yet (src/core/console-stop.ts PENDING_WORD_CHANNEL), or
 * null: none handed over (memory the page cannot share with this worker), or
 * a count found wrong. A read stepped between messages yields to one as soon
 * as it is posted (keyOrderSlice).
 */
let pendingWord = null;

/**
 * A message the page posted (and counted) that could not be read arrives here
 * instead: whether the page also counted it as joining the key-order read
 * cannot be told, so the word is no longer read.
 */
if (!import.meta.env.DESKTOP_NATIVE_ENGINE) {
  self.onmessageerror = () => {
    pendingWord = null;
  };
}

/**
 * Handle incoming RPC messages from the main thread.
 */
self.onmessage = async (event) => {
  const envelope = event.data;
  // Every message the page posted after handing this worker its pending word
  // is counted there: taken here first, whatever its channel. The hand-over
  // is the one message that arrives with none held.
  if (!import.meta.env.DESKTOP_NATIVE_ENGINE) {
    if (pendingWord !== null && !takePendingMessage(pendingWord, messageJoinsKeyOrderRead(envelope))) pendingWord = null;
    const word = pendingWordOf(envelope);
    if (word !== null) {
      pendingWord = word;
      return;
    }
  }
  // A failed write's key order is the host's to take back only right after
  // that write (keyOrderAfterSavepointRollback): any message ends the chance.
  keyOrderBeforeFailure = null;
  keyOrderOwed.clear();
  cellReadSessionEndedItsTransaction = false;

  // The page's check that its shared memory reaches this worker shared
  // (desktop-host.js probeSharedWords), answered at once and before any RPC
  // posted after it. Not an RPC, and not in the native engine.
  if (!import.meta.env.DESKTOP_NATIVE_ENGINE && answerSharedWordsProbe(envelope, (answer) => self.postMessage(answer))) return;
  if (!import.meta.env.DESKTOP_NATIVE_ENGINE && answerFileImage(
    envelope,
    () => (db ? fileImage : null),
    () => connectionInTransaction(),
    () => { fileImage = null; },
    (answer, transfer) => self.postMessage(answer, transfer)
  )) return;

  // Validate message format
  if (!envelope || envelope.channel !== 'rpc' || !envelope.content) {
    // Never retain or print an attacker-controlled envelope: it may contain a
    // complete database, cell values, or an intentionally huge object graph.
    console.warn('[Worker] Invalid message format', {
      valueType: envelope === null
        ? 'null'
        : Array.isArray(envelope)
          ? 'array'
          : typeof envelope,
      hasRpcChannel: envelope?.channel === 'rpc',
      hasContent: Boolean(envelope?.content)
    });
    return;
  }

  const { kind, messageId, targetMethod, payload } = envelope.content;

  // Only handle invoke messages
  if (kind !== 'invoke') {
    return;
  }

  // Correlation IDs are reflected in the response. Keep that reflection
  // bounded and typed so a malformed caller cannot make every response carry
  // an attacker-sized object graph.
  if (typeof messageId !== 'string' || messageId.length === 0 || messageId.length > 256) {
    console.warn('[Worker] Invalid RPC correlation ID');
    return;
  }

  // Find handler
  const hasHandler = typeof targetMethod === 'string'
    && Object.prototype.hasOwnProperty.call(methods, targetMethod);
  const handler = hasHandler ? methods[targetMethod] : undefined;
  if (typeof handler !== 'function') {
    self.postMessage({
      channel: 'rpc',
      content: {
        kind: 'response',
        messageId,
        success: false,
        errorMessage: `Unknown method: ${typeof targetMethod === 'string'
          ? targetMethod.slice(0, 256)
          : '<invalid>'}`
      }
    });
    return;
  }

  if (!Array.isArray(payload)) {
    self.postMessage({
      channel: 'rpc',
      content: {
        kind: 'response',
        messageId,
        success: false,
        errorMessage: 'Worker RPC payload must be an array'
      }
    });
    return;
  }

  // Execute handler. A message that may change what the history's kept
  // schema facts read keeps any from being kept while it runs and drops them
  // when it ends; so does any failure (schemaFactsFor).
  schemaFactsMessage += 1;
  // The host's BEGIN and Save's COMMIT change no schema, pragma or row a fact reads.
  const sessionEdge = handler === runQuery && (payload[0] === 'BEGIN' || payload[0] === 'COMMIT');
  const keepsSchemaFacts = sessionEdge || SCHEMA_STABLE_METHODS.has(handler);
  if (!keepsSchemaFacts) schemaFactsUnsafe += 1;
  // The same for the key order the writes by key rely on (keyOrderTables).
  const keepsKeyOrder = sessionEdge || KEY_ORDER_STABLE_METHODS.has(handler);
  if (!keepsKeyOrder) keyOrderUnsafe += 1;
  // A console run keeps it too when none of its statements drops it.
  const consoleDropsAtStart = keyOrderConsoleDrops;
  const openAtStart = connectionInTransaction() === true;
  // What a failure of this message may keep (keyOrderAfterFailure).
  const keyOrderAtEntry = keyOrderOnEntry(handler, payload);
  if (!openAtStart) forgetTransactionState();
  if (handler === runConsole || handler === setPragma) transactionMayHoldMore = true;
  if (!countsInHistory(handler, payload)) transactionHistory.unknown = true;
  const unknownAtStart = transactionHistory.unknown;
  let schemaBefore = null;
  if (import.meta.env.DESKTOP_NATIVE_ENGINE) {
    // Whether a console run does more than read shows in the same flag (runConsole).
    if (handler === runConsole) transactionHistory.unknown = false;
    else if (openAtStart && KEPT_CHANGE_BARRIERS.has(handler) && handler !== replaceOversizedCell) schemaBefore = mainSchemaCookieOrNull();
  }
  const noteKept = (succeeded, result) => {
    const consoleWrote = handler === runConsole && transactionHistory.unknown;
    if (handler === runConsole) transactionHistory.unknown ||= unknownAtStart;
    if (openAtStart || handler === runConsole || handler === runQuery || handler === setPragma) {
      noteForKeptChanges(handler, payload, succeeded, result, schemaBefore, consoleWrote);
    }
  };
  try {
    // A read of the key order between requests stops for this one
    // (holdKeyOrderBackground; released in the finally below); natively
    // core/native/native-host.js holds it around the whole frame instead.
    if (!import.meta.env.DESKTOP_NATIVE_ENGINE) holdKeyOrderBackground(handler, envelope.content);
    assertCellReadSessionAllowsMethod(targetMethod);
    const result = await handler(...payload);
    if (handler === updateCellBatch || handler === deleteRows || handler === insertRowWithHistory || handler === importRows) {
      noteHistoryEntryTable(payload[0], result);
      if (Number.isSafeInteger(result?.history?.id)) {
        transactionHistory.made.add(result.history.id);
        countInHistory(result.history.id, 1);
      } else {
        transactionHistory.unknown = true;
      }
    } else if (handler === undoHistoryEntry || handler === redoHistoryEntry) {
      countInHistory(payload[0], handler === redoHistoryEntry ? 1 : -1);
    }
    // What this message left in the open transaction (transactionHoldsWork).
    // A console run keeps what was there unless it ended that transaction.
    if (RECORDED_WRITE_METHODS.has(handler)) {
      transactionHoldsWork = true;
    } else if (handler === runConsole) {
      transactionHoldsWork = result?.pendingAtEnd === true
        || (transactionHoldsWork && result?.committed !== true && result?.rolledBackTo !== 'transaction');
    }
    if (import.meta.env.DESKTOP_NATIVE_ENGINE) noteKept(true, result);

    const response = {
      channel: 'rpc',
      content: {
        kind: 'response',
        messageId,
        success: true,
        data: result
      }
    };
    if (import.meta.env.DESKTOP_NATIVE_ENGINE && envelope.content.inSession === true
      && (handler === undoHistoryEntry || handler === redoHistoryEntry)) {
      const nativeSession = endUndoneTransaction();
      if (nativeSession !== null) response.content.nativeSession = nativeSession;
    }
    if (import.meta.env.DESKTOP_NATIVE_ENGINE && handler === ping) {
      const open = connectionInTransaction();
      if (open !== null) response.content.nativeSession = { open };
    }
    // A merged database image is already a dedicated Uint8Array from sql.js.
    // Transfer its buffer so the page does not retain a second structured-
    // clone copy before constructing the download Blob.
    if (targetMethod === 'fetchTableData' && result?.columns) {
      // A plain page's typed arrays move to the host, each its own buffer.
      const { kinds, numbers, units, integers, blobLengths, blobs } = result.columns;
      self.postMessage(response, [kinds.buffer, numbers.buffer, units.buffer, integers.buffer, blobLengths.buffer, blobs.buffer]);
    } else if (targetMethod === 'exportDatabase' && result instanceof Uint8Array) {
      const transferableResult = result.byteOffset === 0
        && result.byteLength === result.buffer.byteLength
        && result.buffer instanceof ArrayBuffer
        ? result
        : result.slice();
      response.content.data = transferableResult;
      self.postMessage(response, [transferableResult.buffer]);
    } else {
      self.postMessage(response);
    }
  } catch (caught) {
    schemaFactsEpoch += 1;
    keyOrderEpoch += 1;
    keyOrderAfterFailure(keyOrderAtEntry, handler, payload, caught, openAtStart);
    if (import.meta.env.DESKTOP_NATIVE_ENGINE) noteKept(false);
    // The native engine reports running out of heap as a thrown null; the
    // sidecar names it (core/native/native-host.js nameEngineFailure).
    let error = caught;
    if (import.meta.env.DESKTOP_NATIVE_ENGINE) error = __desktopNativeNameFailure(caught);
    const errorMessage = getErrorMessage(error);
    // A Save refused by another program's lock, with its transaction kept: the host waits for that program (desktop-host.js waitToSave).
    const saveLocked = import.meta.env.DESKTOP_NATIVE_ENGINE && handler === runQuery && payload[0] === 'COMMIT'
      && sqliteCodeOf(error) === SQLITE_BUSY_CODE && connectionInTransaction() === true;
    // One line for the Save, none for each try after it.
    if (!saveLocked || envelope.content.lockWait !== false) console.error('[Worker] Method error:', targetMethod, errorMessage);

    let errorData;
    try {
      errorData = toCellEditRpcErrorData(error);
    } catch {
      // Hostile rejection objects are reported as bounded scalar errors only.
    }
    // The host opens a copy instead and says why (desktop-host.js lockedByAnotherProgram).
    if (import.meta.env.DESKTOP_NATIVE_ENGINE && handler === initializeDatabase && sqliteCodeOf(error) === SQLITE_BUSY_CODE) {
      errorData = { code: 'ERR_NATIVE_DATABASE_LOCKED' };
    }
    if (saveLocked) errorData = { code: 'ERR_NATIVE_COMMIT_LOCKED' };
    self.postMessage({
      channel: 'rpc',
      content: {
        kind: 'response',
        messageId,
        success: false,
        errorMessage,
        ...(errorData ? { error: errorData } : {})
      }
    });
  } finally {
    if (!keepsSchemaFacts) {
      schemaFactsUnsafe -= 1;
      schemaFactsEpoch += 1;
    }
    if (!keepsKeyOrder) {
      keyOrderUnsafe -= 1;
      if (handler !== runConsole || keyOrderConsoleDrops !== consoleDropsAtStart) keyOrderEpoch += 1;
    }
    // The transaction this message started in is gone, and not by the host's
    // COMMIT nor by the close of a cell read session that began it (only its
    // reads ran in it): SQLite rolled it back (an out-of-memory or I/O error in
    // any statement, a trigger's RAISE(ROLLBACK)), which can bring back rows
    // the scan never saw, inside a message that otherwise keeps what it found.
    // A console run judged each statement that ended a transaction itself.
    const openAtEnd = connectionInTransaction();
    if (openAtStart && openAtEnd === false && !(handler === runQuery && payload[0] === 'COMMIT')
      && handler !== runConsole
      && !(handler === closeCellReadSession && cellReadSessionEndedItsTransaction)) {
      keyOrderEpoch += 1;
    }
    // Its snapshot went with that transaction: a chunk read now could be of a later version of the value.
    if (openAtEnd === false && activeCellReadSession) closeActiveCellReadSession();
    if (openAtEnd !== true) forgetTransactionState();
    keyOrderOwed.clear();
    if (!import.meta.env.DESKTOP_NATIVE_ENGINE) releaseKeyOrderBackground();
  }
};

// ============================================================================
// Worker Ready
// ============================================================================

if (!import.meta.env.DESKTOP_NATIVE_ENGINE) startSqlJsLoad();
