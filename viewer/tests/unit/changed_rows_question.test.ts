import './vscode_mock_setup';

/**
 * The page's half of a change held against the rows it showed: what each way to
 * change rows sends along, and the question when they hold something else now
 * (core/ui/modules/shown-rows.js). The engine's half is in shown_rows.test.ts
 * and, against a real one, in scripts/lib/native-changed-cell.mjs.
 */
import { afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeDocument, FakeElement, installFakeDom, uninstallFakeDom } from './helpers/fake-dom';
import { HISTORY_VALUE_TAG as TAG } from '../../src/core/history-codec';
import { RowsChangedError, ShownRowsNeededError } from '../../src/core/rows-changed';
import { sendHeldToPage } from '../../src/core/shown-rows';

const modules = '../../core/ui/modules/';
const settle = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

/** What the editors and the grid ask of an element beyond what the dialog does. */
const elementExtras = {
    style: { get() { return ((this as any).ownStyle ??= { setProperty() {}, removeProperty() {} }); } },
    isConnected: { get: () => true },
    ...Object.fromEntries(['removeAttribute', 'removeEventListener', 'scrollIntoView', 'setSelectionRange', 'select', 'remove', 'insertBefore', 'append', 'blur']
        .map(name => [name, { value() {} }])),
    matches: { value: () => false },
    contains: { value: () => false }
};

let doc: FakeDocument;
let state: any;
let backendApi: any;
let modals: any;
let grid: any;
const restore: Array<() => void> = [];
/** Each request for a change: the method, its arguments without the guard, and the guard. */
let sent: Array<{ method: string; args: unknown[]; page: any }>;
let answers: Array<() => unknown>;
let pageReads: number;
let stored: { rows: unknown[][]; dataVersion: string };

const changed = (question: number, more: Record<string, unknown> = {}) => () => {
    throw new RowsChangedError({ question, rows: 1, changed: 1, unknown: 0, column: 'note', shown: '"one"', now: '"other"', ...more } as never);
};

before(async () => {
    for (const [name, descriptor] of Object.entries(elementExtras)) {
        if (!(name in FakeElement.prototype)) Object.defineProperty(FakeElement.prototype, name, { configurable: true, ...descriptor });
    }
    doc = installFakeDom();
    (doc as any).createDocumentFragment = () => doc.createElement('fragment');
    const add = (id: string) => {
        const element = Object.assign(doc.createElement('div'), { id, className: id.endsWith('Modal') ? 'modal-overlay hidden' : '' });
        return doc.body.appendChild(element);
    };
    for (const id of ['statusText', 'deleteModal', 'deleteConfirmText', 'cellPreviewModal']) add(id);
    const { getElementById } = doc;
    // Every part of the page is there once it is asked for, but for these.
    const absent = ['gridContainer', 'vscode-env', 'destructiveConfirmModal'];
    doc.getElementById = id => getElementById.call(doc, id) ?? (absent.includes(id) ? null : add(id));
    const { get: classList } = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'classList')!;
    Object.defineProperty(FakeElement.prototype, 'classList', { configurable: true, get(this: FakeElement) {
        const list = classList!.call(this);
        return { ...list, toggle: (name: string, on = !list.contains(name)) => (on ? list.add(name) : list.remove(name)) };
    } });
    ({ state } = await import(modules + 'state.js'));
    ({ backendApi } = await import(modules + 'api.js'));
    modals = await import(modules + 'modals.js');
    grid = await import(modules + 'grid-data.js');
    modals.initModals();
});

beforeEach(() => {
    sent = [];
    answers = [];
    pageReads = 0;
    stored = { rows: [[1, 1, 'one', 10], [2, 2, 'two', 20]], dataVersion: 'v1' };
    Object.assign(state, {
        dbId: 'db-a', isDbConnected: true, isReadOnly: false, connectionGeneration: 1, contentGeneration: 1, contentRefreshPromise: null, isGridReloading: false,
        selectedTable: 'people', renderedTable: 'people', selectedTableType: 'table', selectedTableIdentity: null, isLoadingData: false,
        tableColumns: [{ name: 'id', type: 'INTEGER' }, { name: 'note', type: 'TEXT', notnull: 0 }, { name: 'twice', type: 'INTEGER', isGenerated: true }],
        gridData: stored.rows.map(row => [...row]), gridSource: null, selectedRowsShown: null, columnFilters: {}, filterQuery: '', currentPageIndex: 0, rowsPerPage: 2,
        gridExactIntegerTexts: {}, gridOversizedCells: {}, gridReadOnlyRowReasons: {}, selectedCells: [], selectedRowIds: new Set(), selectedColumns: new Set(),
        pinnedRowIds: new Set(), pinnedColumns: new Set(), lastSelectedCell: null, isSavingCell: false, editingCellInfo: null, activeCellInput: null, cellPreviewInfo: null
    });
    state.gridSource = { dataVersion: 'v1', columns: state.tableColumns };
    const stub = (name: string, replacement: unknown) => {
        const original = backendApi[name];
        restore.push(() => { backendApi[name] = original; });
        backendApi[name] = replacement;
    };
    const answer = async (method: string, args: unknown[], page: unknown) => {
        sent.push({ method, args, page });
        return (answers.shift() ?? (() => undefined))();
    };
    stub('deleteRows', (table: string, ids: unknown[], page: unknown) => answer('deleteRows', [table, ids], page));
    stub('updateCellBatch', async (table: string, updates: any[], _label: string, page: unknown) => {
        await answer('updateCellBatch', [table, updates.map(({ rowId, column, value }) => [rowId, column, value])], page);
        return updates.map(({ rowId, column }) => ({ rowId, newRowId: rowId, columnName: column }));
    });
    stub('updateCell', async (table: string, rowId: unknown, column: string, value: unknown, _original: unknown, options: any) => {
        await answer('updateCell', [table, rowId, column, value], options?.page);
        return rowId;
    });
    stub('fetchTableCount', async () => stored.rows.length);
    stub('fetchTableData', async () => { pageReads++; return { rows: stored.rows.map(row => [...row]), dataVersion: stored.dataVersion }; });
    stub('databaseName', () => 'a.db');
    const { error } = console;
    restore.push(() => { console.error = error; });
    console.error = () => {};
});

afterEach(async () => {
    modals.closeAllModals();
    await settle();
    for (const undo of restore.splice(0)) undo();
    Object.assign(state, { dbId: null, isDbConnected: false, selectedTable: null, renderedTable: null, tableColumns: [], gridData: [], gridSource: null, editingCellInfo: null, activeCellInput: null, cellPreviewInfo: null });
});

const dialog = () => doc.getElementById('destructiveConfirmModal');
const isAsking = () => dialog() !== null && !dialog()!.classList.contains('hidden');
const button = (name: string) => [...dialog()!.walk()].find(node => node.className.includes(name))!;
const text = (node: FakeElement): string => node.textContent + node.children.map(text).join('');
const status = () => doc.getElementById('statusText')!.textContent;
const reload = () => doc.dispatchClick(button('modal-cancel'));
const goOn = () => doc.dispatchClick([...dialog()!.walk()].find(node => node.tagName === 'BUTTON' && node.textContent === 'Go on anyway')!);
/** The shown rows as they would be sent now. */
const shownNow = (page: any) => JSON.parse(page.shown().rows);
/** The same of a request on its way. */
const shownInRequest = async (page: any) => JSON.parse((await page.shown()).rows);

async function asked() {
    for (let wait = 0; wait < 500 && !isAsking(); wait++) await settle(1);
    assert.ok(isAsking(), 'no question is on screen');
}

const inline = async (value: string) => {
    const editor = await import(modules + 'edit.js');
    editor.startCellEdit(0, 1, 1);
    // What the grid shows as the editor's cell.
    state.activeCellInput ??= Object.assign(doc.createElement('textarea'), { value: '' });
    (state.activeCellInput as any).value = value;
    return editor;
};

/** Every way to change rows of the grid. Each names row 1, shown as [1, 'one', 10]. */
const WAYS: Record<string, () => Promise<unknown>> = {
    'the delete dialog': async () => {
        const crud = await import(modules + 'crud.js');
        state.selectedRowIds = new Set([1]);
        crud.openDeleteModal();
        return crud.submitDelete();
    },
    'the delete key': async () => {
        const crud = await import(modules + 'crud.js');
        state.selectedRowIds = new Set([1]);
        return crud.submitDelete();
    },
    'the selection sidebar': async () => {
        const sidebar = await import(modules + 'sidebar.js');
        state.selectedCells = [{ rowIdx: 0, colIdx: 1, rowId: 1, value: 'one' }];
        const field = Object.assign(doc.createElement('textarea'), { value: 'typed', dataset: { colidx: '1', column: 'note' } });
        const { querySelectorAll } = doc;
        doc.querySelectorAll = (selector: string) => (selector.includes('batch') ? [field] : querySelectorAll.call(doc, selector));
        try { return await sidebar.applyBatchUpdate(); } finally { doc.querySelectorAll = querySelectorAll; }
    },
    'clearing cells': async () => {
        const clipboard = await import(modules + 'clipboard.js');
        state.selectedCells = [{ rowIdx: 0, colIdx: 1, rowId: 1, value: 'one' }];
        return clipboard.clearSelectedCellValues();
    },
    'the cell editor': async () => (await inline('typed')).saveCellEdit(),
    'the large editor': async () => {
        const editor = await import(modules + 'edit.js');
        await editor.openCellPreview(0, 1, 1);
        (doc.getElementById('cellPreviewTextarea') as any).value = 'typed';
        if (state.cellPreviewInfo) state.cellPreviewInfo.dirty = true;
        return editor.saveCellPreview();
    },
    'the inspector\'s Replace': async () => {
        const { BlobInspector } = await import(modules + 'blob-inspector.js');
        const inspector = Object.create(BlobInspector.prototype);
        const container = () => doc.createElement('div') as any;
        Object.assign(inspector, {
            previewGeneration: 0, isUploading: false, modal: container(), previewContainer: container(), hexContainer: container(), infoContainer: container(),
            setUploadState() {}, switchTab() {}, renderHex() {}, close() {}
        });
        state.tableColumns[1].type = 'BLOB';
        inspector.inspect(new Uint8Array([1, 2]), 1, 'note', 0, 1);
        const bytes = new Uint8Array([7, 8]);
        return inspector.uploadFile({ name: 'a.bin', size: 2, arrayBuffer: async () => bytes.buffer, slice: () => ({ arrayBuffer: async () => bytes.buffer }) });
    },
    'a dropped file': async () => {
        const listeners = new Map<string, (event: any) => unknown>();
        const container = Object.assign(doc.createElement('div'), { id: 'gridContainer', addEventListener: (type: string, listener: any) => listeners.set(type, listener) });
        doc.body.appendChild(container);
        const { FileReader } = globalThis as any;
        (globalThis as any).FileReader = class { result = new Uint8Array([7, 8]).buffer; onload?: () => void; readAsArrayBuffer() { this.onload?.(); } };
        const cell = Object.assign(doc.createElement('td'), { className: 'data-cell' });
        Object.assign(cell.dataset, { rowidx: '0', colidx: '1' });
        try {
            const { initDragAndDrop } = await import(modules + 'dnd.js');
            initDragAndDrop();
            return await listeners.get('drop')!({ preventDefault() {}, target: cell, dataTransfer: { files: [{ name: 'a.bin', size: 2 }], getData: () => '' } });
        } finally {
            (globalThis as any).FileReader = FileReader;
            doc.body.children.splice(doc.body.children.indexOf(container), 1);
        }
    }
};

for (const [way, change] of Object.entries(WAYS)) {
    test(`${way} is held to the row as the page shows it, and goes on after a yes`, async () => {
        const seen: unknown[] = [];
        const look = (then: () => unknown) => async () => { seen.push(await shownInRequest(sent.at(-1)!.page)); return then(); };
        answers = [look(changed(5)), look(changed(6)), look(() => undefined)];
        const done = change();
        await asked();
        assert.equal(sent.length, 1, 'nothing is sent while the question is open');
        assert.equal(sent[0].page.readAt, 'v1');
        const row = (seen[0] as any[])[0];
        assert.deepEqual([row[0], row[2], row.length], [1, [TAG.TEXT, 'one'], 4]);
        goOn();
        // More was found by then: asked about again.
        await settle(1);
        await asked();
        assert.deepEqual(sent.map(({ page }) => page.anyway), [undefined, 5]);
        goOn();
        await done;
        assert.deepEqual(sent.map(({ page }) => page.anyway), [undefined, 5, 6]);
        assert.deepEqual(sent[2].args, sent[0].args, 'exactly the change asked for');
        assert.deepEqual(seen[2], seen[0], 'held to the same row each time');
        assert.equal(isAsking(), false);
        await settle(5);
        assert.equal(pageReads, 1, 'the rows gone over are read again, once');
    });

    test(`${way} changes nothing after Reload, and loads the table again`, async () => {
        answers = [changed(5)];
        const done = change();
        await asked();
        stored = { rows: [[1, 1, 'other', 10], [2, 2, 'two', 20]], dataVersion: 'v2' };
        const reads = pageReads;
        reload();
        await done;
        assert.equal(sent.length, 1);
        assert.equal(pageReads, reads + 1);
        assert.equal(state.gridData[0][2], 'other');
        assert.equal(state.selectedRowIds.size + state.selectedCells.length, 0, 'nothing is selected in the rows it shows now');
        assert.equal(isAsking(), false);
    });
}

test('the question has Reload in front, and shows the file\'s text as text', async () => {
    const column = '<img src=x>';
    answers = [changed(5, { rows: 3, changed: 2, column, shown: '"<b>1</b>\u202e"', now: 'NULL' })];
    const done = WAYS['the delete key']();
    await asked();
    assert.equal(doc.activeElement, button('modal-cancel'));
    assert.equal(button('modal-cancel').textContent, 'Reload');
    const shown = text(dialog()!);
    assert.ok(shown.includes('2 of 3 rows have changed since they were shown.'), shown);
    assert.ok(shown.includes(`olumn "${column}" showed "<b>1</b>`) && !shown.includes('\u202e'), shown);
    assert.equal([...dialog()!.walk()].some(node => node.tagName === 'IMG' || node.tagName === 'B'), false);
    doc.dispatchKeydown('Escape');
    await done;
});

test('Escape and the close button change nothing and lose nothing', async () => {
    for (const dismiss of [() => doc.dispatchKeydown('Escape'), () => doc.dispatchClick(button('modal-close'))]) {
        sent = [];
        answers = [changed(5)];
        const deleting = WAYS['the delete dialog']();
        await asked();
        dismiss();
        await deleting;
        assert.deepEqual([sent.length, pageReads, [...state.selectedRowIds]], [1, 0, [1]]);
        assert.equal(doc.getElementById('deleteModal')!.classList.contains('hidden'), false, 'the delete dialog is still open');
        modals.closeModal('deleteModal');
        answers = [changed(6)];
        const saving = WAYS['the cell editor']();
        await asked();
        const input = state.activeCellInput;
        dismiss();
        assert.equal(await saving, false);
        assert.deepEqual([sent.length, pageReads, state.activeCellInput, input.value], [2, 0, input, 'typed']);
        assert.match(status(), /has changed since it was shown/);
        (await import(modules + 'edit.js')).cancelCellEdit();
    }
});

test('typed text outlives Reload, and is held to the row loaded by it', async () => {
    answers = [changed(5)];
    const saving = WAYS['the cell editor']();
    await asked();
    const input = state.activeCellInput;
    stored = { rows: [[2, 2, 'two', 20], [1, 1, 'other', 11]], dataVersion: 'v2' };
    reload();
    assert.equal(await saving, false);
    assert.equal(input.value, 'typed');
    assert.equal(state.editingCellInfo?.rowId, 1);
    assert.deepEqual([state.editingCellInfo.rowIdx, state.editingCellInfo.originalValue], [1, 'other']);
    await (await import(modules + 'edit.js')).saveCellEdit();
    assert.deepEqual(sent.map(({ args }) => args), [['people', 1, 'note', 'typed'], ['people', 1, 'note', 'typed']]);
    assert.equal(sent[1].page.readAt, 'v2');
    assert.deepEqual(state.gridData[1][2], 'typed');
});

test('the question taking the focus from the cell editor stores nothing, however fast it is answered', async () => {
    const { cancelCellEdit, onCellInputBlur } = await import(modules + 'edit.js');
    for (const answer of [reload, () => doc.dispatchKeydown('Escape')]) {
        sent = [];
        answers = [changed(5), changed(6)];
        const saving = WAYS['the cell editor']();
        await asked();
        const input = state.activeCellInput;
        onCellInputBlur();
        answer();
        assert.equal(await saving, false);
        await settle(150);
        assert.deepEqual([sent.length, isAsking(), state.activeCellInput === input, input.value], [1, false, true, 'typed']);
        cancelCellEdit();
    }
});

test('a change asked for twice asks one question and is made once', async () => {
    answers = [changed(5)];
    const crud = await import(modules + 'crud.js');
    const first = WAYS['the delete dialog']();
    const second = crud.submitDelete();
    await asked();
    const third = crud.submitDelete();
    goOn();
    await Promise.all([first, second, third]);
    assert.deepEqual(sent.map(({ page }) => page.anyway), [undefined, 5]);
});

test('after "Go on anyway" the grid shows what the question was about, and the next edit is held to that', async () => {
    const { shownRowAt } = await import(modules + 'shown-rows.js');
    answers = [changed(5)];
    const saving = WAYS['the cell editor']();
    await asked();
    stored = { rows: [[1, 1, 'typed', 11], [2, 2, 'two', 20]], dataVersion: 'v2' };
    goOn();
    assert.equal(await saving, true);
    const told = status();
    assert.match(told, /^Cell updated/);
    await settle(5);
    assert.deepEqual([state.gridData[0], shownRowAt(0).readAt, status()], [[1, 1, 'typed', 11], 'v2', told]);

    // The next edit sent at once: what it says while it is on its way does not outlast it.
    answers = [changed(6)];
    const again = (await inline('again')).saveCellEdit();
    await asked();
    const { fetchTableData } = backendApi;
    backendApi.fetchTableData = async (...args: unknown[]) => { await settle(20); return fetchTableData(...args); };
    answers = [() => undefined, () => settle(5)];
    goOn();
    await again;
    const next = (await inline('next')).saveCellEdit();
    await settle(1);
    assert.match(status(), /^Updating/);
    await next;
    await settle(40);
    backendApi.fetchTableData = fetchTableData;
    assert.doesNotMatch(status(), /^Updating/);
});

test('a change behind one that has a question open does not wait for its answer', async () => {
    const { changeShownRows, shownRowsOf } = await import(modules + 'shown-rows.js');
    let askNow!: () => void;
    const ready = new Promise<void>(resolve => { askNow = resolve; });
    const replacing = changeShownRows(shownRowsOf([1]), async () => {
        await ready;
        return modals.confirmDestructiveAction({ title: 'Replace', message: 'It is large.', confirmLabel: 'Replace' });
    }, 'does it');
    let rows: unknown;
    const deleting = changeShownRows(shownRowsOf([2]), async (page: any) => { rows = await shownInRequest(page); }, 'does it');
    await settle(20);
    assert.equal(rows, undefined, 'it waits for what the first one writes');
    askNow();
    await asked();
    for (let wait = 0; wait < 50 && rows === undefined; wait++) await settle(5);
    assert.ok(rows, 'still waiting behind an open question');
    await deleting;
    doc.dispatchKeydown('Escape');
    assert.equal(await replacing, false);
});

test('nor for ever behind one that is not answered', async (t) => {
    const { changeShownRows, shownRowsOf } = await import(modules + 'shown-rows.js');
    const { now } = Date;
    let answer!: () => void;
    const first = changeShownRows(shownRowsOf([1]), () => new Promise<void>(resolve => { answer = resolve; }), 'does it');
    let rows: unknown;
    const second = changeShownRows(shownRowsOf([2]), async (page: any) => { rows = await shownInRequest(page); }, 'does it');
    await settle(20);
    assert.equal(rows, undefined);
    t.after(() => { Date.now = now; });
    Date.now = () => now() + 60_000;
    for (let wait = 0; wait < 50 && rows === undefined; wait++) await settle(5);
    Date.now = now;
    answer();
    await Promise.all([first, second]);
    assert.ok(rows, 'still waiting');
});

test('two changes on their way ask one after the other', async () => {
    const { changeShownRows, shownRowsOf } = await import(modules + 'shown-rows.js');
    const made: number[] = [];
    const run = (id: number) => changeShownRows(shownRowsOf([id]), async (page: any) => { if (page.anyway === undefined) changed(id)(); made.push(id); }, 'does it');
    const both = [run(1), run(2)];
    await asked();
    goOn();
    await both[0];
    assert.deepEqual(made, [1]);
    await asked();
    goOn();
    await both[1];
    assert.deepEqual(made, [1, 2]);
});

test('another database in front ends the question with nothing done', async () => {
    answers = [changed(5)];
    const done = WAYS['the delete dialog']();
    await asked();
    state.dbId = 'db-b';
    state.connectionGeneration++;
    modals.closeAllModals();
    await done;
    assert.deepEqual([sent.length, pageReads], [1, 0]);
    // The same when it changed without the dialog closing.
    state.dbId = 'db-a';
    answers = [changed(6)];
    const again = WAYS['the delete key']();
    await asked();
    state.dbId = 'db-b';
    goOn();
    await again;
    assert.deepEqual([sent.length, pageReads], [2, 0]);
});

test('another table opened meanwhile is not loaded again, nor its selection dropped', async () => {
    answers = [changed(5)];
    const done = WAYS['the delete key']();
    await asked();
    state.selectedTable = 'notes';
    state.selectedRowIds = new Set([2]);
    reload();
    await done;
    assert.deepEqual([sent.length, pageReads, [...state.selectedRowIds]], [1, 0, [2]]);
});

test('a row selected on another page is held to what that page showed', async () => {
    const { shownRowsOf } = await import(modules + 'shown-rows.js');
    state.selectedRowIds = new Set([1, 2]);
    stored = { rows: [[3, 3, 'three', 30], [4, 4, 'four', 40]], dataVersion: 'v2' };
    assert.equal(await grid.loadTableData(false), true);
    state.selectedRowIds.add(3);
    const page = shownRowsOf([1, 3, 9]);
    assert.equal(page.readAt, null, 'the later page says nothing about the earlier one');
    const int = (value: number) => [TAG.INTEGER, value];
    assert.deepEqual(shownNow(page), [[1, int(1), [TAG.TEXT, 'one'], int(10)], [3, int(3), [TAG.TEXT, 'three'], int(30)], [9]]);
    assert.equal(shownRowsOf([1]).readAt, 'v1');
    assert.equal(shownRowsOf([3]).readAt, 'v2');
    // Shown again, it is the row this page shows; deselected, it is forgotten.
    state.selectedRowIds = new Set([2]);
    stored = { rows: [[1, 1, 'newer', 10]], dataVersion: 'v3' };
    await grid.loadTableData(false);
    assert.equal(shownRowsOf([1]).readAt, 'v3');
    assert.deepEqual([...state.selectedRowsShown.keys()], ['2']);
});

test('a row selected before the table got other columns is held to the ones it was shown with', async () => {
    const { shownRowsOf } = await import(modules + 'shown-rows.js');
    state.selectedRowIds = new Set([1]);
    state.gridData[0][1] = 2 ** 60;
    state.gridExactIntegerTexts = { 0: { 1: '1152921504606846977' } };
    state.gridOversizedCells = { 0: { 3: {} } };
    const [id, note, twice] = state.tableColumns;
    state.tableColumns = [note, { name: 'added', type: 'TEXT' }, id, twice];
    stored = { rows: [[3, 'three', 'new', 3, 30]], dataVersion: 'v2' };
    assert.equal(await grid.loadTableData(false), true);
    const page = shownRowsOf([1, 3]);
    assert.deepEqual(page.shown().columns, ['note', 'added', 'id', 'twice']);
    const [before, now] = shownNow(page);
    assert.deepEqual([before.length, before[1], before[2], before[4]], [5, [TAG.TEXT, 'one'], 0, 0]);
    assert.ok(JSON.stringify(before[3]).includes('1152921504606846977'));
    assert.deepEqual(now.slice(1, 3), [[TAG.TEXT, 'three'], [TAG.TEXT, 'new']]);
});

test('a row selected in a table whose columns were all replaced since cannot be compared', async () => {
    const { shownRowsOf } = await import(modules + 'shown-rows.js');
    state.selectedRowIds = new Set([1]);
    state.tableColumns = [{ ...state.tableColumns[0], isPrimaryKey: true }, ...state.tableColumns.slice(1)];
    state.gridSource = { ...state.gridSource, columns: state.tableColumns };
    const [id] = state.tableColumns;
    state.tableColumns = [id, { name: 'other', type: 'TEXT' }];
    stored = { rows: [[3, 3, 'three']], dataVersion: 'v2' };
    assert.equal(await grid.loadTableData(false), true);
    assert.deepEqual(shownNow(shownRowsOf([1])), [[1]], 'asked about, as a row the page does not have');
});

test('an edit keeps for its undo only rows the grid still shows as they were read', async () => {
    const { shownRowAt, shownRowsOf } = await import(modules + 'shown-rows.js');
    const opened = shownRowAt(0);
    assert.ok(opened.keep().shown().rows.includes('"one"'));
    // The user undid something, and the page is about to read the row again.
    state.isRefreshingContent = true;
    assert.equal(opened.keep(), null);
    state.isRefreshingContent = false;
    state.gridData = state.gridData.map((row: unknown[]) => [...row]);
    assert.equal(opened.keep(), null, 'read again since');
    assert.ok(shownRowsOf([1, 2]).keep());
    assert.equal(shownRowsOf([1, 99]).keep(), null, 'a row the page does not have');
});

test('what the user wrote is what the page shows, and what followed from it is not known', async () => {
    const { shownRowsOf } = await import(modules + 'shown-rows.js');
    const typed = [TAG.TEXT, 'typed'];
    await WAYS['the cell editor']();
    const row = shownNow(shownRowsOf([1]))[0];
    assert.deepEqual(row, [1, [TAG.INTEGER, 1], typed, 0], 'the generated column was computed from the old value');
    // What a file put in a cell, or a JSON merge, left there is shown by the next page only.
    state.gridData[1][2] = '{"a":1}';
    const { noteRowWritten } = await import(modules + 'data-utils.js');
    noteRowWritten(1, 1, false);
    assert.deepEqual(shownNow(shownRowsOf([2]))[0].slice(0, 3), [2, [TAG.INTEGER, 2], 0]);
    state.gridData[1] = [2, 2, 'two', 20];
    assert.deepEqual(shownNow(shownRowsOf([2]))[0][3], [TAG.INTEGER, 20]);
    // The page is read again: all of it is known.
    await grid.loadTableData(false);
    assert.notEqual(shownNow(shownRowsOf([1]))[0][3], 0);
});

test('the same cells changed again after a failed reload go by what the user wrote', async () => {
    const { fetchTableData } = backendApi;
    backendApi.fetchTableData = async () => { throw new Error('disk I/O error'); };
    await WAYS['clearing cells']();
    backendApi.fetchTableData = fetchTableData;
    const cleared = state.gridData[0][2];
    assert.notEqual(cleared, 'one');
    const { clearSelectedCellValues } = await import(modules + 'clipboard.js');
    state.selectedCells = [{ rowIdx: 0, colIdx: 1, rowId: 1, value: cleared }];
    let row: any[] = [];
    answers = [async () => { [row] = await shownInRequest(sent.at(-1)!.page); }];
    await clearSelectedCellValues();
    assert.equal(sent.length, 2);
    assert.equal(sent[1].page.readAt, 'v1');
    assert.deepEqual(row.slice(1), [[TAG.INTEGER, 1], cleared === null ? [TAG.NULL] : [TAG.TEXT, cleared], 0]);
});

test('a change asked for behind another one goes by what that one wrote', async () => {
    // The host and an engine whose file moved: each change is refused once for its shown rows.
    const requests: Array<[string, any]> = [];
    let finishEdit!: () => void;
    const editMade = new Promise<void>(resolve => { finishEdit = resolve; });
    const engine = (name: string, page: any) => sendHeldToPage(page, async request => {
        requests.push([name, request.rows && JSON.parse(request.rows)[0]]);
        if (request.rows === undefined) throw new ShownRowsNeededError();
        if (name === 'edit') await editMade;
    });
    backendApi.updateCell = async (_t: string, rowId: unknown, _c: string, _v: unknown, _o: unknown, { page }: any) => { await engine('edit', page); return rowId; };
    backendApi.deleteRows = (_t: string, _ids: unknown, page: any) => engine('delete', page);
    const editing = WAYS['the cell editor']();
    while (requests.length < 2) await settle(1);
    const deleting = WAYS['the delete key']();
    while (requests.length < 3) await settle(1);
    await settle(5);
    assert.deepEqual(requests.map(([name]) => name), ['edit', 'edit', 'delete'], 'the delete waits for the edit');
    finishEdit();
    await Promise.all([editing, deleting]);
    assert.deepEqual(requests[1][1][2], [TAG.TEXT, 'one']);
    assert.deepEqual([requests[3][0], requests[3][1][2]], ['delete', [TAG.TEXT, 'typed']]);
});

test.after(() => uninstallFakeDom());
