// The V8 side of the in-app bench (run-in-app.mjs): the same desktop-host.js and
// the same shipped worker.js (viewer-dist/web/worker.js) in node, running the
// same scenarios (scenarios.js) as the page does in the app. What is not the
// app: the Web Worker is worker.js run in this realm behind structuredClone
// hops, and the native engine's shell is a pipe (no Tauri, no gate), so this
// side measures V8 and the engines, not the hop.
//
// In this realm, not in a vm context: a context's global object answers every
// free name worker.js reads (Uint8Array, Number, Object, ...) through the
// sandbox's interceptor, about 25 ns a read against well under 1 ns for an
// ordinary global, and a grid page reads such names for every cell. In a vm
// context the same worker.js measured 65 ms for the 5,000-row grid page
// against 31 ms here. SQLITE_EXPLORER_BENCH_V8_SANDBOX=1 runs the vm context
// again, to compare with matrices measured that way. sql.js time is taken per call here (node's
// clock is fine-grained), which is what splits worker time into sql.js and
// worker.js's own JavaScript.
//
//   tsx viewer/scripts/bench/v8-host.mjs <native|wasm> <scenario> <database copy>
import { readFileSync, statSync, lstatSync, openSync, writeSync, fsyncSync, closeSync, renameSync, mkdtempSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { calibrationLoop, runScenario } from './scenarios.mjs';
import { appOperations } from './app-ops.mjs';

const viewer = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const dist = path.resolve(viewer, '..', 'viewer-dist');
const { default: initSqlJs } = await import(path.join(viewer, 'vendor/sql.js/sql-wasm.js'));
const { createDesktopHost } = await import(path.join(viewer, 'core/ui/modules/desktop-host.js'));
const { DEFAULT_MAX_CELL_EDIT_BYTES } = await import(path.join(viewer, 'src/core/cell-edit-policy.ts'));
const { mapImportRows, parseImport } = await import(path.join(viewer, 'src/core/bulk-import.ts'));
const { isPackedPagePayload, parsePackedPagePayload } = await import(path.join(viewer, 'core/native/packed-page-frame.js'));

const [engine, scenario, database] = process.argv.slice(2);
// v8-wasm-timed: every sql.js call timed (the split); v8-wasm: sql.js bare, so
// the in-worker time carries no wrapper cost.
const wrapSql = process.env.SQLITE_EXPLORER_BENCH_WRAP_SQL === '1';
const sandboxed = process.env.SQLITE_EXPLORER_BENCH_V8_SANDBOX === '1';
// Where this run's save dialogs answer, and the file its import dialog picked.
const saveDir = process.env.SQLITE_EXPLORER_BENCH_SAVE_DIR || '';
const importSource = process.env.SQLITE_EXPLORER_BENCH_IMPORT_SOURCE || '';
if (!['native', 'wasm'].includes(engine) || !scenario || !database) {
  console.error('usage: v8-host.mjs <native|wasm> <scenario> <database copy>');
  process.exit(2);
}

const stats = { workerMs: 0, sqlMs: 0, sqlMsCoarse: 0, sqlCalls: 0, cloneMs: 0, rpc: [] };
const workerSource = readFileSync(path.join(dist, 'web', 'worker.js'), 'utf8');
const wasmBinary = new Uint8Array(readFileSync(path.join(viewer, 'vendor/sql.js/sql-wasm.wasm')));

let depth = 0;
/** `original`, timed at the outermost call into `sink(exact, coarse)`. */
function timed(original, sink) {
  return function (...args) {
    if (depth++ !== 0) {
      try { return original.apply(this, args); } finally { depth--; }
    }
    const t0 = performance.now();
    try { return original.apply(this, args); } finally {
      depth--;
      const t1 = performance.now();
      // Beside the exact sum, the same sum on a 1 ms clock, as WebKit's
      // coarsened performance.now() gives the in-app timed worker: what checks
      // that estimate.
      sink(t1 - t0, Math.floor(t1) - Math.floor(t0));
    }
  };
}

/** sql.js with every Database and Statement method timed at the outermost call. */
async function timedSqlJs(config) {
  const sqlJs = await initSqlJs({ ...config, wasmBinary });
  if (!wrapSql || sqlJs.__timed) return sqlJs;
  sqlJs.__timed = true;
  const wrap = (proto) => {
    for (const name of Object.getOwnPropertyNames(proto)) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, name);
      if (name === 'constructor' || typeof descriptor.value !== 'function') continue;
      proto[name] = timed(descriptor.value, (exact, coarse) => { stats.sqlMs += exact; stats.sqlMsCoarse += coarse; stats.sqlCalls++; });
    }
  };
  const probe = new sqlJs.Database();
  const statement = probe.prepare('SELECT 1');
  wrap(Object.getPrototypeOf(statement));
  statement.free();
  probe.close();
  wrap(sqlJs.Database.prototype);
  return sqlJs;
}

/** The wrapper's own cost per call, inside the interval it measures and in all (in-app-worker.js does the same). */
function timingOverhead() {
  const target = { f(a, b) { return a + b; } };
  let inside = 0;
  const wrapped = timed(target.f, (exact) => { inside += exact; });
  const n = 200000;
  let x = 0;
  let t0 = performance.now();
  for (let i = 0; i < n; i++) x += target.f(i, 2);
  const direct = performance.now() - t0;
  t0 = performance.now();
  for (let i = 0; i < n; i++) x += wrapped.call(target, i, 2);
  const total = performance.now() - t0 - direct;
  return { calls: n, insideNs: (inside / n) * 1e6, totalNs: (total / n) * 1e6, check: x > 0 };
}

function createVmWorker() {
  const scope = {
    initSqlJs: timedSqlJs,
    postMessage(message) {
      const t0 = performance.now();
      const data = structuredClone(message);
      stats.cloneMs += performance.now() - t0;
      setImmediate(() => worker.onmessage?.({ data }));
    }
  };
  const quiet = { log() {}, info() {}, warn() {}, error: (...a) => console.error('[worker]', ...a) };
  if (sandboxed) {
    const context = vm.createContext({
      self: scope, importScripts() {}, console: quiet,
      Uint8Array, Int32Array, ArrayBuffer, SharedArrayBuffer, Atomics, DataView, crypto: webcrypto,
      TextEncoder, TextDecoder, Date, setTimeout, clearTimeout, performance
    });
    new vm.Script(workerSource, { filename: 'worker.js' }).runInContext(context);
  } else {
    // self, importScripts and console are the wrapper's parameters, so every
    // worker has its own scope; every other free name is this realm's global.
    // The wrapper's first line is not worker.js's: lineOffset keeps its lines.
    new vm.Script('(function (self, importScripts, console) {\n' + workerSource + '\n})', { filename: 'worker.js', lineOffset: -1 })
      .runInThisContext()(scope, () => {}, quiet);
  }
  const worker = {
    onmessage: null,
    onerror: null,
    postMessage(message) {
      const t0 = performance.now();
      const data = structuredClone(message);
      stats.cloneMs += performance.now() - t0;
      setImmediate(async () => {
        const t1 = performance.now();
        await scope.onmessage({ data });
        stats.workerMs += performance.now() - t1;
      });
    },
    terminate() {}
  };
  return worker;
}

/** The shell's half without its gates: frames to and from the shipped sidecar bundle. */
function spawnSidecar(boundPath) {
  const dir = path.join(dist, 'native');
  // The pin the shell would hand it (native.rs FileIdentity::sidecar_argument).
  const { dev, ino } = statSync(boundPath, { bigint: true });
  const identity = `--identity=${BigInt.asIntN(64, dev)}:${ino}`;
  // The loader, as the shell runs it: the bundle's bytecode image, or the bundle after one stderr line.
  const child = spawn(path.join(dir, 'tjs'), ['run', 'native-worker-loader.js', '--path-utf8=' + encodeURIComponent(boundPath), 'rw', identity], { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  // Chunks are kept as they come and joined once a frame is whole: joining
  // on every chunk copied a 4 MB answer about 70 times over, which the rpc
  // time then counted as the pipe's.
  const chunks = [];
  let buffered = 0;
  let need = 4;
  child.stderr.on('data', (d) => process.stderr.write('[sidecar] ' + d));
  child.stdout.on('data', (chunk) => {
    chunks.push(chunk);
    buffered += chunk.length;
    if (buffered < need) return;
    let buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, buffered);
    chunks.length = 0;
    buffered = 0;
    need = 4;
    while (buffer.length >= 4) {
      const length = buffer.readUInt32BE(0);
      if (buffer.length < 4 + length) {
        need = 4 + length;
        break;
      }
      const payload = buffer.subarray(4, 4 + length);
      buffer = buffer.subarray(4 + length);
      // A packed page (core/native/packed-page-frame.js) is bytes, its
      // messageId in its head; every other answer is JSON text.
      if (isPackedPagePayload(payload)) {
        const page = new Uint8Array(payload);
        const id = parsePackedPagePayload(page).head.messageId;
        pending.get(id)?.(page);
        pending.delete(id);
        continue;
      }
      const text = payload.toString('utf8');
      const id = /"messageId":"([^"]+)"/.exec(text.slice(0, 600))?.[1] ?? JSON.parse(text).content?.messageId;
      pending.get(id)?.(text);
      pending.delete(id);
    }
    if (buffer.length) {
      chunks.push(buffer);
      buffered = buffer.length;
    }
  });
  return {
    child,
    // native_read_page's half: the same frame out, the answer as bytes (a
    // packed page, or the JSON answer's UTF-8).
    async page(json) {
      const answer = await this.rpc(json);
      return typeof answer === 'string' ? new Uint8Array(Buffer.from(answer, 'utf8')) : answer;
    },
    rpc(json) {
      const id = /"messageId":"([^"]+)"/.exec(json.slice(0, 600))?.[1];
      const method = /"targetMethod":"([^"]+)"/.exec(json.slice(0, 600))?.[1] ?? '?';
      return new Promise((resolve) => {
        const t0 = performance.now();
        pending.set(id, (text) => {
          stats.rpc.push({ method, ms: performance.now() - t0, req: json.length, res: typeof text === 'string' ? text.length : text.byteLength });
          resolve(text);
        });
        const body = Buffer.from(json, 'utf8');
        const head = Buffer.alloc(4);
        head.writeUInt32BE(body.length, 0);
        child.stdin.write(Buffer.concat([head, body]));
      });
    }
  };
}

/** The shell's write_atomically: a new sibling temp, the bytes, fsync, rename. */
function writeAtomically(target, bytes) {
  const temp = target + '.qa-' + process.pid + '-' + Date.now() + '.tmp';
  const fd = openSync(temp, 'wx', 0o644);
  try {
    writeSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, target);
}

/** The save dialog's answer: the name it was given, in the run's folder. */
function saveTarget(name) {
  if (!saveDir) throw new Error('no SQLITE_EXPLORER_BENCH_SAVE_DIR: the save dialog has no answer');
  return path.join(saveDir, path.basename(String(name)) || 'export');
}

let exportSeq = 0;
/**
 * The shell's out-of-band export route (native.rs export_to_dest) over the
 * pipe: a shell-channel export frame naming a temp file in a fresh directory
 * beside the destination, the sidecar's write, the size check, the move.
 */
async function nativeExport(dbId, method, args, defaultName) {
  const dest = saveTarget(defaultName);
  const tempDir = mkdtempSync(path.join(path.dirname(dest), '.qa-export-'));
  try {
    const tempPath = path.join(tempDir, 'export');
    const messageId = '__shell_export_' + (++exportSeq);
    // The folder's identity, as native.rs ExportStage sends it (null on Windows).
    const folder = process.platform === 'win32' ? null : lstatSync(tempDir, { bigint: true });
    const stage = folder && { dev: String(folder.dev), ino: String(folder.ino) };
    const envelope = JSON.stringify({ channel: 'shell', content: { kind: 'export', messageId, method, tempPath, stage, ...(args ? { args } : {}) } });
    const reply = JSON.parse(await sidecars.get(dbId).rpc(envelope));
    const content = reply?.content;
    if (content?.success !== true) throw new Error('export failed: ' + JSON.stringify(content)?.slice(0, 300));
    if (statSync(tempPath).size !== content.bytesWritten) throw new Error('export size does not match the sidecar report');
    renameSync(tempPath, dest);
    return { success: true, savedAs: path.basename(dest) };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

const sidecars = new Map();
let seq = 0;
const bridge = {
  loadSettings: async () => ({}),
  saveSettings: async () => {},
  setTitle: async () => {},
  setUnsavedState: async () => {},
  onMenu() {},
  pickDatabase: async () => null,
  readDatabaseBytes: async (p) => new Uint8Array(readFileSync(p)),
  saveDatabase: async (p, bytes) => writeAtomically(p, bytes),
  saveFileAs: async (name, bytes) => { const target = saveTarget(name); writeAtomically(target, bytes); return target; },
  pickImportSource: async () => ({ path: importSource, name: path.basename(importSource), size: statSync(importSource).size }),
  readImportText: async (p) => {
    if (p !== importSource) throw new Error('path is not an import source picked this session: ' + p);
    return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(p));
  },
  nativeExportTable: async (dbId, argsJson) => {
    const args = JSON.parse(argsJson);
    const ext = { json: 'json', sql: 'sql' }[args?.[4]?.format] ?? 'csv';
    return nativeExport(dbId, 'exportTable', args, (args?.[0]?.table || 'export') + '.' + ext);
  },
  nativeAvailable: async () => engine === 'native',
  nativeOpen: async (p) => { const dbId = 'db' + (++seq); sidecars.set(dbId, spawnSidecar(p)); return { dbId, boundPath: p }; },
  nativeRpc: async (dbId, json) => sidecars.get(dbId).rpc(json),
  nativeReadPage: async (dbId, json) => sidecars.get(dbId).page(json),
  nativeClose: async (dbId) => { sidecars.get(dbId)?.child.stdin.end(); sidecars.delete(dbId); }
};

const sum = (xs) => xs.reduce((s, x) => s + x, 0);
const calibration = calibrationLoop().ms;
const host = createDesktopHost({ bridge, createWorker: createVmWorker, confirmAction: async () => true, prepareSpareWorker: true });
host.setWebviewMethods(new Proxy({}, { get: () => async () => {} }));
await host.start();
let t0 = performance.now();
await host.openFromShellPath(database);
const openMs = performance.now() - t0;
const active = host.listDatabases().find((entry) => entry.isActive);
if (active?.engine !== engine) throw new Error('opened on ' + active?.engine + ', expected ' + engine);

// backendApi's argument lists (desktop-api.js), straight to the host, and the
// host's own menu operations (Save, Refresh From Disk, close and open).
const ops = {
  updateCellBatch: (table, updates, label) => host.invoke('updateCellBatch', [table, updates, label, DEFAULT_MAX_CELL_EDIT_BYTES]),
  triggerUndo: () => host.invoke('triggerUndo', []),
  triggerRedo: () => host.invoke('triggerRedo', []),
  deleteRows: (table, ids) => host.invoke('deleteRows', [table, ids]),
  fetchTableData: (table, options) => host.invoke('fetchTableData', [table, options]),
  ping: () => host.invoke('ping', []),
  ...appOperations({
    getTableInfo: (table) => host.invoke('getTableInfo', [table]),
    insertRow: (table, data) => host.invoke('insertRow', [table, data, DEFAULT_MAX_CELL_EDIT_BYTES]),
    getImportTarget: (table) => host.invoke('getImportTarget', [table]),
    readImportSource: (p) => host.invoke('readImportSource', [p]),
    importRows: (table, rows, options) => host.invoke('importRows', [table, rows, { expectedSchemaVersion: options.expectedSchemaVersion, maxEditValueBytes: DEFAULT_MAX_CELL_EDIT_BYTES }]),
    runConsole: (sql, options) => host.invoke('runConsole', [sql, options ?? {}]),
    exportTable: (...args) => host.invoke('exportTable', args)
  }, host, { database, otherDatabase: process.env.SQLITE_EXPLORER_BENCH_OTHER_DATABASE || undefined, importSource, parseImport, mapImportRows })
};
const measure = async (label, it, fn) => {
  stats.workerMs = 0; stats.sqlMs = 0; stats.sqlMsCoarse = 0; stats.sqlCalls = 0; stats.cloneMs = 0; stats.rpc.length = 0;
  t0 = performance.now();
  await fn();
  const ms = performance.now() - t0;
  const sample = { ms };
  if (engine === 'wasm') Object.assign(sample, { workerMs: stats.workerMs, cloneMs: stats.cloneMs, ...(wrapSql ? { sqlMs: stats.sqlMs, sqlMsCoarse: stats.sqlMsCoarse, sqlCalls: stats.sqlCalls } : {}) });
  else Object.assign(sample, {
    rpcMs: sum(stats.rpc.map((x) => x.ms)), calls: stats.rpc.length,
    reqBytes: sum(stats.rpc.map((x) => x.req)), resBytes: sum(stats.rpc.map((x) => x.res))
  });
  return sample;
};
const overhead = engine === 'wasm' && wrapSql ? timingOverhead() : undefined;
const samples = await runScenario(scenario, ops, { measure, heartbeat: () => {} });
for (const s of sidecars.values()) s.child.stdin.end();
console.log(JSON.stringify({ phase: 'result', lane: 'v8-' + engine + (wrapSql ? '-timed' : ''), scenario, environment: { node: process.version, calibrationLoopMs: calibration, workerRealm: sandboxed ? 'vm context' : 'this realm' }, result: { engine, openMs, samples, ...(overhead ? { timingOverhead: overhead } : {}) } }));
process.exit(0);
