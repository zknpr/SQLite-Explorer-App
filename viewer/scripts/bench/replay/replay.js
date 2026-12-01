// Engine-neutral replay, run by the jsc shell and by node (node-run.mjs) alike.
//   mode calib                         the bench's calibration loop (scenarios.mjs), once cold, then 9 more
//   mode trace  <prefix>               every outermost sql.js call worker.js made, replayed in order
//   mode worker <prefix> [timed]       the shipped worker.js, fed the recorded host messages
// Prints one line: RESULT {json}.
(function () {
  var isJsc = typeof preciseTime === 'function' && typeof process === 'undefined';
  var ENV = globalThis.ENV || {
    engine: 'jsc',
    now: function () { return preciseTime() * 1000; },
    print: print,
    load: load,
    readText: function (p) { return readFile(p); },
    readBinary: function (p) { return readFile(p, 'binary'); },
    args: typeof scriptArgs !== 'undefined' ? scriptArgs : arguments
  };
  globalThis.ENV = ENV;
})();
var HARNESS = ENV.harnessDir;
var WT = ENV.worktree;
var now = ENV.now;
var args = Array.prototype.slice.call(ENV.args);
var mode = args[0];
var out = { engine: ENV.engine, mode: mode, args: args };
function done(extra) {
  for (var k in extra) out[k] = extra[k];
  if (typeof SHIM_COUNTS !== 'undefined') out.shimCounts = SHIM_COUNTS;
  ENV.print('RESULT ' + JSON.stringify(out));
}
function fail(e) { ENV.print('RESULT ' + JSON.stringify({ engine: ENV.engine, mode: mode, error: String(e) + '\n' + String(e && e.stack) })); }

// ---- the bench's calibration loop, verbatim from scenarios.mjs -------------
function calibrationLoop() {
  var t0 = now();
  var x = 0;
  for (var i = 0; i < 50000000; i++) x = (x + i * 7) | 0;
  return { ms: now() - t0, x: x };
}

// ---- tagged decoding (codec.mjs) ------------------------------------------------
function makeDecoder(bin, fns) {
  var dec = function (v) {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) { var a = new Array(v.length); for (var i = 0; i < v.length; i++) a[i] = dec(v[i]); return a; }
    if (v.$o) { var o = {}; for (var k in v.$o) o[k] = dec(v.$o[k]); return o; }
    if (v.$u) return undefined;
    if (v.$n !== undefined) return v.$n === '-0' ? -0 : Number(v.$n);
    if (v.$b !== undefined) return BigInt(v.$b);
    if (v.$u8) return bin.slice(v.$u8[0], v.$u8[0] + v.$u8[1]);
    if (v.$ab) return bin.slice(v.$ab[0], v.$ab[0] + v.$ab[1]).buffer;
    if (v.$map) return new Map(v.$map.map(function (e) { return [dec(e[0]), dec(e[1])]; }));
    if (v.$set) return new Set(v.$set.map(dec));
    if (v.$date !== undefined) return new Date(v.$date);
    if (v.$fn !== undefined) return function () { Date.now(); return false; };
    throw new Error('undecodable ' + JSON.stringify(v).slice(0, 100));
  };
  return dec;
}

function loadSqlJs(wasmBinary) {
  var real = ENV.sqlJsInit;
  if (!real) { ENV.load(WT + '/viewer-dist/web/sql-wasm.js'); real = globalThis.initSqlJs; }
  return function (config) { var c = {}; for (var k in config || {}) c[k] = config[k]; c.wasmBinary = wasmBinary; return real(c); };
}

var depth = 0;
var sqlMs = 0, sqlCalls = 0;
function timed(original) {
  return function () {
    if (depth++ !== 0) { try { return original.apply(this, arguments); } finally { depth--; } }
    var t0 = now();
    try { return original.apply(this, arguments); } finally { depth--; sqlMs += now() - t0; sqlCalls++; }
  };
}
function timeEveryMethod(proto) {
  Object.getOwnPropertyNames(proto).forEach(function (name) {
    var d = Object.getOwnPropertyDescriptor(proto, name);
    if (name === 'constructor' || typeof d.value !== 'function') return;
    proto[name] = timed(d.value);
  });
}
function wrapperOverhead() {
  var target = { f: function (a, b) { return a + b; } };
  var wrapped = timed(target.f);
  var n = 200000, x = 0, t0 = now();
  for (var i = 0; i < n; i++) x += target.f(i, 2);
  var direct = now() - t0;
  sqlMs = 0; sqlCalls = 0;
  t0 = now();
  for (var j = 0; j < n; j++) x += wrapped.call(target, j, 2);
  var total = now() - t0 - direct;
  var inside = sqlMs; sqlMs = 0; sqlCalls = 0;
  return { calls: n, insideNs: inside / n * 1e6, totalNs: total / n * 1e6, check: x > 0 };
}

function silenceConsole() {
  var p = ENV.print;
  globalThis.console = { log: function () {}, info: function () {}, warn: function () {}, debug: function () {}, error: function () { p('[console.error] ' + Array.prototype.join.call(arguments, ' ').slice(0, 300)); } };
}

async function runTrace(prefix) {
  var meta = JSON.parse(ENV.readText(prefix + '.messages.json'));
  var tr = JSON.parse(ENV.readText(prefix + '.trace.json'));
  var bin = ENV.readBinary(prefix + '.trace.bin');
  var dec = makeDecoder(bin, tr.fns);
  var wasm = ENV.readBinary(WT + '/viewer-dist/web/sql-wasm.wasm');
  silenceConsole();
  var init = loadSqlJs(wasm);
  var t0 = now();
  var SQL = await init({});
  var initMs = now() - t0;
  // Group calls by message (worker 1 only: the database the scenario edits).
  var groups = [];
  var cur = null;
  for (var i = 0; i < tr.trace.length; i++) {
    var rec = tr.trace[i];
    var m = meta.messages[rec.msg];
    if (!m || m.worker !== 1) continue;
    if (!cur || cur.msg !== rec.msg) { cur = { msg: rec.msg, phase: m.phase, it: m.it, calls: [] }; groups.push(cur); }
    cur.calls.push({ m: rec.m, r: rec.r, ret: rec.ret || 0, args: dec(rec.a), threw: !!rec.threw });
  }
  var objs = {};
  var samples = [];
  for (var g = 0; g < groups.length; g++) {
    var calls = groups[g].calls;
    var errors = 0;
    var s0 = now();
    for (var c = 0; c < calls.length; c++) {
      var call = calls[c];
      if (call.m === 'new Database') { objs[call.r] = new SQL.Database(call.args[0]); continue; }
      var recv = objs[call.r];
      try {
        var ret = recv[call.m].apply(recv, call.args);
        if (call.ret) objs[call.ret] = ret;
      } catch (e) { if (!call.threw) { errors++; if (errors < 3) ENV.print('replay error ' + call.m + ': ' + e); } }
    }
    var ms = now() - s0;
    samples.push({ phase: groups[g].phase, it: groups[g].it, calls: calls.length, ms: ms, errors: errors });
  }
  // The replay loop's own cost: the same dispatch over the same calls, against
  // receivers whose methods do nothing.
  var noop = function () { return null; };
  var dummy = new Proxy({}, { get: function () { return noop; } });
  var plain = {};
  ['free', 'handleError', 'run', 'exec', 'prepare', 'getSQL', 'bind', 'step', 'reset', 'get', 'getRowsModified', 'getAsObject', 'getColumnNames', 'export', 'close'].forEach(function (k) { plain[k] = noop; });
  var loop = [];
  for (var g2 = 0; g2 < groups.length; g2++) {
    var cs = groups[g2].calls, l0 = now();
    for (var c2 = 0; c2 < cs.length; c2++) { var cl = cs[c2]; if (cl.m === 'new Database') continue; var rv = plain; var rt = rv[cl.m].apply(rv, cl.args); if (cl.ret) objs['x' + cl.ret] = rt; }
    loop.push(now() - l0);
  }
  done({ initMs: initMs, samples: samples, loopMs: loop });
}

async function runWorker(prefix, timedSql) {
  var meta = JSON.parse(ENV.readText(prefix + '.messages.json'));
  var bin = ENV.readBinary(prefix + '.messages.bin');
  var dec = makeDecoder(bin, meta.fns);
  var wasm = ENV.readBinary(WT + '/viewer-dist/web/sql-wasm.wasm');
  silenceConsole();
  var init = loadSqlJs(wasm);
  var overhead = timedSql ? wrapperOverhead() : null;
  globalThis.self = globalThis;
  globalThis.importScripts = function () {};
  var answers = [];
  globalThis.postMessage = function (message) { answers.push(message); };
  globalThis.initSqlJs = timedSql ? async function (config) {
    var SQL = await init(config);
    if (!SQL.__timed) {
      SQL.__timed = true;
      var probe = new SQL.Database();
      var st = probe.prepare('SELECT 1');
      timeEveryMethod(Object.getPrototypeOf(st));
      st.free(); probe.close();
      timeEveryMethod(SQL.Database.prototype);
    }
    return SQL;
  } : init;
  var l0 = now();
  ENV.load(WT + '/viewer-dist/web/worker.js');
  var loadMs = now() - l0;
  var handle = globalThis.onmessage;
  var msgs = meta.messages.filter(function (m) { return m.worker === 1 && !m.terminate; }).map(function (m) { return { phase: m.phase, it: m.it, method: m.method, success: m.success, answerLen: m.answerLen, data: dec(m.data) }; });
  var samples = [];
  for (var i = 0; i < msgs.length; i++) {
    var m = msgs[i];
    answers.length = 0;
    sqlMs = 0; sqlCalls = 0;
    var t0 = now();
    await handle.call(globalThis, { data: m.data });
    var ms = now() - t0;
    var a = answers[0];
    var ok = !!(a && a.content && a.content.success === m.success);
    samples.push({ phase: m.phase, it: m.it, method: m.method, ms: ms, sqlMs: timedSql ? sqlMs : undefined, sqlCalls: timedSql ? sqlCalls : undefined, answers: answers.length, ok: ok, err: a && a.content && !a.content.success ? String(a.content.errorMessage).slice(0, 200) : undefined, cells: a && a.content && Array.isArray(a.content.data) ? a.content.data.length : undefined });
    m.data = null;
  }
  done({ loadMs: loadMs, overhead: overhead, samples: samples });
}

// ---- TextDecoder.decode on short subarrays: what sql.js's UTF8ToString does
// for every text value it reads (hb.decode(H.subarray(a, end)), no length
// threshold) and worker.js's blob-to-text decoding. Native in WebKit and node,
// the shim (shims.js) in the jsc shell or with --shim.
function decodeBench() {
  var heap = new Uint8Array(1 << 20);
  for (var i = 0; i < heap.length; i++) heap[i] = 97 + (i % 26);
  var d = new TextDecoder();
  var fatal = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  var n = 200000;
  var run = function (dec, len) {
    var acc = 0, t0 = now();
    for (var k = 0; k < n; k++) { var off = (k * 37) & 0xffff; acc += dec.decode(heap.subarray(off, off + len)).length; }
    var ms = now() - t0;
    if (acc !== n * len) throw new Error('decode check');
    return ms;
  };
  var out = {};
  [['plain', d], ['fatal', fatal]].forEach(function (p) {
    [6, 16, 48].forEach(function (len) {
      var key = p[0] + '-' + len;
      var first = run(p[1], len), more = [];
      for (var r = 0; r < 5; r++) more.push(run(p[1], len));
      out[key] = { first: first, more: more, calls: n };
    });
  });
  // The subarray alone (no decode), the view creation each call pays.
  var t0 = now(), acc = 0;
  for (var k = 0; k < n; k++) { var off = (k * 37) & 0xffff; acc += heap.subarray(off, off + 16).length; }
  out.subarrayOnly = { ms: now() - t0, calls: n };
  out.nativeDecoder = String(TextDecoder).indexOf('[native code]') >= 0;
  return out;
}

(async function main() {
  try {
    if (mode === 'calib') {
      var first = calibrationLoop();
      var more = [];
      for (var i = 0; i < 9; i++) more.push(calibrationLoop().ms);
      done({ first: first.ms, more: more, x: first.x });
    } else if (mode === 'decode') done({ decode: decodeBench() });
    else if (mode === 'trace') await runTrace(args[1]);
    else if (mode === 'worker') await runWorker(args[1], args[2] === 'timed');
    else throw new Error('unknown mode ' + mode);
  } catch (e) { fail(e); }
})();
