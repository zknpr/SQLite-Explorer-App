import { describe, it } from 'node:test';
import assert from 'node:assert';
import { parseStoredTriggerSql, readStoredTriggerValidationHeader } from '../../src/core/view-utils';

/**
 * readStoredTriggerValidationHeader stops at the BEGIN that opens the body; it
 * must answer what the parse of the whole text answers (parseStoredTriggerSql),
 * and refuse what that refuses, in the same words. A header it could not read
 * would mark its trigger as already broken, and a schema change that breaks it
 * would no longer be refused (schema-dependency.ts).
 */
const outcome = (read: () => unknown) => {
    try {
        return JSON.stringify(read());
    } catch (error) {
        return 'refused: ' + (error as Error).message;
    }
};
const whole = (sql: string) => {
    const { event, targetSchema, updateOfColumns } = parseStoredTriggerSql(sql);
    return { event, targetSchema, updateOfColumns: updateOfColumns.map(column => column.value) };
};

const BODIES = [
    'BEGIN SELECT 1; END',
    "begin INSERT INTO log VALUES ('BEGIN', \"begin\"); UPDATE t SET a = 1 WHERE begin = 2; END",
    'BEGIN/* BEGIN */SELECT CASE WHEN new.a THEN 1 END; -- BEGIN\n END',
    "WHEN new.begin > 0 BEGIN SELECT 1; END",
    "FOR EACH ROW WHEN new.a IS NOT 'BEGIN' BEGIN SELECT 1; END",
    "WHEN new.[BEGIN] = `BEGIN` BEGIN SELECT 'it''s'; END",
    'BEGIN SELECT 1',
    'BEGIN',
    'SELECT 1; END',
    ''
];
const NAMES = ['tr', 'begin', '"BEGIN"', '[begin]', '`a b`', "'quoted'", 'main.tr', 'temp . begin', 'été', 'a$b'];
const EVENTS = ['AFTER INSERT', 'BEFORE DELETE', 'INSTEAD OF UPDATE', 'UPDATE', 'UPDATE OF a', 'UPDATE OF begin, "x y", [z]', 'UPDATE OF', 'AFTER TRUNCATE', ''];
const TARGETS = ['t', 'begin', 'Begin', 'main.begin', 'begin.begin', 'begin.t', '"begin"', '[on]', "main.'t'", 'main /* BEGIN */ . t', '-- BEGIN\n t', 'main.', ''];
const PREFIXES = ['CREATE TRIGGER', 'create temp trigger', 'CREATE TEMPORARY TRIGGER IF NOT EXISTS', '/* BEGIN */ CREATE TRIGGER', 'CREATE VIEW', 'CREATE TRIGGER IF EXISTS'];

describe('the header of a stored trigger', () => {
    it('is read up to its BEGIN as the whole text gives it, or refused in the same words', () => {
        const answers = new Set<string>();
        for (const prefix of PREFIXES) for (const name of NAMES) for (const event of EVENTS) for (const target of TARGETS) for (const body of BODIES) {
            const sql = prefix + ' ' + name + ' ' + event + ' ON ' + target + ' ' + body;
            const expected = outcome(() => whole(sql));
            assert.strictEqual(outcome(() => readStoredTriggerValidationHeader(sql)), expected, sql);
            answers.add(expected.startsWith('refused') ? expected : 'read');
        }
        // The controls: some of these texts are read and others refused, for more than one reason.
        assert.ok(answers.has('read') && answers.size > 4, [...answers].join('; '));
    });

    it('is read on a table named begin, with no quotes and with a schema', () => {
        for (const target of ['begin', 'main.begin', 'BEGIN']) {
            assert.deepStrictEqual(
                readStoredTriggerValidationHeader('CREATE TRIGGER a AFTER UPDATE OF v ON ' + target + ' BEGIN SELECT 1; END'),
                { event: 'update', targetSchema: target.includes('.') ? 'main' : undefined, updateOfColumns: ['v'] }
            );
        }
    });

    it('splits words and space at the same characters as before, for every UTF-16 unit', () => {
        for (let unit = 0; unit <= 0xffff; unit++) {
            const char = String.fromCharCode(unit);
            // These open quoted text, which runs on.
            if ('\'"`['.includes(char)) continue;
            const { tokens } = parseStoredTriggerSql('CREATE TRIGGER a INSERT ON t BEGIN p' + char + 'q');
            const word = /[A-Za-z0-9_$\u0080-\uFFFF]/.test(char);
            const space = /\s/.test(char);
            // A space past ASCII is part of a word it stands inside, and skipped where a token would start.
            assert.deepStrictEqual(tokens.slice(7).map(token => token.value), word ? ['p' + char + 'q'] : space ? ['p', 'q'] : ['p', char, 'q'], 'U+' + unit.toString(16));
            const leading = parseStoredTriggerSql('CREATE TRIGGER a INSERT ON t BEGIN ' + char + 'q').tokens.slice(7).map(token => token.value);
            assert.deepStrictEqual(leading, space ? ['q'] : word ? [char + 'q'] : [char, 'q'], 'leading U+' + unit.toString(16));
        }
    });
});
