/**
 * Clipboard Operations
 */
import { state } from './state.js';
import { backendApi } from './api.js';
import { updateStatus, updateToolbarButtons } from './ui.js';
import { clearCellSelection, reloadAfterOwnMutation } from './grid.js';
import { noteCellValuesChanged } from './count-cache.js';
import {
    getCellValueForDisplay,
    getCellMutationBlockReason,
    getOrderedColumnIndices,
    getOrderedRowIndices,
    getOversizedCellMetadata,
    getPageSize,
    getRowDataOffset,
    getRowId,
    clearExactIntegerText,
    clearOversizedCellMetadata
} from './data-utils.js';
import { validateRowId, escapeIdentifier, getErrorMessage } from './utils.js';
import { confirmLargeChange, LARGE_CHANGE_WARNING_THRESHOLD } from './large-change-guard.js';
import { saveHint } from './platform.js';
import { operationDatabase } from './operation-database.js';
import { changeShownRows, reloadChangedTable, shownRowsOf } from './shown-rows.js';
import { noteEditIntent } from './edit-intent.js';
import { unmountedRows } from './result-window.js';
import { createCsvTextInspection, inspectCsvTextChunk } from '../../../src/core/export-encoding.ts';

const TRUNCATED_COPY_NOTICE =
    'Copy blocked: selection contains truncated data. Use Open Full Content for one cell or Export for complete rows.';
let isClearingSelectedCellValues = false;

/*
 * A copy a spreadsheet could read a formula from also carries its cells as an
 * HTML table (text/html), which spreadsheets paste in place of the text: a
 * cell that could start a formula, at its own start or, cut there by a tab or
 * line break in it, at the start of a later piece, behind a quote a
 * spreadsheet may take off or not, is marked as text for Excel and LibreOffice, so a database value or
 * column name such as =HYPERLINK(...), =WEBSERVICE (A1) or a DDE link is
 * pasted as the text it is. text/plain stays exactly the text the copy has
 * always written. A copy with no such cell writes text/plain alone,
 * as before, whatever tabs and line breaks its values hold: editors that take
 * HTML (Notes, Mail, Word) would paste a note of several lines as a table.
 *
 * Excel reads the text mark from mso-number-format, LibreOffice from sdnum.
 * Measured with LibreOffice 26.8: a formula in an unmarked cell runs, and one
 * in a cell marked with mso-number-format alone runs too; with sdnum it is
 * text. WebKit (WKWebView on macOS) rewrites the HTML a page puts on the
 * pasteboard: it keeps sdnum, drops the mso-* styles, writes &nbsp; as U+00A0
 * and a bare tab as a space (measured). Chromium, the engine WebView2 embeds, writes it as
 * given, and so does the shell, which adds a copy's HTML to the item the
 * page's own write of its text made (writeCopy).
 */
const TEXT_CELL = '<td style="mso-number-format:\'\\@\'" sdnum="1033;0;@">';
const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const SPACES = '<span style="mso-spacerun:yes">';
const TABS = '<span style="white-space:pre">';

const isDigit = code => code >= 48 && code <= 57;

/** Where the run of digits from `index` on ends, before `end`. */
function digitsEnd(text, index, end) {
    while (index < end && isDigit(text.charCodeAt(index))) index++;
    return index;
}

/**
 * Whether text.slice(start, end) is a number as text, which a spreadsheet
 * reads as that number and no formula can be written in (no letter but an
 * exponent's, no bracket, quote or bar):
 * /^[+-]?(?:\d+(?:[.,]\d+)*|[.,]\d+)(?:[eE][+-]?\d+)?$/, read in place.
 */
function plainNumberAt(text, start, end) {
    let at = start;
    let code = text.charCodeAt(at);
    if (at < end && (code === 43 || code === 45)) code = text.charCodeAt(++at);
    if (at < end && isDigit(code)) {
        at = digitsEnd(text, at, end);
        // ([.,]\d+)*
        while (at + 1 < end && (text.charCodeAt(at) === 46 || text.charCodeAt(at) === 44) && isDigit(text.charCodeAt(at + 1))) {
            at = digitsEnd(text, at + 1, end);
        }
    } else if (at + 1 < end && (code === 46 || code === 44) && isDigit(text.charCodeAt(at + 1))) {
        at = digitsEnd(text, at + 1, end);
    } else {
        return false;
    }
    if (at < end && (text.charCodeAt(at) === 101 || text.charCodeAt(at) === 69)) {
        let exponent = at + 1;
        if (exponent < end && (text.charCodeAt(exponent) === 43 || text.charCodeAt(exponent) === 45)) exponent++;
        if (exponent >= end || !isDigit(text.charCodeAt(exponent))) return false;
        at = digitsEnd(text, exponent, end);
    }
    return at === end;
}

/**
 * Whether text.slice(start, stop), which holds no tab or line break, starts
 * with what the CSV export also treats as a formula (= + - @ or their
 * full-width forms, after any spaces or format characters) and is not a plain
 * number. Where its first character is a quote, the quotes before the formula
 * are read past as well: a spreadsheet may take them off a pasted field, so
 * "=1+1" in quotes could run. A quote further in is the text's own (indented
 * JSON), and ends the start.
 */
function startsFormula(text, start, stop) {
    // Read in place, one table lookup a code unit, up to the first that is no
    // space or format character: the lines of indented text each start with spaces.
    const quoted = start < stop && text.charCodeAt(start) === QUOTE;
    for (let at = start; at < stop; at++) {
        const kind = leadKind(text.charCodeAt(at));
        if (kind === LEAD_FORMULA) return !plainNumberAt(text, start, stop);
        if (kind === LEAD_OTHER || (kind === LEAD_QUOTE && !quoted)) return false;
        if (kind === LEAD_SURROGATE) {
            const character = String.fromCodePoint(text.codePointAt(at));
            const inspection = createCsvTextInspection();
            inspectCsvTextChunk(inspection, character);
            if (!inspection.prefixOpen) return false;
            at += character.length - 1;
        }
    }
    return false;
}

/**
 * Whether a cell's text needs the text mark: a piece of it, cut at each tab,
 * line feed and carriage return, where a spreadsheet pasting it as text starts
 * another cell, starts a formula (startsFormula). A copy's whole text needs it
 * when, and only when, one of its cells does: tabs and line breaks join them.
 */
function needsTextMark(text) {
    let tab = text.indexOf('\t');
    let line = text.indexOf('\n');
    let cr = text.indexOf('\r');
    for (let start = 0; ;) {
        let stop = text.length;
        if (tab !== -1) stop = tab;
        if (line !== -1 && line < stop) stop = line;
        if (cr !== -1 && cr < stop) stop = cr;
        if (startsFormula(text, start, stop)) return true;
        if (stop === text.length) return false;
        if (stop === tab) tab = text.indexOf('\t', stop + 1);
        else if (stop === line) line = text.indexOf('\n', stop + 1);
        else cr = text.indexOf('\r', stop + 1);
        start = stop + 1;
    }
}

/**
 * A cell's text as HTML that reads back as the same text: escaped, a line
 * break kept inside the cell, and what HTML would collapse or trim in a span
 * that says what it is. Spaces are written as Office writes a run of ordinary
 * spaces: &nbsp; under mso-spacerun:yes (Office HTML reference, "White
 * Space"); without that mark &nbsp; is U+00A0. Tabs are under white-space:pre,
 * which keeps them in HTML. LibreOffice 26.8 reads both back as the
 * characters they were (measured on an HTML file opened in Calc; it takes
 * any &nbsp; as a space, and drops the first of leading spaces written as
 * spaces). Excel was not measured.
 */
function cellHtml(text) {
    return text.split(/\r\n|\r|\n/).map(line => line
        .replace(/[&<>"]/g, character => HTML_ESCAPES[character])
        .replace(/ {2,}|^ +| +$/g, spaces => SPACES + '&nbsp;'.repeat(spaces.length) + '</span>')
        .replace(/\t+/g, tabs => TABS + '&#9;'.repeat(tabs.length) + '</span>')
    ).join('<br style="mso-data-placement:same-cell">');
}

// A character cellHtml writes otherwise, or a space it writes as &nbsp;: a
// cell with none is its own HTML, and holds no tab or line break.
const HTML_SPECIAL = /[&<>"\t\r\n]|^ | $| {2}/;

/**
 * The copy's cells as an HTML table, each needing the text mark marked, or
 * null when none needs it, unless `always`. `rows`: the cells as text, a row
 * an array. A marked cell starts with TEXT_CELL, '<td style', an unmarked one
 * with '<td>': the fourth code unit tells them apart.
 */
function cellsHtml(rows, always = false) {
    let html = '<meta charset="utf-8"><table>';
    let marked = false;
    for (const cells of rows) {
        html += '<tr>';
        for (const text of cells) {
            const cell = cellHtmlOf(text);
            if (cell.charCodeAt(3) === 32) marked = true;
            html += cell;
        }
        html += '</tr>';
    }
    return marked || always ? html + '</table>' : null;
}

/**
 * Walks a copy's text whose cells hold no tab or line break (the rows are its
 * lines, the cells their tab-separated fields): visit(start, stop, special,
 * rowEnds) for each cell, `special` when its text is one HTML_SPECIAL finds
 * (the characters cellHtml writes otherwise are found in one scan of the
 * text), `rowEnds` when a line break follows it.
 */
function forEachTextCell(text, visit) {
    let start = 0;
    let nextTab = text.indexOf('\t');
    let nextBreak = text.indexOf('\n');
    const specials = /[&<>"\r]| {2}/g;
    let nextSpecial = specials.exec(text)?.index ?? -1;
    for (;;) {
        const end = nextTab !== -1 && (nextBreak === -1 || nextTab < nextBreak) ? nextTab : nextBreak;
        const stop = end === -1 ? text.length : end;
        let special = stop > start && (text.charCodeAt(start) === 32 || text.charCodeAt(stop - 1) === 32);
        if (nextSpecial !== -1 && nextSpecial < stop) {
            special = true;
            specials.lastIndex = stop;
            nextSpecial = specials.exec(text)?.index ?? -1;
        }
        visit(start, stop, special, end !== -1 && end !== nextTab);
        if (end === -1) return;
        if (end === nextTab) nextTab = text.indexOf('\t', end + 1);
        else nextBreak = text.indexOf('\n', end + 1);
        start = end + 1;
    }
}

/**
 * Whether the cell text.slice(start, stop) needs the text mark; `special`:
 * HTML_SPECIAL finds it. The one decision the page's HTML and the payload
 * the shell builds its HTML from are both made by.
 */
function cellNeedsMarkAt(text, start, stop, special) {
    // Not special: no tab or line break, so the cell is one piece.
    return special ? needsTextMark(text.slice(start, stop)) : startsFormula(text, start, stop);
}

/** cellsHtml for a copy's text whose cells hold no tab or line break (forEachTextCell). */
function cellsHtmlOfText(text) {
    let html = '<meta charset="utf-8"><table><tr>';
    let marked = false;
    // The cells from `from` on that need neither the mark nor cellHtml are
    // their own HTML, so a run of them is written at once: each tab ends a
    // cell and starts the next, each line break a row.
    let from = 0;
    forEachTextCell(text, (start, stop, special, rowEnds) => {
        const mark = cellNeedsMarkAt(text, start, stop, special);
        if (!mark && !special) return;
        if (mark) marked = true;
        if (from < start) {
            html += '<td>' + plainCellsHtml(text.slice(from, start - 1)) + '</td>' +
                (text.charCodeAt(start - 1) === 10 ? '</tr><tr>' : '');
        }
        const cell = text.slice(start, stop);
        html += (mark ? TEXT_CELL : '<td>') + (special ? cellHtml(cell) : cell) + '</td>';
        if (rowEnds) html += '</tr><tr>';
        from = stop + 1;
    });
    if (!marked) return null;
    if (from <= text.length) html += '<td>' + plainCellsHtml(text.slice(from)) + '</td>';
    return html + '</tr></table>';
}

/** Cells that are their own HTML, joined by tabs and line breaks, as cellsHtml writes them but their first '<td>' and last '</td>'. */
function plainCellsHtml(cells) {
    return cells.replaceAll('\t', '</td><td>').replaceAll('\n', '</td></tr><tr><td>');
}

/** One cell as cellsHtml writes it: '<td>' or the marked TEXT_CELL, its HTML, '</td>'. */
function cellHtmlOf(text) {
    const special = HTML_SPECIAL.test(text);
    return (cellNeedsMarkAt(text, 0, text.length, special) ? TEXT_CELL : '<td>') +
        (special ? cellHtml(text) : text) + '</td>';
}

// What the shell takes (src-tauri/src/clipboard.rs): at most this many cells
// and bytes.
const MAX_SHELL_COPY_CELLS = 16_777_216;
const MAX_SHELL_COPY_BYTES = 256 * 1024 * 1024;
let utf8Encoder = null;

/** Whether `text` holds no lone surrogate (String.prototype.isWellFormed: Safari 16.4 and later). */
function wellFormed(text) {
    return typeof text.isWellFormed === 'function' ? text.isWellFormed() : !/\p{Cs}/u.test(text);
}

/**
 * What the shell's body needs of a copy's cells, gathered while the copy's
 * text is built (noteCopyCell), so no pass over the values follows the copy:
 * each cell's length in UTF-16 code units, row-major, and, once
 * markCopyCells has read the text, a bit per cell that needs the text mark
 * (bit i & 7 of byte i >> 3). `capacity`: at least the cells the copy will
 * have.
 */
function createCopyCells(capacity) {
    return { lengths: new Uint32Array(capacity), marks: new Uint8Array(Math.ceil(capacity / 8)), count: 0, marked: false };
}

/** Notes the copy's next cell, `value` as the text holds it. */
function noteCopyCell(cells, value) {
    cells.lengths[cells.count++] = value.length;
}

/**
 * Marks the copy's cells that need the text mark (needsTextMark), reading
 * each from `text`, where the cells lie end to end by their lengths with one
 * separator after each but the last. A cell holding a tab, carriage return or
 * line break, found with one indexOf a break or separator, and a cell whose
 * first code unit could start a formula (mayStartFormula, a table lookup) that
 * is not a plain number are judged whole once the walk is done. With
 * `separators` false no cell holds a tab or line break (a cell copy writes
 * them as spaces), and only carriage returns are looked for.
 */
function markCopyCells(text, cells, separators) {
    const { lengths, marks, count } = cells;
    // A RegExp, not indexOf: V8's optimizing compiler repeats an indexOf placed
    // here for every cell of the walk, since it has no side effect, and each
    // read the whole text of a copy that holds no carriage return. A copy of
    // 300,000 cells takes 0.1 to 0.2 s; after 8 to 15 in a row each then froze
    // the page for 49 s or more (measured on WebView2 159; Chromium 159 and
    // Chrome 146 on macOS froze too). The searches below run under a condition
    // and were not seen repeated.
    let cr = text.search(/\r/);
    let tab = separators ? text.indexOf('\t') : -1;
    let line = separators ? text.indexOf('\n') : -1;
    // The cells to judge whole, index and start in pairs, those holding a tab
    // or line break apart from the rest, judged in loops of their own after
    // the walk.
    const candidates = [];
    const broken = [];
    let start = 0;
    for (let index = 0; index < count; index++) {
        const end = start + lengths[index];
        if ((cr !== -1 && cr < end) || (tab !== -1 && tab < end) || (line !== -1 && line < end)) {
            broken.push(index, start);
            while (cr !== -1 && cr < end) cr = text.indexOf('\r', cr + 1);
        } else if (end > start && mayStartFormula(text.charCodeAt(start)) && !plainNumberAt(text, start, end)) {
            candidates.push(index, start);
        }
        // Past the cell and the separator after it.
        while (tab !== -1 && tab <= end) tab = text.indexOf('\t', tab + 1);
        while (line !== -1 && line <= end) line = text.indexOf('\n', line + 1);
        start = end + 1;
    }
    const mark = index => {
        marks[index >> 3] |= 1 << (index & 7);
        cells.marked = true;
    };
    for (let at = 0; at < candidates.length; at += 2) {
        const index = candidates[at];
        const from = candidates[at + 1];
        if (startsFormula(text, from, from + lengths[index])) mark(index);
    }
    for (let at = 0; at < broken.length; at += 2) {
        const index = broken[at];
        const from = broken[at + 1];
        if (needsTextMark(text.slice(from, from + lengths[index]))) mark(index);
    }
}

/** The copy's cells, a row an array, cut from its text by their lengths (createCopyCells). */
function cellsOfText(text, cells, columnCount) {
    const rows = [];
    let start = 0;
    for (let index = 0; index < cells.count; index += columnCount) {
        const row = [];
        for (let column = 0; column < columnCount; column++) {
            const end = start + cells.lengths[index + column];
            row.push(text.slice(start, end));
            start = end + 1;
        }
        rows.push(row);
    }
    return rows;
}

/**
 * The copy as the shell's write_copy takes it, which builds the same HTML as
 * cellsHtml from it: "SXCP", version 1, the row and column counts, each
 * cell's length in UTF-16 code units, a bit per cell that needs the text
 * mark (bit i & 7 of byte i >> 3), then the text as UTF-8; the counts and
 * lengths little-endian, as on every target the app is built for. `cells`:
 * the cells as the text was built (createCopyCells); `separators`: whether a
 * cell may hold a tab or line break (markCopyCells). False when no cell
 * needs the mark; null when the shell cannot take it (a lone surrogate, which
 * UTF-8 cannot carry, or past its bounds).
 */
function shellCopyBody(text, rowCount, columnCount, cells, separators) {
    const count = rowCount * columnCount;
    if (rowCount < 1 || columnCount < 1 || count > MAX_SHELL_COPY_CELLS || cells.count !== count) return null;
    markCopyCells(text, cells, separators);
    if (!cells.marked) return false;
    if (!wellFormed(text)) return null;
    const head = 16 + count * 4 + Math.ceil(count / 8);
    if (head + text.length > MAX_SHELL_COPY_BYTES) return null;
    // Room for the text as ASCII; more only when it is not.
    let bytes = new Uint8Array(head + text.length);
    const words = new Uint32Array(bytes.buffer, 0, 4);
    bytes.set([0x53, 0x58, 0x43, 0x50]);
    words[1] = 1;
    words[2] = rowCount;
    words[3] = columnCount;
    new Uint32Array(bytes.buffer, 16, count).set(cells.lengths.subarray(0, count));
    bytes.set(cells.marks.subarray(0, Math.ceil(count / 8)), 16 + count * 4);
    utf8Encoder ??= new TextEncoder();
    let { read, written } = utf8Encoder.encodeInto(text, bytes.subarray(head));
    if (read < text.length) {
        const rest = text.slice(read);
        const grown = new Uint8Array(head + written + rest.length * 3);
        grown.set(bytes.subarray(0, head + written));
        bytes = grown;
        written += utf8Encoder.encodeInto(rest, bytes.subarray(head + written)).written;
        if (head + written > MAX_SHELL_COPY_BYTES) return null;
    }
    return bytes.subarray(0, head + written);
}

// What a UTF-16 code unit is at the start of a text: a formula character, a
// space or format character that inspectCsvTextChunk reads past, neither, a
// surrogate, whose code point may be one it reads past (an astral format
// character) and is left to it, or a quote (startsFormula). 0: not yet known.
// Filled from inspectCsvTextChunk itself, so the two never disagree.
const LEAD_OTHER = 1;
const LEAD_FORMULA = 2;
const LEAD_IGNORED = 3;
const LEAD_SURROGATE = 4;
const LEAD_QUOTE = 5;
const QUOTE = 34;
const leadKinds = new Uint8Array(0x10000).fill(LEAD_SURROGATE, 0xd800, 0xe000).fill(LEAD_QUOTE, QUOTE, QUOTE + 1);

function leadKind(code) {
    let kind = leadKinds[code];
    if (kind === 0) {
        const inspection = createCsvTextInspection();
        inspectCsvTextChunk(inspection, String.fromCharCode(code));
        kind = inspection.dangerousPrefix ? LEAD_FORMULA : inspection.prefixOpen ? LEAD_IGNORED : LEAD_OTHER;
        leadKinds[code] = kind;
    }
    return kind;
}

/** Whether a cell starting with this code unit can need the text mark for its start. */
function mayStartFormula(code) {
    return leadKind(code) !== LEAD_OTHER;
}

/**
 * Whether a copy's text (`rowCount` rows of `columnCount` cells) splits back
 * into its cells: no carriage return, and no more tabs and line breaks than
 * the grid joins with, so no cell holds one.
 */
function copySplitsIntoCells(text, rowCount, columnCount) {
    if (text.includes('\r')) return false;
    let tabs = 0;
    for (let at = text.indexOf('\t'); at !== -1; at = text.indexOf('\t', at + 1)) tabs++;
    let breaks = 0;
    for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) breaks++;
    return tabs === rowCount * Math.max(columnCount - 1, 0) && breaks === Math.max(rowCount - 1, 0);
}

/**
 * The copies made in this page, numbered: the grid's, and every copy or cut of
 * the document's own (the console, an input). The page writes a copy's HTML
 * itself only while that copy is the last.
 */
let copySequence = 0;
const countDocumentCopy = () => { copySequence++; };

/** Counts the document's own copies and cuts from here on: once each, the same listener however often it is added. */
function countDocumentCopies() {
    for (const type of ['copy', 'cut']) globalThis.document?.addEventListener?.(type, countDocumentCopy, true);
}

/**
 * Asks the shell for a copy's ticket (backendApi.copyTicket) as the copy
 * starts, from its key press, before any of the copy's work, which runs while
 * the request travels: the shell checks then that the window has focus and the
 * user's input is fresh, and the copy's body redeems the ticket once the text
 * is written (writeCopy), so the copy's own work, however long, does not count
 * against the input. Null where there is no shell route; otherwise a promise of
 * the ticket's number, or of null when the shell refused one.
 */
function requestCopyTicket() {
    const ask = backendApi.copyTicket;
    if (typeof ask !== 'function' || typeof backendApi.writeCopy !== 'function') return null;
    let asked;
    try {
        // Called here, not after an await: the request leaves before the copy's work.
        asked = ask();
    } catch (error) {
        asked = Promise.reject(error);
    }
    return Promise.resolve(asked).then(
        number => (Number.isSafeInteger(number) && number > 0 ? number : null),
        error => {
            console.warn('Copy: the shell gave the copy no ticket:', error);
            return null;
        }
    );
}

/**
 * Writes the copy's text, and its cells as HTML when one needs the text mark.
 * Where the shell adds a copy's HTML (backendApi.writeCopy, with `ticket`
 * from requestCopyTicket), the page writes the text alone first, as it did at
 * 4d9d880 and at that cost, and returns; in a task of its own after that, once
 * the shell has issued the ticket, it puts the cells in a body
 * (shellCopyBody: their lengths were noted as the text was built, and each
 * cell that holds a tab or line break, or whose start could be a formula, is
 * read from the text then) and, for a copy one of whose cells needs the mark,
 * sends the shell the body with the ticket, and the shell builds the HTML and
 * adds it to what the text's write put on the clipboard while the clipboard
 * still holds it. WebKit
 * runs a markup sanitizer over every HTML a page writes, at a cost that grows
 * with it, which the shell does not. Where the shell refuses the copy, or
 * cannot take it, and the page still has focus and no copy or cut was made in
 * it since, the page writes both flavors itself. Where there is no shell route, both
 * flavors go first through a copy event from execCommand('copy'), which
 * WebKit and Chromium fire from the key press with nothing selected
 * (measured), and fill from clipboardData.setData. Where no copy event comes,
 * they go through the asynchronous clipboard as one ClipboardItem. Only where
 * that is missing or refused is the text written alone, as at 4d9d880, and
 * that is logged.
 */
async function writeCopy(clipboardText, needsMark, htmlOf, shellBodyOf, ticket) {
    // `needsMark()`: whether a cell needs the mark, found with no pass of its
    // own over the cells. The cells are read one by one (`htmlOf()`:
    // cellsHtml) only when it is true; when none needs the mark the copy is
    // the text alone whatever it says. `shellBodyOf()` (shellCopyBody) takes
    // what the copy noted of its cells as the text was built.
    const sequence = ++copySequence;
    const addHtmlInShell = backendApi.writeCopy;
    if (typeof addHtmlInShell !== 'function' || !ticket) {
        return writeCopyInPage(clipboardText, needsMark() ? htmlOf() : null);
    }
    countDocumentCopies();
    await navigator.clipboard.writeText(clipboardText);
    setTimeout(() => {
        addCopyHtml(clipboardText, needsMark, htmlOf, shellBodyOf, addHtmlInShell, ticket, sequence)
            .catch(error => console.warn('Copy: the copy\'s HTML was not added:', error));
    }, 0);
}

/** writeCopy's second step: the HTML of a copy whose text is on the clipboard. */
async function addCopyHtml(clipboardText, needsMark, htmlOf, shellBodyOf, addHtmlInShell, ticket, sequence) {
    // The ticket the copy's key press asked for: issued while the input was
    // fresh, it holds however long the copy's own work took.
    const number = await ticket;
    if (number !== null) {
        let body = null;
        try {
            // Finds the cells that need the mark itself, so no needsMark() pass comes first.
            body = shellBodyOf();
        } catch (error) {
            console.warn('Copy: the copy could not be put in a body for the shell:', error);
        }
        // False: no cell needs the mark, and the text alone is the copy.
        if (body === false) return;
        if (body !== null) {
            try {
                // True: the shell took it, and adds the HTML to the item the text
                // went to if that is still on the clipboard. It answers before it
                // looks, so the answer says nothing of what the clipboard holds.
                if (await addHtmlInShell(body, number) === true) return;
            } catch (error) {
                console.warn('Copy: the shell did not take the copy\'s HTML:', error);
            }
        }
    }
    if (!needsMark()) return;
    // Both flavors from the page, as where there is no shell route: only while
    // this page has focus and no copy or cut was made in it since, so a newer
    // copy made in this page is not overwritten. The page cannot see one
    // another program made while the focus stayed here.
    if (sequence !== copySequence || globalThis.document?.hasFocus?.() !== true) {
        console.warn('Copy: the text alone is on the clipboard; a spreadsheet pasting it is not guarded against formulas.');
        return;
    }
    return writeCopyInPage(clipboardText, htmlOf());
}

async function writeCopyInPage(clipboardText, html) {
    if (html === null) {
        await navigator.clipboard.writeText(clipboardText);
        return;
    }
    if (writeThroughCopyEvent(clipboardText, html)) return;
    const Item = globalThis.ClipboardItem;
    if (typeof Item === 'function' && typeof navigator.clipboard?.write === 'function') {
        try {
            await navigator.clipboard.write([new Item({
                'text/plain': new Blob([clipboardText], { type: 'text/plain' }),
                'text/html': new Blob([html], { type: 'text/html' })
            })]);
            return;
        } catch (error) {
            console.warn('Copy: the clipboard refused the cells as HTML:', error);
        }
    }
    console.warn('Copy: the text alone is written; a spreadsheet pasting it is not guarded against formulas.');
    await navigator.clipboard.writeText(clipboardText);
}

/** Puts both flavors on the clipboard through a copy event; false if none came. */
function writeThroughCopyEvent(clipboardText, html) {
    const doc = globalThis.document;
    if (typeof doc?.execCommand !== 'function' || typeof doc.addEventListener !== 'function') return false;
    let written = false;
    const fill = event => {
        if (!event.clipboardData) return;
        event.clipboardData.setData('text/plain', clipboardText);
        event.clipboardData.setData('text/html', html);
        event.preventDefault();
        event.stopImmediatePropagation();
        written = true;
    };
    doc.addEventListener('copy', fill, true);
    try {
        doc.execCommand('copy');
    } catch (error) {
        console.warn('Copy: the copy command failed:', error);
    } finally {
        doc.removeEventListener('copy', fill, true);
    }
    return written;
}

/**
 * Guards a copy of text selected with the mouse: the grid's cells, console
 * results or any other text of the page, which the browser copies itself with
 * HTML of its own. Where a piece of it could start a formula, the copy is
 * written as the grid writes its own, its cells taken from the table it lies in
 * (selectedTableRows), otherwise cut at the text's tabs and line breaks, short
 * rows filled with empty cells. Any other copy is left to the browser, and so is one from a text field or an editor, or
 * one already handled (the inspector's, which writes its own the same way).
 * The browser cannot copy the rows a large console result leaves out of its
 * table: a selection that spans some is always written here, as the browser
 * would write it from the whole table where no piece could start a formula.
 * Registered for the document's copy events, which the keyboard and a menu
 * both cause.
 */
export function guardSelectedTextCopy(event) {
    if (event.defaultPrevented || !event.clipboardData) return;
    if (event.target?.closest?.('input, textarea, [contenteditable]')) return;
    const selection = document.getSelection();
    const selected = selection?.toString() ?? '';
    const unmounted = selectsUnmountedRows(selection);
    if (!unmounted && !needsTextMark(selected)) return;

    let rows = selectedTableRows(selection, selected)
        ?? cellsOfPlainText(selected);
    if (unmounted && !needsTextMark(textOfRows(rows))) {
        writeRows(event.clipboardData, rows);
        event.preventDefault();
        return;
    }
    const width = rows.reduce((most, row) => Math.max(most, row.length), 0);
    rows = rows.map(row => row.map(text => text.replace(/\r\n|[\t\r\n]/g, ' ')));
    for (const row of rows) while (row.length < width) row.push('');
    writeSelectedTextCopy(event, textOfRows(rows), rows);
}

/**
 * Gives a drag of selected text the rows that a large console result leaves
 * out of its table, as guardSelectedTextCopy gives them to a copy. Any other
 * drag is the browser's own. Registered for the document's dragstart events.
 */
export function completeSelectedTextDrag(event) {
    const selection = document.getSelection();
    if (event.defaultPrevented || !event.dataTransfer || !selectsUnmountedRows(selection)) return;
    if (!selection.containsNode(event.target, true)) return;
    const selected = selection.toString();
    writeRows(event.dataTransfer, selectedTableRows(selection, selected) ?? cellsOfPlainText(selected));
}

/** Rows of cells as the text a table's rows copy as. */
function textOfRows(rows) {
    return rows.map(row => row.join('\t')).join('\n');
}

/** Writes rows of cells as text and as an HTML table, the two flavors a browser copies a table's cells in. */
function writeRows(transfer, rows) {
    transfer.setData('text/plain', textOfRows(rows));
    transfer.setData('text/html', cellsHtml(rows, true));
}

/** Whether the selection spans rows that are not in the page (result-window.js). */
function selectsUnmountedRows(selection) {
    if (!selection || selection.rangeCount !== 1) return false;
    const range = selection.getRangeAt(0);
    const { commonAncestorContainer: ancestor } = range;
    return [...(ancestor.nodeType === Node.ELEMENT_NODE ? ancestor : ancestor.parentElement)
        ?.querySelectorAll('.sql-console-results-gap') ?? []].some(row => spansGap(range, row));
}

/** Whether a range goes over a gap row that is shown, from before it to after it. */
function spansGap(range, row) {
    return range.intersectsNode(row) && row.getClientRects().length > 0
        && !row.contains(range.startContainer) && !row.contains(range.endContainer);
}

/** A text's cells, a row an array, cut at its tabs and line breaks. */
function cellsOfPlainText(text) {
    return text.replace(/\r\n?/g, '\n').split('\n').map(line => line.split('\t'));
}

/**
 * The selected text's cells, a row an array, where it holds cells of a table:
 * those as they lie in it, and the text outside it in rows of its own. Null
 * when it holds none, or not a table's cells in one piece. Read from the table:
 * the selection's own text has a line break, not a tab, between two of the
 * grid's cells, whose text is in a block of its own. The grid's row numbers and
 * headers are left out, also where the browser selects them: WebKitGTK 2.52
 * does, whatever their user-select says. The rows a large console result
 * leaves out of its table come from the result.
 */
function selectedTableRows(selection, selected) {
    if (selection.rangeCount !== 1) return null;
    const range = selection.getRangeAt(0);
    const ancestor = range.commonAncestorContainer;
    const root = ancestor.nodeType === Node.ELEMENT_NODE ? ancestor : ancestor.parentElement;
    const ownRow = root?.closest('tr');
    const tables = new Map();
    let spansGaps = false;
    for (const row of ownRow ? [ownRow] : root?.querySelectorAll('tr') ?? []) {
        // A row that is not shown (a closed console's) is not in the selected text.
        if (!range.intersectsNode(row) || row.getClientRects().length === 0) continue;
        const table = row.closest('table');
        if (!tables.has(table)) tables.set(table, { rows: [], everything: '' });
        const found = tables.get(table);
        const unmounted = unmountedRows(row);
        if (unmounted) {
            // Not in the selected text either: only the rows in the table are looked for there.
            if (!spansGap(range, row)) continue;
            for (const cells of unmounted) found.rows.push(cells);
            spansGaps = true;
            continue;
        }
        const cells = [];
        let everything = '';
        for (const cell of row.cells) {
            if (!range.intersectsNode(cell)) continue;
            const part = document.createRange();
            part.selectNodeContents(cell);
            if (range.compareBoundaryPoints(Range.START_TO_START, part) > 0) part.setStart(range.startContainer, range.startOffset);
            if (range.compareBoundaryPoints(Range.END_TO_END, part) < 0) part.setEnd(range.endContainer, range.endOffset);
            const text = part.toString();
            everything += text;
            if (cell.matches('.row-number, .header-cell, .virtual-column-spacer')) continue;
            // The selection only touches this cell, at its start or end.
            if (text === '' && cell.textContent !== '') continue;
            cells.push(text);
        }
        if (cells.length > 0) found.rows.push(cells);
        found.everything += everything;
    }

    // Each table's cells are found in the selected text by their characters,
    // white space aside, which the browser writes its own way: with the row
    // numbers and headers, or else without them.
    const letters = text => text.replace(/\s+/g, '');
    const all = letters(selected);
    let taken = 0;
    let index = 0;
    const take = count => {
        const start = index;
        for (taken += count; count > 0; index++) if (/\S/.test(selected[index])) count--;
        return selected.slice(start, index);
    };
    const outside = text => (text.trim() === '' ? [] : cellsOfPlainText(text.trim()));
    const result = [];
    for (const { rows, everything } of tables.values()) {
        if (rows.length === 0) continue;
        let inTable = letters(everything);
        let from = all.indexOf(inTable, taken);
        if (from === -1) {
            inTable = letters(rows.flat().join(''));
            from = all.indexOf(inTable, taken);
        }
        // The rows left out of a table are not in the selected text at all.
        if (from === -1) return spansGaps ? [...tables.values()].flatMap(table => table.rows) : null;
        result.push(...outside(take(from - taken)), ...rows);
        take(inTable.length);
    }
    return result.length === 0 ? null : [...result, ...outside(selected.slice(index))];
}

/**
 * Writes a copy event's text and, where a cell of it needs the text mark, its
 * cells as HTML. `rows`: its cells, a row an array of one length, which joined
 * by tabs and line breaks are the text; by default the text is one cell's.
 */
export function writeSelectedTextCopy(event, clipboardText, rows = [[clipboardText]]) {
    event.clipboardData.setData('text/plain', clipboardText);
    event.preventDefault();
    if (!needsTextMark(clipboardText)) return;
    const html = cellsHtml(rows);
    event.clipboardData.setData('text/html', html);

    // WebKit drops the mark Excel reads from HTML a page writes, so where the
    // shell adds a copy's HTML the copy then goes that way too.
    const ticket = requestCopyTicket();
    if (!ticket) return;
    countDocumentCopies();
    const sequence = ++copySequence;
    // In a task of its own, once this event's flavors are on the clipboard.
    setTimeout(async () => {
        try {
            // writeCopy writes the text alone first. Without a ticket, or after
            // another copy, the flavors above stay as they are.
            if (await ticket === null || sequence !== copySequence || !document.hasFocus()) return;
            await writeCopy(clipboardText, () => true, () => html, () => {
                const cells = createCopyCells(rows.length * rows[0].length);
                for (const row of rows) for (const cell of row) noteCopyCell(cells, cell);
                return shellCopyBody(clipboardText, rows.length, rows[0].length, cells, true);
            }, ticket);
        } catch (error) {
            console.warn('Copy: the selected text was copied by the page alone:', error);
        }
    }, 0);
}

function cellSelectionSignature() {
    return state.selectedCells.map(cell => (
        `${typeof cell.rowId}:${String(cell.rowId)}\u0000${cell.colIdx}`
    )).join('\u0001');
}

function refuseTruncatedCellSelection() {
    if (state.selectedCells.some(cell => getOversizedCellMetadata(cell.rowIdx, cell.colIdx))) {
        updateStatus(TRUNCATED_COPY_NOTICE);
        return true;
    }
    return false;
}

function refuseTruncatedRowSelection() {
    for (let rowIdx = 0; rowIdx < state.gridData.length; rowIdx++) {
        const row = state.gridData[rowIdx];
        const rowId = state.selectedTableType === 'table'
            ? row[0]
            : state.currentPageIndex * getPageSize() + rowIdx;
        if (!state.selectedRowIds.has(rowId)) continue;
        if (state.tableColumns.some((_column, colIdx) => (
            getOversizedCellMetadata(rowIdx, colIdx)
        ))) {
            updateStatus(TRUNCATED_COPY_NOTICE);
            return true;
        }
    }
    return false;
}

export async function copyCellsToClipboard() {
    if (state.selectedCells.length === 0) return;
    const ticket = requestCopyTicket();
    if (refuseTruncatedCellSelection()) return;

    try {
        let clipboardText;
        let needsMark;
        let htmlOf;
        let shellBodyOf;

        if (state.selectedCells.length === 1) {
            const cell = state.selectedCells[0];
            const row = state.gridData[cell.rowIdx];
            const value = row
                ? getCellValueForDisplay(row, cell.rowIdx, cell.colIdx)
                : cell.value;
            if (value === null || value === undefined) {
                clipboardText = '';
            } else if (value instanceof Uint8Array) {
                clipboardText = '[BLOB]';
            } else {
                clipboardText = String(value);
            }
            needsMark = () => needsTextMark(clipboardText);
            htmlOf = () => cellsHtml([[clipboardText]]);
            shellBodyOf = () => {
                const cells = createCopyCells(1);
                noteCopyCell(cells, clipboardText);
                return shellCopyBody(clipboardText, 1, 1, cells, true);
            };
        } else {
            // Organize into grid
            const selectedRows = new Set(state.selectedCells.map(c => c.rowIdx));
            const selectedColumns = new Set(state.selectedCells.map(c => c.colIdx));
            const rows = getOrderedRowIndices().filter(index => selectedRows.has(index));
            const cols = getOrderedColumnIndices().filter(index => selectedColumns.has(index));

            // Which selected cell is at each place in the copy, row-major, by
            // its index in the selection (-1: a cell left out of it, copied as
            // an empty value; the last of two selections of one cell wins).
            const rowAt = [];
            rows.forEach((rowIdx, at) => { rowAt[rowIdx] = at; });
            const colAt = [];
            cols.forEach((colIdx, at) => { colAt[colIdx] = at; });
            const placed = new Int32Array(rows.length * cols.length).fill(-1);
            state.selectedCells.forEach((cell, selected) => {
                const at = rowAt[cell.rowIdx];
                const column = colAt[cell.colIdx];
                if (at !== undefined && column !== undefined) placed[at * cols.length + column] = selected;
            });

            const lines = [];
            const cells = createCopyCells(placed.length);
            let index = 0;
            for (let at = 0; at < rows.length; at++) {
                const rowValues = [];
                for (let column = 0; column < cols.length; column++) {
                    const selected = placed[index++];
                    let val = '';
                    if (selected !== -1) {
                        const cell = state.selectedCells[selected];
                        const row = state.gridData[cell.rowIdx];
                        val = row ? getCellValueForDisplay(row, cell.rowIdx, cell.colIdx) : cell.value;
                    }
                    if (val === null || val === undefined) val = '';
                    else if (val instanceof Uint8Array) val = '[BLOB]';
                    else {
                        val = String(val);
                        // Escape tabs and newlines to preserve grid structure in clipboard
                        val = val.replace(/\t/g, ' ').replace(/\n/g, ' ');
                    }
                    rowValues.push(val);
                    noteCopyCell(cells, val);
                }
                lines.push(rowValues.join('\t'));
            }
            clipboardText = lines.join('\n');
            needsMark = () => needsTextMark(clipboardText);
            // No value holds a tab or a line break any more: the text splits
            // back into the cells.
            htmlOf = () => cellsHtmlOfText(clipboardText);
            shellBodyOf = () => shellCopyBody(clipboardText, rows.length, cols.length, cells, false);
        }

        await writeCopy(clipboardText, needsMark, htmlOf, shellBodyOf, ticket);
        updateStatus(`Copied ${state.selectedCells.length} cell${state.selectedCells.length > 1 ? 's' : ''}`);

    } catch (err) {
        console.error('Copy failed:', err);
        updateStatus('Copy failed: ' + getErrorMessage(err));
    }
}

export async function copySelectedRowsToClipboard() {
    if (state.selectedRowIds.size === 0) return;
    const ticket = requestCopyTicket();
    if (refuseTruncatedRowSelection()) return;

    try {
        // Collect rows
        const dataRows = [];
        const columnIndices = getOrderedColumnIndices();
        const rowIndices = getOrderedRowIndices();
        const headerNames = columnIndices.map(colIdx => state.tableColumns[colIdx].name);
        // The header row first, as the text has it.
        const cells = createCopyCells((rowIndices.length + 1) * columnIndices.length);
        // As join writes a name: null and undefined as empty.
        for (const name of headerNames) noteCopyCell(cells, name == null ? '' : String(name));
        const rowValuesOf = (i) => columnIndices.map(colIdx => {
            const val = getCellValueForDisplay(state.gridData[i], i, colIdx);
            const text = val === null || val === undefined ? '' : val instanceof Uint8Array ? '[BLOB]' : String(val);
            noteCopyCell(cells, text);
            return text;
        });
        for (const i of rowIndices) {
            // Derive row ID to check against the selection set.
            // For tables, the row ID is always at index 0.
            // For views (which lack rowid), use the calculated pagination index.
            const row = state.gridData[i];
            let rowId;
            if (state.selectedTableType === 'table') {
                rowId = row[0];
            } else {
                rowId = state.currentPageIndex * getPageSize() + i;
            }

            if (state.selectedRowIds.has(rowId)) {
                const values = rowValuesOf(i);
                dataRows.push(values.join('\t'));
            }
        }

        const headers = headerNames.join('\t');
        const clipboardText = [headers, ...dataRows].join('\n');

        // Values and names as they are, so one may hold a tab or a line break.
        const rowCount = dataRows.length + 1;
        const splits = () => copySplitsIntoCells(clipboardText, rowCount, columnIndices.length);
        await writeCopy(clipboardText, () => needsTextMark(clipboardText),
            () => splits() ? cellsHtmlOfText(clipboardText) : cellsHtml(cellsOfText(clipboardText, cells, columnIndices.length)),
            () => shellCopyBody(clipboardText, rowCount, columnIndices.length, cells, true),
            ticket);
        updateStatus(`Copied ${dataRows.length} row${dataRows.length > 1 ? 's' : ''} to clipboard`);

    } catch (err) {
        console.error('Copy failed:', err);
        updateStatus('Copy failed: ' + getErrorMessage(err));
    }
}

/**
 * Show a clear on the page before its reload: the cleared values, and the new
 * identity of each row whose key a cleared column was part of. The live cells
 * are found by identity: a sort or reload may have moved both indices while the
 * mutation was pending. Each lookup is built once, since a selection can hold
 * every cell of the page.
 */
function showClearedCells(updates, outcomes) {
    const movedRows = new Map();
    for (const { rowId, newRowId } of outcomes) {
        if (newRowId !== undefined && newRowId !== rowId) movedRows.set(rowId, newRowId);
    }
    const rowIndexes = new Map(state.gridData.map((row, index) => [getRowId(row, index), index]));
    const columnIndexes = new Map(state.tableColumns.map((column, index) => [column.name, index]));
    for (const update of updates) {
        // Under its new identity where the page was reloaded meanwhile.
        const rowIdx = rowIndexes.get(update.rowId) ?? rowIndexes.get(movedRows.get(update.rowId));
        const colIdx = columnIndexes.get(update.column);
        if (rowIdx === undefined || colIdx === undefined) continue;
        state.gridData[rowIdx][colIdx + getRowDataOffset()] = update.value;
        clearExactIntegerText(rowIdx, colIdx);
        clearOversizedCellMetadata(rowIdx, colIdx);
    }

    if (movedRows.size === 0) return;
    for (const [rowId, newRowId] of movedRows) {
        const rowIdx = rowIndexes.get(rowId);
        if (rowIdx !== undefined && state.selectedTableType === 'table') state.gridData[rowIdx][0] = newRowId;
    }
    for (const rowIds of [state.selectedRowIds, state.pinnedRowIds]) {
        // Every old identity out before any new one goes in: a row may have
        // taken the identity another gave up.
        const held = [...movedRows].filter(([rowId]) => rowIds.delete(rowId));
        for (const [, newRowId] of held) rowIds.add(newRowId);
    }
    for (const cell of state.selectedCells) {
        cell.rowId = movedRows.get(cell.rowId) ?? cell.rowId;
    }
}

export async function clearSelectedCellValues() {
    if (isClearingSelectedCellValues || state.selectedCells.length === 0) return;
    if (state.isReadOnly || state.selectedTableType !== 'table') {
        updateStatus(state.isReadOnly ? 'Document is read-only' : 'Views are read-only');
        return;
    }
    noteEditIntent();
    for (const cell of state.selectedCells) {
        const mutationBlockReason = getCellMutationBlockReason(cell.rowIdx, cell.colIdx);
        if (mutationBlockReason) {
            updateStatus(mutationBlockReason);
            return;
        }
    }

    const updates = [];
    for (const cell of state.selectedCells) {
        const column = state.tableColumns[cell.colIdx];
        if (!column) continue;

        const isNotNull = column.notnull === 1;
        const newValue = isNotNull ? '' : null;

        updates.push({
            rowId: cell.rowId,
            column: column.name,
            value: newValue,
            originalValue: cell.value,
            rowIdx: cell.rowIdx,
            colIdx: cell.colIdx
        });
    }

    const label = `Clear ${updates.length} cell${updates.length > 1 ? 's' : ''}`;
    const targetTable = state.selectedTable;
    const database = operationDatabase();
    const isOnTargetTable = () => database.isCurrent() && state.selectedTable === targetTable;
    const targetSelectionSignature = cellSelectionSignature();
    const shown = shownRowsOf(updates.map(update => update.rowId));
    isClearingSelectedCellValues = true;
    try {
        if (updates.length > LARGE_CHANGE_WARNING_THRESHOLD && !(await confirmLargeChange(updates.length, 'cells'))) return;
        updateStatus('Clearing cells...');
        const contentGenerationBeforeClear = state.contentGeneration;
        const outcomes = await changeShownRows(
            shown,
            (page) => backendApi.updateCellBatch(targetTable, updates, label, page),
            updates.length === 1 ? 'clears the cell all the same' : `clears the ${updates.length} cells all the same`
        );
        // Cleared values may leave an active filter's match set, so the
        // table's cached filtered counts are no longer trustworthy.
        noteCellValuesChanged(targetTable);
        const stillOnTargetTable = isOnTargetTable();
        if (stillOnTargetTable) showClearedCells(updates, outcomes ?? []);

        if (stillOnTargetTable && cellSelectionSignature() === targetSelectionSignature) {
            state.lastSelectedCell = null;
            state.selectedColumns.clear();
            clearCellSelection();
        }

        if (stillOnTargetTable) {
            await reloadAfterOwnMutation(
                contentGenerationBeforeClear,
                isOnTargetTable
            );
        }
        if (isOnTargetTable()) {
            updateToolbarButtons();
            updateStatus(`${label} - ${saveHint()}`);
        } else if (!database.isCurrent()) {
            updateStatus(`${label}: done in ${database.name} - save it there`);
        }

    } catch (err) {
        console.error('Clear cells failed:', err);
        if (err?.answer === 'reload') {
            await reloadChangedTable(targetTable);
            return;
        }
        if (isOnTargetTable()) updateStatus(`Clear failed: ${getErrorMessage(err)}`);
        else updateStatus(`Clear failed for ${database.isCurrent() ? '' : `${database.name}, `}${targetTable}: ${getErrorMessage(err)}`);
    } finally {
        isClearingSelectedCellValues = false;
    }
}
