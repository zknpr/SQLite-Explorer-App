/**
 * What the page showed of the rows a change names (src/core/shown-rows.ts), and
 * the question when they no longer hold it (docs/internals/engines.md). Every
 * change of rows of the grid goes through changeShownRows.
 */
import { state } from './state.js';
import { clearSelection } from './grid-selection.js';
import { loadTableData } from './grid-data.js';
import { invalidateTableCounts } from './count-cache.js';
import { getRowId, getUnknownColumns } from './data-utils.js';
import { confirmDestructiveAction, openConfirmation } from './modals.js';
import { operationDatabase } from './operation-database.js';
import { updateStatus } from './ui.js';
import { describeRowsChanged, ROWS_CHANGED_CODE } from '../../../src/core/rows-changed.ts';
import { shownRowsGuard } from '../../../src/core/shown-rows.ts';

/**
 * One row of the grid as the page shows it, read when the engine asks: the
 * page writes its own edits into the row (its array, and the sparse records
 * beside it), and what it shows then is what the change is held to.
 */
function shownRow(rowIdx) {
    const { gridData, gridExactIntegerTexts: exactTexts, gridOversizedCells: oversized } = state;
    const values = gridData[rowIdx];
    const columns = state.gridSource?.columns ?? state.tableColumns;
    return {
        rowId: getRowId(values, rowIdx),
        readAt: state.gridSource?.dataVersion ?? null,
        columns,
        values,
        isOnGrid: () => state.gridData[rowIdx] === values,
        get exactTexts() { return exactTexts?.[rowIdx]; },
        get oversized() { return oversized?.[rowIdx]; },
        get unknownColumns() { return getUnknownColumns(values, columns); }
    };
}

/**
 * Before the grid takes other rows (grid-data.js commitRows): a selected row
 * that leaves the page keeps what the page showed of it, under the version of
 * the file that page was read at. A later page read says nothing about it.
 */
export function keepSelectedRowsShown() {
    const { selectedRowIds, selectedRowsShown } = state;
    const kept = new Map();
    if (selectedRowIds.size > 0 && state.selectedTableType === 'table') {
        const selected = new Set(Array.from(selectedRowIds, String));
        for (const [id, row] of selectedRowsShown ?? []) if (selected.has(id)) kept.set(id, row);
        state.gridData.forEach((row, rowIdx) => {
            const id = String(getRowId(row, rowIdx));
            if (selected.has(id)) kept.set(id, shownRow(rowIdx));
        });
    }
    state.selectedRowsShown = kept;
}

/** The row at `rowIdx` of the grid, for a change that names it. */
export const shownRowAt = (rowIdx) => guardOf([shownRow(rowIdx)]);

/** The rows a change names, each as the page shows it, or showed it on the page it was selected on. */
export function shownRowsOf(rowIds) {
    const onPage = new Map(state.gridData.map((row, rowIdx) => [String(getRowId(row, rowIdx)), rowIdx]));
    return guardOf([...new Set(rowIds)].map((rowId) => {
        const rowIdx = onPage.get(String(rowId));
        return (rowIdx === undefined ? state.selectedRowsShown?.get(String(rowId)) : shownRow(rowIdx)) ?? { rowId };
    }));
}

/** The row under other columns: for each, where the row has its value, or 0. One it was not shown with is not known. */
function underColumns(row, places) {
    const { rowId, readAt, values, exactTexts, oversized, unknownColumns } = row;
    const moved = (record) => record && Object.fromEntries(places.flatMap((place, at) =>
        (place > 0 && record[place] !== undefined ? [[at + 1, record[place]]] : [])));
    return {
        rowId, readAt,
        values: [values[0], ...places.map(place => (place > 0 ? values[place] : undefined))],
        exactTexts: moved(exactTexts),
        oversized: moved(oversized),
        unknownColumns: new Set(places.flatMap((place, at) => (unknownColumns?.has(place - 1) ? [at] : [])))
    };
}

function guardOf(rows) {
    const columns = state.gridSource?.columns ?? state.tableColumns;
    const names = columns.map(column => column.name);
    // The table can have got other columns since a row's page was read.
    const placesIn = new Map([[columns, null]]);
    const inTheseColumns = (row) => {
        if (!row.columns) return row;
        if (!placesIn.has(row.columns)) {
            const places = names.map(name => row.columns.findIndex(column => column.name === name) + 1);
            const isAlike = row.columns.length === names.length && places.every((place, at) => place === at + 1);
            placesIn.set(row.columns, isAlike ? null : places);
        }
        const places = placesIn.get(row.columns);
        if (!places) return row;
        // With nothing but its key left of what was shown, the row can be any: it is asked about.
        const isOther = row.columns.some(column => !column.isPrimaryKey) && places.every(place => place === 0 || row.columns[place - 1].isPrimaryKey);
        return isOther ? { rowId: row.rowId } : underColumns(row, places);
    };
    const guard = shownRowsGuard(names, rows.map(inTheseColumns));
    // For an edit's undo only rows the grid still shows: since it read them again, or will, the user can have changed others.
    const keep = () => (!state.isRefreshingContent && rows.every(row => row.isOnGrid?.()) ? guard.keep() : null);
    return { ...guard, keep };
}

const MAX_WAIT_FOR_OTHERS_MS = 5000;

/** Changes on their way to the engine -> their database. */
const sending = new Map();

/**
 * One request. A change asked for while others are on their way can be sent
 * before they are made, and the engine then asks for its shown rows before the
 * page shows what they wrote: these are read once each of them was answered.
 * Not behind an open question: what asks has written nothing yet, and what the
 * user does before the answer can itself wait for this request. And not without
 * end: read too early, the rows can at most be asked about.
 */
async function sendBehindOthers(guard, send) {
    const { dbId } = state;
    const others = [...sending.keys()].filter(sent => sending.get(sent) === dbId);
    const sent = send(guard && others.length > 0 ? {
        ...guard,
        shown: async (maxUnits) => {
            let answered = false;
            void Promise.allSettled(others).then(() => { answered = true; });
            for (const end = Date.now() + MAX_WAIT_FOR_OTHERS_MS; !answered && !openConfirmation() && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 5));
            // Its caller writes the answer into the grid in the same turn of the event loop.
            await new Promise(resolve => setTimeout(resolve, 0));
            return guard.shown(maxUnits);
        }
    } : guard);
    sending.set(sent, dbId);
    try {
        return await sent;
    } finally {
        sending.delete(sent);
    }
}

/**
 * Makes a change of rows the page showed: `send` sends it with what goes along
 * (`page`), `does` says in the question what "Go on anyway" does, `reloads`
 * what Reload does. Where the engine finds the rows changed, the user is asked,
 * and their yes covers what the question was about: more found by then is asked
 * about again. With any other answer nothing was changed, and the engine's
 * refusal is thrown, with `answer` 'reload' when the user wants the table
 * loaded again (reloadChangedTable), which is the caller's to do.
 */
export async function changeShownRows(guard, send, does, reloads = 'loads the table again') {
    const database = operationDatabase();
    const { selectedTable } = state;
    for (let page = guard; ;) {
        try {
            const answer = await sendBehindOthers(page, send);
            if (page !== guard) void showRowsGoneOver(database, selectedTable);
            return answer;
        } catch (error) {
            if (error?.code !== ROWS_CHANGED_CODE || !database.isCurrent()) throw error;
            const answer = await askAboutChangedRows(error, database, does, reloads);
            if (!database.isCurrent()) throw error;
            if (answer !== true) throw Object.assign(error, { answer });
            page = { ...guard, anyway: error.question };
        }
    }
}

/**
 * After "Go on anyway" the grid still shows what the user went over, and every
 * further change of the row would be asked about in the same words: its rows
 * are read again, once the caller has written its answer into them, unless it
 * loads the table itself.
 */
async function showRowsGoneOver(database, table) {
    const { gridData } = state;
    await new Promise(resolve => setTimeout(resolve, 0));
    if (state.isGridReloading || state.gridData !== gridData || state.selectedTable !== table || !database.isCurrent()) return;
    // The change's own words stay, but not those of one that is on its way by now.
    const told = sending.size === 0 && document.getElementById('statusText')?.textContent;
    if (await loadTableData(false) === true && told) updateStatus(told);
}

/** 'reload', true for "Go on anyway", or false: Escape, the close button, another database put in front. */
async function askAboutChangedRows(error, database, does, reloads) {
    // Two changes can be on their way: one question at a time.
    while (openConfirmation()) await openConfirmation();
    if (!database.isCurrent()) return false;
    return confirmDestructiveAction({
        title: error.rows === 1 ? 'Row changed' : 'Rows changed',
        message: [
            describeRowsChanged(error),
            `Your change was not made. Reload ${reloads}. Go on anyway ${does}.`
        ],
        cancelLabel: 'Reload',
        cancelAnswer: 'reload',
        confirmLabel: 'Go on anyway'
    });
}

/** The answer Reload: the table as it is now, with nothing selected in it. True when its rows are on screen. */
export async function reloadChangedTable(table) {
    if (state.selectedTable !== table) return false;
    clearSelection();
    invalidateTableCounts(table);
    if (await loadTableData(false) !== true) return false;
    updateStatus('Table loaded again. Your change was not made.');
    return true;
}
