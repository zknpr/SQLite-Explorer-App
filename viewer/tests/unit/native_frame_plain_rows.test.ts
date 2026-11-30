/**
 * encodeFrameValue (core/native/frame-codec.js) returns an array of plain
 * scalars, a grid page's row, as itself instead of a copy. Its JSON must be
 * byte for byte what the copy gave: this holds the encoder to the one it
 * replaced, kept here as the reference, over generated values that mix such
 * rows with every value that takes a marker or an escape.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { encodeFrameValue, toFrameErrorData } from '../../core/native/frame-codec.js';
import { encodeJsonSafeNonFiniteNumber, escapeJsonSafeNumberString } from '../../src/core/json-safe-numbers';

const NEGATIVE_ZERO_WIRE = '~sqlite-explorer-negative-zero';

// The encoder before the change, verbatim apart from names and the base64 helper.
function referenceEncode(value: unknown, ancestors = new WeakSet<object>()): unknown {
  if (typeof value === 'bigint') return { __type: 'BigInt', decimal: value.toString() };
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return NEGATIVE_ZERO_WIRE;
    return Number.isFinite(value) ? value : encodeJsonSafeNonFiniteNumber(value);
  }
  if (typeof value === 'string') return escapeJsonSafeNumberString(value);
  if (value instanceof Uint8Array) return { __type: 'Uint8Array', base64: Buffer.from(value).toString('base64') };
  if (ArrayBuffer.isView(value)) return { __type: 'Uint8Array', base64: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64') };
  if (value instanceof ArrayBuffer) return { __type: 'Uint8Array', base64: Buffer.from(value).toString('base64') };
  if (value instanceof Error) return { __type: 'Error', error: toFrameErrorData(value) };
  if (value === null || typeof value !== 'object') return value;
  if (ancestors.has(value)) throw new TypeError('Native frame value: circular reference');
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => referenceEncode(item, ancestors));
    if (Object.prototype.toString.call(value) !== '[object Object]') return value;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const encoded = referenceEncode((value as Record<string, unknown>)[key], ancestors);
      if (key === '__proto__') Object.defineProperty(result, key, { value: encoded, enumerable: true, writable: true, configurable: true });
      else result[key] = encoded;
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

function rng(seed: number) {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13; state >>>= 0;
    state ^= state >> 17;
    state ^= state << 5; state >>>= 0;
    return state / 0x100000000;
  };
}

const PLAIN = [0, 1, -1, 2.5, 1e300, -7.25, null, '', 'text', 'a~b', '"quoted"\n', 'é', '\u0000'];
const SPECIAL = [-0, NaN, Infinity, -Infinity, '~', '~tilde', 7n, 2n ** 70n, new Uint8Array([1, 2, 255]), new Error('boom'), new Date(0), undefined, true];

function value(random: () => number, depth: number): unknown {
  const pick = random();
  if (depth < 3 && pick < 0.25) return row(random, depth + 1);
  if (depth < 3 && pick < 0.32) {
    const object: Record<string, unknown> = { rows: [row(random, depth + 1), row(random, depth + 1)], n: 1 };
    if (random() < 0.3) Object.defineProperty(object, '__proto__', { value: row(random, depth + 1), enumerable: true, writable: true, configurable: true });
    return object;
  }
  if (pick < 0.9) return PLAIN[Math.floor(random() * PLAIN.length)];
  return SPECIAL[Math.floor(random() * SPECIAL.length)];
}

function row(random: () => number, depth: number): unknown[] {
  const length = Math.floor(random() * 8);
  const items: unknown[] = [];
  // Most rows are plain, as a page's are; some hold one special value or a hole.
  const plain = random() < 0.6;
  for (let i = 0; i < length; i++) items.push(plain ? PLAIN[Math.floor(random() * PLAIN.length)] : value(random, depth));
  if (!plain && length > 0 && random() < 0.2) delete items[Math.floor(random() * length)];
  return items;
}

describe('encodeFrameValue plain rows', () => {
  it('writes the JSON the copying encoder wrote, for generated values', () => {
    for (let seed = 1; seed <= 5000; seed++) {
      const random = rng(seed);
      const input = { channel: 'rpc', content: { kind: 'response', messageId: 'm' + seed, success: true, data: { headers: ['a'], rows: Array.from({ length: 4 }, () => row(random, 0)), extra: value(random, 0) } } };
      assert.equal(JSON.stringify(encodeFrameValue(input)), JSON.stringify(referenceEncode(input)), 'seed ' + seed);
    }
  });

  it('copies no plain row, and still encodes one that holds a special value', () => {
    const plain = [1, null, 'x', 2.5];
    assert.equal(encodeFrameValue(plain), plain);
    for (const special of [-0, NaN, Infinity, '~x', 3n, new Uint8Array([1]), undefined]) {
      const mixed = [1, special];
      const encoded = encodeFrameValue(mixed);
      assert.notEqual(encoded, mixed);
      assert.deepEqual(encoded, referenceEncode(mixed));
    }
    const holey = [1, , 3];
    assert.notEqual(encodeFrameValue(holey), holey);
    assert.equal(JSON.stringify(encodeFrameValue(holey)), '[1,null,3]');
  });

  it('still refuses a cycle through an array', () => {
    const cyclic: unknown[] = [1];
    cyclic.push(cyclic);
    assert.throws(() => encodeFrameValue(cyclic), /circular reference/);
  });
});
