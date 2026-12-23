/**
 * The history codec's BLOBs (src/core/history-codec.ts): the hex an edit
 * carries is the same text whether the runtime writes it or the codec does.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeCellEdits } from '../../src/core/history-codec';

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
