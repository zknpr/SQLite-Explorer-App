# SQLite Explorer — Desktop App

Tauri v2 shell (`src-tauri/`) around a web viewer whose sources live in `viewer/`
(imported from the SQLite Explorer extension's desktop port of v1.9.0, developed here
since; nothing syncs from the extension). `npm run build:viewer` builds them into
`viewer-dist/` — never hand-edit `viewer-dist/`.

## Architecture

- `viewer/` — the viewer's sources: the page (`core/ui`, entry `desktop-viewer.js`), the
  native engine bridge (`core/native`), the shared TypeScript core (`src/core`), the WASM
  worker (`worker/worker.js`), sql.js and the query-plan library
  (`vendor/`, `src/runtime/query-plan.c`), the pinned engine binaries (`natives/<target>/`),
  the unit tests (`tests/unit`) and the native lane. `viewer/scripts/build.mjs` is the
  esbuild build.
- `viewer-dist/` — the built viewer: `web/` (`viewer.html`, `worker.js`, `sql-wasm.{js,wasm}`,
  `codicons/`; the app's embedded pages, `frontendDist`), `native/` (the engine, bundled as
  resources and never served) and a sha256 `manifest.json`, written by
  `scripts/build-viewer.mjs`, never by hand. Committed as built for `aarch64-macos`; CI
  requires `npm run check:viewer` to reproduce it byte for byte.
- `src-tauri/` — the shell (Rust, Tauri v2). Owns the window, the native menus (app menu: About / Check for
  Updates… / Check for Updates Automatically / Hide / Quit; File: Open in New Window / Open / Open Recent / Save / Export / Import CSV/JSON /
  Refresh From Disk; Edit: native items; View: Theme submenu, SQL Console, Zoom ⌘+/⌘−/⌘0,
  Toggle Developer Tools in debug builds only; Window: predefined items),
  dialog-mediated file access behind a **session allowlist**, atomic saves, the settings
  store, zoom persistence, the recents store, Finder file associations
  (`bundle.fileAssociations` mirrors `DB_EXTENSIONS` — a cargo test holds them in
  lockstep), and a strict CSP. `RunEvent::Opened` delivers association opens; they park in
  `PendingOpen` until the page signals `viewer_ready`, then flush in arrival order through
  `deliver_opens` — a QUEUE bounded by `MAX_PARKED_OPENS`, because a cold-start Finder
  multi-selection admits every path before the page is ready and a single slot kept only
  the last (overflow is refused on stderr, never dropped silently).
  The webview reaches the shell only through the `window.__SQLITE_DESKTOP__` bridge
  injected by `src-tauri/bridge.js` — the viewer bundle never calls Tauri APIs directly.
- Theming: the viewer ships 5 palettes (`data-theme` blocks; `system` resolves to
  dark/light from the OS). Two pickers drive one state: the View>Theme CheckMenuItems
  (shell) and the Configuration modal select (viewer); the shell re-syncs checkmarks
  inside `save_settings` after each successful write. Menu **accelerators are resolved by
  AppKit against the active keyboard layout and fail silently** — verify them by
  keypress, never by menu click (that is why Zoom In ships `CmdOrCtrl+Shift+Equal`,
  which AppKit renders as ⌘+; bare `=` is unreachable on some layouts).
- Engine: native `tjs` sidecar first, with a sql.js WASM worker fallback. Both keep
  edits pending until Save; natively in one session transaction, which a change's own frame
  asks the sidecar to open when none is open (`inSession`, `native-host.js` `dispatchFrame`), so a
  console ROLLBACK, Stop and discard or a Save's COMMIT queued ahead of it cannot put it on the file
  before Save, and a console frame commits only a transaction it began. A change's session begins
  `BEGIN IMMEDIATE` (`src/core/session-transaction.ts`): the page's own BEGIN for a grid change,
  an undo or redo and the barrier lane (`desktop-host.js` `beginSessionForChange`, a `runQuery`
  sent before the change, where 0.4.1 sent `BEGIN`), and the change frame's own when none is open
  (`native-host.js` `beginChangeSession`). What the change reads before its first write (the
  key-order scan, 0.35 s at a million rows) and the write are then one write transaction another
  program's commit cannot leave behind. It does not wait for a lock (the sidecar runs it with
  `busy_timeout` 0, sqljs-shim.js `dropLockWait`; every other statement keeps the 600 ms wait): 0.4.1's
  deferred BEGIN never waited, and a BEGIN that waits holds the calls queued behind it (a grid read,
  a Save) through the wait. Refused for its lock (one another program holds, `query_only`), the
  sidecar begins `DEFERRED` in the same frame and the change meets the refusal in its own words:
  the page sends its BEGIN once, as 0.4.1 did, and the sidecar answers it in that one frame
  (`native-host.js` `answerChangeSessionBegin`; in an open transaction it runs 0.4.1's `BEGIN`,
  whose nesting refusal the page adopts), so no call issued meanwhile (a second edit, a Save, a
  console run) runs between the two BEGINs; the page's BEGIN refused for anything else fails the
  change as 0.4.1's `BEGIN` did. The
  console's bracket and the host's probe (`probeTxnOpen`: a `BEGIN` and a `COMMIT`) keep the
  deferred `BEGIN`. Everything else the page sends, and when, is
  0.4.1's. A failed change keeps the session it ran in, as on 0.4.1, so a change refused before it
  writes (the worker's own refusal, an UPDATE under an applicable trigger, say; an undo, redo or DDL
  change alike) in a session it opened now holds the write lock until that session ends (Save, a
  console ROLLBACK, Refresh, close; not a read query, not waiting), with nothing shown unsaved. In
  WAL, 0.4.1's deferred session held only a read snapshot there: other programs could write, and the
  next edit failed with SQLITE_BUSY. In a rollback journal 0.4.1's read lock already blocked their
  commits, and a refusal SQLite raises in the write itself (NOT NULL) held the write lock on both, so
  those behave as on 0.4.1. A write by key in a
  transaction that holds no write lock yet (one the console began, which the change adopts) takes
  it before its key-order read (`worker.js` `lockBeforeKeyOrderScan`: a `DELETE` whose `WHERE` is
  false, which deletes no row and fires nothing), so another program's commit cannot land between
  that read and the write; refused for the lock, the change fails as its write would have. A read
  by key never takes it. The key order a write read is kept per connection, across a change's
  BEGIN and Save's COMMIT (`keepsKeyOrder`), a read query and a cell read session, and dropped on any
  failure but two (`worker.js` `keyOrderAfterFailure`): the host's deferred `BEGIN` refused inside
  a transaction (the probe's, `ensureSessionTxn`'s for a console run outside its frame, or the one
  the sidecar runs for a change's BEGIN in an open transaction), and a
  write refused at statement level (a SQLite code in `STATEMENT_LEVEL_CODES`:
  NOT NULL, an unknown column, `query_only`) whose reply savepoint the sidecar then rolls back
  (`native-host.js` `runWithReplyTransfer`), which keeps what was read before that write and
  nothing read inside it (on the WebAssembly engine, which has no reply savepoint, the same refusal of
  the same four writes, `KEY_ORDER_REFUSAL_KEEPS`, keeps it at once when SQLite kept the transaction through it: the code and the transaction state
  are read where sql.js reports the failure, `recordSqlJsFailures`, since its errors carry neither). Every
  rollback drops it, but a cell read session's, which takes back only its own reads (its close
  ends the transaction its `SAVEPOINT` began: `cellReadSessionEndedItsTransaction`). A sidecar ends on stdin EOF, else on its orphan watchdog
  (`parent-watch.js`). On Windows every sidecar is also in one app-wide kill-on-close
  job object (`native::SidecarJob`); only sidecars go in, never the shell.
  After each native open the shell starts the window's next sidecar with no database
  (`--unbound`, `native::replenish_spare`; one per window, about 11.6 MB RSS, outside the
  registry and its cap, kept after the window's last native database closes and killed with
  the window's sidecars in `drain_registry`): the next open binds it with a shell-channel
  `bind` frame carrying the canonical path and mode its argv would have carried, after every
  check the open makes, then runs the same handshake (`bind_spare`); a spare that fails is
  reaped and the open spawns one. It saves the runtime's start and the bundle's compile,
  about 15 ms. Native read-query plans load the pinned
  `native/query-plan.dylib` beside `tjs` on the same database connection; the shell
  requires the library, binary, and worker before reporting native availability.
  The page keeps a WebAssembly worker with sql.js loaded beside its WebAssembly databases
  (`prepareSpareWorker`, `reconcileSpareWorker`: about 10 MB of the window's web process
  footprint, 10-14 MB measured, mostly WebKit Malloc, and about 20 MB of RSS, only while one
  is open; it holds no database); an open with no clean boot placeholder to take takes it, and a
  WebAssembly open starts its worker while the shell reads the file unless it will take one
  of those. The FTS3/FTS4 handover (`wasmEntryForMissingModules`), which is how a database
  reaches WebAssembly while the native engine is there, takes its worker the same way. That worker also keeps the bytes the shell's read handed the open, which a clean
  close hands back to the page for a reopen of the unchanged file (`keptImages`, below).
  A native console read's rows come back as JSON lines SQLite writes (`core/native/console-json-rows.js`):
  in a UTF-8 database each line is the runtime's `sqlite_explorer_console_row` (`src/runtime/query-plan.c`,
  native builds only; `scripts/test-runtime-sanitizers.mjs` fuzzes it against the SQL expression it
  replaced), with the cells it cannot write marked and resolved in JavaScript; any other encoding is
  read the usual way.
  A console write that runs inside an open transaction is not under the query deadline
  (`executeWithProgressHandler`'s `suspendDeadline`): SQLite rolls the whole transaction back
  when such a write is interrupted, and with it every unsaved edit of the session. Reads keep
  the deadline. The console's Stop interrupts a run (`src/core/console-stop.ts`; the controls are
  `console-run.js`, the host side `desktop-host.js` `stopConsoleRun`): the ENGINE classes each
  statement before it runs it (a read; a write; a write whose interrupt would discard unsaved
  work, from `inTransaction`, the page's `unsavedEdits` for the transaction open at the run's
  start, and whether that transaction already held work the engine saw succeed in it,
  `transactionHoldsWork`: the page's count can lag an edit queued ahead of the run) and decides a stop: "stop if safe" interrupts anything but the last class, which answers
  `confirm`; only the user's "Stop and discard" in the in-page question (never `window.confirm`)
  sends the forced stop. A stop between two statements interrupts nothing and the run ends
  before the next one; a Stop on a native run still waiting its turn behind an earlier call
  takes it out of the queue (`callWorker`'s `beforeSend`), and none of it runs. Natively each console statement runs on the runtime's thread pool
  (`sqljs-shim.js` `materializeAsync`, and a read's JSON-line read `readFirstColumnAsync`; the
  fork's `allAsync` on the same connection, with an `AbortSignal`), so the sidecar reads the shell's out-of-band stop (`native_stop_console`,
  answered in `native-host.js` `answerConsoleStop` outside `frameChain`) while it runs; this costs
  about 0.04 ms a console statement. On WebAssembly the run's stop words are shared memory the
  progress handler polls (`allocateSharedWords`: WKWebView hides the `SharedArrayBuffer` global
  but shares WebAssembly memory on an isolated page), and a run carries them only to a worker
  that showed it receives them shared: `probeSharedWords` posts each new worker one word and a
  nonce before its first RPC (`SHARED_WORDS_PROBE`, its own channel, folded out of the native
  bundle), the worker writes the nonce into the word it got, and the page reads its own word.
  A worker one database hands to another (the boot placeholder's, taken by an open; the spare)
  carries its answer with it (`bootWorkerFor`'s `taken`), never a fresh `pending`.
  A refused clone, a copy, or an RPC answered before the check leaves Stop disabled with its
  reason, and the console runs as before. The gate is that answer, never `crossOriginIsolated`,
  which WebKitGTK's page never reports. Nothing waits for the answer: it lands before the open's
  `initializeDatabase` answer. macOS shares because the page is cross-origin isolated, Linux because the shell turns
  on JavaScriptCore's SharedArrayBuffer (both below). A run past the query timeout shows a live
  "still running" line.
  `runConsole` has no client deadline (`rpc-constants.js`): a write may outlive any.
- Undo history: the ENGINE keeps it (`viewer/worker/engine-history.js`, the same code on
  both engines). An edit, row delete, insert or import writes what its undo needs (each
  cell's prior and stored value, or the rows' images) into a TEMP table of its own
  (`temp."__sqlx_h<id>"`, `<id>` an integer the engine mints) or, at most 64 cells or rows
  and 1 MiB (`SMALL_ENTRY_LIMIT`, `SMALL_ENTRY_BYTES`: a shared entry is held twice while it
  is copied), into the shared tables of its shape (`sharedShape`: the work table
  `temp."__sqlx_w_<shape>"` its SQL writes and reads, emptied when the operation or replay
  ends, and the store `temp."__sqlx_s_<shape>"` that keeps it by id, so no small operation
  changes the TEMP schema), and a row of
  `temp."__sqlx_history"`, in the savepoint of the change itself, and answers a handle
  (`history: {id, bytes, …}`). The page's `ModificationTracker` keeps the handle, never the
  cell or row values (a view's entry still carries its definitions); undo and redo send `undoHistoryEntry`/`redoHistoryEntry` with the id. A replay is
  set based (`UPDATE … FROM`, OR ABORT) where nothing can see the write order, else ordered
  (a TEMP view whose INSTEAD OF triggers run one UPDATE a unit), and writes a cell only where
  it still holds exactly what the history recorded. TEMP is transactional, so the history
  lives with the session: a Save (COMMIT) keeps it; a ROLLBACK takes back the entries made
  since the last Save, and the host follows a console one (`reconcileConsoleRollback`, from
  the worker's `trackConsoleTransaction`, which reads the transaction and the change counters
  statement by statement so a rollback inside a run cannot mask a change after it, and
  `markConsoleRun`'s TEMP mark, written before a run's first statement that is not a SELECT or VALUES), takes a console COMMIT as a Save, and marks the database clean
  only once it is the file again (`reconcileConsoleRun`'s `settle`); a drop that a
  rollback took back is made again (`settleDrops`); a reopen, Refresh From Disk or
  `temp_store` change drops it all; a page reload loses it. The native engine sets `temp_store = MEMORY` at open, so no
  history reaches a temp file beside a guarded database. The tracker charges each entry's
  `history.bytes` against `maxUndoMemory`. Entries it lets go are dropped in the engine
  (`dropHistoryEntries`): evicted and cut ones once 64 ids or 1 MiB of their history wait,
  any other discard at once. Whatever the page sends, the engine charges an edit at least what
  its new values store and refuses an entry past 4,096 live ones or 1.25 GiB (`admitEntry`,
  in the catalog row's own INSERT).
  Nothing in TEMP is trusted: the catalog and a shape's two shared tables must be exactly what
  the module makes, with no index of anyone else's on the shared ones, and no trigger may
  sit on a `__sqlx_*` TEMP object (`ensureTemp`, one statement before every write to them,
  replays included); rows a console put under an entry's next id are removed before it is
  stored; a catalog row's meta is checked before it
  reaches SQL text (`validMeta`), and 2^e for a REAL is `pow`, checked exact once per
  connection; every pragma and table on these paths names `main`. What an operation reads
  about its table (identity, rowid alias, declared types, insertable columns, encoding, the
  compiled UPDATE/INSERT/DELETE program checks) is kept per connection (`schemaFactsFor`) and
  dropped at the end of every message outside `SCHEMA_STABLE_METHODS` (nothing is kept while
  one runs), on any failed message, on the native shim's `schemaGeneration` (a ROLLBACK, a
  schema_version or writable_schema write, a failed run) and, where another connection can
  open the file, on the main schema cookie; a refusal is never kept. The history's statements
  stay prepared per connection (`keptHistoryStatements`, 64 at most, found by `===`: the
  native engine's QuickJS missed long texts as Map keys); SQLite recompiles one whose schema
  changed. JSON-merge batches (`json_patch`) keep their
  per-cell states in TEMP as well (`keepJsCells`) and replay row by row. The import
  fingerprint skips every one of these TEMP tables (`HISTORY_TEMP_OBJECTS_SQL`).

The UI's only backend seam is `viewer/core/ui/modules/api.js`; the build swaps in
`desktop-api.js` (esbuild `onResolve`), which calls an in-page `desktop-host.js` that owns
the worker, the `ModificationTracker` undo/redo history (handles to the engine's), and file
I/O via the bridge.

## Commands

- `npm ci`, then `npm run build:viewer` — build `viewer/` into `viewer-dist/` with this
  machine's engine (`-- --target <t>` for another: `aarch64-macos`, `x86_64-macos`,
  `aarch64-linux-gnu`, `x86_64-linux-gnu`, `x86_64-windows`). All-or-nothing: it stages
  beside `viewer-dist/`, runs every check there (the `KNOWN_METHODS` and transfer pins
  against `native.rs` included), then swaps by rename, so a failed build leaves
  `viewer-dist/` byte-identical.
- `npm run check:viewer` — fail unless `viewer/` builds the committed `viewer-dist/` byte for
  byte (CI runs it on every OS with `--target aarch64-macos`)
- `node scripts/build-viewer.mjs --verify` — check `viewer-dist/` against its manifest
- `npm run tauri dev` — fast iteration, **but serves over localhost with NO CSP**
- `cargo run --features tauri/custom-protocol` (from `src-tauri/`) — the real `tauri://`
  asset protocol with CSP enforced. **Use this to verify any CSP / asset-protocol claim** —
  `tauri dev` cannot.
- `npm test` — script tests (`scripts/`, `scripts/release/`) and the viewer's unit tests
  (`viewer/tests/unit`); `npm run typecheck:viewer` — tsc over `viewer/`; `npm run
  native-lane` — the real tjs engine through the built sidecar bundle; `cd src-tauri &&
  cargo test --lib` — shell unit tests.
  The live lock tests drive `sqlite3` and skip without it; `SQLX_REQUIRE_SQLITE3=1` (set by
  CI on every runner, macOS, Linux and Windows) turns that skip into a failure.
  `cargo test --lib -- --ignored` also runs seven live-sidecar tests (eight on macOS: saves and
  exports onto FAT32 and exFAT images, through hdiutil) and one runtime-pool measurement.
- `npm run test:gui` — headless Chrome checks against `viewer-dist/` and the real WASM
  worker, with isolated fixtures, saved-byte checks via sqlite3, screenshots and an
  artifact hash report in `/tmp/sqlite-explorer-port-*` (or under
  `SQLITE_EXPLORER_GUI_EVIDENCE_DIR`). Requires Chrome and sqlite3.
  This does not verify AppKit menus, Finder opens, or Tauri CSP enforcement.
- GUI smoke: `scripts/qa/` (`make-test-db.sh` builds the edge-case fixture, `click.swift` is
  the CGEvent input helper with click/dclick/rclick/move/scroll/drag, `guarded-input.sh`
  refuses any synthetic event while another app is frontmost, `wait-idle.sh` + `winid.swift`
  + `islocked.swift` gate a scripted batch on the human being away and capture the app window
  by CGWindowID only, `smoke-checklist.md` is the macOS pass) — must fully pass
  before a release. Steps 21-22, 57-67, 69 and 80 need a **bundled app**
  (`npm run tauri build -- --debug`): LaunchServices only registers `.app` bundles, never the
  bare `cargo run` binary — and stale registrations from raw dev binaries can intercept
  Finder opens with a "(null)" permission error (`lsregister -f <the .app>` to clean).

## Security invariants

- **No arbitrary-path FS.** The webview renders untrusted DB content; a webview compromise
  must not become an arbitrary file read/write. Reads and in-place writes are restricted to
  session-allowlisted (dialog-picked) paths; `save_file_as` writes only where the user picks.
  Each allowlisted path keeps the route it reached its file by (`PickedRoute`: the deepest
  component that was a link, and the real names below it), recorded at the pick, or at the
  first read or native open of an OS-delivered path (`picked_location`). A read or native
  open follows the links the path had then, wherever they point now, and no link swapped in
  since: the path must still resolve where its route says (`ERR_FILE_LINKED`), the WASM read
  opens that canonical location with no link followed on the way (`open_unlinked`:
  `O_NOFOLLOW_ANY` on macOS, `openat2` with `RESOLVE_NO_SYMLINKS` on Linux,
  GetFinalPathNameByHandleW compared but for case on Windows), and the native open is
  `admit_file`'s (below). Compared by the file reached, never by spelling: a folder
  renamed in case only is the same route (`a_folder_renamed_in_case_only_is_still_the_picked_route`).
  A path delivered again (Open Recent, Finder) keeps the route it has. The route also records
  the file the path reached; a file put in its place since that has more than one name is
  refused by both engines (`native::assert_not_relinked`, `ERR_FILE_LINKED`): macOS lets a
  user give a file they do not own a second name in a folder they can write and rename it
  over the picked name, which no link check sees. An ordinary save, download or restore
  puts a file with one name in place, and the picked file itself may have any number.
  `a_link_swapped_into_a_picked_path_after_the_pick_is_not_read`,
  `a_folder_link_swapped_in_after_the_pick_does_not_bind_the_native_engine`,
  `a_path_delivered_again_keeps_the_route_it_was_picked_by` and
  `a_picked_file_replaced_by_another_files_second_name_is_not_opened` hold this.
- **Atomic, symlink-safe writes.** `write_atomically` creates the temp file exclusively
  (O_EXCL, so a planted symlink at the temp path fails closed), preserves the target's mode,
  and `fsync`s before rename. On Unix it opens the target's folder ONCE (`folder.rs`) and
  creates (`openat`, O_NOFOLLOW; over an existing file at `0600` plus no more group/other
  bits than that file has, `Prior::creation_mode`, so no one the finished file keeps out can
  open it while the bytes go in), modes (`fchmod` on the temp file's descriptor) and renames
  (`renameat`, refusing a temp name swapped since) relative to that descriptor, with the
  temp file identified through its own descriptor after the write (FAT32 and exFAT give an
  empty file a stand-in inode number and its own once it holds data:
  `live_saves_and_exports_reach_fat32_and_exfat`), so a rename
  or link swapped in along the path after the open redirects nothing. The mode comes from the
  replaced file as identified (device + inode) when the write began (`folder::Prior`; on
  Linux held by an `O_PATH` descriptor so ext4 cannot hand its inode number to a file put
  there meanwhile; on macOS only `stat`ed, since APFS never reuses one and an open could
  download an evicted iCloud file), read when the bytes are in, never from another file put
  at the name; set-user/group-ID only from a file this user owns. A native export
  (`native::ExportStage`) holds dest's folder and its 0700 staging folder the same way: it
  takes as the staging folder only an empty one it owns (a folder put at the name between
  its mkdir and open is refused and left as it is), publishes, modes and empties only
  through them (never `remove_dir_all` by name), marks the inherited macOS ACL entries of
  the staging folder only-inherit (put back, logged, only when the marked list keeps this
  user from making, listing or removing a file there where the list as it was does not; a
  list that refuses them either way, which dest's folder's owner can arrange with a deny
  entry, stays marked, and the folder may then hold only that check's own leftovers, by
  identity; a volume that refuses the change keeps them, as before, logged),
  and a timed-out export's staging folder (or one whose sidecar is failing) stays parked on
  the sidecar (`SidecarCore::park`) until the late answer (also one that took the request
  just before the timeout, `settle_timed_out_export`) or until the process is reaped
  (`release_parked`, after `wait_or_kill`), since the sidecar may still write to it. The
  export frame carries the staging folder's identity (`stage`: dev, ino). On macOS the
  sidecar names the folder by it, `/.vol/<dev>/<ino>` (export-stage.js `folderByIdentity`:
  APFS and HFS+ answer, exFAT and FAT32 answer ENOENT and keep the path route; a lookup
  refused with EACCES, which dest's folder's owner can cause with mode 000 or a deny entry
  for search, or answered by another object refuses the export rather than fall back;
  every other failure, EPERM from TCC or the sandbox included, takes the path route, and
  no flag, access entry or quarantine attribute a folder's owner can set gave EPERM:
  `native_export_stage.test.ts`), and SQLite's VACUUM INTO, journal and folder flush stay under
  it (measured under an interposer). A swap of the folder's name for a link redirected
  none of 9,000,000 lookups through `/.vol`, against 29-30% through the path; the kernel
  still checks search permission along the folder's current path, so this rests on that
  measurement, not on a documented guarantee. Elsewhere it
  moves into the folder, checks the folder it is IN against it, works relative to it, and
  checks the folder at the path again after the write (export-stage.js `inStagingFolder`). Either way it
  makes the file exclusively and answers with that file's identity, read after the write
  (`fileDev`, `fileIno`);
  `publish` takes only that file, and only with one name (`nlink` 1), before it gives it
  dest's old mode; native lane `sidecar/export-stage/*`. Folders
  are flushed with `File::sync_all` (`F_FULLFSYNC` on Apple), as before. Failures an ordinary user can meet keep the path-based
  code's messages. Windows keeps the path-based write, with the attribute copy through the
  handle.
- **CSP:** `script-src 'self'` (+ Tauri-injected hashes), no `unsafe-eval`; `base-uri`,
  `form-action` and `frame-ancestors` are `'none'` because `default-src` covers none of them
  (`the_csp_sets_what_default_src_does_not_cover`). Tauri delivers it as a response header,
  so `frame-ancestors` is live. Do not weaken it to debug — use devtools. Verify
  enforcement under `custom-protocol`, not `tauri dev`.
- **Cross-origin isolation** (`app.security.headers`): `Cross-Origin-Opener-Policy: same-origin`
  and `Cross-Origin-Embedder-Policy: require-corp`, and nothing else, so the WebAssembly
  console's stop words cross to its worker as shared memory (measured in WKWebView on macOS:
  without them `crossOriginIsolated` is false and the shared buffer refuses to clone). COOP
  severs any opener; COEP refuses a cross-origin subresource without CORS or CORP, and the page
  loads none (the IPC answers with `Access-Control-Allow-Origin`). test:gui serves the same two.
  `the_page_is_cross_origin_isolated_and_nothing_more` holds both. WebView2's page is isolated
  with them, and the worker check finds its memory shared there (measured on WebView2 158:
  Stop on every WebAssembly path). **Linux** (measured on WebKitGTK 2.52.6): the tauri:// page is never
  cross-origin isolated, whatever COOP and COEP arrive (wry registers the scheme secure but
  not CORS-enabled; no WebKitSettings feature changes it; webkit2gtk 2.0.2 binds no feature
  API), and without JavaScriptCore's `useSharedArrayBuffer` option a shared buffer cannot be
  posted to a worker ("The object can not be cloned."). So `run` sets
  `JSC_useSharedArrayBuffer=1` as its first statement, on Linux only, before any thread exists,
  and only where the environment has no value (`share_memory_with_web_workers`; a user's own
  value, 0 included, stays and the worker check decides: with 0, Stop is disabled and the
  console reads, writes and saves). WebKit's processes inherit it: the web process and the
  network process carry it, the shell's own `/proc/<pid>/environ` does not (it is set after
  exec), and only the web process runs page script. What it hands a page is the
  SharedArrayBuffer global, so a high-resolution timer (a thread counting in shared memory) on
  a page that is not isolated: the timer Spectre-class reads need. The precondition is script
  running in the page, which the CSP (`script-src 'self'`, no `unsafe-eval`) and the viewer's
  rendering of database content as text exist to prevent. Such a script could then read its
  own web process's memory, and WebKitGTK gives each window its own (measured: one
  WebKitWebProcess per window, a second window a second process, one network process for all;
  under WebDriver and from the desktop session alike): that window's page and WebAssembly
  engines, so the databases that window has open, which the same script already reads through
  the page and its window's own DbIds (`native_rpc` routes per window). Not another window's
  databases, the shell, the network process or a sidecar, which are other processes; and the
  CSP admits no cross-origin load, so no other origin's data enters the process. The timer also
  sharpens cache-timing side channels against other processes, which need the same script
  first. Ranked: not exploitable on its own, and it widens nothing a script in that window
  cannot already reach. No other program gets the variable from the shell: a sidecar's
  environment is `SPAWN_ENV_ALLOWLIST`, `install_with_dpkg` removes it before pkexec (which
  also hands dpkg a minimal environment), a Tauri restart relaunches the app itself, and the
  shell starts no other program (no xdg-open; muda's About gets no metadata, so no website
  link). Nor do its crates on Linux: `install_route` never picks the updater plugin's own
  installer there, and rfd shows its dialogs through GTK in-process. A GIO launch added later
  (a website link, "open in browser") would hand the variable to that program, and a WebKitGTK
  browser would then give every site SharedArrayBuffer: strip it there. `linux_shares_memory_with_web_workers_first_and_keeps_it_from_the_shells_children`
  holds the order, the scope, the unset-only rule and that list of children.
- **The console's stop** (`native_stop_console`, bridge `nativeStopConsole`). Out of band on
  purpose: a `native_rpc` waits behind the statement it would stop, at the page (one call per
  database in flight), the shell and the sidecar (`frameChain`). The page sends the DbId, the
  messageId of the run's `runConsole` envelope and `force`; the shell resolves the DbId in the
  calling window's own registry (`core_for`, as `native_rpc`), holds the run to a page messageId
  (1-256 UTF-16 units, never `__shell`: `check_stop_run`), sends nothing when that request is
  not pending (a stop after its run ended is `idle`), and builds the `{channel:"shell",
  kind:"stop-console"}` frame itself under its own `__shell_stop_<n>` id. The sidecar acts on it
  only for a console run it holds under that id, so a late stop cannot reach the next run. No
  path, no SQL, no method: a page can only interrupt a console statement it started, which it
  could equally end by closing the database. Bounded (`STOP_TIMEOUT`, 5 s, awaited on a oneshot;
  a full write queue is refused at once) and parks no thread. Cargo tests cover each refusal and
  the late stop.
- **A started sidecar is bound by the shell alone** (`bind_frame`, native-host.js
  `bindFromShell`). The unbound sidecar has no DbId and is in no registry until its bind and
  handshake pass, so no page envelope can reach it; `gate_envelope` forwards channel `rpc`
  only, so a page cannot send a bind to any sidecar. The bind carries exactly what the argv
  did (the canonical path `open_inner` checked and pinned, `ro`/`rw`, and the pin as
  `<dev>:<ino>`); layer 2 compares the path by exact string as it compared the argv. The sidecar takes it as its first frame and
  once: any other first frame, a second bind, a malformed one, or a bind to a sidecar its
  argv bound ends it with the usage code before it opens anything (native lane
  `sidecar/unbound/*`, `live_started_sidecar_is_bound_by_the_shell_once`). It gets the
  same environment allowlist, cwd and (Windows) job as any sidecar (`spawn_with`).
- **Navigation pin:** the `navigation_pin` plugin refuses any top-level navigation off the
  served origin (`tauri://localhost`, `http://tauri.localhost` on Windows, plus `devUrl`
  in `tauri dev` only); `blob:` is judged by its embedded origin. CSP `connect-src` does
  not cover navigation, so without it a compromised page exfiltrates through `location`.
  A plugin hook runs for every webview, so `db-<n>` windows cannot be built without it.
  `window.open` is already refused: no new-window handler is installed. The same hook
  refuses a document load on the app's own origin (a reload: WebView2's F5 and Ctrl+R, a
  context menu's Reload, `location.reload()`) while the window's page reports unsaved
  work (`navigation_refusal`): the document's heap is where every pending edit lives,
  and the shell reaps the window's sidecars on the next page load.
- **Windows menu shortcuts** (`shell_keys.rs`): a focused WebView2 sends its keys to
  the browser process, so no menu accelerator fires. WebView2's `AcceleratorKeyPressed`
  takes the ones the viewer's own keydown handler does not (Quit, New Window, Refresh,
  SQL Console, Minimize) and swallows the browser's reload keys. It sees real key
  presses only, so the page gains nothing it can call.
- **Windows request pin** (`request_pin.rs`): WebView2 SENDS a refused navigation's request.
  `NavigationStarting` is cancelled synchronously and the page stays, but `location.href`,
  `location.assign`, link clicks and meta refresh still delivered their URL to a foreign
  server (measured on WebView2 154; WKWebView and WebKitGTK sent nothing). So the same
  plugin's `on_webview_ready` installs a `*` `WebResourceRequested` filter that answers
  every web request (http/https/ws/wss) off `app_request_origins` with a local 403.
  Only `data:`/`blob:`/`about:` pass; every other scheme is refused, `file:` included,
  because a `file://host/` URI is a UNC/SMB connection that can leak NTLM credentials. wry's custom-protocol handler ignores foreign URIs,
  so the two coexist. `the_request_pin_admits_what_the_csp_connects_to` keeps IPC admitted.
  Verify Windows navigation claims by counting hits on a foreign listener, never by
  checking whether the page moved.
- **Capabilities are the real boundary** (`withGlobalTauri` hands the page the full
  `__TAURI__` surface, so `bridge.js` is hygiene, not a boundary). The set is exactly
  `core:event:allow-listen` + `allow-unlisten` (all the bridge's `listen` needs; every
  other call it makes is an app command, which is not ACL-gated) plus the two
  `core:image:deny-from-*` tripwires. `core:default` and `dialog:default` were REMOVED —
  `core:menu` let a page mint a menu item carrying a shell id (`new-window`, `quit-app`)
  that muda's process-wide dispatch then runs through the shell's own handler, and
  `core:event:allow-emit` defeated the per-window `emit_to` routing. Add nothing back
  without deriving it from a real `bridge.js` call;
  `the_capability_grants_only_what_the_bridge_calls` is the lockstep.
- **Where command bodies run** (`crate::blocking`). A sync `#[tauri::command]` runs on the
  MAIN thread; `#[tauri::command(async)]` on a sync body runs on a WORKER of tauri's shared
  tokio runtime, which is only `available_parallelism()` deep — fewer than the 16 sidecars
  one window may open, so blocking bodies there froze every command in every window. Every
  blocking body is now an `async fn` that hands its body to `crate::blocking` (tokio's
  blocking pool); `native_rpc` and `native_read_page` await, because their wait is the unbounded
  one (`native_read_page` runs its gate and both identity `stat`s on the blocking pool first);
  `native_stop_console` awaits its answer too, bounded by `STOP_TIMEOUT`, and blocks on nothing.
  `no_command_body_blocks_the_main_thread_or_a_shared_runtime_worker` holds this.
- **The grid page is the one native answer that is not JSON** (`native_read_page`,
  `viewer/core/native/packed-page-frame.js`; `native_rpc` hands the page the sidecar's JSON
  text as its UTF-8 bytes, which `bridge.js` decodes). The request is an ordinary envelope: the same DbId
  routing, `gate_envelope`, identity re-`stat`s and `RPC_TIMEOUT` as `native_rpc`, narrowed to
  `fetchTableData` (`gate_page_envelope`). A plain page comes back as SQLite's own
  `sqlite_explorer_cell_pack` rows in a binary frame the shell checks whole before the page sees
  a byte (`packed_page_key`: magic, version, a JSON head of at most 64 KiB naming the request,
  rows x chunks lengths that tile the payload exactly, one frame at most) and never parses past
  its head; a packed page reaches only a `native_read_page` waiter (`Responder::respond_page`:
  any other waiter gets `ERR_NATIVE_PAGE_ROUTE`, a malformed page naming its request gets
  `ERR_NATIVE_PAGE_MALFORMED`, never a hang). The page re-checks the structure and every head
  field and reads it with the WebAssembly engine's plain-page reader, which bounds every read;
  any page it would not read as plain is declined and asked for again over `native_rpc`. No
  path, SQL or authority travels in either direction that `native_rpc` did not already carry.
- **Undo and redo carry ids, not values** (`check_history_payload`). The four engine-history
  methods (`undoHistoryEntry`, `redoHistoryEntry`, `dropHistoryEntries`,
  `historyEntriesHeld`; `KNOWN_METHODS` is 42) take one integer from 1 to 2^53−1, or one
  array of at most 4,096 of them, and the gate admits nothing else on them; the worker checks
  the same (`assertHistoryId`). TEMP table names are built only from those minted integers,
  identifiers are quoted, and a page value reaches SQL only as a bound parameter or inside
  the one bound JSON edit list. `undoModification`/`redoModification` replay only a view's
  history (`view_create`, `view_edit`, `view_drop`: `check_view_history_payload`); a cell
  or row entry carrying states the page sent is refused by the gate and again by the worker
  (`LegacyCellHistoryError`, `LegacyRowHistoryError`), so what a replay writes comes from
  the engine's own history. `REQUEST_TRANSFER_METHODS` is exactly `updateCellBatch`,
  `deleteRows`, `insertRowWithHistory` and `importRows`, in `native.rs` and
  `native-transfer.js` alike (build-viewer pins them); undo and redo no longer cross in
  pieces. History memory sits in the worker or the sidecar, bounded by `admitEntry` and
  `maxUndoMemory`, not in the page.
- **One editable copy per file, app-wide, on EVERY engine** (`native::OpenFiles`).
  Per-window registries and the page-side host both dedupe within one window only; two
  windows opening one file is silent data loss. One app-global registry, canonical path →
  owning window, fed by two kinds of evidence: the shell OBSERVES the native open/close
  pair, so `native_open` takes a `NativeHold` released by `Drop` on the sidecar handle (no
  teardown path has to remember to unwind it); it sees no such pair for WASM, so each page
  PUSHES its whole open-path set on `set_unsaved_state` and `sync_reported` installs it
  wholesale — a close is simply an absence in the next push. `read_database_bytes` takes a
  TTL-bounded provisional hold to cover the gap before that first push (and to refuse the
  host's WASM fallback, which would otherwise launder a refused native open into the same
  pair). A push can only ever narrow or widen its OWN window's set, never touch another's,
  and never the native flag. Never claim on a read without an expiry: the shell has no
  "the page closed this database" signal, and a hold with no release breaks
  close-then-reopen-elsewhere for the session. The registry and the WASM save's
  generations are keyed by canonical path, so a file whose location the volume will not
  resolve (`canonicalize` failing with anything but NotFound: some Windows RAM disks never
  answer) cannot be guarded and is refused by name (`resolved_for_guard`,
  `ERR_FILE_UNRESOLVABLE`) at the WASM read, its in-place save and a Save As adoption; a
  launch argument or a page-reported open path that cannot be resolved is told to the user
  in a dialog rather than dropped on stderr. A Save As or export destination is refused
  (`destination_refusal`) when its volume resolves it to an open database or to a journal
  file (`-wal`, `-shm`, `-journal`) one has now, or resolves it minus a journal suffix to
  an open database; and, whatever is open, when its name ends in a journal suffix (the
  spelling rule below) and the name that suffix leaves is a regular file, or a link to
  one (`ERR_DESTINATION_JOURNAL_NAME`), since SQLite reads such a file as part of that
  database. Nothing there, a folder, or a link to nothing admits it (`trip-journal` with
  no `trip`, `notes-journal` beside a folder `notes`); any other lookup failure refuses. Entries are looked up with no final-component follow and compared by
  identity (device + inode, volume serial + file id; FAT32 and exFAT, which refuse
  `FileIdInfo`, give the 32-bit serial + 64-bit file index instead), so for every EXISTING file the
  volume's own case and Unicode folding decide (APFS folds U+017F onto s: `x.db-ſhm` is
  the live `x.db-shm`). A journal name that does not exist yet is matched by
  spelling: the suffix in any ASCII case, with U+017F also taken as s (the one non-ASCII
  spelling APFS folds onto a suffix letter); why, and what was not measured, is in
  `open_database_refusal`'s comment. On Windows every one of these rules judges the name
  Win32 will write (`win32_final_name`): trailing dots and spaces dropped and a trailing
  `::$DATA` taken as the file, so `x.db-shm.` is `x.db-shm`; a name with any other `:`
  names a data stream and is refused (`ERR_DESTINATION_STREAM`); and when something is
  already at the name, its long name (`GetLongPathNameW`) is judged too, so an 8.3 short
  name of a journal file draws the journal file's refusal. Not on Unix, where those
  characters are part of the name. Only NotFound clears a name; any
  other lookup failure refuses (`ERR_DESTINATION_UNCHECKED`).
- **Import sources are a READ-ONLY grant on their own list.** CSV/JSON import
  (`pick_import_source` / `read_import_text`, `viewer/core/ui/modules/import-data.js`) keeps picked
  files on `ImportSourceAllowlist`, never `SessionAllowlist` and never the recents: the
  session list is a read-AND-write grant (`save_database` overwrites any path on it),
  and an import source must not become a file a compromised page can rewrite or reopen
  as a database. `read_import_text` reads only paths the import dialog returned, at
  most `IMPORT_MAX_BYTES` (64 MiB, checked from the descriptor before allocating),
  UTF-8-validated, through the same `O_NONBLOCK`+`fstat` gate as the database read.
  The worker method behind it, `importRows`, carries a table name, row objects and
  byte budgets — no path — which is why layer 3 admits it. `an_import_pick_never_
  widens_the_database_allowlist` and `the_import_cap_matches_the_viewer_parser` hold
  this.
- **`settings.json` is the ONLY webview-writable file.** `recents.json` and
  `window-state.json` are shell-written only — never add a command that writes them, and
  never fold their contents into `settings.json`. The reason is an attack path, not
  tidiness: a compromised page that could write a recent entry would only need one
  innocent user click on the Open Recent menu to launder an arbitrary path (`/etc/…`)
  into the read allowlist. Recent/association opens allowlist only OS- or
  native-menu-delivered paths. The only webview-reachable command added for all of this
  is `viewer_ready` — no arguments, its sole effect is flushing a path the OS already
  delivered.
- **External replacement is detected by the shell, keyed on the DbId — never by a
  webview path.** `native_open` pins the bound file's identity (device + inode, from the
  same lookup that enforces the size bound, which follows no link anywhere on the canonical
  bound path: `admit_file`, `fstatat` with `AT_SYMLINK_NOFOLLOW_ANY` on macOS, an
  `O_PATH` descriptor opened with `RESOLVE_NO_SYMLINKS` on Linux, a handle whose final path
  must be the bound path but for case on Windows) into the sidecar's `SidecarCore`, and hands
  the pin to the sidecar (`--identity=<dev>:<ino>`, or the bind's `identity`). The sidecar
  opens the bound path by name without creating it (`create: false`) and, before any
  statement reads the file, refuses with `ERR_NATIVE_FILE_CHANGED` unless exactly one regular
  file is newly open and it is the pinned one (`opened-file.js`, through `/dev/fd`): a file
  or folder link swapped in for the open and back after it, or the pinned file hard-linked as
  another database's `-wal`, cannot bind the session elsewhere (native lane
  `sidecar/opened-file/*`). Most opens are confirmed from one descriptor: `/dev/null` opened
  and closed just before the open names the lowest free number, which the open takes when
  nothing else makes or closes a descriptor meanwhile (nothing in the sidecar does: the open
  is one synchronous call, `opened-file.js` lists what else runs), so when that descriptor
  holds the pinned file the open reached it (`openPinnedFile`; it was free just before, so an
  earlier connection's descriptor is never read for it). Otherwise that connection is closed
  unread and the database opened again under the full check: new descriptors told by name,
  the listing kept open across the open, exactly one regular file among them, the pinned one
  (0 of 8,000 opens took that route, 20 sidecars at a time; the check costs about 0.1 ms an
  open where it cost 0.4). Each descriptor is read by opening `/dev/fd/N` and asking the
  handle: a `stat` of
  `/dev/fd/N` answered EBADF for an open descriptor under concurrent opens on macOS, which
  refused 7 of 10,000 ordinary opens (measured, 20 at a time; 0 of 10,000 since:
  `sidecar/opened-file/concurrent-opens-all-open`);
  a descriptor that cannot be read is `ERR_NATIVE_FILE_UNCHECKED`, never counted as absent.
  SQLite opens the database's `-wal`, `-shm` and `-journal` BY NAME later (a rollback
  database looks for a `-wal` at the start of every read and keeps the one it finds; a write
  transaction creates its `-journal`), so after every answer, before the page sees it, the
  shell audits the files the sidecar holds (`assert_holds_only_its_files`, in `rpc_awaited`,
  `page_awaited` and the export, before the identity re-`stat`): each regular file open in
  it must be the pinned database, the database's own `-wal`, `-shm` or `-journal` with one
  name, as a lookup that follows no link finds it beside the bound path, one of SQLite's
  own temporary files (no name left, the user's, mode 0600: os_unix.c's delete-on-close
  files, as with `temp_store = FILE`), a file the sidecar held when the shell started it
  (inherited: a library in the shell can open one without close-on-exec; read before the
  sidecar is registered, so before it opens any database), or, while an export runs, the
  file it writes in that export's own staging folder and the journal VACUUM INTO keeps
  beside it (`export`, `export-journal`), each with one name, as a lookup through the
  staging folder's descriptor finds them (`SidecarCore::exporting`: from before the export
  frame is sent until its answer, which the sidecar sends after closing them; a timed-out
  export's until its late answer or the reap). Without that, an answer audited while an
  export queued behind it ran killed the sidecar (5 of 20 database exports, measured),
  and so did a tab closed during an export; a close now shuts it down as before
  (`live_an_export_in_flight_keeps_its_files_through_the_audit`,
  `the_audit_admits_an_exports_own_files_only_while_it_runs`). macOS reads them with
  `proc_pidfdinfo`, Linux through `/proc/<pid>/fd` (run on Ubuntu 24.04, kernel 6.8: the cargo
  and live-sidecar tests and the native lane pass; there a list that cannot be read refuses
  EVERY answer as `ERR_NATIVE_FILE_UNCHECKED`, a write applied in the sidecar then reported
  as failed). A sidecar holding
  anything else is KILLED, not shut down (on stdin EOF it closes its connection, and SQLite's
  close of a WAL connection checkpoints the `-wal` it holds into the database file and
  deletes the log by name: from SQLite's source, not observed in two runs with the audit
  off), and the answer is refused with `ERR_NATIVE_FILE_CHANGED`; a close audits the same
  first (`shutdown_handle`), for an answer the shell stopped waiting for (`RPC_TIMEOUT`) or
  a call in flight: a folder swapped for a link during a request and back before
  its answer no longer ties the session to another database's `-wal` and `-shm` (its rows
  read, the session's writes in its log) or puts its journal in another folder unnoticed.
  Measured: 6.5-7.5 us an answer for a WAL database's sidecar (debug build, macOS).
  `live_a_session_caught_holding_another_databases_logs_is_stopped` holds this; what happens
  inside the one request before the audit is under deferred hardening. Windows cannot ask that of a process, so there the shell keeps
  the handle the pin was read from (`SidecarHandle::_pin_hold`), shared read and write but not
  delete as SQLite's own is, for the sidecar's life: the file cannot be renamed or deleted, nor
  a folder above it renamed, before the sidecar's open has it. Every
  `native_rpc`/`native_read_page`/export re-`stat`s the bound path BEFORE forwarding and AFTER the answer
  and refuses with `ERR_NATIVE_FILE_CHANGED` on a mismatch, so a sidecar whose
  descriptor points at an orphaned inode (atomic rename over the path, move, delete)
  never executes another statement — least of all a COMMIT the user would see reported
  as saved. The page retires the database on that refusal and offers Reload Database.
  Device + inode ONLY: size and mtime change on every ordinary SQLite write (another
  process's DML, a WAL checkpoint, VACUUM), none of which orphan the handle. The WASM
  lane is the opposite by design: it holds a SNAPSHOT, so `read_database_bytes` records
  the descriptor's full generation (dev, ino, size, mtime, ctime) per window, with the path
  as the page spelled it (`GenerationRecord`; a Save or Save As adoption records none), and
  `save_database` refuses (`ERR_FILE_CHANGED`) unless the file is still exactly that
  generation — writing a stale image back would discard another writer's changes — or
  differs from it in ctime alone and still holds the bytes it describes, the VS Code host's
  rule: a change to the metadata alone (an extended attribute, which LaunchServices writes on
  each open it delivers; a permission) moves only ctime, so each record also carries the
  digest of its bytes (`ContentDigest`: SHA-256 over 1 MiB pieces on up to 8 threads, 2.7 ms
  for 57 MiB, in the read's and the save's own blocking body) taken of the very bytes the read
  handed the page (only if the descriptor still has the generation after the read) or the
  Save or Save As adoption wrote, never of the file afterwards: a hash taken after the command
  answered missed every metadata change that came first and, within one tick of a coarse
  clock, hashed a write the read never saw. A ctime-only difference passes when the file
  hashes the same through a descriptor whose generation held (`unchanged_but_change_time`,
  which `database_unchanged` applies too); the record then takes the new generation. The
  connection is not retired there; Export and Reload are the remedies. A WAL writer
  changes only its `-wal` until it checkpoints, which no generation sees, so the WASM
  read and save also refuse a file with a log beside it (`log_beside`: a `-wal` holding
  frames, another process's WAL-mode connection — its shared lock on byte 128 of the
  `-shm`, which a TRUNCATE checkpoint's empty `-wal` cannot show, or in EXCLUSIVE
  locking mode, which keeps no `-shm`, a write lock on SQLite's shared byte range of
  the main file (`0x40000002`, 510 bytes) under a header whose version bytes say WAL —
  or a journal whose
  header still has the magic; every log is opened without blocking and judged by its
  descriptor), and `destination_refusal` refuses the same beside a Save As or export
  destination's own name (`log_beside_destination`: the write replaces a link rather
  than follow it): SQLite applies such a log to whatever file is next opened under that
  name. The logs are looked for where SQLite names them: beside the canonical path on
  Unix, beside the absolute path as given on Windows (`GetFullPathNameW`, which resolves
  no link; `canonicalize` fails outright on some Windows volumes), and for a Windows
  read through a file link beside its target as well, where a program that opened the
  target by its own name keeps them (the read takes the target's bytes either way). Only NotFound means "no log": a log that exists but cannot be opened, a main
  file that exists but cannot be opened for its lock probe, or (Unix) a destination
  folder that cannot be resolved refuses as unchecked (`ERR_DATABASE_LOG_UNCHECKED`,
  `ERR_DESTINATION_UNCHECKED`) wherever SQLite would read it (on the WASM read and save
  a file whose location cannot be resolved is refused first, as `ERR_FILE_UNRESOLVABLE`); where sqlite3 3.54.1
  ignores one (an empty `-wal` or `-journal`, or a `-shm` beside no non-empty `-wal`,
  under a rollback header) it passes
  (`a_log_that_cannot_be_opened_is_judged_as_sqlite_judges_it`). A lock query the volume
  itself cannot answer is different: a failed `F_GETLK`, or a `LockFileEx` try that fails
  with anything but a lock violation (logged on stderr), reads as "no lock held", because
  SQLite needs those same locks to run a connection there, so no WAL-mode or EXCLUSIVE
  connection can be holding one.
- **A WebAssembly reopen of an unchanged file opens the bytes its read took**
  (`database_unchanged`, bridge `databaseUnchanged`; desktop-host.js `keptImages`,
  `src/core/file-image.ts`). The worker keeps the bytes `read_database_bytes` handed the open
  (sql.js opens a copy) and hands them back by transfer, on its own channel, at a close with
  nothing unsaved and no transaction open; the page keeps them for the path as it opened it.
  A reopen of that path asks the shell first. `database_unchanged` runs the read's own gate
  (`admit_database_read`, which `read_database_bytes` runs too: the session allowlist, then
  `admit_wasm_read` (another window's hold, a log beside the file, a location the volume will
  not resolve, this window's provisional hold), then the descriptor open and the size bound),
  so it refuses what the read refuses, with the read's sentence, and takes the same hold; then
  it answers true only when this window's record for the file is a READ of the path spelled
  exactly as asked, at the generation the file has now (or at one that differs from it in
  ctime alone with the bytes the read took: `unchanged_but_change_time`). A Save or Save As adoption since, a
  read through another spelling of the file, another program's or window's write, a
  replacement, or no record (never read here; a new window) is false, and the page reads the
  file as before; so is any refusal and a bridge without the method. One bit, which the read
  already gives the page: no contents, generation or path. The reopened database is a new
  connection (`initializeDatabase` on the kept bytes, in whichever worker the open takes): no
  TEMP objects, history, pragmas, console state or stop words carry over. Memory: one image at
  most 64 MiB and 128 MiB a window, open and closed together (the oldest closed one goes
  first; past that an open keeps none), held by the worker while the database is open (one
  more copy of the file: this sql.js build exports no exact copy of what it holds, since its
  `export()` is a backup into a new file with a rewritten header (change counter, schema
  cookie, version fields) and it has neither the `sqlite_dbpage` table nor its filesystem to
  read the file through, and no header check proves an image unwritten: a journal_mode=OFF
  write rolled back keeps its changes with no commit) and by the page for 5 minutes after the
  close; a close with a call or console run in flight on the database takes nothing, and
  otherwise waits at most 250 ms for the worker to hand it back. Dropped when the path
  is read, opened or saved again. Opens in flight count against the budget from their admission
  (`imageHolders`), so a Finder multi-selection cannot exceed it. In the shipped app the kept
  bytes serve every reopen that reaches the WebAssembly engine: the native engine is absent or
  its open fails, or it hands an FTS3/FTS4 file over (`wasmEntryForMissingModules`); a file
  that stays native keeps nothing. `whether_a_database_is_unchanged_is_asked_behind_the_reads_own_gate`,
  `a_database_is_unchanged_only_for_this_windows_read_of_it_under_the_same_spelling` and
  `wasm_reopen.test.ts` hold this.
- **maxFileSize is the shell's to enforce, on BOTH engines.** `native_open` (before
  spawning) and `read_database_bytes` (on the open descriptor, before allocating) take
  the page's bound and refuse with one `ERR_FILE_TOO_LARGE` sentence; the host never
  falls back to WASM past it (a user-selected limit that changing engine cannot lift —
  the VS Code host refuses before choosing an engine for the same reason). The desktop's
  default is the setting's ceiling, 4000 MiB, not the extension's 200: the primary engine
  maps the file, so a 400 MiB database is the flagship case (smoke 37). 0 = unlimited.
- **Updates are the shell's alone** (`updater.rs`, tauri-plugin-updater). No capability
  grants an updater permission and no app command reaches it; its setting lives in the
  shell-written `updater.json`, never `settings.json`, and stays off until the user
  agrees at first launch (the code signing policy's privacy statement depends on it).
  The trusted key is `plugins.updater.pubkey`, pinned by
  `the_updater_trusts_the_release_key_not_the_qa_key`; its private half is offline and
  `scripts/release/sign-update.mjs` signs a draft before it is published. A package is
  requested only from the configured endpoint's origin and releases path
  (`allowed_download`: the manifest is unsigned; GitHub's redirect to its download
  server is followed, not pinned), and the manifest and the package each within
  `UPDATE_REQUEST_TIMEOUT` (the package's is set on the update in `run`: the plugin
  gives it none); a download past `MAX_UPDATE_BYTES` is dropped mid-transfer
  (`within_cap`: the plugin holds the package in memory to verify it). After an install
  whose restart the user put off, no check runs until the app restarts
  (`AWAITING_RESTART`). An
  install asks Quit's unsaved-changes question before, and again before restarting
  (Linux and macOS wait on an authorization prompt meanwhile). Windows hides the windows after the
  unsaved-work answer (a window that fails to hide or still reads visible fails the handoff: the
  windows come back, nothing is closed, the user is told) and asks again before the handoff when a
  window with unsaved work has reported since the answer (`out_of_reach_for_install`; the shell
  keeps a count per window, not which databases), stops every sidecar in the
  plugin's `on_before_exit` (it exits the process with no `RunEvent::Exit`), and when
  the installer then fails to start, Restart relaunches from `finish_app_exit`
  (`relaunch_requested`); macOS
  installs only from inside an `.app` (the plugin swaps the directory three levels above
  the executable, which for a bare binary is the checkout); Linux runs `pkexec dpkg -i`
  itself, only for a copy dpkg installed (never the plugin's .deb path, which on a failed
  pkexec asks for the password itself and pipes it to sudo), with pkexec by its full
  path (`PKEXEC`: on PATH, a program of the user's would run instead). Every platform
  reads the installed copy's version after the install question (Info.plist, dpkg's
  status, the NSIS uninstall entry under HKCU) and refuses an older release
  (`not_older_than_installed`); the same version installs again, as before the floor.
  On macOS and Linux nothing is asked between that read and the install; on Windows the
  unsaved-work question can come again after it (`out_of_reach_for_install`).
  Development builds never check.
- Viewer artifacts are sha256-manifested — run `node scripts/build-viewer.mjs --verify` and
  `npm run check:viewer` before building a release.

### Deferred security hardening

Not yet closed; all inside the "local attacker already owns the DB's directory" threat model:

- **Symlink-race cluster:** the READ half is closed for links swapped in after the
  pick (`PickedRoute`, `open_unlinked`, `admit_file` and the sidecar's `opened-file.js`
  check, above) while a link the path went through at the pick is still followed. Still
  open: on Windows, the save `rename` (final component) and the permission copy are
  path-based (on Unix both go through the folder's descriptor now; see the invariant above); a component ABOVE the deepest
  pick-time link (whoever controls that link's target folder controls the route); an
  OS-delivered path whose route is recorded at its first use, so a swap before that use is
  taken as the route; a path whose route cannot be worked out (not absolute, or a lookup on
  it failed), read as before; macOS before 11 ignores `O_NOFOLLOW_ANY` for the WASM read (the read opens as before);
  Linux with no `openat2` (before 5.6, or a seccomp filter refusing it) follows a folder
  link as before (the file itself still not).
  Windows relies on NTFS refusing to rename a folder that holds an open file (not measured). (The read's *hang* half IS closed — it opens `O_NONBLOCK`
  and `fstat`s the descriptor, so a FIFO or device swapped in cannot park a thread forever.)
- **The journals inside one request (Unix).** SQLite opens the `-wal`, `-shm` and `-journal`
  by name, and the shell's audit (above) sees what the sidecar holds only after the answer.
  Within the one request during which a folder on the bound path is a link to another
  folder, before the audit kills the sidecar: a read returns pages through that folder's
  `-wal` (the answer is refused, never shown); an autocommit write (a console statement with
  no transaction open, which commits inside the request) commits into that `-wal`, so the
  database whose log it is takes the picked database's pages (corrupted), and a commit that
  reaches the auto-checkpoint (1,000 frames) copies that log's frames into the picked file
  (from SQLite's source, not measured); a
  write transaction begun in the request (an edit opening the session, a console write)
  creates its `-journal` in that folder with the pre-images of the pages it changes. That
  journal is opened `O_CREAT`, not `O_EXCL`: a file of that name already there (another
  account's) receives the pre-images and its owner reads them; a new one takes the database's
  mode. It stays there after the kill (a commit deletes a DELETE-mode journal by name, through
  the path as it is then), so a database of the same name in that folder finds it hot at its
  next open and has the picked database's pre-images played into it. Undetected altogether:
  a hot journal of another folder found by name at the start of a read (no transaction open)
  is played into the picked file and deleted, and nothing stays open for the audit to see;
  and a log SQLite creates through the link for a database of mode 0600, deleted before the
  answer by whoever owns that folder, passes as one of SQLite's temporary files, so the
  session goes on with a log no other program sees (another program writing the database
  meanwhile can corrupt it; no other database's content is involved). The edits' session
  transaction confines the rest: once it holds its lock no new log is looked for, and a
  Save's COMMIT is never the request that finds one. Closing it needs the runtime's VFS to
  open the logs relative to a directory descriptor held from the open (`openat`), which the
  pinned engine fork does not do. Windows: none of this, if NTFS refuses the folder rename
  (above). Other Unix: no audit.
- **VACUUM INTO still opens its file by path where `/.vol` does not answer (F5/F49).** On
  macOS volumes volfs serves (APFS, HFS+) the database export names the staging folder by
  its identity, and a polling attacker who swaps the staging folder's name for a link
  redirected 0 of 150 exports through the real shell (29 of 150 before), and none of
  9,000,000 lookups through `/.vol` (29-30% through the path). The kernel's `/.vol`
  resolution is undocumented and still checks search permission along the folder's
  current path, so this rests on measurement. Elsewhere (Linux;
  macOS exFAT and FAT32, which have no links either; SMB and NFS not measured) VACUUM INTO
  is handed a name relative to the checked folder, but SQLite turns it into a full path
  (`getcwd`, which names the checked folder wherever it now is, then a walk of its
  components) and opens that: someone who can rename entries in dest's folder, moves the
  staging folder, and puts a link at its new name between those two steps inside SQLite
  still has the image written through their link; the export then fails, but the bytes are
  written. Linux has no counterpart to `/.vol`: SQLite's `unixFullPathname` reads
  `/proc/self/fd/N` and `/proc/self/cwd` back to the text path through `readlink`
  (reasoned from the 3.54.1 source, not run). And on every route, whoever can write INSIDE
  the staging folder (its ACL put back, or kept by a volume that refused the change) can
  swap `export` for a link during SQLite's open: 126 of 150 at the sidecar, macOS. Closing
  these needs the runtime: a VFS whose open is relative to a folder descriptor (`openat`,
  O_NOFOLLOW) for VACUUM INTO and its journal. tjs:sqlite has no serialize, backup or
  descriptor API, and an in-memory image would hold the whole export in RAM (up to
  maxFileSize, 4000 MiB). Windows: the sidecar still writes by path (`stage: null`).
- **Windows access lists (F14, F1/F9's Windows half).** The staging folder inherits dest's
  folder's ACL, and a save or export over a file keeps only its read-only attribute, not its
  DACL (and on Unix only its mode: not its group or ACL). Carrying them would change the
  saved file's access from what it is today, so it waits on a decision.
- **Ready-latch reload gap:** `viewer_ready` sets a one-way latch; a webview reload
  re-registers listeners but a Finder open landing in that sub-second window emits to a
  torn-down listener and is lost (non-security, user just reopens). Fix needs an
  unload/reload signal.
- **Cross-window duplicate opens depend on the page for the WASM half.** `OpenFiles` is
  authoritative for native (shell-observed) and page-reported for WASM. A COMPROMISED page
  can under-report its own window's set and so let another window open a file it still
  holds — the same self-inflicted loss as a page discarding its own buffer, which it can
  do anyway. A page that dies mid-open strands a file for at most one
  `PROVISIONAL_HOLD_TTL`; a window that dies strands nothing (teardown clears it).

## Repo model

The public repository starts from a single snapshot commit on `main`. The viewer
was imported into `viewer/` from the extension repository's desktop port of v1.9.0 and is
developed here since; the two codebases diverge from that point.
`docs/superpowers/`, `.superpowers/` and `.playwright-mcp/` are local working files, excluded
through `.git/info/exclude` rather than `.gitignore`; never commit them.
