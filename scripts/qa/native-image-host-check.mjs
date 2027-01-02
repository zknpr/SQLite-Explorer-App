#!/usr/bin/env node
/**
 * The sidecar's bytecode image on this machine, run as the shell runs it. It
 * fails when a sidecar ran the source bundle instead, which the app itself never
 * reports past a line on stderr. ci.yml runs it on Linux and Windows (the native
 * lane, which holds every sidecar to the image, runs on macOS alone), release.yml
 * on every platform it builds a package for.
 *
 *   node scripts/qa/native-image-host-check.mjs
 *
 * Needs node 22.5 or later and this checkout (viewer-dist/ and viewer/natives/);
 * no npm install. It:
 *   1. compiles the committed bundle (viewer-dist/native/native-worker-desktop.js)
 *      with every pinned runtime of this system that runs here (this host's, and
 *      on Apple silicon the x86_64 one under Rosetta) and compares each image
 *      with the committed one, byte for byte;
 *   2. puts this host's runtime and query-plan reader beside the committed
 *      loader, image and bundle in a folder whose name has a space and
 *      characters outside ASCII (and outside a Windows ANSI code page), and
 *      starts the loader there as native.rs spawn_with does: the binary by its
 *      absolute path, "run" and the loader (its absolute path on macOS and
 *      Linux, its bare name under that cwd on Windows), every path on Windows
 *      in the \\?\ form fs::canonicalize gives the shell, the environment
 *      replaced by SPAWN_ENV_ALLOWLIST (read from native.rs; on Windows node
 *      adds a few system variables back), "--unbound"; binds it with the
 *      shell's bind frame to a database in that folder, and requires the init
 *      ping and initializeDatabase answered and NOTHING on stderr: no fallback
 *      line, so the image is what ran. The same sidecar then loses an unsaved row
 *      to a statement that rolls its transaction back and puts it back from the
 *      copy the runtime's reader keeps (worker/kept-changes.js);
 *   3. with the image-only switch set and no arguments, requires the worker's
 *      usage exit (2) and no loader line: the image's own code ran;
 *   4. with one byte of the image changed, requires exactly one loader line
 *      naming the SHA-512 and the bundle answering in its place: the fallback
 *      works on this system too.
 * Prints one line per check and exits non-zero if any fails or cannot run.
 */
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const nativeImage = await import(new URL('../../viewer/scripts/lib/native-image.mjs', import.meta.url));
const { IMAGE_ONLY_SWITCH, SIDECAR_IMAGE, SIDECAR_LOADER, SIDECAR_SOURCE, compileImage, hostTarget, pinnedHostRuntime,
  pinnedRuntimeHashes } = nativeImage;
const NATIVES_SHA256 = pinnedRuntimeHashes();

const committed = path.join(root, 'viewer-dist', 'native');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
let failed = 0;
const notRun = [];
const report = (ok, label, detail = '') => {
  if (!ok) failed += 1;
  console.log((ok ? 'PASS ' : 'FAIL ') + label + (detail ? ' -- ' + detail : ''));
};
const image = fs.readFileSync(path.join(committed, SIDECAR_IMAGE));
// The native realpath: a Windows runner's temporary folder can be an 8.3 short name, which the
// shell's fs::canonicalize never hands a sidecar.
const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sqlx-image-check-')));
console.log('host ' + process.platform + '-' + process.arch + ', node ' + process.version + ', committed image ' +
  image.length + ' bytes, sha256 ' + sha256(image));

try {
  // 1. Every pinned runtime of this system that runs here compiles the committed image.
  const system = { darwin: 'macos', linux: 'linux-gnu', win32: 'windows' }[process.platform];
  for (const key of Object.keys(NATIVES_SHA256).filter((name) => name.split('/')[0].endsWith(system))) {
    const [target, name] = key.split('/');
    const runtime = path.join(root, 'viewer', 'natives', target, name);
    const own = target === hostTarget();
    if (!own && process.platform === 'linux') {
      // Not started: glibc's execvp hands a program the kernel refuses to /bin/sh as a script.
      notRun.push(target);
      console.log('NOT RUN image/' + target + '/compiled-here -- another CPU\'s runtime');
      continue;
    }
    const probe = spawnSync(runtime, ['eval', 'console.log(tjs.version)'], { encoding: 'utf8' });
    if (probe.status !== 0) {
      // This host's own runtime must run; another CPU's needs an emulator (Rosetta), and is
      // reported as not run, never as a pass.
      const why = 'cannot run here: ' + (probe.error?.message ?? String(probe.stderr).trim());
      if (own) report(false, 'image/' + target + '/compiled-here', why);
      else {
        notRun.push(target);
        console.log('NOT RUN image/' + target + '/compiled-here -- ' + why);
      }
      continue;
    }
    if (sha256(fs.readFileSync(runtime)) !== NATIVES_SHA256[key]) {
      report(false, 'image/' + target + '/compiled-here', runtime + ' is not the pinned runtime');
      continue;
    }
    const dir = path.join(scratch, 'compile-' + target);
    fs.mkdirSync(dir);
    fs.copyFileSync(path.join(committed, SIDECAR_SOURCE), path.join(dir, SIDECAR_SOURCE));
    const compiled = compileImage(runtime, dir);
    report(compiled.equals(image), 'image/' + target + '/compiled-here', 'tjs ' + probe.stdout.trim() + ', ' + compiled.length +
      ' bytes, sha256 ' + sha256(compiled) + (compiled.equals(image) ? ', the committed image' : ', NOT the committed image'));
  }

  // 2-4. The loader as the shell starts it, from a folder with a space and non-ASCII characters.
  const runtime = pinnedHostRuntime();
  // \\?\C:\... on Windows, as the shell's canonical paths are; unchanged elsewhere.
  const folder = path.toNamespacedPath(path.join(scratch, 'native \u00fc\u00e9 \u6771\u4eac'));
  fs.mkdirSync(folder);
  const library = fs.readdirSync(path.dirname(runtime.file)).find((name) => /^query-plan\.(dylib|so|dll)$/.test(name));
  for (const file of [path.basename(runtime.file), library]) fs.copyFileSync(path.join(path.dirname(runtime.file), file), path.join(folder, file));
  fs.chmodSync(path.join(folder, path.basename(runtime.file)), 0o755);
  for (const file of [SIDECAR_LOADER, SIDECAR_IMAGE, SIDECAR_SOURCE]) fs.copyFileSync(path.join(committed, file), path.join(folder, file));
  const binary = path.join(folder, path.basename(runtime.file));
  const script = process.platform === 'win32' ? SIDECAR_LOADER : path.join(folder, SIDECAR_LOADER);
  const rust = fs.readFileSync(path.join(root, 'src-tauri', 'src', 'native.rs'), 'utf8');
  const list = rust.match(process.platform === 'win32'
    ? /#\[cfg\(windows\)\]\nconst SPAWN_ENV_ALLOWLIST: \[&str; \d+\] = \[([^\]]+)\]/
    : /#\[cfg\(not\(windows\)\)\]\nconst SPAWN_ENV_ALLOWLIST: \[&str; \d+\] = \[([^\]]+)\]/);
  if (!list) throw new Error('cannot read SPAWN_ENV_ALLOWLIST from native.rs');
  const allowed = [...list[1].matchAll(/"([A-Za-z_]+)"/g)].map((m) => m[1]);
  const shellEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    allowed.some((key) => process.platform === 'win32' ? key.toUpperCase() === name.toUpperCase() : key === name)));
  const dbPath = path.join(folder, 'bound \u6771\u4eac.db');
  const seed = new DatabaseSync(dbPath);
  seed.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('READ');");
  seed.close();
  const identity = (file) => { const s = fs.statSync(file, { bigint: true }); return BigInt.asIntN(64, s.dev) + ':' + s.ino; };

  // One sidecar as the shell starts its spare, bound by the shell's frame; resolves with what it said.
  const bound = (env) => new Promise((resolve) => {
    const child = spawn(binary, ['run', script, '--unbound'], { cwd: folder, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: 90000 });
    let stderr = '';
    // A sidecar that ended early is told by its exit code and stderr, not by a write to its closed pipe.
    child.stdin.on('error', () => {});
    let buffer = Buffer.alloc(0);
    const answers = new Map();
    const waiting = new Map();
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdout.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32BE(0)) {
        const length = buffer.readUInt32BE(0);
        const message = JSON.parse(buffer.subarray(4, 4 + length).toString('utf8'));
        buffer = buffer.subarray(4 + length);
        const id = message?.content?.messageId;
        answers.set(id, message.content);
        waiting.get(id)?.();
      }
    });
    const frame = (value) => { const body = Buffer.from(JSON.stringify(value), 'utf8'); const head = Buffer.alloc(4); head.writeUInt32BE(body.length); return Buffer.concat([head, body]); };
    const invoke = (id, targetMethod, payload, more = {}) => new Promise((done) => {
      waiting.set(id, done);
      child.stdin.write(frame({ channel: 'rpc', content: { kind: 'invoke', messageId: id, targetMethod, payload, ...more } }));
      setTimeout(done, 20000);
    });
    child.on('error', (error) => resolve({ error: error.message, stderr }));
    child.on('close', (code) => resolve({ code, stderr, answers }));
    (async () => {
      child.stdin.write(frame({ channel: 'shell', content: { kind: 'bind', path: dbPath, mode: 'rw', identity: identity(dbPath),
        folder: process.platform === 'win32' ? null : identity(folder) } }));
      await invoke('__shell_init_ping', 'ping', []);
      await invoke('init', 'initializeDatabase', [path.basename(dbPath), { path: dbPath, readOnlyMode: false, queryTimeout: 30000 }]);
      await invoke('read', 'executeReadQuery', ['SELECT v FROM t']);
      // How the sidecar learns that a file stopped answering (native-host.js fileAnswers): this one answers.
      await invoke('file', 'executeReadQuery', ['SELECT sqlite_explorer_file_read()']);
      await invoke('insert', 'insertRowWithHistory', ['t', { v: 'KEPT' }], { inSession: true });
      await invoke('lose', 'runConsole', ["INSERT OR ROLLBACK INTO t(rowid, v) VALUES (1, 'again')", { nativeSession: { begin: true } }]);
      await invoke('restore', 'restoreUnsavedChanges', []);
      await invoke('kept', 'executeReadQuery', ['SELECT v FROM t ORDER BY rowid']);
      child.stdin.end();
    })();
  });
  // The ping is answered by the worker's own code, so by whatever the loader ran.
  const pinged = (run) => run.answers?.get('__shell_init_ping')?.success === true && run.code === 0;
  // The second sidecar must still find only the original row. Neither one was asked to save.
  const opened = (run) => run.answers?.get('init')?.success === true && isDeepStrictEqual(run.answers?.get('read')?.data?.rows, [['READ']])
    && run.answers?.get('file')?.data?.rows?.[0]?.[0] === 0;
  const restored = (run) => run.answers?.get('insert')?.success === true && run.answers?.get('lose')?.sessionsLost === 1
    && run.answers?.get('restore')?.success === true && isDeepStrictEqual(run.answers.get('restore').data, {
      state: 'restored', restored: 1, of: 1, own: 0, stoppedBy: null, applied: [1], redoable: [], others: 0, open: true
    }) && isDeepStrictEqual(run.answers.get('kept')?.data?.rows, [['READ'], ['KEPT']]);
  const recovery = (run) => JSON.stringify(['insert', 'lose', 'restore', 'kept'].map((id) => run.answers?.get(id) ?? null)).slice(0, 900);
  const lines = (text) => String(text).split(/\r?\n/).filter(Boolean);
  const show = (run) => JSON.stringify({ code: run.code, error: run.error, stderr: lines(run.stderr), init: run.answers?.get('init') }).slice(0, 600);

  const shipped = await bound(shellEnv);
  report(pinged(shipped) && lines(shipped.stderr).length === 0, 'loader/as-the-shell-starts-it/runs-the-image-with-nothing-on-stderr', show(shipped));
  report(opened(shipped), 'loader/as-the-shell-starts-it/opens-and-reads-the-bound-database', show(shipped));
  report(restored(shipped), 'loader/as-the-shell-starts-it/puts-back-an-unsaved-change-that-was-lost', recovery(shipped));

  const usage = spawnSync(binary, ['run', script], { cwd: folder, env: { ...shellEnv, [IMAGE_ONLY_SWITCH]: '1' }, encoding: 'utf8', windowsHide: true, timeout: 90000 });
  const usageLines = lines(usage.stderr);
  report(usage.status === 2 && usageLines.length === 1 && usageLines[0].startsWith('[native-worker] '),
    'loader/image-only/the-images-own-code-answers', JSON.stringify({ status: usage.status, error: usage.error?.message, stderr: usageLines }));

  const damaged = Buffer.from(image);
  damaged[damaged.length >> 1] ^= 0x01;
  fs.writeFileSync(path.join(folder, SIDECAR_IMAGE), damaged);
  const fallback = await bound(shellEnv);
  const fallbackLines = lines(fallback.stderr);
  report(pinged(fallback) && fallbackLines.length === 1 && fallbackLines[0].startsWith('[native-worker-loader] ') &&
    fallbackLines[0].includes('SHA-512') && fallbackLines[0].endsWith('running ' + SIDECAR_SOURCE),
  'loader/a-changed-image/falls-back-after-one-line', show(fallback));
  report(opened(fallback), 'loader/a-changed-image/the-bundle-opens-and-reads-the-bound-database', show(fallback));
  report(restored(fallback), 'loader/a-changed-image/the-bundle-puts-back-the-same-unsaved-change', recovery(fallback));
} catch (error) {
  report(false, 'host-check', error?.stack ?? String(error));
} finally {
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
}
console.log((failed === 0 ? 'native image host check PASSED' : 'native image host check FAILED (' + failed + ')') +
  (notRun.length ? '; not run here: ' + notRun.join(', ') : ''));
process.exit(failed === 0 ? 0 : 1);
