/**
 * Modal Management
 */
import { state } from './state.js';

const modalCloseHandlers = new Map();
const modalFocusOrigins = new Map();
const visibleModalSelector =
    '.modal-overlay:not(.hidden), .cell-preview-modal:not(.hidden)';
const DATABASE_TARGET_MODAL_IDS = [
    'viewModal',
    'addRowModal',
    'deleteModal',
    'createTableModal',
    'addColumnModal',
    'exportModal',
    'cellPreviewModal',
    'blob-inspector-modal'
];
const focusableSelector = [
    'button:not([disabled])',
    '[href]',
    'input:not([disabled])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    '[tabindex]:not([tabindex="-1"])'
].join(', ');

function getTopVisibleModal() {
    const visible = Array.from(document.querySelectorAll?.(visibleModalSelector) ?? []);
    return visible[visible.length - 1] ?? document.querySelector?.(visibleModalSelector) ?? null;
}

function getFocusableElements(modal) {
    return Array.from(modal?.querySelectorAll?.(focusableSelector) ?? []).filter(element => {
        if (element.disabled || element.hidden) return false;
        if (element.getAttribute?.('tabindex') === '-1') return false;
        if (element.closest?.('[hidden], [aria-hidden="true"]')) return false;
        const style = globalThis.window?.getComputedStyle?.(element);
        return !style || (style.display !== 'none' && style.visibility !== 'hidden');
    });
}

function trapModalTab(event, modal) {
    const focusable = getFocusableElements(modal);
    if (focusable.length === 0) {
        if (!modal.hasAttribute?.('tabindex')) modal.setAttribute?.('tabindex', '-1');
        modal.focus?.();
    } else {
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const active = document.activeElement;
        if (!modal.contains?.(active) || (!event.shiftKey && active === last)) first.focus?.();
        else if (event.shiftKey && active === first) last.focus?.();
        else return;
    }
    event.preventDefault();
    event.stopPropagation?.();
    event.stopImmediatePropagation?.();
}

const CONFIRM_MODAL_ID = 'destructiveConfirmModal';
/** The confirmation dialog's elements; built on first use, then reused. */
let confirmDialog = null;
/** `{ resolve }` while a confirmation is on screen, `null` otherwise. */
let pendingConfirmation = null;
let previouslyFocused = null;

/** Register cleanup for modal-owned state that generic dismissal cannot see. */
export function registerModalCloseHandler(modalId, handler) {
    modalCloseHandlers.set(modalId, handler);
}

export function initModals() {
    document.addEventListener('click', (e) => {
        const target = e.target;

        // Handle close buttons (X) and cancel buttons
        const closeBtn = target.closest('.modal-close, .modal-cancel');
        if (closeBtn) {
            const modalId = closeBtn.dataset.modal;
            if (modalId) {
                closeModal(modalId);
            }
        }

        // Close on click outside (overlay)
        if (target.classList.contains('modal-overlay')) {
            if (target.id) closeModal(target.id);
            else target.classList.add('hidden');
        }
    });

    // Close on Escape key
    document.addEventListener('keydown', (e) => {
        const visibleModal = getTopVisibleModal();
        if (e.key === 'Tab' && visibleModal) {
            trapModalTab(e, visibleModal);
            return;
        }
        if (e.key === 'Escape') {
            if (visibleModal) {
                if (visibleModal.id) closeModal(visibleModal.id);
                else visibleModal.classList.add('hidden');
                e.preventDefault();
                e.stopPropagation(); // Prevent other escape handlers (like clearing selection)
                e.stopImmediatePropagation();
            }
        }
    });
}

export function openModal(modalId, modalElement = null) {
    const el = modalElement ?? globalThis.document?.getElementById?.(modalId);
    if (el) {
        const wasHidden = el.classList?.contains?.('hidden') ?? true;
        if (wasHidden && !modalFocusOrigins.has(modalId)) {
            modalFocusOrigins.set(modalId, globalThis.document?.activeElement ?? null);
        }
        el.classList.remove('hidden');
        // A reopened dialog starts without the previous attempt's refusal.
        if (wasHidden) showModalError(modalId, '');
        // Focus first input if available
        const firstInput = el.querySelector?.('input, select, textarea, button');
        if (firstInput) firstInput.focus?.();
    }
}

export function closeModal(modalId, modalElement = null, { restoreFocus = true } = {}) {
    const el = modalElement ?? globalThis.document?.getElementById?.(modalId);
    if (el) el.classList.add('hidden');
    if (modalId === 'cellPreviewModal') state.cellPreviewInfo = null;
    modalCloseHandlers.get(modalId)?.();
    const focusOrigin = modalFocusOrigins.get(modalId);
    modalFocusOrigins.delete(modalId);
    // Opening an external editor can move focus out of the webview before its
    // modal closes. That completed handoff must keep the new editor focused.
    if (restoreFocus && focusOrigin?.focus && focusOrigin.isConnected !== false
        && globalThis.document?.hasFocus?.() !== false) focusOrigin.focus();
}

/**
 * Show a modal's own error line (`#<modalId>Error`, role="alert"), or clear it
 * with ''. A submission that fails or is refused leaves its dialog open, and
 * the status bar sits behind the overlay and clips to one line, so the reason
 * must also be shown in the dialog. Callers still write it to the status bar,
 * which outlives the dialog. Only an open modal takes a message: a submission
 * made without its dialog (⌘⌫ deletes directly) reports in the status bar alone.
 */
export function showModalError(modalId, message) {
    const line = globalThis.document?.getElementById?.(`${modalId}Error`);
    if (!line) return;
    const modal = globalThis.document?.getElementById?.(modalId);
    if (message && (!modal || modal.classList?.contains?.('hidden'))) return;
    line.textContent = message;
    line.hidden = !message;
}

/** Invalidate every draft or confirmation bound to the old database content. */
export function closeDatabaseTargetModals({ connectionReplaced = false } = {}) {
    for (const modalId of DATABASE_TARGET_MODAL_IDS) closeModal(modalId);
    if (connectionReplaced) closeModal('settingsModal');
}

/**
 * Dismiss every open modal, running each one's registered cleanup.
 *
 * Used when the ground a modal stands on is replaced underneath it — the
 * desktop's database switch, where a cell preview, a view editor or a BLOB
 * inspector is showing content from the database the user just left, and its
 * Save would now target a different file. Same element selector the Escape
 * handler uses, so "what counts as an open modal" has one definition.
 */
export function closeAllModals() {
    const open = document.querySelectorAll(
        '.modal-overlay:not(.hidden), .cell-preview-modal:not(.hidden)'
    );
    for (const el of open) {
        if (el.id) closeModal(el.id);
        else el.classList.add('hidden');
    }
}

// ---------------------------------------------------------------------------
// Destructive-operation confirmation
// ---------------------------------------------------------------------------

/**
 * An in-page replacement for `window.confirm`, for operations that destroy data.
 *
 * WHY IT EXISTS. On the desktop the viewer runs in wry's WKWebView, and wry's
 * `WKUIDelegate` (0.55.1, `src/wkwebview/class/wry_web_view_ui_delegate.rs`)
 * implements exactly three selectors: the file-open panel, the media-capture
 * permission, and create-webview. It implements NONE of the JS dialog panels,
 * so WebKit falls back to its unimplemented-delegate defaults — measured
 * against a delegate reproducing wry's exact surface, `alert()` is a silent
 * no-op, `prompt()` returns `null`, and **`confirm()` returns `false` without
 * displaying anything**. Every `window.confirm` gate in this bundle therefore
 * answered "cancel" on the user's behalf, silently: the warnings were never
 * shown AND the operations behind them (dropping a view, dropping a column,
 * replacing an oversized cell) could not be performed at all.
 *
 * WHY IN THE PAGE. The shell can show a native dialog, but reaching it would
 * mean a new webview-callable command; a confirmation needs no privilege, so it
 * stays here and reuses the modal machinery the viewer already has. Dismissal
 * therefore composes for free — the overlay click, the ✕/Cancel delegation,
 * Escape and `closeAllModals()` (database switch) all route through
 * `closeModal`, and the close handler registered below turns every one of them
 * into a plain `false` rather than a promise nobody ever settles.
 *
 * `cancelLabel` names the safe answer, which keeps the focus.
 *
 * NAMES ARE NOT THE APP'S WORDS. A string `message` is the app's own text
 * alone, one paragraph per line. A message that names a table, column, view,
 * index, trigger or file is an array of paragraphs instead, each a string or a
 * list of parts, where a part is the app's text (a string) or `{name}`: a name
 * read out of a database file, or a file's own name, which whoever wrote the
 * file chose. Spliced into the string, a newline in such a name became a
 * paragraph of the app's, free to contradict the real consequences. As a part
 * it is never split on, and it reads among the app's words exactly as an
 * ordinary name always did; only what an ordinary name does not hold is shown
 * differently (`showMessageParagraph`, `shownName`). `quote` names the
 * character the message puts around the name, if any.
 *
 * @param {{title?: string, message: string | Array<string | Array<string | {name: string, quote?: string}>>, confirmLabel?: string, cancelLabel?: string}} options
 * @returns {Promise<boolean>} true only if the user activated the confirm button
 */
export function confirmDestructiveAction({ title = 'Confirm', message, confirmLabel = 'Continue', cancelLabel = 'Cancel' }) {
    if (typeof message === 'string' ? message.length === 0 : !Array.isArray(message) || message.length === 0) {
        throw new Error('confirmDestructiveAction requires a message to show the user');
    }
    const paragraphs = messageParagraphs(message);
    if (typeof document === 'undefined' || !document.body) {
        // Never guess an answer for a destructive operation. A caller with no
        // document to render into must fail loudly, not silently proceed.
        throw new Error('confirmDestructiveAction requires a document to render into');
    }
    if (pendingConfirmation) {
        throw new Error('A destructive-operation confirmation is already open');
    }

    const dialog = ensureConfirmDialog();
    dialog.title.textContent = title;
    dialog.confirmButton.textContent = confirmLabel;
    dialog.cancelButton.textContent = cancelLabel;
    // One paragraph per line: the callers compose plain-text warnings with
    // newlines (they were written for `window.confirm`), and HTML would
    // otherwise collapse every one of them into a single run-on sentence.
    dialog.body.replaceChildren();
    for (const parts of paragraphs) {
        const paragraph = document.createElement('p');
        showMessageParagraph(paragraph, parts);
        dialog.body.appendChild(paragraph);
    }

    const answer = new Promise((resolve) => {
        pendingConfirmation = { resolve, answer: null };
        try {
            previouslyFocused = document.activeElement ?? null;
            openModal(CONFIRM_MODAL_ID);
            // openModal focuses the first focusable child (the ✕). Move to
            // Cancel so a reflexive Space/Enter on a destructive prompt is the
            // safe answer, not a dismissal that looks like one.
            dialog.cancelButton.focus?.();
        } catch (error) {
            pendingConfirmation = null;
            previouslyFocused = null;
            throw error; // rejects this promise — the operation must not proceed
        }
    });
    if (pendingConfirmation) pendingConfirmation.answer = answer;
    return answer;
}

/**
 * A confirmation message as paragraphs of parts (see confirmDestructiveAction).
 * A string is split on its newlines, which only the app's own text carries; an
 * array is taken paragraph by paragraph, and a malformed one is refused rather
 * than shown in part.
 */
function messageParagraphs(message) {
    if (typeof message === 'string') {
        return message.split('\n').filter(line => line.trim() !== '').map(line => [line]);
    }
    return message.map((paragraph) => {
        const parts = typeof paragraph === 'string' ? [paragraph] : paragraph;
        if (!Array.isArray(parts) || parts.length === 0 || !parts.every(isMessagePart)) {
            throw new Error('confirmDestructiveAction was given a malformed message paragraph');
        }
        return parts;
    });
}

function isMessagePart(part) {
    return typeof part === 'string'
        || (part !== null && typeof part === 'object' && typeof part.name === 'string'
            && (part.quote === undefined || (typeof part.quote === 'string' && part.quote.length === 1)));
}

/**
 * The most names a list shows before "and N more", and the most characters
 * they may show together (the first name is always shown). The file decides
 * how many indexes a column drop takes with it and how many INSTEAD OF
 * triggers a view has, and a long enough list pushes the app's own warning
 * below the dialog's fold: 400 short names did, and so did 20 names at
 * NAME_SHOWN_MAX. Both bounds count characters, not pixels. Measured in
 * Chrome at the default 1200x800 window, Latin, CJK and full-width names
 * within them keep the warning above the fold; names of 200 emoji do not,
 * and neither do 20 names that each fill half a line at 800x500. A list of
 * 20 names averaging 48 characters stays whole.
 */
export const LISTED_NAMES_MAX = 20;
export const LISTED_CHARACTERS_MAX = 1000;

/**
 * `names` as parts of a message paragraph, separated by ", " as the app has
 * always listed them (see confirmDestructiveAction). Past LISTED_NAMES_MAX
 * names, or LISTED_CHARACTERS_MAX characters as shown, the list shows the
 * names that fit and "and N more".
 *
 * @param {string[]} names
 * @returns {Array<string | {name: string}>}
 */
export function nameParts(names) {
    let listed = 0;
    let characters = 0;
    while (listed < names.length && listed < LISTED_NAMES_MAX) {
        const shown = Array.from(shownName(names[listed])).length + (listed === 0 ? 0 : ', '.length);
        if (listed > 0 && characters + shown > LISTED_CHARACTERS_MAX) break;
        characters += shown;
        listed += 1;
    }
    const parts = names.slice(0, listed).flatMap((name, index) => (index === 0 ? [{ name }] : [', ', { name }]));
    if (listed < names.length) parts.push(` and ${(names.length - listed).toLocaleString()} more`);
    return parts;
}

/**
 * Fill `element` with one paragraph of a message (see
 * confirmDestructiveAction): the app's text and the names, as text, through
 * textContent and text nodes only, never markup. A paragraph whose names hold
 * no right-to-left character is a single text node, exactly what the string it
 * replaced made. A name that holds one sits in an unstyled left-to-right
 * isolate (`bdi`): the bidirectional algorithm can then neither carry the
 * app's punctuation into it nor reorder it with the words or names around it
 * (two Hebrew names and the comma between them, `"t"."c"`), while inside it
 * the name reads as it did among the app's words.
 *
 * @param {{textContent: string}} element
 * @param {Array<string | {name: string, quote?: string}>} parts
 */
export function showMessageParagraph(element, parts) {
    const pieces = parts.map((part) => {
        if (typeof part === 'string') return { text: part, isolated: false };
        const text = shownName(part.name, part.quote);
        return { text, isolated: RIGHT_TO_LEFT.test(text) };
    });
    if (!pieces.some(piece => piece.isolated)) {
        element.textContent = pieces.map(piece => piece.text).join('');
        return;
    }
    element.replaceChildren();
    for (const piece of pieces) {
        if (piece.isolated) {
            const isolate = document.createElement('bdi');
            isolate.setAttribute('dir', 'ltr');
            isolate.textContent = piece.text;
            element.appendChild(isolate);
        } else {
            element.appendChild(document.createTextNode(piece.text));
        }
    }
}

/**
 * The blocks whose characters the Unicode Bidirectional Algorithm reads as
 * right-to-left letters or Arabic numbers (R, AL, AN): Hebrew to Arabic
 * Extended-A, their presentation forms, and the right-to-left blocks of the
 * supplementary planes, and U+200F RIGHT-TO-LEFT MARK, which a name shows as
 * written (DIRECTIONAL_MARK; U+061C ARABIC LETTER MARK is in the Arabic
 * block). Every other R, AL or AN code point (the bidi embeddings, overrides
 * and isolates) is \p{Cf} and shown escaped, so a name that matches nothing
 * here cannot move any text around it.
 */
const RIGHT_TO_LEFT = /[\u0590-\u08FF\u200F\uFB1D-\uFDFF\uFE70-\uFEFE\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;

// What a name shows as an escape (`\n`, `\u{202E}`), and when. Only
// ES2018 property escapes (general categories, Default_Ignorable_Code_Point),
// the level the bundle already needs for \p{Alphabetic}.
//
// Line breaks and every other control but the tab (\p{Cc}, \p{Zl}, \p{Zp}):
// always. They could start a line or a paragraph inside the app's text.
const LINE_OR_CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;
// Blanks: what draws as empty space, or nothing, and does not collapse the way
// runs of plain spaces and tabs do (every space separator but U+0020, the
// soft hyphen, the Hangul fillers, U+2800 BRAILLE PATTERN BLANK, U+1D159
// MUSICAL SYMBOL NULL NOTEHEAD). Up to BLANK_RUN_MAX in one run of white space
// are ordinary text (a no-break space, a French narrow space before a colon,
// an ideographic space between Japanese words, two of them between the
// characters of a label as Japanese forms align it, two no-break spaces) and
// are shown as they are. More
// are escaped: that is how a name pads a line with nothing visible, so that
// what follows seems to start a line of its own. A tab is no blank: the
// dialog's paragraphs collapse it with the spaces around it (white-space:
// normal), so any number of them shows as one space, as in 0.4.1.
const BLANK = /[\p{Zs}\u00AD\u115F\u1160\u2800\u3164\uFFA0\u{1D159}]/u;
const BLANK_RUN_MAX = 2;
const COMBINING_MARK = /\p{M}/u;
// U+FFFC OBJECT REPLACEMENT CHARACTER draws nothing, at no width (measured in
// Chrome on macOS): between two blanks it is not a character of its own.
const OBJECT_REPLACEMENT = '\uFFFC';
// Invisible: format characters (bidi embeddings, overrides, isolates and
// marks, zero-width spaces, tags), lone surrogates, and every other
// default-ignorable code point, but the format characters that draw a glyph
// (VISIBLE_FORMAT). Escaped, except what ordinary text holds where it does its
// work (`keptInvisible`), the directional marks (DIRECTIONAL_MARK) and a
// flag's tags. So are the noncharacters, which no text holds. Other
// private-use and unassigned code points are shown as written; whether one is
// assigned depends on the system's Unicode data. Most draw a glyph or a box,
// but some unassigned ones draw only blank space (25 in Chrome on macOS,
// among them U+181A-181F, U+1879-187F, U+18AB-18AF and U+A48D-A48F), so a run
// of them can still pad a line, as in 0.4.1.
const INVISIBLE = /[\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\uFDD0-\uFDEF\uFFFE\uFFFF\u{1FFFE}\u{1FFFF}\u{2FFFE}\u{2FFFF}\u{3FFFE}\u{3FFFF}\u{4FFFE}\u{4FFFF}\u{5FFFE}\u{5FFFF}\u{6FFFE}\u{6FFFF}\u{7FFFE}\u{7FFFF}\u{8FFFE}\u{8FFFF}\u{9FFFE}\u{9FFFF}\u{AFFFE}\u{AFFFF}\u{BFFFE}\u{BFFFF}\u{CFFFE}\u{CFFFF}\u{DFFFE}\u{DFFFF}\u{EFFFE}\u{EFFFF}\u{FFFFE}\u{FFFFF}\u{10FFFE}\u{10FFFF}]/u;
// The format characters that draw a glyph of their own: Unicode's
// Prepended_Concatenation_Mark set (Unicode 17), the Arabic, Syriac and Kaithi
// number, year and end-of-ayah signs, which take the digits after them under
// them. Shown as written, as any glyph. (Every other format character draws
// nothing where a font supports it; Chrome on macOS draws the box of a missing
// glyph for some of them, which a name cannot count on.)
const VISIBLE_FORMAT = /[\u0600-\u0605\u06DD\u070F\u0890\u0891\u08E2\u{110BD}\u{110CD}]/u;
// LEFT-TO-RIGHT MARK, RIGHT-TO-LEFT MARK, ARABIC LETTER MARK: zero-width
// letters of a direction, which mixed-direction names hold. Shown as written:
// a name holding RLM or ALM sits in an isolate (RIGHT_TO_LEFT), so the
// direction it gives reaches no text outside the name, and LRM is the
// direction of the paragraph the name sits in.
const DIRECTIONAL_MARK = /[\u200E\u200F\u061C]/u;
// The invisible characters ordinary text holds right after what they attach
// to: ZERO WIDTH NON-JOINER and JOINER (Persian می‌شود, Malayalam chillu
// അവന്‍, क्‍ष, 👩‍💻), COMBINING GRAPHEME JOINER (Hebrew pointing),
// ZERO WIDTH SPACE (the word breaks of Khmer and Thai), MONGOLIAN VOWEL
// SEPARATOR, and ZERO WIDTH NO-BREAK SPACE (the byte order mark a CSV
// file's first header carries, see `keptInvisible`).
const ATTACHING = /[\u200B\u200C\u200D\u034F\u180E\uFEFF]/u;
const JOINER = /[\u200C\u200D]/u;
const BYTE_ORDER_MARK = '\uFEFF';
const VARIATION_SELECTOR = /[\u180B-\u180D\u180F\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/u;
// An emoji tag sequence: U+1F3F4 WAVING BLACK FLAG, up to six tag digits and
// small letters naming a region, CANCEL TAG (the flags of England, Scotland,
// Wales). Its tags are kept (`flagTags`).
const FLAG = '\u{1F3F4}';
const FLAG_TAG = /[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]/u;
const CANCEL_TAG = '\u{E007F}';
const FLAG_TAGS_MAX = 6;

/** A name shown longer than this many code points keeps only its head and tail. */
const NAME_SHOWN_MAX = 200;
const NAME_SHOWN_HEAD = 100;
const NAME_SHOWN_TAIL = 40;

function isLineOrControl(character) {
    return character !== '\t' && LINE_OR_CONTROL.test(character);
}

function isInvisible(character) {
    return INVISIBLE.test(character) && !VISIBLE_FORMAT.test(character);
}

function isCollapsible(character) {
    return character === ' ' || character === '\t';
}

/** A character that draws something of its own where it stands. */
function isVisible(character) {
    return character !== undefined && !isCollapsible(character) && !isLineOrControl(character)
        && !BLANK.test(character) && !isInvisible(character);
}

/**
 * Whether the invisible character at `index` is one ordinary text holds,
 * doing its work, so it is shown as written: a variation selector or one of
 * ATTACHING right after a visible character (a letter, a mark such as a
 * virama, an emoji: ❤️, क्‍ष, the Malayalam chillu അവന്‍ at a word's end),
 * a joiner right after a variation selector kept that way (🏳️‍🌈), and a byte
 * order mark that opens the name. Escaped wherever it has nothing to attach
 * to: at the start, after white space, or after another invisible character,
 * so no run of them is shown. The tags of a flag are kept by `shownName`
 * (`flagTags`).
 */
function keptInvisible(characters, index) {
    const character = characters[index];
    const previous = characters[index - 1];
    if (index === 0) return character === BYTE_ORDER_MARK;
    if (VARIATION_SELECTOR.test(character) || ATTACHING.test(character)) {
        if (isVisible(previous)) return true;
    }
    return JOINER.test(character) && VARIATION_SELECTOR.test(previous)
        && isVisible(characters[index - 2]);
}

/** The indexes of the tags of each flag (see FLAG) in `characters`. */
function flagTags(characters) {
    const tags = new Set();
    for (let index = 0; index < characters.length; index += 1) {
        if (characters[index] !== FLAG) continue;
        let end = index + 1;
        while (end < characters.length && end - index <= FLAG_TAGS_MAX && FLAG_TAG.test(characters[end])) end += 1;
        if (end === index + 1 || characters[end] !== CANCEL_TAG) continue;
        for (let tag = index + 1; tag <= end; tag += 1) tags.add(tag);
        index = end;
    }
    return tags;
}

function escaped(character) {
    if (character === '\n') return '\\n';
    if (character === '\r') return '\\r';
    return `\\u{${character.codePointAt(0).toString(16).toUpperCase()}}`;
}

/**
 * Whether a run of white space goes on through `character`: a space or tab
 * (a plain space between two no-break spaces does not collapse, so it does not
 * end the padding), a blank, a combining mark (which draws on the blank before
 * it, not a character of its own between blanks), an invisible character or
 * OBJECT_REPLACEMENT. Only a character that draws something of its own ends
 * the run.
 */
function continuesBlankRun(character) {
    return isCollapsible(character) || BLANK.test(character) || COMBINING_MARK.test(character)
        || isInvisible(character) || character === OBJECT_REPLACEMENT;
}

/** How many blanks each character's run of white space holds (0 outside one). */
function blankRunCounts(characters) {
    const counts = new Array(characters.length).fill(0);
    let start = 0;
    while (start < characters.length) {
        if (!isCollapsible(characters[start]) && !BLANK.test(characters[start])) { start += 1; continue; }
        let end = start;
        let blanks = 0;
        while (end < characters.length && continuesBlankRun(characters[end])) {
            if (!isCollapsible(characters[end]) && BLANK.test(characters[end])) blanks += 1;
            end += 1;
        }
        counts.fill(blanks, start, end);
        start = end;
    }
    return counts;
}

/**
 * A name as a confirmation shows it. An ordinary name, whatever its script,
 * is shown exactly as written up to `NAME_SHOWN_MAX` code points. What could
 * break, pad or reorder the app's text is shown as an escape (see the
 * patterns above), and so is `quote`, the character the message puts around
 * the name, so the name cannot close its own quotes; in a name that holds it
 * a backslash is shown doubled, so `\"` cannot pass for an escaped
 * backslash and a closing quote. A longer name keeps its
 * first `NAME_SHOWN_HEAD` and last `NAME_SHOWN_TAIL` code points around
 * "…": a name that long can only be meant to fill the dialog.
 */
function shownName(name, quote) {
    const characters = Array.from(name);
    const blanks = blankRunCounts(characters);
    const kept = flagTags(characters);
    const quoted = quote !== undefined && characters.includes(quote);
    const pieces = characters.map((character, index) => {
        if (quoted && (character === quote || character === '\\')) return '\\' + character;
        if (isCollapsible(character) || kept.has(index)) return character;
        if (isLineOrControl(character)) return escaped(character);
        if (BLANK.test(character)) return blanks[index] > BLANK_RUN_MAX ? escaped(character) : character;
        if (DIRECTIONAL_MARK.test(character)) return character;
        if (isInvisible(character) && !keptInvisible(characters, index)) return escaped(character);
        return character;
    });
    const length = pieces.reduce((sum, piece) => sum + Array.from(piece).length, 0);
    if (length <= NAME_SHOWN_MAX) return pieces.join('');
    let head = '';
    let headLength = 0;
    let start = 0;
    while (start < pieces.length && headLength + Array.from(pieces[start]).length <= NAME_SHOWN_HEAD) {
        headLength += Array.from(pieces[start]).length;
        head += pieces[start++];
    }
    let tail = '';
    let tailLength = 0;
    let end = pieces.length;
    while (end > start && tailLength + Array.from(pieces[end - 1]).length <= NAME_SHOWN_TAIL) {
        tailLength += Array.from(pieces[end - 1]).length;
        tail = pieces[--end] + tail;
    }
    return `${head}…${tail}`;
}

/**
 * Answer "no" to the confirmation `answer` (the promise
 * confirmDestructiveAction returned) when it is the one on screen: its
 * question no longer applies (the console's Stop question, once the run it
 * asks about has ended). Any other confirmation is left alone.
 */
export function dismissDestructiveConfirmation(answer) {
    if (pendingConfirmation && pendingConfirmation.answer === answer) settleConfirmation(false);
}

/**
 * Answer the open confirmation exactly once.
 *
 * Re-entrant by construction: `closeModal` runs the registered close handler,
 * which calls back in here, so `pendingConfirmation` is cleared BEFORE the
 * close so the second pass is a no-op.
 */
function settleConfirmation(answer) {
    if (!pendingConfirmation) return;
    const { resolve } = pendingConfirmation;
    pendingConfirmation = null;
    closeModal(CONFIRM_MODAL_ID);
    const restoreTo = previouslyFocused;
    previouslyFocused = null;
    // Focus was moved into a subtree that is now display:none; leaving it there
    // strands keyboard navigation.
    if (restoreTo && typeof restoreTo.focus === 'function') restoreTo.focus();
    resolve(answer);
}

function ensureConfirmDialog() {
    if (confirmDialog) return confirmDialog;

    const overlay = document.createElement('div');
    // `confirm-modal-overlay` lifts it above the modal it was opened from;
    // every other overlay shares one z-index, so DOM order alone would decide.
    overlay.className = 'modal-overlay confirm-modal-overlay hidden';
    overlay.id = CONFIRM_MODAL_ID;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', `${CONFIRM_MODAL_ID}Title`);

    const dialogEl = document.createElement('div');
    dialogEl.className = 'modal-dialog';

    const header = document.createElement('div');
    header.className = 'modal-header';
    const title = document.createElement('span');
    title.className = 'modal-title';
    title.id = `${CONFIRM_MODAL_ID}Title`;
    const closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.className = 'modal-close';
    closeButton.dataset.modal = CONFIRM_MODAL_ID;
    closeButton.textContent = '×';
    header.appendChild(title);
    header.appendChild(closeButton);

    const body = document.createElement('div');
    body.className = 'modal-body';

    const footer = document.createElement('div');
    footer.className = 'modal-footer';
    const cancelButton = document.createElement('button');
    cancelButton.type = 'button';
    cancelButton.className = 'btn-secondary modal-cancel';
    cancelButton.dataset.modal = CONFIRM_MODAL_ID;
    cancelButton.textContent = 'Cancel';
    const confirmButton = document.createElement('button');
    confirmButton.type = 'button';
    confirmButton.className = 'btn-danger';
    confirmButton.addEventListener('click', () => settleConfirmation(true));
    footer.appendChild(cancelButton);
    footer.appendChild(confirmButton);

    dialogEl.appendChild(header);
    dialogEl.appendChild(body);
    dialogEl.appendChild(footer);
    overlay.appendChild(dialogEl);
    document.body.appendChild(overlay);

    // The single point every dismissal route converges on.
    registerModalCloseHandler(CONFIRM_MODAL_ID, () => settleConfirmation(false));

    confirmDialog = { overlay, title, body, cancelButton, confirmButton };
    return confirmDialog;
}
