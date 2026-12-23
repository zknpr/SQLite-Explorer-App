/**
 * The sidecar's QuickJS bytecode image on the real binary
 * (viewer/scripts/lib/native-image.mjs).
 *
 * Every other sidecar case runs the shipped loader with the image-only switch
 * set (native-lane.mjs sets it for the whole lane), so each runs the image or
 * fails. These cases hold the rest:
 * - binding: the committed image is this pinned runtime's compile of the
 *   committed bundle, and the committed loader is the one the build writes for
 *   that image (its length and SHA-512), so a stale image cannot pass after a
 *   bundle change or a natives re-pin;
 * - the shipped mode (no switch, as the shell starts a sidecar): the intact
 *   image runs with nothing on stderr;
 * - each refusal (missing, truncated, one byte flipped, a valid image of
 *   another bundle that QuickJS itself loads, and an image QuickJS refuses)
 *   falls back to the bundle after exactly one stderr line naming the reason,
 *   and the sidecar opens and reads the database; under the switch the same
 *   image ends the process with IMAGE_REFUSED_EXIT and that one line, before
 *   any of the worker's code runs.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
    IMAGE_ONLY_SWITCH, IMAGE_REFUSED_EXIT, SIDECAR_IMAGE, SIDECAR_LOADER, SIDECAR_SOURCE, compileImage, loaderSource
} from './native-image.mjs';
import { BUNDLE_PATH, LOADER_PATH, startSidecar } from './native-sidecar-lane.mjs';

const LOADER_MARK = '[native-worker-loader] ';
const WORKER_MARK = '[native-worker] ';

/** The process's environment without the image-only switch: the shell's mode. */
function shippedEnv() {
    const env = { ...process.env };
    delete env[IMAGE_ONLY_SWITCH];
    return env;
}

/**
 * @param {string} binary the pinned runtime (viewer/natives/<host>/)
 * @returns {Promise<number>} checks run
 */
export async function runImageCases(binary, scratch, note) {
    let checks = 0;
    const check = (ok, label, detail = '') => { note(ok, label, detail); checks += 1; };
    const show = (value) => String(JSON.stringify(value)).slice(0, 400);
    const root = fs.realpathSync(fs.mkdtempSync(path.join(scratch, 'image-')));
    // Read here, not at module scope: native-sidecar-lane.mjs imports this module.
    const NATIVE_DIR = path.dirname(BUNDLE_PATH);

    // ---- binding --------------------------------------------------------------
    const committedImage = fs.readFileSync(path.join(NATIVE_DIR, SIDECAR_IMAGE));
    const committedLoader = fs.readFileSync(LOADER_PATH, 'utf8');
    const compileFrom = (name, source) => {
        const dir = path.join(root, name);
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, SIDECAR_SOURCE), source);
        return compileImage(binary, dir);
    };
    const compiled = compileFrom('compile', fs.readFileSync(BUNDLE_PATH));
    check(compiled.equals(committedImage), 'sidecar/image/is-this-runtimes-compile-of-the-bundle',
        compiled.equals(committedImage) ? '' : `compiled ${compiled.length} bytes, committed ${committedImage.length}: run npm run build:viewer`);
    const loaderIsTheBuilds = committedLoader === loaderSource(committedImage);
    check(loaderIsTheBuilds, 'sidecar/image/the-loader-is-the-builds-for-this-image',
        loaderIsTheBuilds ? '' : 'viewer-dist/native/' + SIDECAR_LOADER + ' does not name this image: run npm run build:viewer');

    // ---- the cases --------------------------------------------------------------
    const dbPath = path.join(root, 'image.sqlite');
    const seed = new DatabaseSync(dbPath);
    seed.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('READ');");
    seed.close();
    const runtimeDir = path.dirname(binary);
    const library = fs.readdirSync(runtimeDir).find((name) => /^query-plan\.(dylib|so|dll)$/.test(name));
    // A native folder of its own: the runtime and its reader, the bundle, a loader and an image.
    const folder = (name, image, loader) => {
        const dir = path.join(root, name);
        fs.mkdirSync(dir);
        for (const file of [path.basename(binary), library]) fs.copyFileSync(path.join(runtimeDir, file), path.join(dir, file));
        fs.chmodSync(path.join(dir, path.basename(binary)), 0o755);
        fs.copyFileSync(BUNDLE_PATH, path.join(dir, SIDECAR_SOURCE));
        fs.writeFileSync(path.join(dir, SIDECAR_LOADER), loader);
        if (image !== null) fs.writeFileSync(path.join(dir, SIDECAR_IMAGE), image);
        return dir;
    };
    const flipped = Buffer.from(committedImage);
    flipped[flipped.length >> 1] ^= 0x01;
    // A valid image of another bundle: QuickJS reads it, only the loader's check refuses it.
    const another = compileFrom('another', fs.readFileSync(BUNDLE_PATH, 'utf8') + '\nglobalThis.__sqlxAnotherBundle = 1;\n');
    // An image QuickJS refuses (its bytecode version), under a loader written for
    // its bytes, so the loader's own check passes and QuickJS's reader decides.
    const refusedByQuickJs = Buffer.from(committedImage);
    refusedByQuickJs[0] = (refusedByQuickJs[0] + 1) & 0xff;
    const cases = [
        ['intact', committedImage, committedLoader, null],
        ['missing', null, committedLoader, /it cannot be read/],
        ['truncated', committedImage.subarray(0, committedImage.length >> 1), committedLoader, /it holds \d+ bytes, not \d+/],
        ['flipped', flipped, committedLoader, /its SHA-512 is not the one the build wrote/],
        ['another-bundle', another, committedLoader, /it holds \d+ bytes, not \d+|its SHA-512 is not the one the build wrote/],
        ['refused-by-quickjs', refusedByQuickJs, loaderSource(refusedByQuickJs), /QuickJS refused it/]
    ];
    for (const [name, image, loader, reason] of cases) {
        const label = (what) => `sidecar/image/${name}/${what}`;
        const dir = folder(name, image, loader);
        const runtime = path.join(dir, path.basename(binary));
        if (name === 'another-bundle') {
            // Control: QuickJS loads it, so the loader's check is what refuses it.
            const read = spawnSync(runtime, ['eval', `tjs.readFile(${JSON.stringify(SIDECAR_IMAGE)}).then((b) => { tjs.engine.deserialize(b); console.log('read'); })`],
                { cwd: dir, encoding: 'utf8', timeout: 30000 });
            check(read.status === 0 && read.stdout.trim() === 'read', label('quickjs-reads-it'), show({ status: read.status, out: read.stdout, err: read.stderr }));
        }
        // As the shell starts it: no switch. The intact image runs silently; any
        // other falls back to the bundle after one line naming why, and answers.
        const session = startSidecar(runtime, dbPath, 'rw', { cwd: dir, script: SIDECAR_LOADER, imageOnly: false, env: shippedEnv() });
        try {
            const init = await session.invoke('initializeDatabase', ['image.sqlite', { path: dbPath, readOnlyMode: false, queryTimeout: 30000 }]);
            const read = await session.invoke('executeReadQuery', ['SELECT v FROM t']);
            session.endStdin();
            const exit = await session.untilExit();
            const lines = session.stderr.split('\n').filter(Boolean);
            const answered = init.content?.success === true && read.content?.data?.rows?.[0]?.[0] === 'READ' && exit === 0;
            if (reason === null) {
                check(answered && lines.length === 0, label('runs-with-nothing-on-stderr'), show({ init: init.content, exit, lines }));
            } else {
                check(answered && lines.length === 1 && lines[0].startsWith(LOADER_MARK) && reason.test(lines[0]) && lines[0].endsWith('; running ' + SIDECAR_SOURCE),
                    label('falls-back-after-one-line'), show({ init: init.content, read: read.content?.data?.rows, exit, lines }));
            }
        } finally {
            if (session.exitCode === null) session.child.kill('SIGKILL');
        }
        // Under the switch, with no arguments: the image's code answers with the
        // worker's usage exit (2); a refused image ends with IMAGE_REFUSED_EXIT and
        // its one line, and no worker code runs.
        const usage = spawnSync(runtime, ['run', SIDECAR_LOADER], {
            cwd: dir, encoding: 'utf8', timeout: 30000, env: { ...shippedEnv(), [IMAGE_ONLY_SWITCH]: '1' }
        });
        const lines = String(usage.stderr).split('\n').filter(Boolean);
        if (reason === null) {
            check(usage.status === 2 && lines.length === 1 && lines[0].startsWith(WORKER_MARK), label('image-only-runs-the-image'), show({ status: usage.status, lines }));
        } else {
            check(usage.status === IMAGE_REFUSED_EXIT && lines.length === 1 && lines[0].startsWith(LOADER_MARK) && reason.test(lines[0]),
                label('image-only-exits-after-one-line'), show({ status: usage.status, lines }));
        }
    }
    fs.rmSync(root, { recursive: true, force: true });
    return checks;
}
