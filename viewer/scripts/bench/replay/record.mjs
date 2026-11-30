// Records, in node, what desktop-host.js sends the shipped worker.js for one
// bench scenario (scenarios.mjs), and every outermost sql.js call worker.js
// makes, so the same work can be replayed in the jsc shell, in node and in the
// app's WebKit (replay.js). The recording itself is not a timing.
//   cd viewer && tsx scripts/bench/replay/record.mjs <scenario> <database copy> <out prefix>
// Writes <prefix>.messages.{json,bin} and <prefix>.trace.{json,bin}.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { makeEncoder } from './codec.mjs';
const viewer = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const dist = path.resolve(viewer, '..', 'viewer-dist');
const { runScenario } = await import(path.join(viewer, 'scripts/bench/scenarios.mjs'));
const { default: initSqlJs } = await import(path.join(viewer, 'vendor/sql.js/sql-wasm.js'));
const { createDesktopHost } = await import(path.join(viewer, 'core/ui/modules/desktop-host.js'));
const { DEFAULT_MAX_CELL_EDIT_BYTES } = await import(path.join(viewer, 'src/core/cell-edit-policy.ts'));
const [scenario, database, outPrefix] = process.argv.slice(2);
const workerSource = readFileSync(path.join(dist, 'web', 'worker.js'), 'utf8');
const wasmBinary = new Uint8Array(readFileSync(path.join(viewer, 'vendor/sql.js/sql-wasm.wasm')));

const msgEnc = makeEncoder();
const traceEnc = makeEncoder();
let phase = 'boot';
let phaseIt = -1;
let currentMsg = -1;
const messages = [];
const trace = [];
const ids = new WeakMap();
let nextId = 1;
const idOf = (o) => { let id = ids.get(o); if (!id) { id = nextId++; ids.set(o, id); } return id; };
let depth = 0;
function traced(name, original) {
  return function (...args) {
    if (depth++ !== 0) { try { return original.apply(this, args); } finally { depth--; } }
    const rec = { m: name, r: idOf(this), a: traceEnc.enc(args), msg: currentMsg };
    trace.push(rec);
    try {
      const ret = original.apply(this, args);
      if (ret && typeof ret === 'object' && !Array.isArray(ret) && !(ret instanceof Uint8Array) && Object.getPrototypeOf(ret) !== Object.prototype) rec.ret = idOf(ret);
      return ret;
    } catch (e) { rec.threw = String(e?.message ?? e).slice(0, 200); throw e; }
    finally { depth--; }
  };
}
async function tracedSqlJs(config) {
  const sqlJs = await initSqlJs({ ...config, wasmBinary });
  if (sqlJs.__traced) return sqlJs;
  sqlJs.__traced = true;
  const wrap = (proto) => {
    for (const name of Object.getOwnPropertyNames(proto)) {
      const d = Object.getOwnPropertyDescriptor(proto, name);
      if (name === 'constructor' || typeof d.value !== 'function') continue;
      proto[name] = traced(name, d.value);
    }
  };
  const probe = new sqlJs.Database();
  const st = probe.prepare('SELECT 1');
  wrap(Object.getPrototypeOf(st));
  st.free(); probe.close();
  wrap(sqlJs.Database.prototype);
  const RealDatabase = sqlJs.Database;
  sqlJs.Database = new Proxy(RealDatabase, {
    construct(target, args) {
      const db = Reflect.construct(target, args);
      trace.push({ m: 'new Database', r: idOf(db), a: traceEnc.enc(args), msg: currentMsg });
      return db;
    }
  });
  return sqlJs;
}

function createVmWorker() {
  const myIndex = workers.length;
  const scope = {
    initSqlJs: tracedSqlJs,
    postMessage(message) {
      const data = structuredClone(message);
      const c = data?.content;
      const m = messages.find((x) => x.id === c?.messageId && x.worker === myIndex);
      if (m) { m.answers = (m.answers ?? 0) + 1; m.success = c.success; m.answerLen = JSON.stringify(traceEnc.enc(c.data ?? null)).length; if (!c.success) m.error = c.errorMessage; }
      setImmediate(() => worker.onmessage?.({ data }));
    }
  };
  const context = vm.createContext({
    self: scope, importScripts() {}, console: { log() {}, info() {}, warn() {}, error: (...a) => console.error('[worker]', ...a) },
    Uint8Array, Int32Array, ArrayBuffer, SharedArrayBuffer, Atomics, DataView, crypto: webcrypto,
    TextEncoder, TextDecoder, Date, setTimeout, clearTimeout, performance
  });
  new vm.Script(workerSource, { filename: 'worker.js' }).runInContext(context);
  const worker = {
    onmessage: null, onerror: null,
    postMessage(message) {
      const data = structuredClone(message);
      const index = messages.length;
      messages.push({ worker: myIndex, phase, it: phaseIt, id: data?.content?.messageId, method: data?.content?.targetMethod, data: msgEnc.enc(data) });
      setImmediate(async () => {
        const prev = currentMsg; currentMsg = index;
        // Only the worker that ends up holding the database matters for replay;
        // currentMsg is approximate when handlers interleave (checked below).
        await scope.onmessage({ data });
        currentMsg = prev;
      });
    },
    terminate() { messages.push({ worker: myIndex, terminate: true, phase }); }
  };
  workers.push(worker);
  return worker;
}
const workers = [];
const bridge = {
  loadSettings: async () => ({}), saveSettings: async () => {}, setTitle: async () => {}, setUnsavedState: async () => {}, onMenu() {},
  pickDatabase: async () => null,
  readDatabaseBytes: async (p) => new Uint8Array(readFileSync(p)),
  saveDatabase: async () => { throw new Error('no save in a recording'); },
  nativeAvailable: async () => false
};
const host = createDesktopHost({ bridge, createWorker: createVmWorker, confirmAction: async () => true });
host.setWebviewMethods(new Proxy({}, { get: () => async () => {} }));
await host.start();
phase = 'open';
await host.openFromShellPath(database);
phase = 'between';
const ops = {
  updateCellBatch: (table, updates, label) => host.invoke('updateCellBatch', [table, updates, label, DEFAULT_MAX_CELL_EDIT_BYTES]),
  triggerUndo: () => host.invoke('triggerUndo', []),
  triggerRedo: () => host.invoke('triggerRedo', []),
  deleteRows: (table, ids) => host.invoke('deleteRows', [table, ids]),
  fetchTableData: (table, options) => host.invoke('fetchTableData', [table, options]),
  ping: () => host.invoke('ping', [])
};
const wall = [];
const measure = async (label, it, fn) => { phase = label; phaseIt = it; const t0 = performance.now(); await fn(); wall.push({ label, it, ms: performance.now() - t0 }); phase = 'between'; return {}; };
await runScenario(scenario, ops, { measure, heartbeat: () => {} });
writeFileSync(outPrefix + '.messages.json', JSON.stringify({ scenario, workers: workers.length, messages, fns: msgEnc.fns }));
writeFileSync(outPrefix + '.messages.bin', msgEnc.bin());
writeFileSync(outPrefix + '.trace.json', JSON.stringify({ trace, fns: traceEnc.fns }));
writeFileSync(outPrefix + '.trace.bin', traceEnc.bin());
const byPhase = {};
for (const m of messages) { const k = m.worker + ':' + m.phase + (m.it >= 0 ? '#' + m.it : ''); (byPhase[k] ??= []).push((m.method ?? (m.terminate ? 'TERMINATE' : '?')) + (m.success === false ? '(FAIL ' + m.error + ')' : '')); }
const traceByMethod = {};
for (const t of trace) traceByMethod[t.m] = (traceByMethod[t.m] ?? 0) + 1;
console.log(JSON.stringify({ workers: workers.length, messages: messages.length, byPhase, trace: trace.length, traceByMethod, fns: traceEnc.fns, wall }, null, 1));
process.exit(0);
