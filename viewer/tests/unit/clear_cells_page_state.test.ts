import './vscode_mock_setup';

/**
 * What the page holds between a clear (the Delete key) and its reload: the
 * cleared values, the identities of rows whose key was cleared, and the row
 * selection and pins that name them.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert';

const stateModulePath = '../../core/ui/modules/state.js';
const apiModulePath = '../../core/ui/modules/api.js';
const dataUtilsModulePath = '../../core/ui/modules/data-utils.js';
const clipboardModulePath = '../../core/ui/modules/clipboard.js';

type Outcome = { rowId: any; newRowId?: any; columnName: string };
interface Scenario {
    columns: string[];
    grid: any[][];
    cells: Array<[row: number, column: number]>;
    outcomes: (updates: any[]) => Outcome[];
    selected?: any[];
    pinned?: any[];
    exact?: Record<number, Record<number, string>>;
    /** What else happens to the page while the clear is on its way. */
    meanwhile?: (state: any) => void;
}

const pageState = (state: any) => structuredClone({
    grid: state.gridData.map((row: any[]) => [...row]), exact: state.gridExactIntegerTexts,
    selected: [...state.selectedRowIds].sort(), pinned: [...state.pinnedRowIds].sort(), cells: state.selectedCells
});

async function arrange(scenario: Scenario) {
    const { state } = await import(stateModulePath);
    Object.assign(state, {
        dbId: null, isDbConnected: true, isReadOnly: false, selectedTable: 't', renderedTable: 't', selectedTableType: 'table',
        selectedTableIdentity: null, currentPageIndex: 0, rowsPerPage: 500, columnFilters: {}, filterQuery: '', editingCellInfo: null,
        tableColumns: scenario.columns.map(name => ({ name, type: 'TEXT', notnull: 0 })),
        gridData: scenario.grid, gridExactIntegerTexts: scenario.exact ?? {}, gridOversizedCells: {}, gridReadOnlyRowReasons: {},
        selectedCells: scenario.cells.map(([rowIdx, colIdx]) => ({ rowIdx, colIdx, rowId: scenario.grid[rowIdx][0], value: scenario.grid[rowIdx][colIdx + 1] })),
        selectedRowIds: new Set(scenario.selected ?? []), pinnedRowIds: new Set(scenario.pinned ?? []), lastSelectedCell: null
    });
    state.selectedColumns.clear();
    return state;
}

/** Clears the scenario's cells; answers what `look` saw of the page when the reload first asked for its rows. */
async function clear<T = ReturnType<typeof pageState>>(scenario: Scenario, look: (state: any) => T = pageState as any): Promise<T> {
    const state = await arrange(scenario);
    const { backendApi } = await import(apiModulePath);
    const { clearSelectedCellValues } = await import(clipboardModulePath);
    const originals = { updateCellBatch: backendApi.updateCellBatch, fetchTableCount: backendApi.fetchTableCount, fetchTableData: backendApi.fetchTableData };
    let atReload: { seen: T } | undefined;
    backendApi.updateCellBatch = async (_table: string, updates: any[]) => {
        scenario.meanwhile?.(state);
        return scenario.outcomes(updates);
    };
    backendApi.fetchTableCount = async () => { atReload ??= { seen: look(state) }; return 0; };
    backendApi.fetchTableData = async () => { atReload ??= { seen: look(state) }; return { rows: [] }; };
    try {
        await clearSelectedCellValues();
    } finally {
        Object.assign(backendApi, originals);
    }
    assert.ok(atReload, 'the clear did not reload the page');
    return atReload.seen;
}

/** The rows' identities as an engine answers them: `to` for a row whose key moved. */
const answering = (to: Record<string, any>) => (updates: any[]): Outcome[] =>
    updates.map(({ rowId, column }) => ({ rowId, newRowId: to[rowId] ?? rowId, columnName: column }));

describe('the page after a clear, before its reload', () => {
    beforeEach(() => {
        const elements: Record<string, any> = Object.fromEntries(
            ['pageIndicator', 'btnFirst', 'btnPrev', 'btnNext', 'btnLast', 'statusText', 'filterMatchCounter'].map(id => [id, { textContent: '' }])
        );
        (globalThis as any).document = { getElementById: (id: string) => elements[id] ?? null, querySelector: () => null, querySelectorAll: () => [] };
    });
    afterEach(async () => {
        delete (globalThis as any).document;
        await arrange({ columns: [], grid: [], cells: [], outcomes: () => [] });
        const { state } = await import(stateModulePath);
        Object.assign(state, { selectedTable: null, renderedTable: null, isDbConnected: false });
    });

    it('shows the cleared values of a row whose key the clear moved', async () => {
        const page = await clear({
            columns: ['key', 'value'], grid: [['pk:a', 'a', 'one'], ['pk:b', 'b', 'two']], cells: [[0, 0], [0, 1]],
            outcomes: answering({ 'pk:a': 'pk:null' }), selected: ['pk:a'], pinned: ['pk:a', 'pk:b']
        });
        assert.deepStrictEqual(page.grid, [['pk:null', null, null], ['pk:b', 'b', 'two']]);
        assert.deepStrictEqual([page.selected, page.pinned], [['pk:null'], ['pk:b', 'pk:null']]);
    });

    it('shows them when the page was reloaded under the new identity meanwhile', async () => {
        const page = await clear({
            columns: ['key', 'value'], grid: [['pk:a', 'a', 'one'], ['pk:b', 'b', 'two']], cells: [[0, 1], [0, 0]],
            outcomes: answering({ 'pk:a': 'pk:null' }),
            meanwhile: (state) => { state.gridData = [['pk:b', 'b', 'two'], ['pk:null', 'a', 'one']]; }
        });
        assert.deepStrictEqual(page.grid, [['pk:b', 'b', 'two'], ['pk:null', null, null]]);
    });

    it('keeps both rows selected and pinned when one takes the identity the other gave up', async () => {
        const page = await clear({
            columns: ['a', 'b'], grid: [['pk:x,y', 'x', 'y'], ['pk:x,', 'x', '']], cells: [[0, 1], [1, 0]],
            outcomes: answering({ 'pk:x,y': 'pk:x,', 'pk:x,': 'pk:,' }), selected: ['pk:x,y', 'pk:x,'], pinned: ['pk:x,y', 'pk:x,']
        });
        assert.deepStrictEqual(page.grid.map((row: any[]) => row[0]), ['pk:x,', 'pk:,']);
        assert.deepStrictEqual([page.selected, page.pinned], [['pk:,', 'pk:x,'], ['pk:,', 'pk:x,']]);
        assert.deepStrictEqual(page.cells.map((cell: any) => cell.rowId), ['pk:x,', 'pk:,']);
    });

    it('drops the exact integer text a cleared cell was shown by', async () => {
        const page = await clear({
            columns: ['n', 'm'], grid: [[1, 9007199254740992, 9007199254740992]], cells: [[0, 0]], outcomes: answering({}),
            exact: { 0: { 1: '9007199254740993', 2: '9007199254740993' } }
        });
        assert.deepStrictEqual([page.grid, page.exact], [[[1, null, 9007199254740992]], { 0: { 2: '9007199254740993' } }]);
    });

    it('leaves the page alone when another table is open by then', async () => {
        const { state } = await import(stateModulePath);
        const grid = [[1, 'one']];
        await assert.rejects(clear({
            columns: ['value'], grid, cells: [[0, 0]], outcomes: answering({ 1: 2 }), selected: [1],
            meanwhile: () => { state.selectedTable = 'other'; }
        }), /did not reload/);
        assert.deepStrictEqual([grid, [...state.selectedRowIds]], [[[1, 'one']], [1]]);
    });

    it('reads each row\'s identity a fixed number of times, however many of its cells are cleared', async () => {
        const reads = async (rows: number, columns: number) => {
            let count = 0;
            const grid = Array.from({ length: rows }, (_, r) => {
                const row: any[] = [null, ...Array.from({ length: columns }, () => 'v')];
                Object.defineProperty(row, 0, { enumerable: true, configurable: true, get() { count++; return r + 1; } });
                return row;
            });
            const cells = grid.flatMap((_, r) => Array.from({ length: columns }, (_, c) => [r, c] as [number, number]));
            return clear({
                columns: Array.from({ length: columns }, (_, c) => 'c' + c), grid, cells, outcomes: answering({}), meanwhile: () => { count = 0; }
            }, () => {
                assert.strictEqual(grid[rows - 1][columns], null);
                return count;
            });
        };
        // Under the number of cells a clear asks about first.
        const one = await reads(100, 1);
        assert.ok(one <= 100 * 2, one + ' reads for 100 rows');
        assert.equal(await reads(100, 8), one);
    });

    it('leaves what looking up each cell on its own left, and the moved rows\' values besides', async () => {
        const { remapDisplayedRowIdentity, resolveDisplayedCell } = await import(dataUtilsModulePath);
        let seed = 11;
        const pick = (n: number) => {
            seed = (seed + 0x6D2B79F5) | 0;
            let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) % n;
        };
        let moved = 0;
        for (let round = 0; round < 400; round++) {
            const columns = Array.from({ length: 1 + pick(4) }, (_, c) => 'c' + c);
            const grid = Array.from({ length: 1 + pick(8) }, (_, r) => [pick(2) ? r + 1 : 'pk:' + r, ...columns.map((_, c) => 'v' + r + c)]);
            const cells = grid.flatMap((_, r) => columns.map((_, c) => [r, c] as [number, number])).filter(() => pick(3) > 0);
            if (cells.length === 0) continue;
            if (pick(2)) cells.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
            const to: Record<string, any> = {};
            if (pick(2)) for (const [rowId] of grid) if (pick(2)) to[rowId as string] = 'new:' + rowId;
            const reload = pick(3);
            const scenario = (): Scenario => ({
                columns, grid: structuredClone(grid), cells, outcomes: answering(to),
                selected: grid.filter((_, r) => r % 2 === 0).map(row => row[0]), pinned: grid.filter((_, r) => r % 3 === 0).map(row => row[0]),
                meanwhile: (state) => {
                    if (reload === 1) state.gridData = structuredClone(grid).reverse();
                    if (reload === 2) state.gridData = structuredClone(grid).slice(1).map(([rowId, ...values]) => [to[rowId as string] ?? rowId, ...values]);
                }
            });
            const got = await clear(scenario());

            const { outcomes, meanwhile, ...rest } = scenario();
            const state = await arrange({ ...rest, outcomes });
            const updates = cells.map(([r, c]) => ({ rowId: grid[r][0], column: columns[c] }));
            meanwhile!(state);
            for (const outcome of outcomes(updates)) {
                const cell = resolveDisplayedCell('t', outcome.rowId, outcome.columnName) ?? resolveDisplayedCell('t', outcome.newRowId, outcome.columnName);
                remapDisplayedRowIdentity('t', outcome.rowId, outcome.newRowId, cell);
            }
            for (const { rowId, column } of updates) {
                const cell = resolveDisplayedCell('t', to[rowId as string] ?? rowId, column);
                if (cell) state.gridData[cell.rowIdx][cell.colIdx + 1] = null;
                if (to[rowId as string]) moved++;
            }
            const want = pageState(state);
            // A selection whose identities all held is done with; one with a moved row stays.
            if (!updates.some(({ rowId }) => to[rowId as string])) want.cells = [];
            assert.deepStrictEqual(got, want, 'round ' + round);
        }
        assert.ok(moved > 100, moved + ' cells of moved rows');
    });
});
