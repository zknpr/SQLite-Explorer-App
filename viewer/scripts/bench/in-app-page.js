// The in-app bench's page half. run-in-app.mjs bundles it into a run's bench.js,
// which only the qa-ipc-bench build loads (appended after bridge.js; see
// src-tauri/src/qa_ipc_bench.rs). Never part of viewer-dist.
//
// It runs a SECOND desktop host, built from the same sources as the page's own
// (desktop-host.js, desktop-api.js), over the real bridge and the real worker:
// the page's host is a closure local of the minified bundle and nothing reaches
// it. So every timed call is the shipped path, desktop-api.js -> desktop-host.js
// -> the Web Worker (WebAssembly) or bridge.nativeRpc -> native_rpc -> the
// sidecar (native), and ends when the answer the UI would render arrives.
import { createDesktopHost } from '../../core/ui/modules/desktop-host.js';
import { backendApi, initDesktopApi } from '../../core/ui/modules/desktop-api.js';
import { SCENARIOS, calibrationLoop, runScenario } from './scenarios.mjs';
import { appOperations } from './app-ops.mjs';
import { mapImportRows, parseImport } from '../../src/core/bulk-import.ts';

const invoke = (...args) => window.__TAURI__.core.invoke(...args);
const report = (record, done = false) =>
  invoke('qa_ipc_bench_report', { line: JSON.stringify(record), done });
const heartbeat = (step) => report({ phase: 'heartbeat', step, at: Math.round(performance.now()) });
const sum = (xs) => xs.reduce((s, x) => s + x, 0);
const problems = [];
window.addEventListener('error', (event) => problems.push('error: ' + event.message));
window.addEventListener('unhandledrejection', (event) => problems.push('rejection: ' + String(event.reason?.stack ?? event.reason).slice(0, 400)));

/** The smallest step performance.now() takes here (WebKit coarsens it). */
function clockGrain() {
  let grain = Infinity;
  let last = performance.now();
  const end = last + 50;
  for (;;) {
    const now = performance.now();
    if (now !== last) { grain = Math.min(grain, now - last); last = now; }
    if (now > end) return grain;
  }
}

async function timeoutLatency(n = 3) {
  const t0 = performance.now();
  for (let i = 0; i < n; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  return (performance.now() - t0) / n;
}

/**
 * How long the page's main thread goes without running a task: back-to-back
 * MessageChannel turns for `ms`, and the gaps between them. A busy or
 * throttled main thread delays every answer the bench waits for.
 */
async function mainThreadGaps(ms = 2000) {
  const channel = new MessageChannel();
  const gaps = [];
  let last = performance.now();
  const end = last + ms;
  await new Promise((resolve) => {
    channel.port1.onmessage = () => {
      const now = performance.now();
      gaps.push(now - last);
      last = now;
      if (now < end) channel.port2.postMessage(0);
      else resolve();
    };
    channel.port2.postMessage(0);
  });
  gaps.sort((a, b) => a - b);
  return { turns: gaps.length, maxMs: gaps.at(-1), over20: gaps.filter((g) => g > 20).length, over100: gaps.filter((g) => g > 100).length };
}

async function environment() {
  return {
    visibility: document.visibilityState,
    hidden: document.hidden,
    userAgent: navigator.userAgent,
    crossOriginIsolated: self.crossOriginIsolated === true,
    sharedArrayBuffer: typeof SharedArrayBuffer === 'function',
    clockGrainMs: clockGrain(),
    timeout0Ms: await timeoutLatency(),
    calibrationLoopMs: calibrationLoop().ms,
    mainThreadGaps: await mainThreadGaps()
  };
}

// ---- IPC ------------------------------------------------------------------

const SMALL_RAW = new Uint8Array(64).fill(120);
// About the size of a small native_rpc envelope today (a runQuery ping).
const SMALL_ENVELOPE = JSON.stringify({
  channel: 'rpc',
  content: { kind: 'invoke', messageId: 'qa-1', targetMethod: 'runQuery', payload: ['SELECT 4242'] }
});
const ROW = '["v1-1",12345,null,"text \\"quoted\\""],';

async function rawEcho() {
  const answer = await invoke('qa_ipc_echo', SMALL_RAW);
  if (!(answer instanceof ArrayBuffer) || answer.byteLength !== SMALL_RAW.length) throw new Error('raw echo answered ' + Object.prototype.toString.call(answer));
}
async function jsonEcho() {
  const answer = await invoke('qa_ipc_json_echo', { envelope: SMALL_ENVELOPE });
  if (answer !== SMALL_ENVELOPE) throw new Error('json echo answered something else');
}
async function block(call, n) {
  const t0 = performance.now();
  for (let i = 0; i < n; i++) await call();
  return (performance.now() - t0) / n;
}

async function ipcSmall({ blocks = 10, perBlock = 200, warmup = 200 }) {
  await heartbeat('ipc-small warmup');
  await block(rawEcho, warmup);
  await block(jsonEcho, warmup);
  const raw = [];
  const json = [];
  for (let b = 0; b < blocks; b++) {
    await heartbeat('ipc-small block ' + b);
    raw.push(await block(rawEcho, perBlock));
    json.push(await block(jsonEcho, perBlock));
  }
  return { perBlock, rawBlockMeansMs: raw, jsonBlockMeansMs: json, rawMeanMs: sum(raw) / blocks, jsonMeanMs: sum(json) / blocks };
}

function jsonText(bytes) {
  return ROW.repeat(Math.ceil(bytes / ROW.length)).slice(0, bytes);
}

async function ipcLarge({ sizesMiB = [1, 4, 16], rounds = 20, warmup = 2 }) {
  const out = {};
  for (const mib of sizesMiB) {
    const bytes = mib * 1024 * 1024;
    const rawBody = new Uint8Array(bytes).fill(120);
    const tiny = new Uint8Array(16);
    const envelope = jsonText(bytes);
    const kinds = {
      'raw-up': async () => {
        const answer = await invoke('qa_ipc_echo', rawBody, { headers: { 'x-qa-answer-bytes': '0' } });
        if (answer.byteLength !== 0) throw new Error('raw-up answered ' + answer.byteLength);
      },
      'raw-down': async () => {
        const answer = await invoke('qa_ipc_echo', tiny, { headers: { 'x-qa-answer-bytes': String(bytes) } });
        if (answer.byteLength !== bytes) throw new Error('raw-down answered ' + answer.byteLength);
      },
      'json-up': async () => {
        const answer = await invoke('qa_ipc_json_echo', { envelope, answerBytes: 2 });
        if (answer.length !== 2) throw new Error('json-up answered ' + answer.length);
      },
      'json-down': async () => {
        const answer = await invoke('qa_ipc_json_echo', { envelope: 'x', answerBytes: bytes });
        if (answer.length !== bytes) throw new Error('json-down answered ' + answer.length);
      }
    };
    const samples = Object.fromEntries(Object.keys(kinds).map((k) => [k, []]));
    for (let round = 0; round < warmup + rounds; round++) {
      await heartbeat('ipc-large ' + mib + 'MiB round ' + round);
      for (const [kind, call] of Object.entries(kinds)) {
        const t0 = performance.now();
        await call();
        if (round >= warmup) samples[kind].push(performance.now() - t0);
      }
    }
    out[mib + 'MiB'] = { bytes, jsonRequestBodyBytes: JSON.stringify({ envelope, answerBytes: 2 }).length, samples };
  }
  return out;
}

// ---- operations -----------------------------------------------------------

function methodOf(envelopeJson) {
  return /"targetMethod":"([^"]+)"/.exec(envelopeJson.slice(0, 400))?.[1] ?? '?';
}

async function operations(config) {
  const engine = config.engine;
  const timed = config.timedWorker === true;
  const real = window.__SQLITE_DESKTOP__;
  const rpc = [];
  const spans = [];
  const ports = [];
  let workerClockGrainMs;
  const hops = { sent: [], received: [] };
  let workerOverhead;
  // The open, split (report 'opened'): the shell's read of the file as the
  // page sees it (read_database_bytes and its IPC), and when each engine
  // worker was created.
  const opening = { reads: [], workersAt: [] };
  const bridge = {
    ...real,
    readDatabaseBytes: async (path, maxBytes) => {
      const t0 = performance.now();
      const bytes = await real.readDatabaseBytes(path, maxBytes);
      opening.reads.push({ ms: performance.now() - t0, bytes: bytes.byteLength, at: t0 });
      return bytes;
    },
    // The one engine switch a run makes: false sends the open to the
    // WebAssembly lane, exactly as an unavailable sidecar would.
    nativeAvailable: engine === 'native' ? real.nativeAvailable : async () => false,
    nativeRpc: async (dbId, envelope) => {
      const t0 = performance.now();
      const answer = await real.nativeRpc(dbId, envelope);
      rpc.push({ method: methodOf(envelope), ms: performance.now() - t0, req: envelope.length, res: answer.length });
      return answer;
    },
    // The grid's page read on the native engine (native_read_page), where the
    // shell has it: timed as nativeRpc is, its answer counted in bytes.
    ...(typeof real.nativeReadPage === 'function' ? {
      nativeReadPage: async (dbId, envelope) => {
        const t0 = performance.now();
        const answer = await real.nativeReadPage(dbId, envelope);
        rpc.push({ method: methodOf(envelope), ms: performance.now() - t0, req: envelope.length, res: answer.byteLength });
        return answer;
      }
    } : {}),
    // The page's own window: this host must not retitle it or touch the menus.
    setTitle: async () => {},
    saveSettings: async () => {},
    onMenu() {},
    onOpenFile() {},
    onDragDropPaths() {}
  };
  // A scenario that refuses the worker shared memory at the page's
  // postMessage, as WebKitGTK's does without JavaScriptCore's
  // useSharedArrayBuffer (scenarios.mjs console-stop-refused).
  const refuseSharedWords = SCENARIOS[config.scenario]?.refuseSharedWords === true;
  const holdsSharedWords = (message) => [message?.words, ...(Array.isArray(message?.content?.payload) ? message.content.payload : [])]
    .some((value) => ArrayBuffer.isView(value) && Object.prototype.toString.call(value.buffer) === '[object SharedArrayBuffer]');
  const refusing = (worker) => {
    const post = worker.postMessage.bind(worker);
    worker.postMessage = (message, transfer) => {
      if (holdsSharedWords(message)) throw new DOMException('The object can not be cloned.', 'DataCloneError');
      return post(message, transfer);
    };
    return worker;
  };
  const createWorker = () => {
    opening.workersAt.push(performance.now());
    if (refuseSharedWords) return refusing(new Worker('./worker.js'));
    if (!timed) return new Worker('./worker.js');
    // The shipped worker.js inside a wrapper that times each message in the
    // worker (served by the bench build as /qa-ipc-bench-worker.js).
    const worker = new Worker('./qa-ipc-bench-worker.js');
    // When each request left and each answer arrived on this thread, to place
    // the main thread's share (H) around the worker's own span.
    const post = worker.postMessage.bind(worker);
    worker.postMessage = (message, transfer) => { hops.sent.push(performance.timeOrigin + performance.now()); return post(message, transfer); };
    let handler = null;
    worker.onmessage = (event) => { hops.received.push(performance.timeOrigin + performance.now()); return handler?.(event); };
    Object.defineProperty(worker, 'onmessage', { configurable: true, get: () => handler, set: (fn) => { handler = fn; } });
    const channel = new MessageChannel();
    channel.port1.onmessage = (event) => {
      const data = event.data;
      if (data.calibration) channel.port1.calibrated?.(data.calibration);
      else if (typeof data.ms === 'number') spans.push(data);
      else if (data.flushed) channel.port1.flushed?.();
      else if (typeof data.grain === 'number') { workerClockGrainMs = data.grain; workerOverhead = data.overhead; }
    };
    worker.postMessage({ __qaIpcBench: 'port', wrapSql: config.wrapSql !== false }, [channel.port2]);
    // A terminated worker (the boot scratch database, replaced by the open)
    // never answers a flush.
    const entry = { port: channel.port1, alive: true };
    const terminate = worker.terminate.bind(worker);
    worker.terminate = () => { entry.alive = false; terminate(); };
    ports.push(entry);
    return worker;
  };
  const flushSpans = async () => {
    for (const { port, alive } of ports) {
      if (!alive) continue;
      await new Promise((resolve) => { port.flushed = resolve; port.postMessage('flush'); });
    }
  };
  // As desktop-viewer.js makes the page's own host.
  const host = createDesktopHost({ bridge, createWorker, confirmAction: async () => true, prepareSpareWorker: true, keepFileImages: true });
  host.setWebviewMethods(new Proxy({}, { get: () => async () => {} }));
  initDesktopApi(host);
  await heartbeat('host start');
  await host.start();

  await heartbeat('open');
  if (timed) await flushSpans();
  spans.length = 0;
  opening.reads.length = 0;
  opening.workersAt.length = 0;
  let t0 = performance.now();
  await host.openFromShellPath(config.database);
  const openMs = performance.now() - t0;
  if (timed) await flushSpans();
  // Relative to the open's start: the read, the worker's creation, and (timed
  // lanes) each worker message's own span, initializeDatabase's among them.
  const openSplit = {
    reads: opening.reads.map((r) => ({ ms: r.ms, bytes: r.bytes, startMs: r.at - t0 })),
    workersAtMs: opening.workersAt.map((at) => at - t0),
    ...(timed ? { spans: spans.map((s) => ({ ms: s.ms, startMs: s.startAt - (performance.timeOrigin + t0) })) } : {})
  };
  const active = host.listDatabases().find((entry) => entry.isActive);
  // A file the native engine hands to WebAssembly (scenarios.mjs opensOn) lands there on a native lane.
  const expected = engine === 'native' ? SCENARIOS[config.scenario]?.opensOn ?? engine : engine;
  if (active?.engine !== expected) throw new Error('opened on ' + active?.engine + ', expected ' + expected);
  await report({ phase: 'opened', engine: active.engine, openMs, openSplit });

  const measure = async (label, it, fn) => {
    // A span can land after the answer it belongs to (the worker posts it to
    // the side port once the reply is out): drain the previous call's first.
    if (timed) await flushSpans();
    rpc.length = 0;
    spans.length = 0;
    hops.sent.length = 0;
    hops.received.length = 0;
    // Keep the main thread turning during the call (MessageChannel, one empty
    // task a turn) and keep the longest stretch it could not turn. A hidden
    // app's page that goes idle while it waits was measured to take 100-200 ms
    // to wake for the answer on about a third of the calls, and to run slower
    // throughout (macOS schedules a background app's idle threads that way); a
    // visible, frontmost window gets foreground priority instead. The loop is
    // the stand-in for that, on by default; --let-idle turns it off, and the
    // gap it records says whether the main thread was ever blocked.
    let probe = null;
    if (config.keepBusy) {
      const channel = new MessageChannel();
      probe = { maxMs: 0, over50: 0, at: null, last: performance.now(), on: true };
      channel.port1.onmessage = () => {
        const now = performance.now();
        const gap = now - probe.last;
        if (gap > probe.maxMs) { probe.maxMs = gap; probe.at = performance.timeOrigin + probe.last; }
        if (gap > 50) probe.over50++;
        probe.last = now;
        if (probe.on) channel.port2.postMessage(0);
      };
      channel.port2.postMessage(0);
    }
    t0 = performance.now();
    await fn();
    const ms = performance.now() - t0;
    const doneAt = performance.timeOrigin + performance.now();
    if (probe) probe.on = false;
    const startAt = performance.timeOrigin + t0;
    const sample = { ms, ...(probe ? { gap: { maxMs: probe.maxMs, over50: probe.over50, atMs: probe.at === null ? null : probe.at - (performance.timeOrigin + t0) } } : {}) };
    if (engine === 'native') {
      Object.assign(sample, {
        rpcMs: sum(rpc.map((x) => x.ms)), calls: rpc.length,
        reqBytes: sum(rpc.map((x) => x.req)), resBytes: sum(rpc.map((x) => x.res)),
        rpcs: rpc.map((x) => x.method + ' ' + x.ms.toFixed(1) + 'ms ' + x.req + '/' + x.res + 'B')
      });
    }
    if (timed) {
      await flushSpans();
      Object.assign(sample, { workerMs: sum(spans.map((s) => s.ms)), sqlMs: sum(spans.map((s) => s.sqlMs)), sqlCalls: sum(spans.map((s) => s.sqlCalls)), messages: spans.length });
      // One request and one answer: where the wall time went around the span.
      if (spans.length === 1 && hops.sent.length === 1 && hops.received.length === 1) {
        const [span] = spans;
        sample.hop = {
          beforeSend: hops.sent[0] - startAt,
          toWorker: span.startAt - hops.sent[0],
          inWorker: span.endAt - span.startAt,
          fromWorker: hops.received[0] - span.endAt,
          afterAnswer: doneAt - hops.received[0]
        };
      }
    }
    return sample;
  };
  // The calibration loop on the engine worker's own thread (the one that holds
  // the database), before and after the scenario.
  const workerCalibration = async () => {
    const entry = ports.filter((p) => p.alive).at(-1);
    if (!entry) return null;
    await heartbeat('worker calibration');
    return new Promise((resolve) => { entry.port.calibrated = resolve; entry.port.postMessage('calibrate'); });
  };
  const calibrationBefore = timed ? await workerCalibration() : null;
  // backendApi as the UI calls it, plus the host's menu operations. The save
  // panels an export opens answer at once into the run's folder, and the
  // import source is granted as its dialog would grant it (qa_ipc_bench.rs).
  const ops = { ...backendApi, ...appOperations(backendApi, host, { database: config.database, otherDatabase: config.otherDatabase, importSource: config.importSource, parseImport, mapImportRows }) };
  const samples = await runScenario(config.scenario, ops, { measure, heartbeat });
  const calibrationAfter = timed ? await workerCalibration() : null;
  return { engine: active.engine, openMs, openSplit, samples, ...(timed ? { workerClockGrainMs, timingOverhead: workerOverhead, workerCalibration: { before: calibrationBefore, after: calibrationAfter } } : {}) };
}

// ---- replay: the jsc-check harness (replay/replay.js) in this app's WebKit ----

/** The page's own thread: the calibration loop ten times (the first is cold). */
function pageCalibration() {
  const first = calibrationLoop().ms;
  const more = [];
  for (let i = 0; i < 9; i++) more.push(calibrationLoop().ms);
  return { first, more };
}

/** One replay job in a fresh dedicated Worker (a fresh VM), as the shell runs it in a fresh process. */
function replayJob(job) {
  return new Promise((resolve) => {
    const worker = new Worker('./qa-ipc-bench-replay-worker.js');
    const logs = [];
    worker.onmessage = (event) => {
      if (event.data?.result) { worker.terminate(); resolve({ ...event.data.result, logs }); }
      else if (event.data?.log) logs.push(String(event.data.log).slice(0, 300));
    };
    worker.onerror = (event) => { worker.terminate(); resolve({ error: 'worker error: ' + event.message, logs }); };
    worker.postMessage(job);
  });
}

async function replayLane(config) {
  // The main thread kept turning while the jobs run, as the operation lanes
  // keep it (keepBusy): a hidden page left idle was measured to run slower.
  let busy = null;
  if (config.keepBusy) {
    const channel = new MessageChannel();
    busy = { on: true };
    channel.port1.onmessage = () => { if (busy.on) channel.port2.postMessage(0); };
    channel.port2.postMessage(0);
  }
  const jobs = [];
  for (const job of config.replay.jobs) {
    await heartbeat('replay ' + job.args.join(' ') + (job.shim ? ' shim' : ''));
    jobs.push({ job: { args: job.args, shim: !!job.shim }, result: await replayJob(job) });
  }
  if (busy) busy.on = false;
  await heartbeat('page calibration');
  const page = config.replay.pageCalibration ? pageCalibration() : null;
  return { jobs, pageCalibration: page };
}

async function main() {
  const config = await (await fetch('./qa-ipc-bench-config.json')).json();
  await report({ phase: 'start', lane: config.lane, scenario: config.scenario ?? null });
  // The page's own host boots a scratch database at load; let it settle first.
  await new Promise((resolve) => setTimeout(resolve, config.settleMs ?? 1500));
  const env = await environment();
  await report({ phase: 'environment', ...env });
  let result;
  if (config.lane === 'ipc-small') result = await ipcSmall(config.ipc ?? {});
  else if (config.lane === 'ipc-large') result = await ipcLarge(config.ipc ?? {});
  else if (config.lane === 'app-replay') result = await replayLane(config);
  else result = await operations(config);
  // Visibility again at the end: a page hidden or throttled midway says so.
  await report({ phase: 'result', lane: config.lane, scenario: config.scenario ?? null, environment: env, endVisibility: document.visibilityState, problems, result }, true);
}

window.addEventListener('load', () => {
  main().catch((error) =>
    report({ phase: 'error', message: String(error?.message ?? error), stack: String(error?.stack ?? '').slice(0, 2000), problems }, true)
  );
});
