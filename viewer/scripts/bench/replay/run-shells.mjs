#!/usr/bin/env node
// replay.js in the system jsc shell (the JavaScriptCore the app's WKWebView
// loads, with no window and no WebKit around it) and in node (V8), one fresh
// process per run, alternating which engine goes first, on the same recorded
// work (record.mjs). Optional arms rerun the jsc side under a taskpolicy clamp
// or a JSC tier switch, to fingerprint what a throttled process looks like.
//   node viewer/scripts/bench/replay/run-shells.mjs --prefix <record prefix> --out <dir>
//     [--runs 7] [--modes calib,trace,worker,worker-timed,decode] [--node-shim]
//     [--arms tp-b,tp-c-background,noOMG,...]
// Writes <out>/runs.jsonl and <out>/summary.json.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..', '..', '..');
const argv = process.argv.slice(2);
const option = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };
const prefix = path.resolve(option('--prefix'));
const out = path.resolve(option('--out'));
const runs = Number(option('--runs', '7'));
const modes = option('--modes', 'calib,trace,worker,worker-timed,decode').split(',');
const armNames = option('--arms', '').split(',').filter(Boolean);
const JSC = option('--jsc', '/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc');
const ARMS = {
  'tp-c-utility': { pre: ['taskpolicy', '-c', 'utility'] },
  'tp-c-background': { pre: ['taskpolicy', '-c', 'background'] },
  'tp-c-maintenance': { pre: ['taskpolicy', '-c', 'maintenance'] },
  'tp-b': { pre: ['taskpolicy', '-b'] },
  noOMG: { opts: ['--useOMGJIT=false'] },
  noFTL: { opts: ['--useFTLJIT=false'] },
  noConcurrentJIT: { opts: ['--useConcurrentJIT=false'] }
};
fs.mkdirSync(out, { recursive: true });
const jscEnv = path.join(out, 'jsc-env.js');
fs.writeFileSync(jscEnv, `globalThis.ENV = {
  engine: 'jsc',
  now: function () { return preciseTime() * 1000; },
  print: print, load: load,
  readText: function (p) { return readFile(p); },
  readBinary: function (p) { return readFile(p, 'binary'); },
  args: typeof scriptArgs !== 'undefined' ? scriptArgs : arguments,
  harnessDir: ${JSON.stringify(here)}, worktree: ${JSON.stringify(repo)}
};
`);
const argsFor = (mode) => mode === 'calib' ? ['calib'] : mode === 'decode' ? ['decode'] : mode === 'trace' ? ['trace', prefix] : mode === 'worker' ? ['worker', prefix] : ['worker', prefix, 'timed'];
const runJsc = (mode, arm = {}) => spawnSync(arm.pre?.[0] ?? JSC, [...(arm.pre ? [...arm.pre.slice(1), JSC] : []), ...(arm.opts ?? []), jscEnv, path.join(here, 'shims.js'), path.join(here, 'replay.js'), '--', ...argsFor(mode)], { encoding: 'utf8', maxBuffer: 1 << 26 });
const runNode = (mode, shim = false) => spawnSync(process.execPath, [path.join(here, 'node-run.mjs'), ...(shim ? ['--shim'] : []), ...argsFor(mode)], { encoding: 'utf8', maxBuffer: 1 << 26 });
const parse = (r) => { const line = (r.stdout ?? '').split('\n').find((l) => l.startsWith('RESULT ')); return line ? JSON.parse(line.slice(7)) : { error: (r.stderr || r.stdout || '').slice(-1500) }; };
const loadavg = () => spawnSync('sysctl', ['-n', 'vm.loadavg'], { encoding: 'utf8' }).stdout.trim();
const runsPath = path.join(out, 'runs.jsonl');
fs.writeFileSync(runsPath, '');
const sides = [['jsc', (m) => runJsc(m)], ['node', (m) => runNode(m)]];
if (argv.includes('--node-shim')) sides.push(['node-shim', (m) => runNode(m, true)]);
for (const name of armNames) { if (!ARMS[name]) throw new Error('unknown arm ' + name); sides.push(['jsc:' + name, (m) => runJsc(m, ARMS[name])]); }
for (let r = 0; r < runs; r++) {
  for (const mode of modes) {
    // Rotate who goes first, so drift lands on every side alike.
    const order = sides.slice(); for (let k = 0; k < r % sides.length; k++) order.push(order.shift());
    for (const [side, fn] of order) {
      const load = loadavg();
      const res = parse(fn(mode));
      fs.appendFileSync(runsPath, JSON.stringify({ round: r, side, mode, loadavg: load, res }) + '\n');
      if (res.error) console.error('[shells]', side, mode, 'FAILED', res.error.slice(0, 300));
    }
  }
}
// ---- summary: per process the warm median (iterations after the first), then median and [min, max] across processes ----
const med = (xs) => { const s = xs.filter(Number.isFinite).sort((a, b) => a - b); if (!s.length) return null; const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const stat = (xs) => ({ median: med(xs), min: Math.min(...xs), max: Math.max(...xs), n: xs.length });
const lines = fs.readFileSync(runsPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const summary = {};
for (const l of lines) {
  if (l.res.error) continue;
  const key = l.side + ' ' + l.mode;
  const s = (summary[key] ??= {});
  if (l.mode === 'calib') { (s.first ??= []).push(l.res.first); (s.warm ??= []).push(med(l.res.more)); continue; }
  if (l.mode === 'decode') { for (const [k, v] of Object.entries(l.res.decode)) if (v.more) (s[k + ' ns/call'] ??= []).push(med(v.more) / v.calls * 1e6); continue; }
  const per = {};
  for (const x of l.res.samples) { if (x.it < 1) continue; const p = (per[x.phase] ??= { ms: [], sql: [] }); p.ms.push(x.ms); if (x.sqlMs !== undefined) p.sql.push(x.sqlMs); }
  for (const [ph, p] of Object.entries(per)) { (s[ph] ??= []).push(med(p.ms)); if (p.sql.length) (s[ph + ' sql.js'] ??= []).push(med(p.sql)); }
  if (l.res.overhead) (s['wrapper inside ns'] ??= []).push(l.res.overhead.insideNs);
}
for (const s of Object.values(summary)) for (const k of Object.keys(s)) s[k] = stat(s[k]);
fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify({ generatedAt: new Date().toISOString(), jsc: JSC, prefix, runs, loadavg: [...new Set(lines.map((l) => l.loadavg))], summary }, null, 2));
console.log(JSON.stringify(summary, null, 1));
