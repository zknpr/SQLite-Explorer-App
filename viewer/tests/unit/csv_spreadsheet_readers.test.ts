/**
 * The CSV export quotes a value that holds ';' or a tab, as it quotes one
 * holding a comma, a quote or a line break. Every other value is written as
 * 0.4.1 wrote it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeCsvExportText } from '../../src/core/export-encoding';
import { formulaFieldsFor, readFields, SEPARATED_FORMULAS } from './helpers/spreadsheet-readers';

/** 0.4.1's encoder (4d9d880 export-encoding.ts): quoted on , " LF CR, an apostrophe before a first formula character. */
function encodedAt041(text: string): string {
    let index = 0;
    let first = '';
    while (index < text.length) {
        first = String.fromCodePoint(text.codePointAt(index)!);
        if (!/^(?:\p{White_Space}|\p{Cc}|\p{Cf})$/u.test(first)) break;
        index += first.length;
    }
    const formula = index < text.length && ['=', '+', '-', '@', '＝', '＋', '－', '＠'].includes(first);
    const protectedText = formula ? `'${text}` : text;
    return formula || /[,"\n\r]/.test(text) ? `"${protectedText.replace(/"/g, '""')}"` : protectedText;
}

const VALUES = [
    '', ' ', 'plain', 'a,b', 'say "hi"', 'line\nbreak', 'cr\rhere', '=1+1', ' -5', '@x', '＝x', '\u200B=zwsp',
    'ü', 'emoji 😀', "it's", 'a|b', 'x:y', '<tag>', '\u00A0', 'a\u0085b', '\x7F', '\x01ctl', '\x1F=us',
    'a;b', ';', ' ; ', 'a\tb', '\t', '\t=tabbed', 'x;=1', '"a;b"', 'a;b,c', 'é;', '=a;b', '-;'
];

test('a value holding ";" or a tab is quoted; every other value is written as 0.4.1 wrote it', () => {
    let seed = 0x2468ace;
    const random = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32;
    const alphabet = ['a', ' ', ';', '\t', ',', '"', '=', '-', '\n', 'ü', '\u200B', '1', '.'];
    const values = [...VALUES];
    for (let i = 0; i < 5000; i++) {
        let text = '';
        for (let n = Math.floor(random() * 6); n > 0; n--) text += alphabet[Math.floor(random() * alphabet.length)];
        values.push(text);
    }
    for (const value of values) {
        const before = encodedAt041(value);
        const after = encodeCsvExportText(value);
        if (/[;\t]/.test(value) && !before.startsWith('"')) {
            assert.strictEqual(after, `"${value.replace(/"/g, '""')}"`, JSON.stringify(value));
        } else {
            assert.strictEqual(after, before, JSON.stringify(value));
        }
    }
});

test('a ";" or tab reader reads such a value as one field when it starts the record', () => {
    for (const value of SEPARATED_FORMULAS) {
        for (const record of [encodeCsvExportText(value), `${encodeCsvExportText(value)},z`]) {
            assert.deepStrictEqual(formulaFieldsFor(record), [], JSON.stringify(record));
            for (const separator of [';', '\t']) {
                assert.strictEqual(readFields(record, separator)[0].startsWith(value.split(/[\n]/)[0]), true, JSON.stringify(record));
            }
        }
    }
});

test('the readers this test models find the formula field in such a value left unquoted', () => {
    // The control arm: an encoder that leaves these values unquoted.
    const unquotedAt041 = SEPARATED_FORMULAS.filter((value) => !encodedAt041(value).startsWith('"'));
    assert.ok(unquotedAt041.length >= 5);
    for (const value of unquotedAt041) {
        assert.notDeepStrictEqual(formulaFieldsFor(encodedAt041(value)), [], JSON.stringify(value));
    }
});
