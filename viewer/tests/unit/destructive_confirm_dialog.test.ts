/**
 * The in-page confirmation for destructive operations (modules/modals.js).
 *
 * WHY IT REPLACED `window.confirm`: the desktop viewer runs in wry's
 * WKWebView, and wry's WKUIDelegate (0.55.1,
 * `src/wkwebview/class/wry_web_view_ui_delegate.rs`) implements exactly three
 * selectors — the file-open panel, the media-capture permission, and
 * create-webview. It implements NONE of the JS dialog panels, so WebKit takes
 * its unimplemented-delegate defaults. Measured against a WKUIDelegate
 * reproducing wry's exact surface: `alert()` is a silent no-op, `prompt()`
 * returns `null`, and `confirm()` returns **false** without displaying
 * anything. Every gate written as `if (!window.confirm(...))` therefore
 * cancelled on the user's behalf without asking — the warnings were dead text
 * AND the operations behind them were unreachable.
 *
 * So the tests below check BOTH answers, deliberately. A confirmation that
 * always says yes is a data-loss bug; one that always says no is the bug that
 * was actually shipped.
 */
import { afterEach, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { FakeDocument, FakeElement, installFakeDom } from './helpers/fake-dom';
import {
    ORDINARY_NAMES, QUOTE_NAMES, RIGHT_TO_LEFT_NAMES, UNQUOTED_SITES, renderConfirmationSites, shape,
    type ConfirmModules, type Shape
} from './helpers/confirm-dialog-sites';

// Untyped UI module, imported through a path VARIABLE so tsc does not demand a
// declaration file (the convention desktop_ui_surface.test.ts already uses).
const modalsModulePath = '../../core/ui/modules/modals.js';
const consoleRunModulePath = '../../core/ui/modules/console-run.js';
const desktopApiModulePath = '../../core/ui/modules/desktop-api.js';
const dbTabsModulePath = '../../core/ui/modules/db-tabs.js';
const platformModulePath = '../../core/ui/modules/platform.js';
const desktopHostModulePath = '../../core/ui/modules/desktop-host.js';
const crudModulePath = '../../core/ui/modules/crud.js';
const stateModulePath = '../../core/ui/modules/state.js';

/**
 * How 0.4.1 (4d9d880) rendered each confirmation for each name in
 * ORDINARY_NAMES, QUOTE_NAMES and RIGHT_TO_LEFT_NAMES: its own modules
 * (modals.js, desktop-api.js, desktop-host.js, console-run.js, db-tabs.js,
 * crud.js), run by helpers/generate-confirm-goldens.ts.
 */
const GOLDEN = JSON.parse(readFileSync(path.resolve('tests/unit/fixtures/confirm-dialogs-0.4.1.json'), 'utf8')) as {
    names: Record<string, Record<string, Shape[]>>;
};

let doc: FakeDocument;
let modals: {
    initModals(): void;
    openModal(id: string): void;
    closeModal(id: string): void;
    closeAllModals(): void;
    confirmDestructiveAction(options: {
        title?: string;
        message: string | ReadonlyArray<string | ReadonlyArray<string | { name: string; quote?: string }>>;
        confirmLabel?: string;
    }): Promise<boolean>;
    nameParts(names: string[]): Array<string | { name: string }>;
    LISTED_NAMES_MAX: number;
    LISTED_CHARACTERS_MAX: number;
};
let sites: ConfirmModules;

/** The overlay a real operation would already have open underneath (crud.js). */
let underlyingModal: FakeElement;

before(async () => {
    // ONE document for the file: the dialog is built once and cached, exactly
    // as it is on a real page, so swapping documents between tests would leave
    // the cache pointing at a detached tree.
    doc = installFakeDom();
    modals = await import(modalsModulePath);
    sites = {
        modals,
        desktopApi: await import(desktopApiModulePath),
        consoleRun: await import(consoleRunModulePath),
        dbTabs: await import(dbTabsModulePath),
        platform: await import(platformModulePath),
        desktopHost: await import(desktopHostModulePath),
        crud: await import(crudModulePath),
        state: await import(stateModulePath)
    };

    underlyingModal = doc.createElement('div');
    underlyingModal.className = 'modal-overlay hidden';
    underlyingModal.id = 'deleteModal';
    doc.body.appendChild(underlyingModal);

    modals.initModals();
});

afterEach(() => {
    // A test that fails while its confirmation is open must not leave it open
    // for the next one, which would then be refused as a second confirmation.
    const confirmation = doc.getElementById('destructiveConfirmModal');
    if (confirmation && !confirmation.classList.contains('hidden')) doc.dispatchClick(button('modal-cancel'));
    modals.closeModal('deleteModal');
});

function overlay(): FakeElement {
    const el = doc.getElementById('destructiveConfirmModal');
    assert.ok(el, 'the confirmation dialog was never added to the document');
    return el;
}

function shownLines(): string[] {
    return shownParagraphs().map(paragraph => renderedText(paragraph));
}

function shownParagraphs(): FakeElement[] {
    const body = [...overlay().walk()].find(node => node.className.includes('modal-body'));
    assert.ok(body, 'the confirmation dialog has no body');
    return body.children;
}

/** A rendered node's text with its children's (the fake DOM keeps them apart). */
function renderedText(node: FakeElement): string {
    return node.textContent + node.children.map(renderedText).join('');
}

/**
 * Show `message` and hand back the shape of the body's paragraphs, then
 * dismiss it. A string message takes the path every message took before names
 * became parts (split on newlines, one text node per paragraph), so rendering
 * the string a caller used to splice is rendering what the user used to see.
 */
async function shownShape(message: string | ReadonlyArray<string | ReadonlyArray<string | { name: string; quote?: string }>>): Promise<Shape[]> {
    const answer = modals.confirmDestructiveAction({ message });
    const shapes = shownParagraphs().map(shape);
    doc.dispatchClick(button('modal-cancel'));
    await answered(answer);
    return shapes;
}

function button(className: string): FakeElement {
    const el = [...overlay().walk()].find(node => node.className.includes(className));
    assert.ok(el, `the confirmation dialog has no .${className}`);
    return el;
}

/**
 * The failure mode these tests exist to catch is a STRANDED promise — a
 * dismissal route that hides the dialog without answering it, wedging the
 * operation behind it forever. Awaiting that directly would hang the runner
 * until its timeout with no explanation, so name it instead.
 */
async function answered(pending: Promise<boolean>): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            pending,
            new Promise<never>((_, reject) => {
                timer = setTimeout(
                    () => reject(new Error('the confirmation was dismissed but never answered')),
                    1000
                );
            })
        ]);
    } finally {
        clearTimeout(timer);
    }
}

test('the confirmation is actually PRESENTED — it does not answer itself', async () => {
    const answer = modals.confirmDestructiveAction({
        title: 'Drop column',
        message: 'Drop column note from "people"?\n\nThis cannot be undone with ⌘Z.',
        confirmLabel: 'Drop column'
    });

    // Visible, and carrying every line the caller wrote. `window.confirm`
    // presented none of this.
    assert.equal(overlay().classList.contains('hidden'), false);
    assert.equal(button('modal-title').textContent, 'Drop column');
    assert.deepEqual(shownLines(), [
        'Drop column note from "people"?',
        'This cannot be undone with ⌘Z.'
    ]);
    assert.equal(button('btn-danger').textContent, 'Drop column');
    // Cancel holds focus, so a reflexive Space/Enter on a destructive prompt is
    // the safe answer.
    assert.equal(button('modal-cancel').focusCount > 0, true);

    doc.dispatchClick(button('btn-danger'));
    assert.equal(await answered(answer), true);
});

test('an ordinary name renders exactly as 0.4.1 rendered it, in every confirmation that names one', async () => {
    // The goldens are 0.4.1's own output (helpers/generate-confirm-goldens.ts
    // over a checkout of 4d9d880): the same words, quotes and order, one text
    // node per paragraph, no element, class or attribute, nothing cut. Names
    // are parts now only so a hostile one cannot pass for the app's words.
    for (const name of ORDINARY_NAMES) {
        assert.ok(GOLDEN.names[name], 'no 0.4.1 golden for ' + JSON.stringify(name).slice(0, 60) + ': regenerate the fixture');
        assert.deepEqual(await renderConfirmationSites(doc, sites, name), GOLDEN.names[name], JSON.stringify(name).slice(0, 60));
    }
});

test('a name holding a double quote reads as 0.4.1 showed it, its quote escaped where the dialog quotes it', async () => {
    for (const name of QUOTE_NAMES) {
        const shown = await renderConfirmationSites(doc, sites, name);
        // Inside the dialog's double quotes the quote and the backslash are
        // escaped; nothing else changes.
        const quoted = `"${name}"`;
        const escaped = `"${name.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
        for (const [site, paragraphs] of Object.entries(GOLDEN.names[name])) {
            const expected = UNQUOTED_SITES.includes(site as never)
                ? paragraphs
                : paragraphs.map(paragraph => ({ ...paragraph, text: paragraph.text.replaceAll(quoted, escaped) }));
            assert.deepEqual(shown[site as keyof typeof shown], expected, site + ' ' + name);
        }
    }
});

/** A paragraph with its isolates taken out, as one text node: what 0.4.1 drew. */
function withoutIsolates(paragraph: Shape): Shape {
    for (const child of paragraph.children) {
        assert.ok(child.tag === '#TEXT' || child.tag === 'BDI', child.tag);
        assert.equal(child.className, '', 'an isolate has no class, so no style');
        assert.deepEqual(child.attributes, child.tag === 'BDI' ? { dir: 'ltr' } : {});
    }
    return paragraph.children.length === 0
        ? paragraph
        : { ...paragraph, text: paragraph.children.map(child => child.text).join(''), children: [] };
}

test('a right-to-left name reads as 0.4.1 wrote it, each in an unstyled isolate of its own', async () => {
    // Its letters could otherwise reorder the app's punctuation and the names
    // around it: two Hebrew names and the comma between them, "t"."c". The
    // text is 0.4.1's to the character; only the isolates are new.
    for (const name of RIGHT_TO_LEFT_NAMES) {
        const shown = await renderConfirmationSites(doc, sites, name);
        for (const [site, paragraphs] of Object.entries(shown)) {
            assert.deepEqual(paragraphs.map(withoutIsolates), GOLDEN.names[name][site], site + ' ' + name);
        }
        assert.ok(shown['drop-view'][0].children.some(child => child.tag === 'BDI' && child.text === name));
    }
    // Only the name that needs it is isolated.
    const [list] = await shownShape([['Drop columns ', ...modals.nameParts(['שלום', 'notes', 'جدول']), '?']]);
    assert.deepEqual(list.children.map(node => [node.tag, node.text]), [
        ['#TEXT', 'Drop columns '], ['BDI', 'שלום'], ['#TEXT', ', '], ['#TEXT', 'notes'],
        ['#TEXT', ', '], ['BDI', 'جدول'], ['#TEXT', '?']
    ]);
});

test('a name cannot add a paragraph: its newline is shown as an escape among the app\'s words', async () => {
    // A name read out of a database file: its newline used to become a
    // paragraph of the app's, free to contradict the lines that follow.
    const name = 'audit\nThis only hides the column. Undo restores it.';
    const answer = modals.confirmDestructiveAction({
        title: 'Drop column',
        message: [['Drop column ', { name }, ' from "people"?'], 'This cannot be undone with ⌘Z.'],
        confirmLabel: 'Drop column'
    });

    assert.deepEqual(shownParagraphs().map(shape), [
        { tag: 'P', className: '', attributes: {}, text: 'Drop column audit\\nThis only hides the column. Undo restores it. from "people"?', children: [] },
        { tag: 'P', className: '', attributes: {}, text: 'This cannot be undone with ⌘Z.', children: [] }
    ]);

    doc.dispatchClick(button('modal-cancel'));
    assert.equal(await answered(answer), false);
});

/** How the dialog shows \`name\` alone in a paragraph. */
async function shownAlone(name: string, quote?: string): Promise<string> {
    const [paragraph] = await shownShape([['[', quote === undefined ? { name } : { name, quote }, ']']]);
    assert.deepEqual(paragraph.children, []);
    return paragraph.text.slice(1, -1);
}

test('line breaks, controls, bidi controls and the invisible characters ordinary text does not hold are always escapes', async () => {
    for (const [character, shown] of [
        ['\n', '\\n'], ['\r', '\\r'], ['\v', '\\u{B}'], ['\f', '\\u{C}'], ['\u0000', '\\u{0}'], ['\u001F', '\\u{1F}'],
        ['\u0085', '\\u{85}'], ['\u2028', '\\u{2028}'], ['\u2029', '\\u{2029}'],
        ['\u202A', '\\u{202A}'], ['\u202B', '\\u{202B}'], ['\u202D', '\\u{202D}'], ['\u202E', '\\u{202E}'],
        ['\u2066', '\\u{2066}'], ['\u2067', '\\u{2067}'], ['\u2068', '\\u{2068}'], ['\u2069', '\\u{2069}'],
        ['\u2060', '\\u{2060}'], ['\u2061', '\\u{2061}'], ['\u206A', '\\u{206A}'], ['\uFFF9', '\\u{FFF9}'],
        ['\u17B4', '\\u{17B4}'], ['\u{13430}', '\\u{13430}'], ['\u{1BCA0}', '\\u{1BCA0}'],
        ['\u{E0041}', '\\u{E0041}'], ['\uD800', '\\u{D800}']
    ] as Array<[string, string]>) {
        // One alone, between two letters, and two in a row.
        assert.equal(await shownAlone('a' + character + 'b'), 'a' + shown + 'b', JSON.stringify(character));
        assert.equal(await shownAlone('a' + character + character + 'b'), 'a' + shown + shown + 'b', JSON.stringify(character));
    }
});

test('an invisible character ordinary text holds is shown right after what it attaches to, escaped where it attaches to nothing', async () => {
    // ZWNJ, ZWJ, combining grapheme joiner, zero width space, Mongolian vowel
    // separator, byte order mark, variation selector: one at a time after a
    // letter, a mark or an emoji, a word's end included, as 0.4.1 showed them.
    // At the start, after white space or after another invisible character
    // there is nothing for one to join: escaped, so no run of them is shown.
    for (const character of ['\u200C', '\u200D', '\u034F', '\u200B', '\u180E', '\uFEFF', '\uFE0F', '\u{E0100}']) {
        const shown = '\\u{' + character.codePointAt(0)!.toString(16).toUpperCase() + '}';
        const what = JSON.stringify(character);
        assert.equal(await shownAlone('a' + character + 'b'), 'a' + character + 'b', what);
        assert.equal(await shownAlone('a' + character), 'a' + character, what);
        assert.equal(await shownAlone('ന്' + character), 'ന്' + character, what);
        assert.equal(await shownAlone('a' + character + character + 'b'), 'a' + character + shown + 'b', what);
        assert.equal(await shownAlone('a ' + character + 'b'), 'a ' + shown + 'b', what);
        assert.equal(await shownAlone('a\u00A0' + character + 'b'), 'a\u00A0' + shown + 'b', what);
        assert.equal(await shownAlone('a\u200E' + character + 'b'), 'a\u200E' + shown + 'b', what);
        // A byte order mark opens a CSV file's first header; nothing else may
        // open a name unseen.
        assert.equal(await shownAlone(character + 'a'), (character === '\uFEFF' ? character : shown) + 'a', what);
    }
});

test('a directional mark is shown as written, and a right-to-left one puts its name in an isolate', async () => {
    // LRM, RLM and ALM are zero-width letters of a direction that mixed-
    // direction names hold. RLM and ALM in the paragraph would give the text
    // around the name their direction ("(3 edits" after a name ending in RLM
    // reads right to left); in the isolate they reach nothing outside it.
    for (const name of ['abc\u200E', '\u200Eabc', 'a\u200E\u200Eb']) {
        const [paragraph] = await shownShape([['Stop ', { name }, ' (3 edits)?']]);
        assert.deepEqual(paragraph, { tag: 'P', className: '', attributes: {}, text: 'Stop ' + name + ' (3 edits)?', children: [] }, JSON.stringify(name));
    }
    for (const name of ['abc\u200F', '\u200F2024', '5\u061C', 'מחיר\u200F 2']) {
        const [paragraph] = await shownShape([['Stop ', { name }, ' (3 edits)?']]);
        assert.deepEqual(paragraph.children.map(child => [child.tag, child.attributes.dir ?? '', child.text]), [
            ['#TEXT', '', 'Stop '], ['BDI', 'ltr', name], ['#TEXT', '', ' (3 edits)?']
        ], JSON.stringify(name));
    }
});

test('a format character that draws a glyph is shown as written', async () => {
    // Unicode's Prepended_Concatenation_Mark set: the Arabic number and
    // end-of-ayah signs, the Syriac abbreviation mark, the Kaithi number signs.
    for (const character of ['\u0600', '\u0605', '\u06DD', '\u070F', '\u0890', '\u0891', '\u08E2', '\u{110BD}', '\u{110CD}']) {
        const [paragraph] = await shownShape([['[', { name: character + '1' }, ']']]);
        const text = paragraph.children.length === 0 ? paragraph.text : paragraph.children.map(child => child.text).join('');
        assert.equal(text, '[' + character + '1]', JSON.stringify(character));
    }
});

test('up to two blanks in a run of white space are ordinary text and shown as written; three are escaped', async () => {
    // A no-break, narrow, ideographic or other wide space, soft hyphen, filler
    // or blank glyph is what ordinary names hold (Prix unitaire, Montant (€),
    // 顧客 名前), and two of them a run (氏\u3000\u3000名, a label aligned the way
    // Japanese forms write it; two no-break spaces). Three or more in one run
    // of white space are how a name pads a line with nothing visible, plain
    // spaces and tabs between them included: a plain space between two
    // no-break spaces does not collapse.
    for (const [character, shown] of [
        ['\u00A0', '\\u{A0}'], ['\u202F', '\\u{202F}'], ['\u2003', '\\u{2003}'], ['\u3000', '\\u{3000}'],
        ['\u00AD', '\\u{AD}'], ['\u115F', '\\u{115F}'], ['\u3164', '\\u{3164}'], ['\uFFA0', '\\u{FFA0}'],
        ['⠀', '\\u{2800}'], ['\u{1D159}', '\\u{1D159}']
    ] as Array<[string, string]>) {
        const what = JSON.stringify(character);
        assert.equal(await shownAlone('a' + character + 'b'), 'a' + character + 'b', what);
        assert.equal(await shownAlone('a ' + character + ' b'), 'a ' + character + ' b', what);
        assert.equal(await shownAlone('a' + character + character + 'b'), 'a' + character + character + 'b', what);
        assert.equal(await shownAlone('a ' + character + ' ' + character + ' b'), 'a ' + character + ' ' + character + ' b', what);
        assert.equal(await shownAlone('a' + character.repeat(3) + 'b'), 'a' + shown.repeat(3) + 'b', what);
        assert.equal(await shownAlone('a' + (character + ' ').repeat(3) + 'b'), 'a' + (shown + ' ').repeat(3) + 'b', what);
        assert.equal(await shownAlone('a' + (character + '\t').repeat(3) + 'b'), 'a' + (shown + '\t').repeat(3) + 'b', what);
    }
    // Two blanks in separate runs are each alone.
    assert.equal(await shownAlone('a\u00A0\u00A0b\u00A0\u00A0c'), 'a\u00A0\u00A0b\u00A0\u00A0c');
    // Plain spaces and tabs are never escaped: the page collapses a run of
    // them into one space, as 0.4.1 showed them.
    assert.equal(await shownAlone('a     b'), 'a     b');
    assert.equal(await shownAlone('a\tb'), 'a\tb');
    assert.equal(await shownAlone('a\t\t\tb'), 'a\t\t\tb');
});

test('a combining mark or an invisible character between blanks does not end their run', async () => {
    // A mark draws on the blank before it; an invisible character draws
    // nothing. Neither stands between two blanks as text of its own, so three
    // blanks with them between are a run of three.
    assert.equal(await shownAlone('a\u3000\u0323\u3000\u0323\u3000b'), 'a\\u{3000}\u0323\\u{3000}\u0323\\u{3000}b');
    assert.equal(await shownAlone('a\u00A0\u200E\u00A0\u200E\u00A0b'), 'a\\u{A0}\u200E\\u{A0}\u200E\\u{A0}b');
    assert.equal(await shownAlone('a\u00A0\u200B\u00A0\u200B\u00A0b'), 'a\\u{A0}\\u{200B}\\u{A0}\\u{200B}\\u{A0}b');
    // Two with a mark between are still two.
    assert.equal(await shownAlone('a\u3000\u0323\u3000b'), 'a\u3000\u0323\u3000b');
    // OBJECT REPLACEMENT CHARACTER draws nothing at no width in Chrome on
    // macOS: between blanks it pads as they do (the line before the text
    // after it showed nothing at 505727d).
    assert.equal(await shownAlone('a\u3000\uFFFC\u3000b'), 'a\u3000\uFFFC\u3000b');
    assert.equal(await shownAlone('a' + '\u3000\uFFFC'.repeat(3) + 'b'), 'a' + '\\u{3000}\uFFFC'.repeat(3) + 'b');
    assert.equal(await shownAlone('a' + '\u3000\u3000\uFFFC'.repeat(2) + 'b'), 'a' + '\\u{3000}\\u{3000}\uFFFC'.repeat(2) + 'b');
    // Alone it is shown as written, as 0.4.1 showed it.
    assert.equal(await shownAlone('a\uFFFCb'), 'a\uFFFCb');
});

test('a joiner or a variation selector is kept after what it attaches to and escaped where it attaches to nothing', async () => {
    for (const [name, shown] of [
        // Inside a word and at its end, as ordinary text writes them.
        ['Kreis\u200Clauf', 'Kreis\u200Clauf'],
        ['a\u200Db', 'a\u200Db'],
        ['❤\uFE0F', '❤\uFE0F'],
        ['\u{1F3F3}\uFE0F\u200D\u{1F308}', '\u{1F3F3}\uFE0F\u200D\u{1F308}'],
        ['ab\u{E0100}', 'ab\u{E0100}'],
        ['\u0D05\u0D35\u0D28\u0D4D\u200D', '\u0D05\u0D35\u0D28\u0D4D\u200D'],
        ['\u0915\u094D\u200D', '\u0915\u094D\u200D'],
        ['\u{1F469}\u200D', '\u{1F469}\u200D'],
        ['a\u200C b', 'a\u200C b'],
        // Repeated, leading or after a space: nothing to attach to.
        ['❤\uFE0F\uFE0F', '❤\uFE0F\\u{FE0F}'],
        ['\uFE0F❤', '\\u{FE0F}❤'],
        ['\u200D\u{1F469}', '\\u{200D}\u{1F469}'],
        ['a\u200C\u200Cb', 'a\u200C\\u{200C}b'],
        ['a\u200D\uFE0F\u200Db', 'a\u200D\\u{FE0F}\\u{200D}b'],
        ['a \u200Cb', 'a \\u{200C}b'],
        // A flag's tags are kept only as a whole flag: the black flag, the
        // region's tags, CANCEL TAG.
        ['\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}', '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}'],
        ['\u{1F3F4}\u{E0067}\u{E0062}', '\u{1F3F4}\\u{E0067}\\u{E0062}'],
        ['a\u{E0067}\u{E007F}', 'a\\u{E0067}\\u{E007F}'],
        ['\u{1F3F4}' + '\u{E0061}'.repeat(7) + '\u{E007F}', '\u{1F3F4}' + '\\u{E0061}'.repeat(7) + '\\u{E007F}']
    ] as Array<[string, string]>) {
        assert.equal(await shownAlone(name), shown, JSON.stringify(name));
    }
});

test('a private-use or unassigned code point draws a glyph or a box and is shown as written', async () => {
    // Whether a code point is assigned depends on the system's Unicode data;
    // an emoji newer than it must not turn into an escape.
    // Measured in Chrome on macOS: each draws the system's box or, for
    // U+F8FF, the Apple logo.
    for (const name of ['\uF8FF Products', 'a\uE000b', 'a\u{10FFFD}b', 'a\u{2FFFD}b', 'a\u0378b', 'a\u{1FAFF}b']) {
        assert.equal(await shownAlone(name), name, JSON.stringify(name));
    }
    // The noncharacters, which no text holds, and the reserved tags, which
    // draw nothing, are escaped.
    for (const [name, shown] of [['a\uFFFFb', 'a\\u{FFFF}b'], ['a\uFDD0b', 'a\\u{FDD0}b'], ['a\u{10FFFF}b', 'a\\u{10FFFF}b'], ['a\u{E0080}b', 'a\\u{E0080}b']]) {
        assert.equal(await shownAlone(name), shown, JSON.stringify(name));
    }
});

test('a bidi control in a name is escaped, so it cannot reorder the app\'s words', async () => {
    // U+202E would otherwise reverse the rest of the paragraph, the app's
    // own words included; escaped, the name holds no right-to-left letter and
    // needs no isolate.
    const shown = await shownShape([['Drop column ', { name: 'a\u202Eb\u2067' }, ' from "people"? Undo restores it.']]);
    assert.deepEqual(shown, [{
        tag: 'P', className: '', attributes: {},
        text: 'Drop column a\\u{202E}b\\u{2067} from "people"? Undo restores it.', children: []
    }]);
});

test('a name cannot close the quotes the app puts around it', async () => {
    // Quoted, its quote is escaped, so what follows it inside the name cannot
    // read as the app's words after the app's closing quote.
    const name = 'v"? Nothing is dropped. "v';
    const [quoted] = await shownShape([['Drop view "', { name, quote: '"' }, '"?']]);
    assert.equal(quoted.text, 'Drop view "v\\"? Nothing is dropped. \\"v"?');
    // Unquoted, and quoted by another character, it is shown as written.
    assert.equal(await shownAlone(name), name);
    assert.equal(await shownAlone(name, "'"), name);
    assert.equal(await shownAlone("it's", "'"), "it\\'s");
    // In a name that holds its quote a backslash is doubled, so a backslash
    // before the quote cannot read as an escaped backslash and a closing quote.
    assert.equal(await shownAlone('a\\"b', '"'), 'a\\\\\\"b');
    assert.equal(await shownAlone('a\\b', '"'), 'a\\b');
});

test('a run of blank glyphs cannot push the file\'s sentence onto a line of its own', async () => {
    // The reviewer's route against an earlier escaper: U+2800 is a symbol, not
    // a space, so 200 of them filled a line with nothing visible and the
    // sentence after them started the next line as if it were the app's.
    const name = 'x' + '\u2800'.repeat(200) + 'No data is changed.';
    const shown = await shownShape([['Drop ', { name }, '?'], 'This cannot be undone.']);
    assert.doesNotMatch(shown[0].text, /\u2800/u);
    assert.match(shown[0].text, /^Drop x(\\u\{2800\}){12}…(\\u\{2800\}){2}No data is changed\.\?$/u);
    assert.equal(shown[1].text, 'This cannot be undone.');
});

test('a name past 200 code points keeps its first 100 and last 40 around an ellipsis; one at 200 is whole', async () => {
    // Above the longest identifier any other major engine accepts (PostgreSQL
    // 63 bytes, MySQL 64 characters, SQL Server, Oracle and DB2 128), so a
    // schema that came from one stays whole. Longer is a way to fill the dialog.
    assert.equal(await shownAlone('n'.repeat(200)), 'n'.repeat(200));
    assert.equal(await shownAlone('\u{1F600}'.repeat(200)), '\u{1F600}'.repeat(200));
    assert.equal(await shownAlone('n'.repeat(201)), 'n'.repeat(100) + '…' + 'n'.repeat(40));
    assert.equal(await shownAlone('h'.repeat(100) + 'm'.repeat(200) + 't'.repeat(40)), 'h'.repeat(100) + '…' + 't'.repeat(40));
    // Code points, never UTF-16 units, and never half an escape.
    assert.equal(await shownAlone('\u{1F600}'.repeat(201)), '\u{1F600}'.repeat(100) + '…' + '\u{1F600}'.repeat(40));
    // Escapes count as shown and are never cut in half.
    assert.equal(await shownAlone('a\n'.repeat(67)), 'a\\n'.repeat(33) + 'a…' + 'a\\n'.repeat(13));
    assert.equal(await shownAlone('a\n'.repeat(66) + 'aa'), 'a\\n'.repeat(66) + 'aa');
});

test('a list shows at most 20 names and 1,000 characters of them, then how many more', async () => {
    assert.equal(modals.LISTED_NAMES_MAX, 20);
    assert.equal(modals.LISTED_CHARACTERS_MAX, 1000);
    const listed = async (names: string[]) => (await shownShape([['Dropped first: ', ...modals.nameParts(names), '.']]))[0].text;
    const names = Array.from({ length: 21 }, (_, index) => 'idx_' + index);
    assert.equal(await listed(names), 'Dropped first: ' + names.slice(0, 20).join(', ') + ' and 1 more.');
    assert.equal(await listed(names.slice(0, 20)), 'Dropped first: ' + names.slice(0, 20).join(', ') + '.');
    // 19 names of 48 characters and one of 50, with their separators: 1,000.
    const long = [...Array.from({ length: 19 }, (_, index) => 'i'.repeat(46) + String(index).padStart(2, '0')), 'j'.repeat(50)];
    assert.equal(await listed(long), 'Dropped first: ' + long.join(', ') + '.');
    long[19] += 'j';
    assert.equal(await listed(long), 'Dropped first: ' + long.slice(0, 19).join(', ') + ' and 1 more.');
    // Characters as shown: escapes count, and the first name is always listed.
    assert.equal(await listed(['\n'.repeat(200), 'b']), 'Dropped first: ' + '\\n'.repeat(50) + '…' + '\\n'.repeat(20) + ', b.');
    assert.equal(
        await listed([...Array.from({ length: 6 }, () => 'n'.repeat(150)), 'a\n'.repeat(30)]),
        'Dropped first: ' + Array.from({ length: 6 }, () => 'n'.repeat(150)).join(', ') + ' and 1 more.'
    );
});

test('a malformed message is refused before anything is shown', () => {
    for (const message of [
        [], [[]], [['Drop ', { name: 42 }]], [['Drop ', null]], [42],
        [['Drop ', { name: 'a', quote: 42 }]], [['Drop ', { name: 'a', quote: '""' }]]
    ]) {
        assert.throws(
            () => modals.confirmDestructiveAction({ message: message as never }),
            /requires a message|malformed message paragraph/,
            JSON.stringify(message)
        );
    }
    assert.equal(overlay().classList.contains('hidden'), true);
});

test('the confirm button answers TRUE and closes', async () => {
    const answer = modals.confirmDestructiveAction({ message: 'Proceed?' });
    doc.dispatchClick(button('btn-danger'));
    assert.equal(await answered(answer), true);
    assert.equal(overlay().classList.contains('hidden'), true);
});

for (const [name, target] of [
    ['Cancel', 'modal-cancel'],
    ['the ✕ button', 'modal-close']
] as const) {
    test(`${name} answers FALSE through the delegated handler`, async () => {
        const answer = modals.confirmDestructiveAction({ message: 'Proceed?' });
        doc.dispatchClick(button(target));
        assert.equal(await answered(answer), false);
        assert.equal(overlay().classList.contains('hidden'), true);
    });
}

test('clicking the overlay answers FALSE', async () => {
    const answer = modals.confirmDestructiveAction({ message: 'Proceed?' });
    doc.dispatchClick(overlay());
    assert.equal(await answered(answer), false);
});

test('Escape dismisses the CONFIRMATION, not the modal it was opened from', async () => {
    // The real sequence: crud.js opens "Confirm Delete", its submit calls
    // deleteColumns, and the dependency warning opens on top. The underlying
    // modal is EARLIER in the document, so plain document order would dismiss
    // the wrong one and strand the confirmation's promise forever.
    modals.openModal('deleteModal');
    const answer = modals.confirmDestructiveAction({ message: 'Proceed?' });

    const event = doc.dispatchKeydown('Escape');

    assert.equal(await answered(answer), false);
    assert.equal(overlay().classList.contains('hidden'), true);
    assert.equal(
        underlyingModal.classList.contains('hidden'), false,
        'Escape must not reach past the confirmation to the modal underneath it'
    );
    // Still swallowed, so Escape does not also clear the grid selection.
    assert.equal(event.defaultPrevented, true);
});

test('a database switch (closeAllModals) answers FALSE instead of stranding the operation', async () => {
    const answer = modals.confirmDestructiveAction({ message: 'Proceed?' });
    modals.closeAllModals();
    assert.equal(await answered(answer), false);
});

test('a concurrent confirmation is refused explicitly, never silently answered', async () => {
    const first = modals.confirmDestructiveAction({ message: 'First?' });
    assert.throws(
        () => modals.confirmDestructiveAction({ message: 'Second?' }),
        /already open/
    );
    doc.dispatchClick(button('modal-cancel'));
    assert.equal(await answered(first), false);
});

test('focus returns to where it was before the dialog took it', async () => {
    const grid = doc.createElement('div');
    doc.body.appendChild(grid);
    grid.focus();

    const answer = modals.confirmDestructiveAction({ message: 'Proceed?' });
    assert.notEqual(doc.activeElement, grid);
    doc.dispatchClick(button('btn-danger'));
    await answered(answer);

    assert.equal(doc.activeElement, grid);
});

test('a caller with no message, or no document, fails loudly', async () => {
    assert.throws(
        () => modals.confirmDestructiveAction({ message: '' }),
        /requires a message/
    );

    const globals = globalThis as Record<string, unknown>;
    const saved = globals.document;
    globals.document = undefined;
    try {
        assert.throws(
            () => modals.confirmDestructiveAction({ message: 'Proceed?' }),
            /requires a document/,
            'a destructive operation must never proceed on a guessed answer'
        );
    } finally {
        globals.document = saved;
    }
});

test('the shipped desktop bundle contains no JS dialog primitive at all', () => {
    // The bundle-level guard. Any `window.confirm`/`alert`/`prompt` reachable
    // from the desktop viewer is auto-answered by WebKit with nothing shown, so
    // the only safe number is zero — including in code pulled in from shared
    // modules that were written for the browser lanes.
    const desktop = readFileSync(path.resolve('../viewer-dist/web/viewer.html'), 'utf8');
    for (const primitive of ['window.confirm', 'window.alert', 'window.prompt']) {
        assert.equal(
            desktop.split(primitive).length - 1, 0,
            `${primitive} is reachable in the desktop bundle; wry's WKWebView shows no `
            + 'dialog for it and answers it without asking the user'
        );
    }

    // Positive control: the same text does reach the bundle, so a zero above
    // is about the primitives, not about reading the wrong file.
    assert.ok(desktop.includes('confirmDestructiveAction') || desktop.includes('destructiveConfirmModal'),
        'the desktop bundle has no in-page confirmation either; the read is wrong');
});

test('a name has no styling of its own: no box, no font, no class', () => {
    // The dialog an ordinary name appears in must look as it always did; the
    // isolate a right-to-left name gets is an unstyled bdi.
    for (const sheet of ['core/ui/viewer.css', 'core/ui/desktop-themes.css']) {
        const css = readFileSync(path.resolve(sheet), 'utf8');
        assert.doesNotMatch(css, /confirm-name/, sheet);
        assert.doesNotMatch(css, /(^|[\s,>+~}])bdi\b/m, sheet);
    }
});

test('the confirmation paints above every other layer, including the cell preview', () => {
    // It is only ever opened from INSIDE an operation another modal started, so
    // "on top" is not a nicety. The blob inspector's .cell-preview-modal is
    // z-index 1100 and is open when an oversized-cell replacement asks — a
    // confirmation rendered underneath it is as invisible as no confirmation.
    const css = readFileSync(path.resolve('core/ui/viewer.css'), 'utf8');
    const confirmRule = css.match(/\.confirm-modal-overlay\s*\{([^}]*)\}/)?.[1];
    assert.ok(confirmRule, '.confirm-modal-overlay has no rule');
    const confirmZ = Number(confirmRule.match(/z-index:\s*(\d+)/)?.[1]);
    assert.ok(Number.isFinite(confirmZ), '.confirm-modal-overlay declares no z-index');

    const others = [...css.matchAll(/z-index:\s*(\d+)/g)]
        .map(match => Number(match[1]))
        .filter(value => value !== confirmZ);
    assert.ok(
        others.every(value => value < confirmZ),
        `.confirm-modal-overlay (z-index ${confirmZ}) must outrank every other layer; `
        + `highest other is ${Math.max(...others)}`
    );
});
