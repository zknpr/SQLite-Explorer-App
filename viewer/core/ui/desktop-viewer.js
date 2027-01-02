/**
 * SQLite Explorer - Desktop Entry Point
 *
 * Tauri desktop build of viewer.js. The webview page IS the host process
 * (see desktop-host.js's own header comment): there is no VS Code extension
 * host and no parent-window/iframe boundary to bridge. `window.__SQLITE_DESKTOP__`
 * (injected by the native shell) is what desktop-host.js uses for file I/O,
 * settings, and native menus.
 */
import { state, persistState, resolveStartupPageSize } from './modules/state.js';
import { backendApi, initDesktopApi } from './modules/desktop-api.js';
import { createDesktopHost, MAX_OPEN_DATABASES } from './modules/desktop-host.js';
import { applyTheme } from './modules/desktop-theme.js';
import { isMenuKey } from './modules/platform.js';
import {
    initSidebar,
    refreshSchema
} from './modules/sidebar.js';
import {
    initExport
} from './modules/export.js';
import {
    invalidateAllCounts,
    keepTableRowCounts,
    setCountCacheDemoMode
} from './modules/count-cache.js';

import {
    initCrud
} from './modules/crud.js';
import {
    clearContentStatus,
    updateStatus,
    showEmptyState,
    showErrorState,
    showLoading,
    initSidebarResize,
    syncPageSizeSelect,
    tellOpenNotice,
    updateToolbarButtons
} from './modules/ui.js';
import {
    closeAllModals,
    closeDatabaseTargetModals,
    confirmDestructiveAction,
    dismissDestructiveConfirmation,
    initModals
} from './modules/modals.js';
import {
    clearSelection,
    loadTableColumns,
    loadTableData,
    initGridInteraction,
    initGridControls,
    updatePagination
} from './modules/grid.js';
import {
    finishCellEdit,
    initEdit,
    leaveCellEdit,
    leaveDatabaseEdit,
    releaseCellEdit,
    releaseCellPreview
} from './modules/edit.js';
import {
    initSettings
} from './modules/settings.js';
import {
    initDragAndDrop
} from './modules/dnd.js';
import { initViews } from './modules/views.js';
import { keepPageStart, syncPageSizeNote, setOwnEditsEchoed } from './modules/grid-data.js';
import {
    applyConnectionResult,
    updateMutationControlCapabilities
} from './modules/connection-state.js';
import { setupGlobalShortcuts } from './modules/global-shortcuts.js';
// Desktop-only. This is the ONLY file allowed to import the console modules:
// console.js bundles CodeMirror 6, and an import from any shared module would
// drag it into the VS Code webview and web-demo bundles too. Pinned by
// tests/unit/console_desktop_wiring.test.ts. console.js itself is imported in
// openConsole: the bundle holds it either way, but its modules, CodeMirror's
// among them, are then evaluated at the first open and not in every window's
// start.
import { sanitizeHistory } from './modules/console-history.js';
import { renderConsoleResults } from './modules/console-results.js';
// The CSV writer dev's SQL workspace uses for its result documents, reused
// verbatim so a console export and an extension export of the same rows are
// the same bytes (quoting, NULL/blob spelling, spreadsheet-formula guard).
import { resultCsv } from '../../src/core/sql-workspace.ts';
// Desktop-only for a different reason than the console's: the tab strip and the
// Open Databases overview render a registry no other target has (VS Code and
// the web demo hold exactly one database). Their markup ships hidden in the
// shared template; this module is what fills it in. Pinned by
// tests/unit/db_tabs.test.ts.
import {
    handleDatabaseShortcut,
    initDatabaseTabs,
    renderDatabaseTabs,
    tellWindowFull
} from './modules/db-tabs.js';
// Desktop-only: CSV/JSON import needs the shell's file dialog and bounded file
// read, which only this build has. Pinned by tests/unit/import_data.test.ts.
import { initImportData, openImportDialog } from './modules/import-data.js';
import { onCancelSave, onHeldChanges, showChangeNotSaved, showChangesHeld, showChangesLost, showChangesPartlyBack, showSaveProgress, syncChangeNotSaved } from './modules/unsaved-notice.js';

// Like the demo, ordinary edits get no host-echoed refreshContent, so
// optimistic count reuse stays off, and a refresh that began while an edit was
// in flight never stands in for the reload after it (grid-data.js
// ownEditGenerationBaseline).
setCountCacheDemoMode(true);
setOwnEditsEchoed(false);

// ============================================================================
// Engine badge (desktop only)
// ============================================================================

/**
 * Status-bar badge naming the engine that serves the current open ('native'
 * tjs sidecar vs 'wasm' sql.js worker). The host reports it in every
 * connection result (initialize + refreshContent), so the badge tracks
 * fallbacks live — QA reads it to know which engine a step actually ran on.
 * The element ships hidden in the shared template; only this desktop entry
 * unhides it.
 */
function updateEngineBadge(engine) {
    if (engine !== 'native' && engine !== 'wasm') return;   // absent on non-desktop results
    state.engine = engine;
    const badge = document.getElementById('engineBadge');
    if (!badge) return;
    badge.textContent = engine;
    badge.dataset.engine = engine;
    badge.hidden = false;
}

/** The read-only reason currently on screen; null when the database is writable. */
let reportedReadOnlyReason = null;

/**
 * Say WHY a database opened read-only, in the engine's own words (an unwritable
 * file, a read-only mount, a read-only directory).
 *
 * Without this the only signals were disabled buttons and the console notice —
 * neither names a cause, and neither is anywhere near the grid the user is
 * looking at. `readOnlyReason` was already computed by the engine's open-time
 * write probe and already carried in every connection result; nothing read it.
 *
 * Reported on CHANGE only: refreshContent fires after every mutating operation
 * and every refresh, and re-posting the same line would keep wiping whatever
 * the user's last action put in the status bar. Switching databases legitimately
 * re-reports, because it is a different file.
 */
function reportReadOnlyReason(reason) {
    const current = typeof reason === 'string' && reason !== '' ? reason : null;
    if (current === reportedReadOnlyReason) return;
    reportedReadOnlyReason = current;
    if (current) updateStatus(current);
}

/** Whether files the shell delivered still wait for their open, or failed theirs: both use the status line next (installed with that lane). */
let moreOpensWait = () => false;
/** The connection result whose notice (tellOpenNotice) the last refresh held back for them; the lane's end says it with what failed. */
let heldOpen = null;

// ============================================================================
// SQL console (desktop only)
// ============================================================================

const READ_ONLY_CONSOLE_NOTICE =
    'This database is opened read-only: the SQL console runs SELECT, VALUES and WITH ... SELECT statements, and refuses any other.';

/**
 * The host closure's `surface` error helper, installed by initSqlConsole.
 * The fallback only ever runs if a console callback fires before init, which
 * nothing can do — it exists so this is never a silent failure.
 */
let consoleSurface = (label) => (err) => console.error(label, err);

/** Built on first open: CodeMirror is not worth constructing for a session that never uses it. */
let sqlConsole = null;

/** In-memory mirror of the persisted `consoleHistory` setting, newest first. */
let consoleHistory = [];

/**
 * Settles once the persisted settings (history included) have been read, or
 * failed to read. openConsole() waits on it so createConsole's first
 * loadHistory() sees the stored list — otherwise the first run would persist
 * a one-entry history over it.
 */
let consoleHistoryReady = Promise.resolve();

/**
 * Autocompletion schema for @codemirror/lang-sql: every table and view name,
 * plus real column names for the table currently loaded in the grid. That is
 * the only object whose columns are in memory — loadTableColumns fills
 * state.tableColumns for the selection alone, and fetching columns for every
 * object would cost one getTableInfo round trip each, per schema refresh.
 *
 * Null-prototype: table names are untrusted database content, and a table
 * literally named `__proto__` would otherwise reassign the object's prototype
 * instead of adding a key.
 */
function getConsoleSchema() {
    const schema = Object.create(null);
    for (const table of state.schemaCache.tables) schema[table.name] = [];
    for (const view of state.schemaCache.views) schema[view.name] = [];
    if (state.selectedTable && state.selectedTable in schema) {
        schema[state.selectedTable] = state.tableColumns.map(column => column.name);
    }
    return schema;
}

/**
 * Export CSV, from the results pane: the set the user is looking at, as CSV,
 * through the same shell save dialog every other desktop export uses
 * (`saveFile` → bridge `saveFileAs`; the shell writes only where the user
 * picks). Page-side entirely — the rows are already here, so no engine round
 * trip and no second query. What is exported is what is displayed: a set the
 * worker capped exports its displayed rows, the same rule dev's SQL workspace
 * states for its result documents.
 */
async function exportConsoleCsv(set, payload) {
    const csv = resultCsv({ headers: set.headers, rows: set.rows }, set.rows.length);
    const filename = payload?.explain === true ? 'query-plan.csv' : 'query-results.csv';
    const result = await backendApi.saveFile(filename, new TextEncoder().encode(csv));
    updateStatus(result?.success === true
        ? `Exported ${set.rows.length} ${set.rows.length === 1 ? 'row' : 'rows'} to ${result.savedAs}`
        : 'CSV export cancelled');
}

/**
 * Runs `sqlText` and renders the outcome into the results pane. Deliberately
 * never rejects: both failure modes (a statement error, the read-only refusal
 * of a statement that is not a read among them, and a worker rejection)
 * belong in the results area the user is already looking at, which is also
 * what keeps console.js's own fallback notice empty.
 */
async function runConsoleSql(sqlText, options) {
    const results = document.getElementById('consoleResults');
    if (!results) return;
    // A read-only database goes to the worker too: it runs the reads and
    // refuses every other statement by name before it runs (worker runConsole).
    const renderOptions = {
        onExportCsv: (set, payload) => {
            exportConsoleCsv(set, payload).catch(consoleSurface('CSV export failed'));
        }
    };
    try {
        // Passed through untouched (`params`, `explain` included). A SQL
        // failure is not a rejection: runConsole resolves with `{ error,
        // multiStatement, mutated, changes }` once execution has begun, so the
        // renderer picks the error branch while the host has already recorded
        // the mutations a half-applied script made.
        renderConsoleResults(results, await backendApi.runConsole(sqlText, options), renderOptions);
    } catch (err) {
        // Only failures that never reached (or never left) the worker land here:
        // transport, RPC timeout, an unbooted database.
        renderConsoleResults(results, {
            error: err instanceof Error ? err.message : String(err),
            // Rough on purpose, and only used on this path: the worker computes
            // an exact `multiStatement` for the failures it can see.
            multiStatement: sqlText.includes(';')
        });
    }
}

function loadConsoleHistory() {
    // Choke point for a hand-edited settings.json: a non-string entry would
    // otherwise reach the module's dropdown builder and throw mid-construction,
    // leaving the console unopenable for the session. Reference-preserving when
    // the list is already clean, so saveConsoleHistory's "nothing recorded"
    // check below still works.
    return sanitizeHistory(consoleHistory);
}

function saveConsoleHistory(list) {
    // pushHistory returns the SAME reference when there was nothing to record,
    // so this skips a settings write (and a disk write) for every such run.
    if (list === consoleHistory) return;
    consoleHistory = list;
    backendApi.updateExtensionSetting('consoleHistory', list)
        .catch(consoleSurface('History save failed'));
}

/** Console mode lives in one place: the class on .main-panel. */
function isConsoleOpen() {
    return document.querySelector('.main-panel')?.classList.contains('console-mode') === true;
}

/**
 * Read-only databases get the editor under a notice that only reads run.
 * Re-applied on every refreshContent so opening a read-only file while the
 * console is up shows the notice immediately.
 */
function applyConsoleAvailability() {
    const notice = document.getElementById('consoleNotice');
    if (!sqlConsole || !notice) return;
    notice.textContent = state.isReadOnly ? READ_ONLY_CONSOLE_NOTICE : '';
    notice.hidden = !state.isReadOnly;
    // Only on the transition: show() focuses the editor, and this also
    // runs on every refreshContent, which must not yank focus out of
    // whatever the user is doing.
    if (!sqlConsole.isOpen()) sqlConsole.show();
}

async function openConsole() {
    const panel = document.querySelector('.main-panel');
    const container = document.getElementById('consoleContainer');
    const host = document.getElementById('consoleHost');
    if (!panel || !container || !host) return;

    await consoleHistoryReady;
    // Before the check below, with nothing awaited after it: two opens in
    // flight together build one console.
    const { createConsole } = await import('./modules/console.js');
    sqlConsole ??= createConsole({
        container: host,
        runSql: runConsoleSql,
        loadHistory: loadConsoleHistory,
        saveHistory: saveConsoleHistory,
        getSchema: getConsoleSchema,
        onClose: closeConsole,
        // The Stop control's engine side (desktop-host.js stopConsoleRun),
        // and the in-page question: window.confirm does not present here.
        stop: {
            availability: () => backendApi.consoleStopAvailability(),
            request: (force) => backendApi.stopConsoleRun(force),
            confirm: (dialog) => confirmDestructiveAction(dialog),
            dismiss: (answer) => dismissDestructiveConfirmation(answer)
        }
    });
    // Every open captures current state. The refreshContent hook alone is not
    // enough: picking a table in the sidebar goes straight to selectTableItem,
    // which reloads state.tableColumns without any host round trip — so a
    // console reopened after a table switch would otherwise autocomplete the
    // PREVIOUS table's columns and offer the new one none. Redundant by one
    // compartment reconfigure on the very first open (createConsole just read
    // the same getSchema()); that costs a single dispatch.
    refreshConsoleSchema();

    container.hidden = false;
    panel.classList.add('console-mode');
    applyConsoleAvailability();
}

function closeConsole() {
    const container = document.getElementById('consoleContainer');
    // The module keeps its own open/closed state (isOpen() mirrors its mount's
    // `hidden`), and applyConsoleAvailability reads it to decide whether an
    // open is a transition worth focusing. Hiding only the container would
    // leave the module believing it is still open, so the next open would skip
    // show() and never focus the editor. One notion of "open", two elements
    // kept in step.
    sqlConsole?.hide();
    document.querySelector('.main-panel')?.classList.remove('console-mode');
    if (container) container.hidden = true;
}

function toggleConsole() {
    if (!isConsoleOpen()) return openConsole();
    closeConsole();
    return Promise.resolve();
}

/** No-op until the console has been opened, since createConsole is lazy. */
function refreshConsoleSchema() {
    sqlConsole?.refreshSchema();
}

/**
 * Desktop-only console wiring. `surface` is the host closure's error helper.
 */
function initSqlConsole(surface) {
    consoleSurface = surface;

    const button = document.getElementById('btnSqlConsole');
    if (button) {
        // Ships hidden in the shared template: VS Code and the web demo have
        // no console, and neither runs this init.
        button.hidden = false;
        button.addEventListener('click', () => {
            toggleConsole().catch(surface('SQL console failed'));
        });
    }

    // Picking a table or view means "show me that data", so it leaves console
    // mode. Delegated on the same element and matched with the same selector
    // sidebar.js uses for selection (a `.list-item` carrying both data-name and
    // data-type), registered separately so neither module knows about the other.
    document.getElementById('sidebarPanel')?.addEventListener('click', (event) => {
        const item = event.target?.closest?.('.list-item');
        if (item?.dataset.name && item.dataset.type) closeConsole();
    });
}

// ============================================================================
// Webview methods the desktop host invokes directly
// ============================================================================

/**
 * The body of webviewMethods.refreshContent. Split out so the method can
 * publish the in-flight broadcast on `state.contentRefreshPromise`, exactly as
 * the VS Code twin does (rpc.js refreshContent): edit.js's Tab-advance awaits
 * it, because a broadcast whose schema fetch outlives the post-edit row load
 * would otherwise supersede that load and drop the advance.
 */
async function refreshContentOnce(filename, connectionResult, contentChange) {
    // Same contract as the VS Code twin in rpc.js: this broadcast means
    // the database changed in a way this webview didn't perform itself
    // (undo/redo, a console script, a reload, a database switch), so every
    // positional intent is dropped and the content revision advances so a
    // delayed destructive intent captured before it refuses to complete.
    // Only a cell edit's undo/redo, in a database whose last schema load
    // found no trigger, keeps the tables' unfiltered counts. Neither desktop
    // engine reports hasTriggers (worker.js fetchSchema), and the demo-mode
    // cache keeps nothing anyway, so on the desktop every refresh still
    // drops every count.
    if (!connectionResult && contentChange?.modificationType === 'cell_update'
        && state.schemaCache.hasTriggers === false) {
        keepTableRowCounts(state.schemaCache.tables.map(table => table.name));
    } else {
        invalidateAllCounts();
        if (connectionResult?.rowsUnmoved === true) keepPageStart();
    }
    // That answer described the schema before this change; an overlapping
    // refresh must not trust it until the reload below replaces it.
    state.schemaCache.hasTriggers = undefined;
    // As rpc.js does: expire a completed action's status (updateStatus
    // clearOnRefresh) before any await, so a status set while this refresh
    // runs is not the one cleared.
    clearContentStatus();
    const contentGeneration = ++state.contentGeneration;
    state.isRefreshingContent = true;
    updateMutationControlCapabilities();
    const priorConnectionGeneration = state.connectionGeneration;
    if (connectionResult) {
        applyConnectionResult(connectionResult);
        updateEngineBadge(connectionResult.engine);
        reportReadOnlyReason(connectionResult.readOnlyReason);
    }
    // The host advances its generation only on a real (re)open, so this
    // is true for a refresh/reload and false for an ordinary edit echo.
    const connectionReplaced = !!connectionResult
        && state.connectionGeneration !== priorConnectionGeneration;
    // A text typed in a cell editor is not this refresh's to drop: its editor
    // stays, unless what it was opened on is gone.
    const gone = connectionReplaced ? 'the database was read again'
        : state.reloadRequiredReason || !state.isDbConnected ? 'its database has to be opened again' : null;
    if (gone) releaseCellPreview(gone);
    closeDatabaseTargetModals({
        connectionReplaced, keep: !gone && state.cellPreviewInfo?.dirty ? 'cellPreviewModal' : null
    });
    clearSelection();
    // Pins name records. An undo/redo names the records it removed or moved
    // (desktop-history-change.js), so pins stay on theirs; any other refresh
    // clears them.
    const rowIdentity = connectionResult ? undefined : contentChange?.rowIdentity;
    if (!rowIdentity) {
        state.pinnedRowIds.clear();
    } else if (rowIdentity.table === state.selectedTable && state.pinnedRowIds.size > 0) {
        const pins = new Map(Array.from(state.pinnedRowIds, id => [String(id), id]));
        for (const id of rowIdentity.removedRowIds) pins.delete(String(id));
        // Every move reads the pins as they were: a batch can shift keys
        // along a chain (2 -> 3, 3 -> 4).
        const moved = [];
        for (const [before, after] of rowIdentity.movedRowIds) {
            if (pins.delete(String(before))) moved.push(after);
        }
        state.pinnedRowIds.clear();
        for (const id of [...pins.values(), ...moved]) state.pinnedRowIds.add(id);
        persistState();
    }
    releaseCellEdit(gone);
    updateToolbarButtons();
    // False when the selected table's reload did not complete (superseded or
    // failed): this refresh then must not mark its generation refreshed. A
    // superseded one answers so, as a newer load shows what this one would have.
    let reloaded = true;
    let superseded = false;
    try {
        if (state.reloadRequiredReason) {
            // The host retired this connection (rpc.js twin): its file was
            // replaced, moved or deleted underneath the engine, or a reopen
            // failed. Fetching the schema would only fail again and paint over
            // the one action that recovers it — the Reload Database button.
            showErrorState(state.reloadRequiredReason);
            updateStatus('Reload Database to open the current file.');
            return { success: false, reloadRequired: true };
        }
        if (state.isDbConnected) {
            if (connectionReplaced) {
                // The reopen replaced the logical database even when table
                // names and rowids collide: nothing rendered from the old
                // one may survive into the reload below.
                state.pinnedColumns.clear();
                state.tableColumns = [];
                state.gridData = [];
                state.gridExactIntegerTexts = {};
                state.gridOversizedCells = {};
                state.gridReadOnlyRowReasons = {};
                state.keysetAnchors = null;
                state.renderedTable = null;
                showLoading();
                updateToolbarButtons();
                persistState();
            }
            // A broadcast view refresh may change projection and row order.
            if (state.selectedTable && state.selectedTableType === 'view') persistState();

            if (!await refreshSchema()) return { success: false, superseded: true };
            const tableExists = state.schemaCache.tables.some(t => t.name === state.selectedTable) ||
                                state.schemaCache.views.some(v => v.name === state.selectedTable);
            if (!tableExists && state.selectedTable) {
                releaseCellEdit('its table is gone');
                clearSelection();
                state.selectedTable = null;
                state.selectedTableType = null;
                state.selectedTableIdentity = null;
                document.getElementById('tableNameLabel').textContent = 'No table selected';
                showEmptyState();
                persistState();
                updateToolbarButtons();
            } else if (state.selectedTable) {
                const columns = await loadTableColumns();
                if (columns) {
                    const rows = await loadTableData(false);
                    reloaded = rows === true;
                    superseded = rows === undefined;
                } else {
                    if (connectionReplaced) {
                        showErrorState('Could not load table columns after reloading the database.');
                    }
                    reloaded = false;
                    superseded = columns === undefined;
                }
            } else {
                // No table is selected (a fresh open, or the selected one was
                // dropped and cleared above): draw the empty state so a spinner
                // shown earlier in this refresh (connectionReplaced, or the open
                // path) is never left up. The pre-refactor refreshContent cleared
                // it with a standalone `if (!state.selectedTable)` block; the
                // extraction into refreshContentOnce dropped that fallback, which
                // left a fresh open stuck on "Loading…" with the grid never drawn.
                document.getElementById('tableNameLabel').textContent = 'No table selected';
                showEmptyState();
                updateToolbarButtons();
            }
        }
        // Closes the console-DDL loop: a mutating console run makes the host
        // call back here, and the autocompletion schema rebuilds from the
        // freshly loaded schemaCache. Placed after loadTableColumns rather
        // than immediately after refreshSchema() so the selected table's
        // columns are the new ones too.
        refreshConsoleSchema();
        if (isConsoleOpen()) applyConsoleAvailability();
        if (!reloaded) return { success: false, ...(superseded ? { superseded } : {}) };
        // reloadAfterOwnMutation and the Tab-advance (grid-data.js, edit.js)
        // skip their own row load when the newest refresh has reloaded.
        if (state.contentGeneration === contentGeneration) {
            state.refreshedContentGeneration = contentGeneration;
            // Held back, it is told at the end of those opens or when its database is shown next.
            heldOpen = moreOpensWait() ? connectionResult : null;
            if (!heldOpen) tellOpenNotice(connectionResult);
        }
        return { success: true };
    } finally {
        // A newer broadcast owns the flag now; only the latest one clears it.
        if (state.contentGeneration === contentGeneration) {
            state.isRefreshingContent = false;
            updateMutationControlCapabilities();
            updateToolbarButtons();
        }
    }
}

/**
 * Methods the desktop host (desktop-host.js) calls directly via
 * host.setWebviewMethods(webviewMethods) — no message channel involved.
 */
const webviewMethods = {
    async refreshContent(filename, connectionResult, contentChange) {
        const refresh = refreshContentOnce(filename, connectionResult, contentChange);
        state.contentRefreshPromise = refresh;
        try {
            return await refresh;
        } finally {
            // Only the newest broadcast owns the slot (same rule as the
            // isRefreshingContent flag inside refreshContentOnce).
            if (state.contentRefreshPromise === refresh) state.contentRefreshPromise = null;
        }
    },

    /**
     * The registry changed: a database was opened or closed, a save cleared a
     * dirty mark, or the active pointer moved. The tab strip and the sidebar's
     * Open Databases overview both render from this one list.
     */
    async databasesChanged(list) {
        renderDatabaseTabs(list);
        syncChangeNotSaved(list);
        // A reload can move a database to the other engine.
        updateEngineBadge(list.find(database => database.isActive)?.engine);
        return { success: true };
    },

    /** Auto-Commit could not save a change; the change itself is answered as made. */
    changeNotSaved(notice) { showChangeNotSaved(notice); },

    /** SQLite took back the unsaved changes of a database; its history is cleared already. */
    changesLost(notice) { void showChangesLost(notice); },

    /** The same, and only the first of them could be put back. */
    changesPartlyBack(notice) { void showChangesPartlyBack(notice); },

    /** The unsaved changes of a database are kept but not in it, or that is over. */
    changesHeld(notice) { showChangesHeld(notice); },

    /** Where a Save that waits for another program stands. */
    saveProgress(progress) { showSaveProgress(progress); },

    /** Another database is about to take this one's place: store what is typed in an open cell editor. */
    leavingDatabase() { leaveCellEdit(); },

    /**
     * A database switch replaced every per-database field of `state` (the host
     * swaps them wholesale — desktop-host.js `setActiveDb`). Everything the
     * swap cannot reach has to follow it here, before refreshContent repaints.
     *
     * The rule for what belongs in this handler: any DOM that mirrors
     * per-database state and is NOT re-rendered by the reload. Per-column
     * filter inputs and the sidebar tree are rebuilt from state, so they are
     * absent; the toolbar label, the two static filter inputs, the status line
     * and the pager are not, and each one left alone would describe the
     * OUTGOING database over the incoming one's content.
     */
    async databaseSwitched() {
        // What the last refresh held back is about the database just left,
        // and is told when that one is next shown.
        heldOpen = null;
        // The active tab and the highlighted overview row. `databasesChanged`
        // has already fired for this switch, so this is belt-and-braces on
        // purpose: the chrome must not depend on the host's notification ORDER
        // to end up pointing at the database the page is now showing.
        renderDatabaseTabs();

        // The toolbar's table name. Written only by the sidebar/rpc/views
        // selection paths, so a switch never touches it — it would keep naming
        // the outgoing database's table above the incoming one's rows.
        const label = document.getElementById('tableNameLabel');
        if (label) label.textContent = state.selectedTable ?? 'No table selected';

        const globalFilter = document.getElementById('filterInput');
        // Assigning an unchanged value moves the caret in some engines; only
        // write on a real divergence.
        if (globalFilter && globalFilter.value !== state.filterQuery) {
            globalFilter.value = state.filterQuery;
        }
        const clearFilter = document.getElementById('btnClearFilter');
        if (clearFilter) clearFilter.hidden = state.filterQuery.length === 0;
        const sidebarFilter = document.getElementById('sidebarFilterInput');
        if (sidebarFilter && sidebarFilter.value !== state.sidebarFilter) {
            sidebarFilter.value = state.sidebarFilter;
        }

        // A cell preview, a view editor or a BLOB inspector is showing content
        // from the database the user just left, and its Save would now target a
        // different file. Dismiss them all, running each one's cleanup.
        closeAllModals();

        if (!state.selectedTable) {
            // The reload has nothing to draw for this database, so nothing
            // would replace what is on screen: the grid keeps the outgoing
            // database's rows, and the status line and pager keep its record
            // count and page numbers. updatePagination reads the freshly
            // restored (zeroed) counters, so it resets the pager to 1 / 1 with
            // the arrows disabled.
            showEmptyState();
            updateStatus('Ready');
            updatePagination();
            // The lowered page-size note beside the Rows selector describes
            // the outgoing database's page, and no page replaces it here.
            syncPageSizeNote(false);
        }
        return { success: true };
    },

    async updateColorScheme(scheme) {
        document.documentElement.style.colorScheme = scheme;
        return { success: true };
    },

    async updateCellEditBehavior(value) {
        state.cellEditBehavior = value;
        return { success: true };
    },

    /** Another window's Configuration changed the theme. */
    async updateTheme(value) {
        applyTheme(value);
        return { success: true };
    },
};

// ============================================================================
// Main initialization
// ============================================================================

/** Shows the empty database host.start() booted. */
async function connectFirstDatabase() {
    updateStatus('Connecting to database...');

    // Initialize connection - the desktop host handles this
    const result = await backendApi.initialize();
    if (!applyConnectionResult(result)) {
        throw new Error(state.reloadRequiredReason || 'Failed to connect to database');
    }
    updateEngineBadge(result.engine);

    // Test connection
    await backendApi.ping();

    // Load schema
    await refreshSchema();
    // A no-op on a cold boot (the console is built lazily on first open,
    // from this same cache); it matters on a re-init, and keeps the schema
    // feed in one place with the refreshContent hook above.
    refreshConsoleSchema();

    updateStatus('Ready');
    showEmptyState();
}

/**
 * `launchOpens`: null for a window that started with the empty database, else
 * what waits for the files the shell held for this launch (host.start left
 * that database out).
 */
async function initializeApp(launchOpens = null) {
    try {
        // BEFORE the modules that consume them. host.start() has already loaded
        // the settings file, so this is a resolved in-page read, not I/O — and
        // `.catch` keeps a settings failure from costing the whole app: it falls
        // back to built-in defaults, which is what the desktop silently did with
        // these three keys until now.
        const startupSettings = await backendApi.getExtensionSettings().catch(err => {
            console.error('Settings unavailable at startup:', err);
            updateStatus(`Settings unavailable, using defaults: ${err.message}`);
            return {};
        });
        // sqliteExplorer.defaultPageSize was declared and inert on the desktop:
        // resolveStartupPageSize is called only from the VS Code entry, which
        // reads it off an HTML-template dataset this page does not have. There
        // is no persisted in-grid choice to outrank it here (see
        // desktop-api.js's getVsCodeState), so the setting IS the startup value.
        state.rowsPerPage = resolveStartupPageSize(startupSettings.defaultPageSize, undefined);
        syncPageSizeSelect(state.rowsPerPage);

        // Initialize Modules (Event Listeners)
        initSidebar();
        initCrud();
        initExport();
        initModals();
        initSettings();
        initEdit();
        initGridControls();
        initGridInteraction();
        initSidebarResize(
            startupSettings.sidebarWidth > 0 ? { initialWidth: startupSettings.sidebarWidth } : {}
        );
        initDragAndDrop();
        initViews();
        // The mutation controls start disabled and only a connection result
        // enables them — the same gate the VS Code entry point applies.
        updateMutationControlCapabilities();

        if (launchOpens) {
            // The file's own open connects, loads the schema and sets the
            // status, as it does in a running app.
            updateStatus('Opening database...');
        } else {
            await connectFirstDatabase();
        }

        setupGlobalShortcuts();

        // `surface` (used by the handlers below) is a local of the
        // host.start().then() closure and isn't in scope here — initializeApp
        // is a top-level function only *called* from inside that closure, so
        // this inlines the same no-silent-failures handling. Plain .catch
        // (no `?.`) is safe: the optional chain above already short-circuits
        // the whole expression, including this .catch, when viewerReady is
        // absent (older shells); when present, both the dev harness mock and
        // bridge.js's real invoke() always return a genuine Promise.
        const ready = window.__SQLITE_DESKTOP__?.viewerReady?.();
        // Before a failed signal is reported: a window none of whose files
        // opened gets the empty database here, which sets the status too.
        if (launchOpens) await launchOpens(ready);
        ready?.catch((err) => {
            console.error(err);
            updateStatus(`Ready signal failed: ${err.message}`);
        });

    } catch (err) {
        console.error('Init error:', err);
        showErrorState(err.message);
    }
}

const bridge = window.__SQLITE_DESKTOP__;
if (!bridge) {
    document.body.innerHTML = '<p style="padding:2em;font-family:sans-serif">'
        + 'Desktop bridge missing: this page must run inside the SQLite Explorer shell '
        + 'or the dev harness.</p>';
} else {
    state.isDesktop = true;
    document.body.classList.add('desktop-app');

    const host = createDesktopHost({
        bridge,
        createWorker: () => new Worker('./worker.js'),
        // Refresh over unsaved edits and the save an export needs first ask
        // in-page: window.confirm never presents in the shell.
        confirmAction: confirmDestructiveAction,
        // A WebAssembly worker kept ready for the next open while a
        // WebAssembly database is open (desktop-host.js spareWorker).
        prepareSpareWorker: true,
        // What the shell's read handed a WebAssembly open, kept for a reopen
        // of the unchanged file (desktop-host.js keptImages).
        keepFileImages: true
    });
    initDesktopApi(host);
    host.setWebviewMethods(webviewMethods);
    onCancelSave(host.cancelSave);
    onHeldChanges({ tryAgain: host.tryHeldChanges, discard: host.discardHeldChanges });

    host.start().then(() => {
        // Registered only after host.start() resolves. Both handlers reach
        // into the worker (openDatabaseViaDialog/saveToDisk/triggerUndo/...),
        // which doesn't exist until start() has booted it — registering
        // earlier would let an early menu click or Cmd+O land on a null
        // worker. A launch that brings files has no database until the first
        // of them is open: until then a command that needs one is refused by
        // name (requireActiveEntry), and Open works.
        //
        // No-silent-failures: there is no VS Code host to log a swallowed
        // rejection to here, so menu/file-open failures must reach the user,
        // not just the console.
        const surface = (label) => (err) => {
            console.error(err);
            // Rust command refusals arrive as strings through Tauri invoke.
            updateStatus(`${label}: ${err?.message ?? err}`);
        };

        // The status line is the app's only feedback channel, and every file
        // the app writes for the user answers the same { success, savedAs }
        // contract — where `success:false` means "the save dialog was
        // cancelled", NOT "it failed" (failures reject). Reporting it is what
        // stops a cancelled operation from reading as a completed one.
        const reportSave = (result) => {
            if (result?.success === true) updateStatus(`Saved ${result.savedAs}`);
            else if (result?.reason === 'cancelled') updateStatus('Save cancelled');
            // A read-only database cannot be saved and never had anything
            // pending; "Saved" there reads as a completed write of data the
            // file does not contain.
            else if (result?.reason === 'read-only') updateStatus(result.message);
            // The footer's own line says what it waits for (saveProgress).
            else if (result?.reason === 'waiting') updateStatus('Not saved yet');
            // 'no-database': nothing to save and nothing to tell the user —
            // the registry is only ever empty when the engine itself died, and
            // initializeApp has already put that on screen.
        };
        // ⌘S / File > Save. A database with no file yet routes to Save As
        // inside the host, so this one call covers both. A value still in a cell
        // editor is written first; refused, it stops the save and its own message
        // stays. A switch meanwhile does not change which database is saved.
        const saveActiveDatabase = async () => {
            const database = host.activeDatabaseId();
            const asked = host.saveAsked(database);
            try {
                if (await finishCellEdit()) reportSave(await host.saveToDisk(database,
                    () => updateStatus('Saving when the running change or query ends'), { waitForLock: true, asked }));
            } catch (error) {
                surface('Save failed')(error);
            }
        };

        // A refused undo/redo is not a failure, so it never rejects — and until
        // this reported it, ⌘Z after a column drop or a mutating console script
        // was indistinguishable from a dead keystroke. DDL and console runs
        // record a BARRIER (they cannot be replayed by the history engine), and
        // the barrier is what the user needs named.
        const reportHistoryStep = (label) => (result) => {
            if (result?.performed === true) return;
            if (result?.reason === 'barrier') {
                updateStatus(
                    `${label} stops here: "${result.barrierDescription}" cannot be reversed by the `
                    + 'history engine. Save, or use File > Refresh to reload the file from disk.'
                );
                return;
            }
            updateStatus(`Nothing to ${label.toLowerCase()}`);
        };

        // File > Export Database — the whole-database "save a copy" route. The
        // host picks the lane (native: sidecar VACUUM INTO → shell atomic move,
        // out of band so it is not bound by the 16 MiB stdio frame cap; WASM:
        // exported bytes → save dialog), and both answer the same contract.
        const exportDatabaseCopy = async () => {
            updateStatus('Exporting database…');
            const result = await backendApi.exportDb();
            updateStatus(result?.success === true
                ? `Exported to ${result.savedAs}`
                : 'Database export cancelled');
        };

        const openFromDialog = () => host.openDatabaseViaDialog().catch((error) => {
            surface('Open failed')(error);
            if (error?.windowFull) tellWindowFull([error.windowFull], MAX_OPEN_DATABASES);
        });

        bridge.onMenu(async (id) => {
            if (id === 'open-db') await openFromDialog();
            else if (id === 'save-db') await saveActiveDatabase();
            else if (id === 'export-db') await exportDatabaseCopy().catch(surface('Database export failed'));
            else if (id === 'refresh-db') {
                const leaving = leaveCellEdit();
                if (leaving && !await leaving) return;
                const result = await host.refreshFromDisk().catch(surface('Refresh failed'));
                if (result?.cancelled) updateStatus('Refresh cancelled');
            }
            else if (id === 'sql-console') await toggleConsole().catch(surface('SQL console failed'));
            else if (id === 'import-data') await openImportDialog().catch(surface('Import failed'));
            else if (id.startsWith('theme:')) {
                const theme = applyTheme(id.slice('theme:'.length));
                await backendApi.updateExtensionSetting('theme', theme).catch(surface('Theme change failed'));
            }
        });

        // Native "Open With"/recents deliver a path directly, bypassing the
        // in-webview dialog flow above. Optional: older shells and the dev
        // harness don't implement onOpenFile.
        //
        // Sequential, for the same reasons the drop lane below is — but the
        // shell emits ONE event PER PATH here (a Finder multi-selection is N
        // `desktop-open-file` events, not one array), so the loop that
        // serialises the drop batch has no batch to loop over. The chain is
        // what carries the ordering ACROSS handler invocations: without it a
        // 14-file "Open With" starts 14 independent opens, which race the
        // registry's cap check and leave an arbitrary database active instead
        // of the last one the user asked for.
        //
        // Every link ends in a `.catch`, so the chain can never settle
        // rejected: a file that fails to open is reported and the next one is
        // still attempted. An open that succeeds ends in "Ready" on the same
        // line, so what failed is said again once the last one is through. The
        // files the window had no room for are also named in one message then.
        let shellOpenChain = Promise.resolve();
        let shellOpensLeft = 0;
        let shellOpenFailures = [];
        let shellOpensRefused = [];
        const openShellPath = (path) => {
            shellOpensLeft++;
            shellOpenChain = shellOpenChain
                .then(() => host.openFromShellPath(path))
                .catch((error) => {
                    console.error(error);
                    shellOpenFailures.push(`Could not open ${path.split(/[\\/]/).filter(Boolean).pop() ?? path}: ${error?.message ?? error}`);
                    if (error?.windowFull) shellOpensRefused.push(error.windowFull);
                    updateStatus(shellOpenFailures.join(' '));
                })
                .then(() => {
                    if (--shellOpensLeft > 0 || shellOpenFailures.length === 0) return;
                    const failures = shellOpenFailures.join(' ');
                    shellOpenFailures = [];
                    if (!tellOpenNotice(heldOpen, failures)) updateStatus(failures);
                    if (shellOpensRefused.length > 0) tellWindowFull(shellOpensRefused.splice(0), MAX_OPEN_DATABASES);
                });
        };
        bridge.onOpenFile?.(openShellPath);
        moreOpensWait = () => shellOpensLeft > 1 || shellOpenFailures.length > 0;

        // Files dropped on the window. Tauri handles OS drag-and-drop natively,
        // so this arrives as PATHS from the shell rather than as an HTML5 drop
        // the page could see (dnd.js's cell-upload handlers are registered for
        // the VS Code and web builds and never fire here for that reason).
        //
        // One after the other, in the line above: openFromPath dedupes by
        // canonical path and each open activates the database it opened, so
        // racing a multi-file drop would leave the last one to RESOLVE active
        // rather than the last one dropped, and would boot every engine at once.
        bridge.onDragDropPaths?.((paths) => {
            for (const path of paths ?? []) openShellPath(path);
        });

        // VS Code intercepts these outside the webview; the desktop wires them here.
        document.addEventListener('keydown', async (event) => {
            // Mirrors hasActiveTextEditor() in modules/global-shortcuts.js:12-21
            // (not exported, so replicated here) — keep this the one definition
            // of "user is typing" in this file if that function's logic changes.
            const inEditor = state.editingCellInfo
                || document.activeElement?.tagName === 'INPUT'
                || document.activeElement?.tagName === 'TEXTAREA'
                || event.target?.tagName === 'INPUT'
                || event.target?.tagName === 'TEXTAREA'
                || event.target?.isContentEditable === true;
            const primary = event.metaKey || event.ctrlKey;
            if (!primary) return;
            // ⌘1-9 and ⌘W over the open databases. Two placements matter here.
            //
            // BEFORE the "user is typing" guard, unlike every shortcut below:
            // these are window-management chords, not text ones, and no text
            // control claims them. Deferring to `inEditor` would make ⌘W mean
            // "close this database" or "close the whole window" depending on
            // whether focus happened to be in the filter box — the more
            // destructive of the two being the accidental one. Closing a tab
            // with unsaved changes prompts, so the aggressive reading is safe.
            //
            // BEFORE the ⌘S/⌘O chain because ⌘W is only ours while a second
            // database is open: at one it returns null having touched nothing,
            // and the event falls through un-prevented to the shell's Close
            // Window accelerator. Page-level rather than a menu item for the
            // same reason ⌘S and ⌘O are — AppKit resolves menu key equivalents
            // against the active keyboard layout and silently drops the ones it
            // cannot reach.
            //
            // The .catch is a backstop: db-tabs.js already surfaces its own
            // failures (its click handlers have no caller to do it for them).
            const databaseAction = handleDatabaseShortcut(event);
            if (databaseAction) {
                await databaseAction.catch(surface('Database action failed'));
                return;
            }
            // Save and Open also act while the user types, as their menu items
            // do. On Windows this is the only thing that takes the key: WebView2
            // hands a focused page's keys to no menu (src-tauri/src/shell_keys.rs).
            // Undo and redo stay the text field's own.
            if (inEditor && !isMenuKey(event, 's') && !isMenuKey(event, 'o')) return;
            const key = event.key.toLowerCase();
            // WKWebView hands key equivalents to the page BEFORE menu
            // dispatch and these preventDefault, so on macOS THIS path — not
            // the menu handler — is what actually runs on ⌘S/⌘O/⌘Z. It needs
            // the same failure surfacing the menu path has: a genuine COMMIT
            // failure (disk full, dead sidecar) or open failure must reach
            // the user, not die as an unhandled rejection behind a
            // still-dirty title.
            if (key === 'z' && !event.shiftKey) {
                event.preventDefault();
                await backendApi.triggerUndo().then(reportHistoryStep('Undo'), surface('Undo failed'));
            }
            else if ((key === 'z' && event.shiftKey) || key === 'y') {
                event.preventDefault();
                await backendApi.triggerRedo().then(reportHistoryStep('Redo'), surface('Redo failed'));
            }
            else if (key === 's') { event.preventDefault(); await saveActiveDatabase(); }
            else if (key === 'o') { event.preventDefault(); await openFromDialog(); }
        });

        // Independent of worker boot: never blocks initializeApp() on the
        // settings round trip. openConsole() does wait on it (the console's
        // history lives in the same payload); `.catch` makes that wait
        // unrejectable, so a settings failure costs an empty history, not a
        // console that refuses to open.
        consoleHistoryReady = backendApi.getExtensionSettings().then(s => {
            applyTheme(s.theme);
            consoleHistory = sanitizeHistory(s.consoleHistory);
        }).catch(console.error);

        initSqlConsole(surface);
        initImportData({ surface });
        // After start(): the first render reads host.listDatabases(), which
        // only holds the boot database once start() has booted it. Both
        // presentations stay hidden at that one database anyway — this is what
        // arms them for the first databasesChanged.
        initDatabaseTabs({ host, surface, leaveDatabase: leaveDatabaseEdit });

        // No database after start(): the shell holds files for this launch.
        // Their events come before viewer_ready's answer, so each is in the
        // chain by then; one that came later would only be opened after the
        // empty database started, as in any window.
        const launchOpens = async (ready) => {
            await ready?.catch(() => {}); // reported by initializeApp
            const ensured = shellOpenChain.then(() => host.ensureDatabase());
            shellOpenChain = ensured.catch(() => {}); // a later file still opens
            await ensured;
        };
        return initializeApp(host.listDatabases().length === 0 ? launchOpens : null);
    }).catch(err => {
        console.error('Desktop init error:', err);
        showErrorState(err.message);
    });
}
