import './vscode_mock_setup';

import assert from 'node:assert';
import { afterEach, describe, it } from 'node:test';

import { encodeReadOnlyPrimaryKeyRecordId } from '../../src/core/row-identity';

(globalThis as any).acquireVsCodeApi = () => ({
    getState: () => undefined,
    setState() {},
    postMessage() {}
});

const stateModulePath = '../../core/ui/modules/state.js';
const apiModulePath = '../../core/ui/modules/api.js';
const uiModulePath = '../../core/ui/modules/ui.js';
const crudModulePath = '../../core/ui/modules/crud.js';
const modalsModulePath = '../../core/ui/modules/modals.js';
const exportModulePath = '../../core/ui/modules/export.js';
const sidebarModulePath = '../../core/ui/modules/sidebar.js';

const readOnlyReason = 'Primary-key identity exceeds the safe transport limit.';
const readOnlyId = encodeReadOnlyPrimaryKeyRecordId(readOnlyReason, 0);

function makeClassList(initial: string[] = []) {
    const classes = new Set(initial);
    return {
        add(...names: string[]) { for (const name of names) classes.add(name); },
        remove(...names: string[]) { for (const name of names) classes.delete(name); },
        contains(name: string) { return classes.has(name); }
    };
}

function makeNode(tagName = 'div', isFragment = false): any {
    return {
        tagName,
        isFragment,
        children: [] as any[],
        classList: makeClassList(),
        className: '',
        dataset: {} as Record<string, string>,
        style: {} as Record<string, string>,
        textContent: '',
        disabled: false,
        title: '',
        appendChild(child: any) {
            if (child?.isFragment) this.children.push(...child.children);
            else this.children.push(child);
            return child;
        },
        replaceChildren(...children: any[]) { this.children = [...children]; },
        querySelector() { return null; }
    };
}

function textOf(node: any): string {
    return `${node?.textContent ?? ''}${(node?.children ?? []).map(textOf).join('')}`;
}

function installDocument() {
    const elements: Record<string, any> = {
        statusText: makeNode('span'),
        btnAddRow: makeNode('button'),
        btnAddColumn: makeNode('button'),
        btnDeleteRows: makeNode('button'),
        btnExport: makeNode('button'),
        btnApplyBatchUpdate: makeNode('button'),
        btnSubmitExport: makeNode('button'),
        deleteConfirmText: makeNode('p'),
        deleteModal: makeNode('div'),
        exportModal: makeNode('div'),
        exportFormat: { value: 'csv' },
        exportHeader: { checked: true },
        batchUpdateSectionTitle: makeNode('div'),
        batchUpdateList: makeNode('div'),
        batchUpdateCount: makeNode('span'),
        batchUpdateFields: makeNode('div')
    };
    elements.deleteModal.classList.add('hidden');
    elements.exportModal.classList.add('hidden');
    const batchInput = {
        value: 'updated',
        dataset: { colidx: '0', ispatch: 'false', isnull: 'false' }
    };

    (globalThis as any).document = {
        getElementById(id: string) { return elements[id] ?? null; },
        querySelector() { return null; },
        querySelectorAll(selector: string) {
            if (selector === '.export-col-check:checked') return [{ value: 'value' }];
            if (selector === '.batch-input') return [batchInput];
            return [];
        },
        createElement(tagName: string) { return makeNode(tagName); },
        createTextNode(text: string) { return { textContent: text, children: [] }; },
        createDocumentFragment() { return makeNode('fragment', true); }
    };
    return { elements, batchInput };
}

/** The export dialog's parts that export.js fills. */
function installExportDialog(elements: Record<string, any>) {
    for (const [id, tag] of [['exportOptions', 'div'], ['exportColumns', 'div'],
        ['exportRowsField', 'div'], ['exportRows', 'select'], ['exportRowsNotice', 'div']]) elements[id] = makeNode(tag);
}

/** What the dialog says about the rows an export takes. */
const exportNotices = (elements: Record<string, any>) => elements.exportRowsNotice.children.map((node: any) => node.textContent);

async function prepareState() {
    const { state } = await import(stateModulePath);
    state.isReadOnly = false;
    state.isGridReloading = false;
    state.selectedTable = 'items';
    state.renderedTable = 'items';
    state.selectedTableType = 'table';
    state.selectedTableIdentity = null;
    state.tableColumns = [{ name: 'value', type: 'TEXT' }];
    state.gridData = [[readOnlyId, 'preview'], [7, 'before']];
    state.gridReadOnlyRowReasons = { 0: readOnlyReason };
    state.gridOversizedCells = {};
    state.selectedColumns = new Set();
    state.selectedCells = [];
    state.selectedRowIds = new Set([readOnlyId]);
    return state;
}

describe('read-only primary-key action eligibility', () => {
    afterEach(async () => {
        const { closeModal } = await import(modalsModulePath);
        closeModal('deleteModal');
        delete (globalThis as any).document;
        const { state } = await import(stateModulePath);
        state.selectedTable = null;
        state.renderedTable = null;
        state.selectedTableType = 'table';
        state.selectedTableIdentity = null;
        state.tableColumns = [];
        state.gridData = [];
        state.gridReadOnlyRowReasons = {};
        state.gridOversizedCells = {};
        state.selectedColumns = new Set();
        state.selectedCells = [];
        state.selectedRowIds = new Set();
        state.isReadOnly = false;
        state.isGridReloading = false;
    });

    it('disables readonly-only delete with a reason and describes mixed-selection skips', async () => {
        const { elements } = installDocument();
        const state = await prepareState();
        const { updateToolbarButtons } = await import(uiModulePath);
        const { openDeleteModal } = await import(crudModulePath);

        updateToolbarButtons();
        assert.strictEqual(elements.btnDeleteRows.disabled, true);
        assert.match(elements.btnDeleteRows.title, /primary-key identity exceeds/i);

        state.selectedRowIds.add(7);
        updateToolbarButtons();
        assert.strictEqual(elements.btnDeleteRows.disabled, false);
        openDeleteModal();
        assert.match(elements.deleteConfirmText.textContent, /delete 1 row/i);
        assert.match(elements.deleteConfirmText.textContent, /1 read-only.*skipped/i);
        assert.match(elements.deleteConfirmText.textContent, /primary-key identity exceeds/i);
    });

    it('shows the names in the reason for the skipped rows as every other name in a confirmation', async () => {
        const { elements } = installDocument();
        const state = await prepareState();
        const { openDeleteModal } = await import(crudModulePath);
        state.selectedRowIds.add(7);
        const reason = (column: string) => `Row is read-only because WITHOUT ROWID primary-key column "${column}" holds invalid text.`;
        const shown = (column: string) => {
            state.gridReadOnlyRowReasons = { 0: reason(column) };
            openDeleteModal();
            return textOf(elements.deleteConfirmText);
        };
        const question = 'Are you sure you want to delete 1 row? 1 read-only selected row will be skipped: ';
        assert.strictEqual(shown('key "a", b'), question + reason('key "a", b'));
        assert.strictEqual(shown('a\u202Eb\nc'), question + reason('a\\u{202E}b\\nc'));
    });

    it('filters delete RPC identities and blocks a readonly-only submission', async () => {
        const { elements } = installDocument();
        const state = await prepareState();
        const { backendApi } = await import(apiModulePath);
        const { submitDelete } = await import(crudModulePath);
        const originalDeleteRows = backendApi.deleteRows;
        const originalConsoleError = console.error;
        let submitted: unknown[] | undefined;
        backendApi.deleteRows = async (_table: string, rowIds: unknown[]) => {
            submitted = rowIds;
            throw new Error('stop after identity capture');
        };
        console.error = () => {};

        try {
            state.selectedRowIds.add(7);
            await submitDelete();
            assert.deepStrictEqual(submitted, [7]);

            submitted = undefined;
            state.selectedRowIds = new Set([readOnlyId]);
            await submitDelete();
            assert.strictEqual(submitted, undefined);
            assert.match(elements.statusText.textContent, /primary-key identity exceeds/i);
        } finally {
            backendApi.deleteRows = originalDeleteRows;
            console.error = originalConsoleError;
        }
    });

    it('filters selected export identities and blocks readonly-only export', async () => {
        const { elements } = installDocument();
        const state = await prepareState();
        const { backendApi } = await import(apiModulePath);
        const { submitExport } = await import(exportModulePath);
        const originalExportTable = backendApi.exportTable;
        const originalConsoleError = console.error;
        let submittedOptions: any;
        backendApi.exportTable = async (...args: any[]) => {
            submittedOptions = args[4];
            throw new Error('stop after option capture');
        };
        console.error = () => {};

        try {
            state.selectedRowIds.add(7);
            await submitExport();
            assert.deepStrictEqual(submittedOptions?.rowIds, [7]);

            submittedOptions = undefined;
            state.selectedRowIds = new Set([readOnlyId]);
            await submitExport();
            assert.strictEqual(submittedOptions, undefined);
            assert.match(elements.statusText.textContent, /primary-key identity exceeds/i);
        } finally {
            backendApi.exportTable = originalExportTable;
            console.error = originalConsoleError;
        }
    });

    it('does not report an export as initiated when the save dialog is cancelled', async () => {
        const { elements } = installDocument();
        const state = await prepareState();
        const { backendApi } = await import(apiModulePath);
        const { submitExport } = await import(exportModulePath);
        const originalExportTable = backendApi.exportTable;
        backendApi.exportTable = async () => ({ success: false, cancelled: true });
        state.selectedRowIds.clear();

        try {
            await submitExport();
            assert.strictEqual(elements.statusText.textContent, 'Export cancelled');
        } finally {
            backendApi.exportTable = originalExportTable;
        }
    });

    it('uses singular row grammar for a one-row export', async () => {
        const { elements } = installDocument();
        const state = await prepareState();
        const { backendApi } = await import(apiModulePath);
        const { submitExport } = await import(exportModulePath);
        const originalExportTable = backendApi.exportTable;
        backendApi.exportTable = async () => ({ success: true, rowCount: 1 });
        state.selectedRowIds.clear();

        try {
            await submitExport();
            assert.strictEqual(elements.statusText.textContent, 'Exported 1 row');
        } finally {
            backendApi.exportTable = originalExportTable;
        }
    });

    it('says in the dialog and in the status that only the selected rows are exported', async () => {
        const { backendApi } = await import(apiModulePath);
        const { openExportModal, onExportFormatChange, submitExport } = await import(exportModulePath);
        const originalExportTable = backendApi.exportTable;
        const page = Array.from({ length: 5000 }, (_, i) => i + 1); // select all takes the loaded page
        const { elements } = installDocument();
        installExportDialog(elements);
        const state = await prepareState();
        state.gridReadOnlyRowReasons = {};
        state.gridData = page.map(id => [id, 'item ' + id]);
        try {
            for (const [ids, notice, status, counted] of [
                [[], undefined, 'Exported to orders.csv', 'Exported 12000 rows'],
                [[5], 'Only the 1 selected row will be exported.', 'Exported 1 selected row to orders.csv', 'Exported 1 selected row'],
                [page, 'Only the 5000 selected rows will be exported.', 'Exported 5000 selected rows to orders.csv', 'Exported 5000 selected rows']
            ] as Array<[number[], string | undefined, string, string]>) {
                for (const result of [{ success: true, savedAs: 'orders.csv' }, { success: true, rowCount: ids.length || 12000 }]) {
                    state.selectedRowIds = new Set(ids);
                    let sent: any;
                    backendApi.exportTable = async (...args: any[]) => { sent = args[4]; return result; };
                    openExportModal();
                    // Another format draws the options again; the notice stays.
                    for (const format of ['csv', 'sql', 'json']) {
                        elements.exportFormat.value = format;
                        onExportFormatChange();
                        assert.deepStrictEqual(exportNotices(elements), notice ? [notice] : []);
                    }
                    await submitExport();
                    assert.deepStrictEqual(sent.rowIds, ids.length ? ids : undefined);
                    assert.strictEqual(elements.statusText.textContent, 'savedAs' in result ? status : counted);
                }
            }
        } finally {
            backendApi.exportTable = originalExportTable;
        }
    });

    it('names the rows that are exported beside the read-only ones that are skipped', async () => {
        const { elements } = installDocument();
        installExportDialog(elements);
        const state = await prepareState();
        const { backendApi } = await import(apiModulePath);
        const { openExportModal, submitExport } = await import(exportModulePath);
        const originalExportTable = backendApi.exportTable;
        backendApi.exportTable = async () => ({ success: true, savedAs: 'items.csv' });
        try {
            state.selectedRowIds.add(7);
            openExportModal();
            assert.deepStrictEqual(exportNotices(elements),
                ['Only the 1 selected row will be exported.', '1 read-only selected row will be skipped: ' + readOnlyReason]);
            await submitExport();
            assert.strictEqual(elements.statusText.textContent,
                'Exported 1 selected row to items.csv; skipped 1 read-only selected row');
        } finally {
            backendApi.exportTable = originalExportTable;
        }
    });

    it('offers the whole table beside the selected rows, in every format and after a page or filter change', async () => {
        const { backendApi } = await import(apiModulePath);
        const { initExport, openExportModal, onExportFormatChange, submitExport } = await import(exportModulePath);
        const originalExportTable = backendApi.exportTable;
        const { elements } = installDocument();
        installExportDialog(elements);
        const listeners: Record<string, () => void> = {};
        elements.exportRows.addEventListener = (_type: string, listener: () => void) => { listeners.exportRows = listener; };
        for (const id of ['btnExport', 'btnSubmitExport', 'exportFormat']) elements[id].addEventListener = () => {};
        initExport();
        const choose = (value: string) => { elements.exportRows.value = value; listeners.exportRows(); };
        const choices = () => elements.exportRows.children.map((option: any) => [option.value, option.textContent]);
        const state = await prepareState();
        state.gridReadOnlyRowReasons = {};
        state.gridData = [[1, 'a'], [2, 'b'], [3, 'c']];
        const sent: any[] = [];
        backendApi.exportTable = async (...args: any[]) => { sent.push(args); return { success: true, savedAs: 'items.out' }; };
        try {
            // Nothing selected: no choice, and the whole table as before.
            state.selectedRowIds = new Set();
            openExportModal();
            assert.strictEqual(elements.exportRowsField.hidden, true);
            await submitExport();
            assert.strictEqual('rowIds' in sent.at(-1)[4], false);

            state.selectedRowIds = new Set([1, 3]);
            for (const [format, moved] of [['csv', false], ['json', false], ['sql', true], ['excel', true]] as const) {
                if (moved) {
                    // Another page under a filter: the selected rows are out of sight.
                    state.gridData = [[41, 'x']];
                    state.columnFilters.value = 'x';
                }
                openExportModal();
                assert.strictEqual(elements.exportRowsField.hidden, false);
                assert.strictEqual(elements.exportRows.value, 'selected', 'the selected rows are the default each time');
                assert.deepStrictEqual(choices(), [
                    ['selected', '2 selected rows'],
                    ['all', moved ? 'Whole table, with the rows the filter hides' : 'Whole table']
                ]);
                choose('all');
                // Another format draws the options again; the choice stays.
                elements.exportFormat.value = format;
                onExportFormatChange();
                assert.deepStrictEqual(exportNotices(elements), []);
                await submitExport();
                assert.deepStrictEqual(sent.at(-1).slice(0, 4), [{ table: 'items' }, ['value'], null, null]);
                assert.strictEqual(sent.at(-1)[4].format, format);
                assert.strictEqual('rowIds' in sent.at(-1)[4], false, format + ' takes every row');
                assert.strictEqual(elements.statusText.textContent, 'Exported to items.out');

                openExportModal();
                choose('all');
                choose('selected');
                elements.exportFormat.value = format;
                onExportFormatChange();
                await submitExport();
                assert.deepStrictEqual(sent.at(-1)[4].rowIds, [1, 3]);
            }
            // A view has no selected rows to export, so no choice; a filter on it is said to be left out.
            state.selectedTableType = 'view';
            for (const filter of ['', 'item']) {
                state.columnFilters.value = filter;
                openExportModal();
                assert.strictEqual(elements.exportRowsField.hidden, filter === '');
                assert.strictEqual(elements.exportRows.hidden, true);
                assert.deepStrictEqual(exportNotices(elements), filter ? ['Every row will be exported, also those the filter hides.'] : []);
            }
        } finally {
            backendApi.exportTable = originalExportTable;
            delete state.columnFilters.value;
        }
    });

    it('exports the whole table where the only selected row is read-only', async () => {
        const { backendApi } = await import(apiModulePath);
        const { openExportModal, onExportRowsChange, submitExport } = await import(exportModulePath);
        const originalExportTable = backendApi.exportTable;
        const { elements } = installDocument();
        installExportDialog(elements);
        await prepareState();
        const sent: any[] = [];
        backendApi.exportTable = async (...args: any[]) => { sent.push(args[4]); return { success: true, savedAs: 'items.csv' }; };
        try {
            openExportModal();
            assert.strictEqual(elements.btnSubmitExport.disabled, true);
            assert.strictEqual(elements.exportRows.children[0].textContent, '1 selected row');
            assert.deepStrictEqual(exportNotices(elements), [
                'Selected-row export unavailable: ' + readOnlyReason + ' Choose the whole table to export every row.'
            ]);
            elements.exportRows.value = 'all';
            onExportRowsChange();
            assert.strictEqual(elements.btnSubmitExport.disabled, false);
            assert.strictEqual(elements.btnSubmitExport.title, '');
            assert.deepStrictEqual(exportNotices(elements), []);
            await submitExport();
            assert.deepStrictEqual(sent, [{ format: 'csv', header: true }]);
            assert.strictEqual(elements.statusText.textContent, 'Exported to items.csv');
        } finally {
            backendApi.exportTable = originalExportTable;
        }
    });

    it('reports an export command failure without claiming it started', async () => {
        const { elements } = installDocument();
        const state = await prepareState();
        const { backendApi } = await import(apiModulePath);
        const { submitExport } = await import(exportModulePath);
        const originalExportTable = backendApi.exportTable;
        state.selectedRowIds.clear();
        backendApi.exportTable = async () => ({
            success: false,
            message: 'Destination became read-only'
        });

        try {
            await submitExport();
            assert.strictEqual(
                elements.statusText.textContent,
                'Export failed: Destination became read-only'
            );
        } finally {
            backendApi.exportTable = originalExportTable;
        }
    });

    it('excludes readonly cells from the batch count, notice, and RPC payload', async () => {
        const { elements } = installDocument();
        const state = await prepareState();
        const { backendApi } = await import(apiModulePath);
        const { updateBatchSidebar, applyBatchUpdate } = await import(sidebarModulePath);
        const originalUpdateCellBatch = backendApi.updateCellBatch;
        const originalConsoleError = console.error;
        let submitted: any[] | undefined;
        backendApi.updateCellBatch = async (_table: string, updates: any[]) => {
            submitted = updates;
            throw new Error('stop after batch capture');
        };
        console.error = () => {};
        state.selectedCells = [
            { rowIdx: 0, colIdx: 0, rowId: readOnlyId, value: 'preview' },
            { rowIdx: 1, colIdx: 0, rowId: 7, value: 'before' }
        ];

        try {
            updateBatchSidebar();
            assert.strictEqual(elements.batchUpdateCount.textContent, 1);
            assert.match(textOf(elements.batchUpdateFields), /1 read-only.*excluded/i);
            assert.match(textOf(elements.batchUpdateFields), /primary-key identity exceeds/i);
            assert.strictEqual(elements.btnApplyBatchUpdate.disabled, false);

            await applyBatchUpdate();
            assert.deepStrictEqual(submitted?.map(update => update.rowId), [7]);
        } finally {
            backendApi.updateCellBatch = originalUpdateCellBatch;
            console.error = originalConsoleError;
        }
    });

    it('describes a contained one-byte TEXT batch exclusion without claiming size', async () => {
        const { elements } = installDocument();
        const state = await prepareState();
        const { updateBatchSidebar } = await import(sidebarModulePath);
        state.gridData = [[7, '']];
        state.gridReadOnlyRowReasons = {};
        state.gridOversizedCells = {
            0: { 1: { storageClass: 'text', byteLength: 1 } }
        };
        state.selectedCells = [{ rowIdx: 0, colIdx: 0, rowId: 7, value: '' }];

        updateBatchSidebar();

        const expected =
            '1 read-only selected cell excluded: ' +
            'Inline editing unavailable because the grid does not contain the full byte-exact value. ' +
            'Use View Full Content and the Hex view (TEXT, 1 byte).';
        assert.strictEqual(elements.batchUpdateCount.textContent, 0);
        assert.strictEqual(textOf(elements.batchUpdateFields), expected);
        assert.strictEqual(elements.batchUpdateSectionTitle.title, expected);
        assert.doesNotMatch(expected, /too large/i);
        assert.strictEqual(elements.btnApplyBatchUpdate.disabled, true);
    });
});
