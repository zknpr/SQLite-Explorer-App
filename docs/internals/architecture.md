# Architecture, commands and repository

What the parts are, every command with its details, and how the repository came about.

## Parts

- `viewer/` — the viewer's sources: the page (`core/ui`, entry `desktop-viewer.js`), the
  native engine bridge (`core/native`), the shared TypeScript core (`src/core`), the WASM
  worker (`worker/worker.js`), sql.js and the query-plan library
  (`vendor/`, `src/runtime/query-plan.c`), the pinned engine binaries (`natives/<target>/`),
  the unit tests (`tests/unit`) and the native lane. `viewer/scripts/build.mjs` is the
  esbuild build.

- `viewer-dist/` — the built viewer: `web/` (`viewer.html`, `worker.js`, `sql-wasm.{js,wasm}`,
  `codicons/`; the app's embedded pages, `frontendDist`), `native/` (the engine: the runtime
  `tjs`, the query-plan library, the worker bundle `native-worker-desktop.js`, its bytecode image
  `native-worker-desktop.bytecode` and `native-worker-loader.js`, which the shell starts and which
  runs the image, `engines.md`; bundled as resources and never served) and a sha256
  `manifest.json`, written by
  `scripts/build-viewer.mjs`, never by hand. Committed as built for `aarch64-macos`; CI
  requires `npm run check:viewer` to reproduce it byte for byte.

- `src-tauri/` — the shell (Rust, Tauri v2). Owns the window, the native menus (app menu: About / Check for
  Updates… / Check for Updates Automatically / Hide / Quit; File: Open in New Window / Open / Open Recent / Save / Export / Import CSV/JSON /
  Refresh From Disk; Edit: native items; View: Theme submenu, SQL Console, Zoom ⌘+/⌘−/⌘0,
  Toggle Developer Tools in debug builds only; Window: predefined items),
  dialog-mediated file access behind a **session allowlist**, atomic saves, the settings
  store, zoom persistence, the recents store, Finder file associations
  (`bundle.fileAssociations` mirrors `DB_EXTENSIONS` — a cargo test holds them in
  lockstep), and a strict CSP. One process runs for all windows, also on Windows and Linux, where a later
  start hands its files over (`running_app.rs`, `files.md`). `RunEvent::Opened` delivers association opens on macOS; they park in
  `PendingOpen` until the page signals `viewer_ready`, then flush in arrival order through
  `deliver_opens` — a QUEUE bounded by `MAX_PARKED_OPENS`, because a cold-start Finder
  multi-selection admits every path before the page is ready and a single slot kept only
  the last (past the 16 databases a window opens the page
  names the rest in one message, `tellWindowFull`; past the queue's own 256 they are named on stderr). A link, and a file macOS delivers
  that the session does not hold, is looked at first, off the main thread, and keeps its turn (`hand_over`,
  `files.md`); the page is not told that one is coming, so where the look is slow it starts its empty database, which the open replaces. The page asks once, as it
  starts, whether an open is parked for its window (`opens_waiting`), and then does not start
  the empty first database (`untitled.db`: a worker, sql.js and a connection the open would
  throw away; it was half of the page's work in such a launch). The window ends as before: a
  file that does not open starts the empty database before its error is shown
  (`desktop-host.js` `openFromPath`), and the page asks for it once more when the parked opens
  are done (`ensureDatabase`, which does nothing beside a database or an open under way).
  Between the two no database is there: `requireActiveEntry` refuses by name.
  The webview reaches the shell only through the `window.__SQLITE_DESKTOP__` bridge
  injected by `src-tauri/bridge.js` — the viewer bundle never calls Tauri APIs directly.

- Theming: the viewer ships 5 palettes (`data-theme` blocks; `system` resolves to
  dark/light from the OS). Two pickers drive one state: the View>Theme CheckMenuItems
  (shell) and the Configuration modal select (viewer); the shell re-syncs checkmarks
  inside `save_settings` from what the file then holds, and a window told of a change made in
  another one repaints (`updateTheme`). Menu **accelerators are resolved by
  AppKit against the active keyboard layout and fail silently** — verify them by
  keypress, never by menu click (that is why Zoom In ships `CmdOrCtrl+Shift+Equal`,
  which AppKit renders as ⌘+; bare `=` is unreachable on some layouts). The console editor's
  own parts (its completion list) take the palette's variables in `console.js` `consoleTheme`;
  `test:gui` checks their contrast in every palette.

- The console's editor (`console.js`, CodeMirror) is in the page's one script, but its modules are
  evaluated at the first `openConsole` (`await import`), not in every window's start: about a
  quarter of what running that script cost. Nothing the start runs may import it statically
  (`console_desktop_wiring.test.ts`); the history's shape check is apart for that reason
  (`console-history.js`).

- **A large console result** (`result-window.js`; `console-results.js` builds the rest). From 101 rows and
  2,001 cells a result set's table holds the rows around the view, the rows a selection or the last press
  ends in, and the first and last row, with one gap row (`.sql-console-results-gap`, `aria-hidden`) for
  each run of rows left out; the table says how many there are (`aria-rowcount`, `aria-rowindex`). A smaller
  set, and one of over 200 columns up to 500 rows, is built whole. A set's table is built when its tab is
  first chosen. What must hold:
  - A row that stays in the table is never moved or built again, or the browser would lose the end of a
    selection, or the element its keyboard scrolling starts from.
  - The first and last row stay, so a Select All ends outside every gap. Anything that reads a selection's
    rows takes a gap's from `unmountedRows` (`page-and-shell.md`, "A grid copy's HTML").
  - Column widths are the browser's, from `data-widest` on each header cell, so whatever changes how a cell
    is shown must change `measureRows` with it. Row heights are reckoned from lines at the windowed table's own
    `line-height`, and read back from each row built; the scroll moves by the difference.
  - Nothing is built for a pane that is not shown (a run that ends with the console closed) beyond the first rows.
  - Not in the page, so not found by a browser's own find (Ctrl+F in WebView2): the rows left out, as in the grid.
  `test:gui` drives it with a mouse and keys; `result_window.test.ts` holds the window itself.

The UI's only backend seam is `viewer/core/ui/modules/api.js`; the build swaps in
`desktop-api.js` (esbuild `onResolve`), which calls an in-page `desktop-host.js` that owns
the worker, the `ModificationTracker` undo/redo history (handles to the engine's), and file
I/O via the bridge.

- **An operation belongs to the database it began in** (`desktop-api.js` `requestsForThisDatabase`
  and `questionsForThisDatabase`, `operation-database.js`). The host takes a call without a database
  id to the active one, as the call is made. So an operation of several calls (a cell edit reads the
  stored value's size first; a column or view drop reads what depends on it) names its database on
  each, and a cell read session stays with the database that opened it. The host refuses an id that
  is not open; it never takes the active database in its place. A question is asked only while its
  own database is in front: later, the operation is cancelled and the status line says so.
  An answer changes the page only if its database is still in front: compare `state.dbId`, never the
  table's name alone, for another database can have a table of that name with the same row ids. An
  answer that comes after a switch says in the status line which database it is about.
- **Leaving a cell stores what was typed in it** (`edit.js` `leaveCellEdit`). A click on another cell,
  table or database, Refresh and Reload finish the open editor, inline or large, before they go on
  (`finishCellEdit`, as Save does). So does every control that loads other rows of the table: the
  pager, a sort, a filter, the page size (`grid-actions.js` `loadOtherRows`, the only load there). The
  native engine compares an edit with the page it was typed over, which has to be the last one read.
  A filter typed before the editor was opened waits until that is left. A refused value keeps the
  user there with the reason in the status line, and Escape drops the text. What the open editor holds
  now is what is stored, also while an earlier text is on its way (`storeEditor`): another cell's goes
  behind that one at once; the same cell's waits for the answer, which says what row and value it goes
  over, and an editor typed on meanwhile stays open. A text the status line tells is not replaced by
  the success of another edit, nor by the status of what drew the grid again (`tellText`). Another
  database does not wait longer than a second (`leaveDatabaseEdit`: a busy one takes no call), and a
  switch no click asked for (a file opened from Finder) not at all: the host says `leavingDatabase`
  just before the swap, so the write still goes to the database left. A refusal that comes later is told with the database, the cell and the
  text. The commit a blur starts waits for the pointer to come up, since a stored value can draw the
  grid anew under the press. The database tabs and the rows of Open Databases are the same elements
  while their database is open (`db-tabs.js` `drawDatabases`), and a tab keeps room for the unsaved
  mark, for that mark can change at any time. A refresh leaves a typed text in its editor
  (`releaseCellEdit`); when its table or the connection is gone, the status line tells the text.
  The rows of a load are always drawn, for a click acts on the rows in `state`: `renderDataGrid` takes
  an open inline editor along to its record's new cell, with its text and the focus (`holdCellEditor`).
  Where the page has that record or column no more, the editor ends and its text is told, so no text
  that is not on the screen is sent later.
  A text field turns CRLF and CR into LF, so what it shows of a stored text is what an edit is
  compared with, and an edit is stored with the breaks the text had (`keepLineBreaks`).
- **A typed cell text is unsaved work** before the engine holds it: from the first character that
  differs until it is stored, refused after a switch, dropped with Escape or back to the stored text.
  The page tells the host (`noteCellDraft`), which counts the database in `set_unsaved_state` and
  pushes only when the answer changes, so the shell's questions at a window's close, Quit, a reload
  and an update cover it. Closing its tab stores the text first, as leaving the cell does, and then
  asks about it like any unsaved change (`requestCloseDatabase`).
- **A change on its way is unsaved work** too, from when it is asked for until it is answered, whatever
  the answer: the page's word (`changeComing`), a change's, undo's or redo's turn, and a console run's
  unless its text is one statement starting with SELECT, VALUES or EXPLAIN (`ONLY_READS`; anything else
  counts, a WITH included). A tab's close asks at once (`hasUnsavedWork`). The shell is told only of one
  that is out for 200 ms, and again when it ends, where that changes what the shell knows
  (`watchChangesOnTheirWay`), so a quick edit costs no message; a window closed within those 200 ms
  asks nothing. The title and the edited marks show answered changes only (`isDirty`).

## Commands

- `npm ci`, then `npm run build:viewer` — build `viewer/` into `viewer-dist/` with this
  machine's engine (`-- --target <t>` for another: `aarch64-macos`, `x86_64-macos`,
  `aarch64-linux-gnu`, `x86_64-linux-gnu`, `x86_64-windows`). All-or-nothing: it stages
  beside `viewer-dist/`, runs every check there (the `KNOWN_METHODS` and transfer pins
  against `native.rs` included), then swaps by rename, so a failed build leaves
  `viewer-dist/` byte-identical. It compiles the sidecar's bytecode image with this machine's
  pinned `tjs`, whatever the target, so it needs a machine one runs on. Run it after every
  natives re-pin too (`engines.md`).

- `npm run check:viewer` — fail unless `viewer/` builds the committed `viewer-dist/` byte for
  byte (CI runs it on every OS with `--target aarch64-macos`)

- `node scripts/build-viewer.mjs --verify` — check `viewer-dist/` against its manifest

- `node scripts/qa/native-image-host-check.mjs` — on this machine, that its pinned `tjs`
  compiles the committed bytecode image and that a sidecar started as the shell starts it runs
  from it, not from the bundle (CI on Linux and Windows, the release workflow on every platform
  it builds; no `npm ci` needed)

- `npm run tauri dev` — fast iteration, **but serves over localhost with NO CSP**

- `cargo run --features tauri/custom-protocol` (from `src-tauri/`) — the real `tauri://`
  asset protocol with CSP enforced. **Use this to verify any CSP / asset-protocol claim** —
  `tauri dev` cannot.

- `npm test` — script tests (`scripts/`, `scripts/release/`) and the viewer's unit tests
  (`viewer/tests/unit`), in a TMPDIR of their own (`scripts/test-tmpdir.mjs`), which fails
  the run when a test leaves anything there (tsx's and npm's caches aside) and is then
  removed; `npm run typecheck:viewer` — tsc over `viewer/`; `npm run
  native-lane` — the real tjs engine through the built sidecar, from its bytecode image; `cd src-tauri &&
  cargo test --lib` — shell unit tests.
  The live lock tests drive `sqlite3` and skip without it; `SQLX_REQUIRE_SQLITE3=1` (set by
  CI on every runner, macOS, Linux and Windows) turns that skip into a failure.
  `cargo test --lib -- --ignored` also runs eight live-sidecar tests (twelve on macOS: saves and
  exports onto FAT32 and exFAT images, database exports onto an APFS image mounted to
  ignore ownership, a database on such an image edited and exported beside itself, and the
  held-file audit on an exFAT image, through hdiutil), one runtime-pool measurement and the tests
  that add a copy's HTML on the system clipboard: two on Windows, one on Linux (in a desktop
  session, with xclip). On Windows, `cargo test --test windows_focus -- --ignored` opens two
  windows and clicks into each, to check the copy gate's focus reading; run it alone, in a desktop
  session no one is using.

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
  before a release. Step 81 is the Windows installer. Steps 21-22, 57-67, 69 and 80 need a **bundled app**
  (`npm run tauri build -- --debug`): LaunchServices only registers `.app` bundles, never the
  bare `cargo run` binary — and stale registrations from raw dev binaries can intercept
  Finder opens with a "(null)" permission error (`lsregister -f <the .app>` to clean).

## Repo model

The public repository starts from a single snapshot commit on `main`. The viewer
was imported into `viewer/` from the extension repository's desktop port of v1.9.0 and is
developed here since; the two codebases diverge from that point.
`docs/superpowers/`, `.superpowers/` and `.playwright-mcp/` are local working files, excluded
through `.git/info/exclude` rather than `.gitignore`; never commit them.
