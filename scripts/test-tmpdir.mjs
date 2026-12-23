#!/usr/bin/env node
/**
 * Run the test suite with a temporary folder of its own, and fail if the suite
 * leaves anything in it.
 *
 *   node scripts/test-tmpdir.mjs "<command>"
 *
 * The command runs in the platform's shell, as npm runs a script, with TMPDIR,
 * TMP and TEMP naming a new folder inside the usual temporary folder. When it
 * ends, what is left in that folder is listed and the folder is removed. The
 * run fails with the command's own status when the command failed, and fails
 * when the command passed but left anything besides the runners' own caches:
 * tsx's tsx-<user> (its cache and IPC sockets) and npm's node-compile-cache,
 * which they make whatever the tests do. Every test removes what it makes,
 * whether it passes or fails; this holds the suite to that.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [command, ...extra] = process.argv.slice(2);
if (!command || extra.length > 0) {
  console.error('usage: node scripts/test-tmpdir.mjs "<command>"');
  process.exit(2);
}

// tsx names its folder this way (tsx/dist/client-*.cjs).
const RUNNER_CACHES = new Set([
  `tsx-${process.geteuid ? process.geteuid() : os.userInfo().username}`,
  'node-compile-cache'
]);
const SHOWN = 40;

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlx-tests-'));
const suite = spawn(command, {
  shell: true,
  stdio: 'inherit',
  env: { ...process.env, TMPDIR: folder, TMP: folder, TEMP: folder }
});
// A Ctrl-C reaches the suite as well. Either way this waits for the suite to
// end, so the folder is still removed.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => suite.kill(signal));
}

const [code, signal] = await new Promise((resolve) => {
  suite.on('error', (error) => {
    console.error(`test-tmpdir: could not start the suite: ${error.message}`);
    resolve([1, null]);
  });
  suite.on('exit', (exitCode, exitSignal) => resolve([exitCode, exitSignal]));
});

let status = signal ? 128 + (os.constants.signals[signal] ?? 0) : code;
const left = fs.readdirSync(folder).filter((name) => !RUNNER_CACHES.has(name)).sort();
if (left.length > 0) {
  const shown = left.slice(0, SHOWN).map((name) => `  ${name}`).join('\n');
  const more = left.length > SHOWN ? `\n  ... and ${left.length - SHOWN} more` : '';
  console.error(`test-tmpdir: the suite left ${left.length} ${left.length === 1 ? 'entry' : 'entries'} in its TMPDIR (${folder}):\n${shown}${more}`);
  if (status === 0) status = 1;
}
try {
  fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
} catch (error) {
  console.error(`test-tmpdir: could not remove ${folder}: ${error.message}`);
  if (status === 0) status = 1;
}
process.exit(status);
