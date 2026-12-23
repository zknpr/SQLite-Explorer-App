/**
 * JSON white space (DOM-free, unit-testable).
 *
 * Formatting through JSON.parse and JSON.stringify changes data: digits past
 * 2^53, 1.10, 1e400, repeated keys, the order of keys such as "10", escapes.
 * Here JSON.parse only decides whether the text is JSON, and every token is
 * copied as it was written.
 */

/** Indentation grows with depth times items, so a small text can ask for gigabytes. */
const MAX_LAYOUT_LENGTH = 128 * 1024 * 1024;

const [QUOTE, BACKSLASH, COMMA, COLON] = [0x22, 0x5c, 0x2c, 0x3a];

const isSpace = (code) => code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09;
const opens = (code) => code === 0x7b || code === 0x5b;
const closes = (code) => code === 0x7d || code === 0x5d;

/** End of the string token that opens at `start` (valid JSON only). */
function stringEnd(text, start) {
    for (let quote = text.indexOf('"', start + 1); ; quote = text.indexOf('"', quote + 1)) {
        let before = quote;
        while (text.charCodeAt(before - 1) === BACKSLASH) before--;
        if ((quote - before) % 2 === 0) return quote + 1;
    }
}

/**
 * The same JSON with `indent` spaces a level, or with no white space for 0.
 * Throws a SyntaxError for text that is not JSON.
 */
export function layoutJson(text, indent) {
    JSON.parse(text);
    const maxLength = Math.max(MAX_LAYOUT_LENGTH, text.length * 2);
    const pieces = [];
    const newLines = [];
    let length = 0;
    let depth = 0;
    let copied = 0;
    /** Copy the text up to `end` as it is written. */
    const copyTo = (end) => {
        if (end > copied) pieces.push(text.slice(copied, end));
        copied = end;
    };
    const newLine = () => {
        if (!indent) return;
        length += 1 + indent * depth;
        if (length > maxLength) throw new RangeError('The JSON is too deeply nested to format');
        pieces.push(newLines[depth] ??= '\n' + ' '.repeat(indent * depth));
    };
    const skipSpace = (from) => {
        let next = from;
        while (isSpace(text.charCodeAt(next))) next++;
        if (next > from) {
            copyTo(from);
            copied = next;
        }
        return next;
    };
    for (let i = skipSpace(0); i < text.length; i = skipSpace(i)) {
        const code = text.charCodeAt(i);
        if (code === QUOTE) {
            i = stringEnd(text, i);
        } else if (opens(code)) {
            i = skipSpace(i + 1);
            if (closes(text.charCodeAt(i))) {
                i++;
            } else {
                copyTo(i);
                depth++;
                newLine();
            }
        } else if (closes(code)) {
            copyTo(i);
            depth--;
            newLine();
            i++;
        } else if (code === COMMA) {
            copyTo(++i);
            newLine();
        } else if (code === COLON && indent) {
            copyTo(++i);
            pieces.push(' ');
        } else {
            i++;
        }
    }
    copyTo(text.length);
    return pieces.join('');
}
