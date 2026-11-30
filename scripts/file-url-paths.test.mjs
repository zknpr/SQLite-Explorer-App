import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HARNESS_SOURCE } from '../viewer/scripts/lib/native-frame-lane.mjs';

const self = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(self), '..');

// A file URL's pathname is not a file system path: on Windows it is /C:/...,
// and on every system it keeps percent-escapes. The native lane aborted on
// Windows because its harness path was built that way.
test('the native frame lane resolves its harness to a file on this system', () => {
  assert.ok(path.isAbsolute(HARNESS_SOURCE), HARNESS_SOURCE);
  assert.ok(fs.statSync(HARNESS_SOURCE, { throwIfNoEntry: false })?.isFile(), HARNESS_SOURCE);
});

function scripts(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : scripts(full);
    return /\.(?:[cm]?js|ts)$/.test(entry.name) ? [full] : [];
  });
}

test('no script builds a file system path from a file URL string', () => {
  const offenders = [];
  for (const file of [...scripts(path.join(repoRoot, 'scripts')), ...scripts(path.join(repoRoot, 'viewer', 'scripts'))]) {
    if (file === self) continue; // its patterns below would match themselves
    const source = fs.readFileSync(file, 'utf8');
    // The pathname of a URL made from the module's URL, or that URL's string sliced.
    if (/URL\([^;]*import\.meta\.url\s*\)\s*\.pathname/.test(source)
      || /import\.meta\.url\s*\.\s*(?:slice|substring|substr|replace|split)\(/.test(source)) {
      offenders.push(path.relative(repoRoot, file));
    }
  }
  assert.deepEqual(offenders, [], 'use fileURLToPath(import.meta.url)');
});
