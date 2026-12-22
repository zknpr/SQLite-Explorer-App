/**
 * Desktop native sidecar entry point. Bundled by scripts/build.mjs
 * (`buildDesktopNativeWorkerSource`) into viewer-dist/native/native-worker-desktop.js
 * and run inside
 * the pinned txiki fork:
 *
 *     tjs run native-worker-desktop.js <dbPath> ro|rw --identity=<dev>:<ino> [--folder=<dev>:<ino>]
 *     tjs run native-worker-desktop.js --unbound
 *
 * The shell runs native-worker-loader.js with the same arguments, which runs this
 * bundle from its bytecode image (scripts/lib/native-image.mjs) or, without it, as is.
 *
 * It is the SAME worker method layer the WASM engine uses —
 * worker/worker.js, byte-untouched apart from its engine
 * seam — executed over the sql.js-shaped `tjs:sqlite` shim
 * (core/native/sqljs-shim.js) and the framed-JSON stdio transport
 * (core/native/stdio-transport.js) instead of WebAssembly and postMessage.
 * The runtime surface (argv binding, engine factory, transport, the `self`
 * global, the orphan watchdog) is native-host.js; this module owns only the
 * lifecycle: host, then worker, then read-until-shutdown.
 *
 * ARGV CONTRACT (the Rust spawn in the Tauri shell must reproduce this
 * verbatim; the sidecar sees it as `tjs.args.slice(3)` — no `--` separator):
 *
 *   argv[0]  absolute canonical path of the ONLY database file this process
 *            may open, passed as a single argument with no quoting or
 *            escaping layer. Compared by exact string equality — the shell
 *            canonicalises, the sidecar does not.
 *   argv[1]  the literal string `ro` (read-only session) or `rw` (writable).
 *            Required: an omitted or unknown token is a spawn bug and fails
 *            closed with the usage exit rather than defaulting to writable.
 *   argv[2]  `--identity=<dev>:<ino>`: the file the shell checked at argv[0]
 *            (native.rs admit_file, FileIdentity::sidecar_argument), which the
 *            open must reach (opened-file.js). Required, like argv[1].
 *   argv[3]  `--folder=<dev>:<ino>`: the folder the shell found that file in
 *            (native.rs FolderPin), where it pinned one; the database and its
 *            journals are then opened through it (native-host.js databaseOpenPath).
 *
 *   or, alone, `--unbound`: a sidecar the shell starts ahead of an open. It
 *   loads and waits; the first frame it reads must be the shell's bind,
 *   `{ "channel": "shell", "content": { "kind": "bind", "path": <canonical
 *   path>, "mode": "ro"|"rw", "identity": "<dev>:<ino>", "folder": "<dev>:<ino>"
 *   or null } }`, which binds it exactly as argv[0] to argv[3] would have
 *   (native-host.js bindFromShell). Any other first frame, or a second bind,
 *   exits with the usage code; until bound no database opens.
 *
 * EXIT CODES:
 *   0  stdin EOF — clean shutdown, and the primary orphan signal (parent
 *      died and the pipe collapsed).
 *   1  transport fatality: frame-stream desync or stdin stream error. The
 *      in-band error frame is flushed first; exiting closes the pipe so the
 *      parent sees EPIPE/EOF instead of blocking against a deaf-alive peer.
 *   2  usage error — malformed argv; nothing was opened.
 *   3  orphaned without EOF — the orphan watchdog saw the parent vanish while
 *      stdin stayed open (write end inherited elsewhere). Abnormal death.
 */

import {
  transport,
  getShutdownReason,
  closeDatabaseForExit,
  EXIT_CLEAN,
  EXIT_TRANSPORT_FATAL
} from './native-host.js';

// Dynamic on purpose: worker.js's module body reads the `self` global the
// host just installed, and a static import would hoist above the host's
// initialisation. Loaded before transport.start(), so no frame can ever
// arrive ahead of the worker's onmessage registration.
await import('../../worker/worker.js');

// start() resolves when reading stops, whatever stopped it. flush() first so
// a queued in-band error frame reaches the parent before the pipe closes.
// Exiting is REQUIRED on every path — it is what turns a dead sidecar into
// EPIPE/EOF at the parent instead of an indefinite block — and the exit code
// is the only signal that distinguishes a desync death from a clean EOF.
await transport.start();
await transport.flush();
// Before either exit: a WAL database this session only read gets its -wal
// and -shm removed again (see closeDatabaseForExit for when it is kept open).
await closeDatabaseForExit();
const shutdownReason = getShutdownReason();
if (shutdownReason.kind === 'eof') tjs.exit(EXIT_CLEAN);
console.error(
  `[native-worker] shutting down: ${shutdownReason.kind} -- ` +
  `${shutdownReason.error?.message ?? ''}`
);
tjs.exit(EXIT_TRANSPORT_FATAL);
