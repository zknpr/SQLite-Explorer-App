import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { REPOSITORY, UPDATER_PACKAGES, expectedAssets } from './assemble.mjs';
import { parseChecksums, parsePublicKey, updateManifest, verifyMinisign } from './sign-update.mjs';
import { readVersions, resolveVersion } from './version.mjs';

// A payload signed for 0.4.0 with a QA-only key (`tauri signer sign --app-version 0.4.0`).
// Only its public half is here; no release is signed with it.
const fixture = (name) => fs.readFileSync(new URL(`./fixtures/updater/${name}`, import.meta.url));
const qaKey = fixture('qa-only.key.pub').toString('utf8').trim();
const signature = fixture('payload.txt.sig').toString('utf8').trim();
const payload = fixture('payload.txt');

/** The signature with its decoded text edited, re-encoded as Tauri encodes it. */
function editSignature(change) {
  const text = Buffer.from(signature, 'base64').toString('utf8');
  return Buffer.from(change(text), 'utf8').toString('base64');
}

test('a signature is accepted only for its package, its version and its key', () => {
  assert.match(verifyMinisign({ publicKey: qaKey, signature, data: payload, version: '0.4.0' }), /version:0\.4\.0/);
  assert.doesNotThrow(() => verifyMinisign({ publicKey: qaKey, signature, data: payload, version: 'v0.4.0' }));
  const tampered = Buffer.concat([payload, Buffer.from('x')]);
  assert.throws(() => verifyMinisign({ publicKey: qaKey, signature, data: tampered, version: '0.4.0' }),
    /does not match the package/);
  assert.throws(() => verifyMinisign({ publicKey: qaKey, signature, data: payload, version: '0.4.1' }),
    /for version 0\.4\.0, not 0\.4\.1/);
  // An edited trusted comment (a version rewritten after signing) breaks the global signature.
  const rewritten = editSignature((text) => text.replace('version:0.4.0', 'version:0.4.1'));
  assert.throws(() => verifyMinisign({ publicKey: qaKey, signature: rewritten, data: payload, version: '0.4.1' }),
    /trusted comment is not covered/);
  // The same key id with other key bytes: the signature does not verify.
  const pub = Buffer.from(qaKey, 'base64').toString('utf8').split('\n');
  const raw = Buffer.from(pub[1], 'base64');
  raw[raw.length - 1] ^= 1;
  const otherKey = Buffer.from([pub[0], raw.toString('base64'), ''].join('\n')).toString('base64');
  assert.throws(() => verifyMinisign({ publicKey: otherKey, signature, data: payload, version: '0.4.0' }),
    /does not match the package/);
  // Another key id: refused before any arithmetic.
  raw[2] ^= 1;
  const otherId = Buffer.from([pub[0], raw.toString('base64'), ''].join('\n')).toString('base64');
  assert.throws(() => verifyMinisign({ publicKey: otherId, signature, data: payload, version: '0.4.0' }),
    /different key/);
});

test('latest.json lists exactly the three update packages, by their release download URLs', () => {
  const signatures = Object.fromEntries(Object.keys(UPDATER_PACKAGES).map((target) => [target, `sig of ${target}`]));
  const manifest = updateManifest({ version: '0.4.1', tag: 'v0.4.1', pubDate: '2026-12-01T00:00:00.000Z', signatures });
  assert.deepEqual(Object.keys(manifest.platforms).sort(), ['darwin-aarch64-app', 'linux-x86_64-deb', 'windows-x86_64-nsis']);
  assert.equal(manifest.platforms['darwin-aarch64-app'].url,
    'https://github.com/zknpr/SQLite-Explorer-App/releases/download/v0.4.1/SQLite-Explorer-0.4.1-macos-aarch64.app.tar.gz');
  assert.equal(manifest.platforms['linux-x86_64-deb'].url,
    'https://github.com/zknpr/SQLite-Explorer-App/releases/download/v0.4.1/SQLite-Explorer-0.4.1-linux-amd64.deb');
  assert.equal(manifest.platforms['windows-x86_64-nsis'].signature, 'sig of windows-x86_64-nsis');
  assert.equal(manifest.version, '0.4.1');
  // No bare {os}-{arch} key: a copy built some other way finds no package and
  // says it does not update itself (src-tauri/src/updater.rs).
  assert.ok(Object.keys(manifest.platforms).every((key) => key.split('-').length === 3));
  assert.throws(() => updateManifest({ version: '0.4.1', tag: 'v0.4.1', pubDate: 'd',
    signatures: { ...signatures, 'linux-x86_64-deb': '' } }), /no signature for linux-x86_64-deb/);
});

test('the signer runs through node on every platform, never through a .cmd shim', async () => {
  // execFileSync cannot start npm's tauri.cmd on Windows without a shell, so a
  // Windows signing run stopped before uploading anything (Codex review, #9).
  const source = fs.readFileSync(new URL('./sign-update.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /tauri\.cmd/);
  const { signerCommand } = await import('./sign-update.mjs');
  const [node, cli] = signerCommand();
  assert.equal(node, process.execPath);
  assert.match(execFileSync(node, [cli, '--version'], { encoding: 'utf8' }), /^tauri-cli \d/);
});

test('the draft checksums are read in sha256sum format', () => {
  const sums = parseChecksums(`${'a'.repeat(64)}  one.deb\n${'b'.repeat(64)}  two words.exe\nnot a line\n`);
  assert.equal(sums.get('one.deb'), 'a'.repeat(64));
  assert.equal(sums.get('two words.exe'), 'b'.repeat(64));
  assert.equal(sums.size, 2);
});

// The fake gh is a shebang script, which Windows does not run.
const posix = { skip: process.platform === 'win32' ? 'the fake gh is a shebang script' : false };

/** gh as the script uses it: a draft whose SHA256SUMS matches its packages. FAKE_VERIFY is what
 *  `attestation verify` does: its exit status and what it prints. */
const FAKE_GH = `
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(args) + '\\n');
const command = args.slice(0, 2).join(' ');
if (command === 'release view') {
  if (process.env.FAKE_LOGGED_OUT) process.exit(4);
  console.log(JSON.stringify({ isDraft: true, assets: [] }));
} else if (command === 'release download') {
  const dir = args[args.indexOf('--dir') + 1];
  const names = args.filter((arg, at) => args[at - 1] === '--pattern' && arg !== 'SHA256SUMS');
  const sums = names.map((name) => {
    fs.writeFileSync(path.join(dir, name), 'package ' + name);
    return crypto.createHash('sha256').update('package ' + name).digest('hex') + '  ' + name;
  });
  fs.writeFileSync(path.join(dir, 'SHA256SUMS'), sums.join('\\n') + '\\n');
} else if (command === 'attestation verify') {
  const [status, printed] = JSON.parse(process.env.FAKE_VERIFY);
  process.stdout.write(printed);
  process.exit(status);
} else {
  process.exit(9);
}
`;
/** Loaded into every node the script starts: records the signer and ends it, so nothing is ever signed here. */
const NO_SIGNER = `
if (process.argv[2] === 'signer') {
  require('node:fs').appendFileSync(process.env.FAKE_LOG, JSON.stringify(process.argv.slice(2, 4)) + '\\n');
  process.exit(1);
}
`;

/** Runs sign-update.mjs on this checkout's version with the fake gh, a key folder that holds only
 *  the public half, and no Keychain; answers its outcome and every gh and signer command it ran. */
function runSignUpdate(env, { withGh = true } = {}) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sign-update-test-'));
  try {
    const bin = path.join(scratch, 'bin');
    fs.mkdirSync(bin);
    if (withGh) fs.writeFileSync(path.join(bin, 'gh'), `#!${process.execPath}\n${FAKE_GH}`, { mode: 0o755 });
    fs.writeFileSync(path.join(scratch, 'no-signer.cjs'), NO_SIGNER);
    const conf = JSON.parse(fs.readFileSync(new URL('../../src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
    fs.writeFileSync(path.join(scratch, 'update.key.pub'), conf.plugins.updater.pubkey);
    const log = path.join(scratch, 'log');
    fs.writeFileSync(log, '');
    const version = resolveVersion(readVersions());
    const run = spawnSync(process.execPath, [
      fileURLToPath(new URL('./sign-update.mjs', import.meta.url)), `v${version}`, '--key', path.join(scratch, 'update.key')
    ], {
      encoding: 'utf8',
      env: {
        PATH: withGh ? `${bin}${path.delimiter}${process.env.PATH}` : bin,
        TMPDIR: scratch,
        NODE_OPTIONS: `--require ${JSON.stringify(path.join(scratch, 'no-signer.cjs'))}`,
        TAURI_SIGNING_PRIVATE_KEY_PASSWORD: 'unused',
        FAKE_LOG: log,
        ...env
      }
    });
    const commands = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    return { status: run.status, stderr: run.stderr, commands, version };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

test('nothing is signed unless every package has the release workflow\'s attestation for this tag and commit', posix, () => {
  const names = (commands) => commands.map((args) => args.slice(0, 2).join(' '));
  // Attested: all three are checked, each against this checkout's commit, and only then does the signer start.
  const attested = runSignUpdate({ FAKE_VERIFY: JSON.stringify([0, '1\n']) });
  assert.deepEqual(names(attested.commands), ['release view', 'release download',
    'attestation verify', 'attestation verify', 'attestation verify', 'signer sign'], attested.stderr);
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: fileURLToPath(new URL('.', import.meta.url)), encoding: 'utf8'
  }).trim();
  const checks = attested.commands.slice(2, 5);
  assert.deepEqual(checks.map((args) => path.basename(args[2])),
    Object.values(UPDATER_PACKAGES).map((asset) => asset(attested.version)));
  for (const args of checks) {
    assert.deepEqual(args.slice(3), [
      '--repo', REPOSITORY,
      '--signer-workflow', `${REPOSITORY}/.github/workflows/release.yml`,
      '--source-ref', `refs/tags/v${attested.version}`,
      '--source-digest', commit,
      '--format', 'json', '--jq', 'length'
    ]);
  }
  // Refused by gh, or passed by a gh that found none (before 2.67.0 it could exit 0 then).
  for (const outcome of [[1, ''], [0, ''], [0, '0\n']]) {
    const refused = runSignUpdate({ FAKE_VERIFY: JSON.stringify(outcome) });
    assert.equal(refused.status, 1);
    assert.deepEqual(names(refused.commands), ['release view', 'release download', 'attestation verify'], `${outcome}`);
    assert.match(refused.stderr, /gh did not confirm that the release workflow built SQLite-Explorer-/);
    assert.ok(refused.stderr.includes(commit), refused.stderr);
    assert.match(refused.stderr, /Nothing was signed\. Check out the commit/);
  }
});

test('without gh, or without its login, the script says what to do', posix, () => {
  const missing = runSignUpdate({}, { withGh: false });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /gh\) is not installed: install it .*, run gh auth login/);
  const loggedOut = runSignUpdate({ FAKE_LOGGED_OUT: '1' });
  assert.equal(loggedOut.status, 1);
  assert.match(loggedOut.stderr, /gh is not logged in to GitHub: run gh auth login/);
  assert.equal(loggedOut.commands.length, 1);
  // A login that ends between two commands is not taken for a missing attestation.
  const expired = runSignUpdate({ FAKE_VERIFY: JSON.stringify([4, '']) });
  assert.equal(expired.status, 1);
  assert.match(expired.stderr, /gh is not logged in to GitHub: run gh auth login/);
  assert.ok(!expired.commands.some(([command]) => command === 'signer'));
});

test('the release job attests every package the script signs before it drafts the release', () => {
  const workflow = fs.readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const job = workflow.slice(workflow.indexOf('\n  release:\n'));
  const steps = ['assemble.mjs assemble --dist dist ', 'uses: actions/attest-build-provenance@',
    'subject-path: dist/*\n', 'gh release create "$REF_NAME" dist/* '].map((step) => job.indexOf(step));
  assert.ok(steps.every((at, i) => at > (steps[i - 1] ?? 0)), `${steps}`);
  // assemble refuses a dist without exactly these.
  for (const asset of Object.values(UPDATER_PACKAGES)) assert.ok(expectedAssets('0.4.1').includes(asset('0.4.1')));
});

test('the app trusts a minisign Ed25519 key, and the release job archives the macOS update', () => {
  const conf = JSON.parse(fs.readFileSync(new URL('../../src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
  assert.match(parsePublicKey(conf.plugins.updater.pubkey).keyId, /^[0-9a-f]{16}$/);
  const workflow = fs.readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8');
  assert.match(workflow, /asset-name macos-update/);
  assert.match(workflow, /COPYFILE_DISABLE=1 tar -C/);
  const name = execFileSync(process.execPath, [fileURLToPath(new URL('./assemble.mjs', import.meta.url)), 'asset-name', 'macos-update'],
    { encoding: 'utf8' }).trim();
  assert.match(name, /^SQLite-Explorer-\d+\.\d+\.\d+.*-macos-aarch64\.app\.tar\.gz$/);
});
