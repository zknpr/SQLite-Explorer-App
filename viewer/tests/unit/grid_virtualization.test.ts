import './vscode_mock_setup';

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert';
import { createDeferred } from './helpers/deferred';

// Variable specifiers keep tsc from demanding declarations for the plain-JS
// webview modules (the established pattern in grid_data_match_nav.test.ts).
const stateModulePath = '../../core/ui/modules/state.js';
const gridRenderModulePath = '../../core/ui/modules/grid-render.js';
const gridSelectionModulePath = '../../core/ui/modules/grid-selection.js';
const matchNavModulePath = '../../core/ui/modules/match-nav.js';
const editModulePath = '../../core/ui/modules/edit.js';
const apiModulePath = '../../core/ui/modules/api.js';
const gridDataModulePath = '../../core/ui/modules/grid-data.js';

const ROW = 26;
const HEADER = 52;

/**
 * A tree-shaped DOM fake rich enough for the virtualization paths: parented
 * children (so insertBefore/removeChild/isConnected behave like the real
 * thing), class matching for the selector queries the grid modules issue, and
 * measurable scroll/viewport fields. Deliberately throws on removeChild of a
 * non-child, mirroring the real DOM, so window bookkeeping bugs surface.
 */
class FakeNode {
    readonly tagName: string;
    children: FakeNode[] = [];
    parent: FakeNode | null = null;
    readonly style: Record<string, string> = {};
    readonly dataset: Record<string, any> = {};
    readonly attributes: Record<string, string> = {};
    className = '';
    id = '';
    title = '';
    ariaLabel = '';
    hidden = false;
    value = '';
    spellcheck = false;
    colSpan = 0;
    scrollLeft = 0;
    scrollTop = 0;
    clientHeight: number | undefined = undefined;
    private ownText = '';
    private html = '';
    __root = false;

    constructor(tagName: string) {
        this.tagName = tagName.toUpperCase();
    }

    get isConnected(): boolean {
        let node: FakeNode = this;
        while (node.parent) node = node.parent;
        return node.__root;
    }

    get textContent(): string {
        return this.ownText + this.children.map(child => child.textContent).join('');
    }

    set textContent(value: string) {
        this.ownText = value ?? '';
        this.detachChildren();
    }

    setOwnText(value: string) {
        this.ownText = value;
    }

    private detachChildren() {
        for (const child of this.children) child.parent = null;
        this.children.length = 0;
    }

    set innerHTML(value: string) {
        this.html = value;
        if (value === '') this.detachChildren();
    }

    get innerHTML() {
        return this.html;
    }

    get classList() {
        const self = this;
        return {
            add(...names: string[]) {
                const classes = new Set(self.classNames());
                names.forEach(name => classes.add(name));
                self.className = [...classes].join(' ');
            },
            remove(...names: string[]) {
                self.className = self.classNames().filter(name => !names.includes(name)).join(' ');
            },
            contains(name: string) {
                return self.classNames().includes(name);
            },
            toggle(name: string, force?: boolean) {
                const has = self.classNames().includes(name);
                const enable = force ?? !has;
                if (enable && !has) this.add(name);
                if (!enable && has) this.remove(name);
                return enable;
            }
        };
    }

    classNames(): string[] {
        return this.className.split(/\s+/).filter(Boolean);
    }

    setAttribute(name: string, value: string) {
        this.attributes[name] = value;
    }

    focus() {}
    addEventListener() {}
    removeEventListener() {}

    appendChild(child: FakeNode): FakeNode {
        if (child.tagName === '#FRAGMENT') {
            for (const grandchild of [...child.children]) this.appendChild(grandchild);
            child.children.length = 0;
            return child;
        }
        if (child.parent) child.parent.removeChild(child);
        child.parent = this;
        this.children.push(child);
        return child;
    }

    insertBefore(child: FakeNode, reference: FakeNode | null): FakeNode {
        if (reference === null) return this.appendChild(child);
        if (child.parent) child.parent.removeChild(child);
        const index = this.children.indexOf(reference);
        if (index < 0) throw new Error('insertBefore: reference is not a child');
        child.parent = this;
        this.children.splice(index, 0, child);
        return child;
    }

    removeChild(child: FakeNode): FakeNode {
        const index = this.children.indexOf(child);
        if (index < 0) throw new Error('removeChild: node is not a child');
        this.children.splice(index, 1);
        child.parent = null;
        return child;
    }

    replaceChildren(...nodes: FakeNode[]) {
        this.detachChildren();
        for (const node of nodes) this.appendChild(node);
    }

    querySelector(selector: string): FakeNode | null {
        return queryAll(this, selector)[0] ?? null;
    }

    querySelectorAll(selector: string): FakeNode[] {
        return queryAll(this, selector);
    }
}

/** Compound class selector matching ('.a.b'); descendant selectors → []. */
function queryAll(root: FakeNode, selector: string): FakeNode[] {
    if (selector.includes(' ') || !selector.startsWith('.')) return [];
    const wanted = selector.split('.').filter(Boolean);
    const results: FakeNode[] = [];
    const walk = (node: FakeNode) => {
        for (const child of node.children) {
            if (wanted.every(name => child.classNames().includes(name))) results.push(child);
            walk(child);
        }
    };
    walk(root);
    return results;
}

function findById(root: FakeNode, id: string): FakeNode | null {
    for (const child of root.children) {
        if (child.id === id) return child;
        const found = findById(child, id);
        if (found) return found;
    }
    return null;
}

function installGridDom(clientHeight: number | undefined) {
    const container = new FakeNode('div');
    container.__root = true;
    container.clientHeight = clientHeight;
    let createdElements = 0;
    const elements: Record<string, any> = {
        gridContainer: container,
        pageIndicator: new FakeNode('span'),
        btnFirst: new FakeNode('button'),
        btnPrev: new FakeNode('button'),
        btnNext: new FakeNode('button'),
        btnLast: new FakeNode('button'),
        statusText: new FakeNode('span'),
        filterMatchCounter: new FakeNode('span')
    };
    (globalThis as any).document = {
        createElement(tagName: string) {
            createdElements++;
            return new FakeNode(tagName);
        },
        createDocumentFragment() {
            return new FakeNode('#fragment');
        },
        createTextNode(text: string) {
            const node = new FakeNode('#text');
            node.setOwnText(text);
            return node;
        },
        getElementById(id: string) {
            return elements[id] ?? findById(container, id);
        },
        querySelectorAll(selector: string) {
            return queryAll(container, selector);
        },
        querySelector(selector: string) {
            return queryAll(container, selector)[0] ?? null;
        }
    };
    return { container, elements, createdCount: () => createdElements };
}

async function primeState(rowCount: number, options: {
    pageIndex?: number;
    needleRowIdx?: number;
} = {}) {
    const { state } = await import(stateModulePath);
    state.selectedTable = 'items';
    state.selectedTableType = 'table';
    state.renderedTable = 'items';
    state.isReadOnly = false;
    state.tableColumns = [
        { name: 'value', type: 'TEXT', isPrimaryKey: false, notnull: 0 }
    ];
    state.gridData = Array.from({ length: rowCount }, (_, i) => [
        i + 1,
        i === options.needleRowIdx ? 'needle-target' : `v${i}`
    ]);
    state.gridExactIntegerTexts = {};
    state.gridOversizedCells = {};
    state.gridReadOnlyRowReasons = {};
    state.currentPageIndex = options.pageIndex ?? 0;
    state.rowsPerPage = Math.max(rowCount, 500);
    state.totalPageCount = 1;
    state.columnWidths = {};
    state.columnFilters = {};
    state.filterQuery = '';
    state.sortedColumn = null;
    state.selectedCells = [];
    state.selectedRowIds.clear();
    state.selectedColumns.clear();
    state.pinnedColumns.clear();
    state.pinnedRowIds.clear();
    state.editingCellInfo = null;
    state.activeCellInput = null;
    state.isGridReloading = false;
    state.isLoadingData = false;
    state.scrollPosition = { top: 0, left: 0 };
    state.matchNav = { scope: null, term: null, matches: [], currentIndex: -1 };
    return state;
}

function dataRows(container: FakeNode): FakeNode[] {
    return queryAll(container, '.data-row');
}

function spacers(container: FakeNode): FakeNode[] {
    return queryAll(container, '.virtual-spacer');
}

function tbodyOf(container: FakeNode): FakeNode {
    const table = container.children[0];
    return table.children[1];
}

describe('grid row virtualization', () => {
    afterEach(async () => {
        const { state } = await import(stateModulePath);
        state.editingCellInfo = null;
        state.activeCellInput = null;
        // Drop the module-level window metadata before removing the document:
        // a render with no gridContainer resets it and bails immediately.
        const { renderDataGrid } = await import(gridRenderModulePath);
        (globalThis as any).document = { getElementById: () => null };
        renderDataGrid();
        delete (globalThis as any).document;
        state.selectedTable = null;
        state.gridData = [];
        state.tableColumns = [];
        state.columnWidths = {};
        state.selectedCells = [];
        state.selectedRowIds.clear();
        state.pinnedRowIds.clear();
        state.pinnedColumns.clear();
        state.columnFilters = {};
        state.matchNav = { scope: null, term: null, matches: [], currentIndex: -1 };
    });

    describe('window math', () => {
        it('computes visible column ranges right of the sticky columns', async () => {
            const { computeVisibleColumnRange } = await import(gridRenderModulePath);
            const prefix = [0, 100, 200, 300, 400, 500];
            // 350px viewport, 50px of sticky columns: a 300px unpinned band.
            assert.deepStrictEqual(computeVisibleColumnRange(0, 350, 50, prefix), { first: 0, last: 2 });
            assert.deepStrictEqual(computeVisibleColumnRange(250, 350, 50, prefix), { first: 2, last: 4 });
            // A band edge exactly on a column boundary does not include the next column.
            assert.deepStrictEqual(computeVisibleColumnRange(100, 250, 50, prefix), { first: 1, last: 2 });
            // Scrolled past the end clamps to the last column.
            assert.deepStrictEqual(computeVisibleColumnRange(900, 350, 50, prefix), { first: 4, last: 4 });
        });

        it('windows columns only from 100 unpinned columns with a measured width', async () => {
            const { planVirtualColumnWindow } = await import(gridRenderModulePath);
            const prefixOf = (count: number) => Array.from({ length: count + 1 }, (_, k) => k * 100);
            assert.strictEqual(planVirtualColumnWindow(0, 1000, 0, prefixOf(99)), null);
            assert.strictEqual(planVirtualColumnWindow(0, null, 0, prefixOf(300)), null);
            assert.deepStrictEqual(planVirtualColumnWindow(0, 1000, 0, prefixOf(100)), { start: 0, end: 20, total: 100 });
            assert.deepStrictEqual(
                planVirtualColumnWindow(15000, 1000, 0, prefixOf(300)),
                { start: 140, end: 170, total: 300 }
            );
        });

        it('computes visible row ranges under sticky header and pinned-row occlusion', async () => {
            const { computeVisibleRowRange } = await import(gridRenderModulePath);
            // 520px viewport: 468px of usable band below the 52px header.
            assert.deepStrictEqual(
                computeVisibleRowRange(0, 520, 0, 2500), { first: 0, last: 17 }
            );
            assert.deepStrictEqual(
                computeVisibleRowRange(10 * ROW, 520, 0, 2500), { first: 10, last: 27 }
            );
            // Two pinned rows occlude two more row slots at the top of the band.
            assert.deepStrictEqual(
                computeVisibleRowRange(10 * ROW, 520, 2, 2500), { first: 10, last: 25 }
            );
            // Clamped to the page at both ends.
            assert.deepStrictEqual(
                computeVisibleRowRange(1e9, 520, 0, 2500), { first: 2499, last: 2499 }
            );
            // Degenerate viewport smaller than the header: still one row.
            assert.deepStrictEqual(
                computeVisibleRowRange(0, 40, 0, 2500), { first: 0, last: 0 }
            );
        });

        it('plans full renders for unknown viewports and small pages, windows otherwise', async () => {
            const {
                planVirtualRowWindow, VIRTUAL_ROW_OVERSCAN
            } = await import(gridRenderModulePath);
            assert.strictEqual(planVirtualRowWindow(0, null, 0, 2500), null);
            assert.strictEqual(planVirtualRowWindow(0, 0, 0, 2500), null);
            // 520px viewport → 20 gross viewport rows → threshold ceil(20*1.5)=30.
            assert.strictEqual(planVirtualRowWindow(0, 520, 0, 30), null);
            assert.deepStrictEqual(
                planVirtualRowWindow(0, 520, 0, 31),
                { start: 0, end: 31 }
            );
            assert.deepStrictEqual(
                planVirtualRowWindow(0, 520, 0, 2500),
                { start: 0, end: 18 + VIRTUAL_ROW_OVERSCAN }
            );
            // Mid-page: overscan applied on both sides of the visible range.
            assert.deepStrictEqual(
                planVirtualRowWindow(1250 * ROW, 520, 0, 2500),
                { start: 1250 - VIRTUAL_ROW_OVERSCAN, end: 1268 + VIRTUAL_ROW_OVERSCAN }
            );
            // Last page edge: end clamps to the page.
            assert.deepStrictEqual(
                planVirtualRowWindow(2499 * ROW, 520, 0, 2500),
                { start: 2499 - VIRTUAL_ROW_OVERSCAN, end: 2500 }
            );
        });

        it('re-renders only when the visible range drifts near a movable window edge', async () => {
            const { virtualWindowNeedsUpdate } = await import(gridRenderModulePath);
            // Freshly centered window: full overscan slack on both sides.
            assert.strictEqual(virtualWindowNeedsUpdate(1230, 1288, 1250, 1267, 2500), false);
            // Coverage broken (fast fling) always updates.
            assert.strictEqual(virtualWindowNeedsUpdate(1230, 1288, 1200, 1217, 2500), true);
            assert.strictEqual(virtualWindowNeedsUpdate(1230, 1288, 1280, 1297, 2500), true);
            // Drift within the trigger distance of an edge that has more rows.
            assert.strictEqual(virtualWindowNeedsUpdate(1230, 1288, 1235, 1252, 2500), true);
            assert.strictEqual(virtualWindowNeedsUpdate(1230, 1288, 1262, 1279, 2500), true);
            // At the page's physical edges there is nothing more to materialize.
            assert.strictEqual(virtualWindowNeedsUpdate(0, 58, 0, 17, 2500), false);
            assert.strictEqual(virtualWindowNeedsUpdate(2442, 2500, 2482, 2499, 2500), false);
        });
    });

    describe('windowed rendering', () => {
        it('materializes only the window plus spacers whose heights preserve scroll geometry', async () => {
            const { container } = installGridDom(520);
            await primeState(2500, { pageIndex: 2 });
            const { renderDataGrid, getVirtualWindowBounds } = await import(gridRenderModulePath);

            renderDataGrid(0, 0);

            const bounds = getVirtualWindowBounds();
            assert.deepStrictEqual(bounds, { start: 0, end: 38 });
            const rows = dataRows(container);
            assert.strictEqual(rows.length, 38);
            assert.strictEqual(rows[0].id, 'row-0');
            assert.strictEqual(rows[37].id, 'row-37');
            // Row numbers still derive from the page offset (page 2 × 2500 rows/page).
            assert.strictEqual(rows[0].children[0].textContent.startsWith('5001'), true);

            const [top, bottom] = spacers(container);
            assert.strictEqual(top.children[0].style.height, '0px');
            assert.strictEqual(bottom.children[0].style.height, `${(2500 - 38) * ROW}px`);
            // Spacers sandwich the window inside the tbody.
            const tbody = tbodyOf(container);
            assert.strictEqual(tbody.children[0], top);
            assert.strictEqual(tbody.children[tbody.children.length - 1], bottom);

            // Zebra stripes derive from the display ordinal, not DOM parity.
            assert.strictEqual(rows[0].classList.contains('stripe-even'), false);
            assert.strictEqual(rows[1].classList.contains('stripe-even'), true);

            // Unmaterialized rows are absent, not hidden.
            assert.strictEqual((globalThis as any).document.getElementById('row-2000'), null);
        });

        it('renders small pages fully with no spacers and an inert scroll hook', async () => {
            const { container } = installGridDom(520);
            await primeState(20);
            const {
                renderDataGrid, getVirtualWindowBounds, scheduleVirtualGridUpdate
            } = await import(gridRenderModulePath);

            renderDataGrid(0, 0);

            assert.strictEqual(getVirtualWindowBounds(), null);
            assert.strictEqual(spacers(container).length, 0);
            assert.strictEqual(dataRows(container).length, 20);
            // Scroll revalidation is a no-op without a window.
            container.scrollTop = 300;
            scheduleVirtualGridUpdate();
            assert.strictEqual(dataRows(container).length, 20);
            // Stripe classes match the old :nth-child(even) parity on full renders too.
            const rows = dataRows(container);
            assert.strictEqual(rows[1].classList.contains('stripe-even'), true);
            assert.strictEqual(rows[2].classList.contains('stripe-even'), false);
        });

        it('always materializes pinned rows ahead of the windowed slice', async () => {
            const { container } = installGridDom(520);
            const state = await primeState(2500);
            state.pinnedRowIds.add(1201); // rowid of data row 1200
            const { renderDataGrid, getVirtualWindowBounds } = await import(gridRenderModulePath);

            renderDataGrid(0, 0);

            const pinnedRow = (globalThis as any).document.getElementById('row-1200');
            assert.ok(pinnedRow, 'pinned row is materialized even far outside the window');
            assert.strictEqual(pinnedRow.classList.contains('pinned'), true);
            assert.strictEqual(pinnedRow.style.top, `${HEADER}px`);
            const tbody = tbodyOf(container);
            assert.strictEqual(tbody.children[0], pinnedRow);
            assert.strictEqual(tbody.children[1].classList.contains('virtual-spacer'), true);
            // One occluding pinned row shrinks the visible band by one row slot.
            assert.deepStrictEqual(getVirtualWindowBounds(), { start: 0, end: 37 });
            // Display ordinal 0 is the pinned row; the first unpinned row stripes.
            const firstUnpinned = (globalThis as any).document.getElementById('row-0');
            assert.strictEqual(firstUnpinned.classList.contains('stripe-even'), true);
        });
    });

    describe('scroll revalidation', () => {
        it('re-centers the window on large scrolls and reuses overlapping rows', async () => {
            const { container } = installGridDom(520);
            await primeState(2500);
            const {
                renderDataGrid, getVirtualWindowBounds, scheduleVirtualGridUpdate
            } = await import(gridRenderModulePath);

            renderDataGrid(0, 0);
            container.scrollTop = 1250 * ROW;
            scheduleVirtualGridUpdate(); // no requestAnimationFrame here → synchronous

            assert.deepStrictEqual(getVirtualWindowBounds(), { start: 1230, end: 1288 });
            const doc = (globalThis as any).document;
            assert.strictEqual(doc.getElementById('row-0'), null);
            assert.ok(doc.getElementById('row-1230'));
            assert.ok(doc.getElementById('row-1287'));
            const [top, bottom] = spacers(container);
            assert.strictEqual(top.children[0].style.height, `${1230 * ROW}px`);
            assert.strictEqual(bottom.children[0].style.height, `${(2500 - 1288) * ROW}px`);

            // A one-row drift stays inside the hysteresis band: no rebuild, and
            // the same elements stay mounted.
            const before = doc.getElementById('row-1250');
            container.scrollTop += ROW;
            scheduleVirtualGridUpdate();
            assert.deepStrictEqual(getVirtualWindowBounds(), { start: 1230, end: 1288 });
            assert.strictEqual(doc.getElementById('row-1250'), before);

            // Drifting near the bottom edge re-centers; overlapping rows are
            // reused by identity rather than rebuilt.
            const reused = doc.getElementById('row-1265');
            container.scrollTop = (1250 + 15) * ROW;
            scheduleVirtualGridUpdate();
            assert.deepStrictEqual(getVirtualWindowBounds(), { start: 1245, end: 1303 });
            assert.strictEqual(doc.getElementById('row-1265'), reused);
            assert.strictEqual(doc.getElementById('row-1235'), null);
            assert.ok(doc.getElementById('row-1300'));
        });

        it('builds the rows in view first after a jump, and the rest of the window a frame later', async () => {
            const { container } = installGridDom(520);
            await primeState(2500);
            const {
                renderDataGrid, getVirtualWindowBounds, scheduleVirtualGridUpdate
            } = await import(gridRenderModulePath);
            const frames: (() => void)[] = [];
            (globalThis as any).requestAnimationFrame = (callback: () => void) => frames.push(callback);
            const frame = () => {
                const due = frames.splice(0);
                assert.strictEqual(due.length, 1, 'one update a frame');
                due[0]();
            };
            try {
                renderDataGrid(0, 0);
                container.scrollTop = 1250 * ROW;
                scheduleVirtualGridUpdate();
                frame();
                assert.deepStrictEqual(getVirtualWindowBounds(), { start: 1246, end: 1272 });

                // Still flinging: the next frame jumps again.
                container.scrollTop = 1500 * ROW;
                scheduleVirtualGridUpdate();
                frame();
                assert.deepStrictEqual(getVirtualWindowBounds(), { start: 1496, end: 1522 });

                // At rest, with no scroll event: the rows in view stay, the others join them.
                const inView = (globalThis as any).document.getElementById('row-1500');
                frame();
                assert.deepStrictEqual(getVirtualWindowBounds(), { start: 1480, end: 1538 });
                assert.strictEqual((globalThis as any).document.getElementById('row-1500'), inView);
                assert.strictEqual(frames.length, 0, 'nothing more to do');

                // An ordinary scroll keeps rows in view, so it fills the window at once.
                container.scrollTop = 1515 * ROW;
                scheduleVirtualGridUpdate();
                frame();
                assert.deepStrictEqual(getVirtualWindowBounds(), { start: 1495, end: 1553 });
                assert.strictEqual(frames.length, 0);
            } finally {
                delete (globalThis as any).requestAnimationFrame;
            }
        });

        it('applies identity-keyed selection to rows that materialize after the fact', async () => {
            const { container } = installGridDom(520);
            const state = await primeState(2500);
            const { renderDataGrid, scheduleVirtualGridUpdate } = await import(gridRenderModulePath);
            const { updateSelectionStates } = await import(gridSelectionModulePath);

            renderDataGrid(0, 0);

            // Select a row range and a cell that both extend past the window.
            for (let i = 10; i <= 50; i++) state.selectedRowIds.add(i + 1);
            state.selectedCells = [{ rowIdx: 45, colIdx: 0, rowId: 46, value: 'v45' }];
            updateSelectionStates();

            const doc = (globalThis as any).document;
            assert.strictEqual(doc.getElementById('row-10').classList.contains('selected'), true);
            assert.strictEqual(doc.getElementById('row-45'), null, 'row 45 starts unmaterialized');

            container.scrollTop = 40 * ROW;
            scheduleVirtualGridUpdate();

            const revealed = doc.getElementById('row-45');
            assert.ok(revealed, 'row 45 materialized after scrolling');
            assert.strictEqual(revealed.classList.contains('selected'), true);
            assert.strictEqual(
                doc.getElementById('cell-45-0').classList.contains('cell-selected'),
                true
            );
            assert.strictEqual(doc.getElementById('row-50').classList.contains('selected'), true);
            assert.strictEqual(doc.getElementById('row-51').classList.contains('selected'), false);
        });
    });

    describe('reveal and edit integration', () => {
        it('materializes and highlights a match navigation target outside the window', async () => {
            const { container } = installGridDom(520);
            const state = await primeState(2500, { needleRowIdx: 2000 });
            state.columnFilters = { value: 'needle-target' };
            const { renderDataGrid, getVirtualWindowBounds } = await import(gridRenderModulePath);
            const { navigateMatches } = await import(matchNavModulePath);

            renderDataGrid(0, 0);
            assert.strictEqual(
                (globalThis as any).document.getElementById('cell-2000-0'),
                null,
                'match target starts unmaterialized'
            );

            navigateMatches('value', 1);

            assert.deepStrictEqual(state.matchNav.matches, [{ rowIdx: 2000, colIdx: 0 }]);
            const bounds = getVirtualWindowBounds();
            assert.ok(bounds, 'window still active');
            assert.ok(
                bounds!.start <= 2000 && 2000 < bounds!.end,
                `window [${bounds!.start}, ${bounds!.end}) covers the match row`
            );
            const cell = (globalThis as any).document.getElementById('cell-2000-0');
            assert.ok(cell, 'match cell materialized by navigation');
            assert.strictEqual(cell.classList.contains('active-match-cell'), true);
            assert.ok(container.scrollTop > 0, 'the container scrolled toward the match');
            const counter = queryAll(container, '.column-filter-counter')
                .find(el => el.dataset.column === 'value');
            assert.strictEqual(counter?.textContent, '1/1');
        });

        it('freezes the window while an inline edit is active and catches up afterwards', async () => {
            const { container } = installGridDom(520);
            const state = await primeState(2500);
            const {
                renderDataGrid, getVirtualWindowBounds, scheduleVirtualGridUpdate
            } = await import(gridRenderModulePath);
            const { startCellEdit, cancelCellEdit } = await import(editModulePath);

            renderDataGrid(0, 0);
            startCellEdit(5, 0, 6);

            assert.ok(state.editingCellInfo, 'edit session started');
            const doc = (globalThis as any).document;
            const editor = doc.getElementById('cell-5-0').children[0];
            assert.strictEqual(editor.className, 'cell-input');

            // Scrolling far away must NOT dematerialize the editing row.
            container.scrollTop = 1250 * ROW;
            scheduleVirtualGridUpdate();
            assert.deepStrictEqual(getVirtualWindowBounds(), { start: 0, end: 38 });
            assert.strictEqual(doc.getElementById('cell-5-0').children[0], editor);
            assert.ok(state.editingCellInfo, 'edit session survived the scroll');

            // Ending the edit releases the freeze and the window catches up to
            // the live scroll position.
            cancelCellEdit();
            assert.strictEqual(state.editingCellInfo, null);
            assert.deepStrictEqual(getVirtualWindowBounds(), { start: 1230, end: 1288 });
            assert.strictEqual(doc.getElementById('row-5'), null);
        });

        it('does not let a leaked edit session with dead editor DOM freeze the window', async () => {
            const { container } = installGridDom(520);
            const state = await primeState(2500);
            const {
                renderDataGrid, getVirtualWindowBounds, scheduleVirtualGridUpdate
            } = await import(gridRenderModulePath);

            renderDataGrid(0, 0);
            // A failed deferred save after a table switch retains the edit
            // session while the old grid's editor DOM is already gone. The
            // freeze must not survive the editor: it would blank the NEW
            // grid beyond the materialized slice with no keyboard recovery.
            state.editingCellInfo = { rowIdx: 5, colIdx: 0 };
            state.activeCellInput = { isConnected: false, value: 'stale' };

            container.scrollTop = 1250 * ROW;
            scheduleVirtualGridUpdate();
            const bounds = getVirtualWindowBounds();
            assert.ok(bounds && bounds.start > 0, 'window must revalidate despite the leaked session');
            const doc = (globalThis as any).document;
            assert.ok(doc.getElementById('row-1250'), 'scrolled-to row materialized, grid not blanked');
        });

        it('materializes the target row before opening an editor on it', async () => {
            const { container } = installGridDom(520);
            const state = await primeState(2500);
            const { renderDataGrid, getVirtualWindowBounds } = await import(gridRenderModulePath);
            const { startCellEdit } = await import(editModulePath);

            renderDataGrid(1250 * ROW, 0);
            const doc = (globalThis as any).document;
            assert.strictEqual(doc.getElementById('cell-0-0'), null, 'row 0 starts unmaterialized');

            // Tab-wrap style target: open an editor on the page's first row
            // while scrolled to the middle of the page.
            startCellEdit(0, 0, 1);

            assert.ok(state.editingCellInfo, 'edit session opened');
            assert.strictEqual(state.editingCellInfo.rowIdx, 0);
            const bounds = getVirtualWindowBounds();
            assert.ok(bounds && bounds.start === 0, 'window moved to cover row 0');
            const cell = doc.getElementById('cell-0-0');
            assert.strictEqual(cell.children[0].className, 'cell-input');
            assert.ok(container.scrollTop < 1250 * ROW, 'container scrolled toward row 0');
        });

        it('draws a page replaced undrawn under an editor once editing ends', async () => {
            const { container } = installGridDom(520);
            const state = await primeState(2500);
            const {
                renderDataGrid, getVirtualWindowBounds, scheduleVirtualGridUpdate, updateVirtualGridWindow
            } = await import(gridRenderModulePath);

            renderDataGrid(0, 0);
            const doc = (globalThis as any).document;
            assert.strictEqual(doc.getElementById('cell-0-0').textContent, 'v0');

            // The page is replaced while the mounted DOM is left alone.
            state.editingCellInfo = { rowIdx: 0, colIdx: 0, rowId: 1, columnName: 'value' };
            state.gridData = Array.from({ length: 2500 }, (_, i) => [i + 1, `fresh${i}`]);
            container.scrollTop = 3 * ROW;
            scheduleVirtualGridUpdate();
            assert.strictEqual(
                doc.getElementById('cell-0-0').textContent,
                'v0',
                'window stays frozen while the edit is active'
            );

            state.editingCellInfo = null;
            updateVirtualGridWindow();

            assert.strictEqual(doc.getElementById('cell-0-0').textContent, 'fresh0');
            assert.deepStrictEqual(getVirtualWindowBounds(), { start: 0, end: 41 });
            assert.strictEqual(container.scrollTop, 3 * ROW, 'the heal preserved the viewport');
        });

        describe('a load under an open inline editor', () => {
            const drawnIds = (container: FakeNode) => dataRows(container).map(tr => Number(tr.dataset.rowid));

            /** A page of `ids` with 'typed' in the editor of row `edited`; `load(ids)` reads the page again. */
            async function typedInto(ids: number[], edited: number) {
                const { container, elements } = installGridDom(520);
                const state = await primeState(ids.length);
                state.gridData = ids.map(id => [id, `v${id}`]);
                const { renderDataGrid } = await import(gridRenderModulePath);
                const { loadTableData } = await import(gridDataModulePath);
                const { backendApi } = await import(apiModulePath);
                const edit = await import(editModulePath);
                renderDataGrid(0, 0);
                edit.startCellEdit(ids.indexOf(edited), 0, edited);
                const editor = state.activeCellInput;
                editor.value = 'typed';
                return {
                    container, state, edit, editor, status: () => elements.statusText.textContent,
                    async load(rows: number[] | Error, showSpinner: boolean) {
                        backendApi.fetchTableCount = async () => ({ count: (rows as number[]).length, isExact: true });
                        backendApi.fetchTableData = async () => {
                            if (rows instanceof Error) throw rows;
                            return { rows: rows.map(id => [id, `new${id}`]) };
                        };
                        return loadTableData(showSpinner);
                    }
                };
            }

            const originals: Record<string, unknown> = {};
            beforeEach(async () => {
                const { backendApi } = await import(apiModulePath);
                for (const name of ['fetchTableCount', 'fetchTableData', 'updateCell']) originals[name] = backendApi[name];
            });
            afterEach(async () => {
                const { backendApi } = await import(apiModulePath);
                Object.assign(backendApi, originals);
            });

            const many = Array.from({ length: 2500 }, (_, i) => i + 1);
            for (const [size, ids] of [['a small page', many.slice(0, 8)], ['a large page', many]] as const) {
                for (const showSpinner of [false, true]) {
                    it(`draws the rows it read and keeps the text in its row's cell (${size}, spinner ${showSpinner})`, async () => {
                        const page = await typedInto([...ids], 5);
                        const left = ids.filter(id => id !== 2);
                        assert.strictEqual(await page.load(left, showSpinner), true);

                        const drawn = drawnIds(page.container);
                        assert.deepStrictEqual(drawn, left.slice(0, drawn.length));
                        const cell = (globalThis as any).document.getElementById('cell-3-0');
                        assert.ok(cell.children.length === 1 && cell.children[0] === page.editor, 'the editor is in the cell');
                        assert.strictEqual(cell.classList.contains('editing'), true);
                        assert.strictEqual(page.editor.value, 'typed');
                        assert.ok(page.state.activeCellInput === page.editor);
                        assert.deepStrictEqual(
                            [page.state.editingCellInfo.rowIdx, page.state.editingCellInfo.rowId], [3, 5]
                        );

                        // Escape shows the value the load read, and the cells can be used again.
                        page.edit.cancelCellEdit();
                        assert.strictEqual(cell.textContent, 'new5');
                        assert.strictEqual(page.state.editingCellInfo, null);
                    });
                }
            }

            it('scrolls to the cell where the new page puts it outside the window', async () => {
                const page = await typedInto([...many], 5);
                const moved = [...many.filter(id => id !== 5), 5];
                assert.strictEqual(await page.load(moved, false), true);
                const cell = (globalThis as any).document.getElementById('cell-2499-0');
                assert.ok(cell?.children[0] === page.editor, 'the editor is in the cell');
                assert.ok(page.container.scrollTop > 0);
            });

            for (const [what, rows, why] of [
                ['a page without its row', [1, 2, 3], 'its row is not on the page now'],
                ['rows that cannot be read', new Error('disk I/O error'), 'its rows could not be read']
            ] as const) {
                it(`ends the editor at ${what}, and tells its text after the status of what loaded it`, async () => {
                    const page = await typedInto([1, 2, 3, 4], 4);
                    const { backendApi } = await import(apiModulePath);
                    let sent = 0;
                    backendApi.updateCell = async () => { sent++; };
                    await page.load(rows as any, true);
                    const { updateStatus } = await import('../../core/ui/modules/ui.js' as string);
                    updateStatus('Deleted 1 row');
                    await new Promise(resolve => setTimeout(resolve, 5));

                    assert.strictEqual(page.status(), `items.value was not changed: ${why}. Typed text: "typed"`);
                    assert.strictEqual(page.state.editingCellInfo, null);
                    assert.strictEqual(page.state.activeCellInput, null);
                    assert.strictEqual(await page.edit.finishCellEdit(), true);
                    assert.strictEqual(sent, 0, 'a text no editor shows is not sent');
                });
            }
        });

        it('drops a window whose grid was replaced by a non-grid view', async () => {
            const { container } = installGridDom(520);
            await primeState(2500);
            const {
                renderDataGrid, getVirtualWindowBounds, updateVirtualGridWindow
            } = await import(gridRenderModulePath);

            renderDataGrid(0, 0);
            assert.ok(getVirtualWindowBounds());

            // showLoading()/showErrorState() wipe the container this way.
            container.innerHTML = '';
            container.scrollTop = 500;
            updateVirtualGridWindow();

            assert.strictEqual(getVirtualWindowBounds(), null);
            assert.strictEqual(container.children.length, 0, 'nothing was painted over the wipe');
        });
    });

    describe('the expand button', () => {
        it('is made for the cell that gets focus or, where the text is clipped, the pointer', async () => {
            const { container } = installGridDom(520);
            const doc = (globalThis as any).document;
            doc.addEventListener = () => {};
            const listeners: Record<string, (event: unknown) => void> = {};
            (container as any).addEventListener = (type: string, listener: (event: unknown) => void) => {
                listeners[type] = listener;
            };
            await primeState(2500);
            const { renderDataGrid } = await import(gridRenderModulePath);
            const { initGridInteraction } = await import('../../core/ui/modules/grid-events.js' as string);
            initGridInteraction();
            renderDataGrid(0, 0);
            const cell = (rowIdx: number) => doc.getElementById(`cell-${rowIdx}-0`);
            const buttons = () => queryAll(container, '.expand-icon').map(button => button.ariaLabel);
            const hover = (rowIdx: number, textWidth: number) => {
                const target = cell(rowIdx);
                Object.assign(target.querySelector('.cell-text'), { scrollWidth: textWidth, clientWidth: 100 });
                listeners.mouseover({ target: { closest: () => target } });
            };
            assert.deepStrictEqual(buttons(), []);

            listeners.focusin({ target: cell(3), currentTarget: container });
            assert.deepStrictEqual(buttons(), ['View full content for value, row 4']);

            hover(5, 100);
            assert.strictEqual(buttons().length, 1, 'text that fits gets none under the pointer');
            hover(6, 101);
            hover(3, 101);
            assert.deepStrictEqual(buttons(), [
                'View full content for value, row 4', 'View full content for value, row 7'
            ]);
        });
    });

    describe('a database switch', () => {
        // desktop-host.js activateEntry snapshots the outgoing database's
        // per-database state and restores the incoming one's into `state`;
        // the page's refreshContent then reloads the incoming selection with
        // loadTableData(false) while the OUTGOING grid is still mounted (no
        // spinner on that path). The grid on screen belongs to the other
        // database, so nothing it reports may land in the incoming state.
        const gridEventsModulePath = '../../core/ui/modules/grid-events.js';
        const dbUiStateModulePath = '../../core/ui/modules/db-ui-state.js';
        const countCacheModulePath = '../../core/ui/modules/count-cache.js';
        const COLUMNS = [{ name: 'value', type: 'TEXT', isPrimaryKey: false, notnull: 0 }];
        const ROWS = 2500;

        async function switchHarness(options: { fetchGate?: () => Promise<void> } = {}) {
            const { container } = installGridDom(520);
            const doc = (globalThis as any).document;
            doc.addEventListener = () => {};
            // The real scroll handler, as initGridInteraction installs it.
            const listeners: Record<string, (event: unknown) => void> = {};
            (container as any).addEventListener = (type: string, listener: (event: unknown) => void) => {
                listeners[type] = listener;
            };
            const { state } = await import(stateModulePath);
            const { backendApi } = await import(apiModulePath);
            const { loadTableData } = await import(gridDataModulePath);
            const { initGridInteraction } = await import(gridEventsModulePath);
            const dbUi = await import(dbUiStateModulePath);
            const { invalidateAllCounts } = await import(countCacheModulePath);
            initGridInteraction();

            const originals = {
                fetchTableCount: backendApi.fetchTableCount,
                fetchTableData: backendApi.fetchTableData,
                rowsPerPage: state.rowsPerPage
            };
            state.rowsPerPage = ROWS;
            backendApi.fetchTableCount = async () => ROWS;
            backendApi.fetchTableData = async (table: string) => {
                const db = state.dbId;
                await options.fetchGate?.();
                return { rows: Array.from({ length: ROWS }, (_, i) => [i + 1, `${db}:${table}:${i}`]) };
            };

            /** A database whose table the user selected (sidebar selectTable's load). */
            const openWithTable = async (dbId: string, table: string | null) => {
                const snapshot = dbUi.createPerDbStateSnapshot();
                Object.assign(snapshot, {
                    dbId, isDbConnected: true, selectedTable: table, selectedTableType: 'table',
                    tableColumns: table ? COLUMNS : []
                });
                dbUi.restorePerDbState(snapshot);
                if (table) await loadTableData(true, false);
                return snapshot;
            };
            /** activateEntry's swap; the reload is the caller's, as refreshContent's is. */
            const switchTo = (incoming: Record<string, unknown>) => {
                const outgoing = dbUi.snapshotPerDbState();
                invalidateAllCounts();
                dbUi.restorePerDbState(incoming);
                return outgoing;
            };
            /** The user scrolls the grid on screen. */
            const scroll = (top: number, left: number) => {
                container.scrollTop = top;
                container.scrollLeft = left;
                listeners.scroll({ currentTarget: container });
            };
            const restore = () => {
                backendApi.fetchTableCount = originals.fetchTableCount;
                backendApi.fetchTableData = originals.fetchTableData;
                state.rowsPerPage = originals.rowsPerPage;
                const fresh = dbUi.createPerDbStateSnapshot();
                dbUi.restorePerDbState(fresh);
                invalidateAllCounts();
            };
            return { container, state, loadTableData, openWithTable, switchTo, scroll, restore };
        }

        for (const otherTable of ['items', 'orders']) {
            it(`brings back each database's own scroll, not the grid it replaces (other table: ${otherTable})`, async () => {
                const h = await switchHarness();
                try {
                    const a = await h.openWithTable('db#A', 'items');
                    h.scroll(1078 * ROW, 40);
                    assert.deepStrictEqual(h.state.scrollPosition, { top: 1078 * ROW, left: 40 });

                    const aParked = h.switchTo({});
                    const b = await h.openWithTable('db#B', otherTable);
                    h.scroll(141 * ROW, 0);

                    // Back to A: B's grid is the one on screen until A's rows commit.
                    const bParked = h.switchTo(aParked);
                    assert.strictEqual(await h.loadTableData(false), true);
                    assert.strictEqual(h.state.dbId, 'db#A');
                    assert.deepStrictEqual(h.state.scrollPosition, { top: 1078 * ROW, left: 40 },
                        "A's scroll was overwritten by the grid it replaced");
                    assert.strictEqual(h.container.scrollTop, 1078 * ROW);
                    assert.strictEqual(h.container.scrollLeft, 40);
                    assert.deepStrictEqual(bParked.scrollPosition, { top: 141 * ROW, left: 0 },
                        "B's parked scroll changed while A was active");

                    // And back to B: the same holds the other way.
                    const aParkedAgain = h.switchTo(bParked);
                    assert.strictEqual(await h.loadTableData(false), true);
                    assert.strictEqual(h.state.dbId, 'db#B');
                    assert.deepStrictEqual(h.state.scrollPosition, { top: 141 * ROW, left: 0 });
                    assert.strictEqual(h.container.scrollTop, 141 * ROW);
                    assert.strictEqual(h.container.scrollLeft, 0);
                    assert.deepStrictEqual(aParkedAgain.scrollPosition, { top: 1078 * ROW, left: 40 });
                    void a; void b;
                } finally {
                    h.restore();
                }
            });
        }

        it('ignores scroll events of the grid it replaces before its own rows commit', async () => {
            const h = await switchHarness();
            try {
                await h.openWithTable('db#A', 'items');
                h.scroll(1078 * ROW, 40);
                const aParked = h.switchTo({});
                await h.openWithTable('db#B', 'items');
                h.scroll(141 * ROW, 0);

                const bParked = h.switchTo(aParked);
                // B's grid is still mounted and the user scrolls it before A's
                // reload starts (the switch awaits the schema and columns first).
                h.scroll(200 * ROW, 7);
                assert.deepStrictEqual(h.state.scrollPosition, { top: 1078 * ROW, left: 40 },
                    "a scroll of B's grid was recorded as A's");
                assert.deepStrictEqual(bParked.scrollPosition, { top: 141 * ROW, left: 0 });
                assert.strictEqual(await h.loadTableData(false), true);
                assert.strictEqual(h.container.scrollTop, 1078 * ROW);
                assert.strictEqual(h.container.scrollLeft, 40);
            } finally {
                h.restore();
            }
        });

        it('control: a database whose switch finds no grid on screen restores its scroll', async () => {
            const h = await switchHarness();
            try {
                await h.openWithTable('db#A', 'items');
                h.scroll(1078 * ROW, 40);
                const aParked = h.switchTo({});
                // B has no table selected: databaseSwitched draws the empty state.
                await h.openWithTable('db#B', null);
                h.container.replaceChildren();
                h.switchTo(aParked);
                assert.strictEqual(await h.loadTableData(false), true);
                assert.deepStrictEqual(h.state.scrollPosition, { top: 1078 * ROW, left: 40 });
                assert.strictEqual(h.container.scrollTop, 1078 * ROW);
                assert.strictEqual(h.container.scrollLeft, 40);
            } finally {
                h.restore();
            }
        });

        it('control: a refetch of the table on screen keeps where the user scrolled during it', async () => {
            let gate: ReturnType<typeof createDeferred<void>> | null = null;
            const h = await switchHarness({ fetchGate: () => gate?.promise ?? Promise.resolve() });
            try {
                await h.openWithTable('db#A', 'items');
                h.scroll(300 * ROW, 12);
                gate = createDeferred<void>();
                const load = h.loadTableData(false);
                // Scrolled while the fetch is in flight: the handler ignores it
                // (isGridReloading), the commit reads it from the live grid.
                h.scroll(900 * ROW, 25);
                gate.resolve();
                assert.strictEqual(await load, true);
                assert.deepStrictEqual(h.state.scrollPosition, { top: 900 * ROW, left: 25 });
                assert.strictEqual(h.container.scrollTop, 900 * ROW);
                assert.strictEqual(h.container.scrollLeft, 25);
            } finally {
                h.restore();
            }
        });
    });

    describe('render cost', () => {
        it('keeps the initial render of a large page proportional to the window', async () => {
            // Windowed pass.
            const windowed = installGridDom(520);
            await primeState(2500);
            const { renderDataGrid } = await import(gridRenderModulePath);
            renderDataGrid(0, 0);
            const windowedCreated = windowed.createdCount();
            assert.strictEqual(dataRows(windowed.container).length, 38);

            // Full pass: same page, no measurable viewport → full render.
            const full = installGridDom(undefined);
            await primeState(2500);
            renderDataGrid(0, 0);
            const fullCreated = full.createdCount();
            assert.strictEqual(dataRows(full.container).length, 2500);

            assert.ok(
                windowedCreated < fullCreated / 10,
                `windowed render created ${windowedCreated} nodes; ` +
                `full render created ${fullCreated} — expected >10x reduction`
            );
        });
    });
});
