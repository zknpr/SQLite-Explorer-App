import './vscode_mock_setup';

/**
 * An operation belongs to the database it began in. The desktop keeps several
 * open, and the user can put another in front while one still answers: every
 * later call of the operation goes to its own database, and its answer changes
 * nothing of the other one's page, whose tables, row ids and generations may be
 * the same.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createDeferred } from './helpers/deferred';
import { DEFAULT_MAX_CELL_EDIT_BYTES } from '../../src/core/cell-edit-policy';

const modules = '../../core/ui/modules/';
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

describe('the calls of one operation', () => {
    /** Two open databases, and the calls the host was sent with the database it would have taken each to. */
    async function twoDatabases(answers: Record<string, (args: unknown[]) => unknown>) {
        const { backendApi, initDesktopApi } = await import(modules + 'desktop-api.js');
        const { state } = await import(modules + 'state.js');
        state.dbId = 'db-a';
        const calls: Array<[method: string, database: string | null]> = [];
        const host = {
            active: 'db-a',
            activeDatabaseId: () => host.active,
            listDatabases: () => [{ dbId: 'db-a', name: 'a.db' }, { dbId: 'db-b', name: 'b.db' }],
            invoke: async (method: string, args: unknown[], dbId?: string | null) => {
                calls.push([method, dbId === undefined ? host.active : dbId]);
                return answers[method]?.(args) ?? { ok: true };
            }
        };
        initDesktopApi(host as never);
        const switchTo = (dbId: string) => { host.active = state.dbId = dbId; };
        return { backendApi: backendApi as any, switchTo, calls };
    }

    afterEach(async () => {
        const { state } = await import(modules + 'state.js');
        state.dbId = null;
    });

    it('takes a cell edit to the database it was typed in when another is in front by its second call', async () => {
        const metadata = createDeferred<unknown>();
        const { backendApi, switchTo, calls } = await twoDatabases({ getCellMetadata: () => metadata.promise, updateCell: () => 1 });
        const edit = backendApi.updateCell('people', 1, 'name', 'new', 'old');
        switchTo('db-b');
        metadata.resolve({ storageClass: 'text', byteLength: 3 });
        await edit;
        assert.deepEqual(calls, [['getCellMetadata', 'db-a'], ['updateCell', 'db-a']]);
    });

    it('does not ask about a large value, a column or a view of a database that is not in front', async () => {
        const answer = createDeferred<void>();
        const { backendApi, switchTo, calls } = await twoDatabases({
            getCellMetadata: async () => { await answer.promise; return { storageClass: 'text', byteLength: DEFAULT_MAX_CELL_EDIT_BYTES + 1 }; },
            findDependentIndexes: async () => { await answer.promise; return []; },
            getViewDefinition: async () => { await answer.promise; return { sql: 'CREATE VIEW v AS SELECT 1', triggers: [{ identifier: 't', sql: 'CREATE TRIGGER t' }] }; }
        });
        // No document here: asking would fail with another error.
        const edit = backendApi.updateCell('people', 1, 'name', 'new', 'old');
        const columns = backendApi.deleteColumns('people', ['note']);
        const editView = backendApi.editView('v', 'SELECT 2', false);
        const dropView = backendApi.dropView('v');
        switchTo('db-b');
        answer.resolve();
        await assert.rejects(edit, /^Error: Replacing the large value cancelled: it has to be confirmed in a\.db/);
        for (const [pending, operation] of [[columns, 'Drop column'], [editView, 'Edit view'], [dropView, 'Drop view']] as const) {
            assert.deepEqual(await pending, {
                cancelled: true,
                message: operation + ' cancelled: it has to be confirmed in a.db, and another database is in front'
            });
        }
        assert.deepEqual(calls.map(([method]) => method), ['getCellMetadata', 'findDependentIndexes', 'getViewDefinition', 'getViewDefinition']);
    });

    it('reads and closes a cell session in the database that opened it', async () => {
        const { backendApi, switchTo, calls } = await twoDatabases({ openCellReadSession: () => ({ sessionId: 's-1' }) });
        await backendApi.openCellReadSession({ table: 'people', rowId: 1, column: 'name' });
        switchTo('db-b');
        await backendApi.readCellChunk('s-1', 0, 10);
        await backendApi.closeCellReadSession('s-1');
        assert.deepEqual(calls, [['openCellReadSession', 'db-a'], ['readCellChunk', 'db-a'], ['closeCellReadSession', 'db-a']]);
    });
});

describe('an answer that comes after another database was put in front', () => {
    const elements = new Map<string, any>();
    const restore: Array<() => void> = [];
    let state: any;
    let backendApi: any;

    const element = () => {
        const classes = new Set<string>();
        return {
            style: {}, dataset: {}, textContent: '', innerHTML: '', value: '', disabled: false, title: '', isConnected: true, children: [],
            classList: { add: (n: string) => classes.add(n), remove: (n: string) => classes.delete(n), contains: (n: string) => classes.has(n), toggle: () => false },
            setAttribute() {}, removeAttribute() {}, addEventListener() {}, removeEventListener() {}, appendChild() {}, replaceChildren() {}, focus() {}, remove() {},
            querySelector: () => null, querySelectorAll: () => [], closest: () => null, matches: () => false
        } as any;
    };
    const status = () => elements.get('statusText')?.textContent;
    const page = () => structuredClone({ grid: state.gridData, selected: [...state.selectedRowIds], pinned: [...state.pinnedRowIds], cells: state.selectedCells });

    /** What the switch leaves: the other database's own table of the same name, with the same row ids. */
    function putOtherInFront() {
        Object.assign(state, {
            dbId: 'db-b', editingCellInfo: null, activeCellInput: null, isSavingCell: false, cellPreviewInfo: null,
            gridData: [[1, 'b-one'], [2, 'b-two']], selectedCells: [{ rowIdx: 1, colIdx: 0, rowId: 2, value: 'b-two' }],
            selectedRowIds: new Set([1]), pinnedRowIds: new Set([1])
        });
        return page();
    }

    function stub(name: string, answer: (...args: any[]) => unknown) {
        const original = backendApi[name];
        restore.push(() => { backendApi[name] = original; });
        backendApi[name] = answer;
    }

    beforeEach(async () => {
        ({ state } = await import(modules + 'state.js'));
        ({ backendApi } = await import(modules + 'api.js'));
        elements.clear();
        (globalThis as any).document = {
            getElementById: (id: string) => {
                if (id === 'gridContainer') return null;
                if (!elements.has(id)) elements.set(id, element());
                return elements.get(id);
            },
            querySelector: () => null, querySelectorAll: () => [], createElement: element
        };
        Object.assign(state, {
            dbId: 'db-a', isDbConnected: true, isReadOnly: false, connectionGeneration: 1, contentGeneration: 1,
            selectedTable: 'people', renderedTable: 'people', selectedTableType: 'table', selectedTableIdentity: null,
            tableColumns: [{ name: 'name', type: 'TEXT', notnull: 0 }], columnFilters: {}, filterQuery: '',
            gridData: [[1, 'a-one'], [2, 'a-two']], gridExactIntegerTexts: {}, gridOversizedCells: {}, gridReadOnlyRowReasons: {},
            selectedCells: [{ rowIdx: 0, colIdx: 0, rowId: 1, value: 'a-one' }], selectedRowIds: new Set(), pinnedRowIds: new Set(),
            lastSelectedCell: null, isSavingCell: false, editingCellInfo: null, activeCellInput: null
        });
        const original = backendApi.databaseName;
        restore.push(() => { backendApi.databaseName = original; });
        backendApi.databaseName = (dbId: string) => ({ 'db-a': 'a.db', 'db-b': 'b.db' })[dbId];
        for (const read of ['fetchTableData', 'fetchTableCount']) stub(read, async () => assert.fail('the other database was read again'));
    });

    afterEach(() => {
        for (const undo of restore.splice(0)) undo();
        Object.assign(state, {
            dbId: null, isDbConnected: false, selectedTable: null, renderedTable: null, tableColumns: [], gridData: [], selectedCells: [],
            selectedRowIds: new Set(), pinnedRowIds: new Set(), editingCellInfo: null, activeCellInput: null, isSavingCell: false,
            cellPreviewInfo: null, connectionGeneration: 0, contentGeneration: 0
        });
        delete (globalThis as any).document;
    });

    for (const [how, finish, expected] of [
        ['stored', (update: any) => update.resolve(7), 'people.name updated in a.db - save it there'],
        ['refused', (update: any) => update.reject(new Error('CHECK constraint failed')), 'Save failed for a.db, people.name: CHECK constraint failed. Typed text: "typed"']
    ] as const) {
        it('leaves the other grid as it is when a cell edit was ' + how + ', and names the database', async () => {
            const { saveCellEdit } = await import(modules + 'edit.js');
            const update = createDeferred<unknown>();
            stub('updateCell', () => update.promise);
            state.activeCellInput = Object.assign(element(), { value: 'typed' });
            state.editingCellInfo = { rowIdx: 0, colIdx: 0, rowId: 1, columnName: 'name', originalValue: 'a-one', originalText: 'a-one', table: 'people' };
            const saving = saveCellEdit();
            await settle();
            const other = putOtherInFront();
            finish(update);
            await saving;
            assert.deepEqual(page(), other);
            assert.equal(status(), expected);
        });
    }

    it('leaves the other grid as it is when selected cells were cleared', async () => {
        const { clearSelectedCellValues } = await import(modules + 'clipboard.js');
        const update = createDeferred<unknown>();
        stub('updateCellBatch', () => update.promise);
        const clearing = clearSelectedCellValues();
        await settle();
        const other = putOtherInFront();
        update.resolve([{ rowId: 1, newRowId: 1, columnName: 'name' }]);
        await clearing;
        assert.deepEqual(page(), other);
        assert.match(status(), /done in a\.db - save it there$/);
    });

    it('says where a clear of selected cells was refused', async () => {
        const { clearSelectedCellValues } = await import(modules + 'clipboard.js');
        const update = createDeferred<unknown>();
        stub('updateCellBatch', () => update.promise);
        const clearing = clearSelectedCellValues();
        await settle();
        const other = putOtherInFront();
        update.reject(new Error('NOT NULL constraint failed'));
        await clearing;
        assert.deepEqual(page(), other);
        assert.equal(status(), 'Clear failed for a.db, people: NOT NULL constraint failed');
    });

    it('keeps the row count of the other database\'s table when rows were deleted', async () => {
        const { submitDelete } = await import(modules + 'crud.js');
        const counts = await import(modules + 'count-cache.js');
        const deletion = createDeferred<unknown>();
        stub('deleteRows', () => deletion.promise);
        state.selectedRowIds = new Set([1, 2]);
        const deleting = submitDelete();
        await settle();
        const other = putOtherInFront();
        counts.invalidateAllCounts();
        const people = counts.buildCountIdentity('people', [], undefined, ['name']);
        counts.prepareCountStore(people)({ count: 2, isExact: true });
        deletion.resolve({ ok: true });
        await deleting;
        assert.deepEqual(page(), other);
        assert.deepEqual(counts.getCachedCount(people), { count: 2, isExact: true });
        counts.invalidateAllCounts();
    });

    it('does not take a view of the same name off the other database', async () => {
        const { dropViewFromSidebar } = await import(modules + 'views.js');
        const drop = createDeferred<unknown>();
        stub('dropView', () => drop.promise);
        stub('fetchSchema', async () => assert.fail('the other database was read again'));
        Object.assign(state, { selectedTable: 'people', selectedTableType: 'view' });
        const dropping = dropViewFromSidebar('people');
        await settle();
        const other = putOtherInFront();
        drop.resolve({ ok: true });
        await dropping;
        assert.equal(state.selectedTable, 'people');
        assert.deepEqual(page(), other);
        assert.equal(status(), 'View "people" dropped in a.db - save it there');
    });
});
