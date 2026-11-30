#!/usr/bin/env node
// replay.js inside the app's own WebKit: the qa-ipc-bench app (hidden window,
// no Dock icon, every process watched by scripts/qa/winid.swift and killed if
// it owns an on-screen window), one fresh app process per (arm, lane).
// Lanes: app-replay (in-app-page.js's replayLane: each replay.js job in a fresh
// dedicated Worker, then the page's own calibration) and app-wasm-spans (the
// bench's lane, with the calibration loop on the engine worker's thread).
// While a process runs, the WebContent process's thread priorities are sampled
// (ps -M), the pid coming from the app's own log.
//
// Arms: foreground (the bench build's default: WebKit counts the hidden page
// as visible, qa_ipc_bench.rs count_hidden_view_as_visible) and background
// (the run's config asks for backgroundPriority: the page left hidden, its
// WebContent process at RunningBoard's Background role). A run whose page
// reads a visibilityState its arm does not expect is an error.
//   node viewer/scripts/bench/replay/run-app-replay.mjs --out <dir> --traces <record dir> --fixture <test.db>
//     [--runs 5] [--arms bench,bg-text] [--lanes app-replay]
// Build the app first (run-in-app.mjs builds it; --skip-build reuses it).
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startWindowWatch, watchWindowServer } from '../window-watch.mjs';
const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const option = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };
const WT = option('--worktree', path.resolve(here, '..', '..', '..', '..'));
const viewer = path.join(WT, 'viewer');
const out = path.resolve(option('--out'));
const runs = Number(option('--runs', '5'));
const traces = option('--traces');
const fixture = option('--fixture');
const ARMS = {
  foreground: { backgroundPriority: false, visibility: 'visible' },
  background: { backgroundPriority: true, visibility: 'hidden' }
};
const arms = option('--arms', 'foreground,background').split(',');
for (const arm of arms) if (!ARMS[arm]) throw new Error('unknown arm ' + arm);
const lanes = option('--lanes', 'app-replay').split(',');
const binary = path.join(WT, 'src-tauri/target/qa-ipc-bench/debug/sqlite-explorer-desktop');
const assets = path.join(out, 'assets');
const home = path.join(out, 'home');
for (const d of [assets, home, path.join(out, 'runs'), path.join(out, 'bin')]) fs.mkdirSync(d, { recursive: true });
const log = (...a) => console.error('[app-replay]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- assets ----
const esbuild = await import(path.join(WT, 'node_modules/esbuild/lib/main.js'));
const { desktopApiPlugin } = await import(path.join(viewer, 'scripts/build.mjs'));
await esbuild.build({ entryPoints: [path.join(viewer, 'scripts/bench/in-app-page.js')], bundle: true, format: 'iife', target: 'es2020', plugins: [desktopApiPlugin], loader: { '.js': 'js', '.ts': 'ts' }, outfile: path.join(assets, 'bench.js'), logLevel: 'warning' });
fs.copyFileSync(path.join(viewer, 'scripts/bench/in-app-worker.js'), path.join(assets, 'worker.js'));
for (const f of ['replay-worker.js', 'replay.js', 'shims.js']) fs.copyFileSync(path.join(here, f), path.join(assets, f));
// The assets are served as /qa-ipc-bench-<name>; the recording's names carry the scenario.
const scenario = 'batch-10000';
for (const ext of ['trace.json', 'trace.bin', 'messages.json', 'messages.bin']) {
  const dst = path.join(assets, scenario + '.' + ext);
  if (!fs.existsSync(dst)) fs.copyFileSync(path.join(traces, scenario + '.' + ext), dst);
}
const winid = path.join(out, 'bin', 'winid');
if (!fs.existsSync(winid)) { const r = spawnSync('swiftc', ['-O', '-o', winid, path.join(WT, 'scripts/qa/winid.swift')], { encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); }
// One winid for the whole run, and WindowServer's port count checked after
// every process: a winid per poll once got WindowServer killed (window-watch.mjs).
const windowServer = watchWindowServer();
let appProcesses = 0;
const windowWatch = startWindowWatch(winid);
const windowsOf = (pid) => windowWatch.windowsOf(pid);
const all = await windowWatch.all();
const owner = all.map((l) => Number(/pid=(\d+)$/.exec(l)?.[1])).find((p) => p > 0);
if (!owner || !(await windowsOf(owner))) throw new Error('winid positive control failed');
log('winid control: ' + all.length + ' on-screen windows, control pid ' + owner);

// ---- jobs ----
const P = '/t/' + scenario;
const W = '/wt';
const urls = { [W + '/viewer-dist/web/sql-wasm.js']: './sql-wasm.js', [W + '/viewer-dist/web/worker.js']: './worker.js' };
const wasm = [W + '/viewer-dist/web/sql-wasm.wasm', './sql-wasm.wasm', 'bin'];
const f = (ext, kind) => [P + '.' + ext, './qa-ipc-bench-' + scenario + '.' + ext, kind];
const JOBS = [
  { args: ['calib'], files: [] },
  { args: ['decode'], files: [] },
  { args: ['decode'], shim: true, files: [] },
  { args: ['trace', P], files: [f('messages.json', 'text'), f('trace.json', 'text'), f('trace.bin', 'bin'), wasm] },
  { args: ['trace', P], shim: true, files: [f('messages.json', 'text'), f('trace.json', 'text'), f('trace.bin', 'bin'), wasm] },
  { args: ['worker', P], files: [f('messages.json', 'text'), f('messages.bin', 'bin'), wasm] }
].map((j) => ({ ...j, urls, worktree: W }));

function psThreads(pid) {
  const r = spawnSync('ps', ['-M', '-p', String(pid)], { encoding: 'utf8' });
  const lines = r.stdout.trim().split('\n').slice(1);
  // The process's first line carries USER and TT; its thread lines do not.
  return lines.map((l) => { const c = l.trim().split(/\s+/); const first = !/^\d+$/.test(c[0]); return { cpu: Number(first ? c[3] : c[1]), pri: parseInt(first ? c[5] : c[3], 10) }; }).filter((t) => Number.isFinite(t.pri));
}

async function appProcess(arm, lane, index) {
  const dir = path.join(out, 'runs', String(index).padStart(3, '0') + '-' + arm + '-' + lane);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const config = { assets, lane, keepBusy: true, ...(ARMS[arm].backgroundPriority ? { backgroundPriority: true } : {}) };
  if (lane === 'app-replay') config.replay = { jobs: JOBS, pageCalibration: true };
  else {
    const copy = path.join(dir, 'test.db'); fs.copyFileSync(fixture, copy); fs.chmodSync(copy, 0o644);
    Object.assign(config, { database: copy, scenario, engine: 'wasm', timedWorker: true, wrapSql: false });
  }
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config, null, 2));
  const reportPath = path.join(dir, 'report.jsonl');
  const appLogPath = path.join(dir, 'app.log');
  const appLog = fs.openSync(appLogPath, 'w');
  const load = spawnSync('sysctl', ['-n', 'vm.loadavg'], { encoding: 'utf8' }).stdout.trim();
  const child = spawn(binary, ['-NSAppSleepDisabled', 'YES'], { env: { ...process.env, SQLITE_EXPLORER_QA_IPC_BENCH_RUN: dir, HOME: home, CFFIXED_USER_HOME: home }, stdio: ['ignore', appLog, appLog] });
  let exited = null;
  child.on('exit', (code, signal) => { exited = { code, signal }; });
  const record = { arm, backgroundPriority: ARMS[arm].backgroundPriority, lane, dir, pid: child.pid, loadavg: load, windows: [], error: null, wcPids: [], psSamples: [], lastStep: null };
  const started = Date.now();
  let lastLine = Date.now();
  let seen = 0;
  let tick = 0;
  while (exited === null) {
    await sleep(100);
    if (exited !== null) break;
    const w = await windowsOf(child.pid).catch((error) => { try { child.kill('SIGKILL'); } catch {} throw error; });
    if (w) { record.windows.push(w); record.error = 'on-screen window: ' + w; try { child.kill('SIGKILL'); } catch {} break; }
    if (fs.existsSync(reportPath)) {
      const lines = fs.readFileSync(reportPath, 'utf8').split('\n').filter(Boolean);
      if (lines.length > seen) { lastLine = Date.now(); for (const l of lines.slice(seen)) { try { const p = JSON.parse(l); record.lastStep = p.step ?? p.phase; } catch {} } seen = lines.length; }
    }
    const pids = [...fs.readFileSync(appLogPath, 'utf8').matchAll(/webcontent pid (\d+)/g)].map((m) => Number(m[1])).filter((p) => p > 0);
    record.wcPids = [...new Set(pids)];
    if (++tick % 3 === 0 && record.wcPids.length) {
      const pid = record.wcPids.at(-1);
      const th = psThreads(pid);
      if (th.length) {
        const busy = th.filter((t) => t.cpu >= 20);
        record.psSamples.push({ t: Date.now() - started, step: record.lastStep, procPri: th[0].pri, busy: busy.map((t) => t.cpu + '@' + t.pri).join(' ') });
      }
    }
    if (Date.now() - lastLine > 180000) { record.error = 'stalled after ' + record.lastStep; try { child.kill('SIGKILL'); } catch {} break; }
  }
  while (exited === null) await sleep(50);
  fs.closeSync(appLog);
  spawnSync('pkill', ['-9', '-f', dir]);
  record.wallMs = Date.now() - started;
  record.exit = exited;
  record.shell = fs.readFileSync(appLogPath, 'utf8').split('\n').filter((l) => l.startsWith('qa-ipc-bench:'));
  const lines = fs.existsSync(reportPath) ? fs.readFileSync(reportPath, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return { phase: 'unparsable' }; } }) : [];
  record.result = lines.find((l) => l.phase === 'result') ?? null;
  const failure = lines.find((l) => l.phase === 'error');
  if (failure && !record.error) record.error = failure.message;
  if (!record.result && !record.error) record.error = 'no result';
  const seenVisibility = record.result ? [record.result.environment?.visibility, record.result.endVisibility] : [];
  if (record.result && !record.error && seenVisibility.some((v) => v !== ARMS[arm].visibility)) {
    record.error = 'the page read visibilityState ' + seenVisibility.join(' then ') + ', arm ' + arm + ' expects ' + ARMS[arm].visibility;
  }
  return record;
}

const recordsPath = path.join(out, 'records.jsonl');
let index = fs.existsSync(recordsPath) ? fs.readFileSync(recordsPath, 'utf8').split('\n').filter(Boolean).length : 0;
for (let r = 0; r < runs; r++) {
  const order = arms.slice(); for (let k = 0; k < r % arms.length; k++) order.push(order.shift());
  for (const arm of order) for (const lane of lanes) {
    index++;
    log('run', r + 1, '/', runs, arm, lane);
    const rec = await appProcess(arm, lane, index);
    rec.round = r;
    if (rec.error) log('  FAILED', rec.error);
    fs.appendFileSync(recordsPath, JSON.stringify(rec) + '\n');
    windowServer.check(++appProcesses);
  }
}
windowWatch.close();
log('done');
