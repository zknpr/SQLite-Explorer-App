// node launcher for replay.js: the same globals the jsc shell gives it.
//   node node-run.mjs [--shim] <replay args...>
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
// sql-wasm.js takes its node branch here (as it does in v8-host.mjs's import) and needs require.
globalThis.require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..', '..', '..');
let argv = process.argv.slice(2);
const shim = argv[0] === '--shim';
if (shim) argv = argv.slice(1);
const run = (p) => vm.runInThisContext(fs.readFileSync(p, 'utf8'), { filename: p });
// sql-wasm.js loaded as v8-host.mjs loads it (a CommonJS module), so it takes
// the same branch; replay.js uses this instead of evaluating the file itself.
// viewer/vendor/sql.js/sql-wasm.js is byte-identical to viewer-dist/web/sql-wasm.js
// (sha256 checked by the runner) and sits in viewer/, a CommonJS package.
const sqlJsModule = globalThis.require(path.join(repo, 'viewer/vendor/sql.js/sql-wasm.js'));
const sqlJsInit = typeof sqlJsModule === 'function' ? sqlJsModule : sqlJsModule.default;
if (typeof sqlJsInit !== 'function') throw new Error('sql-wasm.js exported ' + Object.keys(sqlJsModule));
globalThis.ENV = {
  engine: 'node' + (shim ? '-shim' : ''),
  now: () => performance.now(),
  print: (s) => process.stdout.write(s + '\n'),
  load: run,
  readText: (p) => fs.readFileSync(p, 'utf8'),
  readBinary: (p) => new Uint8Array(fs.readFileSync(p)),
  args: argv,
  harnessDir: here,
  sqlJsInit,
  worktree: repo
};
if (shim) { globalThis.__FORCE_SHIMS = true; run(path.join(here, 'shims.js')); }
run(path.join(here, 'replay.js'));
