// The in-app bench's timed worker, served by the qa-ipc-bench build as
// /qa-ipc-bench-worker.js (src-tauri/src/qa_ipc_bench.rs). It is the shipped
// worker.js, loaded unchanged, with two clocks on a side port: the time each
// message spends in the worker (one clock read per message: cheap), and, unless
// the page asks for spans only, the part of it spent inside sql.js (every
// outermost Database and Statement call: two clock reads and a wrapper per call,
// which in JavaScriptCore is not free). The spans-only lane gives the clean
// in-worker time; the difference between the two lanes is what the per-call
// wrapper cost, which bounds how much of the sql.js sum is the wrapper's.
// Headline numbers come from the unwrapped worker.js.
//
// WebKit coarsens performance.now() to 1 ms here, so a sql.js call far shorter
// than that reads 0 or 1 ms. Summed over thousands of calls whose start falls at
// a random phase of the clock, that is still an unbiased estimate of their total
// (each call reads 1 ms with a probability equal to its length in ms); the V8
// harness takes the same sum on a 1 ms clock beside the exact one, which is how
// the estimate is checked (v8-host.mjs, sqlMsCoarse).
'use strict';
let port = null;
let wrapSql = true;
let realInit = null;
let sqlMs = 0;
let sqlCalls = 0;
let depth = 0;
const grain = (() => {
  let min = Infinity;
  let last = performance.now();
  const end = last + 50;
  for (;;) {
    const now = performance.now();
    if (now !== last) { min = Math.min(min, now - last); last = now; }
    if (now > end) return min;
  }
})();

/** scenarios.mjs's calibrationLoop, copied: this file is served as is, not bundled. */
function calibrationLoop() {
  const t0 = performance.now();
  let x = 0;
  for (let i = 0; i < 50_000_000; i++) x = (x + i * 7) | 0;
  return { ms: performance.now() - t0, x };
}

/** `original`, timed at the outermost call into `sink(ms)`. */
function timed(original, sink) {
  return function (...args) {
    if (depth++ !== 0) {
      try { return original.apply(this, args); } finally { depth--; }
    }
    const t0 = performance.now();
    try { return original.apply(this, args); } finally { depth--; sink(performance.now() - t0); }
  };
}

function timeEveryMethod(proto) {
  for (const name of Object.getOwnPropertyNames(proto)) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, name);
    if (name === 'constructor' || typeof descriptor.value !== 'function') continue;
    proto[name] = timed(descriptor.value, (ms) => { sqlMs += ms; sqlCalls++; });
  }
}

// What the clock costs. Each timed call adds the wrapper and two clock reads,
// part inside the interval it measures (counted as sql.js) and part outside
// (counted as worker.js); in JavaScriptCore a clock read is far from free. The
// same wrapper around a function that does nothing, N times, measures both
// parts, so the page can take them back out per call.
const overhead = (() => {
  const target = { f(a, b) { return a + b; } };
  let inside = 0;
  const wrapped = timed(target.f, (ms) => { inside += ms; });
  const n = 200000;
  let x = 0;
  let t0 = performance.now();
  for (let i = 0; i < n; i++) x += target.f(i, 2);
  const direct = performance.now() - t0;
  t0 = performance.now();
  for (let i = 0; i < n; i++) x += wrapped.call(target, i, 2);
  const total = performance.now() - t0 - direct;
  return { calls: n, insideNs: (inside / n) * 1e6, totalNs: (total / n) * 1e6, check: x > 0 };
})();

async function timedInit(config) {
  const SQL = await realInit(config);
  if (!SQL.__qaIpcBenchTimed) {
    SQL.__qaIpcBenchTimed = true;
    const probe = new SQL.Database();
    const statement = probe.prepare('SELECT 1');
    timeEveryMethod(Object.getPrototypeOf(statement));
    statement.free();
    probe.close();
    timeEveryMethod(SQL.Database.prototype);
  }
  return SQL;
}

// sql-wasm.js declares `var initSqlJs = function …`: with this accessor already on
// the global, its assignment lands in the setter, and worker.js's
// `self.initSqlJs(…)` gets the timed one.
Object.defineProperty(self, 'initSqlJs', {
  configurable: true,
  // Read when worker.js initialises, after the page's first message has said
  // whether sql.js is to be timed (the spans-only lane leaves it bare).
  get: () => (realInit ? (wrapSql ? timedInit : realInit) : undefined),
  set: (value) => { realInit = value; }
});
// worker.js is imported once the page's first message (the port) has said
// whether sql.js is to be timed: worker.js starts loading sql.js as it starts
// (startSqlJsLoad), so the accessor above is read during that load.
let handle = null;
const loadWorker = () => {
  if (handle) return;
  importScripts('./worker.js');
  handle = self.onmessage;
  self.onmessage = wrapper;
};
const wrapper = async (event) => {
  if (event.data && event.data.__qaIpcBench === 'port') {
    port = event.ports[0];
    wrapSql = event.data.wrapSql !== false;
    // A flush answers after every span already posted: one port keeps order.
    // 'calibrate' runs the bench's calibration loop on this worker's thread
    // (first call, then nine more), between messages: what the engine's own
    // thread gets, beside the page's figure (jsc-check).
    port.onmessage = (message) => {
      if (message.data === 'calibrate') {
        const first = calibrationLoop();
        const more = [];
        for (let i = 0; i < 9; i++) more.push(calibrationLoop().ms);
        port.postMessage({ calibration: { first: first.ms, more } });
        return;
      }
      port.postMessage({ flushed: true });
    };
    port.postMessage({ grain, overhead });
    loadWorker();
    return;
  }
  loadWorker();
  sqlMs = 0;
  sqlCalls = 0;
  const t0 = performance.now();
  try {
    await handle.call(self, event);
  } finally {
    const t1 = performance.now();
    // Absolute times too (timeOrigin differs between page and worker), so the
    // page can place this message's handling between its send and its reply.
    port?.postMessage({ ms: t1 - t0, sqlMs, sqlCalls, startAt: performance.timeOrigin + t0, endAt: performance.timeOrigin + t1 });
  }
};
self.onmessage = wrapper;
