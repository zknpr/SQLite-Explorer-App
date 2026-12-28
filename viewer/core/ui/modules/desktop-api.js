/**
 * Desktop API Client Module
 *
 * Replacement for the VS Code api.js module that talks directly to the
 * Tauri desktop host instead of posting messages across a parentWindow/
 * iframe boundary. The webview page IS the host process (see
 * desktop-host.js's own header comment), so there is no cross-context
 * transport to serialize for: every backendApi call goes straight through
 * host.invoke(method, args), set once via initDesktopApi(host).
 */

import { CHANGE_NAMES, RPC_TIMEOUT_MS, getRpcTimeoutMs } from './rpc-constants.js';
import { MAX_WEBVIEW_BINARY_VALUE_BYTES } from './transport.js';
import { modLabel } from './platform.js';
import { state } from './state.js';
import { confirmDestructiveAction, nameParts } from './modals.js';
import {
    CellEditPolicyError,
    DEFAULT_MAX_CELL_EDIT_BYTES,
    formatOversizedCellReplacementWarning,
    isOversizedCellReplacementConflictError,
    isOversizedCellReplacementRequiredError,
    MAX_OVERSIZED_CELL_REPLACEMENT_ATTEMPTS,
    OVERSIZED_CELL_REPLACEMENT_RETRY_EXHAUSTED_MESSAGE
} from '../../../src/core/cell-edit-policy.ts';

export { RPC_TIMEOUT_MS, getRpcTimeoutMs };

let host = null;
export function initDesktopApi(hostInstance) { host = hostInstance; }

/**
 * Drop trailing `undefined`s from an RPC argument list.
 *
 * The native engine's transport is JSON (`desktop-host.js` →
 * `JSON.stringify(encodeFrameValue(message))`), and JSON has no `undefined`:
 * `JSON.stringify(['t', ['c'], undefined])` is `["t",["c"],null]`. A worker
 * method that early-outs on `param !== undefined` — or that declares a default
 * value, which `null` does NOT trigger — then receives an argument the caller
 * never wrote. That is exactly how `deleteColumns` broke: the worker's
 * `dropDependentIndexes` guard saw `null`, failed `Array.isArray`, and threw.
 *
 * Truncating is lossless rather than a papering-over: in JavaScript `f(a, b,
 * undefined)` and `f(a, b)` are indistinguishable to the callee — the worker's
 * dispatch is `handler(...(payload || []))` and nothing in it reads
 * `arguments.length` — so the shorter list means precisely what the caller
 * meant, "this argument is absent", which JSON *can* represent.
 *
 * Only the TAIL is safe to remove. An interior `undefined` still crosses as
 * `null`; the call sites below therefore never place one where the receiving
 * method would tell the two apart.
 */
function withoutTrailingUndefined(args) {
    if (!Array.isArray(args)) return args;
    let end = args.length;
    while (end > 0 && args[end - 1] === undefined) end -= 1;
    return end === args.length ? args : args.slice(0, end);
}

/** How long a change runs before the status line says so, where nothing else does. */
const STILL_RUNNING_MS = 10_000;

/**
 * A change has no deadline, so one that takes long is named in the status line,
 * unless that already tells of something under way ("Inserting row...") or says
 * something new since. Returns what ends it.
 */
function tellStillRunning(name) {
    const line = globalThis.document?.getElementById('statusText');
    if (!line) return () => {};
    const { dbId } = state;
    const before = line.textContent;
    const said = `${name} is still running...`;
    const timer = setTimeout(() => {
        if (line.textContent === before && !/(\.\.\.|…)$/.test(before) && state.dbId === dbId) line.textContent = said;
    }, STILL_RUNNING_MS);
    return () => {
        clearTimeout(timer);
        if (line.textContent === said) line.textContent = 'Ready';
    };
}

/** `partOf`: the change a read belongs to, waited for as that change is. */
export async function sendRpcRequest(method, args, dbId, partOf = method) {
    if (!host) throw new Error('Desktop host not initialized');
    const timeoutMs = getRpcTimeoutMs(partOf);
    const invocation = host.invoke(method, withoutTrailingUndefined(args), dbId);
    if (timeoutMs === undefined) {
        const name = Object.hasOwn(CHANGE_NAMES, partOf) ? CHANGE_NAMES[partOf] : null;
        if (name === null) return invocation;
        const ended = tellStillRunning(name);
        try {
            return await invocation;
        } finally {
            ended();
        }
    }
    // The Promise executor below runs synchronously on construction, so
    // timeoutId is already assigned before Promise.race is even evaluated —
    // `finally` can always find it, whichever side of the race wins.
    // Clearing it when `invocation` wins is the actual fix: without this,
    // the losing timer keeps ticking for the full timeoutMs (default
    // RPC_TIMEOUT_MS = 60s) on every single RPC call, into a promise
    // nothing is awaiting anymore.
    let timeoutId;
    try {
        return await Promise.race([
            invocation,
            new Promise((_, reject) => {
                timeoutId = setTimeout(
                    () => reject(new Error(`RPC timeout: ${method}`)), timeoutMs);
            })
        ]);
    } finally {
        clearTimeout(timeoutId);
    }
}

/**
 * The requests of one action that takes several, all for the database that is
 * active now. A request alone goes to the one active when it is sent, so a
 * switch between two would make the change in a database the user did not mean.
 */
function requestsForThisDatabase() {
    const dbId = host?.activeDatabaseId?.() ?? undefined;
    return (method, args, partOf) => sendRpcRequest(method, args, dbId, partOf);
}

/** The name of an open database, for a message about one that is not in front. */
const databaseName = (dbId) => host?.listDatabases?.().find(database => database.dbId === dbId)?.name;

/**
 * Asks the question of an `operation` that begins now, over its own database
 * only: over another one it would be read as that one's. Null when the user
 * agreed, else the operation's answer, with what to tell them when they had
 * gone to another database.
 */
function questionsForThisDatabase(operation) {
    const { dbId } = state;
    return async (question) => {
        if (state.dbId === dbId && await confirmDestructiveAction(question) && state.dbId === dbId) return null;
        if (state.dbId === dbId) return { cancelled: true };
        const name = databaseName(dbId) ?? 'its own database';
        return { cancelled: true, message: `${operation} cancelled: it has to be confirmed in ${name}, and another database is in front` };
    };
}

/** How the requests of each open cell read session are sent: to the database that opened it. */
const cellReadRequests = new Map();

// Import-parity no-ops: the desktop build has no message channel.
export function handleRpcResponse(_message) {}
export function sendRpcResult(_correlationId, _result) {}
export function sendRpcError(_correlationId, _error) {}

/**
 * VS Code's `setState`/`getState` seam, deliberately INERT on the desktop.
 *
 * It used to write `persistState()`'s snapshot (selected table, page, sort,
 * filters, column widths, pins, scroll) into localStorage that nothing ever
 * read back — `getVsCodeState` has exactly one caller, core/ui/viewer.js, the
 * VS Code entry. That is why nothing survived a relaunch despite the write
 * happening on every interaction.
 *
 * Restoring it is not the fix. VS Code's state belongs to ONE webview editing
 * ONE file, so replaying it is unambiguous. The desktop keeps N databases open
 * behind one `state` object (see db-ui-state.js) and boots to an empty scratch
 * database — it does not reopen anything — so a single global blob would be
 * replayed onto whichever database happened to open first, pointing it at
 * another file's table with another file's filters. Per-database UI state IS
 * preserved, in memory, across switches; what genuinely belongs to the app
 * rather than to a file (theme, zoom, sidebar width, console history) persists
 * through the shell's settings store instead.
 */
export function getVsCodeState() { return undefined; }
export function saveVsCodeState(_stateObj) {}

// Backend API proxy
export const backendApi = {
    databaseName,
    noteCellDraft: (dbId, hasDraft) => host?.noteCellDraft?.(dbId, hasDraft),
    initialize: () => sendRpcRequest('initialize', []),
    // (side, position) — ui.js calls it that way and api.js forwards both, but
    // this lane declared ONE parameter, so the width was dropped on the floor
    // before it ever reached the host.
    saveSidebarState: (side, position) => sendRpcRequest('saveSidebarState', [side, position]),
    exportDb: (filename) => sendRpcRequest('exportDb', [filename]),
    refreshFile: () => sendRpcRequest('refreshFile', []),
    exportTable: (dbParams, columns, dbOptions, tableStore, exportOptions, extras) =>
        sendRpcRequest('exportTable', [dbParams, columns, dbOptions, tableStore, exportOptions, extras]),

    // Database operations. `page`, of a change that names rows: what the page
    // showed of them (shown-rows.js), which goes with the request.
    updateCell: async (table, rowId, column, value, originalValue, { page } = {}) => {
        const guard = page ? [page] : [];
        const send = requestsForThisDatabase();
        const ask = questionsForThisDatabase('Replacing the large value');
        // Bounded like web-api.js: a prior that keeps changing under the
        // confirmation is reported, not chased forever.
        // The change is asked for once the read below is answered: a Save, undo
        // or redo pressed meanwhile waits for it, but not for the user's answer.
        const asked = host?.changeComing?.() ?? (() => {});
        for (let attempt = 1; attempt <= MAX_OVERSIZED_CELL_REPLACEMENT_ATTEMPTS; attempt++) {
            let metadata;
            try {
                metadata = await send('getCellMetadata', [{
                    table,
                    rowId,
                    column
                }], 'updateCell');
            } catch (error) {
                asked();
                throw error;
            }
            if (
                (metadata.storageClass === 'text' || metadata.storageClass === 'blob')
                && metadata.byteLength > DEFAULT_MAX_CELL_EDIT_BYTES
            ) {
                asked();
                const declined = await ask({
                    title: 'Replace oversized value',
                    message: [formatOversizedCellReplacementWarning(table, column, metadata)],
                    confirmLabel: 'Replace'
                });
                if (declined) {
                    throw new Error(declined.message ?? 'Oversized cell replacement cancelled');
                }
                try {
                    return await send('replaceOversizedCell', [
                        table,
                        rowId,
                        column,
                        value,
                        {
                            storageClass: metadata.storageClass,
                            byteLength: metadata.byteLength
                        },
                        DEFAULT_MAX_CELL_EDIT_BYTES,
                        ...guard
                    ]);
                } catch (error) {
                    if (isOversizedCellReplacementConflictError(error)) {
                        if (attempt < MAX_OVERSIZED_CELL_REPLACEMENT_ATTEMPTS) continue;
                        throw new Error(OVERSIZED_CELL_REPLACEMENT_RETRY_EXHAUSTED_MESSAGE, {
                            cause: error
                        });
                    }
                    throw error;
                }
            }
            try {
                const change = send('updateCell', [
                    table,
                    rowId,
                    column,
                    value,
                    originalValue,
                    DEFAULT_MAX_CELL_EDIT_BYTES,
                    ...guard
                ]);
                asked();
                return await change;
            } catch (error) {
                // The prior grew past the limit between the metadata read and
                // the write (a console script, another window): back through
                // the confirmation rather than failing the edit — the same
                // re-entry hostBridge.ts performs for VS Code.
                if (isOversizedCellReplacementRequiredError(error)) {
                    if (attempt < MAX_OVERSIZED_CELL_REPLACEMENT_ATTEMPTS) continue;
                    throw new Error(OVERSIZED_CELL_REPLACEMENT_RETRY_EXHAUSTED_MESSAGE, {
                        cause: error
                    });
                }
                throw error;
            }
        }
        throw new Error(OVERSIZED_CELL_REPLACEMENT_RETRY_EXHAUSTED_MESSAGE);
    },
    getCellMetadata: (target) => sendRpcRequest('getCellMetadata', [target]),
    openCellReadSession: async (target) => {
        const send = requestsForThisDatabase();
        const session = await send('openCellReadSession', [target]);
        if (typeof session?.sessionId === 'string') cellReadRequests.set(session.sessionId, send);
        return session;
    },
    readCellChunk: (sessionId, byteOffset, maxBytes) =>
        (cellReadRequests.get(sessionId) ?? sendRpcRequest)('readCellChunk', [sessionId, byteOffset, maxBytes]),
    closeCellReadSession: (sessionId) => {
        const send = cellReadRequests.get(sessionId) ?? sendRpcRequest;
        cellReadRequests.delete(sessionId);
        return send('closeCellReadSession', [sessionId]);
    },
    insertRow: (table, data) => sendRpcRequest(
        'insertRow',
        [table, data, DEFAULT_MAX_CELL_EDIT_BYTES]
    ),
    deleteRows: (table, rowIds, page) => sendRpcRequest('deleteRows', [table, rowIds, ...(page ? [page] : [])]),
    /**
     * Drop columns, after telling the user what it costs.
     *
     * TWO facts the desktop used to withhold, both discovered only afterwards:
     *
     * 1. SQLite REFUSES a DROP COLUMN while any index references the column, and
     *    nothing on this lane ever passed `dropDependentIndexes`, so dropping an
     *    indexed column simply always failed ("error in index ... no such
     *    column"). The list is now obtained from the engine and named in the
     *    prompt — the same shape the VS Code host has always used
     *    (hostBridge.ts's showWarningMessage), which is why crud.js already
     *    understands `{cancelled: true}`.
     * 2. A column drop is a HISTORY BARRIER on the desktop (see
     *    BARRIER_METHODS in desktop-host.js): the worker's replay engine has no
     *    column-drop undo, so ⌘Z will not bring the column back. Saying so
     *    before the drop is the difference between a decision and a surprise.
     *
     * The list comes from the worker's `findDependentIndexes` (SQLite itself
     * is the parser), and the exact definitions go back with the drop: the
     * worker re-derives the list inside the drop's savepoint and refuses if
     * an index changed while this prompt was open. Views and triggers that
     * reference the column are SQLite's own refusal; the worker names them
     * in that error (describeColumnDropFailure), which matters on the native
     * engine, whose message alone is "SQL logic error".
     */
    deleteColumns: async (table, columns) => {
        const send = requestsForThisDatabase();
        const ask = questionsForThisDatabase('Drop column');
        const dependentIndexes = await send('findDependentIndexes', [table, columns]);
        if (!Array.isArray(dependentIndexes)) {
            throw new Error('Invalid dependent-index response from the worker');
        }
        const indexNames = dependentIndexes.map(index => {
            if (
                !index
                || typeof index !== 'object'
                || typeof index.identifier !== 'string'
                || typeof index.sql !== 'string'
            ) {
                throw new Error('Invalid dependent-index definition from the worker');
            }
            return index.identifier;
        });
        // Every name here comes out of the database file, so each is a
        // `{name}` part, and each list a `{names}` part (nameParts), never
        // text spliced into the app's: a newline in it would start a
        // paragraph of the app's (modals.js confirmDestructiveAction).
        const paragraphs = [
            [`Drop ${columns.length === 1 ? 'column' : 'columns'} `, ...nameParts(columns), ' from "', { name: table }, '"?']
        ];
        if (indexNames.length > 0) {
            paragraphs.push([
                `These indexes depend on ${columns.length === 1 ? 'it' : 'them'} and will be dropped first: `,
                ...nameParts(indexNames),
                '.'
            ]);
        }
        paragraphs.push('This cannot be undone with ' + modLabel('Z') + ' — it ends the undo history for this database.');
        const declined = await ask({
            title: columns.length === 1 ? 'Drop column' : 'Drop columns',
            message: paragraphs,
            confirmLabel: columns.length === 1 ? 'Drop column' : 'Drop columns'
        });
        if (declined) return declined;
        // OMIT the third argument when there is nothing to confirm rather than
        // pass `undefined`: on the native lane the argument list is serialised
        // as JSON, which has no `undefined`, so a trailing hole would arrive
        // at the worker as an explicit `null` — which its confirmation
        // validator rightly refuses as "not an array". `sendRpcRequest` also
        // truncates trailing holes, but building the list correctly is what
        // makes the intent legible here.
        return send(
            'deleteColumns',
            dependentIndexes.length > 0 ? [table, columns, dependentIndexes] : [table, columns]
        );
    },
    // Omit absent options rather than send `undefined`: the native lane's
    // argument list is JSON (see withoutTrailingUndefined).
    createTable: (table, columns, options) => sendRpcRequest('createTable',
        options === undefined ? [table, columns] : [table, columns, options]),
    getViewDefinition: (view) => sendRpcRequest('getViewDefinition', [view]),
    validateViewDefinition: (view, selectSql, intent) =>
        sendRpcRequest('validateViewDefinition', [view, selectSql, intent]),
    previewViewDefinition: (view, selectSql, limit, intent) =>
        sendRpcRequest('previewViewDefinition', [view, selectSql, limit, intent]),
    createView: (view, selectSql) => sendRpcRequest('createView', [view, selectSql]),
    editView: async (view, selectSql, preserveTriggers, expectedSql, expectedTriggers) => {
        const send = requestsForThisDatabase();
        const ask = questionsForThisDatabase('Edit view');
        let triggerSnapshot = expectedTriggers;
        if (!preserveTriggers) {
            const current = await send('getViewDefinition', [view]);
            // Bind the mutation to the exact trigger set shown in this dialog;
            // the worker rechecks it atomically inside the edit savepoint.
            triggerSnapshot ??= current.triggers ?? [];
            if (current.triggers?.length > 0) {
                const triggerNames = current.triggers.map(trigger => trigger.identifier);
                const declined = await ask({
                    title: 'Drop INSTEAD OF triggers',
                    message: [[
                        'Editing view "', { name: view }, '" without preserving triggers will permanently drop '
                        + 'these INSTEAD OF triggers: ', ...nameParts(triggerNames), '. Continue?'
                    ]],
                    confirmLabel: 'Edit view'
                });
                if (declined) return declined;
            }
        }
        return send('editView', [
            view,
            selectSql,
            preserveTriggers,
            expectedSql,
            triggerSnapshot
        ]);
    },
    dropView: async (view) => {
        const send = requestsForThisDatabase();
        const ask = questionsForThisDatabase('Drop view');
        const current = await send('getViewDefinition', [view]);
        const triggerSnapshot = current.triggers ?? [];
        const triggerNames = triggerSnapshot.map(trigger => trigger.identifier);
        const message = triggerNames.length > 0
            ? [['Drop view "', { name: view }, '"? This will permanently drop its INSTEAD OF triggers: ',
                ...nameParts(triggerNames), '.']]
            : [['Drop view "', { name: view }, '"?']];
        const declined = await ask({
            title: 'Drop view',
            message,
            confirmLabel: 'Drop view'
        });
        if (declined) return declined;
        return send('dropView', [view, current.sql, triggerSnapshot]);
    },
    updateCellBatch: (table, updates, label, page) => sendRpcRequest(
        'updateCellBatch',
        [table, updates, label, DEFAULT_MAX_CELL_EDIT_BYTES, ...(page ? [page] : [])]
    ),
    addColumn: (table, column, type, defaultValue) => sendRpcRequest('addColumn', [table, column, type, defaultValue]),
    fetchTableData: (table, options) => sendRpcRequest('fetchTableData', [table, options]),
    fetchTableCount: (table, options) => sendRpcRequest('fetchTableCount', [table, options]),
    // The page's word that a WITHOUT ROWID grid is about to be edited
    // (edit-intent.js): the engine starts the read of its key order.
    noteEditIntent: (table) => sendRpcRequest('startKeyOrderRead', [table]),
    fetchSchema: () => sendRpcRequest('fetchSchema', []),
    // Desktop-only (the SQL console). The host special-cases this method for
    // the undo barrier before forwarding it to the worker; the default
    // `{}` keeps the worker's own maxRows clamp in charge of the row cap.
    runConsole: (sql, options) => sendRpcRequest('runConsole', [sql, options ?? {}]),
    // The console's Stop (desktop-host.js stopConsoleRun): never a worker
    // call, so it is not held behind the run it stops.
    stopConsoleRun: (force) => sendRpcRequest('stopConsoleRun', [force === true]),
    // A grid copy whose HTML the shell adds: its ticket, asked for at the copy's
    // key press (desktop-host.js copyTicket), and its body with the ticket's
    // number (writeCopy). Absent where the bridge offers neither, so the page
    // builds nothing for them there.
    get copyTicket() {
        return host?.writesCopies === true ? () => sendRpcRequest('copyTicket', []) : undefined;
    },
    get writeCopy() {
        return host?.writesCopies === true ? (body, ticket) => sendRpcRequest('writeCopy', [body, ticket]) : undefined;
    },
    consoleStopAvailability: () => sendRpcRequest('consoleStopAvailability', []),
    getTableInfo: (table) => sendRpcRequest('getTableInfo', [table]),
    getImportTarget: (table) => sendRpcRequest('getImportTarget', [table]),
    // Desktop-only CSV/JSON import (modules/import-data.js). The pick and the
    // read are shell dialog/file I/O answered by the host's global methods;
    // `importRows` is the worker mutation — one call for the whole batch,
    // carrying the same per-value edit cap the single-row insert does. The host
    // adds the undo and transport budgets itself (policy the page cannot lift).
    pickImportSource: () => sendRpcRequest('pickImportSource', []),
    readImportSource: (path) => sendRpcRequest('readImportSource', [path]),
    importRows: (table, rows, options = {}) => sendRpcRequest(
        'importRows',
        [table, rows, {
            ...(options.expectedSchemaVersion === undefined ? {} : { expectedSchemaVersion: options.expectedSchemaVersion }),
            maxEditValueBytes: DEFAULT_MAX_CELL_EDIT_BYTES
        }]
    ),
    getPragmas: () => sendRpcRequest('getPragmas', []),
    setPragma: async (pragma, value) => {
        // Only the WebAssembly engine reads FTS3 and FTS4 tables, and it takes no
        // file in WAL mode (desktop-host.js wasmOnlyTables).
        if (pragma === 'journal_mode' && String(value).toUpperCase() === 'WAL' && host?.walHidesTables?.()) {
            const approved = await confirmDestructiveAction({
                title: 'Change to WAL mode',
                message: [
                    'This database has full-text tables (FTS3 or FTS4), which SQLite Explorer cannot read in a database that is in WAL mode.',
                    'They can be read until the file is closed. After that, change Journal Mode back to DELETE, close the file and open it again. Other programs are not affected.'
                ],
                confirmLabel: 'Change to WAL'
            });
            if (!approved) return { cancelled: true };
        }
        return sendRpcRequest('setPragma', [pragma, value]);
    },
    getExtensionSettings: () => sendRpcRequest('getExtensionSettings', []),
    updateExtensionSetting: (key, value) => sendRpcRequest('updateExtensionSetting', [key, value]),
    ping: () => sendRpcRequest('ping', []),

    // VS Code-only surfaces. Both refuse here, and the wording is the DESKTOP's:
    // this bundle is the desktop app, and the copy inherited from web-api.js
    // told the user about "the web demo" — a product they are not running, with
    // no route to the one the desktop does have (the blob inspector's chunked
    // Load More, which reads any cell through openCellReadSession/readCellChunk).
    prepareCellMediaPreview: (_params, _rowId, _colName, options = {}) => {
        const sourceBytes = Number.isSafeInteger(options.sourceByteLength)
            ? `${options.sourceByteLength} bytes`
            : 'this value';
        return Promise.resolve({
            success: false,
            message:
                `Inline media preview is unavailable for ${sourceBytes}: it exceeds the ` +
                `${MAX_WEBVIEW_BINARY_VALUE_BYTES}-byte webview binary limit, and the desktop ` +
                'shell exposes no host-owned temporary file to render from. ' +
                'Use Load More in the cell inspector to read the value in chunks.'
        });
    },
    cancelCellMediaPreview: () => Promise.resolve(),
    releaseCellMediaPreview: () => Promise.resolve(),
    /**
     * The grid asks before materialising a very large selection. In-page like
     * every other desktop confirmation: `window.confirm` does not present in
     * this webview (see modals.js confirmDestructiveAction).
     */
    confirmLargeSelection: (itemCount, unit) => confirmDestructiveAction({
        title: 'Large selection',
        message:
            `Selecting ${Number(itemCount).toLocaleString()} ${unit} may slow or freeze this window. `
            + 'Use Export for large data operations.',
        confirmLabel: 'Continue'
    }),
    /**
     * The batch-edit, clear-cells and delete-rows paths ask before changing
     * more than LARGE_CHANGE_WARNING_THRESHOLD cells/rows (large-change-guard.js);
     * the caller re-checks the table/connection/content generation after the
     * answer. Same in-page dialog as every other desktop confirmation.
     */
    confirmLargeChanges: (itemCount, unit) => confirmDestructiveAction({
        title: 'Large change',
        message:
            `This operation changes ${Number(itemCount).toLocaleString()} ${unit}. `
            + 'Do you want to continue?',
        confirmLabel: 'Continue'
    }),
    openCellEditor: (params, rowId, colName, colTypes, options = {}) =>
        options.download === true
            ? sendRpcRequest('openCellEditor', [params, rowId, colName, colTypes, options])
            : Promise.resolve({ success: false, message: 'Use Load More in the cell inspector to view this value, or Save Full to download its stored bytes.' }),
    openViewEditor: () => Promise.resolve({ success: false, message: 'Not available in web mode' }),
    readWorkspaceFileUri: () => Promise.resolve(null),
    triggerUndo: () => sendRpcRequest('triggerUndo', []),
    triggerRedo: () => sendRpcRequest('triggerRedo', []),

    // Web-compatible implementations for Blob Inspector
    saveFile: (filename, data) => sendRpcRequest('saveFile', [filename, data]),
    selectFile: () => {
        return new Promise((resolve, reject) => {
            const input = document.createElement('input');
            input.type = 'file';
            input.style.display = 'none';
            const parent = document.body;
            let removed = false;
            const cleanup = () => {
                if (removed) return;
                removed = true;
                parent.removeChild(input);
            };
            input.onchange = async (e) => {
                try {
                    if (e.target.files.length > 0) {
                        const file = e.target.files[0];
                        if (!Number.isSafeInteger(file.size) || file.size < 0) {
                            throw new Error('Unable to determine the selected file size safely.');
                        }
                        if (file.size > DEFAULT_MAX_CELL_EDIT_BYTES) {
                            throw new CellEditPolicyError(
                                'blob',
                                file.size,
                                DEFAULT_MAX_CELL_EDIT_BYTES
                            );
                        }
                        const buffer = await file.arrayBuffer();
                        const data = new Uint8Array(buffer);
                        if (data.byteLength > DEFAULT_MAX_CELL_EDIT_BYTES) {
                            throw new CellEditPolicyError(
                                'blob',
                                data.byteLength,
                                DEFAULT_MAX_CELL_EDIT_BYTES
                            );
                        }
                        resolve({ name: file.name, data });
                    } else {
                        resolve(undefined);
                    }
                } catch (error) {
                    reject(error);
                } finally {
                    cleanup();
                }
            };
            input.oncancel = () => {
                cleanup();
                resolve(undefined);
            };
            // It stays in the page until the chooser answers: WebKit may collect an
            // input that left it, and the chosen file is then never reported.
            parent.appendChild(input);
            input.click();
        });
    }
};
