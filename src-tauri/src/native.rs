//! Native engine sidecar: lifecycle, framed-JSON proxy, and the OUTER two
//! layers of the desktop's three-layer path authority.
//!
//! The sidecar is the `native/native-worker-desktop.js` bundle that
//! `npm run build:viewer` builds from `viewer/core/native/` (the
//! byte-identical worker method layer over a `tjs:sqlite` sql.js shim), run
//! inside the pinned txiki binary:
//!
//!     tjs run native-worker-desktop.js <dbPath> ro|rw
//!
//! (`tjs.args.slice(3)` — two positional args, NO `--` separator. Exit codes:
//! 0 clean stdin EOF, 1 transport-fatal, 2 usage, 3 orphan watchdog.)
//!
//! SECURITY MODEL. The webview renders untrusted DB content, so every byte of
//! every `native_rpc` envelope is attacker-controlled in the threat model. A
//! compromised webview must not become an arbitrary file read/write:
//!
//!   layer 1  `native_open` only accepts paths already in the session
//!            allowlist (dialog-picked / OS-delivered — the same gate
//!            `read_database_bytes` uses), then binds the sidecar to the
//!            canonicalised path via argv.
//!   layer 2  (sidecar-side, viewer/core/native) the engine factory refuses any
//!            `initializeDatabase` whose `config.path` differs from its argv
//!            path, refuses rw opens on an `ro` spawn, and blocks the SQL
//!            escape hatches (ATTACH/DETACH, VACUUM INTO) at the shim.
//!   layer 3  `native_rpc` resolves the target sidecar by `DbId` (below),
//!            then parses every envelope and refuses anything it cannot
//!            classify, plus any path-bearing method whose path is not
//!            exactly THAT sidecar's bound path. Fail closed: unparseable or
//!            unlisted envelopes are refused, never forwarded.
//!
//! ROUTING AUTHORITY (N sidecars). The shell holds a registry of open
//! sidecars keyed by an opaque, shell-issued `DbId`, and the DbId — never
//! inference — decides which sidecar an envelope reaches. This matters
//! because most envelopes carry NO path at all (`runQuery`, every mutation,
//! `undoModification`): with more than one sidecar and no id, they would
//! route to whichever one the shell happened to consider current, so DB-A's
//! SQL could read and write DB-B's file. Unknown, closed, and malformed ids
//! are one indistinguishable structured refusal; nothing ever falls back to
//! another sidecar. The webview cannot invent a meaningful id: ids are
//! counter tokens the shell issues only after an open passed layer 1, so they
//! only ever name a sidecar the shell itself bound to an allowlisted path.
//!
//! The Rust side is a FRAMING PROXY, not a codec: payloads are opaque JSON
//! forwarded verbatim (the `__type` BigInt/Uint8Array/Error markers are the
//! webview transport's concern); only `content.messageId` (routing) and the
//! layer-3 fields are ever inspected.
//!
//! SHELL-ORIGINATED EXPORT ROUTE. Exports larger than the 16 MiB frame cap
//! never ride a frame: the two `native_export_*` commands dialog-pick a dest,
//! create a shell-owned 0700 temp directory NEXT TO it, and send the sidecar
//! a `{channel:"shell", content:{kind:"export", …, tempPath, stage}}` request
//! (`stage`: the temp directory's identity, which the sidecar checks the folder it
//! writes in against; `ExportStage`); the
//! sidecar writes the export at that exact path and replies with a path-sized
//! result, which the shell atomically renames into the dest. The envelope is
//! SHELL-CONSTRUCTED and does not pass `gate_envelope` — and, conversely, the
//! gate guarantees no WEBVIEW envelope can ever impersonate it: anything that
//! is not `{channel:"rpc", kind:"invoke", targetMethod ∈ KNOWN_METHODS ∪
//! TRANSPORT_METHODS}` is refused, and the `__shell` messageId namespace is
//! reserved. The webview names NO path anywhere in the export flow (dest is
//! the user's dialog pick, tempPath is the shell's own).

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};

// ---------------------------------------------------------------------------
// Wire constants (must mirror viewer/core/native/frame-codec.js exactly;
// pinned cross-language by viewer/tests/fixtures/native-frames.{bin,json})
// ---------------------------------------------------------------------------

/// Frame = u32 big-endian payload length || UTF-8 JSON payload. The prefix
/// counts the payload only; the 4 header bytes are not included.
pub(crate) const MAX_FRAME_BYTES: u32 = 16 * 1024 * 1024; // inclusive, both directions

/// Declared lengths in (cap, 4×cap] are drained-and-resynchronised — the
/// number is plausibly a buggy-but-honest peer's oversized frame and the
/// bytes really are coming, so consuming exactly that many resynchronises at
/// the next frame boundary. Anything above is not a length at all
/// (desync/garbage): draining it would eat the real stream, so the reader
/// stops instead. Same two-tier policy as the JS codec; a Rust reader that
/// drains everything reintroduces the eat-everything bug on this side.
pub(crate) const MAX_DRAIN_BYTES: u64 = 4 * MAX_FRAME_BYTES as u64; // inclusive

/// Mirrors the extension's `INIT_TIMEOUT` (src/nativeWorker.ts): how long
/// `native_open` waits for the spawned sidecar to answer the init ping.
const INIT_TIMEOUT: Duration = Duration::from_secs(10);

/// Grace period between asking a sidecar to exit (stdin EOF) and SIGKILL.
const SHUTDOWN_WAIT: Duration = Duration::from_secs(2);
const EXIT_POLL: Duration = Duration::from_millis(25);

/// Spawn env allowlist, VERBATIM from the extension's `buildSpawnEnv`
/// (src/nativeWorker.ts): the child env is REPLACED, not
/// extended — parent secrets (tokens, cloud creds) must not reach a process
/// that executes attacker-influenced SQL. TMPDIR is load-bearing: the
/// sidecar's exportDatabase writes its VACUUM INTO temp file under it.
#[cfg(not(windows))]
const SPAWN_ENV_ALLOWLIST: [&str; 6] = ["HOME", "TMPDIR", "TZ", "LANG", "LC_ALL", "LC_CTYPE"];
// Windows needs its loader root and temporary-directory variables. Keep the
// same narrow list as the extension instead of inheriting the parent's secrets.
#[cfg(windows)]
const SPAWN_ENV_ALLOWLIST: [&str; 5] = ["SystemRoot", "TEMP", "TMP", "PATH", "PATHEXT"];

#[cfg(not(windows))]
const SIDECAR_BINARY: &str = "tjs";
#[cfg(windows)]
const SIDECAR_BINARY: &str = "tjs.exe";
const SIDECAR_SCRIPT: &str = "native-worker-desktop.js";
#[cfg(target_os = "macos")]
const QUERY_PLAN_LIBRARY: &str = "query-plan.dylib";
#[cfg(target_os = "linux")]
const QUERY_PLAN_LIBRARY: &str = "query-plan.so";
#[cfg(windows)]
const QUERY_PLAN_LIBRARY: &str = "query-plan.dll";

/// Outgoing-frame queue depth, PER SIDECAR (each has its own writer thread
/// and its own queue). The sidecar is a synchronous engine draining stdin
/// sequentially, and the host keeps at most one native frame per database in
/// flight (desktop-host.js chains every call on an entry, both native exports
/// included, from the transport port on), so legitimate in-flight writes are 1
/// per sidecar and ERR_NATIVE_WRITE_BACKPRESSURE is unreachable from a
/// well-behaved page. A value larger than one frame crosses as `nativeTransfer`
/// pieces, each its own frame. The cap stays the shell's own bound, not the
/// page's: it bounds worst-case buffered memory
/// when a hostile or wedged child stops reading: 4 × `MAX_FRAME_BYTES`
/// (16 MiB) = 64 MiB per sidecar, and `MAX_NATIVE_SIDECARS` (16) bounds how
/// many sidecars can exist at once — 1 GiB total, the derivation that fixes
/// that constant.
const WRITE_QUEUE_CAP: usize = 4;

/// Integer messageIds outside ±(2^53 − 1) are refused: the sidecar echoes
/// ids through JS number semantics, so a larger id comes back rounded and
/// the response can never route — the same strand class the float refusal
/// exists to prevent.
const JS_MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// messageId namespace reserved for SHELL-originated requests (the init
/// handshake and the export route). `gate_envelope` refuses any webview
/// envelope whose messageId bears this prefix, so a compromised page can
/// neither squat a shell request's pending slot ahead of time (`submit`
/// refuses duplicate ids — a squatted id would DoS the export) nor race a
/// shell-routed reply. The webview's own ids are `rpc_<n>_<ts>`.
const SHELL_MESSAGE_ID_PREFIX: &str = "__shell";

/// messageId of the shell's own init ping. Only live between spawn and open
/// returning, before the sidecar is in the registry at all (so no DbId exists
/// for the webview to aim at it) — and inside the reserved `__shell`
/// namespace like every shell-originated id.
const HANDSHAKE_MESSAGE_ID: &str = "__shell_init_ping";
/// The argv of a sidecar started before its database is known (`spawn_unbound`),
/// in place of `<path> ro|rw`: native-host.js waits for the shell's bind frame
/// (`bind_frame`) and opens nothing before it.
const UNBOUND_ARGUMENT: &str = "--unbound";

/// Shell-side backstop on ONE `native_rpc` await (`rpc_awaited`).
///
/// The shell used to rely on a single bound here — "the sidecar's own query
/// deadline stops runaway SQL" — and that deadline is read out of the
/// `initializeDatabase` config, i.e. out of WEBVIEW-supplied data
/// (`MAX_QUERY_TIMEOUT_MS` is why the gate now inspects it). A bound the
/// attacker supplies is not a bound, so the shell keeps its own, independent
/// of anything the page sends. Deliberately well above the gate's ceiling:
/// in normal operation the sidecar's own deadline fires first and this only
/// covers a sidecar that ignores it (or wedges before arming it).
///
/// Expiry costs the sidecar nothing — there is no cancel channel, so it keeps
/// chewing — but it unregisters the pending entry (a late reply then routes
/// nowhere and is logged) and hands the page a structured error instead of a
/// promise that never settles.
const RPC_TIMEOUT: Duration = Duration::from_secs(600);

/// Ceiling the gate enforces on a webview-supplied `initializeDatabase`
/// `config.queryTimeout` (milliseconds). The shipped sidecar arms its query
/// deadline from that field — `Number.isFinite(v) && v > 0 ? v : 30000` — so
/// without this a page could send `1e12` and disarm the only bound the
/// sidecar has on runaway SQL. Absent is fine (the sidecar's own 30 s default
/// applies); present-and-absurd is refused rather than silently clamped,
/// because the envelope is forwarded VERBATIM and rewriting webview bytes at
/// the boundary is a bigger change than refusing them. 5 minutes is two
/// orders of magnitude above the 30 s default and far above any value the
/// viewer's settings modal offers.
const MAX_QUERY_TIMEOUT_MS: f64 = 300_000.0;

/// How long the shell waits for an export-result. Unlike `rpc_awaited`
/// (bounded only by `RPC_TIMEOUT`, ten minutes out), this
/// await MUST be time-bounded: the sidecar's documented behaviour for a
/// shell-channel message it cannot handle (unknown kind, missing id — e.g. a
/// stale pre-export-route bundle) is DROP with only a stderr log, so no
/// fanout would ever resolve the wait. 120 s covers a 512 MiB (the desktop
/// export ceiling) VACUUM INTO / CSV materialisation on the supported
/// hardware with a wide margin. On timeout the sidecar is not stopped (its
/// session holds the user's unsaved edits), so it may still write to the path
/// it was given: the staging folder is parked on the sidecar
/// (`SidecarCore::park`) and removed when its late reply routes or the
/// sidecar process is reaped, never freed for someone else to take the name
/// meanwhile.
const EXPORT_TIMEOUT: Duration = Duration::from_secs(120);

/// Monotonic counter for export messageIds and temp-dir names. Uniqueness
/// within the process is the requirement, not unpredictability: the webview
/// cannot use the `__shell` id namespace at all, and the temp-dir name's
/// unpredictability (pid + seq + nanos, mirroring lib.rs `temp_path_for`)
/// only defends against the park-a-file-on-a-predictable-name save-DoS — the
/// exclusive mkdir is the actual security control.
static EXPORT_SEQ: AtomicU64 = AtomicU64::new(0);

// ---------------------------------------------------------------------------
// Frame codec (Rust side of the pipe)
// ---------------------------------------------------------------------------

#[derive(Debug)]
pub(crate) enum InboundFrame {
    /// A well-formed frame's payload bytes (≤ cap), boundary-exact.
    Frame(Vec<u8>),
    /// Over-cap but ≤ 4×cap: the payload was consumed and discarded; the
    /// stream is resynchronised at the next frame boundary.
    Drained { declared: u64 },
    /// Impossible declared length (> 4×cap): unrecoverable desync. Nothing
    /// past the header was consumed; the caller must stop reading.
    Desync { declared: u64 },
    /// Clean end of stream (EOF exactly at a frame boundary).
    Eof,
}

/// Reads one frame. The header is read UNSIGNED — `u32::from_be_bytes` cannot
/// go negative, which is precisely why this must never be widened through a
/// signed type: a signed read turns declared lengths ≥ 0x80000000 negative,
/// slips the cap check, and hangs the reader forever (the fixture's
/// `signedTrapHeader` pins this).
pub(crate) fn read_frame(r: &mut impl Read) -> io::Result<InboundFrame> {
    let mut header = [0u8; 4];
    let mut filled = 0;
    while filled < 4 {
        match r.read(&mut header[filled..]) {
            // EOF before any header byte is the clean end of stream; EOF
            // mid-header means the peer died mid-frame — surfaced, not eaten.
            Ok(0) if filled == 0 => return Ok(InboundFrame::Eof),
            Ok(0) => {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "sidecar stream ended inside a frame header",
                ))
            }
            Ok(n) => filled += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    let declared = u32::from_be_bytes(header) as u64;
    if declared <= MAX_FRAME_BYTES as u64 {
        let mut payload = vec![0u8; declared as usize];
        r.read_exact(&mut payload)?;
        Ok(InboundFrame::Frame(payload))
    } else if declared <= MAX_DRAIN_BYTES {
        // Consume EXACTLY the declared bytes without buffering them. A short
        // count is the peer dying mid-drain — an error, not a resync.
        let copied = io::copy(&mut r.by_ref().take(declared), &mut io::sink())?;
        if copied != declared {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "sidecar stream ended inside an oversized frame being drained",
            ));
        }
        Ok(InboundFrame::Drained { declared })
    } else {
        Ok(InboundFrame::Desync { declared })
    }
}

/// Writes one frame, enforcing the (inclusive) cap on the outgoing payload —
/// the same bound the sidecar enforces on its own sends.
pub(crate) fn write_frame(w: &mut impl Write, payload: &[u8]) -> Result<(), String> {
    if payload.len() as u64 > MAX_FRAME_BYTES as u64 {
        return Err(format!(
            "ERR_NATIVE_FRAME_TOO_LARGE: outgoing envelope is {} bytes; the frame cap is {} bytes (inclusive)",
            payload.len(),
            MAX_FRAME_BYTES
        ));
    }
    let header = (payload.len() as u32).to_be_bytes();
    w.write_all(&header)
        .and_then(|_| w.write_all(payload))
        .and_then(|_| w.flush())
        .map_err(|e| format!("ERR_NATIVE_SIDECAR_EXITED: could not write to the sidecar: {e}"))
}

// ---------------------------------------------------------------------------
// Envelope gate (path-authority layer 3) + messageId routing keys
// ---------------------------------------------------------------------------

/// Routing key for the pending-request map. JSON numbers are normalised
/// (u64 first, i64 for negatives) so an id round-trips to the same key when
/// the sidecar echoes it; non-integer numbers cannot be re-serialised
/// byte-reliably and are refused outbound / logged inbound.
#[derive(Clone, PartialEq, Eq, Hash, Debug)]
pub(crate) enum MessageKey {
    UInt(u64),
    Int(i64),
    Str(String),
}

fn message_key_of(id: &serde_json::Value) -> Option<MessageKey> {
    match id {
        serde_json::Value::String(s) => Some(MessageKey::Str(s.clone())),
        serde_json::Value::Number(n) => {
            // Range-limited to the JS safe-integer range — see
            // JS_MAX_SAFE_INTEGER. (The as_i64 branch is only reachable for
            // negatives; non-negatives always satisfy as_u64.)
            if let Some(u) = n.as_u64() {
                (u <= JS_MAX_SAFE_INTEGER).then_some(MessageKey::UInt(u))
            } else {
                n.as_i64()
                    .filter(|i| *i >= -(JS_MAX_SAFE_INTEGER as i64))
                    .map(MessageKey::Int)
            }
        }
        _ => None,
    }
}

/// Every method the worker layer's dispatch table exposes, pinned from
/// `viewer/worker/worker.js` (`const methods = {…}`), the
/// source `native-worker-desktop.js` is built from. scripts/build-viewer.mjs
/// refuses a build whose bundled dispatch table differs from this list.
///
/// PATH AUDIT (layer 3's ground truth — re-verify on every artifact re-pin):
/// the ONLY method whose payload carries a filesystem path consumed as one is
/// `initializeDatabase` — payload is `[filename, config]` where `filename` is
/// a display-only string and `config.path` is the file the engine opens
/// (checked against the bound path below; sidecar layer 2 re-checks it).
/// Verified for the rest: `setPragma` is allowlisted to 7 non-path pragmas
/// with `[a-zA-Z0-9_-]+`-sanitised values; `exportDatabase`/`exportTable`
/// return content in-band (no target path); `refreshFile` takes no arguments;
/// every other payload is table/column/view names, SQL text (path escapes in
/// SQL — ATTACH, VACUUM INTO — are blocked sidecar-side at the shim), record
/// ids, cell values, or byte-count budgets (see the entries). The request a
/// `REQUEST_TRANSFER_METHODS` entry receives in pieces is the same payload,
/// assembled by the sidecar. Methods NOT in this list are refused, not forwarded:
/// a method added to the worker must be re-audited here before the shell will
/// carry it (drift fails loud instead of silently widening the boundary).
const KNOWN_METHODS: [&str; 42] = [
    "initializeDatabase",
    "runQuery",
    "runConsole",
    // 1.8 read workspace: SQL text, positional values and an Explain flag.
    // No file paths; the same bound connection and shim SQL restrictions apply.
    "executeReadQuery",
    "getCellMetadata",
    "openCellReadSession",
    "readCellChunk",
    "closeCellReadSession",
    "exportDatabase",
    "exportTable",
    "fetchTableData",
    "fetchTableCount",
    "fetchSchema",
    "getTableInfo",
    // Snapshot of import destination columns and schema. Table name only;
    // expectedSchemaVersion on importRows is an opaque token, never a path.
    "getImportTarget",
    "getPragmas",
    "setPragma",
    "updateCell",
    "replaceOversizedCell",
    "insertRow",
    // Added in the v1.7.2 merge (2026-09-07), a sibling of `insertRow`:
    // `insertRowWithHistory(table, data, maxEditValueBytes, undoLimit)` — a table
    // name, the row's column values, a byte limit, and the undo limit. It delegates
    // to the same internal insert as `insertRow` with undo-history capture on.
    // THE UNDO LIMIT, the same slot on deleteRows, importRows and updateCellBatch:
    // a bare non-negative byte count (the older form, still accepted), or the
    // object the desktop host now sends, `{limitBytes, reservedBytes, setting,
    // raisable?}`: the configured maxUndoMemory and what the rest of the history
    // entry takes, both byte counts; `setting`, a display string of at most 120
    // characters naming the setting; and `raisable: false` when the limit is at
    // the setting's maximum. The worker only ever uses the last two to word a
    // refusal's message: never a path the sidecar opens, never SQL. The gate checks no
    // argument shapes here, as for every worker method but initializeDatabase.
    // NO filesystem path, so layer 3 needs no path check beyond DbId resolution.
    "insertRowWithHistory",
    // Added with the desktop CSV/JSON import (2026-09-07):
    // `importRows(table, rows, options)` — a table name, an array of
    // `{column: value}` row objects the page mapped from a parsed CSV/JSON
    // source, and an options object of three budgets (`maxEditValueBytes`,
    // `maxUndoSnapshotBytes`, now the undo limit described at insertRowWithHistory,
    // and `maxSnapshotTransportBytes`). It runs every row
    // inside one savepoint and answers the compact post-image set the host
    // records as one undo entry (now its history handle: the rows' images stay in
    // the sidecar's TEMP tables, viewer/worker/engine-history.js, and the answer
    // carries the rows' ids at most). The FILE never reaches the worker: the shell
    // reads it through `read_import_text` (lib.rs, its own read-only allowlist)
    // and the page parses it. NO filesystem path in the payload, so layer 3
    // needs no path check beyond DbId resolution. `maxSnapshotTransportBytes`
    // is no longer sent or read (no snapshot crosses): a byte count if present.
    "importRows",
    // `deleteRows(table, request, undoLimit)`: `request` is
    // `{identity, keyColumns?, ids, n, identityBytes}` (src/core/history-codec.ts
    // encodeRowIds): `ids` one JSON text of tagged row identities, bound as a
    // value and expanded by SQLite (jsonb_each), never SQL text; the rest kinds,
    // column names and counts. The third argument is the undo limit (see
    // insertRowWithHistory). The answer is the history handle; the rows' images
    // stay in the sidecar. No path.
    "deleteRows",
    "deleteColumns",
    // Audited on admission (the drift pin refused the sync until this entry
    // existed): v1.7.2 replaced `findColumnDependencies` with
    // `findDependentIndexes(table, columns)` — a table name and an array of
    // column-name strings. It validates that shape (assertUsableSqlIdentifier on
    // each) and then only reads `main.sqlite_schema` to list the indexes a column
    // drop would break. It carries NO filesystem path, so layer 3 needs no path
    // check for it beyond the DbId resolution every method already gets.
    "findDependentIndexes",
    "createTable",
    "getViewDefinition",
    "validateViewDefinition",
    "previewViewDefinition",
    "createView",
    "editView",
    "dropView",
    // A view's history only (its definitions before and after): `gate_envelope`
    // refuses any other entry (check_view_history_payload). Cell and row history
    // is replayed by id (below).
    "undoModification",
    "redoModification",
    // Engine-side history (viewer/worker/engine-history.js): the history of a
    // batch edit, a delete, an insert or an import stays in the sidecar's own
    // TEMP tables, and the page holds a handle. `undoHistoryEntry(id)` and
    // `redoHistoryEntry(id)` take ONE positive safe integer the worker minted;
    // `dropHistoryEntries(ids)` and `historyEntriesHeld(ids)` (which of them
    // the connection still holds, after a ROLLBACK the page did not make) an
    // array of them. No path, no SQL, no values: `gate_envelope` holds each
    // payload to exactly that shape.
    "undoHistoryEntry",
    "redoHistoryEntry",
    "dropHistoryEntries",
    "historyEntriesHeld",
    // `updateCellBatch(table, request, label, maxEditValueBytes,
    // historyReplayToken, answerToken, undoLimit)`: `request` is
    // `{identity, keyColumns?, columns, edits, n, patch?}` (src/core/history-codec.ts
    // encodeCellEdits): `columns` identifiers the worker validates and quotes,
    // `edits` one JSON text of tagged values bound as a value and expanded by
    // SQLite (jsonb_each), never SQL text. The seventh argument is the undo limit
    // (see insertRowWithHistory), covering the batch's prior values, which stay in
    // the sidecar's TEMP tables; the answer is the history handle and the rows a
    // key write moved.
    // The two token slots are worker-internal Symbols a page cannot
    // produce: they cross the JSON lane as null, and null never matches. A null
    // maxEditValueBytes reads as absent. No path.
    "updateCellBatch",
    "addColumn",
    "ping",
    "refreshFile",
];

/// Transport methods native-host.js serves BEFORE the worker's dispatch table
/// (viewer/core/native/native-transfer.js): they move a value larger than one
/// frame in pieces. Not worker methods, so not in KNOWN_METHODS, which the
/// build-viewer drift pin compares with the bundle's dispatch table; build-viewer pins
/// this list against the bundle separately. Every entry needs its own payload check
/// in `gate_envelope`, which refuses one that has none.
///
/// PATH AUDIT: `nativeTransfer` is path-free and carries no SQL authority. Its
/// payload is exactly one of `["push", id, index, parts, length, piece]`,
/// `["pull", id, index]` or `["commit", id]` (`check_native_transfer`). A piece is
/// opaque JSON text the sidecar only concatenates: never consumed as a path, never
/// run as SQL, never loaded. The assembled text is decoded with the frame codec and
/// handed ONLY to the method a later real invoke names, which this gate judges by
/// that invoke's own targetMethod (`REQUEST_TRANSFER_METHODS`). `pull` and `commit`
/// only read or release the sidecar's own parked answer. Every piece is its own
/// frame (at most MAX_FRAME_BYTES) and its own `native_rpc`, so it gets RPC_TIMEOUT
/// and the identity re-stat before and after like any request: a file replaced
/// mid-exchange is refused with ERR_NATIVE_FILE_CHANGED, the page retires the
/// database, the sidecar is closed, and the parked write rolls back with the session.
const TRANSPORT_METHODS: [&str; 1] = ["nativeTransfer"];

/// The worker methods whose request may arrive in pieces: an envelope naming one of
/// them may carry `content.payloadTransfer: {id, length, parts}` in place of
/// `content.payload`, and the sidecar substitutes the payload it assembled from
/// `nativeTransfer` pushes (it refuses the field on every other method too). Pinned
/// against the bundle by build-viewer. Never `initializeDatabase`: the gate reads
/// that method's `config.path` and `config.queryTimeout` from its payload, and a
/// payload in pieces would hide both.
const REQUEST_TRANSFER_METHODS: [&str; 4] = ["updateCellBatch", "deleteRows", "insertRowWithHistory", "importRows"];

/// The longest value one transfer carries, in UTF-16 code units of JSON text (the
/// sidecar's bound; not pinned by build-viewer).
const MAX_TRANSFER_UNITS: u64 = 256 * 1024 * 1024;

/// The longest transfer piece, in UTF-16 code units: what one frame holds at three
/// UTF-8 bytes per unit after 4 KiB of envelope, the sidecar's own derivation.
const MAX_TRANSFER_PIECE_UNITS: u64 = (MAX_FRAME_BYTES as u64 - 4096) / 3;

/// A transfer id as the sidecar accepts one: 1 to 64 of `[A-Za-z0-9_-]`.
fn transfer_id_ok(value: Option<&serde_json::Value>) -> bool {
    value.and_then(|v| v.as_str()).is_some_and(|id| {
        (1..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}

/// A piece's length in UTF-16 units on the wire and as the sidecar decodes it, or
/// `None` for a wire string the frame codec would not decode to plain text. The codec
/// writes one more `~` before a string that starts with `~` and strips it on read
/// (escapeJsonSafeNumberString / decodeJsonSafeNumberString,
/// viewer/src/core/json-safe-numbers.ts), so a piece led by "~~" decodes one unit shorter
/// than it travels. A single leading `~` is the codec's tag for a non-finite number,
/// never its form of text: such a piece is refused, which is stricter than the
/// sidecar for a hand-made "~x" (it decodes that as itself).
fn piece_units(wire: &str) -> Option<(u64, u64)> {
    let units = wire.encode_utf16().count() as u64;
    if wire.starts_with("~~") {
        Some((units, units - 1))
    } else if wire.starts_with('~') {
        None
    } else {
        Some((units, units))
    }
}

/// The stateless half of the sidecar's own `nativeTransfer` checks; the order of
/// pieces, and that they add up, are its to judge. Counts must be JSON integers
/// (`as_u64` refuses `1.0`, which the page never sends), and the argument count is
/// exact: the page sends six, three and two. A piece is bounded by its length ON THE
/// WIRE, the codec's escape of a leading `~` included: the rule the sidecar
/// applies (wirePieceUnits, viewer/core/native/native-transfer.js) and the page cuts pieces to, so the two
/// sides judge every piece alike. Only its decoded length is compared with the
/// transfer's total, as the sidecar adds up decoded pieces.
fn check_native_transfer(payload: Option<&serde_json::Value>) -> Result<(), String> {
    check_native_transfer_bounded(payload, MAX_TRANSFER_PIECE_UNITS)
}

/// `check_native_transfer` with the piece bound as an argument: the tests judge
/// pieces the viewer's codec wrote at a small bound rather than commit megabytes.
fn check_native_transfer_bounded(payload: Option<&serde_json::Value>, piece_bound: u64) -> Result<(), String> {
    let args = payload.and_then(|p| p.as_array());
    let ok = args.is_some_and(|args| {
        let count = |i: usize| args.get(i).and_then(|v| v.as_u64());
        transfer_id_ok(args.get(1))
            && match (args.first().and_then(|v| v.as_str()), args.len()) {
                (Some("push"), 6) => match (count(2), count(3), count(4), args[5].as_str()) {
                    (Some(index), Some(parts), Some(length), Some(piece)) => {
                        (1..=MAX_TRANSFER_UNITS).contains(&length)
                            && (1..=length).contains(&parts)
                            && index < parts
                            && piece_units(piece).is_some_and(|(wire, decoded)| {
                                wire <= piece_bound && (1..=length).contains(&decoded)
                            })
                    }
                    _ => false,
                },
                (Some("pull"), 3) => count(2).is_some_and(|index| index < MAX_TRANSFER_UNITS),
                (Some("commit"), 2) => true,
                _ => false,
            }
    });
    if ok {
        Ok(())
    } else {
        Err(format!(
            "ERR_NATIVE_ENVELOPE_MALFORMED: nativeTransfer payload must be [\"push\", id, index, parts, length, piece], \
             [\"pull\", id, index] or [\"commit\", id], with id 1-64 of [A-Za-z0-9_-], 1 <= length <= \
             {MAX_TRANSFER_UNITS}, 1 <= parts <= length, index < parts, and a non-empty text piece of at \
             most {piece_bound} UTF-16 units on the wire"
        ))
    }
}

/// The most entry ids one `dropHistoryEntries` carries: what the worker takes
/// (viewer/worker/worker.js dropHistoryEntries).
const MAX_DROPPED_HISTORY_ENTRIES: usize = 4096;

/// The largest id the worker mints and JavaScript holds exactly: 2^53 - 1.
const MAX_HISTORY_ENTRY_ID: u64 = (1 << 53) - 1;

/// An engine-history entry id as the worker mints one: a positive JSON integer
/// JavaScript holds exactly (`as_u64` refuses `1.0`, a sign and a string).
fn history_id_ok(value: &serde_json::Value) -> bool {
    value.as_u64().is_some_and(|id| (1..=MAX_HISTORY_ENTRY_ID).contains(&id))
}

/// The engine-history methods carry ids only: `undoHistoryEntry` and
/// `redoHistoryEntry` exactly one, `dropHistoryEntries` one array of at most
/// MAX_DROPPED_HISTORY_ENTRIES. The history itself (prior values, row images)
/// stays in the sidecar's TEMP tables and never crosses the shell, so the gate
/// admits nothing else on these methods.
fn check_history_payload(method: &str, payload: Option<&serde_json::Value>) -> Result<(), String> {
    let args = payload.and_then(|p| p.as_array());
    let ok = match (method, args) {
        ("dropHistoryEntries" | "historyEntriesHeld", Some(args)) => args.len() == 1
            && args[0].as_array().is_some_and(|ids| ids.len() <= MAX_DROPPED_HISTORY_ENTRIES && ids.iter().all(history_id_ok)),
        (_, Some(args)) => args.len() == 1 && history_id_ok(&args[0]),
        _ => false,
    };
    if ok {
        Ok(())
    } else if method == "dropHistoryEntries" || method == "historyEntriesHeld" {
        Err(format!(
            "ERR_NATIVE_ENVELOPE_MALFORMED: {method} payload must be [ids] with at most \
             {MAX_DROPPED_HISTORY_ENTRIES} ids, each an integer from 1 to {MAX_HISTORY_ENTRY_ID}"
        ))
    } else {
        Err(format!(
            "ERR_NATIVE_ENVELOPE_MALFORMED: {method} payload must be [id], an integer from 1 to {MAX_HISTORY_ENTRY_ID}"
        ))
    }
}

/// What `undoModification` and `redoModification` still replay: a view's
/// history entry (its definitions before and after, SQL text the worker
/// compares with sqlite_schema before it writes). Cell and row history is the
/// sidecar's own (the history methods above); an entry that carries cell or
/// row states is refused here, before the worker would refuse it as the old
/// wire form.
const VIEW_HISTORY_TYPES: [&str; 3] = ["view_create", "view_edit", "view_drop"];

fn check_view_history_payload(method: &str, payload: Option<&serde_json::Value>) -> Result<(), String> {
    let ok = payload.and_then(|p| p.as_array()).is_some_and(|args| {
        args.len() == 1
            && args[0]
                .get("modificationType")
                .and_then(|t| t.as_str())
                .is_some_and(|t| VIEW_HISTORY_TYPES.contains(&t))
    });
    if ok {
        Ok(())
    } else {
        Err(format!(
            "ERR_NATIVE_ENVELOPE_MALFORMED: {method} replays only a view's history entry \
             (modificationType view_create, view_edit or view_drop); cell and row history is replayed by id"
        ))
    }
}

/// `content.payloadTransfer`, judged by presence (the sidecar treats `null` as
/// present). Allowed only where the sidecar assembles a payload, never with
/// `content.payload` beside it, and only in the shape the page sends.
fn check_payload_transfer(
    method: &str,
    content: &serde_json::Map<String, serde_json::Value>,
) -> Result<(), String> {
    let Some(transfer) = content.get("payloadTransfer") else {
        return Ok(());
    };
    // Before the general rule, so a later edit to the list cannot let it through.
    if method == "initializeDatabase" {
        return Err("ERR_NATIVE_ENVELOPE_MALFORMED: initializeDatabase cannot take its payload in pieces: \
             the gate checks its config.path and config.queryTimeout in the payload itself"
            .into());
    }
    if !REQUEST_TRANSFER_METHODS.contains(&method) {
        return Err(format!(
            "ERR_NATIVE_ENVELOPE_MALFORMED: method {method:?} cannot take its payload in pieces"
        ));
    }
    if content.contains_key("payload") {
        return Err(format!(
            "ERR_NATIVE_ENVELOPE_MALFORMED: a {method:?} envelope carries payload or payloadTransfer, never both"
        ));
    }
    let shape = transfer.as_object().filter(|t| t.len() == 3).and_then(|t| {
        Some((t.get("id")?, t.get("length")?.as_u64()?, t.get("parts")?.as_u64()?))
    });
    match shape {
        Some((id, length, parts))
            if transfer_id_ok(Some(id))
                && (1..=MAX_TRANSFER_UNITS).contains(&length)
                && (1..=length).contains(&parts) =>
        {
            Ok(())
        }
        _ => Err(format!(
            "ERR_NATIVE_ENVELOPE_MALFORMED: content.payloadTransfer must be {{id, length, parts}} with id \
             1-64 of [A-Za-z0-9_-], 1 <= length <= {MAX_TRANSFER_UNITS} and 1 <= parts <= length"
        )),
    }
}

/// Layer 3: validates one outgoing envelope against the bound path and
/// returns its routing key. Fail closed on every branch — an envelope this
/// function cannot fully classify is refused, never forwarded. (Refusal also
/// prevents a hang: worker.js silently DROPS envelopes that are not
/// well-formed rpc invokes, which would strand the pending entry forever.)
pub(crate) fn gate_envelope(envelope_json: &str, bound_path: &str) -> Result<MessageKey, String> {
    if envelope_json.len() as u64 > MAX_FRAME_BYTES as u64 {
        return Err(format!(
            "ERR_NATIVE_FRAME_TOO_LARGE: envelope is {} bytes; the frame cap is {} bytes (inclusive)",
            envelope_json.len(),
            MAX_FRAME_BYTES
        ));
    }
    let envelope: serde_json::Value = serde_json::from_str(envelope_json)
        .map_err(|e| format!("ERR_NATIVE_ENVELOPE_MALFORMED: envelope is not valid JSON: {e}"))?;
    if envelope.get("channel").and_then(|v| v.as_str()) != Some("rpc") {
        return Err("ERR_NATIVE_ENVELOPE_MALFORMED: envelope.channel must be \"rpc\"".into());
    }
    let content = envelope
        .get("content")
        .and_then(|v| v.as_object())
        .ok_or("ERR_NATIVE_ENVELOPE_MALFORMED: envelope.content must be an object")?;
    if content.get("kind").and_then(|v| v.as_str()) != Some("invoke") {
        return Err("ERR_NATIVE_ENVELOPE_MALFORMED: only kind \"invoke\" envelopes cross the shell".into());
    }
    let key = content
        .get("messageId")
        .and_then(message_key_of)
        .ok_or("ERR_NATIVE_ENVELOPE_MALFORMED: content.messageId must be a string or integer")?;
    if matches!(&key, MessageKey::Str(id) if id.starts_with(SHELL_MESSAGE_ID_PREFIX)) {
        // The shell's own requests (handshake, export route) ride the same
        // pending map; letting the webview claim ids in that namespace would
        // let it park an entry a future shell submit then collides with.
        return Err(format!(
            "ERR_NATIVE_ENVELOPE_MALFORMED: messageId prefix {SHELL_MESSAGE_ID_PREFIX:?} is reserved for shell-originated requests"
        ));
    }
    let method = content
        .get("targetMethod")
        .and_then(|v| v.as_str())
        .ok_or("ERR_NATIVE_ENVELOPE_MALFORMED: content.targetMethod must be a string")?;
    if !KNOWN_METHODS.contains(&method) && !TRANSPORT_METHODS.contains(&method) {
        return Err(format!(
            "ERR_NATIVE_METHOD_UNLISTED: method {method:?} is not in the shell's audited method list and is not forwarded"
        ));
    }
    check_payload_transfer(method, content)?;
    match method {
        "nativeTransfer" => check_native_transfer(content.get("payload"))?,
        "undoHistoryEntry" | "redoHistoryEntry" | "dropHistoryEntries" | "historyEntriesHeld" => {
            check_history_payload(method, content.get("payload"))?
        }
        "undoModification" | "redoModification" => check_view_history_payload(method, content.get("payload"))?,
        // A transport method admitted without a payload check of its own would
        // reach the sidecar unjudged.
        _ if TRANSPORT_METHODS.contains(&method) => {
            return Err(format!(
                "ERR_NATIVE_METHOD_UNLISTED: transport method {method:?} has no payload check in the shell"
            ))
        }
        _ => {}
    }
    if method == "initializeDatabase" {
        // payload = [filename, config]; the path the engine will open is
        // config.path. The sidecar is bound to exactly one path (its argv),
        // so anything else is a retarget attempt.
        let config = content
            .get("payload")
            .and_then(|v| v.as_array())
            .and_then(|p| p.get(1))
            .and_then(|v| v.as_object())
            .ok_or("ERR_NATIVE_ENVELOPE_MALFORMED: initializeDatabase payload must be [filename, config]")?;
        let path = config
            .get("path")
            .and_then(|v| v.as_str())
            .ok_or("ERR_NATIVE_ENVELOPE_MALFORMED: initializeDatabase config.path must be a string")?;
        if path != bound_path {
            return Err(format!(
                "ERR_NATIVE_PATH_MISMATCH: initializeDatabase path {path:?} is not the path this sidecar is bound to"
            ));
        }
        // The sidecar's query deadline is armed from THIS object. It is the
        // only thing that stops a runaway statement inside the child, and it
        // arrives from the page — so the gate validates it rather than
        // forwarding whatever the page chose. Absent is fine: the sidecar
        // falls back to its own 30 s default.
        if let Some(requested) = config.get("queryTimeout") {
            let ms = requested.as_f64().filter(|v| v.is_finite());
            match ms {
                Some(ms) if ms > 0.0 && ms <= MAX_QUERY_TIMEOUT_MS => {}
                _ => {
                    return Err(format!(
                        "ERR_NATIVE_QUERY_TIMEOUT_INVALID: initializeDatabase config.queryTimeout must be a number in (0, {MAX_QUERY_TIMEOUT_MS}] milliseconds; got {requested}"
                    ))
                }
            }
        }
    }
    Ok(key)
}

// ---------------------------------------------------------------------------
// Sidecar core: pending-request map + routing + crash fanout
// ---------------------------------------------------------------------------

type RpcOutcome = Result<String, String>;

/// Where one pending request's answer goes.
///
/// Two flavours because the two kinds of waiter have opposite constraints:
///
/// - `Blocking` — the SHELL's own requests (the init handshake, the export
///   route) and the sync test path. Those wait with `recv_timeout` on a
///   thread they already own, and they are bounded (10 s / 120 s).
/// - `Awaited` — `native_rpc`. A query can legitimately run for minutes, and
///   `#[tauri::command]` bodies run on tauri's shared multi-thread tokio
///   runtime, whose worker count is `available_parallelism()` — SMALLER than
///   `MAX_NATIVE_SIDECARS`. A blocking wait there parks a shared worker for
///   the whole query, so N concurrent slow queries stop every command in
///   every window from dispatching at all. A oneshot the command `.await`s
///   parks nothing: the task yields and the worker goes back to the pool.
///
/// Both are resolved by exactly the same code paths (`route_payload`,
/// `fail_all`), so the crash-fanout guarantee is identical for both.
enum Responder {
    Blocking(mpsc::Sender<RpcOutcome>),
    Awaited(tokio::sync::oneshot::Sender<RpcOutcome>),
    /// `native_read_page`: takes the sidecar's packed page (`route_packed_page`)
    /// or its JSON answer, either one as bytes. The only waiter a packed page
    /// may reach; awaited like `Awaited`.
    AwaitedPage(tokio::sync::oneshot::Sender<PageOutcome>),
}

/// What `native_read_page` hands the page: a packed page, or the sidecar's
/// JSON answer as its UTF-8 bytes (an error, or a page that went as rows).
type PageOutcome = Result<Vec<u8>, String>;

impl Responder {
    /// Hands the outcome to whoever is waiting. A waiter that already gave up
    /// (dropped its receiver — a timed-out `rpc_awaited`, a cancelled export)
    /// is fine to ignore; the send is the last use of the responder either way.
    fn respond(self, outcome: RpcOutcome) {
        match self {
            Responder::Blocking(tx) => {
                let _ = tx.send(outcome);
            }
            Responder::Awaited(tx) => {
                let _ = tx.send(outcome);
            }
            Responder::AwaitedPage(tx) => {
                let _ = tx.send(outcome.map(String::into_bytes));
            }
        }
    }

    /// Hands a packed page (already checked by `packed_page_key`) to its
    /// waiter. Any other waiter asked for JSON and gets a refusal instead: a
    /// packed page never reaches `native_rpc`'s caller, nor the shell's own
    /// requests, and no waiter is left hanging.
    fn respond_page(self, page: Vec<u8>) {
        match self {
            Responder::AwaitedPage(tx) => {
                let _ = tx.send(Ok(page));
            }
            other => other.respond(Err(
                "ERR_NATIVE_PAGE_ROUTE: the sidecar answered a JSON request with a packed page".into(),
            )),
        }
    }
}

type PendingMap = HashMap<MessageKey, Responder>;

pub(crate) struct SidecarCore {
    /// The canonical path this sidecar's argv binds it to; layer 3 compares
    /// against this exact string.
    pub(crate) bound_path: String,
    /// Which FILE `bound_path` named when this sidecar was opened — see
    /// `FileIdentity`. Checked around every envelope (`assert_file_current`),
    /// so a replaced file is refused before the sidecar can touch it. `None`
    /// only for the test fakes, whose bound paths do not exist on disk;
    /// `open_inner`, the sole production constructor, always pins one (a
    /// source-pinned test holds that).
    identity: Option<FileIdentity>,
    /// The sidecar's process, for the audit of the files it holds
    /// (`assert_holds_only_its_files`). `None` for the test fakes, which run none.
    process: Option<SidecarProcess>,
    pending: Mutex<PendingMap>,
    /// Sender side of the writer thread's bounded frame queue. `None` once
    /// shutdown began (submissions after that fail with a structured error).
    /// The Mutex guards only the Option — it is NEVER held across a pipe
    /// write: the writer thread owns ChildStdin exclusively, so a wedged
    /// 16 MiB `write_all` against a child that stopped reading can park only
    /// that one thread. The kill path needs the Child handle, never this
    /// queue, so shutdown stays bounded regardless of writer state.
    writer_tx: Mutex<Option<mpsc::SyncSender<Vec<u8>>>>,
    /// First failure reason wins; set before the pending map is drained so
    /// `submit` (which checks it under the pending lock) can never insert an
    /// entry that no one will ever resolve.
    dead: Mutex<Option<String>>,
    /// What an export that timed out must keep in place until the sidecar stops
    /// writing for it (its staging folder), by the request's id: released when the
    /// late answer routes, when the sidecar fails, or with the core.
    /// `None` once the sidecar is reaped (`release_parked`).
    parked: Mutex<Option<HashMap<MessageKey, Box<dyn Send>>>>,
    /// The staging folders of the exports the sidecar is running, by the request's id
    /// (`export_via_sidecar`): from before the frame is sent until the sidecar answers
    /// it, which it does only after closing the export's files, or, for an export the
    /// shell stopped waiting for, until the late answer or the reap. The audit admits
    /// the files each one holds (`staged_files`), and nothing once it is gone.
    exporting: Mutex<HashMap<MessageKey, StagingFolder>>,
    /// Staging folders in another thread's hands that a close must wait for
    /// (`settle_exports`, `ExportUnsettled`): an export sent to the sidecar whose thread
    /// has not yet parked or dropped its folder, or taken its answer (`export_via_sidecar`;
    /// the fanout wakes it, but its thread may run only after what was parked is released,
    /// and `park` then drops the folder on that thread), and a folder an answer took off the
    /// parked map, until it is removed (`route_payload`, `settle_timed_out_export`).
    unsettled_exports: Arc<UnsettledExports>,
}

impl SidecarCore {
    fn new(
        bound_path: String,
        identity: Option<FileIdentity>,
        writer_tx: mpsc::SyncSender<Vec<u8>>,
    ) -> Self {
        Self {
            bound_path,
            identity,
            process: None,
            pending: Mutex::new(HashMap::new()),
            writer_tx: Mutex::new(Some(writer_tx)),
            dead: Mutex::new(None),
            parked: Mutex::new(Some(HashMap::new())),
            exporting: Mutex::new(HashMap::new()),
            unsettled_exports: Arc::default(),
        }
    }

    fn with_process(self, pid: u32, child: Arc<Mutex<Child>>) -> Self {
        let inherited = inherited_files(pid);
        Self { process: Some(SidecarProcess { pid, child, inherited }), ..self }
    }

    /// Keeps `kept` until request `key` is answered or the sidecar process is reaped
    /// (`release_parked`). One already reaped writes nothing more, so it is released
    /// at once, outside the lock.
    fn park(&self, key: MessageKey, kept: Box<dyn Send>) {
        let rejected = match self.parked.lock().unwrap().as_mut() {
            Some(parked) => {
                parked.insert(key, kept);
                None
            }
            None => Some(kept),
        };
        drop(rejected);
    }

    /// Also ends the export's admission: the sidecar answered it, so it holds none of
    /// its files.
    fn unpark(&self, key: &MessageKey) -> Option<Box<dyn Send>> {
        self.export_ended(key);
        self.parked.lock().unwrap().as_mut().and_then(|parked| parked.remove(key))
    }

    /// An export the sidecar is about to run, until `export_ended` (see `exporting`).
    fn export_started(&self, key: MessageKey, staging: StagingFolder) {
        self.exporting.lock().unwrap().insert(key, staging);
    }

    /// Counts a staging folder as unsettled until the guard goes (see `unsettled_exports`).
    fn export_unsettled(&self) -> ExportUnsettled {
        *self.unsettled_exports.count.lock().unwrap() += 1;
        ExportUnsettled(Arc::clone(&self.unsettled_exports))
    }

    /// Waits, at most `bound`, until no export is unsettled; at once when none is.
    fn settle_exports(&self, bound: Duration) {
        let unsettled = &self.unsettled_exports;
        let count = unsettled.count.lock().unwrap();
        let (left, waited) = unsettled.settled.wait_timeout_while(count, bound, |n| *n > 0).unwrap();
        if waited.timed_out() {
            eprintln!("[native] {} export(s) still held a staging folder {bound:?} after the sidecar was reaped", *left);
        }
    }

    fn export_ended(&self, key: &MessageKey) {
        // Bound, not dropped in the statement: the folder goes after the lock is let go.
        // (`drop(..)` of it is a lint on Windows, where a staging folder is `()`.)
        let _ended = self.exporting.lock().unwrap().remove(key);
    }

    /// What the exports the sidecar is running may hold: in each one's staging folder,
    /// the file it writes and the journal SQLite keeps beside it (`EXPORT_IN_FLIGHT_FILES`),
    /// as a lookup through the folder's own descriptor that follows no link finds them
    /// now. Another file in the folder, or one anywhere else, is not among them.
    #[cfg(unix)]
    fn staged_files(&self) -> Vec<FileIdentity> {
        let stages: Vec<StagingFolder> = self.exporting.lock().unwrap().values().cloned().collect();
        let mut files = Vec::new();
        for stage in stages {
            for name in EXPORT_IN_FLIGHT_FILES {
                // Not there (not made yet, or a journal already deleted) is nothing to admit.
                if let Ok(st) = stage.stat(std::ffi::OsStr::new(name), false) {
                    if st.st_mode & libc::S_IFMT == libc::S_IFREG {
                        // As held_regular_files and MetadataExt::dev read them: the device
                        // widened by sign extension on macOS.
                        #[allow(clippy::unnecessary_cast)]
                        let identity = FileIdentity { dev: st.st_dev as u64, ino: u128::from(st.st_ino) };
                        files.push(identity);
                    }
                }
            }
        }
        files
    }

    /// Crash fanout: marks the sidecar dead and resolves EVERY pending
    /// request with a structured error. Idempotent — the first reason wins
    /// and later drains find an empty map. No pending request can hang: any
    /// entry inserted concurrently is either drained here or refused at
    /// insert (see `submit`'s dead-check-under-the-pending-lock).
    pub(crate) fn fail_all(&self, reason: &str) {
        {
            let mut dead = self.dead.lock().unwrap();
            if dead.is_none() {
                *dead = Some(reason.to_string());
            }
        }
        let drained: Vec<(MessageKey, Responder)> =
            self.pending.lock().unwrap().drain().collect();
        for (_key, tx) in drained {
            tx.respond(Err(reason.to_string()));
        }
    }

    /// Releases what exports kept (`park`), and keeps nothing parked after it. Only
    /// once the sidecar process is reaped: until then it may still write to the paths
    /// it was given. Returns only once everything parked is dropped, whoever dropped it.
    pub(crate) fn release_parked(&self) {
        // Dropped with the lock held, unlike what `park` and `unpark` let go: the reader
        // thread and a close both release once the process is reaped, and the one that
        // comes second waits here until the first has removed every staging folder. Taken
        // and dropped outside the lock, the second found nothing and returned at once, and
        // an app exit right after (`close_all_sidecars` joins no reader thread) could leave
        // a folder, with the partial export in it, in dest's folder. A staging folder's
        // drop takes no lock of this core.
        {
            let mut parked = self.parked.lock().unwrap();
            drop(parked.take());
        }
        let ended: Vec<StagingFolder> = self.exporting.lock().unwrap().drain().map(|(_, stage)| stage).collect();
        drop(ended);
    }

    /// Read-only views of the two private fields the cross-WINDOW tests in
    /// `lib.rs` assert on (a sibling module cannot reach them directly, only
    /// this module's own `tests` child can). Never compiled into a build the
    /// webview can reach.
    #[cfg(test)]
    pub(crate) fn is_dead(&self) -> bool {
        self.dead.lock().unwrap().is_some()
    }

    #[cfg(test)]
    pub(crate) fn has_no_pending(&self) -> bool {
        self.pending.lock().unwrap().is_empty()
    }

    /// Registers a pending entry and enqueues the frame for the writer
    /// thread. Ordering is load-bearing: the entry is registered BEFORE the
    /// enqueue so a response can never arrive unrouted, and the dead flag is
    /// checked under the pending lock so a concurrent `fail_all` can never
    /// miss the entry. The enqueue is `try_send` on a bounded queue — this
    /// function never blocks on pipe state, so a wedged or hostile child
    /// cannot park async blocking-pool threads here: a full queue fails fast
    /// with a structured error. The page pipelines its requests (nothing
    /// queues them before `native_rpc`; the sidecar runs them one at a time
    /// in arrival order), so the queue fills only once the child stops
    /// draining stdin with the pipe buffer already full: a wedged child, or
    /// one busy in a long statement while large frames wait behind it.
    fn submit(&self, key: MessageKey, envelope: &str) -> Result<mpsc::Receiver<RpcOutcome>, String> {
        let (tx, rx) = mpsc::channel();
        self.submit_with(key, envelope, Responder::Blocking(tx))?;
        Ok(rx)
    }

    /// `submit`'s awaited sibling — see `Responder`. Same registration
    /// ordering, same refusals; only the wake-up mechanism differs.
    fn submit_awaited(
        &self,
        key: MessageKey,
        envelope: &str,
    ) -> Result<tokio::sync::oneshot::Receiver<RpcOutcome>, String> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.submit_with(key, envelope, Responder::Awaited(tx))?;
        Ok(rx)
    }

    /// `submit_awaited` for `native_read_page`: the same registration and
    /// refusals, with a waiter that takes a packed page.
    fn submit_awaited_page(
        &self,
        key: MessageKey,
        envelope: &str,
    ) -> Result<tokio::sync::oneshot::Receiver<PageOutcome>, String> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.submit_with(key, envelope, Responder::AwaitedPage(tx))?;
        Ok(rx)
    }

    /// Unregisters a pending entry whose waiter gave up (an `rpc_awaited`
    /// that hit `RPC_TIMEOUT`, an export that hit `EXPORT_TIMEOUT`). Without
    /// this the map would leak an entry per abandoned request and the
    /// messageId would stay occupied for the life of the sidecar; a late
    /// reply for a cancelled id routes nowhere and is logged by
    /// `route_payload`.
    /// Whether the entry was still pending: false when an answer (or a fanout) took it
    /// first and is being delivered.
    fn cancel(&self, key: &MessageKey) -> bool {
        self.pending.lock().unwrap().remove(key).is_some()
    }

    /// A frame that has no answer (the bind, `bind_frame`), queued as
    /// `submit_with` queues one, with no pending entry.
    fn send_unanswered(&self, envelope: &str) -> Result<(), String> {
        if let Some(reason) = self.dead.lock().unwrap().as_ref() {
            return Err(reason.clone());
        }
        let sender = match self.writer_tx.lock().unwrap().as_ref() {
            Some(sender) => sender.clone(),
            None => return Err("ERR_NATIVE_SIDECAR_EXITED: the sidecar's write channel is closed".into()),
        };
        sender.try_send(envelope.as_bytes().to_vec()).map_err(|e| match e {
            mpsc::TrySendError::Full(_) => "ERR_NATIVE_WRITE_BACKPRESSURE: the sidecar is not draining its pipe".to_string(),
            mpsc::TrySendError::Disconnected(_) => "ERR_NATIVE_SIDECAR_EXITED: the sidecar's writer has stopped".to_string(),
        })
    }

    fn submit_with(
        &self,
        key: MessageKey,
        envelope: &str,
        responder: Responder,
    ) -> Result<(), String> {
        {
            let mut pending = self.pending.lock().unwrap();
            if let Some(reason) = self.dead.lock().unwrap().as_ref() {
                return Err(reason.clone());
            }
            if pending.contains_key(&key) {
                // Inserting would orphan the first caller's entry; refuse the
                // second instead (a well-behaved host never reuses live ids).
                return Err(format!(
                    "ERR_NATIVE_DUPLICATE_MESSAGE_ID: a request with messageId {key:?} is already pending"
                ));
            }
            pending.insert(key.clone(), responder);
        }
        // Clone the sender out of the lock; the lock never wraps the send.
        let sender = match self.writer_tx.lock().unwrap().as_ref() {
            Some(sender) => sender.clone(),
            None => {
                self.pending.lock().unwrap().remove(&key);
                return Err("ERR_NATIVE_SIDECAR_EXITED: the sidecar's write channel is closed".into());
            }
        };
        match sender.try_send(envelope.as_bytes().to_vec()) {
            Ok(()) => Ok(()),
            Err(mpsc::TrySendError::Full(_)) => {
                self.pending.lock().unwrap().remove(&key);
                Err(format!(
                    "ERR_NATIVE_WRITE_BACKPRESSURE: the sidecar is not draining its pipe \
                     ({WRITE_QUEUE_CAP} frames already queued); refusing to buffer more"
                ))
            }
            Err(mpsc::TrySendError::Disconnected(_)) => {
                self.pending.lock().unwrap().remove(&key);
                Err("ERR_NATIVE_SIDECAR_EXITED: the sidecar's writer has stopped".into())
            }
        }
    }
}

/// Writer-thread body: sole owner of the child's stdin. Frames are written
/// strictly in queue order. Three exits, all of which drop stdin (the EOF
/// the sidecar exits 0 on):
/// - every queue sender dropped (deliberate shutdown) — queued frames are
///   drained first, so a clean close never loses a written-but-unflushed RPC;
/// - a write error (EPIPE after the child died or was SIGKILLed — which is
///   also what unblocks a `write_all` wedged against a full pipe);
/// - an over-cap frame, unreachable because both submission paths gate the
///   cap before `submit` (`gate_envelope` for webview envelopes,
///   `export_via_sidecar` for shell-originated exports).
///
/// On a write error the WRITER fails all pending itself: a hostile sidecar
/// can half-close its stdin read end while keeping stdout open and staying
/// alive, and in that interleave no reader-side EOF ever fires — without
/// this fanout, queued-but-unwritten requests (and in-flight ones; with
/// stdin gone the session is unusable either way) would park until a later
/// close. The reader-side fanout remains the path for a normal death, which
/// closes stdout too; `fail_all` is idempotent, so overlapping fanouts are
/// harmless.
fn writer_thread(mut stdin: ChildStdin, frames: mpsc::Receiver<Vec<u8>>, core: Arc<SidecarCore>) {
    while let Ok(frame) = frames.recv() {
        if let Err(e) = write_frame(&mut stdin, &frame) {
            eprintln!("[native] sidecar write failed; stopping the writer: {e}");
            core.fail_all(&e);
            return;
        }
    }
}

/// Truncates hostile/oversized payload text for a log line (char-safe).
fn excerpt(text: &str) -> &str {
    match text.char_indices().nth(200) {
        Some((idx, _)) => &text[..idx],
        None => text,
    }
}

/// What `route_payload` reads of a sidecar's JSON answer: `content.messageId`
/// and, for the log line of an answer it cannot route, `content.error.code`.
/// The rest is checked as JSON (`IgnoredAny`) and never built: a
/// `serde_json::Value` of a 2.7 MB console answer took about 6 ms to build,
/// only to be dropped once its id was read. Read as `Value::pointer` read the
/// whole answer, and as the page's JSON.parse reads it: of a repeated key the
/// last one counts, and a `content` or `error` that is not an object holds
/// nothing. Unlike `Value`, skipping has no nesting limit and does not convert
/// numbers, so an answer nested past 128 levels or holding a number past f64's
/// range now reaches its waiter instead of being dropped; the page parses it
/// either way, and the sidecar writes neither.
#[derive(Default)]
struct AnswerHead {
    content: ContentHead,
}

#[derive(Default)]
struct ContentHead {
    message_id: Option<serde_json::Value>,
    error_code: Option<String>,
}

#[derive(Default)]
struct ErrorHead {
    code: Option<String>,
}

/// The fields one level of an answer's head takes; every other key is skipped.
trait HeadFields: Default {
    fn field<'de, A: serde::de::MapAccess<'de>>(&mut self, key: &str, map: &mut A) -> Result<(), A::Error>;
}

impl HeadFields for AnswerHead {
    fn field<'de, A: serde::de::MapAccess<'de>>(&mut self, key: &str, map: &mut A) -> Result<(), A::Error> {
        if key == "content" {
            self.content = map.next_value::<ObjectOr<ContentHead>>()?.0;
        } else {
            map.next_value::<serde::de::IgnoredAny>()?;
        }
        Ok(())
    }
}

impl HeadFields for ContentHead {
    fn field<'de, A: serde::de::MapAccess<'de>>(&mut self, key: &str, map: &mut A) -> Result<(), A::Error> {
        match key {
            "messageId" => self.message_id = Some(map.next_value::<serde_json::Value>()?),
            "error" => self.error_code = map.next_value::<ObjectOr<ErrorHead>>()?.0.code,
            _ => {
                map.next_value::<serde::de::IgnoredAny>()?;
            }
        }
        Ok(())
    }
}

impl HeadFields for ErrorHead {
    fn field<'de, A: serde::de::MapAccess<'de>>(&mut self, key: &str, map: &mut A) -> Result<(), A::Error> {
        if key == "code" {
            self.code = map.next_value::<serde_json::Value>()?.as_str().map(str::to_owned);
        } else {
            map.next_value::<serde::de::IgnoredAny>()?;
        }
        Ok(())
    }
}

/// A JSON value read as an object of `T`'s fields, or as `T::default()` when
/// it is any other value (which is then only checked, as `IgnoredAny` is).
struct ObjectOr<T>(T);

impl<'de, T: HeadFields> serde::Deserialize<'de> for ObjectOr<T> {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Fields<T>(std::marker::PhantomData<T>);
        impl<'de, T: HeadFields> serde::de::Visitor<'de> for Fields<T> {
            type Value = ObjectOr<T>;
            fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
                formatter.write_str("a JSON value")
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut fields = T::default();
                while let Some(key) = map.next_key::<std::borrow::Cow<'de, str>>()? {
                    fields.field(&key, &mut map)?;
                }
                Ok(ObjectOr(fields))
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(ObjectOr(T::default()))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(ObjectOr(T::default()))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(ObjectOr(T::default()))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(ObjectOr(T::default()))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(ObjectOr(T::default()))
            }
            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(ObjectOr(T::default()))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(ObjectOr(T::default()))
            }
        }
        deserializer.deserialize_any(Fields(std::marker::PhantomData))
    }
}

/// Routes one inbound payload to its pending request, verbatim. Unroutable
/// frames (messageId null on the sidecar's transport-level error frames —
/// codes ERR_NATIVE_FRAME_TOO_LARGE / _MALFORMED / _DESYNC — or an id nothing
/// is waiting on) are LOGGED, never dropped silently and never fatal.
pub(crate) fn route_payload(core: &SidecarCore, payload: Vec<u8>) {
    if payload.starts_with(PACKED_PAGE_MAGIC) {
        route_packed_page(core, payload);
        return;
    }
    let text = match String::from_utf8(payload) {
        Ok(text) => text,
        Err(_) => {
            eprintln!("[native] dropping a sidecar frame whose payload is not valid UTF-8");
            return;
        }
    };
    let head = match serde_json::from_str::<ObjectOr<AnswerHead>>(&text) {
        Ok(ObjectOr(head)) => head,
        Err(e) => {
            eprintln!("[native] unparseable sidecar frame ({e}): {}", excerpt(&text));
            return;
        }
    };
    let key = head.content.message_id.as_ref().and_then(message_key_of);
    match key {
        Some(key) => {
            let tx = core.pending.lock().unwrap().remove(&key);
            match tx {
                // Forward the payload BYTES verbatim — never re-serialised,
                // so the webview codec sees exactly what the sidecar sent.
                Some(tx) => tx.respond(Ok(text)),
                None => {
                    // Counted before the folder leaves the parked map, so a close whose
                    // release comes after this waits until it is removed.
                    let unsettled = core.export_unsettled();
                    match core.unpark(&key) {
                        // The late answer of an export the shell gave up on: the sidecar
                        // is done with its staging folder, which goes now. Off this
                        // thread, as removing it may pause (TEMP_CLEANUP_RETRY_DELAY).
                        Some(kept) => {
                            eprintln!("[native] late answer to export {key:?}; releasing its staging folder");
                            std::thread::spawn(move || {
                                drop(kept);
                                drop(unsettled);
                            });
                        }
                        None => eprintln!(
                            "[native] sidecar response for unknown messageId {key:?}: {}",
                            excerpt(&text)
                        ),
                    }
                }
            }
        }
        None => {
            let code = head.content.error_code.as_deref().unwrap_or("no code");
            eprintln!(
                "[native] unroutable sidecar frame (messageId null/invalid, {code}): {}",
                excerpt(&text)
            );
        }
    }
}

// ---------------------------------------------------------------------------
// Packed grid pages: the one sidecar answer that crosses as bytes
// ---------------------------------------------------------------------------

/// A packed page payload starts with this (viewer/core/native/packed-page-frame.js);
/// a JSON payload starts with `{`. The format, field by field:
/// magic, u8 version 1, 3 zero bytes, u32be head length, head (a UTF-8 JSON
/// object carrying the request's `messageId`), u32be rows, u32be chunks per
/// row, a u32be length per chunk, then the chunks, ending exactly at the end.
const PACKED_PAGE_MAGIC: &[u8] = b"SXPK";
const PACKED_PAGE_VERSION: u8 = 1;
const PACKED_PAGE_PREFIX_BYTES: usize = 12;
/// The only part of a packed page the shell parses as JSON.
const MAX_PACKED_PAGE_HEAD_BYTES: usize = 64 * 1024;
/// SQLite's widest result (32,767 columns) at 100 values a chunk.
const MAX_PACKED_PAGE_CHUNKS: u64 = 328;
/// A `sqlite_explorer_cell_pack` BLOB's own header.
const PACKED_CHUNK_MIN_BYTES: u64 = 6;
/// The hard bound on what `native_read_page` hands the page, packed page or
/// JSON: one frame, which is also the most `read_frame` ever delivers.
pub(crate) const MAX_PAGE_ANSWER_BYTES: usize = MAX_FRAME_BYTES as usize;
/// The one worker method `native_read_page` forwards.
const PAGE_METHOD: &str = "fetchTableData";

/// Checks a packed page's whole structure and returns the messageId its head
/// names. `Err((Some(key), why))` when the head names a request but the rest
/// is malformed, so that request is answered with the refusal instead of
/// waiting out `RPC_TIMEOUT`. Nothing in the chunks is read: the page reads
/// every cell itself (cell-pack.ts `readPlainRow` bounds every read), and
/// what it is handed is, by this check, exactly rows x chunks byte ranges that
/// tile the payload.
fn packed_page_key(payload: &[u8]) -> Result<MessageKey, (Option<MessageKey>, String)> {
    let bad = |key: Option<MessageKey>, what: &str| {
        (key, format!("ERR_NATIVE_PAGE_MALFORMED: the sidecar's packed page {what}"))
    };
    let u32_at = |at: usize| -> Option<u64> {
        payload.get(at..at + 4).map(|b| u64::from(u32::from_be_bytes([b[0], b[1], b[2], b[3]])))
    };
    if payload.len() > MAX_PAGE_ANSWER_BYTES {
        return Err(bad(None, "is over the frame cap"));
    }
    if !payload.starts_with(PACKED_PAGE_MAGIC)
        || payload.len() < PACKED_PAGE_PREFIX_BYTES
        || payload[4] != PACKED_PAGE_VERSION
        || payload[5..8] != [0, 0, 0]
    {
        return Err(bad(None, "has an unknown header"));
    }
    let head_length = u32_at(8).unwrap_or(0) as usize;
    let head_end = PACKED_PAGE_PREFIX_BYTES + head_length;
    if !(2..=MAX_PACKED_PAGE_HEAD_BYTES).contains(&head_length) || head_end + 8 > payload.len() {
        return Err(bad(None, "has a head out of bounds"));
    }
    let head: serde_json::Value = serde_json::from_slice(&payload[PACKED_PAGE_PREFIX_BYTES..head_end])
        .map_err(|_| bad(None, "has a head that is not JSON"))?;
    let key = head
        .as_object()
        .and_then(|head| head.get("messageId"))
        .and_then(message_key_of)
        .ok_or_else(|| bad(None, "names no request"))?;
    let rows = u32_at(head_end).unwrap_or(0);
    let chunks = u32_at(head_end + 4).unwrap_or(0);
    let table = (head_end + 8) as u64;
    if !(1..=MAX_PACKED_PAGE_CHUNKS).contains(&chunks) {
        return Err(bad(Some(key), "has a chunk count out of bounds"));
    }
    let cells = rows * chunks;
    let total = payload.len() as u64;
    // Each chunk takes four bytes of table and at least six of its own.
    if cells * (4 + PACKED_CHUNK_MIN_BYTES) > total - table {
        return Err(bad(Some(key), "counts more chunks than it holds"));
    }
    let mut end = table + 4 * cells;
    for index in 0..cells {
        let length = u32_at((table + 4 * index) as usize).unwrap_or(0);
        if length < PACKED_CHUNK_MIN_BYTES || length > total - end {
            return Err(bad(Some(key), "has a chunk out of bounds"));
        }
        end += length;
    }
    if end != total {
        return Err(bad(Some(key), "has bytes after its last chunk"));
    }
    Ok(key)
}

/// `route_payload` for a packed page: checked, then handed whole to the
/// `native_read_page` waiter its head names (`Responder::respond_page`).
/// Malformed or unroutable pages are logged, and a waiter a malformed page
/// names is answered with the refusal.
fn route_packed_page(core: &SidecarCore, payload: Vec<u8>) {
    match packed_page_key(&payload) {
        Ok(key) => match core.pending.lock().unwrap().remove(&key) {
            Some(tx) => tx.respond_page(payload),
            None => eprintln!("[native] sidecar packed page for unknown messageId {key:?}; dropped"),
        },
        Err((key, why)) => {
            eprintln!("[native] {why}");
            if let Some(tx) = key.and_then(|key| core.pending.lock().unwrap().remove(&key)) {
                tx.respond(Err(why));
            }
        }
    }
}

#[derive(Debug, PartialEq)]
pub(crate) enum LoopEnd {
    Eof,
    Desync { declared: u64 },
    IoError(String),
}

/// The read loop: frames route, oversized frames drain-and-log, a desync or
/// EOF/stream error ends the loop. Pure over `Read` so tests can drive it
/// with in-memory streams.
pub(crate) fn pump_frames(reader: &mut impl Read, core: &SidecarCore) -> LoopEnd {
    loop {
        match read_frame(reader) {
            Ok(InboundFrame::Frame(payload)) => route_payload(core, payload),
            Ok(InboundFrame::Drained { declared }) => eprintln!(
                "[native] drained an oversized {declared}-byte sidecar frame (cap {MAX_FRAME_BYTES}); resynchronised"
            ),
            Ok(InboundFrame::Desync { declared }) => return LoopEnd::Desync { declared },
            Ok(InboundFrame::Eof) => return LoopEnd::Eof,
            Err(e) => return LoopEnd::IoError(e.to_string()),
        }
    }
}

/// Human description of a sidecar exit status, naming the contract's codes.
fn describe_status(status: std::process::ExitStatus) -> String {
    match status.code() {
        Some(0) => "exit code 0 (clean EOF shutdown)".into(),
        Some(1) => "exit code 1 (transport-fatal: frame desync or stream error)".into(),
        Some(2) => "exit code 2 (usage: malformed argv, no database was opened)".into(),
        Some(3) => "exit code 3 (orphan watchdog: parent vanished without closing stdin)".into(),
        Some(n) => format!("exit code {n} (unknown)"),
        None => {
            #[cfg(unix)]
            {
                use std::os::unix::process::ExitStatusExt;
                format!("killed by signal {:?}", status.signal())
            }
            #[cfg(not(unix))]
            "terminated without an exit code".into()
        }
    }
}

/// Reaps the child: waits up to `grace` for a voluntary exit, then SIGKILLs
/// and waits (never leaves a zombie). `force_now` skips the grace period —
/// used on desync, where the child believes the stream is healthy and would
/// otherwise sit blocked writing into a pipe nobody reads.
fn wait_or_kill(child: &Mutex<Child>, grace: Duration, force_now: bool) -> String {
    let mut child = child.lock().unwrap();
    let deadline = Instant::now() + if force_now { Duration::ZERO } else { grace };
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return describe_status(status),
            Ok(None) => {
                if Instant::now() >= deadline {
                    break;
                }
                std::thread::sleep(EXIT_POLL);
            }
            Err(e) => return format!("wait failed: {e}"),
        }
    }
    if let Err(e) = child.kill() {
        return format!("kill failed: {e}");
    }
    match child.wait() {
        Ok(status) => format!("force-killed; {}", describe_status(status)),
        Err(e) => format!("kill/wait failed: {e}"),
    }
}

/// Reader-thread body: pump until the stream ends, reap the child, then fan
/// the failure out so no pending request is ever left hanging. Any nonzero
/// exit is abnormal and named in the fanout error.
fn reader_thread(mut stdout: ChildStdout, core: Arc<SidecarCore>, child: Arc<Mutex<Child>>) {
    let end = pump_frames(&mut stdout, &core);
    // A pipe that ended because the shell itself initiated a shutdown (dead
    // already set by shutdown_handle / a failed launch) is expected, not a
    // crash — log it quietly instead of as an error.
    let deliberate = core.dead.lock().unwrap().is_some();
    let reason = match end {
        LoopEnd::Eof => {
            let status = wait_or_kill(&child, SHUTDOWN_WAIT, false);
            format!("ERR_NATIVE_SIDECAR_EXITED: the native sidecar closed its pipe ({status})")
        }
        LoopEnd::Desync { declared } => {
            // Unrecoverable by contract: do NOT try to resume. Kill first —
            // the child produced garbage framing and cannot be reasoned with.
            let status = wait_or_kill(&child, SHUTDOWN_WAIT, true);
            format!(
                "ERR_NATIVE_FRAME_DESYNC: the sidecar declared an impossible {declared}-byte frame \
                 (> {MAX_DRAIN_BYTES}); stream unrecoverable, sidecar terminated ({status})"
            )
        }
        LoopEnd::IoError(e) => {
            let status = wait_or_kill(&child, SHUTDOWN_WAIT, false);
            format!("ERR_NATIVE_SIDECAR_EXITED: sidecar pipe error: {e} ({status})")
        }
    };
    if deliberate {
        eprintln!("[native] sidecar reader finished after a deliberate shutdown");
    } else {
        eprintln!("[native] {reason}");
    }
    core.fail_all(&reason);
    // wait_or_kill above reaped the process: nothing writes for an export any more.
    core.release_parked();
}

/// Drains the child's stderr into the shell's own stderr. Load-bearing even
/// as pure logging: an undrained pipe fills its kernel buffer and blocks the
/// child's writes forever. Chunked with a fixed buffer rather than
/// line-buffered so a compromised sidecar cannot balloon shell memory with
/// one endless "line" (a multibyte char split across chunk edges degrades to
/// U+FFFD in the log — acceptable for diagnostics).
fn drain_stderr(mut stderr: ChildStderr) {
    let mut buf = [0u8; 8192];
    loop {
        match stderr.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                for line in String::from_utf8_lossy(&buf[..n]).lines() {
                    eprintln!("[native-sidecar] {line}");
                }
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => {
                // No silent failures: a vanished stderr pipe is expected on
                // child death, but it still gets its one line.
                eprintln!("[native] sidecar stderr pipe error; stopping the drain: {e}");
                break;
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Artifact resolution + spawn hygiene
// ---------------------------------------------------------------------------

pub(crate) struct NativePaths {
    pub(crate) dir: PathBuf,
}

/// First candidate containing the worker, runtime and bounded query-plan reader.
pub(crate) fn locate_native_dir(candidates: &[PathBuf]) -> Option<NativePaths> {
    candidates
        .iter()
        .find(|dir| {
            dir.join(SIDECAR_BINARY).is_file()
                && dir.join(SIDECAR_SCRIPT).is_file()
                && dir.join(QUERY_PLAN_LIBRARY).is_file()
        })
        .map(|dir| NativePaths { dir: dir.clone() })
}

/// Where the artifacts live: the bundled app's resource dir (shipped via
/// `bundle.resources` mapping `../viewer-dist/native/` → `native/`, which
/// tauri-build also copies next to the dev binary), plus — debug builds
/// only, mirroring how viewer-dist itself is served in dev — the repo
/// checkout's `viewer-dist/native/`. Release binaries never carry the
/// compile-time repo path.
fn native_dir_candidates(app: &AppHandle) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(resources) = app.path().resource_dir() {
        candidates.push(resources.join("native"));
    }
    #[cfg(debug_assertions)]
    candidates.push(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("viewer-dist")
            .join("native"),
    );
    candidates
}

/// Spawns the sidecar with the milestone's spawn hygiene: explicit argv
/// (never a shell), absolute binary and script paths, cwd pinned to the
/// artifact dir, env REPLACED by the allowlist, all three stdio piped.
fn spawn_sidecar(paths: &NativePaths, bound_path: &str, read_only: bool, identity: &FileIdentity) -> Result<Child, String> {
    #[cfg(windows)]
    let bound_argument = format!(
        "--path-utf8={}",
        percent_encoding::utf8_percent_encode(bound_path, percent_encoding::NON_ALPHANUMERIC)
    );
    #[cfg(not(windows))]
    let bound_argument = bound_path.to_string();
    let identity_argument = format!("--identity={}", identity.sidecar_argument());
    spawn_with(paths, &[bound_argument.as_str(), if read_only { "ro" } else { "rw" }, identity_argument.as_str()])
}

/// A sidecar with no database yet (`UNBOUND_ARGUMENT`): it loads its runtime
/// and bundle, about 15 ms of a cold open, and waits for `bind_frame`. The
/// same binary, script, cwd, environment allowlist and (Windows) job as
/// `spawn_sidecar`; only the argv differs.
fn spawn_unbound(paths: &NativePaths) -> Result<Child, String> {
    spawn_with(paths, &[UNBOUND_ARGUMENT])
}

fn spawn_with(paths: &NativePaths, script_args: &[&str]) -> Result<Child, String> {
    // Canonicalise so the argv paths are absolute with no `..` components
    // even when resolved from the dev-repo fallback.
    let dir = fs::canonicalize(&paths.dir)
        .map_err(|e| format!("ERR_NATIVE_UNAVAILABLE: cannot resolve the native artifact dir: {e}"))?;
    let binary = dir.join(SIDECAR_BINARY);
    let script = dir.join(SIDECAR_SCRIPT);
    if !binary.is_absolute() || !script.is_absolute() {
        // Mirrors the extension's "Security Error: Expected absolute path"
        // constructor assertion (src/nativeWorker.ts).
        return Err("ERR_NATIVE_UNAVAILABLE: sidecar paths must be absolute".into());
    }
    let mut cmd = Command::new(&binary);
    // The Windows runtime's argv loses non-ANSI characters. The database path
    // is encoded explicitly (spawn_sidecar); the fixed script name resolves
    // under the pinned cwd. CreateProcessW still receives the binary and cwd
    // as their original paths.
    #[cfg(windows)]
    let script_argument = PathBuf::from(SIDECAR_SCRIPT);
    #[cfg(not(windows))]
    let script_argument = script;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW for the stdio-only child.
    }
    cmd.arg("run")
        .arg(&script_argument)
        .args(script_args)
        .env_clear()
        .current_dir(&dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for key in SPAWN_ENV_ALLOWLIST {
        if let Some(value) = std::env::var_os(key) {
            cmd.env(key, value);
        }
    }
    let child = cmd
        .spawn()
        .map_err(|e| format!("ERR_NATIVE_SPAWN_FAILED: could not spawn {}: {e}", binary.display()))?;
    #[cfg(windows)]
    confine_to_app_job(&child);
    Ok(child)
}

/// Windows: every sidecar goes into ONE app-wide job object created with
/// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE. A sidecar ends on stdin EOF when the
/// shell dies only if no other process holds its stdin's write end, and its
/// own watchdog cannot see a Windows parent's death until the parent's PID
/// stops naming a process (viewer/core/native/parent-watch.js). The shell
/// holds the job's only handle (unnamed, created with no security attributes,
/// so not inheritable), so however the shell process ends, a crash or
/// taskkill /F included, the kernel closes that handle and ends every process
/// still in the job, whatever holds its pipes.
///
/// Only sidecars go in, never the shell: what the shell starts (the update
/// installer, a relaunch, WebView2) must outlive it. tjs starts no process of
/// its own, so assigning after the spawn returns leaves nothing outside.
/// Where the shell itself runs inside a job (a terminal's, a scheduler's, a
/// CI runner's), the sidecar starts in that job too and this one nests inside
/// it (Windows 8 and later).
///
/// A quit is unchanged: it closes every sidecar and waits for each before the
/// process exits (`close_all_sidecars`, and the updater's `on_before_exit`).
/// When the shell dies instead, the job ends a sidecar without its clean
/// close, so a WAL database keeps its -wal and -shm, which SQLite reads on
/// the next open.
#[cfg(windows)]
pub(crate) struct SidecarJob(windows_sys::Win32::Foundation::HANDLE);

// A job handle is a kernel handle, usable from any thread; it is only closed
// in Drop.
#[cfg(windows)]
unsafe impl Send for SidecarJob {}
#[cfg(windows)]
unsafe impl Sync for SidecarJob {}

#[cfg(windows)]
impl SidecarJob {
    pub(crate) fn new() -> io::Result<SidecarJob> {
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        // No security attributes and no name: a handle no child inherits and no
        // other process can open by name.
        let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = SidecarJob(handle);
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // The job handle is live; the buffer and size are the struct the class names.
        let ok = unsafe {
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(job)
    }

    pub(crate) fn assign(&self, child: &Child) -> io::Result<()> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
        // Both handles are live: the job's is owned here, the process's by `child`.
        let ok = unsafe { AssignProcessToJobObject(self.0, child.as_raw_handle()) };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}

#[cfg(windows)]
impl Drop for SidecarJob {
    fn drop(&mut self) {
        // Owned since `new`; closing the last handle ends every process in the job.
        unsafe { windows_sys::Win32::Foundation::CloseHandle(self.0) };
    }
}

/// Puts a freshly spawned sidecar in the app's job (see `SidecarJob`), made on
/// first use and never dropped, so its handle lives exactly as long as the
/// shell process. A failure is logged and the sidecar is kept: it still ends
/// on stdin EOF and through its own watchdog, as every sidecar did before the
/// job existed, while refusing the open would leave the user no native
/// engine at all.
#[cfg(windows)]
fn confine_to_app_job(child: &Child) {
    static APP_JOB: std::sync::OnceLock<Option<SidecarJob>> = std::sync::OnceLock::new();
    let job = APP_JOB.get_or_init(|| match SidecarJob::new() {
        Ok(job) => Some(job),
        Err(e) => {
            eprintln!(
                "[native] could not create the job object that ends sidecars with the shell; \
                 they end on stdin EOF and their own watchdog only: {e}"
            );
            None
        }
    });
    if let Some(job) = job {
        if let Err(e) = job.assign(child) {
            eprintln!(
                "[native] could not put sidecar {} in the shell's job object; it ends on stdin EOF \
                 and its own watchdog only: {e}",
                child.id()
            );
        }
    }
}

/// Takes a spawned child's pipes and wires the three service threads
/// (writer, reader, stderr drain) around a fresh `SidecarCore`. Split from
/// `launch_sidecar` so tests can wire a NON-sidecar child (e.g. a process
/// that never drains stdin) without the init handshake.
fn wire_child(
    mut child: Child,
    bound_path: &str,
    identity: Option<FileIdentity>,
) -> Result<(Arc<SidecarCore>, Arc<Mutex<Child>>), String> {
    // These three pipes exist because spawn_sidecar configured them; a
    // missing one is unreachable, but fail closed rather than unwrap.
    let (stdin, stdout, stderr) = match (child.stdin.take(), child.stdout.take(), child.stderr.take()) {
        (Some(i), Some(o), Some(e)) => (i, o, e),
        _ => {
            let _ = child.kill();
            let _ = child.wait();
            return Err("ERR_NATIVE_SPAWN_FAILED: sidecar spawned without piped stdio".into());
        }
    };
    let (writer_tx, writer_rx) = mpsc::sync_channel::<Vec<u8>>(WRITE_QUEUE_CAP);
    let pid = child.id();
    let child = Arc::new(Mutex::new(child));
    let core = Arc::new(
        SidecarCore::new(bound_path.to_string(), identity, writer_tx).with_process(pid, Arc::clone(&child)),
    );

    {
        let core = Arc::clone(&core);
        std::thread::spawn(move || writer_thread(stdin, writer_rx, core));
    }
    std::thread::spawn(move || drain_stderr(stderr));
    {
        let core = Arc::clone(&core);
        let child = Arc::clone(&child);
        std::thread::spawn(move || reader_thread(stdout, core, child));
    }
    Ok((core, child))
}

/// Spawn + wire threads + init handshake. On any failure the child is killed
/// and reaped before the error returns — no orphaned sidecar can survive a
/// failed open.
pub(crate) fn launch_sidecar(
    paths: &NativePaths,
    bound_path: &str,
    read_only: bool,
    identity: FileIdentity,
) -> Result<(Arc<SidecarCore>, Arc<Mutex<Child>>), String> {
    let child = spawn_sidecar(paths, bound_path, read_only, &identity)?;
    let (core, child) = wire_child(child, bound_path, Some(identity))?;
    handshake(core, child)
}

/// The frame that binds a sidecar started unbound (`spawn_unbound`) to its
/// database, exactly as `spawn_sidecar`'s argv would have: the canonical
/// path `open_inner` resolved, allowlisted and pinned, the mode, and the pin
/// (`FileIdentity::sidecar_argument`). Built
/// here only; the page cannot send a shell-channel frame (`gate_envelope`
/// forwards channel "rpc" alone), and the sidecar takes one bind, as the
/// first frame it reads, and exits on any other first frame or a second bind
/// (native-host.js bindFromShell).
fn bind_frame(bound_path: &str, read_only: bool, identity: &FileIdentity) -> String {
    serde_json::json!({
        "channel": "shell",
        "content": {
            "kind": "bind",
            "path": bound_path,
            "mode": if read_only { "ro" } else { "rw" },
            "identity": identity.sidecar_argument()
        }
    })
    .to_string()
}

/// A started sidecar (`take_spare`) bound to `bound_path` and checked as a
/// spawned one is: its core built now, so `bound_path` and the identity pin
/// are fixed from the start of its life as a database's sidecar, then the bind
/// frame, then the same handshake. A failure reaps it (handshake), and the
/// caller spawns a sidecar for the open as before.
fn bind_spare(
    child: Child,
    bound_path: &str,
    read_only: bool,
    identity: FileIdentity,
) -> Result<(Arc<SidecarCore>, Arc<Mutex<Child>>), String> {
    let (core, child) = wire_child(child, bound_path, Some(identity))?;
    if let Err(e) = core.send_unanswered(&bind_frame(bound_path, read_only, &identity)) {
        let status = wait_or_kill(&child, SHUTDOWN_WAIT, true);
        core.fail_all(&e);
        eprintln!("[native] could not bind the started sidecar ({e}); reaped: {status}");
        return Err(e);
    }
    handshake(core, child)
}

/// The init ping every sidecar answers before the shell hands out its DbId;
/// a failure reaps the child before the error returns.
fn handshake(
    core: Arc<SidecarCore>,
    child: Arc<Mutex<Child>>,
) -> Result<(Arc<SidecarCore>, Arc<Mutex<Child>>), String> {
    // Init handshake: `ping` is a real worker method that answers without a
    // database, so one routed response proves the whole pipeline — process
    // up, transport framing intact in both directions, dispatch and method
    // layer live. Without it, a dead-on-arrival sidecar (bad artifact, exec
    // failure, instant exit 2) would surface only as the FIRST real RPC
    // hanging into the webview's own timeout.
    let handshake = serde_json::json!({
        "channel": "rpc",
        "content": {
            "kind": "invoke",
            "messageId": HANDSHAKE_MESSAGE_ID,
            "targetMethod": "ping",
            "payload": []
        }
    })
    .to_string();
    let key = MessageKey::Str(HANDSHAKE_MESSAGE_ID.to_string());
    let outcome = match core.submit(key.clone(), &handshake) {
        Ok(rx) => match rx.recv_timeout(INIT_TIMEOUT) {
            Ok(outcome) => outcome,
            Err(_) => {
                core.cancel(&key);
                Err(format!(
                    "ERR_NATIVE_INIT_TIMEOUT: the sidecar did not answer the init ping within {}s",
                    INIT_TIMEOUT.as_secs()
                ))
            }
        },
        Err(e) => Err(e),
    };
    if let Err(e) = outcome {
        let status = wait_or_kill(&child, SHUTDOWN_WAIT, true);
        core.fail_all(&e);
        eprintln!("[native] init handshake failed ({e}); sidecar reaped: {status}");
        return Err(e);
    }
    Ok((core, child))
}

// ---------------------------------------------------------------------------
// File identity — external replacement detection
// ---------------------------------------------------------------------------

/// Which FILE a bound path named when its sidecar was opened: device + inode.
///
/// The sidecar keeps an open descriptor on the file. If something replaces the
/// file at that path — an atomic rename over it (every editor's "safe save",
/// `mv new.db x.db`), a move, a delete — the descriptor still points at the
/// OLD inode: every later statement, a COMMIT above all, lands where the user
/// cannot see it, and the shell would report "saved". So the identity is
/// pinned at open and compared around every envelope (`assert_file_current`),
/// and a mismatch is refused with `ERR_NATIVE_FILE_CHANGED` before the sidecar
/// sees the envelope; the page retires the database and offers Reload.
///
/// Deliberately NOT size or mtime. Both change on every ordinary SQLite write —
/// another process's DML, a WAL checkpoint, VACUUM — none of which change the
/// inode and none of which make the sidecar's handle wrong; SQLite itself is
/// built for concurrent writers. Only replacement changes or loses the inode.
/// Same rule as the VS Code host's `sameNativeFileIdentity` (nativeWorker.ts):
/// "Size and timestamps change during ordinary SQLite DML and checkpoints."
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct FileIdentity {
    dev: u64,
    ino: u128,
}

impl FileIdentity {
    /// The pin as the sidecar is handed it (`spawn_sidecar`, `bind_frame`) and
    /// compares it with the file its own open reached (native-host.js
    /// `assertOpenedPinnedFile`): `<dev>:<ino>` in decimal, the device read as
    /// signed, as the runtime's `stat` gives it (a macOS `dev_t` is a signed 32-bit
    /// value, which `MetadataExt::dev` widens to u64 by sign extension).
    pub(crate) fn sidecar_argument(&self) -> String {
        format!("{}:{}", self.dev as i64, self.ino)
    }

    /// `stat` on the path, following symlinks: `bound_path` is canonical with
    /// no final-component symlink at open (`resolve_bound_path`), so a symlink
    /// planted there later resolves to a DIFFERENT inode and is refused too.
    /// A non-regular file is refused rather than identified.
    pub(crate) fn of(path: &Path) -> Result<Self, String> {
        #[cfg(windows)]
        {
            let file = crate::regular_read_options().open(path).map_err(|e| e.to_string())?;
            let meta = file.metadata().map_err(|e| e.to_string())?;
            Self::of_file(path, &file, &meta)
        }
        #[cfg(unix)]
        {
            let meta = fs::metadata(path).map_err(|e| format!("cannot stat {}: {e}", path.display()))?;
            Self::of_metadata(path, &meta)
        }
    }

    /// The identity of the open `file` and how many names it has (the WebAssembly
    /// read's descriptor, `crate::open_database_at`).
    pub(crate) fn of_open(path: &Path, file: &fs::File) -> Result<(Self, u64), String> {
        let meta = file.metadata().map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            Ok((Self::of_metadata(path, &meta)?, meta.nlink()))
        }
        #[cfg(windows)]
        {
            Ok((Self::of_file(path, file, &meta)?, crate::windows_file_info::links(file)?))
        }
    }

    #[cfg(unix)]
    fn of_metadata(path: &Path, meta: &fs::Metadata) -> Result<Self, String> {
        if !meta.is_file() {
            return Err(format!("{} is not a regular file", path.display()));
        }
        use std::os::unix::fs::MetadataExt;
        Ok(Self {
            dev: meta.dev(),
            ino: meta.ino() as u128,
        })
    }

    #[cfg(windows)]
    fn of_file(path: &Path, file: &fs::File, meta: &fs::Metadata) -> Result<Self, String> {
        if !meta.is_file() {
            return Err(format!("{} is not a regular file", path.display()));
        }
        let (dev, ino) = crate::windows_file_info::identity(file)?;
        Ok(Self { dev, ino })
    }
}

/// The hard-link half of F13: refuses a picked file that was replaced since the pick
/// (`picked`, `crate::PickedRoute`) by a file with more than one name (`links`). A
/// user can give a file they do not own a second name in a folder they can write (macOS
/// checks nothing on the file itself) and rename that name over the picked one, which
/// no link check sees: both engines would then open, edit and save that file under the
/// picked name. A file an ordinary save, a download or a restore puts in place has one
/// name, so this refuses nothing those do; nor the picked file itself, however many
/// names it has.
pub(crate) fn assert_not_relinked(
    path: &Path,
    picked: Option<FileIdentity>,
    now: FileIdentity,
    links: u64,
) -> Result<(), String> {
    match picked {
        Some(picked) if picked != now && links > 1 => Err(crate::relinked_since_picked(path)),
        _ => Ok(()),
    }
}

/// What `admit_file` admitted: the pin, and on Windows the handle it was taken
/// from, which the open keeps for as long as the sidecar is registered
/// (`SidecarHandle::_pin_hold`).
#[derive(Debug)]
pub(crate) struct Admitted {
    pub(crate) identity: FileIdentity,
    pub(crate) hold: Option<fs::File>,
}

/// Admits the file at `bound` for a native open: it must be a regular file
/// within the configured `max_bytes` (0/None = unlimited — the same bound the
/// WASM lane's read enforces, so no engine can admit a file the other refused),
/// and its identity is pinned from the SAME lookup so nothing can slip between
/// the size check and the pin. Runs BEFORE any hold is claimed or child is
/// spawned: a refused open leaves nothing to release or reap.
///
/// The lookup follows no link anywhere on `bound` (canonical, so an ordinary
/// file has none): a folder on it, or the file, swapped for a link after
/// `resolve_bound_path` would otherwise have the link's TARGET pinned, and every
/// later identity check pass while the link stayed (F13).
/// - macOS: `fstatat` with `AT_SYMLINK_NOFOLLOW_ANY` (macOS 11; the pinned
///   runtime needs macOS 15), a `stat` with the kernel refusing a link at any
///   component. Like the `stat` it replaces, it needs no read permission.
/// - Linux: an `O_PATH` descriptor (no permission needed either) opened with
///   `RESOLVE_NO_SYMLINKS` (`crate::open_no_symlinks`; without openat2, `O_NOFOLLOW`).
/// - Windows: the handle the pin is read from, whose final path must be `bound` but
///   for case (`crate::reached_at`), is KEPT.
///
/// `picked` is the file the path reached when its route was recorded
/// (`SessionAllowlist::picked_file`): another file with more than one name in its place
/// is refused (`assert_not_relinked`).
///
/// On each platform: It shares read and write but not delete, as SQLite's own handle does
///   (os_win.c winOpen), so it refuses nothing SQLite's open would not; held from
///   here, it keeps the file from being renamed or deleted, and so its folders
///   from being renamed (Windows refuses to rename a folder that holds an open
///   file), until the sidecar's own open has the file: there is no way to ask a
///   Windows sidecar which file its SQLite handle reached, which native-host.js
///   checks on Unix.
pub(crate) fn admit_file(bound: &Path, max_bytes: Option<u64>, picked: Option<FileIdentity>) -> Result<Admitted, String> {
    let not_allowed = |e: String| format!("ERR_NATIVE_PATH_NOT_ALLOWED: {e}");
    let linked = || {
        format!(
            "ERR_NATIVE_PATH_NOT_ALLOWED: {} is reached through a link; refusing to bind the native engine through it",
            bound.display()
        )
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};
        let file = crate::regular_read_options()
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .open(bound)
            .map_err(|e| not_allowed(format!("cannot open {}: {e}", bound.display())))?;
        if !crate::reached_at(&file, bound).map_err(|e| not_allowed(e.to_string()))? {
            return Err(linked());
        }
        let meta = file.metadata().map_err(|e| not_allowed(e.to_string()))?;
        let identity = FileIdentity::of_file(bound, &file, &meta).map_err(not_allowed)?;
        let links = crate::windows_file_info::links(&file).map_err(not_allowed)?;
        assert_not_relinked(bound, picked, identity, links)?;
        crate::assert_within_size_limit(meta.len(), max_bytes)?;
        Ok(Admitted { identity, hold: Some(file) })
    }
    #[cfg(unix)]
    {
        let found = match unlinked_stat(bound) {
            Ok(Some(found)) => found,
            Ok(None) => return Err(linked()),
            Err(e) => return Err(not_allowed(format!("cannot stat {}: {e}", bound.display()))),
        };
        if !found.is_file {
            return Err(not_allowed(format!("{} is not a regular file", bound.display())));
        }
        assert_not_relinked(bound, picked, found.identity, found.links)?;
        crate::assert_within_size_limit(found.len, max_bytes)?;
        Ok(Admitted { identity: found.identity, hold: None })
    }
}

/// `admit_file`'s lookup on Unix: what `unlinked_stat` found at a path.
#[cfg(unix)]
struct Unlinked {
    is_file: bool,
    len: u64,
    /// The file's link count: how many names it has.
    links: u64,
    identity: FileIdentity,
}

/// `admit_file`'s lookup on Unix: whether `path` is a regular file, its size, link count
/// and identity, found with no link followed anywhere on the way; `Ok(None)` when a
/// link stands on it.
#[cfg(unix)]
fn unlinked_stat(path: &Path) -> io::Result<Option<Unlinked>> {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::ffi::OsStrExt;
        /// sys/fcntl.h (macOS 11): no symbolic link may stand anywhere on the path.
        /// The libc crate at the locked version does not name it.
        const AT_SYMLINK_NOFOLLOW_ANY: libc::c_int = 0x0800;
        let name = std::ffi::CString::new(path.as_os_str().as_bytes())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path holds a NUL"))?;
        let mut st = std::mem::MaybeUninit::<libc::stat>::uninit();
        // The name is NUL-terminated and outlives the call; `st` is written by it.
        let status = unsafe { libc::fstatat(libc::AT_FDCWD, name.as_ptr(), st.as_mut_ptr(), AT_SYMLINK_NOFOLLOW_ANY) };
        if status != 0 {
            let error = io::Error::last_os_error();
            return if error.raw_os_error() == Some(libc::ELOOP) { Ok(None) } else { Err(error) };
        }
        // Initialised: fstatat returned 0.
        let st = unsafe { st.assume_init() };
        Ok(Some(Unlinked {
            is_file: (st.st_mode & libc::S_IFMT) == libc::S_IFREG,
            len: st.st_size as u64,
            links: u64::from(st.st_nlink),
            identity: FileIdentity { dev: st.st_dev as u64, ino: st.st_ino as u128 },
        }))
    }
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        // O_PATH: a descriptor to look at, never to read, so it needs no permission
        // on the file. Where there is no openat2 (`crate::open_no_symlinks`), O_NOFOLLOW
        // makes a link at the file itself the link's own descriptor, which is no
        // regular file; a folder link is then followed, as before.
        let file = match crate::open_no_symlinks(path, libc::O_PATH) {
            Ok(Some(file)) => file,
            Ok(None) => return Ok(None),
            Err(e) if matches!(e.raw_os_error(), Some(libc::ENOSYS) | Some(libc::EPERM)) => fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_PATH | libc::O_NOFOLLOW)
                .open(path)?,
            Err(e) => return Err(e),
        };
        let meta = file.metadata()?;
        Ok(Some(Unlinked {
            is_file: meta.is_file(),
            len: meta.len(),
            links: meta.nlink(),
            identity: FileIdentity { dev: meta.dev(), ino: meta.ino() as u128 },
        }))
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        use std::os::unix::fs::MetadataExt;
        // No call here refuses a folder link on the way: a link at the file itself is
        // the link's own entry, which is no regular file, and a folder link is followed.
        let meta = fs::symlink_metadata(path)?;
        Ok(Some(Unlinked {
            is_file: meta.is_file(),
            len: meta.len(),
            links: meta.nlink(),
            identity: FileIdentity { dev: meta.dev(), ino: meta.ino() as u128 },
        }))
    }
}

fn file_changed_error(bound: &str, detail: &str) -> String {
    format!(
        "ERR_NATIVE_FILE_CHANGED: the database file at {bound} is no longer the file this sidecar opened ({detail}): it was replaced, moved, or deleted outside SQLite Explorer"
    )
}

/// Refuses when `bound_path` no longer names the file the sidecar opened —
/// the pre-check of every envelope (so the sidecar never executes against an
/// orphaned inode) and the post-check of every answer (so a replacement that
/// landed DURING the statement is reported instead of a stale success: dev's
/// `withCurrentFile` checks both sides for the same reason). A bounded local
/// `stat` per envelope; orders of magnitude under the RPC it guards.
fn assert_file_current(core: &SidecarCore) -> Result<(), String> {
    let Some(opened) = core.identity else {
        return Ok(()); // unpinned: test fakes only (see SidecarCore::identity)
    };
    match FileIdentity::of(Path::new(&core.bound_path)) {
        Ok(current) if current == opened => Ok(()),
        Ok(_) => Err(file_changed_error(
            &core.bound_path,
            "device/inode differ from the file opened",
        )),
        Err(detail) => Err(file_changed_error(&core.bound_path, &detail)),
    }
}

/// A sidecar's process: its id, the handle that can kill it, and the regular files it
/// held when it was started (`inherited`).
struct SidecarProcess {
    // The held-file audit reads these on Unix only; Windows keeps the pin's handle instead.
    #[cfg_attr(not(unix), allow(dead_code))]
    pid: u32,
    child: Arc<Mutex<Child>>,
    /// Files the shell held without close-on-exec when it started the sidecar, which the
    /// sidecar holds too (a library in the shell's process can open one so). Read right
    /// after the spawn, before the sidecar is registered or bound, so before it can open
    /// any database: none of SQLite's files can be among them.
    #[cfg_attr(not(unix), allow(dead_code))]
    inherited: Vec<FileIdentity>,
}

/// After every answer, before the page sees it: every regular file open in the sidecar
/// is the pinned database; the database's own `-wal`, `-shm` or `-journal`, with one
/// name, as a lookup that follows no link finds it beside the bound path
/// (`unlinked_stat`); or a temporary file of SQLite's own (no name left, ours, mode
/// 0600: os_unix.c creates its delete-on-close files so and unlinks them at once).
///
/// SQLite opens the journals BY NAME, after the open the sidecar checked
/// (`opened-file.js`): a rollback database looks for a `-wal` at the start of every
/// read transaction and, finding one, opens it and its `-shm` and keeps them; a write
/// transaction creates its `-journal`. A folder on the bound path swapped for a link
/// during a request and put back before its answer so tied the session to another
/// database's `-wal` and `-shm` (its pages read in place of the picked file's, the
/// session's writes added to its log) or put the session's journal in another folder,
/// and every identity check of the bound path still passed. A sidecar found holding
/// anything else is killed at once, not shut down: on stdin EOF it closes its
/// connection, and SQLite's close of a WAL connection checkpoints the `-wal` it holds
/// into the database file it holds (the picked one) and deletes the log by name (read
/// from SQLite's source; not observed: in the reviewer's swap with this audit off, a
/// clean close left the picked file as it was, the other program still holding its
/// database or closed first). The answer is refused with `ERR_NATIVE_FILE_CHANGED`, so
/// the page retires the database. A sidecar closed after an answer the shell stopped
/// waiting for, or during a call, is audited at its close (`shutdown_handle`). What happened inside that one request is not undone:
/// CLAUDE.md, deferred hardening, names it.
///
/// Also admitted: what the sidecar held when it was started (`SidecarProcess::inherited`),
/// a file a library in the shell opened without close-on-exec; and, while an export runs
/// (`SidecarCore::exporting`, from before its frame is sent until its answer), the file
/// it writes in its own staging folder and the journal SQLite's VACUUM INTO keeps beside
/// it, each with one name, found through that folder's descriptor. Without that, an
/// answer audited while an export queued behind it ran, and a close during an export,
/// killed the sidecar. The second look before
/// refusing is for a file the sidecar opened or closed between the list and the lookups. macOS reads the sidecar's descriptors with
/// `proc_pidfdinfo`, Linux through /proc; Windows needs none (the shell's handle on
/// the file keeps its folders from being renamed, `admit_file`). A list that cannot be
/// read refuses the answer as unchecked, without retiring anything.
fn assert_holds_only_its_files(core: &SidecarCore) -> Result<(), String> {
    let (Some(process), Some(pinned)) = (core.process.as_ref(), core.identity) else {
        return Ok(()); // the test fakes: no process, no pin
    };
    if core.dead.lock().unwrap().is_some() {
        return Ok(()); // the request has failed already, or is failing
    }
    let Some(foreign) = confirmed_foreign_file(core, process, pinned)? else {
        return Ok(());
    };
    let error = format!(
        "ERR_NATIVE_FILE_CHANGED: the database file at {} was reached through a link while the engine was using it: \
         the engine held {foreign}, and was stopped",
        core.bound_path
    );
    kill_now(&process.child);
    core.fail_all(&error);
    Err(error)
}

/// `foreign_held_file`, looked at again when the first look finds something: the second
/// look is for a file the sidecar opened or closed between the list and the lookups (a
/// journal deleted by name at a commit while its descriptor was still listed).
fn confirmed_foreign_file(core: &SidecarCore, process: &SidecarProcess, pinned: FileIdentity) -> Result<Option<String>, String> {
    if foreign_held_file(core, process, pinned)?.is_none() {
        return Ok(None);
    }
    foreign_held_file(core, process, pinned)
}

/// Kills the sidecar without the graceful EOF (see `assert_holds_only_its_files`). A
/// handle someone else holds is being reaped or shut down already.
fn kill_now(child: &Mutex<Child>) {
    let killed = match child.try_lock() {
        Ok(mut child) => child.kill(),
        Err(std::sync::TryLockError::Poisoned(poisoned)) => poisoned.into_inner().kill(),
        Err(std::sync::TryLockError::WouldBlock) => {
            eprintln!("[native] a sidecar holding a foreign file is being shut down already; not killed here");
            return;
        }
    };
    // std's kill sends nothing to a child already reaped, so never to a reused pid.
    if let Err(e) = killed {
        eprintln!("[native] killing a sidecar holding a foreign file failed: {e}");
    }
}

/// A regular file open in a sidecar: its identity, how many names it has, owner, mode.
#[cfg(unix)]
struct HeldFile {
    identity: FileIdentity,
    links: u64,
    uid: u32,
    mode: u32,
}

/// The regular files a just-started sidecar holds (`SidecarProcess::inherited`); none
/// where they cannot be read, so that every later answer is refused as holding them
/// rather than any admitted unread.
#[cfg(unix)]
fn inherited_files(pid: u32) -> Vec<FileIdentity> {
    match held_regular_files(pid) {
        Ok(Some(held)) => held.into_iter().map(|file| file.identity).collect(),
        Ok(None) => Vec::new(),
        Err(e) => {
            eprintln!("[native] cannot read the files a started sidecar holds: {e}");
            Vec::new()
        }
    }
}

#[cfg(windows)]
fn inherited_files(_pid: u32) -> Vec<FileIdentity> {
    Vec::new()
}

/// The first file the sidecar holds that `assert_holds_only_its_files` does not admit,
/// described; `None` when there is none, or the process is gone.
#[cfg(unix)]
fn foreign_held_file(core: &SidecarCore, process: &SidecarProcess, pinned: FileIdentity) -> Result<Option<String>, String> {
    let bound = &core.bound_path;
    let held = held_regular_files(process.pid).map_err(|e| {
        format!("ERR_NATIVE_FILE_UNCHECKED: cannot tell which files the engine for {bound} holds: {e}")
    })?;
    let Some(held) = held else {
        return Ok(None);
    };
    // geteuid takes nothing and cannot fail.
    let own_uid = unsafe { libc::geteuid() };
    let mut logs: Option<Vec<FileIdentity>> = None;
    let mut staged: Option<Vec<FileIdentity>> = None;
    for file in held {
        if file.identity == pinned || process.inherited.contains(&file.identity) {
            continue;
        }
        if file.links == 0 && file.uid == own_uid && file.mode == 0o600 {
            continue;
        }
        // Looked up only when a file other than the database is open.
        let logs = logs.get_or_insert_with(|| {
            ["-wal", "-shm", "-journal"]
                .iter()
                .filter_map(|suffix| match unlinked_stat(Path::new(&format!("{bound}{suffix}"))) {
                    Ok(Some(found)) if found.is_file => Some(found.identity),
                    _ => None,
                })
                .collect()
        });
        if file.links == 1 && logs.contains(&file.identity) {
            continue;
        }
        // An export the sidecar is running: the file it writes in that export's own
        // staging folder, or SQLite's journal beside it, with one name; looked up only
        // when nothing above admitted the file.
        let staged = staged.get_or_insert_with(|| core.staged_files());
        if file.links == 1 && staged.contains(&file.identity) {
            continue;
        }
        return Ok(Some(format!(
            "a file that is not this database's own -wal, -shm or journal (device {}, inode {}, {} names)",
            file.identity.dev as i64, file.identity.ino, file.links
        )));
    }
    Ok(None)
}

#[cfg(windows)]
fn foreign_held_file(_core: &SidecarCore, _process: &SidecarProcess, _pinned: FileIdentity) -> Result<Option<String>, String> {
    Ok(None)
}

/// The regular files open in process `pid`; `None` when it is gone.
#[cfg(target_os = "macos")]
fn held_regular_files(pid: u32) -> Result<Option<Vec<HeldFile>>, String> {
    use std::mem::size_of;
    /// sys/proc_info.h `struct proc_fileinfo`, which libc does not name.
    #[repr(C)]
    struct ProcFileInfo {
        fi_openflags: u32,
        fi_status: u32,
        fi_offset: libc::off_t,
        fi_type: i32,
        fi_guardflags: u32,
    }
    /// sys/proc_info.h `struct vnode_fdinfo`: PROC_PIDFDVNODEINFO's answer.
    #[repr(C)]
    struct VnodeFdInfo {
        pfi: ProcFileInfo,
        pvi: libc::vnode_info,
    }
    /// sys/proc_info.h: the flavour that answers a `vnode_fdinfo`.
    const PROC_PIDFDVNODEINFO: libc::c_int = 1;
    let pid = pid as libc::c_int;
    let gone = |e: &io::Error| e.raw_os_error() == Some(libc::ESRCH);
    // With no buffer the call answers the bytes the list needs now; room is left for
    // descriptors opened since, and the second call answers the bytes it wrote.
    let needed = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDLISTFDS, 0, std::ptr::null_mut(), 0) };
    if needed <= 0 {
        let e = io::Error::last_os_error();
        return if gone(&e) { Ok(None) } else { Err(format!("proc_pidinfo: {e}")) };
    }
    let entry = size_of::<libc::proc_fdinfo>();
    let mut fds = vec![libc::proc_fdinfo { proc_fd: 0, proc_fdtype: 0 }; needed as usize / entry + 32];
    // The buffer is `fds.len() * entry` bytes of proc_fdinfo, which the call fills.
    let written = unsafe {
        libc::proc_pidinfo(pid, libc::PROC_PIDLISTFDS, 0, fds.as_mut_ptr().cast(), (fds.len() * entry) as libc::c_int)
    };
    if written <= 0 {
        let e = io::Error::last_os_error();
        return if gone(&e) { Ok(None) } else { Err(format!("proc_pidinfo: {e}")) };
    }
    fds.truncate(written as usize / entry);
    let mut held = Vec::new();
    for fd in fds.iter().filter(|fd| fd.proc_fdtype == libc::PROX_FDTYPE_VNODE as u32) {
        let mut info = std::mem::MaybeUninit::<VnodeFdInfo>::zeroed();
        // The buffer is one VnodeFdInfo; the call answers how many bytes it wrote.
        let got = unsafe {
            libc::proc_pidfdinfo(pid, fd.proc_fd, PROC_PIDFDVNODEINFO, info.as_mut_ptr().cast(), size_of::<VnodeFdInfo>() as libc::c_int)
        };
        if got <= 0 {
            let e = io::Error::last_os_error();
            match e.raw_os_error() {
                Some(libc::EBADF) => continue, // closed since it was listed
                Some(libc::ESRCH) => return Ok(None),
                _ => return Err(format!("proc_pidfdinfo({}): {e}", fd.proc_fd)),
            }
        }
        if got as usize != size_of::<VnodeFdInfo>() {
            return Err(format!("proc_pidfdinfo({}) answered {got} bytes, not {}", fd.proc_fd, size_of::<VnodeFdInfo>()));
        }
        // Written whole: the call answered the struct's full size.
        let info = unsafe { info.assume_init() };
        let st = &info.pvi.vi_stat;
        if st.vst_mode & libc::S_IFMT != libc::S_IFREG {
            continue;
        }
        held.push(HeldFile {
            // st_dev as a stat gives it (a signed 32-bit dev_t, widened as MetadataExt::dev does).
            identity: FileIdentity { dev: st.vst_dev as i32 as u64, ino: u128::from(st.vst_ino) },
            links: u64::from(st.vst_nlink),
            uid: st.vst_uid,
            mode: u32::from(st.vst_mode) & 0o7777,
        });
    }
    Ok(Some(held))
}

/// The regular files open in process `pid`, through /proc (each `/proc/<pid>/fd/N` is
/// followed to the open file, renamed or deleted as it may be); `None` when the
/// process is gone. Not run: written for Linux, checked on macOS only.
#[cfg(target_os = "linux")]
fn held_regular_files(pid: u32) -> Result<Option<Vec<HeldFile>>, String> {
    use std::os::unix::fs::MetadataExt;
    let dir = format!("/proc/{pid}/fd");
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("cannot list {dir}: {e}")),
    };
    let mut held = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| format!("cannot list {dir}: {e}"))?;
        let meta = match fs::metadata(entry.path()) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue, // closed since it was listed
            Err(e) => return Err(format!("cannot stat {}: {e}", entry.path().display())),
        };
        if !meta.is_file() {
            continue;
        }
        held.push(HeldFile {
            identity: FileIdentity { dev: meta.dev(), ino: u128::from(meta.ino()) },
            links: meta.nlink(),
            uid: meta.uid(),
            mode: meta.mode() & 0o7777,
        });
    }
    Ok(Some(held))
}

/// No way to list another process's files here: not audited.
#[cfg(all(unix, not(any(target_os = "macos", target_os = "linux"))))]
fn held_regular_files(_pid: u32) -> Result<Option<Vec<HeldFile>>, String> {
    Ok(None)
}

// ---------------------------------------------------------------------------
// Managed state + path-authority layer 1
// ---------------------------------------------------------------------------

struct SidecarHandle {
    core: Arc<SidecarCore>,
    child: Arc<Mutex<Child>>,
    /// The app-global "this window has that file open" hold this sidecar
    /// carries, if it is a read-write session. Released by `Drop`, so EVERY
    /// path that removes a handle from a registry — `close_inner`, the
    /// window-destroyed drain, the page-load reap, app exit, and a refused
    /// `register_sidecar` — releases it without having to remember to.
    _native_hold: Option<NativeHold>,
    /// Windows: the handle `admit_file` took the pin from, kept while the
    /// sidecar is registered so the file it names cannot be renamed, deleted or
    /// reached through a swapped folder before the sidecar's own open (and any
    /// re-open, Refresh From Disk) has it. `None` elsewhere: on Unix the sidecar
    /// checks what its open reached itself.
    _pin_hold: Option<fs::File>,
}

impl SidecarHandle {
    /// A registry entry with no app-global hold attached. Only the tests
    /// build handles directly (`open_inner` is the sole production
    /// constructor, and it always attaches the hold for a read-write open).
    #[cfg(test)]
    fn unclaimed(core: Arc<SidecarCore>, child: Arc<Mutex<Child>>) -> Self {
        Self {
            core,
            child,
            _native_hold: None,
            _pin_hold: None,
        }
    }
}

/// APP-GLOBAL: canonical database path → the ONE window that currently has
/// that file open, whichever engine is serving it.
///
/// WHY IT EXISTS. The per-window registries are deliberately isolated (a DbId
/// issued in one window must never resolve in another), and the page-side
/// host dedupes opens by canonical path within ITS OWN window. Neither of
/// those can see the case this exists for: window A and window B opening the
/// SAME file. Two editable copies of one database is silent data loss — under
/// the WASM engine the whole-image save simply overwrites the other window's
/// edits, and under the native engine two rw SQLite connections interleave
/// transactions from two independent undo histories.
///
/// TWO KINDS OF EVIDENCE, ONE REGISTRY. The shell can observe the native
/// engine's open/close pair directly, so a native open takes a `NativeHold`
/// that only the shell can set and only `Drop` can clear. It can observe no
/// such pair for the WASM engine — there is no "the page closed this
/// database" command, and a hold taken at `read_database_bytes` with no
/// release would make an ordinary close-then-reopen-elsewhere fail forever.
/// The WASM lane is therefore covered by what the page PUSHES: every registry
/// change already calls `notifyDatabasesChanged` → `set_unsaved_state`, and
/// that push now carries the window's whole open-path set, which
/// {@link sync_reported} installs WHOLESALE. A close drops out of the next
/// push and releases itself; nothing has to be remembered or unwound.
///
/// The push cannot arrive before the open it describes, so
/// {@link hold_for_read} takes a short-lived PROVISIONAL hold at read time to
/// close that window. It expires ({@link PROVISIONAL_HOLD_TTL}) precisely so
/// that a read whose open then failed — or a page that never pushes at all —
/// cannot strand a file for the rest of the session.
///
/// TRUST. A page can only ever narrow ITS OWN window's set: `sync_reported`
/// touches no entry owned by another window, and it can neither set nor clear
/// the `native` flag. A compromised page under-reporting its own open files
/// is the same self-inflicted loss as a compromised page discarding the
/// user's buffer directly — it owns them either way (the same argument
/// `set_unsaved_state`'s doc comment makes about the unsaved count).
///
/// This is the one piece of native state that MUST be app-global: it is the
/// only place with a view across windows. It grants nothing and routes
/// nothing — it can only ever refuse.
#[derive(Default, Clone, Debug)]
pub struct OpenFiles(Arc<Mutex<OpenFilesInner>>);

#[derive(Default, Debug)]
struct OpenFilesInner {
    /// canonical path → who has it open.
    holders: HashMap<PathBuf, Holder>,
    /// window label → the exact spellings that window's last push named, each
    /// mapped to the canonical path it resolved to. It is both the record of
    /// what that window reports AND a `realpath` cache: an unchanged list
    /// re-pushed costs no filesystem I/O at all, which matters because the
    /// push lands on the main thread (see `set_unsaved_state`).
    reported: HashMap<String, HashMap<PathBuf, PathBuf>>,
}

#[derive(Debug)]
struct Holder {
    /// The window that owns every hold on this path. One window at a time —
    /// that IS the invariant this registry exists to keep.
    window: String,
    /// A live native sidecar has this file open read-write. Shell-observed:
    /// set by `claim_native`, cleared only by `NativeHold::drop`. No page
    /// push can set or clear it.
    native: bool,
    /// The page-side hold, which is what covers the WASM engine.
    page: Option<PageHold>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PageHold {
    /// Taken by `read_database_bytes`, before any push could have reported
    /// the open. EXPIRES — see `PROVISIONAL_HOLD_TTL`.
    Provisional(Instant),
    /// The window's last push named this path. Does NOT expire: the push is
    /// event-driven, not a heartbeat, so a window with one file open and idle
    /// for an hour is still holding it. Released by the next push that omits
    /// it, by a page load, or by the window going away.
    Reported,
}

/// How long a read-time hold survives without a push confirming it.
///
/// The bound has to cover "bytes handed to the page → sql.js parsed them →
/// the entry was committed → `notifyDatabasesChanged` ran", on an image that
/// is already in memory. A minute is far more than that and still short
/// enough that a page which dies mid-open cannot lock the user out of their
/// own file for a session. The common failure — an open that throws — does
/// not wait it out at all: the host pushes from its failure path, which
/// releases the hold immediately.
const PROVISIONAL_HOLD_TTL: Duration = Duration::from_secs(60);

/// Ceiling on how many paths one push may report. The host's own cap is 16
/// open databases per window (`MAX_OPEN_DATABASES`), so this is generous
/// headroom, not a limit a real page meets.
///
/// An over-cap push is REJECTED WHOLE rather than truncated, and that
/// direction is deliberate: truncating would silently release the holds past
/// the cap, which is the failure this registry exists to prevent. Keeping the
/// previous set can only ever leave a stale REFUSAL standing, which is the
/// safe way to be wrong.
const MAX_REPORTED_OPEN_PATHS: usize = 64;

impl Holder {
    fn live_at(&self, now: Instant) -> bool {
        self.native
            || match self.page {
                Some(PageHold::Reported) => true,
                Some(PageHold::Provisional(deadline)) => deadline > now,
                None => false,
            }
    }
}

impl OpenFilesInner {
    /// Drops every entry that no longer holds anything — an expired
    /// provisional, or a native hold released while nothing else referenced
    /// the path. Run at the head of every operation so the map stays the size
    /// of what is actually open rather than growing for the life of the
    /// process.
    fn prune(&mut self, now: Instant) {
        self.holders.retain(|_, holder| holder.live_at(now));
    }

    /// The window holding `canonical`, if any is still live.
    #[cfg(test)]
    fn owner(&self, canonical: &Path, now: Instant) -> Option<&str> {
        self.holders
            .get(canonical)
            .filter(|holder| holder.live_at(now))
            .map(|holder| holder.window.as_str())
    }
}

/// One live native hold. Dropping it releases the file's native flag.
#[derive(Debug)]
pub(crate) struct NativeHold {
    files: OpenFiles,
    path: PathBuf,
    /// The window this hold was taken for. Checked on release: a window
    /// teardown clears that window's entries eagerly, and a detached reaper
    /// can then drop this guard LONG after another window has legitimately
    /// taken the same file. Without the label check that late drop would
    /// silently delete the new owner's hold.
    window: String,
}

impl Drop for NativeHold {
    fn drop(&mut self) {
        let mut inner = self.files.0.lock().unwrap();
        let still_held = match inner.holders.get_mut(&self.path) {
            Some(holder) if holder.window == self.window => {
                holder.native = false;
                holder.live_at(Instant::now())
            }
            // Someone else owns the entry now (see the `window` field): not
            // ours to touch.
            _ => return,
        };
        if !still_held {
            inner.holders.remove(&self.path);
        }
    }
}

/// The refusal every entry point shares, so the user reads the same sentence
/// whichever engine the host happened to try. Names the file, says where it
/// is open, and says what to do about it. Deliberately does NOT name the
/// other window's label — it is an internal identifier and means nothing to
/// the user.
fn already_open_error(path: &Path, owner: &str, here: &str) -> String {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned());
    let where_ = if owner == here {
        "already open in this window".to_string()
    } else {
        "already open in another SQLite Explorer window".to_string()
    };
    format!(
        "ERR_NATIVE_DB_ALREADY_OPEN: \"{name}\" is {where_}. Close it there before opening it here \
         — two editable copies of one database would silently overwrite each other's changes."
    )
}

/// A directory entry's identity, a link at the final component identified as itself
/// rather than its target: device and inode on Unix, volume serial and 128-bit file id
/// on Windows.
fn entry_identity(path: &Path) -> io::Result<(u64, u128)> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let meta = fs::symlink_metadata(path)?;
        Ok((meta.dev(), meta.ino() as u128))
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
        };
        // Attributes only, no data access. BACKUP_SEMANTICS opens a folder as well,
        // OPEN_REPARSE_POINT the link itself rather than its target.
        let handle = fs::OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        crate::windows_file_info::identity(&handle).map_err(io::Error::other)
    }
}

/// Whether `dest` is, as its volume resolves names, a database in `held` or one of that
/// database's `-wal`, `-shm` or `-journal`. Every comparison is by no-follow identity,
/// with the volume resolving the spelling: that is what makes "É.db" and "é.db" on a
/// case-insensitive volume, or the NFC and NFD spellings of one name on APFS, the one
/// file they are on disk, and no fold done here could match every volume's.
///
/// - The destination's own entry, when it exists, is compared with every open database
///   and with every journal file those databases have now, looked up under their own
///   names. That covers every spelling the volume resolves to an existing journal: APFS
///   folds U+017F (long s) onto s, so "x.db-ſhm" IS the live "x.db-shm", and a write
///   there replaced the wal-index another connection was using.
/// - A journal name that does not exist yet can only be matched by spelling: the
///   destination's name minus each journal suffix it ends with in any ASCII case
///   (refusing `x.db-WAL` beside an open `x.db` on a case-sensitive volume is the safe
///   way to be wrong) is looked up and compared with the open databases. U+017F (long
///   s) counts as an s there: measured on APFS, it is the only one-code-point non-ASCII
///   spelling of any suffix letter (every code point to U+2FFFF probed), and matching it
///   before a `-shm` exists keeps a connection that opens the database in WAL mode while
///   the write is under way from having its new `-shm` replaced through it. A file at a
///   `-shm` name nothing had used is harmless in itself, because the first connection to
///   open the database in WAL mode truncates the `-shm` before reading it (a database
///   image written there left the data intact). Not measured: multi-code-point
///   spellings, the hyphen, NTFS's own folding, and arbitrary bytes at a `-wal` or
///   `-journal` name, which SQLite would read if they were a valid log.
///
/// Identity cannot tell one link to a file from another, so a hard link to an open
/// database is refused too, though writing there would only replace that link. Only
/// "no such file" means no clash; any other failure refuses, since a destination that
/// cannot be looked at cannot be known not to be open.
/// Where a journal `suffix` (`-wal`, `-shm`, `-journal`) starts at the end of a name's
/// encoded bytes, if the name ends with it after a non-empty prefix: letters in any
/// ASCII case, and an s also as U+017F (encoded C5 BF), the one spelling APFS folds onto
/// a suffix letter (see `open_database_refusal`). The leading '-' is matched as itself.
fn journal_suffix_cut(bytes: &[u8], suffix: &str) -> Option<usize> {
    const LONG_S: [u8; 2] = [0xC5, 0xBF];
    let mut end = bytes.len();
    for &want in suffix.as_bytes().iter().rev() {
        if want == b's' && end >= 2 && bytes[end - 2..end] == LONG_S {
            end -= 2;
        } else if end >= 1 && bytes[end - 1].eq_ignore_ascii_case(&want) {
            end -= 1;
        } else {
            return None;
        }
    }
    (end > 0).then_some(end)
}

fn open_database_refusal(held: &[PathBuf], folder: &Path, dest_name: &std::ffi::OsStr) -> Option<String> {
    let name = dest_name.to_string_lossy();
    let unchecked = |e: io::Error| {
        format!(
            "ERR_DESTINATION_UNCHECKED: SQLite Explorer could not check whether \"{name}\" is a \
             database open in it, or one of its journal files ({e}), so it did not write there. \
             Choose another location."
        )
    };
    // An open database's own entry could not be looked at (its share went away, or
    // it lost search permission). Still a refusal, but naming which one, by file name
    // only: this sentence can reach a page in another window.
    let held_unchecked = |held: &Path, e: io::Error| {
        let held = held.file_name().map_or_else(|| "an open database".into(), |n| n.to_string_lossy());
        format!(
            "ERR_DESTINATION_UNCHECKED: SQLite Explorer could not check whether \"{name}\" is the \
             open database \"{held}\" or one of its journal files ({e}), so it did not write there. \
             Save under a name that does not exist yet, or close \"{held}\" (or make its folder \
             reachable again) and try again."
        )
    };
    let bytes = dest_name.as_encoded_bytes();
    // Looked up only once a candidate exists, so a Save As under a new name never
    // touches the volume an open database is on.
    let mut open_ids: Option<Vec<(u64, u128)>> = None;
    let mut journal_ids: Option<Vec<(u64, u128)>> = None;
    let open_refusal = || {
        format!(
            "ERR_DESTINATION_OPEN: \"{name}\" is a database open in SQLite Explorer, or one of its \
             journal files, so writing there would replace it. Choose another name (Save writes \
             the open database itself)."
        )
    };
    for suffix in ["", "-wal", "-shm", "-journal"] {
        let base = if suffix.is_empty() {
            dest_name
        } else {
            let Some(cut) = journal_suffix_cut(bytes, suffix) else { continue };
            // SAFETY: `cut` is immediately before the suffix's leading '-' just
            // matched, an ASCII byte after a non-empty prefix, which is where an
            // OsStr's encoded bytes may be split.
            unsafe { std::ffi::OsStr::from_encoded_bytes_unchecked(&bytes[..cut]) }
        };
        let candidate = match entry_identity(&folder.join(base)) {
            Ok(id) => id,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Some(unchecked(e)),
        };
        if open_ids.is_none() {
            let mut ids = Vec::with_capacity(held.len());
            for path in held {
                match entry_identity(path) {
                    Ok(id) => ids.push(id),
                    // Gone from its name since it was opened: nothing found at a
                    // destination is that file.
                    Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                    Err(e) => return Some(held_unchecked(path, e)),
                }
            }
            open_ids = Some(ids);
        }
        if open_ids.as_ref().is_some_and(|ids| ids.contains(&candidate)) {
            return Some(open_refusal());
        }
        // The destination's own entry exists: compare it with the journal files the
        // open databases have now, whatever spelling it was reached by.
        if suffix.is_empty() {
            if journal_ids.is_none() {
                let mut ids = Vec::new();
                for path in held {
                    let Some(held_name) = path.file_name() else { continue };
                    for journal in ["-wal", "-shm", "-journal"] {
                        let mut journal_name = held_name.to_os_string();
                        journal_name.push(journal);
                        match entry_identity(&path.with_file_name(journal_name)) {
                            Ok(id) => ids.push(id),
                            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                            Err(e) => return Some(held_unchecked(path, e)),
                        }
                    }
                }
                journal_ids = Some(ids);
            }
            if journal_ids.as_ref().is_some_and(|ids| ids.contains(&candidate)) {
                return Some(open_refusal());
            }
        }
    }
    None
}

/// Why an export or Save As must not write `dest`: it is a database open in
/// any window of this app, or that database's `-wal`, `-shm` or `-journal`;
/// or a log SQLite would apply to it sits beside it (`crate::log_beside`).
/// Writing over the first replaces a file an engine has open; a file under one
/// of the others would be read as that database's journal on its next open;
/// and a new file under a live or leftover log would be read with that log's
/// pages, whether or not the program that wrote it is still running.
pub(crate) fn destination_refusal(files: &OpenFiles, dest: &Path) -> Option<String> {
    // A path with no final name names no file to check: refused, not let through.
    let Some(dest_name) = dest.file_name() else {
        return Some(format!("ERR_DESTINATION_UNCHECKED: {} names no file to write.", dest.display()));
    };
    let name = dest_name.to_string_lossy().into_owned();
    let folder = dest.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    // On Windows every rule below judges the name Win32 will write (`win32_final_name`).
    #[cfg(windows)]
    let written = match win32_final_name(dest_name) {
        Ok(written) => written,
        Err((code, why)) => return Some(format!("{code}: \"{name}\" {why}, so SQLite Explorer did not write there.")),
    };
    #[cfg(windows)]
    let dest_name = written.as_os_str();
    #[cfg(windows)]
    let dest = &folder.join(dest_name);
    // The held paths are copied out and the lock released before anything is
    // stat-ed: set_unsaved_state takes this lock on the main thread, and a
    // volume that stops answering must not freeze every window.
    let held: Vec<PathBuf> = {
        let mut inner = files.0.lock().unwrap();
        inner.prune(Instant::now());
        inner.holders.keys().cloned().collect()
    };
    // The name as written, and on Windows, when something is already there, its long
    // name too: an 8.3 short name ("XDB-WA~1" for x.db-wal) names the same file but
    // none of the spellings the rules match.
    #[cfg(windows)]
    let spellings = match destination_spellings(dest_name, crate::windows_file_info::long_name(dest)) {
        Ok(spellings) => spellings,
        Err(e) => {
            return Some(format!(
                "ERR_DESTINATION_UNCHECKED: SQLite Explorer could not read the long name of \"{name}\" ({e}), \
                 so it did not write there. Choose another location."
            ))
        }
    };
    #[cfg(not(windows))]
    let spellings = vec![dest_name.to_os_string()];
    if let Some(refusal) = named_destination_refusal(&held, folder, &spellings, &name) {
        return Some(refusal);
    }
    // After the open-files check, and reached whatever it found short of a
    // refusal: an open database with a live WAL is named as the open one, not
    // as a file some other program holds. Beside every spelling: an 8.3 short
    // name's own log names are not the ones SQLite keeps for the long name.
    let beside: Vec<PathBuf> =
        std::iter::once(dest.to_path_buf()).chain(spellings.iter().skip(1).map(|spelling| folder.join(spelling))).collect();
    destination_log_refusal(&beside, &name)
}

/// The refusal for a log SQLite would apply to a file written at any of `paths` (the
/// destination under each spelling of its name), named for the user as `name`.
fn destination_log_refusal(paths: &[PathBuf], name: &str) -> Option<String> {
    for path in paths {
        let log = match crate::log_beside_destination(path) {
            Ok(log) => log,
            Err(unchecked) => {
                return Some(format!(
                    "ERR_DESTINATION_UNCHECKED: SQLite Explorer could not check \"{name}\" for a log SQLite \
                     would apply to the new file ({unchecked}), so it did not write there. Choose another \
                     location."
                ))
            }
        };
        if let Some(log) = log {
            let what = match log {
                crate::LogBeside::Wal => "a -wal file holding frames",
                crate::LogBeside::LiveWal => "a WAL log another program is writing",
                crate::LogBeside::Journal => "a rollback journal",
            };
            return Some(format!(
                "ERR_DESTINATION_HAS_LOG: \"{name}\" has {what} beside it, which SQLite would apply to \
                 the new file the next time it is opened. Choose another name, or close the program that \
                 has it open and try again."
            ));
        }
    }
    None
}

/// The rules a destination's name is judged by, for each spelling of it: as written,
/// and on Windows its long name too (`destination_spellings`). The first refusal any
/// spelling draws is the answer.
fn named_destination_refusal(held: &[PathBuf], folder: &Path, spellings: &[std::ffi::OsString], name: &str) -> Option<String> {
    for spelling in spellings {
        if !held.is_empty() {
            if let Some(refusal) = open_database_refusal(held, folder, spelling) {
                return Some(refusal);
            }
        }
        if let Some(refusal) = journal_name_refusal(folder, spelling, name) {
            return Some(refusal);
        }
    }
    None
}

/// The spellings a destination is judged by: `written`, and `long` (the long name
/// of what is already at it, on Windows) when that is another. A long name that
/// could not be read is the caller's to refuse.
#[cfg(any(windows, test))]
fn destination_spellings(
    written: &std::ffi::OsStr,
    long: io::Result<Option<std::ffi::OsString>>,
) -> io::Result<Vec<std::ffi::OsString>> {
    let mut spellings = vec![written.to_os_string()];
    if let Some(long) = long? {
        if long != written {
            spellings.push(long);
        }
    }
    Ok(spellings)
}

/// A name SQLite reads as a journal of the database whose name it starts with
/// (x.db-wal is x.db's) is refused, whatever is open, when that database is there:
/// whatever is written here is read as part of it the next time anything opens it.
/// The suffix is matched by the open databases' spelling rule (`destination_refusal`
/// runs that check first, so that an open one is still named as open), and the name
/// it leaves is looked up by the volume, so the volume decides whether a spelling is
/// there. Only nothing of that name, or something there that is not a file, admits;
/// any other lookup failure refuses as unchecked.
fn journal_name_refusal(folder: &Path, dest_name: &std::ffi::OsStr, name: &str) -> Option<String> {
    let encoded = dest_name.as_encoded_bytes();
    for suffix in ["-wal", "-shm", "-journal"] {
        let Some(cut) = journal_suffix_cut(encoded, suffix) else { continue };
        // SAFETY: `cut` is immediately before the suffix's leading '-', an ASCII
        // byte after a non-empty prefix, which is where an OsStr's encoded bytes may
        // be split.
        let base = unsafe { std::ffi::OsStr::from_encoded_bytes_unchecked(&encoded[..cut]) };
        let base_name = base.to_string_lossy();
        // A regular file, or a link to one, is what SQLite could open as that database;
        // a folder, a link to nothing, or anything else under the name is not.
        let base_path = folder.join(base);
        let database_there = match fs::symlink_metadata(&base_path) {
            Ok(meta) if meta.file_type().is_symlink() => fs::metadata(&base_path).map(|target| target.is_file()),
            Ok(meta) => Ok(meta.is_file()),
            Err(e) => Err(e),
        };
        match database_there {
            Ok(false) => {}
            Ok(true) => {
                return Some(format!(
                    "ERR_DESTINATION_JOURNAL_NAME: \"{name}\" ends in {suffix} and \"{base_name}\" is beside it, \
                     so SQLite would read a file written there as part of \"{base_name}\". Choose a name \
                     without that ending."
                ))
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => {
                return Some(format!(
                    "ERR_DESTINATION_UNCHECKED: SQLite Explorer could not check whether \"{base_name}\" is \
                     beside \"{name}\" ({e}), which SQLite would then read as its journal, so it did not \
                     write there. Choose another location."
                ))
            }
        }
    }
    None
}

/// A destination's final name as Win32 resolves it before any file system sees it:
/// trailing dots and spaces dropped, and a trailing "::$DATA" (the file's own data
/// stream, in any case) taken as the file itself, until neither applies. So
/// "x.db-shm.", "x.db-journal " and "x.db-wal::$DATA" are those journal files. A name
/// that is then empty names no file, and one that still has a ':' names an alternate
/// data stream, never a sensible database; the `Err` carries the refusal's code and
/// reason. Applied on Windows only, where it is what the write will name: on Unix
/// those characters are part of the name, and a lookup of the normalized name would
/// examine another file than the one written.
#[cfg(any(windows, test))]
fn win32_final_name(name: &std::ffi::OsStr) -> Result<std::ffi::OsString, (&'static str, &'static str)> {
    const DATA_STREAM: &[u8] = b"::$DATA";
    let mut bytes = name.as_encoded_bytes();
    loop {
        let before = bytes.len();
        while let [rest @ .., b'.' | b' '] = bytes {
            bytes = rest;
        }
        if bytes.len() >= DATA_STREAM.len() && bytes[bytes.len() - DATA_STREAM.len()..].eq_ignore_ascii_case(DATA_STREAM) {
            bytes = &bytes[..bytes.len() - DATA_STREAM.len()];
        }
        if bytes.len() == before {
            break;
        }
    }
    if bytes.is_empty() {
        return Err(("ERR_DESTINATION_UNCHECKED", "names no file once Windows drops its trailing dots and spaces"));
    }
    if bytes.contains(&b':') {
        return Err(("ERR_DESTINATION_STREAM", "names a data stream inside a file (the part after ':'), not a file"));
    }
    // SAFETY: only ASCII bytes were cut, from the end, so what is left ends where an
    // OsStr's encoded bytes may be split.
    Ok(unsafe { std::ffi::OsStr::from_encoded_bytes_unchecked(bytes) }.to_os_string())
}

/// Takes the native (shell-observed) hold on `canonical` for `window`, or
/// refuses because someone already has the file open. Read-ONLY opens do not
/// hold: several readers of one file cannot lose each other's work, and
/// refusing them would break the legitimate "inspect it while it is open
/// elsewhere" case.
///
/// A hold this window already has via its PAGE does not block it: a native
/// close followed immediately by a re-open in the same window would otherwise
/// race the push that releases the page half. A second NATIVE hold on one
/// file is still refused even within one window — the host dedupes in-page,
/// so reaching here means it did not.
pub(crate) fn claim_native(
    files: &OpenFiles,
    canonical: &Path,
    window: &str,
) -> Result<NativeHold, String> {
    claim_native_at(files, canonical, window, Instant::now())
}

fn claim_native_at(
    files: &OpenFiles,
    canonical: &Path,
    window: &str,
    now: Instant,
) -> Result<NativeHold, String> {
    let mut inner = files.0.lock().unwrap();
    inner.prune(now);
    match inner.holders.get_mut(canonical) {
        Some(holder) if holder.window != window => {
            return Err(already_open_error(canonical, &holder.window, window));
        }
        Some(holder) if holder.native => {
            return Err(already_open_error(canonical, &holder.window, window));
        }
        Some(holder) => holder.native = true,
        None => {
            inner.holders.insert(
                canonical.to_path_buf(),
                Holder {
                    window: window.to_string(),
                    native: true,
                    page: None,
                },
            );
        }
    }
    Ok(NativeHold {
        files: files.clone(),
        path: canonical.to_path_buf(),
        window: window.to_string(),
    })
}

/// The WASM lane's entry gate: refuses a read of a file another window
/// already has open, and otherwise takes the provisional hold that covers the
/// gap until that window's first push.
///
/// A file gone from its name yields `Ok(())` with no hold: the read it guards
/// fails on its own. One whose location cannot be resolved is refused by name
/// (`crate::resolved_for_guard`): it could not be held, so it is not read unguarded.
pub(crate) fn hold_for_read(
    files: &OpenFiles,
    requested: &Path,
    window: &str,
) -> Result<(), String> {
    let canonical = match crate::resolve_for_guard(requested) {
        crate::Resolved::Canonical(canonical) => canonical,
        crate::Resolved::Missing => return Ok(()),
        crate::Resolved::Unresolvable(sentence) => return Err(sentence),
    };
    hold_for_read_at(files, &canonical, window, Instant::now())
}

fn hold_for_read_at(
    files: &OpenFiles,
    canonical: &Path,
    window: &str,
    now: Instant,
) -> Result<(), String> {
    let mut inner = files.0.lock().unwrap();
    inner.prune(now);
    match inner.holders.get_mut(canonical) {
        Some(holder) if holder.window != window => {
            Err(already_open_error(canonical, &holder.window, window))
        }
        // Never DOWNGRADE a confirmed hold to an expiring one: a refresh
        // re-reads a file the page has had open for hours, and turning that
        // into a provisional hold would release it a minute later.
        Some(holder) => {
            if holder.page != Some(PageHold::Reported) {
                holder.page = Some(PageHold::Provisional(now + PROVISIONAL_HOLD_TTL));
            }
            Ok(())
        }
        None => {
            inner.holders.insert(
                canonical.to_path_buf(),
                Holder {
                    window: window.to_string(),
                    native: false,
                    page: Some(PageHold::Provisional(now + PROVISIONAL_HOLD_TTL)),
                },
            );
            Ok(())
        }
    }
}

/// The WebAssembly read's gate, in the order its refusals must reach the user. A file
/// another window has open is named as that first: when that window holds it natively,
/// its own sidecar is what keeps the log beside the file, so "a -wal file holding
/// frames" would send the user to close a program that is SQLite Explorer itself. That
/// look claims nothing. Then a log beside the file, and only then the hold, so a read
/// refused for a log claims nothing another window would then wait out.
pub(crate) fn admit_wasm_read(files: &OpenFiles, requested: &Path, window: &str) -> Result<(), String> {
    refuse_if_open_elsewhere(files, requested, window)?;
    if let Some(refusal) = crate::snapshot_refusal(requested) {
        return Err(refusal);
    }
    hold_for_read(files, requested, window)
}

/// `hold_for_read`'s refusal without its hold. The path is resolved before the lock is
/// taken and the lock is released before anything is stat-ed: `set_unsaved_state`
/// takes it on the main thread. Like `hold_for_read`, a file gone from its name adds
/// no refusal (the read it guards fails on its own), and one whose location cannot be
/// resolved is refused by name.
fn refuse_if_open_elsewhere(files: &OpenFiles, requested: &Path, window: &str) -> Result<(), String> {
    let canonical = match crate::resolve_for_guard(requested) {
        crate::Resolved::Canonical(canonical) => canonical,
        crate::Resolved::Missing => return Ok(()),
        crate::Resolved::Unresolvable(sentence) => return Err(sentence),
    };
    refuse_if_open_elsewhere_at(files, &canonical, window, Instant::now())
}

fn refuse_if_open_elsewhere_at(
    files: &OpenFiles,
    canonical: &Path,
    window: &str,
    now: Instant,
) -> Result<(), String> {
    let inner = files.0.lock().unwrap();
    match inner.holders.get(canonical) {
        // An expired provisional hold refuses nothing, pruned or not.
        Some(holder) if holder.window != window && holder.live_at(now) => {
            Err(already_open_error(canonical, &holder.window, window))
        }
        _ => Ok(()),
    }
}

/// Installs `window`'s reported open-path set WHOLESALE, replacing whatever
/// it reported before. This is what makes a close release itself: a database
/// the page no longer lists is simply not in the new set.
///
/// Never touches an entry owned by another window — neither to take it (a
/// page must not be able to squat on a file someone else has open) nor to
/// release it. Never touches the `native` flag either, in either direction.
///
/// Returns what was installed, or `Err` for a push that was rejected whole (see
/// `MAX_REPORTED_OPEN_PATHS`).
pub(crate) fn sync_reported(
    files: &OpenFiles,
    window: &str,
    spellings: &[PathBuf],
) -> Result<Synced, String> {
    sync_reported_at(files, window, spellings, Instant::now())
}

/// What a push installed: how many spellings, and the ones whose location could not
/// be resolved, with the sentence the user is told (`crate::resolved_for_guard`).
#[derive(Debug)]
pub(crate) struct Synced {
    /// Read by the tests, which measure a push by it.
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) installed: usize,
    pub(crate) unresolvable: Vec<(PathBuf, String)>,
}

fn sync_reported_at(
    files: &OpenFiles,
    window: &str,
    spellings: &[PathBuf],
    now: Instant,
) -> Result<Synced, String> {
    let mut unresolvable: Vec<(PathBuf, String)> = Vec::new();
    if spellings.len() > MAX_REPORTED_OPEN_PATHS {
        return Err(format!(
            "a window reported {} open databases, over the {MAX_REPORTED_OPEN_PATHS} cap; \
             keeping its previous set rather than releasing holds it may still need",
            spellings.len()
        ));
    }
    let mut inner = files.0.lock().unwrap();
    inner.prune(now);
    // Resolve through the previous push's spellings first, so a steady state
    // costs no `realpath` at all. A spelling gone from its name is dropped: it
    // names no file, so it can collide with nothing. One whose location cannot be
    // resolved is dropped too, since it cannot be keyed, and handed back so the
    // user is told that file is not guarded.
    let previous = inner.reported.remove(window).unwrap_or_default();
    let mut current: HashMap<PathBuf, PathBuf> = HashMap::with_capacity(spellings.len());
    for spelling in spellings {
        let canonical = match previous.get(spelling) {
            Some(cached) => cached.clone(),
            None => match crate::resolve_for_guard(spelling) {
                crate::Resolved::Canonical(canonical) => canonical,
                crate::Resolved::Missing => continue,
                crate::Resolved::Unresolvable(sentence) => {
                    unresolvable.push((spelling.clone(), sentence));
                    continue;
                }
            },
        };
        current.insert(spelling.clone(), canonical);
    }
    let claimed: HashSet<PathBuf> = current.values().cloned().collect();

    // Confirm what this window still lists, release what it dropped.
    inner.holders.retain(|path, holder| {
        if holder.window != window {
            return true;
        }
        if claimed.contains(path) {
            holder.page = Some(PageHold::Reported);
            return true;
        }
        holder.page = None;
        holder.native
    });
    // …and take the ones it lists but does not hold yet.
    for path in claimed {
        match inner.holders.entry(path) {
            std::collections::hash_map::Entry::Occupied(entry) => {
                if entry.get().window != window {
                    // Either a genuine race (the other window opened it first
                    // and this push was already in flight) or a page naming a
                    // file it does not have. Both resolve the same way: the
                    // open was refused, so there is nothing to hold.
                    eprintln!(
                        "[open-files] {window} reported {} as open but {} holds it; ignoring",
                        entry.key().display(),
                        entry.get().window
                    );
                }
            }
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert(Holder {
                    window: window.to_string(),
                    native: false,
                    page: Some(PageHold::Reported),
                });
            }
        }
    }
    let installed = current.len();
    inner.reported.insert(window.to_string(), current);
    Ok(Synced { installed, unresolvable })
}

/// Drops every PAGE hold a window has, leaving its native holds alone.
///
/// Called on `PageLoadEvent::Started`: the reloading page's registry is gone
/// with the document, so nothing it reported is true any more. Its sidecars
/// are still live processes at that instant — they are reaped detachedly —
/// so their holds stay until those guards drop.
pub(crate) fn clear_page_holds(files: &OpenFiles, window: &str) {
    let mut inner = files.0.lock().unwrap();
    inner.reported.remove(window);
    inner.holders.retain(|_, holder| {
        if holder.window != window {
            return true;
        }
        holder.page = None;
        holder.native
    });
}

/// Drops EVERYTHING a window holds, native flag included.
///
/// Called when the window is destroyed, which is the answer to "a window that
/// dies without a final push must not strand a hold". It runs eagerly rather
/// than waiting for the detached reaper to drop the sidecar handles, so the
/// file is reopenable the instant the window is gone; the reaper's later drop
/// is a no-op because `NativeHold::drop` checks the window label first.
pub(crate) fn forget_window_holds(files: &OpenFiles, window: &str) {
    let mut inner = files.0.lock().unwrap();
    inner.reported.remove(window);
    inner.holders.retain(|_, holder| holder.window != window);
}

/// Which window, if any, currently has the file `requested` names open.
/// Read-only; used by tests and by diagnostics.
#[cfg(test)]
pub(crate) fn holder_of(files: &OpenFiles, requested: &Path) -> Option<String> {
    let canonical = fs::canonicalize(requested).ok()?;
    let inner = files.0.lock().unwrap();
    inner.owner(&canonical, Instant::now()).map(str::to_string)
}

/// The refusal a duplicate open raises. Both entry points reach it through
/// `claim_native`/`hold_for_read`; this is the seam that lets a test assert on
/// the exact sentence the user reads.
#[cfg(test)]
pub(crate) fn refuse_second_opener(path: &Path, owner: &str, here: &str) -> String {
    already_open_error(path, owner, here)
}

/// Opaque, shell-issued handle for one open native database. It is a bare
/// counter token (`db_<n>`) and NEVER a path: paths are user data, they are
/// not unique per open (the same file may legitimately be opened twice), and
/// a path-shaped key invites the webview to construct one. The webview
/// receives an id from `native_open` and echoes it back on every later call.
pub(crate) type DbId = String;

/// Process-monotonic source of `DbId`s. Deliberately process-global rather
/// than per-registry: the registry is split per window, and ids that
/// stay unique across every registry mean a leaked or stale id can never
/// resolve in a DIFFERENT window's registry. Uniqueness is the requirement,
/// not unpredictability — the id is an authorisation *reference*, not a
/// capability: it only ever names a sidecar the shell already bound to an
/// allowlisted path, and guessing one buys no access the same page could not
/// get by opening that database itself.
static DB_SEQ: AtomicU64 = AtomicU64::new(0);

pub(crate) fn next_db_id() -> DbId {
    format!("db_{}", DB_SEQ.fetch_add(1, Ordering::Relaxed))
}

/// Ceiling on simultaneously open native databases, **per window**. The old
/// replace-the-one-sidecar semantics bounded process count implicitly; the registry removes
/// that bound, and `native_open` is webview-reachable for any path ALREADY on
/// the session allowlist — so a compromised page could re-open the same
/// innocent file in a loop and spawn processes until the machine gives up.
///
/// The number is derived from the outbound memory bound, not picked for
/// roundness: worst-case buffered outbound bytes are
/// `WRITE_QUEUE_CAP × MAX_FRAME_BYTES × MAX_NATIVE_SIDECARS` =
/// 4 × 16 MiB × 16 = **1 GiB**, and that ceiling is REACHABLE from a
/// compromised page (open N sidecars on one allowlisted file, wedge each with
/// a long query so it stops draining stdin, then push four cap-sized frames
/// at each). 16 keeps that bound at a gigabyte while staying far above any
/// plausible number of database tabs a human opens; 32 would have doubled it
/// for no practical gain. Exit cost does not enter into it — `shutdown_all`
/// fans the reaps out, so quitting costs ~one grace period at any N.
///
/// Native transfers leave this bound as it is: every piece is one frame of at
/// most MAX_FRAME_BYTES. Their memory is inside each sidecar process, one
/// transfer per connection of at most MAX_TRANSFER_UNITS (2^28) UTF-16 units of
/// JSON text, freed on commit, on the first frame that does not continue it, and
/// at exit. What decoding it builds is the sidecar's to bound
/// (viewer/core/native/native-transfer.js, WHAT A TRANSFER COSTS ONCE PARSED):
/// empty objects at the 2^28-unit ceiling would have taken about 26 GiB of the
/// sidecar's heap (4.8 GiB measured at 48 Mi units, aarch64-macos), so each
/// piece's structure is counted as it is pushed, before it is kept, and a
/// request past 2 GiB by that count is refused by name with nothing parsed; a
/// write whose answer would be past it is refused before it is kept. A single
/// frame is not counted: 16 Mi units of empty objects in one took 1.7 GiB. What an
/// admitted request can still take is about what text at the ceiling takes:
/// 3.8 GiB measured for one 2^28-unit 16-bit string, and 3.7 GiB for 5 million
/// empty objects (counted just under the budget) followed by such a string. The sidecar runs without tjs --memory-limit:
/// the flag is a u32 (2^32 bytes wraps to no limit), a legitimate import's redo
/// already failed under a 2 GiB limit, and most allocations that fail under it
/// end the process with an error no catch sees. The shell's own 1 GiB
/// buffering bound above is unchanged; the shell does not bound sidecar memory,
/// which a page could already grow with SQL alone (a console read of one 900 MB
/// cell peaked at 6.7 GiB resident).
///
/// PER WINDOW, not app-wide. Two reasons, in order:
///   1. The host's own `MAX_OPEN_DATABASES = 16` is per registry, and a
///      registry is per window — so an app-wide shell cap would refuse an
///      open the page believes it has room for ("16 databases are already
///      open" in a window showing none), which is an unexplainable failure.
///      Two caps over the same resource must agree or one of them lies.
///   2. The bound the number is derived from stays intact per window, and
///      the MULTIPLIER (window count) is not attacker-controlled: windows
///      are created by the File ▸ Open in New Window menu item only. The
///      capability set grants the page neither `core:window:allow-create`
///      nor `core:webview:allow-create-webview-window` (neither is in
///      `core:window:default` / `core:webview:default`), and window creation
///      is a `plugin:`-prefixed core command, so unlike this app's own
///      commands it IS ACL-checked. A compromised page therefore cannot
///      multiply the bound; only a user opening N windows can, and each
///      window's page must be compromised to fill its own gigabyte.
pub(crate) const MAX_NATIVE_SIDECARS: usize = 16;

fn too_many_databases_error() -> String {
    format!(
        "ERR_NATIVE_TOO_MANY_DATABASES: {MAX_NATIVE_SIDECARS} native databases are already open; close one before opening another"
    )
}

fn shutting_down_error() -> String {
    "ERR_NATIVE_SHUTTING_DOWN: the shell is shutting down; no new native database can be opened"
        .to_string()
}

/// The registry's contents, behind ONE lock so the shutdown latch and the map
/// can never be observed out of step.
#[derive(Default)]
struct Registry {
    /// Open sidecars, keyed by the DbId the shell issued for each.
    sidecars: HashMap<DbId, SidecarHandle>,
    /// One-way latch, set by the terminal drain. `native_open` holds
    /// `open_serial` across a spawn + ≤10 s handshake, so an open that was
    /// already past the drain would otherwise insert a live child into the
    /// emptied map at app exit — a process holding the user's database with
    /// nothing left alive to reap it. Checked under this same lock at insert.
    shutting_down: bool,
}

/// The registry of open sidecars for ONE window: N entries, each keyed by the
/// DbId the shell issued for it. Kept as a plain value (not a hidden global)
/// precisely so one of these could sit behind every window label
/// without touching the routing code — `lib.rs`'s `Windows` map owns the
/// per-window instances, and every command resolves the one belonging to the
/// window that sent it (the label comes from Tauri's own webview identity,
/// never from an argument the page could choose).
///
/// `open_serial` serialises `native_open` bodies end to end. It no longer
/// guards a replace, but the capacity check and the insert straddle a spawn +
/// handshake, and two concurrent opens could otherwise both pass a check at
/// the cap boundary. It deliberately does NOT cover `native_rpc`, so one
/// database's slow open never serialises another's queries.
#[derive(Default)]
pub struct NativeSidecar {
    registry: Mutex<Registry>,
    open_serial: Mutex<()>,
    /// A sidecar started unbound (`spawn_unbound`) for this window's next
    /// native open, at most one, started after each open (`replenish_spare`)
    /// and taken by the next (`take_spare`), which binds it to its file
    /// (`bind_spare`) instead of spawning one: a spawned sidecar spends about
    /// 15 ms starting its runtime and compiling its bundle before it answers.
    /// It holds no database, has no DbId and nothing but the shell writes to
    /// it. Killed with the window's sidecars (`drain_registry`). Lock order:
    /// `registry` before `spare`.
    spare: Mutex<Option<Child>>,
}

/// The window's started sidecar, if one is there and still running; one that
/// has exited is reaped and dropped.
fn take_spare(manager: &NativeSidecar) -> Option<Child> {
    let mut child = manager.spare.lock().unwrap().take()?;
    match child.try_wait() {
        Ok(None) => Some(child),
        Ok(Some(status)) => {
            eprintln!("[native] the started sidecar had exited ({status}); spawning one for this open");
            None
        }
        Err(e) => {
            eprintln!("[native] the started sidecar could not be checked ({e}); spawning one for this open");
            let _ = child.kill();
            let _ = child.wait();
            None
        }
    }
}

/// Ends a started sidecar that will not be bound: it has no database, so no
/// grace period is owed.
fn kill_spare(mut child: Child) {
    let _ = child.kill();
    let _ = child.wait();
}

/// Starts the window's next sidecar, unbound, unless one is there or the
/// registry is latched shut. Called after a native open succeeded, off the
/// open's path (`native_open`), so only a window that opens native
/// databases keeps one.
pub(crate) fn replenish_spare(app: &AppHandle, manager: &NativeSidecar) {
    if manager.spare.lock().unwrap().is_some() {
        return;
    }
    let Some(paths) = locate_native_dir(&native_dir_candidates(app)) else {
        return;
    };
    let child = match spawn_unbound(&paths) {
        Ok(child) => child,
        Err(e) => {
            eprintln!("[native] could not start a sidecar ahead of the next open: {e}");
            return;
        }
    };
    store_spare(manager, child);
}

/// Keeps `child` as the window's started sidecar, unless the registry is
/// latched shut or one is there already, when it is killed instead.
fn store_spare(manager: &NativeSidecar, child: Child) {
    let registry = manager.registry.lock().unwrap();
    let mut spare = manager.spare.lock().unwrap();
    if registry.shutting_down || spare.is_some() {
        drop(spare);
        drop(registry);
        kill_spare(child);
        return;
    }
    *spare = Some(child);
}

fn shutdown_handle(handle: SidecarHandle, reason: &str) {
    // Dropping the queue sender is the graceful path: the writer thread
    // drains what is queued, then drops stdin, and the sidecar reads EOF and
    // exits 0 on its own (also its documented orphan path). Nothing here
    // ever waits on the writer: if it is wedged in a `write_all` against a
    // child that stopped reading, the grace period below expires and the
    // SIGKILL collapses the pipe (EPIPE), which is what unblocks the writer
    // — so this function is bounded (~grace + reap) regardless of writer
    // state, including when it runs on the main thread at app exit. Fanout
    // FIRST is deliberate — pending requests get their structured error
    // immediately instead of waiting out the reap.
    //
    // Unless it holds a file that is not its database's (`assert_holds_only_its_files`):
    // an answer the shell stopped waiting for (RPC_TIMEOUT), or a call in flight at this
    // close, was never audited, and a clean close could checkpoint such a log. An export
    // in flight holds its own files, which the audit admits: a tab closed during an
    // export shuts its sidecar down as it always did. Looked at twice, as after an
    // answer, so a journal deleted between the list and the lookups is not foreign.
    if let (Some(process), Some(pinned)) = (handle.core.process.as_ref(), handle.core.identity) {
        if let Ok(Some(foreign)) = confirmed_foreign_file(&handle.core, process, pinned) {
            eprintln!("[native] a sidecar closing with {foreign} is killed, not shut down");
            kill_now(&handle.child);
        }
    }
    *handle.core.writer_tx.lock().unwrap() = None;
    handle.core.fail_all(reason);
    let status = wait_or_kill(&handle.child, SHUTDOWN_WAIT, false);
    // Reaped: what its exports kept goes now (at app exit too, on this thread).
    handle.core.release_parked();
    // A staging folder that was not parked when the release took the map is in another
    // thread's hands: an export the fanout woke whose thread had not run yet (it parks
    // after the release and drops its folder itself), or one an answer took off the map.
    // Each is counted from before it could leave the map, so the close does not return
    // (at app exit, the process end) before they are removed.
    handle.core.settle_exports(EXPORT_SETTLE_WAIT);
    eprintln!("[native] sidecar shut down: {status}");
}

/// Path-authority layer 1, plus the canonical binding the sidecar's layer 2
/// compares against. Order matters:
///
/// 1. The EXACT requested path must already be session-allowlisted — the set
///    only dialog picks and OS-delivered opens feed (`assert_allowlisted`,
///    the same gate `read_database_bytes` uses). The webview can never
///    introduce a new path here.
/// 2. The path is canonicalised for the argv binding (layer 2's
///    contract: "the shell canonicalises; the sidecar does not normalise").
/// 3. The FINAL component must not be a symlink: an rw sidecar session
///    writes through the real file, and the shell's own save path
///    (`write_atomically`'s rename) never follows a final-component symlink
///    — this check preserves that invariant for the native engine. Checked
///    by comparing full canonicalisation against canonical-parent + name
///    (directory-level symlinks like /tmp → /private/tmp still resolve).
///    A swap between this check and the sidecar's open is `admit_file`'s and
///    the sidecar's to refuse: the pin is taken with no link followed anywhere
///    on the bound path, and the sidecar refuses an open that did not reach
///    the pinned file (native-host.js `assertOpenedPinnedFile`).
/// 4. Where the picked path leads must be where it led when it was picked
///    (`crate::picked_location`): a folder on it replaced by a link after the
///    pick would otherwise resolve, here, into another of the user's files.
pub(crate) fn resolve_bound_path(
    allowlist: &crate::SessionAllowlist,
    requested: &Path,
) -> Result<PathBuf, String> {
    crate::assert_allowlisted(allowlist, requested)
        .map_err(|e| format!("ERR_NATIVE_PATH_NOT_ALLOWED: {e}"))?;
    let full = fs::canonicalize(requested).map_err(|e| {
        format!(
            "ERR_NATIVE_PATH_NOT_ALLOWED: cannot resolve {}: {e}",
            requested.display()
        )
    })?;
    // Links the path had when it was picked resolve as they always did; a folder on it,
    // or the file, replaced by a link since then is not followed (`crate::PickedRoute`).
    let location = crate::picked_location(allowlist, requested)
        .map_err(|e| format!("ERR_NATIVE_PATH_NOT_ALLOWED: {e}"))?;
    if let Some(location) = location {
        if !reached_by_route(&location, &full)? {
            return Err(format!("ERR_NATIVE_PATH_NOT_ALLOWED: {}", crate::linked_since_picked(requested)));
        }
    }
    let parent = requested
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or("ERR_NATIVE_PATH_NOT_ALLOWED: path has no parent directory")?;
    let name = requested
        .file_name()
        .ok_or("ERR_NATIVE_PATH_NOT_ALLOWED: path has no file name")?;
    let via_parent = fs::canonicalize(parent)
        .map_err(|e| format!("ERR_NATIVE_PATH_NOT_ALLOWED: cannot resolve parent: {e}"))?
        .join(name);
    if via_parent != full {
        return Err(
            "ERR_NATIVE_PATH_NOT_ALLOWED: the final path component is a symlink; refusing to bind the native engine through it"
                .into(),
        );
    }
    Ok(full)
}

/// Whether `full`, where the picked path resolves now, is the file its route leads to
/// (`location`), found there with no link followed on the way. A folder on the path,
/// or the file, replaced by a link since the pick resolves `full` to another file, or
/// puts a link on `location`. Compared by the file, not the spelling: a folder renamed
/// in case only on a volume that ignores case (APFS's default, NTFS) is the same route,
/// though `fs::canonicalize` now spells it the new way.
fn reached_by_route(location: &Path, full: &Path) -> Result<bool, String> {
    let not_allowed = |e: String| format!("ERR_NATIVE_PATH_NOT_ALLOWED: {e}");
    #[cfg(unix)]
    let at_location = match unlinked_stat(location) {
        Ok(Some(found)) => found.identity,
        Ok(None) => return Ok(false),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(not_allowed(format!("cannot stat {}: {e}", location.display()))),
    };
    #[cfg(windows)]
    let at_location = {
        let file = match crate::regular_read_options().open(location) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(not_allowed(format!("cannot open {}: {e}", location.display()))),
        };
        if !crate::reached_at(&file, location).map_err(|e| not_allowed(e.to_string()))? {
            return Ok(false);
        }
        let meta = file.metadata().map_err(|e| not_allowed(e.to_string()))?;
        FileIdentity::of_file(location, &file, &meta).map_err(not_allowed)?
    };
    Ok(FileIdentity::of(full).map_err(not_allowed)? == at_location)
}

/// What `native_open` hands back to the webview: the routing token plus the
/// canonical path the sidecar is bound to (which the host must echo verbatim
/// in its `initializeDatabase` config.path, or layer 3 refuses it).
#[derive(serde::Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpenedDatabase {
    pub(crate) db_id: DbId,
    pub(crate) bound_path: String,
}

/// Refuses at the open cap (or once the registry is latched shut). Checked
/// BEFORE the spawn so a refusal never leaves a child to reap;
/// `register_sidecar` re-checks both conditions under the lock.
fn assert_capacity(manager: &NativeSidecar) -> Result<(), String> {
    let registry = manager.registry.lock().unwrap();
    if registry.shutting_down {
        return Err(shutting_down_error());
    }
    if registry.sidecars.len() >= MAX_NATIVE_SIDECARS {
        return Err(too_many_databases_error());
    }
    Ok(())
}

/// Adds a launched sidecar to the registry under a freshly issued DbId. A
/// refused registration — at the cap, or after the registry latched shut —
/// SHUTS THE HANDLE DOWN rather than dropping it: a dropped handle would
/// leave a live child holding the user's database with nothing left able to
/// kill it. Both conditions are re-checked here, under the same lock the
/// terminal drain takes, because `open_inner`'s pre-flight check happens
/// before a spawn + ≤10 s handshake and can go stale in either direction.
fn register_sidecar(manager: &NativeSidecar, handle: SidecarHandle) -> Result<DbId, String> {
    let db_id = next_db_id();
    let refusal = {
        let mut registry = manager.registry.lock().unwrap();
        if registry.shutting_down {
            shutting_down_error()
        } else if registry.sidecars.len() >= MAX_NATIVE_SIDECARS {
            too_many_databases_error()
        } else {
            registry.sidecars.insert(db_id.clone(), handle);
            return Ok(db_id);
        }
        // Never shut a handle down under the registry lock: shutdown_handle
        // waits out a grace period, and every other command needs this lock.
    };
    shutdown_handle(handle, &refusal);
    Err(refusal)
}

/// Test-only registry seams. They live out here rather than in this module's
/// `tests` child because the cross-WINDOW tests are in `lib.rs`, which owns
/// the per-window map and cannot reach a sibling module's private items.
/// Never compiled into a build the webview can reach.
#[cfg(test)]
pub(crate) fn open_ids(manager: &NativeSidecar) -> std::collections::HashSet<DbId> {
    manager.registry.lock().unwrap().sidecars.keys().cloned().collect()
}

/// Whether an id resolves in THIS registry. Exists so a cross-window test can
/// assert the refusal FAST: a resolver that retargeted would make the `rpc`
/// that follows block on a response nobody will ever send, turning a clean
/// failure into a wedged suite.
#[cfg(test)]
pub(crate) fn resolves(manager: &NativeSidecar, db_id: &str) -> bool {
    core_for(manager, db_id).is_ok()
}

/// One test-owned registry entry: its id, its core, and the writer queue the
/// TEST drains in the sidecar's place.
#[cfg(test)]
pub(crate) type FakeEntry = (DbId, Arc<SidecarCore>, mpsc::Receiver<Vec<u8>>);

/// A registry entry whose writer queue the TEST drains, so every assertion
/// can name exactly which sidecar an envelope reached (or prove one received
/// nothing at all). The child is a placeholder that has already exited —
/// process lifecycle is exercised by the close/exit tests and by the live
/// two-sidecar e2e.
#[cfg(test)]
pub(crate) fn try_fake_entry(manager: &NativeSidecar, bound: &str) -> Result<FakeEntry, String> {
    try_fake_entry_claimed(manager, bound, None)
}

/// `try_fake_entry` with an app-global native hold attached, so a test can
/// prove the hold is released by whichever registry path removes the handle.
#[cfg(test)]
pub(crate) fn try_fake_entry_claimed(
    manager: &NativeSidecar,
    bound: &str,
    native_hold: Option<NativeHold>,
) -> Result<FakeEntry, String> {
    try_fake_entry_with(manager, bound, native_hold, None)
}

/// `try_fake_entry` PINNED to a real file's identity, so the replacement gate
/// can be exercised against a bound path that exists on disk.
#[cfg(test)]
pub(crate) fn try_fake_entry_pinned(
    manager: &NativeSidecar,
    bound: &str,
    identity: FileIdentity,
) -> Result<FakeEntry, String> {
    try_fake_entry_with(manager, bound, None, Some(identity))
}

#[cfg(test)]
fn placeholder_child() -> std::process::Child {
    #[cfg(unix)]
    let mut command = Command::new("/usr/bin/true");
    #[cfg(windows)]
    let mut command = {
        let mut command = Command::new("cmd.exe");
        command.args(["/d", "/c", "exit", "0"]);
        command
    };
    command.spawn().expect("spawn a placeholder child")
}

#[cfg(test)]
fn try_fake_entry_with(
    manager: &NativeSidecar,
    bound: &str,
    native_hold: Option<NativeHold>,
    identity: Option<FileIdentity>,
) -> Result<FakeEntry, String> {
    let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(WRITE_QUEUE_CAP);
    let core = Arc::new(SidecarCore::new(bound.to_string(), identity, tx));
    let child = placeholder_child();
    let id = register_sidecar(
        manager,
        SidecarHandle {
            core: Arc::clone(&core),
            child: Arc::new(Mutex::new(child)),
            _native_hold: native_hold,
            _pin_hold: None,
        },
    )?;
    Ok((id, core, rx))
}

#[cfg(test)]
pub(crate) fn fake_entry(manager: &NativeSidecar, bound: &str) -> FakeEntry {
    try_fake_entry(manager, bound).expect("register")
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn open_inner(
    app: &AppHandle,
    allowlist: &crate::SessionAllowlist,
    files: &OpenFiles,
    manager: &NativeSidecar,
    window: &str,
    path: &str,
    read_only: bool,
    max_bytes: Option<u64>,
) -> Result<OpenedDatabase, String> {
    let _serial = manager.open_serial.lock().unwrap();
    let bound = resolve_bound_path(allowlist, Path::new(path))?; // LAYER 1
    let bound_str = bound
        .to_str()
        .ok_or("ERR_NATIVE_PATH_NOT_ALLOWED: non-UTF-8 paths cannot cross the JSON transport")?
        .to_string();
    // The configured maxFileSize refusal and the identity pin, from one lookup
    // that follows no link, before anything is claimed or spawned (see `admit_file`).
    let admitted = admit_file(&bound, max_bytes, allowlist.picked_file(Path::new(path)))?;
    let identity = admitted.identity;
    // Before the spawn, and app-globally: two windows editing one file is
    // silent data loss (see `OpenFiles`). `open_serial` only serialises opens
    // WITHIN a window, so this is where cross-window opens are ordered. The
    // hold is released by `Drop` if anything below fails.
    let native_hold = if read_only {
        None
    } else {
        Some(claim_native(files, &bound, window)?)
    };
    assert_capacity(manager)?;
    let paths = locate_native_dir(&native_dir_candidates(app))
        .ok_or("ERR_NATIVE_UNAVAILABLE: native engine artifacts are not present in this build")?;
    // ADD semantics: every open is its own sidecar, argv-bound to its own
    // path, reachable only through its own DbId. Existing sidecars are left
    // alone — closing one is `native_close`'s job, and nothing else may
    // silently take a database away from the page that opened it. The entry
    // appears only after the handshake passed, so an id is never handed out
    // for a sidecar that is not answering.
    let launched = match take_spare(manager) {
        // Bound to this file now, after every check above, as the argv of
        // a spawned one would have bound it; a spare that fails is reaped and
        // the open spawns its own, as it did before there were spares.
        Some(spare) => bind_spare(spare, &bound_str, read_only, identity).or_else(|e| {
            eprintln!("[native] the started sidecar was not bound ({e}); spawning one for this open");
            launch_sidecar(&paths, &bound_str, read_only, identity)
        }),
        None => launch_sidecar(&paths, &bound_str, read_only, identity),
    };
    let (core, child) = launched?;
    let db_id = register_sidecar(
        manager,
        SidecarHandle {
            core,
            child,
            _native_hold: native_hold,
            _pin_hold: admitted.hold,
        },
    )?;
    Ok(OpenedDatabase {
        db_id,
        bound_path: bound_str,
    })
}

/// THE routing authority: resolves a webview-supplied DbId to its sidecar,
/// by exact match and nothing else. Unknown, already-closed, and malformed
/// ids collapse to ONE refusal — deliberately indistinguishable, so the
/// webview learns nothing from the difference — and no branch here can ever
/// fall back to another sidecar. The id is echoed back (bounded) for
/// diagnosis; it is webview-controlled text, so it is excerpted like every
/// other hostile string this module logs.
fn core_for(manager: &NativeSidecar, db_id: &str) -> Result<Arc<SidecarCore>, String> {
    manager
        .registry
        .lock()
        .unwrap()
        .sidecars
        .get(db_id)
        .map(|handle| Arc::clone(&handle.core))
        .ok_or_else(|| unknown_db_error(db_id))
}

/// ONE refusal for every id that does not resolve, so resolution failures
/// cannot be told apart by the caller. Shared by the rpc/export resolver and
/// by `close_inner` for the same reason.
fn unknown_db_error(db_id: &str) -> String {
    format!(
        "ERR_NATIVE_UNKNOWN_DB: no open native database has id {:?}",
        excerpt(db_id)
    )
}

/// THE authority half of an rpc, shared by both waiters below so neither can
/// drift from the other: resolve the sidecar BY ID (never by envelope
/// content), then run layer 3 against THAT sidecar's binding. Everything
/// after this point is only about how the answer is waited for.
fn rpc_prepare(
    manager: &NativeSidecar,
    db_id: &str,
    envelope: &str,
) -> Result<(Arc<SidecarCore>, MessageKey), String> {
    let core = core_for(manager, db_id)?; // ROUTING (by id, never by content)
    let key = gate_envelope(envelope, &core.bound_path)?; // LAYER 3, per sidecar
    assert_file_current(&core)?; // the file is still the one this sidecar opened
    Ok((core, key))
}

/// The production `native_rpc` body.
///
/// `.await`s the answer instead of blocking on it. That is not a style
/// choice: command bodies run on tauri's shared multi-thread tokio runtime
/// (`respond_async_serialized` → `async_runtime::spawn`), whose worker count
/// is `available_parallelism()` — 12 on the development machine, i.e. FEWER
/// than `MAX_NATIVE_SIDECARS` (16) in a single window. A blocking wait here
/// occupied one shared worker for the whole query, so a dozen concurrent slow
/// queries froze every command in every window (open, save, close, both
/// exports) with nothing to time them out. Awaiting a oneshot parks no thread
/// at all.
///
/// Hang-freedom still comes primarily from `fail_all` — every sidecar death
/// resolves every pending request — with `RPC_TIMEOUT` as the shell's own
/// backstop for a sidecar that neither answers nor dies.
async fn rpc_awaited(
    manager: &NativeSidecar,
    db_id: &str,
    envelope: &str,
) -> Result<String, String> {
    let (core, key) = rpc_prepare(manager, db_id, envelope)?;
    let rx = core.submit_awaited(key.clone(), envelope)?;
    match tokio::time::timeout(RPC_TIMEOUT, rx).await {
        // Post-check: a replacement that landed DURING the statement makes the
        // refusal the actionable answer, whatever the sidecar said.
        Ok(Ok(outcome)) => {
            // The audit first: a sidecar holding another database's logs is killed
            // even when the identity check refuses too (the page closes a refused
            // database, and a clean close would checkpoint them).
            assert_holds_only_its_files(&core)?;
            assert_file_current(&core)?;
            outcome
        }
        // The responder was dropped without answering. Unreachable today —
        // every removal path responds before dropping — kept distinct so a
        // future removal-without-send surfaces as itself.
        Ok(Err(_)) => {
            Err("ERR_NATIVE_SIDECAR_EXITED: the sidecar closed before answering".into())
        }
        Err(_elapsed) => {
            core.cancel(&key);
            Err(format!(
                "ERR_NATIVE_RPC_TIMEOUT: the sidecar did not answer within {}s; the request was abandoned",
                RPC_TIMEOUT.as_secs()
            ))
        }
    }
}

/// The blocking sibling of `rpc_awaited`, kept for the suite: the tests drive
/// rpc synchronously (they answer from a plain thread standing in for the
/// sidecar), and both paths share `rpc_prepare` + `submit_with`, so the whole
/// authority — id routing, layer 3, the pending-map registration ordering — is
/// exactly the code production runs. Only the wait differs, and the wait has
/// its own tests.
#[cfg(test)]
pub(crate) fn rpc_inner(
    manager: &NativeSidecar,
    db_id: &str,
    envelope: &str,
) -> Result<String, String> {
    let (core, key) = rpc_prepare(manager, db_id, envelope)?;
    let rx = core.submit(key, envelope)?;
    match rx.recv() {
        Ok(outcome) => {
            // Same post-checks, in the same order, as the awaited path.
            assert_holds_only_its_files(&core)?;
            assert_file_current(&core)?;
            outcome
        }
        Err(_) => Err("ERR_NATIVE_SIDECAR_EXITED: the sidecar closed before answering".into()),
    }
}

/// Layer 3 for `native_read_page`: `gate_envelope` itself, and then only the
/// grid's page read. The answer is the one a packed page may stand in for;
/// every other method keeps `native_rpc`, the route its answer is JSON on.
fn gate_page_envelope(envelope_json: &str, bound_path: &str) -> Result<MessageKey, String> {
    let key = gate_envelope(envelope_json, bound_path)?;
    // The gate has parsed this text already and refused anything it could not
    // classify, so this second parse reads the same targetMethod it judged.
    let envelope: serde_json::Value = serde_json::from_str(envelope_json)
        .map_err(|e| format!("ERR_NATIVE_ENVELOPE_MALFORMED: envelope is not valid JSON: {e}"))?;
    let method = envelope.pointer("/content/targetMethod").and_then(|v| v.as_str());
    if method != Some(PAGE_METHOD) {
        return Err(format!(
            "ERR_NATIVE_METHOD_UNLISTED: native_read_page forwards {PAGE_METHOD:?} only, not {:?}",
            method.map(excerpt).unwrap_or("")
        ));
    }
    Ok(key)
}

/// The `native_read_page` body: `native_rpc`'s authority (the sidecar by DbId,
/// layer 3, the identity re-`stat` before and after, `RPC_TIMEOUT`) with
/// the gate narrowed to the page read and an answer handed back as bytes.
/// The gate and both `stat`s run on the blocking pool (`crate::blocking`):
/// a `stat` of a stalled volume must not hold one of tauri's shared runtime
/// workers. The wait for the answer is a query's, which the shell does not
/// bound short of `RPC_TIMEOUT`, so it is awaited and parks no thread at all.
async fn page_awaited(manager: &NativeSidecar, db_id: &str, envelope: String) -> Result<Vec<u8>, String> {
    let core = core_for(manager, db_id)?; // ROUTING (by id, never by content)
    let (core, key, envelope) = crate::blocking(move || {
        let key = gate_page_envelope(&envelope, &core.bound_path)?; // LAYER 3, per sidecar
        assert_file_current(&core)?; // the file is still the one this sidecar opened
        Ok((core, key, envelope))
    })
    .await?;
    let rx = core.submit_awaited_page(key.clone(), &envelope)?;
    let outcome = match tokio::time::timeout(RPC_TIMEOUT, rx).await {
        Ok(Ok(outcome)) => outcome,
        Ok(Err(_)) => {
            return Err("ERR_NATIVE_SIDECAR_EXITED: the sidecar closed before answering".into())
        }
        Err(_elapsed) => {
            core.cancel(&key);
            return Err(format!(
                "ERR_NATIVE_RPC_TIMEOUT: the sidecar did not answer within {}s; the request was abandoned",
                RPC_TIMEOUT.as_secs()
            ));
        }
    };
    // Post-check, as rpc_awaited's: a replacement that landed during the read
    // is the answer, whatever the sidecar said.
    let checked = Arc::clone(&core);
    crate::blocking(move || {
        assert_holds_only_its_files(&checked)?;
        assert_file_current(&checked)
    })
    .await?;
    let answer = outcome?;
    if answer.len() > MAX_PAGE_ANSWER_BYTES {
        return Err(format!(
            "ERR_NATIVE_FRAME_TOO_LARGE: the page answer is {} bytes; the cap is {MAX_PAGE_ANSWER_BYTES}",
            answer.len()
        ));
    }
    Ok(answer)
}

/// Closes exactly the named database. Unlike the old single-slot close this
/// is NOT a silent no-op when the id is unknown: with N sidecars, "close
/// whatever" is precisely the ambiguity the DbId exists to remove, and a
/// close that quietly did nothing would hide a host-side bug (or a
/// double-close racing a crash) instead of surfacing it.
pub(crate) fn close_inner(
    manager: &NativeSidecar,
    db_id: &str,
    reason: &str,
) -> Result<(), String> {
    // Take the handle OUT of the lock first: shutdown_handle waits out a
    // grace period and must never hold the registry against other commands.
    let handle = manager.registry.lock().unwrap().sidecars.remove(db_id);
    match handle {
        Some(handle) => {
            shutdown_handle(handle, reason);
            Ok(())
        }
        None => Err(unknown_db_error(db_id)),
    }
}

/// Empties the registry and hands back what was in it. `latch_shut` sets the
/// one-way shutdown flag in the SAME critical section, so no open can slip a
/// live child into the map behind a terminal drain.
fn drain_registry(manager: &NativeSidecar, latch_shut: bool) -> Vec<SidecarHandle> {
    let mut registry = manager.registry.lock().unwrap();
    if latch_shut {
        registry.shutting_down = true;
    }
    // The started sidecar goes with the window's databases (a page reload,
    // the window's end, the app's exit): it holds no database, so it is
    // killed at once.
    let spare = manager.spare.lock().unwrap().take();
    let handles = registry.sidecars.drain().map(|(_id, handle)| handle).collect();
    drop(registry);
    if let Some(child) = spare {
        kill_spare(child);
    }
    handles
}

/// Shuts a batch of handles down CONCURRENTLY — a thread each, then join.
/// Serially this is N grace periods: every `wait_or_kill` waits its own
/// `SHUTDOWN_WAIT` before the SIGKILL, so a quit with wedged children would
/// freeze for N × 2 s (half a minute at the cap). Fanned out, the aggregate
/// is ~one grace period at any N, and each sidecar keeps the identical
/// per-sidecar discipline (fanout first, bounded grace, force-kill, reap).
/// A panicking reaper is logged and never propagated: at exit, the remaining
/// joins matter more than the panic.
fn shutdown_all(handles: Vec<SidecarHandle>, reason: &str) {
    let reapers: Vec<_> = handles
        .into_iter()
        .map(|handle| {
            let reason = reason.to_string();
            std::thread::spawn(move || shutdown_handle(handle, &reason))
        })
        .collect();
    for reaper in reapers {
        if let Err(e) = reaper.join() {
            eprintln!("[native] a sidecar shutdown thread panicked: {e:?}");
        }
    }
}

/// TERMINAL close-all for ONE registry — the single-window shorthand for
/// `close_all_registries`, kept because most tests have exactly one. The latch
/// is one-way, so a manager that has been through here never accepts another
/// open. Test-only: the shell itself always closes every window's registry in
/// one batch, so this must not become a second production shutdown path.
#[cfg(test)]
pub(crate) fn close_all_inner(manager: &NativeSidecar, reason: &str) {
    close_all_registries(&[manager], reason);
}

/// The APP-EXIT path with multiple windows: drains and latches EVERY window's
/// registry, then reaps the whole lot in ONE parallel batch. Batching across
/// windows (rather than calling `close_all_inner` per window) is what keeps
/// the aggregate quit cost at ~one grace period no matter how many windows
/// are open — serialising per window would reintroduce, at window
/// granularity, exactly the N × SHUTDOWN_WAIT freeze that `shutdown_all`
/// exists to prevent within one.
pub(crate) fn close_all_registries(managers: &[&NativeSidecar], reason: &str) {
    let handles: Vec<SidecarHandle> = managers
        .iter()
        .flat_map(|manager| drain_registry(manager, true))
        .collect();
    shutdown_all(handles, reason);
}

/// Closes one WINDOW's databases, and only that window's: the window is gone
/// for good, so the registry is latched shut (unlike a page reload, which
/// leaves it usable for the next page). Same drain-synchronously /
/// reap-detached split as `reap_orphaned_sidecars` and for the same reason —
/// this runs on the main thread from the window-destroyed handler, where a
/// wedged child must not freeze the UI for a grace period. The returned
/// handle is tracked by the caller and joined at exit, so a quit immediately
/// after a window close still waits the reaps out.
pub(crate) fn close_window_registry(
    manager: &NativeSidecar,
    reason: &str,
) -> Option<std::thread::JoinHandle<()>> {
    // Latches even when the drain comes back empty: an open still inside its
    // ≤10 s handshake when the window went away must be refused, not inserted
    // into the registry of a window that no longer exists.
    let handles = drain_registry(manager, true);
    if handles.is_empty() {
        return None;
    }
    eprintln!(
        "[native] window closed with {} native database(s) still open; closing them",
        handles.len()
    );
    detach_shutdown(handles, reason)
}

/// Reaps a drained batch off the main thread. Callers own the handle.
fn detach_shutdown(
    handles: Vec<SidecarHandle>,
    reason: &str,
) -> Option<std::thread::JoinHandle<()>> {
    let reason = reason.to_string();
    Some(std::thread::spawn(move || shutdown_all(handles, &reason)))
}

/// Reaps sidecars ORPHANED by a page-generation change (reload, devtools
/// reload, a navigation, a webview content-process restart) IN ONE WINDOW.
/// The manager handed in is the reloading window's own registry and nothing
/// else: with a second window open, reaping app-wide here would kill the
/// other window's live databases underneath the user on its first page load.
/// Every DbId lives in the page's JS heap, so a new page cannot name — or
/// close — anything the old one opened, while each stranded sidecar stays a
/// live `tjs` process
/// holding an rw connection to the user's database for the rest of the app's
/// life, invisible to the UI and counting against the open cap. Before the
/// registry existed, `native_open`'s replace semantics reaped the orphan on
/// the next open; nothing else does now, so the shell reaps here, at the one
/// moment it knows the old page is gone.
///
/// The drain is SYNCHRONOUS (the registry is empty the instant the new page
/// starts, so nothing can address a stale sidecar) while the reaping runs on
/// a detached thread: this is called from the webview's page-load callback on
/// the main thread, and a wedged child must not stall a reload for a grace
/// period. The returned handle is for tests; the call site drops it
/// deliberately. If the process exits before a detached reaper finishes, the
/// children are covered by their own orphan paths (stdin EOF when the shell's
/// fds close, then the orphan watchdog; on Windows the job object ends them
/// with the process, see `SidecarJob`).
pub(crate) fn reap_orphaned_sidecars(
    manager: &NativeSidecar,
    reason: &str,
) -> Option<std::thread::JoinHandle<()>> {
    let handles = drain_registry(manager, false);
    if handles.is_empty() {
        return None; // The overwhelmingly common case: first load.
    }
    eprintln!(
        "[native] page reloaded with {} native database(s) still open; reaping the orphaned sidecar(s)",
        handles.len()
    );
    detach_shutdown(handles, reason)
}

// ---------------------------------------------------------------------------
// Shell-originated export route (out-of-band large exports)
// ---------------------------------------------------------------------------

/// The name of one export's staging folder; unique within the process, so two
/// exports never share one.
fn export_stage_name() -> std::ffi::OsString {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64)
        .unwrap_or(0);
    format!(
        ".sqlite-export-{}-{}-{}",
        std::process::id(),
        EXPORT_SEQ.fetch_add(1, Ordering::Relaxed),
        nanos
    )
    .into()
}

/// What the sidecar may leave in its staging folder, by name: the export, and any
/// journal SQLite keeps beside a database it writes.
#[cfg(not(unix))]
const EXPORT_STAGE_FILES: [&str; 4] = ["export", "export-journal", "export-wal", "export-shm"];

/// What an export the sidecar is running holds in its staging folder, by name, for the
/// audit (`SidecarCore::staged_files`): the file it writes, and the rollback journal
/// VACUUM INTO keeps for it (measured: a database export holds both, from a rollback and
/// from a WAL database alike; a table export holds `export` alone).
#[cfg(unix)]
const EXPORT_IN_FLIGHT_FILES: [&str; 2] = ["export", "export-journal"];

/// An export's staging folder as the audit looks into it (`SidecarCore::exporting`): the
/// folder's own descriptor, shared with its `ExportStage`. Nothing on Windows, where no
/// audit runs.
#[cfg(unix)]
pub(crate) type StagingFolder = Arc<crate::folder::Folder>;
#[cfg(not(unix))]
pub(crate) type StagingFolder = ();

/// Brief pause before the staging folder's single cleanup retry — long enough for an
/// in-flight sidecar write to land, short enough to stay imperceptible.
const TEMP_CLEANUP_RETRY_DELAY: Duration = Duration::from_millis(50);

/// How long a close waits for the exports it woke to let go of their staging folders
/// (`settle_exports`): each only needs its thread to run, so this bounds a stalled one.
const EXPORT_SETTLE_WAIT: Duration = Duration::from_millis(500);

/// How many staging folders a close must wait for (`SidecarCore::unsettled_exports`).
#[derive(Default)]
struct UnsettledExports {
    count: Mutex<usize>,
    settled: Condvar,
}

/// One staging folder counted in `UnsettledExports`, until it is parked or removed or its
/// export's answer taken. Owned, so the thread that removes a folder can hold it.
struct ExportUnsettled(Arc<UnsettledExports>);

impl Drop for ExportUnsettled {
    fn drop(&mut self) {
        *self.0.count.lock().unwrap() -= 1;
        self.0.settled.notify_all();
    }
}

/// One export's staging folder: a fresh 0700 folder inside dest's folder (so the final
/// rename stays on one filesystem and is atomic), where the sidecar writes `export`.
/// The folder, not any property of the file inside it, is the export route's
/// boundary: VACUUM INTO refuses only a NON-EMPTY existing target (a planted zero-byte
/// file would be written into and a symlink followed), so the target must live where
/// nothing can be planted.
///
/// On Unix dest's folder and the staging folder are held by descriptor from the
/// start (`folder.rs`): the staging folder is made, checked, published from, renamed
/// out of and emptied through them, so a folder swapped in along dest's path or at
/// the staging name is never read, published, given a mode or emptied. The sidecar is
/// told the path and the staging folder's identity (`facts`, the frame's `stage`): it
/// moves into the folder by that path, checks the folder it is then in against the
/// identity, and creates the file relative to it (native-host.js `inStagingFolder`),
/// so a folder or link put at the staging name is refused. A table export then
/// writes through that file; VACUUM INTO still has SQLite turn the name into a full
/// path and open it, a window inside SQLite that remains (see SECURITY.md, known
/// limitations).
///
/// Dropped on every exit from the export — success (the export was renamed out and
/// the folder is empty), failure, panic — except a timeout or a sidecar failure, where
/// it is parked on the sidecar until the sidecar answers or its process is reaped
/// (`SidecarCore::park`): until then the sidecar may still write to the path it was
/// given, and the name must stay this export's. Removal failure is logged, never
/// panicked, in a Drop.
#[cfg(unix)]
pub(crate) struct ExportStage {
    /// Dest's folder, opened once.
    folder: crate::folder::Folder,
    dest_name: std::ffi::OsString,
    /// The file the export replaces, as it was at the start (`folder::Prior`).
    prior: Option<crate::folder::Prior>,
    /// The staging folder's name in `folder`, the folder itself (shared with the audit
    /// while the sidecar writes in it: `staging`), and its identity.
    name: std::ffi::OsString,
    stage: StagingFolder,
    identity: crate::folder::Identity,
    /// The path the sidecar is told: `<dest's folder>/<name>/export`.
    target: PathBuf,
    /// Dest as the dialog gave it, for messages only.
    dest: PathBuf,
    /// The staging folder as its descriptor reports it, for the sidecar to check the
    /// folder it writes in against (`stage` in the export frame, native-host.js
    /// `inStagingFolder`).
    facts: serde_json::Value,
}

#[cfg(unix)]
impl ExportStage {
    pub(crate) fn create(dest: &Path) -> Result<ExportStage, String> {
        let (parent, dest_name) = export_dest_parts(dest)?;
        let name = export_stage_name();
        // Worded as the path-based mkdir failed for the same cause (a folder that is
        // gone or closed to this user).
        let folder = crate::folder::Folder::open(parent).map_err(|e| {
            format!(
                "ERR_NATIVE_EXPORT_FAILED: could not create the export temp directory {}: {e}",
                parent.join(&name).display()
            )
        })?;
        let prior = crate::folder::Prior::of(&folder, dest_name);
        let (stage, identity, facts) = make_export_stage(&folder, &name, parent)?;
        Ok(ExportStage {
            target: parent.join(&name).join("export"),
            dest: dest.to_path_buf(),
            facts,
            folder,
            dest_name: dest_name.to_os_string(),
            prior,
            name,
            stage: Arc::new(stage),
            identity,
        })
    }

    pub(crate) fn target(&self) -> &Path {
        &self.target
    }

    pub(crate) fn facts(&self) -> serde_json::Value {
        self.facts.clone()
    }

    /// The staging folder, for the audit to look into while the sidecar writes there.
    pub(crate) fn staging(&self) -> Option<StagingFolder> {
        Some(Arc::clone(&self.stage))
    }

    /// Cross-checks what landed in the staging folder against the sidecar's report and
    /// moves it into dest. The file must be in THIS staging folder (opened through its
    /// descriptor, never by a path someone could have swapped), a REGULAR file (a
    /// symlink here would mean the boundary failed; never follow it), and the reported
    /// size; and it must be the file the sidecar made (`made`), with no other name.
    /// It takes the mode of the file it replaces through its own descriptor, is
    /// synced, renamed into dest's folder relative to both descriptors (a link at
    /// dest's name is REPLACED, never followed), and the folder is synced after.
    pub(crate) fn publish(&mut self, bytes_written: u64, made: Option<ReportedFile>) -> Result<(), String> {
        // The shell named this staging folder in the frame, so the sidecar made the
        // file itself, and a success that does not say which file is malformed.
        let reported = made.ok_or(
            "ERR_NATIVE_EXPORT_FAILED: malformed export-result from the sidecar (success without the file it made)",
        )?;
        let export_name = std::ffi::OsStr::new("export");
        let export = self.stage.open_file(export_name, false).map_err(|e| {
            format!("ERR_NATIVE_EXPORT_FAILED: the sidecar reported success but no export file exists: {e}")
        })?;
        let meta = export
            .metadata()
            .map_err(|e| format!("ERR_NATIVE_EXPORT_FAILED: could not examine the export file: {e}"))?;
        if !meta.file_type().is_file() || meta.len() != bytes_written {
            return Err(format!(
                "ERR_NATIVE_EXPORT_FAILED: the export on disk does not match the sidecar's report \
                 (regular file: {}, {} bytes on disk vs {} reported)",
                meta.file_type().is_file(),
                meta.len(),
                bytes_written
            ));
        }
        let made = crate::folder::identity(&export)
            .map_err(|e| format!("ERR_NATIVE_EXPORT_FAILED: could not examine the export file: {e}"))?;
        // Only the file the sidecar made, and only while it has no other name. Whoever
        // can write in the staging folder (its access list put back, or kept by a volume
        // that refused the change: `make_export_stage`) could otherwise put another file
        // of this user's at the name, of the reported size, and have it take dest's old
        // mode below and dest's name; or keep a second name for the export, through
        // which it would stay reachable with that mode.
        if !reported.names(made) {
            return Err("ERR_NATIVE_EXPORT_FAILED: the export file is not the one the sidecar made".to_string());
        }
        {
            use std::os::unix::fs::MetadataExt;
            if meta.nlink() != 1 {
                return Err(format!(
                    "ERR_NATIVE_EXPORT_FAILED: the export file has {} names; it must have only its own",
                    meta.nlink()
                ));
            }
        }
        // Taken, and so let go, before the rename: on NFS a file held open while it is
        // renamed over stays behind as a `.nfs` file until it is closed.
        if let Some(prior) = self.prior.take() {
            prior.give_mode_to(&self.folder, &self.dest_name, &export);
        }
        // Flush the data before the rename: a crash right after it must not surface a
        // torn file at dest.
        // Messages as move_atomically words them.
        export
            .sync_all()
            .map_err(|e| format!("ERR_NATIVE_EXPORT_FAILED: could not sync {}: {e}", self.target.display()))?;
        self.stage.rename(export_name, made, &self.folder, &self.dest_name).map_err(|e| {
            format!("ERR_NATIVE_EXPORT_FAILED: could not move the file into {}: {e}", self.dest.display())
        })?;
        // Best effort, as for a save.
        let _ = self.folder.sync();
        Ok(())
    }
}

/// Makes the staging folder `name` in `folder` and closes it to everyone but this
/// user. mkdir(2) EEXISTs on ANY pre-existing entry — file, directory, or symlink,
/// dangling included — and the open after it never follows a link, so a planted
/// occupant fails closed the way the save's exclusive create does.
#[cfg(unix)]
fn make_export_stage(
    folder: &crate::folder::Folder,
    name: &std::ffi::OsStr,
    parent: &Path,
) -> Result<(crate::folder::Folder, crate::folder::Identity, serde_json::Value), String> {
    let shown = || parent.join(name).display().to_string();
    // Refuses, and leaves as it is, a folder someone else put at the name before it
    // could be opened (`create_folder`): only an empty one this user owns is taken.
    let stage = folder.create_folder(name).map_err(|e| {
        match e.get_ref().and_then(|inner| inner.downcast_ref::<crate::folder::ModeRefused>()) {
            // Worded as the path-based code's chmod failure.
            Some(refused) => format!("ERR_NATIVE_EXPORT_FAILED: could not restrict the export temp directory: {}", refused.0),
            None => format!("ERR_NATIVE_EXPORT_FAILED: could not create the export temp directory {}: {e}", shown()),
        }
    })?;
    let identity = stage.identity().map_err(|e| {
        format!("ERR_NATIVE_EXPORT_FAILED: could not examine the export temp directory {}: {e}", shown())
    })?;
    // From here a failure removes the folder this export made, and only it.
    let fail = |why: String| {
        let _ = folder.remove_folder_if(name, identity);
        why
    };
    // mkdir's mode is masked by the umask; pin 0700 exactly, through the folder's own
    // descriptor.
    stage
        .set_mode(0o700)
        .map_err(|e| fail(format!("ERR_NATIVE_EXPORT_FAILED: could not restrict the export temp directory: {e}")))?;
    // macOS keeps access-list entries a folder inherits whatever its mode, so an entry
    // dest's folder hands its subfolders would let whoever it names add or remove
    // files here. Each is marked to apply only to what is made inside, which the export
    // file then inherits exactly as before; anything put here before that is refused.
    #[cfg(target_os = "macos")]
    match stage.keep_inherited_entries_off_itself() {
        Ok(None) => {}
        Ok(Some(ours)) => {
            let entries = stage.entries().map_err(|e| {
                fail(format!("ERR_NATIVE_EXPORT_FAILED: could not examine the export temp directory: {e}"))
            })?;
            // Nothing but what that check made and could not remove, as it made it.
            let made_here = |name: &std::ffi::OsString| {
                ours.iter().any(|(ours, made)| {
                    ours == name
                        && stage.stat(name, false).is_ok_and(|st| crate::folder::identity_of(&st) == *made)
                })
            };
            if !entries.iter().all(|(name, _)| made_here(name)) {
                // Not removed: it holds what someone else put there, which is theirs.
                return Err(format!(
                    "ERR_NATIVE_EXPORT_FAILED: something was put in the export temp directory {} before it was closed to others",
                    shown()
                ));
            }
        }
        // A volume that will not take the change (a network share's server may refuse
        // it) leaves the folder as every export had it before. Refusing the export
        // there would fail ordinary exports to that volume, so it goes ahead.
        Err(e) => eprintln!(
            "[native] the export temp directory {} keeps the access entries it inherited: {e}",
            shown()
        ),
    }
    let status = stage.status().map_err(|e| {
        fail(format!("ERR_NATIVE_EXPORT_FAILED: could not examine the export temp directory {}: {e}", shown()))
    })?;
    Ok((stage, identity, stage_facts(&status)))
}

/// A staging folder as the export frame describes it (`stage`): device and inode as
/// decimal strings (64-bit, past what a JSON number holds exactly). Nothing else: an
/// inode on its device already is the folder, and an owner or mode read through a
/// network volume's attribute cache could only refuse the shell's own folder.
#[cfg(unix)]
pub(crate) fn stage_facts(status: &libc::stat) -> serde_json::Value {
    serde_json::json!({
        "dev": status.st_dev.to_string(),
        "ino": status.st_ino.to_string(),
    })
}

#[cfg(unix)]
impl Drop for ExportStage {
    /// Removes what the sidecar left inside THIS staging folder, through its own
    /// descriptor, then the folder itself, only while its name still names it: a
    /// folder renamed to the staging name is never emptied, and a subfolder inside is
    /// never descended into.
    fn drop(&mut self) {
        let shown = self.target.parent().unwrap_or(&self.target).display().to_string();
        for retry in [false, true] {
            if retry {
                // The sidecar can drop a fresh file (a VACUUM journal) in between the
                // listing and the rmdir; one brief pause lets it settle.
                std::thread::sleep(TEMP_CLEANUP_RETRY_DELAY);
            }
            match self.stage.entries() {
                Ok(entries) => {
                    for (entry, is_folder) in entries {
                        if is_folder {
                            eprintln!("[native] leaving a folder {} found inside the export temp dir {shown}", entry.to_string_lossy());
                        } else if let Err(e) = self.stage.remove_file(&entry) {
                            eprintln!("[native] could not remove {} from the export temp dir {shown}: {e}", entry.to_string_lossy());
                        }
                    }
                }
                Err(e) => eprintln!("[native] could not list the export temp dir {shown}: {e}"),
            }
            match self.folder.remove_folder_if(&self.name, self.identity) {
                Ok(()) => return,
                Err(e) if e.kind() == io::ErrorKind::DirectoryNotEmpty && !retry => continue,
                Err(e) => {
                    eprintln!("[native] could not remove the export temp dir {shown}: {e}");
                    return;
                }
            }
        }
    }
}

/// The non-Unix staging folder: made and published by path, as before; emptied only
/// of what the sidecar writes there, and only while its name still names the folder
/// this export made.
#[cfg(not(unix))]
pub(crate) struct ExportStage {
    dir: PathBuf,
    dest: PathBuf,
    identity: Option<(u64, u128)>,
    target: PathBuf,
}

#[cfg(not(unix))]
impl ExportStage {
    pub(crate) fn create(dest: &Path) -> Result<ExportStage, String> {
        let (parent, _) = export_dest_parts(dest)?;
        let dir = parent.join(export_stage_name());
        fs::DirBuilder::new().create(&dir).map_err(|e| {
            format!("ERR_NATIVE_EXPORT_FAILED: could not create the export temp directory {}: {e}", dir.display())
        })?;
        let identity = stage_identity(&dir);
        Ok(ExportStage { target: dir.join("export"), dir, dest: dest.to_path_buf(), identity })
    }

    pub(crate) fn target(&self) -> &Path {
        &self.target
    }

    /// Nothing: the sidecar writes by path here, as before.
    pub(crate) fn facts(&self) -> serde_json::Value {
        serde_json::Value::Null
    }

    /// Nothing: no audit runs here.
    pub(crate) fn staging(&self) -> Option<StagingFolder> {
        None
    }

    /// Cross-checks the reply against what landed inside the staging folder before
    /// publishing anything to dest: the file must exist, be a REGULAR file
    /// (symlink_metadata — never follow a link here), and match the reported size.
    /// The sidecar writes by path here (`stage: null`) and names no file.
    pub(crate) fn publish(&mut self, bytes_written: u64, _made: Option<ReportedFile>) -> Result<(), String> {
        let meta = fs::symlink_metadata(&self.target).map_err(|e| {
            format!("ERR_NATIVE_EXPORT_FAILED: the sidecar reported success but no export file exists: {e}")
        })?;
        if !meta.file_type().is_file() || meta.len() != bytes_written {
            return Err(format!(
                "ERR_NATIVE_EXPORT_FAILED: the export on disk does not match the sidecar's report \
                 (regular file: {}, {} bytes on disk vs {} reported)",
                meta.file_type().is_file(),
                meta.len(),
                bytes_written
            ));
        }
        crate::move_atomically(&self.target, &self.dest).map_err(|e| format!("ERR_NATIVE_EXPORT_FAILED: {e}"))
    }
}

/// The staging folder's identity, from a handle on the folder itself (a link or a
/// junction at the name is opened, not followed).
#[cfg(windows)]
fn stage_identity(dir: &Path) -> Option<(u64, u128)> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT};
    let handle = fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(dir)
        .ok()?;
    crate::windows_file_info::identity(&handle).ok()
}

#[cfg(not(any(unix, windows)))]
fn stage_identity(_dir: &Path) -> Option<(u64, u128)> {
    None
}

#[cfg(not(unix))]
impl Drop for ExportStage {
    fn drop(&mut self) {
        match (self.identity, stage_identity(&self.dir)) {
            // A folder renamed to the staging name is not this export's: leave it whole.
            (Some(made), Some(now)) if made != now => {
                eprintln!(
                    "[native] the export temp dir {} is not the folder this export made; leaving it",
                    self.dir.display()
                );
                return;
            }
            (Some(_), Some(_)) => {}
            // Identified when made, not now: gone, or something this export cannot open
            // is at the name, which is not removed by name.
            (Some(_), None) => {
                if fs::symlink_metadata(&self.dir).is_ok() {
                    eprintln!(
                        "[native] the export temp dir {} can no longer be identified; leaving it",
                        self.dir.display()
                    );
                }
                return;
            }
            // Never identified (the volume would not say): emptied of the files an export
            // leaves, by name, and removed only if that leaves it empty, as below. Never
            // recursively: whatever is at the name could not be opened to say it is the
            // folder this export made.
            (None, _) => {}
        }
        for retry in [false, true] {
            if retry {
                std::thread::sleep(TEMP_CLEANUP_RETRY_DELAY);
            }
            for name in EXPORT_STAGE_FILES {
                match fs::remove_file(self.dir.join(name)) {
                    Ok(()) => {}
                    Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                    Err(e) => eprintln!("[native] could not remove {name} from the export temp dir {}: {e}", self.dir.display()),
                }
            }
            match fs::remove_dir(&self.dir) {
                Ok(()) => return,
                Err(e) if e.kind() == io::ErrorKind::DirectoryNotEmpty && !retry => continue,
                Err(e) => {
                    eprintln!("[native] could not remove the export temp dir {}: {e}", self.dir.display());
                    return;
                }
            }
        }
    }
}

/// Dest's folder and file name, refusing a dest with neither.
fn export_dest_parts(dest: &Path) -> Result<(&Path, &std::ffi::OsStr), String> {
    let parent = dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or("ERR_NATIVE_EXPORT_FAILED: the destination has no parent directory")?;
    let name = dest
        .file_name()
        .ok_or("ERR_NATIVE_EXPORT_FAILED: the destination has no file name")?;
    Ok((parent, name))
}

/// Frames one shell-originated export request through the existing writer +
/// pending map and awaits the sidecar's `export-result` with a bounded
/// timeout. Trust model: the envelope is SHELL-CONSTRUCTED (args is parsed
/// JSON embedded as a value — nothing is string-spliced), so it does not pass
/// `gate_envelope`; the reply routes back through `route_payload` by the
/// echoed messageId exactly like every webview response. Returns the
/// sidecar's reported bytesWritten and the file it made, with `keep` (the export's
/// staging folder) handed back. `staging`, the folder the sidecar writes in, is the
/// audit's to admit until the sidecar answers (`SidecarCore::exporting`). On a timeout or a fanout `keep` is parked on `core` instead of dropped: the
/// sidecar is not stopped on a timeout (its session holds the user's unsaved edits),
/// and a shutdown fans out before it reaps the process, so it may still write to
/// `temp_path`, and what `keep` guards must stay in place until it answers or its
/// process is reaped.
#[allow(clippy::too_many_arguments)]
fn export_via_sidecar<K: Send + 'static>(
    core: &SidecarCore,
    method: &str,
    temp_path: &str,
    stage: serde_json::Value,
    staging: Option<StagingFolder>,
    args: Option<serde_json::Value>,
    timeout: Duration,
    keep: K,
) -> Result<(u64, Option<ReportedFile>, K), String> {
    let message_id = format!(
        "{SHELL_MESSAGE_ID_PREFIX}_export_{}",
        EXPORT_SEQ.fetch_add(1, Ordering::Relaxed)
    );
    let mut content = serde_json::json!({
        "kind": "export",
        "messageId": message_id,
        "method": method,
        "tempPath": temp_path,
        "stage": stage,
    });
    if let Some(args) = args {
        content["args"] = args;
    }
    let envelope = serde_json::json!({ "channel": "shell", "content": content }).to_string();
    // The cap check the webview path gets from gate_envelope, which this
    // shell-trusted path bypasses: an over-cap frame reaching write_frame
    // would kill the writer thread and fan out the WHOLE session, so hostile
    // or huge export args must be refused here instead.
    if envelope.len() as u64 > MAX_FRAME_BYTES as u64 {
        return Err(format!(
            "ERR_NATIVE_FRAME_TOO_LARGE: export request envelope is {} bytes; the frame cap is {} bytes (inclusive)",
            envelope.len(),
            MAX_FRAME_BYTES
        ));
    }
    let key = MessageKey::Str(message_id.clone());
    // Before the frame goes: the answer the sidecar gives just before it starts this
    // export may be audited while the export runs.
    if let Some(staging) = staging {
        core.export_started(key.clone(), staging);
    }
    // Before the frame goes, so a close that fans this export out waits for it. `keep` is
    // let go before the guard on every return: a parameter outlives the function's locals.
    let unsettled = core.export_unsettled();
    let rx = match core.submit(key.clone(), &envelope) {
        Ok(rx) => rx,
        Err(e) => {
            core.export_ended(&key);
            drop(keep);
            return Err(e);
        }
    };
    let text = match rx.recv_timeout(timeout) {
        // The sidecar closed the export's files before it answered.
        Ok(Ok(text)) => {
            core.export_ended(&key);
            text
        }
        // Crash fanout resolved the wait with the sidecar's failure reason. A shutdown
        // fans out before it waits for the process, which may still be writing for
        // this export: what `keep` guards stays until the process is reaped.
        Ok(Err(e)) => {
            core.park(key, Box::new(keep));
            return Err(e);
        }
        Err(mpsc::RecvTimeoutError::Timeout) => {
            // The drop-without-reply contract (unknown kind / stale bundle)
            // or a genuinely wedged export: unregister so the map cannot
            // leak; a late reply then releases what was parked here. Parked
            // BEFORE the pending entry goes, so a reply racing the timeout
            // finds one of the two; an answer that already arrived releases it
            // now (a fanout leaves it to `release_parked`).
            core.park(key.clone(), Box::new(keep));
            // Parked: settled, and the wait below may take TAKEN_ANSWER_WAIT.
            drop(unsettled);
            settle_timed_out_export(core, &key, &rx);
            return Err(format!(
                "ERR_NATIVE_EXPORT_TIMEOUT: the sidecar did not answer the {method} export within {}s",
                timeout.as_secs()
            ));
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            // Unreachable today: the sender lives only in the pending map and
            // every removal path (route_payload, fail_all) sends before it
            // drops, so a disconnect means the entry is already gone. Kept
            // distinct so a future removal-without-send surfaces as a channel
            // close instead of being misreported as a full-timeout wait.
            core.export_ended(&key);
            drop(keep);
            return Err(
                "ERR_NATIVE_SIDECAR_EXITED: the native sidecar channel closed before replying to the export".into(),
            );
        }
    };
    parse_export_result(&text).map(|(bytes, file)| (bytes, file, keep))
}

/// How long a timed-out export waits for an answer `route_payload` already took off
/// the pending map: it is being delivered, so this is a bound, not a wait.
const TAKEN_ANSWER_WAIT: Duration = Duration::from_secs(5);

/// After an export's timeout, with its staging folder parked under `key`: takes the
/// request off the pending map, so a later answer finds the folder parked and releases
/// it (`route_payload`). When an answer had already taken the request, it is waited
/// for here: that answer will not look for the parked folder, which would otherwise
/// stay until the process is reaped. An answer from the sidecar releases it now; a
/// fanout leaves it to `release_parked`.
fn settle_timed_out_export(core: &SidecarCore, key: &MessageKey, rx: &mpsc::Receiver<RpcOutcome>) {
    if core.cancel(key) {
        return;
    }
    if let Ok(Ok(_)) = rx.recv_timeout(TAKEN_ANSWER_WAIT) {
        // Counted until the folder is removed, as in `route_payload`.
        let _unsettled = core.export_unsettled();
        drop(core.unpark(key));
    }
}

/// The file the sidecar says it made for an export (`fileDev`, `fileIno`): device
/// and inode as its runtime reports them, a JS number from a signed 64-bit value,
/// sent as a decimal string. Exact below 2^53; above it both sides round alike
/// (`names`), as the sidecar does with the staging folder's identity.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct ReportedFile {
    dev: f64,
    ino: f64,
}

impl ReportedFile {
    #[cfg(unix)]
    fn names(&self, (dev, ino): crate::folder::Identity) -> bool {
        self.dev == dev as i64 as f64 && self.ino == ino as i64 as f64
    }
}

/// Structural validation of the sidecar's export-result reply. Fail closed on
/// every malformed shape — version skew must surface loudly, not as a
/// mysteriously empty dest file. A success names the file the sidecar made when it
/// was handed a staging folder (`ReportedFile`); whether it must is the caller's
/// (`ExportStage::publish`).
fn parse_export_result(text: &str) -> Result<(u64, Option<ReportedFile>), String> {
    let malformed = |what: &str| {
        format!("ERR_NATIVE_EXPORT_FAILED: malformed export-result from the sidecar ({what})")
    };
    let value: serde_json::Value =
        serde_json::from_str(text).map_err(|e| malformed(&format!("not JSON: {e}")))?;
    let content = value
        .get("content")
        .and_then(|v| v.as_object())
        .ok_or_else(|| malformed("no content object"))?;
    if content.get("kind").and_then(|v| v.as_str()) != Some("export-result") {
        return Err(malformed("kind is not export-result"));
    }
    match content.get("success").and_then(|v| v.as_bool()) {
        Some(true) => {
            let bytes = content
                .get("bytesWritten")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| malformed("success without a bytesWritten count"))?;
            let decimal = |text: &str| {
                let digits = text.strip_prefix('-').unwrap_or(text);
                (1..=20).contains(&digits.len()) && digits.bytes().all(|b| b.is_ascii_digit())
            };
            let number = |name: &str| match content.get(name) {
                None | Some(serde_json::Value::Null) => Ok(None),
                Some(serde_json::Value::String(text)) if decimal(text) => {
                    text.parse::<f64>().map(Some).map_err(|_| malformed(&format!("{name} is not a number")))
                }
                Some(_) => Err(malformed(&format!("{name} is not a decimal string"))),
            };
            let file = match (number("fileDev")?, number("fileIno")?) {
                (Some(dev), Some(ino)) => Some(ReportedFile { dev, ino }),
                (None, None) => None,
                _ => return Err(malformed("fileDev and fileIno must come together")),
            };
            Ok((bytes, file))
        }
        Some(false) => {
            let error = content.get("error");
            let field = |name: &str| {
                error
                    .and_then(|e| e.get(name))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
            };
            let code = field("code");
            let code_suffix = if code.is_empty() {
                String::new()
            } else {
                format!(" [{code}]")
            };
            Err(format!(
                "ERR_NATIVE_EXPORT_FAILED: the sidecar export failed{code_suffix}: {}: {}",
                field("name"),
                field("message")
            ))
        }
        None => Err(malformed("success is not a boolean")),
    }
}

/// Everything after the dialog: a staging folder next to dest (`ExportStage`), the
/// sidecar writes `<staging folder>/export`, the result is cross-checked and renamed
/// into dest, and the staging folder is removed on every path (kept past a timeout
/// until the sidecar answers). Returns dest's file name (savedAs).
pub(crate) fn export_to_dest(
    core: &SidecarCore,
    method: &str,
    args: Option<serde_json::Value>,
    dest: &Path,
    timeout: Duration,
) -> Result<String, String> {
    let stage = ExportStage::create(dest)?;
    let target_str = stage
        .target()
        .to_str()
        .ok_or("ERR_NATIVE_EXPORT_FAILED: the destination directory's path is not valid UTF-8, so it cannot cross the JSON transport")?
        .to_string();

    let facts = stage.facts();
    let staging = stage.staging();
    let (bytes_written, made, mut stage) = export_via_sidecar(core, method, &target_str, facts, staging, args, timeout, stage)?;
    // What the export read came from the database's own files only.
    assert_holds_only_its_files(core)?;
    stage.publish(bytes_written, made)?;
    Ok(dest
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "export".to_string()))
}

/// Dialog pre-fill for a table export, mirroring the worker's own export
/// naming (`${table}.${format}`, excel degrading to csv — worker.js
/// exportTable). `args` is webview input: the result is used strictly as a
/// FILE NAME (final component only), exactly like save_file_as treats its
/// x-default-name header — a table named "../../x" cannot steer the dialog.
fn export_table_default_name(args: &serde_json::Value) -> String {
    let table = args
        .pointer("/0/table")
        .and_then(|v| v.as_str())
        .filter(|t| !t.is_empty())
        .unwrap_or("export");
    let ext = match args.pointer("/4/format").and_then(|v| v.as_str()) {
        Some("json") => "json",
        Some("sql") => "sql",
        // csv, "excel" (the worker emits CSV content for it), unknown, absent.
        _ => "csv",
    };
    let name = format!("{table}.{ext}");
    Path::new(&name)
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::to_string)
        .unwrap_or_else(|| "export.csv".to_string())
}

/// Dialog + export + atomic move, shared by both export commands. Returns the
/// bridge contract's wire shape: `{success:false}` on dialog cancel,
/// `{success:true, savedAs}` on success; real failures are structured Errs.
fn export_command(
    app: &AppHandle,
    window: &tauri::Window,
    core: &SidecarCore,
    method: &str,
    args: Option<serde_json::Value>,
    default_name: &str,
) -> Result<serde_json::Value, String> {
    // No dialog for a database whose file was replaced underneath the sidecar:
    // the export would copy the orphaned inode. The page retires it on this.
    assert_file_current(core)?;
    let Some(dest) = crate::file_dialog(app, window).set_file_name(default_name).blocking_save_file()? else {
        return Ok(serde_json::json!({ "success": false }));
    };
    if let Some(refusal) = destination_refusal(&app.state::<OpenFiles>(), &dest) {
        return Err(refusal);
    }
    let saved_as = export_to_dest(core, method, args, &dest, EXPORT_TIMEOUT)?;
    Ok(serde_json::json!({ "success": true, "savedAs": saved_as }))
}

// ---------------------------------------------------------------------------
// Commands (the ONLY webview-reachable surface this module adds)
// ---------------------------------------------------------------------------

// WHERE THESE RUN. Two facts, and they point in opposite directions:
//   * A SYNC `#[tauri::command]` runs on the MAIN thread under tauri://.
//     Everything here blocks (spawn + 10 s handshake, the shutdown reap, a
//     dialog, a file write), so none of it may run there — that is the F8
//     deadlock.
//   * `#[tauri::command(async)]` on a sync body is NOT "off the main thread
//     and therefore fine": tauri compiles it to `async_runtime::spawn`, i.e.
//     a WORKER of the shared multi-thread tokio runtime, whose worker count
//     is `available_parallelism()`. Blocking one of those is blocking a
//     scarce shared resource — with 12 workers and 16 sidecars per window, a
//     page could park every worker and stop dispatch for every command in
//     every window.
// So each command below is an `async fn` that immediately hands its blocking
// body to `spawn_blocking` (tokio's dedicated blocking pool, which grows on
// demand and is what "a sync fn wrapped in an async command" actually wants).
// `native_rpc` is the exception and does something better: it awaits, because
// its wait is the unbounded one.
//
// WINDOW SCOPING. Every command below resolves its registry from `window`,
// which Tauri fills in from the webview that sent the message
// (`CommandArg for Window` → `command.message.webview().window()`) — it is
// NOT an argument the page supplies, so a page cannot name another window's
// registry. That is what makes the DbId authority hold ACROSS windows as
// well as within one: an id issued in window 1 is simply absent from window
// 2's map, so it collapses to the same ERR_NATIVE_UNKNOWN_DB refusal as any
// other unknown id, and can never be retargeted onto a live sidecar.

#[tauri::command]
pub(crate) async fn native_available(app: AppHandle) -> Result<bool, String> {
    crate::blocking(move || Ok(locate_native_dir(&native_dir_candidates(&app)).is_some())).await
}

/// Opens a NEW sidecar for an already-allowlisted path and returns the DbId
/// every later call must carry, plus the canonical bound path. The sidecar
/// belongs to the calling window's registry; the allowlist it is checked
/// against stays app-global (a path the user picked is picked, whichever
/// window they picked it from), as does the hold on the file itself
/// (`OpenFiles` — two windows must not edit one database).
///
/// `max_bytes` is the page's configured maxFileSize (0/absent = unlimited),
/// refused BEFORE the spawn with `ERR_FILE_TOO_LARGE` — the same bound
/// `read_database_bytes` applies, so the two engines agree on what opens.
#[tauri::command]
pub(crate) async fn native_open(
    app: AppHandle,
    window: tauri::Window,
    path: String,
    read_only: bool,
    max_bytes: Option<u64>,
) -> Result<OpenedDatabase, String> {
    let label = window.label().to_string();
    let state = crate::window_state(&app.state::<crate::Windows>(), &label);
    crate::blocking(move || {
        let opened = open_inner(
            &app,
            &app.state::<crate::SessionAllowlist>(),
            &app.state::<crate::OpenFiles>(),
            &state.sidecars,
            &label,
            &path,
            read_only,
            max_bytes,
        )?;
        // The next open's sidecar starts now, on its own thread, so this
        // open's answer does not wait for its spawn (replenish_spare).
        std::thread::spawn(move || replenish_spare(&app, &state.sidecars));
        Ok(opened)
    })
    .await
}

/// One of the two commands whose wait must NOT go to the blocking pool either
/// (`native_read_page` is the other): a query has no bound the shell controls,
/// so `rpc_awaited` awaits rather than occupying any thread — see its doc
/// comment and `RPC_TIMEOUT`.
///
/// The answer goes to the page as the sidecar's JSON text in UTF-8 bytes
/// (`tauri::ipc::Response`), which bridge.js decodes: a `String` result
/// crosses as a JSON string literal, every quote of the answer escaped here
/// and the literal parsed again by the page before the answer's own JSON.parse
/// (in the in-app bench a 1 MiB answer took 3 ms down that way and 0.5 ms as
/// bytes). The bytes are the same text, so nothing the page reads changes.
#[tauri::command]
pub(crate) async fn native_rpc(
    window: tauri::Window,
    db_id: String,
    envelope: String,
) -> Result<tauri::ipc::Response, String> {
    let state = crate::window_state(&window.state::<crate::Windows>(), window.label());
    rpc_awaited(&state.sidecars, &db_id, &envelope)
        .await
        .map(|answer| tauri::ipc::Response::new(answer.into_bytes()))
}

/// How long `native_stop_console` waits for the sidecar's answer. The sidecar
/// answers a stop as the frame arrives (native-host.js answerConsoleStop), out
/// of band, while the console's statement runs on the runtime's thread pool;
/// only JavaScript the sidecar is running at that moment (the worker between
/// two statements, a statement step that does not go to the pool) delays it.
/// Bounded so a page never waits on a stop longer than this, whatever the
/// sidecar does.
const STOP_TIMEOUT: Duration = Duration::from_secs(5);

/// Monotonic counter for the shell's stop messageIds (`__shell_stop_<n>`).
static STOP_SEQ: AtomicU64 = AtomicU64::new(0);

/// The page's name for the console run to stop: the messageId of its
/// `runConsole` envelope. Held to what the sidecar registers a run under
/// (native-host.js isWorkerMessageId: a string of 1 to 256 UTF-16 units) and,
/// like every webview messageId (`gate_envelope`), never in the shell's own
/// `__shell` namespace, so a stop can only ever name a page's request.
fn check_stop_run(run: &str) -> Result<MessageKey, String> {
    let units = run.encode_utf16().count();
    if units == 0 || units > 256 {
        return Err(format!(
            "ERR_NATIVE_STOP_MALFORMED: the run to stop must be a messageId of 1 to 256 characters; got {units}"
        ));
    }
    if run.starts_with(SHELL_MESSAGE_ID_PREFIX) {
        return Err(format!(
            "ERR_NATIVE_STOP_MALFORMED: messageId prefix {SHELL_MESSAGE_ID_PREFIX:?} is reserved for shell-originated requests"
        ));
    }
    Ok(MessageKey::Str(run.to_string()))
}

/// The sidecar's answer to a stop, held to its one shape (`stop-console-result`
/// with one of three outcomes). Fail closed: anything else is version skew.
fn parse_stop_result(text: &str) -> Result<String, String> {
    let malformed = |what: &str| format!("ERR_NATIVE_STOP_FAILED: malformed stop-console-result from the sidecar ({what})");
    let value: serde_json::Value = serde_json::from_str(text).map_err(|e| malformed(&format!("not JSON: {e}")))?;
    if value.get("channel").and_then(|v| v.as_str()) != Some("shell") {
        return Err(malformed("channel is not shell"));
    }
    let content = value
        .get("content")
        .and_then(|v| v.as_object())
        .ok_or_else(|| malformed("no content object"))?;
    if content.get("kind").and_then(|v| v.as_str()) != Some("stop-console-result") {
        return Err(malformed("kind is not stop-console-result"));
    }
    match content.get("outcome").and_then(|v| v.as_str()) {
        Some(outcome @ ("stopped" | "confirm" | "idle")) => Ok(outcome.to_string()),
        _ => Err(malformed("outcome is not stopped, confirm or idle")),
    }
}

/// `native_stop_console`'s body, with its bound a parameter for the tests.
///
/// AUTHORITY. The sidecar is resolved by DbId within the CALLING window's own
/// registry (`core_for` over that window's `sidecars`), exactly as
/// `native_rpc` resolves it, so a page can stop only its own window's
/// statements. The page supplies three values and the envelope is built here
/// from them, never spliced: the DbId (routing only), the run's messageId
/// (`check_stop_run`; compared by the sidecar with the console runs it holds,
/// never executed or opened) and `force`. No path, no SQL, no method name:
/// a stop can only interrupt a console statement the same page started, which
/// it could equally end by closing the database.
///
/// IDEMPOTENT AND LATE-SAFE. A run that has no request pending here has
/// ended (its answer was routed) or was never sent: nothing is sent and the
/// answer is `idle`. The sidecar applies the same rule to the ids it holds,
/// so a stop that crossed its run's answer finds nothing either: the next
/// run has its own messageId and cannot be the one stopped.
///
/// BOUNDED AND NON-BLOCKING. The enqueue is `submit_awaited`'s `try_send`
/// (a full queue is ERR_NATIVE_WRITE_BACKPRESSURE at once) and the answer is
/// awaited on a oneshot for at most `timeout`, parking no thread
/// (`crate::blocking`'s rule: nothing here blocks), after which the request is
/// unregistered and a late answer is logged by `route_payload`.
async fn stop_console_awaited(
    manager: &NativeSidecar,
    db_id: &str,
    run: &str,
    force: bool,
    timeout: Duration,
) -> Result<String, String> {
    let run_key = check_stop_run(run)?;
    let core = core_for(manager, db_id)?; // ROUTING (by id, never by content)
    if !core.pending.lock().unwrap().contains_key(&run_key) {
        return Ok("idle".into());
    }
    let message_id = format!(
        "{SHELL_MESSAGE_ID_PREFIX}_stop_{}",
        STOP_SEQ.fetch_add(1, Ordering::Relaxed)
    );
    let envelope = serde_json::json!({
        "channel": "shell",
        "content": { "kind": "stop-console", "messageId": message_id, "run": run, "force": force }
    })
    .to_string();
    let key = MessageKey::Str(message_id);
    let rx = core.submit_awaited(key.clone(), &envelope)?;
    match tokio::time::timeout(timeout, rx).await {
        Ok(Ok(outcome)) => parse_stop_result(&outcome?),
        Ok(Err(_)) => Err("ERR_NATIVE_SIDECAR_EXITED: the sidecar closed before answering the stop".into()),
        Err(_elapsed) => {
            core.cancel(&key);
            Err(format!(
                "ERR_NATIVE_STOP_TIMEOUT: the sidecar did not answer the stop within {}s",
                timeout.as_secs()
            ))
        }
    }
}

/// Stops the SQL console's run in flight on one database (bridge.js
/// `nativeStopConsole`; desktop-host.js stopConsoleRun), out of band: a
/// `native_rpc` would wait behind the very statement it is meant to stop, at
/// the page (one call per database in flight), and at the sidecar (one frame
/// at a time). `force` false stops unless the running statement is a write
/// that would discard unsaved work, which answers `confirm`; `force` true is
/// the user's confirmation. Answers `stopped`, `confirm` or `idle`. See
/// `stop_console_awaited` for the authority and the bounds.
#[tauri::command]
pub(crate) async fn native_stop_console(
    window: tauri::Window,
    db_id: String,
    run: String,
    force: bool,
) -> Result<String, String> {
    let state = crate::window_state(&window.state::<crate::Windows>(), window.label());
    stop_console_awaited(&state.sidecars, &db_id, &run, force, STOP_TIMEOUT).await
}

/// The grid's page read, answered as bytes: a packed page
/// (viewer/core/native/packed-page-frame.js), which only this route hands out,
/// or the sidecar's JSON answer as its UTF-8 bytes. `fetchTableData` only;
/// see `page_awaited` for the authority, the same as `native_rpc`'s.
#[tauri::command]
pub(crate) async fn native_read_page(
    window: tauri::Window,
    db_id: String,
    envelope: String,
) -> Result<tauri::ipc::Response, String> {
    let state = crate::window_state(&window.state::<crate::Windows>(), window.label());
    page_awaited(&state.sidecars, &db_id, envelope).await.map(tauri::ipc::Response::new)
}

/// Closes one database by id. Not idempotent by design — see `close_inner`.
#[tauri::command]
pub(crate) async fn native_close(window: tauri::Window, db_id: String) -> Result<(), String> {
    let state = crate::window_state(&window.state::<crate::Windows>(), window.label());
    crate::blocking(move || {
        close_inner(
            &state.sidecars,
            &db_id,
            "ERR_NATIVE_SIDECAR_EXITED: closed by native_close",
        )
    })
    .await
}

/// Whole-database export (VACUUM INTO) to a dialog-picked destination. The
/// webview triggers this but names NOTHING: dest is the user's pick, the temp
/// is the shell's own, and the shell-export envelope is built right here.
/// Blocking dialog + bounded sidecar wait, so the body goes to the blocking
/// pool — see `crate::blocking`.
#[tauri::command]
pub(crate) async fn native_export_database(
    app: AppHandle,
    window: tauri::Window,
    db_id: String,
) -> Result<serde_json::Value, String> {
    let state = crate::window_state(&window.state::<crate::Windows>(), window.label());
    let core = core_for(&state.sidecars, &db_id)?;
    // Pre-fill the dialog with the bound DB's own file name — shell state,
    // never webview input (matches the WASM route's `currentName` default).
    let default_name = Path::new(&core.bound_path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("export")
        .to_string();
    crate::blocking(move || export_command(&app, &window, &core, "exportDatabase", None, &default_name)).await
}

/// Table export to a dialog-picked destination. `args_json` is the worker's
/// positional exportTable argument array, forwarded to the sidecar VERBATIM
/// (parsed, then embedded as JSON — never spliced into the envelope text). It
/// is webview-authored and carries the same authority as the rpc-route
/// exportTable args it replaces: table names, formats, options — no paths.
#[tauri::command]
pub(crate) async fn native_export_table(
    app: AppHandle,
    window: tauri::Window,
    db_id: String,
    args_json: String,
) -> Result<serde_json::Value, String> {
    let state = crate::window_state(&window.state::<crate::Windows>(), window.label());
    let core = core_for(&state.sidecars, &db_id)?;
    let args: serde_json::Value = serde_json::from_str(&args_json)
        .map_err(|e| format!("ERR_NATIVE_EXPORT_FAILED: export args are not valid JSON: {e}"))?;
    if !args.is_array() {
        // The sidecar would refuse this too; refusing here costs the user no
        // dialog and no temp dir.
        return Err(
            "ERR_NATIVE_EXPORT_FAILED: export args must be a JSON array (the worker's positional exportTable arguments)"
                .to_string(),
        );
    }
    let default_name = export_table_default_name(&args);
    crate::blocking(move || {
        export_command(&app, &window, &core, "exportTable", Some(args), &default_name)
    })
    .await
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[cfg(unix)]
    #[test]
    fn a_destination_symlink_is_judged_by_its_own_name() {
        // The write replaces the link itself, so the new file's logs are the
        // ones beside the link's name, not beside its target's.
        let dir = std::env::temp_dir().join(format!("sqx-dest-link-{}-{}", std::process::id(), line!()));
        fs::create_dir_all(&dir).unwrap();
        let files = OpenFiles::default();
        fs::write(dir.join("target.sqlite"), b"SQLite format 3\0").unwrap();
        fs::write(dir.join("target.sqlite-wal"), [0u8; 4096]).unwrap();
        std::os::unix::fs::symlink(dir.join("target.sqlite"), dir.join("link.sqlite")).unwrap();
        assert_eq!(destination_refusal(&files, &dir.join("link.sqlite")), None, "the target's log is not the new file's");
        fs::write(dir.join("link.sqlite-wal"), [0u8; 4096]).unwrap();
        assert!(destination_refusal(&files, &dir.join("link.sqlite")).is_some_and(|r| r.starts_with("ERR_DESTINATION_HAS_LOG")));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_destination_check_stats_no_folder_under_the_registry_lock() {
        // set_unsaved_state takes the same lock on the main thread: a folder on
        // a volume that stops answering must not freeze every window.
        let source = include_str!("native.rs");
        let body = source.split("pub(crate) fn destination_refusal").nth(1).expect("destination_refusal");
        let body = &body[..body.find("\n}\n").expect("end")];
        let released = body.find("holders.keys().cloned().collect()").expect("the held paths are copied out under the lock");
        let stat = body.find("named_destination_refusal(").expect("the open databases are compared");
        let long = body.find("long_name(").expect("the long name is read");
        assert!(released < stat && released < long, "nothing is stat-ed until the lock is released");
        assert!(!body[..released].contains("identity("), "nothing is stat-ed under the lock");
    }

    #[test]
    fn an_export_never_writes_beside_a_log_sqlite_would_apply_to_it() {
        // Not open here, but a -wal holding frames or a live journal sits
        // beside the destination: SQLite's next open would apply it to the new
        // file, whether a program still has it open or it is a crash leftover.
        let dir = std::env::temp_dir().join(format!("sqx-dest-log-{}-{}", std::process::id(), line!()));
        fs::create_dir_all(&dir).unwrap();
        let files = OpenFiles::default();
        let dest = dir.join("other.sqlite");
        fs::write(&dest, b"SQLite format 3\0").unwrap();
        assert_eq!(destination_refusal(&files, &dest), None, "no log");
        fs::write(dir.join("other.sqlite-wal"), [0u8; 32]).unwrap();
        assert_eq!(destination_refusal(&files, &dest), None, "a WAL header alone");
        fs::write(dir.join("other.sqlite-wal"), [0u8; 4096]).unwrap();
        assert!(destination_refusal(&files, &dest).is_some_and(|r| r.starts_with("ERR_DESTINATION_HAS_LOG")));
        fs::remove_file(dir.join("other.sqlite-wal")).unwrap();
        let mut hot = vec![0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7];
        hot.resize(512, 0);
        // A destination that does not exist yet, with a journal left beside its name.
        fs::write(dir.join("fresh.sqlite-journal"), &hot).unwrap();
        assert!(destination_refusal(&files, &dir.join("fresh.sqlite")).is_some_and(|r| r.starts_with("ERR_DESTINATION_HAS_LOG")));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn an_export_never_writes_over_an_open_database_or_its_journals() {
        let dir = std::env::temp_dir().join(format!("sqx-dest-{}-{}", std::process::id(), line!()));
        fs::create_dir_all(&dir).unwrap();
        let db = dir.join("db.sqlite");
        fs::write(&db, b"SQLite format 3\0").unwrap();
        let canonical = fs::canonicalize(&db).unwrap();
        let files = OpenFiles::default();
        let hold = claim_native(&files, &canonical, "main").unwrap();

        for name in ["db.sqlite", "db.sqlite-wal", "db.sqlite-shm", "db.sqlite-journal"] {
            let refusal = destination_refusal(&files, &dir.join(name));
            assert!(refusal.as_deref().is_some_and(|r| r.contains("open in SQLite Explorer")), "{name}: {refusal:?}");
        }
        // Another case is the same file only where the volume folds case.
        let folds = fs::symlink_metadata(dir.join("DB.SQLITE")).is_ok();
        let refusal = destination_refusal(&files, &dir.join("DB.SQLITE-Journal"));
        assert_eq!(refusal.as_deref().is_some_and(|r| r.contains("open in SQLite Explorer")), folds, "{refusal:?}");
        for name in ["db.sqlite.csv", "other.sqlite", "db.sqlite-wal.bak"] {
            assert_eq!(destination_refusal(&files, &dir.join(name)), None, "{name}");
        }
        // An open database with a live WAL is still named as the open one,
        // not as a file some other program holds.
        fs::write(dir.join("db.sqlite-wal"), [0u8; 4096]).unwrap();
        assert!(destination_refusal(&files, &db).is_some_and(|r| r.starts_with("ERR_DESTINATION_OPEN")));
        fs::remove_file(dir.join("db.sqlite-wal")).unwrap();
        // The same name in another folder is another file.
        let elsewhere = dir.join("sub");
        fs::create_dir_all(&elsewhere).unwrap();
        assert_eq!(destination_refusal(&files, &elsewhere.join("db.sqlite")), None);
        // …and a log beside it is still found while a database is open.
        fs::write(elsewhere.join("db.sqlite-wal"), [0u8; 4096]).unwrap();
        assert!(destination_refusal(&files, &elsewhere.join("db.sqlite")).is_some_and(|r| r.starts_with("ERR_DESTINATION_HAS_LOG")));
        fs::remove_file(elsewhere.join("db.sqlite-wal")).unwrap();

        drop(hold);
        assert_eq!(destination_refusal(&files, &db), None, "a closed database is not refused");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// The volume decides which spellings name one file: on a case-insensitive
    /// volume (APFS's default, NTFS) "É.db" and "é.db" are one file, and
    /// APFS treats a name's NFC and NFD spellings as one as well. The
    /// expectation is read from the volume itself, so the test holds on a
    /// volume that folds neither.
    #[test]
    fn an_open_database_is_refused_under_every_spelling_its_volume_resolves_to_it() {
        let root = std::env::temp_dir().join(format!("sqx-dest-fold-{}-{}", std::process::id(), line!()));
        let files = OpenFiles::default();
        // (the open database, then destinations and the database name each one's
        // journal suffix leaves)
        let cases: [(&str, &[(&str, &str)]); 2] = [
            ("\u{c9}.db", &[("\u{e9}.db", "\u{e9}.db"), ("\u{e9}.db-wal", "\u{e9}.db"), ("\u{e9}.DB-Journal", "\u{e9}.DB")]),
            ("\u{e9}.db", &[("e\u{301}.db", "e\u{301}.db"), ("e\u{301}.db-shm", "e\u{301}.db")]),
        ];
        let mut wrong = Vec::new();
        for (i, (open, destinations)) in cases.iter().enumerate() {
            let dir = root.join(i.to_string());
            fs::create_dir_all(&dir).unwrap();
            let db = dir.join(open);
            fs::write(&db, b"SQLite format 3\0").unwrap();
            let hold = claim_native(&files, &fs::canonicalize(&db).unwrap(), "main").unwrap();
            for (name, base) in destinations.iter() {
                let same_file = fs::symlink_metadata(dir.join(base)).is_ok();
                let refusal = destination_refusal(&files, &dir.join(name));
                // Not refused means no refusal at all, not merely not this one: where the
                // volume does not make the name the open database's, nothing of the name
                // a journal suffix leaves is there either.
                let right = if same_file {
                    refusal.as_deref().is_some_and(|r| r.starts_with("ERR_DESTINATION_OPEN"))
                } else {
                    refusal.is_none()
                };
                if !right {
                    wrong.push(format!("{open:?} open, {name:?} picked (same file: {same_file}): {refusal:?}"));
                }
            }
            drop(hold);
        }
        fs::remove_dir_all(&root).unwrap();
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// A journal file that exists is matched by identity under every spelling the
    /// volume resolves to it: APFS folds U+017F (long s) onto s, so "x.db-ſhm"
    /// names the live "x.db-shm", and a Save As there would replace the wal-index
    /// another connection is using. A journal name that does not exist yet is
    /// matched by spelling: any ASCII case, and U+017F for an s.
    #[test]
    fn a_destination_resolving_to_an_open_databases_journal_is_refused_in_any_spelling() {
        let dir = std::env::temp_dir().join(format!("sqx-dest-journal-{}-{}", std::process::id(), line!()));
        fs::create_dir_all(&dir).unwrap();
        let db = dir.join("x.db");
        fs::write(&db, b"SQLite format 3\0").unwrap();
        let files = OpenFiles::default();
        let _hold = claim_native(&files, &fs::canonicalize(&db).unwrap(), "main").unwrap();
        let open = |name: &str| {
            destination_refusal(&files, &dir.join(name)).is_some_and(|r| r.starts_with("ERR_DESTINATION_OPEN"))
        };
        let long_s = "x.db-\u{17f}hm";

        // No -shm yet: still refused, under the long-s spelling too, so that a
        // connection opening the database in WAL mode while the write is under
        // way cannot have its new -shm replaced through that spelling.
        assert!(open(long_s), "the long-s spelling of -shm before a -shm exists");
        assert!(open("x.db-SHM") && open("x.db-shm"), "an ASCII spelling of the suffix");
        assert!(open("x.db-\u{17f}HM"), "long s with the rest of the suffix in another case");
        assert_eq!(destination_refusal(&files, &dir.join("x.db-\u{17f}")), None, "not a journal suffix");

        fs::write(dir.join("x.db-shm"), [0u8; 32768]).unwrap();
        // Refused on every volume: where the volume folds it (APFS) it is the
        // live -shm, matched by identity; where it does not (ext4), it is
        // refused by spelling, the safe way to be wrong, as x.db-WAL is.
        assert!(open(long_s), "the long-s spelling of a live -shm");
        assert!(open("x.db-SHM") && open("x.db-shm"));
        fs::remove_dir_all(&dir).unwrap();
    }

    /// Only "no such file" says a destination is not an open database. Any
    /// other answer, here a folder this user cannot search, refuses rather
    /// than writes unchecked.
    #[cfg(unix)]
    #[test]
    fn a_destination_that_cannot_be_checked_is_refused() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("sqx-dest-unchecked-{}-{}", std::process::id(), line!()));
        let locked = dir.join("locked");
        fs::create_dir_all(locked.join("sub")).unwrap();
        let db = dir.join("open.db");
        fs::write(&db, b"SQLite format 3\0").unwrap();
        let files = OpenFiles::default();
        let _hold = claim_native(&files, &fs::canonicalize(&db).unwrap(), "main").unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        let denied = fs::symlink_metadata(locked.join("sub").join("open.db")).is_err_and(|e| e.kind() == io::ErrorKind::PermissionDenied);
        let refusal = destination_refusal(&files, &locked.join("sub").join("open.db"));
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        if !denied {
            eprintln!("a mode-000 folder is searchable here (root?); unchecked-destination test skipped");
            return;
        }
        assert!(refusal.as_deref().is_some_and(|r| r.starts_with("ERR_DESTINATION_UNCHECKED")), "{refusal:?}");
    }

    /// Only "no such file" says there is no log beside a destination. A log there that
    /// cannot be opened, or a folder that cannot be resolved, refuses the write as
    /// unchecked.
    #[cfg(unix)]
    #[test]
    fn a_destination_whose_logs_cannot_be_looked_at_is_refused() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("sqx-dest-log-unchecked-{}-{}", std::process::id(), line!()));
        let locked = dir.join("locked");
        fs::create_dir_all(locked.join("sub")).unwrap();
        let files = OpenFiles::default();
        let dest = dir.join("other.sqlite");
        let mut header = b"SQLite format 3\0".to_vec();
        header.resize(100, 0);
        header[18] = 1;
        header[19] = 1;
        fs::write(&dest, &header).unwrap();
        let wal = dir.join("other.sqlite-wal");
        fs::write(&wal, [0u8; 4152]).unwrap();
        fs::set_permissions(&wal, fs::Permissions::from_mode(0o000)).unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        let denied = fs::File::open(&wal).is_err_and(|e| e.kind() == io::ErrorKind::PermissionDenied)
            && fs::canonicalize(locked.join("sub")).is_err_and(|e| e.kind() == io::ErrorKind::PermissionDenied);
        let beside_log = destination_refusal(&files, &dest);
        let in_locked = destination_refusal(&files, &locked.join("sub").join("new.sqlite"));
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(&wal, fs::Permissions::from_mode(0o644)).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        // Not enforced for root: the cases would prove nothing.
        assert!(denied, "mode 000 is not enforced here");
        assert!(
            beside_log.as_deref().is_some_and(|r| r.starts_with("ERR_DESTINATION_UNCHECKED") && r.contains("other.sqlite-wal")),
            "{beside_log:?}"
        );
        assert!(in_locked.as_deref().is_some_and(|r| r.starts_with("ERR_DESTINATION_UNCHECKED")), "{in_locked:?}");
    }

    /// An open database whose own entry cannot be looked at (its share went
    /// away, or it lost search permission) still fails closed, but the refusal
    /// names WHICH database, by file name only, and what to do.
    #[cfg(unix)]
    #[test]
    fn an_unreachable_open_database_is_named_in_the_refusal() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("sqx-dest-held-unreachable-{}-{}", std::process::id(), line!()));
        let locked = dir.join("locked");
        fs::create_dir_all(&locked).unwrap();
        let far = locked.join("far.db");
        fs::write(&far, b"SQLite format 3\0").unwrap();
        let existing = dir.join("existing.db");
        fs::write(&existing, b"SQLite format 3\0").unwrap();
        let files = OpenFiles::default();
        let _hold = claim_native(&files, &fs::canonicalize(&far).unwrap(), "main").unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        let denied = fs::symlink_metadata(&far).is_err_and(|e| e.kind() == io::ErrorKind::PermissionDenied);
        let refusal = destination_refusal(&files, &existing);
        let fresh = destination_refusal(&files, &dir.join("new.db"));
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        if !denied {
            eprintln!("a mode-000 folder is searchable here (root?); unreachable-database test skipped");
            return;
        }
        let refusal = refusal.expect("fails closed");
        assert!(refusal.starts_with("ERR_DESTINATION_UNCHECKED"), "{refusal}");
        assert!(refusal.contains("\"far.db\"") && refusal.contains("\"existing.db\""), "{refusal}");
        assert!(!refusal.contains(&*locked.to_string_lossy()), "names the file, never its path: {refusal}");
        // A name that does not exist yet needs no look at the open databases.
        assert_eq!(fresh, None);
    }

    /// A name ending in a journal suffix is refused, whatever is open, when the name it
    /// starts with is a regular file, or a link to one: SQLite reads such a file as that
    /// database's journal. With nothing of that name beside it, or a folder, or a link
    /// to nothing, it is a file like any other ("trip-journal" with no "trip", and
    /// "notes-journal" beside a folder "notes"). Every spelling the suffix match takes
    /// is covered (any ASCII case, U+017F for an s); whether "X.DB" names x.db is the
    /// volume's to say.
    #[test]
    fn a_destination_named_like_a_journal_is_refused_when_its_database_is_there() {
        let dir = std::env::temp_dir().join(format!("sqx-dest-journal-name-{}-{}", std::process::id(), line!()));
        fs::create_dir_all(&dir).unwrap();
        let files = OpenFiles::default();
        let journal_named = ["x.db-wal", "x.db-shm", "x.db-journal", "x.db-JOURNAL", "x.db-\u{17f}hm"];
        let mut wrong = Vec::new();
        let expect = |name: &str, base_there: bool, wrong: &mut Vec<String>| {
            let refusal = destination_refusal(&files, &dir.join(name));
            let right = if base_there {
                refusal.as_deref().is_some_and(|r| r.starts_with("ERR_DESTINATION_JOURNAL_NAME"))
            } else {
                refusal.is_none()
            };
            if !right {
                wrong.push(format!("{name} (base there: {base_there}): {refusal:?}"));
            }
        };
        // Nothing at x.db, then a file, then a folder.
        for make in [None, Some(false), Some(true)] {
            match make {
                Some(false) => fs::write(dir.join("x.db"), b"SQLite format 3\0").unwrap(),
                Some(true) => fs::create_dir(dir.join("x.db")).unwrap(),
                None => {}
            }
            let a_file = make == Some(false);
            for name in journal_named {
                expect(name, a_file, &mut wrong);
            }
            expect("X.DB-WAL", a_file && fs::symlink_metadata(dir.join("X.DB")).is_ok(), &mut wrong);
            for name in ["x.db-wal.bak", "x.db-\u{17f}", "-wal", "x.db-walnut"] {
                expect(name, false, &mut wrong);
            }
            match make {
                Some(false) => fs::remove_file(dir.join("x.db")).unwrap(),
                Some(true) => fs::remove_dir(dir.join("x.db")).unwrap(),
                None => {}
            }
        }
        // A link counts as what it points to: a file, a folder, or nothing.
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(dir.join("nowhere"), dir.join("x.db")).unwrap();
            expect("x.db-wal", false, &mut wrong);
            fs::write(dir.join("target.db"), b"SQLite format 3\0").unwrap();
            fs::remove_file(dir.join("x.db")).unwrap();
            std::os::unix::fs::symlink(dir.join("target.db"), dir.join("x.db")).unwrap();
            expect("x.db-wal", true, &mut wrong);
            fs::create_dir(dir.join("notes")).unwrap();
            std::os::unix::fs::symlink(dir.join("notes"), dir.join("folder-link")).unwrap();
            expect("folder-link-journal", false, &mut wrong);
        }
        // A plain file of the base name, whatever it holds, could be opened as a database.
        fs::write(dir.join("trip"), b"a text file").unwrap();
        expect("trip-wal", true, &mut wrong);
        fs::remove_dir_all(&dir).unwrap();
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// A base name that cannot be looked up is not known to be absent.
    #[cfg(unix)]
    #[test]
    fn a_journal_named_destination_whose_database_cannot_be_looked_up_is_refused() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("sqx-dest-journal-locked-{}-{}", std::process::id(), line!()));
        let locked = dir.join("locked");
        fs::create_dir_all(&locked).unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        let denied = fs::symlink_metadata(locked.join("x.db")).is_err_and(|e| e.kind() == io::ErrorKind::PermissionDenied);
        let refusal = destination_refusal(&OpenFiles::default(), &locked.join("x.db-wal"));
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        // Not enforced for root: the case would prove nothing.
        assert!(denied, "a mode-000 folder is searchable here");
        assert!(
            refusal.as_deref().is_some_and(|r| r.starts_with("ERR_DESTINATION_UNCHECKED") && r.contains("\"x.db\"")),
            "{refusal:?}"
        );
    }

    /// The name Win32 will write, from the name a destination was picked by. Run on
    /// every platform; applied by `destination_refusal` on Windows only.
    #[test]
    fn a_destination_name_is_normalized_as_win32_resolves_it() {
        use std::ffi::{OsStr, OsString};
        let written = |name: &str| win32_final_name(OsStr::new(name));
        for (picked, name) in [
            ("x.db-shm.", "x.db-shm"),
            ("x.db-journal ", "x.db-journal"),
            ("x.db-wal::$DATA", "x.db-wal"),
            ("x.db-WAL::$data", "x.db-WAL"),
            ("x.db-wal. ::$DATA . ", "x.db-wal"),
            ("\u{e9}.db-shm..", "\u{e9}.db-shm"),
            ("x.db", "x.db"),
            (".x.db", ".x.db"),
        ] {
            assert_eq!(written(picked), Ok(OsString::from(name)), "{picked:?}");
        }
        for (picked, code) in [
            ("...", "ERR_DESTINATION_UNCHECKED"),
            (" . ", "ERR_DESTINATION_UNCHECKED"),
            ("::$DATA", "ERR_DESTINATION_UNCHECKED"),
            ("x.db:evil", "ERR_DESTINATION_STREAM"),
            ("x.db-wal:s:$DATA", "ERR_DESTINATION_STREAM"),
            ("x.db::$INDEX_ALLOCATION", "ERR_DESTINATION_STREAM"),
        ] {
            assert_eq!(written(picked).map_err(|(code, _)| code), Err(code), "{picked:?}");
        }
    }

    /// On Windows a journal file reached by a spelling Win32 resolves to it is refused
    /// like the journal file itself, and a stream name is refused outright.
    #[cfg(windows)]
    #[test]
    fn win32_spellings_of_journal_files_are_refused_on_windows() {
        let dir = std::env::temp_dir().join(format!("sqx-dest-win32-names-{}-{}", std::process::id(), line!()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("x.db"), b"SQLite format 3\0").unwrap();
        let files = OpenFiles::default();
        let code = |name: &str| destination_refusal(&files, &dir.join(name)).map(|r| r[..r.find(':').unwrap()].to_string());
        let mut wrong = Vec::new();
        for (name, want) in [
            ("x.db-journal ", "ERR_DESTINATION_JOURNAL_NAME"),
            ("x.db-WAL::$DATA", "ERR_DESTINATION_JOURNAL_NAME"),
            ("x.db-shm.", "ERR_DESTINATION_JOURNAL_NAME"),
            ("x.db:evil", "ERR_DESTINATION_STREAM"),
            ("...", "ERR_DESTINATION_UNCHECKED"),
        ] {
            if code(name).as_deref() != Some(want) {
                wrong.push(format!("{name:?} (x.db not open): {:?}", code(name)));
            }
        }
        // Open, with its -shm there: the journal by identity, the database by its own.
        fs::write(dir.join("x.db-shm"), [0u8; 32768]).unwrap();
        let hold = claim_native(&files, &fs::canonicalize(dir.join("x.db")).unwrap(), "main").unwrap();
        for name in ["x.db-shm.", "x.db-SHM::$DATA", "x.db.", "x.db::$DATA"] {
            if code(name).as_deref() != Some("ERR_DESTINATION_OPEN") {
                wrong.push(format!("{name:?} (x.db open): {:?}", code(name)));
            }
        }
        drop(hold);
        fs::remove_dir_all(&dir).unwrap();
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// The read hold refuses a file it cannot key on its own, not only behind the read
    /// gate's first look: a link whose target is gone is there but has no location.
    #[cfg(unix)]
    #[test]
    fn the_read_hold_refuses_a_file_it_cannot_key() {
        let dir = std::env::temp_dir().join(format!("sqx-hold-unresolvable-{}-{}", std::process::id(), line!()));
        fs::create_dir_all(&dir).unwrap();
        std::os::unix::fs::symlink(dir.join("gone.db"), dir.join("x.db")).unwrap();
        let held = hold_for_read(&OpenFiles::default(), &dir.join("x.db"), "main");
        let absent = hold_for_read(&OpenFiles::default(), &dir.join("absent.db"), "main");
        fs::remove_dir_all(&dir).unwrap();
        assert!(held.as_ref().is_err_and(|r| r.starts_with("ERR_FILE_MISSING")), "{held:?}");
        assert_eq!(absent, Ok(()), "a name that is not there adds no refusal: the read fails on its own");
    }

    /// The spellings a destination is judged by, and that any of them can draw the
    /// refusal: here the 8.3 short name of x.db-wal, which matches no rule, and its long
    /// name, which does. Run on every platform; the Windows-only tests below use real
    /// short names.
    #[test]
    fn a_destination_is_judged_by_every_spelling_of_its_name() {
        use std::ffi::{OsStr, OsString};
        let short = OsStr::new("XDBWAL~1");
        assert_eq!(destination_spellings(short, Ok(None)).unwrap(), vec![OsString::from("XDBWAL~1")]);
        assert_eq!(
            destination_spellings(short, Ok(Some(OsString::from("x.db-wal")))).unwrap(),
            vec![OsString::from("XDBWAL~1"), OsString::from("x.db-wal")]
        );
        assert_eq!(destination_spellings(OsStr::new("x.db"), Ok(Some(OsString::from("x.db")))).unwrap().len(), 1);
        assert!(destination_spellings(short, Err(io::Error::from_raw_os_error(5))).is_err());
        let dir = std::env::temp_dir().join(format!("sqx-dest-spellings-{}-{}", std::process::id(), line!()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("x.db"), b"SQLite format 3\0").unwrap();
        let both = named_destination_refusal(&[], &dir, &[OsString::from("XDBWAL~1"), OsString::from("x.db-wal")], "XDBWAL~1");
        let short_only = named_destination_refusal(&[], &dir, &[OsString::from("XDBWAL~1")], "XDBWAL~1");
        fs::remove_dir_all(&dir).unwrap();
        assert!(both.as_deref().is_some_and(|r| r.starts_with("ERR_DESTINATION_JOURNAL_NAME")), "{both:?}");
        assert_eq!(short_only, None);
    }

    /// The log check looks beside every spelling of the destination: here an 8.3 short
    /// name, beside which nothing is, and the long name of a closed database whose -wal
    /// holds frames. Run on every platform.
    #[test]
    fn a_log_beside_any_spelling_of_a_destination_refuses_it() {
        let dir = std::env::temp_dir().join(format!("sqx-dest-log-spellings-{}-{}", std::process::id(), line!()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("long name.db"), b"SQLite format 3\0").unwrap();
        fs::write(dir.join("long name.db-wal"), [0u8; 4096]).unwrap();
        let both = destination_log_refusal(&[dir.join("LONGNA~1.DB"), dir.join("long name.db")], "LONGNA~1.DB");
        let short_only = destination_log_refusal(&[dir.join("LONGNA~1.DB")], "LONGNA~1.DB");
        fs::remove_dir_all(&dir).unwrap();
        assert!(both.as_deref().is_some_and(|r| r.starts_with("ERR_DESTINATION_HAS_LOG")), "{both:?}");
        assert_eq!(short_only, None);
    }

    /// The 8.3 short name of a closed database whose -wal holds frames is refused like
    /// the database's own name. A volume that makes no short names is skipped, said.
    #[cfg(windows)]
    #[test]
    fn an_8_3_name_of_a_database_with_a_log_is_refused_on_windows() {
        let dir = std::env::temp_dir().join(format!("sqx-dest-short-log-{}-{}", std::process::id(), line!()));
        fs::create_dir_all(&dir).unwrap();
        let db = dir.join("long database name.sqlite");
        fs::write(&db, b"SQLite format 3\0").unwrap();
        fs::write(dir.join("long database name.sqlite-wal"), [0u8; 4096]).unwrap();
        let short = crate::windows_file_info::short_name(&db).unwrap().expect("the database is there");
        if short.eq_ignore_ascii_case("long database name.sqlite") {
            fs::remove_dir_all(&dir).unwrap();
            eprintln!("skipped: this volume makes no 8.3 names");
            return;
        }
        let refusal = destination_refusal(&OpenFiles::default(), &dir.join(&short));
        fs::remove_dir_all(&dir).unwrap();
        assert!(refusal.as_deref().is_some_and(|r| r.starts_with("ERR_DESTINATION_HAS_LOG")), "{short:?}: {refusal:?}");
    }

    /// A destination whose path is longer than MAX_PATH (260 characters) is judged like
    /// any other: its long name is read through a verbatim path rather than failing as
    /// unchecked or being skipped.
    #[cfg(windows)]
    #[test]
    fn a_destination_past_max_path_is_judged_by_its_long_name_on_windows() {
        let mut dir = std::env::temp_dir().join(format!("sqx-dest-long-path-{}-{}", std::process::id(), line!()));
        let root = dir.clone();
        while dir.as_os_str().len() < 300 {
            dir.push("a-folder-name-long-enough-to-pass-max-path-quickly-0123456789");
        }
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("x.db"), b"SQLite format 3\0").unwrap();
        fs::write(dir.join("x.db-wal"), [0u8; 32]).unwrap();
        let wal = dir.join("x.db-wal");
        let long = crate::windows_file_info::long_name(&wal);
        let journal = destination_refusal(&OpenFiles::default(), &wal);
        let fresh = destination_refusal(&OpenFiles::default(), &dir.join("new.db"));
        // Its 8.3 short name, where the volume makes them, draws the same refusal.
        let short = crate::windows_file_info::short_name(&wal);
        let by_short = match &short {
            Ok(Some(short)) if !short.eq_ignore_ascii_case("x.db-wal") => Some(destination_refusal(&OpenFiles::default(), &dir.join(short))),
            _ => None,
        };
        fs::remove_dir_all(&root).unwrap();
        assert!(wal.as_os_str().len() > 260, "the path is past MAX_PATH");
        assert_eq!(long.unwrap(), Some(std::ffi::OsString::from("x.db-wal")));
        assert!(journal.as_deref().is_some_and(|r| r.starts_with("ERR_DESTINATION_JOURNAL_NAME")), "{journal:?}");
        assert_eq!(fresh, None, "a new name past MAX_PATH is not refused as unchecked");
        assert!(short.as_ref().is_ok_and(|s| s.is_some()), "{short:?}");
        match by_short {
            Some(refusal) => assert!(refusal.as_deref().is_some_and(|r| r.starts_with("ERR_DESTINATION_JOURNAL_NAME")), "{short:?}: {refusal:?}"),
            None => eprintln!("8.3 half skipped: this volume makes no 8.3 names"),
        }
    }

    /// The 8.3 short name of an existing journal file is judged by its long name too.
    /// A volume that makes no short names (8.3 creation can be off) is skipped, said.
    #[cfg(windows)]
    #[test]
    fn an_8_3_name_of_a_journal_file_is_judged_by_its_long_name_on_windows() {
        let dir = std::env::temp_dir().join(format!("sqx-dest-short-wal-{}-{}", std::process::id(), line!()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("x.db"), b"SQLite format 3\0").unwrap();
        fs::write(dir.join("x.db-wal"), [0u8; 32]).unwrap();
        let short = crate::windows_file_info::short_name(&dir.join("x.db-wal")).unwrap().expect("x.db-wal is there");
        if short.eq_ignore_ascii_case("x.db-wal") {
            fs::remove_dir_all(&dir).unwrap();
            eprintln!("skipped: this volume makes no 8.3 names (x.db-wal's short name is itself)");
            return;
        }
        let refusal = destination_refusal(&OpenFiles::default(), &dir.join(&short));
        fs::remove_dir_all(&dir).unwrap();
        assert!(refusal.as_deref().is_some_and(|r| r.starts_with("ERR_DESTINATION_JOURNAL_NAME")), "{short:?}: {refusal:?}");
    }

    /// A journal-named destination spelled with the database's 8.3 short name ("LONGDA~1.SQL-wal")
    /// is refused: the volume resolves the short name when the database is looked up.
    #[cfg(windows)]
    #[test]
    fn an_8_3_name_of_the_database_counts_for_the_journal_rule_on_windows() {
        let dir = std::env::temp_dir().join(format!("sqx-dest-short-base-{}-{}", std::process::id(), line!()));
        fs::create_dir_all(&dir).unwrap();
        let db = dir.join("long database name.sqlite");
        fs::write(&db, b"SQLite format 3\0").unwrap();
        let short = crate::windows_file_info::short_name(&db).unwrap().expect("the database is there");
        if short.eq_ignore_ascii_case("long database name.sqlite") {
            fs::remove_dir_all(&dir).unwrap();
            eprintln!("skipped: this volume makes no 8.3 names");
            return;
        }
        let mut journal = short.clone();
        journal.push("-wal");
        let refusal = destination_refusal(&OpenFiles::default(), &dir.join(&journal));
        fs::remove_dir_all(&dir).unwrap();
        assert!(refusal.as_deref().is_some_and(|r| r.starts_with("ERR_DESTINATION_JOURNAL_NAME")), "{journal:?}: {refusal:?}");
    }

    /// A destination whose own entry is one of an open database's journal files
    /// now, whatever it is called (here a hard link with no journal suffix to the
    /// live -shm), is refused as that journal: only the identity comparison with
    /// the open databases' journal files can see it.
    #[test]
    fn a_link_to_an_open_databases_live_shm_is_refused_whatever_its_name() {
        let dir = std::env::temp_dir().join(format!("sqx-dest-shm-link-{}-{}", std::process::id(), line!()));
        fs::create_dir_all(&dir).unwrap();
        let db = dir.join("x.db");
        fs::write(&db, b"SQLite format 3\0").unwrap();
        fs::write(dir.join("x.db-shm"), [0u8; 32768]).unwrap();
        fs::hard_link(dir.join("x.db-shm"), dir.join("alias.bin")).unwrap();
        let files = OpenFiles::default();
        let hold = claim_native(&files, &fs::canonicalize(&db).unwrap(), "main").unwrap();
        let refusal = destination_refusal(&files, &dir.join("alias.bin"));
        drop(hold);
        let closed = destination_refusal(&files, &dir.join("alias.bin"));
        fs::remove_dir_all(&dir).unwrap();
        assert!(refusal.as_deref().is_some_and(|r| r.starts_with("ERR_DESTINATION_OPEN")), "{refusal:?}");
        assert_eq!(closed, None, "once the database is closed it is a file like any other");
    }

    /// Windows resolves a trailing dot away ("x.db-shm." opens x.db-shm), so with
    /// the -shm present that spelling is the live -shm, matched by identity.
    #[cfg(windows)]
    #[test]
    fn a_trailing_dot_spelling_of_a_live_shm_is_refused_on_windows() {
        let dir = std::env::temp_dir().join(format!("sqx-dest-shm-dot-{}-{}", std::process::id(), line!()));
        fs::create_dir_all(&dir).unwrap();
        let db = dir.join("x.db");
        fs::write(&db, b"SQLite format 3\0").unwrap();
        fs::write(dir.join("x.db-shm"), [0u8; 32768]).unwrap();
        let files = OpenFiles::default();
        let _hold = claim_native(&files, &fs::canonicalize(&db).unwrap(), "main").unwrap();
        let same_file = entry_identity(&dir.join("x.db-shm.")).ok() == entry_identity(&dir.join("x.db-shm")).ok();
        let refusal = destination_refusal(&files, &dir.join("x.db-shm."));
        fs::remove_dir_all(&dir).unwrap();
        assert!(same_file, "Windows did not resolve the trailing dot to x.db-shm");
        assert!(refusal.as_deref().is_some_and(|r| r.starts_with("ERR_DESTINATION_OPEN")), "{refusal:?}");
    }

    /// Identity cannot tell one link to a file from another, so a hard link to
    /// an open database is refused like the database, though writing there
    /// would only replace that link.
    #[test]
    fn a_hard_link_to_an_open_database_is_refused_like_the_database() {
        let dir = std::env::temp_dir().join(format!("sqx-dest-hardlink-{}-{}", std::process::id(), line!()));
        fs::create_dir_all(&dir).unwrap();
        let db = dir.join("open.db");
        fs::write(&db, b"SQLite format 3\0").unwrap();
        fs::hard_link(&db, dir.join("alias.db")).unwrap();
        let files = OpenFiles::default();
        let _hold = claim_native(&files, &fs::canonicalize(&db).unwrap(), "main").unwrap();
        for name in ["alias.db", "alias.db-wal"] {
            let refusal = destination_refusal(&files, &dir.join(name));
            assert!(refusal.as_deref().is_some_and(|r| r.starts_with("ERR_DESTINATION_OPEN")), "{name}: {refusal:?}");
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    /// No unit test can invoke the commands (they need a live AppHandle and a
    /// dialog), so the wiring is pinned on the source: both writers that take a
    /// user-picked destination consult the registry before they write.
    #[test]
    fn every_picked_destination_is_checked_against_the_open_databases() {
        let native = include_str!("native.rs");
        let export = native.split("fn export_command(").nth(1).expect("export_command");
        let export = &export[..export.find("\n}\n").expect("end of export_command")];
        assert!(export.find("destination_refusal").expect("checked") < export.find("export_to_dest").expect("written"));
        let lib = include_str!("lib.rs");
        let save_as = lib.split("async fn save_file_as").nth(1).expect("save_file_as");
        let save_as = &save_as[..save_as.find("fn urlencoding_decode").expect("decoder follows")];
        assert!(save_as.find("destination_refusal").expect("checked") < save_as.find("write_atomically").expect("written"));
    }

    /// Cross-language byte fixture: viewer/tests/fixtures/native-frames.{bin,json},
    /// the exact bytes the JS codec emits (`npm run native-frame-fixture` writes
    /// them; viewer/tests/unit/native_frame_codec.test.ts holds the JS side to the
    /// same files), so a divergence here is a wire break.
    const FIXTURE_BIN: &[u8] = include_bytes!("../../viewer/tests/fixtures/native-frames.bin");
    const FIXTURE_JSON: &str = include_str!("../../viewer/tests/fixtures/native-frames.json");

    fn manifest() -> serde_json::Value {
        serde_json::from_str(FIXTURE_JSON).expect("fixture manifest parses")
    }

    fn header_bytes(limits: &serde_json::Value, key: &str) -> [u8; 4] {
        let arr = limits[key].as_array().unwrap_or_else(|| panic!("{key} missing"));
        let mut out = [0u8; 4];
        for (i, v) in arr.iter().enumerate() {
            out[i] = v.as_u64().expect("header byte") as u8;
        }
        out
    }

    /// Every fixture frame decodes from the exact committed bytes: header
    /// bytes and declared length match the manifest, and the payload parses
    /// to structurally equal JSON (serde_json::Value equality — the proxy
    /// forwards bytes, it never re-serialises, so byte-identical re-encoding
    /// is deliberately NOT asserted).
    #[test]
    fn fixture_frames_decode_against_the_js_codec_bytes() {
        let manifest = manifest();
        let frames = manifest["frames"].as_array().expect("frames array");
        assert!(frames.len() >= 9, "fixture should carry the 9 pinned frames");
        let mut cursor = Cursor::new(FIXTURE_BIN);
        for frame in frames {
            let label = frame["label"].as_str().unwrap();
            let offset = frame["offset"].as_u64().unwrap();
            let declared = frame["payloadBytes"].as_u64().unwrap();
            let expected_header: Vec<u8> = frame["header"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_u64().unwrap() as u8)
                .collect();
            assert_eq!(cursor.position(), offset, "stream aligned at {label:?}");
            let on_disk = &FIXTURE_BIN[offset as usize..offset as usize + 4];
            assert_eq!(on_disk, &expected_header[..], "header bytes of {label:?}");
            assert_eq!(
                u32::from_be_bytes(expected_header.try_into().unwrap()) as u64,
                declared,
                "declared length of {label:?}"
            );
            match read_frame(&mut cursor).unwrap() {
                InboundFrame::Frame(payload) => {
                    assert_eq!(payload.len() as u64, declared, "payload length of {label:?}");
                    let decoded: serde_json::Value =
                        serde_json::from_slice(&payload).expect("payload parses");
                    let expected: serde_json::Value =
                        serde_json::from_str(frame["payloadUtf8"].as_str().unwrap())
                            .expect("manifest payloadUtf8 parses");
                    assert_eq!(decoded, expected, "structural JSON equality of {label:?}");
                }
                other => panic!("{label:?} did not decode as a frame: {other:?}"),
            }
        }
        // Nothing but the manifested frames in the bin, and EOF is clean.
        assert_eq!(cursor.position() as usize, FIXTURE_BIN.len());
        assert!(matches!(read_frame(&mut cursor).unwrap(), InboundFrame::Eof));
    }

    /// The manifest's `limits` block pins the unsigned read, the inclusive
    /// cap, and both drain tiers — each header is fed through the REAL
    /// reader, not just a classifier.
    #[test]
    fn fixture_limits_pin_cap_and_both_tiers() {
        let manifest = manifest();
        let limits = &manifest["limits"];
        assert_eq!(limits["maxFrameBytes"].as_u64().unwrap(), MAX_FRAME_BYTES as u64);
        assert_eq!(limits["maxDrainBytes"].as_u64().unwrap(), MAX_DRAIN_BYTES);

        // maxHeader: exactly the cap — ACCEPTED (inclusive). 16 MiB of payload.
        let max_header = header_bytes(limits, "maxHeader");
        assert_eq!(u32::from_be_bytes(max_header) as u64, MAX_FRAME_BYTES as u64);
        let mut stream = max_header
            .as_slice()
            .chain(io::repeat(b'x').take(MAX_FRAME_BYTES as u64));
        match read_frame(&mut stream).unwrap() {
            InboundFrame::Frame(p) => assert_eq!(p.len() as u64, MAX_FRAME_BYTES as u64),
            other => panic!("cap-sized frame must be accepted, got {other:?}"),
        }

        // overMaxHeader: cap+1 — drained, and the stream RESYNCHRONISES: the
        // valid frame behind it still decodes.
        let over_max = header_bytes(limits, "overMaxHeader");
        let declared = u32::from_be_bytes(over_max) as u64;
        assert_eq!(declared, MAX_FRAME_BYTES as u64 + 1);
        let mut tail = Vec::new();
        write_frame(&mut tail, br#"{"after":"oversize"}"#).unwrap();
        let mut stream = over_max
            .as_slice()
            .chain(io::repeat(0u8).take(declared))
            .chain(tail.as_slice());
        assert!(matches!(
            read_frame(&mut stream).unwrap(),
            InboundFrame::Drained { declared: d } if d == declared
        ));
        match read_frame(&mut stream).unwrap() {
            InboundFrame::Frame(p) => assert_eq!(p, br#"{"after":"oversize"}"#),
            other => panic!("stream must resynchronise after a drain, got {other:?}"),
        }

        // maxDrainHeader: exactly 4×cap — still the drain tier (inclusive).
        let max_drain = header_bytes(limits, "maxDrainHeader");
        assert_eq!(u32::from_be_bytes(max_drain) as u64, MAX_DRAIN_BYTES);
        let mut stream = max_drain
            .as_slice()
            .chain(io::repeat(0u8).take(MAX_DRAIN_BYTES));
        assert!(matches!(
            read_frame(&mut stream).unwrap(),
            InboundFrame::Drained { declared } if declared == MAX_DRAIN_BYTES
        ));

        // overMaxDrainHeader: 4×cap+1 — unrecoverable desync, and the reader
        // consumes NOTHING past the header (no drain of the real stream).
        let over_drain = header_bytes(limits, "overMaxDrainHeader");
        let mut cursor = Cursor::new([over_drain.as_slice(), &[0xAA; 32][..]].concat());
        assert!(matches!(
            read_frame(&mut cursor).unwrap(),
            InboundFrame::Desync { declared } if declared == MAX_DRAIN_BYTES + 1
        ));
        assert_eq!(cursor.position(), 4, "desync must not consume past the header");

        // signedTrapHeader: 0x80000000. A signed reader would see a NEGATIVE
        // length, slip every cap check, and hang; the unsigned read
        // classifies it as what it is — far beyond the drain ceiling.
        let signed_trap = header_bytes(limits, "signedTrapHeader");
        let declared = u32::from_be_bytes(signed_trap) as u64;
        assert_eq!(declared, 0x8000_0000);
        assert!(declared > MAX_DRAIN_BYTES, "the trap must land in the fatal tier");
        let mut cursor = Cursor::new(signed_trap.to_vec());
        assert!(matches!(
            read_frame(&mut cursor).unwrap(),
            InboundFrame::Desync { declared: d } if d == declared
        ));

        // maxU32Header: 0xffffffff — fatal, never a 4 GiB drain.
        let max_u32 = header_bytes(limits, "maxU32Header");
        let mut cursor = Cursor::new(max_u32.to_vec());
        assert!(matches!(
            read_frame(&mut cursor).unwrap(),
            InboundFrame::Desync { declared } if declared == 0xffff_ffff
        ));
    }

    #[test]
    fn outbound_cap_is_inclusive_and_headers_are_big_endian() {
        // Exactly at the cap: accepted, header is the manifest's maxHeader.
        let payload = vec![b'x'; MAX_FRAME_BYTES as usize];
        let mut out = Vec::new();
        write_frame(&mut out, &payload).unwrap();
        assert_eq!(&out[..4], &[1, 0, 0, 0]);
        assert_eq!(out.len(), 4 + MAX_FRAME_BYTES as usize);

        // One past the cap: refused with the structured code, nothing written.
        let payload = vec![b'x'; MAX_FRAME_BYTES as usize + 1];
        let mut out = Vec::new();
        let err = write_frame(&mut out, &payload).unwrap_err();
        assert!(err.contains("ERR_NATIVE_FRAME_TOO_LARGE"), "{err}");
        assert!(out.is_empty());

        // Round-trip: what write_frame emits, read_frame decodes verbatim.
        let mut out = Vec::new();
        write_frame(&mut out, br#"{"channel":"rpc"}"#).unwrap();
        match read_frame(&mut Cursor::new(out)).unwrap() {
            InboundFrame::Frame(p) => assert_eq!(p, br#"{"channel":"rpc"}"#),
            other => panic!("round-trip failed: {other:?}"),
        }
    }

    #[test]
    fn truncated_streams_error_instead_of_hanging_or_resyncing() {
        // EOF inside the header.
        let mut cursor = Cursor::new(vec![0u8, 0, 1]);
        assert!(read_frame(&mut cursor).is_err());
        // EOF inside a declared payload.
        let mut bytes = vec![0u8, 0, 0, 10];
        bytes.extend_from_slice(b"short");
        assert!(read_frame(&mut Cursor::new(bytes)).is_err());
        // EOF inside an oversized frame being drained.
        let mut bytes = header_bytes(&manifest()["limits"], "overMaxHeader").to_vec();
        bytes.extend_from_slice(&[0u8; 128]);
        assert!(read_frame(&mut Cursor::new(bytes)).is_err());
    }

    // -- layer 3 -----------------------------------------------------------

    const BOUND: &str = "/Users/u/db/app.sqlite";

    fn invoke(method: &str, payload: serde_json::Value) -> String {
        serde_json::json!({
            "channel": "rpc",
            "content": {
                "kind": "invoke",
                "messageId": "rpc_1_123",
                "targetMethod": method,
                "payload": payload
            }
        })
        .to_string()
    }

    #[test]
    fn gate_pins_initialize_database_to_the_bound_path() {
        // The bound path passes…
        let ok = invoke(
            "initializeDatabase",
            serde_json::json!(["app.sqlite", { "path": BOUND, "readOnlyMode": false }]),
        );
        assert!(gate_envelope(&ok, BOUND).is_ok());

        // …any other path is a retarget attempt and is refused.
        for evil in ["/etc/passwd", "/Users/u/db/app.sqlite2", "", "/Users/u/db"] {
            let envelope = invoke(
                "initializeDatabase",
                serde_json::json!(["x", { "path": evil }]),
            );
            let err = gate_envelope(&envelope, BOUND).unwrap_err();
            assert!(err.contains("ERR_NATIVE_PATH_MISMATCH"), "{evil}: {err}");
        }

        // A missing / non-string path, or a malformed payload shape, is
        // refused as unclassifiable — never forwarded for layer 2 to sort out.
        for payload in [
            serde_json::json!(["x", {}]),
            serde_json::json!(["x", { "path": 7 }]),
            serde_json::json!(["x"]),
            serde_json::json!("not-an-array"),
            serde_json::json!(null),
        ] {
            let envelope = invoke("initializeDatabase", payload.clone());
            let err = gate_envelope(&envelope, BOUND).unwrap_err();
            assert!(err.contains("ERR_NATIVE_ENVELOPE_MALFORMED"), "{payload}: {err}");
        }
    }

    #[test]
    fn gate_passes_non_path_methods_and_refuses_everything_unclassifiable() {
        // Non-path methods flow through.
        for method in ["fetchSchema", "ping", "runQuery", "executeReadQuery", "exportDatabase"] {
            let envelope = invoke(method, serde_json::json!([]));
            assert!(gate_envelope(&envelope, BOUND).is_ok(), "{method}");
        }
        // The audited list includes the 1.8 bounded read-query method.
        assert_eq!(KNOWN_METHODS.len(), 42);

        // Unknown methods are refused, not forwarded (drift fails loud).
        let err = gate_envelope(&invoke("openArbitraryFile", serde_json::json!([])), BOUND)
            .unwrap_err();
        assert!(err.contains("ERR_NATIVE_METHOD_UNLISTED"), "{err}");

        // Unparseable / wrong-shape envelopes are refused.
        for bad in [
            "not json at all",
            r#"{"channel":"rpc"}"#,
            r#"{"channel":"other","content":{"kind":"invoke","messageId":1,"targetMethod":"ping"}}"#,
            r#"{"content":{"kind":"invoke","messageId":1,"targetMethod":"ping"}}"#,
            r#"{"channel":"rpc","content":{"kind":"response","messageId":1,"targetMethod":"ping"}}"#,
            r#"{"channel":"rpc","content":{"kind":"invoke","targetMethod":"ping"}}"#,
            r#"{"channel":"rpc","content":{"kind":"invoke","messageId":1.5,"targetMethod":"ping"}}"#,
            r#"{"channel":"rpc","content":{"kind":"invoke","messageId":null,"targetMethod":"ping"}}"#,
            r#"{"channel":"rpc","content":{"kind":"invoke","messageId":9007199254740992,"targetMethod":"ping"}}"#,
            r#"{"channel":"rpc","content":{"kind":"invoke","messageId":1}}"#,
        ] {
            assert!(gate_envelope(bad, BOUND).is_err(), "must refuse: {bad}");
        }

        // Envelopes over the outbound cap are refused before parsing.
        let huge = format!(
            r#"{{"channel":"rpc","content":{{"kind":"invoke","messageId":1,"targetMethod":"ping","payload":["{}"]}}}}"#,
            "x".repeat(MAX_FRAME_BYTES as usize)
        );
        let err = gate_envelope(&huge, BOUND).unwrap_err();
        assert!(err.contains("ERR_NATIVE_FRAME_TOO_LARGE"), "{err}");
    }

    /// An invoke envelope with `fields` set on its content beside the basics.
    fn invoke_with(method: &str, fields: serde_json::Value) -> String {
        let mut content = serde_json::json!({
            "kind": "invoke",
            "messageId": "rpc_1_123",
            "targetMethod": method
        });
        for (key, value) in fields.as_object().expect("fields is an object") {
            content[key] = value.clone();
        }
        serde_json::json!({ "channel": "rpc", "content": content }).to_string()
    }

    #[test]
    fn the_gate_admits_each_native_transfer_op_and_refuses_malformed_ones() {
        use serde_json::json;
        let id64 = format!("{}abcd", "A-z_09".repeat(10));
        for payload in [
            json!(["push", "req_1_1732500000000", 0, 3, 200, "x".repeat(64)]),
            json!(["push", "a", 2, 3, 3, "y"]),
            json!(["pull", "reply_7", 0]),
            json!(["pull", "reply_7", 41]),
            json!(["commit", "reply_7"]),
            json!(["commit", id64]),
        ] {
            let admitted = gate_envelope(&invoke("nativeTransfer", payload.clone()), BOUND);
            assert!(admitted.is_ok(), "{}: {admitted:?}", excerpt(&payload.to_string()));
        }
        // A piece is bounded in UTF-16 units, as the sidecar counts it: the
        // longest one fits one frame at three UTF-8 bytes per unit, and an
        // astral character is two units.
        let at_limit = "\u{20ac}".repeat(MAX_TRANSFER_PIECE_UNITS as usize);
        let envelope = invoke("nativeTransfer", json!(["push", "t", 0, 1, MAX_TRANSFER_PIECE_UNITS, at_limit]));
        assert!(envelope.len() <= MAX_FRAME_BYTES as usize, "the limit piece fits one frame");
        assert!(gate_envelope(&envelope, BOUND).is_ok(), "a piece at the limit");
        // The bound itself, on the wire: a piece led by "~~" travels one unit
        // longer than it decodes, and the wire length is what is bounded.
        let bound = MAX_TRANSFER_PIECE_UNITS as usize;
        let push = |piece: String| invoke("nativeTransfer", json!(["push", "t", 0, 2, 2 * MAX_TRANSFER_PIECE_UNITS, piece]));
        assert_eq!(MAX_TRANSFER_PIECE_UNITS, 5_591_040, "(16 MiB - 4 KiB) / 3, the viewer's TRANSFER_PIECE_UNITS");
        assert!(gate_envelope(&push("a".repeat(bound)), BOUND).is_ok(), "plain text at the bound");
        assert!(gate_envelope(&push(format!("~~{}", "~".repeat(bound - 2))), BOUND).is_ok(), "~ text at the bound on the wire");
        for over in ["a".repeat(bound + 1), format!("~~{}", "~".repeat(bound - 1))] {
            let err = gate_envelope(&push(over), BOUND).unwrap_err();
            assert!(err.contains("ERR_NATIVE_ENVELOPE_MALFORMED"), "one over on the wire: {err}");
        }
        let ascii_over = "x".repeat(MAX_TRANSFER_PIECE_UNITS as usize + 1);
        let astral_over = "\u{1f600}".repeat(MAX_TRANSFER_PIECE_UNITS as usize / 2 + 1);

        for payload in [
            json!(["drop", "t", 0]),
            json!([7, "t"]),
            json!(["commit"]),
            json!(["commit", ""]),
            json!(["commit", "x".repeat(65)]),
            json!(["commit", "../etc"]),
            json!(["commit", "t d"]),
            json!(["commit", 7]),
            json!(["pull", "t", 1.5]),
            json!(["pull", "t", -1]),
            json!(["pull", "t", "1"]),
            json!(["pull", "t", null]),
            json!(["pull", "t", MAX_TRANSFER_UNITS]),
            json!(["push", "t", 0, 1, 1, 7]),
            json!(["push", "t", 0, 1, 0, "x"]),
            json!(["push", "t", 0, 0, 1, "x"]),
            json!(["push", "t", 0, 3, 2, "x"]),
            json!(["push", "t", 3, 3, 9, "x"]),
            json!(["push", "t", 0, 1, MAX_TRANSFER_UNITS + 1, "x"]),
            json!(["push", "t", 0, 1, 1, ""]),
            json!(["push", "t", 0, 1, 1, "xy"]),
            json!(["push", "t", 0, 1, 1.0, "x"]),
            json!(["push", "t", 0, 1, MAX_TRANSFER_PIECE_UNITS + 1, ascii_over]),
            json!(["push", "t", 0, 1, MAX_TRANSFER_UNITS, astral_over]),
            json!(["push", "t", 0, 1, 1, "x", "extra"]),
            json!(["pull", "t", 0, "extra"]),
            json!(["commit", "t", "extra"]),
            json!(["pull", "t"]),
            json!("commit"),
            json!({ "op": "commit", "id": "t" }),
            json!(null),
        ] {
            let err = gate_envelope(&invoke("nativeTransfer", payload.clone()), BOUND).unwrap_err();
            assert!(err.contains("ERR_NATIVE_ENVELOPE_MALFORMED"), "{}: {err}", excerpt(&payload.to_string()));
        }
        let err = gate_envelope(&invoke_with("nativeTransfer", json!({})), BOUND).unwrap_err();
        assert!(err.contains("ERR_NATIVE_ENVELOPE_MALFORMED"), "no payload: {err}");
        // A transport method, not a worker one: the drift pin's list is unchanged.
        assert!(!KNOWN_METHODS.contains(&"nativeTransfer"));
        assert_eq!(KNOWN_METHODS.len(), 42);
    }

    /// Push envelopes encoded by the viewer's page codec itself
    /// (scripts/gen-native-transfer-fixtures.mjs; the manifest records the
    /// codec sources' hashes, and each case's verdict under the
    /// sidecar's own rule). The codec writes one more `~` before a string that
    /// starts with `~`, and a non-finite number as a `~`-tagged string: the gate
    /// bounds a piece by its wire length as the sidecar does, and refuses one that
    /// decodes to anything but text. The pieces are judged at the manifest's small
    /// test bound; the real bound is pinned in
    /// the_gate_admits_each_native_transfer_op_and_refuses_malformed_ones.
    #[test]
    fn transfer_pieces_from_the_real_codec_are_judged_by_the_sidecars_rule() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/native-transfer");
        let manifest: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(dir.join("manifest.json")).unwrap()).unwrap();
        assert_eq!(
            manifest["transferPieceUnits"].as_u64(),
            Some(MAX_TRANSFER_PIECE_UNITS),
            "the gate's bound is the codec's"
        );
        let test_bound = manifest["testPieceUnits"].as_u64().expect("the bound the pieces were written for");
        let cases = manifest["cases"].as_array().unwrap();
        assert!(cases.len() >= 4);
        let mut wrong = Vec::new();
        for case in cases {
            let file = case["file"].as_str().unwrap();
            let envelope: serde_json::Value = serde_json::from_str(&fs::read_to_string(dir.join(file)).unwrap()).unwrap();
            let verdict = check_native_transfer_bounded(envelope.pointer("/content/payload"), test_bound);
            let right = match case["gate"].as_str().unwrap() {
                "admit" => verdict.is_ok(),
                "refuse" => verdict.as_ref().is_err_and(|e| e.contains("ERR_NATIVE_ENVELOPE_MALFORMED")),
                other => panic!("{file}: unknown expectation {other}"),
            };
            if !right {
                wrong.push(format!("{file} (expected {}): {}", case["gate"], excerpt(&format!("{verdict:?}"))));
            }
            // Through the whole gate at the real bound, every piece here is short;
            // only one that decodes to anything but text is refused.
            let through_gate = gate_envelope(&envelope.to_string(), BOUND);
            if through_gate.is_ok() != (case["decodedType"] == "string") {
                wrong.push(format!("{file} through the gate: {}", excerpt(&format!("{through_gate:?}"))));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");

        // Hand-made wire forms the codec never writes for text: the gate is
        // stricter than the sidecar here, which decodes "~x" as itself.
        let push = |piece: &str| invoke("nativeTransfer", serde_json::json!(["push", "t", 0, 1, 2, piece]));
        assert!(gate_envelope(&push("~~"), BOUND).is_ok(), "the codec's form of a lone ~");
        for tagged in ["~", "~x", "~sqlite-explorer-non-finite:Infinity"] {
            let err = gate_envelope(&push(tagged), BOUND).unwrap_err();
            assert!(err.contains("ERR_NATIVE_ENVELOPE_MALFORMED"), "{tagged}: {err}");
        }
    }

    #[test]
    fn the_gate_admits_history_entry_ids_and_nothing_else() {
        use serde_json::json;
        for method in ["undoHistoryEntry", "redoHistoryEntry"] {
            for payload in [json!([1]), json!([42]), json!([MAX_HISTORY_ENTRY_ID])] {
                let admitted = gate_envelope(&invoke(method, payload.clone()), BOUND);
                assert!(admitted.is_ok(), "{method} {payload}: {admitted:?}");
            }
            for payload in [
                json!([]),
                json!([0]),
                json!([-1]),
                json!([1.5]),
                json!([1.0]),
                json!(["1"]),
                json!([null]),
                json!([1, 2]),
                json!([MAX_HISTORY_ENTRY_ID + 1]),
                json!([{ "modificationType": "cell_update", "affectedCells": [] }]),
                json!(null),
                json!({ "id": 1 }),
            ] {
                let err = gate_envelope(&invoke(method, payload.clone()), BOUND).unwrap_err();
                assert!(err.contains("ERR_NATIVE_ENVELOPE_MALFORMED") && err.contains("[id]"), "{method} {payload}: {err}");
            }
            // Never in pieces: an id fits any frame.
            let transfer = json!({ "payloadTransfer": { "id": "t", "length": 5, "parts": 1 } });
            assert!(gate_envelope(&invoke_with(method, transfer), BOUND).is_err());
        }
        let many: Vec<u64> = (1..=MAX_DROPPED_HISTORY_ENTRIES as u64).collect();
        let too_many: Vec<u64> = (1..=MAX_DROPPED_HISTORY_ENTRIES as u64 + 1).collect();
        for method in ["dropHistoryEntries", "historyEntriesHeld"] {
            for payload in [json!([[]]), json!([[1, 2, 3]]), json!([many])] {
                assert!(gate_envelope(&invoke(method, payload), BOUND).is_ok(), "{method}");
            }
            for payload in [json!([]), json!([1]), json!([[0]]), json!([[1, "2"]]), json!([[1.5]]), json!([[1], [2]]), json!([too_many])] {
                let err = gate_envelope(&invoke(method, payload.clone()), BOUND).unwrap_err();
                assert!(err.contains("ERR_NATIVE_ENVELOPE_MALFORMED"), "{method} {payload}: {err}");
            }
        }
    }

    #[test]
    fn the_gate_replays_only_view_entries_by_payload() {
        use serde_json::json;
        for method in ["undoModification", "redoModification"] {
            for kind in ["view_create", "view_edit", "view_drop"] {
                let entry = json!([{ "modificationType": kind, "targetTable": "v", "viewDefAfter": { "sql": "CREATE VIEW v AS SELECT 1" } }]);
                assert!(gate_envelope(&invoke(method, entry), BOUND).is_ok(), "{method} {kind}");
            }
            for payload in [
                json!([{ "modificationType": "cell_update", "targetTable": "t", "affectedCells": [] }]),
                json!([{ "modificationType": "row_delete", "targetTable": "t", "deletedRows": [] }]),
                json!([{ "modificationType": "row_insert", "targetTable": "t", "importedRows": {} }]),
                json!([{ "targetTable": "t" }]),
                json!([{ "modificationType": 7 }]),
                json!([]),
                json!([1]),
                json!([{ "modificationType": "view_create" }, {}]),
                json!(null),
            ] {
                let err = gate_envelope(&invoke(method, payload.clone()), BOUND).unwrap_err();
                assert!(err.contains("ERR_NATIVE_ENVELOPE_MALFORMED") && err.contains("view"), "{method} {payload}: {err}");
            }
        }
    }

    #[test]
    fn the_gate_takes_a_payload_in_pieces_only_where_the_sidecar_assembles_one() {
        use serde_json::json;
        let transfer = json!({ "id": "req_3_1732500000000", "length": 20_000_000, "parts": 4 });
        for method in ["updateCellBatch", "deleteRows", "insertRowWithHistory", "importRows"] {
            let admitted = gate_envelope(&invoke_with(method, json!({ "payloadTransfer": transfer })), BOUND);
            assert!(admitted.is_ok(), "{method}: {admitted:?}");
        }

        // initializeDatabase, explicitly, even beside a payload the path check
        // would pass: the gate reads its path and deadline from the payload.
        for fields in [
            json!({ "payload": ["x", { "path": BOUND }], "payloadTransfer": transfer }),
            json!({ "payloadTransfer": transfer }),
        ] {
            let err = gate_envelope(&invoke_with("initializeDatabase", fields), BOUND).unwrap_err();
            assert!(
                err.contains("ERR_NATIVE_ENVELOPE_MALFORMED") && err.contains("initializeDatabase cannot take its payload in pieces"),
                "{err}"
            );
        }
        // Any other method, a worker one or the transport itself.
        // The replays carry an id or a view's definitions now, never history in pieces.
        for method in [
            "runQuery", "updateCell", "executeReadQuery", "exportTable", "nativeTransfer",
            "undoModification", "redoModification", "undoHistoryEntry", "redoHistoryEntry"
        ] {
            let err = gate_envelope(&invoke_with(method, json!({ "payloadTransfer": transfer })), BOUND).unwrap_err();
            assert!(
                err.contains("ERR_NATIVE_ENVELOPE_MALFORMED") && err.contains("cannot take its payload in pieces"),
                "{method}: {err}"
            );
        }
        // The lists agree with each other: every request-transfer method is an
        // audited worker method, initializeDatabase is never one, and no
        // transport method hides in the worker list.
        assert!(REQUEST_TRANSFER_METHODS.iter().all(|m| KNOWN_METHODS.contains(m)));
        assert!(!REQUEST_TRANSFER_METHODS.contains(&"initializeDatabase"));
        assert!(TRANSPORT_METHODS.iter().all(|m| !KNOWN_METHODS.contains(m)));
        // Never both, so nothing is ambiguous about which one runs.
        for payload in [json!([]), json!(null)] {
            let fields = json!({ "payload": payload, "payloadTransfer": transfer });
            let err = gate_envelope(&invoke_with("updateCellBatch", fields), BOUND).unwrap_err();
            assert!(err.contains("ERR_NATIVE_ENVELOPE_MALFORMED") && err.contains("never both"), "{err}");
        }
        // The transfer's own shape.
        for bad in [
            json!(null),
            json!([]),
            json!("req_1"),
            json!({ "id": "t", "length": 1 }),
            json!({ "id": "t", "length": 1, "parts": 1, "extra": 0 }),
            json!({ "id": "", "length": 1, "parts": 1 }),
            json!({ "id": "a/b", "length": 1, "parts": 1 }),
            json!({ "id": 7, "length": 1, "parts": 1 }),
            json!({ "id": "t", "length": 0, "parts": 1 }),
            json!({ "id": "t", "length": 5, "parts": 0 }),
            json!({ "id": "t", "length": 5, "parts": 6 }),
            json!({ "id": "t", "length": MAX_TRANSFER_UNITS + 1, "parts": 1 }),
            json!({ "id": "t", "length": 1.5, "parts": 1 }),
            json!({ "id": "t", "length": "5", "parts": 1 }),
        ] {
            let fields = json!({ "payloadTransfer": bad });
            let err = gate_envelope(&invoke_with("deleteRows", fields), BOUND).unwrap_err();
            assert!(err.contains("ERR_NATIVE_ENVELOPE_MALFORMED"), "{bad}: {err}");
        }
    }

    #[test]
    fn message_keys_normalise_ints_and_strings_and_refuse_floats() {
        assert_eq!(
            message_key_of(&serde_json::json!("rpc_9")),
            Some(MessageKey::Str("rpc_9".into()))
        );
        assert_eq!(message_key_of(&serde_json::json!(7)), Some(MessageKey::UInt(7)));
        assert_eq!(message_key_of(&serde_json::json!(-3)), Some(MessageKey::Int(-3)));
        assert_eq!(message_key_of(&serde_json::json!(1.5)), None);
        assert_eq!(message_key_of(&serde_json::json!(null)), None);
        assert_eq!(message_key_of(&serde_json::json!({})), None);

        // JS safe-integer boundary: beyond ±(2^53 − 1) the sidecar's echo
        // rounds through JS number semantics and the response could never
        // route back — accepting the id would strand its own request.
        assert_eq!(
            message_key_of(&serde_json::json!(9_007_199_254_740_991u64)),
            Some(MessageKey::UInt(JS_MAX_SAFE_INTEGER))
        );
        assert_eq!(message_key_of(&serde_json::json!(9_007_199_254_740_992u64)), None);
        assert_eq!(message_key_of(&serde_json::json!(u64::MAX)), None);
        assert_eq!(
            message_key_of(&serde_json::json!(-9_007_199_254_740_991i64)),
            Some(MessageKey::Int(-(JS_MAX_SAFE_INTEGER as i64)))
        );
        assert_eq!(message_key_of(&serde_json::json!(-9_007_199_254_740_992i64)), None);
        assert_eq!(message_key_of(&serde_json::json!(i64::MIN)), None);
    }

    // -- routing + crash fanout --------------------------------------------

    fn core_with_pending(ids: &[&str]) -> (Arc<SidecarCore>, Vec<mpsc::Receiver<RpcOutcome>>) {
        // No writer queue: these tests never write frames (submit against a
        // taken writer_tx is itself one of the covered failure paths).
        let core = Arc::new(SidecarCore {
            bound_path: BOUND.to_string(),
            identity: None,
            process: None,
            pending: Mutex::new(HashMap::new()),
            writer_tx: Mutex::new(None),
            dead: Mutex::new(None),
            parked: Mutex::new(Some(HashMap::new())),
            exporting: Mutex::new(HashMap::new()),
            unsettled_exports: Arc::default(),
        });
        let mut receivers = Vec::new();
        for id in ids {
            let (tx, rx) = mpsc::channel();
            core.pending
                .lock()
                .unwrap()
                .insert(MessageKey::Str(id.to_string()), Responder::Blocking(tx));
            receivers.push(rx);
        }
        (core, receivers)
    }

    fn response_frame(message_id: &str) -> Vec<u8> {
        let payload = serde_json::json!({
            "channel": "rpc",
            "content": { "kind": "response", "messageId": message_id, "success": true, "data": true }
        })
        .to_string();
        let mut out = Vec::new();
        write_frame(&mut out, payload.as_bytes()).unwrap();
        out
    }

    /// Simulated sidecar death: one routed response, then EOF. The routed
    /// request resolves with the verbatim payload; every OTHER pending
    /// request is fanned out with a structured error — none hang.
    #[test]
    fn crash_fanout_resolves_every_pending_request() {
        let (core, receivers) = core_with_pending(&["a", "b", "c"]);
        let mut stream = Cursor::new(response_frame("a"));
        assert_eq!(pump_frames(&mut stream, &core), LoopEnd::Eof);
        core.fail_all("ERR_NATIVE_SIDECAR_EXITED: the native sidecar closed its pipe (exit code 1)");

        let a = receivers[0].try_recv().expect("a resolved").expect("a ok");
        assert!(a.contains("\"messageId\":\"a\""), "verbatim payload: {a}");
        for rx in &receivers[1..] {
            let err = rx.try_recv().expect("resolved, not hung").unwrap_err();
            assert!(err.contains("ERR_NATIVE_SIDECAR_EXITED"), "{err}");
        }
        assert!(core.pending.lock().unwrap().is_empty());

        // After death the core refuses new submissions with the same reason.
        let err = core
            .submit(MessageKey::Str("late".into()), "{}")
            .unwrap_err();
        assert!(err.contains("ERR_NATIVE_SIDECAR_EXITED"), "{err}");
    }

    /// A desync mid-stream stops the loop dead: the well-formed frame queued
    /// BEHIND the garbage header must not be delivered (the anti-regression
    /// for the eat-everything/keep-going class), and fanout resolves its
    /// pending entry with an error instead.
    #[test]
    fn desync_stops_routing_and_fanout_covers_the_rest() {
        let (core, receivers) = core_with_pending(&["x"]);
        let mut bytes = 0x8000_0000u32.to_be_bytes().to_vec(); // the signed trap
        bytes.extend_from_slice(&response_frame("x"));
        let end = pump_frames(&mut Cursor::new(bytes), &core);
        assert_eq!(end, LoopEnd::Desync { declared: 0x8000_0000 });
        assert!(
            receivers[0].try_recv().is_err(),
            "the frame behind the desync must NOT have been delivered"
        );
        core.fail_all("ERR_NATIVE_FRAME_DESYNC: unrecoverable");
        let err = receivers[0].try_recv().unwrap().unwrap_err();
        assert!(err.contains("ERR_NATIVE_FRAME_DESYNC"), "{err}");
    }

    /// Unroutable frames — messageId null (the sidecar's transport-level
    /// error frames), an unknown id, or garbage — are logged and skipped;
    /// they neither crash the loop nor consume anyone's pending entry.
    #[test]
    fn unroutable_frames_are_logged_not_fatal() {
        let (core, receivers) = core_with_pending(&["keep"]);
        let mut stream = Vec::new();
        let null_id = serde_json::json!({
            "channel": "rpc",
            "content": { "kind": "response", "messageId": null, "success": false,
                          "error": { "code": "ERR_NATIVE_FRAME_TOO_LARGE" } }
        })
        .to_string();
        write_frame(&mut stream, null_id.as_bytes()).unwrap();
        write_frame(&mut stream, b"not json").unwrap();
        stream.extend_from_slice(&response_frame("nobody-waits-for-this"));
        stream.extend_from_slice(&response_frame("keep"));
        assert_eq!(pump_frames(&mut Cursor::new(stream), &core), LoopEnd::Eof);
        let kept = receivers[0].try_recv().expect("still routed").expect("ok");
        assert!(kept.contains("\"messageId\":\"keep\""));
    }

    #[test]
    fn duplicate_message_ids_are_refused_without_orphaning_the_first() {
        let (core, receivers) = core_with_pending(&["dup"]);
        let err = core
            .submit(MessageKey::Str("dup".into()), "{}")
            .unwrap_err();
        assert!(err.contains("ERR_NATIVE_DUPLICATE_MESSAGE_ID"), "{err}");
        // The first caller's entry is still live and still resolvable.
        let mut stream = Cursor::new(response_frame("dup"));
        pump_frames(&mut stream, &core);
        assert!(receivers[0].try_recv().unwrap().is_ok());
    }

    /// The reviewer's long-query-plus-big-envelope attack, end to end: a
    /// child that never reads stdin wedges the writer thread inside a
    /// `write_all` once the ~64 KiB pipe buffer fills. Both review
    /// properties must hold: (a) shutdown completes within the force-kill
    /// window without the writer's cooperation, and (b) no `submit` call
    /// ever parks on pipe state — the bounded queue pushes back fast.
    #[cfg(unix)]
    #[test]
    fn wedged_writer_never_parks_submit_and_shutdown_stays_bounded() {
        let child = Command::new("/bin/sleep")
            .arg("60")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn a stdin-ignoring child");
        let (core, child) = wire_child(child, BOUND, None).expect("wire");

        // 256 KiB frames: the first wedges the writer against the full pipe,
        // the queue absorbs up to WRITE_QUEUE_CAP more, then try_send fails.
        let big = "x".repeat(256 * 1024);
        let mut receivers = Vec::new();
        let mut backpressure_seen = false;
        for i in 0..(WRITE_QUEUE_CAP + 4) as u64 {
            let started = Instant::now();
            match core.submit(MessageKey::UInt(i), &big) {
                Ok(rx) => receivers.push(rx),
                Err(e) => {
                    assert!(e.contains("ERR_NATIVE_WRITE_BACKPRESSURE"), "{e}");
                    backpressure_seen = true;
                }
            }
            assert!(
                started.elapsed() < Duration::from_millis(500),
                "submit #{i} parked on a wedged pipe"
            );
            // Give the writer a beat to pick up the first frame and wedge.
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(backpressure_seen, "the bounded queue never pushed back");

        // Shutdown with the writer wedged mid-write: bounded by grace +
        // SIGKILL (which collapses the pipe and unblocks the writer), never
        // by the writer volunteering. This is the exact path RunEvent::Exit
        // runs on the main thread.
        let handle = SidecarHandle::unclaimed(Arc::clone(&core), Arc::clone(&child));
        let started = Instant::now();
        shutdown_handle(handle, "ERR_NATIVE_SIDECAR_EXITED: closed by native_close");
        let elapsed = started.elapsed();
        assert!(
            elapsed < SHUTDOWN_WAIT + Duration::from_secs(2),
            "shutdown took {elapsed:?} — the force-kill guarantee is broken"
        );
        // Crash-fanout intact: every accepted request resolved, none hang.
        for (i, rx) in receivers.iter().enumerate() {
            let outcome = rx
                .recv_timeout(Duration::from_secs(2))
                .unwrap_or_else(|_| panic!("pending #{i} hung"));
            let err = outcome.expect_err("no response can exist");
            assert!(err.contains("ERR_NATIVE_SIDECAR_EXITED"), "{err}");
        }
        // Reaped, not zombied (status cached by the shutdown's wait).
        assert!(child.lock().unwrap().try_wait().expect("wait").is_some());
    }

    /// The hostile half-close interleave: the child closes ONLY its stdin
    /// read end (`exec 0<&-`) but keeps stdout open and stays alive, so the
    /// next write EPIPEs while the reader never sees an EOF — the reader-side
    /// fanout can never fire. The WRITER must total the fanout itself: every
    /// accepted request resolves with a structured error, with NO close call.
    #[cfg(unix)]
    #[test]
    fn writer_pipe_error_with_live_child_fails_all_pending() {
        let child = Command::new("/bin/sh")
            .arg("-c")
            .arg("exec 0<&-; sleep 60")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn a half-closing child");
        // Let the shell's `exec 0<&-` land first: a frame written BEFORE the
        // close would sit in the pipe buffer without an EPIPE and defeat the
        // interleave this test exists to pin.
        std::thread::sleep(Duration::from_millis(300));
        let (core, child) = wire_child(child, BOUND, None).expect("wire");

        let mut receivers = Vec::new();
        for i in 0..3u64 {
            match core.submit(MessageKey::UInt(i), r#"{"probe":true}"#) {
                Ok(rx) => receivers.push(rx),
                // A submit that lands after the writer's fanout is refused
                // with the recorded reason — also a resolution, not a park.
                Err(e) => assert!(e.contains("ERR_NATIVE_SIDECAR_EXITED"), "{e}"),
            }
        }
        assert!(!receivers.is_empty(), "at least one submit must have been accepted");
        for (i, rx) in receivers.iter().enumerate() {
            let outcome = rx
                .recv_timeout(Duration::from_secs(3))
                .unwrap_or_else(|_| panic!("pending #{i} parked — the writer fanout is missing"));
            let err = outcome.expect_err("no response can exist");
            assert!(err.contains("ERR_NATIVE_SIDECAR_EXITED"), "{err}");
        }
        // The fanout came from the WRITER: the child is still alive with its
        // stdout open, so no reader-side EOF can have fired.
        assert!(
            child.lock().unwrap().try_wait().expect("try_wait").is_none(),
            "child died — this run did not exercise the half-close interleave"
        );
        assert!(core.dead.lock().unwrap().is_some());
        // Cleanup without waiting out the 60 s sleep.
        {
            let mut child = child.lock().unwrap();
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    // -- N-sidecar registry: DbId is the routing authority ------------------

    const BOUND_A: &str = "/Users/u/db/alpha.sqlite";
    const BOUND_B: &str = "/Users/u/db/beta.sqlite";

    /// Plays the sidecar for exactly ONE request: takes the frame the shell
    /// enqueued and echoes its messageId back with the ANSWERING core's bound
    /// path as the response data — that path is what proves which sidecar the
    /// envelope actually reached. Hands the queue receiver back so the caller
    /// can go on asserting that nothing further was ever enqueued.
    fn answer_once(
        core: Arc<SidecarCore>,
        rx: mpsc::Receiver<Vec<u8>>,
    ) -> std::thread::JoinHandle<mpsc::Receiver<Vec<u8>>> {
        std::thread::spawn(move || {
            let raw = rx.recv().expect("a frame must be enqueued");
            let env: serde_json::Value = serde_json::from_slice(&raw).expect("envelope parses");
            let reply = serde_json::json!({
                "channel": "rpc",
                "content": {
                    "kind": "response",
                    "messageId": env.pointer("/content/messageId").expect("id").clone(),
                    "success": true,
                    "data": { "answeredBy": core.bound_path }
                }
            })
            .to_string();
            route_payload(&core, reply.into_bytes());
            rx
        })
    }

    /// THE cross-talk test. The dangerous class is the PATH-LESS envelope
    /// (`runQuery`, mutations, undo) — it carries no `config.path`, so before
    /// the DbId existed it passed the gate and ran against whichever sidecar
    /// happened to be "current". Routing must now come from the DbId alone:
    /// DB-A's statement reaches A's sidecar and B's queue stays empty.
    #[test]
    fn an_envelope_for_one_db_never_reaches_another_sidecar() {
        let manager = NativeSidecar::default();
        let (id_a, core_a, rx_a) = fake_entry(&manager, BOUND_A);
        let (id_b, core_b, rx_b) = fake_entry(&manager, BOUND_B);
        assert_ne!(id_a, id_b, "every open gets its own id");

        let responder = answer_once(Arc::clone(&core_a), rx_a);
        let out = rpc_inner(&manager, &id_a, &invoke("runQuery", serde_json::json!(["SELECT 1"])))
            .expect("DB-A's own sidecar answers");
        let rx_a = responder.join().expect("responder thread");
        assert!(out.contains(BOUND_A), "answered by the wrong sidecar: {out}");
        assert!(!out.contains(BOUND_B), "{out}");
        assert!(
            rx_b.try_recv().is_err(),
            "DB-B's sidecar received a frame it was never addressed"
        );
        assert!(core_b.pending.lock().unwrap().is_empty());

        // The mirror image, so neither direction is an accident of ordering.
        let responder = answer_once(Arc::clone(&core_b), rx_b);
        let out = rpc_inner(&manager, &id_b, &invoke("runQuery", serde_json::json!(["SELECT 2"])))
            .expect("DB-B's own sidecar answers");
        let rx_b = responder.join().expect("responder thread");
        assert!(out.contains(BOUND_B) && !out.contains(BOUND_A), "{out}");
        assert!(rx_a.try_recv().is_err(), "DB-A's sidecar received DB-B's traffic");
        assert!(core_a.pending.lock().unwrap().is_empty());
        // Exactly one frame per round trip: each queue is empty again, so no
        // envelope was duplicated onto a second sidecar behind the response.
        assert!(rx_b.try_recv().is_err());

        close_all_inner(&manager, "test over");
    }

    /// Unknown, malformed, and already-closed ids are ONE structured refusal —
    /// deliberately indistinguishable, so the webview learns nothing from the
    /// difference — and never a fallback onto a live sidecar. The DB's own
    /// PATH is in the bogus set: ids are shell-issued tokens, not paths.
    #[test]
    fn an_unknown_or_closed_db_id_is_refused_and_never_retargets() {
        let manager = NativeSidecar::default();
        let (id_a, core_a, rx_a) = fake_entry(&manager, BOUND_A);
        let envelope = invoke("runQuery", serde_json::json!(["SELECT 1"]));

        for bogus in [
            "",
            "db_",
            "db_999",
            "DB_0",
            " db_0",
            "db_0 ",
            BOUND_A,
            "../db_0",
            "0",
            "db_0\u{0}",
        ] {
            // Resolution first, deliberately: it is the same call the two
            // export commands make, and it fails FAST. A resolver that fell
            // back to another sidecar would make the rpc below hang on a
            // response nobody will send, so the fast assertion is what keeps
            // that regression a clean failure instead of a wedged suite.
            assert!(core_for(&manager, bogus).is_err(), "{bogus:?}");
            let err = rpc_inner(&manager, bogus, &envelope).unwrap_err();
            assert!(err.contains("ERR_NATIVE_UNKNOWN_DB"), "{bogus:?}: {err}");
        }
        assert!(
            rx_a.try_recv().is_err(),
            "a refused id must not have framed anything toward the live sidecar"
        );
        assert!(core_a.pending.lock().unwrap().is_empty());

        // A CLOSED id is refused the same way — the survivor does not inherit
        // the closed database's traffic.
        let (id_b, _core_b, rx_b) = fake_entry(&manager, BOUND_B);
        close_inner(&manager, &id_a, "closed by test").expect("close the live id");
        assert!(core_for(&manager, &id_a).is_err(), "a closed id must not resolve");
        let err = rpc_inner(&manager, &id_a, &envelope).unwrap_err();
        assert!(err.contains("ERR_NATIVE_UNKNOWN_DB"), "{err}");
        assert!(
            rx_b.try_recv().is_err(),
            "the surviving sidecar received the closed database's traffic"
        );

        // Closing twice, or closing an id that never existed, closes NOBODY.
        assert!(close_inner(&manager, &id_a, "again").is_err());
        assert!(close_inner(&manager, "db_nope", "nobody").is_err());
        assert!(open_ids(&manager).contains(&id_b));
        close_all_inner(&manager, "test over");
    }

    /// Layer 3's path check is unchanged — but it is now evaluated against the
    /// bound path of the sidecar the DbId resolved to, so an envelope
    /// submitted for DB-A that names DB-B's file is a retarget attempt.
    #[test]
    fn path_authority_is_evaluated_against_the_id_resolved_sidecar() {
        let manager = NativeSidecar::default();
        let (id_a, core_a, rx_a) = fake_entry(&manager, BOUND_A);
        let (id_b, core_b, rx_b) = fake_entry(&manager, BOUND_B);
        let cross = invoke(
            "initializeDatabase",
            serde_json::json!(["beta", { "path": BOUND_B, "readOnlyMode": false }]),
        );

        let err = rpc_inner(&manager, &id_a, &cross).unwrap_err();
        assert!(err.contains("ERR_NATIVE_PATH_MISMATCH"), "{err}");
        assert!(
            rx_a.try_recv().is_err() && rx_b.try_recv().is_err(),
            "a refused envelope must never be framed toward any sidecar"
        );
        assert!(core_a.pending.lock().unwrap().is_empty());
        assert!(core_b.pending.lock().unwrap().is_empty());

        // The very same envelope under B's own id passes and reaches B.
        let responder = answer_once(Arc::clone(&core_b), rx_b);
        let out = rpc_inner(&manager, &id_b, &cross).expect("B may open B");
        let rx_b = responder.join().expect("responder thread");
        assert!(out.contains(BOUND_B), "{out}");
        assert!(rx_a.try_recv().is_err() && rx_b.try_recv().is_err());
        close_all_inner(&manager, "test over");
    }

    /// Closing one database shuts down exactly its sidecar: its in-flight
    /// requests are fanned out (never hung), and every other database keeps
    /// serving a full round trip.
    #[test]
    fn closing_one_db_leaves_the_others_serving() {
        let manager = NativeSidecar::default();
        let (id_a, core_a, _rx_a) = fake_entry(&manager, BOUND_A);
        let (id_b, core_b, rx_b) = fake_entry(&manager, BOUND_B);

        let inflight = core_a
            .submit(MessageKey::Str("inflight".into()), r#"{"probe":1}"#)
            .expect("submit against the live sidecar");
        close_inner(&manager, &id_a, "ERR_NATIVE_SIDECAR_EXITED: closed by native_close")
            .expect("close A");
        let err = inflight
            .recv_timeout(Duration::from_secs(2))
            .expect("A's pending request must be fanned out, not hung")
            .unwrap_err();
        assert!(err.contains("ERR_NATIVE_SIDECAR_EXITED"), "{err}");
        assert!(core_a.dead.lock().unwrap().is_some());

        assert!(core_b.dead.lock().unwrap().is_none(), "B must be untouched");
        let responder = answer_once(Arc::clone(&core_b), rx_b);
        let out = rpc_inner(&manager, &id_b, &invoke("fetchSchema", serde_json::json!([])))
            .expect("B still serves");
        responder.join().expect("responder thread");
        assert!(out.contains(BOUND_B), "{out}");
        assert_eq!(open_ids(&manager).len(), 1);
        close_all_inner(&manager, "test over");
    }

    /// App exit closes EVERY sidecar, each under the same bounded grace +
    /// force-kill discipline the single-sidecar shutdown had — and the
    /// AGGREGATE cost is one grace period, not N of them. THREE children that
    /// ignore stdin EOF entirely are the discriminator: reaped serially they
    /// would cost 3 × SHUTDOWN_WAIT (and 16 tabs of them would freeze the
    /// quit for half a minute); reaped concurrently the grace periods overlap.
    #[cfg(unix)]
    #[test]
    fn exit_closes_every_sidecar_within_one_aggregate_grace_period() {
        let manager = NativeSidecar::default();
        let (_id_a, core_a, _rx_a) = fake_entry(&manager, BOUND_A);
        let (_id_b, core_b, _rx_b) = fake_entry(&manager, BOUND_B);

        let mut stubborn = Vec::new();
        for i in 0..3 {
            let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(WRITE_QUEUE_CAP);
            let core = Arc::new(SidecarCore::new(format!("/Users/u/db/stubborn-{i}.sqlite"), None, tx));
            let child = Arc::new(Mutex::new(
                Command::new("/bin/sleep")
                    .arg("30")
                    .spawn()
                    .expect("spawn a stubborn child"),
            ));
            register_sidecar(
                &manager,
                SidecarHandle::unclaimed(Arc::clone(&core), Arc::clone(&child)),
            )
            .expect("register");
            stubborn.push((core, child, rx));
        }
        assert_eq!(open_ids(&manager).len(), 5);

        let started = Instant::now();
        close_all_inner(&manager, "ERR_NATIVE_SIDECAR_EXITED: the application is exiting");
        let elapsed = started.elapsed();

        assert!(open_ids(&manager).is_empty(), "registry must be empty");
        let all_cores: Vec<&Arc<SidecarCore>> = [&core_a, &core_b]
            .into_iter()
            .chain(stubborn.iter().map(|(core, _, _)| core))
            .collect();
        for (i, core) in all_cores.iter().enumerate() {
            let dead = core.dead.lock().unwrap();
            let reason = dead.as_ref().unwrap_or_else(|| panic!("sidecar #{i} not failed out"));
            assert!(reason.contains("the application is exiting"), "{reason}");
        }
        for (i, (_core, child, _rx)) in stubborn.iter().enumerate() {
            assert!(
                child.lock().unwrap().try_wait().expect("wait").is_some(),
                "stubborn child #{i} was not reaped"
            );
        }
        // ONE grace period plus slack — NOT 3 × SHUTDOWN_WAIT, which is what a
        // serial close-all costs and what this bound exists to forbid.
        assert!(
            elapsed < SHUTDOWN_WAIT + Duration::from_secs(2),
            "close-all took {elapsed:?} — the reaps are not overlapping (serial would be {:?})",
            SHUTDOWN_WAIT * 3
        );
    }

    /// The orphan backstop that ADD semantics removed: a page-generation
    /// change (reload, devtools reload, navigation, content-process restart)
    /// throws away every DbId the host held, so nothing could ever close those
    /// sidecars again. The shell reaps them itself when the old page goes.
    #[test]
    fn a_page_reload_reaps_the_sidecars_no_page_can_name_any_more() {
        let manager = NativeSidecar::default();
        let (id_a, core_a, _rx_a) = fake_entry(&manager, BOUND_A);
        let (_id_b, core_b, _rx_b) = fake_entry(&manager, BOUND_B);

        let reaper =
            reap_orphaned_sidecars(&manager, "reloaded").expect("there was something to reap");
        // The DRAIN is synchronous: the registry is already empty when the new
        // page's first script runs, so no stale id can be addressed even while
        // the reaping is still in flight.
        assert!(open_ids(&manager).is_empty());
        let err = rpc_inner(&manager, &id_a, &invoke("runQuery", serde_json::json!(["SELECT 1"])))
            .unwrap_err();
        assert!(err.contains("ERR_NATIVE_UNKNOWN_DB"), "{err}");

        // The REAPING is detached — this join belongs to the test; the call
        // site drops the handle on purpose.
        reaper.join().expect("reaper thread");
        for (i, core) in [&core_a, &core_b].iter().enumerate() {
            assert!(core.dead.lock().unwrap().is_some(), "sidecar #{i} was not reaped");
        }

        // A reload is not a shutdown: the registry stays usable for the new page.
        let (id_c, _core_c, _rx_c) = fake_entry(&manager, BOUND_A);
        assert!(core_for(&manager, &id_c).is_ok());
        close_all_inner(&manager, "test over");

        // First load has nothing to reap — the common case is a no-op.
        assert!(reap_orphaned_sidecars(&NativeSidecar::default(), "first load").is_none());
    }

    /// The terminal drain latches the registry shut, so an open that was
    /// already past it — `native_open` holds `open_serial` across a spawn and
    /// a ≤10 s handshake — cannot insert a live child into the emptied map at
    /// app exit, where nothing would be left to reap it.
    #[cfg(unix)]
    #[test]
    fn a_terminal_close_all_latches_the_registry_shut() {
        let manager = NativeSidecar::default();
        let (_id, _core, _rx) = fake_entry(&manager, BOUND_A);
        close_all_inner(&manager, "ERR_NATIVE_SIDECAR_EXITED: the application is exiting");
        assert!(open_ids(&manager).is_empty());

        let err = assert_capacity(&manager).unwrap_err();
        assert!(err.contains("ERR_NATIVE_SHUTTING_DOWN"), "{err}");

        // A sidecar that finished launching after the drain: refused AND
        // reaped, never inserted and never dropped-while-alive.
        let (tx, _rx) = mpsc::sync_channel::<Vec<u8>>(WRITE_QUEUE_CAP);
        let core = Arc::new(SidecarCore::new(BOUND_B.to_string(), None, tx));
        let child = Arc::new(Mutex::new(
            Command::new("/bin/sleep")
                .arg("30")
                .spawn()
                .expect("spawn a late child"),
        ));
        let err = register_sidecar(
            &manager,
            SidecarHandle::unclaimed(Arc::clone(&core), Arc::clone(&child)),
        )
        .unwrap_err();
        assert!(err.contains("ERR_NATIVE_SHUTTING_DOWN"), "{err}");
        assert!(open_ids(&manager).is_empty(), "nothing may enter a latched registry");
        assert!(core.dead.lock().unwrap().is_some());
        assert!(
            child.lock().unwrap().try_wait().expect("wait").is_some(),
            "the late child must be reaped, not leaked"
        );
    }

    /// The registry cannot be grown without bound. A compromised webview can
    /// re-open an ALREADY-allowlisted path as often as it likes, and each open
    /// is a process — the replace-the-one-sidecar semantics used to bound that
    /// implicitly, so the cap replaces the bound the registry removes.
    #[test]
    fn the_registry_refuses_to_grow_past_the_open_cap() {
        let manager = NativeSidecar::default();
        let mut entries = Vec::new();
        for _ in 0..MAX_NATIVE_SIDECARS {
            entries.push(fake_entry(&manager, BOUND_A));
        }
        assert_eq!(open_ids(&manager).len(), MAX_NATIVE_SIDECARS);

        // `open_inner` checks this BEFORE spawning, so a refusal never leaves
        // a child to reap…
        let err = assert_capacity(&manager).unwrap_err();
        assert!(err.contains("ERR_NATIVE_TOO_MANY_DATABASES"), "{err}");

        // …and the registration itself re-checks and shuts the handle down
        // rather than leaking a live child if one ever got that far.
        let (tx, _rx) = mpsc::sync_channel::<Vec<u8>>(WRITE_QUEUE_CAP);
        let core = Arc::new(SidecarCore::new(BOUND_B.to_string(), None, tx));
        let child = Arc::new(Mutex::new(placeholder_child()));
        let err = register_sidecar(
            &manager,
            SidecarHandle::unclaimed(Arc::clone(&core), Arc::clone(&child)),
        )
        .unwrap_err();
        assert!(err.contains("ERR_NATIVE_TOO_MANY_DATABASES"), "{err}");
        assert!(core.dead.lock().unwrap().is_some(), "the refused handle must be shut down");
        assert!(child.lock().unwrap().try_wait().expect("wait").is_some());
        assert_eq!(open_ids(&manager).len(), MAX_NATIVE_SIDECARS);
        close_all_inner(&manager, "test over");
    }

    /// DbIds are opaque shell-issued tokens: monotonic, unique, and never
    /// derived from the database's path — the same file opened twice is two
    /// independent entries with two different ids.
    #[test]
    fn db_ids_are_opaque_shell_issued_tokens() {
        let first = next_db_id();
        let second = next_db_id();
        assert_ne!(first, second);
        for id in [&first, &second] {
            assert!(id.starts_with("db_"), "{id}");
            assert!(
                id["db_".len()..].chars().all(|c| c.is_ascii_digit()),
                "{id} must be a bare counter token"
            );
        }

        let manager = NativeSidecar::default();
        let (id1, _c1, _rx1) = fake_entry(&manager, BOUND_A);
        let (id2, _c2, _rx2) = fake_entry(&manager, BOUND_A);
        assert_ne!(id1, id2, "the same path twice must not collide onto one entry");
        assert!(!id1.contains(BOUND_A) && !id2.contains(BOUND_A));
        assert_eq!(open_ids(&manager).len(), 2);
        close_all_inner(&manager, "test over");
    }

    /// Single-database behaviour is unchanged with exactly one entry: the
    /// round trip works, and the id the shell issued is the only one that
    /// reaches it (there is no implicit "the current sidecar" any more).
    #[test]
    fn one_open_database_behaves_exactly_as_before() {
        let manager = NativeSidecar::default();
        let (id, core, rx) = fake_entry(&manager, BOUND_A);
        assert_eq!(open_ids(&manager).len(), 1);

        let responder = answer_once(Arc::clone(&core), rx);
        let out = rpc_inner(&manager, &id, &invoke("fetchSchema", serde_json::json!([])))
            .expect("the single sidecar answers");
        let rx = responder.join().expect("responder thread");
        assert!(out.contains(BOUND_A), "{out}");

        // Layer 3 still pins initializeDatabase to that sidecar's bound path.
        let err = rpc_inner(
            &manager,
            &id,
            &invoke("initializeDatabase", serde_json::json!(["x", { "path": "/etc/passwd" }])),
        )
        .unwrap_err();
        assert!(err.contains("ERR_NATIVE_PATH_MISMATCH"), "{err}");
        assert!(rx.try_recv().is_err());

        close_all_inner(&manager, "test over");
        assert!(open_ids(&manager).is_empty());
        assert!(core.dead.lock().unwrap().is_some());
    }

    // -- layer 1 -----------------------------------------------------------

    fn scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "sqx-native-test-{}-{tag}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn layer1_refuses_paths_the_user_never_picked() {
        let allowlist = crate::SessionAllowlist::default();
        let err = resolve_bound_path(&allowlist, Path::new("/etc/passwd")).unwrap_err();
        assert!(err.contains("ERR_NATIVE_PATH_NOT_ALLOWED"), "{err}");
        assert!(err.contains("not allowlisted"), "{err}");
    }

    #[test]
    fn layer1_binds_allowlisted_paths_to_their_canonical_form() {
        let dir = scratch("layer1-ok");
        let db = dir.join("picked.db");
        fs::write(&db, b"").unwrap();
        let allowlist = crate::SessionAllowlist::default();
        crate::allowlist_insert_for_tests(&allowlist, db.clone());
        let bound = resolve_bound_path(&allowlist, &db).unwrap();
        assert_eq!(bound, fs::canonicalize(&db).unwrap());
        // std::env::temp_dir on macOS goes through /var → /private/var, so
        // this genuinely exercises directory-level canonicalisation.
        fs::remove_dir_all(&dir).unwrap();
    }

    /// A final-component symlink must be refused even when its PATH is
    /// allowlisted: an rw sidecar would write through it to a file the user
    /// never picked, which the shell's own save path never does.
    #[cfg(unix)]
    #[test]
    fn layer1_refuses_a_final_component_symlink() {
        use std::os::unix::fs::symlink;
        let dir = scratch("layer1-symlink");
        let victim = dir.join("victim.db");
        fs::write(&victim, b"").unwrap();
        let link = dir.join("innocent.db");
        symlink(&victim, &link).unwrap();
        let allowlist = crate::SessionAllowlist::default();
        crate::allowlist_insert_for_tests(&allowlist, link.clone());
        let err = resolve_bound_path(&allowlist, &link).unwrap_err();
        assert!(err.contains("symlink"), "{err}");
        fs::remove_dir_all(&dir).unwrap();
    }

    // -- file identity: external replacement --------------------------------

    /// The whole point of comparing device+inode and NOTHING else: an ordinary
    /// external write (DML, a checkpoint, VACUUM) keeps the inode, so it must
    /// not retire the connection; a rename over the path or a delete must.
    #[test]
    fn file_identity_survives_in_place_writes_and_catches_replacement() {
        use std::io::Write;
        let dir = scratch("identity");
        let db = dir.join("live.db");
        fs::write(&db, b"SQLite format 3\0").unwrap();
        let opened = FileIdentity::of(&db).unwrap();

        // In-place growth: size and mtime move, the identity does not.
        let mut file = fs::OpenOptions::new().append(true).open(&db).unwrap();
        file.write_all(&[0u8; 4096]).unwrap();
        drop(file);
        assert_eq!(FileIdentity::of(&db).unwrap(), opened);

        // An atomic rename over the path is a different file.
        let replacement = dir.join("replacement.db");
        fs::write(&replacement, b"SQLite format 3\0other").unwrap();
        fs::rename(&replacement, &db).unwrap();
        assert_ne!(FileIdentity::of(&db).unwrap(), opened);

        // Deleted: no identity at all, never a match.
        fs::remove_file(&db).unwrap();
        assert!(FileIdentity::of(&db).is_err());
        // A directory planted at the path is refused as not-a-file.
        fs::create_dir(&db).unwrap();
        assert!(FileIdentity::of(&db).unwrap_err().contains("not a regular file"));
        fs::remove_dir_all(&dir).unwrap();
    }

    /// The gate itself: a pinned sidecar keeps answering across an in-place
    /// write, and is refused — BEFORE its queue sees the envelope — once the
    /// file at its bound path is a different inode. The refusal is the
    /// structured `ERR_NATIVE_FILE_CHANGED` the page retires on.
    #[test]
    fn a_replaced_file_is_refused_before_the_sidecar_sees_the_envelope() {
        use std::io::Write;
        let dir = scratch("identity-gate");
        let db = dir.join("bound.db");
        fs::write(&db, b"SQLite format 3\0").unwrap();
        let bound = fs::canonicalize(&db).unwrap();
        let bound_str = bound.to_str().unwrap().to_string();
        let manager = NativeSidecar::default();
        let (id, core, rx) =
            try_fake_entry_pinned(&manager, &bound_str, FileIdentity::of(&bound).unwrap())
                .expect("register");

        // Ordinary external write: still the same file, still answered.
        let mut file = fs::OpenOptions::new().append(true).open(&bound).unwrap();
        file.write_all(&[0u8; 512]).unwrap();
        drop(file);
        let responder = answer_once(Arc::clone(&core), rx);
        let out = rpc_inner(&manager, &id, &invoke("runQuery", serde_json::json!(["SELECT 1"])))
            .expect("an in-place write is not a replacement");
        let rx = responder.join().expect("responder thread");
        let response: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(response["content"]["data"]["answeredBy"], bound_str);

        // Replacement: refused at the gate, nothing enqueued, nothing pending.
        let replacement = dir.join("replacement.db");
        fs::write(&replacement, b"SQLite format 3\0other").unwrap();
        fs::rename(&replacement, &bound).unwrap();
        let err = rpc_inner(&manager, &id, &invoke("runQuery", serde_json::json!(["COMMIT"])))
            .unwrap_err();
        assert!(err.starts_with("ERR_NATIVE_FILE_CHANGED:"), "{err}");
        assert!(err.contains("replaced, moved, or deleted"), "{err}");
        assert!(rx.try_recv().is_err(), "the refused envelope must never reach the sidecar");
        assert!(core.pending.lock().unwrap().is_empty());

        // Deleted: same refusal, naming the stat failure.
        fs::remove_file(&bound).unwrap();
        let err = rpc_inner(&manager, &id, &invoke("fetchSchema", serde_json::json!([])))
            .unwrap_err();
        assert!(err.starts_with("ERR_NATIVE_FILE_CHANGED:"), "{err}");
        assert!(rx.try_recv().is_err());

        close_all_inner(&manager, "test over");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// A replacement that lands WHILE the sidecar is executing is reported
    /// instead of the sidecar's answer: the post-check makes the refusal win
    /// over a stale success (a COMMIT that went to the orphaned inode).
    #[test]
    fn a_replacement_during_the_statement_fails_the_answer() {
        let dir = scratch("identity-post");
        let db = dir.join("bound.db");
        fs::write(&db, b"SQLite format 3\0").unwrap();
        let bound = fs::canonicalize(&db).unwrap();
        let bound_str = bound.to_str().unwrap().to_string();
        let manager = NativeSidecar::default();
        let (id, core, rx) =
            try_fake_entry_pinned(&manager, &bound_str, FileIdentity::of(&bound).unwrap())
                .expect("register");

        // The responder replaces the file, THEN answers success.
        let replace_then_answer = {
            let core = Arc::clone(&core);
            let bound = bound.clone();
            let replacement = dir.join("replacement.db");
            std::thread::spawn(move || {
                let raw = rx.recv().expect("a frame must be enqueued");
                let env: serde_json::Value = serde_json::from_slice(&raw).expect("envelope parses");
                fs::write(&replacement, b"SQLite format 3\0other").unwrap();
                fs::rename(&replacement, &bound).unwrap();
                let reply = serde_json::json!({
                    "channel": "rpc",
                    "content": {
                        "kind": "response",
                        "messageId": env.pointer("/content/messageId").expect("id").clone(),
                        "success": true,
                        "data": { "committed": true }
                    }
                })
                .to_string();
                route_payload(&core, reply.into_bytes());
            })
        };
        let err = rpc_inner(&manager, &id, &invoke("runQuery", serde_json::json!(["COMMIT"])))
            .unwrap_err();
        replace_then_answer.join().expect("responder thread");
        assert!(err.starts_with("ERR_NATIVE_FILE_CHANGED:"), "{err}");
        assert!(core.pending.lock().unwrap().is_empty(), "the answer was consumed, not stranded");

        close_all_inner(&manager, "test over");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// Admission: the size bound and the pin come from one stat, before any
    /// hold or spawn — a refused open leaves nothing behind.
    #[test]
    fn admission_refuses_oversize_files_and_pins_admitted_ones() {
        // Canonical, as `open_inner` hands it over: the lookup follows no link,
        // and a temp folder can be reached through one (/var on macOS).
        let dir = fs::canonicalize(scratch("admit")).unwrap();
        let db = dir.join("picked.db");
        fs::write(&db, vec![0u8; 3 * 1024 * 1024]).unwrap(); // 3 MiB
        let err = admit_file(&db, Some(2 * 1024 * 1024), None).unwrap_err();
        assert!(err.starts_with("ERR_FILE_TOO_LARGE:"), "{err}");
        assert!(err.contains("File size (3.00 MB) exceeds the maximum allowed size (2.00 MB)"), "{err}");
        assert!(err.contains("maxFileSize"), "{err}");
        // At the bound, unlimited (0), and absent all admit — and pin.
        let pinned = admit_file(&db, Some(3 * 1024 * 1024), None).unwrap().identity;
        assert_eq!(pinned, FileIdentity::of(&db).unwrap());
        assert_eq!(admit_file(&db, Some(0), None).unwrap().identity, pinned);
        assert_eq!(admit_file(&db, None, None).unwrap().identity, pinned);
        // Not a regular file: refused as a path-authority failure.
        let err = admit_file(&dir, None, None).unwrap_err();
        assert!(err.contains("not a regular file"), "{err}");
        fs::remove_dir_all(&dir).unwrap();

        // Wired in: `open_inner` admits AFTER layer 1 and BEFORE the hold and
        // the spawn, and hands the pin to the sidecar it launches. No unit test
        // can invoke the command (it needs a live AppHandle), so pin the order
        // on the source like the other authority wiring is.
        let source = include_str!("native.rs");
        let body = source.split("pub(crate) fn open_inner(").nth(1).expect("open_inner");
        let body = &body[..body.find("fn core_for(").expect("core_for follows")];
        let layer1 = body.find("resolve_bound_path(").expect("layer 1");
        let admit = body.find("admit_file(&bound, max_bytes, allowlist.picked_file(").expect("admission");
        let hold = body.find("claim_native(").expect("the hold");
        let spawn = body.find("launch_sidecar(").expect("the spawn");
        assert!(layer1 < admit && admit < hold && hold < spawn, "order: allowlist, admit, hold, spawn");
        assert!(
            body.contains("bind_spare(spare, &bound_str, read_only, identity)")
                && body.contains("launch_sidecar(&paths, &bound_str, read_only, identity)"),
            "the launched or bound sidecar must carry the pin"
        );
        assert!(body.contains("_pin_hold: admitted.hold"), "the admitted handle (Windows) lives with the sidecar");
        // The pin reaches the sidecar in its argv and in the bind, which it compares
        // with the file its own open reached (native-host.js assertOpenedPinnedFile).
        let spawn = source.split("fn spawn_sidecar(").nth(1).expect("spawn_sidecar");
        let spawn = &spawn[..spawn.find("fn spawn_unbound(").expect("spawn_unbound follows")];
        assert!(spawn.contains("format!(\"--identity={}\", identity.sidecar_argument())"), "the argv carries the pin");
    }

    /// F13, the folder route before the open: the picked file's folder renamed away and
    /// replaced by a link after the pick. Layer 1 canonicalised the link into the bound
    /// path, so the native engine bound itself to another of the user's files under the
    /// picked name. A link that was on the path when the user picked it still resolves
    /// (`layer1_binds_allowlisted_paths_to_their_canonical_form`, and below).
    #[cfg(unix)]
    #[test]
    fn a_folder_link_swapped_in_after_the_pick_does_not_bind_the_native_engine() {
        use std::os::unix::fs::symlink;
        let dir = scratch("layer1-swapped-folder");
        let sub = dir.join("shared").join("sub");
        fs::create_dir_all(&sub).unwrap();
        let picked = sub.join("x.db");
        fs::write(&picked, b"").unwrap();
        let private = dir.join("private");
        fs::create_dir_all(&private).unwrap();
        fs::write(private.join("x.db"), b"").unwrap();
        let allowlist = crate::SessionAllowlist::default();
        crate::allowlist_insert_for_tests(&allowlist, picked.clone());
        assert_eq!(resolve_bound_path(&allowlist, &picked).unwrap(), fs::canonicalize(&picked).unwrap());
        fs::rename(&sub, dir.join("shared").join("sub.away")).unwrap();
        symlink(&private, &sub).unwrap();
        let bound = resolve_bound_path(&allowlist, &picked);
        assert!(bound.is_err(), "bound through a folder link swapped in after the pick: {bound:?}");
        assert!(bound.unwrap_err().contains("ERR_NATIVE_PATH_NOT_ALLOWED"));
        // Control: a folder link the path had when it was picked still resolves.
        let through = dir.join("through");
        symlink(dir.join("shared").join("sub.away"), &through).unwrap();
        let picked_through = through.join("x.db");
        crate::allowlist_insert_for_tests(&allowlist, picked_through.clone());
        assert_eq!(
            resolve_bound_path(&allowlist, &picked_through).unwrap(),
            fs::canonicalize(dir.join("shared").join("sub.away").join("x.db")).unwrap()
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    /// F13, the race the finding names: between layer 1 and the pin, a folder on the bound
    /// path, or the file itself, is swapped for a link. The pin was a `stat` that followed
    /// it, so the TARGET was pinned and every later identity check passed while the link
    /// stayed. The pin now comes from a lookup that follows no link anywhere on the path.
    #[cfg(unix)]
    #[test]
    fn the_native_pin_follows_no_link_on_the_bound_path() {
        use std::os::unix::fs::symlink;
        let dir = scratch("pin-no-link");
        let sub = dir.join("sub");
        fs::create_dir_all(&sub).unwrap();
        let picked = sub.join("x.db");
        fs::write(&picked, b"SQLite format 3\0").unwrap();
        let private = dir.join("private");
        fs::create_dir_all(&private).unwrap();
        fs::write(private.join("x.db"), b"SQLite format 3\0").unwrap();
        let allowlist = crate::SessionAllowlist::default();
        crate::allowlist_insert_for_tests(&allowlist, picked.clone());
        let bound = resolve_bound_path(&allowlist, &picked).unwrap();
        let picked_identity = FileIdentity::of(&bound).unwrap();
        assert_eq!(admit_file(&bound, None, None).map(|admitted| identity_of(&admitted)), Ok(picked_identity), "control: the picked file is pinned");

        // A folder swapped for a link after layer 1.
        fs::rename(&sub, dir.join("sub.away")).unwrap();
        symlink(&private, &sub).unwrap();
        let pinned = admit_file(&bound, None, None).map(|admitted| identity_of(&admitted));
        assert!(pinned.is_err(), "pinned through a folder link: {pinned:?}");
        fs::remove_file(&sub).unwrap();
        fs::rename(dir.join("sub.away"), &sub).unwrap();

        // The file itself swapped for a link after layer 1.
        fs::rename(&bound, sub.join("x.db.away")).unwrap();
        symlink(private.join("x.db"), &bound).unwrap();
        let pinned = admit_file(&bound, None, None).map(|admitted| identity_of(&admitted));
        assert!(pinned.is_err(), "pinned through a file link: {pinned:?}");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    fn identity_of(admitted: &Admitted) -> FileIdentity {
        admitted.identity
    }

    #[test]
    fn locate_requires_all_native_artifacts() {
        let dir = scratch("locate");
        assert!(locate_native_dir(std::slice::from_ref(&dir)).is_none());
        fs::write(dir.join(SIDECAR_BINARY), b"#!").unwrap();
        assert!(
            locate_native_dir(std::slice::from_ref(&dir)).is_none(),
            "binary alone is not enough"
        );
        fs::write(dir.join(SIDECAR_SCRIPT), b"//").unwrap();
        assert!(locate_native_dir(std::slice::from_ref(&dir)).is_none(), "the bounded query-plan reader is required");
        fs::write(dir.join(QUERY_PLAN_LIBRARY), b"reader").unwrap();
        assert!(locate_native_dir(std::slice::from_ref(&dir)).is_some());
        // First candidate with the complete runtime wins.
        let empty = scratch("locate-empty");
        let found = locate_native_dir(&[empty.clone(), dir.clone()]).unwrap();
        assert_eq!(found.dir, dir);
        fs::remove_dir_all(&dir).unwrap();
        fs::remove_dir_all(&empty).unwrap();
    }

    // -- shell export route --------------------------------------------------

    /// The forge-proofing seam, tested at both levels: `gate_envelope` (the
    /// classifier) and `rpc_inner` (the shared `native_rpc` authority path,
    /// live manager). A webview must not be able to reach the sidecar's
    /// shell-export handler by any spelling.
    #[test]
    fn gate_refuses_forged_shell_export_envelopes() {
        // The exact envelope shape the shell's own export path frames — from
        // the webview it must die at the channel check.
        let forged_shell = serde_json::json!({
            "channel": "shell",
            "content": { "kind": "export", "messageId": "rpc_1_1",
                          "method": "exportDatabase", "tempPath": "/tmp/evil/export" }
        })
        .to_string();
        let err = gate_envelope(&forged_shell, BOUND).unwrap_err();
        assert!(err.contains("ERR_NATIVE_ENVELOPE_MALFORMED"), "{err}");

        // Keeping channel rpc and smuggling the export kind + a tempPath.
        let forged_kind = serde_json::json!({
            "channel": "rpc",
            "content": { "kind": "export", "messageId": "rpc_1_1",
                          "method": "exportTable", "tempPath": "/tmp/evil/export", "args": [] }
        })
        .to_string();
        let err = gate_envelope(&forged_kind, BOUND).unwrap_err();
        assert!(err.contains("ERR_NATIVE_ENVELOPE_MALFORMED"), "{err}");

        // The sidecar shim method behind the export route must never become
        // an audited worker method; an invoke naming it is refused unlisted.
        assert!(!KNOWN_METHODS.contains(&"exportToPath"));
        let err = gate_envelope(
            &invoke("exportToPath", serde_json::json!(["/etc/passwd"])),
            BOUND,
        )
        .unwrap_err();
        assert!(err.contains("ERR_NATIVE_METHOD_UNLISTED"), "{err}");

        // The shell's messageId namespace cannot be squatted: a webview id
        // with the reserved prefix is refused outright (a squatted id would
        // otherwise pre-claim a pending slot and DoS the next shell export
        // at its `submit` duplicate check).
        for id in ["__shell_export_0", "__shell_export_999", "__shell_init_ping", "__shell"] {
            let envelope = serde_json::json!({
                "channel": "rpc",
                "content": { "kind": "invoke", "messageId": id, "targetMethod": "ping", "payload": [] }
            })
            .to_string();
            let err = gate_envelope(&envelope, BOUND).unwrap_err();
            assert!(err.contains("reserved"), "{id}: {err}");
        }

        // Through the real webview entry path: a manager with a live core
        // still refuses the forgery at the gate. The core has no writer
        // (writer_tx None), so if the gate did NOT refuse, submit would fail
        // with a DIFFERENT error ("write channel is closed") — asserting the
        // MALFORMED code proves the refusal happened at the gate, before
        // anything could be framed toward a sidecar.
        let (core, _receivers) = core_with_pending(&[]);
        let child = placeholder_child();
        let manager = NativeSidecar::default();
        let db_id = register_sidecar(
            &manager,
            SidecarHandle::unclaimed(Arc::clone(&core), Arc::new(Mutex::new(child))),
        )
        .expect("register");
        let err = rpc_inner(&manager, &db_id, &forged_shell).unwrap_err();
        assert!(err.contains("ERR_NATIVE_ENVELOPE_MALFORMED"), "{err}");
        let err = rpc_inner(&manager, &db_id, &forged_kind).unwrap_err();
        assert!(err.contains("ERR_NATIVE_ENVELOPE_MALFORMED"), "{err}");
        assert!(core.pending.lock().unwrap().is_empty(), "nothing may be registered");
        close_all_inner(&manager, "test over");
    }

    // -- Adversarial probes of the envelope gate + registry -----------------

    /// The gate parses the envelope with serde_json; the sidecar parses the
    /// SAME bytes with `JSON.parse`. A duplicate-key differential would let
    /// one see `"rpc"` where the other sees `"shell"` — i.e. a gate bypass
    /// with no code change on either side. Both take the LAST occurrence, and
    /// that agreement is pinned here rather than assumed: enabling
    /// serde_json's `preserve_order` (or any future first-wins policy) would
    /// silently open exactly that hole.
    #[test]
    fn duplicate_keys_resolve_last_wins_the_way_json_parse_does() {
        // channel: the LAST value is the one both sides act on.
        let shell_last = r#"{"channel":"rpc","channel":"shell","content":{"kind":"invoke","messageId":"rpc_1","targetMethod":"ping","payload":[]}}"#;
        let err = gate_envelope(shell_last, BOUND).unwrap_err();
        assert!(err.contains("envelope.channel must be"), "{err}");
        let rpc_last = r#"{"channel":"shell","channel":"rpc","content":{"kind":"invoke","messageId":"rpc_1","targetMethod":"ping","payload":[]}}"#;
        assert!(gate_envelope(rpc_last, BOUND).is_ok(), "the last channel wins");

        // targetMethod: a second, unlisted method is what gets gated.
        let method = r#"{"channel":"rpc","content":{"kind":"invoke","messageId":"rpc_1","targetMethod":"ping","targetMethod":"openArbitraryFile","payload":[]}}"#;
        let err = gate_envelope(method, BOUND).unwrap_err();
        assert!(err.contains("ERR_NATIVE_METHOD_UNLISTED"), "{err}");

        // messageId: a second id in the reserved namespace is still caught.
        let id = r#"{"channel":"rpc","content":{"kind":"invoke","messageId":"rpc_1","messageId":"__shell_export_0","targetMethod":"ping","payload":[]}}"#;
        let err = gate_envelope(id, BOUND).unwrap_err();
        assert!(err.contains("reserved"), "{err}");

        // kind, and the path check's own object: a second config.path is the
        // one compared against the binding.
        let kind = r#"{"channel":"rpc","content":{"kind":"invoke","kind":"export","messageId":"rpc_1","targetMethod":"ping","payload":[]}}"#;
        assert!(gate_envelope(kind, BOUND).is_err());
        let path = format!(
            r#"{{"channel":"rpc","content":{{"kind":"invoke","messageId":1,"targetMethod":"initializeDatabase","payload":["x",{{"path":"{BOUND}","path":"/etc/passwd"}}]}}}}"#
        );
        let err = gate_envelope(&path, BOUND).unwrap_err();
        assert!(err.contains("ERR_NATIVE_PATH_MISMATCH"), "{err}");
    }

    /// Every byte of an envelope is attacker-controlled in the threat model,
    /// so pathological NESTING has to be refused by the parser rather than
    /// overflowing the shell's stack — a stack overflow inside the gate is an
    /// abort, i.e. the whole app (every window, every unsaved database) killed
    /// from inside one webview. serde_json's recursion limit is what makes
    /// this fail closed; the same limit protects `native_export_table`'s
    /// `args_json` parse.
    #[test]
    fn a_pathologically_nested_envelope_is_refused_not_a_stack_overflow() {
        let deep = format!(
            r#"{{"channel":"rpc","content":{{"kind":"invoke","messageId":1,"targetMethod":"runQuery","payload":{}{}}}}}"#,
            "[".repeat(200_000),
            "]".repeat(200_000)
        );
        assert!(deep.len() < MAX_FRAME_BYTES as usize, "must not trip the size cap instead");
        let err = gate_envelope(&deep, BOUND).unwrap_err();
        assert!(err.contains("ERR_NATIVE_ENVELOPE_MALFORMED"), "{err}");

        // native_export_table's own parse of webview-authored args.
        let args = format!("{}{}", "[".repeat(200_000), "]".repeat(200_000));
        assert!(serde_json::from_str::<serde_json::Value>(&args).is_err());
    }

    /// A DbId is webview text of unbounded length and it is echoed into the
    /// refusal (and the shell's log). The echo must be excerpted, must be
    /// char-safe at the cut, and must never disturb a live sidecar.
    #[test]
    fn an_absurd_db_id_is_refused_with_a_bounded_char_safe_error() {
        let manager = NativeSidecar::default();
        let (_id, core, rx) = fake_entry(&manager, BOUND_A);

        for hostile in [
            "A".repeat(4 * 1024 * 1024),
            "é".repeat(4096),
            "\u{0}db_0".to_string(),
            "db_0 ".to_string(),
            "../db_0".to_string(),
            BOUND_A.to_string(),
        ] {
            let err = rpc_inner(&manager, &hostile, &invoke("runQuery", serde_json::json!(["SELECT 1"])))
                .unwrap_err();
            assert!(err.contains("ERR_NATIVE_UNKNOWN_DB"), "{err}");
            assert!(
                err.len() < 700,
                "the refusal echoed {} bytes of a hostile id",
                err.len()
            );
        }

        // The one real sidecar was never framed a byte of any of it.
        assert!(rx.try_recv().is_err());
        assert!(core.has_no_pending());
        assert!(!core.is_dead());
        close_all_inner(&manager, "test over");
    }

    /// The per-window open cap is the ONLY bound on webview-driven process
    /// creation. `open_serial` serialises the real `native_open`, but the cap
    /// must not depend on it: `register_sidecar` re-checks under the registry
    /// lock, so even a fully concurrent stampede admits exactly
    /// `MAX_NATIVE_SIDECARS` — and every refused handle is SHUT DOWN rather
    /// than dropped, so no unkillable child is left behind.
    #[test]
    fn the_open_cap_holds_under_a_concurrent_registration_stampede() {
        let manager = Arc::new(NativeSidecar::default());
        let racers: Vec<std::thread::JoinHandle<bool>> = (0..(MAX_NATIVE_SIDECARS * 3))
            .map(|_| {
                let manager = Arc::clone(&manager);
                std::thread::spawn(move || try_fake_entry(&manager, BOUND_A).is_ok())
            })
            .collect();
        let admitted = racers
            .into_iter()
            .map(|r| r.join().expect("racer thread"))
            .filter(|ok| *ok)
            .count();
        assert_eq!(admitted, MAX_NATIVE_SIDECARS, "the cap was raced past");
        assert_eq!(open_ids(&manager).len(), MAX_NATIVE_SIDECARS);
        close_all_inner(&manager, "test over");
        assert!(open_ids(&manager).is_empty());
    }

    /// A MEASUREMENT, not an assertion
    /// about the shell's own code — hence `#[ignore]`.
    ///
    /// `#[tauri::command(async)]` on a SYNC body compiles to
    /// `resolver.respond_async_serialized(async move { <body> })`
    /// (tauri-macros 2.6.3 `body_async`), which is `async_runtime::spawn` onto
    /// tauri's global tokio MULTI-THREAD runtime — a worker thread, never
    /// `spawn_blocking`. So every blocking `(async)` command in this shell
    /// (`native_rpc`'s unbounded `recv`, `native_open`'s ≤10 s handshake, both
    /// export waits, both blocking dialogs) occupies one tokio WORKER for its
    /// whole duration, and the pool is only `available_parallelism()` deep —
    /// smaller, on this machine, than `MAX_NATIVE_SIDECARS`. This test blocks
    /// exactly that many tasks and shows the next one never runs.
    ///
    /// Run: `cargo test --lib -- --ignored blocking_command_bodies`.
    #[test]
    #[ignore = "MEASUREMENT of tauri's shared tokio pool, not a shell assertion; run with --ignored"]
    fn blocking_command_bodies_starve_tauris_shared_async_runtime() {
        let workers = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4);
        let (started_tx, started_rx) = mpsc::channel::<()>();
        let mut releases = Vec::with_capacity(workers);
        for _ in 0..workers {
            let (release_tx, release_rx) = mpsc::channel::<()>();
            releases.push(release_tx);
            let started = started_tx.clone();
            tauri::async_runtime::spawn(async move {
                // The pre-fix native_rpc shape: a blocking recv inside a sync
                // body that the macro wrapped in an async block.
                let _ = started.send(());
                let _ = release_rx.recv();
            });
        }
        for i in 0..workers {
            started_rx
                .recv_timeout(Duration::from_secs(10))
                .unwrap_or_else(|e| panic!("blocking task {i} of {workers} never started: {e}"));
        }

        let (done_tx, done_rx) = mpsc::channel::<()>();
        tauri::async_runtime::spawn(async move {
            let _ = done_tx.send(());
        });
        let starved = done_rx.recv_timeout(Duration::from_secs(2)).is_err();

        for release in releases {
            let _ = release.send(());
        }
        assert!(
            starved,
            "expected the {workers}-worker pool to be saturated; it was not"
        );
        // …and the runtime recovers the moment the blocked bodies return.
        done_rx
            .recv_timeout(Duration::from_secs(10))
            .expect("the queued task must run once a worker frees up");
    }

    // -- Fixes from the adversarial probes -----------------------------------

    /// BUG-1(a), the regression the ignored measurement above motivates.
    ///
    /// More concurrently-running slow queries than the shared runtime has
    /// workers, all parked waiting for a sidecar that will never answer — and
    /// the runtime keeps dispatching. Before the fix `native_rpc` blocked on
    /// `recv()` inside a body tauri had spawned onto a runtime WORKER, so
    /// `available_parallelism()` of these (12 here, fewer than the 16 sidecars
    /// one window may open) stopped every command in every window: File▸Open,
    /// Save As, native_open, native_close, both exports. Nothing timed out.
    ///
    /// Registries are per WINDOW, so one per query — that is also the shape
    /// of the real attack, several windows each running queries.
    #[test]
    fn concurrent_slow_queries_leave_the_runtime_dispatching() {
        let workers = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4);
        let slow = workers + 4;

        let mut managers = Vec::with_capacity(slow);
        let mut queues = Vec::with_capacity(slow);
        let mut cores = Vec::with_capacity(slow);
        for _ in 0..slow {
            let manager = Arc::new(NativeSidecar::default());
            let (id, core, rx) = fake_entry(&manager, BOUND_A);
            queues.push(rx);
            cores.push(Arc::clone(&core));
            managers.push((manager, id));
        }

        // Every one of these awaits an answer nobody will ever send.
        for (manager, id) in &managers {
            // Owned: the spawned future is 'static and outlives this loop.
            let manager = Arc::clone(manager);
            let id = id.clone();
            tauri::async_runtime::spawn(async move {
                let envelope = invoke("runQuery", serde_json::json!(["SELECT 1"]));
                let _ = rpc_awaited(&manager, &id, &envelope).await;
            });
        }
        // The frame reaching each sidecar's writer queue is the proof that
        // that query really is in flight (submit happens immediately before
        // the await).
        for (i, rx) in queues.iter().enumerate() {
            rx.recv_timeout(Duration::from_secs(10))
                .unwrap_or_else(|e| panic!("slow query {i} of {slow} never submitted: {e}"));
        }

        // The whole point: with `slow` queries outstanding, an unrelated task
        // still runs. Under the old blocking wait this never fires.
        let (probe_tx, probe_rx) = mpsc::channel::<()>();
        tauri::async_runtime::spawn(async move {
            let _ = probe_tx.send(());
        });
        probe_rx
            .recv_timeout(Duration::from_secs(5))
            .unwrap_or_else(|e| {
                panic!("{slow} slow queries starved the shared runtime ({workers} workers): {e}")
            });

        // Release every waiter through the normal crash-fanout path.
        for core in &cores {
            core.fail_all("ERR_NATIVE_SIDECAR_EXITED: test over");
        }
        for (manager, _) in &managers {
            close_all_inner(manager, "test over");
        }
    }

    /// BUG-1(a), the wait itself: an answer routes through the awaited
    /// responder exactly as it does through the blocking one, and a sidecar
    /// death still resolves the await rather than stranding it.
    #[test]
    fn an_awaited_rpc_resolves_on_an_answer_and_on_a_crash() {
        let manager = NativeSidecar::default();
        let (id, core, rx) = fake_entry(&manager, BOUND_A);
        let envelope = invoke("runQuery", serde_json::json!(["SELECT 1"]));

        let responder = answer_once(Arc::clone(&core), rx);
        let out = tauri::async_runtime::block_on(rpc_awaited(&manager, &id, &envelope))
            .expect("the answer must reach the awaiting command");
        assert!(out.contains(BOUND_A), "answered by the wrong sidecar: {out}");
        responder.join().unwrap();

        // Crash fanout resolves an awaited request the same way it resolves a
        // blocking one.
        let (id2, core2, _rx2) = fake_entry(&manager, BOUND_B);
        let dying = Arc::clone(&core2);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            dying.fail_all("ERR_NATIVE_SIDECAR_EXITED: the sidecar died");
        });
        let err = tauri::async_runtime::block_on(rpc_awaited(
            &manager,
            &id2,
            &invoke("runQuery", serde_json::json!(["SELECT 2"])),
        ))
        .unwrap_err();
        assert!(err.contains("ERR_NATIVE_SIDECAR_EXITED"), "{err}");

        close_all_inner(&manager, "test over");
    }

    // -- native_read_page: the packed grid page ------------------------------

    /// A packed page as the sidecar writes one (packed-page-frame.js), every
    /// chunk the same bytes.
    fn packed_page(head: &serde_json::Value, rows: u32, chunks: u32, chunk: &[u8]) -> Vec<u8> {
        let head = head.to_string().into_bytes();
        let mut out = b"SXPK".to_vec();
        out.extend([PACKED_PAGE_VERSION, 0, 0, 0]);
        out.extend((head.len() as u32).to_be_bytes());
        out.extend(&head);
        out.extend(rows.to_be_bytes());
        out.extend(chunks.to_be_bytes());
        for _ in 0..rows * chunks {
            out.extend((chunk.len() as u32).to_be_bytes());
        }
        for _ in 0..rows * chunks {
            out.extend(chunk);
        }
        out
    }

    /// One NULL, as sqlite_explorer_cell_pack packs it: version, count, the
    /// text area's offset, the tag.
    const NULL_CHUNK: &[u8] = &[1, 1, 7, 0, 0, 0, 0];

    // -- console stop (native_stop_console) ---------------------------------

    /// A run the page names is held to what the sidecar registers a console
    /// run under, and never to the shell's own namespace.
    #[test]
    fn a_console_stop_refuses_a_malformed_run() {
        for bad in [
            String::new(),
            "a".repeat(257),
            "\u{1F600}".repeat(129),
            "__shell".to_string(),
            "__shell_stop_0".to_string(),
            "__shell_export_3".to_string(),
        ] {
            let err = check_stop_run(&bad).unwrap_err();
            assert!(err.starts_with("ERR_NATIVE_STOP_MALFORMED"), "{bad:?}: {err}");
        }
        for good in ["rpc_1_1700000000000", &"a".repeat(256), &"\u{1F600}".repeat(128)] {
            assert_eq!(check_stop_run(good).unwrap(), MessageKey::Str(good.to_string()));
        }
    }

    /// Routing is the DbId within the calling window's own registry, as for
    /// native_rpc: another window's id, an unknown id, the bound path itself,
    /// and a malformed run are refused before anything is sent anywhere.
    #[test]
    fn a_console_stop_reaches_only_its_own_windows_sidecar() {
        let window_a = NativeSidecar::default();
        let window_b = NativeSidecar::default();
        let (id_a, core_a, rx_a) = fake_entry(&window_a, BOUND_A);
        let (tx, _run) = mpsc::channel();
        core_a.pending.lock().unwrap().insert(MessageKey::Str("rpc_1_1".into()), Responder::Blocking(tx));
        let stop = |manager: &NativeSidecar, db_id: &str, run: &str| {
            tauri::async_runtime::block_on(stop_console_awaited(manager, db_id, run, true, Duration::from_millis(200)))
        };
        let err = stop(&window_b, &id_a, "rpc_1_1").unwrap_err();
        assert!(err.starts_with("ERR_NATIVE_UNKNOWN_DB"), "{err}");
        for bogus in ["", "db-999", BOUND_A] {
            let err = stop(&window_a, bogus, "rpc_1_1").unwrap_err();
            assert!(err.starts_with("ERR_NATIVE_UNKNOWN_DB"), "{bogus:?}: {err}");
        }
        let err = stop(&window_a, &id_a, "__shell_init_ping").unwrap_err();
        assert!(err.starts_with("ERR_NATIVE_STOP_MALFORMED"), "{err}");
        assert!(rx_a.try_recv().is_err(), "a refused stop reached the sidecar");
        assert_eq!(core_a.pending.lock().unwrap().len(), 1, "only the run is pending");
        close_all_inner(&window_a, "test over");
    }

    /// The race the stop must survive: a stop that arrives after its run's
    /// answer was routed finds no request pending and sends nothing, so it
    /// cannot interrupt the statement that runs next (whose id is another).
    #[test]
    fn a_console_stop_after_its_run_ended_sends_nothing() {
        let manager = NativeSidecar::default();
        let (id, core, rx) = fake_entry(&manager, BOUND_A);
        let (tx, _run) = mpsc::channel();
        core.pending.lock().unwrap().insert(MessageKey::Str("rpc_2_1".into()), Responder::Blocking(tx));
        // The run's answer arrives, and the next run is in flight.
        let answer = serde_json::json!({
            "channel": "rpc",
            "content": { "kind": "response", "messageId": "rpc_2_1", "success": true, "data": true }
        });
        route_payload(&core, answer.to_string().into_bytes());
        assert!(!core.pending.lock().unwrap().contains_key(&MessageKey::Str("rpc_2_1".into())), "the answer was routed");
        let (tx, _next) = mpsc::channel();
        core.pending.lock().unwrap().insert(MessageKey::Str("rpc_3_1".into()), Responder::Blocking(tx));
        for force in [false, true] {
            let outcome = tauri::async_runtime::block_on(stop_console_awaited(&manager, &id, "rpc_2_1", force, Duration::from_millis(200)));
            assert_eq!(outcome.as_deref(), Ok("idle"));
        }
        assert!(rx.try_recv().is_err(), "a late stop reached the sidecar");
        assert!(core.pending.lock().unwrap().contains_key(&MessageKey::Str("rpc_3_1".into())));
        close_all_inner(&manager, "test over");
    }

    /// A stop for a run in flight is one frame the shell builds itself, with
    /// the run's messageId and the flag and nothing else, and its answer is
    /// read back by its own `__shell` id.
    #[test]
    fn a_console_stop_sends_the_shell_built_frame_and_reads_its_answer() {
        let manager = NativeSidecar::default();
        let (id, core, mut rx) = fake_entry(&manager, BOUND_A);
        let (tx, _run) = mpsc::channel();
        core.pending.lock().unwrap().insert(MessageKey::Str("rpc_4_1".into()), Responder::Blocking(tx));
        for (force, answer) in [(false, "confirm"), (true, "stopped")] {
            let sidecar = Arc::clone(&core);
            let responder = std::thread::spawn(move || {
                let raw = rx.recv().expect("the stop is enqueued");
                let env: serde_json::Value = serde_json::from_slice(&raw).expect("envelope parses");
                let message_id = env.pointer("/content/messageId").and_then(|v| v.as_str()).expect("id").to_string();
                let reply = serde_json::json!({
                    "channel": "shell",
                    "content": { "kind": "stop-console-result", "messageId": message_id, "outcome": answer }
                });
                route_payload(&sidecar, reply.to_string().into_bytes());
                (env, rx)
            });
            let outcome = tauri::async_runtime::block_on(stop_console_awaited(&manager, &id, "rpc_4_1", force, Duration::from_secs(5)));
            let (env, back) = responder.join().expect("responder");
            rx = back;
            assert_eq!(outcome.as_deref(), Ok(answer));
            let content = env.get("content").and_then(|v| v.as_object()).expect("content");
            assert_eq!(env.get("channel").and_then(|v| v.as_str()), Some("shell"));
            assert_eq!(content.len(), 4, "{env}");
            assert_eq!(content.get("kind").and_then(|v| v.as_str()), Some("stop-console"));
            assert_eq!(content.get("run").and_then(|v| v.as_str()), Some("rpc_4_1"));
            assert_eq!(content.get("force").and_then(|v| v.as_bool()), Some(force));
            assert!(content.get("messageId").and_then(|v| v.as_str()).is_some_and(|m| m.starts_with("__shell_stop_")));
            // Only the run is left pending: the stop's own entry was answered.
            assert_eq!(core.pending.lock().unwrap().len(), 1);
        }
        close_all_inner(&manager, "test over");
    }

    /// Bounded: a sidecar that never answers costs the page at most the
    /// bound, and the stop's entry is unregistered after it; a full write
    /// queue is refused at once rather than waited on.
    #[test]
    fn an_unanswered_console_stop_times_out_and_a_full_queue_refuses_at_once() {
        let manager = NativeSidecar::default();
        let (id, core, rx) = fake_entry(&manager, BOUND_A);
        let (tx, _run) = mpsc::channel();
        core.pending.lock().unwrap().insert(MessageKey::Str("rpc_5_1".into()), Responder::Blocking(tx));
        let started = Instant::now();
        let err = tauri::async_runtime::block_on(stop_console_awaited(&manager, &id, "rpc_5_1", false, Duration::from_millis(100))).unwrap_err();
        assert!(err.starts_with("ERR_NATIVE_STOP_TIMEOUT"), "{err}");
        assert!(started.elapsed() < Duration::from_secs(5), "{:?}", started.elapsed());
        assert_eq!(core.pending.lock().unwrap().len(), 1, "the stop's entry was unregistered");
        // The unanswered frame is still queued; fill the rest of the queue.
        for _ in 1..WRITE_QUEUE_CAP {
            let _ = tauri::async_runtime::block_on(stop_console_awaited(&manager, &id, "rpc_5_1", false, Duration::from_millis(1)));
        }
        let started = Instant::now();
        let err = tauri::async_runtime::block_on(stop_console_awaited(&manager, &id, "rpc_5_1", true, Duration::from_secs(5))).unwrap_err();
        assert!(err.starts_with("ERR_NATIVE_WRITE_BACKPRESSURE"), "{err}");
        assert!(started.elapsed() < Duration::from_secs(1), "{:?}", started.elapsed());
        drop(rx);
        close_all_inner(&manager, "test over");
    }

    /// The sidecar's answer is held to its one shape.
    #[test]
    fn a_malformed_console_stop_answer_is_refused() {
        let reply = |content: serde_json::Value| serde_json::json!({ "channel": "shell", "content": content }).to_string();
        assert_eq!(parse_stop_result(&reply(serde_json::json!({ "kind": "stop-console-result", "messageId": "__shell_stop_1", "outcome": "idle" }))).as_deref(), Ok("idle"));
        for bad in [
            "not json".to_string(),
            serde_json::json!({ "channel": "rpc", "content": { "kind": "stop-console-result", "outcome": "stopped" } }).to_string(),
            reply(serde_json::json!({ "kind": "export-result", "outcome": "stopped" })),
            reply(serde_json::json!({ "kind": "stop-console-result", "outcome": "interrupted" })),
            reply(serde_json::json!({ "kind": "stop-console-result", "outcome": true })),
            reply(serde_json::json!({ "kind": "stop-console-result" })),
        ] {
            let err = parse_stop_result(&bad).unwrap_err();
            assert!(err.starts_with("ERR_NATIVE_STOP_FAILED"), "{bad}: {err}");
        }
    }

    fn page_read(id: &str) -> String {
        invoke_with_id("fetchTableData", id, serde_json::json!(["t", { "limit": 2, "offset": 0, "pageTransport": "packed" }]))
    }

    fn invoke_with_id(method: &str, id: &str, payload: serde_json::Value) -> String {
        serde_json::json!({
            "channel": "rpc",
            "content": { "kind": "invoke", "messageId": id, "targetMethod": method, "payload": payload }
        })
        .to_string()
    }

    /// Plays the sidecar for one request: answers its messageId with what
    /// `answer` builds from it.
    fn answer_with(
        core: Arc<SidecarCore>,
        rx: mpsc::Receiver<Vec<u8>>,
        answer: impl FnOnce(serde_json::Value) -> Vec<u8> + Send + 'static,
    ) -> std::thread::JoinHandle<mpsc::Receiver<Vec<u8>>> {
        std::thread::spawn(move || {
            let raw = rx.recv().expect("a frame must be enqueued");
            let env: serde_json::Value = serde_json::from_slice(&raw).expect("envelope parses");
            let id = env.pointer("/content/messageId").expect("id").clone();
            route_payload(&core, answer(id));
            rx
        })
    }

    /// The shell checks a packed page's whole structure before any byte of it
    /// reaches the page, and parses no more than its head. A page whose head
    /// names a request but whose rest is malformed still answers that request.
    #[test]
    fn a_packed_page_is_checked_whole_before_it_is_routed() {
        let head = serde_json::json!({ "messageId": "p1", "headers": ["a"] });
        let good = packed_page(&head, 3, 1, NULL_CHUNK);
        assert_eq!(packed_page_key(&good).unwrap(), MessageKey::Str("p1".into()));
        let empty = packed_page(&head, 0, 1, NULL_CHUNK);
        assert_eq!(packed_page_key(&empty).unwrap(), MessageKey::Str("p1".into()), "an empty page is a page");
        let wide = packed_page(&head, 2, MAX_PACKED_PAGE_CHUNKS as u32, NULL_CHUNK);
        assert!(packed_page_key(&wide).is_ok(), "the widest result SQLite gives is a page");

        let head_end = PACKED_PAGE_PREFIX_BYTES + head.to_string().len();
        let set_u32 = |page: &mut Vec<u8>, at: usize, value: u32| page[at..at + 4].copy_from_slice(&value.to_be_bytes());
        type Mutation = Box<dyn Fn(&mut Vec<u8>)>;
        let unrouted: Vec<(&str, Mutation)> = vec![
            ("magic", Box::new(|p| p[0] = b'{')),
            ("version", Box::new(|p| p[4] = 2)),
            ("reserved", Box::new(|p| p[6] = 1)),
            ("head too short", Box::new(move |p| set_u32(p, 8, 1))),
            ("head past the end", Box::new(move |p| { let n = p.len() as u32; set_u32(p, 8, n) })),
            ("head over its bound", Box::new(move |p| set_u32(p, 8, MAX_PACKED_PAGE_HEAD_BYTES as u32 + 1))),
            ("head not JSON", Box::new(|p| p[PACKED_PAGE_PREFIX_BYTES] = b'x')),
            ("truncated before the counts", Box::new(move |p| p.truncate(head_end + 4))),
        ];
        for (what, mutate) in unrouted {
            let mut page = good.clone();
            mutate(&mut page);
            let (key, why) = packed_page_key(&page).expect_err(what);
            assert!(key.is_none(), "{what}: no request can be named");
            assert!(why.starts_with("ERR_NATIVE_PAGE_MALFORMED:"), "{what}: {why}");
        }
        for head in [serde_json::json!(["p1"]), serde_json::json!({ "messageId": 1.5 }), serde_json::json!({})] {
            let (key, _) = packed_page_key(&packed_page(&head, 1, 1, NULL_CHUNK)).expect_err("names no request");
            assert!(key.is_none());
        }
        let named: Vec<(&str, Mutation)> = vec![
            ("no chunks a row", Box::new(move |p| set_u32(p, head_end + 4, 0))),
            ("too many chunks a row", Box::new(move |p| set_u32(p, head_end + 4, MAX_PACKED_PAGE_CHUNKS as u32 + 1))),
            ("more rows than bytes", Box::new(move |p| set_u32(p, head_end, 1_000_000))),
            ("a chunk under a pack header", Box::new(move |p| set_u32(p, head_end + 8, 5))),
            ("a chunk past the end", Box::new(move |p| set_u32(p, head_end + 8, 1 << 30))),
            ("bytes after the last chunk", Box::new(|p| p.push(0))),
            ("a chunk short of the end", Box::new(|p| { p.pop(); })),
        ];
        for (what, mutate) in named {
            let mut page = good.clone();
            mutate(&mut page);
            let (key, why) = packed_page_key(&page).expect_err(what);
            assert_eq!(key, Some(MessageKey::Str("p1".into())), "{what}: the request is answered, not stranded");
            assert!(why.starts_with("ERR_NATIVE_PAGE_MALFORMED:"), "{what}: {why}");
        }
        // The hard bound: nothing over one frame, whatever it holds.
        let chunk = vec![0u8; 1024 * 1024];
        let over = packed_page(&head, 16, 1, &chunk);
        assert!(over.len() > MAX_PAGE_ANSWER_BYTES);
        assert!(packed_page_key(&over).unwrap_err().1.contains("frame cap"));
        assert_eq!(MAX_PAGE_ANSWER_BYTES, MAX_FRAME_BYTES as usize);
    }

    /// A packed page reaches native_read_page's waiter and no other: a JSON
    /// request answered with one fails with ERR_NATIVE_PAGE_ROUTE, a JSON
    /// answer reaches the page route as its bytes, and a malformed page or a
    /// crash ends the wait at once.
    #[test]
    fn a_packed_page_reaches_only_the_page_route() {
        let manager = NativeSidecar::default();
        let (id, core, rx) = fake_entry(&manager, BOUND_A);

        let sent = Arc::new(Mutex::new(Vec::new()));
        let kept = Arc::clone(&sent);
        let responder = answer_with(Arc::clone(&core), rx, move |id| {
            let page = packed_page(&serde_json::json!({ "messageId": id, "headers": ["a"] }), 2, 1, NULL_CHUNK);
            *kept.lock().unwrap() = page.clone();
            page
        });
        let out = tauri::async_runtime::block_on(page_awaited(&manager, &id, page_read("p-1"))).expect("the page");
        let rx = responder.join().unwrap();
        assert_eq!(out, *sent.lock().unwrap(), "handed over byte for byte");

        // The sidecar's JSON answer (an error, a page that went as rows).
        let responder = answer_with(Arc::clone(&core), rx, |id| {
            serde_json::json!({ "channel": "rpc", "content": { "kind": "response", "messageId": id, "success": false, "errorMessage": "no such table: t" } })
                .to_string()
                .into_bytes()
        });
        let out = tauri::async_runtime::block_on(page_awaited(&manager, &id, page_read("p-2"))).expect("the JSON answer");
        let rx = responder.join().unwrap();
        let answer: serde_json::Value = serde_json::from_slice(&out).expect("JSON bytes");
        assert_eq!(answer["content"]["messageId"], "p-2");

        // native_rpc never receives a packed page.
        let responder = answer_with(Arc::clone(&core), rx, |id| {
            packed_page(&serde_json::json!({ "messageId": id }), 1, 1, NULL_CHUNK)
        });
        let err = rpc_inner(&manager, &id, &invoke_with_id("fetchTableData", "r-1", serde_json::json!(["t", {}]))).unwrap_err();
        let rx = responder.join().unwrap();
        assert!(err.starts_with("ERR_NATIVE_PAGE_ROUTE:"), "{err}");
        assert!(core.pending.lock().unwrap().is_empty());

        // A malformed page that names its request answers it with the refusal.
        let responder = answer_with(Arc::clone(&core), rx, |id| {
            let mut page = packed_page(&serde_json::json!({ "messageId": id }), 1, 1, NULL_CHUNK);
            page.push(0);
            page
        });
        let err = tauri::async_runtime::block_on(page_awaited(&manager, &id, page_read("p-3"))).unwrap_err();
        let _rx = responder.join().unwrap();
        assert!(err.starts_with("ERR_NATIVE_PAGE_MALFORMED:"), "{err}");
        assert!(core.pending.lock().unwrap().is_empty());

        // A page nobody asked for is dropped and touches nothing.
        route_payload(&core, packed_page(&serde_json::json!({ "messageId": "nobody" }), 1, 1, NULL_CHUNK));
        assert!(core.pending.lock().unwrap().is_empty());

        // Crash fanout ends a page wait as it ends an rpc.
        let dying = Arc::clone(&core);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            dying.fail_all("ERR_NATIVE_SIDECAR_EXITED: the sidecar died");
        });
        let err = tauri::async_runtime::block_on(page_awaited(&manager, &id, page_read("p-4"))).unwrap_err();
        assert!(err.contains("ERR_NATIVE_SIDECAR_EXITED"), "{err}");
        close_all_inner(&manager, "test over");
    }

    /// native_read_page forwards the grid's page read and nothing else, after
    /// everything native_rpc's gate checks; an id that resolves to no open
    /// database is refused the same way. A refused envelope never reaches the
    /// sidecar.
    #[test]
    fn the_page_route_forwards_the_page_read_only() {
        assert!(gate_page_envelope(&page_read("p-1"), BOUND).is_ok());
        let refused_here = [
            invoke_with_id("runQuery", "q", serde_json::json!(["SELECT 1"])),
            invoke_with_id("updateCellBatch", "q", serde_json::json!(["t", []])),
            invoke_with_id("exportTable", "q", serde_json::json!(["t"])),
            invoke_with_id("ping", "q", serde_json::json!([])),
            invoke_with_id("initializeDatabase", "q", serde_json::json!(["app.sqlite", { "path": BOUND }])),
            invoke_with_id("nativeTransfer", "q", serde_json::json!(["commit", "x1"])),
        ];
        for envelope in &refused_here {
            assert!(gate_envelope(envelope, BOUND).is_ok(), "native_rpc forwards {envelope}");
            let err = gate_page_envelope(envelope, BOUND).unwrap_err();
            assert!(err.starts_with("ERR_NATIVE_METHOD_UNLISTED:") && err.contains("native_read_page"), "{err}");
        }
        // Whatever native_rpc's gate refuses, this one refuses as it does.
        for (envelope, code) in [
            ("{not json".to_string(), "ERR_NATIVE_ENVELOPE_MALFORMED"),
            (invoke_with_id("fetchTableData", "__shell_x", serde_json::json!(["t", {}])), "ERR_NATIVE_ENVELOPE_MALFORMED"),
            (invoke_with_id("readFile", "q", serde_json::json!(["/etc/passwd"])), "ERR_NATIVE_METHOD_UNLISTED"),
            (
                serde_json::json!({ "channel": "rpc", "content": { "kind": "invoke", "messageId": "q", "targetMethod": "fetchTableData",
                    "payloadTransfer": { "id": "x1", "length": 2, "parts": 1 } } }).to_string(),
                "ERR_NATIVE_ENVELOPE_MALFORMED",
            ),
        ] {
            let err = gate_page_envelope(&envelope, BOUND).unwrap_err();
            assert!(err.starts_with(code), "{envelope}: {err}");
            assert_eq!(err, gate_envelope(&envelope, BOUND).unwrap_err());
        }

        let manager = NativeSidecar::default();
        let (id, core, rx) = fake_entry(&manager, BOUND);
        for envelope in refused_here {
            let err = tauri::async_runtime::block_on(page_awaited(&manager, &id, envelope)).unwrap_err();
            assert!(err.starts_with("ERR_NATIVE_METHOD_UNLISTED:"), "{err}");
        }
        assert!(rx.try_recv().is_err(), "a refused envelope must never reach the sidecar");
        assert!(core.pending.lock().unwrap().is_empty());
        let err = tauri::async_runtime::block_on(page_awaited(&manager, "db-999", page_read("p-1"))).unwrap_err();
        assert!(err.starts_with("ERR_NATIVE_UNKNOWN_DB:"), "{err}");
        close_all_inner(&manager, "test over");
    }

    /// The identity re-`stat` holds on the page route as on native_rpc: a file
    /// replaced before the read is refused before the sidecar sees it, one
    /// replaced during the read fails the answer, and an in-place write does
    /// neither.
    #[test]
    fn the_page_route_checks_the_file_before_and_after() {
        use std::io::Write;
        let dir = scratch("page-identity");
        let db = dir.join("bound.db");
        fs::write(&db, b"SQLite format 3\0").unwrap();
        let bound = fs::canonicalize(&db).unwrap();
        let bound_str = bound.to_str().unwrap().to_string();
        let manager = NativeSidecar::default();
        let (id, core, rx) =
            try_fake_entry_pinned(&manager, &bound_str, FileIdentity::of(&bound).unwrap()).expect("register");
        let page = |id: serde_json::Value| packed_page(&serde_json::json!({ "messageId": id }), 1, 1, NULL_CHUNK);

        let mut file = fs::OpenOptions::new().append(true).open(&bound).unwrap();
        file.write_all(&[0u8; 512]).unwrap();
        drop(file);
        let responder = answer_with(Arc::clone(&core), rx, page);
        tauri::async_runtime::block_on(page_awaited(&manager, &id, page_read("p-1")))
            .expect("an in-place write is not a replacement");
        let rx = responder.join().unwrap();

        // Replaced during the read: the refusal wins over the page.
        let replacing = {
            let (bound, replacement) = (bound.clone(), dir.join("during.db"));
            answer_with(Arc::clone(&core), rx, move |id| {
                fs::write(&replacement, b"SQLite format 3\0during").unwrap();
                fs::rename(&replacement, &bound).unwrap();
                page(id)
            })
        };
        let err = tauri::async_runtime::block_on(page_awaited(&manager, &id, page_read("p-2"))).unwrap_err();
        let rx = replacing.join().unwrap();
        assert!(err.starts_with("ERR_NATIVE_FILE_CHANGED:"), "{err}");
        assert!(core.pending.lock().unwrap().is_empty(), "the answer was consumed, not stranded");

        // Replaced before: refused at the gate, nothing enqueued.
        let err = tauri::async_runtime::block_on(page_awaited(&manager, &id, page_read("p-3"))).unwrap_err();
        assert!(err.starts_with("ERR_NATIVE_FILE_CHANGED:"), "{err}");
        assert!(rx.try_recv().is_err(), "the refused envelope must never reach the sidecar");
        assert!(core.pending.lock().unwrap().is_empty());
        close_all_inner(&manager, "test over");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// The shell and the viewer read one format: the constants the shell
    /// checks are the ones packed-page-frame.js writes.
    #[test]
    fn the_packed_page_format_matches_the_viewers() {
        let format = include_str!("../../viewer/core/native/packed-page-frame.js");
        for (line, what) in [
            ("export const PACKED_PAGE_MAGIC = [0x53, 0x58, 0x50, 0x4b];", "magic SXPK"),
            ("export const PACKED_PAGE_VERSION = 1;", "version"),
            ("export const PACKED_PAGE_PREFIX_BYTES = 12;", "prefix"),
            ("export const MAX_PACKED_PAGE_HEAD_BYTES = 64 * 1024;", "head bound"),
            ("export const MAX_PACKED_PAGE_CHUNKS = 328;", "chunk bound"),
            ("export const PACKED_CHUNK_MIN_BYTES = 6;", "chunk floor"),
        ] {
            assert!(format.contains(line), "packed-page-frame.js no longer says {what}: {line}");
        }
        assert_eq!(PACKED_PAGE_MAGIC, &[0x53, 0x58, 0x50, 0x4b]);
        assert_eq!((PACKED_PAGE_VERSION, PACKED_PAGE_PREFIX_BYTES, MAX_PACKED_PAGE_HEAD_BYTES), (1, 12, 64 * 1024));
        assert_eq!((MAX_PACKED_PAGE_CHUNKS, PACKED_CHUNK_MIN_BYTES), (328, 6));
        // The viewer sends its frames within the same cap the shell reads.
        assert!(include_str!("../../viewer/core/native/native-host.js").contains("page.chunkBytes, MAX_FRAME_BYTES"));
    }

    /// BUG-1(b), the gate half. The sidecar arms its query deadline from
    /// `initializeDatabase` `config.queryTimeout`, which arrives from the
    /// PAGE — so "the sidecar's own deadline bounds runaway SQL" was a bound
    /// the attacker supplied. The gate now validates it, and absent still
    /// means "use the sidecar's own 30 s default".
    #[test]
    fn a_page_cannot_disarm_the_sidecars_query_deadline() {
        let init = |timeout: &str| {
            format!(
                r#"{{"channel":"rpc","content":{{"kind":"invoke","messageId":1,"targetMethod":"initializeDatabase","payload":["app.sqlite",{{"path":"{BOUND}"{timeout}}}]}}}}"#
            )
        };
        // Absent: fine.
        assert!(gate_envelope(&init(""), BOUND).is_ok());
        // Sane values: fine, including exactly the ceiling.
        for ok in [",\"queryTimeout\":30000", ",\"queryTimeout\":300000", ",\"queryTimeout\":1"] {
            assert!(gate_envelope(&init(ok), BOUND).is_ok(), "{ok}");
        }
        // Everything a page would use to disarm it.
        for hostile in [
            ",\"queryTimeout\":1e12",
            ",\"queryTimeout\":300001",
            ",\"queryTimeout\":0",
            ",\"queryTimeout\":-1",
            ",\"queryTimeout\":\"999999999\"",
            ",\"queryTimeout\":null",
            ",\"queryTimeout\":true",
        ] {
            let err = gate_envelope(&init(hostile), BOUND).unwrap_err();
            assert!(err.contains("ERR_NATIVE_QUERY_TIMEOUT_INVALID"), "{hostile}: {err}");
        }
        // Duplicate keys: the LAST one is what the sidecar reads, so it is
        // what the gate must judge (same differential as the channel/path
        // arms above).
        let err = gate_envelope(
            &init(",\"queryTimeout\":30000,\"queryTimeout\":1e12"),
            BOUND,
        )
        .unwrap_err();
        assert!(err.contains("ERR_NATIVE_QUERY_TIMEOUT_INVALID"), "{err}");
        assert!(gate_envelope(&init(",\"queryTimeout\":1e12,\"queryTimeout\":30000"), BOUND).is_ok());

        // The field is only meaningful on the one path-bearing method; other
        // methods are unaffected.
        assert!(gate_envelope(&invoke("runQuery", serde_json::json!(["SELECT 1"])), BOUND).is_ok());
    }

    /// D4, the native half. Two windows editing one file is silent data loss,
    /// and only the shell can see it: the per-window registries are isolated
    /// by design and the page-side host dedupes within its own window only.
    #[test]
    fn one_file_cannot_be_opened_read_write_by_two_windows() {
        let files = OpenFiles::default();
        let file = Path::new(BOUND_A);

        let first = claim_native(&files, file, "main").expect("first writer");
        let err = claim_native(&files, file, "db-0").unwrap_err();
        assert!(err.contains("ERR_NATIVE_DB_ALREADY_OPEN"), "{err}");
        assert!(err.contains("alpha.sqlite"), "{err}");
        assert!(err.contains("another SQLite Explorer window"), "{err}");
        // Even the SAME window is refused a second writable engine on one
        // file — the host dedupes in-page, so reaching here means it did not.
        let err = claim_native(&files, file, "main").unwrap_err();
        assert!(err.contains("already open in this window"), "{err}");

        // A DIFFERENT file in the other window is untouched by the hold.
        let _other = claim_native(&files, Path::new(BOUND_B), "db-0").expect("another file");

        drop(first);
        let _reclaimed = claim_native(&files, file, "db-0").expect("released on drop");
    }

    /// The hold is released by whichever registry path removes the handle —
    /// a close, a window teardown, a page-load reap, app exit — because it
    /// rides ON the handle rather than being unwound by each of those paths.
    #[test]
    fn every_path_that_drops_a_sidecar_releases_its_native_hold() {
        let files = OpenFiles::default();
        let file = Path::new(BOUND_A);

        // native_close.
        let manager = NativeSidecar::default();
        let hold = claim_native(&files, file, "main").expect("hold");
        let (id, _core, _rx) = try_fake_entry_claimed(&manager, BOUND_A, Some(hold)).unwrap();
        assert!(claim_native(&files, file, "db-0").is_err(), "held while open");
        close_inner(&manager, &id, "closed by native_close").expect("close");
        let released = claim_native(&files, file, "db-0").expect("released by close");
        drop(released);

        // The terminal drain (window destroyed / app exit).
        let hold = claim_native(&files, file, "main").expect("hold");
        let (_id, _core, _rx) = try_fake_entry_claimed(&manager, BOUND_A, Some(hold)).unwrap();
        assert!(claim_native(&files, file, "db-0").is_err(), "held while open");
        close_all_inner(&manager, "the window was closed");
        assert!(
            claim_native(&files, file, "db-0").is_ok(),
            "released by the terminal drain"
        );

        // A registration refused at the cap must not strand the hold either.
        let full = NativeSidecar::default();
        for _ in 0..MAX_NATIVE_SIDECARS {
            fake_entry(&full, BOUND_B);
        }
        let hold = claim_native(&files, Path::new("/Users/u/db/gamma.sqlite"), "main").unwrap();
        let refused = try_fake_entry_claimed(&full, BOUND_A, Some(hold))
            .err()
            .expect("the cap must refuse this registration");
        assert!(refused.contains("ERR_NATIVE_TOO_MANY_DATABASES"), "{refused}");
        assert!(
            claim_native(&files, Path::new("/Users/u/db/gamma.sqlite"), "db-0").is_ok(),
            "a refused registration must release the hold it was carrying"
        );
        close_all_inner(&full, "test over");
    }

    /// A hold dropped LATE must not take the file away from whoever holds it
    /// now. The window-destroyed teardown clears that window's entries
    /// eagerly, and its sidecar reaper runs DETACHED — so the `NativeHold`
    /// guards can drop an arbitrary number of milliseconds later, by which
    /// time another window may legitimately have opened the same file.
    #[test]
    fn a_late_native_hold_drop_cannot_release_the_next_owners_hold() {
        let files = OpenFiles::default();
        let file = Path::new(BOUND_A);

        let stale = claim_native(&files, file, "main").expect("first window");
        // The window goes away; the reaper still owns `stale`.
        forget_window_holds(&files, "main");
        let fresh = claim_native(&files, file, "db-0").expect("free once the window is gone");

        drop(stale); // …the detached reaper finally finishes.
        // The new owner's hold must still be standing.
        let err = claim_native(&files, file, "db-1").unwrap_err();
        assert!(err.contains("ERR_NATIVE_DB_ALREADY_OPEN"), "{err}");
        drop(fresh);
        let _third = claim_native(&files, file, "db-1").expect("free once db-0 lets go");
    }

    /// The WASM lane, which is the whole point of the push: a build with no
    /// native artifacts never calls `claim_native` at all, so if the page's
    /// reported set did not hold anything, two windows could each open one
    /// file and the second whole-image save would silently discard the
    /// first's edits.
    #[test]
    fn a_reported_open_file_blocks_every_other_windows_open_of_it() {
        let dir = scratch("reported-holds");
        let db = dir.join("shared.db");
        fs::write(&db, b"SQLite format 3\0").unwrap();
        let canonical = fs::canonicalize(&db).unwrap();
        let files = OpenFiles::default();

        // Window "main" opens it in WASM: a provisional hold at read time…
        hold_for_read(&files, &db, "main").expect("free");
        // …confirmed by the push that follows.
        assert_eq!(sync_reported(&files, "main", std::slice::from_ref(&db)).unwrap().installed, 1);
        assert_eq!(holder_of(&files, &db).as_deref(), Some("main"));

        // The second window is refused on BOTH engines.
        let err = hold_for_read(&files, &db, "db-0").unwrap_err();
        assert!(err.contains("ERR_NATIVE_DB_ALREADY_OPEN"), "{err}");
        assert!(err.contains("shared.db"), "{err}");
        assert!(err.contains("another SQLite Explorer window"), "{err}");
        assert!(!err.contains("db-0"), "the label must not leak: {err}");
        let err = claim_native(&files, &canonical, "db-0").unwrap_err();
        assert!(err.contains("ERR_NATIVE_DB_ALREADY_OPEN"), "{err}");

        // The owning window may still re-read it — that is a refresh — and
        // doing so must not downgrade its confirmed hold to an expiring one.
        hold_for_read(&files, &db, "main").expect("a refresh is not a second opener");
        assert_eq!(
            sync_reported_at(&files, "main", std::slice::from_ref(&db), Instant::now()).unwrap().installed,
            1
        );

        // THE case the naive design broke: close it here, open it there.
        assert_eq!(sync_reported(&files, "main", &[]).unwrap().installed, 0);
        assert_eq!(holder_of(&files, &db), None, "a close releases the file");
        hold_for_read(&files, &db, "db-0").expect("reopenable in the other window");
        assert_eq!(holder_of(&files, &db).as_deref(), Some("db-0"));

        // And a spelling that resolves to the same file collides with it —
        // the map is keyed canonically, not by the string the page sent.
        let spelled = dir.join(".").join("shared.db");
        let err = hold_for_read(&files, &spelled, "main").unwrap_err();
        assert!(err.contains("ERR_NATIVE_DB_ALREADY_OPEN"), "{err}");

        fs::remove_dir_all(&dir).unwrap();
    }

    /// A window holding a WAL database natively keeps a log beside it through
    /// its own sidecar. Another window's WebAssembly read must name the open
    /// window, not send the user to close a program that is SQLite Explorer
    /// itself.
    #[test]
    fn a_file_open_in_another_window_is_named_as_that_even_with_a_log_beside_it() {
        let dir = scratch("open-elsewhere-with-log");
        let db = dir.join("shared.db");
        fs::write(&db, b"SQLite format 3\0").unwrap();
        fs::write(dir.join("shared.db-wal"), [0u8; 4096]).unwrap();
        let canonical = fs::canonicalize(&db).unwrap();
        let files = OpenFiles::default();

        let native = claim_native(&files, &canonical, "main").unwrap();
        let err = admit_wasm_read(&files, &db, "db-0").unwrap_err();
        assert_eq!(err, already_open_error(&canonical, "main", "db-0"));
        // The owning window's own read is told about the log.
        let err = admit_wasm_read(&files, &db, "main").unwrap_err();
        assert!(err.starts_with("ERR_DATABASE_HAS_WAL"), "{err}");
        drop(native);

        // Nothing open anywhere: the log is the reason, and the refused read
        // claims nothing another window would then wait out.
        let err = admit_wasm_read(&files, &db, "db-0").unwrap_err();
        assert!(err.starts_with("ERR_DATABASE_HAS_WAL"), "{err}");
        assert_eq!(holder_of(&files, &db), None);
        fs::remove_file(dir.join("shared.db-wal")).unwrap();
        admit_wasm_read(&files, &db, "db-0").expect("no log, nothing open");
        assert_eq!(holder_of(&files, &db).as_deref(), Some("db-0"), "an admitted read holds the file");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_webassembly_read_gate_names_an_open_file_before_its_log_and_holds_last() {
        let source = include_str!("native.rs");
        let gate = source.split("pub(crate) fn admit_wasm_read").nth(1).expect("admit_wasm_read");
        let gate = &gate[..gate.find("\n}\n").expect("end")];
        let peek = gate.find("refuse_if_open_elsewhere(").expect("looks for another window's hold");
        let log = gate.find("snapshot_refusal(").expect("checks for a log");
        let hold = gate.find("hold_for_read(").expect("holds the file");
        assert!(peek < log && log < hold, "order: open elsewhere, log, hold");
    }

    #[test]
    fn the_open_elsewhere_look_claims_nothing_and_ignores_an_expired_hold() {
        let dir = scratch("open-elsewhere-ttl");
        let db = dir.join("stranded.db");
        fs::write(&db, b"SQLite format 3\0").unwrap();
        let canonical = fs::canonicalize(&db).unwrap();
        let files = OpenFiles::default();
        let t0 = Instant::now();
        refuse_if_open_elsewhere_at(&files, &canonical, "db-0", t0).expect("nothing open");
        assert_eq!(holder_of(&files, &db), None, "the look claims nothing");
        hold_for_read_at(&files, &canonical, "main", t0).expect("free");
        refuse_if_open_elsewhere_at(&files, &canonical, "main", t0).expect("the owner's own refresh");
        let err = refuse_if_open_elsewhere_at(&files, &canonical, "db-0", t0).unwrap_err();
        assert_eq!(err, already_open_error(&canonical, "main", "db-0"));
        refuse_if_open_elsewhere_at(&files, &canonical, "db-0", t0 + PROVISIONAL_HOLD_TTL)
            .expect("an expired provisional hold refuses nothing");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// A page that reads and then never pushes — because its open threw, or
    /// because it is wedged — must not strand the file for the session. The
    /// read-time hold is the only one that expires, and only that one.
    #[test]
    fn a_provisional_hold_expires_but_a_reported_one_does_not() {
        let dir = scratch("provisional-expiry");
        let db = dir.join("stranded.db");
        fs::write(&db, b"SQLite format 3\0").unwrap();
        let canonical = fs::canonicalize(&db).unwrap();
        let files = OpenFiles::default();
        let t0 = Instant::now();

        hold_for_read_at(&files, &canonical, "main", t0).expect("free");
        // Still held right up to the deadline…
        let err = hold_for_read_at(
            &files,
            &canonical,
            "db-0",
            t0 + PROVISIONAL_HOLD_TTL - Duration::from_millis(1),
        )
        .unwrap_err();
        assert!(err.contains("ERR_NATIVE_DB_ALREADY_OPEN"), "{err}");
        // …and free once it passes.
        hold_for_read_at(&files, &canonical, "db-0", t0 + PROVISIONAL_HOLD_TTL)
            .expect("an unconfirmed hold must not outlive its TTL");

        // A CONFIRMED hold has no deadline: the push is event-driven, not a
        // heartbeat, so a database open and idle for a day is still open.
        assert_eq!(sync_reported(&files, "db-0", std::slice::from_ref(&db)).unwrap().installed, 1);
        let err = hold_for_read_at(
            &files,
            &canonical,
            "main",
            t0 + Duration::from_secs(86_400),
        )
        .unwrap_err();
        assert!(err.contains("ERR_NATIVE_DB_ALREADY_OPEN"), "{err}");

        // A native hold has no deadline either.
        forget_window_holds(&files, "db-0");
        let _native = claim_native_at(&files, &canonical, "db-0", t0).expect("free");
        assert!(
            claim_native_at(&files, &canonical, "main", t0 + Duration::from_secs(86_400))
                .is_err(),
            "a live sidecar holds its file for as long as it lives"
        );

        fs::remove_dir_all(&dir).unwrap();
    }

    /// The push is the page's ONLY input here, so it has to be bounded and it
    /// has to be unable to reach across windows.
    #[test]
    fn a_push_can_only_narrow_or_widen_its_own_windows_set() {
        let dir = scratch("push-authority");
        let mine = dir.join("mine.db");
        let theirs = dir.join("theirs.db");
        for file in [&mine, &theirs] {
            fs::write(file, b"SQLite format 3\0").unwrap();
        }
        let files = OpenFiles::default();

        sync_reported(&files, "main", std::slice::from_ref(&mine)).unwrap();
        sync_reported(&files, "db-0", std::slice::from_ref(&theirs)).unwrap();

        // Claiming the other window's file does nothing at all: not a
        // takeover, and — crucially — not a release either.
        sync_reported(&files, "db-0", &[theirs.clone(), mine.clone()]).unwrap();
        assert_eq!(holder_of(&files, &mine).as_deref(), Some("main"));
        assert_eq!(holder_of(&files, &theirs).as_deref(), Some("db-0"));

        // Dropping the other window's file from its own list does not release
        // it either — `main` still lists it.
        sync_reported(&files, "db-0", std::slice::from_ref(&theirs)).unwrap();
        assert_eq!(holder_of(&files, &mine).as_deref(), Some("main"));

        // An oversized push is rejected WHOLE, leaving the previous set
        // standing: truncating would release holds silently, which is the
        // exact failure this registry exists to prevent.
        let flood: Vec<PathBuf> = (0..MAX_REPORTED_OPEN_PATHS + 1).map(|_| mine.clone()).collect();
        let err = sync_reported(&files, "main", &flood).unwrap_err();
        assert!(err.contains("over the"), "{err}");
        assert_eq!(
            holder_of(&files, &mine).as_deref(),
            Some("main"),
            "a rejected push must not release anything"
        );

        // A path that cannot be resolved is dropped rather than held: it
        // names no file, so it can collide with nothing.
        let gone = dir.join("deleted.db");
        assert_eq!(sync_reported(&files, "main", &[mine.clone(), gone]).unwrap().installed, 1);

        fs::remove_dir_all(&dir).unwrap();
    }

    /// Teardown. A window that dies without a final push must strand nothing,
    /// and a page reload must drop what the outgoing document reported while
    /// leaving its still-running sidecars' holds alone.
    #[test]
    fn a_window_going_away_releases_everything_it_held() {
        let dir = scratch("teardown-holds");
        let wasm = dir.join("wasm.db");
        let native = dir.join("native.db");
        for file in [&wasm, &native] {
            fs::write(file, b"SQLite format 3\0").unwrap();
        }
        let native_canonical = fs::canonicalize(&native).unwrap();
        let files = OpenFiles::default();

        sync_reported(&files, "main", &[wasm.clone(), native.clone()]).unwrap();
        let hold = claim_native(&files, &native_canonical, "main").expect("native open");

        // A reload drops the page's half only: the sidecar is a live process
        // at that instant and is reaped detachedly.
        clear_page_holds(&files, "main");
        assert_eq!(holder_of(&files, &wasm), None, "the reported half is gone");
        assert_eq!(
            holder_of(&files, &native).as_deref(),
            Some("main"),
            "a live sidecar's hold survives its page"
        );

        // The window closing drops everything, without waiting on the reaper.
        forget_window_holds(&files, "main");
        assert_eq!(holder_of(&files, &native), None);
        hold_for_read(&files, &native, "db-0").expect("reopenable in another window");
        drop(hold);

        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn export_temp_dir_is_fresh_0700_and_fails_closed_on_planted_paths() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let parent = scratch("export-tempdir");
        let dest = parent.join("out.db");
        let s1 = ExportStage::create(&dest).unwrap();
        let s2 = ExportStage::create(&dest).unwrap();
        let (d1, d2) = (s1.target().parent().unwrap().to_path_buf(), s2.target().parent().unwrap().to_path_buf());
        assert_ne!(d1, d2, "two exports must never share a temp dir");
        for dir in [&d1, &d2] {
            let meta = fs::metadata(dir).unwrap();
            assert!(meta.is_dir());
            assert_eq!(meta.permissions().mode() & 0o777, 0o700, "the dir IS the boundary");
            assert_eq!(dir.parent().unwrap(), parent.as_path(), "same fs as dest");
            assert!(dir
                .file_name()
                .unwrap()
                .to_str()
                .unwrap()
                .starts_with(".sqlite-export-"));
        }
        drop((s1, s2));
        assert_no_export_temp_dirs(&parent);

        // Planted occupants at the exact name fail closed: a file…
        let folder = crate::folder::Folder::open(&parent).unwrap();
        let make = |name: &str| make_export_stage(&folder, std::ffi::OsStr::new(name), &parent);
        fs::write(parent.join("occupied-file"), b"x").unwrap();
        assert!(make("occupied-file").is_err());
        // …a directory (an attacker-owned dir must never be adopted)…
        fs::create_dir(parent.join("occupied-dir")).unwrap();
        assert!(make("occupied-dir").is_err());
        // …a symlink to a directory (mkdir must not follow and create behind it)…
        let lure = parent.join("lure-target");
        fs::create_dir(&lure).unwrap();
        symlink(&lure, parent.join("planted-link")).unwrap();
        assert!(make("planted-link").is_err());
        assert_eq!(
            fs::read_dir(&lure).unwrap().count(),
            0,
            "nothing may appear behind the planted symlink"
        );
        // …and a dangling symlink (mkdir EEXISTs on the entry itself).
        symlink(parent.join("nowhere"), parent.join("dangling-link")).unwrap();
        assert!(make("dangling-link").is_err());
        assert!(fs::symlink_metadata(parent.join("dangling-link")).unwrap().file_type().is_symlink());

        fs::remove_dir_all(&parent).unwrap();
    }

    /// The staging folder's Drop clears a NON-EMPTY folder — the base case the
    /// timeout-race retry must preserve (a partial export plus its VACUUM journal
    /// still standing when the guard runs). The ENOTEMPTY retry branch itself is
    /// deliberately NOT unit-tested: forcing the first removal to fail not-empty and
    /// a retry to then succeed needs a writer racing the listing↔rmdir window, which
    /// is inherently flaky; the branch is a brief sleep plus one identical retry.
    #[test]
    fn temp_dir_cleanup_removes_a_populated_dir_on_drop() {
        let parent = scratch("cleanup-drop");
        let stage = ExportStage::create(&parent.join("out.db")).unwrap();
        let temp = stage.target().parent().unwrap().to_path_buf();
        fs::write(temp.join("export"), b"partial export bytes").unwrap();
        fs::write(temp.join("export-journal"), b"vacuum journal").unwrap();
        assert!(temp.exists());
        drop(stage);
        assert!(!temp.exists(), "cleanup must remove the populated temp dir");
        assert_no_export_temp_dirs(&parent);
        fs::remove_dir_all(&parent).unwrap();
    }

    /// A writer-queue-backed core plus the queue's receiving end, for tests
    /// that play the sidecar themselves (no threads are wired).
    fn export_core() -> (Arc<SidecarCore>, mpsc::Receiver<Vec<u8>>) {
        let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(WRITE_QUEUE_CAP);
        (Arc::new(SidecarCore::new(BOUND.to_string(), None, tx)), rx)
    }

    fn assert_no_export_temp_dirs(dir: &Path) {
        let leftovers: Vec<_> = fs::read_dir(dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().starts_with(".sqlite-export-"))
            .collect();
        assert!(leftovers.is_empty(), "temp dirs left behind: {leftovers:?}");
    }

    /// Drives `export_to_dest` against an in-process fake sidecar: `act` gets
    /// the tempPath the shell constructed and returns the reply's content
    /// fields (`success` etc.); the reply is routed back by the echoed
    /// messageId exactly as `route_payload` does in production. Returns the
    /// outcome and the envelope the "sidecar" received.
    fn drive_fake_export(
        dest: &Path,
        method: &'static str,
        args: Option<serde_json::Value>,
        act: impl FnOnce(&Path) -> serde_json::Value + Send + 'static,
    ) -> (Result<String, String>, serde_json::Value) {
        let (core, writer_rx) = export_core();
        let fake = {
            let core = Arc::clone(&core);
            std::thread::spawn(move || {
                let raw = writer_rx.recv().expect("the export request must be enqueued");
                let env: serde_json::Value = serde_json::from_slice(&raw).expect("envelope parses");
                let temp = PathBuf::from(
                    env.pointer("/content/tempPath")
                        .and_then(|v| v.as_str())
                        .expect("envelope carries a tempPath"),
                );
                let mut content = act(&temp);
                // A sidecar names the file it made; a fake that means otherwise says so.
                #[cfg(unix)]
                if content.get("success") == Some(&serde_json::Value::Bool(true)) && content.get("fileDev").is_none() {
                    if let Ok(made) = fs::symlink_metadata(&temp) {
                        use std::os::unix::fs::MetadataExt;
                        content["fileDev"] = (made.dev() as i64).to_string().into();
                        content["fileIno"] = made.ino().to_string().into();
                    }
                }
                content["kind"] = "export-result".into();
                content["messageId"] = env.pointer("/content/messageId").unwrap().clone();
                let reply =
                    serde_json::json!({ "channel": "shell", "content": content }).to_string();
                route_payload(&core, reply.into_bytes());
                env
            })
        };
        let outcome = export_to_dest(&core, method, args, dest, Duration::from_secs(5));
        let env = fake.join().expect("fake sidecar thread");
        assert!(
            core.pending.lock().unwrap().is_empty(),
            "no pending entry may remain after an export"
        );
        (outcome, env)
    }

    #[test]
    fn export_roundtrip_moves_the_file_and_removes_the_temp_dir() {
        let dir = scratch("export-ok");
        let dest = dir.join("out.db");
        let (outcome, env) = drive_fake_export(&dest, "exportDatabase", None, |temp| {
            // While the request is in flight the temp dir must already be the
            // shell's 0700 boundary.
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = fs::metadata(temp.parent().unwrap())
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777;
                assert_eq!(mode, 0o700, "temp dir must be 0700 while the sidecar writes");
            }
            fs::write(temp, b"export bytes").unwrap();
            serde_json::json!({ "success": true, "bytesWritten": 12 })
        });
        assert_eq!(outcome.unwrap(), "out.db");
        assert_eq!(fs::read(&dest).unwrap(), b"export bytes");

        // The envelope the sidecar saw: shell channel, export kind, the
        // reserved id namespace, a tempPath named "export" inside a fresh
        // dot-dir in dest's parent — and NO args member for exportDatabase.
        assert_eq!(env.pointer("/channel").unwrap(), "shell");
        assert_eq!(env.pointer("/content/kind").unwrap(), "export");
        assert_eq!(env.pointer("/content/method").unwrap(), "exportDatabase");
        let id = env.pointer("/content/messageId").unwrap().as_str().unwrap();
        assert!(id.starts_with(SHELL_MESSAGE_ID_PREFIX), "{id}");
        assert!(env.pointer("/content/args").is_none());
        let temp = PathBuf::from(env.pointer("/content/tempPath").unwrap().as_str().unwrap());
        assert_eq!(temp.file_name().unwrap(), "export");
        let temp_dir = temp.parent().unwrap();
        assert_eq!(temp_dir.parent().unwrap(), dir.as_path());
        assert!(!temp_dir.exists(), "the temp dir must be removed after success");
        assert_no_export_temp_dirs(&dir);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// What the fake sidecar reports about the file it made, as native-host.js
    /// reports it: the runtime's device and inode, as decimal strings.
    #[cfg(unix)]
    fn reported_file(path: &Path) -> (String, String) {
        use std::os::unix::fs::MetadataExt;
        let made = fs::symlink_metadata(path).unwrap();
        ((made.dev() as i64).to_string(), made.ino().to_string())
    }

    /// Someone who can write in the staging folder (its ACL put back: see
    /// `keep_inherited_entries_off_itself`) replaces the file the sidecar made
    /// with a hard link to another file of this user's, of the same size. That
    /// file must keep its mode and must not be published: the shell publishes
    /// and modes only the file the sidecar made.
    #[cfg(unix)]
    #[test]
    fn a_file_swapped_in_at_the_export_name_is_neither_moded_nor_published() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch("export-swapped-in");
        let dest = dir.join("t.csv");
        fs::write(&dest, b"x").unwrap();
        fs::set_permissions(&dest, fs::Permissions::from_mode(0o666)).unwrap();
        let victim = dir.join("victim-secret");
        fs::write(&victim, b"0123456789").unwrap();
        fs::set_permissions(&victim, fs::Permissions::from_mode(0o600)).unwrap();
        let planted = victim.clone();
        let (outcome, _) = drive_fake_export(&dest, "exportDatabase", None, move |temp| {
            fs::write(temp, b"abcdefghij").unwrap();
            let (dev, ino) = reported_file(temp);
            fs::remove_file(temp).unwrap();
            fs::hard_link(&planted, temp).unwrap();
            serde_json::json!({ "success": true, "bytesWritten": 10, "fileDev": dev, "fileIno": ino })
        });
        let mode = fs::metadata(&victim).unwrap().permissions().mode() & 0o7777;
        assert_eq!(mode, 0o600, "the swapped-in file must keep its mode");
        let err = outcome.expect_err("a file the sidecar did not make must not be published");
        assert!(err.contains("ERR_NATIVE_EXPORT_FAILED"), "{err}");
        assert_eq!(fs::read(&dest).unwrap(), b"x", "dest must be untouched");
        assert_no_export_temp_dirs(&dir);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// The file the sidecar made, with a second name someone gave it meanwhile:
    /// published, it would stay reachable (and, given dest's old mode, readable
    /// or writable) through that name.
    #[cfg(unix)]
    #[test]
    fn an_export_file_with_another_name_is_not_published() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch("export-second-name");
        let dest = dir.join("t.csv");
        fs::write(&dest, b"x").unwrap();
        fs::set_permissions(&dest, fs::Permissions::from_mode(0o666)).unwrap();
        let kept = dir.join("kept");
        let other = kept.clone();
        let (outcome, _) = drive_fake_export(&dest, "exportDatabase", None, move |temp| {
            fs::write(temp, b"abcdefghij").unwrap();
            fs::set_permissions(temp, fs::Permissions::from_mode(0o600)).unwrap();
            fs::hard_link(temp, &other).unwrap();
            let (dev, ino) = reported_file(temp);
            serde_json::json!({ "success": true, "bytesWritten": 10, "fileDev": dev, "fileIno": ino })
        });
        let err = outcome.expect_err("a file with a second name must not be published");
        assert!(err.contains("ERR_NATIVE_EXPORT_FAILED"), "{err}");
        let mode = fs::metadata(&kept).unwrap().permissions().mode() & 0o7777;
        assert_eq!(mode, 0o600, "the file must not take dest's old mode");
        assert_eq!(fs::read(&dest).unwrap(), b"x", "dest must be untouched");
        assert_no_export_temp_dirs(&dir);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// On Unix the shell always names the staging folder, so a success that does
    /// not say which file the sidecar made is malformed.
    #[cfg(unix)]
    #[test]
    fn an_export_success_that_does_not_name_its_file_is_refused() {
        let dir = scratch("export-unnamed-file");
        let dest = dir.join("out.db");
        let (outcome, _) = drive_fake_export(&dest, "exportDatabase", None, |temp| {
            fs::write(temp, b"export bytes").unwrap();
            serde_json::json!({ "success": true, "bytesWritten": 12, "fileDev": null, "fileIno": null })
        });
        let err = outcome.expect_err("a success without the file's identity is malformed");
        assert!(err.contains("malformed export-result"), "{err}");
        assert!(!dest.exists(), "nothing may be published");
        assert_no_export_temp_dirs(&dir);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// The reviewer's scenario (macOS): dest's folder grants everyone, by an
    /// inherited entry, adding and removing files in every new subfolder, and
    /// denies this user delete, so the staging folder's access check fails (and
    /// its entries were put back, before `keep_inherited_entries_off_itself` tried
    /// the list as it was too). Someone then replaces the export with a hard link
    /// to a file of this user's. That file must keep its mode, whatever the staging
    /// folder's access list.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_staging_folder_whose_acl_was_put_back_still_never_modes_another_file() {
        use std::os::unix::fs::PermissionsExt;
        let root = scratch("export-acl-put-back");
        let dir = root.join("shared");
        fs::create_dir(&dir).unwrap();
        let dest = dir.join("t.csv");
        fs::write(&dest, b"x").unwrap();
        fs::set_permissions(&dest, fs::Permissions::from_mode(0o666)).unwrap();
        let me = String::from_utf8(Command::new("id").arg("-un").output().unwrap().stdout).unwrap();
        for ace in [
            "group:everyone allow add_file,delete_child,list,search,directory_inherit".to_string(),
            format!("user:{} deny delete,file_inherit,directory_inherit", me.trim()),
        ] {
            assert!(Command::new("chmod").arg("+a").arg(&ace).arg(&dir).status().unwrap().success(), "{ace}");
        }
        let victim = root.join("victim-secret");
        fs::write(&victim, b"0123456789").unwrap();
        fs::set_permissions(&victim, fs::Permissions::from_mode(0o600)).unwrap();
        let planted = victim.clone();
        let (outcome, _) = drive_fake_export(&dest, "exportDatabase", None, move |temp| {
            fs::write(temp, b"abcdefghij").unwrap();
            let (dev, ino) = reported_file(temp);
            // The deny entry binds this user only; the other user it stands in
            // for is not bound by it, so take it off the file before removing it.
            assert!(Command::new("chmod").arg("-N").arg(temp).status().unwrap().success());
            fs::remove_file(temp).unwrap();
            fs::hard_link(&planted, temp).unwrap();
            serde_json::json!({ "success": true, "bytesWritten": 10, "fileDev": dev, "fileIno": ino })
        });
        let mode = fs::metadata(&victim).unwrap().permissions().mode() & 0o7777;
        let _ = Command::new("chmod").arg("-R").arg("-N").arg(&root).status();
        assert_eq!(mode, 0o600, "the swapped-in file must keep its mode");
        assert!(outcome.is_err(), "a file the sidecar did not make must not be published: {outcome:?}");
        assert_eq!(fs::read(&dest).unwrap(), b"x", "dest must be untouched");
        fs::remove_dir_all(&root).unwrap();
    }

    /// Dest's folder hands every new subfolder an entry letting everyone add and
    /// remove files, and one denying this user delete (its owner can add both). This
    /// user's own files are then refused in the staging folder under either access
    /// list, so putting the list back would gain them nothing and open the folder to
    /// everyone: it must stay marked, and the export go ahead.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_staging_folder_this_user_is_refused_in_either_way_stays_closed_to_others() {
        let root = scratch("export-acl-either-way");
        let dir = root.join("shared");
        fs::create_dir(&dir).unwrap();
        let me = String::from_utf8(Command::new("id").arg("-un").output().unwrap().stdout).unwrap();
        for ace in [
            "group:everyone allow add_file,delete_child,list,search,directory_inherit".to_string(),
            format!("user:{} deny delete,file_inherit,directory_inherit", me.trim()),
        ] {
            assert!(Command::new("chmod").arg("+a").arg(&ace).arg(&dir).status().unwrap().success(), "{ace}");
        }
        let stage = ExportStage::create(&dir.join("out.db"));
        let listing = stage.as_ref().ok().map(|stage| {
            let out = Command::new("ls").arg("-led").arg(stage.target().parent().unwrap()).output().unwrap();
            String::from_utf8_lossy(&out.stdout).into_owned()
        });
        drop(stage);
        let _ = Command::new("chmod").arg("-R").arg("-N").arg(&root).status();
        fs::remove_dir_all(&root).unwrap();
        let listing = listing.expect("the export must go ahead");
        let entries: Vec<&str> = listing.lines().skip(1).collect();
        assert!(!entries.is_empty(), "{listing}");
        assert!(entries.iter().all(|entry| entry.contains("only_inherit")), "the entries were put back:\n{listing}");
    }

    #[test]
    fn export_table_args_are_forwarded_verbatim() {
        let dir = scratch("export-args");
        let dest = dir.join("t.csv");
        let args = serde_json::json!([
            { "table": "t" }, null, null, null,
            { "format": "csv", "maxExportBytes": 536870912u64 }
        ]);
        let expected = args.clone();
        let (outcome, env) = drive_fake_export(&dest, "exportTable", Some(args), |temp| {
            fs::write(temp, b"a,b\n1,2\n").unwrap();
            serde_json::json!({ "success": true, "bytesWritten": 8 })
        });
        assert_eq!(outcome.unwrap(), "t.csv");
        assert_eq!(env.pointer("/content/method").unwrap(), "exportTable");
        assert_eq!(env.pointer("/content/args").unwrap(), &expected);
        assert_eq!(fs::read(&dest).unwrap(), b"a,b\n1,2\n");
        assert_no_export_temp_dirs(&dir);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn export_error_reply_cleans_the_temp_dir_and_leaves_no_dest() {
        let dir = scratch("export-err");
        let dest = dir.join("out.db");
        let (outcome, _env) = drive_fake_export(&dest, "exportDatabase", None, |_temp| {
            serde_json::json!({ "success": false,
                "error": { "name": "Error", "message": "disk full", "code": "ENOSPC" } })
        });
        let err = outcome.unwrap_err();
        assert!(err.contains("ERR_NATIVE_EXPORT_FAILED"), "{err}");
        assert!(err.contains("ENOSPC") && err.contains("disk full"), "{err}");
        assert!(!dest.exists(), "no partial dest file may exist");
        assert_no_export_temp_dirs(&dir);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// A success reply whose file is missing, or whose size disagrees with
    /// the reported bytesWritten, must fail closed — never publish to dest.
    #[test]
    fn export_success_reply_must_match_the_file_on_disk() {
        let dir = scratch("export-liar");
        let dest = dir.join("out.db");
        // No file written at all.
        let (outcome, _env) = drive_fake_export(&dest, "exportDatabase", None, |_temp| {
            serde_json::json!({ "success": true, "bytesWritten": 12 })
        });
        let err = outcome.unwrap_err();
        assert!(err.contains("ERR_NATIVE_EXPORT_FAILED"), "{err}");
        assert!(!dest.exists());
        // File written but the reported size disagrees.
        let (outcome, _env) = drive_fake_export(&dest, "exportDatabase", None, |temp| {
            fs::write(temp, b"short").unwrap();
            serde_json::json!({ "success": true, "bytesWritten": 999 })
        });
        let err = outcome.unwrap_err();
        assert!(err.contains("ERR_NATIVE_EXPORT_FAILED"), "{err}");
        assert!(!dest.exists());
        assert_no_export_temp_dirs(&dir);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// Defense in depth behind the 0700 dir: were a symlink ever to sit at
    /// the temp target when the move begins, the shell refuses to follow it
    /// (the sidecar's own 'wx' open is the first line; the live e2e proves
    /// that one against the real binary).
    #[cfg(unix)]
    #[test]
    fn export_refuses_a_symlink_at_the_temp_target() {
        use std::os::unix::fs::symlink;
        let dir = scratch("export-symlink");
        let victim = dir.join("victim.txt");
        fs::write(&victim, b"victim contents").unwrap();
        let dest = dir.join("out.db");
        let victim_for_act = victim.clone();
        let (outcome, _env) = drive_fake_export(&dest, "exportDatabase", None, move |temp| {
            symlink(&victim_for_act, temp).unwrap();
            serde_json::json!({ "success": true, "bytesWritten": 15 })
        });
        let err = outcome.unwrap_err();
        assert!(err.contains("ERR_NATIVE_EXPORT_FAILED"), "{err}");
        assert_eq!(fs::read(&victim).unwrap(), b"victim contents");
        assert!(!dest.exists());
        assert_no_export_temp_dirs(&dir);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// An export over an existing file takes that file's mode, and the staged file is
    /// moved, not copied.
    #[cfg(unix)]
    #[test]
    fn an_export_over_a_file_keeps_its_mode() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch("export-keeps-mode");
        let dest = dir.join("secret.db");
        fs::write(&dest, b"old").unwrap();
        fs::set_permissions(&dest, fs::Permissions::from_mode(0o600)).unwrap();
        let (outcome, _env) = drive_fake_export(&dest, "exportDatabase", None, |temp| {
            fs::write(temp, b"new contents").unwrap();
            serde_json::json!({ "success": true, "bytesWritten": 12 })
        });
        outcome.unwrap();
        assert_eq!(fs::read(&dest).unwrap(), b"new contents");
        let mode = fs::metadata(&dest).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "mode was changed to {mode:o}");
        assert_no_export_temp_dirs(&dir);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// A symlink planted at DEST is replaced, never followed, matching
    /// `write_atomically`'s final-component semantics (rename(2) replaces newpath
    /// symlinks).
    #[cfg(unix)]
    #[test]
    fn an_export_replaces_a_link_at_dest_rather_than_follow_it() {
        use std::os::unix::fs::symlink;
        let dir = scratch("export-link-dest");
        let victim = dir.join("victim.txt");
        fs::write(&victim, b"victim contents").unwrap();
        let dest = dir.join("planted.db");
        symlink(&victim, &dest).unwrap();
        let (outcome, _env) = drive_fake_export(&dest, "exportDatabase", None, |temp| {
            fs::write(temp, b"real export").unwrap();
            serde_json::json!({ "success": true, "bytesWritten": 11 })
        });
        outcome.unwrap();
        assert_eq!(fs::read(&victim).unwrap(), b"victim contents");
        assert!(fs::symlink_metadata(&dest).unwrap().file_type().is_file(), "dest must now be a regular file");
        assert_eq!(fs::read(&dest).unwrap(), b"real export");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// F37, between the mkdir and the open: someone who can rename entries in dest's
    /// folder puts another folder (here one of this user's, with a file in it) at the
    /// staging name. It must be refused and left exactly as it was: not given 0700,
    /// not marked, not emptied.
    #[cfg(unix)]
    #[test]
    fn a_staging_folder_never_adopts_a_folder_put_at_its_name_before_it_is_opened() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch("export-adopt");
        let planted = dir.join("users-folder");
        fs::create_dir(&planted).unwrap();
        fs::write(planted.join("keep.txt"), b"keep").unwrap();
        fs::set_permissions(&planted, fs::Permissions::from_mode(0o755)).unwrap();
        let (root, source) = (dir.clone(), planted.clone());
        let outcome = crate::folder::with_mkdir_hook(
            move |name| {
                let made = root.join(name);
                fs::rename(&made, root.join("made-moved")).unwrap();
                fs::rename(&source, &made).unwrap();
            },
            || ExportStage::create(&dir.join("out.db")).map(drop),
        );
        let taken = fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .find(|e| e.file_name().to_string_lossy().starts_with(".sqlite-export-"))
            .map(|e| e.path());
        let mode = taken.as_ref().map(|t| fs::metadata(t).unwrap().permissions().mode() & 0o7777);
        let kept = taken.as_ref().and_then(|t| fs::read(t.join("keep.txt")).ok());
        fs::remove_dir_all(&dir).unwrap();
        assert!(outcome.is_err(), "a folder put at the staging name was adopted (then: mode {mode:?}, file {kept:?})");
        assert_eq!(mode, Some(0o755), "the planted folder's mode was changed, or it was removed");
        assert_eq!(kept.as_deref(), Some(&b"keep"[..]), "the planted folder was emptied");
    }

    /// An export into a folder its user may enter and write but not list (a drop box)
    /// still lands, as a save into one does.
    #[cfg(unix)]
    #[test]
    fn an_export_into_a_folder_that_cannot_be_listed_still_works() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch("export-drop-box");
        let dest = dir.join("out.db");
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o300)).unwrap();
        let (outcome, _env) = drive_fake_export(&dest, "exportDatabase", None, |temp| {
            fs::write(temp, b"export bytes").unwrap();
            serde_json::json!({ "success": true, "bytesWritten": 12 })
        });
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        let landed = fs::read(&dest).ok();
        fs::remove_dir_all(&dir).unwrap();
        outcome.unwrap();
        assert_eq!(landed.as_deref(), Some(&b"export bytes"[..]));
    }

    /// Issue 7: an answer that took the request off the pending map just before the
    /// timeout cancelled it never looks for the parked staging folder; the timeout must
    /// then wait for that answer and release the folder, not leave it until the
    /// sidecar process is reaped.
    #[test]
    fn a_timed_out_export_whose_answer_was_already_taken_still_releases_its_folder() {
        let dir = scratch("export-taken-answer");
        let (core, _writer_rx) = export_core();
        let key = MessageKey::Str("__shell_export_taken".into());
        let rx = core.submit(key.clone(), "{}").unwrap();
        let stage = ExportStage::create(&dir.join("out.db")).unwrap();
        let staged = stage.target().parent().unwrap().to_path_buf();
        core.park(key.clone(), Box::new(stage));
        // route_payload has the request and delivers its answer a moment later.
        let taken = core.pending.lock().unwrap().remove(&key).unwrap();
        let deliver = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            taken.respond(Ok("{}".into()));
        });
        settle_timed_out_export(&core, &key, &rx);
        deliver.join().unwrap();
        let left = staged.exists();
        fs::remove_dir_all(&dir).unwrap();
        assert!(!left, "the staging folder stayed parked after the sidecar answered");
    }

    /// An export into a folder that is gone fails with the words the path-based code used.
    #[test]
    fn an_export_to_a_folder_that_is_gone_says_what_it_always_said() {
        let dir = scratch("export-gone-folder");
        let Err(err) = ExportStage::create(&dir.join("gone").join("out.db")) else {
            panic!("an export into a missing folder must fail")
        };
        fs::remove_dir_all(&dir).unwrap();
        assert!(err.starts_with("ERR_NATIVE_EXPORT_FAILED: could not create the export temp directory "), "{err}");
    }

    /// The staging folder a sidecar writes into sits in the destination's folder, where
    /// whoever can rename entries can swap it for one of their own. Whatever the sidecar
    /// was steered into writing, the shell publishes only from the staging folder it
    /// made, never from what now sits at that name.
    #[cfg(unix)]
    #[test]
    fn an_export_never_publishes_from_a_staging_folder_swapped_under_it() {
        let dir = scratch("export-swapped-stage");
        let dest = dir.join("out.db");
        let (outcome, _env) = drive_fake_export(&dest, "exportDatabase", None, |temp| {
            let stage = temp.parent().unwrap();
            fs::rename(stage, PathBuf::from(format!("{}-away", stage.display()))).unwrap();
            fs::create_dir(stage).unwrap();
            fs::write(temp, b"attacker!!!!").unwrap();
            serde_json::json!({ "success": true, "bytesWritten": 12 })
        });
        let published = fs::read(&dest).ok();
        fs::remove_dir_all(&dir).unwrap();
        assert_ne!(published.as_deref(), Some(&b"attacker!!!!"[..]), "a swapped-in file was published ({outcome:?})");
        let err = outcome.unwrap_err();
        assert!(err.contains("ERR_NATIVE_EXPORT_FAILED"), "{err}");
    }

    /// F22: a hard link to another of the user's files put at the staging name, inside a
    /// swapped staging folder, must not receive the destination's mode, and must not be
    /// published in the export's place.
    #[cfg(unix)]
    #[test]
    fn an_export_cannot_chmod_a_file_linked_into_a_swapped_staging_folder() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch("export-linked-victim");
        let victim = dir.join("victim");
        fs::write(&victim, b"victim bytes").unwrap();
        fs::set_permissions(&victim, fs::Permissions::from_mode(0o600)).unwrap();
        let dest = dir.join("out.db");
        fs::write(&dest, b"old").unwrap();
        fs::set_permissions(&dest, fs::Permissions::from_mode(0o666)).unwrap();
        let linked = victim.clone();
        let (outcome, _env) = drive_fake_export(&dest, "exportDatabase", None, move |temp| {
            let stage = temp.parent().unwrap();
            fs::rename(stage, PathBuf::from(format!("{}-away", stage.display()))).unwrap();
            fs::create_dir(stage).unwrap();
            fs::hard_link(&linked, temp).unwrap();
            serde_json::json!({ "success": true, "bytesWritten": 12 })
        });
        let mode = fs::metadata(&victim).unwrap().permissions().mode() & 0o7777;
        let dest_now = fs::read(&dest).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(mode, 0o600, "the destination's mode went onto another file ({outcome:?})");
        assert_eq!(dest_now, b"old", "another file was published as the export");
        assert!(outcome.is_err());
    }

    /// F37: the cleanup removes what the export made and nothing else. A folder renamed
    /// to the staging name keeps its contents.
    #[cfg(unix)]
    #[test]
    fn an_export_cleanup_never_empties_a_folder_renamed_into_its_place() {
        let dir = scratch("export-cleanup-swap");
        let dest = dir.join("out.db");
        let (outcome, _env) = drive_fake_export(&dest, "exportDatabase", None, |temp| {
            let stage = temp.parent().unwrap();
            fs::rename(stage, PathBuf::from(format!("{}-away", stage.display()))).unwrap();
            fs::create_dir(stage).unwrap();
            fs::write(stage.join("precious"), b"keep me").unwrap();
            serde_json::json!({ "success": false, "error": { "name": "Error", "message": "gave up" } })
        });
        let kept: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.path().join("precious").exists())
            .collect();
        fs::remove_dir_all(&dir).unwrap();
        assert!(outcome.is_err());
        assert_eq!(kept.len(), 1, "the cleanup emptied a folder it did not make");
    }

    /// The parent-folder route, for an export: the destination's folder is swapped for a
    /// link to another folder while the sidecar works. The export is published into the
    /// folder the shell settled on, and nothing appears in the other one.
    #[cfg(unix)]
    #[test]
    fn an_export_lands_in_the_folder_it_settled_on_when_the_path_is_swapped() {
        use std::os::unix::fs::symlink;
        let root = scratch("export-swap-folder");
        let folder = root.join("d");
        fs::create_dir(&folder).unwrap();
        let dest = folder.join("out.db");
        let elsewhere = root.join("elsewhere");
        fs::create_dir(&elsewhere).unwrap();
        let moved = root.join("d-moved");
        let (from, to, lure) = (folder.clone(), moved.clone(), elsewhere.clone());
        let (outcome, _env) = drive_fake_export(&dest, "exportDatabase", None, move |temp| {
            fs::write(temp, b"real export!").unwrap();
            let (dev, ino) = reported_file(temp);
            let stage_name = temp.parent().unwrap().file_name().unwrap().to_os_string();
            fs::rename(&from, &to).unwrap();
            fs::create_dir(lure.join(&stage_name)).unwrap();
            fs::write(lure.join(&stage_name).join("export"), b"attacker!!!!").unwrap();
            symlink(&lure, &from).unwrap();
            serde_json::json!({ "success": true, "bytesWritten": 12, "fileDev": dev, "fileIno": ino })
        });
        let in_elsewhere = fs::read(elsewhere.join("out.db")).ok();
        let in_moved = fs::read(moved.join("out.db")).ok();
        fs::remove_dir_all(&root).unwrap();
        assert_eq!(in_elsewhere, None, "the export was published through the swapped path ({outcome:?})");
        outcome.unwrap();
        assert_eq!(in_moved.as_deref(), Some(&b"real export!"[..]));
    }

    /// After `EXPORT_TIMEOUT` the sidecar may still write to the path it was given, so
    /// the shell keeps the staging folder (and its name) until the sidecar answers or
    /// ends; only then does it go.
    #[test]
    fn a_timed_out_export_keeps_its_staging_folder_until_the_sidecar_answers() {
        let dir = scratch("export-late-answer");
        let dest = dir.join("out.db");
        let (core, writer_rx) = export_core();
        let err = export_to_dest(&core, "exportDatabase", None, &dest, Duration::from_millis(100)).unwrap_err();
        assert!(err.contains("ERR_NATIVE_EXPORT_TIMEOUT"), "{err}");
        let env: serde_json::Value = serde_json::from_slice(&writer_rx.recv().unwrap()).unwrap();
        let temp = PathBuf::from(env.pointer("/content/tempPath").unwrap().as_str().unwrap());
        let stage = temp.parent().unwrap().to_path_buf();
        let kept = stage.is_dir();
        let late = serde_json::json!({ "channel": "shell", "content": {
            "kind": "export-result", "messageId": env.pointer("/content/messageId").unwrap().clone(),
            "success": true, "bytesWritten": 0 } });
        route_payload(&core, late.to_string().into_bytes());
        let released = Instant::now();
        while stage.exists() && released.elapsed() < Duration::from_secs(5) {
            std::thread::sleep(Duration::from_millis(10));
        }
        let gone = !stage.exists();
        fs::remove_dir_all(&dir).unwrap();
        assert!(kept, "the staging folder was released while the sidecar could still write into it");
        assert!(gone, "the late answer must release the staging folder");
        assert!(!dest.exists());
    }

    /// macOS: a folder made inside another takes the entries of its access list that are
    /// marked to be inherited by folders. The staging folder must not let anyone those
    /// entries name add or remove files in it, and the export file made inside must still
    /// take what a file made in an ordinary folder there takes.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_staging_folder_takes_no_access_from_the_folder_it_is_made_in() {
        let root = scratch("export-inherited-acl");
        let folder = root.join("shared");
        fs::create_dir(&folder).unwrap();
        let ace = "user:nobody allow add_file,add_subdirectory,delete_child,file_inherit,directory_inherit";
        let added = Command::new("chmod").arg("+a").arg(ace).arg(&folder).output().unwrap();
        assert!(added.status.success(), "{}", String::from_utf8_lossy(&added.stderr));
        let entries = |path: &Path| -> Vec<String> {
            let out = Command::new("ls").arg("-led").arg(path).output().unwrap();
            String::from_utf8_lossy(&out.stdout)
                .lines()
                .skip(1)
                .map(|line| line.split_once(": ").map(|(_, entry)| entry.trim().to_string()).unwrap_or_default())
                .collect()
        };
        // What base gives a file made in an ordinary folder inside `folder`.
        let plain = folder.join("plain");
        fs::create_dir(&plain).unwrap();
        fs::write(plain.join("f"), b"x").unwrap();
        let expected = entries(&plain.join("f"));
        let dest = folder.join("out.db");
        let seen = std::sync::Arc::new(Mutex::new(Vec::new()));
        let saw = std::sync::Arc::clone(&seen);
        let (outcome, _env) = drive_fake_export(&dest, "exportDatabase", None, move |temp| {
            *saw.lock().unwrap() = entries(temp.parent().unwrap());
            fs::write(temp, b"export bytes").unwrap();
            serde_json::json!({ "success": true, "bytesWritten": 12 })
        });
        let published = entries(&dest);
        let stage_entries = seen.lock().unwrap().clone();
        fs::remove_dir_all(&root).unwrap();
        outcome.unwrap();
        assert!(!expected.is_empty(), "the folder's entry must reach a file made below it");
        assert!(
            stage_entries.iter().all(|entry| entry.contains("only_inherit")),
            "an inherited entry applies to the staging folder itself: {stage_entries:?}"
        );
        assert_eq!(published, expected, "the export's access list differs from what a file made there gets");
    }

    /// The sidecar's documented non-reply behaviour (unknown kind / stale
    /// bundle → DROP with a stderr log) must never strand the shell: the
    /// bounded timeout fires, the pending entry is unregistered and no dest file
    /// exists. The temp dir stays while the sidecar may still write to it, and
    /// goes once the sidecar fails (or answers late: see
    /// `a_timed_out_export_keeps_its_staging_folder_until_the_sidecar_answers`).
    #[test]
    fn export_timeout_surfaces_structurally_and_cleans_up() {
        let dir = scratch("export-timeout");
        let dest = dir.join("out.csv");
        let (core, writer_rx) = export_core(); // held, never served: the drop case
        let started = Instant::now();
        let err = export_to_dest(
            &core,
            "exportTable",
            Some(serde_json::json!([{ "table": "t" }])),
            &dest,
            Duration::from_millis(100),
        )
        .unwrap_err();
        assert!(err.contains("ERR_NATIVE_EXPORT_TIMEOUT"), "{err}");
        assert!(started.elapsed() < Duration::from_secs(3), "the timeout must be bounded");
        assert!(
            core.pending.lock().unwrap().is_empty(),
            "the timed-out entry must be unregistered"
        );
        assert!(!dest.exists());
        let kept = fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().starts_with(".sqlite-export-"))
            .count();
        assert_eq!(kept, 1, "the sidecar may still write to the temp dir: it stays");
        // A fanout comes before the process is reaped (shutdown_handle): still kept.
        core.fail_all("ERR_NATIVE_SIDECAR_EXITED: gone");
        let still = fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().starts_with(".sqlite-export-"))
            .count();
        assert_eq!(still, 1, "released before the sidecar was reaped");
        core.release_parked();
        assert_no_export_temp_dirs(&dir);
        drop(writer_rx);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// The reader thread and a close both release what exports parked once the process is
    /// reaped (`reader_thread`, `shutdown_handle`). The second to come found nothing left to
    /// take and returned at once, while the first was still removing a staging folder: a
    /// close could return with the folder, and the partial export in it, still in dest's
    /// folder (6 of 960 closes during an export under load, all among the 11 where the
    /// reader released first), and an app exit (`close_all_sidecars`, which joins no reader
    /// thread) could end the process there. A second release now returns only once the
    /// first has dropped everything parked.
    #[test]
    fn a_second_release_returns_only_once_the_first_has_dropped_what_was_parked() {
        let (core, _writer_rx) = export_core();
        let (slow, state) = SlowDrop::new(300);
        core.park(MessageKey::Str("__shell_export_slow".into()), Box::new(slow));
        let first = {
            let core = Arc::clone(&core);
            std::thread::spawn(move || core.release_parked())
        };
        wait_until(&state.0, "the first release never dropped what was parked");
        core.release_parked();
        assert!(
            state.1.load(Ordering::SeqCst),
            "the second release returned while the first was still dropping what was parked"
        );
        first.join().unwrap();
    }

    /// An export the fanout woke parks its staging folder only when its thread runs. One
    /// that ran after what was parked had been released (here by the reader thread, before
    /// the close) found the release done, and `park` dropped its folder on that thread
    /// after the close had returned, where an app exit could end the process first. A close
    /// now returns only once every export it woke has parked or dropped its folder.
    #[test]
    fn a_close_waits_for_an_export_that_parks_after_the_release() {
        let (core, _writer_rx) = export_core();
        // Well inside EXPORT_SETTLE_WAIT.
        let (keep, state) = SlowDrop::new(200);
        let exporter = {
            let core = Arc::clone(&core);
            std::thread::spawn(move || {
                export_via_sidecar(&core, "exportTable", "/nowhere/export", serde_json::Value::Null, None, None, Duration::from_secs(60), keep)
                    .map(|_| ())
            })
        };
        let deadline = Instant::now() + Duration::from_secs(10);
        while core.pending.lock().unwrap().is_empty() {
            assert!(Instant::now() < deadline, "the export was never sent");
            std::thread::sleep(Duration::from_millis(1));
        }
        let child = Arc::new(Mutex::new(placeholder_child()));
        {
            // Woken while the release holds what was parked, so it parks after it.
            let mut parked = core.parked.lock().unwrap();
            core.fail_all("ERR_NATIVE_SIDECAR_EXITED: closed by native_close");
            drop(parked.take());
        }
        shutdown_handle(SidecarHandle::unclaimed(Arc::clone(&core), child), "ERR_NATIVE_SIDECAR_EXITED: closed by native_close");
        assert!(
            state.1.load(Ordering::SeqCst),
            "the close returned before the export it woke had dropped its staging folder"
        );
        let failed = exporter.join().unwrap().unwrap_err();
        assert!(failed.contains("closed by native_close"), "{failed}");
    }

    /// A late answer releases its export's staging folder off the reader thread
    /// (`route_payload`). A close whose release came after that found nothing parked and
    /// returned while the folder was still being removed, where an app exit could end the
    /// process first. A close now waits for that removal too.
    #[test]
    fn a_close_waits_for_the_folder_a_late_answer_released() {
        let (core, _writer_rx) = export_core();
        let (slow, state) = SlowDrop::new(200);
        core.park(MessageKey::Str("__shell_export_late".into()), Box::new(slow));
        let late = serde_json::json!({ "channel": "shell", "content": {
            "kind": "export-result", "messageId": "__shell_export_late", "success": true, "bytesWritten": 0 } });
        route_payload(&core, late.to_string().into_bytes());
        wait_until(&state.0, "the late answer never released the folder");
        close_placeholder(&core);
        assert!(
            state.1.load(Ordering::SeqCst),
            "the close returned while the folder a late answer released was still being removed"
        );
    }

    /// The same for a timed-out export whose answer had already taken the request: it
    /// waits for that answer and releases its folder on its own thread
    /// (`settle_timed_out_export`).
    #[test]
    fn a_close_waits_for_the_folder_a_timed_out_export_released_after_its_answer() {
        let (core, _writer_rx) = export_core();
        let (slow, state) = SlowDrop::new(200);
        let key = MessageKey::Str("__shell_export_taken".into());
        core.park(key.clone(), Box::new(slow));
        let (tx, rx) = mpsc::channel::<RpcOutcome>();
        tx.send(Ok("{}".into())).unwrap();
        let settling = {
            let core = Arc::clone(&core);
            std::thread::spawn(move || settle_timed_out_export(&core, &key, &rx))
        };
        wait_until(&state.0, "the taken answer never released the folder");
        close_placeholder(&core);
        assert!(
            state.1.load(Ordering::SeqCst),
            "the close returned while the folder a timed-out export released was still being removed"
        );
        settling.join().unwrap();
    }

    /// Closes `core` as a tab close does, with a child that has nothing to wait for.
    fn close_placeholder(core: &Arc<SidecarCore>) {
        shutdown_handle(
            SidecarHandle::unclaimed(Arc::clone(core), Arc::new(Mutex::new(placeholder_child()))),
            "ERR_NATIVE_SIDECAR_EXITED: closed by native_close",
        );
    }

    /// Stands in for a staging folder whose removal takes a while: dropping it sets
    /// `state.0`, sleeps `ms`, then sets `state.1`, so a test can tell whether a call
    /// returned before the removal was done.
    struct SlowDrop {
        ms: u64,
        state: Arc<(std::sync::atomic::AtomicBool, std::sync::atomic::AtomicBool)>,
    }

    impl SlowDrop {
        #[allow(clippy::type_complexity)]
        fn new(ms: u64) -> (Self, Arc<(std::sync::atomic::AtomicBool, std::sync::atomic::AtomicBool)>) {
            let state = Arc::new((std::sync::atomic::AtomicBool::new(false), std::sync::atomic::AtomicBool::new(false)));
            (SlowDrop { ms, state: Arc::clone(&state) }, state)
        }
    }

    impl Drop for SlowDrop {
        fn drop(&mut self) {
            self.state.0.store(true, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(self.ms));
            self.state.1.store(true, Ordering::SeqCst);
        }
    }

    fn wait_until(flag: &std::sync::atomic::AtomicBool, never: &str) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !flag.load(Ordering::SeqCst) {
            assert!(Instant::now() < deadline, "{never}");
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    /// A dead sidecar refuses the submit with its recorded reason; the temp
    /// dir must still be cleaned up.
    #[test]
    fn export_against_a_dead_sidecar_cleans_up() {
        let dir = scratch("export-dead");
        let dest = dir.join("out.db");
        let (core, _writer_rx) = export_core();
        core.fail_all("ERR_NATIVE_SIDECAR_EXITED: gone");
        let err =
            export_to_dest(&core, "exportDatabase", None, &dest, Duration::from_secs(1)).unwrap_err();
        assert!(err.contains("ERR_NATIVE_SIDECAR_EXITED"), "{err}");
        assert!(!dest.exists());
        assert_no_export_temp_dirs(&dir);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// An over-cap export envelope (hostile/huge args) is refused BEFORE
    /// submit — it must never reach the writer thread, where an over-cap
    /// frame would kill the writer and fan out the whole session.
    #[test]
    fn export_oversized_args_are_refused_before_the_writer() {
        let dir = scratch("export-oversize");
        let dest = dir.join("out.csv");
        let (core, writer_rx) = export_core();
        let huge = serde_json::json!(["x".repeat(MAX_FRAME_BYTES as usize)]);
        let err = export_to_dest(&core, "exportTable", Some(huge), &dest, Duration::from_secs(1))
            .unwrap_err();
        assert!(err.contains("ERR_NATIVE_FRAME_TOO_LARGE"), "{err}");
        assert!(
            writer_rx.try_recv().is_err(),
            "nothing may have been enqueued toward the sidecar"
        );
        assert!(core.pending.lock().unwrap().is_empty());
        assert!(!dest.exists());
        assert_no_export_temp_dirs(&dir);
        fs::remove_dir_all(&dir).unwrap();
    }

    // -- live sidecar (requires built artifacts; run with --ignored) -------

    /// End-to-end against the REAL binary + committed bundle: spawn through
    /// the production launch path (env allowlist, cwd pin, handshake),
    /// initializeDatabase + fetchSchema through the production gate+submit
    /// flow, layer-3 refusal of a retarget, then clean EOF shutdown (exit 0).
    #[test]
    #[ignore = "needs viewer-dist/native artifacts (npm run build:viewer); run: cargo test --lib -- --ignored"]
    fn live_sidecar_end_to_end() {
        let native_dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("viewer-dist")
            .join("native");
        let paths = locate_native_dir(&[native_dir])
            .expect("build the native artifacts first: npm run build:viewer");

        let dir = scratch("live");
        let db = dir.join("live 東京 space.db");
        fs::write(&db, b"").unwrap(); // a zero-byte file is a valid empty SQLite db
        let bound = fs::canonicalize(&db).unwrap();
        let bound_str = bound.to_str().unwrap().to_string();

        let identity = FileIdentity::of(Path::new(&bound_str)).expect("identity");
        let (core, child) = launch_sidecar(&paths, &bound_str, false, identity).expect("spawn + handshake");

        let rpc = |method: &str, id: &str, payload: serde_json::Value| -> serde_json::Value {
            let envelope = serde_json::json!({
                "channel": "rpc",
                "content": { "kind": "invoke", "messageId": id, "targetMethod": method, "payload": payload }
            })
            .to_string();
            let key = gate_envelope(&envelope, &core.bound_path).expect("gate");
            let rx = core.submit(key, &envelope).expect("submit");
            let text = rx
                .recv_timeout(Duration::from_secs(15))
                .expect("response within 15s")
                .expect("rpc ok");
            serde_json::from_str(&text).expect("response parses")
        };

        let init = rpc(
            "initializeDatabase",
            "t-init",
            serde_json::json!(["live.db", { "path": bound_str, "readOnlyMode": false }]),
        );
        assert_eq!(init["content"]["success"], serde_json::json!(true), "{init}");

        let schema = rpc("fetchSchema", "t-schema", serde_json::json!([]));
        assert_eq!(schema["content"]["success"], serde_json::json!(true), "{schema}");

        // Layer 3 refuses a retarget BEFORE anything reaches the sidecar.
        let evil = serde_json::json!({
            "channel": "rpc",
            "content": { "kind": "invoke", "messageId": "t-evil", "targetMethod": "initializeDatabase",
                          "payload": ["x", { "path": "/etc/passwd" }] }
        })
        .to_string();
        let err = gate_envelope(&evil, &core.bound_path).unwrap_err();
        assert!(err.contains("ERR_NATIVE_PATH_MISMATCH"), "{err}");

        // Graceful shutdown: dropping the queue sender lets the writer drain
        // and close stdin (EOF); the sidecar exits 0.
        *core.writer_tx.lock().unwrap() = None;
        let status = wait_or_kill(&child, Duration::from_secs(5), false);
        assert!(status.contains("exit code 0"), "expected clean EOF exit, got: {status}");
        core.fail_all("test over");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// A sidecar started unbound, against the real binary: bound by the
    /// shell's frame it opens exactly the file it was bound to (in a path with
    /// non-ASCII characters and a space, which never crossed an argv), answers
    /// as a spawned one does, and refuses another path (layer 2). One that
    /// reads anything but the bind first, or a second bind, exits with the
    /// usage code without opening anything.
    #[test]
    #[ignore = "needs viewer-dist/native artifacts (npm run build:viewer); run: cargo test --lib -- --ignored"]
    fn live_started_sidecar_is_bound_by_the_shell_once() {
        let native_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("viewer-dist").join("native");
        let paths = locate_native_dir(&[native_dir]).expect("build the native artifacts first: npm run build:viewer");
        let dir = scratch("live-started");
        let db = dir.join("started 東京 space.db");
        fs::write(&db, b"").unwrap();
        let bound = fs::canonicalize(&db).unwrap().to_str().unwrap().to_string();
        let identity = FileIdentity::of(Path::new(&bound)).expect("identity");

        let (core, child) = bind_spare(spawn_unbound(&paths).expect("spawn unbound"), &bound, false, identity)
            .expect("bind + handshake");
        let rpc = |method: &str, id: &str, payload: serde_json::Value| -> serde_json::Value {
            let envelope = serde_json::json!({
                "channel": "rpc",
                "content": { "kind": "invoke", "messageId": id, "targetMethod": method, "payload": payload }
            })
            .to_string();
            let key = gate_envelope(&envelope, &core.bound_path).expect("gate");
            let rx = core.submit(key, &envelope).expect("submit");
            serde_json::from_str(&rx.recv_timeout(Duration::from_secs(15)).expect("answer").expect("rpc ok")).expect("parses")
        };
        let init = rpc("initializeDatabase", "s-init", serde_json::json!(["started.db", { "path": bound, "readOnlyMode": false }]));
        assert_eq!(init["content"]["success"], serde_json::json!(true), "{init}");
        assert_eq!(init["content"]["data"]["moduleCandidates"], serde_json::json!(0), "{init}");
        let made = rpc("runQuery", "s-write", serde_json::json!(["CREATE TABLE started_here (x)"]));
        assert_eq!(made["content"]["success"], serde_json::json!(true), "{made}");
        // Layer 2 holds after a bind as after an argv: another path is refused
        // by the sidecar itself (sent past the shell's gate on purpose).
        let other = dir.join("other.db");
        fs::write(&other, b"").unwrap();
        let other_str = fs::canonicalize(&other).unwrap().to_str().unwrap().to_string();
        let retarget = serde_json::json!({
            "channel": "rpc",
            "content": { "kind": "invoke", "messageId": "s-other", "targetMethod": "initializeDatabase",
                          "payload": ["other.db", { "path": other_str, "readOnlyMode": false }] }
        })
        .to_string();
        let refused: serde_json::Value = serde_json::from_str(
            &core.submit(MessageKey::Str("s-other".into()), &retarget).expect("submit")
                .recv_timeout(Duration::from_secs(15)).expect("answer").expect("rpc ok"),
        )
        .unwrap();
        assert_eq!(refused["content"]["success"], serde_json::json!(false), "{refused}");
        assert!(refused["content"]["errorMessage"].as_str().unwrap_or("").contains("other than the one this sidecar was"), "{refused}");
        *core.writer_tx.lock().unwrap() = None;
        let status = wait_or_kill(&child, Duration::from_secs(5), false);
        assert!(status.contains("exit code 0"), "expected clean EOF exit, got: {status}");
        core.fail_all("test over");

        // A second bind, and an RPC before any bind: both end the process
        // with the usage code (2), and the file stays as it was.
        let before = fs::read(&other).unwrap();
        let other_identity = FileIdentity::of(&other).expect("identity");
        for first in [
            vec![bind_frame(&other_str, false, &other_identity), bind_frame(&other_str, false, &other_identity)],
            vec![serde_json::json!({ "channel": "rpc", "content": { "kind": "invoke", "messageId": "early",
                "targetMethod": "initializeDatabase", "payload": ["other.db", { "path": other_str }] } }).to_string()],
            vec![serde_json::json!({ "channel": "shell", "content": { "kind": "bind", "path": "", "mode": "rw" } }).to_string()],
        ] {
            let (core, child) = wire_child(spawn_unbound(&paths).expect("spawn unbound"), &other_str, None).expect("wire");
            for frame in &first {
                let _ = core.send_unanswered(frame);
            }
            let status = wait_or_kill(&child, Duration::from_secs(10), false);
            assert!(status.contains("exit code 2"), "a frame before a valid bind, or a second bind, ends the sidecar: {status}");
            core.fail_all("test over");
        }
        assert_eq!(fs::read(&other).unwrap(), before, "nothing opened or wrote the file");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// The window's started sidecar: kept once, killed with the window's
    /// sidecars, never stored after the registry is latched shut, and a dead
    /// one is dropped rather than bound.
    #[cfg(unix)]
    #[test]
    fn a_started_sidecar_lives_with_its_window() {
        let sleeper = || Command::new("sleep").arg("30").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
        let manager = NativeSidecar::default();
        store_spare(&manager, sleeper());
        let pid = manager.spare.lock().unwrap().as_ref().unwrap().id();
        // A second is killed, not kept beside it.
        let second = sleeper();
        let second_pid = second.id();
        store_spare(&manager, second);
        assert_eq!(manager.spare.lock().unwrap().as_ref().unwrap().id(), pid);
        // Killed and reaped: no process answers to its pid.
        assert!(
            !Command::new("kill").arg("-0").arg(second_pid.to_string()).stderr(Stdio::null()).status().is_ok_and(|s| s.success()),
            "the second started sidecar was killed"
        );
        // Taken alive.
        let mut taken = take_spare(&manager).expect("alive");
        assert_eq!(taken.id(), pid);
        assert!(manager.spare.lock().unwrap().is_none());
        let _ = taken.kill();
        let _ = taken.wait();
        // A dead one is dropped, not handed out.
        let mut dead = Command::new("true").stdin(Stdio::piped()).spawn().unwrap();
        let _ = dead.wait();
        *manager.spare.lock().unwrap() = Some(dead);
        assert!(take_spare(&manager).is_none());
        // Killed by the drain, and refused once latched shut.
        store_spare(&manager, sleeper());
        let drained = drain_registry(&manager, true);
        assert!(drained.is_empty());
        assert!(manager.spare.lock().unwrap().is_none());
        store_spare(&manager, sleeper());
        assert!(manager.spare.lock().unwrap().is_none(), "no started sidecar after the window's registry is shut");
    }

    /// The bind frame is the shell channel's, carries the canonical path and
    /// mode verbatim, and nothing a page sends can be one: the gate forwards
    /// channel "rpc" alone.
    #[test]
    fn the_bind_frame_is_the_shells_alone() {
        // The pin as the runtime's stat spells it: a macOS dev_t is signed.
        let identity = FileIdentity { dev: (-2009560679i64) as u64, ino: 1191720065 };
        let frame: serde_json::Value = serde_json::from_str(&bind_frame("/tmp/a \"b\".db", true, &identity)).unwrap();
        assert_eq!(
            frame,
            serde_json::json!({ "channel": "shell", "content": {
                "kind": "bind", "path": "/tmp/a \"b\".db", "mode": "ro", "identity": "-2009560679:1191720065"
            } })
        );
        assert_eq!(FileIdentity { dev: 16777232, ino: 42 }.sidecar_argument(), "16777232:42");
        let err = gate_envelope(&bind_frame("/tmp/a.db", false, &identity), "/tmp/a.db").unwrap_err();
        assert!(err.contains("envelope.channel must be"), "{err}");
    }

    /// The page route against the real sidecar, through the production
    /// registry and `page_awaited`: a plain page comes back packed, with the
    /// request's messageId and a structure the shell accepts; a page the
    /// sidecar does not pack (no packed option, a WITHOUT ROWID table's
    /// identity page) comes back as its JSON answer; a refused method never
    /// reaches the sidecar.
    #[test]
    #[ignore = "needs viewer-dist/native artifacts (npm run build:viewer); run: cargo test --lib -- --ignored"]
    fn live_page_route_end_to_end() {
        let native_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("viewer-dist").join("native");
        let paths = locate_native_dir(&[native_dir]).expect("build the native artifacts first: npm run build:viewer");
        let dir = scratch("live-page");
        let db = dir.join("page.db");
        fs::write(&db, b"").unwrap();
        let bound = fs::canonicalize(&db).unwrap().to_str().unwrap().to_string();
        let manager = NativeSidecar::default();
        let identity = FileIdentity::of(Path::new(&bound)).expect("identity");
        let (core, child) = launch_sidecar(&paths, &bound, false, identity).expect("spawn");
        let id = register_sidecar(&manager, SidecarHandle::unclaimed(Arc::clone(&core), Arc::clone(&child))).expect("register");
        let rpc = |method: &str, mid: &str, payload: serde_json::Value| -> serde_json::Value {
            let text = tauri::async_runtime::block_on(rpc_awaited(&manager, &id, &invoke_with_id(method, mid, payload)))
                .unwrap_or_else(|e| panic!("{method} failed: {e}"));
            let value: serde_json::Value = serde_json::from_str(&text).expect("response parses");
            assert_eq!(value["content"]["success"], serde_json::json!(true), "{text}");
            value
        };
        rpc("initializeDatabase", "init", serde_json::json!(["page.db", { "path": bound, "readOnlyMode": false }]));
        rpc("runQuery", "ddl", serde_json::json!(["CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT, r REAL)"]));
        rpc("runQuery", "rows", serde_json::json!(["INSERT INTO t VALUES (1, 'alpha', 1.5), (2, 'beta', NULL)"]));
        rpc("runQuery", "ddl2", serde_json::json!(["CREATE TABLE k(a TEXT, b INTEGER, PRIMARY KEY(a, b)) WITHOUT ROWID"]));
        let page = |mid: &str, table: &str, options: serde_json::Value| -> Vec<u8> {
            tauri::async_runtime::block_on(page_awaited(&manager, &id, invoke_with_id("fetchTableData", mid, serde_json::json!([table, options]))))
                .unwrap_or_else(|e| panic!("page {mid} failed: {e}"))
        };

        let packed = page("pg-1", "t", serde_json::json!({ "limit": 10, "offset": 0, "pageTransport": "packed" }));
        assert!(packed.starts_with(PACKED_PAGE_MAGIC), "a plain page comes back packed");
        assert_eq!(packed_page_key(&packed).expect("the shell's check"), MessageKey::Str("pg-1".into()));

        let rows = page("pg-2", "t", serde_json::json!({ "limit": 10, "offset": 0 }));
        let rows: serde_json::Value = serde_json::from_slice(&rows).expect("without the option the answer is JSON");
        assert_eq!(rows["content"]["data"]["rows"].as_array().map(Vec::len), Some(2), "{rows}");

        let keyed = page("pg-3", "k", serde_json::json!({ "columns": ["rowid", "a", "b"], "limit": 10, "offset": 0, "pageTransport": "packed" }));
        let keyed: serde_json::Value = serde_json::from_slice(&keyed).expect("an identity page goes as JSON");
        assert_eq!(keyed["content"]["success"], serde_json::json!(true), "{keyed}");

        let err = tauri::async_runtime::block_on(page_awaited(&manager, &id, invoke_with_id("runQuery", "pg-4", serde_json::json!(["DELETE FROM t"]))))
            .unwrap_err();
        assert!(err.starts_with("ERR_NATIVE_METHOD_UNLISTED:"), "{err}");
        let count = rpc("runQuery", "count", serde_json::json!(["SELECT count(*) AS n FROM t"]));
        assert!(count.to_string().contains('2'), "the refused DELETE never ran: {count}");

        close_all_inner(&manager, "test over");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// TWO real sidecars at once, driven through the production registry
    /// (`register_sidecar` → `rpc_awaited` → `close_inner`/`close_all_inner`):
    /// each answers ONLY its own database, an envelope routed by DbId never
    /// reaches the other process, and closing one leaves the other serving.
    /// The two databases are given disjoint schemas so every answer names the
    /// connection it came from.
    #[test]
    #[ignore = "needs viewer-dist/native artifacts (npm run build:viewer); run: cargo test --lib -- --ignored"]
    fn live_two_sidecars_serve_their_own_databases() {
        let native_dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("viewer-dist")
            .join("native");
        let paths = locate_native_dir(&[native_dir])
            .expect("build the native artifacts first: npm run build:viewer");

        let dir = scratch("live-two");
        // Zero-byte files are valid empty SQLite databases; each sidecar
        // creates its OWN table, so a schema answer names its database.
        let db_a = dir.join("alpha.db");
        let db_b = dir.join("beta.db");
        fs::write(&db_a, b"").unwrap();
        fs::write(&db_b, b"").unwrap();
        let bound_a = fs::canonicalize(&db_a).unwrap().to_str().unwrap().to_string();
        let bound_b = fs::canonicalize(&db_b).unwrap().to_str().unwrap().to_string();

        let manager = NativeSidecar::default();
        let identity_a = FileIdentity::of(Path::new(&bound_a)).expect("identity A");
        let identity_b = FileIdentity::of(Path::new(&bound_b)).expect("identity B");
        let (core_a, child_a) = launch_sidecar(&paths, &bound_a, false, identity_a).expect("spawn A");
        let (core_b, child_b) = launch_sidecar(&paths, &bound_b, false, identity_b).expect("spawn B");
        let id_a = register_sidecar(
            &manager,
            SidecarHandle::unclaimed(Arc::clone(&core_a), Arc::clone(&child_a)),
        )
        .expect("register A");
        let id_b = register_sidecar(
            &manager,
            SidecarHandle::unclaimed(Arc::clone(&core_b), Arc::clone(&child_b)),
        )
        .expect("register B");
        assert_ne!(id_a, id_b);
        eprintln!("[e2e] two live sidecars registered: {id_a} → alpha.db, {id_b} → beta.db");

        // Everything below goes through the REAL command path, awaited
        // exactly as `native_rpc` awaits it: `rpc_awaited` resolves the
        // sidecar by DbId, gates the envelope against that sidecar's own
        // bound path, and waits on the oneshot rather than on a thread.
        let rpc = |db_id: &str, method: &str, id: &str, payload: serde_json::Value| -> String {
            let envelope = serde_json::json!({
                "channel": "rpc",
                "content": { "kind": "invoke", "messageId": id, "targetMethod": method, "payload": payload }
            })
            .to_string();
            tauri::async_runtime::block_on(rpc_awaited(&manager, db_id, &envelope))
                .unwrap_or_else(|e| panic!("{method} on {db_id} failed: {e}"))
        };
        let ok = |text: &str| {
            let value: serde_json::Value = serde_json::from_str(text).expect("response parses");
            assert_eq!(value["content"]["success"], serde_json::json!(true), "{text}");
        };

        ok(&rpc(&id_a, "initializeDatabase", "a-init",
            serde_json::json!(["alpha.db", { "path": bound_a, "readOnlyMode": false }])));
        ok(&rpc(&id_b, "initializeDatabase", "b-init",
            serde_json::json!(["beta.db", { "path": bound_b, "readOnlyMode": false }])));

        ok(&rpc(&id_a, "runQuery", "a-ddl",
            serde_json::json!(["CREATE TABLE alpha_only(id INTEGER PRIMARY KEY, a TEXT)"])));
        ok(&rpc(&id_b, "runQuery", "b-ddl",
            serde_json::json!(["CREATE TABLE beta_only(id INTEGER PRIMARY KEY, b TEXT)"])));

        // Each connection sees ONLY its own schema — the cross-talk proof at
        // the engine level.
        let schema_a = rpc(&id_a, "fetchSchema", "a-schema", serde_json::json!([]));
        assert!(schema_a.contains("alpha_only") && !schema_a.contains("beta_only"), "{schema_a}");
        let schema_b = rpc(&id_b, "fetchSchema", "b-schema", serde_json::json!([]));
        assert!(schema_b.contains("beta_only") && !schema_b.contains("alpha_only"), "{schema_b}");

        // …and at the filesystem level: each write landed in its own file.
        let bytes_a = fs::read(&db_a).unwrap();
        let bytes_b = fs::read(&db_b).unwrap();
        let contains = |hay: &[u8], needle: &[u8]| hay.windows(needle.len()).any(|w| w == needle);
        assert!(contains(&bytes_a, b"alpha_only") && !contains(&bytes_a, b"beta_only"));
        assert!(contains(&bytes_b, b"beta_only") && !contains(&bytes_b, b"alpha_only"));
        eprintln!("[e2e] disjoint schemas confirmed in both processes AND on disk");

        // A DB-A envelope naming DB-B's file is a retarget attempt: refused by
        // layer 3 against A's bound path, and B is untouched.
        let retarget = serde_json::json!({
            "channel": "rpc",
            "content": { "kind": "invoke", "messageId": "a-evil", "targetMethod": "initializeDatabase",
                          "payload": ["beta", { "path": bound_b, "readOnlyMode": false }] }
        })
        .to_string();
        let err = tauri::async_runtime::block_on(rpc_awaited(&manager, &id_a, &retarget)).unwrap_err();
        assert!(err.contains("ERR_NATIVE_PATH_MISMATCH"), "{err}");

        // An unknown id reaches NOBODY (and the DB's path is not an id).
        for bogus in ["db_404", bound_a.as_str(), ""] {
            let err = tauri::async_runtime::block_on(rpc_awaited(&manager, bogus, &retarget)).unwrap_err();
            assert!(err.contains("ERR_NATIVE_UNKNOWN_DB"), "{bogus:?}: {err}");
        }
        // Both sidecars are still healthy and still their own after all that.
        let schema_a = rpc(&id_a, "fetchSchema", "a-schema-2", serde_json::json!([]));
        assert!(schema_a.contains("alpha_only") && !schema_a.contains("beta_only"), "{schema_a}");
        let schema_b = rpc(&id_b, "fetchSchema", "b-schema-2", serde_json::json!([]));
        assert!(schema_b.contains("beta_only") && !schema_b.contains("alpha_only"), "{schema_b}");
        eprintln!("[e2e] retarget + unknown-id refusals left both sessions intact");

        // Closing A leaves B serving; A's id then refuses like any unknown id.
        close_inner(&manager, &id_a, "ERR_NATIVE_SIDECAR_EXITED: closed by native_close")
            .expect("close A");
        let status_a = child_a.lock().unwrap().try_wait().expect("wait A");
        assert_eq!(status_a.and_then(|s| s.code()), Some(0), "A must exit 0 on stdin EOF");
        let err = tauri::async_runtime::block_on(rpc_awaited(&manager, &id_a, &retarget)).unwrap_err();
        assert!(err.contains("ERR_NATIVE_UNKNOWN_DB"), "{err}");
        let schema_b = rpc(&id_b, "fetchSchema", "b-schema-3", serde_json::json!([]));
        assert!(schema_b.contains("beta_only"), "B must still serve after A closed: {schema_b}");
        eprintln!("[e2e] closed {id_a} (exit 0); {id_b} still serving");

        // App exit closes what is left.
        close_all_inner(&manager, "ERR_NATIVE_SIDECAR_EXITED: the application is exiting");
        assert!(open_ids(&manager).is_empty());
        let status_b = child_b.lock().unwrap().try_wait().expect("wait B");
        assert_eq!(status_b.and_then(|s| s.code()), Some(0), "B must exit 0 on stdin EOF");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// Saves and native exports onto FAT32 and exFAT, as onto a USB stick. Both give an
    /// empty file a stand-in inode number and its own only once it holds data
    /// (measured), so a file identified while empty is no longer that file when it is
    /// renamed or published: every save and database export there failed, leaving its
    /// temp file behind, while the identity was taken before the write. macOS only
    /// (hdiutil); each image is made and mounted inside the test's scratch folder.
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "needs hdiutil, the native artifacts and the sqlite3 CLI; run: cargo test --lib -- --ignored"]
    fn live_saves_and_exports_reach_fat32_and_exfat() {
        let native_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("viewer-dist").join("native");
        let paths = locate_native_dir(&[native_dir]).expect("build the native artifacts first: npm run build:viewer");
        let dir = scratch("live-fat");
        let db = dir.join("src.db");
        let seed = Command::new("sqlite3")
            .arg(&db)
            .arg("CREATE TABLE t(a); INSERT INTO t VALUES ('payload-line');")
            .output()
            .expect("sqlite3 CLI must be available");
        assert!(seed.status.success(), "{}", String::from_utf8_lossy(&seed.stderr));
        let bound_str = fs::canonicalize(&db).unwrap().to_str().unwrap().to_string();
        let identity = FileIdentity::of(Path::new(&bound_str)).expect("identity");
        let (core, child) = launch_sidecar(&paths, &bound_str, false, identity).expect("spawn + handshake");
        let init = serde_json::json!({
            "channel": "rpc",
            "content": { "kind": "invoke", "messageId": "t-init", "targetMethod": "initializeDatabase",
                          "payload": ["src.db", { "path": bound_str, "readOnlyMode": false }] }
        })
        .to_string();
        let key = gate_envelope(&init, &core.bound_path).expect("gate");
        let text = core.submit(key, &init).expect("submit").recv_timeout(Duration::from_secs(15)).expect("init").expect("init ok");
        assert!(text.contains("\"success\":true"), "{text}");
        let table = serde_json::json!([{ "table": "t" }, null, null, null, { "format": "csv", "maxExportBytes": 1048576u64 }]);
        let mut failures = Vec::new();
        for (format, tag) in [("MS-DOS FAT32", "fat32"), ("ExFAT", "exfat")] {
            let image = dir.join(format!("{tag}.dmg"));
            let mount = dir.join(format!("mount-{tag}"));
            fs::create_dir(&mount).unwrap();
            let made = Command::new("hdiutil")
                .args(["create", "-quiet", "-size", "40m", "-fs", format, "-volname", tag])
                .arg(&image)
                .status()
                .unwrap();
            assert!(made.success(), "hdiutil create {format}");
            let attached = Command::new("hdiutil")
                .args(["attach", "-quiet", "-nobrowse", "-mountpoint"])
                .arg(&mount)
                .arg(&image)
                .status()
                .unwrap();
            assert!(attached.success(), "hdiutil attach {format}");
            let outcome = (|| -> Result<(), String> {
                let saved = mount.join("saved.db");
                crate::write_atomically(&saved, b"first").map_err(|e| format!("save: {e}"))?;
                crate::write_atomically(&saved, b"second, longer").map_err(|e| format!("save over: {e}"))?;
                if fs::read(&saved).map_err(|e| e.to_string())? != b"second, longer" {
                    return Err("the save over the file did not land".into());
                }
                for round in ["new", "over"] {
                    export_to_dest(&core, "exportDatabase", None, &mount.join("db.sqlite"), Duration::from_secs(60))
                        .map_err(|e| format!("database export ({round}): {e}"))?;
                    export_to_dest(&core, "exportTable", Some(table.clone()), &mount.join("t.csv"), Duration::from_secs(60))
                        .map_err(|e| format!("table export ({round}): {e}"))?;
                }
                let header = fs::read(mount.join("db.sqlite")).map_err(|e| e.to_string())?;
                if !header.starts_with(b"SQLite format 3\0") {
                    return Err("the database export is not a database".into());
                }
                let mut names: Vec<String> =
                    fs::read_dir(&mount).unwrap().filter_map(Result::ok).map(|e| e.file_name().to_string_lossy().into_owned()).collect();
                names.retain(|name| !name.starts_with(".fseventsd") && !name.starts_with(".Spotlight") && !name.starts_with(".Trashes"));
                names.sort();
                if names != ["db.sqlite", "saved.db", "t.csv"] {
                    return Err(format!("left behind: {names:?}"));
                }
                Ok(())
            })();
            let _ = Command::new("hdiutil").args(["detach", "-quiet"]).arg(&mount).status();
            if let Err(e) = outcome {
                failures.push(format!("{tag}: {e}"));
            }
        }
        *core.writer_tx.lock().unwrap() = None;
        let _ = wait_or_kill(&child, Duration::from_secs(5), false);
        core.fail_all("test over");
        fs::remove_dir_all(&dir).unwrap();
        assert!(failures.is_empty(), "{failures:#?}");
    }

    /// The full export route against the REAL sidecar (requires a bundle that
    /// carries the shell-export handler, as every build from viewer/ does —
    /// `npm run build:viewer`): a > 16 MiB database
    /// is exported BOTH ways end to end through the production
    /// `export_to_dest` flow, proving the bytes never rode a frame (the frame
    /// cap is 16 MiB), the dest files are valid, and the temp dirs are gone.
    /// Also proves the sidecar's 'wx' open fails closed on a planted symlink.
    #[test]
    #[ignore = "needs the post-export-route native artifacts + sqlite3 CLI; run: cargo test --lib -- --ignored"]
    fn live_export_route_end_to_end() {
        const FRAME_CAP: u64 = MAX_FRAME_BYTES as u64; // 16_777_216

        let native_dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("viewer-dist")
            .join("native");
        let paths = locate_native_dir(&[native_dir])
            .expect("build the native artifacts first: npm run build:viewer");

        let dir = scratch("live-export");
        let db = dir.join("big.db");
        // ~20.5 MiB of incompressible hex text: 10_000 rows × 2_048 chars.
        let seed = Command::new("sqlite3")
            .arg(&db)
            .arg(
                "CREATE TABLE t(id INTEGER PRIMARY KEY, data TEXT); \
                 WITH RECURSIVE c(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM c WHERE x<10000) \
                 INSERT INTO t(data) SELECT hex(randomblob(1024)) FROM c;",
            )
            .output()
            .expect("sqlite3 CLI must be available");
        assert!(seed.status.success(), "fixture seed failed: {}", String::from_utf8_lossy(&seed.stderr));
        let db_size = fs::metadata(&db).unwrap().len();
        assert!(db_size > FRAME_CAP, "fixture too small to prove anything: {db_size} bytes");

        let bound = fs::canonicalize(&db).unwrap();
        let bound_str = bound.to_str().unwrap().to_string();
        let identity = FileIdentity::of(Path::new(&bound_str)).expect("identity");
        let (core, child) = launch_sidecar(&paths, &bound_str, false, identity).expect("spawn + handshake");

        // Initialize through the production gate+submit path.
        let init = serde_json::json!({
            "channel": "rpc",
            "content": { "kind": "invoke", "messageId": "t-init", "targetMethod": "initializeDatabase",
                          "payload": ["big.db", { "path": bound_str, "readOnlyMode": false }] }
        })
        .to_string();
        let key = gate_envelope(&init, &core.bound_path).expect("gate");
        let rx = core.submit(key, &init).expect("submit");
        let text = rx
            .recv_timeout(Duration::from_secs(15))
            .expect("init response")
            .expect("init ok");
        let init_response: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(init_response["content"]["success"], serde_json::json!(true), "{init_response}");

        // 1) exportDatabase: VACUUM INTO → temp → atomic move → dest.
        let dest_db = dir.join("exported.db");
        let saved = export_to_dest(&core, "exportDatabase", None, &dest_db, Duration::from_secs(120))
            .expect("database export succeeds");
        assert_eq!(saved, "exported.db");
        let exported_size = fs::metadata(&dest_db).unwrap().len();
        assert!(
            exported_size > FRAME_CAP,
            "exported DB is only {exported_size} bytes — did not exceed the frame cap"
        );
        let check = Command::new("sqlite3")
            .arg(&dest_db)
            .arg("PRAGMA integrity_check; SELECT count(*) FROM t;")
            .output()
            .expect("sqlite3 validates the export");
        let out = String::from_utf8_lossy(&check.stdout);
        assert!(check.status.success() && out.contains("ok") && out.contains("10000"),
            "exported DB failed validation: {out} {}", String::from_utf8_lossy(&check.stderr));
        eprintln!(
            "[e2e] exportDatabase: {exported_size} bytes (> {FRAME_CAP} cap), integrity_check ok, 10000 rows"
        );

        // 2) exportTable: in-process CSV → chunks to temp ('wx') → move.
        let dest_csv = dir.join("t.csv");
        let args = serde_json::json!([
            { "table": "t" }, null, null, null,
            { "format": "csv", "maxExportBytes": 536870912u64 }
        ]);
        let saved = export_to_dest(&core, "exportTable", Some(args), &dest_csv, Duration::from_secs(120))
            .expect("table export succeeds");
        assert_eq!(saved, "t.csv");
        let csv = fs::read(&dest_csv).unwrap();
        assert!(
            csv.len() as u64 > FRAME_CAP,
            "exported CSV is only {} bytes — did not exceed the frame cap",
            csv.len()
        );
        let lines = csv.iter().filter(|b| **b == b'\n').count();
        assert!(lines >= 10_000, "CSV row count wrong: {lines} newlines");
        let header = csv.split(|b| *b == b'\n').next().unwrap();
        assert!(
            String::from_utf8_lossy(header).contains("id"),
            "CSV header missing: {:?}",
            String::from_utf8_lossy(header)
        );
        eprintln!(
            "[e2e] exportTable: {} bytes (> {FRAME_CAP} cap), {lines} newlines, header {:?}",
            csv.len(),
            String::from_utf8_lossy(header)
        );

        // No temp dir survived either export.
        assert_no_export_temp_dirs(&dir);

        // 3) The sidecar's own 'wx' fail-close, against the real binary: a
        // symlink planted at the target path must refuse, not write through.
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let victim = dir.join("victim.txt");
            fs::write(&victim, b"victim contents").unwrap();
            let planted_dir = dir.join("planted");
            fs::create_dir(&planted_dir).unwrap();
            let planted = planted_dir.join("export");
            symlink(&victim, &planted).unwrap();
            let args = serde_json::json!([
                { "table": "t" }, null, null, null, { "format": "csv", "maxExportBytes": 536870912u64 }
            ]);
            let facts = stage_facts(&crate::folder::Folder::open(&planted_dir).unwrap().status().unwrap());
            let err = export_via_sidecar(
                &core,
                "exportTable",
                planted.to_str().unwrap(),
                facts,
                None,
                Some(args),
                Duration::from_secs(60),
                (),
            )
            .expect_err("a planted symlink at the target must fail closed");
            assert!(err.contains("ERR_NATIVE_EXPORT_FAILED"), "{err}");
            assert_eq!(fs::read(&victim).unwrap(), b"victim contents", "victim written through!");
            assert!(fs::symlink_metadata(&planted).unwrap().file_type().is_symlink());
        }

        // Clean shutdown (exit 0), as the production close path does.
        *core.writer_tx.lock().unwrap() = None;
        let status = wait_or_kill(&child, Duration::from_secs(5), false);
        assert!(status.contains("exit code 0"), "expected clean EOF exit, got: {status}");
        core.fail_all("test over");
        fs::remove_dir_all(&dir).unwrap();
    }

    // -- Windows: the sidecar job --------------------------------------------

    /// A process that runs until something ends it, its stdin piped and held
    /// here the way the shell holds a sidecar's, so closing its stdin is not
    /// what ends it. ping, not timeout: timeout fails without a console.
    #[cfg(windows)]
    fn long_running_child() -> Child {
        Command::new("ping")
            .args(["-n", "60", "127.0.0.1"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn ping")
    }

    #[cfg(windows)]
    fn ended_within(child: &mut Child, limit: Duration) -> Option<Duration> {
        let start = Instant::now();
        while start.elapsed() < limit {
            if child.try_wait().expect("try_wait").is_some() {
                return Some(start.elapsed());
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        None
    }

    #[cfg(windows)]
    fn this_process_is_in_a_job() -> bool {
        use windows_sys::Win32::System::JobObjects::IsProcessInJob;
        use windows_sys::Win32::System::Threading::GetCurrentProcess;
        let mut result = 0;
        // The pseudo-handle needs no closing; a null job asks about any job.
        let ok = unsafe { IsProcessInJob(GetCurrentProcess(), std::ptr::null_mut(), &mut result) };
        ok != 0 && result != 0
    }

    #[cfg(windows)]
    #[test]
    fn closing_the_sidecar_job_ends_the_processes_in_it_and_only_those() {
        let mut assigned = long_running_child();
        let mut control = long_running_child();
        let job = SidecarJob::new().expect("create the job");
        job.assign(&assigned).expect("put the child in the job");
        eprintln!("this test process runs inside a job: {}", this_process_is_in_a_job());
        std::thread::sleep(Duration::from_millis(300));
        assert!(assigned.try_wait().unwrap().is_none(), "the child ran while the job was open");
        drop(job);
        let ended = ended_within(&mut assigned, Duration::from_secs(5));
        let control_running = control.try_wait().unwrap().is_none();
        let _ = control.kill();
        let _ = control.wait();
        if ended.is_none() {
            let _ = assigned.kill();
            let _ = assigned.wait();
        }
        let ended = ended.expect("the child in the job was still running 5 s after the job's last handle closed");
        assert!(control_running, "the control outside the job ended as well, so the job's close is not shown to be what ended the other");
        eprintln!("the child in the job ended {ended:?} after the job's last handle closed");
    }

    #[cfg(windows)]
    #[test]
    fn the_sidecar_job_nests_inside_a_job_the_child_is_already_in() {
        // Where the shell runs inside a job, its children start in that job.
        let outer = SidecarJob::new().expect("create the outer job");
        let mut child = long_running_child();
        outer.assign(&child).expect("put the child in the outer job");
        let job = SidecarJob::new().expect("create the sidecar job");
        job.assign(&child).expect("nest the sidecar job inside the outer one");
        drop(job);
        let ended = ended_within(&mut child, Duration::from_secs(5));
        if ended.is_none() {
            let _ = child.kill();
            let _ = child.wait();
        }
        drop(outer);
        let ended = ended.expect("the child was still running 5 s after the nested job's last handle closed");
        eprintln!("the child in the nested job ended {ended:?} after its last handle closed");
    }

    /// route_payload reads an answer's head only (AnswerHead): it must route,
    /// and name in its log, exactly what the whole parse did, and refuse what
    /// it refused.
    #[test]
    fn the_answer_head_routes_as_the_whole_answer_did() {
        type Read = Result<(Option<MessageKey>, Option<String>), ()>;
        let whole = |text: &str| -> Read {
            let value: serde_json::Value = serde_json::from_str(text).map_err(|_| ())?;
            Ok((
                value.pointer("/content/messageId").and_then(message_key_of),
                value.pointer("/content/error/code").and_then(|v| v.as_str()).map(str::to_owned),
            ))
        };
        let head = |text: &str| -> Read {
            let ObjectOr(head) = serde_json::from_str::<ObjectOr<AnswerHead>>(text).map_err(|_| ())?;
            Ok((head.content.message_id.as_ref().and_then(message_key_of), head.content.error_code))
        };
        let deep = format!(r#"{{"content":{{"messageId":"deep","data":{}{}}}}}"#, "[".repeat(100), "]".repeat(100));
        let cases: Vec<String> = [
            r#"{"channel":"rpc","content":{"kind":"response","messageId":"rpc_1_x","success":true,"data":{"results":[{"headers":["a","a"],"rows":[[1,"x",null,{"__type":"Uint8Array","base64":"AQ=="},-1.5e-7,"~~x"]],"truncated":false}],"mutated":false},"nativeSession":{"open":true}}}"#,
            r#"{"content":{"messageId":42}}"#,
            r#"{"content":{"messageId":-7}}"#,
            r#"{"content":{"messageId":1.5}}"#,
            r#"{"content":{"messageId":9007199254740991}}"#,
            r#"{"content":{"messageId":9007199254740992}}"#,
            r#"{"content":{"messageId":-9007199254740992}}"#,
            r#"{"content":{"messageId":1e3}}"#,
            r#"{"content":{"messageId":"rpc_\u0031"}}"#,
            r#"{"content":{"messageId":"é漢"}}"#,
            r#"{"content":{"messageId":{"id":"a"}}}"#,
            r#"{"content":{"messageId":["a"]}}"#,
            r#"{"content":{"messageId":null}}"#,
            r#"{"content":{"messageId":"a","messageId":"b"}}"#,
            r#"{"content":{"messageId":"a"},"content":{"kind":"x"}}"#,
            r#"{"content":{"kind":"x"},"content":{"messageId":"b"}}"#,
            r#"{"content":{"messageId":"a"},"content":"x"}"#,
            r#"{"content":"x"}"#,
            r#"{"content":[1,{"messageId":"a"}]}"#,
            r#"{"content":null}"#,
            r#"{"\u0063ontent":{"messageId":"z"}}"#,
            r#"{"content":{"message\u0049d":"z"}}"#,
            r#"{"content":{"messageId":null,"error":{"code":"ERR_NATIVE_FRAME_TOO_LARGE","message":"m"}}}"#,
            r#"{"content":{"error":{"code":5}}}"#,
            r#"{"content":{"error":"x"}}"#,
            r#"{"content":{"error":{"code":"A"},"error":{"message":"m"}}}"#,
            r#"{"content":{"error":{"code":"A","code":"B"}}}"#,
            r#"[1,{"content":{"messageId":"a"}}]"#,
            r#""content""#,
            "null",
            "5",
            r#"{"content":{"messageId":"a"}"#,
            r#"{"content":{"messageId":"a"}} x"#,
            r#"{"content":{"messageId":"a",}}"#,
            "",
            r#"{"a":01}"#,
            r#"{"a":"\x"}"#,
            r#"{"a":tru}"#,
            r#"{"content":{"messageId":"a"},"data":"unterminated}"#,
        ]
        .iter()
        .map(|case| case.to_string())
        .chain([deep])
        .collect();
        for case in &cases {
            assert_eq!(head(case), whole(case), "{}", excerpt(case));
        }
        // Where the two differ, by design: skipping a value neither limits its
        // nesting nor converts its numbers, so these reach their waiter.
        let deeper = format!(r#"{{"content":{{"messageId":"deeper","data":{}{}}}}}"#, "[".repeat(200), "]".repeat(200));
        assert!(whole(&deeper).is_err());
        assert_eq!(head(&deeper), Ok((Some(MessageKey::Str("deeper".into())), None)));
        let huge = r#"{"content":{"messageId":"huge","data":1e400}}"#;
        assert!(whole(huge).is_err());
        assert_eq!(head(huge), Ok((Some(MessageKey::Str("huge".into())), None)));
    }

    /// native_rpc hands the page the sidecar's answer as its bytes, and
    /// bridge.js makes them the text nativeRpc has always returned; the
    /// in-app bench drives the real pair.
    #[test]
    fn native_rpc_answers_with_the_bytes_the_bridge_decodes() {
        let source = include_str!("native.rs");
        let rpc = source.split("pub(crate) async fn native_rpc(").nth(1).expect("native_rpc");
        let rpc = &rpc[..rpc.find("\n}\n").expect("native_rpc ends")];
        assert!(rpc.contains("-> Result<tauri::ipc::Response, String>"), "{rpc}");
        assert!(rpc.contains("tauri::ipc::Response::new(answer.into_bytes())"), "{rpc}");
        let bridge = include_str!("../bridge.js");
        let call = bridge.split("async nativeRpc(dbId, envelopeJson) {").nth(1).expect("nativeRpc");
        let call = &call[..call.find("},").expect("nativeRpc ends")];
        assert!(call.contains("invoke('native_rpc', { dbId, envelope: envelopeJson })"), "{call}");
        assert!(call.contains("decodeUtf8("), "{call}");
        assert_eq!(bridge.matches("'native_rpc'").count(), 1, "one call site");
    }

    /// What the audit admits for an export (`SidecarCore::staged_files`): the file it
    /// writes and SQLite's journal beside it, in that export's own staging folder, while
    /// it runs. Not another file in the folder, not one of them under a second name, and
    /// nothing once the export has ended. The files are held by a shell process, which the
    /// audit reads as it reads a sidecar.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn the_audit_admits_an_exports_own_files_only_while_it_runs() {
        use std::io::{BufRead, BufReader};
        let dir = fs::canonicalize(scratch("staged-admission")).unwrap();
        let db = dir.join("x.db");
        fs::write(&db, b"").unwrap();
        let stage = ExportStage::create(&dir.join("out.db")).unwrap();
        let staged_dir = stage.target().parent().unwrap().to_path_buf();
        for name in ["export", "export-journal", "other"] {
            fs::write(staged_dir.join(name), b"x").unwrap();
        }
        // A process holding `names` open, as the sidecar would: its own files are read
        // before it opens them (`with_process`), as a sidecar's are before it opens any.
        let holding = |names: &[&str]| {
            let mut child = Command::new("sh")
                .arg("-c")
                .arg(r#"read _; i=3; for f in "$@"; do eval "exec $i<\"\$f\""; i=$((i+1)); done; echo ready; read _ || true"#)
                .arg("sh")
                .args(names.iter().map(|name| staged_dir.join(name)))
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .expect("sh");
            let mut input = child.stdin.take().unwrap();
            let output = child.stdout.take().unwrap();
            let pid = child.id();
            let (writer_tx, _writer_rx) = mpsc::sync_channel(1);
            let core = SidecarCore::new(db.to_str().unwrap().to_string(), Some(FileIdentity::of(&db).unwrap()), writer_tx)
                .with_process(pid, Arc::new(Mutex::new(child)));
            writeln!(input, "open").unwrap();
            let mut line = String::new();
            BufReader::new(output).read_line(&mut line).unwrap();
            assert_eq!(line.trim(), "ready");
            (core, input)
        };
        let foreign = |core: &SidecarCore| {
            foreign_held_file(core, core.process.as_ref().unwrap(), core.identity.unwrap()).expect("listed")
        };
        let key = MessageKey::Str("__shell_export_test".into());

        let (own, own_input) = holding(&["export", "export-journal"]);
        assert!(foreign(&own).is_some(), "no export is running: its files are foreign");
        own.export_started(key.clone(), stage.staging().unwrap());
        assert_eq!(foreign(&own), None, "the running export's file and journal");
        let (other, other_input) = holding(&["other"]);
        other.export_started(key.clone(), stage.staging().unwrap());
        assert!(foreign(&other).is_some(), "another file in the staging folder");
        fs::hard_link(staged_dir.join("export"), dir.join("second-name")).unwrap();
        assert!(foreign(&own).is_some(), "the export's file with a second name");
        fs::remove_file(dir.join("second-name")).unwrap();
        assert_eq!(foreign(&own), None);
        own.export_ended(&key);
        assert!(foreign(&own).is_some(), "the export has ended");
        // Answered late, or reaped: the same.
        own.export_started(key.clone(), stage.staging().unwrap());
        drop(own.unpark(&key));
        assert!(foreign(&own).is_some(), "a late answer ended the export");
        own.export_started(key.clone(), stage.staging().unwrap());
        own.release_parked();
        assert!(foreign(&own).is_some(), "the sidecar was reaped");

        for (core, input) in [(own, own_input), (other, other_input)] {
            drop(input);
            let child = &core.process.as_ref().unwrap().child;
            assert!(wait_or_kill(child, Duration::from_secs(5), false).contains("exit code 0"));
        }
        drop(stage);
        assert_no_export_temp_dirs(&dir);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// An export the sidecar is running holds the file it writes in its staging folder
    /// (`export`) and, for a database export, the journal SQLite keeps beside it
    /// (`export-journal`). The audit takes them for the export's own while it runs: an
    /// answer audited then (the page sends one call per database at a time,
    /// desktop-host.js `runNativeTurn`, but nothing orders an answer's audit against the
    /// frame sent after it) killed the sidecar in 5 of 20 database exports, and a tab
    /// closed during an export had its sidecar killed rather than shut down. Each export
    /// below runs while the audit is called again and again, on a rollback and a WAL
    /// database; the control is that those audits saw the export's file held. Then a
    /// close during each export shuts the sidecar down with exit code 0, as before the
    /// audit.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    #[ignore = "needs viewer-dist/native artifacts (npm run build:viewer) and sqlite3; run: cargo test --lib -- --ignored"]
    fn live_an_export_in_flight_keeps_its_files_through_the_audit() {
        let native_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("viewer-dist").join("native");
        let paths = locate_native_dir(&[native_dir]).expect("build the native artifacts first: npm run build:viewer");
        let root = fs::canonicalize(scratch("live-export-audit")).unwrap();
        let sqlite3 = |db: &Path, sql: &str| {
            let out = Command::new("sqlite3").arg(db).arg(sql).output().expect("sqlite3");
            assert!(out.status.success(), "{out:?}");
        };
        let send = |core: &SidecarCore, method: &str, id: &str, payload: serde_json::Value| -> serde_json::Value {
            let envelope = serde_json::json!({
                "channel": "rpc",
                "content": { "kind": "invoke", "messageId": id, "targetMethod": method, "payload": payload }
            })
            .to_string();
            let key = gate_envelope(&envelope, &core.bound_path).expect("gate");
            let rx = core.submit(key, &envelope).expect("submit");
            serde_json::from_str(&rx.recv_timeout(Duration::from_secs(60)).expect("answer").expect("rpc ok")).expect("parses")
        };
        let ok = |answer: &serde_json::Value| assert_eq!(answer["content"]["success"], serde_json::json!(true), "{answer}");
        let csv_args = || serde_json::json!([{ "table": "t" }, null, null, null, { "format": "csv", "maxExportBytes": 536870912u64 }]);
        // The files in the staging folders under `dir`, by identity, with their names.
        let staged = |dir: &Path| -> Vec<(FileIdentity, String, u64)> {
            let mut found = Vec::new();
            for stage in fs::read_dir(dir).unwrap().filter_map(Result::ok) {
                if !stage.file_name().to_string_lossy().starts_with(".sqlite-export-") {
                    continue;
                }
                for file in fs::read_dir(stage.path()).into_iter().flatten().filter_map(Result::ok) {
                    if let (Ok(identity), Ok(meta)) = (FileIdentity::of(&file.path()), file.metadata()) {
                        found.push((identity, file.file_name().to_string_lossy().into_owned(), meta.len()));
                    }
                }
            }
            found
        };
        let start = |db: &Path| {
            let bound = db.to_str().unwrap().to_string();
            let (core, child) = launch_sidecar(&paths, &bound, false, FileIdentity::of(db).unwrap()).expect("spawn");
            ok(&send(&core, "initializeDatabase", "init", serde_json::json!(["x.db", { "path": bound, "readOnlyMode": false }])));
            (core, child)
        };
        let export = |core: &Arc<SidecarCore>, method: &'static str, dest: PathBuf| {
            let core = Arc::clone(core);
            std::thread::spawn(move || export_to_dest(&core, method, (method == "exportTable").then(csv_args), &dest, Duration::from_secs(120)))
        };
        for mode in ["DELETE", "WAL"] {
            let dir = root.join(mode);
            fs::create_dir_all(&dir).unwrap();
            let db = dir.join("x.db");
            sqlite3(&db, &format!(
                "PRAGMA journal_mode={mode}; CREATE TABLE t(id INTEGER PRIMARY KEY, data TEXT); \
                 WITH RECURSIVE c(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM c WHERE x<300000) INSERT INTO t(data) SELECT hex(randomblob(48)) FROM c;"
            ));
            for method in ["exportDatabase", "exportTable"] {
                // Audited while the export runs, as an answer given just before it would be.
                let (core, child) = start(&db);
                let pid = core.process.as_ref().unwrap().pid;
                let exporter = export(&core, method, dir.join(format!("{method}.out")));
                let mut audits = 0u32;
                let mut seen = std::collections::BTreeSet::new();
                while !exporter.is_finished() {
                    let held = held_regular_files(pid).unwrap().unwrap_or_default();
                    for (identity, name, _) in staged(&dir) {
                        if held.iter().any(|file| file.identity == identity) {
                            seen.insert(name);
                        }
                    }
                    assert_holds_only_its_files(&core)
                        .unwrap_or_else(|e| panic!("{mode} {method}: audit {audits} while the export ran: {e}"));
                    audits += 1;
                }
                exporter.join().unwrap().unwrap_or_else(|e| panic!("{mode} {method}: {e}"));
                assert!(seen.contains("export"), "{mode} {method}: no audit saw the export's file held ({audits} audits)");
                eprintln!("[export-audit] {mode} {method}: {audits} audits while the export ran, all passed; held: {seen:?}");
                ok(&send(&core, "runQuery", "after", serde_json::json!(["SELECT 1"])));
                assert_holds_only_its_files(&core).expect("after the export");
                assert_no_export_temp_dirs(&dir);
                *core.writer_tx.lock().unwrap() = None;
                assert!(wait_or_kill(&child, Duration::from_secs(5), false).contains("exit code 0"));

                // A tab closed while the export writes its file: shut down, not killed.
                let (core, child) = start(&db);
                let exporter = export(&core, method, dir.join(format!("{method}-closed.out")));
                while !staged(&dir).iter().any(|(_, name, len)| name == "export" && *len > 0) {
                    assert!(!exporter.is_finished(), "{mode} {method}: the export ended before the close");
                    std::thread::sleep(Duration::from_micros(200));
                }
                shutdown_handle(
                    SidecarHandle::unclaimed(Arc::clone(&core), Arc::clone(&child)),
                    "ERR_NATIVE_SIDECAR_EXITED: closed by native_close",
                );
                let status = child.lock().unwrap().try_wait().unwrap().expect("reaped by the close");
                assert_eq!(status.code(), Some(0), "{mode} {method}: a close during the export ended the sidecar with {status:?}");
                let failed = exporter.join().unwrap().expect_err("an export whose sidecar closed");
                assert!(failed.contains("closed by native_close"), "{failed}");
                assert_no_export_temp_dirs(&dir);
            }
        }
        let _ = fs::remove_dir_all(&root);
    }

    /// A folder on the bound path swapped for a link to another folder during a request
    /// and put back before its answer. The picked database is in rollback mode; at the
    /// start of its next read SQLite looked for its `-wal` by name, found that folder's
    /// (another of the user's databases, in WAL mode, held open by another program, with
    /// frames not yet checkpointed), and opened and kept it and its `-shm`: the read
    /// showed that database's rows, and every later write would have gone into its log.
    /// The audit after the answer refuses it and kills the sidecar, and neither database
    /// changes. Controls: no swap, a write transaction's journal, SQLite's own temporary
    /// files, and a WAL-mode database's own logs all pass the same audit.
    #[cfg(unix)]
    #[test]
    #[ignore = "needs viewer-dist/native artifacts (npm run build:viewer) and sqlite3; run: cargo test --lib -- --ignored"]
    fn live_a_session_caught_holding_another_databases_logs_is_stopped() {
        let native_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("viewer-dist").join("native");
        let paths = locate_native_dir(&[native_dir]).expect("build the native artifacts first: npm run build:viewer");
        let root = fs::canonicalize(scratch("live-held-logs")).unwrap();
        let sub = root.join("shared").join("sub");
        let victim = root.join("victim");
        fs::create_dir_all(&sub).unwrap();
        fs::create_dir_all(&victim).unwrap();
        let sqlite3 = |db: &Path, sql: &str| {
            let out = Command::new("sqlite3").arg(db).arg(sql).output().expect("sqlite3");
            assert!(out.status.success(), "{out:?}");
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        let picked = sub.join("x.db");
        sqlite3(&picked, "PRAGMA page_size=4096; PRAGMA journal_mode=DELETE; CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('PICKED');");
        let victim_db = victim.join("x.db");
        let mut other_program = Command::new("sqlite3")
            .arg(&victim_db)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("sqlite3");
        let mut other_in = other_program.stdin.take().unwrap();
        writeln!(
            other_in,
            "PRAGMA page_size=4096; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t(v TEXT); \
             INSERT INTO t VALUES ('victim-checkpointed'); PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO t VALUES ('VICTIM-SECRET');"
        )
        .unwrap();
        other_in.flush().unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while fs::metadata(victim.join("x.db-wal")).map(|m| m.len()).unwrap_or(0) <= 32 {
            assert!(Instant::now() < deadline, "the other program wrote no frames");
            std::thread::sleep(Duration::from_millis(20));
        }

        let start = |db: &Path| {
            let bound = db.to_str().unwrap().to_string();
            let (core, child) = launch_sidecar(&paths, &bound, false, FileIdentity::of(db).unwrap()).expect("spawn");
            (core, child, bound)
        };
        // Past the shell's gate but not its post-checks: the audit is called by hand.
        let send = |core: &SidecarCore, method: &str, id: &str, payload: serde_json::Value| -> serde_json::Value {
            let envelope = serde_json::json!({
                "channel": "rpc",
                "content": { "kind": "invoke", "messageId": id, "targetMethod": method, "payload": payload }
            })
            .to_string();
            let key = gate_envelope(&envelope, &core.bound_path).expect("gate");
            let rx = core.submit(key, &envelope).expect("submit");
            serde_json::from_str(&rx.recv_timeout(Duration::from_secs(15)).expect("answer").expect("rpc ok")).expect("parses")
        };
        let ok = |answer: &serde_json::Value| assert_eq!(answer["content"]["success"], serde_json::json!(true), "{answer}");

        // A file the shell holds without close-on-exec when it starts a sidecar is the
        // sidecar's too: admitted as inherited, not taken for a foreign file.
        let leaked = fs::File::create(root.join("inherited.txt")).unwrap();
        {
            use std::os::fd::AsRawFd;
            // The live File's own descriptor; only its close-on-exec flag is cleared.
            assert_eq!(unsafe { libc::fcntl(leaked.as_raw_fd(), libc::F_SETFD, 0) }, 0);
        }
        let (core, child, bound) = start(&picked);
        drop(leaked);
        ok(&send(&core, "initializeDatabase", "init", serde_json::json!(["x.db", { "path": bound, "readOnlyMode": false }])));
        assert_holds_only_its_files(&core).expect("a file inherited from the shell");
        *core.writer_tx.lock().unwrap() = None;
        assert!(wait_or_kill(&child, Duration::from_secs(5), false).contains("exit code 0"));

        // Controls on the rollback database: each answer passes the audit.
        let (core, child, bound) = start(&picked);
        ok(&send(&core, "initializeDatabase", "init", serde_json::json!(["x.db", { "path": bound, "readOnlyMode": false }])));
        assert_holds_only_its_files(&core).expect("the database alone");
        let read = send(&core, "runQuery", "read", serde_json::json!(["SELECT group_concat(v, '|') FROM t"]));
        ok(&read);
        assert!(read.to_string().contains("PICKED") && !read.to_string().contains("VICTIM"), "{read}");
        assert_holds_only_its_files(&core).expect("after a read");
        for (id, sql) in [("begin", "BEGIN"), ("write", "INSERT INTO t VALUES ('in a transaction')")] {
            ok(&send(&core, "runQuery", id, serde_json::json!([sql])));
        }
        assert!(fs::metadata(sub.join("x.db-journal")).is_ok(), "the open transaction holds its journal");
        assert_holds_only_its_files(&core).expect("a write transaction's own journal");
        ok(&send(&core, "runQuery", "commit", serde_json::json!(["COMMIT"])));
        // A TEMP table past its cache spills to a file of SQLite's own.
        for (id, sql) in [
            ("temp-file", "PRAGMA temp_store = FILE"),
            ("temp-table", "CREATE TEMP TABLE scratch_rows(v)"),
            ("temp-cache", "PRAGMA temp.cache_size = 2"),
            ("temp-rows", "INSERT INTO scratch_rows SELECT randomblob(4000) FROM (WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 200) SELECT i FROM c)"),
        ] {
            ok(&send(&core, "runQuery", id, serde_json::json!([sql])));
        }
        assert_holds_only_its_files(&core).expect("SQLite's own temporary file");
        ok(&send(&core, "runQuery", "temp-memory", serde_json::json!(["PRAGMA temp_store = MEMORY"])));
        let picked_before = fs::read(&picked).unwrap();

        // The swap, during one request.
        fs::rename(&sub, root.join("shared").join("sub.away")).unwrap();
        std::os::unix::fs::symlink(&victim, &sub).unwrap();
        let read = send(&core, "runQuery", "swapped", serde_json::json!(["SELECT group_concat(v, '|') FROM t"]));
        fs::remove_file(&sub).unwrap();
        fs::rename(root.join("shared").join("sub.away"), &sub).unwrap();
        assert!(read.to_string().contains("VICTIM-SECRET"), "the swap did not reach the other database's log: {read}");
        let refused = assert_holds_only_its_files(&core);
        assert!(
            refused.as_ref().is_err_and(|e| e.starts_with("ERR_NATIVE_FILE_CHANGED: ") && e.contains("was stopped")),
            "the session holding another database's logs was let through: {refused:?}"
        );
        let deadline = Instant::now() + Duration::from_secs(5);
        let status = loop {
            if let Some(status) = child.lock().unwrap().try_wait().unwrap() {
                break status;
            }
            assert!(Instant::now() < deadline, "the sidecar was not stopped");
            std::thread::sleep(Duration::from_millis(10));
        };
        assert!(!status.success(), "killed, not shut down: {status:?}");
        assert!(core.submit(MessageKey::Str("after".into()), "{}").is_err(), "nothing more reaches it");


        // No swap, but the other database's -wal and -shm given second names beside the
        // picked file (by someone who can write its folder): the lookup finds them where
        // the picked file's own would be, and their second name gives them away.
        let (core, child, bound) = start(&picked);
        ok(&send(&core, "initializeDatabase", "init", serde_json::json!(["x.db", { "path": bound, "readOnlyMode": false }])));
        fs::hard_link(victim.join("x.db-wal"), sub.join("x.db-wal")).unwrap();
        fs::hard_link(victim.join("x.db-shm"), sub.join("x.db-shm")).unwrap();
        let read = send(&core, "runQuery", "linked", serde_json::json!(["SELECT group_concat(v, '|') FROM t"]));
        let refused = assert_holds_only_its_files(&core);
        fs::remove_file(sub.join("x.db-wal")).unwrap();
        fs::remove_file(sub.join("x.db-shm")).unwrap();
        assert!(read.to_string().contains("VICTIM-SECRET"), "the second names did not reach the other database's log: {read}");
        assert!(refused.as_ref().is_err_and(|e| e.contains("2 names")), "{refused:?}");
        let _ = wait_or_kill(&child, Duration::from_secs(5), true);

        writeln!(other_in, "SELECT 'OTHER-PROGRAM-SEES:' || group_concat(v, '|') FROM t;").unwrap();
        drop(other_in);
        let seen = other_program.wait_with_output().unwrap();
        let seen = String::from_utf8_lossy(&seen.stdout).to_string();
        assert!(seen.contains("OTHER-PROGRAM-SEES:victim-checkpointed|VICTIM-SECRET\n"), "{seen}");
        assert_eq!(sqlite3(&victim_db, "SELECT group_concat(v, '|') FROM t"), "victim-checkpointed|VICTIM-SECRET");
        assert_eq!(fs::read(&picked).unwrap(), picked_before, "the picked file took nothing of the other database");

        // A WAL-mode database's own -wal and -shm pass, and what the audit costs.
        let wal_db = root.join("wal.db");
        sqlite3(&wal_db, "PRAGMA journal_mode=WAL; CREATE TABLE t(v); INSERT INTO t VALUES (1);");
        let (core, child, bound) = start(&wal_db);
        ok(&send(&core, "initializeDatabase", "init", serde_json::json!(["wal.db", { "path": bound, "readOnlyMode": false }])));
        ok(&send(&core, "runQuery", "write", serde_json::json!(["INSERT INTO t VALUES (2)"])));
        assert!(fs::metadata(root.join("wal.db-shm")).is_ok(), "WAL mode");
        let rounds = 2000;
        let began = Instant::now();
        for _ in 0..rounds {
            assert_holds_only_its_files(&core).expect("its own -wal and -shm");
        }
        eprintln!(
            "audit of a WAL-mode sidecar (the database, its -wal and -shm): {:.1} us each over {rounds}",
            began.elapsed().as_secs_f64() * 1e6 / f64::from(rounds)
        );
        *core.writer_tx.lock().unwrap() = None;
        let status = wait_or_kill(&child, Duration::from_secs(5), false);
        assert!(status.contains("exit code 0"), "{status}");
        fs::remove_dir_all(&root).unwrap();
    }

}
