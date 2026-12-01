// Tagged codec for recorded worker messages and sql.js call traces: JSON plus a
// side binary file for byte arrays, so engines without structuredClone (the
// jsc shell) can rebuild the exact values.
export function makeEncoder() {
  const chunks = [];
  let size = 0;
  const fns = [];
  const bytes = (u8) => { const off = size; chunks.push(Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength)); size += u8.byteLength; return [off, u8.byteLength]; };
  const enc = (v) => {
    if (v === undefined) return { $u: 1 };
    if (v === null || typeof v === 'boolean' || typeof v === 'string') return v;
    if (typeof v === 'number') return Number.isFinite(v) && !Object.is(v, -0) ? v : { $n: Object.is(v, -0) ? '-0' : String(v) };
    if (typeof v === 'bigint') return { $b: v.toString() };
    if (typeof v === 'function') { fns.push(v.toString().slice(0, 400)); return { $fn: fns.length - 1 }; }
    if (v instanceof Uint8Array) return { $u8: bytes(v) };
    if (v instanceof ArrayBuffer) return { $ab: bytes(new Uint8Array(v)) };
    if (ArrayBuffer.isView(v)) throw new Error('unhandled view ' + v.constructor.name);
    if (Array.isArray(v)) { const a = new Array(v.length); for (let i = 0; i < v.length; i++) a[i] = enc(v[i]); return a; }
    if (v instanceof Map) return { $map: [...v].map(([k, x]) => [enc(k), enc(x)]) };
    if (v instanceof Set) return { $set: [...v].map(enc) };
    if (v instanceof Date) return { $date: v.getTime() };
    if (v instanceof Error) return { $err: String(v.message) };
    const proto = Object.getPrototypeOf(v);
    // A plain object from another realm (worker.js runs in a vm context) has
    // that realm's Object.prototype.
    const plain = proto === null || proto === Object.prototype || (Object.getPrototypeOf(proto) === null && proto.constructor?.name === 'Object');
    if (!plain) return { $obj: proto?.constructor?.name ?? '?' };
    const o = {};
    for (const k of Object.keys(v)) o[k] = enc(v[k]);
    return { $o: o };
  };
  return { enc, fns, bin: () => Buffer.concat(chunks, size) };
}
