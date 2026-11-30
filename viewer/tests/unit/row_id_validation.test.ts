import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateRowId } from '../../src/core/sql-utils';

test('validateRowId reads a short decimal string as the number the exact path reads', () => {
    // The fast path for strings of at most 15 digits must agree with the
    // BigInt path on every spelling it takes, signs and leading zeros included.
    const exact = (text: string) => {
        const value = BigInt(text);
        const number = Number(value);
        return Number.isSafeInteger(number) ? number : value.toString();
    };
    for (const text of ['0', '-0', '+0', '7', '+7', '-7', '007', '-007', '123456789012345', '-999999999999999']) {
        const read = validateRowId(text);
        assert.strictEqual(read, exact(text), text);
        assert.ok(!Object.is(read, -0), text);
    }
    // Past 15 digits, and anything else, still takes the exact path.
    assert.strictEqual(validateRowId('9007199254740993'), '9007199254740993');
    assert.strictEqual(validateRowId(' 42 '), 42);
    assert.throws(() => validateRowId('1e3'), /Invalid rowid/);
    assert.throws(() => validateRowId('9223372036854775808'), /Invalid rowid/);
});
