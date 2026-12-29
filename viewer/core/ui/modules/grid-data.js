import { createSafeColumnState, persistState, state } from './state.js';
import { backendApi } from './api.js';
import { updateStatus, showLoading, showErrorState, updateToolbarButtons } from './ui.js';
import { updatePagination, renderDataGrid } from './grid-render.js';
// Closes a module cycle (grid-selection → sidebar → grid.js → here), which is
// safe because the binding is a hoisted function declaration only called at
// runtime — the same shape grid-actions.js already relies on.
import { clearCellSelection } from './grid-selection.js';
import { releaseCellEdit } from './edit.js';
import { resetMatchNav } from './match-nav.js';
import { keepSelectedRowsShown } from './shown-rows.js';
import { getActiveFilterValue } from '../../../src/core/filter-utils.ts';
import { getErrorMessage } from './utils.js';
import {
    buildCountIdentity,
    currentRowOrder,
    getCachedCount,
    normalizeCountResult,
    prepareCountStore
} from './count-cache.js';

// Column metadata is a separate RPC from row data. Keep its own generation so
// an older table click cannot commit after a newer click has already selected
// and loaded a different table.
let activeColumnLoadToken = 0;

/**
 * Load the selected table's columns. Resolves true once they are committed, false when they
 * could not be read (`state.lastGridLoadError` says why), undefined when a newer load took over.
 */
export async function loadTableColumns() {
    if (!state.selectedTable) return false;

    const loadToken = ++activeColumnLoadToken;
    const requestedTable = state.selectedTable;
    const requestedTableType = state.selectedTableType;
    // Which database this fetch is for. The host captures the target database
    // once per RPC, not once per UI operation, so a desktop database switch
    // landing while getTableInfo is in flight leaves the result describing the
    // OUTGOING file while `state` has already been swapped to the incoming one
    // (desktop-host.js setActiveDb). Committing then would give the incoming
    // database the other file's column set — and every later grid query builds
    // its projection from it. Always null (and so always equal) in the VS Code
    // webview and the web demo, which have exactly one database.
    const requestedDbId = state.dbId;
    const isSuperseded = () => loadToken !== activeColumnLoadToken
        || requestedTable !== state.selectedTable
        || requestedTableType !== state.selectedTableType
        || requestedDbId !== state.dbId;
    state.isLoadingColumns = true;
    updateToolbarButtons();

    try {
        const columns = await backendApi.getTableInfo(requestedTable);
        if (isSuperseded()) return;
        state.tableColumns = columns.map(r => ({
            cid: r.ordinal,
            name: r.identifier,
            type: r.declaredType,
            notnull: r.isRequired,
            dflt_value: r.defaultExpression,
            isPrimaryKey: r.primaryKeyPosition > 0,
            isGenerated: r.isGenerated === true,
            isRowidAlias: r.isRowidAlias === true,
            isStrictAny: r.isStrictAny === true
        })).sort((a, b) => a.cid - b.cid);

        // Sanitize state based on new columns
        const colNames = new Set(state.tableColumns.map(c => c.name));

        // 1. Reset sort if column is gone
        if (state.sortedColumn && !colNames.has(state.sortedColumn)) {
            state.sortedColumn = null;
            state.sortAscending = true;
        }

        // 2. Clear filters for deleted columns
        for (const col of Object.keys(state.columnFilters)) {
            if (!colNames.has(col)) {
                delete state.columnFilters[col];
            }
        }

        // 3. Drop shift-range anchors: they index the previous column set (and
        // the page rendered against it), so they must not seed a range here even
        // if the follow-up data reload fails before its own anchor reset.
        state.lastSelectedCell = null;
        state.lastSelectedColumnIndex = null;
        state.lastSelectedRowIndex = null;

        // 4. Drop the staged cell selection for the same reason: its colIdx
        // indexes the previous column set, so a batch Apply after this commit
        // would write whichever column now sits at that index. Table switches
        // clear it upstream, but same-table schema reloads (undo/redo
        // broadcasts, reload-from-disk) reach here with it still staged.
        clearCellSelection();
        return true;
    } catch (err) {
        console.error('Error loading columns:', err);
        if (isSuperseded()) return;
        state.lastGridLoadError = getErrorMessage(err);
        updateStatus(`Error loading columns: ${state.lastGridLoadError}`);
        return false;
    } finally {
        if (!isSuperseded()) {
            state.isLoadingColumns = false;
            updateToolbarButtons();
        }
    }
}

// Monotonic token identifying the most recent loadTableData() call. Concurrent
// loads (e.g. a slow fetch followed by a filter/sort/page change or a table
// switch, triggered via toolbar controls the grid guard doesn't cover) compare
// this after each await and bail if a newer load has started — so a superseded
// request never writes state, renders stale rows, shows a stale error, or clears
// the loading flag out from under the in-flight one.
let activeLoadToken = 0;
let activeLoadStartedAt = 0;

// The count the grid on screen waits for: its rows were shown before it
// (settleCount). Null once it is in, or once other rows are committed.
let awaitedCount = null;
// How often settleCount looks whether a load, or an edit, under way has ended.
const COUNT_SETTLE_MS = 100;

/**
 * Identify the request that currently owns the interaction guard. Filter input
 * retries use this to give each superseding load its own wait deadline.
 */
export function getGridReloadOwner() {
    if (!state.isGridReloading) return null;
    return { token: activeLoadToken, startedAt: activeLoadStartedAt };
}

/**
 * Build the keyset (seek) request for this load, or undefined for the plain
 * OFFSET query. `nav` is the page's relationship to the committed grid
 * ('first'/'next'/'prev'/'last' from the nav buttons, 'refetch' otherwise).
 * Anchors are only usable when they describe the exact page the intent
 * expects for this table at this page size — a clamped index after a shrunken
 * count, a table switch, a column change that lowered the page size, or a
 * rapid double-click whose first load never committed all fail these checks
 * and fall back to OFFSET. The engine independently re-validates the anchor's
 * embedded query tag, which also names the page size, so sort/filter
 * staleness needs no tracking here.
 *
 * A reload seeks from the page's own first row only while no change is known
 * after which that row can stand at another place (count-cache.js
 * currentRowOrder): a full page read from there would show its rows under
 * wrong numbers. Next and Prev go on from the rows on screen all the same.
 *
 * `recordCount`/`pageCount` are undefined for the speculative data query a
 * cache miss fires in parallel with its count; anchor-based modes never need
 * them, and 'last' (whose remainder derives from the count) is unreachable
 * there because 'last' navigation resolves its count first.
 */
function buildKeysetRequest(nav, pageIndex, pageCount, recordCount, countIsExact, table, pageSize) {
    // Page 0 needs no anchor and no OFFSET scan; covers 'first', 'prev' to 0,
    // any refetch at 0, and single-page tables.
    if (pageIndex === 0) return { mode: 'first' };
    const anchors = state.keysetAnchors;
    // A page index means different rows under another page size.
    const usable = anchors && anchors.table === table && anchors.pageSize === pageSize;
    if (nav === 'next' && usable && anchors.pageIndex === pageIndex - 1 && anchors.last) {
        return { mode: 'after', anchor: anchors.last };
    }
    if (nav === 'prev' && usable && anchors.pageIndex === pageIndex + 1 && anchors.first) {
        return { mode: 'before', anchor: anchors.first };
    }
    if (nav === 'last' && recordCount !== undefined && pageIndex === pageCount - 1) {
        if (!countIsExact) return { mode: 'last' };
        // The reversed query must return the same short remainder page as
        // OFFSET so the page phase never shifts; computed from the count this
        // same load resolved (cached, or fetched moments ago).
        return { mode: 'last', lastPageRowCount: recordCount - pageIndex * pageSize };
    }
    if (nav === 'refetch' && usable && anchors.pageIndex === pageIndex && anchors.first
        && anchors.rowOrder === currentRowOrder()) {
        return { mode: 'atOrAfter', anchor: anchors.first };
    }
    return undefined;
}

/**
 * After a refresh that dropped the counts (invalidateAllCounts) but moved no
 * row: the page on screen still starts at its own first row.
 */
export function keepPageStart() {
    if (state.keysetAnchors) state.keysetAnchors = { ...state.keysetAnchors, rowOrder: currentRowOrder() };
}

/**
 * Whether an edit of one cell of `table` left every row of the page in its
 * place: the row kept its key, and neither the sort nor a filter reads the
 * column, nor a generated column that could.
 */
export function editKeepsRowOrder(table, columnName, rowId, newRowId) {
    if (state.selectedTable !== table || getActiveFilterValue(state.filterQuery) !== undefined) return false;
    if (newRowId !== undefined && String(newRowId) !== String(rowId)) return false;
    const isRead = ({ name }) => name === state.sortedColumn || getActiveFilterValue(state.columnFilters[name]) !== undefined;
    return !state.tableColumns.some(column => isRead(column) && (column.isGenerated || column.name === columnName));
}

/**
 * True when a keyset page disagrees with the count this load resolved — rows
 * past the anchor were deleted (or filtered away) since it was minted. The
 * caller re-runs the load once with the OFFSET query, which both restores
 * today's exact behavior for the race and re-anchors from its result. 'first'
 * and 'last' are self-consistent and never retried.
 */
function keysetResultNeedsOffsetRetry(
    keyset, dataResult, recordCount, countIsExact, pageIndex, pageSize
) {
    if (keyset.mode === 'first' || keyset.mode === 'last') return false;
    // An upper bound cannot prove that a short/empty anchor page is stale.
    // Falling back to its deep OFFSET is precisely what creates ghost pages.
    if (!countIsExact) return false;
    const rowCount = (dataResult.rows || []).length;
    const expectedRows = recordCount - pageIndex * pageSize;
    if (rowCount === 0) return expectedRows > 0;
    // A fresh count can expose deletes before an anchor too: its result may
    // now overlap the preceding page or omit rows from this page. Restore the
    // OFFSET phase whenever its length disagrees with the resolved count.
    return rowCount !== Math.min(pageSize, expectedRows);
}

function keysetModeCanProveInexactCount(keyset) {
    return keyset && (
        keyset.mode === 'first'
        || keyset.mode === 'after'
        || keyset.mode === 'last'
        || keyset.mode === 'before'
    );
}

// The host fits a page into 16 MiB by clipping each value to an equal share of
// it, so a page of many values clips short ones: at 5,000 rows, values over
// 16 bytes became previews at 200 columns, and 400 columns did not fit at all.
// 250,000 values leaves about 67 bytes each, enough for a UUID or most email
// addresses, and keeps the chosen size up to 49 columns and the rowid at the
// default 5,000 rows.
const MAX_GRID_PAGE_CELLS = 250_000;

/**
 * Rows per page for a query of columnCount values a row: the chosen size, or
 * fewer for a wide one, rounded down to a multiple of 100 from 100 rows up.
 */
export function pageSizeForColumns(rowsPerPage, columnCount) {
    if (!(columnCount > 0) || rowsPerPage * columnCount <= MAX_GRID_PAGE_CELLS) return rowsPerPage;
    const rows = Math.max(1, Math.floor(MAX_GRID_PAGE_CELLS / columnCount));
    return rows >= 100 ? rows - (rows % 100) : rows;
}

/**
 * Show a lowered page size beside the Rows selector, which keeps the chosen
 * size. Status messages replace the record-count note, so it cannot carry
 * this alone. pageShown is false once an error replaced the page.
 */
export function syncPageSizeNote(pageShown = true) {
    const note = document.getElementById('pageSizeNote');
    if (!note) return;
    const lowered = pageShown && state.pageSize < state.rowsPerPage;
    note.hidden = !lowered;
    note.textContent = lowered ? `(${state.pageSize} for ${state.tableColumns.length} columns)` : '';
    note.title = lowered
        ? `Pages hold at most ${MAX_GRID_PAGE_CELLS.toLocaleString('en-US')} values, so this table shows `
            + `${state.pageSize} rows per page instead of ${state.rowsPerPage}.`
        : '';
}

/** Status bar text for the committed page's count, naming a lowered page size. */
export function recordCountStatus() {
    const count = `${state.totalRecordCountIsExact ? '' : '≤'}${state.totalRecordCount} records`;
    return state.pageSize < state.rowsPerPage
        ? `${count}; ${state.pageSize} rows per page for ${state.tableColumns.length} columns`
        : count;
}

/**
 * Bound the engine query to the rows that can actually exist on an exact page.
 * The containment layer divides its fixed transport budget across `limit`
 * slots, so passing the user's 5,000-row preference for a 46-row table would
 * needlessly turn ordinary cells into previews. Keep at least one slot for an
 * exact empty page and for rows inserted concurrently after the count.
 */
function getPageQueryLimit(recordCount, countIsExact, pageIndex, pageSize) {
    if (!countIsExact || recordCount === undefined) return pageSize;
    const remainingRows = recordCount - pageIndex * pageSize;
    return Math.max(1, Math.min(pageSize, remainingRows));
}

function hasClippedCells(result) {
    return Object.keys(result?.oversizedCells || {}).length > 0;
}

/**
 * Reload the grid after this webview's own mutation. The VS Code host posts
 * its refreshContent broadcast before the mutation reply, and that refresh
 * reloads schema, columns and rows after the write, so the page is not fetched
 * a second time. Without a broadcast (the web demo), or when the newest one
 * did not finish its reload, the page is loaded here.
 *
 * @param {number} contentGenerationBeforeMutation contentGeneration read
 *   before the mutation request was sent
 * @param {() => boolean} isTargetCurrent whether the mutated grid is still shown
 */
/**
 * Whether the host follows each of the page's own edits with a refresh of its
 * own (VS Code's echo). Only then can a refresh that began while an edit was in
 * flight stand in for the reload after it. A host with no echo (the desktop)
 * can only have started an unrelated refresh in that time, whose read may have
 * reached the engine before the edit's write; and its own reload after the
 * edit was always the only one, so trusting nothing there costs no load.
 */
let ownEditsEchoed = true;

export function setOwnEditsEchoed(enabled) {
    ownEditsEchoed = enabled === true;
}

/**
 * The content generation a refresh must have moved past to stand in for the
 * reload after an edit, read when the edit has returned: the generation before
 * the edit when the host echoes its own edits, else the current one, so only a
 * refresh that began after the write returned counts.
 */
export function ownEditGenerationBaseline(contentGenerationBeforeEdit) {
    return ownEditsEchoed ? contentGenerationBeforeEdit : state.contentGeneration;
}

export async function reloadAfterOwnMutation(contentGenerationBeforeMutation, isTargetCurrent) {
    if (state.contentGeneration !== ownEditGenerationBaseline(contentGenerationBeforeMutation)) {
        while (state.contentRefreshPromise) {
            try {
                await state.contentRefreshPromise;
            } catch {
                // refreshContent shows its failure; load below as before.
                break;
            }
        }
        if (state.refreshedContentGeneration === state.contentGeneration) return true;
        if (!isTargetCurrent()) return false;
    }
    return loadTableData();
}

/**
 * A count under the reload guard. The host answers `superseded` for one it gave
 * up when a request went to other rows; a load that still wants it asks again.
 */
async function fetchCount(table, options, isSuperseded) {
    let result;
    do {
        result = await backendApi.fetchTableCount(table, options);
    } while (result?.superseded === true && !isSuperseded());
    return result;
}

/**
 * The count of a page shown before it. The page's load has ended and released
 * the reload guard, so the user goes on meanwhile; a count in flight gives way
 * to what that asks of the engine (desktop-host.js countRows). So the count
 * touches the pager and nothing else, and only while the rows it was asked for
 * are still the ones on screen. Where it shows that the page has to be read
 * again, a load does that, under the guard.
 */
async function settleCount(shown) {
    const isCurrent = () => awaitedCount === shown && shown.table === state.selectedTable && shown.dbId === state.dbId;
    // A load under way replaces these rows, or fails and leaves them.
    const settled = async (isBusy = () => state.isGridReloading) => {
        while (isCurrent() && isBusy()) await new Promise(resolve => setTimeout(resolve, COUNT_SETTLE_MS));
        return isCurrent();
    };
    // The load that showed the page releases its guard, and the webview paints it.
    await undefined;
    if (typeof requestAnimationFrame === 'function' && document.visibilityState !== 'hidden') {
        await new Promise(resolve => {
            requestAnimationFrame(() => setTimeout(resolve, 0));
        });
    }
    let count;
    try {
        do {
            if (!await settled()) return;
            const storeCount = prepareCountStore(shown.identity);
            const result = await backendApi.fetchTableCount(shown.table, shown.options);
            if (result?.superseded === true) continue;
            count = normalizeCountResult(result);
            // Engine truth for its identity, whatever became of the grid: but the cache is the active database's.
            if (shown.dbId === state.dbId) storeCount(count);
        } while (count === undefined);
    } catch (err) {
        console.error('Error counting rows:', err);
        if (!await settled()) return;
        awaitedCount = null;
        state.countStatus = 'unavailable';
        updatePagination();
        updateStatus(`${shown.rowCount} records loaded; count unavailable: ${getErrorMessage(err)}`);
        return;
    }
    if (!await settled()) return;
    if (count.isExact ? count.count < shown.offset + shown.rowCount : shown.offset > 0) {
        // Rows before the page's end are gone, so it is not the page at its
        // index any more; or the count is only a bound, which numbers no later
        // page's rows. Not under an open editor.
        const isBusy = () => state.isGridReloading || state.editingCellInfo || state.isSavingCell || state.isTransitioningEdit;
        if (!await settled(isBusy) || await loadTableData(false) !== false || !isCurrent()) return;
        // The rows stay, and so does their unknown place in the table.
        awaitedCount = null;
        state.countStatus = 'unavailable';
        updatePagination();
        return;
    }
    awaitedCount = null;
    state.countStatus = 'ready';
    state.totalRecordCount = count.count;
    state.totalRecordCountIsExact = count.isExact;
    state.totalPageCount = Math.max(1, Math.ceil(count.count / shown.pageSize));
    state.currentPageIndex = Math.min(state.currentPageIndex, state.totalPageCount - 1);
    updatePagination();
    // What the user did meanwhile may have a status of its own by now.
    if (document.getElementById('statusText')?.textContent === shown.status) updateStatus(recordCountStatus());
}

/**
 * Load the selected table's page. Resolves true once its rows are committed: a
 * full page whose count is not known then shows before it (settleCount).
 * columnsReread: this load follows one that asked for a column the table no longer has.
 */
export async function loadTableData(showSpinner = true, saveScrollPosition = true, navIntent, columnsReread = false) {
    if (!state.selectedTable) return;

    const loadToken = ++activeLoadToken;
    activeLoadStartedAt = Date.now();
    // Snapshot the target table/type for the whole request so an in-flight load
    // can't pair this table's columns with a table the user switched to mid-fetch
    // (which would SELECT the old columns against the new table and error out).
    const requestedTable = state.selectedTable;
    const requestedTableType = state.selectedTableType;
    const requestedFilterQuery = state.filterQuery;
    // Which database this load is for. The desktop can hold several open and
    // swaps `state` wholesale when the user switches (desktop-host.js
    // setActiveDb): an in-flight load whose database is no longer the active one
    // must not commit its rows, counts or keyset anchors into the state that now
    // belongs to a different file — and the table check below cannot see it when
    // both databases happen to have the same table name selected. Always null
    // (and so always equal) in the VS Code webview and the web demo.
    const requestedDbId = state.dbId;
    const requestedColumnFilters = createSafeColumnState(state.columnFilters);
    const requestedRowOrder = currentRowOrder();
    let keepExistingGridOnError = false;
    state.lastGridLoadError = null;
    // This load is superseded if a newer load has started (token bumped) OR the
    // user has navigated to a different table. The selection check matters because
    // a table switch changes state.selectedTable synchronously but only starts its
    // own load (bumping the token) after awaiting loadTableColumns(); during that
    // gap the old load still owns the token, so a token-only check would let it
    // render the old table's rows under the new selection and clear the flag.
    const isSuperseded = () => loadToken !== activeLoadToken
        || requestedTable !== state.selectedTable
        || requestedDbId !== state.dbId;

    // A page shown before its count and one that waited for it use the same atomic row commit.
    const commitRows = (dataResult, currentPageIndex, container, pageSize) => {
        awaitedCount = null;
        keepSelectedRowsShown();
        state.gridData = dataResult.rows || [];
        state.gridSource = { dataVersion: dataResult.dataVersion, columns: state.tableColumns };
        state.pageSize = pageSize;
        syncPageSizeNote();
        state.gridExactIntegerTexts = dataResult.exactIntegerTexts || {};
        state.gridOversizedCells = dataResult.oversizedCells || {};
        state.gridReadOnlyRowReasons = dataResult.readOnlyRowReasons || {};
        const clearedOrdinalRowState = requestedTableType !== 'table'
            && (state.selectedRowIds.size > 0 || state.pinnedRowIds.size > 0);
        if (requestedTableType !== 'table') {
            // Views have no stable row identity: getRowId() uses only a page
            // ordinal. Any sort/filter/reload can bind that ordinal to another
            // row, so selections and pins must not cross a committed load.
            state.selectedRowIds.clear();
            state.pinnedRowIds.clear();
        }
        // Anchors commit atomically with the rows they describe; a superseded
        // load bailed above, so its anchors can never survive into state. On
        // error paths the previous grid stays mounted together with the
        // anchors that still describe it. Views/keyless objects store nulls.
        state.keysetAnchors = {
            table: requestedTable,
            pageIndex: currentPageIndex,
            pageSize,
            rowOrder: requestedRowOrder,
            first: dataResult.keysetAnchors?.first ?? null,
            last: dataResult.keysetAnchors?.last ?? null
        };
        state.lastSuccessfulFilterState = {
            table: requestedTable,
            filterQuery: requestedFilterQuery,
            columnFilters: requestedColumnFilters
        };
        state.lastGridLoadError = null;
        // Shift-range anchors are indices into the rows/columns just replaced;
        // a stale anchor would make the next shift-click select the wrong block
        // of rows, or read past the new page's bounds.
        state.lastSelectedCell = null;
        state.lastSelectedColumnIndex = null;
        state.lastSelectedRowIndex = null;
        // The staged cell selection is index-bearing in the same way, so it
        // must not survive the commit either. Flows that need a selection
        // across a reload rebuild it by identity afterwards (applyBatchUpdate).
        clearCellSelection();
        if (clearedOrdinalRowState) persistState();
        resetMatchNav();

        // When preserving scroll, re-capture the latest position right before
        // rendering. Covers the user scrolling during the fetch — including a
        // flicker-free refetch where the spinner was suppressed and the grid stayed
        // interactive — and edit operations that restored scroll while the fetch was
        // pending. Gated on saveScrollPosition (not !showSpinner) so callers that
        // intentionally reset scroll (page change, table switch) aren't clobbered.
        // Re-check the DOM here (not the cached flag): this runs after the await,
        // so the rendered state may differ from when the function started. The
        // grid must be this table's own: after a database switch the mounted
        // grid is the other database's (renderedTable is reset on the switch,
        // db-ui-state.js), and its offsets are not this table's to keep.
        if (saveScrollPosition && container && container.querySelector('.data-grid')
            && state.renderedTable === requestedTable) {
            state.scrollPosition.left = container.scrollLeft;
            state.scrollPosition.top = container.scrollTop;
        }

        // Always: a click acts on the rows in `state`, so the ones on screen
        // must be those. An open cell editor goes along (holdCellEditor).
        renderDataGrid(state.scrollPosition.top, state.scrollPosition.left);
        // The on-screen grid now reflects this table; remember it so the next
        // load can distinguish a same-table refetch from a table switch.
        state.renderedTable = requestedTable;
    };

    try {
        // The guard and every synchronous setup step it protects belong inside
        // this try: DOM access/rendering can throw before the first fetch, and the
        // finally below must still release both loading flags on that path.
        state.isGridReloading = true;
        // Same-table refreshes deliberately keep the old grid visible. Filter
        // input handlers synchronously copy every live draft to state, so the
        // eventual header rebuild preserves text typed during this fetch.

        const container = document.getElementById('gridContainer');
        // Whether a data grid is currently rendered (vs. a spinner/error/empty state),
        // AND whether it belongs to the table we're loading. The renderedTable check is
        // what separates a same-table refetch (filter/sort/page — keep the grid, no
        // flicker) from a table switch, where the previous table's grid is still in the
        // DOM and must not be left on screen. A database switch counts as a table
        // switch: it resets renderedTable, since the grid it leaves mounted is the
        // other database's. Cached once instead of re-querying below.
        const hasRenderedGrid = !!(container && container.querySelector('.data-grid'));
        const isSameTableGrid = hasRenderedGrid && state.renderedTable === state.selectedTable;
        keepExistingGridOnError = !showSpinner && isSameTableGrid;

        // Only capture scroll position if the current table's grid is visible (not a
        // loading/error state, and not a different table's grid mid-switch). This
        // prevents overwriting the saved position with 0 while a spinner is shown.
        if (saveScrollPosition && isSameTableGrid) {
            state.scrollPosition.left = container.scrollLeft;
            state.scrollPosition.top = container.scrollTop;
        }

        if (showSpinner) {
            state.isLoadingData = true;
            // Keep the existing grid visible during a same-table refetch (prevents
            // flicker); show the spinner on a true first load or a table switch, where
            // nothing valid for this table is on screen yet.
            if (!isSameTableGrid) {
                showLoading();
            }
        }

        updateToolbarButtons();

        // Build query options
        const filters = [];
        // Column filters
        for (const [colName, filterValue] of Object.entries(requestedColumnFilters)) {
            const activeFilterValue = getActiveFilterValue(filterValue);
            if (activeFilterValue !== undefined) {
                filters.push({ column: colName, value: activeFilterValue });
            }
        }

        const globalFilter = getActiveFilterValue(requestedFilterQuery);

        // Column names are needed both for the global-filter count and the data query.
        const columnNames = state.tableColumns.map(c => c.name);

        const countOptions = {
            filters,
            globalFilter,
            columns: columnNames,
            // Keep count predicates tied to the displayed schema even when
            // identity-only fields are added to a SELECT request.
            globalFilterColumns: columnNames
        };

        // The count's cache identity, built from the exact inputs countOptions
        // carries so a cached value is interchangeable with a fetch. Page size
        // and sort order don't change the count and are not part of it.
        const countIdentity = buildCountIdentity(
            requestedTable, filters, globalFilter, columnNames
        );

        const isTable = requestedTableType === 'table';

        // For tables, we need to explicitly request the 'rowid' column to handle row identification.
        // The frontend expects rowid at index 0 for tables (see `getRowId` and `getRowDataOffset`).
        // Query builder handles the construction: SELECT "rowid", "col1", ...
        const queryColumns = isTable ? ['rowid', ...columnNames] : columnNames;

        // Snapshot the page size once so the clamp, OFFSET, keyset remainder,
        // and committed page math all derive from the same value across the
        // awaits below. (A mid-load page-size change also supersedes this
        // load; the snapshot makes the consistency structural, not reasoned.)
        // The host shares the page budget among every value it returns,
        // including the rowid.
        const requestedPageSize = pageSizeForColumns(state.rowsPerPage, queryColumns.length);

        // One builder for every data request this load can issue (speculative,
        // clamped, retry), so they can never disagree on anything but the page
        // index and count knowledge. OFFSET always stays in the request: it is
        // the engine's validated fallback whenever the keyset does not hold up.
        const buildDataQueryOptions = (
            pageIndex,
            countResult,
            pageCount,
            mayBoundQueryToCount = true
        ) => {
            const recordCount = countResult?.count;
            const options = {
                columns: queryColumns,
                // rowid stays in SELECT for table identity, but users filter only
                // the displayed schema columns scanned by match navigation.
                globalFilterColumns: columnNames,
                orderBy: state.sortedColumn,
                orderDir: state.sortAscending ? 'ASC' : 'DESC',
                limit: mayBoundQueryToCount
                    ? getPageQueryLimit(
                        recordCount,
                        countResult?.isExact,
                        pageIndex,
                        requestedPageSize
                      )
                    : requestedPageSize,
                offset: pageIndex * requestedPageSize,
                // The engine tags anchors with the page size, not the limit,
                // which a final page bounds to its remainder.
                pageSize: requestedPageSize,
                filters,
                globalFilter
            };
            const keyset = isTable
                ? buildKeysetRequest(
                    navIntent ?? 'refetch',
                    pageIndex,
                    pageCount,
                    recordCount,
                    countResult?.isExact,
                    requestedTable,
                    requestedPageSize
                  )
                : undefined;
            if (keyset) options.keyset = keyset;
            return options;
        };

        // Resolve the count: cached when the identity is known, otherwise
        // fetched after the page's rows. A cached count can drive pagination
        // metadata, but cannot shorten a new data query because another native
        // connection may have changed the file.
        let countResult = getCachedCount(countIdentity);
        let countWasFetchedForLoad = false;

        if (navIntent === 'last' && (countResult === undefined || countResult.isExact)) {
            // An exact 'last' page needs a fresh count: a reverse query can
            // fill a stale remainder after external writes without revealing
            // that either its page index or its row phase has changed. Inexact
            // counts use a full reverse page and retain their bounded fast path.
            const storeCount = prepareCountStore(countIdentity);
            const counted = await fetchCount(requestedTable, countOptions, isSuperseded);
            if (isSuperseded()) return; // a newer load started, or the user switched tables
            countResult = normalizeCountResult(counted);
            countWasFetchedForLoad = true;
            storeCount(countResult);
        }

        let totalPageCount;
        let totalRecordCount;
        let totalRecordCountIsExact;
        // A column change can change the page size under a kept page index;
        // stay on the page that holds the first row the index pointed at.
        let currentPageIndex = state.pageSize > 0 && state.pageSize !== requestedPageSize
            ? Math.floor(state.currentPageIndex * state.pageSize / requestedPageSize)
            : state.currentPageIndex;
        let dataResult;
        let queryOptions;
        let exactBoundStore;

        if (countResult !== undefined) {
            // Count known synchronously (cache hit) or resolved above. Cache
            // hits retain the configured page limit so the data request can
            // reveal rows written by another connection.
            totalRecordCount = countResult.count;
            totalRecordCountIsExact = countResult.isExact;
            totalPageCount = Math.max(1, Math.ceil(totalRecordCount / requestedPageSize));
            if (navIntent === 'last' || currentPageIndex >= totalPageCount) {
                currentPageIndex = Math.max(0, totalPageCount - 1);
            }
            queryOptions = buildDataQueryOptions(
                currentPageIndex,
                countResult,
                totalPageCount,
                countWasFetchedForLoad
            );
            if (!totalRecordCountIsExact && keysetModeCanProveInexactCount(queryOptions.keyset)) {
                exactBoundStore = prepareCountStore(countIdentity);
            }
            dataResult = await backendApi.fetchTableData(requestedTable, queryOptions);
            if (isSuperseded()) return; // superseded (newer load or table switch) during the fetch
        } else {
            // The count-blind data query is speculative in one narrow way: it assumes the
            // current page index needs no clamp. That only fails when the
            // count shrank below the current page through changes this webview
            // didn't make (its own deletes adjust the cache and take the
            // count-known branch), and then the speculative result is
            // discarded and refetched at the clamped index.
            const storeCount = prepareCountStore(countIdentity);
            const speculativeOptions = buildDataQueryOptions(currentPageIndex, undefined, undefined);
            let countOutcome;
            // An engine answers one request at a time. Put the useful rows ahead
            // of counting: a full page shows without its count (settleCount).
            // A later page that fails is judged with the count in hand, which
            // may show that it is past the end.
            const [dataOutcome] = await Promise.allSettled([
                backendApi.fetchTableData(requestedTable, speculativeOptions)
            ]);
            if (isSuperseded()) return;
            if (dataOutcome.status === 'rejected' && currentPageIndex === 0) throw dataOutcome.reason;
            const page = dataOutcome.value;
            const pageRowCount = (page?.rows || []).length;
            if (page && pageRowCount < speculativeOptions.limit
                && (currentPageIndex === 0 || (pageRowCount > 0 && !speculativeOptions.keyset))) {
                // Page 0 starts at the identity's first row, and engines
                // clip cells rather than drop rows at the page budget, so
                // a short first page holds every matching row. Its length
                // is the exact count a COUNT(*) scan would return. Page
                // sizes stop at the host's 100,000-row limit, so the
                // engine applied this request's limit. A short later page
                // read by OFFSET follows exactly that many rows; an empty one
                // may lie past the end, and a seek's anchor may have moved.
                countOutcome = { count: speculativeOptions.offset + pageRowCount, isExact: true };
            } else {
                if (page && pageRowCount >= speculativeOptions.limit) {
                    // Row numbers count from the page's index only under an
                    // exact total. The pager shows neither while it is pending.
                    state.totalRecordCount = speculativeOptions.offset;
                    state.totalRecordCountIsExact = currentPageIndex > 0;
                    state.totalPageCount = currentPageIndex + 1;
                    state.currentPageIndex = currentPageIndex;
                    state.countStatus = 'pending';
                    commitRows(page, currentPageIndex, container, requestedPageSize);
                    updatePagination();
                    const status = `${pageRowCount} records loaded; counting…`;
                    updateStatus(status);
                    awaitedCount = {
                        table: requestedTable, dbId: requestedDbId, identity: countIdentity, options: countOptions,
                        offset: speculativeOptions.offset, rowCount: pageRowCount, pageSize: requestedPageSize, status
                    };
                    void settleCount(awaitedCount);
                    return true;
                }
                countOutcome = await fetchCount(requestedTable, countOptions, isSuperseded);
            }
            if (isSuperseded()) return; // superseded during the count
            countResult = normalizeCountResult(countOutcome);
            countWasFetchedForLoad = true;
            totalRecordCount = countResult.count;
            totalRecordCountIsExact = countResult.isExact;
            // Store before inspecting the data outcome: the count is engine
            // truth for this identity regardless of the data query's fate, so
            // even a failed load seeds the reload that follows it. The store
            // itself refuses the write if any mutation/invalidation happened
            // while the fetch was in flight, and the isSuperseded gate above
            // kept a stale load from reaching it.
            storeCount(countResult);
            totalPageCount = Math.max(1, Math.ceil(totalRecordCount / requestedPageSize));
            if (currentPageIndex >= totalPageCount) {
                // The speculative query targeted a page past the new end; its
                // (empty) result never surfaces, and a page a seek filled is
                // replaced. Refetch at the clamped index with the count-aware
                // keyset, as the sequential flow did.
                currentPageIndex = Math.max(0, totalPageCount - 1);
                queryOptions = buildDataQueryOptions(currentPageIndex, countResult, totalPageCount);
                dataResult = await backendApi.fetchTableData(requestedTable, queryOptions);
                if (isSuperseded()) return;
            } else {
                if (dataOutcome.status === 'rejected') throw dataOutcome.reason;
                dataResult = dataOutcome.value;
                queryOptions = speculativeOptions;
            }
            if (!totalRecordCountIsExact && keysetModeCanProveInexactCount(queryOptions.keyset)) {
                // Reuse the pre-fetch epoch guard: a mutation that raced either
                // request must also prevent this row-proved exact store.
                exactBoundStore = storeCount;
            }
        }

        // A cold-cache load requests data without the count, so its speculative
        // query cannot know that this is a short exact page. Retry only when
        // that pessimistic row bound actually clipped a cell; ordinary pages
        // retain the one-query fast path. The second request is bounded by the
        // just-resolved count and preserves the containment cap for genuinely
        // large values.
        let countAwareOptions = buildDataQueryOptions(
            currentPageIndex,
            countResult,
            totalPageCount,
            countWasFetchedForLoad
        );
        if (!countWasFetchedForLoad) {
            const returnedRowCount = (dataResult.rows || []).length;
            const cachedRemainingRows = Math.max(
                0,
                totalRecordCount - currentPageIndex * requestedPageSize
            );
            const staleCountBoundOptions = buildDataQueryOptions(
                currentPageIndex,
                countResult,
                totalPageCount,
                true
            );
            const cachedFinalPageMayHaveGrown = totalRecordCountIsExact
                && currentPageIndex === totalPageCount - 1
                && (
                    returnedRowCount > cachedRemainingRows
                    || returnedRowCount >= requestedPageSize
                );
            const cachedPageMayHaveShrunk = totalRecordCountIsExact
                && returnedRowCount < Math.min(requestedPageSize, cachedRemainingRows);
            const tighterBoundMayRecoverClippedCell = hasClippedCells(dataResult)
                && queryOptions.limit > staleCountBoundOptions.limit;
            if (cachedFinalPageMayHaveGrown || cachedPageMayHaveShrunk || tighterBoundMayRecoverClippedCell) {
                // A full or unexpectedly long cached final page cannot prove
                // the table still ends here. Refresh before disabling Next.
                // A short page can instead reveal external deletes; the fresh
                // count lets us clamp an index beyond the new end. It also
                // keeps containment retries from hiding concurrently added rows.
                const storeCount = prepareCountStore(countIdentity);
                const counted = await fetchCount(requestedTable, countOptions, isSuperseded);
                if (isSuperseded()) return;
                countResult = normalizeCountResult(counted);
                storeCount(countResult);
                countWasFetchedForLoad = true;
                totalRecordCount = countResult.count;
                totalRecordCountIsExact = countResult.isExact;
                totalPageCount = Math.max(1, Math.ceil(totalRecordCount / requestedPageSize));
                if (currentPageIndex >= totalPageCount) {
                    currentPageIndex = Math.max(0, totalPageCount - 1);
                    queryOptions = buildDataQueryOptions(
                        currentPageIndex,
                        countResult,
                        totalPageCount,
                        true
                    );
                    dataResult = await backendApi.fetchTableData(requestedTable, queryOptions);
                    if (isSuperseded()) return;
                }
                countAwareOptions = buildDataQueryOptions(
                    currentPageIndex,
                    countResult,
                    totalPageCount,
                    true
                );
            }
        }
        if (queryOptions.limit > countAwareOptions.limit && hasClippedCells(dataResult)) {
            // A seek bounded to the rows the count leaves returns exactly that
            // many even from an anchor that moved, so the length check below
            // cannot catch it. Judge the anchor on the full page in hand.
            if (queryOptions.keyset && keysetResultNeedsOffsetRetry(
                queryOptions.keyset,
                dataResult,
                totalRecordCount,
                totalRecordCountIsExact,
                currentPageIndex,
                requestedPageSize
            )) {
                delete countAwareOptions.keyset;
            }
            queryOptions = countAwareOptions;
            dataResult = await backendApi.fetchTableData(requestedTable, queryOptions);
            if (isSuperseded()) return;
        }

        if (queryOptions.keyset && keysetResultNeedsOffsetRetry(
            queryOptions.keyset,
            dataResult,
            totalRecordCount,
            totalRecordCountIsExact,
            currentPageIndex,
            requestedPageSize
        )) {
            // Concurrent writes invalidated the anchor's position. One retry
            // with the plain OFFSET query (identical to the pre-keyset SQL)
            // restores today's behavior and re-anchors from its result.
            delete queryOptions.keyset;
            dataResult = await backendApi.fetchTableData(requestedTable, queryOptions);
            if (isSuperseded()) return;
        }

        const returnedRows = dataResult.rows || [];
        if (!totalRecordCountIsExact
            && (queryOptions.keyset?.mode === 'first' || queryOptions.keyset?.mode === 'after')
            && returnedRows.length < requestedPageSize) {
            // A short forward seek exhausted the filtered/table identity. Every
            // preceding page in an `after` walk was full; `first` has none.
            totalRecordCount = currentPageIndex * requestedPageSize + returnedRows.length;
            totalRecordCountIsExact = true;
            totalPageCount = Math.max(1, Math.ceil(totalRecordCount / requestedPageSize));
            exactBoundStore?.({ count: totalRecordCount, isExact: true });

            if (queryOptions.keyset.mode === 'after' && returnedRows.length === 0) {
                // The requested page lies just beyond the proven end. Retain
                // the prior anchored page instead of committing a ghost page.
                currentPageIndex = Math.max(0, totalPageCount - 1);
                dataResult = {
                    rows: state.gridData,
                    dataVersion: state.gridSource?.dataVersion,
                    exactIntegerTexts: state.gridExactIntegerTexts,
                    oversizedCells: state.gridOversizedCells,
                    readOnlyRowReasons: state.gridReadOnlyRowReasons,
                    keysetAnchors: state.keysetAnchors
                        ? {
                            first: state.keysetAnchors.first ?? undefined,
                            last: state.keysetAnchors.last ?? undefined
                          }
                        : undefined
                };
            }
        } else if (!totalRecordCountIsExact && queryOptions.keyset?.mode === 'last'
            && returnedRows.length < requestedPageSize) {
            // A short unanchored reverse seek exhausted the table, so this is
            // both the first and last page. Replace the loose span bound with
            // the exact cardinality proved by the rows already transported.
            totalRecordCount = returnedRows.length;
            totalRecordCountIsExact = true;
            totalPageCount = 1;
            currentPageIndex = 0;
            exactBoundStore?.({ count: totalRecordCount, isExact: true });
        } else if (!totalRecordCountIsExact && queryOptions.keyset?.mode === 'before'
            && returnedRows.length < requestedPageSize) {
            // Each full reverse-seek page already traversed from the tail is
            // known to contain pageSize rows. A short `before` result exhausts
            // the prefix, proving the exact count and eliminating every loose
            // upper-bound page between this page and zero.
            const fullPagesAfter = totalPageCount - 1 - currentPageIndex;
            totalRecordCount = returnedRows.length + fullPagesAfter * requestedPageSize;
            totalRecordCountIsExact = true;
            totalPageCount = Math.max(1, Math.ceil(totalRecordCount / requestedPageSize));
            currentPageIndex = 0;
            exactBoundStore?.({ count: totalRecordCount, isExact: true });

            if (returnedRows.length === 0) {
                // The attempted page precedes the real first page. Keep the
                // prior anchored rows instead of flashing an empty ghost page.
                dataResult = {
                    rows: state.gridData,
                    dataVersion: state.gridSource?.dataVersion,
                    exactIntegerTexts: state.gridExactIntegerTexts,
                    oversizedCells: state.gridOversizedCells,
                    readOnlyRowReasons: state.gridReadOnlyRowReasons,
                    keysetAnchors: state.keysetAnchors
                        ? {
                            first: state.keysetAnchors.first ?? undefined,
                            last: state.keysetAnchors.last ?? undefined
                          }
                        : undefined
                };
            }
        }

        // Commit count, page, rows, and their filter identity together. A data
        // query failure therefore leaves the prior successful grid coherent.
        state.countStatus = 'ready';
        state.totalRecordCount = totalRecordCount;
        state.totalRecordCountIsExact = totalRecordCountIsExact;
        state.totalPageCount = totalPageCount;
        state.currentPageIndex = currentPageIndex;
        commitRows(dataResult, currentPageIndex, container, requestedPageSize);

        updatePagination();
        updateStatus(recordCountStatus());
        return true; // signals callers (e.g. filter submit) that the load applied

    } catch (err) {
        console.error('Error loading data:', err);
        // Don't let a superseded load's error replace the current table's view.
        if (!isSuperseded()) {
            const message = getErrorMessage(err);
            // Another program renamed or dropped a column: read the page with the columns the table has now.
            // Not under an open editor, whose cell is one of the columns shown.
            if (!columnsReread && !state.editingCellInfo && message.includes('no such column')
                && await loadTableColumns() && !isSuperseded()) {
                return await loadTableData(showSpinner, saveScrollPosition, undefined, true);
            }
            if (isSuperseded()) return;
            state.lastGridLoadError = message;
            updateStatus(`Error: ${message}`);
            // Background filters retain the last successful grid so the UI can
            // roll back atomically instead of replacing it with an error panel.
            if (!keepExistingGridOnError) {
                releaseCellEdit('its rows could not be read');
                showErrorState(message);
                syncPageSizeNote(false);
            }
            return false; // the current load genuinely failed (lets callers retry)
        }
        // Superseded failure: a newer load owns the outcome — return undefined.
    } finally {
        // Both flags belong to the latest request. In particular, a background
        // load may supersede a foreground spinner load; although it did not set
        // isLoadingData itself, it inherits responsibility for releasing that flag.
        // Clearing selection (for example after dropping the displayed view)
        // supersedes this request without starting another load. In that case the
        // latest token still owns the guards and must release them itself.
        const latestLoadHasNoTarget = loadToken === activeLoadToken && !state.selectedTable;
        if (!isSuperseded() || latestLoadHasNoTarget) {
            state.isLoadingData = false;
            state.isGridReloading = false;
            updateToolbarButtons();
        }
    }
}
