// Web APIs the jsc shell lacks, in plain JavaScript. Loaded before sql-wasm.js and
// worker.js in jsc always, and in node only with --shim (so both engines can run
// byte-identical JavaScript). Every shim counts its calls (SHIM_COUNTS).
var SHIM_COUNTS = { encode: 0, encodeBytes: 0, decode: 0, decodeBytes: 0, uuid: 0 };
(function () {
  var force = globalThis.__FORCE_SHIMS === true;
  function ShimTextEncoder() {}
  ShimTextEncoder.prototype.encoding = 'utf-8';
  ShimTextEncoder.prototype.encode = function (s) {
    s = s === undefined ? '' : String(s);
    SHIM_COUNTS.encode++;
    var out = new Uint8Array(s.length * 3);
    var p = 0;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c < 0x80) { out[p++] = c; continue; }
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
        var d = s.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) { c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00); i++; }
        else c = 0xfffd;
      } else if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
      if (c < 0x800) { out[p++] = 0xc0 | (c >> 6); out[p++] = 0x80 | (c & 63); }
      else if (c < 0x10000) { out[p++] = 0xe0 | (c >> 12); out[p++] = 0x80 | ((c >> 6) & 63); out[p++] = 0x80 | (c & 63); }
      else { out[p++] = 0xf0 | (c >> 18); out[p++] = 0x80 | ((c >> 12) & 63); out[p++] = 0x80 | ((c >> 6) & 63); out[p++] = 0x80 | (c & 63); }
    }
    SHIM_COUNTS.encodeBytes += p;
    return out.slice(0, p);
  };
  ShimTextEncoder.prototype.encodeInto = function (s, dest) {
    var b = this.encode(s); var n = Math.min(b.length, dest.length); dest.set(b.subarray(0, n)); return { read: s.length, written: n };
  };
  function ShimTextDecoder(label, options) {
    this.encoding = (label || 'utf-8').toLowerCase();
    if (this.encoding === 'utf8') this.encoding = 'utf-8';
    if (this.encoding !== 'utf-8') throw new RangeError('shim TextDecoder: only utf-8, got ' + label);
    this.fatal = !!(options && options.fatal);
    this.ignoreBOM = !!(options && options.ignoreBOM);
  }
  ShimTextDecoder.prototype.decode = function (input) {
    SHIM_COUNTS.decode++;
    if (input === undefined) return '';
    var b = input instanceof Uint8Array ? input : ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
    SHIM_COUNTS.decodeBytes += b.length;
    var i = 0, n = b.length, s = '', parts = [];
    if (!this.ignoreBOM && n >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) i = 3;
    var fatal = this.fatal;
    var bad = function () { if (fatal) throw new TypeError('The encoded data was not valid utf-8'); return 0xfffd; };
    var codes = [];
    while (i < n) {
      var c = b[i++], cp;
      if (c < 0x80) cp = c;
      else if (c >= 0xc2 && c < 0xe0) { var c1 = b[i]; if (i < n && (c1 & 0xc0) === 0x80) { cp = ((c & 31) << 6) | (c1 & 63); i++; } else cp = bad(); }
      else if (c >= 0xe0 && c < 0xf0) {
        var lo = c === 0xe0 ? 0xa0 : 0x80, hi = c === 0xed ? 0x9f : 0xbf;
        var d1 = b[i];
        if (i < n && d1 >= lo && d1 <= hi) { i++; var d2 = b[i]; if (i < n && (d2 & 0xc0) === 0x80) { i++; cp = ((c & 15) << 12) | ((d1 & 63) << 6) | (d2 & 63); } else cp = bad(); } else cp = bad();
      } else if (c >= 0xf0 && c < 0xf5) {
        var lo4 = c === 0xf0 ? 0x90 : 0x80, hi4 = c === 0xf4 ? 0x8f : 0xbf;
        var e1 = b[i];
        if (i < n && e1 >= lo4 && e1 <= hi4) { i++; var e2 = b[i]; if (i < n && (e2 & 0xc0) === 0x80) { i++; var e3 = b[i]; if (i < n && (e3 & 0xc0) === 0x80) { i++; cp = ((c & 7) << 18) | ((e1 & 63) << 12) | ((e2 & 63) << 6) | (e3 & 63); } else cp = bad(); } else cp = bad(); } else cp = bad();
      } else cp = bad();
      if (cp >= 0x10000) { cp -= 0x10000; codes.push(0xd800 + (cp >> 10), 0xdc00 + (cp & 1023)); } else codes.push(cp);
      if (codes.length >= 8192) { parts.push(String.fromCharCode.apply(null, codes)); codes.length = 0; }
    }
    if (codes.length) parts.push(String.fromCharCode.apply(null, codes));
    return parts.join('');
  };
  if (force || typeof globalThis.TextEncoder !== 'function') globalThis.TextEncoder = ShimTextEncoder;
  if (force || typeof globalThis.TextDecoder !== 'function') globalThis.TextDecoder = ShimTextDecoder;
  var hex = '0123456789abcdef';
  var shimCrypto = {
    getRandomValues: function (a) { for (var i = 0; i < a.length; i++) a[i] = (Math.random() * 4294967296) >>> 0; return a; },
    randomUUID: function () { SHIM_COUNTS.uuid++; var s = ''; for (var i = 0; i < 36; i++) s += (i === 8 || i === 13 || i === 18 || i === 23) ? '-' : i === 14 ? '4' : hex[(Math.random() * 16) | 0]; return s; }
  };
  if (force || typeof globalThis.crypto !== 'object') globalThis.crypto = shimCrypto;
  if (typeof globalThis.console !== 'object') {
    var p = typeof print === 'function' ? print : function () {};
    globalThis.console = { log: function () {}, info: function () {}, warn: function () {}, debug: function () {}, error: function () { p('[worker console.error] ' + Array.prototype.join.call(arguments, ' ')); } };
  }
})();
