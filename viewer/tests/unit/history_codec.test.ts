/**
 * The history codec's BLOBs (src/core/history-codec.ts): the hex an edit
 * carries is the same text whether the runtime writes it or the codec does.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeCellEdits, HISTORY_VALUE_TAG as TAG, isShownValue } from '../../src/core/history-codec';

test('an edit carries a BLOB as the same hex with the runtime\u2019s encoder as without it', () => {
  const values = [0, 1, 15, 16, 255, 256, 70_001].map(length => Uint8Array.from({ length }, (_, index) => (index * 7 + (index >>> 8)) & 255));
  // A view's own bytes only.
  values.push(new Uint8Array(Uint8Array.from({ length: 64 }, (_, index) => index).buffer, 5, 10));
  const bufferOf = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const encode = () => values.map(value => JSON.stringify(encodeCellEdits('t', [{ rowId: 1, column: 'v', value } as never])));
  const original = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'toHex');
  let calls = 0;
  const define = (value: unknown) => Object.defineProperty(Uint8Array.prototype, 'toHex', { configurable: true, writable: true, value });
  try {
    define(undefined);
    const own = encode();
    own.forEach((text, index) => assert.ok(text.includes(bufferOf(values[index]).toString('hex')), `${values[index].length} bytes`));
    define(function (this: Uint8Array) { calls++; return bufferOf(this).toString('hex'); });
    assert.deepEqual(encode(), own);
  } finally {
    if (original) Object.defineProperty(Uint8Array.prototype, 'toHex', original);
    else delete (Uint8Array.prototype as { toHex?: unknown }).toHex;
  }
  assert.equal(calls, values.length);
});

test('an edit of one cell carries the value its page showed, where that is the stored one', () => {
  const shownOf = (shown: unknown, value: unknown = 'new') => encodeCellEdits('t', [{ rowId: 1, column: 'v', value, shown } as never]).shown;
  assert.deepEqual(shownOf(null), [TAG.NULL]);
  assert.deepEqual(shownOf(''), [TAG.TEXT, '']);
  assert.deepEqual(shownOf('a\u0000\ud83d\ude00'), [TAG.TEXT, 'a\u0000\ud83d\ude00']);
  assert.deepEqual(shownOf(Number.MAX_SAFE_INTEGER), [TAG.INTEGER, Number.MAX_SAFE_INTEGER]);
  assert.equal(shownOf(0.1)?.[0], TAG.REAL);
  // Rounded, not decoded, bytes, a file put in the cell, or not known.
  for (const shown of [2 ** 53, -(2 ** 60), 1e20, 'a\ufffd', 'a\ud83d', new Uint8Array([1]), undefined]) assert.equal(shownOf(shown), undefined);
  assert.equal(shownOf('a', new Uint8Array([1])), undefined);
  const edit = (rowId: number) => ({ rowId, column: 'v', value: 'new', shown: 'old' });
  assert.equal(encodeCellEdits('t', [edit(1), edit(2)]).shown, undefined);
});

test('a stored value is the shown one also where affinity changed its class', () => {
  for (const [stored, shown] of [[null, null], ['', ''], ['a', 'a'], [1, 1], [0, -0], ['12', 12], [7, '007'], [1000, '1e3']] as const) {
    assert.equal(isShownValue(stored, shown), true, `${stored} and ${shown}`);
  }
  for (const [stored, shown] of [[null, ''], ['', null], [0, ''], ['', 0], [0, null], ['a', 'A'], ['1', '1.0'], [1, 2], ['12', 13], [7, 'a'], [new Uint8Array([49]), '1']] as const) {
    assert.equal(isShownValue(stored, shown), false, `${stored} and ${shown}`);
  }
});
