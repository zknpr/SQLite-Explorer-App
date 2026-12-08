/**
 * Clipboard Operations
 */
import { state } from './state.js';
import { backendApi } from './api.js';
import { updateStatus, updateToolbarButtons } from './ui.js';
import { reloadAfterOwnMutation } from './grid.js';
import { noteCellValuesChanged } from './count-cache.js';
import {
    getCellValueForDisplay,
    getCellMutationBlockReason,
    getOrderedColumnIndices,
    getOrderedRowIndices,
    getOversizedCellMetadata,
    getPageSize,
    getRowDataOffset,
    remapDisplayedRowIdentity,
    resolveDisplayedCell
} from './data-utils.js';
import { validateRowId, escapeIdentifier, getErrorMessage } from './utils.js';
import { confirmLargeChange, LARGE_CHANGE_WARNING_THRESHOLD } from './large-change-guard.js';
import { saveHint } from './platform.js';
import { createCsvTextInspection, inspectCsvTextChunk } from '../../../src/core/export-encoding.ts';

const TRUNCATED_COPY_NOTICE =
    'Copy blocked: selection contains truncated data. Use Open Full Content for one cell or Export for complete rows.';
let isClearingSelectedCellValues = false;

/*
 * A copy whose cells a spreadsheet could misread also carries the cells as an
 * HTML table (text/html), which spreadsheets paste in place of the text:
 * every value lands in a cell of its own, so a tab or line break inside a
 * value shifts no other cell, and a cell that could start a formula is marked
 * as text, so a database value or column name such as =HYPERLINK(...),
 * =WEBSERVICE (A1) or a DDE link is pasted as the text it is. text/plain stays
 * exactly the text the copy has always written. A copy with no such cell
 * writes text/plain alone, as before, so editors that take HTML see no change
 * there.
 *
 * Excel reads the text mark from mso-number-format, LibreOffice from sdnum.
 * Measured with LibreOffice 26.8: a formula in an unmarked cell runs, and one
 * in a cell marked with mso-number-format alone runs too; with sdnum it is
 * text. WebKit (WKWebView on macOS) rewrites the HTML it puts on the
 * pasteboard: it keeps sdnum, drops the mso-* styles, writes &nbsp; as U+00A0
 * and a tab as a space. Chromium, the engine WebView2 embeds, writes it as
 * given.
 */
const TEXT_CELL = '<td style="mso-number-format:\'\\@\'" sdnum="1033;0;@">';
const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
// A number as text, which a spreadsheet reads as that number and no formula
// can be written in (no letter but an exponent's, no bracket, quote or bar).
const PLAIN_NUMBER = /^[+-]?(?:\d+(?:[.,]\d+)*|[.,]\d+)(?:[eE][+-]?\d+)?$/;
const CELL_BREAK = /[\t\r\n]/;

/**
 * Whether a cell's text needs the text mark: it holds a tab or a line break,
 * or it starts with what the CSV export also treats as a formula (= + - @ or
 * their full-width forms, after any spaces or format characters), and it is
 * not a plain number.
 */
function needsTextMark(text) {
    if (PLAIN_NUMBER.test(text)) return false;
    if (CELL_BREAK.test(text)) return true;
    const inspection = createCsvTextInspection();
    inspectCsvTextChunk(inspection, text);
    return inspection.dangerousPrefix;
}

/**
 * A cell's text as HTML that reads back as the same text: escaped, a line
 * break kept inside the cell, a tab kept, and a space that HTML would
 * collapse or trim written as &nbsp;, which LibreOffice reads back as a
 * space (measured).
 */
function cellHtml(text) {
    return text.split(/\r\n|\r|\n/).map(line => line
        .replace(/[&<>"]/g, character => HTML_ESCAPES[character])
        .replace(/\t/g, '&#9;')
        .replace(/ {2,}|^ +| +$/g, spaces => '&nbsp;'.repeat(spaces.length))
    ).join('<br style="mso-data-placement:same-cell">');
}

/** `rows`: the copy's cells as text, a row an array. */
function cellsHtml(rows) {
    return '<meta charset="utf-8"><table>' + rows.map(cells => '<tr>' + cells.map(text =>
        `${needsTextMark(text) ? TEXT_CELL : '<td>'}${cellHtml(text)}</td>`
    ).join('') + '</tr>').join('') + '</table>';
}

// Per UTF-16 code unit: 1 when a cell starting with it cannot need the text
// mark for its start (needsTextMark), 2 when it can (a formula character, a
// space or format character that inspectCsvTextChunk reads past), 0 not yet
// known. Filled from inspectCsvTextChunk itself, so the two never disagree.
const leadKinds = new Uint8Array(0x10000);

function mayStartFormula(code) {
    // A surrogate may start a code point the CSV guard reads past (an astral
    // format character): its cell is always checked.
    if (code >= 0xd800 && code <= 0xdfff) return true;
    let kind = leadKinds[code];
    if (kind === 0) {
        const inspection = createCsvTextInspection();
        inspectCsvTextChunk(inspection, String.fromCharCode(code));
        kind = inspection.dangerousPrefix || inspection.prefixOpen ? 2 : 1;
        leadKinds[code] = kind;
    }
    return kind === 2;
}

/**
 * Whether any cell of a copy needs the text mark, read from the copy's text
 * (its `rowCount` rows of `columnCount` cells, the cells joined by tabs, the
 * rows by line breaks) with no pass over the cells. A carriage return is in a
 * cell. A tab or line break in a cell shows as more of them than the grid
 * joins with; with none, the fields between them are the cells, and a field
 * whose first code unit could start a formula is checked whole with
 * needsTextMark. True when, and only when, a cell needs it.
 */
function copyNeedsTextMark(text, rowCount, columnCount) {
    if (text.includes('\r')) return true;
    const gridTabs = rowCount * Math.max(columnCount - 1, 0);
    const gridBreaks = Math.max(rowCount - 1, 0);
    let tabs = 0;
    let breaks = 0;
    let nextTab = text.indexOf('\t');
    let nextBreak = text.indexOf('\n');
    for (let start = 0; ;) {
        const end = nextTab !== -1 && (nextBreak === -1 || nextTab < nextBreak) ? nextTab : nextBreak;
        if (start < text.length && start !== end && mayStartFormula(text.charCodeAt(start)) &&
            needsTextMark(text.slice(start, end === -1 ? text.length : end))) {
            return true;
        }
        if (end === -1) break;
        if (end === nextTab) {
            tabs++;
            nextTab = text.indexOf('\t', end + 1);
        } else {
            breaks++;
            nextBreak = text.indexOf('\n', end + 1);
        }
        start = end + 1;
    }
    return tabs !== gridTabs || breaks !== gridBreaks;
}

/**
 * Writes the copy's text, and its cells as HTML when one needs the text mark.
 * Both flavors go first through a copy event from execCommand('copy'), which
 * WebKit and Chromium fire from the key press with nothing selected
 * (measured), and fill from clipboardData.setData. Where no copy event comes,
 * they go through the asynchronous clipboard as one ClipboardItem. Only where
 * that is missing or refused is the text written alone, as at 4d9d880, which
 * leaves the paste unguarded, and that is logged.
 */
async function writeCopy(clipboardText, marked, cellsOf) {
    // `marked`: whether a cell needs the mark, as the copy found it with no
    // pass of its own over the cells. The cells (`cellsOf()`, a row an array)
    // are read one by one only when it is true: to confirm it, which keeps a
    // copy with no such cell to the text alone whatever that finding says,
    // and for the HTML. Before any await, so they are the cells the text was
    // made of.
    const rows = marked ? cellsOf() : null;
    if (!rows?.some(cells => cells.some(needsTextMark))) {
        await navigator.clipboard.writeText(clipboardText);
        return;
    }
    const html = cellsHtml(rows);
    if (writeThroughCopyEvent(clipboardText, html)) return;
    const Item = globalThis.ClipboardItem;
    if (typeof Item === 'function' && typeof navigator.clipboard?.write === 'function') {
        try {
            await navigator.clipboard.write([new Item({
                'text/plain': new Blob([clipboardText], { type: 'text/plain' }),
                'text/html': new Blob([html], { type: 'text/html' })
            })]);
            return;
        } catch (error) {
            console.warn('Copy: the clipboard refused the cells as HTML:', error);
        }
    }
    console.warn('Copy: the text alone is written; a spreadsheet pasting it is not guarded against formulas (F8).');
    await navigator.clipboard.writeText(clipboardText);
}

/** Puts both flavors on the clipboard through a copy event; false if none came. */
function writeThroughCopyEvent(clipboardText, html) {
    const doc = globalThis.document;
    if (typeof doc?.execCommand !== 'function' || typeof doc.addEventListener !== 'function') return false;
    let written = false;
    const fill = event => {
        if (!event.clipboardData) return;
        event.clipboardData.setData('text/plain', clipboardText);
        event.clipboardData.setData('text/html', html);
        event.preventDefault();
        event.stopImmediatePropagation();
        written = true;
    };
    doc.addEventListener('copy', fill, true);
    try {
        doc.execCommand('copy');
    } catch (error) {
        console.warn('Copy: the copy command failed:', error);
    } finally {
        doc.removeEventListener('copy', fill, true);
    }
    return written;
}

function cellSelectionSignature() {
    return state.selectedCells.map(cell => (
        `${typeof cell.rowId}:${String(cell.rowId)}\u0000${cell.colIdx}`
    )).join('\u0001');
}

function refuseTruncatedCellSelection() {
    if (state.selectedCells.some(cell => getOversizedCellMetadata(cell.rowIdx, cell.colIdx))) {
        updateStatus(TRUNCATED_COPY_NOTICE);
        return true;
    }
    return false;
}

function refuseTruncatedRowSelection() {
    for (let rowIdx = 0; rowIdx < state.gridData.length; rowIdx++) {
        const row = state.gridData[rowIdx];
        const rowId = state.selectedTableType === 'table'
            ? row[0]
            : state.currentPageIndex * getPageSize() + rowIdx;
        if (!state.selectedRowIds.has(rowId)) continue;
        if (state.tableColumns.some((_column, colIdx) => (
            getOversizedCellMetadata(rowIdx, colIdx)
        ))) {
            updateStatus(TRUNCATED_COPY_NOTICE);
            return true;
        }
    }
    return false;
}

export async function copyCellsToClipboard() {
    if (state.selectedCells.length === 0) return;
    if (refuseTruncatedCellSelection()) return;

    try {
        let clipboardText;
        let marked;
        let cellsOf;

        if (state.selectedCells.length === 1) {
            const cell = state.selectedCells[0];
            const row = state.gridData[cell.rowIdx];
            const value = row
                ? getCellValueForDisplay(row, cell.rowIdx, cell.colIdx)
                : cell.value;
            if (value === null || value === undefined) {
                clipboardText = '';
            } else if (value instanceof Uint8Array) {
                clipboardText = '[BLOB]';
            } else {
                clipboardText = String(value);
            }
            marked = needsTextMark(clipboardText);
            cellsOf = () => [[clipboardText]];
        } else {
            // Organize into grid
            const selectedRows = new Set(state.selectedCells.map(c => c.rowIdx));
            const selectedColumns = new Set(state.selectedCells.map(c => c.colIdx));
            const rows = getOrderedRowIndices().filter(index => selectedRows.has(index));
            const cols = getOrderedColumnIndices().filter(index => selectedColumns.has(index));

            const cellMap = new Map();
            for (const cell of state.selectedCells) {
                const row = state.gridData[cell.rowIdx];
                cellMap.set(
                    `${cell.rowIdx},${cell.colIdx}`,
                    row ? getCellValueForDisplay(row, cell.rowIdx, cell.colIdx) : cell.value
                );
            }

            const lines = [];
            for (const rowIdx of rows) {
                const rowValues = [];
                for (const colIdx of cols) {
                    const key = `${rowIdx},${colIdx}`;
                    let val = cellMap.has(key) ? cellMap.get(key) : '';
                    if (val === null || val === undefined) val = '';
                    else if (val instanceof Uint8Array) val = '[BLOB]';
                    else {
                        val = String(val);
                        // Escape tabs and newlines to preserve grid structure in clipboard
                        val = val.replace(/\t/g, ' ').replace(/\n/g, ' ');
                    }
                    rowValues.push(val);
                }
                lines.push(rowValues.join('\t'));
            }
            clipboardText = lines.join('\n');
            marked = copyNeedsTextMark(clipboardText, rows.length, cols.length);
            // No value holds a tab or a line break any more: the text splits
            // back into the cells.
            cellsOf = () => clipboardText.split('\n').map(line => line.split('\t'));
        }

        await writeCopy(clipboardText, marked, cellsOf);
        updateStatus(`Copied ${state.selectedCells.length} cell${state.selectedCells.length > 1 ? 's' : ''}`);

    } catch (err) {
        console.error('Copy failed:', err);
        updateStatus('Copy failed: ' + getErrorMessage(err));
    }
}

export async function copySelectedRowsToClipboard() {
    if (state.selectedRowIds.size === 0) return;
    if (refuseTruncatedRowSelection()) return;

    try {
        // Collect rows
        const dataRows = [];
        const copiedRows = [];
        const columnIndices = getOrderedColumnIndices();
        const rowValuesOf = (i) => columnIndices.map(colIdx => {
            const val = getCellValueForDisplay(state.gridData[i], i, colIdx);
            if (val === null || val === undefined) return '';
            if (val instanceof Uint8Array) return '[BLOB]';
            return String(val);
        });
        for (const i of getOrderedRowIndices()) {
            // Derive row ID to check against the selection set.
            // For tables, the row ID is always at index 0.
            // For views (which lack rowid), use the calculated pagination index.
            const row = state.gridData[i];
            let rowId;
            if (state.selectedTableType === 'table') {
                rowId = row[0];
            } else {
                rowId = state.currentPageIndex * getPageSize() + i;
            }

            if (state.selectedRowIds.has(rowId)) {
                dataRows.push(rowValuesOf(i).join('\t'));
                copiedRows.push(i);
            }
        }

        const headerNames = columnIndices.map(colIdx => state.tableColumns[colIdx].name);
        const headers = headerNames.join('\t');
        const clipboardText = [headers, ...dataRows].join('\n');

        // Values and names as they are, so one may hold a tab or a line break.
        await writeCopy(clipboardText, copyNeedsTextMark(clipboardText, dataRows.length + 1, columnIndices.length),
            () => [headerNames, ...copiedRows.map(rowValuesOf)]);
        updateStatus(`Copied ${dataRows.length} row${dataRows.length > 1 ? 's' : ''} to clipboard`);

    } catch (err) {
        console.error('Copy failed:', err);
        updateStatus('Copy failed: ' + getErrorMessage(err));
    }
}

export async function clearSelectedCellValues() {
    if (isClearingSelectedCellValues || state.selectedCells.length === 0) return;
    if (state.isReadOnly || state.selectedTableType !== 'table') {
        updateStatus(state.isReadOnly ? 'Document is read-only' : 'Views are read-only');
        return;
    }
    for (const cell of state.selectedCells) {
        const mutationBlockReason = getCellMutationBlockReason(cell.rowIdx, cell.colIdx);
        if (mutationBlockReason) {
            updateStatus(mutationBlockReason);
            return;
        }
    }

    const updates = [];
    for (const cell of state.selectedCells) {
        const column = state.tableColumns[cell.colIdx];
        if (!column) continue;

        const isNotNull = column.notnull === 1;
        const newValue = isNotNull ? '' : null;

        updates.push({
            rowId: cell.rowId,
            column: column.name,
            value: newValue,
            originalValue: cell.value,
            rowIdx: cell.rowIdx,
            colIdx: cell.colIdx
        });
    }

    const label = `Clear ${updates.length} cell${updates.length > 1 ? 's' : ''}`;
    const targetTable = state.selectedTable;
    const targetSelectionSignature = cellSelectionSignature();
    isClearingSelectedCellValues = true;
    try {
        if (updates.length > LARGE_CHANGE_WARNING_THRESHOLD && !(await confirmLargeChange(updates.length, 'cells'))) return;
        updateStatus('Clearing cells...');
        const contentGenerationBeforeClear = state.contentGeneration;
        const outcomes = await backendApi.updateCellBatch(targetTable, updates, label);
        // Cleared values may leave an active filter's match set, so the
        // table's cached filtered counts are no longer trustworthy.
        noteCellValuesChanged(targetTable);
        const stillOnTargetTable = state.selectedTable === targetTable;
        for (const outcome of stillOnTargetTable ? outcomes ?? [] : []) {
            const currentCell = resolveDisplayedCell(
                targetTable,
                outcome.rowId,
                outcome.columnName
            ) ?? (outcome.newRowId !== undefined
                ? resolveDisplayedCell(
                    targetTable,
                    outcome.newRowId,
                    outcome.columnName
                )
                : null);
            remapDisplayedRowIdentity(
                targetTable,
                outcome.rowId,
                outcome.newRowId,
                currentCell
            );
        }

        // Resolve the live cell by identity: a sort or reload may have moved
        // both indices while the mutation was pending.
        for (const update of stillOnTargetTable ? updates : []) {
            const currentCell = resolveDisplayedCell(targetTable, update.rowId, update.column);
            if (!currentCell) continue;
            state.gridData[currentCell.rowIdx][currentCell.colIdx + getRowDataOffset()] = update.value;
        }

        if (stillOnTargetTable && cellSelectionSignature() === targetSelectionSignature) {
            state.selectedCells = [];
            state.lastSelectedCell = null;
            state.selectedColumns.clear();
        }

        if (stillOnTargetTable) {
            await reloadAfterOwnMutation(
                contentGenerationBeforeClear,
                () => state.selectedTable === targetTable
            );
            updateToolbarButtons();
            updateStatus(`${label} - ${saveHint()}`);
        }

    } catch (err) {
        console.error('Clear cells failed:', err);
        if (state.selectedTable === targetTable) updateStatus(`Clear failed: ${getErrorMessage(err)}`);
    } finally {
        isClearingSelectedCellValues = false;
    }
}
