#!/usr/bin/env node
// The in-app bench, the whole matrix in fresh processes (design 3.3, extended):
// Tauri's per-call IPC cost (U) in the real app, the app's own operations on
// both engines through their real code paths, the same operations on V8
// (v8-host.mjs) and, given an extension checkout, in the VS Code extension
// (ext-host.cjs). Writes results.json and results.md into --out.
//
//   node viewer/scripts/bench/run-in-app.mjs --fixture <test.db> --out <dir>
//     [--runs 5] [--lanes a,b] [--scenarios a,b] [--extension <checkout>]
//     [--target-dir <dir>] [--stall-ms 180000] [--poll-ms 100] [--skip-build] [--resume]
//     [--report-only] [--app-nap] [--let-idle] [--background-priority]
//     [--large-fixture <large-1gb.sqlite>]
//
// Scenarios open the fixture copy or a database built from it (scenarios.mjs
// FIXTURES): run-in-app.mjs builds those once per --out from its own copy of
// --fixture with sqlite3, never from the original, and copies --large-fixture
// into --out once (open-large clones that copy per process). Every process
// gets its own copy; a process that finished cleanly has its copies and its
// exports deleted afterwards (their sizes and sha256 stay in records.json).
//
// The page keeps its main thread turning while it waits for each timed call
// (in-app-page.js measure); --let-idle measures a hidden app left idle instead.
//
// The window is hidden, but the bench build makes WebKit count the page as
// visible (qa_ipc_bench.rs count_hidden_view_as_visible), so its WebContent
// process runs at the priority a window on screen gets. A hidden page runs at
// RunningBoard's Background role instead, 2.3-2.5x slower on the WebAssembly
// engine, so an in-app process whose page reads document.visibilityState
// "hidden" at its start or end is FAILED, never reported. --background-priority
// measures that hidden case on purpose (and then expects "hidden"). Each
// process also records its WebContent threads' priorities (ps -M, the pid from
// the app's own log): 4 is the Background role, 47 a foreground main thread.
//
// --resume keeps the processes already in <out>/records.json that finished
// without an error and runs only the rest; --report-only runs none and
// rewrites results.json and results.md from those records.
//
// macOS only (the no-window proof and the hidden app are AppKit's). Builds the
// qa-ipc-bench app (an optimised dev profile, so debug_assertions stay on: the
// feature refuses a release profile, and the updater stays off) and the page
// bundle; cargo and esbuild rebuild only what changed. Every in-app process is
// watched by scripts/qa/winid.swift for an on-screen window it owns, and fails
// if one appears; a process that stops reporting is killed and counted as a
// stall, never retried silently. One winid answers the whole run, and the run
// stops if WindowServer's port count climbs (window-watch.mjs says why).
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import crypto from 'node:crypto';
import { desktopApiPlugin } from '../build.mjs';
import { FIXTURES, SCENARIOS, importSourceText, runsOn } from './scenarios.mjs';
import { startWindowWatch, watchWindowServer } from './window-watch.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const viewer = path.resolve(here, '..', '..');
const repo = path.resolve(viewer, '..');
const argv = process.argv.slice(2);
const option = (flag, fallback) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
};
const flag = (name) => argv.includes(name);

const ALL_APP_LANES = ['ipc-small', 'ipc-large', 'app-wasm', 'app-native', 'app-wasm-spans', 'app-wasm-timed'];
const fixture = option('--fixture');
const out = option('--out');
const runs = Number(option('--runs', '5'));
const extension = option('--extension');
const lanes = option('--lanes', [...ALL_APP_LANES, 'v8-wasm', 'v8-native', 'v8-wasm-timed', ...(extension ? ['ext-wasm', 'ext-native'] : [])].join(',')).split(',');
const scenarios = option('--scenarios', Object.keys(SCENARIOS).join(',')).split(',');
const targetDir = path.resolve(option('--target-dir', path.join(repo, 'src-tauri', 'target', 'qa-ipc-bench')));
const stallMs = Number(option('--stall-ms', '180000'));
const pollMs = Number(option('--poll-ms', '100'));
// App Nap: macOS naps an app with no visible window, which is every bench
// process and never the shipped window while someone uses it. Off by default
// (NSAppSleepDisabled in the launch's argument domain); --app-nap leaves it on.
const appArgs = flag('--app-nap') ? [] : ['-NSAppSleepDisabled', 'YES'];
const backgroundPriority = flag('--background-priority');
const largeFixture = option('--large-fixture');
// What the page must read for a run to count.
const expectedVisibility = backgroundPriority ? 'hidden' : 'visible';
if (!fixture || !out) {
  console.error('usage: run-in-app.mjs --fixture <test.db> --out <dir> [--runs N] [--lanes ...] [--scenarios ...] [--extension <checkout>]');
  process.exit(2);
}
if (process.platform !== 'darwin' && lanes.some((l) => ALL_APP_LANES.includes(l))) {
  console.error('the in-app lanes are macOS only');
  process.exit(2);
}
for (const s of scenarios) if (!SCENARIOS[s]) throw new Error('unknown scenario ' + s);
if (scenarios.some((s) => SCENARIOS[s].fixture === 'large') && !largeFixture && !flag('--report-only')) {
  console.error('open-large needs --large-fixture <large-1gb.sqlite> (copied into --out first; the original is never opened)');
  process.exit(2);
}
const outDir = path.resolve(out);
const assets = path.join(outDir, 'assets');
const home = path.join(outDir, 'home');
fs.mkdirSync(assets, { recursive: true });
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(path.join(outDir, 'runs'), { recursive: true });
const log = (...a) => console.error('[bench]', ...a);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28, ...opts });
  if (r.status !== 0) throw new Error(cmd + ' ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout).slice(-2000));
  return r.stdout;
};

// ---- build ----------------------------------------------------------------

const winid = path.join(outDir, 'bin', 'winid');
function buildTools() {
  const source = path.join(repo, 'scripts', 'qa', 'winid.swift');
  if (!fs.existsSync(winid) || fs.statSync(winid).mtimeMs < fs.statSync(source).mtimeMs) {
    fs.mkdirSync(path.dirname(winid), { recursive: true });
    run('swiftc', ['-O', '-o', winid, source]);
  }
}

async function buildPage() {
  await esbuild.build({
    entryPoints: [path.join(here, 'in-app-page.js')],
    bundle: true,
    format: 'iife',
    target: 'es2020',
    plugins: [desktopApiPlugin],
    loader: { '.js': 'js', '.ts': 'ts' },
    outfile: path.join(assets, 'bench.js'),
    logLevel: 'warning'
  });
  fs.copyFileSync(path.join(here, 'in-app-worker.js'), path.join(assets, 'worker.js'));
}

const binary = path.join(targetDir, 'debug', 'sqlite-explorer-desktop');
function buildApp() {
  if (flag('--skip-build') && fs.existsSync(binary)) return;
  // The dev profile, optimised: release code generation with debug_assertions
  // on (qa-ipc-bench will not compile without them, and they keep the updater
  // from ever checking). The real asset protocol, never `tauri dev`.
  const env = {
    ...process.env,
    CARGO_TARGET_DIR: targetDir,
    CARGO_PROFILE_DEV_OPT_LEVEL: '3',
    CARGO_PROFILE_DEV_DEBUG: '0',
    CARGO_PROFILE_DEV_OVERFLOW_CHECKS: 'false',
    CARGO_PROFILE_DEV_INCREMENTAL: 'false',
    CARGO_PROFILE_DEV_CODEGEN_UNITS: '16'
  };
  const r = spawnSync('cargo', ['build', '--locked', '--features', 'tauri/custom-protocol,qa-ipc-bench'], { cwd: path.join(repo, 'src-tauri'), env, stdio: ['ignore', 'inherit', 'inherit'] });
  if (r.status !== 0) throw new Error('cargo build failed');
}

// ---- the no-window proof ----------------------------------------------------

// One winid for the run (startWindowWatch), never one per poll.
let windowWatch = null;
const windowsOf = (pid) => windowWatch.windowsOf(pid);

/** An empty answer must mean "no window", not "this query sees nothing". */
async function positiveControl() {
  windowWatch = startWindowWatch(winid);
  const all = await windowWatch.all();
  const owner = all.map((line) => Number(/pid=(\d+)$/.exec(line)?.[1])).find((pid) => pid > 0 && pid !== process.pid);
  if (!owner) throw new Error('winid sees no on-screen window at all (screen locked or no WindowServer access): the no-window proof would be vacuous');
  if (!(await windowsOf(owner))) throw new Error('winid --pid ' + owner + ' missed a window --all lists');
  return { windowsOnScreen: all.length, controlPid: owner };
}

// ---- one process ------------------------------------------------------------

/**
 * One `ps -M` sample of the WebContent process: its main thread's priority and
 * those of the threads busy at that moment (20% CPU or more).
 */
function webContentSample(pid) {
  const r = spawnSync('ps', ['-M', '-p', String(pid)], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const threads = r.stdout.trim().split('\n').slice(1).map((line) => {
    // The process's first line carries USER and TT; its thread lines do not.
    const c = line.trim().split(/\s+/);
    const first = !/^\d+$/.test(c[0]);
    return { cpu: Number(first ? c[3] : c[1]), priority: parseInt(first ? c[5] : c[3], 10) };
  }).filter((t) => Number.isFinite(t.priority));
  if (!threads.length) return null;
  return { main: threads[0].priority, busy: threads.filter((t) => t.cpu >= 20).map((t) => t.priority) };
}

function childrenOf(pid) {
  const r = spawnSync('pgrep', ['-lP', String(pid)], { encoding: 'utf8' });
  return r.stdout.trim().split('\n').filter(Boolean);
}

/** A report line; one that does not parse is kept and named, never fatal. */
function parseLine(line) {
  try {
    return JSON.parse(line);
  } catch (error) {
    return { phase: 'unparsable', text: line.slice(0, 400), error: error.message };
  }
}

// ---- fixtures ---------------------------------------------------------------

const fixtures = path.join(outDir, 'fixtures');
const fixtureFile = { test: 'test.db', unique: 'unique.db', norowid: 'norowid.db', rows100k: 'rows100k.db', import: 'import.db', large: 'large-1gb.sqlite', fts4: 'fts4.db' };
const importFile = (format) => path.join(fixtures, 'import-100000.' + format);
let fixtureFacts = {};

function sqlite(db, sql) {
  return run('sqlite3', ['-bail', db, sql]);
}

/** A copy of stress_test named `name`: its own CREATE TABLE (plus `suffix`), its rows, its indexes renamed. */
function copyStressTest(db, name, { suffix = '', unique = null } = {}) {
  const create = sqlite(db, "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'stress_test'").trim();
  if (!create.startsWith('CREATE TABLE stress_test (')) throw new Error('unexpected stress_test schema: ' + create.slice(0, 80));
  const indexes = sqlite(db, "SELECT sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'stress_test' AND sql IS NOT NULL ORDER BY name").trim().split('\n').filter(Boolean);
  const statements = ['BEGIN', create.replace('CREATE TABLE stress_test (', 'CREATE TABLE ' + name + ' (') + suffix, 'INSERT INTO ' + name + ' SELECT * FROM stress_test'];
  if (unique) statements.push('UPDATE ' + name + ' SET ' + unique + ' = ' + unique + " || '-' || id");
  for (const index of indexes) {
    const m = /^CREATE INDEX (idx_stress_\w+) ON stress_test\((\w+)\)$/.exec(index);
    if (!m) throw new Error('unexpected index: ' + index);
    const indexName = m[1].replace('idx_stress_', 'idx_' + name + '_');
    statements.push((m[2] === unique ? 'CREATE UNIQUE INDEX ' : 'CREATE INDEX ') + indexName + ' ON ' + name + '(' + m[2] + ')');
  }
  statements.push('COMMIT');
  sqlite(db, statements.join(';\n') + ';');
}

/**
 * The databases the selected scenarios open, built from this run's own copy
 * of --fixture (fixtures/test.db) with sqlite3, deterministically; kept when
 * already there, so a --resume measures the same files.
 */
function buildFixtures() {
  fs.mkdirSync(fixtures, { recursive: true });
  const needed = new Set(scenarios.map((s) => SCENARIOS[s].fixture ?? 'test'));
  const base = path.join(fixtures, fixtureFile.test);
  if (!fs.existsSync(base)) {
    fs.copyFileSync(fixture, base);
    fs.chmodSync(base, 0o644);
  }
  const derive = (key, build) => {
    const target = path.join(fixtures, fixtureFile[key]);
    if (!needed.has(key) || fs.existsSync(target)) return;
    const temp = target + '.building';
    fs.rmSync(temp, { force: true });
    fs.copyFileSync(base, temp);
    build(temp);
    sqlite(temp, 'PRAGMA integrity_check');
    fs.renameSync(temp, target);
  };
  derive('unique', (db) => copyStressTest(db, 'stress_unique', { unique: 'col_status_50' }));
  derive('norowid', (db) => copyStressTest(db, 'stress_norowid', { suffix: ' WITHOUT ROWID' }));
  derive('rows100k', (db) => {
    const columns = sqlite(db, "SELECT name FROM pragma_table_info('stress_test') WHERE name <> 'id' ORDER BY cid").trim().split('\n');
    const list = columns.join(', ');
    // Rows 15,001-100,000 copy rows 1-15,000 in turn; ids are assigned in that order.
    sqlite(db, 'WITH RECURSIVE k(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM k WHERE n < 5) ' +
      'INSERT INTO stress_test (' + list + ') SELECT ' + columns.map((c) => 's.' + c).join(', ') + ' FROM k JOIN stress_test AS s ORDER BY k.n, s.id LIMIT 85000;');
  });
  derive('fts4', (db) => sqlite(db, 'CREATE VIRTUAL TABLE docs USING fts4(body); INSERT INTO docs (body) SELECT col_text_01 FROM stress_test ORDER BY id LIMIT 2000;'));
  derive('import', (db) => sqlite(db, [
    'BEGIN',
    'CREATE TABLE import_target (id INTEGER PRIMARY KEY, col_text_01 TEXT, col_text_02 TEXT, col_int_06 INTEGER, col_real_11 REAL, col_status_50 TEXT)',
    'CREATE INDEX idx_import_target_col_text_02 ON import_target(col_text_02)',
    'CREATE INDEX idx_import_target_col_int_06 ON import_target(col_int_06)',
    'CREATE INDEX idx_import_target_col_status ON import_target(col_status_50)',
    'COMMIT'
  ].join(';\n') + ';'));
  if (needed.has('large')) {
    const target = path.join(fixtures, fixtureFile.large);
    const size = fs.statSync(largeFixture).size;
    if (!fs.existsSync(target) || fs.statSync(target).size !== size) {
      // A byte copy, never a clone of the original: nothing here shares its blocks.
      fs.rmSync(target, { force: true });
      fs.copyFileSync(largeFixture, target + '.copying');
      fs.chmodSync(target + '.copying', 0o644);
      fs.renameSync(target + '.copying', target);
    }
  }
  for (const format of ['csv', 'json']) {
    if (scenarios.some((s) => SCENARIOS[s].kind === 'import' && SCENARIOS[s].format === format) && !fs.existsSync(importFile(format))) {
      fs.writeFileSync(importFile(format), importSourceText(format, 100000));
    }
  }
  const facts = { sqlite3: run('sqlite3', ['--version']).trim().split(' ').slice(0, 2).join(' ') };
  for (const key of needed) {
    const file = path.join(fixtures, fixtureFile[key]);
    facts[key] = { file: fixtureFile[key], bytes: fs.statSync(file).size, description: FIXTURES[key] };
    if (key === 'large') continue;
    // The row counts the scenarios rely on, read back from the built file.
    for (const table of ['stress_test', 'stress_unique', 'stress_norowid', 'import_target']) {
      if (sqlite(file, "SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND name = '" + table + "'").trim() !== '1') continue;
      (facts[key].rows ??= {})[table] = Number(sqlite(file, 'SELECT count(*) FROM ' + table).trim());
    }
  }
  for (const format of ['csv', 'json']) if (fs.existsSync(importFile(format))) facts['import-' + format] = { file: path.basename(importFile(format)), bytes: fs.statSync(importFile(format)).size };
  return facts;
}

/** This process's own copy of its scenario's database (the large one cloned, the rest copied). */
function freshCopy(dir, scenario) {
  const key = SCENARIOS[scenario]?.fixture ?? 'test';
  const copy = path.join(dir, key === 'large' ? fixtureFile.large : 'test.db');
  // APFS clone for the 1.4 GB file (copy-on-write: a write lands in the clone
  // only); a byte copy for the rest, as every earlier matrix made.
  fs.copyFileSync(path.join(fixtures, fixtureFile[key]), copy, key === 'large' ? fs.constants.COPYFILE_FICLONE : 0);
  fs.chmodSync(copy, 0o644);
  return copy;
}

/** A scenario that opens one database beside another (scenarios.mjs otherDatabase): a second copy of the test fixture, other.db. */
function otherCopy(dir, scenario) {
  const other = SCENARIOS[scenario]?.otherDatabase;
  if (other !== true && other !== 'fixture') return null;
  const copy = path.join(dir, 'other.db');
  // true: the test fixture beside the scenario's database; 'fixture': a copy of
  // the scenario's own fixture, opened for the first time beside it.
  const source = other === 'fixture' ? fixtureFile[SCENARIOS[scenario].fixture ?? 'test'] : fixtureFile.test;
  fs.copyFileSync(path.join(fixtures, source), copy);
  fs.chmodSync(copy, 0o644);
  return copy;
}

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** What a process left in its folder: its exports (sizes, hashes); copies removed when it finished cleanly. */
function settleOutputs(record) {
  const exportsDir = path.join(record.dir, 'exports');
  if (fs.existsSync(exportsDir)) {
    record.exports = fs.readdirSync(exportsDir).filter((n) => !n.startsWith('.')).map((name) => {
      const file = path.join(exportsDir, name);
      return { name, bytes: fs.statSync(file).size, sha256: sha256(file) };
    });
    const leftovers = fs.readdirSync(exportsDir).filter((n) => n.startsWith('.'));
    if (leftovers.length) record.exportLeftovers = leftovers;
  }
  if (record.error) return;
  fs.rmSync(exportsDir, { recursive: true, force: true });
  for (const name of [fixtureFile.large, 'test.db', 'test.db-journal', 'test.db-wal', 'test.db-shm', 'other.db', 'other.db-journal', 'other.db-wal', 'other.db-shm']) fs.rmSync(path.join(record.dir, name), { force: true });
}

async function appProcess(lane, scenario, index) {
  const dir = path.join(outDir, 'runs', String(index).padStart(3, '0') + '-' + lane + (scenario ? '-' + scenario : ''));
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const ops = lane.startsWith('app-');
  if (ops) fs.mkdirSync(path.join(dir, 'exports'));
  const source = ops ? SCENARIOS[scenario].format && SCENARIOS[scenario].kind === 'import' ? fs.realpathSync(importFile(SCENARIOS[scenario].format)) : null : null;
  const config = {
    assets,
    lane,
    ...(ops ? {
      database: freshCopy(dir, scenario), scenario, engine: lane === 'app-native' ? 'native' : 'wasm',
      ...(otherCopy(dir, scenario) ? { otherDatabase: path.join(dir, 'other.db') } : {}),
      // Every save panel answers into this folder; the import source is granted (qa_ipc_bench.rs).
      saveDir: path.join(dir, 'exports'),
      ...(source ? { importSource: source } : {}),
      // spans: the in-worker time alone; timed: plus every sql.js call.
      timedWorker: lane === 'app-wasm-timed' || lane === 'app-wasm-spans',
      wrapSql: lane === 'app-wasm-timed',
      keepBusy: !flag('--let-idle')
    } : {}),
    ...(backgroundPriority ? { backgroundPriority: true } : {})
  };
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config, null, 2));
  const reportPath = path.join(dir, 'report.jsonl');
  const appLog = fs.openSync(path.join(dir, 'app.log'), 'w');
  const started = Date.now();
  // HOME and CFFIXED_USER_HOME point every per-user path the app or WebKit
  // would write (Application Support, Caches, WebKit) into this run's folder.
  const child = spawn(binary, appArgs, {
    env: { ...process.env, SQLITE_EXPLORER_QA_IPC_BENCH_RUN: dir, HOME: home, CFFIXED_USER_HOME: home },
    stdio: ['ignore', appLog, appLog]
  });
  let exited = null;
  child.on('exit', (code, signal) => { exited = { code, signal }; });
  const record = { lane, scenario: scenario ?? null, dir, pid: child.pid, backgroundPriority, lines: [], windows: [], children: null, stall: false, error: null };
  const appLogPath = path.join(dir, 'app.log');
  let webContentPid = null;
  const webContent = [];
  let tick = 0;
  let seen = 0;
  let lastLineAt = Date.now();
  const kill = () => { try { child.kill('SIGKILL'); } catch {} };
  while (exited === null) {
    await sleep(pollMs);
    if (exited !== null) break;
    // A watch that fails takes the app down with it: never an app left unwatched.
    const windows = await windowsOf(child.pid).catch((error) => { kill(); throw error; });
    if (windows) {
      record.windows.push(windows);
      record.error = 'the bench process owns an on-screen window: ' + windows;
      kill();
      break;
    }
    if (fs.existsSync(reportPath)) {
      const lines = fs.readFileSync(reportPath, 'utf8').split('\n').filter(Boolean);
      for (const line of lines.slice(seen)) {
        const parsed = parseLine(line);
        record.lines.push(parsed);
        lastLineAt = Date.now();
        if (parsed.phase === 'opened') record.children = childrenOf(child.pid);
      }
      seen = lines.length;
    }
    // The WebContent process's priorities, every third poll once its pid is logged.
    if (++tick % 3 === 0) {
      webContentPid ??= Number(/qa-ipc-bench: webcontent pid (\d+)/.exec(fs.readFileSync(appLogPath, 'utf8'))?.[1]) || null;
      const sample = webContentPid ? webContentSample(webContentPid) : null;
      if (sample) webContent.push(sample);
    }
    if (Date.now() - lastLineAt > stallMs) {
      record.stall = true;
      record.error = 'stalled: no report line for ' + stallMs + ' ms after "' + (record.lines.at(-1)?.step ?? record.lines.at(-1)?.phase ?? 'launch') + '"';
      kill();
      break;
    }
  }
  while (exited === null) await sleep(50);
  fs.closeSync(appLog);
  if (fs.existsSync(reportPath)) {
    const lines = fs.readFileSync(reportPath, 'utf8').split('\n').filter(Boolean);
    for (const line of lines.slice(seen)) record.lines.push(parseLine(line));
  }
  // What the bench build says it set (or could not) to keep the hidden page awake.
  record.shell = fs.readFileSync(path.join(dir, 'app.log'), 'utf8').split('\n').filter((l) => l.startsWith('qa-ipc-bench:'));
  // A sidecar outliving a killed shell ends on stdin EOF; make sure.
  spawnSync('pkill', ['-9', '-f', dir]);
  record.wallMs = Date.now() - started;
  record.exit = exited;
  const result = record.lines.find((l) => l.phase === 'result');
  const failure = record.lines.find((l) => l.phase === 'error');
  if (failure && !record.error) record.error = failure.message;
  if (!result && !record.error) record.error = 'exited ' + JSON.stringify(exited) + ' without a result';
  record.result = result ?? null;
  const busy = webContent.flatMap((s) => s.busy);
  record.webContent = {
    pid: webContentPid,
    samples: webContent.length,
    mainPriority: median(webContent.map((s) => s.main)),
    busyPriority: median(busy),
    busyPriorityRange: busy.length ? [Math.min(...busy), Math.max(...busy)] : null
  };
  // A page WebKit treats as hidden runs at background priority: refused unless
  // the run asked for exactly that.
  if (result && !record.error) {
    const seenVisibility = [result.environment?.visibility, result.endVisibility];
    if (seenVisibility.some((v) => v !== expectedVisibility)) {
      record.error = 'the page read visibilityState ' + seenVisibility.join(' then ') + ', expected ' + expectedVisibility +
        (backgroundPriority ? '' : ' (foreground priority; --background-priority measures the hidden case)');
    }
  }
  settleOutputs(record);
  return record;
}

function nodeProcess(lane, scenario, index) {
  const dir = path.join(outDir, 'runs', String(index).padStart(3, '0') + '-' + lane + '-' + scenario);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const database = freshCopy(dir, scenario);
  const otherDatabase = otherCopy(dir, scenario) ?? '';
  fs.mkdirSync(path.join(dir, 'exports'));
  const kind = SCENARIOS[scenario];
  const source = kind.kind === 'import' ? fs.realpathSync(importFile(kind.format)) : '';
  const [side, engine, variant] = lane.split('-');
  const tsx = path.join(repo, 'node_modules', '.bin', 'tsx');
  const [script, cwd] = side === 'v8' ? [path.join(here, 'v8-host.mjs'), viewer] : [path.join(here, 'ext-host.cjs'), extension];
  const started = Date.now();
  const r = spawnSync(tsx, [script, engine, scenario, database], { cwd, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 30 * 60 * 1000, env: { ...process.env, SQLITE_EXPLORER_EXTENSION: extension ?? '', SQLITE_EXPLORER_BENCH_WRAP_SQL: variant === 'timed' ? '1' : '0', SQLITE_EXPLORER_BENCH_SAVE_DIR: path.join(dir, 'exports'), SQLITE_EXPLORER_BENCH_IMPORT_SOURCE: source, SQLITE_EXPLORER_BENCH_OTHER_DATABASE: otherDatabase } });
  fs.writeFileSync(path.join(dir, 'stderr.log'), r.stderr ?? '');
  const line = (r.stdout ?? '').trim().split('\n').reverse().find((l) => l.startsWith('{'));
  const record = { lane, scenario, dir, stall: r.error?.code === 'ETIMEDOUT', wallMs: Date.now() - started, error: null, result: null };
  try { record.result = line ? JSON.parse(line) : null; } catch (e) { record.error = 'unparsable result: ' + e.message; }
  if (!record.result && !record.error) record.error = 'exit ' + r.status + ': ' + (r.stderr ?? '').slice(-600);
  settleOutputs(record);
  return record;
}

// ---- statistics ---------------------------------------------------------------

const median = (xs) => {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (s.length === 0) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const spread = (xs) => {
  const s = xs.filter((x) => Number.isFinite(x));
  return s.length ? [Math.min(...s), Math.max(...s)] : null;
};
const round = (x, d = 1) => (x === null || x === undefined ? null : Math.round(x * 10 ** d) / 10 ** d);
/** Median of per-process medians, with the spread of those medians. */
const summary = (perProcess) => ({ median: round(median(perProcess), 2), spread: spread(perProcess)?.map((x) => round(x, 2)) ?? null, n: perProcess.filter(Number.isFinite).length });

function opsSummary(records) {
  const table = {};
  for (const r of records) {
    if (!r.result?.result?.samples) continue;
    const key = r.lane + '|' + r.scenario;
    const entry = (table[key] ??= { lane: r.lane, scenario: r.scenario, open: [], phases: {}, facts: {} });
    entry.open.push(r.result.result.openMs);
    for (const [phase, samples] of Object.entries(r.result.result.samples)) {
      // What the step answered (rows, bytes), from the first process's last warm sample.
      entry.facts[phase] ??= samples.filter((s) => !s.cold).at(-1)?.facts ?? null;
      const p = (entry.phases[phase] ??= { ms: [], cold: [], rpcMs: [], calls: [], workerMs: [], sqlMs: [], sqlMsCoarse: [], sqlCalls: [], resBytes: [], reqBytes: [] });
      const warm = samples.filter((s) => !s.cold);
      p.ms.push(median(warm.map((s) => s.ms)));
      p.cold.push(median(samples.filter((s) => s.cold).map((s) => s.ms)));
      for (const field of ['rpcMs', 'calls', 'workerMs', 'sqlMs', 'sqlMsCoarse', 'sqlCalls', 'resBytes', 'reqBytes']) {
        if (warm.some((s) => s[field] !== undefined)) p[field].push(median(warm.map((s) => s[field])));
      }
    }
  }
  for (const entry of Object.values(table)) {
    if (!Object.values(entry.facts).some(Boolean)) delete entry.facts;
    entry.open = summary(entry.open);
    for (const [phase, p] of Object.entries(entry.phases)) {
      entry.phases[phase] = Object.fromEntries(Object.entries(p).filter(([, v]) => v.length).map(([k, v]) => [k, summary(v)]));
    }
  }
  return table;
}

function ipcSummary(records) {
  const small = records.filter((r) => r.lane === 'ipc-small' && r.result).map((r) => r.result.result);
  const large = records.filter((r) => r.lane === 'ipc-large' && r.result).map((r) => r.result.result);
  const out = {};
  if (small.length) {
    out.small = {
      rawRoundTripMs: summary(small.map((s) => s.rawMeanMs)),
      jsonRoundTripMs: summary(small.map((s) => s.jsonMeanMs)),
      rawMedianBlockMs: summary(small.map((s) => median(s.rawBlockMeansMs))),
      jsonMedianBlockMs: summary(small.map((s) => median(s.jsonBlockMeansMs)))
    };
    // Design 3.1's windowless-WKWebView transit for the same small POST [M there].
    out.webkitTransitMs = 0.116;
    out.U = summary(small.map((s) => s.rawMeanMs - 0.116));
    out.U_json = summary(small.map((s) => s.jsonMeanMs - 0.116));
  }
  if (large.length) {
    out.large = {};
    for (const size of Object.keys(large[0])) {
      out.large[size] = {};
      for (const kind of Object.keys(large[0][size].samples)) {
        out.large[size][kind] = summary(large.map((l) => median(l[size].samples[kind])));
      }
      out.large[size].jsonRequestBodyBytes = large[0][size].jsonRequestBodyBytes;
    }
  }
  return out;
}

function environmentSummary(records) {
  const envs = records.map((r) => r.result?.environment).filter(Boolean);
  const app = records.filter((r) => r.lane.startsWith('app-') || r.lane.startsWith('ipc-')).map((r) => r.result?.environment).filter(Boolean);
  return {
    appVisibility: [...new Set(app.map((e) => e.visibility))],
    appEndVisibility: [...new Set(records.map((r) => r.result?.endVisibility).filter(Boolean))],
    appClockGrainMs: [...new Set(app.map((e) => e.clockGrainMs))],
    appWorkerClockGrainMs: [...new Set(records.map((r) => r.result?.result?.workerClockGrainMs).filter((x) => x !== undefined))],
    appTimeout0Ms: summary(app.map((e) => e.timeout0Ms)),
    appCalibrationLoopMs: summary(app.map((e) => e.calibrationLoopMs)),
    v8CalibrationLoopMs: summary(records.filter((r) => r.lane.startsWith('v8-')).map((r) => r.result?.environment?.calibrationLoopMs)),
    // The same loop on the engine worker's own thread (spans and timed lanes),
    // before the scenario: its first call, then the median of nine more.
    appWorkerCalibrationFirstMs: summary(records.map((r) => r.result?.result?.workerCalibration?.before?.first)),
    appWorkerCalibrationWarmMs: summary(records.map((r) => { const more = r.result?.result?.workerCalibration?.before?.more; return more ? median(more) : undefined; })),
    // ps -M on the WebContent process, per in-app process: 4 is RunningBoard's
    // Background role, 47 a foreground main thread.
    webContentMainThreadPriority: summary(records.map((r) => r.webContent?.mainPriority)),
    webContentBusyThreadPriority: summary(records.map((r) => r.webContent?.busyPriority)),
    webContentSampledProcesses: records.filter((r) => r.webContent?.samples > 0).length,
    crossOriginIsolated: [...new Set(app.map((e) => e.crossOriginIsolated))],
    loadAverage1mAtStart: summary(records.map((r) => r.loadAverage1m)),
    cpus: run('sysctl', ['-n', 'hw.ncpu']).trim(),
    userAgent: app[0]?.userAgent ?? null,
    node: envs.find((e) => e.node)?.node ?? null
  };
}

// ---- report -----------------------------------------------------------------

const fmt = (s) => (s && s.median !== null ? s.median.toFixed(s.median < 10 ? 3 : 1) + (s.spread && s.n > 1 ? ' [' + s.spread.map((x) => x.toFixed(x < 10 ? 3 : 1)).join('–') + ']' : '') : '—');

function markdown(results) {
  const lines = ['# In-app bench', '', 'Generated by viewer/scripts/bench/run-in-app.mjs at ' + results.generatedAt + ' (' + results.machine + ').',
    'Medians across fresh processes of each process\'s warm median, [min–max of those per-process medians]; n = processes. Times in ms.',
    'In-app conditions: page main thread ' + results.conditions.mainThread + '; App Nap ' + results.conditions.appNap + '; ' + results.conditions.window + '.', ''];
  const ipc = results.ipc;
  if (ipc.small) {
    lines.push('## Tauri IPC, small calls', '', '| | round trip | median 200-call block |', '|---|---|---|',
      '| qa_ipc_echo (raw bytes) | ' + fmt(ipc.small.rawRoundTripMs) + ' | ' + fmt(ipc.small.rawMedianBlockMs) + ' |',
      '| qa_ipc_json_echo (JSON string) | ' + fmt(ipc.small.jsonRoundTripMs) + ' | ' + fmt(ipc.small.jsonMedianBlockMs) + ' |', '',
      '**U** (raw round trip − ' + ipc.webkitTransitMs + ' ms WebKit transit, design 3.1) = ' + fmt(ipc.U) + ' ms; the JSON command minus the same transit = ' + fmt(ipc.U_json) + ' ms.', '');
  }
  if (ipc.large) {
    lines.push('## Tauri IPC, large payloads (one call)', '', '| size | raw up | raw down | JSON up | JSON down | JSON request body |', '|---|---|---|---|---|---|');
    for (const [size, k] of Object.entries(ipc.large)) lines.push('| ' + size + ' | ' + fmt(k['raw-up']) + ' | ' + fmt(k['raw-down']) + ' | ' + fmt(k['json-up']) + ' | ' + fmt(k['json-down']) + ' | ' + k.jsonRequestBodyBytes + ' B |');
    lines.push('');
  }
  const ops = results.ops;
  const laneOrder = ['app-native', 'app-wasm', 'v8-native', 'v8-wasm', 'ext-native', 'ext-wasm'].filter((l) => Object.values(ops).some((e) => e.lane === l));
  if (laneOrder.length) {
    lines.push('## Operations, warm (call to answer)', '', '| scenario | phase | ' + laneOrder.join(' | ') + ' |', '|---|---|' + laneOrder.map(() => '---').join('|') + '|');
    for (const scenario of results.scenarios) {
      const phases = [...new Set(laneOrder.flatMap((l) => Object.keys(ops[l + '|' + scenario]?.phases ?? {})))];
      for (const phase of phases) lines.push('| ' + scenario + ' | ' + phase + ' | ' + laneOrder.map((l) => fmt(ops[l + '|' + scenario]?.phases[phase]?.ms)).join(' | ') + ' |');
      lines.push('| ' + scenario + ' | open | ' + laneOrder.map((l) => fmt(ops[l + '|' + scenario]?.open)).join(' | ') + ' |');
    }
    lines.push('', '## Operations, cold (the first iteration in a fresh process)', '', '| scenario | phase | ' + laneOrder.join(' | ') + ' |', '|---|---|' + laneOrder.map(() => '---').join('|') + '|');
    for (const scenario of results.scenarios) {
      const phases = [...new Set(laneOrder.flatMap((l) => Object.keys(ops[l + '|' + scenario]?.phases ?? {})))];
      for (const phase of phases) lines.push('| ' + scenario + ' | ' + phase + ' | ' + laneOrder.map((l) => fmt(ops[l + '|' + scenario]?.phases[phase]?.cold)).join(' | ') + ' |');
    }
    const ping = laneOrder.filter((l) => ops[l + '|ping-2000']);
    if (ping.length) {
      lines.push('', '## Smallest call through each engine (ping, per call)', '', '| ' + ping.join(' | ') + ' |', '|' + ping.map(() => '---').join('|') + '|',
        '| ' + ping.map((l) => { const s = ops[l + '|ping-2000'].phases['ping x200']?.ms; return s ? fmt({ median: s.median / 200, spread: s.spread?.map((x) => x / 200), n: s.n }) : '—'; }).join(' | ') + ' |');
    }
    lines.push('', '## Native: time inside native_rpc (app) against the pipe (V8 harness)', '', '| scenario | phase | app rpc ms | V8 rpc ms | app − V8 (shell + Tauri) | calls | request B | answer B |', '|---|---|---|---|---|---|---|---|');
    for (const scenario of results.scenarios) {
      const app = ops['app-native|' + scenario]?.phases ?? {};
      const v8 = ops['v8-native|' + scenario]?.phases ?? {};
      for (const phase of Object.keys(app)) {
        const a = app[phase].rpcMs?.median, b = v8[phase]?.rpcMs?.median;
        lines.push('| ' + scenario + ' | ' + phase + ' | ' + fmt(app[phase].rpcMs) + ' | ' + fmt(v8[phase]?.rpcMs) + ' | ' + (a != null && b != null ? (a - b).toFixed(1) : '—') + ' | ' + fmt(app[phase].calls) + ' | ' + fmt(app[phase].reqBytes) + ' | ' + fmt(app[phase].resBytes) + ' |');
      }
    }
    lines.push('', '## WebAssembly engine: JavaScriptCore (app) against V8 (harness)', '',
      'In-worker: whole-message spans only (no per-call wrapper). sql.js: the timed lanes\' per-call sum, point estimate with half the wrapper\'s measured cost (timed in-worker − spans in-worker) taken out, [range: all of it to none]; the V8 sum on a 1 ms clock in brackets checks the coarse in-app clock. JS = in-worker − sql.js.', '', '| scenario | phase | app wall | V8 wall | j total | app in-worker | V8 in-worker | j in-worker | sql.js calls | wrapper app / V8 | app sql.js | V8 sql.js (1 ms clock) | j sql.js | app JS | V8 JS (W) | j JS [range] |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
    const c = (x) => (x === null || x === undefined ? '—' : x);
    const rg = (p, r) => c(p) + (r ? ' [' + r.join('–') + ']' : '');
    for (const row of results.j) lines.push('| ' + [row.scenario, row.phase, row.appWall, row.v8Wall, row.jTotal, row.appWorker, row.v8Worker, row.jWorker, row.appCalls, c(row.appWrapper) + ' / ' + c(row.v8Wrapper), rg(row.appSql, row.appSqlRange), rg(row.v8Sql, row.v8SqlRange) + ' (' + c(row.v8SqlCoarse) + ')', row.jSql, rg(row.appJs, row.appJsRange), rg(row.v8Js, row.v8JsRange), rg(row.jJs, row.jJsRange)].map(c).join(' | ') + ' |');
    if (results.projection.length) {
      lines.push('', '## Projection for the split (design 5.2 redone)', '',
        'projected = E + I + calls × U + H + W, where E and I are the design\'s (cited, not re-measured; rows marked model are linear scalings), U is this run\'s, H is the app\'s main-thread share (spans lane: wall − in-worker; design 5.2 has no such term), W is worker.js\'s own JavaScript measured in JavaScriptCore now (its range from the split above), and the budget columns put min(W, j × the step 3b target) in place of W (35 ms at 10,000 cells and 8 ms for the grid page are the design\'s; 17.5 and 350 are scaled). The bar is the extension\'s native facade, re-measured here (no VS Code host or webview hop in it).', '',
        '| scenario | phase | E (basis) | calls | H | W JSC [range] | j JS | projected | with 3b budget | engine side (no H) | engine side, 3b budget | extension native | extension wasm | desktop native now | verdict | with budget | engine side | engine side, budget |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
      for (const p of results.projection) lines.push('| ' + [p.scenario, p.phase, p.E.join('–') + ' (' + p.basis + ')', p.calls.join('–'), p.H, rg(p.W_jsc, p.W_jscRange), p.j, p.projected.join('–'), p.projectedWithBudget?.join('–'), p.engineSide.join('–'), p.engineSideWithBudget?.join('–'), p.extensionNative, p.extensionWasm, p.desktopNativeNow, p.verdict, p.verdictWithBudget, p.engineSideVerdict, p.engineSideVerdictWithBudget].map(c).join(' | ') + ' |');
    }
  }
  if (results.verdicts?.length) {
    lines.push('', '## Acceptance: the app against the extension, same engine', '',
      "Bar: the app's median at or under the extension's same-engine median (warm medians, open is each process's first open). The extension is driven at its facade (no VS Code host or webview hop), the app call to answer through its real host, bridge and engine.", '',
      '| scenario | phase | engine | app | extension | verdict |', '|---|---|---|---|---|---|');
    for (const v of results.verdicts) lines.push('| ' + [v.scenario, v.phase, v.engine, fmt(v.app), v.extension ? fmt(v.extension) : '—', v.verdict].join(' | ') + ' |');
    const notes = [...new Set(results.verdicts.filter((v) => v.note).map((v) => v.scenario + ' ' + v.phase + ': ' + v.note))];
    if (notes.length) lines.push('', ...notes.map((n) => '- ' + n));
  }
  const factRows = [];
  for (const scenario of results.scenarios) {
    const lanesWithFacts = Object.values(results.ops).filter((e) => e.scenario === scenario && e.facts);
    const phases = [...new Set(lanesWithFacts.flatMap((e) => Object.keys(e.facts)))];
    for (const phase of phases) {
      const cells = lanesWithFacts.filter((e) => e.facts[phase]).map((e) => e.lane + ' ' + JSON.stringify(e.facts[phase]).replace(/\|/g, '/'));
      if (cells.length) factRows.push('| ' + scenario + ' | ' + phase + ' | ' + cells.join('; ') + ' |');
    }
  }
  if (factRows.length) lines.push('', '## What each step answered (first process, last warm sample)', '', '| scenario | phase | per lane |', '|---|---|---|', ...factRows);
  const exportRows = Object.entries(results.exports ?? {}).map(([key, files]) => '| ' + key.replace('|', ' | ') + ' | ' + files.map((f) => f.name + ' ' + f.bytes + ' B sha256 ' + f.sha256.slice(0, 12)).join('; ') + ' |');
  if (exportRows.length) lines.push('', '## Exported files', '', '| lane | scenario | files |', '|---|---|---|', ...exportRows.sort());
  if (results.fixtures && Object.keys(results.fixtures).length) {
    lines.push('', '## Fixtures', '', 'Built by run-in-app.mjs from this run\'s copy of the fixture with ' + (results.fixtures.sqlite3 ?? 'sqlite3') + '; every process opens its own copy.', '');
    for (const [key, f] of Object.entries(results.fixtures)) if (key !== 'sqlite3') lines.push('- ' + key + ': ' + f.file + ', ' + f.bytes + ' B' + (f.rows ? ', rows ' + JSON.stringify(f.rows) : '') + (f.description ? '. ' + f.description : ''));
  }
  const scenarioNotes = Object.entries(results.scenarioNotes ?? {});
  if (scenarioNotes.length) {
    lines.push('', '## Lanes a scenario does not run', '');
    for (const [s, n] of scenarioNotes) lines.push('- ' + s + ': ' + [n.extension ? 'no extension lanes (' + n.extension + ')' : null, n.engines ? 'engines ' + n.engines.join(', ') + ' only' : null].filter(Boolean).join('; '));
  }
  lines.push('', '## Environment and stalls', '', '```', JSON.stringify(results.environment, null, 2), '```', '',
    'Processes: ' + results.processes.total + ', failed: ' + results.processes.failed.length + ', stalls: ' + results.processes.stalls.length + ', on-screen windows: ' + results.processes.windows.length + '.');
  for (const f of results.processes.failed) lines.push('- ' + f.lane + ' ' + (f.scenario ?? '') + ': ' + f.error);
  return lines.join('\n') + '\n';
}

/**
 * The WebAssembly engine on both engines, split. In-worker times come from the
 * lanes that time only whole messages (app-wasm-spans, v8-wasm), so they carry
 * no per-call wrapper. The sql.js sums come from the lanes that also time every
 * sql.js call (app-wasm-timed, v8-wasm-timed); `wrapper` is what that per-call
 * timing added to the in-worker time, and up to all of it can sit inside the
 * sql.js sum, so sql.js is reported as its point estimate (half of the wrapper
 * taken out) with a range, and worker.js's own JavaScript (W) as the rest.
 */
function split(ops, side, scenario, phase) {
  const clean = ops[(side === 'app' ? 'app-wasm-spans' : 'v8-wasm') + '|' + scenario]?.phases[phase];
  const timed = ops[(side === 'app' ? 'app-wasm-timed' : 'v8-wasm-timed') + '|' + scenario]?.phases[phase];
  const worker = clean?.workerMs?.median ?? null;
  const sqlRaw = timed?.sqlMs?.median ?? null;
  const timedWorker = timed?.workerMs?.median ?? null;
  if (worker === null || sqlRaw === null || timedWorker === null) return { worker, wall: clean?.ms?.median ?? null };
  const wrapper = Math.max(0, timedWorker - worker);
  const sql = [Math.max(0, sqlRaw - wrapper), sqlRaw];
  const sqlPoint = Math.max(0, sqlRaw - wrapper / 2);
  return {
    wall: clean.ms.median, worker, wrapper, calls: timed.sqlCalls?.median ?? null, sqlRaw,
    sql, sqlPoint, js: [worker - sql[1], worker - sql[0]], jsPoint: worker - sqlPoint
  };
}

function jRows(ops, scenarioList) {
  const rows = [];
  for (const scenario of scenarioList) {
    const app = ops['app-wasm|' + scenario]?.phases ?? {};
    const v8 = ops['v8-wasm|' + scenario]?.phases ?? {};
    for (const phase of Object.keys(v8)) {
      const a = split(ops, 'app', scenario, phase);
      const b = split(ops, 'v8', scenario, phase);
      const appWall = app[phase]?.ms?.median ?? null;
      const v8Wall = v8[phase]?.ms?.median ?? null;
      const ratio = (x, y) => (x !== null && x !== undefined && y ? round(x / y, 2) : null);
      rows.push({
        scenario, phase,
        appWall: round(appWall), v8Wall: round(v8Wall), jTotal: ratio(appWall, v8Wall),
        appWorker: round(a.worker), v8Worker: round(b.worker), jWorker: ratio(a.worker, b.worker),
        appCalls: round(a.calls ?? null, 0), appWrapper: round(a.wrapper ?? null), v8Wrapper: round(b.wrapper ?? null),
        appSql: round(a.sqlPoint ?? null), appSqlRange: a.sql?.map((x) => round(x)) ?? null,
        v8Sql: round(b.sqlPoint ?? null), v8SqlRange: b.sql?.map((x) => round(x)) ?? null,
        v8SqlCoarse: round(ops['v8-wasm-timed|' + scenario]?.phases[phase]?.sqlMsCoarse?.median ?? null),
        appJs: round(a.jsPoint ?? null), appJsRange: a.js?.map((x) => round(x)) ?? null,
        v8Js: round(b.jsPoint ?? null), v8JsRange: b.js?.map((x) => round(x)) ?? null,
        jSql: ratio(a.sqlPoint, b.sqlPoint), jJs: ratio(a.jsPoint, b.jsPoint),
        jJsRange: a.js && b.js && b.js[1] > 0 && b.js[0] > 0 ? [round(a.js[0] / b.js[1], 2), round(a.js[1] / b.js[0], 2)] : null
      });
    }
  }
  return rows;
}

// ---- projection (design 5.2, redone with this run's U, H and JavaScriptCore W) ----

// E, the engine's own work for the operation as one executor program in the
// pinned tjs, and I, the WebKit transit plus the page relay, are the design's
// figures (design 5.1 / 5.2, measured there, not here), cited as ranges. Rows
// marked "model" scale a measured E linearly; none of them is re-measured here.
// calls: the split's native_call round trips for the operation (design 2.5).
// W budget: design step 3b's JavaScript targets for the method layer, on V8
// (35 ms for the 10,000-cell batch, its undo and redo; 8 ms for the grid
// page). The 5,000- and 100,000-cell budgets are linear scalings of those,
// not the design's. A budget never raises W: the smaller of it and W now.
const DESIGN = {
  'batch-5000|batch': { E: [25.3, 26.0], I: 0.5, calls: [1, 2], basis: 'model: half of the 10,000-cell program', budget: 17.5 },
  'batch-5000|undo': { E: [21, 22], I: 0.5, calls: [1, 1], basis: 'model: half of the 10,000-cell undo', budget: 17.5 },
  'batch-5000|redo': { E: [21, 22], I: 0.5, calls: [1, 1], basis: 'model: half of the 10,000-cell redo', budget: 17.5 },
  'batch-10000|batch': { E: [50.5, 51.9], I: 1, calls: [1, 2], basis: 'design 5.1 [M]', budget: 35 },
  'batch-10000|undo': { E: [42, 44], I: 1, calls: [1, 1], basis: 'design 5.2', budget: 35 },
  'batch-10000|redo': { E: [42, 44], I: 1, calls: [1, 1], basis: 'design 5.2', budget: 35 },
  'batch-100000|batch': { E: [505, 519], I: 8, calls: [1, 3], basis: 'model: 10x the 10,000-cell program (10 columns here, untested)', budget: 350 },
  'batch-100000|undo': { E: [420, 440], I: 8, calls: [1, 2], basis: 'model: 10x the 10,000-cell undo', budget: 350 },
  'batch-100000|redo': { E: [420, 440], I: 8, calls: [1, 2], basis: 'model: 10x the 10,000-cell redo', budget: 350 },
  'delete-4000|delete': { E: [18.8, 19.8], I: 1.5, calls: [1, 1], basis: 'design 5.2: 4,000/5,000 of 23.5-24.7', budget: null },
  'delete-4000|undo': { E: [40, 40], I: 1, calls: [1, 1], basis: 'design 5.2: 4,000/5,000 of about 50', budget: null },
  'delete-4000|redo': { E: [18.8, 19.8], I: 1, calls: [1, 1], basis: 'model: as the delete (the design gives no redo figure)', budget: null },
  'grid-5000|page': { E: [14.5, 16.0], I: 1.6, calls: [1, 1], basis: 'design 5.1 [M]', budget: 8 }
};

function projection(ops, ipc, scenarioList) {
  const U = ipc.U?.median;
  const rows = [];
  for (const scenario of scenarioList) {
    const spans = ops['app-wasm-spans|' + scenario]?.phases ?? {};
    const ext = ops['ext-native|' + scenario]?.phases ?? {};
    const extWasm = ops['ext-wasm|' + scenario]?.phases ?? {};
    const appNative = ops['app-native|' + scenario]?.phases ?? {};
    for (const phase of Object.keys(spans)) {
      const d = DESIGN[scenario + '|' + phase];
      if (!d || U === undefined || U === null) continue;
      const a = split(ops, 'app', scenario, phase);
      const b = split(ops, 'v8', scenario, phase);
      if (a.js === undefined || b.js === undefined) continue;
      // The main thread's share, from the spans lane: its wall less its
      // in-worker time (the host's own work plus the structured-clone hop both
      // ways). The split keeps both: the method layer still runs in a worker.
      const h = a.wall - a.worker;
      const j = b.jsPoint > 0 ? a.jsPoint / b.jsPoint : null;
      const base = (calls) => [d.E[0] + d.I + calls[0] * U + h, d.E[1] + d.I + calls[1] * U + h];
      // W in JavaScriptCore, now: its range runs from all of the wrapper cost
      // charged to sql.js to none of it.
      const now = base(d.calls).map((x, i) => x + Math.max(0, a.js[i]));
      const wBudget = d.budget !== null && j !== null ? Math.min(j * d.budget, a.jsPoint) : null;
      const budget = wBudget !== null ? base(d.calls).map((x) => x + wBudget) : null;
      // The same without H: the split's engine side, the boundary the
      // extension's facade figure stops at (its own host and webview hop are
      // not in it, as the desktop's main-thread share is not in this one).
      const side = (calls, w) => [d.E[0] + d.I + calls[0] * U + w[0], d.E[1] + d.I + calls[1] * U + w[1]];
      const engineSide = side(d.calls, a.js.map((x) => Math.max(0, x)));
      const engineSideBudget = wBudget !== null ? side(d.calls, [wBudget, wBudget]) : null;
      const wJsc = a.jsPoint;
      const wV8 = b.jsPoint;
      const bar = ext[phase]?.ms?.median ?? null;
      const verdict = (range) => (bar === null || range === null ? null : range[1] <= bar ? 'go' : range[0] <= bar ? 'marginal' : 'no-go');
      rows.push({
        scenario, phase, basis: d.basis, budgetMs: d.budget, budgetBasis: d.budget === null ? null : /^batch-10000|^grid-5000/.test(scenario) ? 'design 3b' : 'model: scaled from design 3b',
        E: d.E, I: d.I, calls: d.calls, U: round(U, 3), H: round(h), W_jsc: round(wJsc), W_jscRange: a.js.map((x) => round(x)), W_v8: round(wV8), j: round(j, 2),
        projected: now.map((x) => round(x)), projectedWithBudget: budget?.map((x) => round(x)) ?? null,
        extensionNative: round(bar), extensionWasm: round(extWasm[phase]?.ms?.median ?? null), desktopNativeNow: round(appNative[phase]?.ms?.median ?? null),
        verdict: verdict(now), verdictWithBudget: verdict(budget),
        engineSide: engineSide.map((x) => round(x)), engineSideWithBudget: engineSideBudget?.map((x) => round(x)) ?? null,
        engineSideVerdict: verdict(engineSide), engineSideVerdictWithBudget: verdict(engineSideBudget)
      });
    }
  }
  return rows;
}

// ---- acceptance: the app against the extension, same engine ---------------------

// An export's save panel, as measured once and recorded here (the bench
// answers the panel but still has the shell build it): the bare constructor,
// six calls a process on the main thread at startup, in 4 bench processes,
// 2026-11-28, Apple M5 Max, macOS 27.2.1, hidden window, Accessory policy.
const SAVE_PANEL = "the app's figure includes creating and configuring its save panel, which the bench " +
  'answers at once (+[NSSavePanel savePanel] alone takes 50-70 ms warm on the main thread, 240 ms the first ' +
  'time in a process; measured 2026-11-28 with a one-off probe in the qa-ipc-bench build, hidden window, ' +
  'Accessory policy) and the shell route; the ' +
  "extension's lane opens no dialog";

// Where the two sides' medians are not the same work, the row says so and
// gives no verdict (or names the row that is the bar).
const NOT_SAME_WORK = {
  'console-select|select *': "each product's own cap: the desktop console answers 5,000 rows (the worker's default maxRows), the extension's SQL workspace 1,000; the 1,000-row cap row is the same work",
  'export-csv|export': SAVE_PANEL + '; export-csv-small (a 10-row table) measures that fixed part',
  'export-json|export': SAVE_PANEL + '; export-csv-small (a 10-row table) measures that fixed part',
  'export-sql|export': SAVE_PANEL + '; export-csv-small (a 10-row table) measures that fixed part',
  'export-csv-small|export': SAVE_PANEL + "; at 10 rows the panel is most of the app's figure",
  'save-10000|batch@native': "the extension's native engine commits each edit as it is made and its Save is a WAL checkpoint; the desktop's commits at Save. batch+save is the bar",
  'save-10000|save@native': "the extension's native engine commits each edit as it is made and its Save is a WAL checkpoint; the desktop's commits at Save. batch+save is the bar"
};

// Single sub-millisecond calls whose verdict the block scenario gives.
const SUPERSEDED = {
  'insert-1|insert': 'insert-1-block',
  'insert-1|undo': 'insert-1-block',
  'insert-1|redo': 'insert-1-block',
  'edit-1|batch': 'edit-1-block',
  'edit-1|undo': 'edit-1-block',
  'edit-1|redo': 'edit-1-block',
  'console-select|count': 'console-count-block'
};

// Notes that qualify a verdict rather than replace it.
const ANNOTATION_ONLY = new Set(['export-csv|export', 'export-json|export', 'export-sql|export', 'export-csv-small|export']);

function verdictRows(ops, scenarioList, grainMs) {
  const rows = [];
  for (const scenario of scenarioList) {
    for (const engine of ['native', 'wasm']) {
      const app = ops['app-' + engine + '|' + scenario];
      if (!app) continue;
      const ext = ops['ext-' + engine + '|' + scenario];
      const phases = [...Object.keys(app.phases), 'open'];
      for (const phase of phases) {
        const a = phase === 'open' ? app.open : app.phases[phase]?.ms;
        if (!a || a.median === null) continue;
        const e = ext ? (phase === 'open' ? ext.open : ext.phases[phase]?.ms) : null;
        const note = NOT_SAME_WORK[scenario + '|' + phase + '@' + engine] ?? NOT_SAME_WORK[scenario + '|' + phase] ?? null;
        // The extension refused the step by its own policy (scenarios.mjs keeps it apart).
        const refusal = ext?.facts?.[(SCENARIOS[scenario].kind === 'import' ? 'import' : phase) + ' (refused)']?.refused;
        let verdict;
        if (SCENARIOS[scenario].extension === false) verdict = 'no extension equivalent: ' + (SCENARIOS[scenario].extensionNote ?? '');
        else if ((!e || e.median === null) && refusal) verdict = 'extension refuses: ' + refusal;
        else if (!e || e.median === null) verdict = 'extension not measured';
        else if (note && !ANNOTATION_ONLY.has(scenario + '|' + phase)) verdict = 'not the same work';
        else if (SUPERSEDED[scenario + '|' + phase] && scenarioList.includes(SUPERSEDED[scenario + '|' + phase])) {
          verdict = 'see ' + SUPERSEDED[scenario + '|' + phase] + ' (one call is near the app clock\'s 1 ms step; the block times 50)';
        }
        // The app's clock steps in whole milliseconds (WebKit coarsens it): a
        // gap smaller than one step, either way, is not a measured difference.
        // A per-call row divides a block's total by n: its step is 1/n of the clock's.
        else if (grainMs && Math.abs(a.median - e.median) < (/\(per call\)$/.test(phase) ? grainMs / (SCENARIOS[scenario].n || 1) : grainMs)) {
          verdict = 'within the app\'s ' + grainMs + ' ms clock';
        }
        else if (a.median <= e.median) verdict = 'at or under';
        else verdict = 'over (' + round(a.median / e.median, 2) + 'x)';
        rows.push({ scenario, phase, engine, app: a, extension: e ?? null, verdict, note });
      }
    }
  }
  return rows;
}

/** Each lane's exported files (name, bytes, sha256), from the first process that wrote them. */
function exportSummary(records) {
  const out = {};
  for (const r of records) {
    if (!r.exports?.length) continue;
    out[r.lane + '|' + r.scenario] ??= r.exports;
  }
  return out;
}

// ---- main -------------------------------------------------------------------

const records = [];
const done = new Set();
if ((flag('--resume') || flag('--report-only')) && fs.existsSync(path.join(outDir, 'records.json'))) {
  for (const record of JSON.parse(fs.readFileSync(path.join(outDir, 'records.json'), 'utf8'))) {
    if (record.error || !record.run) continue;
    // An in-app process measured in the other priority mode is not this matrix's.
    if (!record.lane.startsWith('v8-') && !record.lane.startsWith('ext-') && Boolean(record.backgroundPriority) !== backgroundPriority) continue;
    records.push(record);
    done.add(record.run + '|' + record.lane + '|' + record.scenario);
  }
  log('resuming with', records.length, 'finished processes');
}
const reportOnly = flag('--report-only');
const appLanes = !reportOnly && lanes.some((l) => ALL_APP_LANES.includes(l));
// Checked before anything starts and after every app process (window-watch.mjs).
const windowServer = appLanes ? watchWindowServer() : null;
let appProcesses = 0;
const control = appLanes ? (buildTools(), await positiveControl()) : null;
if (control) log('window check sees', control.windowsOnScreen, 'on-screen windows; control pid', control.controlPid);
if (!reportOnly) await buildPage();
if (!reportOnly) fixtureFacts = buildFixtures();
else if (fs.existsSync(path.join(outDir, 'results.json'))) fixtureFacts = JSON.parse(fs.readFileSync(path.join(outDir, 'results.json'), 'utf8')).fixtures ?? {};
if (!reportOnly && lanes.some((l) => ALL_APP_LANES.includes(l))) buildApp();
let index = 0;
for (let r = 0; r < (reportOnly ? 0 : runs); r++) {
  // Interleaved: every side of a scenario runs back to back, so load drift on a
  // shared machine lands on all of them alike.
  const order = [];
  for (const lane of ['ipc-small', 'ipc-large']) if (lanes.includes(lane)) order.push([lane, null]);
  for (const scenario of scenarios) {
    for (const lane of ['app-wasm', 'v8-wasm', 'ext-wasm', 'app-native', 'v8-native', 'ext-native', 'app-wasm-spans', 'app-wasm-timed', 'v8-wasm-timed']) {
      // A scenario names the lanes it has (scenarios.mjs runsOn): no extension
      // equivalent, one engine only, or no split to time.
      if (!runsOn(scenario, lane)) continue;
      if (lanes.includes(lane)) order.push([lane, scenario]);
    }
  }
  for (const [lane, scenario] of order) {
    index++;
    if (done.has(r + 1 + '|' + lane + '|' + scenario)) continue;
    log('run', r + 1, '/', runs, lane, scenario ?? '');
    // The machine's load as each process starts: the bench says how loaded it was.
    const load = Number(/\{\s*([\d.]+)/.exec(run('sysctl', ['-n', 'vm.loadavg']))?.[1]);
    const inApp = !lane.startsWith('v8-') && !lane.startsWith('ext-');
    const record = inApp ? await appProcess(lane, scenario, index) : nodeProcess(lane, scenario, index);
    if (inApp) appProcesses++;
    record.loadAverage1m = load;
    record.run = r + 1;
    if (record.error) log('  FAILED:', record.error);
    records.push(record);
    fs.writeFileSync(path.join(outDir, 'records.json'), JSON.stringify(records, null, 1));
    // After the record is kept, so --resume picks up from here if this stops the run.
    if (inApp) windowServer.check(appProcesses);
  }
}
const ops = opsSummary(records);
const results = {
  generatedAt: new Date().toISOString(),
  machine: run('sysctl', ['-n', 'machdep.cpu.brand_string']).trim() + ', macOS ' + run('sw_vers', ['-productVersion']).trim(),
  runs, lanes, scenarios, control,
  windowServer: windowServer ? { samples: [windowServer.samples[0], windowServer.samples.at(-1)], appProcesses } : null,
  conditions: {
    mainThread: flag('--let-idle') ? 'idle while waiting' : 'kept turning while waiting',
    appNap: flag('--app-nap') ? 'allowed' : 'held off',
    priority: backgroundPriority ? 'background' : 'foreground',
    window: backgroundPriority
      ? 'hidden window, page hidden: WebContent at background priority (--background-priority)'
      : 'hidden window, page counted visible: WebContent at foreground priority'
  },
  ipc: ipcSummary(records),
  ops,
  fixtures: fixtureFacts,
  verdicts: verdictRows(ops, scenarios, Math.max(0, ...records.map((r) => r.result?.environment?.clockGrainMs).filter(Number.isFinite))),
  exports: exportSummary(records),
  scenarioNotes: Object.fromEntries(scenarios.filter((s) => SCENARIOS[s].extension === false || SCENARIOS[s].engines).map((s) => [s, {
    ...(SCENARIOS[s].extension === false ? { extension: SCENARIOS[s].extensionNote ?? 'no extension equivalent' } : {}),
    ...(SCENARIOS[s].engines ? { engines: SCENARIOS[s].engines } : {})
  }])),
  j: jRows(ops, scenarios),
  projection: projection(ops, ipcSummary(records), scenarios),
  environment: environmentSummary(records),
  processes: {
    total: records.length,
    failed: records.filter((r) => r.error).map((r) => ({ lane: r.lane, scenario: r.scenario, error: r.error, dir: r.dir })),
    stalls: records.filter((r) => r.stall).map((r) => ({ lane: r.lane, scenario: r.scenario, error: r.error })),
    windows: records.filter((r) => r.windows?.length).map((r) => ({ lane: r.lane, scenario: r.scenario, windows: r.windows })),
    nativeChildren: [...new Set(records.filter((r) => r.lane === 'app-native').map((r) => (r.children ?? []).filter((c) => / tjs$/.test(c)).length))],
    shellSettings: [...new Set(records.flatMap((r) => r.shell ?? []))]
  }
};
fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(results, null, 2));
fs.writeFileSync(path.join(outDir, 'results.md'), markdown(results));
log('wrote', path.join(outDir, 'results.md'));
windowWatch?.close();
process.exit(results.processes.failed.length ? 1 : 0);
