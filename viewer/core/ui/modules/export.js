/**
 * Export Dialog Logic
 */
import { state } from './state.js';
import { backendApi } from './api.js';
import { updateStatus } from './ui.js';
import { openModal, closeModal, registerModalCloseHandler, showModalError, showNotice } from './modals.js';
import { escapeHtml, getErrorMessage } from './utils.js';
import { getSelectedRowActionEligibility } from './data-utils.js';
import { getActiveFilterValue } from '../../../src/core/filter-utils.ts';

let exportSession = null;
let isSubmittingExport = false;

registerModalCloseHandler('exportModal', () => {
    exportSession = null;
});

function snapshotExportSession() {
    const eligibility = getSelectedRowActionEligibility();
    return {
        table: state.selectedTable,
        tableType: state.selectedTableType,
        dbId: state.dbId,
        databaseName: backendApi.databaseName?.(state.dbId) ?? '',
        connectionGeneration: state.connectionGeneration,
        contentGeneration: state.contentGeneration,
        columns: state.tableColumns.map(column => column.name),
        hadSelectedRows: state.selectedTableType === 'table' && state.selectedRowIds.size > 0,
        rowIds: state.selectedTableType === 'table' ? [...eligibility.rowIds] : [],
        readOnlyCount: state.selectedTableType === 'table' ? eligibility.readOnlyCount : 0,
        readOnlyReason: eligibility.readOnlyReason,
        filtered: [state.filterQuery, ...Object.values(state.columnFilters)]
            .some(value => getActiveFilterValue(value) !== undefined),
        // The dialog's choice while rows are selected (onExportRowsChange).
        wholeTable: false
    };
}

function selectedRowsLabel(count) {
    return `${count} selected row${count === 1 ? '' : 's'}`;
}

export function initExport() {
    document.getElementById('btnExport')?.addEventListener('click', openExportModal);
    document.getElementById('btnSubmitExport')?.addEventListener('click', submitExport);
    document.getElementById('exportFormat')?.addEventListener('change', onExportFormatChange);
    document.getElementById('exportRows')?.addEventListener('change', onExportRowsChange);
}

export function openExportModal() {
    if (!state.selectedTable || state.isRefreshingContent) return;
    exportSession = snapshotExportSession();

    // Populate format options
    const formatSelect = document.getElementById('exportFormat');
    if (formatSelect) {
        formatSelect.value = 'csv';
    }

    // Populate columns list
    const columnsContainer = document.getElementById('exportColumns');
    if (columnsContainer) {
        columnsContainer.replaceChildren(); // Clear existing

        exportSession.columns.forEach(columnName => {
            const div = document.createElement('div');
            // Original code used labels directly inside container.

            const label = document.createElement('label');
            Object.assign(label.style, {
                display: 'flex',
                alignItems: 'center',
                gap: '3px',
                marginBottom: '4px',
                fontSize: '13px',
                cursor: 'pointer'
            });

            const input = document.createElement('input');
            input.type = 'checkbox';
            input.className = 'export-col-check';
            input.value = columnName;
            input.checked = true;
            input.style.margin = '0';

            label.appendChild(input);
            label.appendChild(document.createTextNode(columnName));

            columnsContainer.appendChild(label);
        });
    }

    // Update options based on default format
    onExportFormatChange();
    renderRowsChoice(exportSession);

    openModal('exportModal');
}

export function onExportFormatChange() {
    const format = document.getElementById('exportFormat').value;
    const optionsContainer = document.getElementById('exportOptions');

    // Clear existing
    optionsContainer.replaceChildren();

    if (format === 'csv' || format === 'excel') {
        const label = document.createElement('label');
        Object.assign(label.style, {
            display: 'flex',
            alignItems: 'center',
            gap: '3px',
            marginBottom: '4px',
            fontSize: '13px',
            cursor: 'pointer'
        });

        const input = document.createElement('input');
        input.type = 'checkbox';
        input.id = 'exportHeader';
        input.checked = true;
        input.style.margin = '0';

        label.appendChild(input);
        label.appendChild(document.createTextNode(' Include Headers'));
        optionsContainer.appendChild(label);

    } else if (format === 'sql') {
        const label = document.createElement('label');
        Object.assign(label.style, {
            display: 'flex',
            alignItems: 'center',
            gap: '3px',
            marginBottom: '4px',
            fontSize: '13px',
            cursor: 'pointer'
        });

        const input = document.createElement('input');
        input.type = 'checkbox';
        input.id = 'exportTableName';
        input.checked = true;
        input.style.margin = '0';

        label.appendChild(input);
        label.appendChild(document.createTextNode(' Include Table Name'));
        optionsContainer.appendChild(label);
    }
}

/**
 * The choice between the selected rows and the whole table, shown while rows
 * are selected. The whole table is what an export without a selection takes:
 * every row, whatever page or filter is on screen; under a filter that is said.
 */
function renderRowsChoice(session) {
    const field = document.getElementById('exportRowsField');
    if (field) field.hidden = !session.hadSelectedRows && !session.filtered;
    const select = document.getElementById('exportRows');
    if (select) {
        select.hidden = !session.hadSelectedRows;
        const option = (value, text) => Object.assign(document.createElement('option'), { value, textContent: text });
        select.replaceChildren(
            option('selected', selectedRowsLabel(session.rowIds.length + session.readOnlyCount)),
            option('all', session.filtered ? 'Whole table, with the rows the filter hides' : 'Whole table')
        );
        select.value = 'selected';
    }
    renderRowsNotices(session);
}

export function onExportRowsChange() {
    if (!exportSession) return;
    exportSession.wholeTable = document.getElementById('exportRows').value === 'all';
    renderRowsNotices(exportSession);
}

function renderRowsNotices(session) {
    const takesSelection = session.hadSelectedRows && !session.wholeTable;
    const selectedExportBlocked = takesSelection && session.rowIds.length === 0;
    const container = document.getElementById('exportRowsNotice');
    container?.replaceChildren();
    const addNotice = (text) => {
        const notice = document.createElement('div');
        notice.className = 'selection-notice';
        Object.assign(notice.style, {
            marginTop: '8px',
            color: 'var(--text-secondary)',
            fontSize: '12px'
        });
        notice.textContent = text;
        container?.appendChild(notice);
    };
    if (!session.hadSelectedRows && session.filtered) {
        addNotice('Every row will be exported, also those the filter hides.');
    }
    // The selection outlives scrolling and filtering, so its rows may be out of sight.
    if (takesSelection && !selectedExportBlocked) {
        addNotice(`Only the ${selectedRowsLabel(session.rowIds.length)} will be exported.`);
    }
    if (takesSelection && session.readOnlyCount > 0) {
        addNotice(selectedExportBlocked
            ? `Selected-row export unavailable: ${session.readOnlyReason} Choose the whole table to export every row.`
            : `${session.readOnlyCount} read-only selected row${session.readOnlyCount === 1 ? '' : 's'} will be skipped: ${session.readOnlyReason}`);
    }
    const submitButton = document.getElementById('btnSubmitExport');
    if (submitButton) {
        submitButton.disabled = selectedExportBlocked;
        submitButton.title = selectedExportBlocked
            ? `Selected-row export unavailable: ${session.readOnlyReason}`
            : '';
    }
}

export async function submitExport() {
    // closeModal() clears exportSession synchronously before exportTable settles.
    // A second click from the same double-click must therefore be guarded across
    // all sessions, not reclassified as an unrelated direct submission.
    if (isSubmittingExport) return;
    const session = exportSession ?? snapshotExportSession();
    isSubmittingExport = true;
    try {
        return await submitExportOnce(session);
    } finally {
        isSubmittingExport = false;
    }
}

/**
 * Write how an export ended into the status line, whatever is on screen by now.
 * A grid load that ends later writes its own words there.
 *
 * @param {ReturnType<typeof snapshotExportSession>} session
 * @param {(database: string) => string} describe the status, given the name of
 *   the exported database, or '' while that database is the one on screen
 */
function reportOutcome(session, describe) {
    updateStatus(describe(state.dbId === session.dbId ? '' : session.databaseName));
}

/** A failure is also a message that stays: the export may have run for minutes. */
function reportFailure(session, reason) {
    reportOutcome(session, database =>
        `Export${database && ` from ${database}`} failed${reason && `: ${reason}`}`);
    showNotice({
        title: 'Export failed',
        message: [
            ['The export of ', { name: session.table },
                ...(session.databaseName ? [' from ', { name: session.databaseName }] : []), ' failed.'],
            ...(reason ? [[{ name: reason }]] : [])
        ]
    }).catch(err => console.error('The export failure could not be shown:', err));
}

async function submitExportOnce(session) {
    if (!session.table) return;
    if (session.connectionGeneration !== state.connectionGeneration
        || session.contentGeneration !== state.contentGeneration) {
        updateStatus('Export cancelled because the database content changed');
        return;
    }
    const format = document.getElementById('exportFormat').value;
    const colChecks = document.querySelectorAll('.export-col-check:checked');
    const columns = Array.from(colChecks).map(c => c.value);

    // Refusals before closeModal below leave the dialog open; say them in it.
    showModalError('exportModal', '');
    if (columns.length === 0) {
        updateStatus('Error: Select at least one column');
        showModalError('exportModal', 'Error: Select at least one column');
        return;
    }

    const options = {};
    if (format === 'csv' || format === 'excel') {
        options.header = document.getElementById('exportHeader')?.checked ?? true;
    } else if (format === 'sql') {
        options.includeTableName = document.getElementById('exportTableName')?.checked ?? true;
    }

    let skippedReadOnlyRows = 0;
    // Check for row selection (only for tables)
    if (session.tableType === 'table' && !session.wholeTable) {
        if (session.hadSelectedRows && session.rowIds.length === 0) {
            const message = `Selected-row export unavailable: ${session.readOnlyReason}`;
            updateStatus(message);
            showModalError('exportModal', message);
            return;
        }
        if (session.rowIds.length > 0) {
            options.rowIds = session.rowIds;
            skippedReadOnlyRows = session.readOnlyCount;
        }
    }

    try {
        updateStatus('Exporting...');
        closeModal('exportModal');

        const result = await backendApi.exportTable(
            { table: session.table },
            columns,
            null, // dbOptions
            null, // tableStore
            { format, ...options } // exportOptions
        );

        if (result?.success === false) {
            if (result.cancelled) updateStatus('Export cancelled');
            else reportFailure(session, result.message ?? '');
            return;
        }

        // Three lanes report three ways: the VS Code host counts the rows it
        // streamed, the desktop host names the file its dialog wrote (savedAs),
        // and the web demo resolves with neither — its download finishes out
        // of band, so "initiated" is the honest word there.
        const selected = options.rowIds ? selectedRowsLabel(options.rowIds.length) : '';
        const completed = result?.success === true && Number.isSafeInteger(result.rowCount)
            ? `Exported ${result.rowCount}${selected && ' selected'} row${result.rowCount === 1 ? '' : 's'}`
            : result?.savedAs
                ? `Exported ${selected && `${selected} `}to ${result.savedAs}`
                : `Export${selected && ` of ${selected}`} initiated`;
        const skipped = skippedReadOnlyRows > 0
            ? `; skipped ${skippedReadOnlyRows} read-only selected row${skippedReadOnlyRows === 1 ? '' : 's'}`
            : '';
        reportOutcome(session, database => `${completed}${database && ` from ${database}`}${skipped}`);
    } catch (err) {
        console.error('Export failed:', err);
        reportFailure(session, getErrorMessage(err));
    }
}
