/**
 * The engine's word that the user is about to edit a WITHOUT ROWID table by
 * key (worker.js startKeyOrderRead).
 */
import { state } from './state.js';
import { backendApi } from './api.js';
import { getRowId } from './data-utils.js';
import { getErrorMessage } from './utils.js';
import { isPrimaryKeyRecordId } from '../../../src/core/row-identity.ts';

/** The longest table name the engine takes for it, in UTF-16 units (worker.js KEY_ORDER_INTENT_MAX_UNITS). */
const MAX_TABLE_UNITS = 1024;
/** The grid loads (state.gridData) the engine was told about. */
const told = new WeakSet();

/**
 * Called as a cell editor opens, rows are selected, or a value clear or a
 * row delete begins: tells the engine the table this grid shows is about to
 * be edited by key, so the read of its key order a write by key owes starts
 * now rather than at the write. Once per grid load, and only for an editable
 * WITHOUT ROWID grid (its rows carry key record ids), whose rows are looked at
 * once per grid load as well, so a rowid grid's clicks pay one look per load.
 * Nothing waits for it and nothing in the page changes: a refusal is logged,
 * and the write then reads the key order itself.
 */
export function noteEditIntent() {
    const rows = state.gridData;
    const table = state.selectedTable;
    if (state.isReadOnly || state.selectedTableType !== 'table' || typeof table !== 'string'
        || table.length === 0 || table.length > MAX_TABLE_UNITS || !Array.isArray(rows) || rows.length === 0 || told.has(rows)) return;
    told.add(rows);
    if (!rows.some((row, rowIdx) => isPrimaryKeyRecordId(getRowId(row, rowIdx)))) return;
    Promise.resolve()
        .then(() => backendApi.noteEditIntent(table))
        .catch((error) => console.warn(`Reading the key order of ${table} ahead of an edit failed: ${getErrorMessage(error)}`));
}
