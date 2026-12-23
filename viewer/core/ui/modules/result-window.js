/**
 * A window of rows for a large SQL console result: the table holds the rows
 * around the view, and a gap row, as high as they are, for each run of rows
 * left out. What a row costs is its layout, not its elements, so only the rows
 * that can be seen, and some beyond, are built.
 *
 * What the table shows is what it would show whole:
 * - Column widths: each header cell carries its column's widest line
 *   (`data-widest`), which the stylesheet lays out with no height, so the
 *   browser's own table layout gives every column its final width at once.
 * - Row heights: a row is as high as the lines of its tallest cell, at the one
 *   line height the stylesheet gives a windowed table.
 * - Selection: the browser's own. Both its ends stay in the table however far
 *   it is scrolled, and so do the first and the last row, so that a Select All
 *   spans every row. A copy takes the rows between from the result
 *   (`unmountedRows`, clipboard.js).
 *
 * SECURITY: values are untrusted database content and only ever text here: the
 * caller builds the cells, and a column's widest line is an attribute that the
 * stylesheet shows with attr().
 */
import { formatCellValueAsText } from './utils.js';

// A result of at most this many rows, or cells, is built whole. So is a wide
// one of a few hundred rows: the rows of one screen of it cost enough that
// building them as it scrolls would be felt, where whole it is slow once.
const WHOLE_ROWS = 100;
const WHOLE_CELLS = 2000;
const WIDE_COLUMNS = 200;
const WIDE_WHOLE_ROWS = 500;
// Rows built beyond each edge of the view: OVERSCAN_ROWS, or in a wide table
// about OVERSCAN_CELLS cells of them. The window moves once half are left.
const OVERSCAN_ROWS = 20;
const OVERSCAN_CELLS = 1000;
const OVERSCAN_LEAST = 2;
// A row of one line and its padding and border, until one has been measured.
const LINE_HEIGHT = 14;
const ROW_EXTRA = 7;
// The tab-size of the page, which sets none.
const TAB_SIZE = 8;

/** Text in which every character is as wide as any other in a monospace font. */
const PLAIN_LINE = /^[\x20-\x7e]*$/;

/** Each gap row's rows: `{ rows, from, to }`. */
const gaps = new WeakMap();

/** Whether a result set is large enough for a window of its rows. */
export function needsWindow({ headers, rows }) {
    return rows.length > (headers.length > WIDE_COLUMNS ? WIDE_WHOLE_ROWS : WHOLE_ROWS)
        && rows.length * headers.length > WHOLE_CELLS;
}

/** The rows a gap row stands for, their cells as the table shows them; null for any other row. */
export function unmountedRows(tr) {
    const gap = gaps.get(tr);
    return gap
        ? gap.rows.slice(gap.from, gap.to).map(row => Array.from(row, value => formatCellValueAsText(value)))
        : null;
}

/**
 * What the rows left out would have given the table: each row's height in
 * lines (0 where every cell is empty) and each column's widest line.
 * `widthOf(text)` is asked only where a line is not PLAIN_LINE.
 */
export function measureRows(rows, columnCount, widthOf) {
    const lines = new Uint8Array(rows.length);
    // By length, and of any other line by width.
    const plain = new Array(columnCount).fill('');
    const other = new Array(columnCount).fill('');
    const otherWidth = new Float64Array(columnCount);
    let tab = 0;
    const widthOfLine = line => line.split('\t').reduce((width, part, index) => {
        if (index === 0) return widthOf(part);
        tab ||= widthOf(' ') * TAB_SIZE;
        return (Math.floor(width / tab) + 1) * tab + widthOf(part);
    }, 0);

    rows.forEach((row, index) => {
        let height = 0;
        for (let column = 0; column < row.length; column++) {
            const text = formatCellValueAsText(row[column]);
            if (text === '') continue;
            if (PLAIN_LINE.test(text)) {
                if (height === 0) height = 1;
                if (column < columnCount && text.length > plain[column].length) plain[column] = text;
                continue;
            }
            const parts = text.split('\n');
            // A line break at the end starts no line.
            height = Math.max(height, parts.length > 1 && text.endsWith('\n') ? parts.length - 1 : parts.length);
            if (column >= columnCount) continue;
            for (const line of parts) {
                if (PLAIN_LINE.test(line)) {
                    if (line.length > plain[column].length) plain[column] = line;
                    continue;
                }
                const width = widthOfLine(line);
                if (width > otherWidth[column]) {
                    otherWidth[column] = width;
                    other[column] = line;
                }
            }
        }
        lines[index] = height;
    });
    const widest = plain.map((line, column) => (
        other[column] !== '' && otherWidth[column] > widthOf(line) ? other[column] : line
    ));
    return { lines, widest };
}

/** The width of a text in the table's font, from a canvas made at the first call. */
function textWidth(table) {
    let context = null;
    return text => {
        if (!context) {
            const { fontSize, fontFamily } = getComputedStyle(table);
            context = document.createElement('canvas').getContext('2d');
            context.font = `${fontSize || '12px'} ${fontFamily || 'monospace'}`;
        }
        return context.measureText(text).width;
    };
}

/**
 * Shows `rows` in `table`, whose only header row is `headerRow` and which
 * scrolls in `pane`, as a window that follows the scrolling.
 *
 * @param {HTMLElement} pane
 * @param {HTMLTableElement} table
 * @param {HTMLTableRowElement} headerRow
 * @param {HTMLTableSectionElement} tbody
 * @param {unknown[][]} rows
 * @param {(row: unknown[]) => HTMLTableRowElement} buildRow
 */
export function windowRows(pane, table, headerRow, tbody, rows, buildRow) {
    const count = rows.length;
    const headers = [...headerRow.children];
    const overscan = Math.max(OVERSCAN_LEAST, Math.min(OVERSCAN_ROWS, Math.floor(OVERSCAN_CELLS / headers.length)));
    const { lines, widest } = measureRows(rows, headers.length, textWidth(table));
    widest.forEach((line, column) => { headers[column].dataset.widest = line; });
    table.classList.add('windowed');
    // The rows in the table are some of the result's: these say which.
    table.setAttribute('aria-rowcount', String(count + 1));
    headerRow.setAttribute('aria-rowindex', '1');

    // The rows in the table, by index, and the window among them, [start, end).
    const mounted = new Map();
    const indexes = new WeakMap();
    let start = 0;
    let end = 0;
    // The row last pressed on: the browser scrolls by keyboard from there.
    let pressed;

    let lineHeight = LINE_HEIGHT;
    let rowExtra = ROW_EXTRA;
    const heights = Float64Array.from(lines, height => rowExtra + height * lineHeight);
    // Where each row starts below the header, and the last one ends.
    const tops = new Float64Array(count + 1);
    const sumHeights = () => { for (let i = 0; i < count; i++) tops[i + 1] = tops[i] + heights[i]; };
    sumHeights();

    /** The row at `y` below the top of the first. */
    function rowAt(y) {
        let low = 0;
        let high = count - 1;
        while (low < high) {
            const middle = (low + high + 1) >> 1;
            if (tops[middle] <= y) low = middle;
            else high = middle - 1;
        }
        return low;
    }

    /** The rows that stay in the table wherever it is scrolled. */
    function heldRows() {
        const held = [0, count - 1, pressed];
        const selection = document.getSelection();
        for (const [node, offset] of [
            [selection?.anchorNode, selection?.anchorOffset],
            [selection?.focusNode, selection?.focusOffset]
        ]) {
            if (!node || !tbody.contains(node)) continue;
            if (node === tbody) held.push(indexes.get(node.childNodes[offset - 1]), indexes.get(node.childNodes[offset]));
            else held.push(indexes.get((node.closest ? node : node.parentElement).closest('tr')));
        }
        return held.filter(index => index !== undefined);
    }

    function createGap() {
        const tr = document.createElement('tr');
        tr.className = 'sql-console-results-gap';
        tr.setAttribute('aria-hidden', 'true');
        tr.appendChild(document.createElement('td'));
        return tr;
    }

    function setGap(tr, from, to) {
        gaps.set(tr, { rows, from, to });
        tr.firstChild.style.height = `${tops[to] - tops[from]}px`;
    }

    /**
     * Makes [from, to) the window. A row that stays is not moved, so a
     * selection that ends in it is left alone. Answers the rows built.
     */
    function mount(from, to) {
        const wanted = new Set(heldRows());
        for (let index = from; index < to; index++) wanted.add(index);
        for (const [index, tr] of mounted) {
            if (wanted.has(index)) continue;
            tr.remove();
            mounted.delete(index);
        }
        const built = [];
        let node = tbody.firstChild;
        let next = 0;
        for (const index of [...wanted].sort((a, b) => a - b)) {
            if (index > next) {
                if (!gaps.has(node)) node = tbody.insertBefore(createGap(), node);
                setGap(node, next, index);
                node = node.nextSibling;
            }
            let tr = mounted.get(index);
            if (tr) {
                // Gaps that have closed.
                while (node !== tr) {
                    const closed = node;
                    node = node.nextSibling;
                    closed.remove();
                }
                node = node.nextSibling;
            } else {
                tr = buildRow(rows[index]);
                tr.setAttribute('aria-rowindex', String(index + 2));
                indexes.set(tr, index);
                mounted.set(index, tr);
                tbody.insertBefore(tr, node);
                built.push(index);
            }
            next = index + 1;
        }
        start = from;
        end = to;
        return built;
    }

    /** Takes new heights, which `change` writes. The rows in view stay where they are. */
    function changeHeights(change) {
        const first = rowAt(pane.scrollTop);
        const before = tops[first];
        change();
        sumHeights();
        for (const tr of tbody.children) {
            const gap = gaps.get(tr);
            if (gap) setGap(tr, gap.from, gap.to);
        }
        if (tops[first] !== before) pane.scrollTop += tops[first] - before;
    }

    /** Follows the view; builds nothing while the pane is not shown. */
    function update() {
        const view = pane.clientHeight;
        if (!(view > 0)) return;
        const first = rowAt(pane.scrollTop);
        const last = rowAt(pane.scrollTop + view);
        const near = overscan / 2;
        if ((start === 0 || first - start >= near) && (end === count || end - 1 - last >= near)) return;
        correctHeights(mount(Math.max(0, first - overscan), Math.min(count, last + 1 + overscan)));
    }

    /** Takes the heights the browser gave rows that are in the table, where they are not the reckoned ones. */
    function correctHeights(inTable) {
        const wrong = [];
        for (const index of inTable) {
            const { height } = mounted.get(index).getBoundingClientRect();
            if (Math.abs(height - heights[index]) > 0.1) wrong.push([index, height]);
        }
        if (wrong.length > 0) changeHeights(() => { for (const [index, height] of wrong) heights[index] = height; });
    }

    /** Reckons the heights anew from a row's own, where a zoom has changed it. */
    function measure() {
        const height = mounted.get(0).getBoundingClientRect().height;
        if (!(height > 0)) return;
        const line = parseFloat(getComputedStyle(mounted.get(0).firstChild).lineHeight) || LINE_HEIGHT;
        const extra = height - lines[0] * line;
        if (line === lineHeight && Math.abs(extra - rowExtra) < 0.01) return;
        lineHeight = line;
        rowExtra = extra;
        changeHeights(() => lines.forEach((most, index) => { heights[index] = rowExtra + most * lineHeight; }));
        correctHeights(mounted.keys());
    }

    mount(0, Math.min(count, overscan));
    pane.addEventListener('scroll', update, { passive: true });
    pane.addEventListener('mousedown', event => { pressed = indexes.get(event.target.closest?.('tr')); });
    if (typeof ResizeObserver !== 'function') return;
    // Runs before the first paint, and when the pane is shown again. A pane
    // that a new run took out of the page is let go.
    const observer = new ResizeObserver(() => {
        if (!pane.isConnected) {
            observer.disconnect();
            return;
        }
        measure();
        update();
    });
    observer.observe(pane);
}
