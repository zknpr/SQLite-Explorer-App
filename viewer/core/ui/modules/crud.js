/**
 * CRUD Operations (Create, Delete Rows/Columns/Tables)
 */
import { state } from './state.js';
import { backendApi } from './api.js';
import { updateStatus, updateToolbarButtons } from './ui.js';
import { openModal, closeModal, registerModalCloseHandler, showModalError, showMessageParagraph, nameParts, keepNamesInView } from './modals.js';
import { clearCellSelection, loadTableData, loadTableColumns, reloadAfterOwnMutation } from './grid.js';
import { refreshSchema } from './sidebar.js';
import { formatCellValueAsText, getErrorMessage, parseGridInputValue } from './utils.js';
import { noteRowCountChanged, noteCellValuesChanged } from './count-cache.js';
import { getSelectedRowActionEligibility } from './data-utils.js';
import { saveHint } from './platform.js';
import { assertUsableSqlIdentifier } from '../../../src/core/sql-utils.ts';
import { confirmLargeChange, LARGE_CHANGE_WARNING_THRESHOLD } from './large-change-guard.js';
import { keepEnterSingleLine, pasteWithoutTrailingLineBreak } from './text-editor.js';
import { noteEditIntent } from './edit-intent.js';
import { operationDatabase } from './operation-database.js';
import { changeShownRows, reloadChangedTable, shownRowsOf } from './shown-rows.js';
import { showChangeFailed } from './unsaved-notice.js';

let isSubmittingAddRow = false;
let isSubmittingDelete = false;
let isSubmittingCreateTable = false;
let isSubmittingAddColumn = false;
let addRowSession = null;
let deleteSession = null;
let createTableSession = null;
let addColumnSession = null;

registerModalCloseHandler('addRowModal', () => {
    addRowSession = null;
});

registerModalCloseHandler('deleteModal', () => {
    deleteSession = null;
});

registerModalCloseHandler('createTableModal', () => {
    createTableSession = null;
});

registerModalCloseHandler('addColumnModal', () => {
    addColumnSession = null;
});

/**
 * A refusal or failure that leaves its dialog open: the reason goes in the
 * dialog (showModalError) as well as in the status bar behind it.
 */
function reportInDialog(modalId, message) {
    updateStatus(message);
    showModalError(modalId, message);
}

/**
 * The default-literal fields are still <input>s. WebKit keeps at most 524,288
 * characters of an input's value (Chromium keeps it whole), so where inputs
 * have that limit a default of that length may be incomplete and is refused.
 */
const INPUT_VALUE_LIMIT = 524288;
function mayBeIncompleteInputValue(value) {
    if (value.length < INPUT_VALUE_LIMIT) return false;
    // Asked of this engine only for a value that long, so the probe is rare.
    const probe = document.createElement('input');
    probe.value = 'x'.repeat(INPUT_VALUE_LIMIT + 1);
    return probe.value.length <= INPUT_VALUE_LIMIT;
}

function snapshotAddRowSession() {
    return {
        table: state.selectedTable,
        tableType: state.selectedTableType,
        identityKind: state.selectedTableIdentity?.kind ?? null,
        connectionGeneration: state.connectionGeneration,
        contentGeneration: state.contentGeneration,
        columns: state.tableColumns.map(column => ({ ...column })),
        schemaSignature: JSON.stringify(state.tableColumns)
    };
}

function setOwnRowValue(row, column, value) {
    Object.defineProperty(row, column, {
        value,
        enumerable: true,
        configurable: true,
        writable: true
    });
}

function isAutoRowidPrimaryKey(session, column) {
    // SQLite's inline `INTEGER PRIMARY KEY DESC` exception is indistinguishable
    // in table_xinfo but does not auto-generate this column. Trust the
    // backend's index-aware classification rather than re-inferring it here.
    return session.identityKind === 'rowid'
        && column.isPrimaryKey
        && column.isRowidAlias === true;
}

export function initCrud() {
    // --- Toolbar Buttons ---
    document.getElementById('btnAddRow')?.addEventListener('click', openAddRowModal);
    document.getElementById('btnDeleteRows')?.addEventListener('click', openDeleteModal);
    document.getElementById('btnAddColumn')?.addEventListener('click', openAddColumnModal);

    // Add Row (Modal Submit)
    document.getElementById('btnSubmitAddRow')?.addEventListener('click', submitAddRow);

    // Delete
    document.getElementById('btnSubmitDelete')?.addEventListener('click', submitDelete);

    // Create Table
    document.getElementById('btnSubmitCreateTable')?.addEventListener('click', submitCreateTable);
    document.getElementById('btnAddColumnDef')?.addEventListener('click', () => addColumnDefinition());

    // Delegation for removing column definitions
    document.getElementById('columnDefinitions')?.addEventListener('click', (e) => {
        const btn = e.target.closest('.btn-remove-col');
        if (btn) {
            const colId = btn.dataset.colid;
            removeColumnDefinition(colId);
        }
    });

    // Add Column
    document.getElementById('btnSubmitAddColumn')?.addEventListener('click', submitAddColumn);
}

// ================================================================
// ADD ROW
// ================================================================

export function openAddRowModal() {
    if (!state.selectedTable || state.selectedTableType !== 'table') return;

    addRowSession = snapshotAddRowSession();

    const form = document.getElementById('addRowForm');
    form.replaceChildren(); // Clear existing content

    addRowSession.columns.forEach((col, colIdx) => {
        const autoRowidPrimaryKey = isAutoRowidPrimaryKey(addRowSession, col);
        const hasDefault = col.dflt_value != null;
        const isRequired = !col.isGenerated
            && !autoRowidPrimaryKey
            && !hasDefault
            && col.notnull === 1;

        const div = document.createElement('div');
        div.className = 'form-field';

        const label = document.createElement('label');
        const inputId = `addRowField_${colIdx}`;
        label.htmlFor = inputId;
        label.textContent = col.name;

        if (isRequired) {
            const reqSpan = document.createElement('span');
            reqSpan.style.color = 'var(--error-color)';
            reqSpan.textContent = '*';
            label.appendChild(document.createTextNode(' '));
            label.appendChild(reqSpan);
        }

        const typeSpan = document.createElement('span');
        typeSpan.style.opacity = '0.5';
        typeSpan.textContent = ` (${col.type})`;
        label.appendChild(document.createTextNode(' '));
        label.appendChild(typeSpan);

        // A one-row <textarea> for the same reason as the Batch Update fields
        // (sidebar.js updateBatchSidebar): a value of any length stays whole.
        const input = document.createElement('textarea');
        input.rows = 1;
        input.id = inputId;
        input.dataset.column = col.name;
        input.dataset.required = isRequired.toString();
        input.dataset.mode = 'default';
        input.onkeydown = keepEnterSingleLine;
        input.onpaste = pasteWithoutTrailingLineBreak;
        input.oninput = () => {
            input.dataset.mode = 'value';
            // A field emptied by hand stores '' like the Empty string button, and says so.
            const storesEmpty = input.value === '';
            input.placeholder = storesEmpty ? 'EMPTY STRING' : input.dataset.valuePlaceholder || '';
            input.style.fontStyle = storesEmpty ? 'italic' : 'normal';
        };

        if (col.isGenerated) {
            input.placeholder = 'Generated (read-only)';
            input.disabled = true;
        } else if (autoRowidPrimaryKey) {
            input.placeholder = 'Auto (Primary Key)';
            input.disabled = true;
        } else if (isRequired) {
            input.placeholder = 'Required';
        } else if (hasDefault) {
            // Schema text of any length, shortened as a grid cell is.
            input.placeholder = `Default: ${formatCellValueAsText(col.dflt_value)}`;
        } else {
            input.placeholder = 'Default (SQL NULL)';
        }
        input.dataset.valuePlaceholder = input.placeholder;

        div.appendChild(label);
        div.appendChild(input);

        if (!input.disabled) {
            const actions = document.createElement('div');
            actions.className = 'add-row-value-actions';

            const emptyButton = document.createElement('button');
            emptyButton.type = 'button';
            emptyButton.className = 'btn-secondary btn-add-row-empty';
            emptyButton.textContent = 'Empty string';
            emptyButton.onclick = () => {
                input.value = '';
                input.dataset.mode = 'value';
                input.placeholder = 'EMPTY STRING';
                input.style.fontStyle = 'italic';
            };
            actions.appendChild(emptyButton);

            const nullButton = document.createElement('button');
            nullButton.type = 'button';
            nullButton.className = 'btn-secondary btn-add-row-null';
            nullButton.textContent = 'SQL NULL';
            nullButton.disabled = col.notnull === 1;
            nullButton.title = nullButton.disabled
                ? 'This column does not allow SQL NULL'
                : 'Store SQL NULL explicitly';
            nullButton.onclick = () => {
                if (nullButton.disabled) return;
                input.value = '';
                input.dataset.mode = 'null';
                input.placeholder = 'SQL NULL';
                input.style.fontStyle = 'italic';
            };
            actions.appendChild(nullButton);
            div.appendChild(actions);
        }
        form.appendChild(div);
    });

    openModal('addRowModal');
}

export async function submitAddRow() {
    if (isSubmittingAddRow) return;
    isSubmittingAddRow = true;
    try {
        return await submitAddRowOnce();
    } finally {
        isSubmittingAddRow = false;
    }
}

async function submitAddRowOnce() {
    const ownedSession = addRowSession;
    const session = addRowSession ?? snapshotAddRowSession();
    const isCurrentSession = () => ownedSession === null
        ? addRowSession === null
        : addRowSession === session;
    showModalError('addRowModal', '');
    if (!session.table || session.tableType !== 'table') return;
    if (session.connectionGeneration !== state.connectionGeneration
        || session.contentGeneration !== state.contentGeneration) {
        reportInDialog('addRowModal', 'Add Row cancelled because the database content changed');
        return;
    }
    if (
        addRowSession
        && (
            state.selectedTable !== session.table
            || state.selectedTableType !== session.tableType
            || JSON.stringify(state.tableColumns) !== session.schemaSignature
        )
    ) {
        reportInDialog('addRowModal', 'Add Row target changed; close and reopen the form before inserting');
        return;
    }
    const inputs = document.querySelectorAll('#addRowForm textarea[data-column]:not([disabled])');
    const missingRequired = [];

    // Validate
    for (const input of inputs) {
        const colName = input.dataset.column;
        const mode = input.dataset.mode === 'default' && input.value !== ''
            ? 'value'
            : input.dataset.mode || (input.value === '' ? 'default' : 'value');
        const isRequired = input.dataset.required === 'true';

        if (isRequired && (mode === 'default' || mode === 'null')) {
            missingRequired.push(colName);
            input.style.borderColor = 'var(--error-color)';
        } else {
            input.style.borderColor = '';
        }
    }

    if (missingRequired.length > 0) {
        reportInDialog('addRowModal', `Required fields missing: ${missingRequired.join(', ')}`);
        return;
    }

    // Build data object
    const rowData = {};
    for (const input of inputs) {
        const colName = input.dataset.column;
        const value = input.value;
        const mode = input.dataset.mode === 'default' && value !== ''
            ? 'value'
            : input.dataset.mode || (value === '' ? 'default' : 'value');
        if (mode === 'default') continue;
        if (mode === 'null') {
            setOwnRowValue(rowData, colName, null);
            continue;
        }
        const column = session.columns.find(candidate => candidate.name === colName);
        const parsed = !isNaN(Number(value)) && value.trim() !== ''
            ? parseGridInputValue(value, column, column?.isPrimaryKey === true)
            : value;
        setOwnRowValue(rowData, colName, parsed);
    }

    // Snapshot the target so the count delta below can never be applied to a
    // table the user switched to while the insert RPC was in flight.
    const targetTable = session.table;
    const database = operationDatabase();
    const typed = Array.from(inputs, input => [input.dataset.column, input.value]);

    try {
        updateStatus('Inserting row...');
        const contentGenerationBeforeInsert = state.contentGeneration;
        await backendApi.insertRow(targetTable, rowData);
        // VS Code retains this known delta until its refreshContent echo. The
        // demo cache drops it because INSERT triggers can ignore/add rows.
        if (database.isCurrent()) noteRowCountChanged(targetTable, 1);

        const ownsModal = isCurrentSession();
        const targetIsCurrent = () => database.isCurrent()
            && session.connectionGeneration === state.connectionGeneration
            && state.selectedTable === targetTable
            && state.selectedTableType === 'table';
        if (ownsModal) {
            closeModal('addRowModal');
        }
        // A host refresh may close the modal before the mutation reply arrives.
        // Modal ownership controls modal/status changes, not reconciliation of
        // the committed insert against the still-selected database target.
        if (targetIsCurrent()) await reloadAfterOwnMutation(contentGenerationBeforeInsert, targetIsCurrent);
        if (ownsModal && addRowSession === null && targetIsCurrent()) {
            updateStatus(`Row inserted - ${saveHint()}`, { clearOnRefresh: true });
        }

    } catch (err) {
        console.error('Insert failed:', err);
        if (isCurrentSession()) reportInDialog('addRowModal', `Error: ${getErrorMessage(err)}`);
        if (!isCurrentSession() || !database.isCurrent()) showChangeFailed(database, ['Add Row to ', targetTable], err, typed);
    }
}

// ================================================================
// DELETE ROWS/COLUMNS
// ================================================================

export function openDeleteModal() {
    if (state.isReadOnly) {
        deleteSession = null;
        updateStatus('Document is read-only');
        return;
    }
    if (state.selectedColumns.size > 0) {
        const columnNames = Array.from(state.selectedColumns);
        const multipleColumns = columnNames.length > 1;
        deleteSession = {
            kind: 'columns',
            table: state.selectedTable,
            connectionGeneration: state.connectionGeneration,
            contentGeneration: state.contentGeneration,
            columns: columnNames
        };
        // The column names come out of the database file: `{name}` parts,
        // shown as the destructive confirmation shows them (modals.js
        // showMessageParagraph), so none can reorder or hide this question.
        showMessageParagraph(document.getElementById('deleteConfirmText'), [
            `Are you sure you want to delete ${columnNames.length} column${multipleColumns ? 's' : ''} (`,
            ...nameParts(columnNames),
            ')?' + (multipleColumns
                ? ' This will permanently remove the columns and all their data.'
                : ' This will permanently remove the column and its data.')
        ]);
    } else if (state.selectedRowIds.size > 0) {
        const eligibility = getSelectedRowActionEligibility();
        if (eligibility.rowIds.length === 0) {
            updateStatus(`Delete unavailable: ${eligibility.readOnlyReason}`);
            return;
        }
        noteEditIntent();
        // The reason quotes column names out of the database file, so it is a
        // `{name}` part too.
        const skipped = eligibility.readOnlyCount > 0
            ? [` ${eligibility.readOnlyCount} read-only selected row${eligibility.readOnlyCount === 1 ? '' : 's'} will be skipped: `,
                { name: eligibility.readOnlyReason }]
            : [];
        deleteSession = {
            kind: 'rows',
            table: state.selectedTable,
            connectionGeneration: state.connectionGeneration,
            contentGeneration: state.contentGeneration,
            rowIds: [...eligibility.rowIds],
            shown: shownRowsOf(eligibility.rowIds),
            readOnlyCount: eligibility.readOnlyCount,
            readOnlyReason: eligibility.readOnlyReason
        };
        showMessageParagraph(document.getElementById('deleteConfirmText'), [
            `Are you sure you want to delete ${eligibility.rowIds.length} row${eligibility.rowIds.length > 1 ? 's' : ''}?`,
            ...skipped
        ]);
    } else {
        deleteSession = null;
        return;
    }
    openModal('deleteModal');
    keepNamesInView('deleteModal', document.getElementById('deleteConfirmText').parentNode);
}

export async function submitDelete() {
    if (isSubmittingDelete) return;
    isSubmittingDelete = true;
    try {
        return await submitDeleteOnce();
    } finally {
        isSubmittingDelete = false;
    }
}

async function submitDeleteOnce() {
    showModalError('deleteModal', '');
    if (state.isReadOnly) {
        reportInDialog('deleteModal', 'Document is read-only');
        return;
    }
    // The confirmation modal can already be open when a replacement load
    // starts. Never apply its stale row/column selection to the incoming grid.
    if (state.isGridReloading) return;
    const modalSession = deleteSession;
    const session = deleteSession ?? (
        state.selectedColumns.size > 0
            ? {
                kind: 'columns',
                table: state.selectedTable,
                connectionGeneration: state.connectionGeneration,
                contentGeneration: state.contentGeneration,
                columns: Array.from(state.selectedColumns)
              }
            : state.selectedRowIds.size > 0
                ? (() => {
                    const eligibility = getSelectedRowActionEligibility();
                    return {
                        kind: 'rows',
                        table: state.selectedTable,
                        connectionGeneration: state.connectionGeneration,
                        contentGeneration: state.contentGeneration,
                        rowIds: [...eligibility.rowIds],
                        shown: shownRowsOf(eligibility.rowIds),
                        readOnlyCount: eligibility.readOnlyCount,
                        readOnlyReason: eligibility.readOnlyReason
                    };
                  })()
                : null
    );
    const isCurrentSession = () => modalSession === null
        ? deleteSession === null
        : deleteSession === session;
    if (session?.kind === 'columns') {
        await submitDeleteColumns(session, isCurrentSession);
    } else if (session?.kind === 'rows') {
        await submitDeleteRows(session, isCurrentSession);
    }
}

/**
 * Whether nothing on screen says why a delete failed: its confirmation is gone
 * (showChangeFailed), or it had none (⌘⌫) and the page was loaded again under it.
 */
function isDeleteUnseen(session, isCurrentSession, database) {
    return !isCurrentSession() || !database.isCurrent() || session.contentGeneration !== state.contentGeneration;
}

async function submitDeleteRows(session, isCurrentSession) {
    const rowIds = session.rowIds;
    if (rowIds.length === 0) {
        reportInDialog('deleteModal', `Delete unavailable: ${session.readOnlyReason}`);
        return;
    }
    const targetTable = session.table;
    const database = operationDatabase();
    if (session.connectionGeneration !== state.connectionGeneration
        || session.contentGeneration !== state.contentGeneration) {
        reportInDialog('deleteModal', 'Delete cancelled because the database content changed');
        return;
    }

    try {
        if (rowIds.length > LARGE_CHANGE_WARNING_THRESHOLD && !(await confirmLargeChange(rowIds.length, 'rows'))) return;
        updateStatus('Deleting rows...');
        const contentGenerationBeforeDelete = state.contentGeneration;
        await changeShownRows(
            session.shown,
            (page) => backendApi.deleteRows(targetTable, rowIds, page),
            rowIds.length === 1 ? 'deletes the row as it is now' : `deletes the ${rowIds.length} rows as they are now`
        );
        // VS Code retains this requested delta until its refreshContent echo.
        // The demo drops it because DELETE triggers can ignore/cascade rows.
        if (database.isCurrent()) noteRowCountChanged(targetTable, -rowIds.length);

        const ownsModal = isCurrentSession();
        const targetIsCurrent = () => database.isCurrent()
            && session.connectionGeneration === state.connectionGeneration
            && state.selectedTable === targetTable
            && state.selectedTableType === 'table';
        if (ownsModal) {
            closeModal('deleteModal');
        }
        // Remove only the identities this request deleted. A newer selection
        // made while the RPC was pending belongs to the current grid and must
        // survive this older confirmation's reconciliation.
        if (targetIsCurrent()) {
            // Pins on the deleted rows go too. VS Code drops them through the
            // refresh that names the removed rows; the desktop sends no
            // refresh after its own edits, and a pin left behind would land on
            // a row that later reuses the identity.
            for (const rowId of rowIds) {
                state.selectedRowIds.delete(rowId);
                state.pinnedRowIds.delete(rowId);
            }
            await reloadAfterOwnMutation(contentGenerationBeforeDelete, targetIsCurrent);
            updateToolbarButtons();
        }
        if (ownsModal && deleteSession === null && targetIsCurrent()) {
            const skipped = session.readOnlyCount > 0
                ? `; skipped ${session.readOnlyCount} read-only selection${session.readOnlyCount === 1 ? '' : 's'}`
                : '';
            updateStatus(`Deleted ${rowIds.length} row${rowIds.length > 1 ? 's' : ''}${skipped} - ${saveHint()}`);
        }

    } catch (err) {
        console.error('Delete rows failed:', err);
        if (err?.answer === 'reload') {
            if (isCurrentSession()) closeModal('deleteModal');
            await reloadChangedTable(targetTable);
            return;
        }
        // The confirmation still on screen names this delete, whatever table
        // the grid shows behind it; the status bar keeps its table gate.
        const message = `Error: ${getErrorMessage(err)}`;
        if (isCurrentSession()) showModalError('deleteModal', message);
        if (isCurrentSession() && state.selectedTable === targetTable) {
            updateStatus(message);
        }
        if (isDeleteUnseen(session, isCurrentSession, database)) showChangeFailed(database, ['Delete from ', targetTable], err);
    }
}

async function submitDeleteColumns(session, isCurrentSession) {
    const columnNames = session.columns;
    if (columnNames.length === 0) return;
    const table = session.table;
    const database = operationDatabase();
    if (session.connectionGeneration !== state.connectionGeneration
        || session.contentGeneration !== state.contentGeneration) {
        reportInDialog('deleteModal', 'Delete cancelled because the database content changed');
        return;
    }

    // As `created` of submitCreateTableOnce.
    let dropped = false;
    try {
        updateStatus('Deleting columns...');
        const result = await backendApi.deleteColumns(table, columnNames);
        dropped = true;

        // If user cancelled the operation (e.g., declined to drop dependent indexes), don't reload
        if (result && result.cancelled) {
            if (isCurrentSession()) {
                updateStatus('Delete cancelled');
                closeModal('deleteModal');
            }
            if (result.message) updateStatus(result.message);
            return;
        }

        // Dropping a column keeps the row count but changes what filters can
        // match — and count identities name filters, not schema, so a later
        // re-add of the same column name must not revive counts cached
        // against the old column's values.
        noteCellValuesChanged(table);

        const schemaRefreshed = await refreshSchema();
        const targetStillSelected = database.isCurrent()
            && session.connectionGeneration === state.connectionGeneration
            && state.selectedTable === table
            && state.selectedTableType === 'table';

        // The host broadcasts this edit before the RPC response arrives. That
        // refresh closes the confirmation modal, but our newer schema request
        // can supersede its request. Modal ownership must therefore gate only
        // modal/status updates, not the column/data reconciliation this caller
        // now owns. If our schema request was superseded, the newer refresh is
        // responsible for reconciling the grid instead.
        if (schemaRefreshed && targetStillSelected) {
            state.selectedColumns.clear();
            state.lastSelectedCell = null;
            clearCellSelection();
            if (await loadTableColumns()) await loadTableData();
            updateToolbarButtons();
        }

        if (isCurrentSession()) {
            closeModal('deleteModal');
            if (targetStillSelected) {
                updateStatus(`Deleted ${columnNames.length} column${columnNames.length > 1 ? 's' : ''} - ${saveHint()}`);
            }
        }

    } catch (err) {
        console.error('Delete columns failed:', err);
        const message = `Error: ${getErrorMessage(err)}`;
        if (isCurrentSession()) showModalError('deleteModal', message);
        if (isCurrentSession() && state.selectedTable === table) {
            updateStatus(message);
        }
        if (!dropped && isDeleteUnseen(session, isCurrentSession, database)) showChangeFailed(database, ['Drop column from ', table], err);
    }
}

// ================================================================
// CREATE TABLE
// ================================================================

let columnDefCounter = 0;

export function openCreateTableModal() {
    createTableSession = {
        connectionGeneration: state.connectionGeneration,
        contentGeneration: state.contentGeneration
    };
    document.getElementById('newTableName').value = '';
    const withoutRowid = document.getElementById('newTableWithoutRowid');
    if (withoutRowid) withoutRowid.checked = false;
    const container = document.getElementById('columnDefinitions');
    container.replaceChildren();
    columnDefCounter = 0;
    addColumnDefinition(true);
    openModal('createTableModal');
}

export function addColumnDefinition(isFirst = false) {
    const container = document.getElementById('columnDefinitions');
    const colId = ++columnDefCounter;

    const rowDiv = document.createElement('div');
    rowDiv.className = 'column-def-row';
    rowDiv.id = `colDef_${colId}`;
    Object.assign(rowDiv.style, {
        display: 'flex',
        gap: '8px',
        marginBottom: '8px',
        alignItems: 'center'
    });

    // Name Input
    const nameInputId = `columnName_${colId}`;
    const nameLabel = document.createElement('label');
    nameLabel.className = 'visually-hidden';
    nameLabel.htmlFor = nameInputId;
    nameLabel.textContent = `Column ${colId} name`;
    rowDiv.appendChild(nameLabel);
    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.id = nameInputId;
    nameInput.placeholder = 'Column name';
    nameInput.className = 'col-name';
    nameInput.style.flex = '2';
    if (isFirst) nameInput.value = 'id';
    rowDiv.appendChild(nameInput);

    // Type Select
    const typeSelectId = `columnType_${colId}`;
    const typeLabel = document.createElement('label');
    typeLabel.className = 'visually-hidden';
    typeLabel.htmlFor = typeSelectId;
    typeLabel.textContent = `Column ${colId} type`;
    rowDiv.appendChild(typeLabel);
    const typeSelect = document.createElement('select');
    typeSelect.id = typeSelectId;
    typeSelect.className = 'col-type';
    typeSelect.style.flex = '1';
    ['INTEGER', 'TEXT', 'REAL', 'BLOB', 'NUMERIC'].forEach(type => {
        const option = document.createElement('option');
        option.value = type;
        option.textContent = type;
        if (isFirst && type === 'INTEGER') option.selected = true;
        if (!isFirst && type === 'TEXT') option.selected = true;
        typeSelect.appendChild(option);
    });
    rowDiv.appendChild(typeSelect);

    const defaultInputId = `columnDefault_${colId}`;
    const defaultLabel = document.createElement('label');
    defaultLabel.className = 'visually-hidden';
    defaultLabel.htmlFor = defaultInputId;
    defaultLabel.textContent = `Column ${colId} default literal`;
    rowDiv.appendChild(defaultLabel);
    const defaultInput = document.createElement('input');
    defaultInput.id = defaultInputId;
    defaultInput.type = 'text';
    defaultInput.className = 'col-default';
    defaultInput.placeholder = 'Default literal';
    defaultInput.title = 'Empty: no default. Numbers and NULL keep their SQL meaning; other values are literal text, not SQL expressions.';
    defaultInput.style.flex = '1';
    rowDiv.appendChild(defaultInput);

    // PK Checkbox
    const pkLabel = document.createElement('label');
    Object.assign(pkLabel.style, {
        display: 'flex',
        alignItems: 'center',
        gap: '4px',
        cursor: 'pointer'
    });
    const pkInput = document.createElement('input');
    pkInput.type = 'checkbox';
    pkInput.className = 'col-pk';
    pkInput.style.margin = '0';
    if (isFirst) pkInput.checked = true;
    pkLabel.appendChild(pkInput);
    pkLabel.appendChild(document.createTextNode(' PK'));
    rowDiv.appendChild(pkLabel);

    // NN Checkbox
    const nnLabel = document.createElement('label');
    Object.assign(nnLabel.style, {
        display: 'flex',
        alignItems: 'center',
        gap: '4px',
        cursor: 'pointer'
    });
    const nnInput = document.createElement('input');
    nnInput.type = 'checkbox';
    nnInput.className = 'col-nn';
    nnInput.style.margin = '0';
    nnLabel.appendChild(nnInput);
    nnLabel.appendChild(document.createTextNode(' NN'));
    rowDiv.appendChild(nnLabel);

    // Remove Button
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'icon-button btn-remove-col';
    removeBtn.dataset.colid = colId.toString();
    removeBtn.title = `Remove column definition ${colId}`;
    removeBtn.ariaLabel = removeBtn.title;
    if (isFirst) removeBtn.disabled = true;

    const iconSpan = document.createElement('span');
    iconSpan.className = 'codicon codicon-close';
    removeBtn.appendChild(iconSpan);

    rowDiv.appendChild(removeBtn);

    container.appendChild(rowDiv);
}

export function removeColumnDefinition(colId) {
    const elem = document.getElementById(`colDef_${colId}`);
    if (!elem) return;
    const adjacentRow = elem.nextElementSibling ?? elem.previousElementSibling;
    const focusTarget = adjacentRow?.querySelector('.col-name')
        ?? document.getElementById('btnAddColumnDef');
    // Removing the focused button otherwise leaves keyboard focus on BODY.
    elem.remove();
    focusTarget?.focus();
}

/** A column as it was typed, for showChangeFailed. */
const typedColumn = (name, type, defaultValue = '') => [name, type, defaultValue].filter(Boolean).join(' ');

export async function submitCreateTable() {
    if (isSubmittingCreateTable) return;
    isSubmittingCreateTable = true;
    try {
        return await submitCreateTableOnce();
    } finally {
        isSubmittingCreateTable = false;
    }
}

async function submitCreateTableOnce() {
    const modalSession = createTableSession;
    const targetConnectionGeneration = modalSession?.connectionGeneration
        ?? state.connectionGeneration;
    const isCurrentSession = () => modalSession === null
        ? createTableSession === null
        : createTableSession === modalSession;
    const database = operationDatabase();
    const operationStatus = 'Creating table...';
    const canReportCompletion = () => {
        const activeSession = createTableSession;
        return database.isCurrent()
            && targetConnectionGeneration === state.connectionGeneration
            && (activeSession === null || activeSession === modalSession)
            && document.getElementById('statusText')?.textContent === operationStatus;
    };
    const tableName = document.getElementById('newTableName').value;
    showModalError('createTableModal', '');
    if (modalSession
        && (modalSession.connectionGeneration !== state.connectionGeneration
            || modalSession.contentGeneration !== state.contentGeneration)) {
        reportInDialog('createTableModal', 'Create Table cancelled because the database content changed');
        return;
    }
    try {
        assertUsableSqlIdentifier(tableName, 'Table name');
    } catch (err) {
        reportInDialog('createTableModal', `Error: ${getErrorMessage(err)}`);
        return;
    }

    const colDefs = [];
    const rows = document.querySelectorAll('.column-def-row');

    for (const row of rows) {
        const name = row.querySelector('.col-name').value;
        const type = row.querySelector('.col-type').value;
        const isPK = row.querySelector('.col-pk').checked;
        const isNN = row.querySelector('.col-nn').checked;
        const defaultValue = row.querySelector('.col-default')?.value ?? '';

        try {
            assertUsableSqlIdentifier(name, 'Column name');
        } catch (err) {
            reportInDialog('createTableModal', `Error: ${getErrorMessage(err)}`);
            return;
        }
        if (mayBeIncompleteInputValue(defaultValue)) {
            reportInDialog('createTableModal', `Error: The default of ${name} reaches this field's 524,288-character limit and may be incomplete`);
            return;
        }

        colDefs.push({
            name: name,
            type: type,
            primaryKey: isPK,
            notNull: isNN,
            ...(defaultValue === '' ? {} : { defaultValue })
        });
    }

    if (colDefs.length === 0) {
        reportInDialog('createTableModal', 'Error: At least one column is required');
        return;
    }
    const withoutRowid = document.getElementById('newTableWithoutRowid')?.checked === true;
    if (withoutRowid && !colDefs.some(column => column.primaryKey)) {
        reportInDialog('createTableModal', 'Error: WITHOUT ROWID requires a primary key');
        return;
    }

    // What fails behind it is the reading of the tables, which says so itself (refreshSchema).
    let created = false;
    try {
        updateStatus(operationStatus);
        if (withoutRowid) await backendApi.createTable(tableName, colDefs, { withoutRowid: true });
        else await backendApi.createTable(tableName, colDefs);
        created = true;

        await refreshSchema();
        if (isCurrentSession()) {
            closeModal('createTableModal');
        }
        // The extension host echoes committed DDL before its RPC response and
        // closes this modal as stale. Report success while this operation still
        // owns the footer, but never close a reopened draft or replace newer
        // feedback from another action.
        if (canReportCompletion()) {
            updateStatus(`Table "${tableName}" created - ${saveHint()}`, { clearOnRefresh: true });
        }

    } catch (err) {
        console.error('Create table failed:', err);
        if (isCurrentSession()) reportInDialog('createTableModal', `Error: ${getErrorMessage(err)}`);
        if (!created && (!isCurrentSession() || !database.isCurrent())) {
            showChangeFailed(database, ['Create Table ', tableName], err, [
                ['columns', colDefs.map(column => typedColumn(column.name, column.type, column.defaultValue)).join(', ')]
            ]);
        }
    }
}

// ================================================================
// ADD COLUMN
// ================================================================

export function openAddColumnModal() {
    if (!state.selectedTable || state.selectedTableType !== 'table') return;

    addColumnSession = {
        table: state.selectedTable,
        connectionGeneration: state.connectionGeneration,
        contentGeneration: state.contentGeneration
    };
    document.getElementById('newColumnName').value = '';
    document.getElementById('newColumnType').value = 'TEXT';
    document.getElementById('newColumnDefault').value = '';

    openModal('addColumnModal');
}

export async function submitAddColumn() {
    if (isSubmittingAddColumn) return;
    isSubmittingAddColumn = true;
    try {
        return await submitAddColumnOnce();
    } finally {
        isSubmittingAddColumn = false;
    }
}

async function submitAddColumnOnce() {
    const modalSession = addColumnSession;
    const isCurrentSession = () => modalSession === null
        ? addColumnSession === null
        : addColumnSession === modalSession;
    const database = operationDatabase();
    const columnName = document.getElementById('newColumnName').value;
    const columnType = document.getElementById('newColumnType').value;
    const enteredDefault = document.getElementById('newColumnDefault').value;
    const defaultValue = enteredDefault.trim();
    showModalError('addColumnModal', '');

    try {
        assertUsableSqlIdentifier(columnName, 'Column name');
    } catch (err) {
        reportInDialog('addColumnModal', `Error: ${getErrorMessage(err)}`);
        return;
    }
    if (mayBeIncompleteInputValue(enteredDefault)) {
        reportInDialog('addColumnModal', "Error: The default value reaches this field's 524,288-character limit and may be incomplete");
        return;
    }

    const table = modalSession?.table ?? state.selectedTable;
    if (!table
        || (modalSession
            && (modalSession.connectionGeneration !== state.connectionGeneration
                || modalSession.contentGeneration !== state.contentGeneration))) {
        reportInDialog('addColumnModal', 'Add Column cancelled because the database content changed');
        return;
    }

    try {
        updateStatus('Adding column...');
        await backendApi.addColumn(table, columnName, columnType, defaultValue);

        // Same schema-change rule as submitDeleteColumns: filtered counts
        // cached before this DDL must not survive it.
        noteCellValuesChanged(table);

        if (isCurrentSession()) {
            closeModal('addColumnModal');
            if (state.selectedTable === table && await loadTableColumns()) {
                await loadTableData();
            }
            updateStatus(`Column "${columnName}" added - ${saveHint()}`);
        }

    } catch (err) {
        console.error('Add column failed:', err);
        if (isCurrentSession()) reportInDialog('addColumnModal', `Error: ${getErrorMessage(err)}`);
        if (!isCurrentSession() || !database.isCurrent()) {
            showChangeFailed(database, ['Add Column to ', table], err, [['column', typedColumn(columnName, columnType, defaultValue)]]);
        }
    }
}
