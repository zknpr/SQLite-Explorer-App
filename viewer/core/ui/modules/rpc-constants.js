// One deadline contract for both VS Code and standalone-web RPC transports.
export const RPC_TIMEOUT_MS = 60000;

const INTERACTIVE_RPC_METHODS = new Set([
    // Audited HostBridge waits: modal UI plus calls whose file/cell materialization
    // or database work has no safe client-side deadline.
    'deleteColumns',
    'editView',
    'dropView',
    'updateCell',
    'updateCellBatch',
    // Every other change the desktop page asks for (desktop-host.js
    // UNDOABLE_METHODS, BARRIER_METHODS), which may wait behind a console write
    // of any length: rejected at 60 s it was made all the same, so a row added
    // again was there twice and a delete said to have failed was saved.
    'insertRow',
    'insertRowBatch',
    'deleteRows',
    'replaceOversizedCell',
    'createTable',
    'createView',
    'addColumn',
    'setPragma',
    'confirmLargeChanges',
    'confirmLargeSelection',
    'openCellEditor',
    'prepareCellMediaPreview',
    'exportDb',
    'refreshFile',
    'saveFile',
    'selectFile',
    'exportTable',
    'showInformationToast',
    'showWarningToast',
    'showErrorToast',
    // Desktop CSV/JSON import (import-data.js; the VS Code host never sends
    // these). `pickImportSource` is a native dialog; `readImportSource` reads
    // up to 64 MiB from wherever the user's file lives; and `importRows` is a
    // mutation — a client deadline that rejected while the worker went on to
    // release the import's savepoint would leave the rows in place with no
    // history entry to undo them.
    'pickImportSource',
    'readImportSource',
    'importRows',
    // A row count gives way to the calls that follow it and is asked again
    // (desktop-host.js countRows), so it waits as long as they take, a console
    // write included. Each time it is asked the engine's query timeout bounds it.
    'fetchTableCount',
    // The desktop SQL console: its engine bounds a read by the query timeout,
    // and a write inside the open transaction runs untimed until it ends or
    // the user stops it (worker.js runConsole, desktop-host.js
    // stopConsoleRun). A client deadline here rejected the run at 60 s while
    // it went on, so the console showed an error, its Stop vanished, and the
    // run's real outcome reached nobody.
    'runConsole',
    // Undo and redo wait for the changes and Saves asked for before them
    // (desktop-host.js takeTurn), and those above take as long as they need.
    'triggerUndo',
    'triggerRedo'
]);

/** The changes the desktop page asks for, by what the status line calls one that takes long (desktop-api.js). */
export const CHANGE_NAMES = Object.freeze({
    updateCell: 'The edit', updateCellBatch: 'The edit', replaceOversizedCell: 'The edit',
    insertRow: 'The insert', insertRowBatch: 'The insert', importRows: 'The import', deleteRows: 'The delete',
    createTable: 'Creating the table', addColumn: 'Adding the column', deleteColumns: 'Dropping the columns',
    createView: 'Creating the view', editView: 'Changing the view', dropView: 'Dropping the view',
    setPragma: 'The setting', triggerUndo: 'Undo', triggerRedo: 'Redo'
});

/**
 * Interactive host calls are intentionally unbounded at the webview transport layer.
 * A fixed client deadline can expire while VS Code owns the confirmation UI;
 * executing after that rejection would make a reported failure mutate data.
 * Database/worker calls beneath the host retain their own operation deadlines.
 * @param {string} method
 * @returns {number|undefined}
 */
export function getRpcTimeoutMs(method) {
    return INTERACTIVE_RPC_METHODS.has(method) ? undefined : RPC_TIMEOUT_MS;
}
