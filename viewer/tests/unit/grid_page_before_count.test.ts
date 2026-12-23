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

async function harness() {
    // Variable specifiers keep tsc from demanding declarations for the plain-JS modules.
    const load = (name: string) => import(`../../core/ui/modules/${name}.js`);
    const [{ state }, { backendApi }, { loadTableData }, { invalidateAllCounts }, { goToPage }, { updateStatus }] =
        await Promise.all(['state', 'api', 'grid-data', 'count-cache', 'grid-actions', 'ui'].map(load));
    return { state, backendApi, loadTableData, invalidateAllCounts, goToPage, updateStatus };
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
            state.keysetAnchors = { ...anchors };
            (await harness()).invalidateAllCounts();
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
});
