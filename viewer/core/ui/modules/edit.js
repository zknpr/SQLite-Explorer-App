/**
 * Cell Editing and Preview Logic
 */
import { state } from './state.js';
import { backendApi } from './api.js';
import { getErrorMessage, validateRowId, formatCellValueAsText, parseGridInputValue, storedEditValue } from './utils.js';
import { updateStatus } from './ui.js';
import { updateSelectionStates, clearSelection } from './grid-selection.js';
import { editKeepsRowOrder, loadTableData, ownEditGenerationBaseline } from './grid-data.js';
import { noteCellValuesChanged } from './count-cache.js';
import {
    getRowDataOffset,
    getCellValue,
    getCellValueForDisplay,
    clearExactIntegerText,
    clearOversizedCellMetadata,
    getOversizedCellMetadata,
    getReadOnlyRowReason,
    getCellMutationBlockReason,
    getRowId,
    resolveDisplayedCell,
    remapDisplayedRowIdentity,
    getOrderedColumnIndices,
    getOrderedRowIndices
} from './data-utils.js';
import { BlobInspector } from './blob-inspector.js';
import { handleTextareaTab, keepLineBreaks, resetTextareaTabFocusEscape } from './text-editor.js';
import { layoutJson } from './json-format.js';
import { revealGridCell } from './grid-reveal.js';
import { resetMatchNav } from './match-nav.js';
import { ensureGridCellMaterialized, scheduleVirtualGridUpdate } from './grid-render.js';
import { noteEditIntent } from './edit-intent.js';
import { closeModal, openModal, registerModalCloseHandler, showModalError } from './modals.js';
import { saveHint } from './platform.js';
import { operationDatabase } from './operation-database.js';
import { changeShownRows, reloadChangedTable, shownRowAt } from './shown-rows.js';
import { ROWS_CHANGED_CODE } from '../../../src/core/rows-changed.ts';

let blobInspector;
// Both cell editors: `saves` holds what each database has on its way from one,
// for finishCellEdit to wait for (state.isSavingCell cannot stand in for it: a
// database switch resets it), `text` is what the open one holds, null for NULL.
const inlineEditor = {
    saves: new Map(),
    session: () => state.editingCellInfo,
    text: () => state.activeCellInput?.value,
    store: () => saveCellEditOnce()
};
const largeEditor = {
    saves: new Map(),
    session: () => state.cellPreviewInfo,
    text: () => (state.cellPreviewInfo?.valueMode === 'null' ? null : document.getElementById('cellPreviewTextarea')?.value),
    store: () => saveCellPreviewOnce()
};
// How long another database waits for the answer to a value typed in this one.
const LEAVE_DATABASE_WAIT_MS = 1000;
// How much of a typed text a message repeats when no editor or dialog shows it any more.
const TOLD_TEXT_CODE_UNITS = 200;
// The last message that did so (tellText).
let toldText = '';
let blurCommit = null;
let isPointerDown = false;
// Engine transport limits do not bound browser editable-text layout work.
const MAX_EMBEDDED_TEXT_CODE_UNITS = 64 * 1024;

export function initEdit() {
    blobInspector = new BlobInspector();

    // Cell Preview Modal
    document.getElementById('btnCloseCellPreview')?.addEventListener('click', closeCellPreview);
    document.getElementById('formatJsonBtn')?.addEventListener('click', formatCellPreviewJson);
    document.getElementById('compactJsonBtn')?.addEventListener('click', compactCellPreviewJson);
    document.getElementById('wrapTextBtn')?.addEventListener('click', toggleCellPreviewWrap);
    document.getElementById('openInVsCodeBtn')?.addEventListener('click', openCellInVsCode);
    document.getElementById('cellPreviewEmptyBtn')?.addEventListener('click', setCellPreviewEmpty);
    document.getElementById('cellPreviewNullBtn')?.addEventListener('click', setCellPreviewNull);
    document.getElementById('btnCancelCellPreview')?.addEventListener('click', closeCellPreview);
    document.getElementById('cellPreviewSaveBtn')?.addEventListener('click', saveCellPreview);
    document.getElementById('cellPreviewDownloadBtn')?.addEventListener('click', downloadCellPreview);
    const previewTextarea = document.getElementById('cellPreviewTextarea');
    previewTextarea?.addEventListener('keydown', onCellPreviewKeydown);
    previewTextarea?.addEventListener('blur', () => resetTextareaTabFocusEscape(previewTextarea));

    for (const [type, isDown] of [['pointerdown', true], ['pointerup', false], ['pointercancel', false]]) {
        document.addEventListener?.(type, () => { isPointerDown = isDown; }, true);
    }
}

// ================================================================
// INLINE EDITING
// ================================================================

export function startCellEdit(rowIdx, colIdx, rowId) {
    if (state.isReadOnly || state.selectedTableType !== 'table') {
        updateStatus(state.isReadOnly ? 'Document is read-only' : 'Views are read-only');
        return;
    }

    const mutationBlockReason = getCellMutationBlockReason(rowIdx, colIdx);
    if (mutationBlockReason) {
        updateStatus(mutationBlockReason);
        return;
    }
    noteEditIntent();

    if (state.editingCellInfo) {
        // Already editing?
        if (state.editingCellInfo.rowIdx === rowIdx && state.editingCellInfo.colIdx === colIdx) {
            return;
        }
        const leaving = leaveCellEdit();
        if (leaving) return openAfterLeaving(leaving, rowIdx, rowId, () => startCellEdit(rowIdx, colIdx, rowId));
        cancelCellEdit();
    }

    const column = state.tableColumns[colIdx];
    if (!column) return;

    // The target row or column may be outside the virtualized window (e.g. Tab
    // from the page's last cell wraps to row 0 while scrolled to the bottom).
    // Scroll it into the window first; no-op on fully rendered pages.
    ensureGridCellMaterialized(rowIdx, colIdx);

    // The caller read rowId from the grid as it was drawn. Should this position
    // hold another record now, an editor here would show that record's value
    // and save it to the row the caller named.
    const row = state.gridData[rowIdx];
    if (!row || String(getRowId(row, rowIdx)) !== String(rowId)) {
        updateStatus('The rows changed. Select the cell again.');
        return;
    }

    // Find the cell element
    const cellEl = document.getElementById(`cell-${rowIdx}-${colIdx}`);
    if (!cellEl) return;

    // Browser focus scrolling ignores sticky grid overlays; reveal the cell in
    // the unpinned viewport before replacing it with the inline textarea.
    revealGridCell(cellEl);

    const value = getCellValue(row, colIdx);

    // Don't edit BLOBs inline
    if (value instanceof Uint8Array) {
        openCellPreview(rowIdx, colIdx, rowId);
        return;
    }

    if (typeof value === 'string' && value.length > MAX_EMBEDDED_TEXT_CODE_UNITS) {
        return openCellPreview(rowIdx, colIdx, rowId);
    }

    // Auto-open JSON in modal
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if ((trimmed.startsWith('{') && trimmed.endsWith('}')) ||
            (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
            try {
                JSON.parse(trimmed);
                openCellPreview(rowIdx, colIdx, rowId);
                return;
            } catch (e) {
                // Not valid JSON, continue to inline edit
            }
        }
    }

    state.editingCellInfo = {
        rowIdx,
        colIdx,
        rowId,
        columnName: column.name,
        // Snapshot of the full save target, taken when the edit starts. Every
        // commit path resolves its target from this snapshot — never from live
        // selection state. The blur commit is deferred (~100ms) and can fire
        // after a sidebar table switch; resolving the table then would aim the
        // UPDATE at a same-named column in the newly selected table.
        table: state.selectedTable,
        tableType: state.selectedTableType,
        column,
        identityKind: state.selectedTableIdentity?.kind ?? null,
        originalValue: value,
        originalText: String(getCellValueForDisplay(row, rowIdx, colIdx) ?? ''),
        shown: shownRowAt(rowIdx)
    };

    // Replace cell content with input
    const currentText = state.editingCellInfo.originalText;

    // Create input element
    const input = document.createElement('textarea');
    input.className = 'cell-input';
    input.ariaLabel = `Edit ${column.name}`;
    input.value = currentText;
    // The field changes the line breaks of some texts (keepLineBreaks), which
    // is no edit: what it shows is what the user has not changed.
    state.editingCellInfo.originalText = input.value;
    input.spellcheck = false;

    mountCellInput(cellEl, input);
    input.focus();

    state.activeCellInput = input;

    // Event listeners
    input.addEventListener('keydown', onCellInputKeydown);
    input.addEventListener('blur', onCellInputBlur);
    input.addEventListener('input', () => noteCellDraft());
    input.addEventListener('click', e => e.stopPropagation());

    state.isTransitioningEdit = true;
    setTimeout(() => { state.isTransitioningEdit = false; }, 100);
}

export async function onCellInputKeydown(event) {
    if (event.key === 'Tab') {
        event.preventDefault();
        await saveCellEditAndMove(event.shiftKey ? -1 : 1);
    } else if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        saveCellEdit();
    } else if (event.key === 'Escape') {
        event.preventDefault();
        cancelCellEdit();
    }
}

export function onCellInputBlur() {
    // After the click that took the focus: it may leave the cell itself
    // (leaveCellEdit), and storing the value can draw the grid anew, which
    // would take a cell from under the press. One held for two seconds is not
    // waited for.
    const editSession = state.editingCellInfo;
    let waits = 20;
    const commit = () => {
        // Commit only the session this blur belongs to. If it was cancelled or
        // replaced meanwhile (Escape, a new edit started), there is nothing of
        // ours left to save — calling saveCellEdit unconditionally would commit
        // the successor session out from under its own editor.
        if (!editSession || state.editingCellInfo !== editSession) return;
        if (isPointerDown && waits-- > 0) blurCommit = setTimeout(commit, 100);
        else saveCellEdit();
    };
    blurCommit = setTimeout(commit, 100);
}

export async function saveCellEdit() {
    if (!state.editingCellInfo || !state.activeCellInput) return false;
    return storeEditor(inlineEditor);
}

/**
 * Stores what the open editor holds now. Its own earlier text can still be on
 * its way: what was typed since waits for that answer, which says what row and
 * value it goes over. Another cell's text is not waited for: this one is sent
 * behind it at once, and the answer is for both.
 */
async function storeEditor(editor) {
    const { dbId } = state;
    const session = editor.session();
    if (session.sent === undefined) return trackSave(editor, session);
    const { sent, ahead } = session;
    const text = editor.text();
    const database = operationDatabase();
    const stored = await editor.saves.get(dbId);
    if (editor.session() === session) {
        return editor.text() === sent ? stored : await storeEditor(editor) && await ahead;
    }
    if (text === sent || session.ended) return stored;
    // Another database took the editor's place before the text could follow.
    await tellText(`Not stored in ${database.name}, ${session.table}.${session.columnName}: another database was opened `
        + `while an earlier text of the cell was on its way. ${typedText(text ?? '')}`);
    return false;
}

/** Keeps the save of `session` in `saves` for the database in front, with those ahead of it, until all are answered. */
async function trackSave({ saves, store }, session) {
    const { dbId } = state;
    session.ahead = saves.get(dbId) ?? true;
    const save = Promise.all([session.ahead, store()]).then(answers => answers.every(Boolean));
    saves.set(dbId, save);
    try {
        return await save;
    } finally {
        if (saves.get(dbId) === save) {
            saves.delete(dbId);
            // After a switch it is the other database's.
            if (saves === inlineEditor.saves && state.dbId === dbId) state.isSavingCell = false;
        }
        noteCellDraft(dbId);
    }
}

/**
 * Writes what the user typed in an open cell editor, inline or large, before
 * a Save of the file: "Saved" must not leave out a value on the screen. False
 * when the value was refused; the editor then says why, and the file must not
 * be saved. A large editor nothing was typed in stays open. Every write is
 * sent before the first await, so it is the one of the database in front now.
 */
export async function finishCellEdit() {
    const { dbId } = state;
    const inline = state.editingCellInfo ? saveCellEdit() : inlineEditor.saves.get(dbId) ?? true;
    const preview = state.cellPreviewInfo?.dirty ? saveCellPreview() : largeEditor.saves.get(dbId) ?? true;
    const [inlineStored, previewStored] = await Promise.all([inline, preview]);
    return inlineStored && previewStored;
}

const originalTextOf = ({ originalText, originalValue }) =>
    originalText ?? (originalValue === null ? '' : String(originalValue));

/** Whether the open inline editor holds a text that is not the cell's. */
function hasInlineDraft() {
    return !!state.editingCellInfo && !!state.activeCellInput
        && state.activeCellInput.value !== originalTextOf(state.editingCellInfo);
}

/** Whether the open large editor holds something else than its cell. */
function hasPreviewDraft() {
    const session = state.cellPreviewInfo;
    if (!session?.dirty) return false;
    if (session.originalValue === null || session.valueMode === 'null') return (session.valueMode === 'null') !== (session.originalValue === null);
    return keepLineBreaks(document.getElementById('cellPreviewTextarea').value, session.originalValue) !== originalTextOf(session);
}

/**
 * Tells the host whether `dbId` has a text in a cell editor, or on its way,
 * that the engine does not hold yet: it is unsaved work when a tab, the window
 * or the app is closed. The host passes on only a change of the answer.
 */
function noteCellDraft(dbId = state.dbId) {
    backendApi.noteCellDraft?.(dbId, inlineEditor.saves.has(dbId) || largeEditor.saves.has(dbId)
        || (dbId === state.dbId && (hasInlineDraft() || hasPreviewDraft())));
}

/**
 * Before the page goes from an open cell editor to another cell, table or
 * database. Null when nothing was typed and nothing is on its way: the editor
 * can go. Otherwise whether the page may go on, once the value is stored, with
 * what was typed on meanwhile; a refused one keeps the user in its editor, with
 * the reason.
 */
export function leaveCellEdit() {
    const { dbId, editingCellInfo: session } = state;
    if (!hasInlineDraft() && !hasPreviewDraft() && !inlineEditor.saves.has(dbId) && !largeEditor.saves.has(dbId)) return null;
    clearTimeout(blurCommit);
    const finished = finishCellEdit();
    return (async () => {
        if (await finished) return state.dbId !== dbId || (leaveCellEdit() ?? true);
        if (session?.refusal && state.editingCellInfo === session) {
            // Not from under a filter being typed, which waits for this text.
            if (!/^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName ?? '')) state.activeCellInput?.focus();
            reportRefusal(`Save failed: ${asSentence(session.refusal)} Correct the value, or press Escape to keep the stored one.`);
        }
        return false;
    })();
}

/**
 * leaveCellEdit for another database, which does not wait for this one's calls:
 * a busy one holds the user for a moment only. The value stays on its way to
 * its own database, and a refusal that comes later is told with the text.
 */
export function leaveDatabaseEdit() {
    const leaving = leaveCellEdit();
    if (!leaving) return null;
    return Promise.race([leaving, new Promise(resolve => { setTimeout(resolve, LEAVE_DATABASE_WAIT_MS, true); })]);
}

/** Opens another cell once `leaving` lets the page go, if that cell's row is still where it was. */
async function openAfterLeaving(leaving, rowIdx, rowId, open) {
    const { dbId, selectedTable } = state;
    if (!await leaving || state.dbId !== dbId || state.selectedTable !== selectedTable) return;
    const row = state.gridData[rowIdx];
    if (!row || String(getRowId(row, rowIdx)) !== String(rowId)) {
        updateStatus('The rows changed. Select the cell again.');
        return;
    }
    return open();
}

/**
 * The page is loaded again under an open inline editor. One with a text typed
 * in it stays (holdCellEditor). `gone` says why it cannot; its text is then
 * told, once `reload`, whose status would take its place, has ended.
 */
export function releaseCellEdit(gone = null, reload = null) {
    const session = state.editingCellInfo;
    const draft = hasInlineDraft() ? state.activeCellInput.value : null;
    if (draft !== null && gone === null) return;
    if (session) session.ended = true;
    state.editingCellInfo = null;
    state.activeCellInput = null;
    noteCellDraft();
    // One on its way tells its own end.
    if (draft !== null && draft !== session.sent) tellNotChanged(session, gone, draft, reload);
}

/**
 * Before the grid is drawn again, every cell of it new: null, or what takes the
 * open inline editor to the new cell of its record, text, focus and all. Where
 * the page has that no more, the editor ends and its text is told.
 */
export function holdCellEditor() {
    const { editingCellInfo: session, activeCellInput: input } = state;
    if (!session || !input) return null;
    const focused = document.activeElement === input;
    const { selectionStart, selectionEnd } = input;
    // Off the page it loses the focus, which is not the user leaving it.
    input.removeEventListener('blur', onCellInputBlur);
    return () => {
        const cell = resolveDisplayedCell(session.table, session.rowId, session.columnName);
        if (cell) ensureGridCellMaterialized(cell.rowIdx, cell.colIdx);
        const cellEl = cell && document.getElementById(`cell-${cell.rowIdx}-${cell.colIdx}`);
        if (!cellEl) {
            releaseCellEdit('its row is not on the page now');
            return;
        }
        Object.assign(session, cell);
        mountCellInput(cellEl, input);
        input.addEventListener('blur', onCellInputBlur);
        if (!focused) return;
        input.focus({ preventScroll: true });
        input.setSelectionRange?.(selectionStart, selectionEnd);
    };
}

function mountCellInput(cellEl, input) {
    cellEl.innerHTML = '';
    cellEl.classList.add('editing');
    cellEl.appendChild(input);
}

/** As releaseCellEdit with a reason, for a cell preview the caller closes. */
export function releaseCellPreview(gone, reload = null) {
    const session = state.cellPreviewInfo;
    if (!hasPreviewDraft() || largeEditor.text() === session.sent) return;
    session.ended = true;
    tellNotChanged(session, gone, largeEditor.text() ?? '', reload);
}

function tellNotChanged({ table, columnName }, why, text, reload) {
    void tellText(`${table}.${columnName} was not changed: ${why}. ${typedText(text)}`, reload);
}

/** As much of a typed text as a message repeats. */
export const toldPart = (text) => (text.length > TOLD_TEXT_CODE_UNITS ? `${text.slice(0, TOLD_TEXT_CODE_UNITS)}…` : text);

const typedText = (text) => `Typed text: "${toldPart(text)}"`;

/** A reason with a sentence behind it. */
const asSentence = (reason) => (reason.endsWith('.') ? reason : `${reason}.`);

/** A load under way, and what waits for it, end with a status of their own, which would take the place of one set now. */
async function loadEnded() {
    do {
        try { await state.contentRefreshPromise; } catch { /* the refresh reports itself */ }
        await new Promise(resolve => { setTimeout(resolve); });
    } while (state.contentRefreshPromise);
}

async function updateStatusAfterLoad(message) {
    await loadEnded();
    updateStatus(message);
}

const isTextTold = () => toldText !== '' && !!document.getElementById('statusText')?.textContent.startsWith(toldText);

/** Tells a typed text that no editor shows any more, beside one the status line tells already. */
async function tellText(message, reload = null) {
    await reload;
    await loadEnded();
    toldText = isTextTold() && !toldText.includes(message) ? `${toldText} ${message}` : message;
    updateStatus(toldText);
}

/** The answer to an edit sent before such a text was told does not take its place. */
function reportStored(message) {
    if (!isTextTold()) updateStatus(message);
}

function reportRefusal(message) {
    updateStatus(isTextTold() ? `${toldText} ${message}` : message);
}

/** Sends an editor's value, held to the row its editor was opened on (shown-rows.js). */
function sendCellEdit({ rowId, columnName, originalValue, shown }, targetTable, value) {
    return changeShownRows(shown, (page) => backendApi.updateCell(
        targetTable,
        validateRowId(rowId),
        columnName,
        value,
        originalValue,
        { page }
    ), 'writes the value all the same');
}

/**
 * The user's answer Reload: the table is loaded again under the open editor,
 * which keeps its text (holdCellEditor), over the cell as the page shows it
 * now. An editor whose row is not on the page any more has ended, its text told.
 */
async function reloadUnderEditor(editor, session) {
    if (!await reloadChangedTable(session.table) || editor.session() !== session) return;
    const cell = resolveDisplayedCell(session.table, session.rowId, session.columnName);
    const row = cell && state.gridData[cell.rowIdx];
    // Over bytes a text editor stays as it is, and its text is asked about again.
    if (!row || getCellValue(row, cell.colIdx) instanceof Uint8Array) return;
    Object.assign(session, cell, {
        refusal: undefined,
        originalValue: getCellValue(row, cell.colIdx),
        originalText: String(getCellValueForDisplay(row, cell.rowIdx, cell.colIdx) ?? ''),
        shown: shownRowAt(cell.rowIdx)
    });
    noteCellDraft();
    updateStatus('Table loaded again. Your text is not stored yet.');
}

async function saveCellEditOnce() {
    const database = operationDatabase();
    const editSession = state.editingCellInfo;
    // Target and typing rules come from the snapshot taken at edit start, not
    // from live selection state: a deferred blur commit may run after the user
    // switched tables, when state.selectedTable/tableColumns already describe
    // an unrelated table.
    const {
        rowId, columnName, column, identityKind,
        originalValue, table: targetTable
    } = editSession;
    const input = state.activeCellInput;
    const sent = input.value;

    if (sent === originalTextOf(editSession)) {
        cancelCellEdit();
        state.selectedCells = [];
        state.lastSelectedCell = null;
        updateSelectionStates();
        return true;
    }

    const newValue = keepLineBreaks(sent, originalValue);
    let valueToSave;
    if (newValue === '') {
        // Empty TEXT and SQL NULL have different query, constraint, trigger,
        // and application semantics. NULL is available only through an
        // explicit action; clearing an editor must preserve the empty string.
        valueToSave = '';
    } else if (!isNaN(Number(newValue)) && newValue.trim() !== '') {
        valueToSave = parseGridInputValue(
            newValue,
            column,
            identityKind === 'primaryKey'
        );
    } else {
        valueToSave = newValue;
    }

    try {
        state.isSavingCell = true;
        Object.assign(editSession, { sent, refusal: undefined });
        updateStatus('Updating cell...');

        const updatedRowId = await sendCellEdit(editSession, targetTable, valueToSave);
        // The edited value may enter/leave an active filter's match set, so
        // the table's cached filtered counts are no longer trustworthy.
        noteCellValuesChanged(targetTable, database.isCurrent() && editKeepsRowOrder(targetTable, columnName, rowId, updatedRowId));
        // The value is in the database it was typed in. Another one is on screen
        // now, and its rows are not this edit's, whatever table they are of.
        if (!database.isCurrent()) {
            await updateStatusAfterLoad(`${targetTable}.${columnName} updated in ${database.name} - save it there`);
            return true;
        }

        // A broadcast refresh can reorder gridData before this RPC resolves.
        // Resolve by stable identity only if the original table is still
        // displayed. Equal rowids/column names in another table are unrelated.
        const currentCell = resolveDisplayedCell(targetTable, rowId, columnName)
            ?? (updatedRowId !== undefined
                ? resolveDisplayedCell(targetTable, updatedRowId, columnName)
                : null);
        remapDisplayedRowIdentity(targetTable, rowId, updatedRowId, currentCell);
        renameDisplayedRow(targetTable, rowId, updatedRowId);
        editSession.updatedRowId = updatedRowId;
        const storedValue = storedEditValue(valueToSave, column);
        if (currentCell) {
            state.gridData[currentCell.rowIdx][currentCell.colIdx + getRowDataOffset()] = storedValue;
            clearExactIntegerText(currentCell.rowIdx, currentCell.colIdx);
            clearOversizedCellMetadata(currentCell.rowIdx, currentCell.colIdx);
        }

        if (state.editingCellInfo === editSession && input.value !== sent) {
            // Typed on meanwhile: the editor stays, over the value now stored.
            Object.assign(editSession, {
                rowId: updatedRowId ?? rowId, originalValue: storedValue, originalText: sent,
                ...(currentCell ? { shown: shownRowAt(currentCell.rowIdx) } : {})
            });
        } else {
            if (state.editingCellInfo === editSession) cleanupCellEdit();
            focusEditorCell(input);
        }

        // Update UI immediately (preserves scroll)
        // refreshContent RPC will handle final consistency check
        if (currentCell) updateCellDom(currentCell.rowIdx, currentCell.colIdx, valueToSave);
        if (state.selectedTable !== targetTable) {
            // The write landed on the snapshot table while another table is
            // displayed, so the current view shows no trace of it — name the
            // target. The displayed grid is untouched by this write; do not
            // reload it (in VS Code the refreshContent echo refreshes any
            // panel that does show the snapshot table).
            reportStored(`${targetTable}.${columnName} updated - ${saveHint()}`);
            return true;
        }

        if (state.matchNav.scope !== null) resetMatchNav();
        state.selectedCells = [];
        state.lastSelectedCell = null;
        updateSelectionStates();

        // The edit is pending: only a Save writes the file.
        reportStored(`Cell updated - ${saveHint()}`);
        return true;

    } catch (err) {
        console.error('Save failed:', err);
        // The question took the focus: the user did not leave the cell (onCellInputBlur).
        if (err?.code === ROWS_CHANGED_CODE && state.editingCellInfo === editSession) clearTimeout(blurCommit);
        if (err?.answer === 'reload') {
            editSession.sent = undefined;
            await reloadUnderEditor(inlineEditor, editSession);
            return false;
        }
        let errorMessage = getErrorMessage(err);
        // ... error message formatting ...
        // Retaining the failed session only helps while its editor textarea is
        // still there to correct the value. A table switch re-renders the grid
        // and wipes the textarea; keeping the session then would leak frozen
        // edit state with no way to resolve it (editorHoldsWindow defends the
        // virtualized window against exactly that). The isConnected !== false
        // form mirrors editorHoldsWindow: non-DOM test doubles without the
        // property count as live.
        const editorAlive = state.editingCellInfo === editSession
            && state.activeCellInput
            && state.activeCellInput.isConnected !== false;
        if (editorAlive) {
            // On error, the cell remains in edit mode to allow user corrections
            editSession.refusal = errorMessage;
            reportRefusal(`Save failed: ${errorMessage}`);
        } else {
            if (state.editingCellInfo === editSession) cleanupCellEdit();
            await tellText(`Save failed for ${database.isCurrent() ? '' : `${database.name}, `}${targetTable}.${columnName}: ${asSentence(errorMessage)} ${typedText(newValue)}`);
        }
        return false;
    } finally {
        editSession.sent = undefined;
    }
}

async function saveCellEditAndMove(direction) {
    if (!state.editingCellInfo) return;
    const editSession = state.editingCellInfo;
    // Snapshot table, for the same reason as saveCellEdit: if the selection
    // already drifted, the post-save advance below must compare against the
    // table the edit belongs to, not whatever is now selected.
    const targetTable = editSession.table;
    const targetDbId = state.dbId;
    const targetConnectionGeneration = state.connectionGeneration;
    const { rowIdx, colIdx, originalValue, originalText } = editSession;
    const submittedValue = state.activeCellInput?.value;

    // Pin traversal to the pre-commit rendered ordering. A sort/filter-changing
    // update may reorder gridData while the old DOM remains mounted, so indices
    // captured after the RPC would identify a different row.
    const orderedRowIndices = getOrderedRowIndices();
    const orderedColumnIndices = getOrderedColumnIndices();
    const rowCount = orderedRowIndices.length;
    const columnCount = orderedColumnIndices.length;
    const cellCount = rowCount * columnCount;
    const renderedRowIdx = orderedRowIndices.indexOf(rowIdx);
    const renderedColIdx = orderedColumnIndices.indexOf(colIdx);
    let targetRowId;
    let targetColumnName;
    if (cellCount > 0 && renderedRowIdx >= 0 && renderedColIdx >= 0) {
        const currentIndex = renderedRowIdx * columnCount + renderedColIdx;
        const nextIndex = (currentIndex + direction + cellCount) % cellCount;
        const targetRowIdx = orderedRowIndices[Math.floor(nextIndex / columnCount)];
        const targetColIdx = orderedColumnIndices[nextIndex % columnCount];
        const targetRow = state.gridData[targetRowIdx];
        const targetColumn = state.tableColumns[targetColIdx];
        if (targetRow && targetColumn) {
            targetRowId = getRowId(targetRow, targetRowIdx);
            targetColumnName = targetColumn.name;
        }
    }

    const contentGenerationBeforeSave = state.contentGeneration;
    if (!await saveCellEdit()) return;
    const refreshBaseline = ownEditGenerationBaseline(contentGenerationBeforeSave);
    if (state.selectedTable !== targetTable || state.dbId !== targetDbId) return;
    if (targetRowId === editSession.rowId && editSession.updatedRowId !== undefined) {
        targetRowId = editSession.updatedRowId;
    }
    if (targetRowId === undefined || targetColumnName === undefined) return;

    const submittedOriginalText = originalText
        ?? (originalValue === null ? '' : String(originalValue));
    if (submittedValue !== submittedOriginalText) {
        // The host echo reloads schema before rows. Its slower schema request
        // can supersede our row load during the first-paint yield, dropping Tab
        // navigation. Finish that echo before rendering the next edit target.
        for (;;) {
            while (state.contentRefreshPromise) {
                try {
                    await state.contentRefreshPromise;
                } catch {
                    // refreshContent already displays the failure. Leave its
                    // error visible instead of opening an editor on stale rows.
                    return;
                }
            }
            if (state.selectedTable !== targetTable
                || state.dbId !== targetDbId
                || state.connectionGeneration !== targetConnectionGeneration
                || state.editingCellInfo) return;
            // That echo reloaded rows after the write; only the web demo, or
            // an echo that did not finish its reload, needs a load here.
            const loaded = state.contentGeneration !== refreshBaseline
                && state.refreshedContentGeneration === state.contentGeneration
                ? true
                : await loadTableData(false);
            if (state.contentRefreshPromise) continue;
            if (loaded !== true) return;
            break;
        }
    }

    const nextRowIdx = state.gridData.findIndex((row, index) => (
        getRowId(row, index) === targetRowId
    ));
    const nextColIdx = state.tableColumns.findIndex(column => column.name === targetColumnName);
    if (nextRowIdx < 0 || nextColIdx < 0) return;
    startCellEdit(nextRowIdx, nextColIdx, targetRowId);
}

export function cancelCellEdit() {
    if (!state.editingCellInfo) return;
    const { rowIdx, colIdx, originalValue, table, columnName, refusal } = state.editingCellInfo;
    const input = state.activeCellInput;
    state.editingCellInfo.ended = true;
    cleanupCellEdit();
    focusEditorCell(input);
    // The page can have been read again under the editor.
    const row = state.gridData[rowIdx];
    updateCellDom(rowIdx, colIdx, row ? getCellValue(row, colIdx) : originalValue);
    clearSelection();
    // The reason was about a text that is gone now.
    if (refusal) updateStatus(isTextTold() ? toldText : `${table}.${columnName} keeps its stored value`);
}

/**
 * Removing the editor while it holds keyboard focus drops focus to <body>,
 * where grid keys no longer reach the grid: hand it to the editor's cell
 * first. An editor that lost focus already (a click elsewhere) leaves focus
 * where the user put it.
 */
function focusEditorCell(input) {
    if (input && document.activeElement === input) {
        input.closest?.('.data-cell')?.focus?.({ preventScroll: true });
    }
}

function cleanupCellEdit() {
    if (state.activeCellInput) {
        state.activeCellInput.removeEventListener('keydown', onCellInputKeydown);
        state.activeCellInput.removeEventListener('blur', onCellInputBlur);
        state.activeCellInput = null;
    }
    state.editingCellInfo = null;
    noteCellDraft();
    // The virtualized window stays frozen while an inline edit is active so
    // the <textarea> can't be rebuilt away; catch up now in case the user
    // scrolled during the edit.
    scheduleVirtualGridUpdate();
}

// ================================================================
// CELL PREVIEW MODAL
// ================================================================

/**
 * The preview stays open after a refused or failed action, over the status
 * bar; the reason goes in the preview too (modals.js showModalError).
 */
function reportInPreview(message) {
    updateStatus(message);
    showModalError('cellPreviewModal', message);
}


export async function downloadCellPreview() {
    const session = state.cellPreviewInfo;
    if (!session || session.downloading) return;
    showModalError('cellPreviewModal', '');
    if ((session.connectionGeneration !== undefined && session.connectionGeneration !== state.connectionGeneration)
        || (session.contentGeneration !== undefined && session.contentGeneration !== state.contentGeneration)) {
        reportInPreview('The database content changed. Reopen this cell before downloading.');
        return;
    }
    session.downloading = true;
    const button = document.getElementById('cellPreviewDownloadBtn');
    if (button) button.disabled = true;
    const storedCell = session.canReadStoredCell === true;
    try {
        const result = storedCell
            ? await backendApi.openCellEditor(
                { table: session.table, name: '' }, validateRowId(session.rowId), session.columnName, {},
                { download: true, type: { type: 'text', ext: 'txt', mime: 'text/plain' } }
            )
            : await backendApi.saveFile('cell.txt', new TextEncoder().encode(session.originalText ?? ''));
        if (state.cellPreviewInfo !== session) return;
        if (result?.success === false && !result.cancelled) {
            reportInPreview(result.message || 'Download failed');
        } else {
            updateStatus(result?.success === false
                ? 'Save cancelled. Your draft is unchanged.'
                : `${storedCell ? 'Stored cell' : 'Displayed text'} downloaded. Your draft is unchanged.`);
        }
    } catch (error) {
        if (state.cellPreviewInfo === session) reportInPreview(`Download failed: ${getErrorMessage(error)}`);
    } finally {
        session.downloading = false;
        if (state.cellPreviewInfo === session && button) button.disabled = false;
    }
}

export async function openCellInVsCode() {
    if (!state.cellPreviewInfo) return;

    const previewSession = state.cellPreviewInfo;
    const {
        rowId, columnName, originalValue, originalText,
        table, column: sessionColumn, colIdx
    } = previewSession;
    const targetTable = table ?? state.selectedTable;
    const column = sessionColumn ?? state.tableColumns[colIdx];
    if (!targetTable) return;
    showModalError('cellPreviewModal', '');
    if (previewSession.readOnlyReason) {
        reportInPreview(previewSession.readOnlyReason);
        return;
    }

    // We get the webview id from dataset if available or assume 'default'
    const webviewId = document.getElementById('vscode-env')?.dataset.webviewId || 'default';

    try {
        updateStatus('Opening in VS Code...');
        const result = await backendApi.openCellEditor(
            { table: targetTable, name: '' }, // dbParams
            validateRowId(rowId),
            columnName,
            {}, // colTypes
            {
                value: originalText ?? originalValue,
                type: { type: column?.type }, // Pass column type
                webviewId,
                rowCount: state.gridData.length
            }
        );
        // The user may have closed A and opened B while the host picker/editor
        // was pending. A's completion owns neither B's draft nor its status.
        if (state.cellPreviewInfo !== previewSession) return;
        if (result?.success === false) {
            reportInPreview(result.message || 'External cell editing is unavailable');
            return;
        }
        // Discard the modal draft only after the host confirms that an editor opened.
        closeCellPreview();
        updateStatus(result?.mode === 'temporary-read-only'
            ? 'Opened in VS Code as a verified read-only temporary file'
            : 'Opened in VS Code');
    } catch (err) {
        console.error('Failed to open in VS Code:', err);
        if (state.cellPreviewInfo === previewSession) reportInPreview(`Error: ${getErrorMessage(err)}`);
    }
}

export function openCellPreview(rowIdx, colIdx, rowId) {
    noteEditIntent();
    const oversizedMetadata = getOversizedCellMetadata(rowIdx, colIdx);
    if (oversizedMetadata) {
        const column = state.tableColumns[colIdx];
        const row = state.gridData[rowIdx];
        if (!column || !row || !blobInspector) {
            updateStatus(
                `Bounded preview only — ${oversizedMetadata.byteLength.toLocaleString()} bytes ` +
                `(${oversizedMetadata.storageClass.toUpperCase()})`
            );
            return;
        }
        return blobInspector.inspectOversized(
            getCellValue(row, colIdx),
            oversizedMetadata,
            rowId,
            column.name,
            rowIdx,
            colIdx
        );
    }

    if (state.editingCellInfo) {
        const leaving = leaveCellEdit();
        if (leaving) return openAfterLeaving(leaving, rowIdx, rowId, () => openCellPreview(rowIdx, colIdx, rowId));
        cancelCellEdit();
    }

    const column = state.tableColumns[colIdx];
    if (!column) return;

    const row = state.gridData[rowIdx];
    if (!row) return;

    const value = getCellValue(row, colIdx);
    const readOnlyRowReason = getCellMutationBlockReason(rowIdx, colIdx, {
        allowOversizedReplacement: true
    });

    // Delegate BLOB inspection
    if (value instanceof Uint8Array) {
        if (blobInspector) {
            blobInspector.inspect(value, rowId, column.name, rowIdx, colIdx);
        }
        return;
    }

    if (typeof value === 'string' && value.length > MAX_EMBEDDED_TEXT_CODE_UNITS) {
        if (!blobInspector) {
            updateStatus('Large TEXT preview is unavailable. Reopen the database editor.');
            return;
        }
        if (state.selectedTableType === 'table' && !getReadOnlyRowReason(rowIdx)) {
            return blobInspector.inspectStoredText(rowId, column.name, rowIdx, colIdx);
        }
        // Views and rows without a stable identity cannot supply stored bytes.
        // Their complete displayed value remains copyable in bounded text blocks.
        return blobInspector.inspect(value, rowId, column.name, rowIdx, colIdx);
    }

    const originalText = String(getCellValueForDisplay(row, rowIdx, colIdx) ?? '');
    state.cellPreviewInfo = {
        rowIdx,
        colIdx,
        rowId,
        columnName: column.name,
        table: state.selectedTable,
        tableType: state.selectedTableType,
        column: { ...column },
        identityKind: state.selectedTableIdentity?.kind ?? null,
        documentReadOnly: state.isReadOnly,
        originalValue: value,
        originalText,
        shown: shownRowAt(rowIdx),
        connectionGeneration: state.connectionGeneration,
        contentGeneration: state.contentGeneration,
        readOnlyReason: readOnlyRowReason,
        // Generated columns cannot be edited, but a stable row identity can
        // still read their stored bytes. Snapshot that capability separately.
        canReadStoredCell: state.selectedTableType === 'table' && !getReadOnlyRowReason(rowIdx),
        valueMode: 'value',
        dirty: false
    };
    const previewSession = state.cellPreviewInfo;
    const { dbId } = state;
    registerModalCloseHandler('cellPreviewModal', () => {
        // Closed by the user, that is: a switch puts the other database in front first.
        if (state.dbId === dbId) previewSession.ended = true;
        noteCellDraft();
    });

    const modal = document.getElementById('cellPreviewModal');
    const columnNameEl = document.getElementById('cellPreviewColumnName');
    const typeBadgeEl = document.getElementById('cellPreviewTypeBadge');
    const textarea = document.getElementById('cellPreviewTextarea');
    resetTextareaTabFocusEscape(textarea);
    const readonlyBadgeEl = document.getElementById('cellPreviewReadonlyBadge');
    const saveBtnEl = document.getElementById('cellPreviewSaveBtn');
    const downloadBtnEl = document.getElementById('cellPreviewDownloadBtn');
    if (downloadBtnEl) {
        const storedCell = previewSession.canReadStoredCell;
        downloadBtnEl.disabled = false;
        downloadBtnEl.textContent = storedCell ? 'Download stored cell' : 'Download displayed text';
        downloadBtnEl.title = storedCell
            ? 'Download the byte-exact stored cell; unsaved modal text is excluded'
            : 'Download the original displayed value as UTF-8; unsaved modal text is excluded';
    }
    const openInVsCodeBtnEl = document.getElementById('openInVsCodeBtn');
    const emptyBtnEl = document.getElementById('cellPreviewEmptyBtn');
    const nullBtnEl = document.getElementById('cellPreviewNullBtn');
    const wrapBtnEl = document.getElementById('wrapTextBtn');

    columnNameEl.textContent = column.name;
    typeBadgeEl.textContent = column.type || 'TEXT';

    let displayValue = '';
    if (value === null || value === undefined) {
        displayValue = '';
    } else if (value instanceof Uint8Array) {
        displayValue = '[BLOB: ' + Array.from(value).map(b => b.toString(16).padStart(2, '0')).join(' ') + ']';
    } else {
        displayValue = originalText;
    }

    textarea.value = displayValue;

    const isReadonly = previewSession.documentReadOnly
        || previewSession.tableType !== 'table'
        || !!readOnlyRowReason;
    textarea.readOnly = isReadonly;
    if (isReadonly) {
        textarea.classList.add('readonly');
        readonlyBadgeEl.style.display = 'inline';
        readonlyBadgeEl.textContent = readOnlyRowReason
            ? column.isGenerated
                ? 'Read-only (Generated column)'
                : 'Read-only (Row)'
            : previewSession.documentReadOnly
                ? 'Read-only (Database)'
                : 'Read-only (View)';
        readonlyBadgeEl.title = readOnlyRowReason || '';
        saveBtnEl.style.display = 'none';
    } else {
        textarea.classList.remove('readonly');
        readonlyBadgeEl.style.display = 'none';
        readonlyBadgeEl.title = '';
        saveBtnEl.style.display = 'inline-block';
    }
    if (openInVsCodeBtnEl) {
        const externalEditorAvailable = !!document.getElementById('vscode-env');
        openInVsCodeBtnEl.style.display = readOnlyRowReason || !externalEditorAvailable ? 'none' : '';
    }
    if (emptyBtnEl) {
        emptyBtnEl.classList.remove('active');
        emptyBtnEl.disabled = isReadonly;
    }
    if (nullBtnEl) {
        nullBtnEl.classList.remove('active');
        nullBtnEl.disabled = isReadonly || column.notnull === 1;
        nullBtnEl.title = column.notnull === 1
            ? 'This column does not allow SQL NULL'
            : 'Store SQL NULL explicitly';
    }

    updateCellPreviewCharCount();

    textarea.style.whiteSpace = state.cellPreviewWrapEnabled ? 'pre-wrap' : 'pre';
    textarea.style.overflowX = state.cellPreviewWrapEnabled ? 'hidden' : 'auto';
    wrapBtnEl.classList.toggle('active', state.cellPreviewWrapEnabled);

    openModal('cellPreviewModal');
    textarea.focus();

    // Attach listener for char count
    textarea.oninput = () => {
        if (state.cellPreviewInfo === previewSession) {
            previewSession.valueMode = 'value';
            previewSession.dirty = true;
        }
        emptyBtnEl?.classList.remove('active');
        nullBtnEl?.classList.remove('active');
        updateCellPreviewCharCount();
    };
}

export function setCellPreviewEmpty() {
    const previewSession = state.cellPreviewInfo;
    if (
        !previewSession
        || previewSession.documentReadOnly
        || previewSession.tableType !== 'table'
        || previewSession.readOnlyReason
    ) return;
    const textarea = document.getElementById('cellPreviewTextarea');
    if (!textarea) return;
    previewSession.valueMode = 'value';
    previewSession.dirty = true;
    textarea.value = '';
    document.getElementById('cellPreviewEmptyBtn')?.classList.add('active');
    document.getElementById('cellPreviewNullBtn')?.classList.remove('active');
    updateCellPreviewCharCount();
    textarea.focus();
}

export function setCellPreviewNull() {
    const previewSession = state.cellPreviewInfo;
    if (
        !previewSession
        || previewSession.documentReadOnly
        || previewSession.tableType !== 'table'
        || previewSession.readOnlyReason
        || previewSession.column?.notnull === 1
    ) return;
    const textarea = document.getElementById('cellPreviewTextarea');
    if (!textarea) return;
    previewSession.valueMode = 'null';
    previewSession.dirty = true;
    textarea.value = '';
    document.getElementById('cellPreviewNullBtn')?.classList.add('active');
    document.getElementById('cellPreviewEmptyBtn')?.classList.remove('active');
    updateCellPreviewCharCount();
    textarea.focus();
}

export function onCellPreviewKeydown(event) {
    if (handleTextareaTab(event)) return;
    if (event.key === 'Escape') {
        event.preventDefault();
        closeCellPreview();
    } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        saveCellPreview();
    }
}

function updateCellPreviewCharCount() {
    const textarea = document.getElementById('cellPreviewTextarea');
    noteCellDraft(); // every change of the text ends here
    const charCountEl = document.getElementById('cellPreviewCharCount');
    const len = textarea.value.length;
    charCountEl.textContent = `${len.toLocaleString()} character${len !== 1 ? 's' : ''}`;
}

export function closeCellPreview() {
    closeModal('cellPreviewModal');
}

export async function saveCellPreview() {
    if (!state.cellPreviewInfo) return true;
    return storeEditor(largeEditor);
}

/** False when the value was refused, with the reason in the preview. */
async function saveCellPreviewOnce() {
    const database = operationDatabase();
    const previewSession = state.cellPreviewInfo;
    const sent = largeEditor.text();
    showModalError('cellPreviewModal', '');
    if (previewSession.documentReadOnly ?? state.isReadOnly) {
        reportInPreview('Document is read-only');
        return false;
    }
    if (previewSession.readOnlyReason) {
        reportInPreview(previewSession.readOnlyReason);
        return false;
    }
    if ((previewSession.tableType ?? state.selectedTableType) !== 'table') {
        reportInPreview('Views are read-only');
        return false;
    }

    const targetTable = previewSession.table ?? state.selectedTable;
    const { rowIdx, colIdx, rowId, columnName, originalValue, originalText } = previewSession;
    const textarea = document.getElementById('cellPreviewTextarea');
    const newValue = keepLineBreaks(textarea.value, originalValue);

    const origStr = originalText ?? (originalValue === null ? '' : String(originalValue));
    const valueMode = previewSession.valueMode ?? 'value';
    const explicitlyUnchanged = previewSession.dirty === false;
    const textUnchanged = (previewSession.dirty === undefined || originalValue !== null)
        && valueMode === 'value'
        && newValue === origStr;
    const nullUnchanged = valueMode === 'null' && originalValue === null;
    if (explicitlyUnchanged || textUnchanged || nullUnchanged) {
        closeCellPreview();
        state.selectedCells = [];
        state.lastSelectedCell = null;
        updateSelectionStates();
        return true;
    }

    const column = previewSession.column ?? state.tableColumns[colIdx];

    let valueToSave;
    if (valueMode === 'null') {
        if (column?.notnull === 1) {
            reportInPreview(`Column ${columnName} does not allow SQL NULL`);
            return false;
        }
        valueToSave = null;
    } else if (newValue === '') {
        valueToSave = '';
    } else if (!isNaN(Number(newValue)) && newValue.trim() !== '') {
        valueToSave = parseGridInputValue(
            newValue,
            column,
            previewSession.identityKind === 'primaryKey'
        );
    } else {
        valueToSave = newValue;
    }

    try {
        previewSession.sent = sent;
        updateStatus('Updating cell...');
        const updatedRowId = await sendCellEdit(previewSession, targetTable, valueToSave);
        // The edited value may enter/leave an active filter's match set, so
        // the table's cached filtered counts are no longer trustworthy.
        noteCellValuesChanged(targetTable, database.isCurrent() && editKeepsRowOrder(targetTable, columnName, rowId, updatedRowId));
        // The value is in the database it was typed in. Another one is on screen
        // now, and its rows are not this edit's, whatever table they are of.
        if (!database.isCurrent()) {
            await updateStatusAfterLoad(`${targetTable}.${columnName} updated in ${database.name} - save it there`);
            return true;
        }

        // A broadcast refresh can reorder both rows and columns while the RPC is
        // pending. Resolve the preview target from its stable database identity
        // before touching either the grid value or its exact-INTEGER sidecar.
        const currentCell = resolveDisplayedCell(targetTable, rowId, columnName)
            ?? (updatedRowId !== undefined
                ? resolveDisplayedCell(targetTable, updatedRowId, columnName)
                : null);
        remapDisplayedRowIdentity(targetTable, rowId, updatedRowId, currentCell);
        renameDisplayedRow(targetTable, rowId, updatedRowId);
        const storedValue = storedEditValue(valueToSave, column);
        if (currentCell) {
            state.gridData[currentCell.rowIdx][currentCell.colIdx + getRowDataOffset()] = storedValue;
            clearExactIntegerText(currentCell.rowIdx, currentCell.colIdx);
            clearOversizedCellMetadata(currentCell.rowIdx, currentCell.colIdx);
        }

        if (state.cellPreviewInfo === previewSession) {
            if (largeEditor.text() === sent) closeCellPreview();
            // Typed on meanwhile: it stays, over the value now stored.
            else Object.assign(previewSession, {
                rowId: updatedRowId ?? rowId, originalValue: storedValue, originalText: newValue,
                ...(currentCell ? { shown: shownRowAt(currentCell.rowIdx) } : {})
            });
        }
        if (currentCell) updateCellDom(currentCell.rowIdx, currentCell.colIdx, valueToSave);
        if (state.selectedTable !== targetTable) return true;
        if (state.matchNav.scope !== null) resetMatchNav();

        state.selectedCells = [];
        state.lastSelectedCell = null;
        updateSelectionStates();

        reportStored(`Cell updated - ${saveHint()}`);
        return true;
    } catch (err) {
        console.error('Save failed:', err);
        if (err?.answer === 'reload') {
            previewSession.sent = undefined;
            await reloadUnderEditor(largeEditor, previewSession);
            return false;
        }
        const errorMessage = getErrorMessage(err);
        if (state.cellPreviewInfo === previewSession) {
            reportRefusal(`Save failed: ${errorMessage}`);
            showModalError('cellPreviewModal', `Save failed: ${errorMessage}`);
        } else {
            await tellText(`Save failed for ${database.isCurrent() ? '' : `${database.name}, `}${targetTable}.${columnName}: ${asSentence(errorMessage)}${valueMode === 'null' ? '' : ` ${typedText(newValue)}`}`);
        }
        return false;
    } finally {
        previewSession.sent = undefined;
    }
}

export function formatCellPreviewJson() {
    const textarea = document.getElementById('cellPreviewTextarea');
    showModalError('cellPreviewModal', '');
    try {
        const formatted = layoutJson(textarea.value, 2);
        if (formatted !== textarea.value && state.cellPreviewInfo) {
            state.cellPreviewInfo.valueMode = 'value';
            state.cellPreviewInfo.dirty = true;
        }
        textarea.value = formatted;
        updateCellPreviewCharCount();
    } catch (e) {
        reportInPreview(e instanceof SyntaxError ? 'Content is not valid JSON' : getErrorMessage(e));
    }
}

export function compactCellPreviewJson() {
    const textarea = document.getElementById('cellPreviewTextarea');
    showModalError('cellPreviewModal', '');
    try {
        const compacted = layoutJson(textarea.value, 0);
        if (compacted !== textarea.value && state.cellPreviewInfo) {
            state.cellPreviewInfo.valueMode = 'value';
            state.cellPreviewInfo.dirty = true;
        }
        textarea.value = compacted;
        updateCellPreviewCharCount();
    } catch (e) {
        reportInPreview(e instanceof SyntaxError ? 'Content is not valid JSON' : getErrorMessage(e));
    }
}

export function toggleCellPreviewWrap() {
    state.cellPreviewWrapEnabled = !state.cellPreviewWrapEnabled;
    const textarea = document.getElementById('cellPreviewTextarea');
    const wrapBtnEl = document.getElementById('wrapTextBtn');

    textarea.style.whiteSpace = state.cellPreviewWrapEnabled ? 'pre-wrap' : 'pre';
    textarea.style.overflowX = state.cellPreviewWrapEnabled ? 'hidden' : 'auto';
    wrapBtnEl.classList.toggle('active', state.cellPreviewWrapEnabled);
}

/**
 * An edit of the key moved the record to another rowid. Clicks read the
 * record from its row's data-rowid, so the row showing it takes the new one;
 * without a reload (the web demo) the old id would stay on screen.
 */
export function renameDisplayedRow(targetTable, oldRowId, newRowId) {
    if (newRowId === undefined || newRowId === oldRowId || state.selectedTable !== targetTable) return;
    for (const tr of document.querySelectorAll('#gridContainer tr.data-row')) {
        if (tr.dataset.rowid === String(oldRowId)) tr.dataset.rowid = newRowId;
    }
}

export function updateCellDom(rowIdx, colIdx, value) {
    const cellEl = document.getElementById(`cell-${rowIdx}-${colIdx}`);
    if (!cellEl) return;
    // An editor open on the cell keeps its text: the cell is drawn when it ends.
    const editing = state.editingCellInfo;
    if (editing?.rowIdx === rowIdx && editing?.colIdx === colIdx) return;

    cellEl.classList.remove('editing');

    if (value === null || value === undefined) {
        cellEl.classList.add('null-value');
    } else {
        cellEl.classList.remove('null-value');
    }

    const col = state.tableColumns[colIdx];
    const row = state.gridData[rowIdx];
    const visibleValue = row ? getCellValueForDisplay(row, rowIdx, colIdx) : value;
    const displayValue = formatCellValueAsText(visibleValue, col?.type, state.dateFormat, col?.name);
    const hasContent = value !== null && value !== undefined && !(value instanceof Uint8Array);

    // Use DOM creation with textContent for XSS prevention (defense-in-depth)
    cellEl.textContent = '';
    const textSpan = document.createElement('span');
    textSpan.className = 'cell-text';
    textSpan.textContent = displayValue;
    cellEl.appendChild(textSpan);

    if (hasContent) {
        const expandIcon = document.createElement('span');
        expandIcon.className = 'expand-icon codicon codicon-link-external';
        expandIcon.title = 'View full content';
        cellEl.appendChild(expandIcon);
    }

    // Check overflow
    const hasOverflow = textSpan.scrollWidth > textSpan.clientWidth;
    cellEl.classList.toggle('has-overflow', hasOverflow);
}
