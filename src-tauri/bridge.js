// Injected into the webview before any page script. Adapts the narrow
// __SQLITE_DESKTOP__ bridge contract onto Tauri's global API so the viewer
// bundle never touches Tauri directly.
(function () {
  const invoke = (...args) => window.__TAURI__.core.invoke(...args);
  let utf8 = null;
  const decodeUtf8 = (bytes) => (utf8 ??= new TextDecoder()).decode(bytes);
  // Native menu accelerators do not reliably reach a focused Windows WebView,
  // and GTK's Equal accelerator misses layout-resolved plus keys. Handle keys
  // delivered to this page; a native accelerator that consumes a key never
  // delivers this event. AltGr and composition must keep their text semantics.
  if (!/Mac|iPhone|iPad|iPod/.test(navigator.platform)) {
    window.addEventListener('keydown', (event) => {
      if (!event.ctrlKey || event.metaKey || event.altKey || event.isComposing || event.defaultPrevented) return;
      const direction = event.key === '+' || event.key === '=' ? 1
        : event.key === '-' ? -1 : event.key === '0' ? 0 : null;
      if (direction === null) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      invoke('adjust_zoom', { direction }).catch(error => console.error('Could not adjust zoom:', error));
    }, true);
  }
  const encodePathHeader = (value) => encodeURIComponent(value);
  // This window, for event delivery. Menu items and Finder opens are addressed to
  // ONE window by label (several windows share one menu bar), and the shell emits
  // them with `emit_to(<label>)`. A listener registered through the plain
  // `event.listen` is stored with target `Any`, which `emit_to`'s filter does NOT
  // match — only `Window`/`Webview`/`WebviewWindow`/`AnyLabel` with the same label
  // do. `getCurrentWebviewWindow().listen` registers `WebviewWindow { label }`,
  // which matches both a labelled `emit_to` AND a plain app-wide `emit` (the theme
  // broadcast). Keep these two in step with `deliver_open` / the menu passthrough
  // in lib.rs.
  // Acquired LAZILY, never at init-script time. This script is injected BEFORE any
  // page script, which is also before Tauri's own bootstrap has populated
  // `__TAURI_INTERNALS__.metadata` — and `getCurrentWebviewWindow()` reads
  // `metadata.currentWindow.label`. Calling it up here throws, the throw aborts this
  // whole IIFE, and `window.__SQLITE_DESKTOP__` is never assigned, so the viewer
  // renders "Desktop bridge missing" and the app is dead on arrival. (That shipped
  // once: the module and the function both exist by the time the page runs, which is
  // why nothing but a real launch catches it.) Every caller below is a listener
  // registration that runs after page load, by which time the metadata is there.
  let currentWebviewWindow = null;
  const currentWindow = () => {
    if (currentWebviewWindow === null) {
      currentWebviewWindow = window.__TAURI__.webviewWindow.getCurrentWebviewWindow();
    }
    return currentWebviewWindow;
  };
  const subscriptions = [];
  const listenBeforeReady = (name, handler) => {
    // The viewer registers listeners without awaiting them. Retain
    // their completion here so viewerReady cannot flush a startup path into a
    // listener that Tauri has not installed yet. Capture failures immediately;
    // viewerReady propagates them through the viewer's visible error path.
    subscriptions.push(currentWindow().listen(name, handler).then(
      () => ({ ok: true }), error => ({ ok: false, error })
    ));
  };

  window.__SQLITE_DESKTOP__ = {
    pickDatabase: () => invoke('pick_database'),
    // maxBytes is the page's configured maxFileSize in bytes (0 = unlimited). The
    // shell refuses a larger file on the open descriptor BEFORE allocating
    // (ERR_FILE_TOO_LARGE) and records the file's on-disk generation for this
    // window — the stale-image guard saveDatabase checks. A non-numeric bound is
    // not sent (the shell reads absent as unlimited), never coerced to 0.
    async readDatabaseBytes(path, maxBytes) {
      const data = await invoke('read_database_bytes', {
        path,
        ...(Number.isFinite(maxBytes) && maxBytes >= 0 ? { maxBytes: Math.floor(maxBytes) } : {})
      });
      return data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data);
    },
    // Whether the file is still exactly what this window's last read of `path`
    // (spelled so) took: true lets the page open the image it kept from that read
    // instead of reading it again. The read's own checks run first and refuse as the
    // read would; any other answer is false.
    async databaseUnchanged(path, maxBytes) {
      return (await invoke('database_unchanged', {
        path,
        ...(Number.isFinite(maxBytes) && maxBytes >= 0 ? { maxBytes: Math.floor(maxBytes) } : {})
      })) === true;
    },
    // Whether this process may write the file at `path`: the page opens one it may
    // not write read-only on the WebAssembly engine, as the native engine does. For
    // a link the answer is the file it leads to, which the page names to the user.
    async databaseWritable(path) {
      const answer = await invoke('database_writable', { path });
      return typeof answer === 'string' ? answer : answer !== false;
    },
    // In-place save of a WASM image. The shell REFUSES (ERR_FILE_CHANGED) when the
    // file's generation is not the one this window last read or wrote there —
    // writing the image back would discard another writer's changes — and the
    // host surfaces the sentence (Export a copy, or Reload) with the edits kept.
    async saveDatabase(path, bytes) {
      await invoke('save_database', bytes, {
        headers: { 'x-target-path': encodePathHeader(path) }
      });
    },
    saveFileAs(defaultName, bytes) {
      return invoke('save_file_as', bytes, {
        headers: { 'x-default-name': encodePathHeader(defaultName) }
      });
    },
    // Save As, as opposed to the export above: same dialog and same atomic write,
    // plus `x-adopt`, which tells the shell to add the picked path to the session
    // allowlist. That grant is what lets a database with no file yet (the boot
    // `untitled.db`, a dropped file) adopt the chosen path and save in place from
    // then on. Exports deliberately do NOT set it — see save_file_as in lib.rs.
    saveDatabaseAs(defaultName, bytes) {
      return invoke('save_file_as', bytes, {
        headers: { 'x-default-name': encodePathHeader(defaultName), 'x-adopt': '1' }
      });
    },
    // CSV/JSON import (viewer/core/ui/modules/import-data.js). Two calls, both dialog-mediated
    // and both READ-ONLY on the shell side: the pick shows the native open dialog
    // filtered to .csv/.json and puts the chosen path on the shell's IMPORT
    // allowlist — a separate list from the database session allowlist, so an
    // import source never becomes a file this page can save over or reopen as a
    // database — and the read returns that file's UTF-8 text, refusing any other
    // path, non-regular files, non-UTF-8 content and anything over 64 MiB before
    // reading it. The page hands back exactly the path the pick returned.
    pickImportSource: () => invoke('pick_import_source'),
    async readImportText(path) {
      const data = await invoke('read_import_text', { path });
      // The shell already validated the bytes; decoding fatally here means a
      // shell regression surfaces as an error, never as mojibake in the grid.
      return new TextDecoder('utf-8', { fatal: true }).decode(
        data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data)
      );
    },
    loadSettings: () => invoke('load_settings'),
    // Only what the page changed: a value, or null for one back at its default.
    // The shell puts it into the file and tells the other windows
    // (onSettingsChanged), so no window writes back what another one changed.
    saveSettings: (changes) => invoke('save_settings', { changes }),
    onSettingsChanged(handler) {
      listenBeforeReady('desktop-settings', () => handler());
    },
    onMenu(handler) {
      listenBeforeReady('desktop-menu', (event) => handler(event.payload));
    },
    onOpenFile(handler) {
      listenBeforeReady('desktop-open-file', (event) => handler(event.payload.path));
    },
    // The subscription half of drag-and-drop open. Tauri suppresses HTML5 file
    // drops in the webview, so the shell's window-level DragDrop handler is the
    // only place drop paths exist; it filters them (database extensions, regular
    // files) and emits `desktop-drag-drop` to THIS window's label. Without this
    // member the shell emitted to nobody and the feature stayed dead — the two
    // halves shipped in different repos and neither one alone is observable.
    onDragDropPaths(handler) {
      listenBeforeReady('desktop-drag-drop', (event) => handler(event.payload.paths));
    },
    setTitle: (title) => invoke('set_title', { title }),
    // Whether the shell holds a file for this window that viewerReady will
    // release, asked as the page starts: its open then brings the window's first
    // database. A yes stays true until viewerReady.
    opensWaiting: () => invoke('opens_waiting'),
    async viewerReady() {
      for (const result of await Promise.all(subscriptions)) {
        if (!result.ok) throw result.error;
      }
      return invoke('viewer_ready');
    },
    // Pushed on every registry change (open/close/switch) and on every
    // dirty-state change, so the shell can answer the OS synchronously when
    // this window is asked to close — it cannot await the page from inside
    // that handler. Reports THIS window only; the shell keys it by the
    // webview's own label, so it can neither read nor set another window's
    // state.
    //
    // openPaths is the same push's second job: the set of files this window
    // has open, whichever engine serves them. The shell replaces this
    // window's set wholesale with it and refuses a SECOND window opening any
    // of them — two editable copies of one database silently overwrite each
    // other. Omitted entirely (not sent as []) when the host does not supply
    // it: the shell reads absent as "no report", and an empty array would
    // tell it to release holds it may still need.
    setUnsavedState: (hasUnsaved, count, openPaths) =>
      invoke('set_unsaved_state', {
        hasUnsaved: !!hasUnsaved,
        count: count >>> 0,
        openPaths: Array.isArray(openPaths) ? openPaths.map(String) : null
      }),
    // Native engine (tjs sidecar). N databases may be open at once, each with
    // its own sidecar process; nativeOpen ADDS one and resolves to
    // {dbId, boundPath}:
    //   dbId      — opaque shell-issued routing token. EVERY later native
    //               call must carry the id of the database it means. It is
    //               the shell's only routing input: an unknown, closed, or
    //               malformed id is refused (ERR_NATIVE_UNKNOWN_DB), never
    //               retargeted onto some other open database.
    //   boundPath — the canonical path that sidecar is bound to. The host
    //               MUST carry this exact string in its initializeDatabase
    //               config.path, or the shell's layer-3 gate (and the
    //               sidecar's own argv check) will refuse the envelope. The
    //               gate compares against the bound path of the sidecar the
    //               dbId resolved to, so naming another database's path is a
    //               refusal, not a redirect.
    // nativeRpc takes and returns envelope JSON strings verbatim. nativeClose
    // closes exactly one database and REJECTS an id that is not open (a
    // double close is an error, not a no-op); app exit closes whatever is
    // still open.
    nativeAvailable: () => invoke('native_available'),
    // maxBytes: the same maxFileSize bound as readDatabaseBytes, refused before any
    // sidecar is spawned — so no engine admits a file the other refused. The shell
    // also pins the file's identity (device + inode) at open and refuses every later
    // nativeRpc for this dbId with ERR_NATIVE_FILE_CHANGED once the file at the
    // bound path is a different file (replaced by an atomic rename, moved, deleted);
    // ordinary writes by another process keep the inode and never trigger it.
    nativeOpen: (path, readOnly, maxBytes) => invoke('native_open', {
      path,
      readOnly: !!readOnly,
      ...(Number.isFinite(maxBytes) && maxBytes >= 0 ? { maxBytes: Math.floor(maxBytes) } : {})
    }),
    // The answer arrives as its UTF-8 bytes (native_rpc's tauri::ipc::Response),
    // not as a JSON string literal of it; the text is the same.
    async nativeRpc(dbId, envelopeJson) {
      const data = await invoke('native_rpc', { dbId, envelope: envelopeJson });
      return decodeUtf8(data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data));
    },
    // The grid's page read (fetchTableData only), answered as bytes: the
    // native engine's packed page (viewer/core/native/packed-page-frame.js),
    // which the shell has checked frame by frame and never parses, or the
    // sidecar's JSON answer as its UTF-8 bytes. The same DbId routing, gate
    // and file-identity checks as nativeRpc; the page reads and checks every
    // byte itself (viewer/core/native/native-page.js).
    async nativeReadPage(dbId, envelopeJson) {
      const data = await invoke('native_read_page', { dbId, envelope: envelopeJson });
      return data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data);
    },
    nativeClose: (dbId) => invoke('native_close', { dbId }),
    // Stops the SQL console's statement running on dbId, out of band (a
    // nativeRpc would wait behind it). `run` is the messageId of that run's
    // runConsole envelope; the shell routes by dbId within this window only and
    // sends the sidecar nothing else. force false stops a read, or a write with
    // nothing unsaved to lose, and answers 'confirm' for a write that would
    // discard unsaved edits; force true is the user's confirmation. Resolves
    // 'stopped', 'confirm' or 'idle' (no such run in flight: it ended).
    nativeStopConsole: (dbId, run, force) => invoke('native_stop_console', { dbId, run, force: force === true }),
    // Out-of-band exports: the shell owns the save dialog, the temp path, and
    // the atomic move — no path arguments exist on this surface. Resolves to
    // {success:false} on dialog cancel or {success:true, savedAs}. argsJson is
    // the worker's positional exportTable argument array as a JSON string.
    nativeExportDatabase: (dbId) => invoke('native_export_database', { dbId }),
    nativeExportTable: (dbId, argsJson) => invoke('native_export_table', { dbId, argsJson }),
    // At a grid copy's key press, before any of the copy's work: the shell
    // checks that this window has focus and that a key or a mouse button was
    // pressed or released within the last second, and issues the window a
    // ticket, which the copy's writeCopy redeems (once, within 30 s), so the
    // copy's own work does not count against the input. Resolves the ticket's
    // number, or null where the shell has no clipboard route; rejects when the
    // shell refuses (no focus, no recent input, or the input already had one).
    async copyTicket() {
      const number = await invoke('copy_ticket');
      return Number.isSafeInteger(number) && number > 0 ? number : null;
    },
    // A grid copy that needs a spreadsheet's text mark, whose text the page has
    // written: the shell adds an HTML table to what that write put on the
    // clipboard, so WebKit's markup sanitizer never runs over the page's
    // own HTML. `bytes` is the copy body (src-tauri/src/clipboard.rs: the cells'
    // lengths, their marks and the text); the shell builds the HTML from it.
    // `ticket` is the number copyTicket resolved for this copy.
    // Resolves true once the shell has taken the copy (it adds the HTML while the
    // clipboard still holds the page's write, which the answer does not wait
    // for) and false when it has not (the page then writes the copy itself);
    // rejects when the shell refuses the copy (not the window's ticket, or one
    // used or expired; the window has no focus; or a malformed body).
    async writeCopy(bytes, ticket) {
      return (await invoke('write_copy', bytes, { headers: { 'x-copy-ticket': String(ticket) } })) === true;
    }
  };
})();
