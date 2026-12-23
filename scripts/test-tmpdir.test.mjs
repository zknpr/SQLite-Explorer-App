import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const wrapper = path.join(path.dirname(fileURLToPath(import.meta.url)), 'test-tmpdir.mjs');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'test-tmpdir-test-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

/// A stand-in suite: prints the TMPDIR it was given, makes the folders its
/// first argument names in it, and exits with its second.
const standIn = path.join(scratch, 'suite.mjs');
fs.writeFileSync(standIn, [
  "import fs from 'node:fs';",
  "import os from 'node:os';",
  "import path from 'node:path';",
  'const [make, code] = process.argv.slice(2);',
  'console.log(os.tmpdir());',
  "for (const name of make.split(',').filter(Boolean)) fs.mkdirSync(path.join(os.tmpdir(), name));",
  'process.exit(Number(code));'
].join('\n'));

function runSuite(make, code = 0) {
  const run = spawnSync(process.execPath, [wrapper, `"${process.execPath}" "${standIn}" "${make}" ${code}`],
    { encoding: 'utf8' });
  const folder = run.stdout.trim().split(/\r?\n/)[0];
  assert.ok(folder.startsWith(os.tmpdir()) && folder !== os.tmpdir(), `a folder of its own, not ${folder}`);
  assert.ok(!fs.existsSync(folder), 'the folder is removed');
  return run;
}

test('a suite that leaves something in its TMPDIR fails and names it', () => {
  const run = runSuite('left-behind,also-left');
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /left 2 entries in its TMPDIR[^]*also-left[^]*left-behind/);
});

test('a suite that leaves only the runners\' caches passes', () => {
  const user = process.geteuid ? process.geteuid() : os.userInfo().username;
  const run = runSuite(`tsx-${user},node-compile-cache`);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, '');
});

test('a failing suite fails with its own status', () => {
  const run = runSuite('', 3);
  assert.equal(run.status, 3, run.stderr);
});
