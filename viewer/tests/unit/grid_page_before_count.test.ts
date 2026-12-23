import './vscode_mock_setup';

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert';

/**
 * A page whose count is not cached is read before COUNT(*), which can take a
 * scan of the whole table: the rows show first and the load ends there, the
 * count fills the pager when it comes, and a page that proves the count asks
 * for none.
 */
const PAGE = 5;
const elements: Record<string, any> = {};

const countCacheModulePath = '../../core/ui/modules/count-cache.js';

async function harness() {
    // Variable specifiers keep tsc from demanding declarations for the plain-JS modules.
    const load = (name: string) => import(`../../core/ui/modules/${name}.js`);
    const [{ state }, { backendApi }, { keepPageStart, loadTableData }, { invalidateAllCounts }, { goToPage }, { updateStatus }] =
        await Promise.all(['state', 'api', 'grid-data', 'count-cache', 'grid-actions', 'ui'].map(load));
    return { state, backendApi, keepPageStart, loadTableData, invalidateAllCounts, goToPage, updateStatus };
}

/** Lets every settled promise run on. */
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
/** settle, past the timer a count waits by while a load or an edit is under way. */
const settleLate = async () => { await settle(); await new Promise(resolve => setTimeout(resolve, 250)); await settle(); };

describe('a page read before its count', () => {
    let state: any;
    let backendApi: any;
    let loadTableData: any;
    let originals: any;
    /** The requests in the order sent, and how the count and each page are answered. */
    let calls: any[];
    let total: number;
    let countAnswer: () => Promise<any>;
    let pageAnswer: (options: any) => any[][] | Promise<any[][]>;

    beforeEach(async () => {
        for (const id of ['pageIndicator', 'statusText', 'filterMatchCounter']) elements[id] = { textContent: '' };
        for (const id of ['btnFirst', 'btnPrev', 'btnNext', 'btnLast']) elements[id] = { disabled: false };
        (globalThis as any).document = { getElementById: (id: string) => elements[id] ?? null, querySelectorAll: () => [] };
        const loaded = await harness();
        ({ state, backendApi, loadTableData } = loaded);
        loaded.invalidateAllCounts();
        originals = { fetchTableCount: backendApi.fetchTableCount, fetchTableData: backendApi.fetchTableData };
        Object.assign(state, {
            selectedTable: 'items', selectedTableType: 'table', renderedTable: 'items', tableColumns: [{ name: 'v', type: 'TEXT' }],
            currentPageIndex: 2, rowsPerPage: PAGE, pageSize: PAGE, columnFilters: {}, filterQuery: '', sortedColumn: null, sortAscending: true,
            isLoadingData: false, isGridReloading: false, isReadOnly: false, editingCellInfo: null, keysetAnchors: null,
            gridData: [['old']], countStatus: 'ready', totalRecordCount: 0, totalRecordCountIsExact: true, totalPageCount: 9,
            selectedRowIds: new Set(), selectedColumns: new Set(), selectedCells: []
        });
        calls = [];
        total = 48;
        countAnswer = async () => ({ count: total, isExact: true });
        pageAnswer = (options) => Array.from(
            { length: Math.max(0, Math.min(options.limit, total - options.offset)) }, (_, row) => [options.offset + row + 1, 'v']
        );
        backendApi.fetchTableCount = () => { calls.push('count'); return countAnswer(); };
        backendApi.fetchTableData = async (_table: string, options: any) => {
            calls.push(options.keyset ? `${options.keyset.mode} ${options.offset}` : `offset ${options.offset}`);
            const rows = await pageAnswer(options);
            return { rows, keysetAnchors: { first: [rows[0]?.[0]], last: [rows.at(-1)?.[0]] } };
        };
    });

    afterEach(() => {
        Object.assign(backendApi, originals);
        state.selectedTable = null;
        state.gridData = [];
        delete (globalThis as any).document;
    });

    /** The count of the next load stays out until it is answered here. */
    const holdCount = () => {
        const held = { answer: (_count: any): void => {}, fail: (_error: Error): void => {} };
        countAnswer = () => new Promise((resolve, reject) => { held.answer = resolve; held.fail = reject; });
        return held;
    };

    it('shows a later page and ends its load, and the count fills the pager when it comes', async () => {
        const held = holdCount();
        assert.strictEqual(await loadTableData(false), true);
        await settle();
        assert.deepStrictEqual(calls, ['offset 10', 'count']);
        assert.deepStrictEqual(state.gridData.map((row: any[]) => row[0]), [11, 12, 13, 14, 15]);
        assert.strictEqual(state.currentPageIndex, 2);
        assert.strictEqual(state.keysetAnchors.pageIndex, 2);
        assert.strictEqual(state.totalRecordCountIsExact, true, 'the rows are numbered from the page\'s index');
        assert.strictEqual(state.countStatus, 'pending');
        assert.strictEqual(state.isGridReloading, false, 'the user goes on');
        assert.strictEqual(state.isLoadingData, false);
        assert.strictEqual(elements.pageIndicator.textContent, '3 / ?');
        assert.strictEqual(elements.statusText.textContent, '5 records loaded; counting…');
        assert.deepStrictEqual(['btnFirst', 'btnPrev', 'btnNext', 'btnLast'].map(id => elements[id].disabled), [false, false, false, true]);
        const painted = state.gridData;

        held.answer({ count: total, isExact: true });
        await settle();
        assert.strictEqual(state.gridData, painted);
        assert.strictEqual(state.countStatus, 'ready');
        assert.strictEqual(elements.statusText.textContent, '48 records');
        assert.strictEqual(state.isGridReloading, false);
        assert.strictEqual(elements.pageIndicator.textContent, '3 / 10');
        assert.strictEqual(elements.btnPrev.disabled, false);
        assert.strictEqual(state.totalRecordCount, 48);
        assert.deepStrictEqual(calls, ['offset 10', 'count']);
    });

    it('takes the count from a short later page read by OFFSET', async () => {
        state.currentPageIndex = 9;
        assert.strictEqual(await loadTableData(false), true);
        assert.deepStrictEqual(calls, ['offset 45']);
        assert.strictEqual(state.gridData.length, 3);
        assert.strictEqual(state.totalRecordCount, 48);
        assert.strictEqual(state.totalRecordCountIsExact, true);
        assert.strictEqual(elements.pageIndicator.textContent, '10 / 10');
    });

    it('never shows an empty page past the end before the page that replaces it', async () => {
        total = 8;
        let atCount: any;
        countAnswer = async () => { atCount = state.gridData; return { count: total, isExact: true }; };
        assert.strictEqual(await loadTableData(false), true);
        assert.deepStrictEqual(calls, ['offset 10', 'count', 'offset 5']);
        assert.deepStrictEqual(atCount, [['old']]);
        assert.strictEqual(state.gridData.length, 3);
        assert.strictEqual(elements.pageIndicator.textContent, '2 / 2');
    });

    it('checks a page a seek read against the count, and reads it again by OFFSET where they disagree', async () => {
        const anchors = { table: 'items', pageIndex: 2, pageSize: PAGE, first: [11], last: [15] };
        // Rows before the anchor are gone: the seek still fills a page, or falls short of one.
        for (const [remaining, seekRows] of [[12, 5], [14, 3]]) {
            calls = [];
            total = remaining;
            state.currentPageIndex = 2;
            (await harness()).invalidateAllCounts();
            // Another program's write, which nothing told the page of.
            state.keysetAnchors = { ...anchors, rowOrder: (await import(countCacheModulePath)).currentRowOrder() };
            pageAnswer = (options) => Array.from(
                { length: options.keyset ? seekRows : total - options.offset }, (_, row) => [(options.keyset ? 100 : options.offset) + row + 1, 'v']
            );
            assert.strictEqual(await loadTableData(false, true, 'refetch'), true);
            await settle();
            // A page the seek filled was shown, and is read again as a load of its own.
            assert.deepStrictEqual(calls, seekRows === PAGE
                ? ['atOrAfter 10', 'count', 'atOrAfter 10', 'count', 'offset 10']
                : ['atOrAfter 10', 'count', 'offset 10']);
            assert.deepStrictEqual(state.gridData.map((row: any[]) => row[0]), Array.from({ length: total - 10 }, (_, row) => 11 + row));
            assert.strictEqual(state.totalRecordCount, total);
        }
    });

    it('draws a later page again when its count is only a bound, which numbers no row', async () => {
        let painted: any;
        countAnswer = async () => { painted = state.keysetAnchors; return { count: 100, isExact: false }; };
        assert.strictEqual(await loadTableData(false), true);
        await settle();
        assert.deepStrictEqual(calls, ['offset 10', 'count', 'atOrAfter 10']);
        assert.notStrictEqual(state.keysetAnchors, painted);
        assert.strictEqual(state.totalRecordCountIsExact, false);
        assert.strictEqual(elements.pageIndicator.textContent, '≤3 / ≤20');
    });

    it('keeps a painted later page, and its place, when the count fails', async () => {
        countAnswer = async () => { throw new Error('no count'); };
        assert.strictEqual(await loadTableData(false), true);
        await settle();
        assert.strictEqual(state.countStatus, 'unavailable');
        assert.strictEqual(state.currentPageIndex, 2);
        assert.strictEqual(state.gridData[0][0], 11);
        assert.strictEqual(elements.pageIndicator.textContent, '3 / ?');
        assert.match(elements.statusText.textContent, /count unavailable: no count/);
        assert.strictEqual(state.isGridReloading, false);
    });

    it('judges a later page that failed by the count', async () => {
        total = 8;
        const answer = pageAnswer;
        pageAnswer = async (options) => { if (options.offset === 10) throw new Error('no page'); return answer(options); };
        assert.strictEqual(await loadTableData(false), true);
        assert.deepStrictEqual(calls, ['offset 10', 'count', 'offset 5']);

        (await harness()).invalidateAllCounts();
        calls = [];
        total = 48;
        state.currentPageIndex = 2;
        assert.strictEqual(await loadTableData(false), false);
        assert.deepStrictEqual(calls, ['offset 10', 'count']);
        assert.match(state.lastGridLoadError, /no page/);
    });

    it('reads a page again with the table\'s columns when it asked for one the table no longer has', async () => {
        const { getTableInfo } = backendApi;
        const asked: string[][] = [];
        const fetchTableData = backendApi.fetchTableData;
        let names = ['v', 'w'];
        backendApi.getTableInfo = async () => names.map((identifier, ordinal) => ({ ordinal, identifier, declaredType: 'TEXT', isRequired: 0, defaultExpression: null, primaryKeyPosition: 0 }));
        backendApi.fetchTableData = async (table: string, options: any) => {
            asked.push([...options.columns, ...options.filters.map((filter: any) => `filter ${filter.column}`), `by ${options.orderBy}`]);
            const gone = options.columns.find((column: string) => column !== 'rowid' && !names.includes(column));
            if (gone) throw new Error(`no such column: ${gone}`);
            return fetchTableData(table, options);
        };
        try {
            Object.assign(state, {
                tableColumns: [{ name: 'old', type: 'TEXT' }], currentPageIndex: 0, sortedColumn: 'old', columnFilters: { old: 'x' }
            });
            assert.strictEqual(await loadTableData(false), true);
            assert.deepStrictEqual(asked, [['rowid', 'old', 'filter old', 'by old'], ['rowid', 'v', 'w', 'by null']]);
            assert.deepStrictEqual(state.tableColumns.map((column: any) => column.name), ['v', 'w']);
            assert.strictEqual(state.gridData[0][0], 1);
            assert.strictEqual(state.isGridReloading, false);

            // A name the table lists and no statement can ask for: once more, then the refusal is shown.
            asked.length = 0;
            backendApi.fetchTableData = async (_table: string, options: any) => { asked.push(options.columns); throw new Error('no such column: w'); };
            assert.strictEqual(await loadTableData(false), false);
            assert.strictEqual(asked.length, 2);
            assert.match(elements.statusText.textContent, /^Error: no such column: w$/);
            assert.strictEqual(state.isGridReloading, false);
        } finally {
            backendApi.getTableInfo = getTableInfo;
        }
    });

    it('goes one page on while the count is out, and no further', async () => {
        const { goToPage } = await harness();
        const held = holdCount();
        assert.strictEqual(await loadTableData(false), true);
        await settle();
        goToPage(4);
        assert.strictEqual(state.currentPageIndex, 2, 'a page not known to exist');
        goToPage(3, 'next');
        await settle();
        assert.deepStrictEqual(calls, ['offset 10', 'count', 'after 15', 'count']);
        assert.strictEqual(state.gridData[0][0], 16);
        assert.strictEqual(elements.pageIndicator.textContent, '4 / ?');
        held.answer({ count: total, isExact: true });
        await settle();
        assert.strictEqual(elements.pageIndicator.textContent, '4 / 10');
    });

    it('steps back when the page after the shown one is past the end', async () => {
        const { goToPage } = await harness();
        total = 15;
        holdCount();
        assert.strictEqual(await loadTableData(false), true);
        await settle();
        countAnswer = async () => ({ count: total, isExact: true });
        goToPage(3, 'next');
        await settle();
        assert.strictEqual(state.currentPageIndex, 2);
        assert.strictEqual(state.gridData[0][0], 11);
        assert.strictEqual(elements.pageIndicator.textContent, '3 / 3');
    });

    it('leaves the pager to the rows on screen when another table, or another page, took their place', async () => {
        for (const move of [
            () => { state.selectedTable = 'other'; },
            () => { state.dbId = 'another database'; },
            async () => { countAnswer = () => new Promise(() => {}); state.currentPageIndex = 1; await loadTableData(false); }
        ]) {
            (await harness()).invalidateAllCounts();
            Object.assign(state, { selectedTable: 'items', dbId: null, currentPageIndex: 2 });
            const held = holdCount();
            assert.strictEqual(await loadTableData(false), true);
            await settle();
            const { answer } = held;
            await move();
            await settle();
            const pager = elements.pageIndicator.textContent;
            answer({ count: total, isExact: true });
            await settleLate();
            assert.strictEqual(state.countStatus, 'pending');
            assert.strictEqual(elements.pageIndicator.textContent, pager);
        }
        state.dbId = null;
    });

    it('waits with the count while a load is under way, whose failure leaves the rows it is of', async () => {
        const held = holdCount();
        assert.strictEqual(await loadTableData(false), true);
        await settle();
        let fail: (error: Error) => void = () => {};
        const answer = pageAnswer;
        pageAnswer = () => new Promise((_, reject) => { fail = reject; });
        const later = loadTableData(false);
        held.answer({ count: total, isExact: true });
        countAnswer = async () => ({ count: total, isExact: true });
        await settleLate();
        assert.strictEqual(state.countStatus, 'pending');
        fail(new Error('no page'));
        pageAnswer = answer;
        // The count came first, so the failed page is judged by it and fails.
        assert.strictEqual(await later, false);
        await settleLate();
        assert.strictEqual(state.countStatus, 'ready');
        assert.strictEqual(elements.pageIndicator.textContent, '3 / 10');
        assert.match(elements.statusText.textContent, /no page/, 'the later status stays');
    });

    it('reads a page again only once the open editor has closed', async () => {
        const held = holdCount();
        assert.strictEqual(await loadTableData(false), true);
        await settle();
        state.editingCellInfo = { rowIdx: 0, colIdx: 0 };
        total = 8;
        countAnswer = async () => ({ count: total, isExact: true });
        held.answer({ count: total, isExact: true });
        await settleLate();
        assert.deepStrictEqual(calls, ['offset 10', 'count']);
        assert.strictEqual(state.gridData[0][0], 11, 'the edited row stays under its editor');
        state.editingCellInfo = null;
        await settleLate();
        assert.strictEqual(state.gridData[0][0], 6);
        assert.strictEqual(elements.pageIndicator.textContent, '2 / 2');
    });

    it('asks again for a count the host gave up, and never shows it as one', async () => {
        const answers = [{ superseded: true }, { superseded: true }, { count: total, isExact: true }];
        countAnswer = async () => answers.shift();
        assert.strictEqual(await loadTableData(false), true);
        await settle();
        assert.deepStrictEqual(calls, ['offset 10', 'count', 'count', 'count']);
        assert.strictEqual(elements.pageIndicator.textContent, '3 / 10');
        // Under the guard as well: 'last' needs the count before its page.
        (await harness()).invalidateAllCounts();
        calls = [];
        answers.push({ superseded: true }, { count: total, isExact: true });
        assert.strictEqual(await loadTableData(false, false, 'last'), true);
        assert.deepStrictEqual(calls, ['count', 'count', 'last 45']);
    });

    it('keeps a status the user\'s own action wrote meanwhile', async () => {
        const { updateStatus } = await harness();
        const held = holdCount();
        assert.strictEqual(await loadTableData(false), true);
        await settle();
        updateStatus('Copied 1 cell');
        held.answer({ count: total, isExact: true });
        await settle();
        assert.strictEqual(elements.statusText.textContent, 'Copied 1 cell');
        assert.strictEqual(elements.pageIndicator.textContent, '3 / 10');
    });

    describe('the row a reload starts at', () => {
        /** The table in its order, which every answer reads. */
        let rows: number[];
        let counts: any;
        const shown = () => state.gridData.map((row: any[]) => row[0]);
        const place = () => rows.slice(state.currentPageIndex * PAGE, (state.currentPageIndex + 1) * PAGE);

        beforeEach(async () => {
            counts = await import(countCacheModulePath);
            rows = Array.from({ length: 48 }, (_, row) => 100 + row);
            countAnswer = async () => ({ count: rows.length, isExact: true });
            pageAnswer = ({ keyset, offset, limit }) => {
                const [anchor] = keyset?.anchor ?? [];
                const at = rows.findIndex(row => row >= anchor);
                const start = keyset === undefined ? offset : { first: 0, after: at + 1, before: at - PAGE, atOrAfter: at }[keyset.mode as string]!;
                return rows.slice(start, start + limit).map(row => [row, 'v']);
            };
            assert.strictEqual(await loadTableData(false), true);
            await settle();
            calls = [];
        });

        it('is its own first row while nothing changed', async () => {
            assert.strictEqual(await loadTableData(false), true);
            assert.deepStrictEqual(calls, ['atOrAfter 10']);
            assert.deepStrictEqual(shown(), place());
        });

        it('is its own first row after a refresh that says no row moved', async () => {
            const { keepPageStart } = await harness();
            counts.invalidateAllCounts();
            keepPageStart();
            assert.strictEqual(await loadTableData(false), true);
            await settle();
            assert.deepStrictEqual(calls, ['atOrAfter 10', 'count']);
            assert.deepStrictEqual(shown(), place());
        });

        for (const [change, note] of [
            // Undo and redo of a delete, a console write, an import, a value that sorts elsewhere: what each tells the page's counts.
            ['a refresh', () => counts.invalidateAllCounts()],
            ['the refresh after an undone cell edit', () => counts.keepTableRowCounts(['items'])],
            ['rows added or deleted', () => counts.noteRowCountChanged('items', 3)],
            ['edited values', () => counts.noteCellValuesChanged('items')]
        ] as const) {
            it(`is read by its place after ${change} moved rows ahead of the page`, async () => {
                rows = [1, 2, 3, ...rows];
                note();
                assert.strictEqual(await loadTableData(false), true);
                await settle();
                assert.ok(calls.includes('offset 10') && !calls.includes('atOrAfter 10'), calls.join());
                assert.deepStrictEqual(shown(), place());
                // Back to the first page: every row is on one of the pages.
                const seen = [...shown()];
                const { goToPage } = await harness();
                for (const page of [1, 0]) {
                    goToPage(page, 'prev');
                    await settle();
                    seen.unshift(...shown());
                }
                assert.deepStrictEqual(seen, rows.slice(0, 3 * PAGE));
                assert.ok(calls.includes('before 5'), 'a step back still seeks');
            });
        }

        it('is read by its place when rows moved while the page was read', async () => {
            const answer = pageAnswer;
            pageAnswer = async (options) => {
                const read = await answer(options);
                rows = [1, 2, 3, ...rows];
                counts.noteCellValuesChanged('items');
                return read;
            };
            await loadTableData(false);
            pageAnswer = answer;
            calls = [];
            await loadTableData(false);
            await settle();
            assert.ok(calls.includes('offset 10'), calls.join());
            assert.deepStrictEqual(shown(), place());
        });

        it('is its own first row after an edit no order or filter of the page reads', async () => {
            const { saveCellEdit } = await import('../../core/ui/modules/edit.js' as string);
            const { updateCell } = backendApi;
            /** The first request of the reload after an edit of column `name` that answers `newRowId`. */
            const reloadAfterEdit = async (name: string, page: Record<string, unknown> = {}, newRowId: unknown = 110) => {
                Object.assign(state, {
                    tableColumns: [{ name: 'v', type: 'TEXT' }, { name: 'w', type: 'TEXT' }, { name: 'g', type: 'TEXT', isGenerated: true }],
                    sortedColumn: null, columnFilters: {}, filterQuery: '', ...page
                });
                counts.invalidateAllCounts();
                await loadTableData(false);
                await settle();
                state.editingCellInfo = { rowIdx: 0, colIdx: 0, rowId: 110, columnName: name, originalValue: 'v', originalText: 'v', table: 'items' };
                state.activeCellInput = { value: 'typed', isConnected: true, removeEventListener() {} };
                backendApi.updateCell = async () => newRowId;
                assert.strictEqual(await saveCellEdit(), true);
                calls = [];
                await loadTableData(false);
                await settle();
                return calls[0];
            };
            try {
                for (const page of [{}, { sortedColumn: 'v' }, { columnFilters: { v: 'x', w: '' } }]) {
                    assert.strictEqual(await reloadAfterEdit('w', page), 'atOrAfter 10', JSON.stringify(page));
                }
                for (const page of [{ sortedColumn: 'w' }, { columnFilters: { w: 'x' } }, { filterQuery: 'x' }, { sortedColumn: 'g' }]) {
                    assert.strictEqual(await reloadAfterEdit('w', page), 'offset 10', JSON.stringify(page));
                }
                assert.strictEqual(await reloadAfterEdit('w', {}, 7), 'offset 10', 'the row has another key');
            } finally {
                backendApi.updateCell = updateCell;
                state.activeCellInput = null;
            }
        });
    });
});
