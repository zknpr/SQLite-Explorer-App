import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { renderConsoleResults } from '../../core/ui/modules/console-results.js';
// @ts-expect-error a module without declarations, as the page's others are
import { measureRows, needsWindow, unmountedRows } from '../../core/ui/modules/result-window.js';

// ---- fake DOM, with the layout the window reads ----------------------------

/** What the page is showing: the pane's height, and what a row's height is. */
const layout = { view: 420, rowHeight: (lines: number) => 7 + 14 * lines };
let selection: Record<string, unknown> | null = null;
let observers: FakeObserver[] = [];

class FakeObserver {
    pane: FakeNode | null = null;
    constructor(readonly notify: () => void) { observers.push(this); }
    observe(pane: FakeNode) { this.pane = pane; }
    disconnect() { this.pane = null; }
}

class FakeNode {
    readonly tagName: string;
    children: FakeNode[] = [];
    parentNode: FakeNode | null = null;
    className = '';
    textContent = '';
    hidden = false;
    type = '';
    title = '';
    scrollTop = 0;
    readonly style: Record<string, string> = {};
    readonly dataset: Record<string, string> = {};
    readonly attributes: Record<string, string> = {};
    readonly classList = { add: (name: string) => { this.className += ` ${name}`; } };
    private readonly listeners = new Map<string, Array<(event: unknown) => void>>();

    constructor(tagName: string) { this.tagName = tagName.toUpperCase(); }

    get childNodes() { return this.children; }
    get firstChild() { return this.children[0] ?? null; }
    get parentElement() { return this.parentNode; }
    get nextSibling(): FakeNode | null {
        const siblings = this.parentNode!.children;
        return siblings[siblings.indexOf(this) + 1] ?? null;
    }
    get isConnected(): boolean { return this === root || this.parentNode?.isConnected === true; }
    get clientHeight() { return this.isConnected && !this.hidden ? layout.view : 0; }

    appendChild(node: FakeNode) { return this.insertBefore(node, null); }
    insertBefore(node: FakeNode, before: FakeNode | null) {
        // Moving an element would take a selection's end out of it.
        assert.equal(node.parentNode, null, 'an element in the table is never moved');
        const at = before === null ? this.children.length : this.children.indexOf(before);
        assert.notEqual(at, -1);
        this.children.splice(at, 0, node);
        node.parentNode = this;
        return node;
    }
    remove() {
        this.parentNode!.children.splice(this.parentNode!.children.indexOf(this), 1);
        this.parentNode = null;
    }
    replaceChildren() { for (const child of [...this.children]) child.remove(); }
    contains(node: FakeNode | null): boolean {
        return node !== null && (node === this || this.contains(node.parentNode));
    }
    closest(tagName: string): FakeNode | null {
        return this.tagName === tagName.toUpperCase() ? this : this.parentNode?.closest(tagName) ?? null;
    }
    setAttribute(name: string, value: string) { this.attributes[name] = value; }
    addEventListener(type: string, listener: (event: unknown) => void) {
        this.listeners.set(type, [...this.listeners.get(type) ?? [], listener]);
    }
    dispatch(type: string, event: unknown = {}) { for (const listener of this.listeners.get(type) ?? []) listener(event); }

    getBoundingClientRect() {
        if (this.clientHeight === 0) return { height: 0 };
        if (isGap(this)) return { height: parseFloat(this.children[0].style.height) };
        const lines = this.children.map(td => td.textContent === '' ? 0 : td.textContent.split('\n').length);
        return { height: layout.rowHeight(Math.max(...lines)) };
    }

    set innerHTML(_value: string) { throw new Error('a result must not use innerHTML'); }
    get innerHTML(): string { throw new Error('a result must not use innerHTML'); }
}

let root: FakeNode;
const isGap = (node: FakeNode) => node.className === 'sql-console-results-gap';

function installPage() {
    const page = globalThis as any;
    page.document = {
        createElement: (tagName: string) => new FakeNode(tagName),
        getSelection: () => selection
    };
    page.getComputedStyle = () => ({ lineHeight: '14px' });
    page.ResizeObserver = FakeObserver;
    root = new FakeNode('div');
}

afterEach(() => {
    const page = globalThis as any;
    delete page.document;
    delete page.getComputedStyle;
    delete page.ResizeObserver;
    selection = null;
    observers = [];
    layout.view = 420;
    layout.rowHeight = lines => 7 + 14 * lines;
});

const find = (node: FakeNode, tagName: string): FakeNode[] => [
    ...(node.tagName === tagName.toUpperCase() ? [node] : []),
    ...node.children.flatMap(child => find(child, tagName))
];

/** Runs the callbacks a browser runs once the page is laid out. */
const layOut = () => { for (const observer of [...observers]) if (observer.pane) observer.notify(); };

function render(rows: unknown[][], headers = ['a', 'b', 'c']) {
    renderConsoleResults(root as unknown as HTMLElement, {
        results: [{ headers, rows, truncated: false }], mutated: false, changes: 0, durationMs: 1
    });
    const pane = root.children[1];
    const tbody = find(pane, 'tbody')[0];
    return {
        pane,
        tbody,
        table: find(pane, 'table')[0],
        scrollTo(top: number) { pane.scrollTop = top; pane.dispatch('scroll'); },
        /** The table's rows as the result's row numbers, a gap as [from, to). */
        shown() {
            let next = 0;
            return tbody.children.map(tr => {
                const at = next;
                if (isGap(tr)) next += unmountedRows(tr).length;
                else next = Number(tr.attributes['aria-rowindex']) - 1;
                return isGap(tr) ? [at, next] : at;
            });
        },
        row: (index: number) => tbody.children.find(tr => tr.attributes['aria-rowindex'] === String(index + 2))
    };
}

/** `count` rows of three cells, every fifth of them two lines high. */
const sampleRows = (count: number) => Array.from({ length: count }, (_, i) => [i, i % 5 ? 'one' : 'two\nlines', null]);
const runOf = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

// ---- which results, and what the rows left out decide ----------------------

test('a small result is built whole, and so is a wide one of a few hundred rows', () => {
    const set = (rows: number, columns: number) => ({ headers: new Array(columns), rows: new Array(rows) });
    for (const [rows, columns] of [[0, 1], [1, 1], [100, 2000], [101, 19], [2000, 1], [500, 201]]) {
        assert.equal(needsWindow(set(rows, columns)), false, `${rows} x ${columns}`);
    }
    for (const [rows, columns] of [[101, 20], [2001, 1], [101, 200], [501, 201], [5000, 2000]]) {
        assert.equal(needsWindow(set(rows, columns)), true, `${rows} x ${columns}`);
    }
});

test('each row\'s height in lines and each column\'s widest line are found', () => {
    // A font whose characters are 10 wide, those outside ASCII 17.
    const widthOf = (text: string) => [...text].reduce((width, character) => width + (character > '~' ? 17 : 10), 0);
    const { lines, widest } = measureRows([
        ['', '', ''],
        ['abc', null, 'one\ntwo\n'],
        ['a\nlonger\nb', '東京都', '\n'],
        ['x'.repeat(140), '123456', 'a\tb'],
        [new Uint8Array(3), 1.5, 'é'],
        ['東京東京', 'more', 'cells', 'than\nthere\nare\nheaders']
    ], 3, widthOf);
    assert.deepEqual([...lines], [0, 2, 3, 1, 1, 4]);
    // 103 characters of a clamped text; 60 wide against 51; a tab to the ninth place.
    assert.deepEqual(widest, ['x'.repeat(100) + '...', '123456', 'a\tb']);
    assert.deepEqual(measureRows([['東京都の住所'], ['1234567890']], 1, widthOf).widest, ['東京都の住所']);
    assert.deepEqual(measureRows([['plain'], ['text']], 1, () => assert.fail('asked for a plain line')).widest, ['plain']);
});

// ---- the window ------------------------------------------------------------

test('a large result holds the rows around the view, with a gap as high as the rows left out', () => {
    installPage();
    const rows = sampleRows(1000);
    const { pane, table, tbody, scrollTo, shown, row } = render(rows);
    layOut();

    const heightOf = (from: number, to: number) => rows.slice(from, to).reduce((sum, [i]) => sum + (Number(i) % 5 ? 21 : 35), 0);
    const total = () => tbody.children.reduce((sum, tr) => sum + tr.getBoundingClientRect().height, 0);
    // 420 px: 18 rows, the last of them the one that starts at 420 or before, and 20 beyond.
    assert.deepEqual(shown(), [...runOf(0, 38), [38, 999], 999]);
    assert.equal(total(), heightOf(0, 1000));

    scrollTo(heightOf(0, 400));
    assert.deepEqual(shown(), [0, [1, 380], ...runOf(380, 438), [438, 999], 999]);
    assert.equal(tbody.children[1].getBoundingClientRect().height, heightOf(1, 380));
    assert.equal(total(), heightOf(0, 1000));
    // The rows a gap stands for, as the table would show them.
    assert.deepEqual(unmountedRows(tbody.children[1]).slice(3, 5), [['4', 'one', 'NULL'], ['5', 'two\nlines', 'NULL']]);
    assert.equal(unmountedRows(row(400)), null);

    // A small scroll builds nothing; a longer one keeps the rows that stay.
    const kept = row(430);
    scrollTo(heightOf(0, 405));
    assert.deepEqual(shown(), [0, [1, 380], ...runOf(380, 438), [438, 999], 999]);
    scrollTo(heightOf(0, 420));
    assert.deepEqual(shown(), [0, [1, 400], ...runOf(400, 458), [458, 999], 999]);
    assert.equal(row(430), kept);

    scrollTo(1e9);
    assert.deepEqual(shown(), [0, [1, 979], ...runOf(979, 1000)]);
    scrollTo(0);
    assert.deepEqual(shown(), [...runOf(0, 38), [38, 999], 999]);
    assert.equal(total(), heightOf(0, 1000));

    // What a screen reader is told of the rows that are not there.
    assert.equal(table.attributes['aria-rowcount'], '1001');
    assert.equal(find(table, 'thead')[0].children[0].attributes['aria-rowindex'], '1');
    assert.deepEqual(tbody.children.filter(isGap).map(tr => tr.attributes['aria-hidden']), ['true']);
    assert.equal(pane.scrollTop, 0);
});

test('the rows a selection ends in, and the one last pressed, stay in the table as they are', () => {
    installPage();
    const { pane, tbody, scrollTo, shown, row } = render(sampleRows(1000));
    layOut();
    const start = row(30)!;
    // A text node has no closest(): its element answers.
    const text = { parentElement: start.children[1], parentNode: start.children[1] };
    selection = { anchorNode: text, anchorOffset: 1, focusNode: text, focusOffset: 1 };
    pane.dispatch('mousedown', { target: row(31)!.children[0] });

    scrollTo(20_000);
    const end = row(850)!;
    selection = { ...selection, focusNode: end, focusOffset: 2 };
    scrollTo(10_000);
    assert.deepEqual(shown().slice(0, 6), [0, [1, 30], 30, 31, [32, 400], 400]);
    assert.deepEqual(shown().slice(-4), [[458, 850], 850, [851, 999], 999]);
    assert.equal(row(30), start);
    assert.equal(row(850), end);
    assert.ok(tbody.contains(text as unknown as FakeNode));

    // An end between two rows, as a script makes it, holds both.
    selection = { anchorNode: tbody, anchorOffset: tbody.children.indexOf(end) + 1, focusNode: root, focusOffset: 0 };
    pane.dispatch('mousedown', { target: pane });
    scrollTo(0);
    assert.deepEqual(shown(), [...runOf(0, 38), [38, 850], 850, [851, 999], 999]);
    selection = null;
    scrollTo(10_000);
    assert.deepEqual(shown().slice(0, 2), [0, [1, 400]]);
});

test('a result shown while the console is closed is built once it opens, and a replaced one is let go', () => {
    installPage();
    layout.view = 0;
    const first = render(sampleRows(1000));
    layOut();
    first.scrollTo(0);
    assert.deepEqual(first.shown(), [...runOf(0, 20), [20, 999], 999]);
    layout.view = 630;
    layOut();
    assert.deepEqual(first.shown(), [...runOf(0, 47), [47, 999], 999]);

    render(sampleRows(3));
    layOut();
    assert.deepEqual(observers.map(observer => observer.pane), [null]);
});

test('where the browser lays a row out at another height, the rows in view stay where they are', () => {
    installPage();
    const { pane, tbody, scrollTo, shown } = render(sampleRows(1000));
    layOut();
    scrollTo(10_000);
    /** How far below the top of the view a row in the table starts. */
    const below = (index: number) => {
        let height = 0;
        for (const tr of tbody.children) {
            if (tr.attributes['aria-rowindex'] === String(index + 2)) return height - pane.scrollTop;
            height += tr.getBoundingClientRect().height;
        }
        return assert.fail(`row ${index} is not in the table`);
    };
    const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 0.01, `${actual}, not ${expected}`);
    near(below(420), -4);

    // Zoomed: a row of one line is 0.5 lower than before, one of two lines 0.7.
    layout.rowHeight = lines => [6.8, 20.5, 34.3][lines];
    layOut();
    near(below(420), -4);
    // Rows built above the view come at heights of their own.
    for (let scrolled = 0; scrolled < 1000; scrolled += 200) {
        const first = shown().find(index => typeof index === 'number' && index > 0 && below(index) >= 0) as number;
        const before = below(first);
        scrollTo(pane.scrollTop - 200);
        near(below(first), before + 200);
    }
});

test('a large result shows hostile headers and values as text only', () => {
    installPage();
    const hostile = '<img src=x onerror=alert(1)>';
    const rows = sampleRows(1000);
    rows[500] = [hostile, hostile + '"\n\'', hostile];
    const { table, scrollTo, row } = render(rows, [hostile, 'b', 'c']);
    layOut();
    scrollTo(500 * 24);
    assert.deepEqual(row(500)!.children.map(td => td.textContent), rows[500]);
    const headers = find(table, 'th');
    assert.equal(headers[0].textContent, hostile);
    assert.deepEqual(headers.map(th => th.dataset.widest), [hostile, hostile + '"', hostile]);
});
