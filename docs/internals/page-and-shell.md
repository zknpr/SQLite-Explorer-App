# The page, the shell and what passes between them

CSP, isolation, navigation, capabilities, commands, the clipboard and the payloads the shell admits. Every rule here is a security invariant.

## Security invariants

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
  exec), and only the web process runs page script. WebKitGTK gives each window its own
  (measured: one WebKitWebProcess per window, a second window a second process, one network
  process for all; under WebDriver and from the desktop session alike), so a web process holds
  that window's page and WebAssembly engines, and nothing of another window's databases, the
  shell, the network process or a sidecar, which are other processes; and the CSP admits no
  cross-origin load, so no other origin's data enters it. Page script is the app's own: the CSP
  (`script-src 'self'`, no `unsafe-eval`) and the viewer's rendering of database content as text
  exist to keep any other out. No other program gets the variable from the shell: a sidecar's
  environment is `SPAWN_ENV_ALLOWLIST`, `install_with_dpkg` removes it before pkexec (which
  hands the update helper a minimal environment), a Tauri restart relaunches the app itself, and the
  shell starts no other program (no xdg-open; muda's About gets no metadata, so no website
  link). Nor do its crates on Linux: `install_route` never picks the updater plugin's own
  installer there, and rfd shows its dialogs through GTK in-process. A GIO launch added later
  (a website link, "open in browser") would hand the variable to that program, and a WebKitGTK
  browser would then give every site SharedArrayBuffer: strip it there. `linux_shares_memory_with_web_workers_first_and_keeps_it_from_the_shells_children`
  holds the order, the scope, the unset-only rule and that list of children.

- **The console's stop** (`native_stop_console`, bridge `nativeStopConsole`), which also ends a row
  count that gives way to the next request (`engines.md`, "A count gives way"). Out of band on
  purpose: a `native_rpc` waits behind the statement it would stop, at the page (one call per
  database in flight), the shell and the sidecar (`frameChain`). The page sends the DbId, the
  messageId of the run's `runConsole` (or the count's `fetchTableCount`) envelope and `force`; the shell resolves the DbId in the
  calling window's own registry (`core_for`, as `native_rpc`), holds the run to a page messageId
  (1-256 UTF-16 units, never `__shell`: `check_stop_run`), sends nothing when that request is
  not pending (a stop after its run ended is `idle`), and builds the `{channel:"shell",
  kind:"stop-console"}` frame itself under its own `__shell_stop_<n>` id. The sidecar acts on it
  only for a console run, or a count asked with `yields`, it holds under that id, so a late stop
  cannot reach the next run. No path, no SQL, no method: a page can only interrupt a console
  statement or a count it started, which it could equally end by closing the database. Bounded (`STOP_TIMEOUT`, 5 s, awaited on a oneshot;
  a full write queue is refused at once) and parks no thread. Cargo tests cover each refusal and
  the late stop.

- **A started sidecar is bound by the shell alone** (`bind_frame`, native-host.js
  `bindFromShell`). The unbound sidecar has no DbId and is in no registry until its bind and
  handshake pass, so no page envelope can reach it; `gate_envelope` forwards channel `rpc`
  only, so a page cannot send a bind to any sidecar. The bind carries exactly what the argv
  did (the canonical path `open_inner` checked and pinned, `ro`/`rw`, the pin as
  `<dev>:<ino>`, and the folder's pin or null); layer 2 compares the path by exact string as it compared the argv. The sidecar takes it as its first frame and
  once: any other first frame, a second bind, a malformed one, or a bind to a sidecar its
  argv bound ends it with the usage code before it opens anything (native lane
  `sidecar/unbound/*`, `live_started_sidecar_is_bound_by_the_shell_once`). It gets the
  same environment allowlist, cwd and (Windows) job as any sidecar (`spawn_with`). A page
  can have one started (`pick_database` shows the user the Open dialog and starts the
  window's spare), never a second, and gains no path, DbId or route to it.

- **Navigation pin:** the `navigation_pin` plugin refuses any top-level navigation off the
  served origin (`tauri://localhost`, `http://tauri.localhost` on Windows, plus `devUrl`
  in `tauri dev` only); `blob:` is judged by its embedded origin. CSP `connect-src` does
  not cover navigation, so without it a compromised page exfiltrates through `location`.
  A plugin hook runs for every webview, so `db-<n>` windows cannot be built without it.
  `window.open` is already refused: no new-window handler is installed. The same hook
  refuses a document load on the app's own origin (a reload: WebView2's F5 and Ctrl+R, a
  context menu's Reload, `location.reload()`) while the window's page reports unsaved
  work (`navigation_refusal`): the document's heap is where every pending edit lives,
  and the shell reaps the window's sidecars on the next page load. On macOS, when the
  system ends the page's own process, that report is dropped before the page is loaded
  again, and the user is told what was lost (`page_process_ended`).

- **Windows menu shortcuts** (`shell_keys.rs`): a focused WebView2 sends its keys to
  the browser process, so no menu accelerator fires. WebView2's `AcceleratorKeyPressed`
  takes the ones the viewer's own keydown handler does not (Quit, New Window, Refresh,
  SQL Console, Minimize) and swallows the browser's reload keys. It sees real key
  presses only, so the page gains nothing it can call. The viewer's handler takes Save and
  Open while the user types too (`desktop-viewer.js`, `isMenuKey`): there no menu would.
  Undo and redo stay the text field's own. Save, by key or menu, first writes what is typed
  in an open cell editor, inline or large (`finishCellEdit`, `edit.js`), and waits for a cell
  edit already on its way. A refused value stops it: the editor stays open with its reason and
  the file is not written. It saves the database that was active at the key press
  (`host.saveToDisk(dbId)`), also when another one is active by the time the value is stored.
  For the same reason a page call that takes several requests sends them all to the database
  it started in (`requestsForThisDatabase`, `desktop-api.js`): the host runs a request that
  names none on the one active when it arrives.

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
  `core:image:deny-from-*` tripwires. `core:default` and `dialog:default` are not granted: menu
  items and events are the shell's alone, so a page may neither make a menu item (muda's dispatch
  is process-wide, and the shell's handler acts on an item's id) nor emit an event (the shell
  routes each to one window with `emit_to`). Add nothing back
  without deriving it from a real `bridge.js` call;
  `the_capability_grants_only_what_the_bridge_calls` is the lockstep.

- **Where command bodies run** (`crate::blocking`). A sync `#[tauri::command]` runs on the
  MAIN thread; `#[tauri::command(async)]` on a sync body runs on a WORKER of tauri's shared
  tokio runtime, which is only `available_parallelism()` deep — fewer than the 16 sidecars
  one window may open, so blocking bodies there froze every command in every window. Every
  blocking body but `save_settings` is now an `async fn` that hands its body to
  `crate::blocking` (tokio's blocking pool); `save_settings` reads, changes and
  flushes its small file on the main thread, where the saves of all windows are made one after
  the other, a page's own in the order it sent them, and are answered after the write (a page
  takes a refused setting back). A save that changed the file tells each other window
  (`desktop-settings`, which carries nothing); its page reads the settings again
  (`desktop-host.js` `readSettingsAgain`), so auto-commit turned off in one window stops in all; `native_rpc` and
  `native_read_page` await, because their wait is the unbounded one (`RPC_TIMEOUT` ends it after
  10 minutes, a console run's never while its sidecar lives; `native_read_page` runs its gate and both identity `stat`s on the blocking pool first);
  `native_stop_console` awaits its answer too, bounded by `STOP_TIMEOUT`, and blocks on nothing.
  `no_command_body_blocks_the_main_thread_or_a_shared_runtime_worker` holds this.

- **A grid copy's HTML is added by the shell** (`clipboard.rs` `write_copy`, bridge `writeCopy`). A
  copy with a cell a spreadsheet could read a formula from goes on the clipboard as its text and as an
  HTML table whose risky cells carry the text mark Excel and LibreOffice read. A cell is risky when a piece of it, cut at each tab,
  line feed and carriage return as a spreadsheet cuts pasted text, starts with what the CSV export treats
  as a formula and is no plain number, also behind quotes when a quote is the piece's first character,
  since a spreadsheet may unquote a pasted field (`clipboard.js` `needsTextMark`). Tabs and line breaks
  alone add no HTML: Notes, Mail and Word would paste a note of several lines as a one-cell table, where
  0.4.1's copy, the text alone, pastes as text. WKWebView runs WebKit's markup sanitizer over HTML a
  page writes itself (`DataTransfer.setData('text/html')`, `ClipboardItem`), at a cost that grows
  with the HTML, so where the bridge offers `writeCopy` the page writes the text alone
  (`navigator.clipboard.writeText`, as 0.4.1 wrote every copy) and then, in a task of its own after
  that write returns (`clipboard.js` `writeCopy`, `addCopyHtml`), sends the shell the copy as one
  raw body: `SXCP`, version 1, rows and columns (each at least 1, at most 16,777,216 cells), each
  cell's length in UTF-16 code units, a bitset of the cells that need the mark (bit `i & 7` of byte
  `i >> 3`; the bits past the last cell 0), then the text as UTF-8, exactly as the page wrote it:
  the cells row-major, tabs between cells, line breaks between rows. At most 256 MiB. The shell
  refuses anything else (`ERR_COPY_BODY`): a length that ends inside a character or past the text,
  a separator that is not the tab or line break its place needs, text left over, and a copy whose
  HTML would pass 1 GiB (the size is counted before the one allocation). It builds the HTML from
  the cells and marks, byte for byte the page's `cellsHtml` (`src-tauri/tests/fixtures/copy-html.json`:
  450 row, cell and one-cell copies with the HTML the page writes for them and the body it sends),
  so a page puts no markup of its own on the clipboard: no image, link or script. White space that HTML
  collapses or trims is in a span that says what it is: two or more spaces, or spaces at the start or end
  of a cell's line, as `&nbsp;` under `mso-spacerun:yes`, the form in which Office writes its own runs of
  ordinary spaces, and tabs under `white-space:pre`. LibreOffice 26.8 reads both back as the characters of
  the text, and a marked `=1+1` as text (measured on HTML files opened in Calc; Excel was not measured). A
  program that does not know Office's mark takes those spaces as U+00A0: written as ordinary spaces,
  LibreOffice drops the first of the leading ones. A page can write
  any text to the clipboard within a user gesture without this command
  (`navigator.clipboard.writeText`; wry does not set `javaScriptCanAccessClipboard`).
  The gate (`copy_gate`, `take_input`, `ERR_COPY_REFUSED`) runs as the copy starts: at the
  Cmd/Ctrl+C keydown, before any of the copy's work, the page asks for a ticket (`copy_ticket`,
  bridge `copyTicket`, clipboard.js `requestCopyTicket`, sent before the page awaits anything),
  and the shell issues the window one on the main thread when the calling window has focus (macOS and Linux tao's `is_focused`; Windows the window is
  the foreground window, `GetForegroundWindow`, because tao reports a window unfocused while its
  WebView2 holds the keyboard focus: measured on WebView2 158); a key or a mouse button was pressed
  or released at most a second ago (macOS the key and mouse-button presses and
  releases AppKit delivers to the window, which an `NSEvent` local monitor notes as they arrive,
  before the window or the page sees them (not a key released with Command held, which tao's
  `sendEvent:` hands the key window itself; its press is seen): `install_input_monitor`, installed in `setup`, removed
  at exit; it keeps only the time and the window's number, never the key, characters or modifiers,
  and returns every event as it came; a pointer moved, a wheel turned or a modifier alone does not
  count, nor input to another app. It replaced `CGEventSourceSecondsSinceLastEventType` under the
  HID system state, which counted every app's input and, on macOS 27.2, reported posted presses
  late and on a half-second grid: 40 readings, every one on the grid; hardware input not measured.
  Linux the key and button presses
  and releases GTK delivers, in this process, to the window's WebKitWebView, `gtk_clipboard.rs`
  `track_input`, connected as each webview is ready, where a pointer moved does not count; Windows
  `GetLastInputInfo`, any input in the session, a pointer move included, since WebView2 takes its
  input in its browser process); and no earlier ticket was issued on that same input. On macOS and Linux
  a window's presses of the last second are kept, at most 32, and a ticket uses up the oldest no other
  ticket took (`Presses`), so copies queued behind a busy page each get one and no press gives two;
  Windows tells only of the last input, which gives one ticket. A window without focus uses up none. A window holds
  one ticket, the last issued, under a number never reused; `write_copy` redeems it before the body is
  read (`redeem_ticket`, the number in the `x-copy-ticket` header): the window's current ticket, once,
  within 30 s of its issue (`TICKET_LIFETIME`), while the window still has focus. An earlier copy's
  number, another window's, a used or an expired ticket, or none is refused. So the copy's own work,
  however long, does not count against the input, and the shell compares the clipboard's text with
  a copy's at most once an input. With the redeem it reads the
  clipboard's change mark. The parse and the HTML run on the blocking pool; the command then answers true, before it looks at the clipboard, and a task of its
  own adds the HTML on the main thread (`run_on_main_thread`, awaited on a oneshot, as the gate is,
  so no thread waits) while the clipboard still holds the page's write. It does not ask for focus
  again: the user may be in the spreadsheet by then, and the mark, read under focus at the redeem, and
  the text tie the add to this copy. macOS: the `changeCount` is the mark and the `public.utf8-plain-text` data is the copy's
  text byte for byte; `addTypes:owner:` and `setString:forType:` then add `public.html` without
  clearing what is there, and the count stays the one the page's write produced. The strings are made
  first, and the count is read again right before the add. Windows
  (`win_clipboard.rs`): the mark is the `GetClipboardSequenceNumber` and the `GetClipboardOwner`
  window; under one `OpenClipboard`, so no other program writes between the checks and the add, both
  are still the mark's, the owner window belongs to one of this app's WebView2 browser processes
  (`ICoreWebView2::BrowserProcessId`, recorded as each webview is ready, `track_browser`; another
  program's write makes its own window, or none, the owner) and `CF_UNICODETEXT` is the copy's text
  (as written, or with each line ending CR LF, as Blink writes it), then `SetClipboardData` adds
  "HTML Format" (CF_HTML) with no `EmptyClipboard`. An owner that cannot be tied to this app's
  WebView2 gets nothing added, and the copy is the text alone, as in 0.4.1. Linux
  (`gtk_clipboard.rs`): GTK 3 cannot add a target to another owner's data, so, while
  a window of this process still owns the clipboard (`gdk_selection_owner_get`, which answers another
  client's window as a foreign one), no later copy has come and its `UTF8_STRING` is the copy's text
  to its first NUL (WebKitGTK serves its text to there), the shell serves every target the clipboard
  offers again, in the owner's order, with `text/html` beside them. It holds the text once: the text
  targets (`gtk_targets_include_text`) are answered from it by `gtk_selection_data_set_text`, which
  WebKitGTK answers them with, and of them only `UTF8_STRING` is read, to compare it. Any other target
  is served as the bytes read from it. (Measured on WebKitGTK 2.52.6 under Xfce while the text targets
  too were served as the bytes read: every target WebKitGTK offered, its own custom-data target included,
  came back unchanged. The text targets served from the one text were not measured there;
  `live_the_html_is_served_only_while_this_process_still_holds_the_copy` compares them.) Otherwise it adds
  nothing. Each add puts one line on stderr saying what it did, never the content. A copy of text selected with the mouse (grid cells, console results, any text of the page),
  which the browser makes itself with HTML of its own, goes the same way when a piece of it needs the mark
  (`guardSelectedTextCopy`, on the document's `copy` event, from the keyboard or a menu): its cells are the
  selected cells of the table it lies in (`selectedTableRows`, read from the table: the selection's own text has a line
  break, not a tab, between two grid cells; row numbers and grid headers are left out, also where the browser has
  them in the selection's text, as WebKitGTK 2.52 does and Chromium, WebView2 and macOS 27's WebKit do not), with the selected text outside the
  table in rows of its own, or, when the selected text does not hold a table's cells in one piece, the text cut at its
  tabs and line breaks; short rows are filled with empty cells. A selection that spans rows a large console result
  leaves out of its table (`architecture.md`, "A large console result") is always written by the page, whether or not a
  cell needs the mark, for the browser has only the rows in the table: the rows between its ends come from the result
  (`unmountedRows`), the mark is decided over all of them, and where none needs it the event gets the text as the
  browser joins it, tabs and line breaks in cells kept, and an HTML table. A drag of such a selection gets the same
  (`completeSelectedTextDrag`). The cell inspector's
  copy is the selected text exactly, as one cell. For both, the event writes the two flavors itself
  (`writeSelectedTextCopy`), and the shell's route is taken only once the shell has issued the ticket, while the page has
  focus and no other copy or cut was made in it; otherwise the event's flavors stay. Any other such copy is the
  browser's own, and so is one from a text field or an editor. The page writes the copy itself, both flavors
  as before, when the bridge has no `writeCopy`, when the shell refuses or answers false, or when it
  cannot take the copy (a lone surrogate, which UTF-8 cannot carry, or past the bounds above), or
  when the shell gives the copy no ticket, and then only while the page has focus
  (`document.hasFocus()`) and no copy or cut was made in it since (`copySequence`: the grid's copies and
  the document's own `copy` and `cut` events, from the console or an input; the page cannot see another
  program's). The bridge offers
  `copyTicket` and `writeCopy` on every platform (measured in the real app with a real paste: WebKitGTK 2.52.6 under
  Xfce while the app runs, WebView2 158 on Windows 11 while it runs and after it quits; after a quit
  the Xfce clipboard is empty, as it is for WebKitGTK's own text-only write).
  `the_shell_builds_the_html_the_page_builds`, `the_shell_reads_the_body_the_page_sends` (the
  fixture's bodies come from the page's own code), `the_wire_format_byte_by_byte`,
  `every_strict_prefix_of_a_body_is_refused`, `a_malformed_body_is_refused_with_a_sentence`,
  `the_gate_wants_focus_and_input_within_a_second`, `a_copy_is_taken_once_an_input`,
  `the_gate_counts_presses_and_releases_not_pointer_moves`,
  `a_windows_input_is_its_own_press_not_another_windows`, `a_press_past_the_second_does_not_open_the_gate`,
  `each_queued_copy_takes_a_press_of_its_own_and_none_twice`,
  `the_copy_gates_input_monitor_is_installed_in_setup_and_removed_at_exit`,
  `a_copy_whose_own_work_passes_a_second_still_redeems_its_ticket`,
  `a_ticket_is_refused_when_missing_expired_reused_stale_or_another_windows`,
  `issuing_a_ticket_drops_those_past_their_lifetime`,
  `the_html_goes_beside_the_text_while_the_pasteboard_holds_the_copy` (on a pasteboard of its own,
  never the user's), `windows_text_is_the_copy_as_written_or_with_its_line_endings_cr_lf`,
  `the_cf_html_offsets_point_at_the_page_and_the_fragment`,
  `live_the_html_goes_beside_the_text_while_the_clipboard_still_holds_the_copy` and
  `live_no_write_lands_between_the_check_and_the_add` (Windows, with `--ignored`: they write the
  system clipboard, the second against another process writing it as fast as it can),
  `live_the_html_is_served_only_while_this_process_still_holds_the_copy` (Linux, with `--ignored`,
  in a desktop session with xclip), `a_window_whose_webview_has_the_keyboard_focus_is_focused`
  (Windows, `tests/windows_focus.rs`, with `--ignored`: it clicks into two windows of its own and
  reads the gate's answer for each; tao's `is_focused` fails it), `the_bridge_calls_copy_ticket_and_write_copy_by_name`
  and `no_command_body_blocks_the_main_thread_or_a_shared_runtime_worker` hold this.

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
  field and reads it with the WebAssembly engine's plain-page reader, which bounds every read:
  NULL, INTEGERs (one outside Number's safe range as its Number with its text in
  `exactIntegerTexts`; the table's own rowid, which the head's `rowId` says the first column is, as
  its text), REALs, plain UTF-8 TEXT and BLOBs, TEXT and BLOBs also clipped, each BLOB copied into
  bytes of its own. Any page it would not read (TEXT that is not plain, a big INTEGER in a first
  column only named `rowid`) is declined and asked for again over `native_rpc`. No
  path, SQL or authority travels in either direction that `native_rpc` did not already carry.

- **Undo and redo carry ids, not values** (`check_history_payload`). The four engine-history
  methods (`undoHistoryEntry`, `redoHistoryEntry`, `dropHistoryEntries`,
  `historyEntriesHeld`; `KNOWN_METHODS` is 44) take one integer from 1 to 2^53−1, or one
  array of at most 4,096 of them; the worker checks
  the same (`assertHistoryId`). `restoreUnsavedChanges`, which replays the engine's own list of them (`engines.md`,
  Kept changes), takes nothing: the gate admits an empty payload and no `inSession` (`check_restore_payload`). Where it opens the
  database's file again, that is the path, with the pins, that the shell bound the sidecar to; the shell's own word to do so
  (`content.openAgain`, `files.md`, `PinHold`) is refused in any envelope of a page. Beside its id an undo or a redo may carry what the page showed of a cell edit's
  rows (the next entry), which is compared and never written; the gate admits nothing else on them. TEMP table names are built only from those minted integers,
  identifiers are quoted, and a page value reaches SQL only as a bound parameter or inside
  the one bound JSON edit list. `undoModification`/`redoModification` replay only a view's
  history (`view_create`, `view_edit`, `view_drop`: `check_view_history_payload`); a cell
  or row entry carrying states the page sent is refused by the gate and again by the worker
  (`LegacyCellHistoryError`, `LegacyRowHistoryError`), so what a replay writes comes from
  the engine's own history. `REQUEST_TRANSFER_METHODS` is exactly `updateCellBatch`,
  `deleteRows`, `insertRowWithHistory` and `importRows`, in `native.rs` and
  `native-transfer.js` alike (build-viewer pins them); undo and redo no longer cross in
  pieces. `replaceOversizedCell` takes one frame: the page refuses a larger one before it is sent
  (`exchangeNativeCall`) and names the way through, a small value first and then an ordinary edit. History memory sits in the worker or the sidecar, bounded by `admitEntry` and
  `maxUndoMemory`, not in the page.

- **What a page showed goes along with a change of rows, and only to be compared**
  (`check_shown_rows_payload`; the rule is in `engines.md`). `page` of `updateCellBatch`, `deleteRows` and
  `replaceOversizedCell` is `{readAt, columns?, rows?, anyway?}` and nothing else: a version of at most 64
  units or null, at most 2,000 column names, the shown rows as one JSON text, and the number of a question
  the engine asked. `undoHistoryEntry` and `redoHistoryEntry` take the same as a second argument, there always with the
  rows, never with `anyway`, and at most 64 Ki UTF-16 units of names and rows together (`kept_rows_ok`,
  `MAX_KEPT_ROWS_UNITS`). The gate checks the shape and the worker checks it again (`assertShownRowsRequest`,
  `differencesFromShown`), since a request in pieces is assembled only in the sidecar. The size of `rows` and of
  a name is bounded by the frame (`MAX_FRAME_BYTES`) or, in pieces, by `MAX_TRANSFER_UNITS`, like any other
  argument's; the page sends at most `MAX_SHOWN_ROWS_UNITS` of values, and the rows past it as rows without any. Column names are quoted
  identifiers of columns the table has, any other name is a difference; row identities are the one bound JSON
  text; the values are compared in JavaScript and never reach SQL, only the lengths the worker measured of them do
  (how much of a large value to read). The answer quotes one stored value, at
  most 80 units, of a table the page can read whole. `anyway` gives a page nothing it cannot do today: a
  change or an undo without `page` is made without the comparison. The comparison protects the user from another
  program's commit, not from the page.
- **The page's word that a table is about to be edited carries one name** (`startKeyOrderRead`,
  `check_key_order_intent_payload`). The gate admits exactly one string of 1 to 1,024 UTF-16
  units (`MAX_KEY_ORDER_TABLE_UNITS`), never `inSession` (the sidecar would open the session
  transaction for it, and `dispatchFrame` refuses it too) and never in pieces; the worker checks
  the same (`KEY_ORDER_INTENT_MAX_UNITS`). The name reaches no SQL: the worker reads only a table a
  page of the connection showed as a WITHOUT ROWID grid, whose key-order statement it builds from
  `pragma_index_xinfo` with quoted identifiers, as for an edit. No path, no SQL, no value; a page
  can only start a read an edit of that table would run anyway.
  `the_gate_admits_one_bounded_table_name_for_a_key_order_read_and_nothing_else` holds this.
