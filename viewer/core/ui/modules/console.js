/**
 * SQL console module — a CodeMirror 6 SQL editor plus its history, EXPLAIN
 * and positional-parameter helpers, for the desktop-only SQL console. Pure
 * frontend: this file does NOT import desktop-host.js or api.js. The run
 * action calls the injected `runSql` callback and history persistence goes
 * through the injected `loadHistory`/`saveHistory` callbacks — the caller
 * (desktop-viewer.js) wires the real backendApi-backed implementations; here
 * they're just function-shaped dependencies.
 */
import { EditorState, Compartment } from '@codemirror/state';
import { EditorView, keymap, lineNumbers } from '@codemirror/view';
import { defaultKeymap, history as cmHistory, historyKeymap } from '@codemirror/commands';
import { sql, SQLite, schemaCompletionSource } from '@codemirror/lang-sql';
import { autocompletion, insertCompletionText, pickedCompletion } from '@codemirror/autocomplete';
import { modLabel } from './platform.js';
import { parseQueryParameters } from '../../../src/core/sql-workspace.ts';
import { consoleRunReducer, consoleRunView, initialConsoleRunState, stopConfirmation } from './console-run.js';

/**
 * Past the query timeout, how long a run may still be answering before the
 * console says it is still running: a read stops at the timeout itself, and
 * its answer then has a frame and a render to cross.
 */
const OVERDUE_GRACE_MS = 1000;

export const HISTORY_CAP = 50;
export const HISTORY_ENTRY_MAX = 4096;

/**
 * Row cap the worker's runConsole applies per result set when the caller
 * passes no `maxRows` (clampConsoleMaxRows in the worker). Shown in the
 * controls hint so a truncated set is never a surprise; cosmetic only, so a
 * drift from the worker's default costs nothing but an inaccurate label.
 */
const DEFAULT_ROW_CAP = 5000;

/**
 * Returns a new history list with `sqlText` (trimmed) pushed to the front,
 * newest first, capped at HISTORY_CAP entries. Returns the SAME `list`
 * reference (no new array) when there is nothing to record: empty/
 * whitespace-only text, text over HISTORY_ENTRY_MAX chars, or an exact
 * repeat of the current front entry (consecutive dedupe) — callers can
 * reference-compare to skip a redundant persistence write.
 */
export function pushHistory(list, sqlText) {
    const trimmed = String(sqlText).trim();
    if (!trimmed || trimmed.length > HISTORY_ENTRY_MAX) return list;
    if (list[0] === trimmed) return list;
    return [trimmed, ...list].slice(0, HISTORY_CAP);
}

/**
 * Removes a leading `EXPLAIN` / `EXPLAIN QUERY PLAN` (case-insensitive, after
 * leading whitespace) so that EXPLAIN on text the user already wrote as an
 * EXPLAIN — or loaded back from history that way — explains the statement
 * inside it rather than asking the worker to plan a plan, which SQLite rejects
 * as a syntax error. The worker owns the actual wrapping (`options.explain`);
 * this module never builds SQL.
 */
export function stripExplainPrefix(sqlText) {
    return String(sqlText).replace(/^\s*explain\b(?:\s+query\s+plan\b)?\s*/i, '');
}

/**
 * The positional parameters typed into the console's parameter field, as the
 * list the worker binds: blank is "no parameters", anything else must be the
 * JSON array parseQueryParameters accepts (null, string, number values; at
 * most 100; whole numbers exact across the 64-bit range). Throws with that
 * function's own message, which the run action shows in the notice line
 * instead of sending anything.
 */
export function parseConsoleParameters(text) {
    const trimmed = String(text ?? '').trim();
    if (trimmed === '') return [];
    // Digits alone come back as a BigInt (an exact INTEGER), a fraction or an
    // exponent as a number (a REAL); the worker binds each as that type.
    return parseQueryParameters(trimmed);
}

/**
 * Filters a persisted history list down to what the console can actually use:
 * strings, no longer than an entry this module would itself have recorded, and
 * no more of them than it would itself have kept.
 *
 * This is a trust boundary, not tidiness. The list arrives from settings.json,
 * which a user (or anything else on the machine) can edit by hand: a single
 * `null` in there used to reach `entry.length` inside the dropdown builder and
 * throw during construction, which left `createConsole` half-finished and the
 * console unopenable for the rest of the session.
 *
 * Returns the SAME `list` reference when every entry already passes and the
 * length is within cap, mirroring {@link pushHistory}'s convention so callers
 * can keep reference-comparing to detect "nothing changed".
 */
export function sanitizeHistory(list) {
    if (!Array.isArray(list)) return [];
    const usable = list.filter(entry => typeof entry === 'string' && entry.length <= HISTORY_ENTRY_MAX);
    if (usable.length === list.length && list.length <= HISTORY_CAP) return list;
    return usable.slice(0, HISTORY_CAP);
}

/**
 * The notice shown for a run that was executed but deliberately not recorded
 * in history, or `''` when there is nothing to say. Split out from the run
 * action so the rule is testable without a live editor.
 */
export function historySkipNotice(sqlText) {
    return String(sqlText).trim().length > HISTORY_ENTRY_MAX ? 'not recorded (too long)' : '';
}

// ---- CodeMirror 6 console --------------------------------------------------

// Maps the editor's chrome onto the app's existing theme tokens (see
// viewer.css :root) rather than hardcoding colors, so the console follows
// whatever theme (including "system"/live OS changes) is already active.
const consoleTheme = EditorView.theme({
    '&': { backgroundColor: 'var(--bg-primary)', color: 'var(--text-primary)' },
    '.cm-gutters': { backgroundColor: 'var(--bg-secondary)', color: 'var(--text-secondary)', border: 'none' },
    '.cm-activeLine': { backgroundColor: 'var(--hover-bg)' },
    '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: 'var(--active-bg)' },
    '.cm-cursor': { borderLeftColor: 'var(--text-primary)' },
    // CodeMirror's own list colors are for a light or a dark editor, fixed when
    // the theme is made; these follow the palette as the rest does. The marked
    // option is --bg-tertiary under --text-primary, a pair every palette keeps
    // readable (tests/unit/desktop_theme_contrast.test.ts), with the accent
    // around it: --active-bg under --active-text is 3.5:1 in Nord.
    '.cm-tooltip': {
        backgroundColor: 'var(--bg-secondary)', color: 'var(--text-primary)', border: '1px solid var(--border-color)'
    },
    '.cm-tooltip-autocomplete ul li[aria-selected]': {
        backgroundColor: 'var(--bg-tertiary)', color: 'var(--text-primary)', boxShadow: 'inset 0 0 0 1px var(--accent-color)'
    }
});

/**
 * Builds a CodeMirror 6 SQL console inside `container`. The module owns and
 * builds all of its own DOM under `container` (Run + EXPLAIN buttons, history
 * prev/next + dropdown, the parameter field, the editor, a notice line) — it makes no assumptions
 * about `container`'s existing children (it clears them first) and never
 * reaches outside `container` into the rest of the page. show()/hide()/toggle() therefore
 * only ever touch `container`'s own `hidden` attribute; any page-level
 * layout class (e.g. a `.console-mode` toggle on an ancestor panel) is the
 * caller's responsibility, layered on top of this return value.
 *
 * @param {{
 *   container: HTMLElement,
 *   runSql: (sqlText: string) => unknown,
 *   loadHistory: () => string[],
 *   saveHistory: (list: string[]) => void,
 *   getSchema: () => Record<string, string[]>,
 *   onClose: () => void,
 *   stop?: {
 *     availability: () => Promise<{ stoppable: boolean, reason?: string, queryTimeoutMs?: number }>,
 *     request: (force: boolean) => Promise<{ outcome: string, engine?: string, databaseName?: string, edits?: number }>,
 *     confirm: (dialog: { title: string, message: string, confirmLabel: string, cancelLabel: string }) => Promise<boolean>,
 *     dismiss: (answer: Promise<boolean>) => void
 *   }
 * }} deps `stop` is the Stop control's engine side (desktop-viewer.js wires
 *   desktop-host.js stopConsoleRun and the in-page confirmation); without it
 *   a run shows no Stop.
 */
/**
 * The SQL language for the console's editor, with completion from `schema`
 * (table and view name → column names), names read from the open database.
 *
 * lang-sql completes a name by inserting it in backticks (or in the quote the
 * user typed) with nothing escaped, and inserts it at the cursor wherever that
 * is: in a comment, a string or a variable as well. A name can hold the
 * character that closes its place (a backtick, the typed quote, a quote in a
 * string, a line break in a comment, a ')' after a Tcl variable '$a('). So every
 * schema option goes through consoleSchemaCompletion: it inserts what lang-sql
 * inserts when that is one identifier token, the escaped name otherwise, and
 * only where the text stays inside the one token it lands in, as SQLite reads
 * the script (sqlTokenEnd).
 */
export function consoleLanguage(schema) {
    return [
        SQLite.language.data.of({ autocomplete: consoleSchemaCompletion(schema) }),
        sql({ dialect: SQLite })
    ];
}

/** lang-sql's own schema completion, each option checked and given its escaped text (consoleLanguage). */
function consoleSchemaCompletion(schema) {
    // Built at the first completion: every refresh of the sidebar makes a new
    // schema, and lang-sql's list takes time with the square of its names.
    let complete = null;
    const checkedOptions = [new WeakMap(), new WeakMap(), new WeakMap()];
    return (context) => {
        complete ??= schemaCompletionSource({ dialect: SQLite, schema });
        const result = complete(context);
        if (!result) return result;
        const { state } = context;
        // lang-sql replaces from a quote the user typed (its QuotedIdentifier
        // case); every other result starts at a word or at the cursor.
        const opener = result.from < context.pos ? state.sliceDoc(result.from, result.from + 1) : '';
        const typedQuote = opener === '\x60' || opener === '"' ? opener : null;
        const before = state.doc.sliceString(0, result.from);
        const landing = landingText(before);
        // lang-sql hands back the same option objects for a schema, so each
        // keeps its text and checked option for the typed quote it was made for.
        const checkedByOption = checkedOptions[typedQuote === null ? 0 : typedQuote === '"' ? 1 : 2];
        const options = [];
        for (const option of result.options) {
            let checked = checkedByOption.get(option);
            if (checked === undefined) {
                const text = completionText(option, typedQuote);
                // A bare name fits wherever it lands: it holds no quote, bracket,
                // comment opener, line break or ';', and it continues the token it
                // lands in or is one of its own. Only the others need the walk.
                checked = { text, bare: BARE_NAME.test(text), option: { ...option, apply: insertChecked(text) } };
                checkedByOption.set(option, checked);
            }
            if (checked.bare || completionFits(landing, checked.text)) options.push(checked.option);
        }
        return { ...result, options };
    };
}

/**
 * What lang-sql inserts for `option` (its apply text, or the label, which
 * after a typed quote is the name in that quote), as the editor will hold it;
 * when that is not exactly one identifier token, or SQLite would read another
 * name in it (a doubled quote stands for one), the name escaped instead: the
 * quote doubled inside the backticks lang-sql uses, or inside the quote the
 * user typed.
 */
function completionText(option, typedQuote) {
    const inserted = lineBreaksAsEditorHolds(typeof option.apply === 'string' ? option.apply : option.label);
    const quote = typedQuote ?? '\x60';
    let name = option.label;
    // After a typed quote lang-sql's label is the name in that quote, unless
    // the name itself starts with it (maybeQuoteCompletions).
    if (typedQuote && name.length >= 2 && name.startsWith(typedQuote) && name.endsWith(typedQuote)) name = name.slice(1, -1);
    if (isOneIdentifierToken(inserted) && identifierName(inserted) === lineBreaksAsEditorHolds(name)) return inserted;
    return lineBreaksAsEditorHolds(quote + name.split(quote).join(quote + quote) + quote);
}

/** CodeMirror stores CR and CRLF as LF (its default line separator), and Run sends that text. */
function lineBreaksAsEditorHolds(text) {
    return text.replace(/\r\n?/g, '\n');
}

/** A name SQLite reads as one identifier with no quotes around it. */
const BARE_NAME = /^[A-Za-z_\u0080-￿][A-Za-z0-9_$\u0080-￿]*$/;

/** A bare word, or a name in backticks, double quotes or brackets, closed at its end; no NUL (where SQLite stops reading). */
function isOneIdentifierToken(text) {
    if (text.includes('\0')) return false;
    if (BARE_NAME.test(text)) return true;
    if (/^\x60(?:[^\x60]|\x60\x60)*\x60$/.test(text) || /^"(?:[^"]|"")*"$/.test(text)) return true;
    return /^\[[^\]]*\]$/.test(text);
}

/** The name SQLite reads in one identifier token (isOneIdentifierToken). */
function identifierName(text) {
    const quote = text[0];
    if (quote === '[') return text.slice(1, -1);
    if (quote !== '\x60' && quote !== '"') return text;
    return text.slice(1, -1).split(quote + quote).join(quote);
}

/**
 * Whether `text` inserted after the text `landing` stands for (landingText)
 * stays inside one token: it starts a token of its own and is exactly that
 * token, or it continues a token begun before it (a comment, a string, a
 * quoted name, a variable) and leaves that token open, as it found it. Inside
 * a comment or a string it must also hold no ';': a comment may be taken away
 * later, and a string's quote, and then a quote the text brought (its own, or
 * the ones that wrap a name) could pair with one the comment held, and a ';'
 * after it would end the statement there.
 */
function completionFits(landing, text) {
    const start = landingTokenStart(landing, text);
    if (start === null) return false;
    return start < 0 || !opensCommentOrString(landing, start) || !text.includes(';');
}

/**
 * Characters past a token's end that sqlTokenEnd may read to find it (a
 * number's exponent reads two): a token that ends at least this far from the
 * end of the text before the cursor ends there whatever text follows.
 */
const TOKEN_LOOKAHEAD = 8;

/** A token still open at the cursor longer than this is read shortened (landingText). */
const LONG_OPEN_TOKEN = 256;

/**
 * What completionFits reads of the text before the cursor: from the first
 * token that ends within TOKEN_LOOKAHEAD characters of its end (sqlTokenEnd
 * reads forward only, so the tokens from there on are those of the whole
 * script). A comment, string, quoted name or blob literal that runs to the
 * cursor keeps its opener and its last characters, cut after a letter, digit
 * or space: where the cut falls, the token holds no '*' of a closing '*\/' and
 * no quote of a doubled pair, so its middle decides nothing about where text
 * after it ends it (a block commented out stays one short comment).
 */
function landingText(before) {
    const tail = before.slice(landingScanStart(before));
    if (tail.length <= LONG_OPEN_TOKEN || sqlTokenEnd(tail, 0) !== tail.length) return tail;
    const first = tail[0];
    const second = tail[1];
    const opener = (first === '-' && second === '-') || (first === '/' && second === '*') ||
        ((first === 'x' || first === 'X') && second === "'") ? 2
        : first === "'" || first === '"' || first === '\x60' || first === '[' ? 1 : 0;
    if (opener === 0) return tail;
    let cut = tail.length - TOKEN_LOOKAHEAD * 8;
    while (cut > opener && !/[A-Za-z0-9 ]/.test(tail[cut - 1])) cut--;
    return cut > opener ? tail.slice(0, opener) + tail.slice(cut) : tail;
}

/** Where landingText starts reading `before`: the first token of it that ends within TOKEN_LOOKAHEAD characters of its end. */
function landingScanStart(before) {
    // Typing grows the text before the cursor: the tokens ahead of the last
    // completion's scan start are the same, so the walk resumes there.
    let start = lastScan !== null && before.length >= lastScan.before.length && before.startsWith(lastScan.before)
        ? lastScan.scanFrom
        : 0;
    while (start < before.length) {
        const end = sqlTokenEnd(before, start);
        if (end >= before.length - TOKEN_LOOKAHEAD) break;
        start = end;
    }
    lastScan = { before, scanFrom: start };
    return start;
}

let lastScan = null;

/**
 * Where the token `text` continues starts in `landing` (-1 when `text` is a
 * token of its own), or null when it is neither.
 */
function landingTokenStart(landing, text) {
    if (text.includes('\0')) return null;
    const sqlText = landing + text;
    for (let start = 0; start < landing.length;) {
        const end = sqlTokenEnd(sqlText, start);
        if (end > landing.length) {
            // 'a' continues every token still open at the end and starts a new
            // one after a closed quote, so it tells the two apart.
            return sqlTokenEnd(sqlText + 'a', start) > sqlText.length ? start : null;
        }
        start = end;
    }
    return sqlTokenEnd(sqlText, landing.length) === sqlText.length ? -1 : null;
}

/** Whether the token at `start` is a comment, a string or a blob literal. */
function opensCommentOrString(text, start) {
    const first = text[start];
    const second = text[start + 1];
    return first === "'"
        || (first === '-' && second === '-')
        || (first === '/' && second === '*')
        || ((first === 'x' || first === 'X') && second === "'");
}

/**
 * An option's apply: the text, as the completion package's own insertion
 * places it at every selection range, once each place is checked again on the
 * document as it is now (the list may be reused while the user types).
 */
function insertChecked(text) {
    return (view, completion, from, to) => {
        const { state } = view;
        const offset = from - state.selection.main.from;
        for (const range of state.selection.ranges) {
            if (!completionFits(landingText(state.doc.sliceString(0, range.from + offset)), text)) return;
        }
        view.dispatch({ ...insertCompletionText(state, text, from, to), annotations: pickedCompletion.of(completion) });
    };
}

const isSqlSpace = (code) => code === 32 || (code >= 9 && code <= 13);
const isSqlDigit = (code) => code >= 48 && code <= 57;
const isSqlHexDigit = (code) => isSqlDigit(code) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
/** SQLite's IdChar: letters, digits, '_', '$' and every character at or above U+0080. */
const isSqlIdChar = (code) => isSqlDigit(code) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) ||
    code === 95 || code === 36 || code >= 0x80;

/**
 * Where the token starting at `start` ends, as SQLite's tokenizer
 * (tokenize.c sqlite3GetToken) reads it, Tcl variables included as sql.js has
 * them. An unterminated comment, string or quoted name runs to the end.
 */
function sqlTokenEnd(text, start) {
    const length = text.length;
    const code = text.charCodeAt(start);
    const next = text[start + 1];
    if (isSqlSpace(code)) {
        let end = start + 1;
        while (end < length && isSqlSpace(text.charCodeAt(end))) end++;
        return end;
    }
    switch (text[start]) {
        case '-':
            if (next === '-') {
                const end = text.indexOf('\n', start + 2);
                return end < 0 ? length : end;
            }
            return start + (next === '>' ? (text[start + 2] === '>' ? 3 : 2) : 1);
        case '/':
            if (next === '*') {
                const end = text.indexOf('*/', start + 2);
                return end < 0 ? length : end + 2;
            }
            return start + 1;
        case '=': return start + (next === '=' ? 2 : 1);
        case '<': return start + (next === '=' || next === '>' || next === '<' ? 2 : 1);
        case '>': return start + (next === '=' || next === '>' ? 2 : 1);
        case '!': return start + (next === '=' ? 2 : 1);
        case '|': return start + (next === '|' ? 2 : 1);
        case "'": case '"': case '\x60': {
            // A doubled quote is part of the token.
            const quote = text[start];
            for (let at = start + 1; ;) {
                const close = text.indexOf(quote, at);
                if (close < 0) return length;
                if (text[close + 1] !== quote) return close + 1;
                at = close + 2;
            }
        }
        case '[': {
            const close = text.indexOf(']', start + 1);
            return close < 0 ? length : close + 1;
        }
        case '.':
            return next !== undefined && isSqlDigit(next.charCodeAt(0)) ? sqlNumberEnd(text, start) : start + 1;
        case '?': {
            let end = start + 1;
            while (end < length && isSqlDigit(text.charCodeAt(end))) end++;
            return end;
        }
        case '$': case '@': case ':': case '#': {
            // A name of IdChars and '::', then at most one '(...)' suffix that
            // ends at the first ')' or whitespace.
            let end = start + 1;
            let named = false;
            while (end < length) {
                const c = text.charCodeAt(end);
                if (isSqlIdChar(c)) {
                    named = true;
                    end++;
                } else if (c === 40 && named) {
                    end++;
                    while (end < length && !isSqlSpace(text.charCodeAt(end)) && text[end] !== ')') end++;
                    return end < length && text[end] === ')' ? end + 1 : end;
                } else if (c === 58 && text[end + 1] === ':') {
                    end += 2;
                } else {
                    break;
                }
            }
            return end;
        }
        case 'x': case 'X':
            if (next === "'") {
                const close = text.indexOf("'", start + 2);
                return close < 0 ? length : close + 1;
            }
            break;
    }
    if (isSqlDigit(code)) return sqlNumberEnd(text, start);
    if (isSqlIdChar(code)) {
        let end = start + 1;
        while (end < length && isSqlIdChar(text.charCodeAt(end))) end++;
        return end;
    }
    return start + 1;
}

/** A numeric literal, and the identifier characters SQLite then reads into the same (illegal) token. */
function sqlNumberEnd(text, start) {
    const length = text.length;
    const at = (index) => (index < length ? text.charCodeAt(index) : -1);
    const digitsFrom = (index, isDigit) => {
        while (isDigit(at(index)) || (at(index) === 95 && isDigit(at(index + 1)))) index++;
        return index;
    };
    let end;
    if (text[start] === '0' && (text[start + 1] === 'x' || text[start + 1] === 'X') && isSqlHexDigit(at(start + 2))) {
        end = digitsFrom(start + 2, isSqlHexDigit);
    } else {
        end = digitsFrom(start, isSqlDigit);
        if (text[end] === '.') end = digitsFrom(end + 1, isSqlDigit);
        if ((text[end] === 'e' || text[end] === 'E') &&
            (isSqlDigit(at(end + 1)) || ((text[end + 1] === '+' || text[end + 1] === '-') && isSqlDigit(at(end + 2))))) {
            end = digitsFrom(end + 2, isSqlDigit);
        }
    }
    while (end < length && isSqlIdChar(text.charCodeAt(end))) end++;
    return end;
}

export function createConsole({ container, runSql, loadHistory, saveHistory, getSchema, onClose, stop }) {
    const schemaCompartment = new Compartment();
    const sqlExtension = () => consoleLanguage(getSchema());

    container.replaceChildren();

    const controls = document.createElement('div');
    controls.className = 'sql-console-controls';

    const runButton = document.createElement('button');
    runButton.type = 'button';
    runButton.className = 'sql-console-run';
    runButton.title = `Run (${modLabel('↩')})`;
    runButton.textContent = 'Run';

    // EXPLAIN lives here rather than in the caller: it reads the module's own
    // editor and parameter fields, and it must NOT go through runCurrent() — a
    // query plan is a diagnostic detour, not a query the user asked to
    // remember, so it records no history.
    const explainButton = document.createElement('button');
    explainButton.type = 'button';
    explainButton.className = 'sql-console-explain';
    explainButton.title = 'Show the query plan (EXPLAIN QUERY PLAN) for the statement, with the parameters bound; nothing is executed and nothing is recorded in history';
    explainButton.textContent = 'EXPLAIN';

    // Shown while a run is in flight (console-run.js). A read stops at once; a
    // write that would discard unsaved changes asks first (stopConfirmation).
    const stopButton = document.createElement('button');
    stopButton.type = 'button';
    stopButton.className = 'sql-console-stop';
    stopButton.textContent = 'Stop';
    stopButton.hidden = true;

    const prevButton = document.createElement('button');
    prevButton.type = 'button';
    prevButton.className = 'sql-console-history-prev';
    prevButton.title = 'Older query';
    prevButton.textContent = '‹'; // ‹

    const historySelect = document.createElement('select');
    historySelect.className = 'sql-console-history-select';

    const nextButton = document.createElement('button');
    nextButton.type = 'button';
    nextButton.className = 'sql-console-history-next';
    nextButton.title = 'Newer query';
    nextButton.textContent = '›'; // ›

    const hint = document.createElement('span');
    hint.className = 'sql-console-hint';
    hint.textContent = `${modLabel('↩')} to run · first ${DEFAULT_ROW_CAP.toLocaleString()} rows per result set`;

    controls.append(runButton, explainButton, stopButton, prevButton, historySelect, nextButton, hint);

    // Positional parameters, bound to the statement instead of pasted into it.
    // A plain field rather than a second editor: the value is a small JSON
    // array. It is deliberately NOT part of history — history keeps the SQL
    // the user is working on; parameter values are data (and may be secrets).
    const paramsRow = document.createElement('div');
    paramsRow.className = 'sql-console-params-row';

    const paramsLabel = document.createElement('label');
    paramsLabel.className = 'sql-console-params-label';
    paramsLabel.textContent = 'Parameters';

    const paramsInput = document.createElement('input');
    paramsInput.type = 'text';
    paramsInput.className = 'sql-console-params';
    paramsInput.spellcheck = false;
    paramsInput.autocomplete = 'off';
    paramsInput.placeholder = 'JSON array bound to ? placeholders, e.g. [42, "alice", null] — leave empty for none';
    paramsInput.title = 'Positional parameters for the statement: a JSON array of null, string and number values (at most 100). Exact integers beyond 2^53 go as quoted strings with CAST(? AS INTEGER). Never saved with history.';
    paramsLabel.append(paramsInput);
    paramsRow.append(paramsLabel);

    const editorRoot = document.createElement('div');
    editorRoot.className = 'sql-console-editor';

    const notice = document.createElement('div');
    notice.className = 'sql-console-notice';
    notice.hidden = true;

    // The run's own line while it runs (console-run.js): past the query
    // timeout, and what a stop request answered.
    const liveNotice = document.createElement('div');
    liveNotice.className = 'sql-console-live';
    liveNotice.setAttribute('role', 'status');
    liveNotice.hidden = true;

    container.append(controls, paramsRow, editorRoot, liveNotice, notice);

    // -1 = editing a fresh draft (not browsing history); 0..N-1 indexes into
    // loadHistory()'s newest-first list.
    let historyIndex = -1;
    let open = false;
    let view;

    function setNotice(text) {
        notice.textContent = text;
        notice.hidden = !text;
    }

    let runState = initialConsoleRunState;
    let queryTimeoutMs = 0;
    /** What the last stop request said, shown under the live notice while the run lasts. */
    let stopNote = '';
    /** The open Stop question (stop.confirm's promise), dismissed when its run ends. */
    let stopQuestion = null;
    /**
     * A run is starting: execute() has taken the console and waits on
     * stop.availability() before it marks the run started. Held until then,
     * and released on every path, errors included.
     */
    let starting = false;

    function dispatch(event) {
        runState = consoleRunReducer(runState, event);
        const view = consoleRunView(runState, { queryTimeoutMs });
        runButton.disabled = !view.runEnabled;
        explainButton.disabled = !view.runEnabled;
        stopButton.hidden = !view.stopVisible;
        stopButton.disabled = !view.stopEnabled;
        stopButton.textContent = view.stopLabel;
        stopButton.title = view.stopTitle;
        const live = [view.notice, view.stopVisible ? stopNote : ''].filter(Boolean).join('\n');
        liveNotice.textContent = live;
        liveNotice.hidden = !live;
    }

    /**
     * Stop: asks the engine to stop unless the running statement is a write
     * that would discard unsaved work, which it answers 'confirm' for; then
     * the question, and only the user's "Stop and discard" stops that write.
     * Everything is keyed to the run it was asked for: a run that ends
     * meanwhile closes the question and nothing acts on the next run.
     */
    async function requestStop() {
        if (!stop || runState.phase !== 'running') return;
        const runId = runState.runId;
        const ask = async (force) => {
            try {
                return await stop.request(force);
            } catch (err) {
                stopNote = `Stop failed: ${err instanceof Error ? err.message : String(err)}`;
                return { outcome: 'error' };
            }
        };
        stopNote = '';
        dispatch({ type: 'stop' });
        const answer = await ask(false);
        dispatch({ type: 'answer', runId, outcome: answer.outcome });
        if (answer.outcome !== 'confirm' || runState.runId !== runId || runState.phase !== 'confirming') return;
        let confirmed = false;
        try {
            stopQuestion = stop.confirm(stopConfirmation(answer));
            confirmed = await stopQuestion;
        } catch (err) {
            stopNote = `Stop could not ask: ${err instanceof Error ? err.message : String(err)}`;
        } finally {
            stopQuestion = null;
        }
        if (runState.runId !== runId || runState.phase !== 'confirming') return;
        if (!confirmed) {
            dispatch({ type: 'keep', runId });
            return;
        }
        dispatch({ type: 'discard', runId });
        const forced = await ask(true);
        dispatch({ type: 'answer', runId, outcome: forced.outcome });
    }

    function populateHistorySelect() {
        const list = loadHistory();
        historySelect.replaceChildren();

        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = list.length ? 'History…' : 'No history yet';
        historySelect.append(placeholder);

        list.forEach((entry, index) => {
            const option = document.createElement('option');
            option.value = String(index);
            option.textContent = entry.length > 80 ? `${entry.slice(0, 80)}…` : entry;
            historySelect.append(option);
        });
        historySelect.value = '';
    }

    function loadIntoEditor(text) {
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
        view.focus();
    }

    // Keeps the dropdown's displayed selection tracking historyIndex when
    // prev/next move it without going through the select's own change event.
    // Re-populating isn't needed for this: the option list itself doesn't
    // change between runs, only which option should read as selected does.
    function syncHistorySelect() {
        historySelect.value = historyIndex === -1 ? '' : String(historyIndex);
    }

    function goOlder() {
        const list = loadHistory();
        if (historyIndex + 1 >= list.length) return; // already at the oldest entry (or no history)
        historyIndex += 1;
        loadIntoEditor(list[historyIndex]);
        syncHistorySelect();
    }

    function goNewer() {
        if (historyIndex < 0) return; // already on the fresh draft
        historyIndex -= 1;
        const list = loadHistory();
        loadIntoEditor(historyIndex === -1 ? '' : list[historyIndex]);
        syncHistorySelect();
    }

    runButton.addEventListener('click', () => { void runCurrent(); });
    stopButton.addEventListener('click', () => { void requestStop(); });
    explainButton.addEventListener('click', () => { void runExplain(); });
    prevButton.addEventListener('click', goOlder);
    nextButton.addEventListener('click', goNewer);
    historySelect.addEventListener('change', () => {
        if (historySelect.value === '') return;
        const index = Number(historySelect.value);
        const list = loadHistory();
        if (!(index in list)) return;
        historyIndex = index;
        loadIntoEditor(list[index]);
    });

    async function execute(sqlText, options) {
        setNotice('');
        // One run at a time: Run and EXPLAIN are disabled while one is in
        // flight, and Mod-Enter is refused the same way. The run is taken
        // before availability is awaited: a second Run (a double-click, a
        // repeated Mod-Enter) arriving while it is pending would find the
        // console still idle and run the script again. Today's host answers
        // availability at once, which is all that kept that check true.
        if (runState.phase !== 'idle' || starting) return false;
        starting = true;
        try {
            let availability = { stoppable: false, reason: '' };
            try {
                if (stop) availability = await stop.availability();
            } catch (err) {
                availability = { stoppable: false, reason: err instanceof Error ? err.message : String(err) };
            }
            queryTimeoutMs = Number(availability.queryTimeoutMs) > 0 ? Number(availability.queryTimeoutMs) : 0;
            stopNote = '';
            dispatch({ type: 'start', stoppable: stop !== undefined && availability.stoppable === true, reason: availability.reason ?? '' });
        } finally {
            starting = false;
        }
        const runId = runState.runId;
        const overdue = queryTimeoutMs > 0
            ? setTimeout(() => dispatch({ type: 'overdue', runId }), queryTimeoutMs + OVERDUE_GRACE_MS)
            : null;
        try {
            await runSql(sqlText, options);
        } catch (err) {
            // The injected runSql is expected to render its own errors
            // (desktop-viewer.js renders via console-results.js); this is
            // defense-in-depth so a throwing/rejecting callback still
            // surfaces somewhere instead of failing silently.
            setNotice(err instanceof Error ? err.message : String(err));
        } finally {
            if (overdue !== null) clearTimeout(overdue);
            // The question asked about this run, which has answered.
            if (stopQuestion !== null) stop?.dismiss(stopQuestion);
            stopNote = '';
            dispatch({ type: 'end', runId });
        }
        return true;
    }

    /**
     * The run options the parameter field contributes, or null after showing
     * why the field cannot be used — in which case nothing must be sent, since
     * running the statement without the values the user typed would silently
     * bind NULLs in their place.
     */
    function readRunOptions() {
        let params;
        try {
            params = parseConsoleParameters(paramsInput.value);
        } catch (err) {
            setNotice(`Parameters: ${err instanceof Error ? err.message : String(err)}`);
            return null;
        }
        // An absent key, not an empty array: the wire is JSON on the native
        // engine and the worker treats both the same, but "no parameters"
        // should read as no parameters in every trace.
        return params.length > 0 ? { params } : {};
    }

    async function runCurrent() {
        const text = view.state.doc.toString();
        if (!text.trim()) return;
        const options = readRunOptions();
        if (options === null) return;
        if (!(await execute(text, options))) return;
        // History records the attempt regardless of outcome — a failed
        // query is exactly the kind of thing a user wants to recall and fix.
        saveHistory(pushHistory(loadHistory(), text));
        historyIndex = -1;
        populateHistorySelect();
        // pushHistory silently drops an over-long entry; say so, but never at
        // the cost of an error the run itself produced (execute() owns the
        // notice, and only cleared it if nothing went wrong).
        const skipped = historySkipNotice(text);
        if (skipped && !notice.textContent) setNotice(skipped);
    }

    /**
     * Asks the worker for the query plan of the editor's statement, with the
     * parameter field's values bound so the planner sees what a real run
     * would. The worker owns the EXPLAIN wrapping and refuses anything but
     * one statement; the only text handling here is dropping a leading
     * EXPLAIN the user already typed. No history write: the recorded entry
     * should be the query the user is working on, not the plan lookup, and
     * the next Run records it anyway.
     */
    async function runExplain() {
        const text = view.state.doc.toString();
        if (!text.trim()) return;
        const options = readRunOptions();
        if (options === null) return;
        await execute(stripExplainPrefix(text), { ...options, explain: true });
    }

    const runKeymap = keymap.of([
        { key: 'Mod-Enter', run: () => { void runCurrent(); return true; } },
        // The app's console shortcut overlaps CodeMirror's deleteLine. Handle
        // it here while the editor has focus so toggling preserves the draft.
        { key: 'Mod-Shift-k', run: () => { onClose(); return true; } },
        ...historyKeymap,
        ...defaultKeymap
    ]);

    view = new EditorView({
        state: EditorState.create({
            doc: '',
            extensions: [
                lineNumbers(),
                cmHistory(),
                runKeymap,
                schemaCompartment.of(sqlExtension()),
                autocompletion(),
                consoleTheme
            ]
        }),
        parent: editorRoot
    });

    populateHistorySelect();

    function show() {
        container.hidden = false;
        open = true;
        view.focus();
    }

    function hide() {
        container.hidden = true;
        open = false;
    }

    function toggle() {
        if (open) hide(); else show();
        return open;
    }

    function isOpen() {
        return open;
    }

    /** Reconfigures the SQL language's autocompletion schema from a fresh getSchema() call. */
    function refreshSchema() {
        view.dispatch({ effects: schemaCompartment.reconfigure(sqlExtension()) });
    }

    // Force container.hidden/open into agreement as the last construction
    // step, regardless of whatever hidden/visible markup the caller handed
    // in — isOpen() must never disagree with container.hidden's real value.
    hide();

    return { show, hide, toggle, isOpen, refreshSchema };
}
