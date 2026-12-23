/**
 * The native sidecar's QuickJS bytecode image, and the loader the shell runs.
 *
 * WHY. QuickJS parses about 0.054 ms of source per KB at each start, and the
 * worker bundle (native-worker-desktop.js) is over 340 KB: every sidecar the
 * shell starts (a cold open, the window's spare) paid for that parse. The build
 * compiles the bundle once with the pinned runtime (tjs.engine.compile, then
 * tjs.engine.serialize) into native-worker-desktop.bytecode, and the shell runs
 * native-worker-loader.js, which deserializes the image and evaluates it.
 *
 * TRUST. Loading QuickJS bytecode is running native code (QuickJS's
 * SECURITY.md: its reader is not a validator), so the image is trusted exactly
 * as the runtime and the bundle are: it ships inside the signed app, is in the
 * sha256 manifest, and is a pure function of the committed bundle and the
 * pinned runtime (scripts/build-viewer.mjs --check rebuilds it on every CI host
 * and requires the same bytes; the native lane recompiles it and compares). The
 * loader checks the image's length and SHA-512 against the values the build
 * wrote into it before QuickJS reads a byte: QuickJS's own checksum is not
 * cryptographic, and a damaged or stale image must never reach its reader.
 * Nothing a path, the environment or a page supplies chooses what the loader
 * reads: the image and the source are fixed names beside the loader.
 *
 * FALLBACK. A missing, short, changed or refused image runs the source bundle
 * instead, after ONE line on stderr naming why. The shell copies it to its own
 * stderr, which an installed app does not show (a Windows release build has no
 * console), so checks hold each platform to the image: the native lane on macOS,
 * scripts/qa/native-image-host-check.mjs on Linux and Windows in CI and on every
 * platform the release workflow packages. The fallback runs only before the
 * image's evaluation starts: past that, a failure is the sidecar's own, and the
 * source must not run after the image's code did. The native lane sets
 * IMAGE_ONLY_SWITCH in the sidecar's environment, where a refusal exits with
 * IMAGE_REFUSED_EXIT instead; the shell's spawn environment is an allowlist that
 * never carries it (native.rs SPAWN_ENV_ALLOWLIST), so nothing the page controls
 * can put a sidecar in it.
 *
 * RE-PIN. The image belongs to the runtime that compiled it: QuickJS refuses
 * another bytecode version, but a runtime that kept the version byte with other
 * opcodes would run it wrongly. So every natives re-pin, like every bundle
 * change, rebuilds viewer-dist (npm run build:viewer), and check:viewer and the
 * native lane fail on an image that is not the pinned runtime's compile of the
 * committed bundle.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The worker bundle: the loader's fallback, and what the shell's method and transfer pins scan. */
export const SIDECAR_SOURCE = 'native-worker-desktop.js';
/** The bundle's QuickJS bytecode image. */
export const SIDECAR_IMAGE = 'native-worker-desktop.bytecode';
/** The script the shell runs (native.rs SIDECAR_SCRIPT). */
export const SIDECAR_LOADER = 'native-worker-loader.js';
/** "1" in a sidecar's environment: a refused image exits rather than run the source (the native lane). */
export const IMAGE_ONLY_SWITCH = 'SQLX_NATIVE_IMAGE_ONLY';
/** The loader's exit code for a refused image under IMAGE_ONLY_SWITCH (0-3 are the worker's own). */
export const IMAGE_REFUSED_EXIT = 4;
/** QuickJS's next-collection mark the image branch starts from, in bytes (see loaderSource). */
export const IMAGE_GC_FLOOR = 16 * 1024 * 1024;

const NATIVES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'natives');
const REFRESH_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'refresh-natives.mjs');

/**
 * The pinned runtimes' SHA-256 by "<target>/<binary>", read from the pin in
 * refresh-natives.mjs (which runs a refresh when imported, so it is read, not
 * imported). Its lines are the form the refresh's own tests patch
 * (artifact_refresh_policy.test.ts); any other line in the object refuses.
 */
export function pinnedRuntimeHashes(script = REFRESH_SCRIPT) {
  const text = fs.readFileSync(script, 'utf8');
  const block = text.match(/\nconst PINNED_SHA256 = Object\.freeze\(\{\n([^}]*)\n\}\);\n/);
  if (!block) throw new Error(`cannot read PINNED_SHA256 from ${script}`);
  const pins = {};
  for (const line of block[1].split('\n')) {
    const entry = line.match(/^ {2}'([a-z0-9_-]+\/tjs(?:\.exe)?)': '([0-9a-f]{64})',?$/);
    if (!entry || Object.hasOwn(pins, entry[1])) throw new Error(`cannot read the pin line ${JSON.stringify(line)} in ${script}`);
    pins[entry[1]] = entry[2];
  }
  return Object.freeze(pins);
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** This host's natives target (named as build-viewer.mjs names them), or null where none is pinned. */
export function hostTarget(platform = process.platform, arch = process.arch, pins = pinnedRuntimeHashes()) {
  const cpu = { arm64: 'aarch64', x64: 'x86_64' }[arch];
  const os = { darwin: 'macos', linux: 'linux-gnu', win32: 'windows' }[platform];
  if (!cpu || !os) return null;
  const target = `${cpu}-${os}`;
  return Object.hasOwn(pins, `${target}/${platform === 'win32' ? 'tjs.exe' : 'tjs'}`) ? target : null;
}

/**
 * The pinned tjs that runs on this host, checked against its pin before anything
 * runs it. Throws, naming why, where there is none: a build never skips the
 * image, so a host with no runnable pinned runtime cannot build the viewer.
 */
export function pinnedHostRuntime({ natives = NATIVES, pins = pinnedRuntimeHashes(), platform = process.platform, arch = process.arch } = {}) {
  const target = hostTarget(platform, arch, pins);
  if (target === null) {
    throw new Error(`no pinned tjs runs on this host (${platform}-${arch}): the viewer build compiles the sidecar's ` +
      'bytecode image with the host\'s pinned runtime, so build on macOS (arm64, x64), glibc Linux (arm64, x64) or x64 Windows');
  }
  const name = platform === 'win32' ? 'tjs.exe' : 'tjs';
  const file = path.join(natives, target, name);
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (error) {
    throw new Error(`cannot read the host's pinned runtime ${file}: ${error.message}`);
  }
  const actual = sha256(bytes);
  const pinned = pins[`${target}/${name}`];
  if (actual !== pinned) {
    throw new Error(`${file} is not the pinned runtime (sha256 ${actual}, pinned ${pinned}); ` +
      'restore it with viewer/scripts/refresh-natives.mjs');
  }
  return { target, file };
}

/**
 * Compiles nativeDir/SIDECAR_SOURCE into nativeDir/SIDECAR_IMAGE with runtime and
 * returns the image. The module's name is the source's file name, with no host
 * path, so the image is the same bytes wherever it is built. The runtime runs in
 * nativeDir with relative names: the Windows runtime's argv loses characters
 * outside the ANSI code page, which a checkout's path may have. The program holds
 * no double quote, so nothing in it needs escaping on a Windows command line.
 */
export function compileImage(runtime, nativeDir) {
  const program = `tjs.readFile('${SIDECAR_SOURCE}')` +
    `.then((source) => tjs.writeFile('${SIDECAR_IMAGE}', ` +
    `tjs.engine.serialize(tjs.engine.compile(source, '${SIDECAR_SOURCE}'))))` +
    '.catch((error) => { console.error(String(error?.stack ?? error)); tjs.exit(1); })';
  fs.rmSync(path.join(nativeDir, SIDECAR_IMAGE), { force: true });
  try {
    execFileSync(runtime, ['eval', program], { cwd: nativeDir, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 });
  } catch (error) {
    const said = String(error.stderr ?? '').trim() || error.message;
    throw new Error(`${runtime} could not compile ${SIDECAR_SOURCE} (exit ${error.status ?? error.signal ?? error.code}): ${said}`);
  }
  const image = fs.readFileSync(path.join(nativeDir, SIDECAR_IMAGE));
  if (image.length === 0) throw new Error(`${runtime} wrote an empty ${SIDECAR_IMAGE}`);
  return image;
}

/**
 * The loader for one image: the image's length and SHA-512 are written into it,
 * so a loader belongs to exactly one image. Kept short: it is the one file the
 * runtime parses at every start. The image is read beside the loader, through
 * the folder tjs resolves for the script the shell names (import.meta.dirname);
 * the fallback is imported by the relative name the module loader resolves the
 * same way.
 *
 * The image branch raises QuickJS's next-collection mark to IMAGE_GC_FLOOR before
 * it evaluates. Parsing the bundle left that mark at 3.9 MB (0.4.1) and 4.1 MB
 * (the bundle before the image); the image's smaller start leaves it at 2.6 MB,
 * so the sidecar's first collection fell in a ready spare's bind (+0.29 ms on
 * the shell's handshake). At 4 MiB it fell in the first 5,000-row page instead
 * (+0.5 ms on 0.4.1); at 16 MiB that page is 1.3 ms faster than 0.4.1's and the
 * sidecar holds no more memory after it than at 4 MiB (all measured on macOS).
 * Only cycles wait for a collection: QuickJS frees the rest at once. After its
 * first collection the mark is QuickJS's own again. The fallback keeps the
 * source's.
 */
export function loaderSource(image) {
  const digest = createHash('sha512').update(image).digest('hex');
  return `// The native sidecar's entry, written by scripts/build-viewer.mjs (viewer/scripts/lib/native-image.mjs).
// Runs the worker from ${SIDECAR_IMAGE} if it is the image the build made, else from ${SIDECAR_SOURCE}.
import { createHash } from 'tjs:hashing';

const IMAGE_BYTES = ${image.length};
const IMAGE_SHA512 = '${digest}';

async function readImage() {
    const here = import.meta.dirname;
    if (typeof here !== 'string') return 'the loader has no folder';
    let bytes;
    try {
        bytes = await tjs.readFile(here + '/${SIDECAR_IMAGE}');
    } catch (error) {
        return 'it cannot be read: ' + (error?.message ?? error);
    }
    if (bytes.length !== IMAGE_BYTES) return 'it holds ' + bytes.length + ' bytes, not ' + IMAGE_BYTES;
    if (createHash('sha512').update(bytes).digest() !== IMAGE_SHA512) return 'its SHA-512 is not the one the build wrote';
    try {
        return { module: tjs.engine.deserialize(bytes) };
    } catch (error) {
        return 'QuickJS refused it: ' + (error?.message ?? error);
    }
}

const image = await readImage();
if (typeof image === 'string') {
    const imageOnly = tjs.env.${IMAGE_ONLY_SWITCH} === '1';
    console.error('[native-worker-loader] the bytecode image is not used: ' + image.replace(/\\s+/g, ' ').slice(0, 240) +
        (imageOnly ? '; ${IMAGE_ONLY_SWITCH} is set, exiting' : '; running ${SIDECAR_SOURCE}'));
    if (imageOnly) tjs.exit(${IMAGE_REFUSED_EXIT});
    await import('./${SIDECAR_SOURCE}');
} else {
    if (tjs.engine.gc.threshold < ${IMAGE_GC_FLOOR}) tjs.engine.gc.threshold = ${IMAGE_GC_FLOOR};
    await tjs.engine.evalBytecode(image.module);
}
`;
}

/**
 * Compiles the image from the bundle in nativeDir with runtime and writes the
 * image and its loader beside it. Returns both.
 */
export function stageNativeImage(nativeDir, runtime) {
  const image = compileImage(runtime, nativeDir);
  const loader = loaderSource(image);
  fs.writeFileSync(path.join(nativeDir, SIDECAR_LOADER), loader);
  return { image, loader };
}
