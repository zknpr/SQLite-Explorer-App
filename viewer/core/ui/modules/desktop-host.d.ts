/**
 * Types for desktop-host.js — the Tauri desktop host that owns the sql.js
 * worker, undo/redo history, settings, and bridge-backed file I/O.
 */

/**
 * How many databases may be open at once, across both engines. Each one costs
 * a whole engine instance (a Worker with its own copy of the file, or a
 * sidecar process); the number matches the shell's own native-sidecar cap.
 * Every lane that creates an entry refuses past it, AFTER de-duplicating, so
 * re-opening an already-open file still switches to it at the cap.
 */
export const MAX_OPEN_DATABASES: number;

/** Result of a successful native "Open Database" file-picker round trip. */
export interface PickedDatabase {
    path: string;
    name: string;
    size: number;
}

/**
 * Native shell services desktop-host.js depends on. Implemented by
 * `bridge.js` and mocked directly in tests.
 */
export interface DesktopHostBridge {
    pickDatabase(): Promise<PickedDatabase | null>;
    /**
     * `path` must be session-allowlisted (previously picked/opened).
     * `maxBytes` is the configured maxFileSize in bytes (0 = unlimited): the
     * shell refuses a larger file BEFORE reading it (`ERR_FILE_TOO_LARGE`),
     * so the cap never means "read it all, then refuse". The shell also
     * records the file's on-disk generation (device, inode, size, mtime,
     * ctime) for this window, with a digest of the bytes it returns;
     * `saveDatabase` compares against it (a change to ctime alone passes
     * when the file still holds those bytes).
     */
    readDatabaseBytes(path: string, maxBytes?: number): Promise<Uint8Array>;
    /**
     * Writes `bytes` to `path` atomically — REFUSING (`ERR_FILE_CHANGED`) when
     * the file's on-disk generation is not the one this window last read or
     * wrote: the in-memory image predates another writer's changes, and
     * writing it back would silently discard them. The image stays intact;
     * the page reports the sentence, whose remedies are Export (a copy) or
     * Reload. A successful write re-records the new generation.
     */
    saveDatabase(path: string, bytes: Uint8Array): Promise<void>;
    /**
     * EXPORT route: save dialog → atomic write → the chosen path (null when the
     * user cancelled). The destination is deliberately NOT added to the session
     * allowlist — an exported CSV must not become silently overwritable for the
     * rest of the session.
     */
    saveFileAs(defaultName: string, bytes: Uint8Array): Promise<string | null>;
    /**
     * SAVE AS route: the same dialog and atomic write, plus the session-allowlist
     * grant that makes the chosen file writable in place afterwards — so the
     * database can adopt it and every later save is an ordinary `saveDatabase`.
     * Resolves to the chosen path, or null if the user cancelled.
     *
     * Optional like {@link onOpenFile}: shells older than this viewer have no
     * such command, and the host refuses Save As loudly rather than writing
     * bytes it then could not save over.
     */
    saveDatabaseAs?(defaultName: string, bytes: Uint8Array): Promise<string | null>;
    loadSettings(): Promise<Record<string, unknown>>;
    /** Only what changed: a value, or null for a setting back at its default. */
    saveSettings(changes: Record<string, unknown>): Promise<void>;
    /** Another window saved a setting. Optional like {@link onOpenFile}. */
    onSettingsChanged?(handler: () => void): void;
    /**
     * CSV/JSON import source: a native open dialog filtered to `.csv`/`.json`.
     * The picked path joins the shell's IMPORT allowlist only — a read-only
     * grant, distinct from the database session allowlist, so an import source
     * never becomes a file the page can write in place or reopen as a database.
     * Resolves null when the user cancelled. Optional like {@link onOpenFile}:
     * the host refuses import on a shell without it.
     */
    pickImportSource?(): Promise<PickedDatabase | null>;
    /**
     * The text of a file {@link pickImportSource} returned this session, as
     * UTF-8; the shell refuses any other path, a non-regular file, non-UTF-8
     * content, and anything over 64 MiB (checked before the read).
     */
    readImportText?(path: string): Promise<string>;
    /**
     * A grid copy's ticket, asked for at its key press (src-tauri/src/clipboard.rs
     * copy_ticket): its number, or null where the shell has no clipboard route.
     */
    copyTicket?(): Promise<number | null>;
    /**
     * A grid copy that needs the text mark, with its ticket's number: the shell
     * adds the HTML it builds from the copy's cells (clipboard.js
     * shellCopyBody) to what the page's write of its text put on the clipboard.
     * True once the shell took it.
     */
    writeCopy?(body: Uint8Array, ticket: number): Promise<boolean>;
    onMenu(handler: (id: string) => void): void;
    setTitle(title: string): Promise<void>;
    /**
     * Fires when the shell delivers a path via native "Open With"/recents,
     * outside the in-webview open-dialog flow. Optional: implemented by
     * bridge.js; older shells may omit it, so
     * callers must use `?.`.
     */
    onOpenFile?(handler: (path: string) => void): void;
    /**
     * Fires when files are DROPPED on the window, with their OS paths.
     *
     * Tauri v2 handles OS drag-and-drop natively (`dragDropEnabled` defaults
     * true), so the webview never receives an HTML5 `drop` for a file and the
     * page cannot see one by itself — the shell has to forward it. Paths, not
     * `File` handles, because a path opens on the native engine, binds a
     * sidecar, and can be saved back in place; a `File` can do none of those.
     *
     * The delivered paths are OS-chosen, exactly like {@link onOpenFile}'s, so
     * they carry the same trust basis: the webview never names them.
     *
     * Optional for the same reason as {@link onOpenFile}.
     */
    onDragDropPaths?(handler: (paths: string[]) => void): void;
    /**
     * Signals the webview has finished booting. Optional for the same reason
     * as {@link onOpenFile}.
     */
    viewerReady?(): Promise<void>;
    /**
     * Whether the shell holds a file for this window that {@link viewerReady}
     * will release through {@link onOpenFile}. The host asks at its start and
     * then leaves the empty first database out. Optional for the same reason
     * as {@link onOpenFile}; absent reads as no.
     */
    opensWaiting?(): Promise<boolean>;
    /**
     * The window's registry summary, pushed on every dirty-state and registry
     * change. Optional for the same reason as {@link onOpenFile}.
     *
     * `hasUnsaved`/`count` — how many open databases have unsaved changes, so
     * the shell can answer the OS synchronously when the window is asked to
     * close (it cannot await the page at that point).
     *
     * `openPaths` — the files this window currently has open, any engine,
     * path-less databases omitted. The shell replaces THIS window's set with
     * it wholesale and refuses another window opening any of them: two
     * editable copies of one database silently overwrite each other, and the
     * shell has no other way to see a WASM close. Sending a shorter list is
     * how a close is reported; sending none at all (an older host) leaves the
     * shell's previous set standing.
     */
    setUnsavedState?(hasUnsaved: boolean, count: number, openPaths?: string[]): Promise<void>;

    // ---- native engine (tjs sidecar) — all four present or the host stays
    // ---- on WASM. Implemented by the shell's bridge.js over the Rust
    // ---- native_* commands; older shells and the dev harness omit them.
    //
    // Every call names ONE sidecar by its shell-issued `dbId`. The token is
    // opaque: pass it back verbatim, never construct, parse, derive, or reuse
    // one after close. An unknown or closed id is refused
    // (`ERR_NATIVE_UNKNOWN_DB`) and NEVER silently retargeted to another
    // database — that refusal is what keeps path-less envelopes (runQuery,
    // mutations, undo/redo) off another database's connection.

    /** True when both the sidecar binary and its bundle are shipped. */
    nativeAvailable?(): Promise<boolean>;
    /**
     * Spawns a NEW sidecar bound to `path` (the shell keeps N of them, capped).
     * The path must already be session-allowlisted (dialog-picked or
     * OS-delivered). Resolves to the sidecar's `dbId` plus its CANONICAL
     * `boundPath` — the exact string the sidecar's argv binding and the shell's
     * per-envelope gate compare against, so `initializeDatabase`'s
     * `config.path` must carry `boundPath`, never the input spelling.
     *
     * The shell does NOT de-duplicate: opening one file twice yields two ids
     * and two writable sidecars. The host de-duplicates by path instead.
     *
     * `maxBytes` is the configured maxFileSize in bytes (0 = unlimited); a
     * larger file is refused with `ERR_FILE_TOO_LARGE` before any sidecar is
     * spawned — the same limit `readDatabaseBytes` enforces, so no engine can
     * admit a file the other refused.
     *
     * The shell pins the file's identity (device + inode) at open and refuses
     * every later `nativeRpc` for this `dbId` with `ERR_NATIVE_FILE_CHANGED`
     * once the file at the bound path is no longer that file (replaced by an
     * atomic rename, moved, deleted). Ordinary writes by another process keep
     * the inode and never trigger it. The host retires the database on that
     * refusal; `refreshFile` reopens it. A call whose file cannot be looked at
     * is refused with `ERR_NATIVE_FILE_UNREACHABLE` before it is sent, which
     * retires nothing.
     */
    nativeOpen?(path: string, readOnly: boolean, maxBytes?: number): Promise<{ dbId: string; boundPath: string }>;
    /**
     * Frames one request envelope (the worker protocol, JSON-encoded with the
     * frame-codec value markers) to `dbId`'s sidecar and resolves the response
     * envelope JSON verbatim. Rejects with structured `ERR_NATIVE_*` reasons
     * on transport-level failures (unknown id, sidecar exit, refused envelope,
     * caps).
     */
    nativeRpc?(dbId: string, envelopeJson: string): Promise<string>;
    /**
     * Shuts `dbId`'s sidecar down. Deliberately NOT idempotent: closing an
     * unknown or already-closed id rejects with `ERR_NATIVE_UNKNOWN_DB`, so a
     * double close is a loud bug rather than a silent one. Call it exactly once
     * per sidecar (the host takes the id out of its entry before closing).
     */
    nativeClose?(dbId: string): Promise<void>;
    /**
     * Stops the console run in flight on `dbId`, out of band (src-tauri
     * native.rs native_stop_console). `run` is the messageId of that run's
     * runConsole envelope. `force` false stops it unless the running statement
     * is a write that would discard unsaved work ('confirm'); 'idle' when no
     * such run is in flight.
     */
    nativeStopConsole?(dbId: string, run: string, force: boolean): Promise<'stopped' | 'confirm' | 'idle'>;

    // ---- native out-of-band export (tjs sidecar) — the whole-DB image / the
    // ---- table bytes would exceed the 16 MiB stdio frame cap if framed back,
    // ---- so the shell shows the save dialog, drives the sidecar to write the
    // ---- export to a shell-owned temp, and atomically moves it to the picked
    // ---- dest; only a small result crosses the pipe. Optional like the other
    // ---- native members. `savedAs` is the picked file's basename;
    // ---- { success:false } means the user cancelled the dialog.

    /** Whole-DB export (native): dialog → sidecar VACUUM INTO temp → atomic move to dest. */
    nativeExportDatabase?(dbId: string): Promise<{ success: boolean; savedAs?: string }>;
    /**
     * Table export (native): `argsJson` is `JSON.stringify` of the exportTable
     * args array (with the host-injected `maxExportBytes` ceiling). The sidecar
     * runs exportTable in-process and streams its chunks to the shell temp.
     */
    nativeExportTable?(dbId: string, argsJson: string): Promise<{ success: boolean; savedAs?: string }>;
}

/** One open database, as reported by {@link DesktopHost.listDatabases}. */
export interface OpenDatabase {
    /**
     * Host-issued registry key — opaque to the UI, stable for the life of the
     * entry. NOT the shell's native sidecar id (that one exists only for
     * native databases and never leaves the host).
     */
    dbId: string;
    /** Filename shown in the tab / overview row. */
    name: string;
    /** Absolute path on disk, or null (the boot placeholder, dropped files). */
    path: string | null;
    engine: 'native' | 'wasm';
    /** Unsaved changes — the close prompt keys on this. */
    isDirty: boolean;
    isActive: boolean;
}

/**
 * Outcome of {@link DesktopHost.saveToDisk} — the same `{ success, savedAs }`
 * contract the host's export/saveFile methods answer, so the page has one shape
 * to surface. `success: false` is never an error (errors reject); it is one of
 * the ways nothing was written:
 * - `cancelled` — the user dismissed the Save As dialog.
 * - `no-database` — the registry is empty (only reachable when the WASM runtime
 *   itself died), so ⌘S is a quiet no-op rather than a confusing error.
 * - `waiting` — another program has the file locked, and the Save finishes by
 *   itself once that program is done (`saveProgress`); only with `waitForLock`.
 */
export interface SaveResult {
    success: boolean;
    /**
     * Basename of the file written when `success` is true; the database's own
     * name when the save was refused for a stated `message`.
     */
    savedAs?: string;
    reason?: 'cancelled' | 'no-database' | 'read-only' | 'waiting';
    /** Why nothing was saved, for `read-only` (including a retired connection). */
    message?: string;
}

/** Options accepted by {@link createDesktopHost}. */
export interface CreateDesktopHostOptions {
    bridge: DesktopHostBridge;
    /** Factory so tests can inject a fake worker instead of a real `Worker`. */
    createWorker: () => Worker;
    /**
     * Asks the user before a destructive host operation (Refresh over unsaved
     * edits, the save an export needs first); the desktop entry passes the
     * in-page `confirmDestructiveAction`. Absent, every such question answers no.
     * A message that names a file is paragraphs of parts, the name a `{ name }`
     * part, never text spliced into the app's words.
     */
    confirmAction?: (request: {
        title?: string;
        message: string | ReadonlyArray<string | ReadonlyArray<string | { name: string } | { names: readonly string[] }>>;
        confirmLabel?: string;
    }) => Promise<boolean>;
}

/**
 * Public surface returned by {@link createDesktopHost}. `invoke` is the
 * single entry point desktop-api.js calls for every RPC method name; the
 * remaining methods are the host-level operations the native menu/toolbar
 * drive directly (open/save dialogs, refresh, unsaved-changes state).
 */
export interface DesktopHost {
    /**
     * Loads the settings and boots the empty in-memory database the app starts
     * with, or no database where the shell holds a file for this window
     * ({@link ensureDatabase}).
     */
    start(): Promise<void>;
    /**
     * Starts the empty first database in a window that has none: {@link start}
     * leaves it out where the shell holds a file for the window. Does nothing
     * while a database is there or an open is under way, which calls it itself
     * when it fails.
     */
    ensureDatabase(): Promise<void>;
    /** Whether the shell writes grid copies itself (bridge.copyTicket and bridge.writeCopy). */
    readonly writesCopies: boolean;
    /** On the active database, or on `dbId`; refused when that one is closed. */
    invoke(method: string, args: unknown[], dbId?: string | null): Promise<unknown>;
    /**
     * Registers webview-side callbacks the host notifies. Beyond
     * `refreshContent` / `updateCellEditBehavior` / `updateColorScheme`, these
     * are all optional:
     * - `databasesChanged(list: OpenDatabase[])` — the registry, the active
     *   pointer, or a dirty flag changed; the tab strip renders from it.
     * - `changeNotSaved({ dbId, name, reason })` — Auto-Commit could not save a
     *   change that is in the database and stays unsaved. The change's own call
     *   answers as made, so this is the only place that says so.
     * - `changesLost({ dbId, name, reason? })` — SQLite ended the session by itself
     *   and took back every change since the last Save, though no change and no
     *   Save failed. `reason` is the error of the read that failed, where known.
     * - `changesPartlyBack({ dbId, name, restored, of, stoppedBy })` — SQLite ended
     *   the session by itself, and only the first `restored` of `of` unsaved
     *   changes could be put back: the next one, `stoppedBy`, could not.
     * - `changesHeld({ dbId, name, held, text, choices, back })` — the unsaved
     *   changes are kept but not in the database, which shows the file without
     *   them, for the reason in `text`. With `choices` only the user can end it
     *   (host.tryHeldChanges, host.discardHeldChanges). `held` false: it is over,
     *   and `back` says that they are in the database again.
     * - `saveProgress({ dbId, name, state, reason? })` — where a Save stands that
     *   another program's lock refused: `waiting` (it is tried again until it goes
     *   through), `saved`, `failed` for `reason`, `changed` (given up because the
     *   database was changed since), `cancelled` (host.cancelSave), `stopped` (an
     *   error ended the session meanwhile, and its changes are back), or `ended`
     *   (there is nothing left to say of it).
     * - `leavingDatabase()` — fired inside `setActiveDb` and an open, BEFORE the
     *   swap, for what cannot survive it: a call it makes synchronously goes to
     *   the outgoing database.
     * - `databaseSwitched(dbId: string)` — fired inside `setActiveDb` AFTER the
     *   UI state swap and BEFORE the reload, so the page can re-sync the DOM
     *   that mirrors per-database state and is not re-rendered by the reload
     *   (the toolbar's table label, the global and sidebar filter inputs, the
     *   status line and pager when the incoming database has no selection) and
     *   dismiss modals showing the outgoing database's content. A rejection
     *   from it is logged, never allowed to abort the switch.
     */
    setWebviewMethods(methods: Record<string, (...args: unknown[]) => unknown>): void;
    /** Opens (or, if already open, switches to) a dialog-picked database. */
    openDatabaseViaDialog(): Promise<boolean>;
    /**
     * Opens a database at a shell-provided path — native "Open With", Open
     * Recent, and OS drag-and-drop, all of which name the file outside the
     * webview. Resolves true when a database is open at that path afterwards
     * (including when it already was, and was activated instead).
     */
    openFromShellPath(path: string): Promise<boolean>;

    /** Every open database, in open order. */
    listDatabases(): OpenDatabase[];
    /** The active database's registry id, or null before `start()`. */
    activeDatabaseId(): string | null;
    /** Whether the active database has tables that could not be read here once its file is in WAL mode. */
    walHidesTables(): boolean;
    /** The page's word that `dbId` has a typed cell text the engine does not hold, or has none any more. */
    noteCellDraft(dbId: string | null, hasDraft: boolean): void;
    /** The last such word: unsaved work, as `isDirty` is. */
    hasCellDraft(dbId: string): boolean;
    /** Whether closing `dbId` would lose something: an unsaved change (`isDirty`), one on its way, or a typed cell text. */
    hasUnsavedWork(dbId: string): boolean;
    /**
     * Makes `dbId` active, swapping the viewer's per-database UI state out of
     * the outgoing database and into the incoming one. Resolves false when it
     * was already active; rejects on an unknown id (never falls back to another
     * database).
     */
    setActiveDb(dbId: string): Promise<boolean>;
    /**
     * Closes `dbId` — fails its in-flight calls, terminates its worker or
     * closes its sidecar, and activates another open database (or a fresh empty
     * one when it was the last). Unsaved changes are DISCARDED: prompt first
     * using `isDirty` from {@link DesktopHost.listDatabases}.
     */
    closeDatabase(dbId: string): Promise<boolean>;

    /**
     * Saves the active database, or `dbId`, routing one with no file on disk yet (the boot
     * placeholder, a dropped file) to a Save As dialog and adopting the chosen
     * path. Never a silent no-op: a genuine failure REJECTS, and
     * `success: false` always carries the `reason` the page reports. It waits
     * for the changes asked for before it; `onWaiting` is called when it has to.
     * With `waitForLock`, a Save that another program's lock refuses is finished
     * by itself and answers `waiting`; without it, that is a failure. It rejects
     * when SQLite took unsaved changes back since it was asked for: at this call,
     * or at the `saveAsked` whose answer is `asked`.
     */
    saveToDisk(dbId?: string | null, onWaiting?: () => void, options?: { waitForLock?: boolean; asked?: unknown }): Promise<SaveResult>;
    /** For a Save of `dbId` the user asked for while the page has something to do before it: what `saveToDisk` takes as `asked`. */
    saveAsked(dbId: string | null): unknown;
    /** Ends the Save of `dbId` that waits for another program, if there is one; its changes stay unsaved. */
    cancelSave(dbId: string): void;
    /** Tries again to put the unsaved changes of `dbId` back (`changesHeld`); answers whether none are held any more. */
    tryHeldChanges(dbId: string | null): Promise<boolean>;
    /** Gives them up, once the user confirmed it (`confirmAction`). */
    discardHeldChanges(dbId: string | null): Promise<{ discarded: boolean }>;
    /** Keeps such a Save from finishing until the returned function is called. */
    holdSave(dbId: string): () => void;
    /**
     * The page is about to ask for a change of the ACTIVE database, after a read:
     * a Save, undo or redo waits until the returned function is called, then for
     * the change.
     */
    changeComing(): () => void;
    /**
     * Re-reads the ACTIVE database from disk, discarding pending edits. With
     * any, it asks first (`confirmAction`); declined, nothing changes and it
     * answers `{ cancelled: true }`.
     */
    refreshFromDisk(): Promise<void | { cancelled: true }>;
    /**
     * Unsaved changes in ANY open database — the app-level question a quit
     * prompt asks. Per-tab dirty marks come from `listDatabases()[].isDirty`.
     */
    hasUnsavedChanges(): boolean;
    currentFilename(): string | null;
    /**
     * Asks the engine to stop the console run in flight (src/core/console-stop.ts):
     * `force` false stops it unless the running statement is a write that would
     * discard unsaved work, which answers 'confirm' and keeps running; `force`
     * true is the user's confirmation. Never queued behind the run.
     */
    stopConsoleRun(force: boolean): Promise<{
        outcome: 'stopped' | 'confirm' | 'idle' | 'unavailable' | 'error';
        engine?: 'native' | 'wasm';
        databaseName?: string;
        edits?: number;
    }>;
    /** Whether a console run is in flight, and whether it can be stopped. */
    consoleRunState(): { running: false } | { running: true; stoppable: boolean };
}

export function createDesktopHost(options: CreateDesktopHostOptions): DesktopHost;
