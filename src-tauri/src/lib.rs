#[cfg(all(feature = "qa-webdriver", not(debug_assertions)))]
compile_error!("qa-webdriver is test-only and must not be enabled in a release build");

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_dialog::DialogExt;

/// `eprintln!` for the whole shell. The standard one panics when the line cannot be written,
/// which is so once the terminal the app was started from has been closed, and on the main
/// thread that ends the app with every unsaved edit. Here such a line is lost and nothing
/// else. Defined before every `mod`, so it takes the standard macro's place in all of them;
/// the tests keep the standard one, whose output their harness captures.
#[cfg(not(test))]
macro_rules! eprintln {
    ($($line:tt)*) => {{
        use std::io::Write as _;
        let _ = writeln!(std::io::stderr(), $($line)*);
    }};
}

#[cfg(unix)]
mod folder;
mod native;
/// A grid copy's HTML table, added by the shell beside the text the page
/// wrote (`write_copy`); see the module's comment.
mod clipboard;
mod updater;
// The root side of a Linux update. The update helper
// (src/bin/sqlite-explorer-install-update.rs) compiles this file itself and runs
// it; the app uses the parts both sides share, so the rest is dead code here.
#[allow(dead_code)]
mod update_root;
// How build.rs reads the update key it hands the helper; compiled here for its tests.
#[cfg(test)]
mod update_key;
/// The order in which files handed over to a window are opened, and the looks into them off the
/// main thread.
mod handed_over;
use handed_over::{look_apart, HandedOver, LOOK_WAIT};
/// A start while the app is already running hands it its files (Windows, Linux).
#[cfg(any(windows, target_os = "linux", all(test, unix)))]
#[cfg_attr(target_os = "macos", allow(dead_code))]
mod running_app;
#[cfg(windows)]
mod running_app_pipe;
#[cfg(any(target_os = "linux", all(test, unix)))]
mod running_app_socket;
/// The writer of the shell's own small files, off the main thread.
mod state_writer;
use state_writer::StateWriter;
#[cfg(target_os = "linux")]
mod linux_session;
#[cfg(windows)]
mod request_pin;
#[cfg(any(windows, test))]
mod shell_keys;
#[cfg(target_os = "linux")]
mod gtk_dialog;
#[cfg(any(windows, test))]
mod windows_file_info;
#[cfg(windows)]
mod windows_security;
#[cfg(windows)]
mod windows_session;
/// The in-app IPC and operation bench; see the module's comment. Measurement
/// builds only.
#[cfg(feature = "qa-ipc-bench")]
mod qa_ipc_bench;

/// The other half of quit. The `quit-app` menu item covers ⌘Q; this covers the
/// quits macOS starts itself (Dock ▸ Quit, an `aevt`/`quit` Apple Event,
/// logout), which reach neither the menu nor a preventable tauri event.
#[cfg(target_os = "macos")]
mod terminate;

/// App-global "which window has this file open" registry — see
/// `native::OpenFiles`. Re-exported here because all three of its inputs live
/// in this file's half of the shell: the native route takes a shell-observed
/// hold, the WASM route (`read_database_bytes`) takes a provisional one, and
/// the page's own push (`set_unsaved_state`) installs each window's set.
pub use native::OpenFiles;

/// Whether a copy's window has focus as the copy gate reads it on Windows
/// (`clipboard.rs`), for `tests/windows_focus.rs`.
#[cfg(windows)]
#[doc(hidden)]
pub fn copy_window_focused(window: &tauri::Window) -> tauri::Result<bool> {
    clipboard::window_focused(window)
}

/// Paths the user picked via a dialog this session. The webview can only ever
/// read/write these exact paths — DB content is untrusted input, so a
/// compromised webview must not become an arbitrary-path file oracle. Each
/// path keeps the route it reached its file by (`PickedRoute`), recorded when
/// it was picked, or, for a path the OS delivered, at its first read or native
/// open (`picked_location`); `None` until then.
#[derive(Default)]
pub struct SessionAllowlist(Mutex<HashMap<PathBuf, Option<PickedRoute>>>);

impl SessionAllowlist {
    /// A path the user chose in one of the shell's own dialogs (Open, a Save As
    /// adoption), with its route recorded now. The callers run on the blocking pool.
    pub(crate) fn add_picked(&self, path: PathBuf) {
        let route = PickedRoute::of(&path);
        self.0.lock().unwrap().insert(path, route);
    }

    /// A path the OS delivered (a Finder or launch open, a drop), as `opened_file` gave it,
    /// or an Open Recent entry as it stands (`recent_link_refusal`). These arrive on the
    /// main thread, which should wait on the user's volume no longer than that look at the
    /// name takes, so the route is recorded at the path's first read or native open, on the
    /// blocking pool, moments later (`picked_location`). A path delivered again keeps the
    /// route it has: a delivery carries no route of its own, and starting over would take a link
    /// swapped in since as the route. So a path refused as `ERR_FILE_LINKED` is cleared by
    /// the Open dialog only (`add_picked`), as its sentence says.
    pub(crate) fn add_delivered(&self, path: PathBuf) {
        self.0.lock().unwrap().entry(path).or_insert(None);
    }

    /// The file `path` reached when its route was recorded (`PickedRoute::file`), if
    /// it is known.
    pub(crate) fn picked_file(&self, path: &Path) -> Option<native::FileIdentity> {
        self.0.lock().unwrap().get(path)?.as_ref()?.file
    }
}

/// How a picked path reached its file (`SessionAllowlist`): `through` is the deepest
/// component that was a symbolic link (a junction or a link on Windows) at the time,
/// and `below` the real folders and the file under it, spelled as the volume spells
/// them (the whole canonical path when no component was a link).
///
/// A folder link the path went through when it was picked is followed wherever it points now,
/// as it always was: a "current" link a script moves on, a folder alias. (A link at the
/// file's own name was resolved before the path was kept: `real_file`.) A component
/// that was a real folder, or the file itself, and is a link now was swapped in since,
/// and is not followed (`picked_location`, `open_unlinked`, `native::admit_file`): the
/// picked name does not come to mean another file through it (docs/internals/files.md).
/// A rename that puts a real file in place (an atomic save) is not a link,
/// and is read as before. `file` is the file the path reached then: one put in its
/// place since with more than one name is another file's second name, and is refused
/// (`native::assert_not_relinked`).
#[derive(Clone, Debug)]
pub(crate) struct PickedRoute {
    through: Option<PathBuf>,
    below: PathBuf,
    file: Option<native::FileIdentity>,
}

impl PickedRoute {
    /// The route `path` takes now; `None` when it cannot be worked out (the path is
    /// not absolute or names `.` or `..`, or a lookup on it fails, as for a file that
    /// is gone): such a path is used as it always was, and its route is tried again at
    /// its next use.
    fn of(path: &Path) -> Option<Self> {
        use std::path::Component;
        if !path.is_absolute() || path.components().any(|c| matches!(c, Component::CurDir | Component::ParentDir)) {
            return None;
        }
        let canonical = fs::canonicalize(path).ok()?;
        let file = native::FileIdentity::of(path).ok();
        // Deepest first: the first link met is the one the rest of the path hangs from.
        for component in path.ancestors() {
            if fs::symlink_metadata(component).ok()?.file_type().is_symlink() {
                let below = canonical.strip_prefix(fs::canonicalize(component).ok()?).ok()?.to_path_buf();
                return Some(Self { through: Some(component.to_path_buf()), below, file });
            }
        }
        Some(Self { through: None, below: canonical, file })
    }

    /// Where the file must be now: the canonical path it had, or the target the link
    /// it went through has now, with the real names below it.
    fn location(&self) -> std::io::Result<PathBuf> {
        match &self.through {
            None => Ok(self.below.clone()),
            Some(link) => {
                let target = fs::canonicalize(link)?;
                Ok(if self.below.as_os_str().is_empty() { target } else { target.join(&self.below) })
            }
        }
    }
}

/// The allowlist check of every read and native open of a picked path, and where its
/// file must be now (`PickedRoute::location`): `Some(location)` once the path's route
/// is known, recording it here at the first use of a path the OS delivered. `None`
/// when no route can be worked out; the path is then used as it always was.
pub(crate) fn picked_location(allowlist: &SessionAllowlist, path: &Path) -> Result<Option<PathBuf>, String> {
    let recorded = match allowlist.0.lock().unwrap().get(path) {
        Some(route) => route.clone(),
        None => return Err(not_allowlisted(path)),
    };
    let route = match recorded {
        Some(route) => route,
        None => {
            let Some(found) = PickedRoute::of(path) else {
                return Ok(None);
            };
            // Every path named the file itself when it was handed over (`opened_file`) or
            // clicked in Open Recent (`recent_link_refusal`), so a link at that name was put
            // there since.
            if found.through.as_deref() == Some(path) {
                return Err(linked_since_picked(path));
            }
            // Recorded once: a use that raced this one and recorded first wins.
            match allowlist.0.lock().unwrap().get_mut(path) {
                Some(slot) => slot.get_or_insert(found).clone(),
                None => return Err(not_allowlisted(path)),
            }
        }
    };
    route.location().map(Some).map_err(|e| e.to_string())
}

/// What every SQLite database that is not empty starts with.
const SQLITE_HEADER: &[u8; 16] = b"SQLite format 3\0";

/// What a file handed over to be opened holds (`contents_of`).
enum Contents {
    Database,
    Empty,
    Other,
    /// A folder, a pipe, a device.
    NoFile,
}

#[cfg(test)]
thread_local! {
    /// Tests: how many files this thread has looked into (`contents_of`).
    static FILES_LOOKED_INTO: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
fn files_looked_into() -> usize {
    FILES_LOOKED_INTO.with(|files| files.get())
}

/// Looks into `path` as the database read opens it, without waiting for a pipe
/// (`regular_read_options`), and reads its first 16 bytes and no more.
fn contents_of(path: &Path) -> std::io::Result<Contents> {
    use std::io::Read;
    #[cfg(test)]
    FILES_LOOKED_INTO.with(|files| files.set(files.get() + 1));
    let file = regular_read_options().open(path)?;
    if !file.metadata()?.is_file() {
        return Ok(Contents::NoFile);
    }
    let mut start = Vec::with_capacity(SQLITE_HEADER.len());
    file.take(SQLITE_HEADER.len() as u64).read_to_end(&mut start)?;
    Ok(match start.as_slice() {
        [] => Contents::Empty,
        start if start == SQLITE_HEADER => Contents::Database,
        _ => Contents::Other,
    })
}

/// The file a path handed over to be opened names, worked out here once, for every route: where
/// the name is a link, the real file's canonical path, which is the only one anything keeps from
/// then on (the allowlist, the recents, the title, the engines, a save). The link itself is not
/// granted, followed again or written. Any other path is taken as it is, a link in a folder
/// further up being part of its route (`PickedRoute`).
///
/// The real file is what is judged: a SQLite database is taken whatever its name, and an empty
/// file (a new database) if its own name has a database's extension. Of the others only one
/// picked by its own name, with that extension, is taken, unread: the engine says what is
/// wrong with it. The rest, and a link to nothing or to what is no file, are refused in a
/// sentence that names the path and the file it leads to; so is a folder or a pipe at the path
/// itself. Nothing at the path is left to whatever takes the path.
///
/// Off the main thread wherever it looks into a file, since a volume can take seconds to answer:
/// the Open dialog is on the blocking pool, and every other route comes through `hand_over`.
///
/// Only for a path the user or the OS hands over now: a dialog, a drop, an open. Never for one
/// kept from before, as an Open Recent entry is (`recent_link_refusal`), whose link the user has
/// not chosen; nor for one the page sends, which is looked up in the allowlist as it stands.
fn real_file(path: &Path) -> Result<PathBuf, String> {
    let name = path.file_name().map_or_else(|| path.display().to_string(), |n| n.to_string_lossy().into_owned());
    let link = is_link(path).unwrap_or(false);
    let file = if link {
        match resolved_saying(path, fs::canonicalize(path), || is_dangling_link(path), "cannot open it.") {
            Resolved::Canonical(file) => file,
            Resolved::Missing => return Err(format!("\"{name}\" no longer exists.")),
            Resolved::Unresolvable(sentence) => return Err(for_people(&[sentence])),
        }
    } else if has_database_extension(path) {
        return Ok(path.to_path_buf());
    } else {
        path.to_path_buf()
    };
    let refused = |why: &str| {
        Err(if link {
            format!("\"{name}\" is a link to {}, which {why}.", path_for_people(&file))
        } else {
            format!("\"{name}\" {why}.")
        })
    };
    match contents_of(&file) {
        Ok(Contents::Database) => Ok(file),
        Ok(Contents::Empty) if has_database_extension(&file) => Ok(file),
        Ok(Contents::Empty | Contents::Other) => refused("is not a SQLite database"),
        Ok(Contents::NoFile) => refused("is not a file"),
        Err(e) if !link && e.kind() == std::io::ErrorKind::NotFound => Ok(file),
        Err(e) => refused(&format!("could not be looked at ({e})")),
    }
}

/// `real_file` for a path that can come again: from the OS or a drop. One the
/// session holds named the file itself when it first came, so a link there now was put there
/// since: it is delivered as it is and refused where its route is checked
/// (`picked_location`), never resolved into a grant of the link's target. Only a pick in the
/// Open dialog starts over.
fn opened_file(allowlist: &SessionAllowlist, path: &Path) -> Result<PathBuf, String> {
    if assert_allowlisted(allowlist, path).is_ok() {
        return Ok(path.to_path_buf());
    }
    real_file(path)
}

/// The refusal of a picked path whose file was replaced since it was picked by a file
/// with more than one name (`native::assert_not_relinked`).
pub(crate) fn relinked_since_picked(path: &Path) -> String {
    format!(
        "ERR_FILE_LINKED: {} is no longer the file it was when it was opened: a file that has another name \
         elsewhere (a hard link) has been put in its place since. Open it again from File > Open to use it.",
        path.display()
    )
}

/// The refusal of a picked path that no longer leads where its route says: a folder on
/// it, or the file itself, was replaced by a link since it was picked.
pub(crate) fn linked_since_picked(path: &Path) -> String {
    format!(
        "ERR_FILE_LINKED: {} is no longer reached the way it was when it was opened: a folder on its path, \
         or the file itself, has been replaced by a link since. Open it again from File > Open to use it.",
        path.display()
    )
}

/// Files the user picked in the IMPORT dialog this session (`pick_import_source`).
///
/// A second list, not `SessionAllowlist`, on purpose. The session allowlist is a
/// READ-AND-WRITE grant — `save_database` overwrites any path on it in place —
/// because its entries are databases the user opened for editing. An import source
/// is picked to be read once, as text. Putting it on the database list would let a
/// compromised page rewrite the user's CSV with arbitrary bytes, or hand it to
/// `read_database_bytes`/`native_open` as a database. So: `read_import_text` reads
/// only paths on THIS list, nothing writes to a path on it, and an import pick never
/// touches the recents (a CSV in Open Recent would be reopened as a database).
/// `an_import_pick_never_widens_the_database_allowlist` holds all three.
#[derive(Default)]
pub struct ImportSourceAllowlist(Mutex<HashSet<PathBuf>>);

#[derive(Serialize)]
pub struct PickedFile {
    path: String,
    name: String,
    size: u64,
}

// Mirrored in `tauri.conf.json`'s `bundle.fileAssociations[0].ext` — that list is what
// LaunchServices registers at install/bundle time to route Finder double-click/"Open
// With"/drag-onto-dock at this app, so it has to name the same extensions this constant
// offers in the Open dialog's filter. JSON cannot carry a comment pointing back here, so
// the cross-reference lives on this side; keep the two lists in lockstep by hand.
const DB_EXTENSIONS: [&str; 7] = ["db", "sqlite", "sqlite3", "db3", "sdb", "s3db", "gpkg"];

/// What the import dialog offers. The page decides the parser by the picked name's
/// extension (`.json` is JSON, anything else CSV), so this list is also the only set
/// of formats the viewer's `parseImport` will be handed.
const IMPORT_EXTENSIONS: [&str; 2] = ["csv", "json"];

/// The largest import source the shell will read, in bytes. Mirrors
/// `IMPORT_MAX_BYTES` in `viewer/src/core/bulk-import.ts` (64 MiB), whose parser refuses
/// the same size in the page — two identical gates, and this one comes first so a
/// 64 MiB + 1 file is refused from its `fstat` size before a byte of it is
/// allocated here or crosses IPC. `the_import_cap_matches_the_viewer_parser` pins
/// the two together through the built bundle (viewer-dist/).
const IMPORT_MAX_BYTES: u64 = 64 * 1024 * 1024;

/// Request header that turns `save_file_as` from an EXPORT into a SAVE AS — the one
/// difference being that a Save As destination joins the `SessionAllowlist`, so the
/// database can adopt the picked file and write it in place afterwards. Set by
/// `bridge.js`'s `saveDatabaseAs` and by nothing else; held in step with it by
/// `the_save_as_adopt_header_matches_the_bridge`.
const ADOPT_HEADER: &str = "x-adopt";
const ADOPT_HEADER_VALUE: &str = "1";

/// The label of the config-declared window. `tauri.conf.json` gives its single window
/// no explicit label, so it gets Tauri's default — and `capabilities/default.json`
/// scopes the capability set to exactly this label plus `NEW_WINDOW_LABEL_PATTERN`
/// below, so the three must not drift (`capability_covers_every_window_label` holds
/// them together).
const MAIN_WINDOW_LABEL: &str = "main";

/// Labels for windows opened at runtime by File ▸ Open in New Window: `db-<n>`,
/// from a process-monotonic counter that never reuses a number. Never reusing one
/// matters — per-window state is keyed by label, so an adopted label would hand a
/// fresh window the leftovers (a latched-shut sidecar registry, a stale ready
/// latch) of a window that is already gone.
///
/// `capabilities/default.json` must carry `<prefix>*` as a window glob. A label the
/// capability set does not cover gets NO permissions at all: `plugin:`-prefixed
/// commands (the event system this shell delivers menu items and file opens
/// through, and the dialog plugin) are ACL-checked and would be refused outright,
/// and the two `core:image:deny-from-*` entries that close the arbitrary-file-read
/// image oracle would not be attached to it either.
/// `the_capability_covers_every_window_label` is the lockstep.
const NEW_WINDOW_LABEL_PREFIX: &str = "db-";

/// New windows open at the same size the config-declared window does — mirrored
/// from `tauri.conf.json` (`new_window_defaults_mirror_the_configured_window`
/// pins them together; JSON cannot carry the cross-reference comment).
const NEW_WINDOW_URL: &str = "viewer.html";
const NEW_WINDOW_TITLE: &str = "SQLite Explorer";
const NEW_WINDOW_WIDTH: f64 = 1200.0;
const NEW_WINDOW_HEIGHT: f64 = 800.0;
const NEW_WINDOW_MIN_WIDTH: f64 = 800.0;
const NEW_WINDOW_MIN_HEIGHT: f64 = 500.0;

/// The origin Tauri serves `WebviewUrl::App` from outside `tauri dev` — mirrors
/// tauri's `tauri_protocol_url` with `useHttpsScheme` off, which no config file sets
/// (`the_navigation_pin_matches_the_served_origin` holds that).
fn served_origin() -> tauri::Url {
    let origin = if cfg!(any(windows, target_os = "android")) {
        "http://tauri.localhost"
    } else {
        "tauri://localhost"
    };
    tauri::Url::parse(origin).expect("static origin parses")
}

/// SECURITY: whether a top-level navigation stays on the viewer's own origin. A
/// compromised page can otherwise exfiltrate by navigating — `location`, a meta
/// refresh, or a form post put data in a URL, and CSP's `connect-src` covers none of
/// them — and a navigation would also move the page, with its IPC grant, to a
/// remote origin. Same-origin navigations (a reload, a query string) stay allowed,
/// except a reload of a window with unsaved work: see `navigation_refusal`.
///
/// `blob:` is judged by the origin it embeds: a blob the page minted itself
/// (`blob:tauri://localhost/<uuid>`, the viewer's web-mode cell download) holds
/// data that is already in the page and sends nothing anywhere. Comparison is
/// exact on scheme, host and port, so `tauri.localhost.evil.example` and a
/// different port on the same host are both refused.
fn is_app_navigation(target: &tauri::Url, allowed: &[tauri::Url]) -> bool {
    if target.scheme() == "blob" {
        return tauri::Url::parse(target.path())
            .is_ok_and(|inner| inner.scheme() != "blob" && is_app_navigation(&inner, allowed));
    }
    allowed.iter().any(|origin| {
        origin.scheme() == target.scheme()
            && origin.host_str() == target.host_str()
            && origin.port_or_known_default() == target.port_or_known_default()
    })
}

/// The origins a webview may send network requests to: the asset origin and,
/// on Windows, the IPC endpoint the bridge fetches (`connect-src` lists it). Only
/// `request_pin` consults this; `the_request_pin_admits_what_the_csp_connects_to`
/// holds it to the CSP.
// Only `request_pin` (Windows) calls these three; the tests run everywhere.
#[cfg_attr(not(windows), allow(dead_code))]
fn app_request_origins() -> Vec<tauri::Url> {
    vec![
        served_origin(),
        tauri::Url::parse("http://ipc.localhost").expect("static origin parses"),
    ]
}

/// SECURITY: whether a webview request may proceed. Web schemes must target an
/// app origin. Only schemes whose bytes come from the page itself (`data:`,
/// `blob:`, `about:`) pass. Every other scheme is refused, because "not a web
/// scheme" does not mean local: on Windows a `file://host/…` URI is a UNC path,
/// an SMB connection to that host that can also hand it the user's NTLM
/// credentials. On Windows the app's own custom protocols arrive as
/// `http://<name>.localhost`, so nothing legitimate is lost. A URI that does not
/// parse is refused.
#[cfg_attr(not(windows), allow(dead_code))]
fn is_app_request(target: &str, allowed: &[tauri::Url]) -> bool {
    let Ok(url) = tauri::Url::parse(target) else {
        return false;
    };
    match url.scheme() {
        "http" | "https" | "ws" | "wss" => is_app_navigation(&url, allowed),
        "data" | "blob" | "about" => true,
        _ => false,
    }
}

/// `scheme://host` of a refused URL for the log. The rest is whatever the page
/// tried to smuggle out, and it does not belong in a log.
#[cfg_attr(not(windows), allow(dead_code))]
fn origin_for_log(target: &str) -> String {
    match tauri::Url::parse(target) {
        Ok(url) => format!("{}://{}", url.scheme(), url.host_str().unwrap_or("")),
        Err(_) => "an unparseable URI".into(),
    }
}

/// Why the navigation pin refuses a top-level navigation.
#[derive(Debug, PartialEq, Eq)]
enum NavigationRefusal {
    /// Off the served origin: see `is_app_navigation`.
    OffOrigin,
    /// A document load in a window whose page reports unsaved work.
    UnsavedChanges,
}

/// The navigation pin's whole decision: `None` lets the navigation through.
///
/// A document load on the app's own origin is a reload (F5 or Ctrl+R in
/// WebView2, a context menu's Reload, `location.reload()`), and it replaces the
/// document whose heap holds every pending edit: the shell then reaps the
/// window's sidecars (`PageLoadEvent::Started`) and the new page forgets the
/// work was ever unsaved, so it was gone without a prompt (measured on the
/// Windows guest). While the window's page reports unsaved work it is refused,
/// on the same report the close and quit prompts read. Refused rather than
/// asked: reloading is no feature of the app (Refresh From Disk reopens in
/// place). A `blob:` URL is the page's own data on its way to a download, not
/// a document.
fn navigation_refusal(
    target: &tauri::Url,
    allowed: &[tauri::Url],
    unsaved: UnsavedState,
) -> Option<NavigationRefusal> {
    if !is_app_navigation(target, allowed) {
        return Some(NavigationRefusal::OffOrigin);
    }
    if target.scheme() != "blob" && close_decision(unsaved) != CloseDecision::Proceed {
        return Some(NavigationRefusal::UnsavedChanges);
    }
    None
}

/// Installs `is_app_navigation` on EVERY webview, the config-declared window and
/// the `db-<n>` windows alike: a plugin's navigation hook runs for each webview
/// the app creates, so no window can be built without it. In a `tauri dev` build
/// the page comes from `devUrl` instead (tauri's `get_app_url`), so that origin is
/// admitted there and only there. `window.open` needs no hook — with no new-window
/// handler installed, wry refuses every new-window request on all three platforms.
///
/// On Windows the navigation hook is not enough on its own: WebView2 has already
/// sent a refused navigation's request when the cancel lands, so `request_pin`
/// also refuses foreign requests at the network layer, installed on each webview
/// as it becomes ready.
fn navigation_pin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("navigation-pin")
        .on_webview_ready(|_webview| {
            #[cfg(windows)]
            install_request_pin(&_webview);
            // The presses and releases a copy's gate reads (clipboard.rs).
            #[cfg(target_os = "linux")]
            clipboard::track_input(&_webview);
            // The WebView2 browser process whose window owns the clipboard after
            // a page's copy (clipboard.rs).
            #[cfg(windows)]
            clipboard::track_browser(&_webview);
        })
        .on_navigation(|webview, url| {
            let mut allowed = vec![served_origin()];
            if tauri::is_dev() {
                allowed.extend(webview.config().build.dev_url.clone());
            }
            let label = webview.window().label().to_string();
            let unsaved = webview
                .try_state::<Windows>()
                .map_or_else(UnsavedState::default, |windows| reported_unsaved(&windows, &label));
            match navigation_refusal(url, &allowed, unsaved) {
                None => true,
                Some(NavigationRefusal::OffOrigin) => {
                    // Origin only: the rest of a refused URL is whatever the page
                    // tried to smuggle out, and it does not belong in a log.
                    eprintln!(
                        "refused a navigation away from the app to {}://{}",
                        url.scheme(),
                        url.host_str().unwrap_or("")
                    );
                    false
                }
                Some(NavigationRefusal::UnsavedChanges) => {
                    eprintln!("refused a reload of window {label}: it has unsaved changes");
                    false
                }
            }
        })
        .build()
}

/// macOS ended the process that runs a window's page (memory pressure, a crash):
/// loads the page again, as tauri does by itself where nothing is unsaved. With
/// unsaved work the pin refused that load, on the last report of a page that no
/// longer exists, and the window stayed empty. The work went with the page: nothing
/// is left to protect, so its report is dropped first and the user is told.
#[cfg(target_os = "macos")]
fn page_process_ended<R: tauri::Runtime>(webview: &tauri::Webview<R>) -> UnsavedState {
    let label = webview.window().label().to_string();
    let lost = take_unsaved(&webview.state::<Windows>(), &label);
    eprintln!("the page process of window {label} ended; loading the page again");
    if let Err(e) = webview.reload() {
        eprintln!("could not load the page of window {label} again: {e}");
    }
    lost
}

/// A webview without the request pin still has the navigation pin, so a failure
/// here is reported, not fatal: closing the window would leave the app unusable
/// on a WebView2 that lacks an API this needs.
#[cfg(windows)]
fn install_request_pin<R: tauri::Runtime>(webview: &tauri::Webview<R>) {
    let mut allowed = app_request_origins();
    if tauri::is_dev() {
        allowed.extend(webview.config().build.dev_url.clone());
    }
    let label = webview.label().to_string();
    let reached = webview.with_webview(move |platform| {
        if let Err(e) = request_pin::install(platform.controller(), platform.environment(), allowed) {
            eprintln!("could not install the request pin on webview {label}: {e}");
        }
    });
    if let Err(e) = reached {
        eprintln!("could not reach webview {} to install the request pin: {e}", webview.label());
    }
}

/// Source of `db-<n>` labels. Monotonic for the life of the process — see
/// `NEW_WINDOW_LABEL_PREFIX`.
static WINDOW_SEQ: AtomicU64 = AtomicU64::new(0);

fn next_window_label() -> String {
    format!(
        "{NEW_WINDOW_LABEL_PREFIX}{}",
        WINDOW_SEQ.fetch_add(1, Ordering::Relaxed)
    )
}

const ZOOM_MIN: f64 = 0.25;
const ZOOM_MAX: f64 = 3.0;
const ZOOM_DEFAULT: f64 = 1.0;
/// Multiplicative step, so a zoom-in followed by a zoom-out lands approximately back
/// where it started — `x * 1.1 / 1.1` is not exactly `x` in binary floating point.
const ZOOM_STEP: f64 = 1.1;

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("settings.json"))
}

/// Mirrors `settings_path`, but for state the shell owns exclusively.
///
/// Zoom deliberately does *not* live in `settings.json`: that file holds what the pages
/// may change (`save_settings`), and nothing in it is the shell's own state.
fn window_state_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("window-state.json"))
}

/// Next zoom factor for a step. `direction` is +1 in, -1 out, anything else reset.
fn next_zoom(current: f64, direction: i8) -> f64 {
    let z = match direction {
        1 => current * ZOOM_STEP,
        -1 => current / ZOOM_STEP,
        _ => ZOOM_DEFAULT,
    };
    z.clamp(ZOOM_MIN, ZOOM_MAX)
}

fn change_zoom(app: &AppHandle, label: &str, direction: i8) -> Result<(), String> {
    if !(-1..=1).contains(&direction) {
        return Err("zoom direction must be -1, 0 or 1".into());
    }
    let window = app.get_webview_window(label).ok_or("zoom window no longer exists")?;
    let state = window_state(&app.state::<Windows>(), label);
    let zoom = next_zoom(*state.zoom.lock().unwrap(), direction);
    window.set_zoom(zoom).map_err(|e| e.to_string())?;
    *state.zoom.lock().unwrap() = zoom;
    // The last adjusted window determines the initial zoom for future windows.
    // This small shell-owned preference uses the same path as the native menu. A held
    // zoom key brings steps faster than a disk flushes, so the writer saves it, and the
    // last step is the one the file ends with.
    app.state::<StateWriter>().queue("zoom", window_state_path(app)?, window_state_content(zoom)?);
    Ok(())
}

/// Bounded UI operation, scoped to Tauri's caller identity. The page cannot name
/// another window, create a window, or choose a preference-file destination.
#[tauri::command]
fn adjust_zoom(app: AppHandle, window: tauri::Window, direction: i8) -> Result<(), String> {
    change_zoom(&app, window.label(), direction)
}

/// Infallible like `load_settings`: a corrupt or hostile state file must degrade to the
/// default zoom, never block boot. The clamp is load-bearing — the value reaches
/// `set_zoom`, and this file is as writable by a local attacker as any other.
fn load_window_state_from(path: &Path) -> f64 {
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .and_then(|value| value.get("zoomFactor").and_then(|z| z.as_f64()))
        .filter(|z| z.is_finite())
        .map(|z| z.clamp(ZOOM_MIN, ZOOM_MAX))
        .unwrap_or(ZOOM_DEFAULT)
}

/// What `window-state.json` holds for this zoom; `load_window_state_from` reads it back.
fn window_state_content(zoom: f64) -> Result<Vec<u8>, String> {
    serde_json::to_vec_pretty(&serde_json::json!({ "zoomFactor": zoom })).map_err(|e| e.to_string())
}

// The allowlist matches on the exact path string captured at pick time. What that path
// may lead to is `PickedRoute`'s: a read or a native open follows the links the path
// had when it was picked and no link swapped in since (`picked_location`), and a file
// replaced in place (Refresh From Disk after another program's save) is read as before.
// The save's own write is `write_atomically`'s, behind the generation check.
pub(crate) fn assert_allowlisted(allowlist: &SessionAllowlist, path: &Path) -> Result<(), String> {
    let guard = allowlist.0.lock().unwrap();
    if guard.contains_key(path) {
        Ok(())
    } else {
        Err(not_allowlisted(path))
    }
}

fn not_allowlisted(path: &Path) -> String {
    format!("path not allowlisted: {}", path.display())
}

const MIB: f64 = 1024.0 * 1024.0;

/// The configured maxFileSize refusal, shared by BOTH open lanes — `read_database_bytes`
/// (checked on the open descriptor before any allocation) and `native_open`
/// (`native::admit_file`, before any spawn) — so no engine can admit a file the other
/// refused: a user-selected limit that changing engine cannot lift, which is the VS Code
/// host's rule too (its composite bundle refuses before choosing an engine). `None` and
/// `0` mean unlimited. The page transports the setting; sanitizing it is the page host's
/// job (desktop-host.js maxFileSizeBytes), the shell only compares.
pub(crate) fn assert_within_size_limit(len: u64, max_bytes: Option<u64>) -> Result<(), String> {
    match max_bytes {
        Some(max) if max > 0 && len > max => Err(format!(
            "ERR_FILE_TOO_LARGE: File size ({:.2} MB) exceeds the maximum allowed size ({:.2} MB). \
             Configure 'maxFileSize' in settings.json (0 = unlimited) to increase the limit.",
            len as f64 / MIB,
            max as f64 / MIB
        )),
        _ => Ok(()),
    }
}

/// Test-only seam for modules that cannot reach `SessionAllowlist`'s private
/// field: simulates the dialog-pick insertion so gates that reuse the
/// allowlist (native.rs layer 1) can be exercised. Never compiled into a
/// build the webview can reach.
#[cfg(test)]
pub(crate) fn allowlist_insert_for_tests(allowlist: &SessionAllowlist, path: PathBuf) {
    allowlist.add_picked(path);
}

/// The import half of `assert_allowlisted`: exact-match against the paths the import
/// dialog returned this session, nothing else — never the database session allowlist,
/// so an opened database cannot be re-read as "text" through this command any more
/// than a CSV can be opened as a database through the other one.
pub(crate) fn assert_import_allowlisted(
    allowlist: &ImportSourceAllowlist,
    path: &Path,
) -> Result<(), String> {
    let guard = allowlist.0.lock().unwrap();
    if guard.contains(path) {
        Ok(())
    } else {
        Err(format!(
            "path is not an import source picked this session: {}",
            path.display()
        ))
    }
}

/// Test-only twin of `allowlist_insert_for_tests` for the import list.
#[cfg(test)]
pub(crate) fn allowlist_import_for_tests(allowlist: &ImportSourceAllowlist, path: PathBuf) {
    allowlist.0.lock().unwrap().insert(path);
}

/// Monotonic counter mixed into temp file names so two saves in one process can
/// never pick the same temp path.
static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Builds the temp path used for one atomic write.
///
/// The randomness here is *not* the security control — `create_new` in
/// `write_atomically_to` is, and it fails closed no matter what an attacker
/// pre-planted. This exists so an attacker cannot park a file on one predictable
/// name and turn every future save into a permanent failure (a save-DoS on a
/// database the user cannot then persist). A non-crypto source is therefore fine.
pub(crate) fn temp_path_for(target: &Path) -> PathBuf {
    let dir = target.parent().unwrap_or_else(|| Path::new("."));
    let name = target.file_name().and_then(|n| n.to_str()).unwrap_or("db");
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64)
        .unwrap_or(0);
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    dir.join(format!(
        ".{}.tmp-{}-{}-{}",
        name,
        std::process::id(),
        seq,
        nanos
    ))
}

/// Atomic write: exclusive temp file in the same directory, then rename over the target.
pub fn write_atomically(target: &Path, bytes: &[u8]) -> Result<(), String> {
    write_published(target, bytes).map(|_| ())
}

/// The file an atomic write put in place, as it was right before the rename (`None`: it could
/// not be looked at). From then on another program can write it, and its folder can have been
/// moved while it was written, so that the path names another file.
type Published = Option<WasmGeneration>;

/// `write_atomically`, answering what it put in place (`record_written`).
fn write_published(target: &Path, bytes: &[u8]) -> Result<Published, String> {
    write_atomically_to(target, &temp_path_for(target), bytes, None)
}

/// What an in-place save asks right before its rename, with the bytes flushed
/// (`write_over_database`): a refusal is the write's and leaves the target as it was; else the
/// recorded file, the only one the save may replace (`assert_replaces`).
type InPlace<'a> = &'a dyn Fn() -> Result<WasmGeneration, String>;

/// The last look of an in-place save, right before its rename: `entry` is the identity of what is at
/// the target's name in the folder the save writes in, looked up there, not by the path, and without
/// following a link. It has to be the `recorded` file's.
fn assert_replaces(target: &Path, entry: std::io::Result<(u64, u128)>, recorded: &WasmGeneration) -> Result<(), String> {
    match entry {
        Ok(entry) if entry == (recorded.dev, recorded.ino) => Ok(()),
        Ok(_) => Err(file_changed_error()),
        Err(e) => Err(unlooked_error(target, &e)),
    }
}

/// Where a test may act inside an atomic write, playing someone who can rename entries
/// in the folder: `Resolved` once the folder the write goes to is settled, `Written`
/// once the bytes are in the temp file and before its mode is set.
#[cfg(test)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum WriteStep {
    Resolved,
    Written,
}

#[cfg(test)]
type WriteHook = Box<dyn FnMut(WriteStep, &Path)>;

#[cfg(test)]
thread_local! {
    static WRITE_HOOK: std::cell::RefCell<Option<WriteHook>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn write_hook(step: WriteStep, tmp: &Path) {
    WRITE_HOOK.with(|hook| {
        if let Some(hook) = hook.borrow_mut().as_mut() {
            hook(step, tmp)
        }
    });
}

/// Runs `body` with `hook` called at each `WriteStep` of the atomic writes it makes on
/// this thread.
#[cfg(test)]
pub(crate) fn with_write_hook<R>(hook: impl FnMut(WriteStep, &Path) + 'static, body: impl FnOnce() -> R) -> R {
    WRITE_HOOK.with(|slot| *slot.borrow_mut() = Some(Box::new(hook)));
    let out = body();
    WRITE_HOOK.with(|slot| *slot.borrow_mut() = None);
    out
}

/// The atomic write itself, with the temp path injected so tests can plant a file
/// at the exact path we are about to use. `tmp` is in `target`'s folder.
///
/// The folder is opened once, and the temp file is made, given its mode and renamed
/// relative to that descriptor (`folder.rs`): someone who can rename the folder, or an
/// entry in it, cannot send a later step through a link swapped in after the open.
/// `in_place` is an in-place save's (`InPlace`): any other write replaces whatever is at the name.
#[cfg(unix)]
fn write_atomically_to(
    target: &Path,
    tmp: &Path,
    bytes: &[u8],
    in_place: Option<InPlace>,
) -> Result<Published, String> {
    let dir = target.parent().ok_or("target has no parent directory")?;
    let name = target.file_name().ok_or("target has no file name")?;
    let tmp_name = tmp
        .file_name()
        .filter(|_| tmp.parent() == Some(dir))
        .ok_or("the temp file must be in the target's folder")?;
    // A bare file name is in the current folder, as a path-based write took it.
    let dir = if dir.as_os_str().is_empty() { Path::new(".") } else { dir };
    // Worded as the path-based write's create failed for the same cause (a folder that
    // is gone or closed to this user).
    let folder =
        folder::Folder::open(dir).map_err(|e| format!("could not create temp file {}: {e}", tmp.display()))?;
    #[cfg(test)]
    write_hook(WriteStep::Resolved, tmp);
    // The file this write replaces, identified now: its mode is the one the new file
    // takes, never the mode of a file someone puts at the name meanwhile.
    let prior = folder::Prior::of(&folder, name);
    // O_CREAT|O_EXCL|O_NOFOLLOW fails with EEXIST if *anything* already exists at the
    // temp name, a dangling or redirected symlink included: that is what stops someone
    // with write access to this folder from planting a symlink and redirecting the
    // write onto another file. Over an existing file the temp file is the owner's alone
    // (0600, `Prior::creation_mode`) until it takes that file's group, access list and
    // mode, so no one the finished file would keep out can open it while the bytes go
    // in and keep reading through that handle afterwards; a new file starts at the
    // umask's mode, with the group and access entries its folder gives a new file,
    // which it keeps.
    let mode = prior.as_ref().map_or(0o666, folder::Prior::creation_mode);
    let mut file = folder
        .create_file(tmp_name, mode)
        .map_err(|e| format!("could not create temp file {}: {e}", tmp.display()))?;
    // Past this point the temp file is ours, so every failure has to remove it, and
    // only it: never a file someone else put at its name. It is identified through its
    // own descriptor when it is removed or renamed, never once when it is made: FAT32
    // and exFAT give an empty file a stand-in inode number and its own only once it
    // holds data (measured), so an identity taken before the write no longer names it.
    let cleanup = |file: &File, e: String| -> String {
        if let Ok(now) = folder::identity(file) {
            let _ = folder.remove_file_if(tmp_name, now);
        }
        e
    };
    file.write_all(bytes).map_err(|e| cleanup(&file, e.to_string()))?;
    #[cfg(test)]
    write_hook(WriteStep::Written, tmp);
    // Flush before the rename: otherwise a crash can leave the renamed file in place
    // but empty, which looks like a successful save of an empty database.
    file.sync_all().map_err(|e| cleanup(&file, e.to_string()))?;
    // A fresh temp file gets its mode from `creation_mode` above and its group and access
    // entries from the folder, so without this an overwrite would silently widen (or
    // narrow) access to an existing database. They go on through the temp file's own
    // descriptor, never by name, after the sync as 0.4.1 set the mode (see
    // `native::ExportStage::rename_into_place`). The replaced file is let go here, before
    // the rename: on NFS a file held open while it is renamed over stays behind as a
    // `.nfs` file until it is closed.
    if let Some(prior) = prior {
        prior.give_attributes_to(&folder, name, &file);
    }
    let made = folder::identity(&file)
        .map_err(|e| cleanup(&file, format!("could not examine temp file {}: {e}", tmp.display())))?;
    let written = file.metadata().ok().and_then(|meta| WasmGeneration::of_file(&file, &meta).ok());
    if let Some(ready) = in_place {
        ready()
            .and_then(|recorded| {
                // As `MetadataExt::dev` reads it: the device widened by sign extension on macOS.
                #[allow(clippy::unnecessary_cast)]
                let entry = folder.stat(name, false).map(|st| (st.st_dev as u64, u128::from(st.st_ino)));
                assert_replaces(target, entry, &recorded)
            })
            .map_err(|e| cleanup(&file, e))?;
    }
    folder.rename(tmp_name, made, &folder, name).map_err(|e| cleanup(&file, e.to_string()))?;
    // Best effort: flush the folder so the rename itself survives a crash.
    let _ = folder.sync();
    Ok(written)
}

/// Windows: holds the folder an in-place save writes in, sharing no deletion, as the pinned export
/// holds its own (`windows_security::hold_dest_folder`), and gives `target` and `tmp` as the system
/// resolves that folder from the handle. Until the handle is closed the folder keeps that path, and
/// no link is left on it. `None` for a network share, and for a folder that cannot be held or
/// has no such path (logged): the save goes by its path as given.
#[cfg(windows)]
fn hold_save_folder(target: &Path, tmp: &Path) -> Option<(File, PathBuf, PathBuf)> {
    let (dir, name, tmp_name) = (target.parent()?, target.file_name()?, tmp.file_name()?);
    let held = windows_security::hold_dest_folder(dir).and_then(|folder| {
        if windows_security::is_remote(&folder) {
            return Ok(None);
        }
        let at = windows_security::final_path(&folder)?;
        Ok(Some((folder, at.join(name), at.join(tmp_name))))
    });
    held.unwrap_or_else(|e| {
        eprintln!("[write] could not hold the folder of {}: {e}", target.display());
        None
    })
}

/// The atomic write itself, with the temp path injected so tests can plant a file
/// at the exact path we are about to use. `in_place` is an in-place save's (`InPlace`), which
/// writes in the folder it holds where it can (`hold_save_folder`).
#[cfg(not(unix))]
fn write_atomically_to(
    target: &Path,
    tmp: &Path,
    bytes: &[u8],
    in_place: Option<InPlace>,
) -> Result<Published, String> {
    let held = in_place.and_then(|_| hold_save_folder(target, tmp));
    let (target, tmp) = held.as_ref().map_or((target, tmp), |(_folder, target, tmp)| (target.as_path(), tmp.as_path()));
    let dir = target.parent().ok_or("target has no parent directory")?;
    #[cfg(test)]
    write_hook(WriteStep::Resolved, tmp);
    // `create_new` is CREATE_NEW, which fails if *anything* already exists at `tmp` —
    // including a symlink or a junction. This is what stops an attacker with write
    // access to this directory from planting a link and redirecting the write onto an
    // arbitrary file. `fs::write` would have followed it. Over an existing file the temp
    // file names this user alone until it takes that file's access list, so no one the
    // finished file keeps out can open it while the bytes go in.
    let over_a_file = fs::metadata(target).is_ok();
    let (mut file, private) = create_temp_file(tmp, over_a_file.then_some(target))?;
    // Past this point the temp file is ours, so every failure has to remove it.
    let cleanup = |e: String| -> String {
        let _ = fs::remove_file(tmp);
        e
    };
    file.write_all(bytes).map_err(|e| cleanup(e.to_string()))?;
    #[cfg(test)]
    write_hook(WriteStep::Written, tmp);
    // Flush before the rename: otherwise a crash can leave the renamed file in place
    // but empty, which looks like a successful save of an empty database.
    file.sync_all().map_err(|e| cleanup(e.to_string()))?;
    // Without this an overwrite would silently drop the target's read-only attribute
    // and access list. Both go through the open handle, never by name: a link swapped
    // in at `tmp` must not take them onto another file. After the sync, as 0.4.1 set
    // them.
    if let Ok(meta) = fs::metadata(target) {
        keep_access_list_of(target, &file, private).map_err(cleanup)?;
        let _ = file.set_permissions(meta.permissions());
    }
    drop(file);
    // Opened again for it: Windows settles a file's write time when the handle that wrote it
    // is closed.
    let written = WasmGeneration::of_path(tmp).ok();
    if let Some(ready) = in_place {
        ready().and_then(|recorded| assert_replaces(target, native::entry_identity(target), &recorded)).map_err(cleanup)?;
    }
    fs::rename(tmp, target).map_err(|e| cleanup(e.to_string()))?;
    // Best effort: fsync the directory so the rename itself survives a crash. Not
    // every platform or filesystem allows opening a directory for this, and a failure
    // here does not make the save wrong, so it is never fatal.
    if let Ok(dir_handle) = File::open(dir) {
        let _ = dir_handle.sync_all();
    }
    Ok(written)
}

/// Windows: makes the temp file of a write, exclusively, and says whether it is this
/// user's alone and can be given an access list. Over an existing file (`replaced`) it is
/// (`windows_security::create_new_private`), until it takes that file's list. A network
/// share that grants Change but not Full Control refuses any open that asks to set
/// permissions (WRITE_DAC), which that takes: there it is made as any new file is, with the
/// list its folder gives it, and only over a file whose own list is of that kind
/// (`own_list_refusal`).
#[cfg(windows)]
fn create_temp_file(tmp: &Path, replaced: Option<&Path>) -> Result<(File, bool), String> {
    let plain = || File::create_new(tmp);
    match replaced {
        Some(replaced) => {
            private_where_allowed(tmp, windows_security::create_new_private(tmp), || assert_no_list_of_its_own(replaced), plain)
        }
        None => plain().map(|file| (file, false)).map_err(|e| cannot_create_temp(tmp, e)),
    }
}

#[cfg(all(not(unix), not(windows)))]
fn create_temp_file(tmp: &Path, _replaced: Option<&Path>) -> Result<(File, bool), String> {
    File::create_new(tmp).map(|file| (file, false)).map_err(|e| cannot_create_temp(tmp, e))
}

#[cfg(any(not(unix), test))]
fn cannot_create_temp(tmp: &Path, e: std::io::Error) -> String {
    format!("could not create temp file {}: {e}", tmp.display())
}

/// The temp file at `tmp` as `private` made it, or where the system refused that access,
/// and `may_be_plain` allows it, as `plain` makes it; and whether it is the private one.
#[cfg(any(windows, test))]
fn private_where_allowed(
    tmp: &Path,
    private: std::io::Result<File>,
    may_be_plain: impl FnOnce() -> Result<(), String>,
    plain: impl FnOnce() -> std::io::Result<File>,
) -> Result<(File, bool), String> {
    const ERROR_ACCESS_DENIED: i32 = 5;
    match private {
        Ok(file) => return Ok((file, true)),
        Err(e) if e.raw_os_error() == Some(ERROR_ACCESS_DENIED) => may_be_plain()?,
        Err(e) => return Err(cannot_create_temp(tmp, e)),
    }
    plain().map(|file| (file, false)).map_err(|e| cannot_create_temp(tmp, e))
}

/// Whether a file made in its folder as any new file is gets the kind of access list this
/// one has: not `protected` from what its folder hands down, and every entry `inherited`.
/// Not a list with no entries, which lets no one in. No list at all (`None`) lets everyone
/// in, so there is nothing for a new file's to keep.
#[cfg(any(windows, test))]
fn folder_gives_its_list(protected: bool, inherited: Option<&[bool]>) -> bool {
    inherited.is_none_or(|entries| !protected && !entries.is_empty() && entries.iter().all(|&inherited| inherited))
}

/// An access list as `folder_gives_its_list` judges it (`windows_security::Dacl::inheritance`).
#[cfg(any(windows, test))]
type Inheritance = (bool, Option<Vec<bool>>);

/// Why the file `name`, whose access list was read as `list` (`None`: nothing is there),
/// must not be replaced where the new file can be given no list: the new one would let in
/// people the replaced file's own list keeps out.
#[cfg(any(windows, test))]
fn own_list_refusal(name: &str, list: std::io::Result<Option<Inheritance>>) -> Option<String> {
    let why = match list {
        Ok(None) => return None,
        Ok(Some((protected, inherited))) if folder_gives_its_list(protected, inherited.as_deref()) => return None,
        Ok(Some(_)) => format!("\"{name}\" has its own access permissions, and this location does not let SQLite Explorer keep them"),
        Err(e) => format!(
            "SQLite Explorer could not read the access permissions of \"{name}\" ({e}), and this location does not let it keep them"
        ),
    };
    Some(format!("{why}, so the file was not replaced. Save or export under a new name instead."))
}

#[cfg(windows)]
fn assert_no_list_of_its_own(replaced: &Path) -> Result<(), String> {
    let list = windows_security::Dacl::of(replaced).and_then(|dacl| dacl.map(|dacl| dacl.inheritance()).transpose());
    let name = replaced.file_name().unwrap_or_default().to_string_lossy();
    own_list_refusal(&name, list).map_or(Ok(()), Err)
}

/// Windows: gives the temp file open as `to` the access list of the file at `replaced`, if
/// one is there. One that can be given no list (not `private`: `create_temp_file`) keeps
/// its folder's, and the write is refused if the file there has a list of its own by now.
#[cfg(windows)]
fn keep_access_list_of(replaced: &Path, to: &File, private: bool) -> Result<(), String> {
    if !private {
        return assert_no_list_of_its_own(replaced);
    }
    give_access_list_of(replaced, to);
    Ok(())
}

#[cfg(all(not(unix), not(windows)))]
fn keep_access_list_of(_replaced: &Path, _to: &File, _private: bool) -> Result<(), String> {
    Ok(())
}

/// Windows: gives the file open as `to`, made this user's alone, the access list of the
/// file at `from`, which it replaces. A list that cannot be read or given is logged, and
/// `to` keeps the one it was made with.
#[cfg(windows)]
fn give_access_list_of(from: &Path, to: &File) {
    match windows_security::Dacl::of(from) {
        Ok(Some(dacl)) => {
            if let Err(e) = dacl.give_to(to) {
                eprintln!("[write] could not give the new file the access list of the file it replaces: {e}");
            }
        }
        Ok(None) => {}
        Err(e) => eprintln!("[write] could not read the access list of the file the new one replaces: {e}"),
    }
}

#[cfg(all(not(unix), not(windows)))]
fn give_access_list_of(_from: &Path, _to: &File) {}

/// Puts a staged export at dest (Windows): the file-shaped sibling of
/// `write_atomically`, for content already on disk that must not round-trip through
/// shell memory (`native::ExportStage` stages it in a folder of this user's own, which
/// no other account can open, so the staged file is opened and renamed by its path
/// there). Through one handle, held from the open to the rename, the staged file is
/// given the access list a file made in dest's folder gets (`new_file`, read when the
/// export began), or over an existing file that file's access list and read-only
/// attribute, and flushed; then it is renamed over dest, a link at dest's final
/// component REPLACED, never followed, and the folder flushed (best effort). On another
/// volume (`other_volume`, or a rename refused as one) it is copied into a file made in
/// dest's folder exclusively instead (`copy_into_place`), with nothing given to or
/// flushed of the staged file. Unix publishes through the folders' descriptors
/// (`native::ExportStage::publish`).
#[cfg(not(unix))]
pub(crate) fn publish_export(
    source: &Path,
    dest: &Path,
    new_file: Option<&NewFileList>,
    other_volume: bool,
) -> Result<(), String> {
    // The source must be the regular file whose write was just reported — refuse
    // symlinks and non-files, which also turns "success reply but no file" into a
    // clear error.
    let meta = fs::symlink_metadata(source)
        .map_err(|e| format!("no file to move at {}: {e}", source.display()))?;
    if !meta.file_type().is_file() {
        return Err(format!(
            "the file at {} is not a regular file; refusing to move it",
            source.display()
        ));
    }
    let file = open_staged(source).map_err(|e| format!("could not open {} to sync it: {e}", source.display()))?;
    let over_a_file = fs::metadata(dest).is_ok();
    let moved = !other_volume && {
        if over_a_file {
            give_access_list_of(dest, &file);
        } else {
            give_what_its_folder_gives(new_file, &file);
        }
        // Preserve an existing dest's attributes, exactly as `write_atomically` does for
        // its temp file, through the open handle rather than by name.
        let dest_permissions = fs::metadata(dest).ok().map(|meta| meta.permissions());
        if let Some(permissions) = &dest_permissions {
            let _ = file.set_permissions(permissions.clone());
        }
        // Flush the data before the rename — same rationale as `write_atomically`: a
        // crash right after the rename must not surface a torn file at dest.
        file.sync_all().map_err(|e| format!("could not sync {}: {e}", source.display()))?;
        match fs::rename(source, dest) {
            Ok(()) => true,
            Err(e) if e.raw_os_error() == Some(NOT_SAME_DEVICE) => {
                // The staged file stays in its folder, which is emptied by name.
                if let Some(mut permissions) = dest_permissions.filter(|permissions| permissions.readonly()) {
                    #[allow(clippy::permissions_set_readonly_false)]
                    permissions.set_readonly(false);
                    let _ = file.set_permissions(permissions);
                }
                false
            }
            Err(e) => return Err(format!("could not move the file into {}: {e}", dest.display())),
        }
    };
    if !moved {
        copy_into_place(&file, dest, over_a_file)?;
    }
    drop(file);
    if let Some(dir) = dest.parent() {
        if let Ok(dir_handle) = File::open(dir) {
            let _ = dir_handle.sync_all();
        }
    }
    Ok(())
}

/// Copies the staged export open as `from` into a file made exclusively in dest's
/// folder (over an existing file, this user's alone until it takes that file's access
/// list), gives it an existing dest's attributes through its handle, flushes it and
/// renames it over dest.
#[cfg(not(unix))]
fn copy_into_place(mut from: &File, dest: &Path, over_a_file: bool) -> Result<(), String> {
    use std::io::{Seek, SeekFrom};
    let tmp = temp_path_for(dest);
    let cleanup = |e: String| -> String {
        let _ = fs::remove_file(&tmp);
        e
    };
    let (mut file, private) = create_temp_file(&tmp, over_a_file.then_some(dest))?;
    from.seek(SeekFrom::Start(0))
        .and_then(|_| std::io::copy(&mut from, &mut file))
        .map_err(|e| cleanup(format!("could not copy the export into {}: {e}", tmp.display())))?;
    if let Ok(dest_meta) = fs::metadata(dest) {
        keep_access_list_of(dest, &file, private).map_err(cleanup)?;
        let _ = file.set_permissions(dest_meta.permissions());
    }
    file.sync_all().map_err(|e| cleanup(format!("could not sync {}: {e}", tmp.display())))?;
    drop(file);
    fs::rename(&tmp, dest).map_err(|e| cleanup(format!("could not move the file into {}: {e}", dest.display())))
}

/// `ERROR_NOT_SAME_DEVICE`: a move to another volume.
#[cfg(not(unix))]
const NOT_SAME_DEVICE: i32 = 17;

#[cfg(windows)]
fn open_staged(path: &Path) -> std::io::Result<File> {
    windows_security::open_staged(path)
}

#[cfg(all(not(unix), not(windows)))]
fn open_staged(path: &Path) -> std::io::Result<File> {
    fs::OpenOptions::new().read(true).write(true).open(path)
}

/// What a file made in dest's folder gets there, read when the export began
/// (`native::ExportStage`): Windows' access list.
#[cfg(windows)]
pub(crate) type NewFileList = windows_security::Dacl;

#[cfg(all(not(unix), not(windows)))]
pub(crate) struct NewFileList;

/// Windows: gives the file open as `file`, moved in from the staging folder, the access
/// list a file made in its new folder gets, in place of the list it brought along.
/// Logged when that cannot be done: it keeps the list it brought, which names this user
/// alone.
#[cfg(windows)]
fn give_what_its_folder_gives(list: Option<&NewFileList>, file: &File) {
    match list.map(|list| list.give_to(file)) {
        Some(Ok(())) => {}
        Some(Err(e)) => eprintln!("[write] could not give the export the access list its folder gives a new file: {e}"),
        None => eprintln!("[write] the access list dest's folder gives a new file was not read; the export keeps its own"),
    }
}

#[cfg(all(not(unix), not(windows)))]
fn give_what_its_folder_gives(_list: Option<&NewFileList>, _file: &File) {}

/// Runs one command's BLOCKING body on tokio's blocking pool and awaits it.
///
/// Every command in this shell blocks on something — a modal dialog, a
/// multi-gigabyte read or write, a process spawn plus handshake, a reap with a
/// grace period — and there are exactly three places such a body can run:
///
/// - the MAIN thread (a plain sync `#[tauri::command]` under `tauri://`).
///   Freezes every window and the menu bar, and deadlocks outright against a
///   blocking dialog.
/// - a WORKER of tauri's shared multi-thread tokio runtime, which is what
///   `#[tauri::command(async)]` on a sync body actually gives you. The pool is
///   `available_parallelism()` deep — 12 here, fewer than the 16 sidecars ONE
///   window may open — so enough concurrent slow bodies stop every command in
///   every window from being dispatched at all.
/// - tokio's dedicated BLOCKING pool, which exists for precisely this and
///   grows threads on demand instead of competing with the scheduler.
///
/// This is the third. The bodies that do not hand it everything are
/// `native_rpc` and `native_read_page`, whose wait is genuinely unbounded and
/// is therefore awaited rather than run anywhere (see `native::rpc_awaited`;
/// `native::page_awaited` hands its gate and identity stats to this first).
pub(crate) async fn blocking<T, F>(body: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    match tauri::async_runtime::spawn_blocking(body).await {
        Ok(result) => result,
        // Only reachable if the body panicked or the runtime is shutting down.
        // Surfaced, never swallowed: a command that silently resolved with
        // nothing would look to the page like a successful no-op.
        Err(e) => Err(format!(
            "ERR_SHELL_TASK_FAILED: the command's worker thread did not complete: {e}"
        )),
    }
}

/// Reads an allowlisted database file, refusing anything that is not a
/// REGULAR file.
///
/// Both halves matter and they are one mechanism:
///
/// - `O_NONBLOCK` on the open. Without it, `open(2)` on a FIFO with no writer
///   blocks forever, and so does a device node waiting on carrier. There is
///   no timeout, no signal, and nothing to interrupt it — the thread is gone
///   for the life of the process. With it, the open returns immediately for
///   every file type.
/// - `fstat` on the OPEN DESCRIPTOR, not a `stat` on the path. The type check
///   then describes exactly the object being read, so a picked file replaced
///   between the check and the open cannot turn a checked regular file into a
///   FIFO afterwards.
///
/// `O_NONBLOCK` is deliberately NOT `O_NOFOLLOW`: links are judged one level up. A
/// picked link is the real file's path by now (`real_file`), and one swapped in
/// after the pick is refused by reading the picked file where its route says it is
/// with no link followed on the way (`open_unlinked`).
fn regular_read_options() -> fs::OpenOptions {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Permit opening directories so the descriptor type check can reject
        // them explicitly, just as it does on Unix. No directory bytes are read.
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS);
    }
    options
}

/// Opens `path` (a canonical path: `PickedRoute::location`, `native::resolve_bound_path`)
/// to read, as `regular_read_options` does, but only if no link stands anywhere on the
/// way to it: `Ok(None)` when one does. So the descriptor is the file at that canonical
/// location now, whatever was swapped in since the location was worked out.
///
/// - macOS 11 and later: `O_NOFOLLOW_ANY`, the kernel refusing a link at any component.
///   An older kernel answers EINVAL for the flag (no native engine runs there: the pinned
///   runtime needs macOS 15).
/// - Linux 5.6 and later: `openat2` with `RESOLVE_NO_SYMLINKS` (`open_no_symlinks`).
///   Without it (an older kernel, a seccomp filter) `O_NOFOLLOW` refuses a link at the
///   file itself. Not the path the kernel gives for the descriptor: a case-insensitive
///   volume (vfat, exFAT, CIFS) can spell it as another lookup cached it, which would
///   refuse an ordinary file.
/// - Other Unix: `O_NOFOLLOW`, a link at the file itself refused.
/// - Windows: the path the volume gives for the handle (GetFinalPathNameByHandleW, the
///   call `fs::canonicalize` makes) must be `path` but for case (`reached_at`); a
///   junction or link on the way, the file's own included, would have changed it.
///
/// `write` opens it for writing as well, which changes nothing in it (`cannot_be_written`).
pub(crate) fn open_unlinked(path: &Path, write: bool) -> std::io::Result<Option<File>> {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let opened = fs::OpenOptions::new()
            .read(true)
            .write(write)
            .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW_ANY)
            .open(path);
        match opened {
            Ok(file) => Ok(Some(file)),
            Err(e) if e.raw_os_error() == Some(libc::ELOOP) => Ok(None),
            Err(e) if e.raw_os_error() == Some(libc::EINVAL) => regular_read_options().write(write).open(path).map(Some),
            Err(e) => Err(e),
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        use std::os::unix::fs::OpenOptionsExt;
        #[cfg(target_os = "linux")]
        {
            let access = if write { libc::O_RDWR } else { libc::O_RDONLY };
            match open_no_symlinks(path, access | libc::O_NONBLOCK) {
                Err(e) if matches!(e.raw_os_error(), Some(libc::ENOSYS) | Some(libc::EPERM)) => {}
                found => return found,
            }
        }
        let opened = fs::OpenOptions::new()
            .read(true)
            .write(write)
            .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW)
            .open(path);
        match opened {
            Ok(file) => Ok(Some(file)),
            Err(e) if e.raw_os_error() == Some(libc::ELOOP) => Ok(None),
            Err(e) => Err(e),
        }
    }
    #[cfg(windows)]
    {
        let file = regular_read_options().write(write).open(path)?;
        Ok(reached_at(&file, path)?.then_some(file))
    }
}

/// `open(path, flags)` with no symbolic link followed anywhere on `path`: `openat2`
/// with `RESOLVE_NO_SYMLINKS` (Linux 5.6). `Ok(None)` when a link stands on the way
/// (ELOOP). ENOSYS or EPERM: no `openat2` here (an older kernel, a seccomp filter);
/// the callers then open without it.
#[cfg(target_os = "linux")]
pub(crate) fn open_no_symlinks(path: &Path, flags: libc::c_int) -> std::io::Result<Option<File>> {
    use std::os::fd::FromRawFd;
    use std::os::unix::ffi::OsStrExt;
    let name = std::ffi::CString::new(path.as_os_str().as_bytes())
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "path holds a NUL"))?;
    // libc marks open_how non_exhaustive: zeroed, then the two fields this call sets.
    let mut how: libc::open_how = unsafe { std::mem::zeroed() };
    how.flags = (flags | libc::O_CLOEXEC) as u64;
    how.resolve = libc::RESOLVE_NO_SYMLINKS;
    // The name is NUL-terminated and `how` is as large as the size passed; both
    // outlive the call.
    let fd = unsafe {
        libc::syscall(
            libc::SYS_openat2,
            libc::AT_FDCWD,
            name.as_ptr(),
            &how as *const libc::open_how,
            std::mem::size_of::<libc::open_how>(),
        )
    };
    if fd < 0 {
        let error = std::io::Error::last_os_error();
        return if error.raw_os_error() == Some(libc::ELOOP) { Ok(None) } else { Err(error) };
    }
    // A descriptor the call just opened, which nothing else owns.
    Ok(Some(unsafe { File::from_raw_fd(fd as libc::c_int) }))
}

/// Whether the handle `file` is the file at `path` as the volume names it now
/// (GetFinalPathNameByHandleW), but for case: NTFS matches names without regard to
/// case and gives each as it stores it, so a folder renamed in case only is the same
/// route, while a junction or link on the way names another folder altogether.
#[cfg(windows)]
pub(crate) fn reached_at(file: &File, path: &Path) -> std::io::Result<bool> {
    let upper = |p: &Path| p.as_os_str().to_string_lossy().to_uppercase();
    Ok(upper(&windows_file_info::final_path(file)?) == upper(path))
}

fn read_regular_file(path: &Path) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let options = regular_read_options();
    let mut file = options.open(path).map_err(|e| e.to_string())?;
    let meta = file.metadata().map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err(format!(
            "{} is not a regular file; refusing to read it",
            path.display()
        ));
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    Ok(bytes)
}

/// The on-disk generation of a database file this window read into the WASM engine:
/// everything `stat` reports that an in-place write changes. The WASM engine holds a
/// SNAPSHOT of the bytes, so — unlike the native lane, whose identity pin deliberately
/// ignores size and mtime — ANY change to the file makes the snapshot stale, and writing
/// the snapshot back would silently discard whatever another writer put there. Recorded
/// by `read_database_bytes` (from the descriptor it read) and by the Save As adoption,
/// compared by `save_database` immediately before the write, re-recorded after it. Same
/// rule as the VS Code host's WASM save guard (atomicDatabaseWrite.ts `FileFingerprint`),
/// its exception included and widened: the times also move with no change to the bytes, the
/// change time on a change to the metadata alone (an extended attribute: LaunchServices
/// writes `com.apple.lastuseddate#PS` on each open it delivers, so Finder or `open` handing
/// the app a file it already holds; a permission; a Windows attribute bit), and both on a
/// CIFS mount up to a second after a save, when the client closes the saved file. So a
/// generation that differs in its times alone is still the recorded one when the file holds
/// the bytes the record's digest was taken of (`ContentDigest`, `holds_recorded_bytes`).
/// The bytes are compared as well where the generation is equal but its volume keeps
/// whole-second write times (FAT32: every 2 seconds) and the record was taken so soon after
/// the write that another could have been given the same time (`tick_open_at`).
/// The generation tells rewrites of the same size apart to one tick of the clock the volume
/// stamps times with (about 1 ms measured on a Linux guest, 10 ms on exFAT; APFS stamps
/// nanoseconds), as the VS Code host's fingerprint does.
///
/// One of a window's generation records (`WindowState::generations`): the generation,
/// and, when a read made it, the path as the page spelled it for that read. A Save, or
/// a Save As that adopts the path, records the generation it wrote with no spelling:
/// the bytes it describes are the ones the page sent, not ones a read handed it.
/// Each record also carries the digest of the bytes the page holds for it
/// (`ContentDigest`), which the file's are compared with when its generation alone does
/// not answer; none where a write left a file of another size.
///
/// Kept under the path as the page asked for it, in a read as in a write, and not under the
/// file that path leads to: a save asks with that same path, and finds what was read or written
/// under it wherever the path leads now (`assert_generation_current`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct GenerationRecord {
    generation: WasmGeneration,
    /// The canonical path of the file it describes.
    file: PathBuf,
    /// The folder that path had it in, where it could be told (`native::FolderMark`).
    folder: Option<native::FolderMark>,
    read_as: Option<String>,
    digest: Option<ContentDigest>,
    /// Whether another write could still be given this generation's write time when it was
    /// taken (`WasmGeneration::tick_open_at`), or the file at the path was not known to be as
    /// the save published it (`record_written`): an equal generation is then no proof.
    tick_open: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct WasmGeneration {
    dev: u64,
    ino: u128,
    len: u64,
    mtime: (i64, i64),
    ctime: (i64, i64),
}

impl WasmGeneration {
    fn of_file(_file: &File, meta: &fs::Metadata) -> Result<Self, String> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            Ok(Self {
                dev: meta.dev(),
                ino: meta.ino() as u128,
                len: meta.len(),
                mtime: (meta.mtime(), meta.mtime_nsec()),
                ctime: (meta.ctime(), meta.ctime_nsec()),
            })
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            let (dev, ino) = windows_file_info::identity(_file)?;
            let ctime = windows_file_info::change_time(_file)?;
            Ok(Self { dev, ino, len: meta.len(), mtime: (meta.last_write_time() as i64, 0), ctime: (ctime, 0) })
        }
    }

    /// `stat` on the path (following symlinks, like the read that recorded it).
    pub(crate) fn of_path(path: &Path) -> Result<Self, String> {
        Self::opened(path).map(|(_, generation)| generation).map_err(|e| e.to_string())
    }

    /// The path opened as the read opens it, with its descriptor's generation. What is there
    /// and is no regular file is `InvalidData`, which no failed open is.
    fn opened(path: &Path) -> std::io::Result<(File, Self)> {
        use std::io::{Error, ErrorKind};
        let file = regular_read_options().open(path)?;
        let meta = file.metadata()?;
        if !meta.is_file() {
            return Err(Error::new(ErrorKind::InvalidData, format!("{} is not a regular file", path.display())));
        }
        let generation = Self::of_file(&file, &meta).map_err(Error::other)?;
        Ok((file, generation))
    }

    /// The same file at the same size, whatever its times.
    fn same_but_times(&self, other: &Self) -> bool {
        (self.dev, self.ino, self.len) == (other.dev, other.ino, other.len)
    }

    /// The same file at the same size and write time, so not written since, whatever its
    /// change time: a rename and a change to the metadata alone move that one too.
    fn same_but_change_time(&self, other: &Self) -> bool {
        self.same_but_times(other) && self.mtime == other.mtime
    }

    /// Whether a write after `taken`, the moment before this generation was read, could be
    /// given the same write time: its time has no part below a second, as on a volume that
    /// keeps whole seconds or two (FAT32), and is not `COARSE_TICK` seconds old. A volume
    /// with finer times gives a file such a time only where a program set it (an archive's
    /// files), and hardly ever to one it has just written.
    fn tick_open_at(&self, taken: SystemTime) -> bool {
        #[cfg(unix)]
        let (written, below_a_second) = self.mtime;
        // 100 ns units since 1601.
        #[cfg(windows)]
        let (written, below_a_second) = (self.mtime.0.div_euclid(10_000_000) - 11_644_473_600, self.mtime.0.rem_euclid(10_000_000));
        let taken = taken.duration_since(UNIX_EPOCH).map_or(0, |since| since.as_secs() as i64);
        below_a_second == 0 && taken < written.saturating_add(COARSE_TICK)
    }
}

/// How old a whole-second write time must be before no later write can be given it, in
/// seconds: FAT32's two, and the rest for a file server whose clock is behind this
/// computer's.
const COARSE_TICK: i64 = 10;

/// A content digest's piece, and the most threads one digest takes.
const DIGEST_PIECE: usize = 1 << 20;
const DIGEST_THREADS: usize = 8;

/// The SHA-256 of the bytes a generation record describes, for a change to the times
/// alone: the VS Code host's `contentSha256` (atomicDatabaseWrite.ts
/// `captureDatabaseFileGeneration`), taken as it takes it, of the very bytes the read handed
/// the page or the save wrote, never of the file afterwards (a change to the metadata, or a
/// write within one tick of the file's clock, can come between). It hashes 1 MiB pieces on
/// up to `DIGEST_THREADS` threads, then the length and the pieces' digests: 2.7 ms for
/// 57 MiB on this M-series Mac where one SHA-256 pass takes 18 ms, and it runs in the read's
/// and the save's own blocking body.
pub(crate) type ContentDigest = [u8; 32];

fn content_digest(bytes: &[u8]) -> ContentDigest {
    let pieces: Vec<&[u8]> = bytes.chunks(DIGEST_PIECE).collect();
    let mut digests = vec![[0u8; 32]; pieces.len()];
    let threads = std::thread::available_parallelism().map_or(1, |n| n.get()).min(DIGEST_THREADS).min(pieces.len());
    let spread = threads > 1 && {
        let per = pieces.len().div_ceil(threads);
        std::thread::scope(|scope| {
            digests.chunks_mut(per).zip(pieces.chunks(per)).all(|(slots, work)| {
                std::thread::Builder::new().spawn_scoped(scope, move || hash_pieces(slots, work)).is_ok()
            })
        })
    };
    // No thread to be had: the same digest on this one.
    if !spread {
        hash_pieces(&mut digests, &pieces);
    }
    digest_of_pieces(bytes.len() as u64, &digests)
}

fn hash_pieces(slots: &mut [[u8; 32]], pieces: &[&[u8]]) {
    for (slot, piece) in slots.iter_mut().zip(pieces) {
        slot.copy_from_slice(ring::digest::digest(&ring::digest::SHA256, piece).as_ref());
    }
}

fn digest_of_pieces(len: u64, digests: &[[u8; 32]]) -> ContentDigest {
    let mut context = ring::digest::Context::new(&ring::digest::SHA256);
    context.update(&len.to_le_bytes());
    for digest in digests {
        context.update(digest);
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(context.finish().as_ref());
    out
}

#[cfg(test)]
thread_local! {
    /// Tests: how many files this thread has read for their digest, each a whole read.
    static FILES_DIGESTED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    /// Tests: called after each of them.
    static AFTER_DIGEST: std::cell::RefCell<Option<Box<dyn FnMut()>>> = const { std::cell::RefCell::new(None) };
}

/// `content_digest` of the file behind `file`, read from its start a piece at a time.
fn file_digest(file: &File) -> std::io::Result<ContentDigest> {
    let digest = read_digest(file);
    #[cfg(test)]
    {
        FILES_DIGESTED.with(|files| files.set(files.get() + 1));
        AFTER_DIGEST.with(|after| after.borrow_mut().iter_mut().for_each(|after| after()));
    }
    digest
}

fn read_digest(file: &File) -> std::io::Result<ContentDigest> {
    use std::io::{Read, Seek, SeekFrom};
    let mut reader = file;
    reader.seek(SeekFrom::Start(0))?;
    let mut piece = vec![0u8; DIGEST_PIECE];
    let mut digests = Vec::new();
    let mut len = 0u64;
    loop {
        let mut filled = 0;
        while filled < piece.len() {
            match reader.read(&mut piece[filled..]) {
                Ok(0) => break,
                Ok(n) => filled += n,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                Err(e) => return Err(e),
            }
        }
        if filled == 0 {
            break;
        }
        let mut digest = [0u8; 32];
        hash_pieces(std::slice::from_mut(&mut digest), &[&piece[..filled]]);
        digests.push(digest);
        len += filled as u64;
        if filled < piece.len() {
            break;
        }
    }
    Ok(digest_of_pieces(len, &digests))
}

/// Whether the descriptor still has `generation`, change time included.
fn still_generation(file: &File, generation: &WasmGeneration) -> bool {
    file.metadata()
        .ok()
        .and_then(|meta| WasmGeneration::of_file(file, &meta).ok())
        .is_some_and(|now| now == *generation)
}

/// The sentence the page shows (desktop-host.js strips the code): both remedies are
/// named because both are real on the desktop — Export writes the intact in-memory image
/// somewhere else, a refresh re-reads the file that moved on and gives up the edits, so it
/// comes second. The database stays open, without the Reload Database button of a retired one.
pub(crate) const FILE_CHANGED_SENTENCE: &str = "The database file changed on disk since it was opened or last saved. \
Your unsaved changes remain available. Use File > Export Database to save them to a different file, \
then File > Refresh From Disk to open the current file without them.";

fn file_changed_error() -> String {
    format!("ERR_FILE_CHANGED: {FILE_CHANGED_SENTENCE}")
}

/// What an in-place save that could not look at its file says of it, after why.
const UNCHECKED_BEFORE_SAVE: &str = "cannot check that the file is unchanged before writing over it. Your unsaved \
changes remain available: use File > Export Database to save them to a different file.";

/// Why an in-place save is refused when the look at the file it would replace failed with
/// `error`. Only a file gone from its name, or something else in its place, has changed. One
/// that another program opened sharing it with no one (Windows) is there, and that program's
/// hold is the reason. Of any other failure nobody knows, and it is said as that: a reload,
/// the way out of a changed file, would drop the edits for nothing.
fn unlooked_error(path: &Path, error: &std::io::Error) -> String {
    if says_gone(error) || error.kind() == std::io::ErrorKind::InvalidData {
        return file_changed_error();
    }
    // ERROR_SHARING_VIOLATION; the number is another error on Unix.
    if cfg!(windows) && error.raw_os_error() == Some(32) {
        return held_open_error(path);
    }
    let name = path.file_name().map_or_else(|| path.display().to_string(), |n| n.to_string_lossy().into_owned());
    format!("ERR_FILE_UNCHECKED: SQLite Explorer could not look at \"{name}\" ({error}), so it {UNCHECKED_BEFORE_SAVE}")
}

/// `error`, a failed look at the file at `path`, judged by the folder its record has it in
/// (`native::FolderMark::judge`); as it is where no record tells the folder.
fn judged(recorded: Option<&GenerationRecord>, path: &Path, error: std::io::Error) -> std::io::Error {
    match recorded.and_then(|recorded| Some((recorded.folder.as_ref()?, recorded.file.parent()?))) {
        Some((mark, folder)) => mark.judge(folder, path, error),
        None => error,
    }
}

/// Whether a failed look at a name says that nothing is there (`gone`).
pub(crate) fn says_gone(error: &std::io::Error) -> bool {
    gone(error.kind(), error.raw_os_error(), cfg!(windows))
}

/// Rust calls a network share that cannot be reached on Windows `NotFound` too
/// (ERROR_BAD_NETPATH, ERROR_BAD_NET_NAME; a drive that is not there as well), where nobody
/// knows about the file: only ERROR_FILE_NOT_FOUND and ERROR_PATH_NOT_FOUND say it is gone.
fn gone(kind: std::io::ErrorKind, code: Option<i32>, windows: bool) -> bool {
    kind == std::io::ErrorKind::NotFound && !(windows && code.is_some_and(|code| !matches!(code, 2 | 3)))
}

/// The refusal of an in-place save over a file another program has open on Windows.
fn held_open_error(path: &Path) -> String {
    let name = path.file_name().map_or_else(|| path.display().to_string(), |n| n.to_string_lossy().into_owned());
    format!(
        "ERR_DATABASE_LOCKED: Another program has \"{name}\" open, and Windows does not let an open file be \
         replaced, so it was not saved. Your unsaved changes remain available: save again once that program \
         has closed it, or use File > Export Database to save them to a different file."
    )
}

/// Reads an allowlisted DATABASE file for the WASM engine: `read_regular_file`'s open
/// discipline (`O_NONBLOCK`, `fstat` on the descriptor) plus the two things that lane
/// needs and the settings read does not — the configured `max_bytes` bound is checked
/// against the descriptor's size BEFORE the buffer exists (so the cap never means "read
/// it all, then refuse"; a file that grows past it during the read is caught by the
/// bounded read), and the descriptor's generation is returned so the caller can record
/// what the bytes describe.
/// (The commands run its two halves apart, behind their gate: `read_database`.)
#[cfg(test)]
fn read_regular_file_bounded(
    path: &Path,
    max_bytes: Option<u64>,
) -> Result<(Vec<u8>, WasmGeneration), String> {
    let (file, generation) = open_database_bounded(path, max_bytes)?;
    Ok((read_opened_bounded(&file, &generation, max_bytes)?, generation))
}

/// The descriptor half of `read_regular_file_bounded`: the open, the regular-file check
/// and the size bound on the descriptor, and the generation the read will describe.
fn open_database_bounded(path: &Path, max_bytes: Option<u64>) -> Result<(File, WasmGeneration), String> {
    let options = regular_read_options();
    let file = options.open(path).map_err(|e| e.to_string())?;
    bounded_descriptor(path, file, max_bytes)
}

/// `open_database_bounded` for a picked path whose route is known (`picked_location`):
/// the file is opened where the route says, with no link followed on the way
/// (`open_unlinked`), so a folder on the path, or the file, replaced by a link since the
/// pick is refused (`linked_since_picked`). The route's own spelling is looked up, so a
/// folder renamed in case only on a volume that ignores case is the same route.
fn open_database_at(
    path: &Path,
    location: &Path,
    max_bytes: Option<u64>,
    picked: Option<native::FileIdentity>,
) -> Result<(File, WasmGeneration), String> {
    let file = open_unlinked(location, false)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| linked_since_picked(path))?;
    let (file, generation) = bounded_descriptor(path, file, max_bytes)?;
    // `picked`: the file the route reached when it was recorded.
    let (now, links) = native::FileIdentity::of_open(path, &file)?;
    native::assert_not_relinked(path, picked, now, links)?;
    Ok((file, generation))
}

/// The checks `open_database_bounded` makes on the descriptor it opened.
fn bounded_descriptor(path: &Path, file: File, max_bytes: Option<u64>) -> Result<(File, WasmGeneration), String> {
    let meta = file.metadata().map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err(format!(
            "{} is not a regular file; refusing to read it",
            path.display()
        ));
    }
    assert_within_size_limit(meta.len(), max_bytes)?;
    let generation = WasmGeneration::of_file(&file, &meta)?;
    Ok((file, generation))
}

/// Where a test may act inside a database read, playing a program that writes the file:
/// `Read` once the bytes are in and before the file is looked at again, `Again` before each
/// further look at the file.
#[cfg(test)]
#[derive(Clone, Copy, Debug, PartialEq)]
enum ReadStep {
    Read,
    Again,
}

#[cfg(test)]
type ReadHook = Box<dyn FnMut(ReadStep)>;

#[cfg(test)]
thread_local! {
    static READ_HOOK: std::cell::RefCell<Option<ReadHook>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn read_hook(step: ReadStep) {
    READ_HOOK.with(|hook| hook.borrow_mut().iter_mut().for_each(|hook| hook(step)));
}

/// The bytes of a file `open_database_bounded` opened, still bounded by `max_bytes`.
fn read_opened_bounded(file: &File, generation: &WasmGeneration, max_bytes: Option<u64>) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let mut bytes = Vec::with_capacity(generation.len as usize);
    match max_bytes {
        Some(max) if max > 0 => {
            // One byte past the bound is the evidence the file grew under the read.
            file.take(max + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
            assert_within_size_limit(bytes.len() as u64, max_bytes)?;
        }
        _ => {
            (&*file).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
        }
    }
    Ok(bytes)
}

/// What `fs::canonicalize` answered for a path a guard is keyed by: the canonical path,
/// no file there at all (NotFound: whatever needs the file then fails on its own), or
/// the sentence the user is told when the volume would not say. The guards that key a
/// file by its canonical path (one editable copy per file, the WebAssembly save's
/// stale-image check) cannot hold for such a file, so it is refused, by name, rather
/// than let through unguarded. Some Windows volumes never answer (a RAM disk says
/// "Incorrect function"); on Unix a folder that cannot be searched stops it too.
pub(crate) enum Resolved {
    Canonical(PathBuf),
    Missing,
    Unresolvable(String),
}

pub(crate) fn resolved_for_guard(
    path: &Path,
    answer: std::io::Result<PathBuf>,
    entry: impl FnOnce() -> std::io::Result<bool>,
) -> Resolved {
    resolved_saying(
        path,
        answer,
        entry,
        "cannot guard it against being opened twice or saved over another program's changes. Open it \
         from another drive.",
    )
}

/// `resolved_for_guard`, whose refusal ends with `then`. `entry` looks the name up
/// without following it and says whether it is a link.
fn resolved_saying(
    path: &Path,
    answer: std::io::Result<PathBuf>,
    entry: impl FnOnce() -> std::io::Result<bool>,
    then: &str,
) -> Resolved {
    // `canonicalize` can answer NotFound for a name that is there: for a link whose
    // target is gone (Unix and Windows), and on Windows wherever
    // GetFinalPathNameByHandleW cannot name the volume with a drive letter. (Measured
    // on Windows 11 26200: a volume mounted in a folder on C: canonicalizes fine, as
    // \\?\C:\mount\x.db.) So only a name that is not there at all is missing; a
    // link is said to point to nothing only when its target is gone too (the
    // `entry` lookup checks both); anything else is "cannot resolve".
    let missing = |e: &std::io::Error| e.kind() == std::io::ErrorKind::NotFound;
    match answer {
        Ok(canonical) => Resolved::Canonical(canonical),
        Err(e) if missing(&e) => match entry() {
            Err(gone) if missing(&gone) => Resolved::Missing,
            Ok(true) => Resolved::Unresolvable(format!(
                "ERR_FILE_MISSING: \"{}\" is a link to a file that no longer exists.",
                path.file_name().map_or_else(|| path.display().to_string(), |n| n.to_string_lossy().into_owned())
            )),
            Ok(false) | Err(_) => Resolved::Unresolvable(unresolvable_sentence(path, &e, then)),
        },
        Err(e) => Resolved::Unresolvable(unresolvable_sentence(path, &e, then)),
    }
}

/// Whether `path` is a link, looked up without following it.
fn is_link(path: &Path) -> std::io::Result<bool> {
    fs::symlink_metadata(path).map(|meta| meta.file_type().is_symlink())
}

/// Whether `path` is a link whose target is gone: a link, looked up without
/// following it, that a lookup following it reports as not there. Not one to a
/// share that cannot be reached, where nobody knows (`says_gone`).
fn is_dangling_link(path: &Path) -> std::io::Result<bool> {
    Ok(is_link(path)? && fs::metadata(path).is_err_and(|e| says_gone(&e)))
}

/// `resolved_for_guard` for `path` as it is on disk now.
pub(crate) fn resolve_for_guard(path: &Path) -> Resolved {
    resolved_for_guard(path, fs::canonicalize(path), || is_dangling_link(path))
}

/// `resolved_for_guard`'s refusal for `path`, with what follows from it.
fn unresolvable_sentence(path: &Path, error: &std::io::Error, then: &str) -> String {
    let name = path.file_name().map_or_else(|| path.display().to_string(), |n| n.to_string_lossy().into_owned());
    format!("ERR_FILE_UNRESOLVABLE: SQLite Explorer cannot resolve the location of \"{name}\" ({error}), so it {then}")
}

/// A path as a person reads it. On Windows `canonicalize` gives the verbatim
/// form (`\\?\C:\…`, `\\?\UNC\server\share\…`), and the recents store keeps
/// it; Explorer never shows that prefix, so a message does not either.
fn path_for_people(path: &Path) -> String {
    let text = path.display().to_string();
    if cfg!(windows) {
        strip_verbatim(&text)
    } else {
        text
    }
}

/// `text` without a verbatim prefix that has a plain spelling: a drive path or
/// a UNC path. Anything else (`\\?\Volume{…}\`) has none and is left alone.
fn strip_verbatim(text: &str) -> String {
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        let drive = rest.as_bytes();
        if drive.len() >= 2 && drive[0].is_ascii_alphabetic() && drive[1] == b':' {
            return rest.to_string();
        }
    }
    text.to_string()
}

/// A file dialog for `window`, the one that asked. On Windows the panel is
/// owned by it: unowned, it came up at the screen's top-left corner and could
/// fall behind the app (measured on a Windows test machine). On Linux the chooser is
/// transient for and modal to it (`gtk_dialog::choose_file`): rfd's GTK chooser
/// has no parent at all. On macOS it stays as it was: a parented panel becomes
/// a sheet.
pub(crate) fn file_dialog<'a>(app: &'a AppHandle, window: &'a tauri::Window) -> FileDialog<'a> {
    FileDialog { app, window, title: None, filter: None, file_name: None }
}

/// What a file dialog asks for: built by `file_dialog`, shown by its blocking calls.
pub(crate) struct FileDialog<'a> {
    app: &'a AppHandle,
    window: &'a tauri::Window,
    title: Option<&'a str>,
    filter: Option<(&'a str, &'a [&'a str])>,
    file_name: Option<&'a str>,
}

impl<'a> FileDialog<'a> {
    pub(crate) fn set_title(mut self, title: &'a str) -> Self {
        self.title = Some(title);
        self
    }

    pub(crate) fn add_filter(mut self, name: &'a str, extensions: &'a [&'a str]) -> Self {
        self.filter = Some((name, extensions));
        self
    }

    pub(crate) fn set_file_name(mut self, name: &'a str) -> Self {
        self.file_name = Some(name);
        self
    }

    /// The file the user picked to open, or `None` if they cancelled.
    pub(crate) fn blocking_pick_file(self) -> Result<Option<PathBuf>, String> {
        self.show(false)
    }

    /// Where the user chose to save, or `None` if they cancelled.
    pub(crate) fn blocking_save_file(self) -> Result<Option<PathBuf>, String> {
        self.show(true)
    }

    #[cfg(target_os = "linux")]
    fn show(self, save: bool) -> Result<Option<PathBuf>, String> {
        let _ = self.app;
        let action = if save { gtk_dialog::FileAction::Save } else { gtk_dialog::FileAction::Open };
        gtk_dialog::choose_file(self.window, action, self.title, self.filter, self.file_name)
    }

    #[cfg(not(target_os = "linux"))]
    fn show(self, save: bool) -> Result<Option<PathBuf>, String> {
        let mut dialog = self.app.dialog().file();
        #[cfg(windows)]
        {
            dialog = dialog.set_parent(self.window);
        }
        #[cfg(not(windows))]
        let _ = self.window;
        if let Some(title) = self.title {
            dialog = dialog.set_title(title);
        }
        if let Some((name, extensions)) = self.filter {
            dialog = dialog.add_filter(name, extensions);
        }
        if let Some(name) = self.file_name {
            dialog = dialog.set_file_name(name);
        }
        let picked = if save { dialog.blocking_save_file() } else { dialog.blocking_pick_file() };
        picked.map(|picked| picked.into_path().map_err(|e| e.to_string())).transpose()
    }
}

/// How many refusals one message spells out: a drop or a selection of many files would
/// otherwise make it taller than the screen.
const TOLD_AT_ONCE: usize = 8;

/// The text a person reads for one or more refusals: each without the code prefix,
/// which is for pages, not people.
fn for_people(sentences: &[String]) -> String {
    let mut told = sentences
        .iter()
        .take(TOLD_AT_ONCE)
        .map(|sentence| sentence.strip_prefix("ERR_").and_then(|s| s.split_once(": ")).map_or(sentence.as_str(), |(_, rest)| rest))
        .collect::<Vec<_>>()
        .join("\n\n");
    if sentences.len() > TOLD_AT_ONCE {
        told.push_str(&format!("\n\nAnd {} more.", sentences.len() - TOLD_AT_ONCE));
    }
    told
}

/// Tells the user, without blocking, about files that were not opened or are not
/// guarded where no page can say it (a launch before any page exists, a push the
/// page sends in the background), on window `parent`.
fn tell_user(app: &AppHandle, parent: Option<&str>, title: &str, sentences: &[String]) {
    inform(app, parent, title, for_people(sentences), tauri_plugin_dialog::MessageDialogKind::Warning);
}

/// Shows a message with only an OK button, attached to window `parent`: its
/// sheet on macOS, a box it owns on Windows, a dialog transient for it on Linux
/// (`answer_on`). Unattached, rfd hands a macOS message to UserNotificationCenter,
/// which the keyboard never reaches and which outlives the app. With no window
/// left to attach to, that is the fallback. Returns at once: the dialog waits on
/// a thread of its own in the blocking form, which is the shape the unsaved-
/// changes prompts use (`confirm_then_close`), since a caller may be on the main
/// thread.
fn inform(
    app: &AppHandle,
    parent: Option<&str>,
    title: &str,
    message: String,
    kind: tauri_plugin_dialog::MessageDialogKind,
) {
    let window = parent.and_then(|label| app.get_webview_window(label));
    let app = app.clone();
    let title = title.to_string();
    std::thread::spawn(move || {
        let attached = window.as_ref().map(|window| window.as_ref().window());
        let warning = kind == tauri_plugin_dialog::MessageDialogKind::Warning;
        answer_on(attached.as_ref(), &title, &message, warning, None, || {
            let mut dialog = app.dialog().message(message.clone()).title(title.clone()).kind(kind);
            if let Some(window) = &window {
                dialog = dialog.parent(window);
            }
            dialog.blocking_show()
        });
    });
}

/// Asks on `window` and waits for the answer: `true` only for the OK button.
/// On Linux the dialog is the shell's own GTK one (`gtk_dialog`), transient for
/// the window, because rfd's GTK backend attaches nothing there; everywhere
/// else, and on Linux when that one cannot be shown, `rfd_dialog` asks, attached
/// as it attaches. Blocks: called off the main thread only.
fn answer_on(
    window: Option<&tauri::Window>,
    title: &str,
    message: &str,
    warning: bool,
    buttons: Option<(&str, &str)>,
    rfd_dialog: impl FnOnce() -> bool,
) -> bool {
    #[cfg(target_os = "linux")]
    if let Some(window) = window {
        match gtk_dialog::ask(window.app_handle(), Some(window), title, message, warning, buttons, gtk_dialog::Return::Ok) {
            Ok(answer) => return answer,
            Err(e) => eprintln!(
                "could not show \"{title}\" on window {}: {e}; asking unattached",
                window.label()
            ),
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = (window, title, message, warning, buttons);
    rfd_dialog()
}

/// The buttons of an unsaved-changes question, Cancel first: the first one is what Return
/// presses on Windows. On macOS AppKit gives a first button named Cancel Escape and no
/// button Return.
#[cfg(not(target_os = "linux"))]
fn discard_buttons(discard: &str) -> rfd::MessageButtons {
    rfd::MessageButtons::OkCancelCustom("Cancel".into(), discard.into())
}

/// Whether `answer` is a press of the button named `discard`. Escape, a closed dialog and
/// one that could not be shown are rfd's plain `Cancel`.
#[cfg(not(target_os = "linux"))]
fn is_discard(answer: &rfd::MessageDialogResult, discard: &str) -> bool {
    matches!(answer, rfd::MessageDialogResult::Custom(pressed) if pressed == discard)
}

/// Asks on `window` whether unsaved changes may go: `true` only when the button named
/// `discard` was pressed, so no other answer and no failure loses work. Asked of rfd
/// itself, not through the dialog plugin, which answers Escape and a failed dialog as the
/// second button, here the one that discards. On Linux rfd's own answer is the same for
/// both, so the shell's GTK dialog asks there, again without the window if it cannot be
/// attached. Blocks: called off the main thread only.
fn agrees_to_discard(app: &AppHandle, window: Option<&tauri::Window>, text: &str, discard: &str) -> bool {
    const TITLE: &str = "Unsaved Changes";
    #[cfg(target_os = "linux")]
    let agreed = {
        let ask = |on: Option<&tauri::Window>| {
            gtk_dialog::ask(app, on, TITLE, text, true, Some((discard, "Cancel")), gtk_dialog::Return::Cancel)
        };
        match (window, ask(window)) {
            (Some(window), Err(e)) => {
                eprintln!("could not show \"{TITLE}\" on window {}: {e}; asking unattached", window.label());
                ask(None)
            }
            (_, answer) => answer,
        }
    };
    #[cfg(not(target_os = "linux"))]
    let agreed = {
        let (answer, answered) = std::sync::mpsc::channel();
        let (window, text, buttons) = (window.cloned(), text.to_string(), discard_buttons(discard));
        // The dialog is made on the main thread and waited for on another, as the plugin does.
        let asked = app.run_on_main_thread(move || {
            let mut dialog = rfd::AsyncMessageDialog::new()
                .set_title(TITLE)
                .set_description(text)
                .set_level(rfd::MessageLevel::Warning)
                .set_buttons(buttons);
            if let Some(window) = &window {
                dialog = dialog.set_parent(window);
            }
            let shown = dialog.show();
            std::thread::spawn(move || {
                let _ = answer.send(tauri::async_runtime::block_on(shown));
            });
        });
        asked
            .map_err(|e| e.to_string())
            .and_then(|()| answered.recv().map_err(|e| e.to_string()))
            .map(|answer| is_discard(&answer, discard))
    };
    agreed.unwrap_or_else(|e| {
        eprintln!("could not ask about unsaved changes, keeping them: {e}");
        false
    })
}

/// A record of `generation` with no digest of its bytes: a change to its times alone
/// refuses.
#[cfg(test)]
fn record_generation(state: &WindowState, path: &Path, generation: Option<WasmGeneration>) {
    record(state, path, path, |file, folder| {
        generation.map(|generation| GenerationRecord { generation, file, folder, read_as: None, digest: None, tick_open: false })
    });
}

/// Records what this window's own write left at `path` (a Save, a Save As that adopts
/// it): the generation there now, as no read's, and the digest of the bytes it wrote. A file
/// the stat cannot describe (another program has it already) is recorded as the write
/// `published` it, to be checked by its bytes, and where the earlier record has it when the
/// path cannot be resolved (its drive was pulled out right after); without either the record
/// goes, and the next in-place save fails closed. A file that is not as the write `published` it (another program wrote it since the
/// rename; the folder moved while it was written, and another file took its path; a volume
/// that gives a file a new number or moves its times) counts only while it holds those bytes.
fn record_written(state: &WindowState, path: &Path, written: &[u8], published: Published) {
    let taken = SystemTime::now();
    let there = WasmGeneration::of_path(path).ok();
    record(state, path, path, |file, folder| {
        there.or(published).map(|generation| GenerationRecord {
            generation,
            file,
            folder,
            read_as: None,
            digest: (generation.len == written.len() as u64).then(|| content_digest(written)),
            tick_open: there.is_none()
                || generation.tick_open_at(taken)
                || !published.is_some_and(|file| file.same_but_change_time(&generation)),
        })
    });
}

/// Records what this window's WebAssembly read of `path` took from the file it opened, at
/// `opened`: its generation, the path exactly as the page asked for it (`requested`), which
/// `database_unchanged` answers for and nothing else does, and the digest of the bytes it
/// handed the page. `taken` is from before the generation was read.
fn record_read(
    state: &WindowState,
    path: &Path,
    opened: &Path,
    requested: &str,
    generation: WasmGeneration,
    taken: SystemTime,
    bytes: &[u8],
) {
    record(state, path, opened, |file, folder| {
        Some(GenerationRecord {
            generation,
            file,
            folder,
            read_as: Some(requested.to_string()),
            digest: Some(content_digest(bytes)),
            tick_open: generation.tick_open_at(taken),
        })
    });
}

/// Whether the file at `path`, whose generation is `current`, is still what `recorded`, its
/// record, describes: at the recorded generation, unless another write could have been
/// given it too (`GenerationRecord::tick_open`), or else by its bytes
/// (`holds_recorded_bytes`). A volume with times finer than a second reads no bytes for a
/// file nothing touched. An error is a file that could not be read for it, which says nothing
/// about its bytes.
fn still_recorded(
    state: &WindowState,
    path: &Path,
    recorded: &GenerationRecord,
    current: &WasmGeneration,
) -> std::io::Result<bool> {
    Ok((*current == recorded.generation && !recorded.tick_open) || holds_recorded_bytes(state, path, recorded)?)
}

/// How often `holds_recorded_bytes` reads a file whose times move while it is read.
const RECORDED_BYTES_READS: usize = 4;

/// The VS Code host's rule for a change time that moved alone
/// (atomicDatabaseWrite.ts `assertDatabaseFileGenerationCurrent`), here for either time:
/// the file at `path` is still `recorded`'s when it is the same file, at the same
/// size, and its bytes hash to the record's digest, through one descriptor whose generation
/// held around the hash and which the path still names after it. Writing over it then loses
/// nothing: it holds what the page read or saved. Times that moved while it was read (a
/// CIFS client closing the file a save wrote) are read again, at most
/// `RECORDED_BYTES_READS` times in all. The record then takes the generation the file has
/// now, so the next check is the exact comparison; only the record that was checked, and
/// `false` if it was replaced meanwhile. Called with the record lock released: the hash
/// reads the whole file.
fn holds_recorded_bytes(state: &WindowState, path: &Path, recorded: &GenerationRecord) -> std::io::Result<bool> {
    let Some(expected) = recorded.digest else {
        return Ok(false);
    };
    for _ in 0..RECORDED_BYTES_READS {
        let taken = SystemTime::now();
        let (file, now) = WasmGeneration::opened(path)?;
        if !now.same_but_times(&recorded.generation) || file_digest(&file)? != expected {
            return Ok(false);
        }
        if !still_generation(&file, &now) || WasmGeneration::opened(path)?.1 != now {
            continue;
        }
        let mut generations = state.generations.lock().unwrap();
        return Ok(match generations.get_mut(path) {
            Some(entry) if entry == recorded => {
                entry.generation = now;
                entry.tick_open = now.tick_open_at(taken);
                true
            }
            _ => false,
        });
    }
    Ok(false)
}

/// Puts what `entry` makes for the file `at` leads to in place of `path`'s record. That file
/// is now the one read or written last under this spelling: its records under others are no
/// longer a read's answer (`GenerationRecord::read_as`), and hold for a save as before.
/// With the folder the file is in now; where the path cannot be resolved, both as the record
/// that is there has them.
fn record(
    state: &WindowState,
    path: &Path,
    at: &Path,
    entry: impl FnOnce(PathBuf, Option<native::FolderMark>) -> Option<GenerationRecord>,
) {
    let (file, folder) = match fs::canonicalize(at) {
        Ok(file) => {
            let folder = file.parent().and_then(|folder| native::FolderMark::look(folder).ok());
            (file, folder)
        }
        Err(e) => match state.generations.lock().unwrap().remove(path) {
            Some(earlier) => (earlier.file, earlier.folder),
            // The next in-place save then says why it is refused (`assert_generation_current`).
            None => {
                eprintln!("no generation recorded for {}: {e}", path.display());
                return;
            }
        },
    };
    let entry = entry(file.clone(), folder);
    let mut generations = state.generations.lock().unwrap();
    generations.values_mut().filter(|other| other.file == file).for_each(|other| other.read_as = None);
    match entry {
        Some(entry) => generations.insert(path.to_path_buf(), entry),
        None => generations.remove(path),
    };
}

/// The stale-image guard of an in-place WASM save: refuses unless `path` leads to the file it
/// led to when this window last read or wrote it under that spelling, and that file is exactly
/// the generation it was then, or has only its times moved and still the same bytes
/// (`still_recorded`). So a save never replaces another file, one that another database of this
/// window was read from included. Runs in the same blocking body as the write that follows it,
/// so check and rename share one turn.
fn assert_generation_current(state: &WindowState, path: &Path) -> Result<(), String> {
    recorded_generation(state, path).map(|_| ())
}

/// `assert_generation_current`, answering the recorded file, which the rename that follows has to
/// find in the folder it writes in (`assert_replaces`).
fn recorded_generation(state: &WindowState, path: &Path) -> Result<WasmGeneration, String> {
    let recorded = state.generations.lock().unwrap().get(path).cloned();
    // A file gone from its name has changed; one whose location the volume will not
    // give is not known to have, and is said as that.
    let canonical = match fs::canonicalize(path) {
        Ok(canonical) => canonical,
        // Gone from its name, or the link there now points to nothing: gone only while the
        // folder that had it is there (a drive pulled out takes that along).
        Err(e) if says_gone(&e) && is_link(path).unwrap_or_else(|e| says_gone(&e)) => {
            return Err(unlooked_error(path, &judged(recorded.as_ref(), path, e)))
        }
        // Reached mid-session (the read refuses such a file), with edits in hand.
        Err(e) => {
            return Err(unresolvable_sentence(path, &e, UNCHECKED_BEFORE_SAVE))
        }
    };
    let Some(recorded) = recorded else {
        // No record means this window never read the file (or the record was dropped
        // after an unverifiable write): an in-place save cannot prove it is unchanged.
        return Err(
            "ERR_FILE_CHANGED: This window has no recorded on-disk generation for the database file, \
             so an in-place save cannot prove the file is unchanged. Use File > Export Database to save \
             your changes to a different file, then File > Refresh From Disk to open the file without them."
                .to_string(),
        );
    };
    let unchanged = recorded.file == canonical
        && WasmGeneration::opened(path)
            .and_then(|(_, current)| still_recorded(state, path, &recorded, &current))
            .map_err(|e| unlooked_error(path, &judged(Some(&recorded), path, e)))?;
    if unchanged { Ok(recorded.generation) } else { Err(file_changed_error()) }
}

/// Reads an import source as UTF-8 text, refusing before it allocates anything
/// larger than `cap` bytes.
///
/// Same open discipline as `read_regular_file` (`O_NONBLOCK`, `fstat` on the
/// descriptor — a FIFO or a directory planted at the picked path is refused, never
/// waited on), plus the two checks that make this a TEXT read: the size is taken
/// from the open descriptor and compared BEFORE the buffer exists, and the read is
/// bounded to `cap + 1` so a file that grows between the `fstat` and the read is
/// caught (the extra byte is the evidence) instead of silently truncated. The bytes
/// are validated as UTF-8 here, so the page never receives text the shell has not
/// checked; a CSV in another encoding is a clear refusal, not mojibake.
fn read_text_bounded(path: &Path, cap: u64) -> Result<Vec<u8>, String> {
    let options = regular_read_options();
    let file = options.open(path).map_err(|e| e.to_string())?;
    let meta = file.metadata().map_err(|e| e.to_string())?;
    read_import_snapshot(file, path, meta, cap)
}

fn read_import_snapshot(mut file: File, path: &Path, meta: fs::Metadata, cap: u64) -> Result<Vec<u8>, String> {
    use std::io::Read;
    if !meta.is_file() {
        return Err(format!(
            "{} is not a regular file; refusing to read it",
            path.display()
        ));
    }
    if meta.len() > cap {
        return Err(format!(
            "{} is {} bytes; the import limit is {} bytes ({} MiB). Split the file into smaller imports.",
            path.display(),
            meta.len(),
            cap,
            cap / (1024 * 1024)
        ));
    }
    let before = WasmGeneration::of_file(&file, &meta)?;
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    (&mut file).take(cap + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > cap {
        return Err(format!(
            "{} grew past the {} byte import limit while it was being read; retry the import",
            path.display(),
            cap
        ));
    }
    // Compare the descriptor we actually read. Reopening the path here could
    // silently follow a different symlink target or replacement file.
    let after = file.metadata().map_err(|e| e.to_string())?;
    if bytes.len() as u64 != meta.len()
        || before != WasmGeneration::of_file(&file, &after)?
    {
        return Err(format!("{} changed while reading; retry the import", path.display()));
    }
    if std::str::from_utf8(&bytes).is_err() {
        return Err(format!(
            "{} is not valid UTF-8; save it as UTF-8 and retry the import",
            path.display()
        ));
    }
    Ok(bytes)
}

// See `blocking` for why every command here is an `async fn` whose body is
// handed straight to the blocking pool.
#[tauri::command]
async fn pick_database(app: AppHandle, window: tauri::Window) -> Result<Option<PickedFile>, String> {
    // The window's spare starts while the dialog is up (`expect_open`). Its state is
    // looked up, never made: a window already gone gets none.
    let state = app.state::<Windows>().states.lock().unwrap().get(window.label()).cloned();
    if let Some(state) = state {
        expect_open(&app, state);
    }
    crate::blocking(move || {
        let Some(path) = file_dialog(&app, &window)
            .add_filter("SQLite Database", &DB_EXTENSIONS)
            .blocking_pick_file()?
        else {
            return Ok(None);
        };
        let (path, picked) = keep_picked(&app.state::<SessionAllowlist>(), &path)?;
        list_picked(&app, &path);
        Ok(Some(picked))
    })
    .await
}

/// Puts the database file the user picked in a dialog into Open Recent, from the blocking pool.
/// set_menu is main-thread-only on macOS, so the menu is made again there; `add_recents` itself is
/// just a mutex update and a hand-over to the writer.
fn list_picked(app: &AppHandle, path: &PathBuf) {
    if !add_recents(app, std::slice::from_ref(path)) {
        return;
    }
    let app_for_menu = app.clone();
    if let Err(e) = app.run_on_main_thread(move || rebuild_menu(&app_for_menu)) {
        eprintln!("could not schedule an Open Recent menu rebuild: {e}");
    }
}

/// What the Open dialog handed over, kept: the file (`real_file`) granted to the session, and
/// what the page is told of it. A refusal keeps nothing.
fn keep_picked(allowlist: &SessionAllowlist, picked: &Path) -> Result<(PathBuf, PickedFile), String> {
    // GTK's and Windows' dialogs hand over a link as it is, macOS's the file it leads to.
    let path = real_file(picked)?;
    let size = fs::metadata(&path).map_err(|e| e.to_string())?.len();
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("database.db").to_string();
    allowlist.add_picked(path.clone());
    let picked = PickedFile { path: path.to_string_lossy().into_owned(), name, size };
    Ok((path, picked))
}

/// The IMPORT pick: a native open dialog filtered to CSV/JSON. Mirrors `pick_database`
/// in shape and differs in exactly the three ways `ImportSourceAllowlist` documents —
/// the path joins the IMPORT list (read-only), never the session allowlist, and never
/// the recents. The result carries the picked path back to the page, which hands it
/// to `read_import_text` verbatim; that path is the only thing the page ever names.
#[tauri::command]
async fn pick_import_source(app: AppHandle, window: tauri::Window) -> Result<Option<PickedFile>, String> {
    crate::blocking(move || {
        let Some(path) = file_dialog(&app, &window)
            .set_title("Choose a CSV or JSON file to import (64 MiB maximum)")
            .add_filter("CSV or JSON", &IMPORT_EXTENSIONS)
            .blocking_pick_file()?
        else {
            return Ok(None);
        };
        let meta = fs::metadata(&path).map_err(|e| e.to_string())?;
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("import.csv")
            .to_string();
        app.state::<ImportSourceAllowlist>()
            .0
            .lock()
            .unwrap()
            .insert(path.clone());
        Ok(Some(PickedFile {
            path: path.to_string_lossy().into_owned(),
            name,
            size: meta.len(),
        }))
    })
    .await
}

/// Reads an import source the dialog returned this session, as UTF-8 text (raw
/// bytes on the wire, decoded by `bridge.js`), at most `IMPORT_MAX_BYTES`. The
/// path is webview-supplied, so the import allowlist is the whole authority: a path
/// the import dialog never produced — including every database the user has open —
/// is refused before the filesystem is touched. On the blocking pool like every
/// other file read here (see `blocking`).
#[tauri::command]
async fn read_import_text(app: AppHandle, path: String) -> Result<tauri::ipc::Response, String> {
    let bytes = crate::blocking(move || {
        let path = PathBuf::from(path);
        assert_import_allowlisted(&app.state::<ImportSourceAllowlist>(), &path)?;
        read_text_bounded(&path, IMPORT_MAX_BYTES)
    })
    .await?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// SQLite's rollback-journal header magic. A journal whose header holds it is
/// a write in progress, or one a crash interrupted; PERSIST zeroes the header
/// and TRUNCATE empties the file when a transaction ends.
const JOURNAL_MAGIC: [u8; 8] = [0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7];
/// A WAL file's own header: what follows it are frames, committed changes.
const WAL_HEADER_BYTES: u64 = 32;

/// A log SQLite would read as part of a database file on its next open.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LogBeside {
    /// A `-wal` holding frames.
    Wal,
    /// A connection in another process holds the file in WAL mode, whatever
    /// its `-wal` holds now: its next write goes into that log.
    LiveWal,
    /// A `-journal` whose header still carries the magic.
    Journal,
}

/// The log beside `path` that SQLite would apply to it on its next open: a `-wal`
/// holding frames, a connection in another process holding the file in WAL mode, or a
/// rollback journal whose header still carries the magic (a write in progress, or one a
/// crash interrupted). A WAL header alone, a TRUNCATE journal (empty) and a PERSIST
/// journal (header zeroed) are not logs. A WAL whose frames were all checkpointed still
/// counts: while another connection has the file open the WAL keeps them, and that
/// connection's next write goes on into the same `-wal`, so a new image written beside
/// it would be read mixed with those pages. A TRUNCATE checkpoint empties the `-wal` of
/// a connection that stays open, so its lock on the `-shm` is what shows it, or, in
/// EXCLUSIVE locking mode, which keeps no `-shm`, its EXCLUSIVE lock on the file itself.
///
/// SQLite names the logs after the path it names the file by. On Unix that resolves
/// links (unixFullPathname), so they are looked for beside the canonical path, or beside
/// the canonical folder for a file not yet created: a leftover log applies to whatever
/// file is created under its name. On Windows it does not (`absolute_location`), so a
/// read through a link looks beside the link and beside its target
/// (`windows_read_log_locations`).
///
/// Only a name that does not exist means no log. Anything there that cannot be looked
/// at, where SQLite would read it, is an `Err`: what it holds is unknown.
pub(crate) fn log_beside(path: &Path) -> Result<Option<LogBeside>, LogUnchecked> {
    #[cfg(windows)]
    let files = match absolute_location(path)? {
        Some(given) => windows_read_log_locations(
            given,
            fs::symlink_metadata(path).map(|meta| meta.file_type().is_symlink()),
            || fs::canonicalize(path),
        )?,
        None => Vec::new(),
    };
    #[cfg(unix)]
    let files: Vec<PathBuf> = match fs::canonicalize(path) {
        Ok(canonical) => Some(canonical),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => beside_canonical_folder(path)?,
        Err(error) => return Err(LogUnchecked::of(path, error)),
    }
    .into_iter()
    .collect();
    for file in files {
        if let Some(log) = log_beside_at(&file, MainFile::Follow)? {
            return Ok(Some(log));
        }
    }
    Ok(None)
}

/// Where a read on Windows looks for a database's logs: beside `given` (its absolute
/// path), where SQLite opened by that path names them, and, when its final component
/// is a link (`final_link`), beside the link's target (`target`) as well, where a
/// program that opened the target by its own name keeps them; the read takes the
/// target's bytes either way. Only a final-component link changes the logs' names:
/// through a linked folder they are the same files. Nothing at the path is no link,
/// and a dangling link has no target's logs to read with it; any other failure to
/// look is unchecked.
#[cfg(any(windows, test))]
fn windows_read_log_locations(
    given: PathBuf,
    final_link: std::io::Result<bool>,
    target: impl FnOnce() -> std::io::Result<PathBuf>,
) -> Result<Vec<PathBuf>, LogUnchecked> {
    let not_found = |e: &std::io::Error| e.kind() == std::io::ErrorKind::NotFound;
    match final_link {
        Ok(false) => Ok(vec![given]),
        Err(e) if not_found(&e) => Ok(vec![given]),
        Err(error) => Err(LogUnchecked::of(&given, error)),
        Ok(true) => match target() {
            Ok(target) => Ok(vec![given, target]),
            Err(e) if not_found(&e) => Ok(vec![given]),
            Err(error) => Err(LogUnchecked::of(&given, error)),
        },
    }
}

/// `log_beside` for a file about to be written over: the write replaces a link at the
/// name rather than follow it, so the new file's logs are the ones beside the name, and
/// a link there is not the file whose lock is probed.
pub(crate) fn log_beside_destination(path: &Path) -> Result<Option<LogBeside>, LogUnchecked> {
    #[cfg(windows)]
    let file = absolute_location(path)?;
    #[cfg(unix)]
    let file = beside_canonical_folder(path)?;
    match file {
        Some(file) => log_beside_at(&file, MainFile::NoFollow),
        None => Ok(None),
    }
}

/// Where SQLite on Windows names `path`'s logs: its absolute path as given.
/// winFullPathname is GetFullPathNameW, which resolves no link and does not touch the
/// volume, and so is `std::path::absolute` there. `fs::canonicalize` is not: it fails
/// outright on some volumes (`Incorrect function` on RAM disks, rust-lang/rust#74327).
/// Built for tests on every platform, where `absolute` likewise resolves nothing.
#[cfg(any(windows, test))]
fn absolute_location(path: &Path) -> Result<Option<PathBuf>, LogUnchecked> {
    if path.file_name().is_none() {
        return Ok(None);
    }
    std::path::absolute(path).map(Some).map_err(|error| LogUnchecked::of(path, error))
}

/// A file beside a database (or its folder) that SQLite would read with it and that
/// could not be looked at: its name, never its path, and why.
#[derive(Debug)]
pub(crate) struct LogUnchecked {
    name: String,
    error: std::io::Error,
}

impl LogUnchecked {
    fn of(path: &Path, error: std::io::Error) -> Self {
        let name = path.file_name().map_or_else(|| path.display().to_string(), |n| n.to_string_lossy().into_owned());
        Self { name, error }
    }
}

impl std::fmt::Display for LogUnchecked {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "\"{}\": {}", self.name, self.error)
    }
}

/// How `log_beside_at` opens the main file for its lock probe.
#[derive(Clone, Copy)]
enum MainFile {
    /// A read's path: the open follows a link, as SQLite's does (on Unix the path is
    /// already canonical).
    Follow,
    /// A destination: the write replaces a link at the name, so a link there is
    /// skipped (O_NOFOLLOW, or FILE_FLAG_OPEN_REPARSE_POINT on Windows).
    NoFollow,
}

/// `path`'s name in its canonical folder. A folder that does not exist holds no log,
/// and no file can be made in it; any other failure to resolve it is an `Err`.
#[cfg(unix)]
fn beside_canonical_folder(path: &Path) -> Result<Option<PathBuf>, LogUnchecked> {
    let folder = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let Some(name) = path.file_name() else { return Ok(None) };
    match fs::canonicalize(folder) {
        Ok(canonical) => Ok(Some(canonical.join(name))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(LogUnchecked::of(folder, error)),
    }
}

/// What a name beside (or of) a database holds, from an open made without blocking and
/// judged by its descriptor: a FIFO or device swapped in at a log's name must not park
/// the command.
enum AtName {
    /// Nothing, or something other than a regular file (a FIFO or a device is not a log).
    Nothing,
    Opened(File, u64),
    /// A regular file this process cannot open: its length (`stat` needs no read
    /// permission) and the open's error.
    Unopenable(u64, std::io::Error),
}

fn at_name(path: &Path, opened: std::io::Result<File>) -> std::io::Result<AtName> {
    match opened {
        Ok(file) => {
            let meta = file.metadata()?;
            Ok(if meta.is_file() { AtName::Opened(file, meta.len()) } else { AtName::Nothing })
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(AtName::Nothing),
        Err(e) => match fs::metadata(path) {
            Ok(meta) if meta.is_file() => Ok(AtName::Unopenable(meta.len(), e)),
            Ok(_) => Ok(AtName::Nothing),
            Err(gone) if gone.kind() == std::io::ErrorKind::NotFound => Ok(AtName::Nothing),
            Err(_) => Err(e),
        },
    }
}

fn log_beside_at(file: &Path, main_file: MainFile) -> Result<Option<LogBeside>, LogUnchecked> {
    use std::io::Read;
    let Some(name) = file.file_name().map(|n| n.to_string_lossy().into_owned()) else { return Ok(None) };
    let sibling = |suffix: &str| file.with_file_name(format!("{name}{suffix}"));
    let look = |suffix: &str| {
        let path = sibling(suffix);
        at_name(&path, regular_read_options().open(&path)).map_err(|e| LogUnchecked::of(&path, e))
    };
    let wal = look("-wal")?;
    if matches!(wal, AtName::Opened(_, len) if len > WAL_HEADER_BYTES) {
        return Ok(Some(LogBeside::Wal));
    }
    let shm = look("-shm")?;
    if let AtName::Opened(shm, _) = &shm {
        if wal_connection_holds(shm) {
            return Ok(Some(LogBeside::LiveWal));
        }
    }
    // A connection in EXCLUSIVE locking mode keeps its wal-index in its own memory: no
    // -shm lock to see, and its -wal can be empty, or not yet created. It holds SQLite's
    // EXCLUSIVE lock on the file for as long as it is open, which a rollback-mode
    // connection in EXCLUSIVE mode holds too; the header tells them apart, and that
    // one's file is whole between its transactions, so it can be read. A save asks more
    // (`write_lock_refusal`).
    let main = match main_file {
        MainFile::Follow => at_name(file, regular_read_options().open(file)),
        MainFile::NoFollow => {
            let mut options = regular_read_options();
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT};
                options.custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
            }
            // A link opens as the link (Windows) or not at all (ELOOP): either way
            // it is not a regular file, and nothing is probed.
            match options.open(file) {
                #[cfg(unix)]
                Err(e) if e.raw_os_error() == Some(libc::ELOOP) => Ok(AtName::Nothing),
                opened => at_name(file, opened),
            }
        }
    }
    .map_err(|e| LogUnchecked::of(file, e))?;
    // Whether the header says rollback mode; a file with no header is not known to be.
    let mut rollback = false;
    match main {
        AtName::Opened(mut main, _) => {
            rollback = rollback_header(&mut main);
            if exclusive_lock_held(&main) && !rollback {
                return Ok(Some(LogBeside::LiveWal));
            }
        }
        // Its lock cannot be probed.
        AtName::Unopenable(_, error) => return Err(LogUnchecked { name, error }),
        AtName::Nothing => {}
    }
    // A log this process cannot open is one SQLite cannot open either, and SQLite then
    // refuses the database wherever it would read that log: a -wal that is not empty, or
    // any -wal under a WAL header; a -shm whenever it reads the file in WAL mode (a WAL
    // header, or a -wal that is not empty); a -journal that is not empty. An empty -wal
    // or -journal under a rollback header, and a -shm there beside no -wal with anything
    // in it, it ignores (measured with sqlite3 3.54.1, read-write and read-only). Those
    // pass; the rest are refused as unchecked, as is any of them beside a name with no
    // file yet, whose header is unknown.
    let wal_len = match &wal {
        AtName::Nothing => 0,
        AtName::Opened(_, len) | AtName::Unopenable(len, _) => *len,
    };
    if let AtName::Unopenable(len, error) = wal {
        if len > 0 || !rollback {
            return Err(LogUnchecked { name: format!("{name}-wal"), error });
        }
    }
    if let AtName::Unopenable(_, error) = shm {
        if wal_len > 0 || !rollback {
            return Err(LogUnchecked { name: format!("{name}-shm"), error });
        }
    }
    match look("-journal")? {
        AtName::Opened(mut journal, len) if len >= JOURNAL_MAGIC.len() as u64 => {
            let mut header = [0u8; 8];
            let live = journal
                .read_exact(&mut header)
                .map(|()| header == JOURNAL_MAGIC)
                // An unreadable journal is not known to be finished.
                .unwrap_or(true);
            if live {
                return Ok(Some(LogBeside::Journal));
            }
        }
        AtName::Unopenable(len, error) if len > 0 => {
            return Err(LogUnchecked { name: format!("{name}-journal"), error });
        }
        _ => {}
    }
    Ok(None)
}

/// The byte of a `-shm` file every WAL-mode connection keeps a shared lock on for as
/// long as it is open (SQLite's DMS lock, `UNIX_SHM_DMS` / `WIN_SHM_DMS`: 120 + 8).
const SHM_DMS_LOCK_BYTE: u64 = 128;

/// Whether a connection in another process has the database open in WAL mode: it
/// holds a shared lock on the `-shm` file's DMS byte. A `-shm` left after the last
/// connection closed holds no lock.
#[cfg(unix)]
fn wal_connection_holds(shm: &File) -> bool {
    use std::os::unix::io::AsRawFd;
    // SAFETY: `flock` is plain data, and F_GETLK only fills it in; it takes no lock.
    let mut probe: libc::flock = unsafe { std::mem::zeroed() };
    probe.l_type = libc::F_WRLCK as _;
    probe.l_whence = libc::SEEK_SET as _;
    probe.l_start = SHM_DMS_LOCK_BYTE as _;
    probe.l_len = 1;
    // SAFETY: a valid descriptor and a valid flock for the call's duration.
    let rc = unsafe { libc::fcntl(shm.as_raw_fd(), libc::F_GETLK, &mut probe) };
    // A volume that cannot answer lock queries cannot host a WAL database either:
    // SQLite needs these locks to run one.
    rc == 0 && probe.l_type != libc::F_UNLCK as libc::c_short
}

/// ERROR_LOCK_VIOLATION, Windows' error for a byte-range lock that conflicts with one
/// another handle holds (pinned to windows-sys below; that a LOCKFILE_FAIL_IMMEDIATELY
/// try reports exactly this code is not stated on the LockFileEx page and was not
/// observed on a Windows host here).
#[cfg(any(windows, test))]
const ERROR_LOCK_VIOLATION_CODE: u32 = 33;
#[cfg(windows)]
const _: () = assert!(ERROR_LOCK_VIOLATION_CODE == windows_sys::Win32::Foundation::ERROR_LOCK_VIOLATION);

/// Whether a failed LockFileEx try (LOCKFILE_FAIL_IMMEDIATELY, synchronous handle)
/// means another handle holds a conflicting lock. Only a lock violation does. Any other
/// failure means this volume could not take the lock at all, and the probes read it as
/// the Unix arm reads a failed F_GETLK: a volume that cannot lock cannot host a live
/// SQLite connection either, which needs these same locks. ERROR_IO_PENDING is not a
/// conflict here: LockFileEx reports it only for an asynchronous handle without
/// LOCKFILE_FAIL_IMMEDIATELY, and the probes use neither.
#[cfg(any(windows, test))]
fn lock_try_failure_means_held(error: u32) -> bool {
    error == ERROR_LOCK_VIOLATION_CODE
}

/// `lock_try_failure_means_held` for the error the failed try just left, read before
/// anything else can overwrite it. A failure that is not a conflict is logged: it turns
/// the probe into "no lock held", which must not happen silently.
#[cfg(windows)]
fn failed_lock_try_is_held(what: &str) -> bool {
    let error = std::io::Error::last_os_error();
    let code = error.raw_os_error().unwrap_or(0) as u32;
    if lock_try_failure_means_held(code) {
        return true;
    }
    eprintln!("[log-check] LockFileEx on {what} failed without a lock conflict ({error}); read as no lock held");
    false
}

/// Windows has no lock query, so this tries the exclusive lock a connection itself
/// tries when it opens the `-shm` (and releases it at once): it fails exactly while
/// another connection holds its shared lock.
#[cfg(windows)]
fn wal_connection_holds(shm: &File) -> bool {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        LockFileEx, UnlockFileEx, LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY,
    };
    use windows_sys::Win32::System::IO::OVERLAPPED;
    let handle = shm.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE;
    // SAFETY: OVERLAPPED is plain data; only its offset is set.
    let mut at: OVERLAPPED = unsafe { std::mem::zeroed() };
    at.Anonymous.Anonymous.Offset = SHM_DMS_LOCK_BYTE as u32;
    // SAFETY: a valid handle and OVERLAPPED for the calls' duration.
    unsafe {
        if LockFileEx(handle, LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &mut at) != 0 {
            UnlockFileEx(handle, 0, 1, 0, &mut at);
            false
        } else {
            failed_lock_try_is_held("a -shm DMS byte")
        }
    }
}

/// SQLite's lock bytes in a database file, the same in its Unix and Windows VFS: after
/// PENDING_BYTE (1 GiB) and RESERVED_BYTE, the SHARED_SIZE bytes from SHARED_FIRST. A
/// reader holds a shared lock over that range; the EXCLUSIVE lock is an exclusive one
/// over it. A connection locks RESERVED_BYTE exclusively from a transaction's first write
/// to its end.
#[cfg(unix)]
const PENDING_BYTE: u64 = 0x4000_0000;
#[cfg(windows)]
const RESERVED_BYTE: u64 = 0x4000_0001;
const SHARED_FIRST: u64 = 0x4000_0002;
const SHARED_SIZE: u64 = 510;

/// Whether a connection in another process holds the database's EXCLUSIVE lock. Asked
/// with F_GETLK for a READ lock over the shared range, which only a write lock
/// conflicts with, so readers' shared locks never answer; it takes no lock.
#[cfg(unix)]
fn exclusive_lock_held(main: &File) -> bool {
    write_locked(main, SHARED_FIRST, SHARED_SIZE)
}

/// Whether a connection in another process is writing the database, or keeps it locked
/// to write: any write lock on SQLite's lock bytes (RESERVED from a transaction's first
/// write, PENDING, EXCLUSIVE). Readers lock those bytes for reading alone.
#[cfg(unix)]
fn write_lock_held(main: &File) -> bool {
    write_locked(main, PENDING_BYTE, SHARED_FIRST + SHARED_SIZE - PENDING_BYTE)
}

#[cfg(unix)]
fn write_locked(main: &File, first: u64, len: u64) -> bool {
    use std::os::unix::io::AsRawFd;
    // SAFETY: `flock` is plain data, and F_GETLK only fills it in; it takes no lock.
    let mut probe: libc::flock = unsafe { std::mem::zeroed() };
    probe.l_type = libc::F_RDLCK as _;
    probe.l_whence = libc::SEEK_SET as _;
    probe.l_start = first as _;
    probe.l_len = len as _;
    // SAFETY: a valid descriptor and a valid flock for the call's duration.
    let rc = unsafe { libc::fcntl(main.as_raw_fd(), libc::F_GETLK, &mut probe) };
    rc == 0 && probe.l_type != libc::F_UNLCK as libc::c_short
}

/// Windows has no lock query, so this tries a SHARED lock over the range, which only
/// another handle's exclusive lock refuses, and releases it at once. Readers never
/// refuse it. It is not quite a reader to a writer, though: a SQLite reader takes the
/// PENDING byte before its shared lock and this probe does not, so a writer already
/// holding PENDING while it waits for readers to leave can see the probe as one more,
/// transient reader, and its EXCLUSIVE try then fails once and its busy handler retries.
#[cfg(windows)]
fn exclusive_lock_held(main: &File) -> bool {
    shared_lock_refused(main, SHARED_FIRST, SHARED_SIZE, "a database's shared lock range")
}

/// Whether a connection in another process is writing the database, or keeps it locked to
/// write. The PENDING byte is left out: a reader takes it exclusively here for a moment
/// as it starts, and a writer that holds it holds RESERVED or the shared range as well.
#[cfg(windows)]
fn write_lock_held(main: &File) -> bool {
    shared_lock_refused(main, RESERVED_BYTE, 1, "a database's RESERVED byte") || exclusive_lock_held(main)
}

#[cfg(windows)]
fn shared_lock_refused(main: &File, first: u64, len: u64, what: &str) -> bool {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{LockFileEx, UnlockFileEx, LOCKFILE_FAIL_IMMEDIATELY};
    use windows_sys::Win32::System::IO::OVERLAPPED;
    let handle = main.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE;
    // SAFETY: OVERLAPPED is plain data; only its offset is set.
    let mut at: OVERLAPPED = unsafe { std::mem::zeroed() };
    at.Anonymous.Anonymous.Offset = first as u32;
    at.Anonymous.Anonymous.OffsetHigh = (first >> 32) as u32;
    // SAFETY: a valid handle and OVERLAPPED for the calls' duration.
    unsafe {
        if LockFileEx(handle, LOCKFILE_FAIL_IMMEDIATELY, 0, len as u32, 0, &mut at) != 0 {
            UnlockFileEx(handle, 0, len as u32, 0, &mut at);
            false
        } else {
            failed_lock_try_is_held(what)
        }
    }
}

/// Whether the database header says rollback-journal mode: the file format's write and
/// read versions (bytes 18 and 19) are both 1, where WAL mode makes them 2. A header
/// that cannot be read is not known to be rollback.
fn rollback_header(main: &mut File) -> bool {
    use std::io::Read;
    let mut header = [0u8; 20];
    main.read_exact(&mut header).is_ok() && header[18] == 1 && header[19] == 1
}

/// Why the WebAssembly engine must not take a copy of `path`, or write one back over
/// it, now. It reads and saves the main file's bytes only, so with a log beside the file
/// it would show a state no SQLite connection sees, and a Save would put an image under
/// a log SQLite then applies to it. The advice cannot be "use the native engine": this
/// lane is also where an open lands when the native engine could not serve the file.
pub(crate) fn snapshot_refusal(path: &Path) -> Option<String> {
    let name = path.file_name().map_or_else(|| path.display().to_string(), |n| n.to_string_lossy().into_owned());
    let log = match log_beside(path) {
        Ok(log) => log?,
        Err(unchecked) => {
            return Some(format!(
                "ERR_DATABASE_LOG_UNCHECKED: SQLite Explorer could not check \"{name}\" for a log SQLite \
                 would read with it ({unchecked}). The WebAssembly engine reads and saves only the file \
                 itself, so it does not go ahead without knowing. Make what is named there readable, or close \
                 the program that holds it, and try again."
            ))
        }
    };
    Some(match log {
        LogBeside::Wal => format!(
            "ERR_DATABASE_HAS_WAL: \"{name}\" has a -wal file holding frames beside it: a program has it \
             open in WAL mode, or one closed without folding that log into the file. The WebAssembly \
             engine reads and saves only the file itself, which cannot be combined with the log. Close \
             the program that has it open and try again; if none does, opening the file once with the \
             native engine or the sqlite3 tool folds the log in."
        ),
        LogBeside::LiveWal => format!(
            "ERR_DATABASE_HAS_WAL: \"{name}\" is open in WAL mode in another program. The WebAssembly \
             engine reads and saves only the file itself, and that program's next writes go into a log a \
             saved file would be read with. Close the program that has it open and try again."
        ),
        LogBeside::Journal => format!(
            "ERR_DATABASE_HAS_JOURNAL: \"{name}\" has a rollback journal beside it: a program is writing \
             it, or a write was interrupted. The WebAssembly engine reads and saves only the file itself \
             and cannot apply the journal. Close the program that is writing it and try again; if none is, \
             opening the file once with the native engine or the sqlite3 tool rolls the interrupted write back."
        ),
    })
}

/// Why an in-place WebAssembly save must not replace the file at `path` now: another
/// program is in a transaction that writes it, or keeps it locked to write
/// (`PRAGMA locking_mode=EXCLUSIVE`). The save puts a new file at the name, and what such
/// a program wrote and goes on to write is in the file that was there: its COMMIT succeeds
/// and nobody finds the rows. A volume that answers no lock query cannot run such a
/// connection (`wal_connection_holds`).
fn write_lock_refusal(state: &WindowState, path: &Path) -> Option<String> {
    let name = path.file_name().map_or_else(|| path.display().to_string(), |n| n.to_string_lossy().into_owned());
    match regular_read_options().open(path) {
        Ok(main) => write_lock_held(&main).then(|| {
            format!(
                "ERR_DATABASE_LOCKED: Another program is writing \"{name}\" or keeps it locked, so it was not saved: \
                 what that program writes would be lost. Your unsaved changes remain available: save again once it \
                 has finished, or use File > Export Database to save them to a different file."
            )
        }),
        Err(e) => {
            let recorded = state.generations.lock().unwrap().get(path).cloned();
            Some(unlooked_error(path, &judged(recorded.as_ref(), path, e)))
        }
    }
}

/// The write of an in-place WebAssembly save. The last look at what other programs do with
/// the file is right before the rename, not only before the image is written and flushed,
/// which can take seconds. First the log beside the file: a program that opened a WAL-mode
/// database meanwhile keeps its rows there, holds no lock on the file itself and leaves the
/// file as it was. Then the lock of a program that is writing, then the generation again,
/// for one that wrote to the file and committed. These go by the path; that the recorded file is
/// the one at the name in the folder written in is `assert_replaces`'s, after them.
fn write_over_database(state: &WindowState, path: &Path, bytes: &[u8]) -> Result<Published, String> {
    let ready = || match snapshot_refusal(path).or_else(|| write_lock_refusal(state, path)) {
        Some(refusal) => Err(refusal),
        None => recorded_generation(state, path),
    };
    write_atomically_to(path, &temp_path_for(path), bytes, Some(&ready))
    .map_err(|error| in_place_write_error(path, error))
}

/// What a failed in-place write is reported as: a refusal in words as it is, and on Windows
/// the bare "Access is denied" of a rename over a file another program has open, even only
/// to read it, as the reason and the way out.
fn in_place_write_error(path: &Path, error: String) -> String {
    #[cfg(windows)]
    if !error.starts_with("ERR_") && windows_security::held_open(path) {
        return held_open_error(path);
    }
    #[cfg(not(windows))]
    let _ = path;
    error
}

/// The WASM lane's open/refresh read. `max_bytes` is the page's configured maxFileSize
/// (0/absent = unlimited), refused on the open descriptor BEFORE any allocation — the
/// same bound `native_open` applies before spawning. The generation of the descriptor
/// read is recorded for this window so `save_database` can refuse a stale write-back.
#[tauri::command]
async fn read_database_bytes(
    app: AppHandle,
    window: tauri::Window,
    path: String,
    max_bytes: Option<u64>,
) -> Result<tauri::ipc::Response, String> {
    let label = window.label().to_string();
    let state = window_state(&window.state::<Windows>(), &label);
    // Everything here — both gates included — goes to the blocking pool: the
    // cross-window guard resolves the path (`realpath`) and the read itself
    // is unbounded, and neither belongs on the main thread or on one of
    // tauri's shared runtime workers.
    let bytes = crate::blocking(move || {
        read_database(&app.state::<SessionAllowlist>(), &app.state::<OpenFiles>(), &state, &label, &path, max_bytes)
    })
    .await?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// The WASM lane's in-place save. Besides the allowlist, the write is refused
/// (`ERR_FILE_CHANGED`) unless the file is still the generation this window last read or
/// wrote there, or differs from it in its times alone with the same bytes — see
/// `WasmGeneration`; and while another program is writing the file
/// (`write_over_database`). The native lane never comes here: its saves are the
/// sidecar's own COMMIT, guarded by the identity pin in native.rs.
#[tauri::command]
async fn save_database(
    app: AppHandle,
    window: tauri::Window,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected raw byte body".into());
    };
    let state = window_state(&window.state::<Windows>(), window.label());
    let path = request
        .headers()
        .get("x-target-path")
        .and_then(|v| v.to_str().ok())
        .ok_or("missing x-target-path header")?;
    let path: String = urlencoding_decode(path)?;
    let path = PathBuf::from(path);
    assert_allowlisted(&app.state::<SessionAllowlist>(), &path)?;
    // The body has to be owned to cross onto the blocking pool, and
    // `ipc::Request` only lends it. One copy of an image the page already
    // holds in full is the price of not writing gigabytes on a shared runtime
    // worker (or, before this, on the main thread with every window frozen).
    let bytes = bytes.clone();
    crate::blocking(move || {
        assert_generation_current(&state, &path)?;
        // A WAL writer changes only its -wal until it checkpoints, so the
        // generation above cannot see one; the log beside the file can.
        if let Some(refusal) = snapshot_refusal(&path) {
            return Err(refusal);
        }
        // The write puts a new file at the name, which a file marked read-only does
        // not stop on every system; the native engine writes no such file.
        if let Some(refusal) = read_only_refusal(&path) {
            return Err(refusal);
        }
        let published = write_over_database(&state, &path, &bytes)?;
        // The rename made a new inode at the path: that file, as it was then, is what this
        // window's image describes. An unverifiable post-write stat drops the record, so
        // the next save fails closed rather than trusting a stale one.
        record_written(&state, &path, &bytes, published);
        Ok(())
    })
    .await
}

#[tauri::command]
async fn save_file_as(
    app: AppHandle,
    window: tauri::Window,
    request: tauri::ipc::Request<'_>,
) -> Result<Option<String>, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected raw byte body".into());
    };
    let state = window_state(&window.state::<Windows>(), window.label());
    let default_name = request
        .headers()
        .get("x-default-name")
        .and_then(|v| v.to_str().ok())
        .map(urlencoding_decode)
        .transpose()?
        .unwrap_or_else(|| "export".to_string());
    // Database and table names reach this header unsanitized, so treat the value as a
    // file name and never as a path: something like "../../.bashrc" must not be able to
    // steer where the save dialog opens or what it pre-fills.
    let default_name = Path::new(&default_name)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("export")
        .to_string();
    // SAVE AS vs EXPORT. Both are this one command — same dialog, same atomic write
    // — and they differ only in whether the destination joins the session allowlist.
    //
    // Save As means "this file is now my database": the page has to be able to write
    // it in place on every later ⌘S, which is exactly the grant `pick_database` makes
    // for a file the user opened, on exactly the same basis — the path was chosen by
    // the USER in an OS dialog, never named by the webview. Without it the database
    // would adopt a path the very next save refuses, and a path-less database (the
    // boot `untitled.db`) would still have no way to reach disk.
    //
    // An EXPORT (table CSV, blob, whole-DB copy) does NOT set the header and does not
    // get the grant. Least privilege: a compromised page must not be able to silently
    // rewrite every file the user has ever exported this session.
    let adopt = request
        .headers()
        .get(ADOPT_HEADER)
        .and_then(|v| v.to_str().ok())
        == Some(ADOPT_HEADER_VALUE);
    // Owned for the same reason as `save_database`'s copy.
    let bytes = bytes.clone();
    crate::blocking(move || {
        let Some(path) = file_dialog(&app, &window).set_file_name(&default_name).blocking_save_file()? else {
            return Ok(None);
        };
        if let Some(refusal) = native::destination_refusal(&app.state::<OpenFiles>(), &path) {
            return Err(refusal);
        }
        if adopt {
            if let Some(refusal) = adoption_refusal(&path) {
                return Err(refusal);
            }
        }
        let published = write_published(&path, &bytes)?;
        if adopt {
            app.state::<SessionAllowlist>().add_picked(path.clone());
            // The adopted file is now this database's home: every later ⌘S is an in-place
            // `save_database`, whose stale-image guard needs the generation just written.
            record_written(&state, &path, &bytes, published);
            list_picked(&app, &path);
        }
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
}

/// Why a Save As must not adopt `dest` as the open database's file: one whose location
/// cannot be resolved could not be guarded once it is open (`resolved_for_guard`).
/// Asked before the write, so the refusal leaves nothing behind. A folder that does not
/// exist adds nothing: the write fails on its own.
fn adoption_refusal(dest: &Path) -> Option<String> {
    let folder = dest.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let name = dest.file_name()?;
    // Someone saving edits as a new file: the remedy is a copy there, not another drive.
    let then = "cannot guard the database once it is kept there, so it did not save there. Your unsaved \
                changes remain available: use File > Export Database to write a copy there instead.";
    // The file if it is there; else, or where a link is there (the write replaces the
    // link rather than follow it), the folder the new file is about to be made in.
    let resolved = match is_link(dest) {
        Ok(true) => resolved_saying(dest, fs::canonicalize(folder).map(|folder| folder.join(name)), || is_link(folder), then),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            resolved_saying(dest, fs::canonicalize(folder).map(|folder| folder.join(name)), || is_link(folder), then)
        }
        _ => resolved_saying(dest, fs::canonicalize(dest), || is_dangling_link(dest), then),
    };
    match resolved {
        Resolved::Unresolvable(sentence) => Some(sentence),
        // Kept there, the database could not be saved again (`read_only_refusal`).
        Resolved::Canonical(file) if cannot_be_written(&file) => Some(format!(
            "ERR_FILE_READ_ONLY: \"{}\" is read-only, so a database kept there could not be saved again, and \
             nothing was written. Your unsaved changes remain available: save them under another name.",
            name.to_string_lossy()
        )),
        Resolved::Canonical(_) | Resolved::Missing => None,
    }
}

/// Percent-decoding without another dependency (paths travel in an HTTP header).
fn urlencoding_decode(s: &str) -> Result<String, String> {
    let mut out = Vec::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err("truncated percent escape".into());
            }
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).map_err(|e| e.to_string())?;
            let value = u8::from_str_radix(hex, 16).map_err(|e| e.to_string())?;
            out.push(value);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|e| e.to_string())
}

/// Every check a WebAssembly read of a database runs before it looks at the file's
/// contents, in this order: layer 1, the session allowlist; then the app-global gate
/// (`admit_wasm_read`: another window's hold, a log beside the file, a location the
/// volume will not resolve, and this window's provisional hold); then the descriptor
/// open, the regular-file check and the page's size bound (`open_database_bounded`).
/// `read_database_bytes` and `database_unchanged` both go through it, so neither can
/// admit a file the other refuses, nor answer before the hold is taken.
///
/// The cross-window half is the WASM half of the one-editable-copy guard, and in a
/// build with no native artifacts at all the ONLY half. The page-side host falls back
/// to the WASM engine whenever a native open fails, INCLUDING when it failed because
/// another window already has the file, and the WASM engine's save writes the whole
/// image; an unguarded fallback would hand the user exactly the silent-overwrite pair
/// the refusal was for. Same window is fine: that is a refresh, or a re-open the host
/// dedupes. The gate also refuses a file with a log beside it, which this engine cannot
/// read with the file.
/// Answers with where the file was opened: a link on `path` can lead elsewhere once it is read.
fn admit_database_read(
    allowlist: &SessionAllowlist,
    files: &OpenFiles,
    window: &str,
    path: &Path,
    max_bytes: Option<u64>,
) -> Result<(File, WasmGeneration, PathBuf), String> {
    assert_allowlisted(allowlist, path)?;
    native::admit_wasm_read(files, path, window)?;
    // Where the picked file must be (`PickedRoute`); the open reaches it with no link
    // followed on the way, or refuses.
    match picked_location(allowlist, path)? {
        Some(location) => open_database_at(path, &location, max_bytes, allowlist.picked_file(path))
            .map(|(file, generation)| (file, generation, location)),
        None => open_database_bounded(path, max_bytes).map(|(file, generation)| (file, generation, path.to_path_buf())),
    }
}

/// How often one read looks at a file another program writes, the pause before each further
/// look, in which a transaction can end, and how long after the first look the last may
/// begin: a large file on a slow volume is refused after fewer.
const DATABASE_READS: usize = 4;
const DATABASE_READ_PAUSE: Duration = Duration::from_millis(50);
const DATABASE_READS_WITHIN: Duration = Duration::from_secs(5);

fn reads_again(reads: usize, spent: Duration) -> bool {
    reads < DATABASE_READS && spent < DATABASE_READS_WITHIN
}

/// `read_database_bytes`'s body: the gate, the bounded read, and the record of what
/// it read under the spelling the page asked for. SQLite's locks are not taken, so another
/// program can write the file while it is read, and the bytes then hold one part from before
/// its transaction and one from after: they are dropped and the file is read again, then
/// refused, and the record stays the one of the last read the page was handed.
fn read_database(
    allowlist: &SessionAllowlist,
    files: &OpenFiles,
    state: &WindowState,
    window: &str,
    requested: &str,
    max_bytes: Option<u64>,
) -> Result<Vec<u8>, String> {
    let path = PathBuf::from(requested);
    let started = Instant::now();
    let mut reads = 0;
    loop {
        let taken = SystemTime::now();
        let refusal = match admit_database_read(allowlist, files, window, &path, max_bytes) {
            Ok((file, generation, opened)) => {
                let bytes = read_opened_bounded(&file, &generation, max_bytes)?;
                #[cfg(test)]
                read_hook(ReadStep::Read);
                match written_while_read(&path, &file, &generation) {
                    Some(refusal) => refusal,
                    None => {
                        // A change time that moved during the read is not the file's any more,
                        // so the next check compares the file with these bytes.
                        record_read(state, &path, &opened, requested, generation, taken, &bytes);
                        native::follow_read(files, &path, &opened, window);
                        return Ok(bytes);
                    }
                }
            }
            // The transaction that spoiled the last read can still have its journal there.
            Err(refusal) if reads > 0 => refusal,
            Err(refusal) => return Err(refusal),
        };
        reads += 1;
        if !reads_again(reads, started.elapsed()) {
            return Err(refusal);
        }
        std::thread::sleep(DATABASE_READ_PAUSE);
        #[cfg(test)]
        read_hook(ReadStep::Again);
    }
}

/// Why the bytes just read from `file`, whose generation was `before` then, may hold part
/// of another program's write: a log is beside the file now, or its size or write time
/// moved. In this order: a transaction keeps its journal until its last page is in the file,
/// so one whose journal is gone by the first look has moved the write time by the second. A
/// change time alone is no write (LaunchServices sets an attribute on each open it delivers).
fn written_while_read(path: &Path, file: &File, before: &WasmGeneration) -> Option<String> {
    if let Some(refusal) = snapshot_refusal(path) {
        return Some(refusal);
    }
    match file.metadata().map_err(|e| e.to_string()).and_then(|meta| WasmGeneration::of_file(file, &meta)) {
        Ok(now) if now.same_but_change_time(before) => None,
        Ok(_) => Some(format!(
            "ERR_DATABASE_LOCKED: Another program is writing \"{}\": the file changed while it was being read, so it \
             was not loaded. Try again once that program has finished.",
            path.file_name().map_or_else(|| path.display().to_string(), |n| n.to_string_lossy().into_owned())
        )),
        Err(e) => Some(e),
    }
}

/// `database_unchanged`'s body: the read's gate, then whether this window's record of
/// the file is a read of `requested`, spelled exactly so, at the generation the file
/// has now. A Save or a Save As adoption since (they record what they wrote, with no
/// spelling), a read through another spelling of the same file (the page keys what it
/// keeps by the spelling it read), no record at all (this window never read it, or it
/// is a new window: the record dies with `WindowState`), or a generation that moved
/// (another program, another window's save) is `false`, and the page reads the file; a
/// generation whose times alone moved is still the read's when the file holds the bytes
/// the read handed the page (`still_recorded`).
fn database_still_read(
    allowlist: &SessionAllowlist,
    files: &OpenFiles,
    state: &WindowState,
    window: &str,
    requested: &str,
    max_bytes: Option<u64>,
) -> Result<bool, String> {
    let path = PathBuf::from(requested);
    let (_file, current, _) = admit_database_read(allowlist, files, window, &path, max_bytes)?;
    let Ok(canonical) = fs::canonicalize(&path) else {
        return Ok(false);
    };
    let recorded = state.generations.lock().unwrap().get(&path).cloned().filter(|entry| entry.file == canonical);
    let Some(entry) = recorded.filter(|entry| entry.read_as.as_deref() == Some(requested)) else {
        return Ok(false);
    };
    // Not looked at is `false` here, not a refusal: the page then reads the file, and that
    // read says why it cannot.
    Ok(still_recorded(state, &path, &entry, &current).unwrap_or_else(|e| {
        eprintln!("cannot check the contents of {}: {e}", path.display());
        false
    }))
}

/// Whether the file at `path` is still exactly what this window's last read of it,
/// spelled so, took (`database_still_read`): `true` lets the page open the image it
/// kept from that read (desktop-host.js `keptImages`) instead of reading the file
/// again; on `false` it calls `read_database_bytes` as it always did. The read's own
/// gate runs first (`admit_database_read`), so a file the read would refuse is refused
/// here with the same sentence and takes the same provisional hold. It returns one bit,
/// which the read already gives the page (the bytes it returns are the bytes this
/// answer says the page holds): no contents, no generation, no other path.
#[tauri::command]
async fn database_unchanged(
    app: AppHandle,
    window: tauri::Window,
    path: String,
    max_bytes: Option<u64>,
) -> Result<bool, String> {
    let label = window.label().to_string();
    let state = window_state(&window.state::<Windows>(), &label);
    crate::blocking(move || {
        database_still_read(&app.state::<SessionAllowlist>(), &app.state::<OpenFiles>(), &state, &label, &path, max_bytes)
    })
    .await
}

/// Whether this process may not write the database file at `location` (canonical),
/// asked as SQLite asks: by opening it for writing, which changes nothing in it. Only a
/// refusal for want of permission counts (a mode, an access list, the read-only attribute
/// or flag, a read-only volume). Any other failure (a program that shares the file with no
/// writer for now, a file that is gone, a link on the way) does not say the file is
/// read-only, and is left to the read or the write to report.
fn cannot_be_written(location: &Path) -> bool {
    use std::io::ErrorKind::{PermissionDenied, ReadOnlyFilesystem};
    open_unlinked(location, true).is_err_and(|e| matches!(e.kind(), PermissionDenied | ReadOnlyFilesystem))
}

/// Why an in-place WebAssembly save must not replace the file at `path`: this process may
/// not write it (the page opens such a file read-only, `database_writable`, so it became so
/// while it was open), or it is a link. No database is opened by a link (`real_file`), and
/// `assert_generation_current`, which comes first, refuses a path that leads to another file
/// since: a link gets here only at a path whose route could not be worked out
/// (`picked_location`). A save puts a new file at the name (`write_atomically` never writes
/// through a link), so it would replace the link and leave the file it leads to as it was.
fn read_only_refusal(path: &Path) -> Option<String> {
    let location = fs::canonicalize(path).ok()?;
    let name = path.file_name().map_or_else(|| path.display().to_string(), |n| n.to_string_lossy().into_owned());
    if is_link(path).unwrap_or(false) {
        return Some(format!(
            "ERR_FILE_READ_ONLY: \"{name}\" is a link to {} now, so it was not saved: a save would replace the link \
             and leave that file as it is. Your unsaved changes remain available: use File > Export Database to \
             save them to a different file.",
            path_for_people(&location)
        ));
    }
    cannot_be_written(&location).then(|| {
        format!(
            "ERR_FILE_READ_ONLY: \"{name}\" is read-only now, so it was not saved. Your unsaved changes remain \
             available: make the file writable and save again, or use File > Export Database to save them to a \
             different file."
        )
    })
}

/// `database_writable`'s body: the allowlist, then the file where the read opens it
/// (`picked_location`).
fn database_is_writable(allowlist: &SessionAllowlist, requested: &str) -> Result<bool, String> {
    let path = PathBuf::from(requested);
    assert_allowlisted(allowlist, &path)?;
    let location = picked_location(allowlist, &path)?.unwrap_or(path);
    Ok(!cannot_be_written(&location))
}

/// Whether this process may write the database file at `path`. The page asks beside every
/// read of a file for the WebAssembly engine, and opens one it may not write read-only, as
/// the native engine does by itself. One bit about a file the session already opened, which a
/// save there would tell the page as well.
#[tauri::command]
async fn database_writable(app: AppHandle, path: String) -> Result<bool, String> {
    crate::blocking(move || database_is_writable(&app.state::<SessionAllowlist>(), &path)).await
}

/// Settings parsing is total: unreadable, non-UTF-8, malformed, or valid-but-not-an-object
/// content all yield defaults.
///
/// This has to hold because the viewer's `start()` opens with
/// `a = {...defaults, ...await bridge.loadSettings()}` — awaited, unguarded, before
/// anything else. A rejection there aborts boot and leaves a half-rendered UI, and the
/// settings file is not something a user can reasonably be asked to repair by hand.
/// The guarantee is made entirely on this side, whatever the page does:
/// `load_settings` returns a value, not a `Result`, so the IPC promise can only ever
/// resolve.
fn parse_settings(bytes: &[u8]) -> serde_json::Value {
    settings_object(bytes).unwrap_or_default().into()
}

/// The settings a file's bytes hold, or None for bytes that are no JSON object.
fn settings_object(bytes: &[u8]) -> Option<serde_json::Map<String, serde_json::Value>> {
    match serde_json::from_str(&String::from_utf8_lossy(bytes)) {
        Ok(serde_json::Value::Object(settings)) => Some(settings),
        _ => None,
    }
}

/// The settings a page may change: the keys of `DEFAULT_SETTINGS` in desktop-host.js
/// (`the_shell_takes_the_settings_the_page_has`).
const SETTINGS_KEYS: [&str; 11] = [
    "maxFileSize",
    "defaultPageSize",
    "instantCommit",
    "doubleClickBehavior",
    "fileOperations",
    "queryTimeout",
    "maxInlineCellBytes",
    "sidebarWidth",
    "maxUndoMemory",
    "theme",
    "consoleHistory",
];

/// Puts what a page changed into the settings file, null taking a key out, and answers
/// the settings the file then holds and whether that changed them. Everything else in the
/// file stays: what another window saved, and what the user wrote there by hand.
fn merge_settings(
    path: &Path,
    changes: serde_json::Map<String, serde_json::Value>,
) -> Result<(serde_json::Value, bool), String> {
    if let Some(key) = changes.keys().find(|key| !SETTINGS_KEYS.contains(&key.as_str())) {
        return Err(format!("ERR_SETTING_UNKNOWN: {key:?} is not a setting of SQLite Explorer"));
    }
    let held = match fs::metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        // Any other failure refuses the change: the file may hold settings that a new one
        // would take away.
        _ => Some(read_regular_file(path).map_err(|e| format!("Could not read {}: {e}", path.display()))?),
    };
    let parsed = held.as_deref().map(settings_object);
    let before = parsed.clone().flatten().unwrap_or_default();
    let mut settings = before.clone();
    for (key, value) in changes {
        if value.is_null() {
            settings.remove(&key);
        } else {
            settings.insert(key, value);
        }
    }
    if settings == before {
        return Ok((settings.into(), false));
    }
    if parsed == Some(None) {
        set_settings_aside(path)?;
    }
    let settings = settings.into();
    let content = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    // Atomic, because a crash partway through a plain write is precisely what produces
    // a file that `parse_settings` then has to silently discard. Unlike loading, a failed
    // save is surfaced: losing a setting silently is worse than an error.
    write_atomically(path, content.as_bytes())?;
    Ok((settings, true))
}

/// Renames a settings file that does not parse, most likely edited by hand with a slip
/// in it, before a new one takes its place: beside it, and never over an earlier one.
fn set_settings_aside(path: &Path) -> Result<(), String> {
    let aside = (1..)
        .map(|n| path.with_file_name(format!("settings-unreadable-{n}.json")))
        .find(|aside| fs::symlink_metadata(aside).is_err())
        .ok_or("no name is free")?;
    fs::rename(path, &aside)
        .map_err(|e| format!("Could not rename {} to {}: {e}", path.display(), aside.display()))?;
    eprintln!("{} is not valid JSON; it is now {}", path.display(), aside.display());
    Ok(())
}

#[tauri::command]
fn load_settings(app: AppHandle) -> serde_json::Value {
    // Deliberately infallible — see `parse_settings`. Note this does not create the
    // config directory; only saving does.
    let Ok(dir) = app.path().app_config_dir() else {
        return serde_json::json!({});
    };
    // Through the regular-file gate, not a bare `fs::read`: this command IS
    // webview-reachable and it runs on the main thread, so a FIFO planted at
    // settings.json would otherwise park the whole app forever — the same
    // class as the database read, on the only other page-triggered read here.
    match read_regular_file(&dir.join("settings.json")) {
        Ok(bytes) => parse_settings(&bytes),
        Err(_) => serde_json::json!({}),
    }
}

/// Sync, so the file is read, changed and flushed on the main thread, one save after the
/// other, where the saves of a page arrive in the order it sent them. An `async fn`, which
/// tauri runs as a task of its own, could leave the older of two quick saves in the file, or
/// write back what another window's save had just changed; and the page takes a setting back
/// when its save is refused, so the answer has to wait for the write (`StateWriter` answers
/// nobody).
#[tauri::command]
fn save_settings(
    app: AppHandle,
    window: tauri::Window,
    changes: serde_json::Map<String, serde_json::Value>,
) -> Result<(), String> {
    let (settings, changed) = merge_settings(&settings_path(&app)?, changes)?;
    // The theme can also be changed from the viewer's settings modal, which never routes
    // through the menu. The theme the menu should now show is the one the file holds, not
    // the one in `changes`, which most saves do not name.
    sync_theme_checkmarks(&app, theme_id_of(&settings));
    if changed {
        // The other windows read the file again. The event carries nothing: an answer to
        // `load_settings` is the state after every save so far, whatever arrives first.
        for label in app.webview_windows().into_keys().filter(|label| label != window.label()) {
            if let Err(e) = app.emit_to(&label, "desktop-settings", ()) {
                eprintln!("could not tell {label} about a changed setting: {e}");
            }
        }
    }
    Ok(())
}

#[tauri::command]
fn set_title(window: tauri::Window, title: String) -> Result<(), String> {
    window.set_title(&title).map_err(|e| e.to_string())
}

/// The page's whole-registry push: how many of ITS window's databases have
/// unsaved changes (so the shell can answer `CloseRequested` without asking —
/// see `UnsavedState`), and WHICH files that window currently has open (so the
/// shell can refuse a second window opening one of them — see
/// `native::OpenFiles`).
///
/// One command for both because the viewer raises one signal for both:
/// `notifyDatabasesChanged` runs on every registry and dirty-state transition,
/// which is exactly the set of moments either answer can change. Two commands
/// would be two IPC messages that could land out of order and disagree.
///
/// Webview-reachable, and deliberately unable to do anything but (a) change
/// what the shell asks the user before closing that one window and (b) narrow
/// or widen ITS OWN window's open set: it writes no file (the "settings.json
/// is the only webview-writable file" invariant is untouched), touches no
/// other window (`window` is Tauri's own webview identity, not an argument;
/// `sync_reported` skips every entry another window owns), and cannot force a
/// close — only ask for one. Its worst case in a compromised page is
/// under-reporting, and a page that wanted the user's edits gone could discard
/// them directly; it owns them.
///
/// `has_unsaved` and the count are pushed together and reconciled by
/// `normalise_unsaved` rather than trusted separately.
///
/// SYNC on purpose, like `viewer_ready`: `CloseRequested` is answered from the
/// value this wrote, and a sync command over `tauri://` runs on the main
/// thread in IPC order, so the last push before a ⌘W has landed before the
/// close decision is made. The path half is bounded to keep it that way — at
/// most `MAX_REPORTED_OPEN_PATHS` entries, filtered against the session
/// allowlist BEFORE any filesystem call, and `sync_reported` resolves each
/// spelling at most once per window (it caches the previous push's
/// resolutions), so a steady-state push does no I/O at all.
#[tauri::command]
fn set_unsaved_state(
    app: AppHandle,
    window: tauri::Window,
    windows: State<Windows>,
    has_unsaved: bool,
    count: u32,
    open_paths: Option<Vec<String>>,
) {
    {
        let state = window_state(&windows, window.label());
        let mut unsaved = state.unsaved.lock().unwrap();
        *unsaved = normalise_unsaved(has_unsaved, count);
        state.unsaved_reports.fetch_add(1, Ordering::Relaxed);
    }
    #[cfg(windows)]
    windows_session::refresh(&app);
    // ABSENT, not empty: a viewer bundle that predates the open-path push
    // leaves this `None`, and treating that as "nothing is open" would
    // release holds the shell took at read time. Leaving the previous set
    // standing degrades to a stale refusal, which is the safe way to be
    // wrong. `the_viewer_bundle_pushes_its_open_paths` is what keeps the
    // shipped bundle from actually being that old.
    let Some(open_paths) = open_paths else { return };
    let reported = allowlisted_open_paths(&app.state::<SessionAllowlist>(), &open_paths);
    match native::sync_reported(&app.state::<OpenFiles>(), window.label(), &reported) {
        // A file the page has open that the shell cannot key is not guarded: said once.
        Ok(synced) => {
            let state = window_state(&windows, window.label());
            // What it has opened is no longer on its way there.
            #[cfg(any(windows, target_os = "linux"))]
            databases_in(&windows, &app.state::<OpenFiles>(), window.label(), std::time::Instant::now());
            for (path, sentence) in synced.unresolvable {
                if state.unguarded_told.lock().unwrap().insert(path) {
                    tell_user(&app, Some(window.label()), "Database Not Guarded", &[sentence]);
                }
            }
        }
        Err(e) => eprintln!("open-file push from {} ignored: {e}", window.label()),
    }
}

/// Takes what window `label`'s page last reported, leaving "nothing unsaved": for a
/// page that is gone and cannot take its report back.
#[cfg(any(target_os = "macos", test))]
fn take_unsaved(windows: &Windows, label: &str) -> UnsavedState {
    // The map's lock is released before the state's is taken.
    let state = windows.states.lock().unwrap().get(label).cloned();
    state.map_or_else(UnsavedState::default, |state| std::mem::take(&mut *state.unsaved.lock().unwrap()))
}

/// What the user reads after `page_process_ended`; `None` when nothing was unsaved.
#[cfg(any(target_os = "macos", test))]
fn lost_with_the_page(lost: UnsavedState) -> Option<String> {
    let what = match lost.databases {
        0 => return None,
        1 => "the unsaved changes of 1 database are lost. Its file is as last saved: open it".to_string(),
        databases => {
            format!("the unsaved changes of {databases} databases are lost. Their files are as last saved: open them")
        }
    };
    Some(format!("macOS ended the process that shows this window, and {what} again from File > Open Recent."))
}

/// Narrows a page-reported open-path list to paths the user actually picked
/// this session.
///
/// Lossless for an honest page: every route that can open a file — the dialog,
/// an OS/Finder open, Open Recent, a Save As adoption — puts its path on the
/// allowlist first, and both engines refuse a path that is not on it. A
/// path-less database (the boot `untitled.db`, a dropped file) reports `null`
/// and is skipped by the page.
///
/// What it buys: a compromised page can otherwise name ANY path as "open" and
/// so deny every other window the ability to open it. This bounds that to
/// files the user already picked — which the same page could equally have
/// blocked by honestly opening them, so it takes the primitive away entirely.
fn allowlisted_open_paths(allowlist: &SessionAllowlist, reported: &[String]) -> Vec<PathBuf> {
    let guard = allowlist.0.lock().unwrap();
    reported
        .iter()
        .map(PathBuf::from)
        .filter(|path| guard.contains_key(path))
        .collect()
}

/// Reconciles the two values the page pushes, which can disagree.
///
/// The dangerous disagreement is "unsaved, but zero of them": read naively that
/// means never prompt, which is the silent discard this whole path exists to
/// stop. It fails closed into a prompt about one database instead. The reverse
/// (nothing unsaved, non-zero count) clears, so a stale count cannot nag forever.
fn normalise_unsaved(has_unsaved: bool, count: u32) -> UnsavedState {
    UnsavedState {
        databases: match (has_unsaved, count) {
            (false, _) => 0,
            (true, 0) => 1,
            // Clamped: the count is webview-supplied and is used only to write
            // a sentence for the user. A page reporting 4 294 967 295 is
            // either broken or hostile, and neither should produce an
            // unreadable prompt (or feed an arithmetic edge case downstream —
            // `quit_decision` no longer depends on the sum, but the clamp
            // keeps the number itself plausible).
            (true, count) => count.min(MAX_REPORTED_UNSAVED),
        },
    }
}

/// Ceiling on a page-reported unsaved count. Well above `MAX_NATIVE_SIDECARS`
/// (16 per window) and above any number of WASM tabs a human opens, so it can
/// only ever narrow a nonsense value.
const MAX_REPORTED_UNSAVED: u32 = 1_000;

/// Asks before discarding, then closes on confirm.
///
/// `destroy()` rather than `close()`: `close()` re-emits `CloseRequested`, which
/// would ask again, forever. The dialog is the NON-blocking form — this is called
/// from a main-thread event handler, and a blocking dialog there is the deadlock
/// the `(async)` commands above document. If the dialog never resolves, or the
/// callback never runs, the window simply stays open: the caller has already
/// called `prevent_close`, so every failure mode here keeps the data.
fn confirm_then_close(window: &tauri::Window, databases: u32) {
    let window = window.clone();
    // On its OWN thread, using the BLOCKING form. The non-blocking `show(cb)`
    // called from this main-thread event handler never presented anything: the
    // window stayed open (prevent_close had already run) and no dialog ever
    // appeared, so closing a window with unsaved work was a silent no-op — worse
    // than no prompt, because the user gets no way forward and may force-quit and
    // lose exactly the work this exists to protect. Only a GUI run finds that;
    // the unit tests here assert the DECISION, not that a dialog reached a screen.
    // `pick_database` already had the working shape (blocking dialog, off the main
    // thread); this now matches it. Blocking on the main thread would deadlock,
    // which is what the spawn is for.
    std::thread::spawn(move || {
        // Attached to the window being closed, the prompt is that window's
        // sheet: the keyboard reaches it and it goes away with the app.
        // Unattached, rfd hands it to UserNotificationCenter, which the keyboard
        // never reaches, whose first click only focuses it, and which stays on
        // screen after a crash.
        if !agrees_to_discard(window.app_handle(), Some(&window), &unsaved_prompt(databases), "Close Anyway") {
            return;
        }
        if let Err(e) = window.destroy() {
            eprintln!("could not close the window after confirmation: {e}");
        }
    });
}

/// Whether an unsaved-changes quit prompt is on screen right now.
///
/// App-wide, because the question is: it is asked about EVERY window's unsaved
/// work at once, from two entry points that do not know about each other.
static QUIT_PROMPT: AtomicBool = AtomicBool::new(false);

/// The claim on that one slot. `begin` hands out at most one at a time; `Drop`
/// gives it back, so no answer path has to remember to.
///
/// Not a `Mutex`: the claim is taken on the MAIN thread and given back on the
/// dialog thread, which a lock guard cannot express, and the lock discipline in
/// this shell is that nothing is held across a dialog in the first place.
struct QuitPrompt(&'static AtomicBool);

impl QuitPrompt {
    /// `Some` for the request that gets to ask, `None` while another one is
    /// still asking. Both callers are on the main thread, so this only ever
    /// arbitrates against a claim the DIALOG thread has not released yet — but
    /// it is a compare-exchange rather than a read-then-write anyway, because
    /// "who releases it" is the half that is genuinely concurrent.
    fn begin(in_flight: &'static AtomicBool) -> Option<Self> {
        in_flight
            .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
            .ok()
            .map(|_| Self(in_flight))
    }
}

impl Drop for QuitPrompt {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// The window that question is on, or was last.
static QUIT_ASKED_ON: Mutex<Option<String>> = Mutex::new(None);

/// The window the open question about every window's unsaved work is on, if it is open. It stays in
/// front: behind another window of the app it would be out of sight, and Quit seem to do nothing.
#[cfg(any(windows, target_os = "linux"))]
fn quit_asked_on() -> Option<String> {
    QUIT_PROMPT.load(Ordering::Acquire).then(|| QUIT_ASKED_ON.lock().unwrap().clone()).flatten()
}

/// The quit counterpart. Same discipline: ask, and exit only on confirm.
fn confirm_then_quit(app: &AppHandle, databases: u32) {
    // At most ONE question on screen, app-wide — see `QuitPrompt`. A quit
    // request that arrives while one is up is already answered by the prompt
    // that is showing, including the OS-initiated one: `crate::terminate` has
    // told AppKit to stand down before it gets here, so returning without
    // asking leaves the app alive with the question still on screen, which is
    // the right state. Reported on stderr because "⌘Q appeared to do nothing"
    // is otherwise indistinguishable from a dropped menu event.
    let Some(asking) = QuitPrompt::begin(&QUIT_PROMPT) else {
        eprintln!("quit: the unsaved-changes prompt is already open; not asking twice");
        return;
    };
    // The window the question is asked on: the focused one, else any live one
    // (`target_window`). Its sheet is what the keyboard reaches; see
    // `confirm_then_close`. With no window left there is nothing to attach to,
    // and rfd's unattached alert is the fallback.
    let parent = target_window(app).and_then(|label| app.get_webview_window(&label));
    *QUIT_ASKED_ON.lock().unwrap() = parent.as_ref().map(|window| window.label().to_string());
    let app = app.clone();
    // Same shape, and the same reason, as `confirm_then_close`: the non-blocking
    // form presented nothing from this menu-event handler, so Quit with unsaved
    // work did nothing at all — no prompt, no exit. Verified by driving the real
    // menu: Quit on a CLEAN document exits immediately, Quit on a dirty one used
    // to hang silently; both now prompt.
    std::thread::spawn(move || {
        let text = unsaved_prompt(databases).replace("Close anyway?", "Quit anyway?");
        if let Some(window) = &parent {
            // An OS quit (Dock, logout) can arrive while another app is in
            // front, and a sheet on a background window takes no keys: the
            // window comes forward to ask, as a document app's does.
            if let Err(e) = bring_forward(window) {
                eprintln!("quit: could not bring {} forward to ask: {e}", window.label());
            }
        }
        let attached = parent.as_ref().map(|window| window.as_ref().window());
        let confirmed = agrees_to_discard(&app, attached.as_ref(), &text, "Quit Anyway");
        // The dialog has returned, so the slot is free again — on BOTH buttons,
        // and before the exit. Cancel has to leave a later ⌘Q able to ask, and
        // `app.exit(0)` is the call after which nothing on this thread is
        // guaranteed to run (`Drop` at the end of the closure would be a
        // release the process racing to die may never reach).
        drop(asking);
        if confirmed {
            // Routes through RequestExit → RunEvent::Exit, so every window's
            // sidecars are still closed on the way out.
            app.exit(0);
        }
    });
}

/// Restores `window` if it is minimized, then makes it the key window of the
/// active app. Called off the main thread (the quit prompt's thread).
///
/// tao's `set_focus` does nothing while the window is still miniaturized
/// (macOS), and restoring it animates: focusing straight after `unminimize`
/// was measured to leave the restored window, with its sheet, behind the app
/// that was in front. So the restore is waited for, within a bound.
fn bring_forward(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    if window.is_minimized()? {
        window.unminimize()?;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while window.is_minimized()? && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    }
    window.set_focus()
}

/// The theme ids the viewer understands, in menu order. Kept in lockstep with the
/// viewer's theme list — an id the viewer does not know would render a menu
/// item that silently does nothing.
const THEME_MENU: [(&str, &str); 6] = [
    ("system", "System"),
    ("dark", "Dark"),
    ("light", "Light"),
    ("high-contrast", "High Contrast"),
    ("solarized", "Solarized"),
    ("nord", "Nord"),
];

/// Menu-id namespace shared with the viewer: `theme:<id>`.
const THEME_MENU_PREFIX: &str = "theme:";

/// Narrows any string to a known theme id, defaulting to "system".
///
/// Total by design, and the single gate every theme id passes through: the values come
/// from a user-editable, webview-written settings file and from menu-id suffixes, and
/// this result is compared against the check-item map keys. An unvalidated id would
/// match nothing and so clear *every* checkmark.
fn known_theme_id(requested: &str) -> &'static str {
    THEME_MENU
        .into_iter()
        .find(|(id, _)| *id == requested)
        .map(|(id, _)| id)
        .unwrap_or("system")
}

/// The theme id a settings object selects, defaulting anything unknown to "system".
fn theme_id_of(settings: &serde_json::Value) -> &'static str {
    match settings.get("theme").and_then(|t| t.as_str()) {
        Some(requested) => known_theme_id(requested),
        None => "system",
    }
}

/// The persisted theme, read through the same tolerant path the webview sees.
fn current_theme_from_settings(app: &AppHandle) -> &'static str {
    theme_id_of(&load_settings(app.clone()))
}

/// The View ▸ Theme check items, keyed by theme id.
type ThemeItems = HashMap<String, CheckMenuItem<tauri::Wry>>;

/// Two independent things drive the checkmarks — a click on the menu itself, and the
/// webview persisting a theme it changed from its own settings modal — so the items
/// have to be reachable from both, which means managed state.
#[derive(Default)]
pub struct ThemeMenu(Mutex<ThemeItems>);

/// What the VISIBLE Open Recent submenu shows: menu item id → the path that
/// item was built from.
type RecentItems = HashMap<String, PathBuf>;

/// The snapshot a click resolves against, replaced wholesale by `rebuild_menu`
/// together with the menu it describes.
///
/// The ids used to carry an INDEX into `RecentsStore`, and the handler indexed
/// the live store at click time. Every mutation site rebuilds the menu
/// synchronously on the main thread — except `pick_database`, which runs on the
/// blocking pool: it bumps the MRU there and only then *schedules* the rebuild.
/// In that gap the visible menu's indices were stale, so a click opened a
/// DIFFERENT database than the label named. Resolving against a snapshot taken
/// when the menu was built removes the window entirely: the id names the entry
/// the user actually saw, whatever the store has done since.
///
/// It is not a widening of the path authority either. Nothing but `build_menu`
/// writes this map, and it fills it from `RecentsStore` — so it holds exactly
/// the dialog-picked / OS-delivered paths the index scheme could reach, and an
/// id that is not in the CURRENT map resolves to nothing at all.
#[derive(Default)]
pub struct RecentMenu(Mutex<RecentItems>);

/// Everything ONE window owns exclusively.
///
/// The split is not cosmetic. What lives here is what only makes sense for a single
/// window: its native sidecar registry (a database is open in a window, and a DbId
/// issued there must never resolve anywhere else), its zoom factor, and its
/// pending-open slot plus ready latch (a Finder open is delivered to one webview,
/// and each webview registers its own listener at its own time).
///
/// What deliberately stays APP-GLOBAL is everything a second window must not be
/// able to narrow or widen: `SessionAllowlist` (layer 1 of the path authority — the
/// set of paths the user picked, additive per session; per-window allowlists would
/// not make it stronger, only make a file the user picked in one window unreadable
/// in another), `RecentsStore` (one MRU, shell-written only), `settings.json`, and
/// the theme.
pub(crate) struct WindowState {
    /// This window's sidecar registry. Every native
    /// command resolves it from the calling window's label, so window 2's opens,
    /// closes and page-load reaps cannot touch window 1's live databases.
    pub(crate) sidecars: native::NativeSidecar,
    /// Current webview zoom factor. Shell-owned; the webview has no command that
    /// touches it.
    zoom: Mutex<f64>,
    /// One parked OS open + the ready latch, per webview — see `PendingOpenState`.
    pending_open: Mutex<PendingOpenState>,
    /// What was handed over to this window and waits for a file to be looked into, before
    /// `pending_open` — see `hand_over`.
    handed_over: Mutex<handed_over::Queue<HandedOver>>,
    /// What this window's page last reported about its unsaved work — see
    /// `UnsavedState`.
    unsaved: Mutex<UnsavedState>,
    /// How many unsaved-state reports this window's page has made, bumped
    /// under `unsaved`'s lock: a report carries a count, not which databases,
    /// so this is what shows a change that leaves the count as it was
    /// (`unsaved_reports_for`).
    unsaved_reports: AtomicU64,
    /// The on-disk generation of every database file this window has read into the
    /// WASM engine (or adopted through Save As), by the path the page asked with — what
    /// `save_database` compares against before writing an image back. Shell-owned:
    /// the page never sees or names a generation, it only reads and saves paths.
    generations: Mutex<HashMap<PathBuf, GenerationRecord>>,
    /// The paths this window's page reported open that could not be resolved, and so
    /// are not guarded, which the user has been told about (once per path).
    unguarded_told: Mutex<HashSet<PathBuf>>,
    /// The files sent to this window's page that it has not opened yet, by when (`databases_in`).
    #[cfg(any(test, windows, target_os = "linux"))]
    opening: Mutex<HashMap<PathBuf, std::time::Instant>>,
}

/// How many of a window's open databases have unsaved changes, as last pushed by
/// its page.
///
/// PUSHED, not pulled, and that is the whole design. `WindowEvent::CloseRequested`
/// is answered synchronously — the decision to let the window go is made inside
/// that handler, on the main thread — so there is no opportunity to ask the page
/// and await a reply. (Asking would also be the deadlock this file's `(async)`
/// comments exist to prevent: the page's answer arrives over IPC, which the main
/// thread would have to be free to service.) The page therefore keeps this current
/// on every dirty-state and registry change, and the handler reads a value that is
/// already there.
#[derive(Default, Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) struct UnsavedState {
    databases: u32,
}

/// What to do when something asks a window (or the app) to go away.
#[derive(Debug, PartialEq, Eq)]
enum CloseDecision {
    /// Nothing unsaved — proceed.
    Proceed,
    /// Ask first, naming how many databases would lose changes.
    Confirm { databases: u32 },
}

/// The close decision for one window.
///
/// Fails CLOSED by construction: the only value that yields `Proceed` is a
/// reported zero. A window whose page never pushed anything reads as the
/// `Default` — zero — which is correct, because a page that has not pushed has
/// not edited anything either: it pushes a change as it is made, and one that is
/// not answered yet once that takes 200 ms (desktop-host.js
/// `watchChangesOnTheirWay`).
fn close_decision(unsaved: UnsavedState) -> CloseDecision {
    if unsaved.databases == 0 {
        CloseDecision::Proceed
    } else {
        CloseDecision::Confirm {
            databases: unsaved.databases,
        }
    }
}

/// The same decision for QUIT, over every window: quitting with unsaved work is
/// the same loss as closing one window with it, so it asks the same question with
/// the total.
///
/// The DECISION is `any`, not the sum, and that is the whole point. Every
/// value here was pushed by a webview, so the sum is attacker-steerable: two
/// windows reporting 2^31 each used to add to exactly 2^32, which panicked
/// inside the main-thread menu handler in debug and — in the release profile
/// `tauri build` ships, where overflow checks are off — wrapped to zero and
/// quit the app with NO unsaved-changes prompt at all. Deciding on "does any
/// window report unsaved work" cannot be steered by arithmetic, and the
/// saturating total is then only the number in the sentence.
fn quit_decision(unsaved: &[UnsavedState]) -> CloseDecision {
    if !unsaved.iter().any(|state| state.databases > 0) {
        return CloseDecision::Proceed;
    }
    let databases = unsaved
        .iter()
        .fold(0u32, |total, state| total.saturating_add(state.databases));
    CloseDecision::Confirm { databases }
}

/// `quit_decision` over every live window, read from what each window's page
/// last pushed.
///
/// THE single source of truth for "may the app go away right now", and it has
/// two callers on purpose: the ⌘Q menu item, and — on macOS — the
/// `applicationShouldTerminate:` hook that answers the quits the OS starts
/// itself (`crate::terminate`). They differ only in what they do with the
/// answer (`app.exit(0)` vs. telling AppKit to stand down); a second copy of
/// the DECISION would be a second chance to get the silent-discard case wrong,
/// on the path where getting it wrong is invisible.
fn quit_decision_for(windows: &Windows) -> CloseDecision {
    let unsaved: Vec<UnsavedState> = all_window_states(windows)
        .iter()
        .map(|state| *state.unsaved.lock().unwrap())
        .collect();
    quit_decision(&unsaved)
}

/// One window's last unsaved-state report, and how many reports it had made by
/// then (`WindowState::unsaved_reports`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct UnsavedReport {
    pub(crate) window: String,
    pub(crate) databases: u32,
    pub(crate) reports: u64,
}

/// Every live window's report, each count read with the report it came in.
pub(crate) fn unsaved_reports_for(windows: &Windows) -> Vec<UnsavedReport> {
    // The map's lock is released before any state's is taken.
    let states: Vec<(String, Arc<WindowState>)> =
        windows.states.lock().unwrap().iter().map(|(label, state)| (label.clone(), Arc::clone(state))).collect();
    states
        .into_iter()
        .map(|(window, state)| {
            let unsaved = state.unsaved.lock().unwrap();
            UnsavedReport { window, databases: unsaved.databases, reports: state.unsaved_reports.load(Ordering::Relaxed) }
        })
        .collect()
}

/// `quit_decision` over a set of reports.
pub(crate) fn reports_decision(reports: &[UnsavedReport]) -> CloseDecision {
    let unsaved: Vec<UnsavedState> = reports.iter().map(|report| UnsavedState { databases: report.databases }).collect();
    quit_decision(&unsaved)
}

/// The confirm's text. One database is not "1 databases", and the count is the
/// only thing that makes the prompt worth reading.
fn unsaved_prompt(databases: u32) -> String {
    if databases == 1 {
        "1 database has unsaved changes. Close anyway?".to_string()
    } else {
        format!("{databases} databases have unsaved changes. Close anyway?")
    }
}

impl Default for WindowState {
    fn default() -> Self {
        Self {
            sidecars: native::NativeSidecar::default(),
            zoom: Mutex::new(ZOOM_DEFAULT),
            pending_open: Mutex::new(PendingOpenState::default()),
            handed_over: Mutex::default(),
            unsaved: Mutex::new(UnsavedState::default()),
            unsaved_reports: AtomicU64::new(0),
            generations: Mutex::new(HashMap::new()),
            unguarded_told: Mutex::new(HashSet::new()),
            #[cfg(any(test, windows, target_os = "linux"))]
            opening: Mutex::default(),
        }
    }
}

/// Per-window state for every live window, keyed by window label, plus the two
/// pieces of app-level bookkeeping that only exist because there are several
/// windows: which one has focus, and the detached reapers a window teardown
/// spawned.
#[derive(Default)]
pub struct Windows {
    states: Mutex<HashMap<String, Arc<WindowState>>>,
    /// Label of the window that most recently took focus. Menu items act on ONE
    /// window and this is which — the macOS menu bar is shared by every window, so
    /// without this a ⌘S would be broadcast to all of them.
    focused: Mutex<Option<String>>,
    /// Sidecar reapers detached by a window close or a page reload. Tracked so app
    /// exit can wait them out: the process dying mid-reap would leave the children
    /// to their own orphan paths instead of the shell's bounded grace + force-kill.
    reapers: Mutex<Vec<std::thread::JoinHandle<()>>>,
}

/// The state of one window, created on first use.
///
/// Creating on demand is safe because the only callers are (a) commands, whose
/// label comes from Tauri's own webview identity — a page cannot name another
/// window — and (b) shell-side handlers for a window that exists. A command that
/// somehow began after its window was destroyed would recreate an entry that only
/// app exit reaps; it still cannot reach any OTHER window's sidecars, which is the
/// property that matters here.
pub(crate) fn window_state(windows: &Windows, label: &str) -> Arc<WindowState> {
    let mut states = windows.states.lock().unwrap();
    Arc::clone(states.entry(label.to_string()).or_default())
}

/// Drops a destroyed window's state and hands it back so the caller can close its
/// databases. Callers already holding an `Arc` (an in-flight `native_rpc`, say) keep
/// theirs alive until they are done — their sidecar is latched and fanned out, so
/// they get a structured error rather than a hang.
fn forget_window(windows: &Windows, label: &str) -> Option<Arc<WindowState>> {
    windows.states.lock().unwrap().remove(label)
}

/// Whether `state` is still window `label`'s: not once that window is gone, whatever has a state
/// under its label since.
fn is_current(windows: &Windows, label: &str, state: &Arc<WindowState>) -> bool {
    windows.states.lock().unwrap().get(label).is_some_and(|current| Arc::ptr_eq(current, state))
}

/// What window `label`'s page last reported, without creating its state: the
/// navigation pin asks this for a window's very first load too.
fn reported_unsaved(windows: &Windows, label: &str) -> UnsavedState {
    // The map's lock is released before the state's is taken.
    let state = windows.states.lock().unwrap().get(label).cloned();
    state.map_or_else(UnsavedState::default, |state| *state.unsaved.lock().unwrap())
}

fn all_window_states(windows: &Windows) -> Vec<Arc<WindowState>> {
    windows.states.lock().unwrap().values().cloned().collect()
}

/// Remembers a detached reaper so `join_reapers` can wait it out at exit. Finished
/// handles are dropped on the way in, so the list stays the size of what is actually
/// still running rather than growing once per page load.
fn track_reaper(windows: &Windows, reaper: Option<std::thread::JoinHandle<()>>) {
    let Some(reaper) = reaper else { return };
    let mut reapers = windows.reapers.lock().unwrap();
    reapers.retain(|r| !r.is_finished());
    reapers.push(reaper);
}

/// Waits out every detached reaper. Bounded: each is one `shutdown_all` batch
/// (~one grace period), and they run concurrently with each other.
fn join_reapers(windows: &Windows) {
    let outstanding: Vec<std::thread::JoinHandle<()>> =
        std::mem::take(&mut *windows.reapers.lock().unwrap());
    for reaper in outstanding {
        if let Err(e) = reaper.join() {
            eprintln!("a sidecar reaper thread panicked: {e:?}");
        }
    }
}

/// Drain every window together, then wait for earlier detached reapers. A native
/// session must not outlive the shell and keep a user's database open. Also the
/// Windows updater's last step before its installer starts (`updater`).
fn close_all_sidecars(app: &AppHandle) {
    let windows = app.state::<Windows>();
    let states = all_window_states(&windows);
    let registries: Vec<&native::NativeSidecar> =
        states.iter().map(|state| &state.sidecars).collect();
    native::close_all_registries(
        &registries,
        "ERR_NATIVE_SIDECAR_EXITED: the application is exiting",
    );
    join_reapers(&windows);
}

/// Waits for the shell's own small files that are still to be written: the process ends
/// next, and their thread with it. After `close_all_sidecars`, so that a slow disk keeps
/// no engine from being stopped; the write goes on meanwhile, so there is mostly nothing
/// left to wait for. Also before the Windows updater's installer starts (`updater`), and
/// before a new window reads the zoom.
fn finish_state_writes(app: &AppHandle) {
    app.state::<StateWriter>().wait_until_written();
}

fn finish_app_exit(app: &AppHandle) {
    // First: a file opened from here on, and this app's own restart, is an app of its own.
    take_later_starts(app, false);
    #[cfg(target_os = "macos")]
    clipboard::remove_input_monitor();
    close_all_sidecars(app);
    finish_state_writes(app);

    #[cfg(windows)]
    {
        // Tao 0.35 emits Exit from its hidden HWND on WM_ENDSESSION, but then
        // dispatches more events into a destroyed runner. Complete Tauri's usual
        // post-Exit cleanup here and exit before returning to that runner. All
        // app exit requests use code 0; this also covers a committed OS logoff.
        // Revisit when Tauri adopts https://github.com/tauri-apps/tao/pull/1157.
        app.cleanup_before_exit();
        // Tauri restarts only after this callback returns, which the exit below
        // pre-empts: the Restart offered when an update's installer could not
        // start relaunches here instead.
        if updater::relaunch_requested() {
            tauri::process::restart(&app.env());
        }
        std::process::exit(0);
    }
}

fn note_focus(windows: &Windows, label: &str) {
    *windows.focused.lock().unwrap() = Some(label.to_string());
}

/// Which window a menu action or an OS open belongs to, given the last-focused
/// label and the labels currently alive.
///
/// Pure so it can be tested; the fallbacks are what make it deterministic. The
/// tracked label wins if that window still exists, then the main window, then the
/// lexicographically first live label — never "whatever the HashMap yields first",
/// which would send ⌘S to a different window on different runs.
fn resolve_target(tracked: Option<&str>, live: &[String]) -> Option<String> {
    if let Some(tracked) = tracked {
        if live.iter().any(|label| label == tracked) {
            return Some(tracked.to_string());
        }
    }
    if live.iter().any(|label| label == MAIN_WINDOW_LABEL) {
        return Some(MAIN_WINDOW_LABEL.to_string());
    }
    live.iter().min().cloned()
}

/// `resolve_target` against the live window list. `None` only when no window is
/// open at all, in which case there is nothing to deliver to.
fn target_window(app: &AppHandle) -> Option<String> {
    let windows = app.state::<Windows>();
    let tracked = windows.focused.lock().unwrap().clone();
    let live: Vec<String> = app.webview_windows().into_keys().collect();
    resolve_target(tracked.as_deref(), &live)
}

/// Default dimensions include neither the native frame nor reserved desktop
/// space. On a small or scaled display they can put the status bar below the
/// taskbar. Let the window manager fit those windows to its work area.
fn fit_window_to_work_area(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    let Some(monitor) = window.current_monitor()? else {
        eprintln!("could not fit window {}: no monitor is available", window.label());
        return Ok(());
    };
    let outer = window.outer_size()?;
    let available = monitor.work_area().size;
    if outer.width > available.width || outer.height > available.height {
        window.maximize()?;
    }
    Ok(())
}

/// Opens another window on the same viewer, with its own webview, its own database
/// registry, and its own tabs — the browser model. Shell-driven only: there is no
/// webview-reachable command for this, and the capability set grants the page
/// neither `core:window:allow-create` nor `core:webview:allow-create-webview-window`
/// (see `MAX_NATIVE_SIDECARS`, whose per-window bound rests on that).
/// Quit as the menu item asks for it: at once when nothing is unsaved, otherwise
/// through the prompt. The Windows Ctrl+Q hook (`shell_keys`) comes here too.
fn request_quit(app: &AppHandle) {
    match quit_decision_for(&app.state::<Windows>()) {
        CloseDecision::Proceed => app.exit(0),
        CloseDecision::Confirm { databases } => confirm_then_quit(app, databases),
    }
}

/// Answers its label, or `None` where there is none: the user has been told, or stderr.
fn open_new_window(app: &AppHandle) -> Option<String> {
    let label = next_window_label();
    // New windows inherit the persisted zoom as their starting point — the same
    // value the main window restores at boot — rather than starting at 1.0 and
    // ignoring a preference the user already expressed. Read once a zoom step made just
    // before is saved.
    finish_state_writes(app);
    let zoom = match window_state_path(app) {
        Ok(path) => load_window_state_from(&path),
        Err(_) => ZOOM_DEFAULT,
    };
    match WebviewWindowBuilder::new(app, &label, WebviewUrl::App(NEW_WINDOW_URL.into()))
        .title(NEW_WINDOW_TITLE)
        .inner_size(NEW_WINDOW_WIDTH, NEW_WINDOW_HEIGHT)
        .min_inner_size(NEW_WINDOW_MIN_WIDTH, NEW_WINDOW_MIN_HEIGHT)
        .build()
    {
        Ok(webview) => {
            #[cfg(windows)]
            if let Err(e) = windows_session::install(&webview) {
                eprintln!("could not protect the new window from session end: {e}");
                if let Err(e) = webview.destroy() {
                    eprintln!("could not destroy the unprotected window: {e}");
                }
                return None;
            }
            if let Err(e) = fit_window_to_work_area(&webview) {
                eprintln!("could not fit the new window to the desktop: {e}");
            }
            *window_state(&app.state::<Windows>(), &label).zoom.lock().unwrap() = zoom;
            if let Err(e) = webview.set_zoom(zoom) {
                eprintln!("could not apply zoom {zoom} to the new window: {e}");
            }
            Some(label)
        }
        Err(e) => {
            // No silent failures: a menu click that produced nothing looks like a
            // frozen app. Non-blocking (`inform`): this runs on the main thread.
            eprintln!("could not open a new window: {e}");
            inform(
                app,
                target_window(app).as_deref(),
                "New Window",
                format!("Could not open a new window: {e}"),
                tauri_plugin_dialog::MessageDialogKind::Info,
            );
            None
        }
    }
}

/// Hands a menu item the page runs (Open, Save, Refresh, SQL Console) to the page
/// of window `label`. The menu and the Windows shortcuts (`shell_keys`) both
/// deliver through here.
pub(crate) fn forward_menu_item(app: &AppHandle, label: &str, id: &str) {
    if let Err(e) = app.emit_to(label, "desktop-menu", id.to_string()) {
        eprintln!("could not deliver menu item {id} to {label}: {e}");
    }
}

/// Points exactly one theme item at `active` and clears the rest.
///
/// muda already toggles the item the user clicked, so this exists mainly to *clear* the
/// previously active one — and to drive the whole group when the change came from the
/// webview instead of the menu.
fn sync_theme_checkmarks(app: &AppHandle, active: &str) {
    // Snapshot under the lock and release it before touching any item: `set_checked` hops
    // to the main thread and blocks until it lands. Holding this lock across that would
    // deadlock the moment the call arrives from a non-main thread while the main thread
    // is already inside a menu event waiting for the same lock. The items are `Arc`s, so
    // cloning them out is cheap.
    let items: Vec<(String, CheckMenuItem<tauri::Wry>)> = {
        let state = app.state::<ThemeMenu>();
        let guard = state.0.lock().unwrap();
        guard
            .iter()
            .map(|(id, item)| (id.clone(), item.clone()))
            .collect()
    };
    for (id, item) in items {
        if let Err(e) = item.set_checked(id == active) {
            eprintln!("could not update the {id} theme checkmark: {e}");
        }
    }
}

/// Applies `zoom` to ONE window's webview. Never fatal: a zoom that cannot be applied
/// is worth a line on stderr, not a dead window.
fn apply_zoom(app: &AppHandle, label: &str, zoom: f64) {
    let Some(webview) = app.get_webview_window(label) else {
        eprintln!("zoom {zoom} not applied: no webview window labelled {label}");
        return;
    };
    if let Err(e) = webview.set_zoom(zoom) {
        eprintln!("could not set zoom to {zoom}: {e}");
    }
}

/// Cap on the Open Recent list — the standard macOS "Open Recent" length, and it keeps
/// the submenu (and the linear `retain`/label-disambiguation scans over it) bounded.
const RECENTS_CAP: usize = 10;

/// Shell-owned MRU list of recently opened database paths, capped at `RECENTS_CAP`.
///
/// There is no webview-reachable command that writes this file or this state: every
/// entry traces back to a dialog pick (`pick_database`) or an OS open request (file
/// associations) — both already-trusted paths that reach `SessionAllowlist` on
/// their own. If the webview could write `recents.json` directly, a single user click on
/// a poisoned "recent" entry would launder an arbitrary path into the read allowlist.
#[derive(Default)]
pub struct RecentsStore(Mutex<Vec<PathBuf>>);

fn recents_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("recents.json"))
}

/// Infallible like `load_settings`/`load_window_state_from`: any unusable shape — missing
/// file, corrupt bytes, wrong JSON, a non-array or non-string `files` — degrades to an
/// empty (or partial) list rather than blocking boot. Also truncated defensively on load:
/// this file is as writable by a local attacker as `settings.json` is, so a hand-edited or
/// future-format file with more than the cap must not build an oversized menu.
fn load_recents_from(path: &Path) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .and_then(|value| value.get("files").and_then(|f| f.as_array().cloned()))
        .map(|arr| {
            arr.into_iter()
                .filter_map(|v| v.as_str().map(PathBuf::from))
                .collect()
        })
        .unwrap_or_default();
    files.truncate(RECENTS_CAP);
    files
}

/// What `recents.json` holds for this list; `load_recents_from` reads it back.
fn recents_content(recents: &[PathBuf]) -> Result<Vec<u8>, String> {
    let files: Vec<String> = recents
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
    serde_json::to_vec_pretty(&serde_json::json!({ "files": files })).map_err(|e| e.to_string())
}

/// Moves `path` to the front, first removing any earlier occurrence so re-opening a
/// database bumps it to MRU position instead of creating a duplicate entry, then caps
/// the list at `RECENTS_CAP`.
fn recents_add(recents: &mut Vec<PathBuf>, path: PathBuf) {
    recents.retain(|p| p != &path);
    recents.insert(0, path);
    recents.truncate(RECENTS_CAP);
}

/// Why a click on the Open Recent entry for `path` opens nothing where the name is a link. An
/// entry is an earlier pick and names the file itself (`real_file`), so the link was put there
/// since, and the user has not chosen what it leads to: only a new pick opens that. The same for
/// an entry 0.5.1 made for a link, which cannot be told from it.
fn recent_link_refusal(path: &Path) -> Option<String> {
    if !is_link(path).unwrap_or(false) {
        return None;
    }
    let name = path.file_name().map_or_else(|| path.display().to_string(), |n| n.to_string_lossy().into_owned());
    let leads_to = fs::canonicalize(path)
        .or_else(|_| fs::read_link(path))
        .map_or_else(|_| "another file".to_string(), |file| path_for_people(&file));
    Some(format!(
        "\"{name}\" is a link to {leads_to} now, so it was not opened from Open Recent. To open that file, use \
         File > Open Database."
    ))
}

/// Display label per recent entry: the basename, unless two or more entries share a
/// basename (same file name, different directories) — in which case every one of those
/// falls back to its full path so the menu never shows indistinguishable duplicates.
fn recent_labels(items: &[PathBuf]) -> Vec<String> {
    let basenames: Vec<String> = items
        .iter()
        .map(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .unwrap_or_default()
                .to_string()
        })
        .collect();
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for base in &basenames {
        *counts.entry(base.as_str()).or_insert(0) += 1;
    }
    items
        .iter()
        .zip(basenames.iter())
        .map(|(path, base)| {
            if counts.get(base.as_str()).copied().unwrap_or(0) > 1 {
                path.to_string_lossy().into_owned()
            } else {
                base.clone()
            }
        })
        .collect()
}

/// Changes the Open Recent list and has the writer save it, and answers whether the list
/// is another one now: whether the menu, which shows it, has to be rebuilt. Every change
/// of the list comes through here. Deliberately does *not* rebuild the menu — callers do
/// that themselves: `pick_database` runs on the async runtime and has to defer the
/// rebuild to the main thread, while this part can run wherever it is called from.
/// `RecentsStore`'s lock is never held across a file write or a caller's later `set_menu`.
fn change_recents(app: &AppHandle, change: impl FnOnce(&mut Vec<PathBuf>)) -> bool {
    change_recents_in(&app.state::<RecentsStore>(), &app.state::<StateWriter>(), recents_path(app), change)
}

/// `change_recents` without the app. Best-effort persistence with the same "log, never
/// block" discipline as the zoom's: a list that could not be saved must not stop the menu
/// from showing it, but it must not be silent either.
fn change_recents_in(
    store: &RecentsStore,
    writer: &StateWriter,
    path: Result<PathBuf, String>,
    change: impl FnOnce(&mut Vec<PathBuf>),
) -> bool {
    let mut recents = store.0.lock().unwrap();
    let before = recents.clone();
    change(&mut recents);
    // Queued under the list's lock, so that of two changes at once (a dialog pick is on
    // the blocking pool) the later one's list is queued last, and a cleared entry cannot
    // come back with an older list. An unchanged list is queued as well: the writer
    // leaves a file that holds it alone, and saves it if an earlier save failed.
    match path.and_then(|path| Ok((path, recents_content(&recents)?))) {
        Ok((path, content)) => writer.queue("recents", path, content),
        Err(e) => eprintln!("recents save failed: {e}"),
    }
    *recents != before
}

/// Records `paths` as the most recent databases, in order, so the LAST of a batch (a
/// multi-file drag-drop, the flush of a parked cold-start multi-selection) ends up at the
/// top of the MRU. Answers whether the list changed: opening the newest database again
/// leaves it, its file and the menu as they are.
fn add_recents(app: &AppHandle, paths: &[PathBuf]) -> bool {
    change_recents(app, |recents| {
        for path in paths {
            recents_add(recents, path.clone());
        }
    })
}

/// Menu-id namespace for the Open Recent entries. Each id is
/// `<prefix><token>`, with the token from `RECENT_SEQ`.
const RECENT_MENU_PREFIX: &str = "recent-";

/// Source of Open Recent menu-item tokens. Monotonic for the life of the
/// process and never reused, so an id minted for one menu generation cannot
/// collide with a different entry in a later one — the property that makes
/// "a stale click resolves to nothing" true structurally rather than by
/// arguing about which thread delivers what.
static RECENT_SEQ: AtomicU64 = AtomicU64::new(0);

fn next_recent_id() -> String {
    format!(
        "{RECENT_MENU_PREFIX}{}",
        RECENT_SEQ.fetch_add(1, Ordering::Relaxed)
    )
}

/// One Open Recent menu generation: `(id, label, path)` per entry, in menu
/// order. Split out of `build_menu` so the id↔path binding is testable — that
/// binding is the whole fix for the click TOCTOU, and `build_menu` itself
/// needs a live `AppHandle`.
fn recent_menu_entries(recents: &[PathBuf]) -> Vec<(String, String, PathBuf)> {
    recents
        .iter()
        .zip(recent_labels(recents))
        .map(|(path, label)| (next_recent_id(), label, path.clone()))
        .collect()
}

fn build_menu(
    app: &AppHandle,
) -> tauri::Result<(Menu<tauri::Wry>, ThemeItems, RecentItems, CheckMenuItem<tauri::Wry>)> {
    // `N` is a plain letter key, reachable on every layout — unlike `=`, which AppKit
    // resolved against the active layout and silently dropped (see the zoom-in
    // accelerator note below). Shift+letter is likewise layout-stable.
    let new_window = MenuItem::with_id(
        app,
        "new-window",
        "Open in New Window",
        true,
        Some("CmdOrCtrl+Shift+N"),
    )?;
    let new_window_separator = PredefinedMenuItem::separator(app)?;
    let open = MenuItem::with_id(app, "open-db", "Open Database…", true, Some("CmdOrCtrl+O"))?;

    // Open Recent submenu: one `recent-<token>` item per entry, a separator, then a
    // "Clear Menu" item that stays visible but disabled when the list is empty — the
    // standard macOS "Open Recent" shape.
    //
    // The id is an opaque per-build token, and `recent_map` records which path each
    // one was built from. Neither the id nor the map is derived from the store at
    // CLICK time — see `RecentMenu` for the TOCTOU that cost.
    let recents_snapshot: Vec<PathBuf> = app.state::<RecentsStore>().0.lock().unwrap().clone();
    let generation = recent_menu_entries(&recents_snapshot);
    let mut recent_map = RecentItems::with_capacity(generation.len());
    let mut recent_items: Vec<MenuItem<tauri::Wry>> = Vec::with_capacity(generation.len());
    for (id, label, path) in generation {
        recent_items.push(MenuItem::with_id(app, &id, label, true, None::<&str>)?);
        recent_map.insert(id, path);
    }
    let recents_separator = PredefinedMenuItem::separator(app)?;
    let clear_recents = MenuItem::with_id(
        app,
        "clear-recents",
        "Clear Menu",
        !recents_snapshot.is_empty(),
        None::<&str>,
    )?;
    let mut open_recent_items: Vec<&dyn IsMenuItem<tauri::Wry>> = recent_items
        .iter()
        .map(|item| item as &dyn IsMenuItem<tauri::Wry>)
        .collect();
    open_recent_items.push(&recents_separator);
    open_recent_items.push(&clear_recents);
    let open_recent_menu = Submenu::with_items(app, "Open Recent", true, &open_recent_items)?;

    let save = MenuItem::with_id(app, "save-db", "Save", true, Some("CmdOrCtrl+S"))?;
    // Whole-database "save a copy". Deliberately WITHOUT an accelerator: the viewer
    // owns it (it rides the default `desktop-menu` passthrough below like Open/Save/
    // Refresh), and every accelerator this app ships has to be verified by keypress
    // against the active keyboard layout — an export is not worth one. Until this
    // item existed, `exportDb` — implemented on both engines, including the native
    // out-of-band VACUUM INTO route — had no entry point at all.
    let export = MenuItem::with_id(
        app,
        "export-db",
        "Export Database…",
        true,
        None::<&str>,
    )?;
    // CSV/JSON import into an existing table. Viewer-owned end to end — the page
    // asks the shell for the file (`pick_import_source` / `read_import_text`), then
    // picks the table, maps the columns and runs the import as one undoable edit —
    // so it rides the default `desktop-menu` passthrough like Export, and like
    // Export ships without an accelerator (see the note there).
    let import = MenuItem::with_id(
        app,
        "import-data",
        "Import CSV/JSON…",
        true,
        None::<&str>,
    )?;
    let refresh = MenuItem::with_id(
        app,
        "refresh-db",
        "Refresh From Disk",
        true,
        Some("CmdOrCtrl+R"),
    )?;
    let file_menu = Submenu::with_items(
        app,
        "File",
        true,
        &[
            &new_window,
            &new_window_separator,
            &open,
            &open_recent_menu,
            &save,
            &export,
            &import,
            &PredefinedMenuItem::separator(app)?,
            &refresh,
            // Close Window lives in the Window menu; a second instance here would
            // render ⌘W but never fire (AppKit binds the equivalent to one item).
        ],
    )?;
    // Native Edit menu keeps Cut/Copy/Paste working inside the webview on macOS.
    let edit_menu = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    // Quit is OURS, not `PredefinedMenuItem::quit`. The predefined item sends
    // AppKit's `terminate:`, which arrives in Rust as nothing a handler can
    // refuse: no per-window `CloseRequested`, no preventable
    // `RunEvent::ExitRequested`, just `RunEvent::Exit` once the teardown is
    // already under way. Quitting would discard every window's unsaved databases
    // in silence, which is the same loss ⌘W asks about. A plain menu item routed
    // through `app.exit(0)` gets the prompt AND still reaches `RunEvent::Exit`,
    // so sidecars are reaped as before, and it exits through tao's
    // `[NSApp stop:]` rather than `terminate:` — one prompt, never two.
    // `Q` is a plain letter — layout-reachable, unlike the `=` incident below.
    //
    // This item is only the half a MENU can reach. Dock ▸ Quit, an `aevt`/`quit`
    // Apple Event and logout all send `terminate:` directly; `crate::terminate`
    // adds the `applicationShouldTerminate:` tao leaves unimplemented so those
    // reach the same question.
    let quit = MenuItem::with_id(
        app,
        "quit-app",
        "Quit SQLite Explorer",
        true,
        Some("CmdOrCtrl+Q"),
    )?;
    // Software updates: shell-only, see `updater`. Neither item reaches the page.
    let check_updates = MenuItem::with_id(app, updater::MENU_CHECK_NOW, "Check for Updates…", true, None::<&str>)?;
    let check_automatically = CheckMenuItem::with_id(
        app,
        updater::MENU_CHECK_AUTOMATICALLY,
        "Check for Updates Automatically",
        true,
        updater::checks_automatically(app),
        None::<&str>,
    )?;
    let app_menu = Submenu::with_items(
        app,
        "SQLite Explorer",
        true,
        &[
            &PredefinedMenuItem::about(app, None, None)?,
            &check_updates,
            &check_automatically,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &quit,
        ],
    )?;

    // View ▸ Theme. The `theme:` prefix is the shared namespace with the viewer: the
    // shell owns the checkmark, the viewer owns applying and persisting the theme.
    let current = current_theme_from_settings(app);
    let mut theme_items: Vec<(&'static str, CheckMenuItem<tauri::Wry>)> =
        Vec::with_capacity(THEME_MENU.len());
    for (id, label) in THEME_MENU {
        theme_items.push((
            id,
            CheckMenuItem::with_id(
                app,
                format!("{THEME_MENU_PREFIX}{id}"),
                label,
                true,
                id == current,
                None::<&str>,
            )?,
        ));
    }
    let theme_refs: Vec<&dyn IsMenuItem<tauri::Wry>> = theme_items
        .iter()
        .map(|(_, item)| item as &dyn IsMenuItem<tauri::Wry>)
        .collect();
    let theme_menu = Submenu::with_items(app, "Theme", true, &theme_refs)?;

    // `K` is a plain, unmodified-by-layout letter key (unlike `=`, see the zoom-in
    // accelerator note below), so it resolves under every keyboard layout tested.
    let sql_console = MenuItem::with_id(
        app,
        "sql-console",
        "SQL Console",
        true,
        Some("CmdOrCtrl+Shift+K"),
    )?;
    let sql_console_separator = PredefinedMenuItem::separator(app)?;

    // `CmdOrCtrl+Shift+Equal`, not `CmdOrCtrl+=`. Both parse, but muda hands AppKit the
    // *character* of the key equivalent, and AppKit then resolves it against the active
    // keyboard layout. On a layout where "=" is not reachable without a modifier (an
    // Italian layout, for one), asking for "=" with a Command-only mask produced a menu
    // item bound to a character nothing types — verified dead via AXMenuItemCmdChar, and
    // silently so, because `MenuItem::with_id` drops an accelerator it cannot use.
    // Spelling it as Shift+Equal lets AppKit normalise it to the "+" key equivalent that
    // Safari and Chrome also use, which renders as ⌘+ and fires on every layout tested.
    let zoom_in = MenuItem::with_id(
        app,
        "zoom-in",
        "Zoom In",
        true,
        Some("CmdOrCtrl+Shift+Equal"),
    )?;
    let zoom_out = MenuItem::with_id(app, "zoom-out", "Zoom Out", true, Some("CmdOrCtrl+-"))?;
    let zoom_reset =
        MenuItem::with_id(app, "zoom-reset", "Actual Size", true, Some("CmdOrCtrl+0"))?;
    let view_separator = PredefinedMenuItem::separator(app)?;
    // Built as a Vec rather than a literal slice so the debug-only items can be appended
    // without a `#[cfg]` on a slice element, where the separator temporaries do not live
    // long enough. `mut` is genuinely unused in release, hence the targeted allow.
    #[cfg_attr(not(debug_assertions), allow(unused_mut))]
    let mut view_items: Vec<&dyn IsMenuItem<tauri::Wry>> = vec![
        &theme_menu,
        &view_separator,
        &sql_console,
        &sql_console_separator,
        &zoom_in,
        &zoom_out,
        &zoom_reset,
    ];
    // Devtools are compiled out of release builds entirely — the underlying
    // `open_devtools` API is itself `#[cfg(debug_assertions)]`.
    #[cfg(debug_assertions)]
    let devtools_separator = PredefinedMenuItem::separator(app)?;
    #[cfg(debug_assertions)]
    let devtools = MenuItem::with_id(
        app,
        "toggle-devtools",
        "Toggle Developer Tools",
        true,
        Some("CmdOrCtrl+Alt+I"),
    )?;
    #[cfg(debug_assertions)]
    {
        view_items.push(&devtools_separator);
        view_items.push(&devtools);
    }
    let view_menu = Submenu::with_items(app, "View", true, &view_items)?;

    let window_menu = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, None)?,
            &PredefinedMenuItem::fullscreen(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;

    let menu = Menu::with_items(
        app,
        &[&app_menu, &file_menu, &edit_menu, &view_menu, &window_menu],
    )?;
    let theme_map = theme_items
        .into_iter()
        .map(|(id, item)| (id.to_string(), item))
        .collect();
    Ok((menu, theme_map, recent_map, check_automatically))
}

/// Rebuilds the menu bar from scratch and swaps it in. Called whenever the Open Recent
/// list changes so the menu reflects the new or cleared entries immediately.
///
/// Must run on the main thread: `set_menu` mutates the live menu bar, which on macOS is a
/// main-thread-only operation. Every caller here is already on the main thread (menu
/// event handlers, and the `RunEvent` callback) except `pick_database`, which
/// is `(async)` and hops over explicitly with `run_on_main_thread`.
///
/// Rebuilding recreates every menu item from scratch, including the Theme
/// `CheckMenuItem`s, so the `ThemeMenu` handle map has to be re-registered here too —
/// otherwise `sync_theme_checkmarks` would keep updating handles to menu items no longer
/// attached to the visible menu. `RecentMenu` is swapped for the same reason and with
/// the same timing: it must describe the menu that is actually on screen.
fn rebuild_menu(app: &AppHandle) {
    match build_menu(app) {
        Ok((menu, theme_items, recent_items, check_automatically)) => {
            if let Err(e) = app.set_menu(menu) {
                // The OLD menu is still the visible one, so its id→path
                // snapshot has to stay too — installing the new map here
                // would make every visible entry unresolvable.
                eprintln!("could not rebuild the menu: {e}");
                return;
            }
            *app.state::<ThemeMenu>().0.lock().unwrap() = theme_items;
            *app.state::<RecentMenu>().0.lock().unwrap() = recent_items;
            *app.state::<updater::UpdaterMenu>().0.lock().unwrap() = Some(check_automatically);
        }
        Err(e) => eprintln!("could not rebuild the menu: {e}"),
    }
}

/// The single path by which an opened database becomes visible to the rest of the app:
/// allowlists it for the webview's read/write commands, records it as the most recent
/// entry, rebuilds the menu, and tells the webview to load it.
///
/// Reused by every source of "open this path" that has already resolved to a real,
/// user-sanctioned file — the Open Recent menu here, and Finder file
/// associations and cold-start argv. `pick_database`'s own dialog-pick path calls
/// `add_recents` plus a main-thread-deferred `rebuild_menu` directly instead of this
/// function: it already does its own allowlist insert and already returns the file to the
/// webview as the command's result, so it does not need the `desktop-open-file` event.
///
/// `target` is a window label and is MANDATORY: an app-global broadcast would open the
/// file in every window at once. The allowlist insert and the recents bump stay
/// app-global on purpose — the user opened this file, and which window they happened to
/// open it from says nothing about where they may read it next.
fn deliver_open(app: &AppHandle, target: &str, path: PathBuf) {
    deliver_opens(app, target, &[path]);
}

/// `deliver_open` for a whole group of files, in the order the user asked for them.
///
/// The page sees exactly what it sees when the same multi-selection arrives while the app
/// is already running: one `desktop-open-file` per path, in order — so the LAST file
/// requested is the last one opened, and the one left active. What is batched is the
/// SHELL-side work: one allowlist lock, one change of the recents and at most one
/// `set_menu` for the group rather than one of each per file. That matters because the
/// caller with more than one path is `viewer_ready`, which runs on the main thread.
///
/// No lock is held across `rebuild_menu` or `emit` — `SessionAllowlist`'s guard is scoped
/// to the insert loop, and `add_recents` releases `RecentsStore`'s lock internally before
/// this function ever calls `rebuild_menu`. Nor does anything here wait for the disk: the
/// page's own open comes back through this thread, so it would wait as well.
fn deliver_opens(app: &AppHandle, target: &str, paths: &[PathBuf]) {
    if paths.is_empty() {
        return;
    }
    #[cfg(any(windows, target_os = "linux"))]
    count_as_opening(app, target, paths);
    {
        let allowlist = app.state::<SessionAllowlist>();
        for path in paths {
            allowlist.add_delivered(path.clone());
        }
    }
    if add_recents(app, paths) {
        rebuild_menu(app);
    }
    // `to_string_lossy` rather than handing `path` straight to `json!`: serde's `Path`
    // impl serializes via `to_str()` and errors (which `json!` then unwraps) on non-UTF-8
    // paths. Matches the `PickedFile.path` convention below rather than trusting every
    // path on the user's disk to be valid UTF-8.
    //
    // `emit_to` matches a listener registered for this label. bridge.js registers its
    // two listeners through `getCurrentWebviewWindow().listen`, which targets
    // `WebviewWindow { label }`; the plain `event.listen` it used before targeted
    // `Any`, which `emit_to`'s filter does NOT match (tauri 2.11.5 through 2.12.7,
    // `manager::emit_to::filter_target`). The two have to move together.
    //
    // One failed emit does not abandon the rest of the group: each path is a file the
    // user asked for, and each failure is reported on its own.
    for path in paths {
        if let Err(e) = app.emit_to(
            target,
            "desktop-open-file",
            serde_json::json!({ "path": path.to_string_lossy() }),
        ) {
            eprintln!(
                "could not deliver the open of {} to window {target}: {e}",
                path.display()
            );
        }
    }
}

/// Routes one "open this path" through the target window's ready latch: delivered now
/// if that webview's listener is live, parked for its `viewer_ready` if it is not.
///
/// Everything that opens a file into a window goes through here — the OS/Finder path
/// AND an Open Recent click — because a freshly created window is exactly the case
/// where the listener is not up yet, and an unparked delivery would land on nobody.
///
/// `path` is opened as it is: a link is resolved where a path comes in and nowhere later
/// (`delivered_files`, `startup_database_paths`), and never for an Open Recent entry
/// (`recent_link_refusal`).
fn open_into_window(app: &AppHandle, target: &str, path: PathBuf) {
    let state = window_state(&app.state::<Windows>(), target);
    let admitted = admit_open(&mut state.pending_open.lock().unwrap(), path);
    if !matches!(admitted, OpenAdmission::Refused(_)) {
        expect_open(app, Arc::clone(&state));
    }
    match admitted {
        OpenAdmission::Deliver(path) => deliver_open(app, target, path),
        OpenAdmission::Parked => {}
        // The one case where a file the user asked for is not going to be opened.
        // Said out loud for the same reason `droppable_paths` names what it skips:
        // silently discarding the tail of a selection is indistinguishable from a
        // broken feature, and is the exact failure this park was widened to fix.
        OpenAdmission::Refused(path) => eprintln!(
            "not opening {}: {MAX_PARKED_OPENS} files are already waiting for window \
             {target}'s page to finish loading",
            path.display()
        ),
    }
}

/// What macOS delivers at once, each path resolved and judged before it is parked or kept
/// (`opened_file`): `open` hands over the real file, an Apple Event the link (measured).
#[cfg(any(test, target_os = "macos"))]
fn delivered_files(allowlist: &SessionAllowlist, paths: &[PathBuf]) -> (Vec<PathBuf>, Vec<String>) {
    let mut refused = Vec::new();
    let files = paths.iter().filter_map(|path| {
        // A folder or a pipe with a database's name, which `real_file` takes as it is: here a click asked
        // for it, so it is told, from its entry alone. Not for a path the session holds.
        let no_file = is_looked_into(allowlist, path) && fs::symlink_metadata(path).is_ok_and(|entry| !entry.is_file() && !entry.is_symlink());
        let file = if no_file { Err(not_a_file(path)) } else { opened_file(allowlist, path) };
        file.map_err(|refusal| refused.push(refusal)).ok()
    });
    (files.collect(), refused)
}

/// What the user is told of a folder or a pipe handed over by its own name.
#[cfg(any(test, target_os = "macos"))]
fn not_a_file(path: &Path) -> String {
    let name = path.file_name().map_or_else(|| path.display().to_string(), |n| n.to_string_lossy().into_owned());
    format!("\"{name}\" is not a file.")
}

/// Whether `opened_file` would ask the volume about `path`: about any path the session does not
/// hold, if only whether it is a link. That alone can wait for a server that is gone.
#[cfg(any(test, target_os = "macos"))]
fn is_looked_into(allowlist: &SessionAllowlist, path: &Path) -> bool {
    assert_allowlisted(allowlist, path).is_err()
}

/// Whether a link is among the paths of a drop, the only ones it looks into (`droppable_paths`).
fn names_a_link(paths: &[PathBuf]) -> bool {
    paths.iter().any(|path| is_link(path).unwrap_or(false))
}

/// Opens in `target`'s window what was handed over to it at once: a drop (`dropped`), what macOS
/// delivers or the start arguments. `files_of` answers the files and what the user is told about
/// the others. Where it looks into a file (`apart`: what was handed over) it runs off the main
/// thread, which this is, and its answer comes back here for the grant, the recents and the open.
/// Everything keeps the order it came in (`handed_over::Queue`), here and then before the page is ready
/// (`open_into_window`, `drop_into_window`). A window closed meanwhile gets nothing: no grant, no recent
/// and no message.
fn hand_over(
    app: &AppHandle,
    target: &str,
    dropped: bool,
    apart: Option<Vec<PathBuf>>,
    files_of: impl FnOnce(&SessionAllowlist) -> (Vec<PathBuf>, Vec<String>) + Send + 'static,
) {
    let state = window_state(&app.state::<Windows>(), target);
    let shell = app.clone();
    let look = move || {
        let (files, refused) = files_of(&shell.state::<SessionAllowlist>());
        HandedOver { files, refused, dropped }
    };
    let Some(files) = apart else {
        let handed = look();
        let due = state.handed_over.lock().unwrap().known(handed);
        return open_due(app, target, due);
    };
    let Some(id) = state.handed_over.lock().unwrap().ask(MAX_LOOKS, files.len().min(MAX_DROPPED_PATHS)) else {
        return tell_user(app, Some(target), "Could Not Open", &past_the_looks(&files));
    };
    let (app, target) = (app.clone(), target.to_string());
    look_apart(LOOK_WAIT, look, move |look| {
        let (shell, label, state) = (app.clone(), target.clone(), Arc::clone(&state));
        let queued = app.run_on_main_thread(move || {
            if !is_current(&shell.state::<Windows>(), &label, &state) {
                eprintln!("window {label} closed before what was handed over to it had been looked into");
                return;
            }
            let due = state.handed_over.lock().unwrap().looked(id, look);
            open_due(&shell, &label, due);
        });
        if let Err(e) = queued {
            eprintln!("could not open what was handed over to window {target}: {e}");
        }
    });
}

/// What the user is told of `files`, handed over while `MAX_LOOKS` looks still run: each by its name.
fn past_the_looks(files: &[PathBuf]) -> Vec<String> {
    let waiting = format!(
        "SQLite Explorer is still waiting for {MAX_LOOKS} files opened before, as on a network drive that does \
         not answer. Not opened, try again later:"
    );
    let names = files.iter().map(|path| path.file_name().unwrap_or(path.as_os_str()).to_string_lossy().into_owned());
    std::iter::once(waiting).chain(names).collect()
}

/// Opens what is due in `target`'s window, oldest first, and tells the user what is not opened.
fn open_due(app: &AppHandle, target: &str, due: Vec<HandedOver>) {
    for HandedOver { files, refused, dropped } in due {
        if !refused.is_empty() {
            tell_user(app, Some(target), "Could Not Open", &refused);
        }
        if dropped {
            drop_into_window(app, target, files);
        } else {
            files.into_iter().for_each(|path| open_into_window(app, target, path));
        }
    }
}

/// The start arguments as the running app is asked to open them (`running_app`), which judges them
/// as it would its own: a path is made absolute here, in the folder it was given in, and a link stays
/// one. A switch is this process's, not a file.
#[cfg(any(test, windows, target_os = "linux"))]
fn arguments_to_hand_over(arguments: impl IntoIterator<Item = std::ffi::OsString>) -> Vec<std::ffi::OsString> {
    let files = arguments.into_iter().filter(|argument| !is_launch_switch(argument, || fs::symlink_metadata(argument).is_ok()));
    files
        .map(|argument| match argument.to_str() {
            Some(url) if url.starts_with("file://") => argument,
            _ => std::path::absolute(&argument).map_or(argument, PathBuf::into_os_string),
        })
        .collect()
}

/// How this app opens what a later start asks for: on a thread of that start's own its files are
/// looked at, which can wait for a volume, and on the main thread they are opened and the start is
/// answered (`running_app::take`). A start that is not answered opens them itself.
#[cfg(any(windows, target_os = "linux"))]
fn opens_for_later_starts(app: &AppHandle) -> impl Fn(running_app::Request, Box<dyn running_app::Line>) + Send + Sync + 'static {
    let app = app.clone();
    move |running_app::Request { activation, files }, line| {
        let (files, refused) = startup_database_paths(files);
        let shell = app.clone();
        let open = move || {
            let running = || shell.try_state::<running_app::RunningApp>().is_some_and(|running| running.takes());
            running_app::take(line, running, || open_for_a_later_start(&shell, &activation, files, refused));
        };
        // By GTK's loop, not Tauri's, which stands still while GTK has a box open over its file dialog
        // (to replace a file): the start would give up and open a file here a second time.
        #[cfg(target_os = "linux")]
        gtk::glib::timeout_add_once(std::time::Duration::ZERO, open);
        #[cfg(windows)]
        if let Err(e) = app.run_on_main_thread(open) {
            eprintln!("could not open what another start asked for: {e}");
        }
    }
}

/// Whether files opened from outside come to this app (Windows, Linux) or start one of their own: not
/// once this one is ending, nor while an update has hidden its windows. macOS decides that itself.
pub(crate) fn take_later_starts(app: &AppHandle, take: bool) {
    #[cfg(any(windows, target_os = "linux"))]
    if let Some(running) = app.try_state::<running_app::RunningApp>() {
        if take {
            running.go_on(opens_for_later_starts(app));
        } else {
            running.stop();
        }
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    let _ = (app, take);
}

/// How long a file sent to a window's page counts as being opened there. One the page has opened is
/// known sooner, by its report; this is for one it could not open.
#[cfg(any(test, windows, target_os = "linux"))]
const OPENING: std::time::Duration = std::time::Duration::from_secs(60);

/// `paths` are sent to window `label`'s page now: they count for it until it has opened them.
#[cfg(any(windows, target_os = "linux"))]
fn count_as_opening(app: &AppHandle, label: &str, paths: &[PathBuf]) {
    let now = std::time::Instant::now();
    window_state(&app.state::<Windows>(), label).opening.lock().unwrap().extend(paths.iter().map(|path| (path.clone(), now)));
}

/// How many databases window `label` has open or is about to, those included that wait for its page to
/// load (`pending_open`), are looked into or wait for one that is (`handed_over`). A new one that was never saved has no path and is not counted: the
/// page then has to say itself that it takes no more.
#[cfg(any(test, windows, target_os = "linux"))]
fn databases_in(windows: &Windows, open_files: &OpenFiles, label: &str, now: std::time::Instant) -> usize {
    let open = native::open_in(open_files, label);
    let state = window_state(windows, label);
    let mut opening = state.opening.lock().unwrap();
    opening.retain(|path, sent| now.duration_since(*sent) < OPENING && !open.contains(path));
    let (parked, handed_over) = (state.pending_open.lock().unwrap(), state.handed_over.lock().unwrap());
    let waiting = handed_over.waiting().flat_map(|handed| &handed.files).chain(parked.parked()).filter(|path| !open.contains(*path));
    open.len() + opening.keys().chain(waiting).collect::<HashSet<_>>().len() + handed_over.looked_into()
}

/// The one of the `live` windows that has `file` open, or is about to.
#[cfg(any(test, windows, target_os = "linux"))]
fn window_with(windows: &Windows, open_files: &OpenFiles, live: &[String], file: &Path) -> Option<String> {
    let about_to = |label: &&String| {
        let state = window_state(windows, label);
        let sent = state.opening.lock().unwrap().get(file).is_some_and(|sent| sent.elapsed() < OPENING);
        sent
            || state.pending_open.lock().unwrap().parked().any(|parked| parked == file)
            || state.handed_over.lock().unwrap().waiting().any(|handed| handed.files.iter().any(|waiting| waiting == file))
    };
    native::window_with(open_files, file).filter(|label| live.contains(label)).or_else(|| live.iter().find(about_to).cloned())
}

/// The window that opens `more` databases: `target`, or where it has no room for all of them, another
/// that has. `None` where none does. A window opens `MAX_NATIVE_SIDECARS` at most, and says of the next
/// one only that it cannot.
#[cfg(any(test, windows, target_os = "linux"))]
fn window_with_room(windows: &Windows, open_files: &OpenFiles, live: &[String], target: &str, more: usize) -> Option<String> {
    let has_room = |label: &&str| databases_in(windows, open_files, label, std::time::Instant::now()) + more <= native::MAX_NATIVE_SIDECARS;
    let others = live.iter().map(String::as_str).filter(|label| *label != target);
    std::iter::once(target).chain(others).find(has_room).map(str::to_string)
}

/// Each window with those of `files` it is to open, in order: the one that has a file open already
/// (`window_with`) shows it, and `target` opens the others.
#[cfg(any(test, windows, target_os = "linux"))]
fn windows_to_open_in(files: Vec<PathBuf>, target: &str, window_with: impl Fn(&Path) -> Option<String>) -> Vec<(String, Vec<PathBuf>)> {
    let mut opens: Vec<(String, Vec<PathBuf>)> = Vec::new();
    for file in files {
        let label = window_with(&file).unwrap_or_else(|| target.to_string());
        match opens.iter_mut().find(|(window, _)| *window == label) {
            Some((_, files)) => files.push(file),
            None => opens.push((label, vec![file])),
        }
    }
    opens
}

/// Opens a later start's files as tabs in the window used last, or where that one is full, in another
/// or a new one. Where it has none to open and none to tell about, it gets a new window, as that start
/// by itself would have shown one. The window comes to the front. Whether they are this app's now: not
/// where no window is left or a page still loading has no room for them, which would lose them.
#[cfg(any(windows, target_os = "linux"))]
fn open_for_a_later_start(app: &AppHandle, activation: &str, files: Vec<PathBuf>, refused: Vec<String>) -> bool {
    let mut live: Vec<String> = app.webview_windows().into_keys().collect();
    live.sort();
    let Some(target) = target_window(app) else { return false };
    if files.is_empty() && refused.is_empty() {
        let Some(label) = open_new_window(app) else { return false };
        bring_to_front(app, &label, activation);
        return true;
    }
    let (windows, open_files) = (app.state::<Windows>(), app.state::<OpenFiles>());
    let with = |file: &Path| window_with(&windows, &open_files, &live, file);
    // Together in one window, as they were selected.
    let more = files.iter().filter(|file| with(file).is_none()).count();
    let target = match window_with_room(&windows, &open_files, &live, &target, more) {
        Some(label) => label,
        None => match open_new_window(app) {
            Some(label) => label,
            None => return false,
        },
    };
    let opens = windows_to_open_in(files, &target, with);
    if !opens.iter().all(|(label, files)| has_room_for(&window_state(&windows, label).pending_open.lock().unwrap(), files)) {
        return false;
    }
    if !refused.is_empty() {
        tell_user(app, Some(&target), "Could Not Open", &refused);
    }
    let front = opens.last().map_or_else(|| target.clone(), |(label, _)| label.clone());
    for (label, files) in opens {
        let handed = HandedOver { files, refused: Vec::new(), dropped: false };
        let due = window_state(&windows, &label).handed_over.lock().unwrap().known(handed);
        open_due(app, &label, due);
    }
    bring_to_front(app, &front, activation);
    true
}

/// Shows window `label`, or the one Quit's question is on (`quit_asked_on`), in front of the other
/// programs' windows, as the user's own click that started the other process allows: with what the
/// desktop gave that process (Linux, `running_app::activation`), or by its leave (Windows,
/// `running_app_pipe`). A system that refuses marks the window as wanting attention instead.
#[cfg(any(windows, target_os = "linux"))]
fn bring_to_front(app: &AppHandle, label: &str, activation: &str) {
    let asked_on = quit_asked_on();
    let Some(window) = app.get_webview_window(asked_on.as_deref().unwrap_or(label)) else { return };
    #[cfg(target_os = "linux")]
    let shown = window.gtk_window().map(|window| {
        use gtk::prelude::GtkWindowExt;
        if !activation.is_empty() {
            window.set_startup_id(activation);
        }
        window.present_with_time(running_app::time_of(activation));
    });
    #[cfg(windows)]
    let shown = {
        let _ = activation;
        show_window_or_its_question(&window)
    };
    if let Err(e) = shown {
        eprintln!("could not bring window {label} to the front: {e}");
    }
}

/// Shows `window` in front (Windows), or the message box open over it: a window behind its own
/// question has the keyboard and can do nothing with it. A menu left open in it is closed first,
/// which would hold the opening of a file until it is.
#[cfg(windows)]
fn show_window_or_its_question(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;
    use windows_sys::Win32::UI::WindowsAndMessaging::{EndMenu, GetLastActivePopup, SetForegroundWindow};
    let hwnd = window.hwnd()?.0 as windows_sys::Win32::Foundation::HWND;
    // Looked up before the window is restored, which makes it the last active one itself. A window is
    // disabled while a message box is open over it. SAFETY: a live window of this app, on its own thread,
    // whose menu, if one is open, `EndMenu` ends.
    let question = unsafe {
        EndMenu();
        (IsWindowEnabled(hwnd) == 0).then(|| GetLastActivePopup(hwnd)).filter(|&popup| popup != hwnd)
    };
    window.unminimize()?;
    match question {
        // SAFETY: takes a window, which may be gone by now: 0 then.
        Some(question) if unsafe { SetForegroundWindow(question) } != 0 => Ok(()),
        _ => window.set_focus(),
    }
}

/// Upper bound on how many files one drop may open. `MAX_NATIVE_SIDECARS` is the
/// smallest per-window database cap any engine imposes, so forwarding more than this
/// could only produce refusals from the page — while still costing an allowlist entry
/// and a `stat` each. Dropping a folder full of databases is a plausible accident;
/// this is what keeps it bounded.
const MAX_DROPPED_PATHS: usize = native::MAX_NATIVE_SIDECARS;

/// Whether a path's extension names a SQLite database, by the same list the Open
/// dialog filters on and `bundle.fileAssociations` registers with LaunchServices.
/// Lowercased first: the drop comes from a case-insensitive filesystem, where
/// `Chinook.SQLite` is the same kind of file as `chinook.sqlite`.
fn has_database_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .is_some_and(|ext| DB_EXTENSIONS.contains(&ext.as_str()))
}

/// A switch, not a file: what a browser engine or a test driver passes
/// (--remote-debugging-port=…, --user-data-dir=…, macOS's -psn_…). Neither a file
/// manager nor an association passes one. An argument that starts with '-' but names
/// something that is there (`exists`; "-x.db" in the current folder) is a file.
#[cfg(any(test, windows, target_os = "linux"))]
fn is_launch_switch(argument: &std::ffi::OsStr, exists: impl FnOnce() -> bool) -> bool {
    argument.as_encoded_bytes().first() == Some(&b'-') && !exists()
}

/// The path a launch argument names: what its `file://` URL holds, or the argument itself.
#[cfg(any(test, windows, target_os = "linux"))]
fn launch_path(argument: &std::ffi::OsStr) -> Result<PathBuf, String> {
    match argument.to_str().filter(|value| value.starts_with("file://")) {
        Some(url) => tauri::Url::parse(url)
            .map_err(|error| error.to_string())
            .and_then(|url| url.to_file_path().map_err(|_| "not a local file URL".to_string())),
        None => Ok(PathBuf::from(argument)),
    }
}

/// Whether a link is among the launch arguments, the only ones a start looks into
/// (`startup_database_paths`). Any other start resolves its arguments where it stands, before the
/// page asks whether an open is on its way (`opens_waiting`).
#[cfg(any(test, windows, target_os = "linux"))]
fn starts_by_a_link(arguments: &[std::ffi::OsString]) -> bool {
    arguments.iter().any(|argument| launch_path(argument).is_ok_and(|path| is_link(&path).unwrap_or(false)))
}

/// Linux desktop files pass URLs; Windows associations pass paths. These are
/// OS launch arguments, never page-provided grants. Resolve them before the
/// ready latch so an early launch cannot lose its file-open request.
/// Returns the paths to open, and for each launch argument that could not be opened
/// the sentence the user is told.
#[cfg(any(test, windows, target_os = "linux"))]
fn startup_database_paths(arguments: impl IntoIterator<Item = std::ffi::OsString>) -> (Vec<PathBuf>, Vec<String>) {
    let mut refused: Vec<String> = Vec::new();
    let paths: Vec<PathBuf> = arguments.into_iter().filter_map(|argument| {
        // Any failure to look it up leaves it a switch: a switch's text is not a path
        // (`--user-data-dir=C:\…` is not even a valid name on Windows) and must not
        // draw a dialog.
        if is_launch_switch(&argument, || fs::symlink_metadata(&argument).is_ok()) {
            eprintln!("ignoring launch switch {}", argument.to_string_lossy());
            return None;
        }
        let path = match launch_path(&argument) {
            Ok(path) => path,
            Err(error) => {
                refused.push(format!("SQLite Explorer could not open {}: {error}.", argument.to_string_lossy()));
                return None;
            }
        };
        // As a drop (`droppable_paths`): only a link is looked into, any other goes by its name.
        let link = is_link(&path).unwrap_or(false);
        let path = match if link { real_file(&path) } else { Ok(path) } {
            Ok(file) => file,
            Err(refusal) => {
                refused.push(refusal);
                return None;
            }
        };
        match resolve_for_guard(&path) {
            Resolved::Canonical(path) if link || has_database_extension(&path) => Some(path),
            Resolved::Canonical(path) => {
                eprintln!("ignoring start argument (not a database extension): {}", path.display());
                None
            }
            Resolved::Missing => {
                let name = path.file_name().map_or_else(|| path.display().to_string(), |n| n.to_string_lossy().into_owned());
                refused.push(format!("SQLite Explorer could not open \"{name}\": it does not exist."));
                None
            }
            Resolved::Unresolvable(sentence) => {
                refused.push(sentence);
                None
            }
        }
    }).collect();
    let (files, past) = regular_files(paths);
    refused.extend(past);
    (files, refused)
}

/// The subset of a drop worth opening: the paths with a database's extension, and of the links
/// what `file_of` takes (`opened_file`). Any other file is left alone, as the `-wal` and `-shm`
/// dropped with a database are: not opened to look inside, and named on stderr only.
fn droppable_paths(
    paths: &[PathBuf],
    file_of: impl Fn(&Path) -> Result<PathBuf, String>,
) -> (Vec<PathBuf>, Vec<String>) {
    let mut refused: Vec<String> = Vec::new();
    let (files, past) = regular_files(paths.iter().filter_map(|path| {
        if !has_database_extension(path) && !is_link(path).unwrap_or(false) {
            eprintln!("ignoring dropped file (not a database extension): {}", path.display());
            return None;
        }
        file_of(path).map_err(|refusal| refused.push(refusal)).ok()
    }));
    refused.extend(past);
    (files, refused)
}

/// The regular files among `paths`, at most `MAX_DROPPED_PATHS` of them, and where there are more, what
/// the user is told: they are not looked at past the first of those.
///
/// The regular-file check is a USABILITY filter, not the security boundary — a dropped
/// `.sqlite` that is really a FIFO or a device node still has to get past
/// `read_regular_file`'s own `is_file` check (and its `O_NONBLOCK`) before a single
/// byte is read. What it buys is that dropping a folder on the window does nothing at
/// all instead of allowlisting a path and handing the page one it cannot open.
///
/// Every other rejection says so on stderr: a drop that silently does nothing is
/// indistinguishable from a broken feature, which is exactly how this feature spent a
/// release being dead code.
fn regular_files(paths: impl IntoIterator<Item = PathBuf>) -> (Vec<PathBuf>, Option<String>) {
    let mut keep: Vec<PathBuf> = Vec::new();
    for path in paths {
        match fs::metadata(&path) {
            Ok(meta) if meta.is_file() => {}
            Ok(_) => {
                eprintln!(
                    "ignoring dropped path (not a regular file): {}",
                    path.display()
                );
                continue;
            }
            Err(e) => {
                eprintln!("ignoring dropped path ({e}): {}", path.display());
                continue;
            }
        }
        if keep.len() == MAX_DROPPED_PATHS {
            let name = path.file_name().map_or_else(|| path.display().to_string(), |n| n.to_string_lossy().into_owned());
            return (keep, Some(format!("SQLite Explorer opens at most {MAX_DROPPED_PATHS} databases at once. \"{name}\" and any after it were not opened.")));
        }
        keep.push(path);
    }
    (keep, None)
}

/// `deliver_open`'s sibling for a native window drag-drop: the same allowlist grant
/// and the same recents bump, for a whole batch, delivered as ONE array to ONE
/// window's page.
///
/// The path authority is the point. These paths come from the OS's drag-drop
/// handler — the user dragged those exact files onto that exact window — which is
/// the same provenance as a Finder open and gets the same treatment. The webview
/// cannot reach this route at all: there is no command behind it (the only one in
/// this whole flow is `viewer_ready`, which takes no arguments), so the page can
/// only ever RECEIVE paths the shell already observed. Tauri suppresses HTML5 file
/// drops in the webview, so this handler is the only place drop paths exist.
///
/// A separate event from `desktop-open-file` because it carries an ARRAY: the page's
/// `onDragDropPaths` handler opens them in order. If the page never registered it —
/// an older viewer-dist — `emit_to` simply reaches no listener and returns `Ok`; the
/// paths stay allowlisted and nothing else happens.
fn deliver_drop(app: &AppHandle, target: &str, paths: Vec<PathBuf>) {
    if paths.is_empty() {
        return;
    }
    #[cfg(any(windows, target_os = "linux"))]
    count_as_opening(app, target, &paths);
    {
        let allowlist = app.state::<SessionAllowlist>();
        for path in &paths {
            allowlist.add_delivered(path.clone());
        }
    }
    if add_recents(app, &paths) {
        rebuild_menu(app);
    }
    // `to_string_lossy` for the same reason `deliver_open` uses it: serde's `Path`
    // impl panics through `json!` on a non-UTF-8 path.
    let payload: Vec<String> = paths
        .iter()
        .map(|path| path.to_string_lossy().into_owned())
        .collect();
    if let Err(e) = app.emit_to(
        target,
        "desktop-drag-drop",
        serde_json::json!({ "paths": payload }),
    ) {
        eprintln!("could not deliver the drop to window {target}: {e}");
    }
}

/// `open_into_window`'s sibling for a drop, already filtered (`droppable_paths`): routes it
/// through the TARGET WINDOW'S ready latch.
///
/// `target` is the window the OS reported the drop on, never the focused one — a
/// drop is aimed with the pointer, so the window under it is the answer even if
/// focus is elsewhere.
fn drop_into_window(app: &AppHandle, target: &str, paths: Vec<PathBuf>) {
    if paths.is_empty() {
        return;
    }
    let state = window_state(&app.state::<Windows>(), target);
    expect_open(app, Arc::clone(&state));
    let admitted = admit_drop(&mut state.pending_open.lock().unwrap(), paths);
    if let Some(paths) = admitted {
        deliver_drop(app, target, paths);
    }
}

/// An open is likely in `state`'s window: its Open dialog is up (`pick_database`),
/// or a path the OS delivered (`open_into_window`) or dropped (`drop_into_window`)
/// is on its way to its page, delivered or parked. The window's spare sidecar starts
/// now, on a thread of its own, so the first native open binds it rather than start
/// the runtime (`native::replenish_spare`: none without the native engine, at most
/// one per window and one start at a time, however often this runs). Never at a
/// window's creation, so a window that opens nothing keeps no sidecar. It holds no
/// database and the page cannot reach it; a page that calls `pick_database` gains
/// that window's one spare process and nothing else.
fn expect_open(app: &AppHandle, state: Arc<WindowState>) {
    let app = app.clone();
    std::thread::spawn(move || native::replenish_spare(&app, &state.sidecars));
}

/// How many OS opens may sit parked at once, across however many `Opened` events they
/// arrived on. More than the `MAX_NATIVE_SIDECARS` databases a window opens: the page refuses
/// the rest and names them all in one message (db-tabs.js `tellWindowFull`), as it does once
/// it is ready. The bound only keeps the queue finite; what is past it is named on stderr.
const MAX_PARKED_OPENS: usize = 256;

/// How many looks into files handed over may run for one window at once (`hand_over`).
const MAX_LOOKS: usize = MAX_DROPPED_PATHS;

/// Cold-start/reopen race this whole module exists to close: macOS can deliver
/// `RunEvent::Opened` (Finder double-click, "Open With", drag-onto-dock/icon) before the
/// webview has finished booting far enough to have registered its `onOpenFile` listener —
/// fire the event at that point and it lands on nobody, silently losing the open. Paths
/// are parked here until `viewer_ready` reports the listener is live.
#[derive(Default)]
struct PendingOpenState {
    ready: bool,
    /// Parked OS opens, oldest first, at most `MAX_PARKED_OPENS` of them.
    ///
    /// A QUEUE, not the single slot this used to be. Finder hands a multi-selection
    /// over as several independent admits (`RunEvent::Opened`'s `urls` is a `Vec`, and
    /// macOS may split one selection across events), and on a COLD START every one of
    /// them lands before the page is ready — so a slot that kept only the newest
    /// opened exactly one of the user's five databases and said nothing about the
    /// other four. Warm, the same selection already opened all five; this is what
    /// makes the cold path agree.
    ///
    /// Bounded rather than replaced — the drop lane's opposite choice below — because
    /// each admit here is a whole separate user request, so "the newest wins" would
    /// still be discarding requested work; a drop is one gesture whose entire batch
    /// arrives in a single event, so a later drop genuinely supersedes it.
    open: Vec<PathBuf>,
    /// The same park, for a drag-drop batch. A SECOND slot rather than sharing
    /// `open`, because the two travel to the page as different events with different
    /// shapes (`desktop-open-file` per path, `desktop-drag-drop` with an array)
    /// — a single slot could not remember which one a parked entry was. They are
    /// independent: an OS open and a drop that both land mid-reload are two distinct
    /// user actions and both are honoured.
    ///
    /// A drop is normally delivered live — the user is dragging onto a window they
    /// can see, so its page is up. The window this exists for is a page RELOAD
    /// (`on_page_load`'s `Started` drops the latch), where the drop would otherwise
    /// be emitted at a torn-down listener and lost.
    dropped: Option<Vec<PathBuf>>,
}

#[cfg(any(test, windows, target_os = "linux"))]
impl PendingOpenState {
    /// The files in both slots.
    fn parked(&self) -> impl Iterator<Item = &PathBuf> {
        self.open.iter().chain(self.dropped.iter().flatten())
    }
}

/// What one `viewer_ready` releases. Both slots are drained under the same lock, so
/// a page that signals twice cannot re-flush either.
#[derive(Default, Debug, PartialEq, Eq)]
struct Flushed {
    /// Every parked open, oldest first; empty when there was nothing parked.
    open: Vec<PathBuf>,
    dropped: Option<Vec<PathBuf>>,
}

/// What admitting one open decided. Three outcomes rather than an `Option`, because the
/// third — a park that is already full — is a file the user asked for and will not get,
/// and the caller has to be able to name it.
#[derive(Debug, PartialEq, Eq)]
enum OpenAdmission {
    /// The window's page is live: deliver it now.
    Deliver(PathBuf),
    /// Parked for that window's next `viewer_ready`.
    Parked,
    /// Refused: `MAX_PARKED_OPENS` are already waiting. Hands the path back so the
    /// caller can say which file it is refusing.
    Refused(PathBuf),
}

/// Admits one open request: delivered immediately once ready, otherwise appended to the
/// park. A pure state transition with no I/O of its own, so callers only ever hold
/// `pending_open`'s lock for the span of this one call, never across the `deliver_open`
/// its `Deliver` result gates.
///
/// Arrival ORDER is the contract, both here and in `mark_ready`'s oldest-first drain: the
/// page opens them in the order it receives them, so the last file the user asked for is
/// the last one opened and the one left active — matching what a warm multi-selection
/// already does. So one that is parked already moves to the end, and takes no second place.
fn admit_open(state: &mut PendingOpenState, path: PathBuf) -> OpenAdmission {
    if state.ready {
        return OpenAdmission::Deliver(path);
    }
    state.open.retain(|parked| *parked != path);
    if state.open.len() >= MAX_PARKED_OPENS {
        OpenAdmission::Refused(path)
    } else {
        state.open.push(path);
        OpenAdmission::Parked
    }
}

/// The same admission for a whole dropped batch, into its own slot. SINGLE-slot, unlike
/// `admit_open`'s queue — a second drop arriving while one is still parked REPLACES it
/// rather than appending, because one drop is one complete gesture: the user let go of
/// those files, then let go of these, and the later batch supersedes the earlier one.
/// That is also what keeps this park bounded no matter how long a reload takes or how
/// many times the user drops during it (`droppable_paths` caps the batch itself).
fn admit_drop(state: &mut PendingOpenState, paths: Vec<PathBuf>) -> Option<Vec<PathBuf>> {
    if state.ready {
        Some(paths)
    } else {
        state.dropped = Some(paths);
        None
    }
}

/// Flips the ready flag and hands back whatever was parked, if anything. Idempotent by
/// construction — `ready` was already `true` and both slots were already emptied by the
/// first call (`mem::take` leaves the queue empty, exactly as `Option::take` leaves the
/// drop slot `None`) — so a second `viewer_ready` invocation (there is no reason for the
/// webview to send one, but nothing here assumes it won't) cannot re-flush a path that
/// already went out.
fn mark_ready(state: &mut PendingOpenState) -> Flushed {
    state.ready = true;
    Flushed {
        open: std::mem::take(&mut state.open),
        dropped: state.dropped.take(),
    }
}

/// Drops the ready latch when a window's page goes away, so the next page has to
/// signal for itself.
///
/// This closes the reload gap the previous task deferred: the latch used to be
/// one-way, so an open arriving in the sub-second window between a reload and the new
/// page's listener registration was emitted at a torn-down listener and lost. The
/// signal it needed is `PageLoadEvent::Started` — wry's `didCommitNavigation`, which
/// fires before the new document's first script, so it can never race ahead of the
/// `viewer_ready` it is resetting.
fn mark_not_ready(state: &mut PendingOpenState) {
    state.ready = false;
}

/// Whether a parked open waits for this window's page, asked by the page as it starts
/// (`desktop-host.js` `start`): the open then brings the window's first database, so the
/// page does not start an empty one only to throw it away. Read only, for the calling
/// window, and no path: the page learns nothing that the same open's event would not tell
/// it a moment later. A yes holds until that window's `viewer_ready`, the one thing that
/// takes an open out of the park; a no may be out of date by then, and the page opens
/// what arrives as it opens any file. Neither a parked drop is counted nor a file still being
/// looked into (`hand_over`): the page then starts its empty database, which the open replaces.
#[tauri::command]
fn opens_waiting(window: tauri::Window, windows: State<Windows>) -> bool {
    has_waiting_open(&window_state(&windows, window.label()).pending_open.lock().unwrap())
}

/// Whether `files` can be opened in a window or parked for it without one being refused
/// (`admit_open`). One that is parked already takes no more room.
#[cfg(any(test, windows, target_os = "linux"))]
fn has_room_for(state: &PendingOpenState, files: &[PathBuf]) -> bool {
    state.ready || state.open.len() + files.iter().filter(|file| !state.open.contains(file)).count() <= MAX_PARKED_OPENS
}

fn has_waiting_open(state: &PendingOpenState) -> bool {
    !state.open.is_empty()
}

/// Reports that the webview's `onOpenFile` listener is live, flushing EVERY Finder/
/// cold-start open that arrived before it could have been heard — a multi-selection
/// parks as many paths as it names. Deliberately **not** `(async)` like
/// the dialog commands above: a sync command invoked over the tauri:// protocol already
/// runs on the main thread, which is exactly what the `deliver_opens` call below needs —
/// it reaches `rebuild_menu`'s `set_menu`, main-thread-only on macOS. Marking this `(async)`
/// would move it onto the async runtime and reintroduce the same class of bug the dialog
/// commands' `(async)` comment exists to prevent, just in the opposite direction. Takes no
/// arguments and returns nothing the webview can act on — nothing it sends can steer which
/// path gets delivered, only whether a path already queued by an OS event gets released.
/// Reports readiness for the calling window only — `window` comes from Tauri's own
/// webview identity, so one window cannot flush another's parked open.
#[tauri::command]
fn viewer_ready(app: AppHandle, window: tauri::Window, windows: State<Windows>) {
    let label = window.label().to_string();
    let state = window_state(&windows, &label);
    let flushed = mark_ready(&mut state.pending_open.lock().unwrap());
    // Oldest first, so a cold-start multi-selection reaches the page in the order the
    // user picked it — `deliver_opens` is a no-op when nothing was parked.
    deliver_opens(&app, &label, &flushed.open);
    if let Some(paths) = flushed.dropped {
        deliver_drop(&app, &label, paths);
    }
}

/// The app's commands. A function so the handler closure takes its type from
/// the signature: `generate_handler!` bound to a `let` cannot infer it, and the
/// measurement build (`qa_ipc_bench::with_commands`) wraps this list.
fn app_commands() -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        pick_database,
        read_database_bytes,
        database_unchanged,
        database_writable,
        pick_import_source,
        read_import_text,
        save_database,
        save_file_as,
        load_settings,
        save_settings,
        set_title,
        adjust_zoom,
        set_unsaved_state,
        opens_waiting,
        viewer_ready,
        native::native_available,
        native::native_open,
        native::native_rpc,
        native::native_read_page,
        native::native_stop_console,
        native::native_close,
        native::native_export_database,
        native::native_export_table,
        clipboard::copy_ticket,
        clipboard::write_copy
    ]
}

/// The JavaScriptCore option WebKitGTK's web process reads from its environment.
#[cfg(target_os = "linux")]
pub(crate) const JSC_SHARED_ARRAY_BUFFER: &str = "JSC_useSharedArrayBuffer";

/// Linux: JavaScriptCore's SharedArrayBuffer for the web processes WebKitGTK
/// starts, which inherit this process's environment. On WebKitGTK the app's
/// tauri:// page is never cross-origin isolated, whatever COOP and COEP arrive
/// (wry registers the scheme secure but not CORS-enabled, and webkit2gtk 2.0.2
/// binds no API that changes it), and without this option the page cannot post
/// shared memory to a worker ("The object can not be cloned."), so the
/// WebAssembly console had no Stop (measured on WebKitGTK 2.52.6). The page
/// still offers Stop only once its worker showed the memory reaches it shared
/// (console-stop.ts `SHARED_WORDS_PROBE`), so a value the user set, 0 included,
/// is left as it is. First in `run`: `set_var` is sound only while no other
/// thread reads the environment. No child the shell starts itself inherits it:
/// a sidecar's environment is `SPAWN_ENV_ALLOWLIST`, and `install_with_dpkg`
/// removes it. What it gives a page is in docs/internals/page-and-shell.md, "Cross-origin isolation".
#[cfg(target_os = "linux")]
fn share_memory_with_web_workers() {
    if std::env::var_os(JSC_SHARED_ARRAY_BUFFER).is_none() {
        std::env::set_var(JSC_SHARED_ARRAY_BUFFER, "1");
    }
}

/// The app's context. `generate_context!` embeds the assets and the
/// configuration, so it is expanded here once, for `run` and for the test that
/// holds the update helper's key to the configuration's.
fn app_context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

pub fn run() {
    // Before anything else, while this is the only thread (Linux).
    #[cfg(target_os = "linux")]
    share_memory_with_web_workers();
    // Before anything is built: a start while the app runs hands it its files and ends here.
    #[cfg(any(windows, target_os = "linux"))]
    let running = match running_app::start(arguments_to_hand_over(std::env::args_os().skip(1))) {
        running_app::Start::HandedOver => return,
        running_app::Start::Here(running) => running,
    };
    // Read first: a bench build without its run directory stops here, before
    // anything starts.
    #[cfg(feature = "qa-ipc-bench")]
    let bench = qa_ipc_bench::Bench::from_env();
    // SECURITY: `navigation_pin` keeps every webview on the viewer's own origin; see
    // `is_app_navigation` for the exfiltration channel it closes.
    //
    // SECURITY NOTE (`dangerousDisableAssetCspModification: ["style-src"]`): Tauri
    // normally rewrites the configured CSP, adding nonces for the HTML's inline
    // styles. Per the CSP spec, the PRESENCE of a hash/nonce in style-src makes
    // browsers ignore 'unsafe-inline' — which silently revoked the very allowance
    // the viewer's CodeMirror console needs for its runtime style injection
    // (autocomplete tooltip, a11y clipping). The opt-out is scoped to style-src
    // only: script-src remains Tauri-managed, hashed, and eval-free. Found live by
    // smoke step 32 (autocomplete dead, aria announcements rendering visibly).
    // SECURITY: the CSP in `tauri.conf.json` sets `base-uri`, `form-action` and
    // `frame-ancestors` to 'none' explicitly, because `default-src` covers none of
    // them — without them a <base> tag could redirect relative URLs and a form post
    // could push data out. `frame-ancestors` takes effect only from a response
    // header, never a <meta> tag. The file is strict JSON and cannot carry this
    // comment; `the_csp_sets_what_default_src_does_not_cover` holds the directives.
    let builder = tauri::Builder::default();
    // The driver can evaluate page scripts, so require BOTH an explicit debug
    // feature and a runner-selected port. Normal builds register no driver and
    // keep the same CSP, capabilities, bridge, and native file authority.
    #[cfg(all(feature = "qa-webdriver", debug_assertions))]
    let builder = match std::env::var("SQLITE_EXPLORER_QA_WEBDRIVER_PORT") {
        Ok(value) => {
            let port = value
                .parse::<std::num::NonZeroU16>()
                .expect("SQLITE_EXPLORER_QA_WEBDRIVER_PORT must be a nonzero u16");
            builder
                .append_invoke_initialization_script(include_str!("../qa-observer.js"))
                .plugin(tauri_plugin_wdio_webdriver::init_with_port(port.get()))
        }
        Err(std::env::VarError::NotPresent) => builder,
        Err(error) => panic!("Invalid QA WebDriver port: {error}"),
    };
    let builder = builder.plugin(navigation_pin());
    #[cfg(target_os = "macos")]
    let builder = builder.on_web_content_process_terminate(|webview| {
        if let Some(sentence) = lost_with_the_page(page_process_ended(webview)) {
            tell_user(webview.app_handle(), Some(webview.window().label()), "Unsaved Changes Lost", &[sentence]);
        }
    });
    // Ctrl+Q and Ctrl+Shift+N while a Windows webview has the keyboard; see
    // `shell_keys`. After the pin, so a webview gets its request pin first.
    #[cfg(windows)]
    let builder = builder.plugin(shell_keys::plugin());
    let builder = builder
        .plugin(tauri_plugin_dialog::init())
        // Driven from Rust only (`updater`): the capability set grants the page none
        // of its commands.
        .plugin(tauri_plugin_updater::Builder::new().build())
        // App-global: paths the user picked (layer 1 of the path authority), the
        // shared menu bar's theme checkmarks, and the one recents MRU. Everything
        // that belongs to a single window — its sidecar registry, its zoom, its
        // parked open — lives in `Windows`, keyed by window label.
        .manage(SessionAllowlist::default())
        .manage(ImportSourceAllowlist::default())
        .manage(ThemeMenu::default())
        .manage(RecentsStore::default())
        .manage(StateWriter::default())
        .manage(RecentMenu::default())
        .manage(updater::UpdaterMenu::default())
        .manage(Windows::default())
        // App-global on purpose, and the ONLY native state that is: it is the
        // only place with a view ACROSS windows, which is what "this file is
        // already open somewhere else" needs.
        .manage(OpenFiles::default())
        // Window lifecycle: who has focus, and what a close has to tear down.
        .on_window_event(|window, event| match event {
            // Which window a menu item acts on. The menu bar is shared by every
            // window on macOS, so without this ⌘S would go to all of them.
            tauri::WindowEvent::Focused(true) => {
                note_focus(&window.state::<Windows>(), window.label())
            }
            // Drag-and-drop open. The webview never sees these paths on its own —
            // Tauri installs wry's drag-drop handler and suppresses the HTML5 file
            // drop, so `DataTransfer.files` is empty in the page and the OS-reported
            // paths exist ONLY here. That is why the shell has to forward them, and
            // why forwarding them is not a widening: it is the same OS-delivered user
            // intent a Finder open carries, so it takes the same allowlist grant.
            //
            // `window` is the window the drop landed on, so the routing is exact —
            // `drop_into_window` addresses that label and no other. `Enter`/`Over`/
            // `Leave` are deliberately unhandled: only the completed `Drop` names
            // files the user actually let go of.
            //
            // This rides the WINDOW event rather than `on_webview_event` because the
            // viewer's webview fills its window (`WebviewKind::WindowContent`), which
            // is what tauri-runtime-wry routes to `SynthesizedWindowEvent::DragDrop`.
            // Enabling `tauri/unstable` would make it a `WindowChild` and move the
            // event to `on_webview_event` instead —
            // `drag_drop_rides_the_window_event` is the lockstep.
            tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => {
                let apart = names_a_link(paths).then(|| paths.clone());
                let paths = paths.clone();
                hand_over(window.app_handle(), window.label(), true, apart, move |allowlist| {
                    droppable_paths(&paths, |path| opened_file(allowlist, path))
                });
            }
            // Unsaved work is not discarded without asking. Answered from the
            // value the page already pushed (see `UnsavedState`) — this handler
            // is synchronous and cannot await the webview. The order is
            // load-bearing: prevent FIRST, then ask. Asking first would let the
            // close proceed while the dialog is still up, which is the whole
            // bug. `confirm_then_close` re-closes with `destroy()` on confirm.
            tauri::WindowEvent::CloseRequested { api, .. } => {
                let unsaved = *window_state(&window.state::<Windows>(), window.label())
                    .unsaved
                    .lock()
                    .unwrap();
                if let CloseDecision::Confirm { databases } = close_decision(unsaved) {
                    api.prevent_close();
                    confirm_then_close(window, databases);
                }
            }
            // Closing a window closes ITS databases and nothing else. Destroyed
            // (not CloseRequested) is the point where the webview is definitively
            // gone, so no page can still be holding one of these DbIds.
            tauri::WindowEvent::Destroyed => {
                let windows = window.state::<Windows>();
                // Every file this window had open is free again — including
                // the ones only its page knew about, which is the case a
                // window that dies without a final push would otherwise
                // strand for the rest of the session. Eager rather than
                // waiting on the detached reaper below; `NativeHold::drop`
                // checks the window label, so the reaper's later drop cannot
                // take a hold the next owner has since acquired.
                native::forget_window_holds(&window.state::<OpenFiles>(), window.label());
                if let Some(state) = forget_window(&windows, window.label()) {
                    let reaper = native::close_window_registry(
                        &state.sidecars,
                        "ERR_NATIVE_SIDECAR_EXITED: the window that opened this database was closed",
                    );
                    track_reaper(&windows, reaper);
                }
                #[cfg(windows)]
                windows_session::refresh(window.app_handle());
            }
            _ => {}
        })
        // Reap sidecars orphaned by a page-generation change. Every DbId lives in the
        // page's JS heap, so a reload (⌘R, a devtools reload, a same-origin top-level
        // navigation — `navigation_pin` admits those — or a WKWebView content-process
        // restart) leaves live `tjs` processes holding rw connections to the user's
        // databases that no page can name or close again. `PageLoadEvent::Started` is
        // wry's `didCommitNavigation`, so it fires for real document loads only (a
        // same-document hash/pushState navigation does NOT reach here) and it comes
        // from the webview runtime, never from IPC — the webview cannot forge it. On
        // the first load the registry is empty and this is a no-op. Detached by
        // design: see `reap_orphaned_sidecars` — the drain is synchronous, only the
        // reaping runs off the main thread so a wedged child cannot stall the reload.
        //
        // The registry resolved here is THE RELOADING WINDOW'S OWN, which is what
        // makes a second window safe to exist at all: with the app-global registry
        // this used to reach, window 2's very first page load would have reaped
        // window 1's live sidecars and closed its databases underneath the user.
        // `a_second_windows_page_load_does_not_reap_the_first_windows_sidecars`
        // is the test that holds this.
        //
        // The same event also drops that window's ready latch: the outgoing page's
        // `desktop-open-file` listener dies with it, so the next page has to signal
        // for itself or an open arriving mid-reload would be emitted at nobody.
        .on_page_load(|webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Started {
                let windows = webview.state::<Windows>();
                let state = window_state(&windows, webview.window().label());
                mark_not_ready(&mut state.pending_open.lock().unwrap());
                // The outgoing page's database registry died with the
                // document, so nothing it reported as open is true any more.
                // Its sidecars are still live processes at this instant —
                // reaped just below — so their holds stay until those guards
                // drop; only the page half is cleared here.
                native::clear_page_holds(
                    &webview.state::<OpenFiles>(),
                    webview.window().label(),
                );
                let reaper = native::reap_orphaned_sidecars(
                    &state.sidecars,
                    "ERR_NATIVE_SIDECAR_EXITED: the page that opened this database was reloaded",
                );
                track_reaper(&windows, reaper);
            }
        })
        // The leading `;` is load-bearing: tauri's ipc-protocol.js template ends with
        // `})()` and no terminating semicolon, so appending an IIFE directly after it
        // parses as `(...)()(function(){...})()` — a call on `undefined` that throws and
        // aborts the rest of the init script (IPC survives, the bridge never gets defined).
        .append_invoke_initialization_script(format!(";\n{}", include_str!("../bridge.js")));
    // The in-app bench (`qa_ipc_bench`, never in a release): its page script after
    // the bridge, its own identifier, hidden window and assets, its commands in
    // front of the app's.
    #[cfg(feature = "qa-ipc-bench")]
    let builder = builder.append_invoke_initialization_script(bench.page_script());
    let context = app_context();
    #[cfg(feature = "qa-ipc-bench")]
    let context = qa_ipc_bench::prepare_context(context, &bench);
    #[cfg(feature = "qa-ipc-bench")]
    let builder = builder.manage(bench);
    let commands = app_commands();
    #[cfg(feature = "qa-ipc-bench")]
    let commands = qa_ipc_bench::with_commands(commands);
    builder
        .invoke_handler(commands)
        .setup(move |app| {
            #[cfg(feature = "qa-ipc-bench")]
            qa_ipc_bench::setup(app);
            #[cfg(target_os = "linux")]
            if let Err(e) = linux_session::install(app.handle()) {
                eprintln!("could not install Linux session-end guard: {e}");
            }
            // Where native exports are staged, and the leftovers of an app that ended
            // mid-export removed, on its own thread so the start does not wait for it.
            let cache = app.path().app_cache_dir().map_err(|e| eprintln!("no cache folder for exports: {e}")).ok();
            let staging = Arc::new(native::StagingRoot::for_app(cache, &app.config().identifier));
            app.manage(Arc::clone(&staging));
            native::set_app_staging_root(&staging);
            std::thread::spawn(move || staging.sweep_at_start());
            // Recents have to be in managed state before the first `build_menu` call
            // below: it reads `RecentsStore` directly to build the Open Recent submenu,
            // and this is the only point before that call where they can be loaded.
            let recents = match recents_path(app.handle()) {
                Ok(path) => load_recents_from(&path),
                Err(e) => {
                    eprintln!("no recents path, starting Open Recent empty: {e}");
                    Vec::new()
                }
            };
            *app.state::<RecentsStore>().0.lock().unwrap() = recents;

            let (menu, theme_items, recent_items, check_automatically) = build_menu(app.handle())?;
            app.set_menu(menu)?;
            *app.state::<ThemeMenu>().0.lock().unwrap() = theme_items;
            *app.state::<RecentMenu>().0.lock().unwrap() = recent_items;
            *app.state::<updater::UpdaterMenu>().0.lock().unwrap() = Some(check_automatically);
            updater::schedule_automatic_check(app.handle());

            // Restore the persisted zoom. Config-declared windows are created before
            // `setup` runs, so the webview is there; if it ever is not, say so rather
            // than dropping the user's zoom without a word.
            let zoom = match window_state_path(app.handle()) {
                Ok(path) => load_window_state_from(&path),
                Err(e) => {
                    eprintln!("no window-state path, using default zoom: {e}");
                    ZOOM_DEFAULT
                }
            };
            *window_state(&app.state::<Windows>(), MAIN_WINDOW_LABEL)
                .zoom
                .lock()
                .unwrap() = zoom;
            apply_zoom(app.handle(), MAIN_WINDOW_LABEL, zoom);
            if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                #[cfg(windows)]
                windows_session::install(&window)?;
                if let Err(e) = fit_window_to_work_area(&window) {
                    eprintln!("could not fit the main window to the desktop: {e}");
                }
            }

            app.on_menu_event(|app, event| {
                // Runs on the main thread, which is where menu mutation has to happen
                // on macOS. Anything not handled here is passed through verbatim — the
                // viewer owns open/save/refresh and theme application.
                // Which window the item acts on. Every arm below that touches a
                // window uses this rather than a hardcoded label — with several
                // windows sharing one menu bar, "the focused one" is the only
                // answer that matches what the user just clicked or typed.
                let id = event.id().0.as_str();
                match id {
                    "new-window" => drop(open_new_window(app)),
                    // Quit asks the same question ⌘W does, over every window —
                    // see the `quit` item in `build_menu` for why this is not
                    // `PredefinedMenuItem::quit`.
                    "quit-app" => request_quit(app),
                    updater::MENU_CHECK_NOW => updater::check_now(app),
                    updater::MENU_CHECK_AUTOMATICALLY => updater::toggle_automatic_checks(app),
                    "zoom-in" | "zoom-out" | "zoom-reset" => {
                        let direction = match id {
                            "zoom-in" => 1,
                            "zoom-out" => -1,
                            _ => 0,
                        };
                        let Some(label) = target_window(app) else {
                            eprintln!("zoom {id} ignored: no window is open");
                            return;
                        };
                        if let Err(e) = change_zoom(app, &label, direction) {
                            eprintln!("zoom {id} failed: {e}");
                        }
                    }
                    #[cfg(debug_assertions)]
                    "toggle-devtools" => {
                        let Some(label) = target_window(app) else { return };
                        if let Some(webview) = app.get_webview_window(&label) {
                            if webview.is_devtools_open() {
                                webview.close_devtools();
                            } else {
                                webview.open_devtools();
                            }
                        }
                    }
                    theme if theme.starts_with(THEME_MENU_PREFIX) => {
                        sync_theme_checkmarks(
                            app,
                            known_theme_id(&theme[THEME_MENU_PREFIX.len()..]),
                        );
                        // The viewer still gets the event: it, not the shell, applies
                        // and persists the theme. THE ONE deliberately app-global
                        // emit in this file (`no_app_global_emit_carries_per_window_
                        // meaning` pins that): the theme lives in the shared
                        // settings.json, so every window must repaint, not just the
                        // focused one.
                        let _ = app.emit("desktop-menu", event.id().0.clone());
                    }
                    // Open Recent and Clear Menu are entirely shell-owned — see
                    // `RecentsStore`'s doc comment — so neither arm forwards a
                    // `desktop-menu` event; the viewer has no role to play here.
                    id if id.starts_with(RECENT_MENU_PREFIX) => {
                        // Resolved against the snapshot taken when THIS menu
                        // was built, never against the live store — see
                        // `RecentMenu`. Statement-scoped guard: `open_into_
                        // window`, the dialog and `rebuild_menu` below must
                        // never run under it.
                        let path = app.state::<RecentMenu>().0.lock().unwrap().get(id).cloned();
                        let Some(path) = path else {
                            // Only reachable for an id from a menu generation
                            // that is no longer on screen (or a forged one).
                            // Doing nothing is right — the entry the user saw
                            // is gone — but it must not be silent.
                            eprintln!(
                                "Open Recent item {id} is not in the current menu; ignoring it"
                            );
                            return;
                        };
                        if path.is_file() {
                            if let Some(refusal) = recent_link_refusal(&path) {
                                tell_user(app, target_window(app).as_deref(), "Could Not Open", &[refusal]);
                                return;
                            }
                            match target_window(app) {
                                // Through the ready latch, not straight to the
                                // emit: a window created moments ago has no
                                // listener yet, and this is the one menu item
                                // that can be clicked that soon after.
                                Some(label) => open_into_window(app, &label, path),
                                None => {
                                    eprintln!("{} not opened: no window is open", path.display())
                                }
                            }
                        } else {
                            // No silent failures: a click that silently does nothing
                            // looks like a bug, not "the file moved." Tell the user,
                            // then self-heal the list so the dead entry does not sit
                            // there forever.
                            inform(
                                app,
                                target_window(app).as_deref(),
                                "File Not Found",
                                format!("{} no longer exists.", path_for_people(&path)),
                                tauri_plugin_dialog::MessageDialogKind::Info,
                            );
                            change_recents(app, |recents| recents.retain(|p| p != &path));
                            rebuild_menu(app);
                        }
                    }
                    "clear-recents" => {
                        change_recents(app, Vec::clear);
                        rebuild_menu(app);
                    }
                    // Everything the viewer owns — Open, Save, Refresh, SQL Console —
                    // acts on ONE database, so it goes to ONE window. Broadcasting
                    // these would make a single ⌘S save every open window.
                    _ => match target_window(app) {
                        Some(label) => forward_menu_item(app, &label, id),
                        None => eprintln!("menu item {id} ignored: no window is open"),
                    },
                }
            });

            // The `quit-app` arm above is only the half a menu can reach. Quits
            // the OS starts — Dock ▸ Quit, an `aevt`/`quit` Apple Event, Log Out
            // / Restart / Shut Down — send `terminate:` straight past it, and
            // used to take every window's unsaved databases with them without a
            // word. This installs the `applicationShouldTerminate:` that routes
            // them through the same decision. Reported and carried on if it does
            // not install: the failure costs the question, never the quit — see
            // `terminate::install`.
            #[cfg(target_os = "macos")]
            if let Err(e) = terminate::install(app.handle()) {
                eprintln!("OS-initiated quits will not ask about unsaved changes: {e}");
            }
            // The presses and releases a copy's gate reads (clipboard.rs). Without
            // them no copy gets the shell's HTML: the page writes each copy itself.
            #[cfg(target_os = "macos")]
            if let Err(e) = clipboard::install_input_monitor() {
                eprintln!("copies will not get the shell's HTML: {e}");
            }
            #[cfg(any(windows, target_os = "linux"))]
            {
                let arguments: Vec<_> = std::env::args_os().skip(1).collect();
                let apart = starts_by_a_link(&arguments).then(|| arguments.iter().map(PathBuf::from).collect());
                hand_over(app.handle(), MAIN_WINDOW_LABEL, false, apart, move |_| startup_database_paths(arguments));
                // After this start's own files: the later ones have waited for it.
                if let Some(running) = running {
                    running.opens(opens_for_later_starts(app.handle()));
                    app.manage(running);
                }
            }
            Ok(())
        })
        .build(context)
        .expect("error while building SQLite Explorer")
        // `RunEvent::Opened` is how macOS delivers Finder file associations: a
        // double-click, "Open With", or drag onto the dock icon — for an already-running
        // app as well as a cold start, in which case this still fires once the event loop
        // is up. Delivered on the main thread, which is exactly what `admit_open`'s
        // `deliver_open` call needs (`rebuild_menu`'s `set_menu` is main-thread-only on
        // macOS, same constraint as everywhere else in this file). `urls` is a `Vec`
        // because Finder can hand over more than one file at once (e.g. "Open With" on a
        // multi-selection); each is admitted independently rather than only the first —
        // and on a cold start, where every one of them arrives before the page can hear
        // anything, `PendingOpenState.open` QUEUES them all instead of keeping only the
        // last (which is what made a cold multi-selection open exactly one file).
        // `to_file_path()` returns `Err(())` for anything that is not a `file://` URL —
        // skipped rather than logged or panicked on, since a non-file URL here is simply
        // not actionable, not a hostile input: every path this handler ever sees came from
        // the OS's own file-open request, never from the webview (see `viewer_ready`'s
        // doc comment — the only webview-reachable command in this flow takes no
        // arguments and cannot steer which path gets delivered).
        .run(|app, event| match event {
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Opened { urls } => {
                let paths: Vec<PathBuf> = urls.iter().filter_map(|url| url.to_file_path().ok()).collect();
                // ONE window gets the files — the focused one. Every window
                // has its own ready latch, so the park-until-`viewer_ready`
                // race this handler exists to close is closed per window.
                //
                // Falling back to the main label rather than dropping the
                // paths keeps the old unconditional park: losing an OS open
                // silently is the exact failure this whole flow exists to
                // prevent, and a park costs nothing if that window never
                // arrives. (In practice it always has: config-declared
                // windows are built before `run`, so every `Opened` — cold
                // start included — already has one.)
                let label = target_window(app).unwrap_or_else(|| MAIN_WINDOW_LABEL.to_string());
                let apart = paths.iter().any(|path| is_looked_into(&app.state::<SessionAllowlist>(), path)).then(|| paths.clone());
                hand_over(app, &label, false, apart, move |allowlist| delivered_files(allowlist, &paths));
            }
            tauri::RunEvent::Exit => finish_app_exit(app),
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Per-test scratch directory. Tests run in parallel in one process, so sharing a
    /// pid-only name would let them clobber each other.
    pub(crate) fn scratch_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "sqx-test-{}-{}-{}",
            std::process::id(),
            tag,
            TEMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Whether a test that drives the `sqlite3` tool may skip when it is missing: not
    /// when SQLX_REQUIRE_SQLITE3 is "1". CI sets it on every runner, where a skip would
    /// read as a pass.
    fn sqlite3_skip_allowed(require: Option<&std::ffi::OsStr>) -> bool {
        require != Some(std::ffi::OsStr::new("1"))
    }

    /// Whether `sqlite3` runs here. When it does not, `test` is skipped, or fails
    /// under SQLX_REQUIRE_SQLITE3=1.
    fn sqlite3_available(test: &str) -> bool {
        if std::process::Command::new("sqlite3").arg("-version").output().is_ok_and(|o| o.status.success()) {
            return true;
        }
        assert!(
            sqlite3_skip_allowed(std::env::var_os("SQLX_REQUIRE_SQLITE3").as_deref()),
            "sqlite3 is not installed, and SQLX_REQUIRE_SQLITE3=1 does not let the {test} skip"
        );
        eprintln!("sqlite3 is not installed; {test} skipped");
        false
    }

    /// What a guard is keyed by, from what the volume answered: run on every platform.
    #[test]
    fn a_guard_is_keyed_by_the_canonical_path_or_refuses_by_name() {
        let path = Path::new("/somewhere/x.db");
        use std::io::{Error, ErrorKind};
        let there = || Ok(false);
        let not_there = || Err(Error::from(ErrorKind::NotFound));
        assert!(matches!(
            resolved_for_guard(path, Ok(PathBuf::from("/real/x.db")), there),
            Resolved::Canonical(p) if p == Path::new("/real/x.db")
        ));
        assert!(matches!(resolved_for_guard(path, Err(ErrorKind::NotFound.into()), not_there), Resolved::Missing));
        // NotFound from canonicalize for a file that is there (a volume with no drive
        // letter, a dangling link) is not a missing file.
        for (answer, entry) in [
            (Error::from(ErrorKind::NotFound), Ok(false)),
            (Error::from(ErrorKind::NotFound), Err(Error::from_raw_os_error(5))),
            (Error::from_raw_os_error(1), Ok(false)),
            (Error::from_raw_os_error(1), Err(Error::from(ErrorKind::NotFound))),
        ] {
            match resolved_for_guard(path, Err(answer), || entry) {
                Resolved::Unresolvable(sentence) => {
                    assert!(sentence.starts_with("ERR_FILE_UNRESOLVABLE: ") && sentence.contains("\"x.db\""), "{sentence}");
                }
                _ => panic!("a file that is there, or not known not to be, is not missing"),
            }
        }
        // A link there whose target is gone is said to be that.
        match resolved_for_guard(path, Err(ErrorKind::NotFound.into()), || Ok(true)) {
            Resolved::Unresolvable(sentence) => {
                assert_eq!(sentence, "ERR_FILE_MISSING: \"x.db\" is a link to a file that no longer exists.");
            }
            _ => panic!("a link to nothing is neither a path nor a missing name"),
        }
        // On disk, a link counts as pointing to nothing only when its target is
        // gone: a link to a file that is there is not "a link to nothing", whatever
        // canonicalize answered.
        #[cfg(unix)]
        {
            let dir = scratch_dir("dangling-or-not");
            fs::write(dir.join("real.db"), b"x").unwrap();
            std::os::unix::fs::symlink(dir.join("real.db"), dir.join("live.db")).unwrap();
            std::os::unix::fs::symlink(dir.join("gone.db"), dir.join("dead.db")).unwrap();
            assert!(!is_dangling_link(&dir.join("live.db")).unwrap(), "a link to a file that is there");
            assert!(is_dangling_link(&dir.join("dead.db")).unwrap(), "a link whose target is gone");
            assert!(!is_dangling_link(&dir.join("real.db")).unwrap(), "not a link");
            fs::remove_dir_all(&dir).unwrap();
        }
        // Of a file on a share that is not there, nobody knows whether it exists.
        #[cfg(windows)]
        {
            use std::os::windows::fs::symlink_file;
            let dir = scratch_dir("dangling-or-away");
            symlink_file(dir.join("gone.db"), dir.join("dead.db")).expect("a link (Developer Mode, or run elevated)");
            symlink_file(r"\\localhost\sqlx-no-such-share\x.db", dir.join("away.db")).unwrap();
            assert!(is_dangling_link(&dir.join("dead.db")).unwrap(), "a link whose target is gone");
            assert!(!is_dangling_link(&dir.join("away.db")).unwrap(), "a link to a share that cannot be reached");
            let refusal = real_file(&dir.join("away.db")).unwrap_err();
            assert!(refusal.contains("cannot resolve the location of \"away.db\""), "{refusal}");
            fs::remove_dir_all(&dir).unwrap();
        }
        // On disk: a link whose target is gone is there, and cannot be resolved.
        #[cfg(unix)]
        {
            let dir = scratch_dir("resolve-dangling");
            std::os::unix::fs::symlink(dir.join("gone.db"), dir.join("x.db")).unwrap();
            let dangling = resolve_for_guard(&dir.join("x.db"));
            let absent = resolve_for_guard(&dir.join("absent.db"));
            fs::remove_dir_all(&dir).unwrap();
            assert!(matches!(dangling, Resolved::Unresolvable(_)));
            assert!(matches!(absent, Resolved::Missing));
        }
    }

    /// Where the location of a database cannot be resolved, every guard keyed by it
    /// says so by name instead of letting the file through unguarded: the WebAssembly
    /// read, its in-place save, a Save As that would adopt it, a launch argument, and a
    /// page's report of what it has open. (A folder this user cannot search stands in
    /// for a volume that never answers.)
    #[cfg(unix)]
    #[test]
    fn a_database_whose_location_cannot_be_resolved_is_refused_by_name() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch_dir("unresolvable");
        let locked = dir.join("locked");
        fs::create_dir_all(&locked).unwrap();
        fs::write(locked.join("x.db"), b"SQLite format 3\0").unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        let db = locked.join("x.db");
        let denied = fs::canonicalize(&db).is_err_and(|e| e.kind() == std::io::ErrorKind::PermissionDenied);
        let files = native::OpenFiles::default();
        let read = native::admit_wasm_read(&files, &db, "main");
        let save = assert_generation_current(&WindowState::default(), &db);
        let adopt = adoption_refusal(&db);
        let (launched, launch_refused) = startup_database_paths([db.clone().into_os_string()]);
        let pushed = native::sync_reported(&files, "main", std::slice::from_ref(&db));
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        // Not enforced for root: the case would prove nothing.
        assert!(denied, "a mode-000 folder is searchable here");
        let named = |r: &str| r.starts_with("ERR_FILE_UNRESOLVABLE: ") && r.contains("\"x.db\"");
        let mut wrong = Vec::new();
        if !read.as_ref().is_err_and(|r| named(r)) {
            wrong.push(format!("read: {read:?}"));
        }
        if !save.as_ref().is_err_and(|r| named(r) && r.contains("Export Database")) {
            wrong.push(format!("save: {save:?}"));
        }
        if !adopt.as_deref().is_some_and(|r| named(r) && r.contains("Export Database") && !r.contains("another drive")) {
            wrong.push(format!("Save As adoption: {adopt:?}"));
        }
        if !(launched.is_empty() && launch_refused.len() == 1 && named(&launch_refused[0])) {
            wrong.push(format!("launch: {launched:?} {launch_refused:?}"));
        }
        match pushed {
            Ok(synced) if synced.installed == 0 && synced.unresolvable.len() == 1 && named(&synced.unresolvable[0].1) => {}
            other => wrong.push(format!("push: {other:?}")),
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// A dialog reads every refusal without its code, however many there are and
    /// whichever come first.
    #[test]
    fn refusals_shown_to_a_person_carry_no_codes() {
        let text = for_people(&[
            "SQLite Explorer could not open \"a.db\": it does not exist.".to_string(),
            "ERR_FILE_UNRESOLVABLE: SQLite Explorer cannot resolve the location of \"b.db\" (x), so it y".to_string(),
        ]);
        assert_eq!(
            text,
            "SQLite Explorer could not open \"a.db\": it does not exist.\n\n\
             SQLite Explorer cannot resolve the location of \"b.db\" (x), so it y"
        );
    }

    /// Save As asks before it writes whether the file it would adopt could be guarded.
    /// The command needs a live app and a dialog, so the order is read from its code,
    /// with comments removed, so that a comment naming the check does not count.
    #[test]
    fn a_save_as_checks_its_adoption_before_it_writes() {
        let source = include_str!("lib.rs");
        let save_as = source.split("async fn save_file_as").nth(1).expect("save_file_as");
        let save_as = &save_as[..save_as.find("fn urlencoding_decode").expect("decoder follows")];
        let code: String = save_as.lines().map(|line| line.split("//").next().unwrap_or("")).collect::<Vec<_>>().join("\n");
        let asked = code.find("if let Some(refusal) = adoption_refusal(&path) {").expect("asked, in code");
        let written = code.find("write_published(&path, &bytes)?;").expect("written, in code");
        assert!(asked < written, "the adoption is checked before the write");
    }

    /// Every file the shell publishes by rename is synced before the rename and its
    /// folder after: a Save As or a WASM save through write_atomically, a native export
    /// through ExportStage::publish (Unix: a file made in dest's folder, or on Linux the
    /// staged file renamed in) or publish_export. The native sidecar does not sync its
    /// export file itself (native-host.js writeChunksToPath), so this sync is the
    /// export's only one: without it a crash after the rename could leave a torn or empty
    /// file. On macOS File::sync_all is fcntl(F_FULLFSYNC). Read from the code with
    /// comments removed, as a crash cannot be staged in a unit test.
    #[test]
    fn the_shell_syncs_what_it_renames_into_place() {
        let strip = |source: &'static str| {
            let live = &source[..source.find("#[cfg(test)]\nmod tests").expect("tests module")];
            live.lines().map(|line| line.split("//").next().unwrap_or("")).collect::<Vec<_>>().join("\n")
        };
        let lib = strip(include_str!("lib.rs"));
        let native = strip(include_str!("native.rs"));
        let body = |source: &str, name: &str, nth: usize| {
            let rest = source.split(name).nth(nth).unwrap_or_else(|| panic!("{name}"));
            rest[..rest.find("\n}\n").or_else(|| rest.find("\n    }\n")).expect("end of fn")].to_string()
        };
        // (body, what syncs the file, the rename, what syncs the folder)
        for (name, code, sync, rename, folder_sync) in [
            ("unix write_atomically_to", body(&lib, "fn write_atomically_to(", 1), "file.sync_all()", "folder.rename(", "folder.sync()"),
            ("write_atomically_to", body(&lib, "fn write_atomically_to(", 2), "file.sync_all()", "fs::rename(tmp, target)", "dir_handle.sync_all()"),
            ("publish_export", body(&lib, "fn publish_export(", 1), "file.sync_all()", "fs::rename(source, dest)", "dir_handle.sync_all()"),
            ("ExportStage::place_in_dest_folder", body(&native, "fn place_in_dest_folder(", 1), "file.sync_all()", "self.folder.rename(", "self.folder.sync()"),
            ("ExportStage::rename_into_place", body(&native, "fn rename_into_place(", 1), "export.sync_all()", "self.stage.rename(", "self.folder.sync()"),
        ] {
            let synced = code.find(sync).unwrap_or_else(|| panic!("{name} syncs the file"));
            let renamed = code.find(rename).unwrap_or_else(|| panic!("{name} renames"));
            let folder = code.find(folder_sync).unwrap_or_else(|| panic!("{name} syncs the folder"));
            assert!(synced < renamed && renamed < folder, "{name}: file sync, rename, folder sync, in that order");
            assert!(
                code[synced..renamed].contains('?') || code[synced..renamed].contains("return "),
                "{name}: a failed file sync fails the write before the rename"
            );
        }
        // Its copy to another volume syncs before its rename; publish_export flushes the folder.
        let copy = body(&lib, "fn copy_into_place(", 1);
        let (synced, renamed) = (copy.find("file.sync_all()").expect("copy syncs"), copy.find("fs::rename(&tmp, dest)").expect("copy renames"));
        assert!(synced < renamed && copy[synced..renamed].contains('?'), "copy_into_place: a failed file sync fails it before the rename");
        let export = native.split("pub(crate) fn export_to_dest(").nth(1).expect("export_to_dest");
        let export = &export[..export.find("\n}\n").expect("end of export_to_dest")];
        assert!(export.contains("stage.publish(bytes_written)"), "a native export is published by its stage");
        assert!(!export.contains("fs::rename("), "a native export is renamed by its stage alone");
        // The folder is flushed with the call the path-based code made on it
        // (File::sync_all: F_FULLFSYNC on Apple), never a bare fsync.
        let folder_rs = include_str!("folder.rs")
            .lines()
            .map(|line| line.split("//").next().unwrap_or(""))
            .collect::<Vec<_>>()
            .join("\n");
        let sync = body(&folder_rs, "pub(crate) fn sync(", 1);
        assert!(sync.contains("File::from(self.fd.try_clone()?).sync_all()"), "Folder::sync flushes with File::sync_all");
        assert!(!folder_rs.contains("libc::fsync"), "no bare fsync stands in for File::sync_all");
        let windows_publish = body(&native, "pub(crate) fn publish(", 2);
        assert!(windows_publish.contains("crate::publish_export(&self.target, &self.dest, self.new_file.as_ref(), self.other_volume)"), "elsewhere through publish_export");
    }

    /// A save gives its temp file the replaced file's attributes (Unix: group, access list
    /// and mode; elsewhere: access list and read-only attribute) after its file sync and
    /// before the rename, as 0.4.1 set the mode after the sync (what the other order cost
    /// an export is in `native::ExportStage::rename_into_place`). Read from the code with
    /// comments removed.
    #[test]
    fn a_save_takes_its_attributes_after_its_file_sync() {
        let source = include_str!("lib.rs");
        let live = &source[..source.find("#[cfg(test)]\nmod tests").expect("tests module")];
        let live: String = live.lines().map(|line| line.split("//").next().unwrap_or("")).collect::<Vec<_>>().join("\n");
        for (nth, changes, rename) in [
            (1, &["give_attributes_to("][..], "folder.rename("),
            (2, &["keep_access_list_of(", "set_permissions("][..], "fs::rename(tmp, target)"),
        ] {
            let rest = live.split("fn write_atomically_to(").nth(nth).expect("write_atomically_to");
            let code = &rest[..rest.find("\n}\n").expect("end of fn")];
            let synced = code.find("file.sync_all()").expect("syncs the file");
            let renamed = code.find(rename).expect("renames");
            for change in changes {
                let at = code.find(change).unwrap_or_else(|| panic!("write_atomically_to #{nth}: {change}"));
                assert!(synced < at && at < renamed, "write_atomically_to #{nth}: {change} after the file sync and before the rename");
            }
        }
    }

    /// A link whose target is gone: a Save As over it writes a new file in place of the
    /// link (so it is not refused), and a read or a launch says the file it points to no
    /// longer exists rather than that its location cannot be resolved.
    #[cfg(unix)]
    #[test]
    fn a_link_to_nothing_is_said_to_be_one() {
        let dir = scratch_dir("dangling-link");
        let link = dir.join("x.db");
        std::os::unix::fs::symlink(dir.join("gone.db"), &link).unwrap();
        let adopt = adoption_refusal(&link);
        let (paths, refused) = startup_database_paths([link.clone().into_os_string()]);
        let read = native::admit_wasm_read(&native::OpenFiles::default(), &link, "main");
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(adopt, None, "Save As replaces the link");
        assert!(paths.is_empty());
        let said = |r: &str| r.contains("\"x.db\" is a link to a file that no longer exists");
        assert!(refused.len() == 1 && said(&refused[0]), "{refused:#?}");
        assert!(read.as_ref().is_err_and(|r| said(r)), "{read:?}");
    }

    /// A switch on the command line is not a file the user asked to open: no dialog.
    #[test]
    fn launch_switches_are_not_files() {
        let dir = scratch_dir("launch-switches");
        let db = dir.join("x.db");
        fs::write(&db, b"SQLite format 3\0").unwrap();
        let (paths, refused) = startup_database_paths([
            "--remote-debugging-port=9222".into(),
            "--user-data-dir=/tmp/profile".into(),
            "-psn_0_123456".into(),
            db.clone().into_os_string(),
        ]);
        let canonical = fs::canonicalize(&db).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(paths, vec![canonical]);
        assert!(refused.is_empty(), "{refused:#?}");
    }

    /// An argument that starts with '-' is a switch only when nothing of that name is
    /// there: "-x.db" in the current folder is a file to open.
    #[test]
    fn a_launch_argument_starting_with_a_dash_that_names_a_file_is_a_file() {
        use std::ffi::OsStr;
        assert!(!is_launch_switch(OsStr::new("-x.db"), || true));
        assert!(is_launch_switch(OsStr::new("-x.db"), || false));
        assert!(is_launch_switch(OsStr::new("--remote-debugging-port=9222"), || false));
        assert!(!is_launch_switch(OsStr::new("x.db"), || panic!("only an argument starting with '-' is looked up")));
    }

    /// A launch argument that names no file, or no file the shell can read as a path,
    /// is said to the user, not only on stderr.
    #[test]
    fn a_launch_argument_that_cannot_be_opened_is_named() {
        let dir = scratch_dir("launch-refused");
        let (paths, refused) = startup_database_paths([dir.join("missing.db").into_os_string(), "file://[invalid".into()]);
        fs::remove_dir_all(&dir).unwrap();
        assert!(paths.is_empty());
        assert_eq!(refused.len(), 2, "{refused:#?}");
        assert!(refused[0].contains("\"missing.db\""), "{refused:#?}");
        assert!(refused[1].contains("file://[invalid"), "{refused:#?}");
    }

    /// A main file that exists but cannot be opened cannot have its lock probed for a
    /// connection in EXCLUSIVE locking mode, so it is refused as unchecked, read and
    /// destination alike, rather than taken for one no connection holds.
    #[cfg(unix)]
    #[test]
    fn a_main_file_that_cannot_be_opened_is_refused_as_unchecked() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch_dir("main-unopenable");
        let db = dir.join("x.db");
        let mut header = b"SQLite format 3\0".to_vec();
        header.resize(100, 0);
        header[18] = 2;
        header[19] = 2;
        fs::write(&db, &header).unwrap();
        fs::set_permissions(&db, fs::Permissions::from_mode(0o000)).unwrap();
        // Not enforced for root: the case would prove nothing.
        let denied = File::open(&db).is_err_and(|e| e.kind() == std::io::ErrorKind::PermissionDenied);
        let read = snapshot_refusal(&db);
        let destination = log_beside_destination(&db).map_err(|e| e.to_string());
        fs::set_permissions(&db, fs::Permissions::from_mode(0o644)).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        assert!(denied, "a mode-000 file opened here");
        assert!(
            read.as_deref().is_some_and(|r| r.starts_with("ERR_DATABASE_LOG_UNCHECKED") && r.contains("(\"x.db\":")),
            "{read:?}"
        );
        assert!(destination.as_ref().is_err_and(|e| e.starts_with("\"x.db\":")), "{destination:?}");
    }

    /// SQLite on Windows names a database's logs beside the path it was given, not its
    /// link target (GetFullPathNameW), and that resolution needs no answer from the
    /// volume. The choice runs here on every platform; its effect is pinned on Windows
    /// by `a_link_to_a_database_has_its_logs_beside_the_link_on_windows`.
    #[test]
    fn the_windows_log_location_resolves_no_link_and_needs_no_volume() {
        let dir = scratch_dir("absolute-location");
        let missing = dir.join("no-such-folder").join("x.db");
        assert_eq!(absolute_location(&missing).unwrap(), Some(missing.clone()), "a path that does not exist");
        #[cfg(unix)]
        {
            fs::write(dir.join("real.db"), b"SQLite format 3\0").unwrap();
            std::os::unix::fs::symlink(dir.join("real.db"), dir.join("link.db")).unwrap();
            assert_eq!(absolute_location(&dir.join("link.db")).unwrap(), Some(dir.join("link.db")), "a link is not followed");
        }
        assert_eq!(absolute_location(Path::new("/")).unwrap(), None, "no file name");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// The locations a Windows read looks at, from what the path and its target answer.
    /// Run on every platform; `a_link_to_a_database_is_checked_beside_the_link_and_its_target_on_windows`
    /// is the effect on Windows.
    #[test]
    fn a_windows_read_looks_beside_a_link_and_beside_its_target() {
        use std::io::{Error, ErrorKind};
        let given = PathBuf::from("C:\\data\\link.db");
        let target = PathBuf::from("C:\\real\\real.db");
        let locations = |link: std::io::Result<bool>, resolved: std::io::Result<PathBuf>| {
            windows_read_log_locations(given.clone(), link, move || resolved).map_err(|e| e.to_string())
        };
        assert_eq!(locations(Ok(false), Err(Error::other("not asked"))), Ok(vec![given.clone()]), "no link");
        assert_eq!(locations(Err(ErrorKind::NotFound.into()), Err(Error::other("not asked"))), Ok(vec![given.clone()]));
        assert_eq!(locations(Ok(true), Ok(target.clone())), Ok(vec![given.clone(), target.clone()]), "a link");
        assert_eq!(locations(Ok(true), Err(ErrorKind::NotFound.into())), Ok(vec![given.clone()]), "a dangling link");
        assert!(locations(Ok(true), Err(Error::from_raw_os_error(1))).is_err(), "a target that cannot be resolved");
        assert!(locations(Err(Error::from_raw_os_error(5)), Ok(target)).is_err(), "a path that cannot be looked at");
    }

    #[cfg(windows)]
    #[test]
    fn a_link_to_a_database_is_checked_beside_the_link_and_its_target_on_windows() {
        let dir = scratch_dir("windows-link-logs");
        let mut header = b"SQLite format 3\0".to_vec();
        header.resize(100, 0);
        header[18] = 1;
        header[19] = 1;
        fs::write(dir.join("real.db"), &header).unwrap();
        if let Err(e) = std::os::windows::fs::symlink_file(dir.join("real.db"), dir.join("link.db")) {
            panic!("could not create a file symlink ({e}); enable Developer Mode or run elevated");
        }
        fs::write(dir.join("real.db-wal"), [0u8; 4096]).unwrap();
        let beside_target = log_beside(&dir.join("link.db")).unwrap();
        let destination_beside_target = log_beside_destination(&dir.join("link.db")).unwrap();
        fs::write(dir.join("link.db-wal"), [0u8; 4096]).unwrap();
        let beside_link = log_beside(&dir.join("link.db")).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(beside_target, Some(LogBeside::Wal), "a read takes the target's bytes, so its log counts");
        assert_eq!(destination_beside_target, None, "a write replaces the link: the target's log is not the new file's");
        assert_eq!(beside_link, Some(LogBeside::Wal), "the link's own name carries the logs SQLite reads through it");
    }

    #[test]
    fn a_missing_sqlite3_fails_the_live_tests_when_it_is_required() {
        use std::ffi::OsStr;
        assert!(!sqlite3_skip_allowed(Some(OsStr::new("1"))));
        for value in [None, Some(OsStr::new("")), Some(OsStr::new("0")), Some(OsStr::new("yes"))] {
            assert!(sqlite3_skip_allowed(value), "{value:?}");
        }
    }

    #[test]
    fn the_webassembly_engine_never_takes_a_file_with_changes_outside_it() {
        let dir = scratch_dir("snapshot-refusal");
        let db = dir.join("db.sqlite");
        fs::write(&db, b"SQLite format 3\0").unwrap();
        assert_eq!(snapshot_refusal(&db), None, "no journals");

        let wal = dir.join("db.sqlite-wal");
        fs::write(&wal, [0u8; 32]).unwrap();
        assert_eq!(snapshot_refusal(&db), None, "a WAL header alone carries no changes");
        fs::write(&wal, [0u8; 33]).unwrap();
        assert!(snapshot_refusal(&db).is_some_and(|r| r.contains("-wal")), "frames after the header");
        fs::remove_file(&wal).unwrap();

        let journal = dir.join("db.sqlite-journal");
        fs::write(&journal, b"").unwrap();
        assert_eq!(snapshot_refusal(&db), None, "TRUNCATE leaves an empty journal");
        fs::write(&journal, [0u8; 512]).unwrap();
        assert_eq!(snapshot_refusal(&db), None, "PERSIST zeroes the header");
        let mut hot = vec![0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7];
        hot.resize(512, 0);
        fs::write(&journal, &hot).unwrap();
        assert!(snapshot_refusal(&db).is_some_and(|r| r.contains("rollback journal")), "a live or hot journal");

        // SQLite names the journals after the file it opens, which resolves links.
        #[cfg(unix)]
        {
            let link = dir.join("link.sqlite");
            std::os::unix::fs::symlink(&db, &link).unwrap();
            assert!(snapshot_refusal(&link).is_some());
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_connection_holding_the_file_in_wal_mode_counts_even_with_an_empty_wal() {
        use std::io::{BufRead as _, BufReader, Write as _};
        use std::process::{Command, Stdio};
        // The control arm needs a real SQLite connection in another process.
        if !sqlite3_available("live WAL connection test") {
            return;
        }
        let dir = scratch_dir("live-wal");
        let db = dir.join("db.sqlite");
        let mut holder = Command::new("sqlite3").arg(&db).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        writeln!(
            holder.stdin.as_mut().unwrap(),
            "PRAGMA journal_mode=WAL; CREATE TABLE t(x); INSERT INTO t VALUES (1); PRAGMA wal_checkpoint(TRUNCATE); \
             SELECT 'READY';"
        )
        .unwrap();
        holder.stdin.as_mut().unwrap().flush().unwrap();
        // Wait for the holder to have run every statement, not for files to
        // appear: an empty -wal and a -shm already exist right after the switch
        // to WAL, while the connection is still taking its -shm locks (on
        // Windows, os_win.c's winLockSharedMemory releases the exclusive DMS
        // lock before it takes the shared one), and a probe in that gap sees
        // no connection.
        let mut lines = BufReader::new(holder.stdout.take().unwrap()).lines();
        assert!(lines.any(|l| l.is_ok_and(|l| l == "READY")), "the holder did not get through its statements");
        // A TRUNCATE checkpoint leaves the -wal empty while the connection stays open.
        assert!(dir.join("db.sqlite-shm").exists(), "WAL mode keeps a -shm");
        assert_eq!(fs::metadata(dir.join("db.sqlite-wal")).map(|m| m.len()).ok(), Some(0), "the -wal is empty");
        assert_eq!(
            log_beside(&db).unwrap(),
            Some(LogBeside::LiveWal),
            "another program holds the file in WAL mode with an empty -wal"
        );
        assert!(snapshot_refusal(&db).is_some_and(|r| r.starts_with("ERR_DATABASE_HAS_WAL")));
        drop(holder.stdin.take());
        holder.wait().unwrap();
        // Control: a closed connection's leftovers hold no lock.
        assert_eq!(snapshot_refusal(&db), None);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// An in-place save puts a new file at the name, so rows another program has written
    /// and not committed, or writes later under a lock it keeps, would go to a file nobody
    /// opens again. It is refused while such a program holds a write lock, at the last
    /// moment before the rename, and so is one over rows committed while the image was
    /// being written.
    #[test]
    fn a_save_is_refused_while_another_program_writes_the_file() {
        use std::io::{BufRead as _, BufReader, Write as _};
        use std::process::{Child, Command, Stdio};
        // The arms need real SQLite connections in another process.
        if !sqlite3_available("save beside a writer test") {
            return;
        }
        let run = |db: &Path, sql: &str| {
            let out = Command::new("sqlite3").arg(db).arg(sql).output().unwrap();
            assert!(out.status.success(), "{sql}: {}", String::from_utf8_lossy(&out.stderr));
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        // A connection left open once it has run `sql`.
        let hold = |db: &Path, sql: &str| -> Child {
            let mut child = Command::new("sqlite3").arg(db).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
            writeln!(child.stdin.as_mut().unwrap(), "{sql} SELECT 'READY';").unwrap();
            child.stdin.as_mut().unwrap().flush().unwrap();
            let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
            assert!(lines.any(|l| l.is_ok_and(|l| l == "READY")), "the holder did not get through {sql:?}");
            child
        };
        let finish = |mut child: Child, sql: &str| {
            writeln!(child.stdin.as_mut().unwrap(), "{sql}").unwrap();
            drop(child.stdin.take());
            child.wait().unwrap();
        };
        let dir = scratch_dir("save-beside-a-writer");
        // What the page would save: the same database with its own row in it.
        let image = {
            let mine = dir.join("mine.db");
            run(&mine, "CREATE TABLE t(v); INSERT INTO t VALUES ('one'), ('mine');");
            fs::read(&mine).unwrap()
        };
        let opened = |name: &str| {
            let db = dir.join(name);
            run(&db, "CREATE TABLE t(v); INSERT INTO t VALUES ('one');");
            let state = WindowState::default();
            let (_bytes, generation) = read_regular_file_bounded(&db, None).unwrap();
            record_generation(&state, &db, Some(generation));
            (db, state)
        };
        let rows = |db: &Path| run(db, "SELECT group_concat(v) FROM t;");

        // Refused, with the other program's rows in the file it finds at the name afterwards.
        for (name, held, then, want) in [
            ("writing.db", "BEGIN; INSERT INTO t VALUES ('theirs');", "COMMIT;", "one,theirs"),
            ("about-to.db", "BEGIN IMMEDIATE;", "INSERT INTO t VALUES ('theirs'); COMMIT;", "one,theirs"),
            ("exclusive.db", "PRAGMA locking_mode=EXCLUSIVE; INSERT INTO t VALUES ('theirs');", "INSERT INTO t VALUES ('later');", "one,theirs,later"),
        ] {
            let (db, state) = opened(name);
            let holder = hold(&db, held);
            // In the EXCLUSIVE arm the holder has committed since the page's read: a save
            // is refused for that already, so the read is taken again.
            let (_bytes, generation) = read_regular_file_bounded(&db, None).unwrap();
            record_generation(&state, &db, Some(generation));
            let refused = write_over_database(&state, &db, &image).expect_err(name);
            assert!(refused.starts_with(&format!("ERR_DATABASE_LOCKED: Another program is writing \"{name}\"")), "{refused}");
            assert!(refused.contains("Your unsaved changes remain available") && refused.contains("Export Database"), "{refused}");
            finish(holder, then);
            assert_eq!(rows(&db), want, "{name}");
        }

        // A program that commits while the image is being written: refused as changed.
        let (db, state) = opened("meanwhile.db");
        let committed = db.clone();
        let refused = with_write_hook(
            move |step, _tmp| {
                if step == WriteStep::Written {
                    let out = Command::new("sqlite3").arg(&committed).arg("INSERT INTO t VALUES ('theirs');").output().unwrap();
                    assert!(out.status.success());
                }
            },
            || write_over_database(&state, &db, &image),
        )
        .expect_err("a commit during the write");
        assert!(refused.starts_with("ERR_FILE_CHANGED: "), "{refused}");
        assert_eq!(rows(&db), "one,theirs");

        // A database in WAL mode that nobody had open, opened by another program while the
        // image is being written: what it commits is in its log, not in the file.
        for (name, held, want) in [
            ("wal-commit.db", "INSERT INTO t VALUES ('theirs');", "one,theirs"),
            ("wal-read.db", "SELECT count(*) FROM t;", "one"),
        ] {
            let (db, state) = opened(name);
            run(&db, "PRAGMA journal_mode=WAL;");
            let (before, generation) = read_regular_file_bounded(&db, None).unwrap();
            record_generation(&state, &db, Some(generation));
            assert_eq!(snapshot_refusal(&db), None, "{name}: nobody has it open when the save starts");
            let holder = std::rc::Rc::new(std::cell::RefCell::new(None));
            let (opens, other) = (holder.clone(), db.clone());
            let refused = with_write_hook(
                move |step, _tmp| {
                    if step == WriteStep::Written {
                        *opens.borrow_mut() = Some(hold(&other, held));
                    }
                },
                || write_over_database(&state, &db, &image),
            )
            .expect_err(name);
            assert!(refused.starts_with("ERR_DATABASE_HAS_WAL: "), "{name}: {refused}");
            assert_eq!(fs::read(&db).unwrap(), before, "{name}: the file is as it was");
            finish(holder.take().unwrap(), "");
            assert_eq!(rows(&db), want, "{name}");
        }

        // Controls: a program that only reads, or has the file open, does not stop a save,
        // except on Windows, which replaces no open file: refused in words until it is closed.
        for (name, held) in [("reading.db", "BEGIN; SELECT count(*) FROM t;"), ("open.db", "SELECT count(*) FROM t;")] {
            let (db, state) = opened(name);
            let holder = hold(&db, held);
            let mut saved = write_over_database(&state, &db, &image);
            finish(holder, "");
            if cfg!(windows) {
                let refused = saved.expect_err(name);
                assert!(refused.starts_with(&format!("ERR_DATABASE_LOCKED: Another program has \"{name}\" open")), "{refused}");
                assert!(refused.contains("Your unsaved changes remain available") && refused.contains("Export Database"), "{refused}");
                assert_eq!(rows(&db), "one", "{name}: the file is as it was");
                saved = write_over_database(&state, &db, &image);
            }
            saved.expect(name);
            assert_eq!(rows(&db), "one,mine", "{name}");
        }
        let left: Vec<_> = fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name()).filter(|n| n.to_string_lossy().contains(".tmp-")).collect();
        assert!(left.is_empty(), "a refused save leaves no temp file: {left:?}");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// EXCLUSIVE locking mode set before WAL keeps the wal-index in the
    /// connection's own memory: no -shm, so no lock on one to see, and after a
    /// TRUNCATE checkpoint an empty -wal, or none yet if nothing was read since
    /// the switch. What the connection holds for as long as it is open is
    /// SQLite's EXCLUSIVE lock on the main file.
    #[test]
    fn a_connection_holding_the_file_exclusively_in_wal_mode_counts_without_a_shm() {
        use std::io::{BufRead as _, BufReader, Write as _};
        use std::process::{Child, Command, Stdio};
        // The arms need real SQLite connections in another process.
        if !sqlite3_available("exclusive WAL connection test") {
            return;
        }
        // A connection left open once it has run `sql`.
        let hold = |db: &Path, sql: &str| -> Child {
            let mut child =
                Command::new("sqlite3").arg(db).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
            writeln!(child.stdin.as_mut().unwrap(), "{sql} SELECT 'READY';").unwrap();
            child.stdin.as_mut().unwrap().flush().unwrap();
            let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
            assert!(lines.any(|l| l.is_ok_and(|l| l == "READY")), "the holder did not get through {sql:?}");
            child
        };
        let close = |mut child: Child| {
            drop(child.stdin.take());
            child.wait().unwrap();
        };
        let dir = scratch_dir("exclusive-wal");
        let mut wrong = Vec::new();
        // Exact answers: a control that came back Wal or Journal is as wrong as a
        // held file that came back None.
        let mut expect = |what: &str, got: Option<LogBeside>, want: Option<LogBeside>| {
            if got != want {
                wrong.push(format!("{what}: {got:?}, expected {want:?}"));
            }
        };
        let live = Some(LogBeside::LiveWal);

        let db = dir.join("db.sqlite");
        let holder = hold(
            &db,
            "PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL; CREATE TABLE t(x); \
             INSERT INTO t VALUES (1); PRAGMA wal_checkpoint(TRUNCATE);",
        );
        assert!(!dir.join("db.sqlite-shm").exists(), "EXCLUSIVE mode keeps no -shm");
        assert_eq!(fs::metadata(dir.join("db.sqlite-wal")).map(|m| m.len()).ok(), Some(0));
        expect("held, empty -wal", log_beside(&db).unwrap(), live);
        expect("held, as a destination", log_beside_destination(&db).unwrap(), live);
        assert!(snapshot_refusal(&db).is_some_and(|r| r.starts_with("ERR_DATABASE_HAS_WAL")));
        close(holder);
        expect("closed, its empty -wal left", log_beside(&db).unwrap(), None);

        let switched = dir.join("switched.sqlite");
        close(hold(&switched, "CREATE TABLE t(x); INSERT INTO t VALUES (1);"));
        let holder = hold(&switched, "PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL;");
        assert!(!dir.join("switched.sqlite-wal").exists(), "no -wal before the first access");
        expect("switched to WAL, no -wal yet", log_beside(&switched).unwrap(), live);
        close(holder);

        // Controls: a rollback-mode reader holds read locks only…
        let rollback = dir.join("rollback.sqlite");
        let reader = hold(&rollback, "CREATE TABLE t(x); INSERT INTO t VALUES (1); BEGIN; SELECT count(*) FROM t;");
        expect("rollback reader mid-read", log_beside(&rollback).unwrap(), None);
        close(reader);
        let reader = hold(&rollback, "SELECT count(*) FROM t;");
        expect("rollback reader idle", log_beside(&rollback).unwrap(), None);
        close(reader);
        // …and an EXCLUSIVE-mode rollback connection holds the same lock as the
        // WAL one, over a file whose header says rollback and which is whole
        // between its transactions (its journal header is zeroed).
        let exclusive_rollback = dir.join("exclusive-rollback.sqlite");
        let holder = hold(&exclusive_rollback, "PRAGMA locking_mode=EXCLUSIVE; CREATE TABLE t(x); INSERT INTO t VALUES (1);");
        expect("EXCLUSIVE rollback connection", log_beside(&exclusive_rollback).unwrap(), None);
        close(holder);
        fs::remove_dir_all(&dir).unwrap();
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// A Save As replaces a link at the destination rather than follow it, so the
    /// main-file lock probe must not follow one either: a link whose target another
    /// program holds in EXCLUSIVE+WAL mode is not a WAL beside the new file.
    #[cfg(unix)]
    #[test]
    fn a_destination_link_to_a_file_held_exclusively_in_wal_mode_is_not_a_log() {
        use std::io::{BufRead as _, BufReader, Write as _};
        use std::process::{Command, Stdio};
        if !sqlite3_available("destination link probe test") {
            return;
        }
        let dir = scratch_dir("dest-link-exclusive");
        let target = dir.join("target.sqlite");
        let link = dir.join("link.sqlite");
        let mut holder = Command::new("sqlite3").arg(&target).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        writeln!(
            holder.stdin.as_mut().unwrap(),
            "PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL; CREATE TABLE t(x); INSERT INTO t VALUES (1); \
             PRAGMA wal_checkpoint(TRUNCATE); SELECT 'READY';"
        )
        .unwrap();
        holder.stdin.as_mut().unwrap().flush().unwrap();
        let mut lines = BufReader::new(holder.stdout.take().unwrap()).lines();
        assert!(lines.any(|l| l.is_ok_and(|l| l == "READY")), "the holder did not get ready");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let through_link = log_beside_destination(&link).unwrap();
        let at_target = log_beside_destination(&target).unwrap();
        let source_lane = log_beside(&link).unwrap();
        drop(holder.stdin.take());
        holder.wait().unwrap();
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(through_link, None, "the write replaces the link; the target's lock is not the new file's");
        assert_eq!(at_target, Some(LogBeside::LiveWal), "control: the held file itself");
        assert_eq!(source_lane, Some(LogBeside::LiveWal), "a read resolves the link, as SQLite does");
    }

    /// The Windows probes read only a lock conflict as a held lock; any other
    /// failure means the volume could not lock at all, as the Unix arm reads a
    /// failed F_GETLK.
    #[test]
    fn only_a_lock_violation_reads_as_a_held_lock_on_windows() {
        assert!(lock_try_failure_means_held(ERROR_LOCK_VIOLATION_CODE));
        // ERROR_INVALID_FUNCTION, ERROR_INVALID_HANDLE, ERROR_NOT_SUPPORTED, and
        // ERROR_IO_PENDING, which LockFileEx reports only for an asynchronous
        // handle without LOCKFILE_FAIL_IMMEDIATELY (the probes use neither).
        for other in [1, 6, 50, 997] {
            assert!(!lock_try_failure_means_held(other), "Windows error {other}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_fifo_at_a_log_name_does_not_park_the_check() {
        // A FIFO swapped in at a log's name between a type check and an open
        // used to block the open forever; logs are now opened without blocking
        // and judged by the descriptor.
        let dir = scratch_dir("log-fifo");
        let db = dir.join("db.sqlite");
        fs::write(&db, b"SQLite format 3\0").unwrap();
        for suffix in ["-wal", "-shm", "-journal"] {
            let fifo = std::ffi::CString::new(dir.join(format!("db.sqlite{suffix}")).to_str().unwrap()).unwrap();
            // SAFETY: a valid NUL-terminated path.
            assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        }
        let (done, finished) = std::sync::mpsc::channel();
        let probe = db.clone();
        std::thread::spawn(move || done.send(log_beside(&probe)).unwrap());
        let answer = finished.recv_timeout(std::time::Duration::from_secs(5)).expect("the check returned");
        assert!(matches!(answer, Ok(None)), "a FIFO is not a log: {answer:?}");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_log_beside_a_file_not_yet_created_still_counts() {
        // SQLite applies a leftover log to whatever file is created under its
        // name, so the check cannot wait for the file to exist.
        let dir = scratch_dir("log-no-main");
        fs::write(dir.join("new.sqlite-wal"), [0u8; 64]).unwrap();
        assert!(snapshot_refusal(&dir.join("new.sqlite")).is_some_and(|r| r.contains("-wal")));
        fs::remove_dir_all(&dir).unwrap();
    }

    /// A log beside a database that this process cannot open is judged the way SQLite
    /// judges it, not taken for no log. sqlite3 3.54.1 cannot open the database either
    /// (read-write or read-only) where it would read that log, and opens it cleanly where
    /// it would not; a log opened read-only is as good as a readable one.
    #[cfg(unix)]
    #[test]
    fn a_log_that_cannot_be_opened_is_judged_as_sqlite_judges_it() {
        use std::os::unix::fs::PermissionsExt;
        // Bytes 18 and 19 of the header: 1 in rollback mode, 2 in WAL mode.
        let header = |version: u8| {
            let mut bytes = b"SQLite format 3\0".to_vec();
            bytes.resize(100, 0);
            bytes[18] = version;
            bytes[19] = version;
            bytes
        };
        let mut hot = JOURNAL_MAGIC.to_vec();
        hot.resize(512, 0);
        let shm = vec![0u8; 32768];
        // (case, header version, [(log suffix, contents, mode)], refused)
        type Logs = Vec<(&'static str, Vec<u8>, u32)>;
        let cases: Vec<(&str, u8, Logs, bool)> = vec![
            ("rollback, -wal header only", 1, vec![("-wal", vec![0; 32], 0o000)], true),
            ("rollback, -wal with frames", 1, vec![("-wal", vec![0; 4152], 0o000)], true),
            ("rollback, empty -wal", 1, vec![("-wal", vec![], 0o000)], false),
            ("rollback, -shm, no -wal", 1, vec![("-shm", shm.clone(), 0o000)], false),
            ("rollback, -shm, empty -wal", 1, vec![("-shm", shm.clone(), 0o000), ("-wal", vec![], 0o644)], false),
            ("rollback, -shm, -wal header", 1, vec![("-shm", shm.clone(), 0o000), ("-wal", vec![0; 32], 0o644)], true),
            ("rollback, empty -journal", 1, vec![("-journal", vec![], 0o000)], false),
            ("rollback, zeroed -journal", 1, vec![("-journal", vec![0; 512], 0o000)], true),
            ("rollback, hot -journal", 1, vec![("-journal", hot.clone(), 0o000)], true),
            ("WAL, -shm, no -wal", 2, vec![("-shm", shm.clone(), 0o000)], true),
            ("WAL, -shm, empty -wal", 2, vec![("-shm", shm.clone(), 0o000), ("-wal", vec![], 0o644)], true),
            ("WAL, empty -wal", 2, vec![("-wal", vec![], 0o000)], true),
            ("WAL, -wal with frames", 2, vec![("-wal", vec![0; 4152], 0o000), ("-shm", shm.clone(), 0o644)], true),
            ("WAL, zeroed -journal", 2, vec![("-journal", vec![0; 512], 0o000)], true),
            ("WAL, read-only -shm, empty -wal", 2, vec![("-shm", shm.clone(), 0o444), ("-wal", vec![], 0o644)], false),
        ];
        let mut wrong = Vec::new();
        for (what, version, logs, refused) in cases {
            let dir = scratch_dir("log-unopenable");
            let db = dir.join("x.db");
            fs::write(&db, header(version)).unwrap();
            for (suffix, contents, mode) in &logs {
                let log = dir.join(format!("x.db{suffix}"));
                fs::write(&log, contents).unwrap();
                fs::set_permissions(&log, fs::Permissions::from_mode(*mode)).unwrap();
                if *mode == 0o000 {
                    // Not enforced for root: the case would prove nothing.
                    let denied = File::open(&log).is_err_and(|e| e.kind() == std::io::ErrorKind::PermissionDenied);
                    assert!(denied, "{what}: a mode-000 {suffix} opened here");
                }
            }
            let refusal = snapshot_refusal(&db);
            for (suffix, _, _) in &logs {
                fs::set_permissions(dir.join(format!("x.db{suffix}")), fs::Permissions::from_mode(0o644)).unwrap();
            }
            fs::remove_dir_all(&dir).unwrap();
            let unopenable = logs.iter().find(|(_, _, mode)| *mode == 0o000).map(|(suffix, _, _)| format!("x.db{suffix}"));
            let right = match (&refusal, refused) {
                (None, false) => true,
                (Some(r), true) => {
                    r.starts_with("ERR_DATABASE_LOG_UNCHECKED") && unopenable.as_ref().is_some_and(|n| r.contains(n.as_str()))
                }
                _ => false,
            };
            if !right {
                wrong.push(format!("{what}: {refusal:?}"));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    #[test]
    fn the_webassembly_read_and_save_check_for_a_log_before_touching_the_file() {
        let source = include_str!("lib.rs");
        let read = source.split("async fn read_database_bytes").nth(1).expect("read_database_bytes");
        let read = &read[..read.find("async fn save_database").expect("save follows")];
        // The log check runs inside the read's gate, whose own order (another
        // window's hold, then the log, then this window's hold) is pinned
        // beside it in native.rs.
        assert!(read.contains("read_database("), "the read goes through its gate");
        let gate = source.split("fn admit_database_read(").nth(1).expect("admit_database_read");
        let gate = &gate[..gate.find("fn read_database(").expect("read_database follows")];
        assert!(gate.find("admit_wasm_read").expect("gated") < gate.find("open_database_bounded").expect("opened"));
        let body = source.split("fn read_database(").nth(1).expect("read_database");
        let body = &body[..body.find("fn database_still_read(").expect("database_still_read follows")];
        assert!(body.find("admit_database_read").expect("gated") < body.find("read_opened_bounded").expect("read"));
        // A WAL writer never changes the main file's generation until it
        // checkpoints, so the stale-image guard alone cannot see one.
        let save = source.split("async fn save_database").nth(1).expect("save_database");
        let save = &save[..save.find("async fn save_file_as").expect("save_file_as follows")];
        let guard = save.find("assert_generation_current").expect("the stale-image guard");
        let checked = save.find("snapshot_refusal").expect("the save checks for a log");
        let write = save.find("write_over_database(").expect("the write");
        assert!(guard < checked && checked < write, "order: generation, log, write");
    }

    #[test]
    fn allowlist_blocks_unpicked_paths() {
        let allowlist = SessionAllowlist::default();
        assert!(assert_allowlisted(&allowlist, Path::new("/etc/passwd")).is_err());
        allowlist.add_picked(PathBuf::from("/tmp/ok.db"));
        assert!(assert_allowlisted(&allowlist, Path::new("/tmp/ok.db")).is_ok());
    }

    /// The drop filter is the whole trust boundary on the paths a drag delivers:
    /// everything downstream (allowlist admission, the emit) trusts that what comes
    /// out of here is a real database file the OS reported. Extension filtering and
    /// the is-a-regular-file check are therefore asserted against the real
    /// filesystem, not a stub.
    #[test]
    fn droppable_paths_keeps_only_real_database_files() {
        let dir = scratch_dir("dropfilter");
        let db = dir.join("real.db");
        let sqlite = dir.join("also.sqlite");
        let text = dir.join("notes.txt");
        let subdir = dir.join("adirectory.db"); // database EXTENSION, but a directory
        let missing = dir.join("gone.db");
        fs::write(&db, b"x").unwrap();
        fs::write(&sqlite, b"x").unwrap();
        fs::write(&text, b"x").unwrap();
        fs::create_dir(&subdir).unwrap();

        let dropped = [db.clone(), sqlite.clone(), text.clone(), subdir.clone(), missing.clone()];
        let (kept, refused) = droppable_paths(&dropped, real_file);

        assert_eq!(kept, vec![db, sqlite], "only regular files with a database extension survive");
        assert_eq!(refused, Vec::<String>::new(), "the rest is said on stderr");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// Files past the looks that may run at once are named, a long list cut as every other.
    #[test]
    fn files_past_the_running_looks_are_named() {
        let told = for_people(&past_the_looks(&["/Volumes/share/a.db".into(), "/Volumes/share/b c.sqlite".into()]));
        assert!(told.ends_with("Not opened, try again later:\n\na.db\n\nb c.sqlite"), "{told}");
        let many: Vec<PathBuf> = (0..20).map(|at| format!("/data/{at}.db").into()).collect();
        assert!(for_people(&past_the_looks(&many)).ends_with("6.db\n\nAnd 13 more."));
    }

    #[test]
    fn startup_files_accept_paths_and_file_urls_before_viewer_ready() {
        let dir = scratch_dir("launch-files");
        let first = dir.join("space 東京.sqlite");
        let second = dir.join("second.DB");
        let directory = dir.join("folder.db");
        let text = dir.join("notes.txt");
        fs::write(&first, b"database").unwrap();
        fs::write(&second, b"database").unwrap();
        fs::write(&text, b"text").unwrap();
        fs::create_dir(&directory).unwrap();
        let (paths, _) = startup_database_paths([
            first.clone().into_os_string(),
            tauri::Url::from_file_path(&second).unwrap().to_string().into(),
            directory.into_os_string(),
            text.into_os_string(),
            dir.join("missing.db").into_os_string(),
            "file://[invalid".into(),
        ]);
        assert_eq!(paths, vec![fs::canonicalize(first).unwrap(), fs::canonicalize(second).unwrap()]);
        let mut pending = PendingOpenState::default();
        for path in &paths {
            assert_eq!(admit_open(&mut pending, path.clone()), OpenAdmission::Parked);
        }
        assert_eq!(mark_ready(&mut pending).open, paths);
        fs::remove_dir_all(dir).unwrap();
    }

    /// A drop lands on the window under the pointer, so it rides that window's ready
    /// latch exactly as a Finder open does — parked while the page is still booting
    /// (or mid-reload), live once it has signalled. Its own slot: a parked open and a
    /// parked drop must both survive, because they reach the page as different events.
    #[test]
    fn a_drop_parks_on_its_own_slot_and_flushes_with_the_open() {
        let mut s = PendingOpenState::default();
        assert_eq!(
            admit_drop(&mut s, vec![PathBuf::from("/d1")]),
            None,
            "not ready: the drop parks rather than firing at a dead listener"
        );
        assert_eq!(
            admit_open(&mut s, PathBuf::from("/o")),
            OpenAdmission::Parked,
            "so does an open"
        );

        // One ready signal releases BOTH slots, each in its own field.
        assert_eq!(
            mark_ready(&mut s),
            Flushed {
                open: vec![PathBuf::from("/o")],
                dropped: Some(vec![PathBuf::from("/d1")]),
            }
        );
        assert_eq!(
            mark_ready(&mut s),
            Flushed::default(),
            "idempotent: a second ready cannot re-flush what already went out"
        );

        // Ready now, so a later drop is delivered live instead of parked.
        assert_eq!(
            admit_drop(&mut s, vec![PathBuf::from("/d2")]),
            Some(vec![PathBuf::from("/d2")])
        );
    }

    /// A second drop arriving while one is still parked REPLACES it (bounded park),
    /// and a reload re-arms the latch so a drop during it cannot be lost.
    #[test]
    fn a_parked_drop_is_replaced_not_queued_and_survives_a_reload() {
        let mut s = PendingOpenState::default();
        admit_drop(&mut s, vec![PathBuf::from("/first")]);
        admit_drop(&mut s, vec![PathBuf::from("/second")]);
        assert_eq!(
            mark_ready(&mut s).dropped,
            Some(vec![PathBuf::from("/second")]),
            "newest wins; the park stays bounded however long a reload takes"
        );

        mark_not_ready(&mut s); // the page reloads
        assert_eq!(
            admit_drop(&mut s, vec![PathBuf::from("/during")]),
            None,
            "a drop during a reload parks instead of hitting a torn-down listener"
        );
        assert_eq!(mark_ready(&mut s).dropped, Some(vec![PathBuf::from("/during")]));
    }

    /// Each window's latch is its own, so a drop aimed at one window can never be
    /// flushed into another's page — the per-window routing this feature depends on.
    #[test]
    fn a_parked_drop_belongs_to_its_own_window() {
        let windows = Windows::default();
        let main = window_state(&windows, MAIN_WINDOW_LABEL);
        let other = window_state(&windows, "db-0");

        admit_drop(
            &mut main.pending_open.lock().unwrap(),
            vec![PathBuf::from("/aimed-at-main")],
        );

        assert_eq!(
            mark_ready(&mut other.pending_open.lock().unwrap()).dropped,
            None,
            "another window's ready must not flush a drop aimed elsewhere"
        );
        assert_eq!(
            mark_ready(&mut main.pending_open.lock().unwrap()).dropped,
            Some(vec![PathBuf::from("/aimed-at-main")])
        );
    }

    #[test]
    fn atomic_write_replaces_content_and_leaves_no_temp() {
        let dir = scratch_dir("replace");
        let target = dir.join("t.db");
        write_atomically(&target, b"one").unwrap();
        write_atomically(&target, b"two").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"two");
        let leftovers: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().contains("tmp"))
            .collect();
        assert!(leftovers.is_empty());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn percent_decoding_round_trips_spaces_and_unicode() {
        assert_eq!(urlencoding_decode("a%20b").unwrap(), "a b");
        assert_eq!(urlencoding_decode("n%C3%A4me").unwrap(), "näme");
        assert_eq!(urlencoding_decode("plain").unwrap(), "plain");
    }

    /// The write must fail closed when someone has planted a symlink at the exact
    /// temp path we are about to use, and must not touch what that symlink points at.
    #[cfg(unix)]
    #[test]
    fn atomic_write_refuses_to_follow_a_symlink_planted_at_the_temp_path() {
        use std::os::unix::fs::symlink;

        let dir = scratch_dir("symlink");
        let victim = dir.join("victim.txt");
        fs::write(&victim, b"victim contents").unwrap();
        let target = dir.join("db.sqlite");
        fs::write(&target, b"original").unwrap();

        // The exact path the write is about to use, then redirected at the victim.
        let tmp = temp_path_for(&target);
        symlink(&victim, &tmp).unwrap();

        let err = write_atomically_to(&target, &tmp, b"attacker payload", None).unwrap_err();
        assert!(
            err.contains("could not create temp file"),
            "expected the exclusive create to fail, got: {err}"
        );
        // The whole point: the file the symlink pointed at is untouched.
        assert_eq!(fs::read(&victim).unwrap(), b"victim contents");
        // And the write did not half-apply to the real target either.
        assert_eq!(fs::read(&target).unwrap(), b"original");
        // We must not delete what we did not create — removing the planted symlink here
        // would be us following the attacker's path in a different way.
        assert!(fs::symlink_metadata(&tmp).unwrap().file_type().is_symlink());

        fs::remove_dir_all(&dir).unwrap();
    }

    /// Overwriting a 0600 database must not widen it to the umask default.
    #[cfg(unix)]
    #[test]
    fn atomic_write_preserves_target_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let dir = scratch_dir("perms");
        let target = dir.join("secret.db");
        fs::write(&target, b"one").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o600)).unwrap();

        write_atomically(&target, b"two").unwrap();

        assert_eq!(fs::read(&target).unwrap(), b"two");
        let mode = fs::metadata(&target).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "mode was changed to {mode:o}");

        fs::remove_dir_all(&dir).unwrap();
    }

    /// The folder flush runs on an ordinary folder (and is pinned to File::sync_all in
    /// `the_shell_syncs_what_it_renames_into_place`).
    #[cfg(unix)]
    #[test]
    fn a_folder_is_flushed() {
        let dir = scratch_dir("folder-flush");
        let flushed = folder::Folder::open(&dir).unwrap().sync();
        fs::remove_dir_all(&dir).unwrap();
        flushed.unwrap();
    }

    /// A save into a folder that is gone fails with the words the path-based write used.
    #[test]
    fn a_save_into_a_folder_that_is_gone_says_what_it_always_said() {
        let dir = scratch_dir("gone-folder");
        let err = write_atomically(&dir.join("gone").join("x.db"), b"new").unwrap_err();
        fs::remove_dir_all(&dir).unwrap();
        assert!(err.starts_with("could not create temp file "), "{err}");
    }

    /// The mode of a file, special bits included, without following a link.
    #[cfg(unix)]
    fn mode_of(path: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        fs::symlink_metadata(path).unwrap().permissions().mode() & 0o7777
    }

    /// Over an existing file the temp file is this user's alone (0600) while the bytes
    /// go in, whatever the file it replaces gives others, so no one can open it then and
    /// keep reading through that handle; it takes the file's mode before the rename.
    #[cfg(unix)]
    #[test]
    fn a_save_over_a_file_is_this_users_alone_while_the_bytes_go_in() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch_dir("save-private-temp");
        let target = dir.join("shared.db");
        fs::write(&target, b"old").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o644)).unwrap();
        let seen = std::sync::Arc::new(Mutex::new(None));
        let saw = std::sync::Arc::clone(&seen);
        let outcome = with_write_hook(
            move |step, tmp| {
                if step == WriteStep::Written {
                    *saw.lock().unwrap() = Some(mode_of(tmp));
                }
            },
            || write_atomically(&target, b"new"),
        );
        let (mode, content) = (mode_of(&target), fs::read(&target).unwrap());
        fs::remove_dir_all(&dir).unwrap();
        outcome.unwrap();
        assert_eq!(*seen.lock().unwrap(), Some(0o600), "the temp file was open to others while the bytes went in");
        assert_eq!((mode, content), (0o644, b"new".to_vec()));
    }

    /// A group this user is in other than `not`.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    fn another_group_of_mine(not: u32) -> u32 {
        let out = std::process::Command::new("id").arg("-G").output().unwrap();
        String::from_utf8(out.stdout)
            .unwrap()
            .split_whitespace()
            .filter_map(|g| g.parse().ok())
            .find(|g| *g != not)
            .expect("this user is in a second group")
    }

    /// A save over a file keeps that file's group, here one this user is in that the
    /// folder does not give a new file (macOS gives a new file its folder's group, Linux
    /// this user's own).
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn a_save_keeps_the_group_of_the_file_it_replaces() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let dir = scratch_dir("save-keeps-group");
        let target = dir.join("shared.db");
        fs::write(&target, b"old").unwrap();
        let group = another_group_of_mine(fs::metadata(&dir).unwrap().gid());
        assert!(std::process::Command::new("chgrp").arg(group.to_string()).arg(&target).status().unwrap().success());
        fs::set_permissions(&target, fs::Permissions::from_mode(0o660)).unwrap();
        let outcome = write_atomically(&target, b"new");
        let meta = fs::metadata(&target).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        outcome.unwrap();
        assert_eq!(meta.gid(), group, "the save did not keep the file's group");
        assert_eq!(meta.mode() & 0o7777, 0o660);
    }

    /// A group this user may not give a file stays the one the folder gave the new
    /// file, and the mode then gives that group nothing: the save never widens access to
    /// a group the replaced file did not name.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_save_whose_group_cannot_be_taken_gives_the_new_group_nothing() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        // A file whose group this user is not in: made where the folder gives one. The
        // user's own temporary folder has the user's group, /private/tmp has wheel.
        let member = String::from_utf8(std::process::Command::new("id").arg("-G").output().unwrap().stdout).unwrap();
        let not_mine = |folder: &PathBuf| {
            let group = fs::metadata(folder).unwrap().gid().to_string();
            !member.split_whitespace().any(|g| g == group)
        };
        let dir = [std::env::temp_dir(), PathBuf::from("/private/tmp")]
            .into_iter()
            .find(not_mine)
            .expect("a temporary folder whose group this user is not in")
            .join(format!("sqx-test-{}-save-foreign-group", std::process::id()));
        let folder = dir.join("folder");
        fs::create_dir_all(&folder).unwrap();
        let mine = another_group_of_mine(u32::MAX);
        let foreign = fs::metadata(&dir).unwrap().gid();
        let target = folder.join("shared.db");
        fs::write(&target, b"old").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o664)).unwrap();
        assert_eq!(fs::metadata(&target).unwrap().gid(), foreign);
        assert!(std::process::Command::new("chgrp").arg(mine.to_string()).arg(&folder).status().unwrap().success());
        let outcome = write_atomically(&target, b"new");
        let meta = fs::metadata(&target).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        outcome.unwrap();
        assert_eq!(meta.gid(), mine, "the folder's group");
        assert_eq!(meta.mode() & 0o7777, 0o604, "the new group was given the replaced file's group rights");
    }

    /// A save over a file keeps that file's own access list (macOS extended ACL).
    #[cfg(target_os = "macos")]
    #[test]
    fn a_save_keeps_the_access_list_of_the_file_it_replaces() {
        let dir = scratch_dir("save-keeps-acl");
        let target = dir.join("shared.db");
        fs::write(&target, b"old").unwrap();
        assert!(std::process::Command::new("chmod").arg("+a").arg("user:nobody allow read").arg(&target).status().unwrap().success());
        let outcome = write_atomically(&target, b"new");
        let listing = String::from_utf8(std::process::Command::new("ls").arg("-le").arg(&target).output().unwrap().stdout).unwrap();
        let _ = std::process::Command::new("chmod").arg("-N").arg(&target).status();
        fs::remove_dir_all(&dir).unwrap();
        outcome.unwrap();
        assert!(listing.contains("user:nobody allow read"), "the save dropped the file's access list:\n{listing}");
    }

    /// Linux: a save over a file keeps its POSIX access list (`system.posix_acl_access`),
    /// written here as setfacl would write `u::rw-,u:65534:r--,g::r--,m::r--,o::---`.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_save_keeps_the_posix_access_list_of_the_file_it_replaces() {
        use std::os::unix::ffi::OsStrExt;
        let dir = scratch_dir("save-keeps-posix-acl");
        let target = dir.join("shared.db");
        fs::write(&target, b"old").unwrap();
        let mut acl = 2u32.to_le_bytes().to_vec();
        for (tag, perm, id) in [(0x01u16, 6u16, u32::MAX), (0x02, 4, 65534), (0x04, 4, u32::MAX), (0x10, 4, u32::MAX), (0x20, 0, u32::MAX)] {
            acl.extend_from_slice(&tag.to_le_bytes());
            acl.extend_from_slice(&perm.to_le_bytes());
            acl.extend_from_slice(&id.to_le_bytes());
        }
        let path = std::ffi::CString::new(target.as_os_str().as_bytes()).unwrap();
        let name = c"system.posix_acl_access";
        // SAFETY: both strings are NUL-terminated and `acl` is live for the call.
        let set = unsafe { libc::setxattr(path.as_ptr(), name.as_ptr(), acl.as_ptr().cast(), acl.len(), 0) };
        assert_eq!(set, 0, "setting the access list: {}", std::io::Error::last_os_error());
        let outcome = write_atomically(&target, b"new");
        let mut read = vec![0u8; 256];
        // SAFETY: as above; `read` is writable for its length.
        let len = unsafe { libc::getxattr(path.as_ptr(), name.as_ptr(), read.as_mut_ptr().cast(), read.len()) };
        fs::remove_dir_all(&dir).unwrap();
        outcome.unwrap();
        assert!(len > 0, "the save dropped the file's access list");
        assert_eq!(&read[..len as usize], &acl[..]);
    }

    /// The control for the tests above: an ordinary file (its folder's group, no access list) is saved
    /// over with the same mode and group and no access list, as before.
    #[cfg(unix)]
    #[test]
    fn an_ordinary_save_keeps_its_mode_and_group_and_has_no_access_list() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let dir = scratch_dir("save-ordinary");
        let target = dir.join("plain.db");
        fs::write(&target, b"old").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o644)).unwrap();
        let before = fs::metadata(&target).unwrap();
        let outcome = write_atomically(&target, b"new");
        let after = fs::metadata(&target).unwrap();
        // The access list as the system shows it: `ls -le`'s entry lines on macOS, the
        // `system.posix_acl_access` attribute on Linux.
        #[cfg(target_os = "macos")]
        let listing = String::from_utf8(std::process::Command::new("ls").arg("-le").arg(&target).output().unwrap().stdout)
            .unwrap()
            .lines()
            .skip(1)
            .collect::<Vec<_>>()
            .join("\n");
        #[cfg(target_os = "linux")]
        let listing = {
            use std::os::unix::ffi::OsStrExt;
            let path = std::ffi::CString::new(target.as_os_str().as_bytes()).unwrap();
            // SAFETY: both strings are NUL-terminated; a null buffer asks for the size.
            let len = unsafe { libc::getxattr(path.as_ptr(), c"system.posix_acl_access".as_ptr(), std::ptr::null_mut(), 0) };
            if len >= 0 { format!("system.posix_acl_access, {len} bytes") } else { String::new() }
        };
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        let listing = String::new();
        let content = fs::read(&target).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        outcome.unwrap();
        assert_eq!(content, b"new");
        assert_eq!((after.mode() & 0o7777, after.gid(), after.uid()), (0o644, before.gid(), before.uid()));
        assert!(listing.is_empty(), "the save gave the file an access list:\n{listing}");
    }


    /// The security descriptor of `path` as SDDL, read by PowerShell (`Get-Acl`); its DACL
    /// alone, from `D:` on.
    #[cfg(windows)]
    fn dacl_of(path: &Path) -> String {
        let out = std::process::Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command"])
            .arg(format!("(Get-Acl -LiteralPath '{}').Sddl", path.display()))
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        let sddl = String::from_utf8_lossy(&out.stdout).trim().to_string();
        sddl[sddl.find("D:").expect("a DACL")..].to_string()
    }

    #[cfg(windows)]
    fn icacls(path: &Path, args: &[&str]) {
        let out = std::process::Command::new("icacls").arg(path).args(args).output().unwrap();
        assert!(out.status.success(), "icacls {args:?}: {}", String::from_utf8_lossy(&out.stdout));
    }

    /// This process's user's SID, as `whoami /user` prints it.
    #[cfg(windows)]
    fn my_sid() -> String {
        let out = std::process::Command::new("whoami").args(["/user", "/fo", "csv", "/nh"]).output().unwrap();
        let line = String::from_utf8_lossy(&out.stdout).trim().to_string();
        line.rsplit(',').next().unwrap().trim_matches('"').to_string()
    }

    /// This user's SID as an SDDL string writes it: a well-known one by its alias (SYSTEM
    /// is `SY`).
    #[cfg(windows)]
    fn my_sddl_sid() -> String {
        let script = format!("(New-Object System.Security.AccessControl.RawSecurityDescriptor 'O:{}').GetSddlForm('Owner')", my_sid());
        let out = std::process::Command::new("powershell").args(["-NoProfile", "-NonInteractive", "-Command", &script]).output().unwrap();
        String::from_utf8_lossy(&out.stdout).trim().trim_start_matches("O:").to_string()
    }

    /// Windows: over an existing file the temp file's list names this user alone,
    /// protected from inheritance, while the bytes go in; the saved file then has the
    /// replaced file's list, an entry of its own (Everyone: read) included.
    #[cfg(windows)]
    #[test]
    fn a_windows_save_over_a_file_is_this_users_alone_then_takes_its_access_list() {
        let dir = scratch_dir("win-save-dacl");
        let target = dir.join("shared.db");
        fs::write(&target, b"old").unwrap();
        icacls(&target, &["/grant", "*S-1-1-0:(R)"]);
        let before = dacl_of(&target);
        let seen = std::sync::Arc::new(Mutex::new(String::new()));
        let saw = std::sync::Arc::clone(&seen);
        let outcome = with_write_hook(
            move |step, tmp| {
                if step == WriteStep::Written {
                    *saw.lock().unwrap() = dacl_of(tmp);
                }
            },
            || write_atomically(&target, b"new"),
        );
        let after = dacl_of(&target);
        let content = fs::read(&target).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        outcome.unwrap();
        assert_eq!(content, b"new");
        let while_written = seen.lock().unwrap().clone();
        assert_eq!(while_written, format!("D:P(A;;FA;;;{})", my_sddl_sid()), "the temp file's list while the bytes went in");
        assert!(before.contains("(A;;FR;;;WD)"), "{before}");
        assert_eq!(after, before, "the save did not keep the file's access list");
    }

    /// Windows: a save over a file whose own path is within MAX_PATH (260 characters) but
    /// whose temp file's is past it lands, with that file's access list.
    #[cfg(windows)]
    #[test]
    fn a_windows_save_lands_where_its_temp_path_passes_max_path() {
        let dir = scratch_dir("win-save-long");
        let folder = dir.join("f".repeat(250 - "\\shared.db".len() - 1 - dir.as_os_str().len()));
        fs::create_dir(&folder).unwrap();
        let target = folder.join("shared.db");
        fs::write(&target, b"old").unwrap();
        icacls(&target, &["/grant", "*S-1-1-0:(R)"]);
        let before = dacl_of(&target);
        let temp_path = temp_path_for(&target).as_os_str().len();
        let outcome = write_atomically(&target, b"new");
        let (after, content) = (dacl_of(&target), fs::read(&target).unwrap());
        fs::remove_dir_all(&dir).unwrap();
        outcome.unwrap();
        assert!(target.as_os_str().len() < 260 && temp_path >= 260, "{} and {temp_path} characters", target.as_os_str().len());
        assert_eq!(content, b"new");
        assert_eq!(after, before);
    }

    /// Windows: a list protected from inheritance stays protected and the same.
    #[cfg(windows)]
    #[test]
    fn a_windows_save_keeps_a_protected_access_list_as_it_was() {
        let dir = scratch_dir("win-save-protected");
        let target = dir.join("private.db");
        fs::write(&target, b"old").unwrap();
        let me = format!("*{}:(F)", my_sid());
        icacls(&target, &["/inheritance:r", "/grant:r", &me, "/grant", "*S-1-1-0:(R)"]);
        let before = dacl_of(&target);
        let outcome = write_atomically(&target, b"new");
        let after = dacl_of(&target);
        fs::remove_dir_all(&dir).unwrap();
        outcome.unwrap();
        assert!(before.starts_with("D:P"), "{before}");
        assert_eq!(after, before);
    }

    /// Windows: the temp name is swapped for a hard link to another of the user's
    /// files after the bytes are written. The replaced file's read-only attribute and
    /// access list go onto the temp file the write made, through its handle, never by
    /// name onto the file the link names.
    #[cfg(windows)]
    #[test]
    fn a_windows_temp_swapped_for_a_link_cannot_redirect_the_attribute_copy() {
        let dir = scratch_dir("win-swap-temp");
        let victim = dir.join("victim");
        fs::write(&victim, b"private").unwrap();
        let victim_before = dacl_of(&victim);
        let target = dir.join("shared.db");
        fs::write(&target, b"old").unwrap();
        icacls(&target, &["/grant", "*S-1-1-0:(R)"]);
        let mut read_only = fs::metadata(&target).unwrap().permissions();
        read_only.set_readonly(true);
        fs::set_permissions(&target, read_only).unwrap();
        let (moved, linked) = (dir.join("moved-temp"), victim.clone());
        let outcome = with_write_hook(
            move |step, tmp| {
                if step == WriteStep::Written {
                    fs::rename(tmp, &moved).unwrap();
                    fs::hard_link(&linked, tmp).unwrap();
                }
            },
            || write_atomically(&target, b"new"),
        );
        let victim_read_only = fs::metadata(&victim).unwrap().permissions().readonly();
        let victim_after = dacl_of(&victim);
        for entry in fs::read_dir(&dir).unwrap().filter_map(Result::ok) {
            let mut writable = fs::metadata(entry.path()).unwrap().permissions();
            #[allow(clippy::permissions_set_readonly_false)]
            writable.set_readonly(false);
            let _ = fs::set_permissions(entry.path(), writable);
        }
        fs::remove_dir_all(&dir).unwrap();
        let _ = outcome;
        assert!(!victim_read_only, "the read-only attribute went onto the linked file");
        assert_eq!(victim_after, victim_before, "the access list went onto the linked file");
    }

    /// The control on Windows: a file with only what its folder gives it is saved
    /// over with exactly that list, as before.
    #[cfg(windows)]
    #[test]
    fn an_ordinary_windows_save_keeps_the_access_list_its_folder_gives() {
        let dir = scratch_dir("win-save-ordinary");
        let target = dir.join("plain.db");
        fs::write(&target, b"old").unwrap();
        let before = dacl_of(&target);
        let outcome = write_atomically(&target, b"new");
        let after = dacl_of(&target);
        let fresh = dir.join("fresh.db");
        let made = write_atomically(&fresh, b"fresh");
        let control = dir.join("control.db");
        fs::write(&control, b"x").unwrap();
        let (fresh_dacl, control_dacl) = (dacl_of(&fresh), dacl_of(&control));
        fs::remove_dir_all(&dir).unwrap();
        outcome.unwrap();
        made.unwrap();
        assert_eq!(after, before);
        assert_eq!(fresh_dacl, control_dacl, "a new file's list differs from what its folder gives");
    }

    /// The temp name is swapped for a link to another of the user's files after the
    /// bytes are written. The target's mode must go onto the temp file the write made,
    /// never through that name onto the file the link points at.
    #[cfg(unix)]
    #[test]
    fn a_temp_swapped_for_a_link_cannot_redirect_the_mode_copy() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = scratch_dir("swap-temp");
        let victim = dir.join("victim");
        fs::write(&victim, b"private").unwrap();
        fs::set_permissions(&victim, fs::Permissions::from_mode(0o600)).unwrap();
        let target = dir.join("shared.db");
        fs::write(&target, b"old").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o666)).unwrap();
        let tmp = temp_path_for(&target);
        let link_to = victim.clone();
        let outcome = with_write_hook(
            move |step, tmp| {
                if step == WriteStep::Written {
                    fs::remove_file(tmp).unwrap();
                    symlink(&link_to, tmp).unwrap();
                }
            },
            || write_atomically_to(&target, &tmp, b"new", None),
        );
        let mode = mode_of(&victim);
        let content = fs::read(&victim).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(mode, 0o600, "the link carried the target's mode onto another file ({outcome:?})");
        assert_eq!(content, b"private");
    }

    /// The mode comes from the file the save replaces, as it is when the save ends,
    /// never from a file someone put at the target's name while the bytes were written.
    #[cfg(unix)]
    #[test]
    fn the_mode_comes_from_the_file_the_save_replaces_not_one_planted_mid_write() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch_dir("planted-target");
        let target = dir.join("private.db");
        fs::write(&target, b"old").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o600)).unwrap();
        let planted = target.clone();
        let outcome = with_write_hook(
            move |step, _tmp| {
                if step == WriteStep::Written {
                    fs::remove_file(&planted).unwrap();
                    fs::write(&planted, b"planted").unwrap();
                    fs::set_permissions(&planted, fs::Permissions::from_mode(0o666)).unwrap();
                }
            },
            || write_atomically(&target, b"new"),
        );
        let content = fs::read(&target).unwrap();
        let mode = mode_of(&target);
        fs::remove_dir_all(&dir).unwrap();
        outcome.unwrap();
        assert_eq!(content, b"new");
        assert_eq!(mode, 0o600, "the planted file's mode was copied");
    }

    /// With nothing at the target when the save began, the new file gets a new
    /// file's mode, whatever appears at that name while the bytes are written.
    #[cfg(unix)]
    #[test]
    fn a_new_file_gets_a_new_files_mode_whatever_appears_mid_write() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch_dir("planted-new");
        let control = dir.join("control");
        fs::write(&control, b"x").unwrap();
        let target = dir.join("new.db");
        let planted = target.clone();
        let outcome = with_write_hook(
            move |step, _tmp| {
                if step == WriteStep::Written {
                    fs::write(&planted, b"planted").unwrap();
                    fs::set_permissions(&planted, fs::Permissions::from_mode(0o640)).unwrap();
                }
            },
            || write_atomically(&target, b"new"),
        );
        let (mode, expected) = (mode_of(&target), mode_of(&control));
        let content = fs::read(&target).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        outcome.unwrap();
        assert_eq!(content, b"new");
        assert_eq!(mode, expected, "the planted file's mode was copied onto a new file");
    }

    /// While the bytes of a save over an existing file are written, the temp file is
    /// its owner's alone; it takes the target's mode only afterwards.
    #[cfg(unix)]
    #[test]
    fn a_save_over_a_private_file_never_exposes_its_temp_file() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch_dir("private-temp");
        let target = dir.join("finance.db");
        fs::write(&target, b"old").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o600)).unwrap();
        let seen = std::rc::Rc::new(std::cell::Cell::new(None));
        let saw = std::rc::Rc::clone(&seen);
        let outcome = with_write_hook(
            move |step, tmp| {
                if step == WriteStep::Written {
                    saw.set(Some(mode_of(tmp)));
                }
            },
            || write_atomically(&target, b"new"),
        );
        let mode = mode_of(&target);
        fs::remove_dir_all(&dir).unwrap();
        outcome.unwrap();
        assert_eq!(seen.get(), Some(0o600), "the temp file was open to others while the bytes were written");
        assert_eq!(mode, 0o600);
    }

    /// A chmod the owner makes while a save runs is what the saved file ends with: the
    /// mode is read when the bytes are in, not when the save began.
    #[cfg(unix)]
    #[test]
    fn a_save_keeps_a_mode_changed_while_it_runs() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch_dir("chmod-mid-write");
        let target = dir.join("x.db");
        fs::write(&target, b"old").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o644)).unwrap();
        let owner = target.clone();
        let outcome = with_write_hook(
            move |step, _tmp| {
                if step == WriteStep::Written {
                    fs::set_permissions(&owner, fs::Permissions::from_mode(0o600)).unwrap();
                }
            },
            || write_atomically(&target, b"new"),
        );
        let mode = mode_of(&target);
        fs::remove_dir_all(&dir).unwrap();
        outcome.unwrap();
        assert_eq!(mode, 0o600);
    }

    /// The folder a save goes to is swapped for a link to another folder after the save has
    /// settled on it. The save must land in the folder it settled on, and nothing may appear
    /// in the other one.
    #[cfg(unix)]
    #[test]
    fn a_save_lands_in_the_folder_it_settled_on_when_the_path_is_swapped() {
        use std::os::unix::fs::symlink;
        let root = scratch_dir("swap-folder");
        let folder = root.join("d");
        fs::create_dir(&folder).unwrap();
        let target = folder.join("x.db");
        fs::write(&target, b"old").unwrap();
        let elsewhere = root.join("elsewhere");
        fs::create_dir(&elsewhere).unwrap();
        let moved = root.join("d-moved");
        let (from, to, lure) = (folder.clone(), moved.clone(), elsewhere.clone());
        let outcome = with_write_hook(
            move |step, _tmp| {
                if step == WriteStep::Resolved {
                    fs::rename(&from, &to).unwrap();
                    symlink(&lure, &from).unwrap();
                }
            },
            || write_atomically(&target, b"new"),
        );
        let landed_elsewhere: Vec<_> = fs::read_dir(&elsewhere).unwrap().filter_map(Result::ok).map(|e| e.file_name()).collect();
        let saved = fs::read(moved.join("x.db")).ok();
        fs::remove_dir_all(&root).unwrap();
        assert!(landed_elsewhere.is_empty(), "the save went through the swapped path: {landed_elsewhere:?} ({outcome:?})");
        outcome.unwrap();
        assert_eq!(saved.as_deref(), Some(&b"new"[..]));
    }

    /// A user's own setuid or setgid file keeps those bits across a save, as it always
    /// has: the bits are dropped only when the replaced file belongs to someone else.
    #[cfg(unix)]
    #[test]
    fn a_save_over_ones_own_file_keeps_every_mode_bit() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch_dir("own-special-bits");
        let target = dir.join("tool");
        fs::write(&target, b"old").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o4750)).unwrap();
        let before = mode_of(&target);
        write_atomically(&target, b"new").unwrap();
        let after = mode_of(&target);
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(after, before);
    }

    /// A folder the user may write and search but not list (a drop box) takes a save as
    /// it always has.
    #[cfg(unix)]
    #[test]
    fn a_save_into_a_folder_that_cannot_be_listed_still_works() {
        use std::os::unix::fs::PermissionsExt;
        let root = scratch_dir("drop-box");
        let folder = root.join("box");
        fs::create_dir(&folder).unwrap();
        let target = folder.join("x.db");
        fs::write(&target, b"old").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o640)).unwrap();
        fs::set_permissions(&folder, fs::Permissions::from_mode(0o300)).unwrap();
        let outcome = write_atomically(&target, b"new");
        let fresh = write_atomically(&folder.join("y.db"), b"fresh");
        fs::set_permissions(&folder, fs::Permissions::from_mode(0o700)).unwrap();
        let (content, mode) = (fs::read(&target).unwrap(), mode_of(&target));
        let leftovers = fs::read_dir(&folder).unwrap().filter_map(Result::ok).filter(|e| e.file_name().to_string_lossy().contains("tmp")).count();
        fs::remove_dir_all(&root).unwrap();
        outcome.unwrap();
        fresh.unwrap();
        assert_eq!(content, b"new");
        assert_eq!(mode, 0o640);
        assert_eq!(leftovers, 0);
    }

    /// Windows: where the file a write starts in may not be made private (a share that lets
    /// this user change files but not their permissions), it is made as any new file is, if
    /// the file it replaces allows that; any other failure, and a refusal of the plain file
    /// too, stays one. What a share answers is only seen on Windows.
    #[test]
    fn a_temp_file_that_may_not_be_made_private_is_made_as_any_new_file_where_allowed() {
        let dir = scratch_dir("private-where-allowed");
        let denied = || Err(std::io::Error::from_raw_os_error(5)); // ERROR_ACCESS_DENIED
        let path = dir.join("plain");
        let (mut file, private) = private_where_allowed(&path, denied(), || Ok(()), || File::create_new(&path)).unwrap();
        assert!(!private);
        file.write_all(b"x").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"x");
        let refused = private_where_allowed(&path, denied(), || Err("its own list".into()), || panic!("made all the same"));
        assert_eq!(refused.unwrap_err(), "its own list", "a file with a list of its own");
        let refused = private_where_allowed(&path, denied(), || Ok(()), denied).unwrap_err();
        assert!(refused.starts_with("could not create temp file "), "a folder that takes no file: {refused}");
        let exists = Err(std::io::Error::from_raw_os_error(80)); // ERROR_FILE_EXISTS
        let refused = private_where_allowed(&path, exists, || panic!("asked"), || panic!("made again")).unwrap_err();
        assert!(refused.contains("os error 80"), "something at the name: {refused}");
        let made = File::create_new(dir.join("private"));
        let (_, private) = private_where_allowed(&path, made, || panic!("asked"), || panic!("made again")).unwrap();
        assert!(private);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// Where a replacement can be given no access list, only a file whose list is all its
    /// folder's is replaced: not one with an entry of its own, one protected from its
    /// folder's, one that lets no one in, or one whose list cannot be read.
    #[test]
    fn a_file_with_an_access_list_of_its_own_is_not_replaced_by_one_without() {
        for (protected, inherited, allowed) in [
            (false, Some(&[true, true, true][..]), true),
            (false, Some(&[true]), true),
            (false, None, true), // no list at all: everyone is let in already
            (false, Some(&[true, false, true]), false),
            (false, Some(&[false]), false),
            (true, Some(&[true, true]), false),
            (true, Some(&[false]), false),
            (false, Some(&[]), false),
            (true, Some(&[]), false),
        ] {
            assert_eq!(folder_gives_its_list(protected, inherited), allowed, "protected {protected}, inherited {inherited:?}");
        }
        assert_eq!(own_list_refusal("r.csv", Ok(None)), None, "nothing is there");
        assert_eq!(own_list_refusal("r.csv", Ok(Some((false, Some(vec![true]))))), None);
        assert_eq!(
            own_list_refusal("r.csv", Ok(Some((true, Some(vec![false]))))).as_deref(),
            Some(
                "\"r.csv\" has its own access permissions, and this location does not let SQLite Explorer keep them, \
                 so the file was not replaced. Save or export under a new name instead."
            )
        );
        let unread = own_list_refusal("r.csv", Err(std::io::Error::from_raw_os_error(5))).expect("refused");
        assert!(unread.starts_with("SQLite Explorer could not read the access permissions of \"r.csv\" ("), "{unread}");
        assert!(unread.ends_with(", so the file was not replaced. Save or export under a new name instead."), "{unread}");
    }

    /// Windows: the lists the rule above judges, read from files: one with only what its
    /// folder gives it, one given an entry of its own, one protected from its folder's; and
    /// no file at all.
    #[cfg(windows)]
    #[test]
    fn a_windows_file_with_an_access_list_of_its_own_is_told_from_an_ordinary_one() {
        let dir = scratch_dir("win-own-list");
        icacls(&dir, &["/grant", &format!("*{}:(OI)(CI)(F)", my_sid())]);
        let (ordinary, own, protected) = (dir.join("ordinary.db"), dir.join("own.db"), dir.join("protected.db"));
        for path in [&ordinary, &own, &protected] {
            fs::write(path, b"x").unwrap();
        }
        icacls(&own, &["/grant", "*S-1-1-0:(R)"]);
        icacls(&protected, &["/inheritance:r", "/grant:r", &format!("*{}:(F)", my_sid())]);
        let judged = [&ordinary, &own, &protected, &dir.join("gone.db")].map(|path| assert_no_list_of_its_own(path).is_ok());
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(judged, [true, false, false, true]);
    }

    /// The non-Unix publish of a native export (Unix publishes through the folders'
    /// descriptors: `native::ExportStage::publish`, tested there).
    #[cfg(not(unix))]
    #[test]
    fn publishing_an_export_creates_a_missing_dest() {
        let dir = scratch_dir("move-create");
        let source = dir.join("staged");
        fs::write(&source, b"fresh").unwrap();
        let dest = dir.join("new-file.csv");
        publish_export(&source, &dest, None, false).unwrap();
        assert_eq!(fs::read(&dest).unwrap(), b"fresh");
        assert!(!source.exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    /// An export staged on another volume than dest's folder is copied there, over a
    /// file too, and the staged file is left for its folder's removal; on the same volume
    /// (above) it is moved.
    #[cfg(windows)]
    #[test]
    fn an_export_staged_on_another_volume_is_copied_into_place() {
        let dir = scratch_dir("copy-other-volume");
        let source = dir.join("staged");
        fs::write(&source, b"copied").unwrap();
        let dest = dir.join("new-file.db");
        publish_export(&source, &dest, None, true).unwrap();
        assert_eq!(fs::read(&dest).unwrap(), b"copied");
        assert_eq!(fs::read(&source).unwrap(), b"copied", "the staged file is copied, not moved");
        let over = dir.join("over.db");
        fs::write(&over, b"old").unwrap();
        publish_export(&source, &over, None, true).unwrap();
        assert_eq!(fs::read(&over).unwrap(), b"copied");
        assert_eq!(fs::read(&source).unwrap(), b"copied", "the staged file is copied, not moved");
        let leftovers: Vec<_> = fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(leftovers.len(), 3, "no temp file stays: {leftovers:?}");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn percent_decoding_rejects_malformed_escapes() {
        assert!(urlencoding_decode("%").is_err());
        assert!(urlencoding_decode("%4").is_err());
        assert!(urlencoding_decode("%ZZ").is_err());
        assert!(urlencoding_decode("trailing%").is_err());
        assert!(urlencoding_decode("mid%GGdle").is_err());
        // A separator must survive decoding rather than being silently dropped.
        assert_eq!(urlencoding_decode("%2F").unwrap(), "/");
        assert_eq!(urlencoding_decode("a%2Fb").unwrap(), "a/b");
    }

    /// Every unusable settings file shape has to come back as defaults.
    #[test]
    fn settings_parsing_falls_back_to_defaults() {
        // Invalid UTF-8 — the case that used to propagate an error to the boot path.
        assert_eq!(parse_settings(&[0xff, 0xfe, 0x00, 0x80]), json_object());
        assert_eq!(parse_settings(b"{not json"), json_object());
        assert_eq!(parse_settings(b""), json_object());
        // Valid JSON that is not an object.
        assert_eq!(parse_settings(b"[1,2,3]"), json_object());
        assert_eq!(parse_settings(b"\"a string\""), json_object());
        assert_eq!(parse_settings(b"null"), json_object());
        // A real object still survives intact.
        assert_eq!(
            parse_settings(br#"{"defaultPageSize":100}"#),
            serde_json::json!({ "defaultPageSize": 100 })
        );
    }

    fn json_object() -> serde_json::Value {
        serde_json::json!({})
    }

    #[test]
    fn zoom_steps_and_clamps() {
        assert!((next_zoom(1.0, 1) - 1.1).abs() < 1e-9);
        assert!((next_zoom(1.0, -1) - 1.0 / 1.1).abs() < 1e-9);
        // Stepping past either end pins to the end instead of running away.
        assert_eq!(next_zoom(3.0, 1), 3.0);
        assert_eq!(next_zoom(0.25, -1), 0.25);
        // Any other direction is "reset", which is what the Actual Size item sends.
        assert_eq!(next_zoom(2.2, 0), 1.0);
    }

    #[test]
    fn window_state_round_trips() {
        let dir = scratch_dir("window-state");
        let path = dir.join("window-state.json");
        write_atomically(&path, &window_state_content(1.3).unwrap()).unwrap();
        assert!((load_window_state_from(&path) - 1.3).abs() < 1e-9);
        // A missing file is the first-run case, not an error.
        assert_eq!(load_window_state_from(&dir.join("missing.json")), 1.0);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// The state file lives on disk next to settings.json and is as forgeable as any
    /// other local file, so every unusable shape has to degrade to the default zoom
    /// rather than block boot or hand `set_zoom` an absurd factor.
    #[test]
    fn window_state_read_tolerates_garbage() {
        let dir = scratch_dir("window-state-garbage");
        let path = dir.join("window-state.json");

        for content in [
            &b"{not json"[..],
            b"[]",
            b"null",
            b"{}",
            br#"{"zoomFactor":"big"}"#,
            br#"{"zoomFactor":null}"#,
            &[0xff, 0xfe, 0x00, 0x80],
        ] {
            fs::write(&path, content).unwrap();
            assert_eq!(
                load_window_state_from(&path),
                1.0,
                "expected default zoom for {:?}",
                String::from_utf8_lossy(content)
            );
        }

        // Out-of-range values are clamped, not rejected.
        fs::write(&path, br#"{"zoomFactor":1e9}"#).unwrap();
        assert_eq!(load_window_state_from(&path), 3.0);
        fs::write(&path, br#"{"zoomFactor":-4}"#).unwrap();
        assert_eq!(load_window_state_from(&path), 0.25);

        fs::remove_dir_all(&dir).unwrap();
    }

    /// A window saves only what it changed, so what another window saved, and what the
    /// user wrote into the file by hand, is still there afterwards.
    #[test]
    fn a_saved_setting_leaves_the_other_ones_in_the_file() {
        let dir = scratch_dir("settings-merge");
        let path = dir.join("settings.json");
        let changes = |value: serde_json::Value| value.as_object().unwrap().clone();
        let save = |value| merge_settings(&path, changes(value));
        let held = || parse_settings(&fs::read(&path).unwrap());

        // No file yet: a setting back at its default makes none.
        assert_eq!(save(serde_json::json!({"instantCommit": null})).unwrap(), (serde_json::json!({}), false));
        assert!(!path.exists());

        // One window turns auto-commit on and another one off, a hand edit between them.
        assert!(save(serde_json::json!({"instantCommit": "always"})).unwrap().1);
        fs::write(&path, br#"{ "instantCommit": "always", "maxFileSize": 0, "note": "mine", "theme": "nord" }"#).unwrap();
        let (merged, changed) = save(serde_json::json!({"instantCommit": null})).unwrap();
        assert!(changed);
        assert_eq!(merged, serde_json::json!({"maxFileSize": 0, "note": "mine", "theme": "nord"}));
        assert_eq!(held(), merged);
        // The menu goes by what the file holds, also when the save was about something else.
        let (merged, _) = save(serde_json::json!({"sidebarWidth": 330})).unwrap();
        assert_eq!(theme_id_of(&merged), "nord");

        // The same again is no change: nothing is written and no window told.
        let before = fs::metadata(&path).unwrap().modified().unwrap();
        assert!(!save(serde_json::json!({"sidebarWidth": 330})).unwrap().1);
        assert_eq!(fs::metadata(&path).unwrap().modified().unwrap(), before);

        // A key the page does not have refuses the whole save.
        let refused = save(serde_json::json!({"theme": "dark", "note": "theirs"})).unwrap_err();
        assert!(refused.contains("\"note\" is not a setting"), "{refused}");
        assert_eq!(theme_id_of(&held()), "nord");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1, "nothing beside the file");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// A settings file that does not parse is kept under another name when the first
    /// change replaces it.
    #[test]
    fn a_settings_file_that_does_not_parse_is_kept_beside_the_new_one() {
        let dir = scratch_dir("settings-aside");
        let path = dir.join("settings.json");
        let theme = |id: &str| serde_json::json!({ "theme": id }).as_object().unwrap().clone();
        for (n, slip) in [&br#"{"theme": "dark", "maxFileSize": 0,}"#[..], b"[1]"].into_iter().enumerate() {
            fs::write(&path, slip).unwrap();
            // Nothing to put into it: it stays where it is.
            assert!(!merge_settings(&path, serde_json::json!({"theme": null}).as_object().unwrap().clone()).unwrap().1);
            assert_eq!(fs::read(&path).unwrap(), slip);
            assert!(merge_settings(&path, theme("nord")).unwrap().1);
            assert_eq!(parse_settings(&fs::read(&path).unwrap()), serde_json::json!({"theme": "nord"}));
            let aside = dir.join(format!("settings-unreadable-{}.json", n + 1));
            assert_eq!(fs::read(&aside).unwrap(), slip, "each one is kept");
        }
        // What cannot be read at all is not replaced.
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        let refused = merge_settings(&path, theme("dark")).unwrap_err();
        assert!(refused.starts_with("Could not read "), "{refused}");
        assert!(path.is_dir());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 3);

        // A link goes aside itself; the file it names stays as it is.
        #[cfg(unix)]
        {
            fs::remove_dir(&path).unwrap();
            let linked = dir.join("linked.json");
            fs::write(&linked, b"{slip").unwrap();
            std::os::unix::fs::symlink(&linked, &path).unwrap();
            assert!(merge_settings(&path, theme("light")).unwrap().1);
            assert_eq!(fs::read(&linked).unwrap(), b"{slip");
            assert_eq!(fs::read_link(dir.join("settings-unreadable-3.json")).unwrap(), linked);
            assert!(!fs::symlink_metadata(&path).unwrap().file_type().is_symlink());
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    /// `SETTINGS_KEYS` against the page's own list, in the source it is built from: a
    /// setting missing here could not be saved.
    #[test]
    fn the_shell_takes_the_settings_the_page_has() {
        let host = fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../viewer/core/ui/modules/desktop-host.js")).unwrap();
        let defaults = host.split("const DEFAULT_SETTINGS = Object.freeze({").nth(1).expect("the page's defaults");
        let defaults = &defaults[..defaults.find("\n});").expect("their end")];
        let keys: Vec<&str> = defaults
            .lines()
            .filter_map(|line| line.strip_prefix("    ")?.split_once(':'))
            .map(|(key, _)| key)
            .filter(|key| key.chars().all(|c| c.is_ascii_alphabetic()))
            .collect();
        assert_eq!(keys, SETTINGS_KEYS);
    }

    #[test]
    fn theme_read_tolerates_garbage() {
        assert_eq!(theme_id_of(&serde_json::json!({"theme": "nord"})), "nord");
        assert_eq!(theme_id_of(&serde_json::json!({"theme": 7})), "system");
        assert_eq!(theme_id_of(&serde_json::json!({})), "system");
        // The id is used as a menu-item lookup key, so anything off the known list
        // has to collapse to the default rather than travel any further.
        assert_eq!(
            theme_id_of(&serde_json::json!({"theme": "../evil"})),
            "system"
        );
        assert_eq!(theme_id_of(&serde_json::json!({"theme": ""})), "system");
        assert_eq!(theme_id_of(&serde_json::json!({"theme": null})), "system");
        // Every advertised theme id round-trips.
        for (id, _) in THEME_MENU {
            assert_eq!(theme_id_of(&serde_json::json!({ "theme": id })), id);
        }
    }

    /// The menu-click path validates the raw id suffix through the same gate, so an
    /// unknown `theme:<junk>` id lands on "system" instead of matching no map key and
    /// clearing every checkmark.
    #[test]
    fn unknown_theme_suffix_falls_back_to_system() {
        assert_eq!(known_theme_id("nord"), "nord");
        assert_eq!(known_theme_id("Nord"), "system");
        assert_eq!(known_theme_id(""), "system");
        assert_eq!(known_theme_id("nonesuch"), "system");
        for (id, _) in THEME_MENU {
            assert_eq!(known_theme_id(id), id);
        }
    }

    #[test]
    fn recents_mru_dedupe_cap_clear() {
        let dir = scratch_dir("recents");
        let path = dir.join("recents.json");
        let mut r = load_recents_from(&path);
        for i in 0..12 {
            recents_add(&mut r, PathBuf::from(format!("/tmp/db{i}")));
        }
        assert_eq!(r.len(), 10);
        assert_eq!(r[0], PathBuf::from("/tmp/db11")); // MRU first
        recents_add(&mut r, PathBuf::from("/tmp/db5")); // bump, not duplicate
        assert_eq!(r[0], PathBuf::from("/tmp/db5"));
        assert_eq!(r.len(), 10);
        // The brief's own comment on the line above says "not duplicate" — assert it:
        // len()==10 alone would also hold if the bump had left a second /tmp/db5 in the
        // list and truncated the tail instead of deduping.
        assert_eq!(
            r.iter()
                .filter(|p| p.as_path() == Path::new("/tmp/db5"))
                .count(),
            1
        );
        write_atomically(&path, &recents_content(&r).unwrap()).unwrap();
        assert_eq!(load_recents_from(&path), r);
        assert_eq!(load_recents_from(&dir.join("nope.json")).len(), 0);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// Whatever thread changes the list, the last content written is the list the app
    /// holds: a change queued late cannot bring back an older list. Written to memory, so
    /// that enough rounds fit for two changes to cross.
    #[test]
    fn the_last_list_written_is_the_one_the_app_holds() {
        let written = Arc::new(Mutex::new(Vec::new()));
        let record = Arc::clone(&written);
        let writer = StateWriter::with(move |_, content| {
            *record.lock().unwrap() = content.to_vec();
            Ok(())
        });
        let store = RecentsStore::default();
        for round in 0..2000 {
            let together = std::sync::Barrier::new(4);
            std::thread::scope(|scope| {
                for opener in 0..4 {
                    let (store, writer, together) = (&store, &writer, &together);
                    scope.spawn(move || {
                        let opened = PathBuf::from(format!("/db/{round}-{opener}.db"));
                        together.wait();
                        change_recents_in(store, writer, Ok("recents.json".into()), |r| recents_add(r, opened))
                    });
                }
            });
            writer.wait_until_written();
            assert_eq!(*written.lock().unwrap(), recents_content(&store.0.lock().unwrap()).unwrap(), "round {round}");
        }
    }

    /// Clear Menu right after an open, whose own write may still be under way: the file
    /// ends empty.
    #[test]
    fn a_cleared_recents_list_stays_cleared() {
        let dir = scratch_dir("recents-cleared");
        let path = dir.join("recents.json");
        let (store, writer) = (RecentsStore::default(), StateWriter::default());
        for _ in 0..5 {
            assert!(change_recents_in(&store, &writer, Ok(path.clone()), |r| recents_add(r, PathBuf::from("/db/a.db"))));
            assert!(change_recents_in(&store, &writer, Ok(path.clone()), Vec::clear));
            writer.wait_until_written();
            assert!(path.is_file());
            assert!(load_recents_from(&path).is_empty());
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    /// Opening the newest database again changes nothing, so the menu is not rebuilt; its
    /// list is still saved when the save before it failed.
    #[test]
    fn opening_the_newest_database_again_changes_no_list_but_makes_up_a_failed_save() {
        let dir = scratch_dir("recents-unchanged");
        let path = dir.join("recents.json");
        let (store, writer) = (RecentsStore::default(), StateWriter::default());
        let open = |file: &str| {
            let changed = change_recents_in(&store, &writer, Ok(path.clone()), |r| recents_add(r, PathBuf::from(file)));
            writer.wait_until_written();
            changed
        };
        assert!(open("/db/a.db"));
        assert!(!open("/db/a.db"), "already the newest");
        assert!(open("/db/b.db"));
        assert!(open("/db/a.db"), "an older one comes to the top");
        assert_eq!(load_recents_from(&path), [PathBuf::from("/db/a.db"), PathBuf::from("/db/b.db")]);

        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        assert!(open("/db/c.db"), "the menu shows a list that could not be saved");
        assert!(path.is_dir());
        fs::remove_dir(&path).unwrap();
        assert!(!open("/db/c.db"));
        assert_eq!(load_recents_from(&path)[0], PathBuf::from("/db/c.db"), "saved after all");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// A held zoom key: every step is applied, none waits for the disk, and the file ends
    /// with the last. A new window waits for that save before it reads its zoom.
    #[test]
    fn a_zoom_step_is_queued_and_a_new_window_reads_the_last() {
        let dir = scratch_dir("zoom-steps");
        let path = dir.join("window-state.json");
        let writer = StateWriter::default();
        let mut zoom = ZOOM_DEFAULT;
        for _ in 0..30 {
            zoom = next_zoom(zoom, 1);
            writer.queue("zoom", path.clone(), window_state_content(zoom).unwrap());
        }
        writer.wait_until_written();
        assert_eq!(load_window_state_from(&path), ZOOM_MAX);
        fs::remove_dir_all(&dir).unwrap();

        let source = include_str!("lib.rs");
        let body = |start: &str| {
            let rest = source.split(start).nth(1).unwrap_or_else(|| panic!("{start}"));
            rest[..rest.find("\n}\n").expect("its end")].to_string()
        };
        let step = body("fn change_zoom(app: &AppHandle");
        assert!(step.contains(".queue(\"zoom\", window_state_path(app)?"));
        assert!(!step.contains("write_atomically"), "a step does not wait for the disk");
        let window = body("fn open_new_window(app: &AppHandle) -> Option<String> {");
        let saved = window.find("finish_state_writes(app);").expect("waits for the save");
        assert!(saved < window.find("load_window_state_from(").expect("reads the zoom"));
    }

    /// The list has one way to its file, and the process does not end before what is
    /// queued is written: not at the app's exit, and not where the Windows updater ends
    /// it. Read from the code, since no unit test has an app to exit.
    #[test]
    fn every_change_of_the_recents_is_queued_and_written_before_the_process_ends() {
        let source = include_str!("lib.rs");
        let live = &source[..source.find("#[cfg(test)]\nmod tests").expect("tests module")];
        assert_eq!(live.matches("writer.queue(\"recents\"").count(), 1);
        // The store is changed there, filled at the start, and else only read.
        assert_eq!(live.matches("RecentsStore>().0.lock().unwrap() = recents;").count(), 1);
        assert_eq!(live.matches("RecentsStore>().0.lock().unwrap().clone()").count(), 1);
        assert_eq!(live.matches("RecentsStore>()").count(), 3);
        let exit = live.split("fn finish_app_exit(app: &AppHandle) {").nth(1).expect("finish_app_exit");
        let exit = &exit[..exit.find("\n}\n").expect("its end")];
        let at = |step: &str| exit.find(step).unwrap_or_else(|| panic!("{step}"));
        assert!(at("close_all_sidecars(app);") < at("finish_state_writes(app);"));
        assert!(at("finish_state_writes(app);") < at("tauri::process::restart("));
        assert!(at("finish_state_writes(app);") < at("std::process::exit(0)"));
        let hook = include_str!("updater.rs").split("builder.on_before_exit(move || {").nth(1).expect("the updater's hook");
        let hook = &hook[..hook.find("})").expect("its end")];
        assert!(hook.contains("crate::finish_state_writes(&app);"));
    }

    /// What a later start hands over: files as paths that hold in any folder, a link as it is, and no switch.
    #[cfg(unix)]
    #[test]
    fn a_later_start_hands_its_files_over_as_absolute_paths() {
        let here = std::env::current_dir().unwrap();
        let handed = |argument: &str| arguments_to_hand_over([std::ffi::OsString::from(argument)]);
        assert_eq!(handed("data/a.db"), [here.join("data/a.db")]);
        assert_eq!(handed("/data/../a.db"), ["/data/../a.db"], "a folder on the way can be a link: not resolved in text");
        assert_eq!(handed("file:///data/a%20b.db"), ["file:///data/a%20b.db"]);
        assert!(handed("--remote-debugging-port=9333").is_empty());
        assert_eq!(arguments_to_hand_over([]), Vec::<std::ffi::OsString>::new());
    }

    /// A file one of the windows has open is shown there; the others go to the window used last, in
    /// order, and a window that cannot take all of them takes none.
    #[test]
    fn a_later_starts_files_go_to_the_window_that_has_them() {
        let paths = |names: &[&str]| names.iter().map(PathBuf::from).collect::<Vec<_>>();
        let open = |file: &Path| (file == Path::new("/open.db")).then(|| "db-1".to_string());
        assert_eq!(
            windows_to_open_in(paths(&["/a.db", "/open.db", "/b.db"]), "main", open),
            [("main".to_string(), paths(&["/a.db", "/b.db"])), ("db-1".to_string(), paths(&["/open.db"]))]
        );
        assert!(windows_to_open_in(Vec::new(), "main", open).is_empty());

        // Until its page is ready a window holds so many; one it holds is taken again, and opened last.
        let all: Vec<PathBuf> = (0..=MAX_PARKED_OPENS).map(|at| PathBuf::from(format!("/{at}.db"))).collect();
        let (held, more) = all.split_at(MAX_PARKED_OPENS);
        let mut state = PendingOpenState::default();
        assert!(has_room_for(&state, held) && !has_room_for(&state, &all));
        for path in held {
            assert_eq!(admit_open(&mut state, path.clone()), OpenAdmission::Parked);
        }
        assert!(has_room_for(&state, &held[..2]) && !has_room_for(&state, more));
        assert_eq!(admit_open(&mut state, held[0].clone()), OpenAdmission::Parked);
        assert_eq!(admit_open(&mut state, more[0].clone()), OpenAdmission::Refused(more[0].clone()));
        assert_eq!(mark_ready(&mut state).open, [&held[1..], &held[..1]].concat());
        assert!(has_room_for(&state, &all));
    }

    /// A full window is sent no more files: the next go together to a window with room, or to a new one.
    /// What a window has just been sent counts, and it gets the same file again.
    #[test]
    fn a_later_starts_files_go_to_a_window_with_room() {
        let (windows, files) = (Windows::default(), native::OpenFiles::default());
        let live = ["db-1".to_string(), "main".to_string()];
        let dir = fs::canonicalize(scratch_dir("window-with-room")).unwrap();
        let paths: Vec<PathBuf> = (0..native::MAX_NATIVE_SIDECARS).map(|at| dir.join(format!("{at}.db"))).collect();
        paths.iter().for_each(|path| fs::write(path, b"").unwrap());
        let room = |more| window_with_room(&windows, &files, &live, "main", more);
        let now = std::time::Instant::now();

        native::sync_reported(&files, "main", &paths[..10]).unwrap();
        assert_eq!(room(6).as_deref(), Some("main"));
        assert_eq!(room(7).as_deref(), Some("db-1"), "all of them together");
        let main = window_state(&windows, "main");
        main.opening.lock().unwrap().extend(paths[8..].iter().map(|path| (path.clone(), now)));
        assert_eq!(databases_in(&windows, &files, "main", now), 16, "8 and 9 are open by now and count once");
        assert_eq!(room(1).as_deref(), Some("db-1"));
        assert_eq!(room(0).as_deref(), Some("main"), "a file it has already");
        assert_eq!(window_with(&windows, &files, &live, &paths[15]).as_deref(), Some("main"), "on its way there");
        assert_eq!(window_with(&windows, &files, &live, &dir.join("other.db")), None);
        window_state(&windows, "db-1").opening.lock().unwrap().extend((0..16).map(|at| (dir.join(format!("other-{at}")), now)));
        assert_eq!(room(1), None, "a new window");

        // Ten open, and six it could not open.
        assert_eq!(databases_in(&windows, &files, "main", now + OPENING), 10);

        // Two that are looked into count, and what waits for them, which is on its way there.
        main.opening.lock().unwrap().clear();
        let handed = HandedOver { files: paths[8..13].to_vec(), ..HandedOver::default() };
        let look = main.handed_over.lock().unwrap().ask(16, 2).unwrap();
        assert_eq!(main.handed_over.lock().unwrap().known(handed), []);
        assert_eq!(databases_in(&windows, &files, "main", now), 15, "ten open, three that wait and two looked into");
        assert_eq!(room(1).as_deref(), Some("main"));
        assert_eq!(room(2), None);
        assert_eq!(window_with(&windows, &files, &live, &paths[12]).as_deref(), Some("main"));
        assert_eq!(main.handed_over.lock().unwrap().looked(look, handed_over::Look::Failed).len(), 1);
        assert_eq!(databases_in(&windows, &files, "main", now), 10);

        // What waits for its page to load counts, a drop too, until the page has it.
        admit_open(&mut main.pending_open.lock().unwrap(), paths[10].clone());
        admit_drop(&mut main.pending_open.lock().unwrap(), paths[9..13].to_vec());
        assert_eq!(databases_in(&windows, &files, "main", now), 13, "9 is open, and 10 waits twice");
        assert_eq!(room(4), None);
        assert_eq!(window_with(&windows, &files, &live, &paths[12]).as_deref(), Some("main"));
        mark_ready(&mut main.pending_open.lock().unwrap());
        assert_eq!(databases_in(&windows, &files, "main", now), 10);
        for sent in ["fn deliver_opens(", "fn deliver_drop("] {
            let sends = include_str!("lib.rs").split(sent).nth(1).expect(sent);
            assert!(sends[..sends.find("\n}\n").expect("its end")].contains("count_as_opening(app, target, "), "{sent}");
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    /// A later start is asked for before anything of this one is built, taken only once this one's own
    /// files are on their way, and no more from the moment the app ends or hides for an update. Read
    /// from the code: it takes two processes to see.
    #[test]
    fn later_starts_are_taken_from_the_start_to_the_exit() {
        let source = include_str!("lib.rs");
        let live = &source[..source.find("#[cfg(test)]\nmod tests").expect("tests module")];
        let run = &live[live.find("pub fn run() {").expect("run")..];
        let at = |step: &str| run.find(step).unwrap_or_else(|| panic!("{step}"));
        assert!(at("share_memory_with_web_workers();") < at("running_app::start(") && at("running_app::start(") < at("tauri::Builder::default()"));
        assert!(at("startup_database_paths(arguments));") < at("running.opens("));
        let opens = live.split("fn opens_for_later_starts(").nth(1).expect("opens_for_later_starts");
        let opens = &opens[..opens.find("\n}\n").expect("its end")];
        assert!(opens.contains("running.takes());") && opens.contains("running_app::take(line, running, || open_for_a_later_start("), "not once it has stopped");
        assert!(opens.contains("#[cfg(target_os = \"linux\")]\n        gtk::glib::timeout_add_once(std::time::Duration::ZERO, open);"), "GTK's loop");
        assert!(opens.contains("#[cfg(windows)]\n        if let Err(e) = app.run_on_main_thread(open)"));
        let exit = live.split("fn finish_app_exit(app: &AppHandle) {").nth(1).expect("finish_app_exit");
        assert!(exit.find("take_later_starts(app, false);").expect("the end") < exit.find("close_all_sidecars(app);").expect("the engines"));
        let updater = include_str!("updater.rs");
        let hide = updater.split("fn hide(app: &AppHandle) -> Result<Self, String> {").nth(1).expect("hide");
        assert!(hide.find("take_later_starts(app, false);").expect("the hiding") < hide.find("window.hide()").expect("hide()"));
    }

    /// The Open Recent ids used to be INDICES into `RecentsStore`, and
    /// the click handler indexed the live store. Every mutation site rebuilds
    /// the menu synchronously on the main thread — except `pick_database`,
    /// which runs on the blocking pool: it bumps the MRU there and only then
    /// SCHEDULES the rebuild. In that gap the visible menu's indices were
    /// stale, so a click opened a different database than the label named.
    #[test]
    fn a_recent_click_resolves_to_the_entry_the_user_saw() {
        let shown = vec![
            PathBuf::from("/db/alpha.db"),
            PathBuf::from("/db/beta.db"),
            PathBuf::from("/db/gamma.db"),
        ];
        let generation: RecentItems = recent_menu_entries(&shown)
            .into_iter()
            .map(|(id, _label, path)| (id, path))
            .collect();

        // The user is looking at this menu when `pick_database` bumps a new
        // file to the front off-thread. Under the old scheme every index now
        // names a different file — position 0 was alpha and is now delta.
        let mut store = shown.clone();
        recents_add(&mut store, PathBuf::from("/db/delta.db"));
        assert_eq!(store[0], PathBuf::from("/db/delta.db"), "the MRU shifted");
        assert_ne!(store[0], shown[0]);

        // The click still resolves to what the label promised, because the id
        // carries the entry rather than a position in a list that moved.
        assert_eq!(generation.len(), shown.len());
        let mut resolved: Vec<PathBuf> = generation.values().cloned().collect();
        resolved.sort();
        let mut expected = shown.clone();
        expected.sort();
        assert_eq!(resolved, expected, "every visible item still names its own file");

        // A rebuild mints a WHOLLY new generation: no id is reused, so an id
        // from a menu that is no longer on screen resolves to nothing at all
        // rather than to whatever now sits at that position.
        let rebuilt: RecentItems = recent_menu_entries(&store)
            .into_iter()
            .map(|(id, _label, path)| (id, path))
            .collect();
        for stale in generation.keys() {
            assert!(
                !rebuilt.contains_key(stale),
                "{stale} survived a rebuild; ids must never be reused"
            );
        }
        // …and every id is still in the shell's own namespace, so the
        // handler's prefix match still routes them.
        assert!(rebuilt.keys().all(|id| id.starts_with(RECENT_MENU_PREFIX)));

        // The wiring, on the source: no unit test can dispatch a menu event,
        // and the whole fix is which map the handler reads.
        let source = include_str!("lib.rs");
        let arm = source
            .split("id if id.starts_with(RECENT_MENU_PREFIX) => {")
            .nth(1)
            .expect("the Open Recent arm");
        let arm = &arm[..arm.find("\"clear-recents\"").unwrap_or(arm.len())];
        assert!(
            arm.contains("RecentMenu"),
            "the click must resolve against the menu snapshot"
        );
        assert!(
            !arm.contains("RecentsStore>().0.lock().unwrap().get("),
            "the click must not index the live store"
        );
        assert!(
            !arm.contains("parse()"),
            "no index parsing may remain in the Open Recent arm"
        );
    }

    #[test]
    fn recent_labels_disambiguate_shared_basenames() {
        let items = vec![
            PathBuf::from("/a/data.db"),
            PathBuf::from("/b/data.db"),
            PathBuf::from("/c/other.db"),
        ];
        let labels = recent_labels(&items);
        assert_eq!(labels[0], "/a/data.db");
        assert_eq!(labels[1], "/b/data.db");
        assert_eq!(labels[2], "other.db");
    }

    /// Same rationale as `settings_parsing_falls_back_to_defaults` /
    /// `window_state_read_tolerates_garbage`: `recents.json` is exactly as writable by a
    /// local attacker as those two files, so every unusable shape has to degrade to a
    /// safe list rather than block boot or panic building the menu.
    #[test]
    fn recents_read_tolerates_garbage() {
        let dir = scratch_dir("recents-garbage");
        let path = dir.join("recents.json");

        for content in [
            &b"{not json"[..],
            b"[]",
            b"null",
            b"{}",
            br#"{"files":"not-an-array"}"#,
            br#"{"files":[1,2,3]}"#,
            &[0xff, 0xfe, 0x00, 0x80],
        ] {
            fs::write(&path, content).unwrap();
            assert_eq!(
                load_recents_from(&path),
                Vec::<PathBuf>::new(),
                "expected an empty list for {:?}",
                String::from_utf8_lossy(content)
            );
        }

        // A mix of valid and invalid entries keeps only the valid ones.
        fs::write(&path, br#"{"files":["/a/db","/b/db",7,null]}"#).unwrap();
        assert_eq!(
            load_recents_from(&path),
            vec![PathBuf::from("/a/db"), PathBuf::from("/b/db")]
        );

        // Oversized (hand-edited or future-format) lists are truncated, not trusted whole.
        let oversized = serde_json::json!({
            "files": (0..15).map(|i| format!("/tmp/db{i}")).collect::<Vec<_>>()
        });
        fs::write(&path, serde_json::to_vec(&oversized).unwrap()).unwrap();
        assert_eq!(load_recents_from(&path).len(), RECENTS_CAP);

        fs::remove_dir_all(&dir).unwrap();
    }

    /// The race the parked-open queue closes: `RunEvent::Opened` can arrive before the webview's
    /// `onOpenFile` listener is wired up, and losing that open silently would be worse than
    /// any queueing complexity. Parks until `mark_ready` flushes it; `mark_ready` is
    /// idempotent so a duplicate readiness signal cannot re-flush a path that already went
    /// out; once ready, admission is immediate ("live") rather than parked.
    #[test]
    fn open_parks_until_ready_then_flows() {
        let mut s = PendingOpenState::default();
        assert_eq!(admit_open(&mut s, PathBuf::from("/a")), OpenAdmission::Parked);
        assert_eq!(
            mark_ready(&mut s),
            Flushed { open: vec![PathBuf::from("/a")], dropped: None }
        ); // flush on ready
        assert_eq!(mark_ready(&mut s), Flushed::default()); // idempotent
        assert_eq!(
            admit_open(&mut s, PathBuf::from("/c")),
            OpenAdmission::Deliver(PathBuf::from("/c"))
        ); // live
    }

    /// The page's question as it starts (`opens_waiting`). A yes makes it wait for the
    /// file's open instead of starting an empty database, so it has to hold until the
    /// `viewer_ready` that releases the file, and be no once nothing is left to come.
    #[test]
    fn a_waiting_open_is_told_until_it_is_released() {
        let mut s = PendingOpenState::default();
        assert!(!has_waiting_open(&s), "nothing asked for");
        admit_drop(&mut s, vec![PathBuf::from("/dropped")]);
        assert!(!has_waiting_open(&s), "a drop is not a launch's file");
        admit_open(&mut s, PathBuf::from("/a"));
        assert!(has_waiting_open(&s));
        assert!(has_waiting_open(&s), "asking releases nothing");
        assert_eq!(mark_ready(&mut s).open, vec![PathBuf::from("/a")]);
        assert!(!has_waiting_open(&s), "released");
        admit_open(&mut s, PathBuf::from("/b"));
        assert!(!has_waiting_open(&s), "delivered live, never parked");
        // A reload: the next page asks for itself.
        mark_not_ready(&mut s);
        assert!(!has_waiting_open(&s));
        admit_open(&mut s, PathBuf::from("/c"));
        assert!(has_waiting_open(&s));
    }

    /// The cold-start multi-selection bug: Finder hands over N files, every one of them
    /// lands before the page is ready, and the park used to keep only the LAST — the
    /// user asked for three databases, got one, and was told nothing. All three park,
    /// and they flush in the order they were asked for so the page opens them in that
    /// order and leaves the last one active.
    #[test]
    fn a_cold_start_multi_selection_parks_every_path_in_order() {
        let mut s = PendingOpenState::default();
        for path in ["/m1", "/m2", "/m3"] {
            assert_eq!(
                admit_open(&mut s, PathBuf::from(path)),
                OpenAdmission::Parked,
                "{path} arrived before the page was ready"
            );
        }

        assert_eq!(
            mark_ready(&mut s),
            Flushed {
                open: vec![PathBuf::from("/m1"), PathBuf::from("/m2"), PathBuf::from("/m3")],
                dropped: None,
            },
            "every path survives, oldest first"
        );
        assert_eq!(
            mark_ready(&mut s),
            Flushed::default(),
            "idempotent: a second ready cannot re-flush the batch"
        );

        // A reload re-arms the latch, and the queue starts empty again — nothing from
        // the flushed batch can come back a second time.
        mark_not_ready(&mut s);
        assert_eq!(admit_open(&mut s, PathBuf::from("/m4")), OpenAdmission::Parked);
        assert_eq!(mark_ready(&mut s).open, vec![PathBuf::from("/m4")]);
    }

    /// The park is bounded, and what it will not take it REFUSES rather than dropping, which
    /// `open_into_window` names on stderr. It takes more than a window opens: the page refuses
    /// those, and tells the user which they were.
    #[test]
    fn the_open_park_is_bounded_and_hands_back_what_it_refuses() {
        let mut s = PendingOpenState::default();
        for i in 0..MAX_PARKED_OPENS {
            assert_eq!(
                admit_open(&mut s, PathBuf::from(format!("/db{i}"))),
                OpenAdmission::Parked
            );
        }

        const { assert!(MAX_PARKED_OPENS > 2 * native::MAX_NATIVE_SIDECARS) };

        let overflow = PathBuf::from("/one-too-many");
        assert_eq!(
            admit_open(&mut s, overflow.clone()),
            OpenAdmission::Refused(overflow),
            "the path comes back so the refusal can name the file"
        );

        let flushed = mark_ready(&mut s);
        assert_eq!(flushed.open.len(), MAX_PARKED_OPENS, "the park stays bounded");
        assert_eq!(
            flushed.open.first(),
            Some(&PathBuf::from("/db0")),
            "the ones that fit are the ones asked for first, in order"
        );
    }

    // -- Separate windows: one database registry each -----------------------

    const BOUND_A: &str = "/Users/u/db/alpha.sqlite";
    const BOUND_B: &str = "/Users/u/db/beta.sqlite";

    /// A path-less envelope — the dangerous class: it names no database, so
    /// routing can only come from the DbId, which is what has to stay
    /// window-scoped.
    fn query_envelope() -> String {
        serde_json::json!({
            "channel": "rpc",
            "content": {
                "kind": "invoke",
                "messageId": "m-1",
                "targetMethod": "runQuery",
                "payload": ["SELECT 1"]
            }
        })
        .to_string()
    }

    /// THE PRECONDITION of this whole task. The page-load reaper closes every
    /// sidecar whose DbId died with the old page — correct within one window,
    /// catastrophic across windows: reaching an app-global registry, window 2's
    /// FIRST page load (i.e. simply opening it) would close every database
    /// window 1 has open, underneath the user, with no page able to notice.
    /// The registry the reaper drains must be the reloading window's own.
    #[test]
    fn a_second_windows_page_load_does_not_reap_the_first_windows_sidecars() {
        let windows = Windows::default();
        let first = window_state(&windows, MAIN_WINDOW_LABEL);
        let second = window_state(&windows, "db-0");
        let (id_1, core_1, rx_1) = native::fake_entry(&first.sidecars, BOUND_A);
        let (_id_2, core_2, _rx_2) = native::fake_entry(&second.sidecars, BOUND_B);

        // Window 2 loads its page (a fresh window, a reload — same event).
        let reaper = native::reap_orphaned_sidecars(&second.sidecars, "window 2 loaded")
            .expect("window 2 had a sidecar of its own to reap");
        reaper.join().expect("reaper thread");

        // Window 1 is untouched: its sidecar is alive, still in its registry,
        // and still answers its own id.
        assert!(!core_1.is_dead(), "window 1's sidecar was reaped by window 2");
        assert_eq!(native::open_ids(&first.sidecars).len(), 1);
        assert!(native::open_ids(&first.sidecars).contains(&id_1));
        let answered = std::thread::spawn({
            let core = Arc::clone(&core_1);
            move || {
                let raw = rx_1.recv().expect("a frame must reach window 1's sidecar");
                let env: serde_json::Value = serde_json::from_slice(&raw).unwrap();
                let reply = serde_json::json!({
                    "channel": "rpc",
                    "content": {
                        "kind": "response",
                        "messageId": env.pointer("/content/messageId").unwrap().clone(),
                        "success": true,
                        "data": { "answeredBy": core.bound_path }
                    }
                })
                .to_string();
                native::route_payload(&core, reply.into_bytes());
            }
        });
        let out = native::rpc_inner(&first.sidecars, &id_1, &query_envelope())
            .expect("window 1 still serves its own database");
        answered.join().expect("responder thread");
        assert!(out.contains(BOUND_A), "{out}");

        // …and window 2's own reap did happen, so this is not a no-op passing
        // by accident.
        assert!(core_2.is_dead(), "window 2's own sidecar was not reaped");
        assert!(native::open_ids(&second.sidecars).is_empty());

        native::close_all_inner(&first.sidecars, "test over");
    }

    /// Two windows, two registries: the same label always resolves to the same
    /// state, and a database opened in one is invisible in the other.
    #[test]
    fn each_window_gets_its_own_database_registry() {
        let windows = Windows::default();
        let first = window_state(&windows, MAIN_WINDOW_LABEL);
        let second = window_state(&windows, "db-0");
        assert!(
            !Arc::ptr_eq(&first, &second),
            "two windows must not share one state"
        );
        assert!(
            Arc::ptr_eq(&first, &window_state(&windows, MAIN_WINDOW_LABEL)),
            "the same window must resolve to the same state every time"
        );

        let (id_1, _core_1, _rx_1) = native::fake_entry(&first.sidecars, BOUND_A);
        assert_eq!(native::open_ids(&first.sidecars).len(), 1);
        assert!(
            native::open_ids(&second.sidecars).is_empty(),
            "window 2's registry must not see window 1's database"
        );
        let (id_2, _core_2, _rx_2) = native::fake_entry(&second.sidecars, BOUND_B);
        assert_eq!(native::open_ids(&second.sidecars).len(), 1);
        assert_eq!(native::open_ids(&first.sidecars).len(), 1);
        assert_ne!(id_1, id_2, "ids are process-monotonic, never per-registry");

        native::close_all_inner(&first.sidecars, "test over");
        native::close_all_inner(&second.sidecars, "test over");
    }

    /// The DbId authority has to hold ACROSS windows, not just within one: a
    /// cross-window retarget is the same class as the cross-database one — a
    /// statement executing against a connection its caller never opened. An id
    /// leaked (or guessed) from another window is simply not in this window's
    /// map, so it collapses to the same refusal as any unknown id and reaches
    /// nothing.
    #[test]
    fn a_db_id_from_one_window_never_resolves_in_another() {
        let windows = Windows::default();
        let first = window_state(&windows, MAIN_WINDOW_LABEL);
        let second = window_state(&windows, "db-0");
        let (id_1, core_1, rx_1) = native::fake_entry(&first.sidecars, BOUND_A);
        let (id_2, core_2, rx_2) = native::fake_entry(&second.sidecars, BOUND_B);

        // Window 2 presenting window 1's id: refused, and window 1's sidecar
        // never sees a byte of it. Resolution is asserted FIRST and fails fast —
        // a resolver that retargeted would leave the rpc below blocked on a
        // response nobody is going to send, wedging the suite instead of
        // failing it.
        assert!(!native::resolves(&second.sidecars, &id_1), "cross-window retarget");
        assert!(!native::resolves(&first.sidecars, &id_2), "cross-window retarget");
        let err = native::rpc_inner(&second.sidecars, &id_1, &query_envelope()).unwrap_err();
        assert!(err.contains("ERR_NATIVE_UNKNOWN_DB"), "{err}");
        assert!(
            rx_1.try_recv().is_err(),
            "window 1's sidecar was framed a request from window 2"
        );
        assert!(core_1.has_no_pending());
        assert!(!core_1.is_dead(), "a refusal must not disturb the target");

        // And the mirror image, so neither direction is an ordering accident.
        let err = native::rpc_inner(&first.sidecars, &id_2, &query_envelope()).unwrap_err();
        assert!(err.contains("ERR_NATIVE_UNKNOWN_DB"), "{err}");
        assert!(rx_2.try_recv().is_err());
        assert!(core_2.has_no_pending());

        // A close is a retarget too, and it is refused the same way: window 2
        // cannot shut down window 1's database.
        let err = native::close_inner(&second.sidecars, &id_1, "cross-window close").unwrap_err();
        assert!(err.contains("ERR_NATIVE_UNKNOWN_DB"), "{err}");
        assert!(!core_1.is_dead(), "window 1's database was closed from window 2");
        assert!(native::open_ids(&first.sidecars).contains(&id_1));

        native::close_all_inner(&first.sidecars, "test over");
        native::close_all_inner(&second.sidecars, "test over");
    }

    /// Closing a window closes ITS databases and only its: the same bounded
    /// grace + force-kill per sidecar as before, applied to one registry. The
    /// closed window's registry latches shut, so an open still inside its
    /// handshake cannot land in a window that no longer exists.
    #[test]
    fn closing_one_window_closes_only_its_own_databases() {
        let windows = Windows::default();
        let first = window_state(&windows, MAIN_WINDOW_LABEL);
        let second = window_state(&windows, "db-0");
        let (_id_1, core_1, _rx_1) = native::fake_entry(&first.sidecars, BOUND_A);
        let (id_2, core_2, rx_2) = native::fake_entry(&second.sidecars, BOUND_B);

        let closed = forget_window(&windows, MAIN_WINDOW_LABEL).expect("window 1 was tracked");
        native::close_window_registry(&closed.sidecars, "window closed")
            .expect("window 1 had a database open")
            .join()
            .expect("reaper thread");

        assert!(core_1.is_dead(), "the closed window's database stayed open");
        assert!(native::open_ids(&first.sidecars).is_empty());
        assert!(
            native::try_fake_entry(&first.sidecars, BOUND_A).is_err(),
            "a closed window's registry must be latched shut"
        );

        // Window 2 is untouched and still serving.
        assert!(!core_2.is_dead());
        assert!(native::open_ids(&second.sidecars).contains(&id_2));
        let answered = std::thread::spawn({
            let core = Arc::clone(&core_2);
            move || {
                let raw = rx_2.recv().expect("a frame must reach window 2's sidecar");
                let env: serde_json::Value = serde_json::from_slice(&raw).unwrap();
                let reply = serde_json::json!({
                    "channel": "rpc",
                    "content": {
                        "kind": "response",
                        "messageId": env.pointer("/content/messageId").unwrap().clone(),
                        "success": true,
                        "data": { "answeredBy": core.bound_path }
                    }
                })
                .to_string();
                native::route_payload(&core, reply.into_bytes());
            }
        });
        let out = native::rpc_inner(&second.sidecars, &id_2, &query_envelope())
            .expect("window 2 still serves");
        answered.join().expect("responder thread");
        assert!(out.contains(BOUND_B), "{out}");

        // The state itself is gone from the map, so nothing keeps a closed
        // window's registry alive.
        assert!(forget_window(&windows, MAIN_WINDOW_LABEL).is_none());
        assert_eq!(all_window_states(&windows).len(), 1);

        native::close_all_inner(&second.sidecars, "test over");
    }

    /// App exit still closes EVERY window's sidecars — one parallel batch across
    /// all of them, so the quit cost stays ~one grace period however many
    /// windows are open, and every registry is latched on the way out.
    #[cfg(unix)]
    #[test]
    fn app_exit_closes_every_windows_databases() {
        let windows = Windows::default();
        let states: Vec<Arc<WindowState>> = ["main", "db-0", "db-1"]
            .iter()
            .map(|label| window_state(&windows, label))
            .collect();
        let cores: Vec<_> = states
            .iter()
            .map(|state| native::fake_entry(&state.sidecars, BOUND_A).1)
            .collect();

        let registries: Vec<&native::NativeSidecar> =
            states.iter().map(|state| &state.sidecars).collect();
        native::close_all_registries(&registries, "the application is exiting");

        for (i, core) in cores.iter().enumerate() {
            assert!(core.is_dead(), "window #{i}'s sidecar was not closed at exit");
        }
        for state in &states {
            assert!(native::open_ids(&state.sidecars).is_empty());
            assert!(
                native::try_fake_entry(&state.sidecars, BOUND_A).is_err(),
                "exit must latch every registry shut"
            );
        }
    }

    /// The open cap is PER WINDOW (see `MAX_NATIVE_SIDECARS`), asserted rather than described.
    /// An app-wide cap would refuse window 2's first open while its own page
    /// counts zero open databases, since the host's matching `MAX_OPEN_DATABASES`
    /// is per registry and a registry is per window.
    #[test]
    fn the_native_open_cap_is_per_window() {
        let windows = Windows::default();
        let first = window_state(&windows, MAIN_WINDOW_LABEL);
        let second = window_state(&windows, "db-0");
        for _ in 0..native::MAX_NATIVE_SIDECARS {
            native::fake_entry(&first.sidecars, BOUND_A);
        }
        let err = native::try_fake_entry(&first.sidecars, BOUND_A)
            .err()
            .expect("the 17th open in one window must be refused");
        assert!(err.contains("ERR_NATIVE_TOO_MANY_DATABASES"), "{err}");

        // The second window starts from zero, and can fill its own budget.
        assert!(native::try_fake_entry(&second.sidecars, BOUND_B).is_ok());

        native::close_all_inner(&first.sidecars, "test over");
        native::close_all_inner(&second.sidecars, "test over");
    }

    /// Menu items and OS opens act on exactly one window, so the choice must be
    /// deterministic: the focused window if it is still there, else the main
    /// window, else the lowest live label — never HashMap iteration order.
    #[test]
    fn the_target_window_is_the_focused_one_and_the_fallbacks_are_deterministic() {
        let live = |labels: &[&str]| -> Vec<String> {
            labels.iter().map(|s| s.to_string()).collect()
        };
        assert_eq!(
            resolve_target(Some("db-1"), &live(&["main", "db-0", "db-1"])),
            Some("db-1".into())
        );
        // The tracked window is gone (closed): fall back to main.
        assert_eq!(
            resolve_target(Some("db-9"), &live(&["db-1", "main", "db-0"])),
            Some("main".into())
        );
        // No tracked window yet (nothing focused since boot): main.
        assert_eq!(resolve_target(None, &live(&["db-0", "main"])), Some("main".into()));
        // Main is closed too: the lowest label, stably.
        assert_eq!(
            resolve_target(Some("db-9"), &live(&["db-2", "db-0", "db-1"])),
            Some("db-0".into())
        );
        // Nothing open at all: nothing to deliver to.
        assert_eq!(resolve_target(Some("main"), &[]), None);
    }

    /// The ready latch is per window and no longer one-way: a page load drops
    /// it, so an open arriving during a reload parks for the NEW page instead of
    /// being emitted at the listener the old page took with it.
    #[test]
    fn a_page_load_reopens_the_ready_latch() {
        let windows = Windows::default();
        let state = window_state(&windows, MAIN_WINDOW_LABEL);
        {
            let mut pending = state.pending_open.lock().unwrap();
            assert_eq!(mark_ready(&mut pending), Flushed::default());
            assert_eq!(
                admit_open(&mut pending, PathBuf::from("/a")),
                OpenAdmission::Deliver(PathBuf::from("/a")),
                "a ready window takes an open immediately"
            );
            mark_not_ready(&mut pending); // the page reloads
            assert_eq!(
                admit_open(&mut pending, PathBuf::from("/b")),
                OpenAdmission::Parked,
                "an open during a reload must park, not go out at a dead listener"
            );
            assert_eq!(
                mark_ready(&mut pending),
                Flushed { open: vec![PathBuf::from("/b")], dropped: None }
            );
        }
        // Another window's latch is its own.
        let other = window_state(&windows, "db-0");
        assert_eq!(
            admit_open(&mut other.pending_open.lock().unwrap(), PathBuf::from("/c")),
            OpenAdmission::Parked,
            "a fresh window has not signalled ready"
        );
    }

    /// The shell's own `eprintln!`, which does not panic when stderr is gone, reaches the
    /// modules declared after it and no other. On the source: the tests are built with the
    /// standard one.
    #[test]
    fn every_module_writes_its_log_lines_with_the_macro_that_cannot_panic() {
        let source = include_str!("lib.rs");
        let defined = source.find("\n#[cfg(not(test))]\nmacro_rules! eprintln {").expect("the shell's eprintln");
        let first = source.find("\nmod ").expect("a module");
        assert!(defined < first, "a module declared before the macro uses the standard one");
        let body = &source[defined..first];
        assert!(body.contains("let _ = writeln!(std::io::stderr()"), "{body}");
    }

    /// Every window-scoped delivery must name its window. The theme is the ONE
    /// legitimate app-global broadcast (it lives in the shared settings.json, so
    /// every window repaints); anything else broadcast would mean a single ⌘S or
    /// a single Finder open hitting every window at once. Source-level because
    /// the alternative — a live second window — is not reachable from a test.
    #[test]
    fn no_app_global_emit_carries_per_window_meaning() {
        let source = include_str!("lib.rs");
        // Assembled rather than written out, so this test's own text is not one
        // of the hits it counts.
        let broadcast = format!(".{}(", "emit");
        let hits: Vec<usize> = source.match_indices(&broadcast).map(|(at, _)| at).collect();
        assert_eq!(
            hits.len(),
            1,
            "expected exactly one app-global broadcast (the theme one); a new one \
             must be justified here or addressed to a window with emit_to"
        );
        let preceding = &source[hits[0].saturating_sub(800)..hits[0]];
        assert!(
            preceding.contains("sync_theme_checkmarks"),
            "the one broadcast must be the theme one"
        );
    }

    /// The other half of that contract, in the webview. `emit_to(<label>)` only
    /// reaches listeners registered for that label; the plain `event.listen`
    /// registers target `Any`, which it does NOT match — so if the bridge ever
    /// goes back to it, every menu item and every Finder open silently stops
    /// arriving. That failure is invisible to the Rust tests, hence this gate.
    #[test]
    fn the_bridge_listens_per_window() {
        let bridge = include_str!("../bridge.js");
        assert!(
            bridge.contains("getCurrentWebviewWindow()"),
            "bridge.js must resolve its own window to register labelled listeners"
        );
        assert!(
            bridge.contains("set_unsaved_state"),
            "the page must push its unsaved state or the close prompt never fires"
        );
        // `currentWindow()` is a LAZY accessor, not an eagerly-bound const: resolving
        // the window at init-script time throws (the metadata it reads is not
        // populated yet), and that throw took the whole bridge down — the app booted
        // to "Desktop bridge missing" until a real launch caught it. The parentheses
        // are therefore part of what this gate pins: a future edit that hoists the
        // call back out of the accessor reintroduces a dead app.
        for event in ["desktop-menu", "desktop-open-file", "desktop-drag-drop", "desktop-settings"] {
            assert!(
                bridge.contains(&format!("listenBeforeReady('{event}'")),
                "{event} must be listened for on this window, not globally"
            );
        }
        assert!(bridge.contains("currentWindow().listen(name, handler)"));
        assert!(
            !bridge.contains("const currentWindow = window.__TAURI__"),
            "the window must be resolved lazily; binding it at init-script time throws \
             and leaves __SQLITE_DESKTOP__ undefined"
        );
        assert!(
            !bridge.contains("event.listen("),
            "no bridge listener may use the app-global event.listen"
        );
    }

    /// A window label the capability set does not cover gets NO permissions at
    /// all: `plugin:`-prefixed commands are ACL-checked (unlike this app's own
    /// commands), so the event system that delivers menu items and file opens
    /// would be refused there — and the two `core:image:deny-from-*` entries
    /// that close the arbitrary-file-read image oracle would not attach to it.
    /// JSON cannot carry the cross-reference comment; this is the lockstep.
    #[test]
    fn the_capability_covers_every_window_label() {
        let capability: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json"))
                .expect("capabilities/default.json parses");
        let labels: Vec<&str> = capability["windows"]
            .as_array()
            .expect("windows is an array")
            .iter()
            .map(|v| v.as_str().expect("window entries are strings"))
            .collect();
        assert!(labels.contains(&MAIN_WINDOW_LABEL), "{labels:?}");
        // The glob has to actually match the labels we mint.
        let pattern = format!("{NEW_WINDOW_LABEL_PREFIX}*");
        assert!(labels.contains(&pattern.as_str()), "{labels:?}");
        assert!(next_window_label().starts_with(NEW_WINDOW_LABEL_PREFIX));
        // And the denies must still be there for all of them.
        let permissions = capability["permissions"].to_string();
        assert!(permissions.contains("core:image:deny-from-path"), "{permissions}");
        assert!(permissions.contains("core:image:deny-from-bytes"), "{permissions}");
    }

    /// Least privilege, held by a test because `withGlobalTauri: true` hands
    /// the page the entire `__TAURI__` JS surface — the capability file is the
    /// boundary, `bridge.js` is only hygiene.
    ///
    /// Ground truth for "the bridge calls nothing else": every `__TAURI__`
    /// reference in `bridge.js` and in `viewer-dist/` is either
    /// `__TAURI__.core.invoke` (app commands, which are NOT ACL-gated) or
    /// `__TAURI__.webviewWindow.getCurrentWebviewWindow()` (whose `.listen`
    /// is `plugin:event|listen`, and whose unsubscribe is
    /// `plugin:event|unlisten`). So those two permissions are the whole need.
    ///
    /// The aggregates this replaces were not theoretical: `core:menu` lets a
    /// page mint a menu item carrying one of THIS shell's ids — `new-window`,
    /// `quit-app`, `clear-recents`, `recent-<i>` — and muda dispatches menu
    /// events to the app's global listeners with no check of which menu owns
    /// the item, so one user click runs the shell's own handler.
    /// `core:event:allow-emit`/`-to` let window A synthesise `desktop-menu`
    /// and `desktop-open-file` into window B, defeating the per-window
    /// `emit_to` routing the rest of this file is built around. `dialog:*`
    /// buys the page nothing (every dialog here is opened from Rust, which
    /// bypasses the ACL) and buys an attacker spoofable native alerts plus
    /// asset-scope widening from a picker the PAGE opened.
    #[test]
    fn the_capability_grants_only_what_the_bridge_calls() {
        let capability: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json"))
                .expect("capabilities/default.json parses");
        let granted: Vec<&str> = capability["permissions"]
            .as_array()
            .expect("permissions is an array")
            .iter()
            .map(|v| v.as_str().expect("permission entries are strings"))
            .collect();
        assert_eq!(
            granted,
            vec![
                "core:event:allow-listen",
                "core:event:allow-unlisten",
                "core:image:deny-from-path",
                "core:image:deny-from-bytes",
            ],
            "the capability set drifted; re-derive it from what bridge.js actually calls"
        );

        // Stated as refusals too, so a re-added aggregate fails here by name
        // rather than only by the equality above.
        for forbidden in [
            "core:default",
            "dialog:",
            "core:menu",
            "core:tray",
            "core:window",
            "core:webview",
            "core:event:allow-emit",
            "core:image:allow",
        ] {
            assert!(
                !granted.iter().any(|p| p.starts_with(forbidden)),
                "{forbidden} is granted again: {granted:?}"
            );
        }

        // The two that ARE granted are exactly the two the bridge uses, and
        // it still uses them the same way.
        let bridge = include_str!("../bridge.js");
        assert!(bridge.contains("getCurrentWebviewWindow()"), "{bridge}");
        assert!(bridge.contains(".listen("), "{bridge}");
    }

    /// New windows are built in Rust while the first one is built from
    /// `tauri.conf.json`; nothing in Tauri keeps the two in step, so a window
    /// opened from the menu could silently get a different size, a different
    /// minimum, or — worse — a different URL from the one the CSP and the asset
    /// protocol were verified against.
    #[test]
    fn new_window_defaults_mirror_the_configured_window() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json"))
            .expect("tauri.conf.json parses");
        let configured = &conf["app"]["windows"][0];
        assert_eq!(configured["url"], NEW_WINDOW_URL);
        assert_eq!(configured["title"], NEW_WINDOW_TITLE);
        assert_eq!(configured["width"], NEW_WINDOW_WIDTH);
        assert_eq!(configured["height"], NEW_WINDOW_HEIGHT);
        assert_eq!(configured["minWidth"], NEW_WINDOW_MIN_WIDTH);
        assert_eq!(configured["minHeight"], NEW_WINDOW_MIN_HEIGHT);
    }

    // -- The page stays on its own origin ------------------------------------

    /// `default-src` is the fallback for fetch directives only. `base-uri`,
    /// `form-action` and `frame-ancestors` never fall back to it, so unless each is
    /// set a <base> tag can retarget the page's relative URLs and a form can post
    /// data out of a page that renders untrusted database content.
    #[test]
    fn the_csp_sets_what_default_src_does_not_cover() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json"))
            .expect("tauri.conf.json parses");
        let csp = &conf["app"]["security"]["csp"];
        for directive in ["base-uri", "form-action", "frame-ancestors"] {
            assert_eq!(csp[directive], "'none'", "{directive}");
        }
        assert_eq!(csp["default-src"], "'none'");
        assert_eq!(csp["script-src"], "'self'", "scripts stay eval-free and inline-free");
    }

    /// The page is cross-origin isolated: the console's Stop shares memory
    /// with the WebAssembly worker (src/core/console-stop.ts), which crosses
    /// postMessage only on an isolated page (measured in WKWebView: without
    /// these headers `crossOriginIsolated` is false and the shared buffer
    /// fails to clone; with them it crosses and both sides see each other's
    /// writes). Exactly these two, so nothing else rides along: COOP
    /// same-origin severs any opener, COEP require-corp refuses any
    /// cross-origin subresource without CORS or CORP, and the page loads none
    /// (`default-src 'none'`, everything else `'self'`; the IPC answers with
    /// `Access-Control-Allow-Origin`).
    #[test]
    fn the_page_is_cross_origin_isolated_and_nothing_more() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json"))
            .expect("tauri.conf.json parses");
        assert_eq!(
            conf["app"]["security"]["headers"],
            serde_json::json!({
                "Cross-Origin-Opener-Policy": "same-origin",
                "Cross-Origin-Embedder-Policy": "require-corp"
            })
        );
        // The test:gui server serves the viewer with the same two.
        let gui = include_str!("../../scripts/qa/port-regressions.mjs");
        assert!(gui.contains("'Cross-Origin-Opener-Policy': 'same-origin'"), "test:gui drifted from the app's headers");
        assert!(gui.contains("'Cross-Origin-Embedder-Policy': 'require-corp'"), "test:gui drifted from the app's headers");
    }

    /// Linux turns on JavaScriptCore's SharedArrayBuffer for WebKitGTK's web
    /// processes (`share_memory_with_web_workers`). Held here: on Linux alone; as
    /// the first statement of `run`, with nothing before `run` in `main`, so no
    /// thread or Tauri builder exists yet (`set_var` is sound only then, and the
    /// web process inherits what is set when WebKit spawns it); never over a
    /// value already set; and kept from every child the shell starts itself:
    /// the sidecar (an allowlisted environment) and pkexec. A Tauri restart
    /// relaunches the app itself, which then finds the value set. Read from the
    /// code with comments and test-only items removed, since the effect needs a
    /// fresh process.
    #[test]
    fn linux_shares_memory_with_web_workers_first_and_keeps_it_from_the_shells_children() {
        // The source without comments or top-level `#[cfg(test)]` items: a
        // one-line item, or one that ends at the next column-0 closing brace.
        let live = |source: &'static str| {
            let code: String = source.lines().map(|line| line.split("//").next().unwrap_or("")).collect::<Vec<_>>().join("\n");
            let marker = "\n#[cfg(test)]\n";
            let mut kept = String::new();
            let mut rest = code.as_str();
            while let Some(at) = rest.find(marker) {
                kept.push_str(&rest[..=at]);
                let item = &rest[at + marker.len()..];
                let first = item.find('\n').unwrap_or(item.len());
                let end = if item[..first].trim_end().ends_with(';') { first } else { item.find("\n}\n").map_or(item.len(), |end| end + 2) };
                rest = &item[end..];
            }
            kept.push_str(rest);
            kept
        };
        let body = |code: &str, head: &str| -> String {
            let rest = code.split(head).nth(1).unwrap_or_else(|| panic!("{head}"));
            // main.rs ends at its closing brace, with no newline after it.
            let end = rest.find("\n}\n").or_else(|| rest.trim_end().strip_suffix('}').map(|body| body.len()));
            rest[..end.unwrap_or_else(|| panic!("end of {head}"))].to_string()
        };
        let statements = |code: &str| code.lines().map(str::trim).filter(|line| !line.is_empty()).map(String::from).collect::<Vec<_>>();

        assert_eq!(statements(&body(&live(include_str!("main.rs")), "fn main() {")), ["sqlite_explorer_desktop_lib::run();"]);
        let lib = live(include_str!("lib.rs"));
        let run = body(&lib, "pub fn run() {");
        assert_eq!(statements(&run)[..2], ["#[cfg(target_os = \"linux\")]", "share_memory_with_web_workers();"], "first in run, Linux only");
        assert_eq!(lib.matches("share_memory_with_web_workers(").count(), 2, "one definition, one call");
        let defined = lib.find("fn share_memory_with_web_workers() {").expect("the definition");
        assert!(statements(&lib[..defined]).last().is_some_and(|line| line == "#[cfg(target_os = \"linux\")]"), "defined on Linux only");
        let constant = lib.find("pub(crate) const JSC_SHARED_ARRAY_BUFFER: &str = \"JSC_useSharedArrayBuffer\";").expect("the option's name");
        assert!(statements(&lib[..constant]).last().is_some_and(|line| line == "#[cfg(target_os = \"linux\")]"));
        let setter = body(&lib, "fn share_memory_with_web_workers() {");
        assert_eq!(
            statements(&setter),
            ["if std::env::var_os(JSC_SHARED_ARRAY_BUFFER).is_none() {", "std::env::set_var(JSC_SHARED_ARRAY_BUFFER, \"1\");", "}"],
            "set only where the environment has no value"
        );

        // Every process the shell starts itself, and what each is given.
        let native = live(include_str!("native.rs"));
        let updater = live(include_str!("updater.rs"));
        let update_root = live(include_str!("update_root.rs"));
        let mut spawns = Vec::new();
        let mut scanned = Vec::new();
        for (name, code) in [
            ("main.rs", live(include_str!("main.rs"))),
            ("lib.rs", lib.clone()),
            ("native.rs", native.clone()),
            ("updater.rs", updater.clone()),
            ("update_root.rs", update_root.clone()),
            ("update_key.rs", live(include_str!("update_key.rs"))),
            ("bin/sqlite-explorer-install-update.rs", live(include_str!("bin/sqlite-explorer-install-update.rs"))),
            ("gtk_dialog.rs", live(include_str!("gtk_dialog.rs"))),
            ("linux_session.rs", live(include_str!("linux_session.rs"))),
            ("windows_session.rs", live(include_str!("windows_session.rs"))),
            ("terminate.rs", live(include_str!("terminate.rs"))),
            ("clipboard.rs", live(include_str!("clipboard.rs"))),
            ("win_clipboard.rs", live(include_str!("win_clipboard.rs"))),
            ("gtk_clipboard.rs", live(include_str!("gtk_clipboard.rs"))),
            ("shell_keys.rs", live(include_str!("shell_keys.rs"))),
            ("request_pin.rs", live(include_str!("request_pin.rs"))),
            ("windows_file_info.rs", live(include_str!("windows_file_info.rs"))),
            ("windows_security.rs", live(include_str!("windows_security.rs"))),
            ("qa_ipc_bench.rs", live(include_str!("qa_ipc_bench.rs"))),
            ("folder.rs", live(include_str!("folder.rs"))),
            ("state_writer.rs", live(include_str!("state_writer.rs"))),
            ("handed_over.rs", live(include_str!("handed_over.rs"))),
            ("running_app.rs", live(include_str!("running_app.rs"))),
            ("running_app_pipe.rs", live(include_str!("running_app_pipe.rs"))),
            ("running_app_socket.rs", live(include_str!("running_app_socket.rs"))),
        ] {
            scanned.push(name);
            for (at, _) in code.match_indices("Command::new(") {
                spawns.push(format!("{name}: {}", &code[at..code[at..].find(')').map_or(code.len(), |end| at + end + 1)]));
            }
        }
        assert_eq!(
            spawns,
            ["native.rs: Command::new(&binary)", "updater.rs: Command::new(PKEXEC)", "update_root.rs: Command::new(DPKG)"],
            "a new child needs its line here"
        );
        // Every source file of the shell is in the scan above: a new one cannot
        // start a process unseen.
        let listed = |folder: &str| -> Vec<String> {
            std::fs::read_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("src").join(folder))
                .expect("the shell's sources")
                .map(|entry| entry.expect("a source entry").file_name().to_string_lossy().into_owned())
                .filter(|name| name.ends_with(".rs"))
                .map(|name| if folder.is_empty() { name } else { format!("{folder}/{name}") })
                .collect()
        };
        let mut sources = [listed(""), listed("bin")].concat();
        sources.sort();
        scanned.sort_unstable();
        assert_eq!(sources, scanned, "a new source file needs its line in the spawn scan");
        // Every sidecar's command is built in one place, bound by its argv or
        // started unbound for its window's next open.
        for spawner in ["fn spawn_sidecar(", "fn spawn_unbound("] {
            assert!(body(&native, spawner).contains("spawn_with(paths, "), "{spawner} builds its command through spawn_with");
        }
        let sidecar = body(&native, "fn spawn_with(");
        assert!(sidecar.contains(".env_clear()") && sidecar.find(".env_clear()") < sidecar.find(".spawn()"));
        assert_eq!(sidecar.matches(".env(").count(), 1, "the sidecar gets the allowlist and nothing else");
        assert!(sidecar.contains("for key in SPAWN_ENV_ALLOWLIST {"));
        // An allowlisted variable is the shell's own, but for the folder TMPDIR names.
        assert!(sidecar.contains("sidecar_env(key)"));
        let value = body(&native, "fn sidecar_env(");
        assert_eq!(value.matches("key == ").count(), 1, "one variable the shell may give another value");
        assert!(value.contains("if key == \"TMPDIR\" {"));
        let allowlists: Vec<&str> = native.lines().filter(|line| line.contains("const SPAWN_ENV_ALLOWLIST")).collect();
        assert_eq!(allowlists.len(), 2, "Unix and Windows");
        assert!(allowlists.iter().all(|line| !line.contains("JSC_")), "{allowlists:?}");
        let dpkg = body(&updater, "fn install_with_dpkg(");
        let removed = dpkg.find(".env_remove(crate::JSC_SHARED_ARRAY_BUFFER)").expect("pkexec does not get the option");
        assert!(removed < dpkg.find("run_with_input(install,").expect("the install"));
        // The root side pkexec starts clears its environment, and dpkg gets the fixed PATH alone.
        let root = body(&update_root, "fn root_install(");
        assert!(root.contains("std::env::remove_var(key);"), "the root side clears its environment");
        let run_dpkg = body(&update_root, "fn run_dpkg(");
        assert!(run_dpkg.contains(".env_clear().env(\"PATH\", ROOT_PATH)"), "dpkg gets the fixed PATH alone");
    }

    /// The pin admits the served origin — reloads, a query string, the page's own
    /// blobs — and nothing that merely resembles it.
    #[test]
    fn the_navigation_pin_keeps_the_page_on_its_own_origin() {
        let url = |text: &str| tauri::Url::parse(text).expect("test URL parses");
        let macos_linux = [url("tauri://localhost")];
        let windows = [url("http://tauri.localhost")];

        for target in [
            "tauri://localhost/viewer.html",
            "tauri://localhost/viewer.html?reload=1#top",
            "blob:tauri://localhost/2a7c1f80-5d1e-4b7e-9c55-8d1f3b0a6e21",
        ] {
            assert!(is_app_navigation(&url(target), &macos_linux), "{target}");
        }
        for target in [
            "http://tauri.localhost/viewer.html",
            "blob:http://tauri.localhost/2a7c1f80-5d1e-4b7e-9c55-8d1f3b0a6e21",
        ] {
            assert!(is_app_navigation(&url(target), &windows), "{target}");
        }

        for target in [
            "https://attacker.example/?leak=1",
            "http://127.0.0.1:8080/?leak=1",
            "http://localhost/",
            "tauri://attacker/",
            "tauri://localhost.attacker.example/",
            "file:///etc/passwd",
            "data:text/html,leak",
            "about:blank",
            "blob:https://attacker.example/2a7c1f80-5d1e-4b7e-9c55-8d1f3b0a6e21",
            "blob:blob:tauri://localhost/2a7c1f80-5d1e-4b7e-9c55-8d1f3b0a6e21",
            "http://tauri.localhost/viewer.html",
        ] {
            assert!(!is_app_navigation(&url(target), &macos_linux), "{target}");
        }
        for target in [
            "https://tauri.localhost/viewer.html",
            "http://tauri.localhost:8080/viewer.html",
            "http://tauri.localhost.attacker.example/",
            "tauri://localhost/viewer.html",
        ] {
            assert!(!is_app_navigation(&url(target), &windows), "{target}");
        }
    }

    /// `served_origin` hard-codes tauri's `useHttpsScheme: false` choice: a config
    /// that turned it on would serve from `https://tauri.localhost` on Windows and
    /// the pin would refuse the app's own reloads. And the pin is installed on the
    /// builder, so no window — config-declared or `db-<n>` — is built without it.
    #[test]
    fn the_navigation_pin_matches_the_served_origin() {
        for (name, text) in [
            ("tauri.conf.json", include_str!("../tauri.conf.json")),
            ("tauri.windows.conf.json", include_str!("../tauri.windows.conf.json")),
            ("tauri.linux.conf.json", include_str!("../tauri.linux.conf.json")),
            ("tauri.macos.conf.json", include_str!("../tauri.macos.conf.json")),
            ("tauri.qa.conf.json", include_str!("../tauri.qa.conf.json")),
        ] {
            assert!(!text.contains("useHttpsScheme"), "{name} sets useHttpsScheme");
        }
        let viewer = served_origin().join(NEW_WINDOW_URL).expect("viewer URL joins");
        assert!(is_app_navigation(&viewer, &[served_origin()]));

        let source = include_str!("lib.rs");
        let live = &source[..source.find("#[cfg(test)]\nmod tests").expect("tests module")];
        assert!(live.contains(".plugin(navigation_pin())"));
    }

    /// WebView2 sends a refused navigation's request anyway, so on Windows the
    /// request pin must refuse every web request off the app's origins, in any
    /// form a page can issue one, while leaving local schemes alone.
    #[test]
    fn the_request_pin_refuses_web_requests_off_the_app_origins() {
        let url = |text: &str| tauri::Url::parse(text).expect("test URL parses");
        let windows = [url("http://tauri.localhost"), url("http://ipc.localhost")];
        for allowed in [
            "http://tauri.localhost/viewer.html",
            "http://tauri.localhost/viewer.html?nav=control",
            "http://ipc.localhost/plugin%3Aevent%7Clisten",
            "data:image/png;base64,iVBORw0KGgo=",
            "blob:http://tauri.localhost/2a7c1f80-5d1e-4b7e-9c55-8d1f3b0a6e21",
        ] {
            assert!(is_app_request(allowed, &windows), "{allowed}");
        }
        for refused in [
            "http://127.0.0.1:64912/nav-href?leak=1",
            "https://attacker.example/?leak=1",
            "ws://attacker.example/socket",
            "wss://attacker.example/socket",
            "http://tauri.localhost.attacker.example/",
            "http://ipc.localhost:8080/",
            "https://tauri.localhost/viewer.html",
            "not a uri",
            // On Windows a hosted file: URI is a UNC path: an SMB connection to
            // that host, which can also hand it the user's NTLM credentials.
            "file://attacker.example/share/x",
            "file:///C:/Windows/win.ini",
            "ftp://attacker.example/x",
            "chrome-extension://abcdefghijklmnop/x",
        ] {
            assert!(!is_app_request(refused, &windows), "{refused}");
        }
        assert!(is_app_request("about:blank", &windows));
        assert_eq!(origin_for_log("http://127.0.0.1:64912/nav?leak=secret"), "http://127.0.0.1");
        assert!(!origin_for_log("https://attacker.example/?leak=secret").contains("secret"));
    }

    /// The request pin must admit every origin the CSP lets the page connect to,
    /// or the bridge's own IPC fetches would be refused on Windows.
    #[test]
    fn the_request_pin_admits_what_the_csp_connects_to() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json"))
            .expect("tauri.conf.json parses");
        let connect = conf["app"]["security"]["csp"]["connect-src"].as_str().expect("connect-src");
        let origins = app_request_origins();
        for source in connect.split_whitespace().filter(|s| s.starts_with("http")) {
            let origin = tauri::Url::parse(source).expect("connect-src origin parses");
            assert!(origins.contains(&origin), "{source} is in connect-src but not admitted");
        }
        let source = include_str!("lib.rs");
        let live = &source[..source.find("#[cfg(test)]\nmod tests").expect("tests module")];
        assert!(live.contains(".on_webview_ready(") && live.contains("install_request_pin(&_webview)"));
    }

    /// A reload replaces the document, and the document's heap is where every
    /// pending edit lives: F5 on Windows dropped an unsaved edit with no prompt
    /// (measured on a Windows test machine at bdfc08f). So while the window reports
    /// unsaved work, the pin refuses every document load on the app's own origin,
    /// whatever started it (a key, a context menu's Reload, `location.reload()`).
    /// A clean window still reloads, and a `blob:` URL is the page's own data
    /// (a download), never a new document.
    #[test]
    fn a_reload_never_discards_unsaved_changes() {
        let url = |text: String| tauri::Url::parse(&text).expect("test URL parses");
        let clean = UnsavedState::default();
        let dirty = normalise_unsaved(true, 1);
        // Both served origins (macOS and Linux, Windows), on every platform, and
        // this platform's own through `served_origin`.
        let own = served_origin().as_str().trim_end_matches('/').to_string();
        for origin in ["tauri://localhost".to_string(), "http://tauri.localhost".to_string(), own] {
            let allowed = vec![url(origin.clone())];
            let page = url(format!("{origin}/viewer.html"));
            let query = url(format!("{origin}/viewer.html?reload=1"));
            let blob = url(format!("blob:{origin}/6f1c-1b2e"));
            let foreign = url("https://example.com/".to_string());
            assert_eq!(navigation_refusal(&page, &allowed, clean), None, "{origin}: a clean window reloads");
            assert_eq!(navigation_refusal(&query, &allowed, clean), None, "{origin}");
            for target in [&page, &query] {
                assert_eq!(
                    navigation_refusal(target, &allowed, dirty),
                    Some(NavigationRefusal::UnsavedChanges),
                    "{target}: a reload would discard the unsaved edit"
                );
            }
            assert_eq!(navigation_refusal(&blob, &allowed, dirty), None, "{origin}: a download is not a document load");
            for unsaved in [clean, dirty] {
                assert_eq!(navigation_refusal(&foreign, &allowed, unsaved), Some(NavigationRefusal::OffOrigin));
            }
        }
        // The plugin decides from the window's own report, through this function.
        let source = include_str!("lib.rs");
        let live = &source[..source.find("#[cfg(test)]\nmod tests").expect("tests module")];
        let pin = live.split("fn navigation_pin<").nth(1).expect("navigation_pin");
        let pin = &pin[..pin.find("\n}\n").expect("end of navigation_pin")];
        assert!(pin.contains("reported_unsaved(&windows, &label)"), "{pin}");
        assert!(pin.contains("navigation_refusal(url, &allowed, unsaved)"), "{pin}");
    }

    /// A page whose process macOS ended cannot take its report of unsaved work back, and
    /// the pin refused the load that brings the window back: it stayed empty (seen in the
    /// app with one unsaved edit). The report goes before the load, for that window alone,
    /// and the user is told when it named unsaved work.
    #[test]
    fn a_page_whose_process_ended_loads_again_and_its_lost_work_is_told() {
        let windows = Windows::default();
        *window_state(&windows, "main").unsaved.lock().unwrap() = normalise_unsaved(true, 2);
        *window_state(&windows, "db-1").unsaved.lock().unwrap() = normalise_unsaved(true, 1);
        let page = served_origin().join("viewer.html").unwrap();
        let refusal = |label| navigation_refusal(&page, &[served_origin()], reported_unsaved(&windows, label));
        assert_eq!(refusal("main"), Some(NavigationRefusal::UnsavedChanges));
        let lost = take_unsaved(&windows, "main");
        assert_eq!(refusal("main"), None);
        assert_eq!(refusal("db-1"), Some(NavigationRefusal::UnsavedChanges), "another window keeps its own");
        assert!(lost_with_the_page(lost).unwrap().contains("the unsaved changes of 2 databases are lost. Their files are as last saved"));
        assert!(lost_with_the_page(normalise_unsaved(true, 1)).unwrap().contains("the unsaved changes of 1 database are lost. Its file is as last saved"));
        assert_eq!(lost_with_the_page(take_unsaved(&windows, "main")), None);
        assert_eq!(take_unsaved(&windows, "never seen"), UnsavedState::default());

        let source = include_str!("lib.rs");
        let live = &source[..source.find("#[cfg(test)]\nmod tests").expect("tests module")];
        let ended = live.split("fn page_process_ended<").nth(1).expect("page_process_ended");
        let ended = &ended[..ended.find("\n}\n").expect("end of page_process_ended")];
        assert!(ended.find("take_unsaved(").unwrap() < ended.find("webview.reload()").unwrap(), "{ended}");
        assert!(live.contains("on_web_content_process_terminate(|webview|"));
    }

    /// Windows paths come back from `canonicalize` in the verbatim form, and the
    /// recents store keeps them so: File Not Found said `\\?\C:\…` (measured
    /// on a Windows test machine). What a person reads drops the prefix, as Explorer
    /// does; what is stored and opened keeps it.
    #[test]
    fn a_verbatim_windows_path_reads_as_explorer_shows_it() {
        for (stored, shown) in [
            (r"\\?\C:\data\x.db", r"C:\data\x.db"),
            (r"\\?\UNC\server\share\x.db", r"\\server\share\x.db"),
            (r"C:\data\x.db", r"C:\data\x.db"),
            (r"\\server\share\x.db", r"\\server\share\x.db"),
            // A verbatim path that is not a drive or UNC path has no shorter
            // spelling: left as it is.
            (r"\\?\Volume{0b0c}\x.db", r"\\?\Volume{0b0c}\x.db"),
            ("/tmp/x.db", "/tmp/x.db"),
        ] {
            assert_eq!(strip_verbatim(stored), shown, "{stored}");
        }
        let source = include_str!("lib.rs");
        let live = &source[..source.find("#[cfg(test)]\nmod tests").expect("tests module")];
        assert!(live.contains("format!(\"{} no longer exists.\", path_for_people(&path))"));
    }

    /// The file dialogs belong to the window that asked. On Windows the panel is
    /// owned by it: unowned, the Open panel came up at the screen's top-left
    /// corner and could fall behind the app (measured on a Windows test machine). On
    /// Linux the chooser is transient for and modal to it: rfd's GTK chooser has
    /// no parent at all (measured on a Linux test machine: no WM_TRANSIENT_FOR). Not
    /// on macOS, where a parented panel becomes a sheet. So every one is built by
    /// `file_dialog`.
    #[test]
    fn every_file_dialog_is_built_by_file_dialog() {
        let strip = |source: &'static str| {
            let live = &source[..source.find("#[cfg(test)]\nmod tests").unwrap_or(source.len())];
            live.lines().filter(|line| !line.trim_start().starts_with("//")).collect::<Vec<_>>().join("\n")
        };
        let lib = strip(include_str!("lib.rs"));
        let native = strip(include_str!("native.rs"));
        let shown = lib.split("impl<'a> FileDialog<'a> {").nth(1).expect("FileDialog");
        let shown = &shown[..shown.find("\n}\n").expect("end of FileDialog")];
        assert!(shown.contains("#[cfg(windows)]") && shown.contains(".set_parent(self.window)"), "{shown}");
        assert!(shown.contains("gtk_dialog::choose_file(self.window"), "{shown}");
        let gtk = strip(include_str!("gtk_dialog.rs"));
        let chooser = gtk.split("fn present_chooser(").nth(1).expect("present_chooser");
        assert!(
            chooser.contains("gtk::FileChooserNative::new(") && chooser.contains("Some(&parent)") && chooser.contains("set_modal(true)"),
            "the Linux chooser is transient for and modal to its window"
        );
        for (name, code) in [("lib.rs", &lib), ("native.rs", &native)] {
            let compact: String = code.split_whitespace().collect();
            let built = compact.matches(".dialog().file()").count();
            let expected = usize::from(name == "lib.rs");
            assert_eq!(built, expected, "{name}: a file dialog built outside file_dialog");
        }
    }

    /// Every message dialog is attached to a window. Unattached, rfd hands a
    /// macOS message to UserNotificationCenter: the keyboard never reaches it,
    /// its first click only focuses it, and it stays on screen after the app is
    /// gone (measured with the File Not Found message of Open Recent). On
    /// Windows an unowned message box can sit behind the window. So a message is
    /// shown only by `inform` and the unsaved-changes question (`agrees_to_discard`),
    /// and both attach their dialog.
    #[test]
    fn every_message_dialog_is_attached_to_a_window() {
        let source = include_str!("lib.rs");
        let live = &source[..source.find("#[cfg(test)]\nmod tests").expect("tests module")];
        let owner = |at: usize| {
            let line = live[..at]
                .lines()
                .rev()
                .find(|line| {
                    let line = line.trim_start();
                    ["fn ", "pub fn ", "pub(crate) fn ", "async fn ", "pub(crate) async fn "]
                        .iter()
                        .any(|start| line.starts_with(start))
                })
                .expect("a message outside any function");
            let name = &line[line.find("fn ").unwrap() + 3..];
            name[..name.find(['(', '<']).unwrap()].to_string()
        };
        // Who shows a message, the call that makes it, the one that attaches it and the
        // one that builds it transient for the window on Linux, where rfd's GTK backend
        // passes no parent.
        for (name, makes, attaches, on_linux) in [
            ("inform", ".message(", ".parent(", "answer_on("),
            ("agrees_to_discard", "rfd::AsyncMessageDialog::new(", ".set_parent(", "gtk_dialog::ask("),
        ] {
            let owners: Vec<String> = live.match_indices(makes).map(|(at, _)| owner(at)).collect();
            assert_eq!(owners, [name], "{makes} is called outside {name}");
            let body = live.split(&format!("fn {name}(")).nth(1).expect(name);
            let body = &body[..body.find("\n}\n").expect("end of function")];
            assert!(body.contains(attaches), "{name} does not attach its dialog");
            assert!(body.contains(on_linux), "{name} skips the Linux route");
        }
        assert!(!live.contains(".show(|_| {})"), "a message shown without a window to attach to");
        let gtk = include_str!("gtk_dialog.rs");
        assert!(gtk.contains("gtk::MessageDialog::new(\n        parent.as_ref(),"), "the GTK dialog has the window as its parent");
        assert!(gtk.contains("gtk::DialogFlags::MODAL"));
        // The Linux session's logout message is one of these too.
        let session = include_str!("linux_session.rs");
        assert!(!session.contains(".message(") && session.contains("crate::inform("));
    }

    /// On Windows the menu's accelerators never fire while the page has the
    /// keyboard, so `shell_keys` takes the two the shell runs itself. It must take
    /// exactly what the menu shows, through the same quit path, never a key a
    /// layout or a held key produces by accident, and never act inside WebView2's
    /// event dispatch.
    #[test]
    fn the_windows_shortcut_hook_matches_the_menu() {
        use shell_keys::{shell_key, ShellKey, Taken};
        let source = include_str!("lib.rs");
        let live = &source[..source.find("#[cfg(test)]\nmod tests").expect("tests module")];
        let menu = live.split("fn build_menu").nth(1).expect("build_menu");
        let accelerator = |id: &str| {
            let item = &menu[menu.find(&format!("\"{id}\",")).expect(id)..];
            let start = item.find("Some(\"").expect("an accelerator") + "Some(\"".len();
            item[start..start + item[start..].find('"').expect("closing quote")].to_string()
        };
        for (id, action) in [
            ("quit-app", ShellKey::Quit),
            ("new-window", ShellKey::NewWindow),
            ("refresh-db", ShellKey::Refresh),
            ("sql-console", ShellKey::SqlConsole),
        ] {
            let keys = accelerator(id);
            let parts: Vec<&str> = keys.split('+').collect();
            assert_eq!(parts[0], "CmdOrCtrl", "{id}: {keys}");
            let shift = parts.contains(&"Shift");
            let letter = parts.last().expect("a key");
            assert_eq!(letter.len(), 1, "{id}: {keys} is not a letter key");
            let key = u32::from(letter.as_bytes()[0].to_ascii_uppercase());
            assert_eq!(shell_key(key, true, shift, false, false), Some(Taken::Run(action)), "{id}: {keys}");
            assert_eq!(shell_key(key, true, shift, true, false), None, "{id}: AltGr is Ctrl+Alt");
            // Taken, but run once: a held key repeats, and a repeat the page saw
            // would reach the browser's own binding for the key.
            assert_eq!(shell_key(key, true, shift, false, true), Some(Taken::Swallow), "{id}: a held key repeats");
            assert_eq!(shell_key(key, false, shift, false, false), None, "{id}: needs Ctrl");
        }
        // Shift must match, except where the other one is the browser's.
        assert_eq!(shell_key(u32::from(b'Q'), true, true, false, false), None);
        assert_eq!(shell_key(u32::from(b'N'), true, false, false, false), None);
        assert_eq!(shell_key(u32::from(b'K'), true, false, false, false), None);
        // The Window menu's predefined Minimize (muda's Ctrl+M off macOS).
        assert!(menu.contains("PredefinedMenuItem::minimize(app, None)?"));
        assert_eq!(shell_key(u32::from(b'M'), true, false, false, false), Some(Taken::Run(ShellKey::Minimize)));
        assert_eq!(shell_key(u32::from(b'M'), true, false, false, true), Some(Taken::Swallow));
        // The browser's reload keys reload the page, which discarded unsaved
        // edits (measured on a Windows test machine): taken, and nothing runs. Ctrl+R
        // alone is the menu's Refresh, above.
        const VK_F5: u32 = 0x74;
        const VK_BROWSER_REFRESH: u32 = 0xA8;
        for (key, ctrl, shift) in [
            (VK_F5, false, false),
            (VK_F5, true, false),
            (VK_F5, false, true),
            (VK_F5, true, true),
            (VK_BROWSER_REFRESH, false, false),
            (u32::from(b'R'), true, true),
        ] {
            for repeat in [false, true] {
                assert_eq!(shell_key(key, ctrl, shift, false, repeat), Some(Taken::Swallow), "{key:#x} {ctrl} {shift}");
            }
        }
        assert_eq!(shell_key(u32::from(b'R'), true, false, true, false), None, "AltGr+R types a character");
        // The viewer's own keys stay the viewer's.
        for letter in *b"OSZYW" {
            for shift in [false, true] {
                assert_eq!(shell_key(u32::from(letter), true, shift, false, false), None);
            }
        }

        assert!(
            live.contains("#[cfg(windows)]\n    let builder = builder.plugin(shell_keys::plugin());"),
            "the hook is installed on every Windows webview"
        );
        assert!(live.contains("\"quit-app\" => request_quit(app),"));
        let hook = include_str!("shell_keys.rs");
        assert!(hook.contains("crate::request_quit(&handle)"), "one quit path for menu and key");
        // The page's two items go where the menu's go, to the window with the key.
        assert!(live.contains("Some(label) => forward_menu_item(app, &label, id),"));
        for id in ["refresh-db", "sql-console"] {
            assert!(hook.contains(&format!("crate::forward_menu_item(&handle, &label, \"{id}\")")), "{id}");
        }
        let install = hook.split("fn install(").nth(1).expect("install");
        let install = &install[..install.find("fn run(").expect("run")];
        assert!(
            !install.contains("request_quit") && !install.contains("open_new_window"),
            "the handler must not act inside WebView2's dispatch"
        );
        let run = hook.split("fn run(").nth(1).expect("run");
        let thread = run.find("thread::Builder").expect("a thread of its own");
        let queued = run.find("run_on_main_thread").expect("the event loop");
        assert!(thread < queued, "run_on_main_thread on the main thread runs inline");
    }

    // -- Unsaved changes are not discarded without asking -------------------

    /// The per-window decision. A window with dirty databases must not close on
    /// its own, a clean one must not nag, and only a reported zero may proceed —
    /// so the failure mode of a missing or garbled push is a prompt, not a
    /// silent discard.
    #[test]
    fn a_window_with_unsaved_databases_is_not_closed_without_asking() {
        assert_eq!(
            close_decision(UnsavedState::default()),
            CloseDecision::Proceed,
            "a clean window must close without a prompt"
        );
        assert_eq!(
            close_decision(UnsavedState { databases: 0 }),
            CloseDecision::Proceed
        );
        assert_eq!(
            close_decision(UnsavedState { databases: 1 }),
            CloseDecision::Confirm { databases: 1 }
        );
        // Several dirty databases in ONE window is the case multi-DB introduced:
        // closing it would discard all of them at once, so the prompt has to say
        // how many.
        assert_eq!(
            close_decision(UnsavedState { databases: 4 }),
            CloseDecision::Confirm { databases: 4 }
        );
        assert_eq!(unsaved_prompt(1), "1 database has unsaved changes. Close anyway?");
        assert_eq!(
            unsaved_prompt(4),
            "4 databases have unsaved changes. Close anyway?"
        );
    }

    /// Quit is the same loss, so it asks the same question — over the TOTAL,
    /// because the windows go away together. Covered here because quit is routed
    /// through our own menu item precisely so that it can be asked at all (see
    /// `build_menu`: `PredefinedMenuItem::quit` sends AppKit's `terminate:`,
    /// which reaches no preventable handler — no per-window `CloseRequested`,
    /// no `ExitRequested`, only `RunEvent::Exit` once the teardown has already
    /// started; `crate::terminate` is what gets in front of that).
    #[test]
    fn quitting_with_unsaved_databases_asks_about_all_of_them() {
        assert_eq!(quit_decision(&[]), CloseDecision::Proceed);
        assert_eq!(
            quit_decision(&[UnsavedState::default(), UnsavedState::default()]),
            CloseDecision::Proceed
        );
        // One dirty window among clean ones still asks.
        assert_eq!(
            quit_decision(&[
                UnsavedState::default(),
                UnsavedState { databases: 2 },
                UnsavedState::default()
            ]),
            CloseDecision::Confirm { databases: 2 }
        );
        // And the total spans windows.
        assert_eq!(
            quit_decision(&[UnsavedState { databases: 2 }, UnsavedState { databases: 3 }]),
            CloseDecision::Confirm { databases: 5 }
        );
    }

    /// …and the collection that feeds it sees EVERY live window, which is the
    /// half the shape above cannot check. Both quit routes — the ⌘Q menu item
    /// and the macOS `applicationShouldTerminate:` hook — read the app's answer
    /// through this one function, so a window whose state it failed to reach
    /// would be a window quietly discarded by both at once.
    #[test]
    fn every_windows_unsaved_work_reaches_the_quit_decision() {
        let windows = Windows::default();
        let first = window_state(&windows, MAIN_WINDOW_LABEL);
        let second = window_state(&windows, "db-0");
        assert_eq!(
            quit_decision_for(&windows),
            CloseDecision::Proceed,
            "nothing pushed yet is nothing to lose"
        );

        // A window that is NOT the focused/main one still has to be seen: the
        // dirty one being the background window is the ordinary case.
        *second.unsaved.lock().unwrap() = UnsavedState { databases: 2 };
        assert_eq!(
            quit_decision_for(&windows),
            CloseDecision::Confirm { databases: 2 }
        );

        *first.unsaved.lock().unwrap() = UnsavedState { databases: 1 };
        assert_eq!(
            quit_decision_for(&windows),
            CloseDecision::Confirm { databases: 3 },
            "the sentence counts both windows"
        );

        // And saving everything really does let the quit through — a prompt
        // that never clears is its own bug.
        *first.unsaved.lock().unwrap() = UnsavedState::default();
        *second.unsaved.lock().unwrap() = UnsavedState::default();
        assert_eq!(quit_decision_for(&windows), CloseDecision::Proceed);

        // A window that has gone away takes its answer with it.
        *second.unsaved.lock().unwrap() = UnsavedState { databases: 9 };
        forget_window(&windows, "db-0");
        assert_eq!(quit_decision_for(&windows), CloseDecision::Proceed);
    }

    /// The OS-initiated quit path, pinned at the source because AppKit is its
    /// only caller: no test in this process can send `terminate:` and live to
    /// assert on the answer.
    ///
    /// Three things make or break it. It must reuse the DECISION rather than
    /// re-derive it (one policy, two entry points). It must answer
    /// `NSTerminateCancel` on the arm that prompts — answering `NSTerminateNow`
    /// and prompting anyway would let AppKit tear the app down with the question
    /// still on screen, which is the exact silent discard this hook exists to
    /// stop. And a failure to install must be REPORTED and survivable: the
    /// method is then simply absent, so the app still quits, and the caller —
    /// not the installer — is what turns the `Err` into the one stderr line.
    #[cfg(target_os = "macos")]
    #[test]
    fn the_os_quit_hook_asks_the_same_question_and_stands_down_while_it_asks() {
        let hook = include_str!("terminate.rs");
        assert!(
            hook.contains("quit_decision_for(&app.state::<Windows>())"),
            "the hook must reuse the shared quit decision, not re-derive one"
        );
        // Comment lines are exempt: the module docs have to NAME `app.exit(0)`
        // to explain why the confirmed quit does not come back through here.
        let exits_itself = hook
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .any(|line| line.contains("app.exit("));
        assert!(
            !exits_itself,
            "the hook answers AppKit; only the confirmed prompt exits"
        );

        let decide = hook.split("fn decide").nth(1).expect("the decision fn");
        let proceed = decide.find("NS_TERMINATE_NOW").expect("a Proceed answer");
        let ask = decide.find("confirm_then_quit(").expect("a prompt");
        let stand_down = decide
            .find("NS_TERMINATE_CANCEL")
            .expect("a Confirm answer");
        assert!(
            proceed < ask && ask < stand_down,
            "Proceed answers NOW; the arm that prompts must answer CANCEL"
        );

        let install = hook
            .split("pub(crate) fn install")
            .nth(1)
            .expect("the installer");
        let install = &install[..install.find("fn should_terminate").unwrap_or(install.len())];
        assert!(
            install.contains("class_getInstanceMethod"),
            "an implementation that is already there must win, not be replaced"
        );
        assert!(
            !install.contains("unwrap()") && !install.contains("expect("),
            "every install failure is an Err the caller reports, never a panic"
        );

        // The caller's half of that contract.
        let source = include_str!("lib.rs");
        let call = source
            .split("terminate::install(")
            .nth(1)
            .expect("setup must install the hook");
        let preceding = &source[..source.find("terminate::install(").unwrap()];
        assert!(
            preceding.ends_with("if let Err(e) = "),
            "an install failure must be reported, not dropped"
        );
        assert!(
            call.contains("eprintln!"),
            "…and reported on stderr, saying what stops working"
        );
    }

    /// The macOS copy gate's input monitor goes in from `setup`, with a failure
    /// reported rather than dropped, and comes off at exit.
    #[test]
    fn the_copy_gates_input_monitor_is_installed_in_setup_and_removed_at_exit() {
        let source = include_str!("lib.rs");
        let setup = source.split(".setup(move |app| {").nth(1).expect("setup");
        let install = setup.find("if let Err(e) = clipboard::install_input_monitor() {").expect("installed, its failure reported");
        assert!(setup[install..install + 200].contains("eprintln!"), "reported on stderr");
        let exit = source.split("fn finish_app_exit(app: &AppHandle) {").nth(1).expect("finish_app_exit");
        let exit = &exit[..exit.find("
}
").expect("finish_app_exit ends")];
        assert!(exit.contains("clipboard::remove_input_monitor();"), "removed at exit");
    }

    /// The flag is per window: window 1 being dirty must not block window 2's
    /// close, which is exactly the confusion an app-global flag would cause.
    #[test]
    fn the_unsaved_flag_is_per_window() {
        let windows = Windows::default();
        let first = window_state(&windows, MAIN_WINDOW_LABEL);
        let second = window_state(&windows, "db-0");

        *first.unsaved.lock().unwrap() = UnsavedState { databases: 3 };
        assert_eq!(
            close_decision(*first.unsaved.lock().unwrap()),
            CloseDecision::Confirm { databases: 3 }
        );
        assert_eq!(
            close_decision(*second.unsaved.lock().unwrap()),
            CloseDecision::Proceed,
            "a dirty window must not block a clean one's close"
        );
        // Quit, however, sees both.
        assert_eq!(
            quit_decision(&[
                *first.unsaved.lock().unwrap(),
                *second.unsaved.lock().unwrap()
            ]),
            CloseDecision::Confirm { databases: 3 }
        );
    }

    /// The command normalises what the page pushed. `has_unsaved` and the count
    /// are two values that can disagree, and the dangerous disagreement is
    /// "unsaved, but zero of them" — read naively that means never prompt.
    #[test]
    fn a_pushed_unsaved_state_that_disagrees_with_itself_still_prompts() {
        let windows = Windows::default();
        let state = window_state(&windows, MAIN_WINDOW_LABEL);
        // Through the SHIPPING reconciliation, not a copy of it in the test —
        // the command is a one-line wrapper over `normalise_unsaved`, so this is
        // the whole of what a push does.
        let push = |has_unsaved: bool, count: u32| {
            *state.unsaved.lock().unwrap() = normalise_unsaved(has_unsaved, count);
            close_decision(*state.unsaved.lock().unwrap())
        };
        assert_eq!(push(true, 2), CloseDecision::Confirm { databases: 2 });
        assert_eq!(
            push(true, 0),
            CloseDecision::Confirm { databases: 1 },
            "unsaved-but-zero must fail closed into a prompt"
        );
        // Clearing is the page's to do, and it must actually clear.
        assert_eq!(push(false, 0), CloseDecision::Proceed);
        assert_eq!(
            push(false, 9),
            CloseDecision::Proceed,
            "a stale count with nothing unsaved must not nag forever"
        );
    }

    /// Two orderings that are invisible to the unit tests above but decide
    /// whether the prompt actually protects anything, so they are pinned at the
    /// source: the close handler must `prevent_close` BEFORE showing the dialog
    /// (otherwise the window is gone while the question is still on screen), and
    /// the confirm must re-close with `destroy` (a `close` would re-enter
    /// `CloseRequested` and ask forever).
    #[test]
    fn the_close_prompt_prevents_first_and_destroys_on_confirm() {
        let source = include_str!("lib.rs");
        let arm = source
            .split("tauri::WindowEvent::CloseRequested { api, .. }")
            .nth(1)
            .expect("the CloseRequested arm");
        let arm = &arm[..arm.find("tauri::WindowEvent::Destroyed").unwrap_or(arm.len())];
        let prevent = arm.find("api.prevent_close()").expect("must prevent the close");
        let ask = arm.find("confirm_then_close").expect("must ask");
        assert!(prevent < ask, "prevent_close must come before the dialog");

        let confirm = source
            .split("fn confirm_then_close")
            .nth(1)
            .expect("confirm_then_close");
        let confirm = &confirm[..confirm.find("fn confirm_then_quit").unwrap_or(confirm.len())];
        assert!(
            confirm.contains("window.destroy()"),
            "the confirmed close must destroy, not re-enter CloseRequested"
        );
        assert!(
            !confirm.contains("window.close()"),
            "close() would re-emit CloseRequested and ask forever"
        );
        // And quit must not go back to the unpreventable predefined item. The
        // needle is assembled, and shaped like a CALL (trailing paren), so that
        // the prose here and in `build_menu` — which has to name the thing to
        // explain why it is gone — is not itself a hit.
        let predefined_quit = format!("PredefinedMenuItem::{}(", "quit");
        assert!(
            !source.contains(&predefined_quit),
            "predefined quit sends terminate:, which cannot be prevented — see build_menu"
        );
        assert!(source.contains("\"quit-app\""), "quit must route through our own item");
    }

    /// Exactly one unsaved-changes quit prompt, app-wide.
    ///
    /// Two routes reach `confirm_then_quit` — the ⌘Q menu item and the macOS
    /// `applicationShouldTerminate:` hook — and the OS one answers
    /// `NSTerminateCancel` immediately rather than holding the terminate open,
    /// so a second quit request arriving while the first question is still on
    /// screen is the ordinary case, not an exotic one: Dock ▸ Quit twice, ⌘Q
    /// and then a logout, an `osascript … quit` on a machine that is already
    /// asking. With no claim, each request spawns its own blocking dialog and
    /// the ANSWERS then race — Cancel on one and Quit Anyway on the other quits
    /// an app the user just told to stay, and two confirms call `app.exit(0)`
    /// twice. Cancelling must also CLEAR the claim, or the first cancel would
    /// be the last question the app ever asks.
    #[test]
    fn only_one_unsaved_quit_prompt_is_ever_in_flight() {
        // A private flag, not the shipping `QUIT_PROMPT`: the guard is
        // process-wide by design, and a test that claimed the real one would
        // race every other test in this binary.
        static IN_FLIGHT: AtomicBool = AtomicBool::new(false);

        let asking = QuitPrompt::begin(&IN_FLIGHT).expect("the first quit request gets to ask");
        assert!(
            QuitPrompt::begin(&IN_FLIGHT).is_none(),
            "a quit request arriving while the question is up must not open a second dialog"
        );
        assert!(
            QuitPrompt::begin(&IN_FLIGHT).is_none(),
            "…and neither must the third"
        );

        // The dialog returned — whichever button it was.
        drop(asking);
        let asking = QuitPrompt::begin(&IN_FLIGHT)
            .expect("a cancelled quit must leave the app able to ask again");
        assert!(
            QuitPrompt::begin(&IN_FLIGHT).is_none(),
            "…and the fresh claim excludes just as the first one did"
        );
        drop(asking);
        assert!(
            QuitPrompt::begin(&IN_FLIGHT).is_some(),
            "the claim must clear every time, not once"
        );
    }

    /// Both askers name the window the question is on before they ask, and a file handed over by another
    /// start brings that window to the front, not the file's, which would cover the question.
    #[test]
    fn a_file_handed_over_does_not_cover_the_question_about_every_window() {
        for (source, asker) in [(include_str!("lib.rs"), "fn confirm_then_quit("), (include_str!("updater.rs"), "fn agreed_to_close(")] {
            let body = source.split(asker).nth(1).unwrap();
            let body = &body[..body.find("\n}\n").unwrap()];
            assert!(body.find("*QUIT_ASKED_ON").unwrap() < body.find("agrees_to_discard(").unwrap(), "{asker}");
        }
        let front = include_str!("lib.rs").split("fn bring_to_front(").nth(1).unwrap();
        assert!(front.find("quit_asked_on()").unwrap() < front.find("get_webview_window(").unwrap());
    }

    /// …and the shipping path has to take that claim in the one order that
    /// makes it a guard.
    ///
    /// BEFORE the spawn: both callers run on the main thread, so claiming
    /// inside the dialog thread would leave exactly the window this exists to
    /// close. AFTER `blocking_show` returns and BEFORE `app.exit(0)`: the
    /// release has to cover BOTH buttons (a release only on the Cancel arm
    /// leaves a confirmed-then-somehow-still-alive app mute), and the exit is
    /// the one call after which nothing here is guaranteed to run again.
    #[test]
    fn the_quit_prompt_is_claimed_before_the_dialog_thread_and_released_when_it_returns() {
        let source = include_str!("lib.rs");
        let body = source
            .split("fn confirm_then_quit")
            .nth(1)
            .expect("confirm_then_quit");
        let body = &body[..body.find("\n}\n").unwrap_or(body.len())];
        // Comment lines are stripped first: the prose here has to be free to
        // NAME `app.exit(0)` while explaining why the release comes before it,
        // and a needle that a comment can satisfy is not pinning anything.
        let body: String = body
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n");
        let body = body.as_str();

        let claim = body
            .find("QuitPrompt::begin(")
            .expect("the quit prompt must claim the single in-flight slot");
        let spawn = body
            .find("thread::spawn")
            .expect("the dialog still runs off the main thread");
        let shown = body
            .find("agrees_to_discard(")
            .expect("the question, which blocks, is what the claim covers");
        let released = body
            .find("drop(asking)")
            .expect("the claim must be released when the dialog returns");
        let exit = body.find("app.exit(").expect("a confirm still exits");

        assert!(
            claim < spawn,
            "the claim must be taken before the thread, or two requests both spawn"
        );
        assert!(
            shown < released && released < exit,
            "release when the dialog returns, on both buttons, and before the exit"
        );
    }

    /// Unsaved work goes only by a press of the button that says so. That button is never
    /// the first one, which Return presses.
    #[cfg(not(target_os = "linux"))]
    #[test]
    fn only_the_button_that_says_so_discards_unsaved_work() {
        use rfd::{MessageButtons, MessageDialogResult as Answer};
        for discard in ["Close Anyway", "Quit Anyway"] {
            let MessageButtons::OkCancelCustom(first, second) = discard_buttons(discard) else {
                panic!("the question has two buttons with names of their own");
            };
            assert_eq!((first.as_str(), second.as_str()), ("Cancel", discard));
            assert!(is_discard(&Answer::Custom(second), discard));
            for kept in [Answer::Custom(first), Answer::Cancel, Answer::Ok, Answer::Yes, Answer::No] {
                assert!(!is_discard(&kept, discard), "{kept:?} discarded unsaved work");
            }
        }
    }

    /// On Linux the unsaved-changes question is the shell's own dialog on every route: rfd's
    /// GTK backend gives one answer for the second button and for Escape.
    #[test]
    fn the_linux_unsaved_question_never_asks_rfd() {
        let source = include_str!("lib.rs");
        let body = source.split("fn agrees_to_discard(").nth(1).expect("agrees_to_discard");
        let body = &body[..body.find("\n}\n").expect("end of function")];
        let (linux, others) = body.split_once("#[cfg(not(target_os = \"linux\"))]").expect("a route of its own for Linux");
        assert!(linux.contains("#[cfg(target_os = \"linux\")]") && !linux.contains("rfd::"), "{linux}");
        assert!(linux.contains("ask(window)") && linux.contains("ask(None)"), "attached first, then as a window of its own");
        assert!(others.contains("rfd::AsyncMessageDialog::new("));
    }

    /// Both unsaved-changes prompts are sheets on a window. Unattached, rfd
    /// hands the alert to UserNotificationCenter: the keyboard never reaches
    /// it (Return and Escape go to the app), the first click only focuses it,
    /// and it stays on screen after the app is gone. Measured on macOS 26 in
    /// the 2026-11-25 QA; a GUI run is the only place that shows, so the
    /// shipping bodies are pinned here.
    #[test]
    fn the_unsaved_prompts_are_sheets_on_a_window() {
        let source = include_str!("lib.rs");
        let body_of = |name: &str| -> String {
            let body = source.split(name).nth(1).unwrap_or_else(|| panic!("{name} is gone"));
            body[..body.find("\n}\n").unwrap_or(body.len())]
                .lines()
                .filter(|line| !line.trim_start().starts_with("//"))
                .collect::<Vec<_>>()
                .join("\n")
        };
        for (name, window) in [
            ("fn confirm_then_close", "agrees_to_discard(window.app_handle(), Some(&window),"),
            ("fn confirm_then_quit", "agrees_to_discard(&app, attached.as_ref(),"),
        ] {
            assert!(body_of(name).contains(window), "{name}: the prompt is not attached to a window");
        }
        let asks = body_of("fn agrees_to_discard");
        let parent = asks.find(".set_parent(window)").expect("the prompt is attached to its window");
        let shown = asks.find("dialog.show()").expect("the prompt is still shown");
        assert!(parent < shown, "the window must be set before the prompt is shown");
        let quit = source.split("fn confirm_then_quit").nth(1).expect("confirm_then_quit");
        let quit = &quit[..quit.find("\n}\n").unwrap_or(quit.len())];
        assert!(
            quit.contains("bring_forward(window)"),
            "an OS quit arrives while another app may be in front: its window comes forward to ask"
        );
        let forward = source.split("fn bring_forward").nth(1).expect("bring_forward");
        let forward = &forward[..forward.find("\n}\n").unwrap_or(forward.len())];
        let restore = forward.find("is_minimized()").expect("the restore is waited for");
        let focus = forward.find("set_focus()").expect("then the window is focused");
        assert!(restore < focus, "tao ignores set_focus on a minimized window: restore first");
    }

    // -- Adversarial probes of the webview-facing surface -------------------

    /// The allowlist is an exact-path set and the webview supplies the string,
    /// so what counts as "the same path" is `Path`'s COMPONENT-wise equality,
    /// not string equality. That admits every spelling that names the same
    /// file (`//`, `/./`, a trailing separator — `Components` collapses them,
    /// and `Hash for Path` agrees, which is what makes the `HashSet` lookup
    /// sound) and refuses everything that could name a DIFFERENT one: `..` is
    /// never normalised away, and a case variant fails closed even though
    /// macOS's case-insensitive volumes would happily open it.
    #[test]
    fn allowlist_matching_admits_only_spellings_of_the_same_file() {
        let allowlist = SessionAllowlist::default();
        allowlist.add_picked(PathBuf::from("/Users/u/db/app.sqlite"));

        for same in [
            "/Users/u/db/app.sqlite",
            "/Users//u/db/app.sqlite",
            "/Users/u/./db/app.sqlite",
            "/Users/u/db/app.sqlite/",
        ] {
            assert!(
                assert_allowlisted(&allowlist, Path::new(same)).is_ok(),
                "must admit the same file spelled {same:?}"
            );
        }

        for other in [
            "/Users/u/db/../db/app.sqlite",
            "/Users/u/db/../../../etc/passwd",
            "/users/u/db/app.sqlite",
            "/Users/u/db/app.sqlite\u{0}",
            "/Users/u/db/app.sqlite.bak",
            "/Users/u/db",
            "app.sqlite",
            "",
        ] {
            assert!(
                assert_allowlisted(&allowlist, Path::new(other)).is_err(),
                "must refuse {other:?}"
            );
        }
    }

    /// The percent-decoded `x-target-path` header is the webview's only say in
    /// where `save_database` lands. Decoding happens BEFORE the allowlist
    /// check, so an escaped separator or a `%00` cannot smuggle a different
    /// file past it — the decoded value is compared whole.
    #[test]
    fn a_percent_encoded_target_path_cannot_smuggle_a_different_file() {
        let allowlist = SessionAllowlist::default();
        allowlist.add_picked(PathBuf::from("/Users/u/db/app.sqlite"));

        for hostile in [
            "%2Fetc%2Fpasswd",
            "/Users/u/db/app.sqlite%00/../../../etc/passwd",
            "/Users/u/db/app.sqlite%2F..%2Fevil.db",
            "/Users/u/db/app.sqlite%00",
        ] {
            let decoded = urlencoding_decode(hostile).expect("decodes");
            assert!(
                assert_allowlisted(&allowlist, Path::new(&decoded)).is_err(),
                "{hostile} decoded to {decoded:?} and was admitted"
            );
        }

        // The legitimate case still round-trips to the picked path.
        let decoded = urlencoding_decode("/Users/u/db/app%20name.sqlite").unwrap();
        assert_eq!(decoded, "/Users/u/db/app name.sqlite");
    }

    /// Every shell-owned store is written through `write_atomically`, whose
    /// final step is a `rename` — which REPLACES a symlink at the final
    /// component rather than following it. A local attacker who plants a link
    /// at `recents.json` / `window-state.json` therefore cannot turn the
    /// shell's own housekeeping writes into an arbitrary-file overwrite.
    #[cfg(unix)]
    #[test]
    fn a_symlinked_store_file_is_replaced_never_written_through() {
        use std::os::unix::fs::symlink;

        let dir = scratch_dir("store-symlink");
        let victim = dir.join("victim.txt");
        fs::write(&victim, b"victim contents").unwrap();

        let recents = dir.join("recents.json");
        symlink(&victim, &recents).unwrap();
        let writer = StateWriter::default();
        let list = recents_content(&[PathBuf::from("/tmp/a.db")]).unwrap();
        writer.queue("recents", recents.clone(), list);
        writer.wait_until_written();
        assert_eq!(fs::read(&victim).unwrap(), b"victim contents");
        assert!(fs::symlink_metadata(&recents).unwrap().file_type().is_file());
        assert_eq!(load_recents_from(&recents), vec![PathBuf::from("/tmp/a.db")]);

        let state = dir.join("window-state.json");
        symlink(&victim, &state).unwrap();
        writer.queue("zoom", state.clone(), window_state_content(1.5).unwrap());
        writer.wait_until_written();
        assert_eq!(fs::read(&victim).unwrap(), b"victim contents");
        assert!(fs::symlink_metadata(&state).unwrap().file_type().is_file());
        assert!((load_window_state_from(&state) - 1.5).abs() < 1e-9);

        let settings = dir.join("settings.json");
        symlink(&victim, &settings).unwrap();
        write_atomically(&settings, br#"{"theme":"nord"}"#).unwrap();
        assert_eq!(fs::read(&victim).unwrap(), b"victim contents");
        assert_eq!(
            parse_settings(&fs::read(&settings).unwrap()),
            serde_json::json!({"theme": "nord"})
        );

        fs::remove_dir_all(&dir).unwrap();
    }

    /// A store path that cannot be written (here: something else already
    /// occupies it as a DIRECTORY) must fail the save LOUDLY, leave no temp
    /// file behind, and still read back as the safe default — the loaders are
    /// total by contract, the savers are not.
    #[test]
    fn an_unwritable_store_path_fails_the_save_and_still_reads_as_default() {
        let dir = scratch_dir("store-unwritable");

        let recents = dir.join("recents.json");
        fs::create_dir(&recents).unwrap();
        assert!(state_writer::write_if_changed(&recents, &recents_content(&[PathBuf::from("/tmp/a.db")]).unwrap()).is_err());
        assert!(load_recents_from(&recents).is_empty());

        let state = dir.join("window-state.json");
        fs::create_dir(&state).unwrap();
        assert!(state_writer::write_if_changed(&state, &window_state_content(2.0).unwrap()).is_err());
        assert_eq!(load_window_state_from(&state), ZOOM_DEFAULT);

        let settings = dir.join("settings.json");
        fs::create_dir(&settings).unwrap();
        assert!(write_atomically(&settings, b"{}").is_err());

        // The failed writes cleaned up after themselves.
        let leftovers: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().contains("tmp"))
            .collect();
        assert!(leftovers.is_empty(), "{leftovers:?}");

        fs::remove_dir_all(&dir).unwrap();
    }

    /// `parse_settings` runs on the boot path over a file a local attacker can
    /// write, and `load_settings` is deliberately infallible so the viewer's
    /// unguarded `await` can only resolve. Pathological NESTING therefore has
    /// to be refused by the parser (serde_json's recursion limit) rather than
    /// overflowing the stack: a crash here is a boot denial, not a bad setting.
    #[test]
    fn pathological_settings_nesting_degrades_to_defaults_without_overflowing() {
        let deep = format!("{}{}", "[".repeat(200_000), "]".repeat(200_000));
        assert_eq!(parse_settings(deep.as_bytes()), serde_json::json!({}));
        let deep_object = format!(
            "{}{}{}",
            r#"{"a":"#.repeat(200_000),
            "1",
            "}".repeat(200_000)
        );
        assert_eq!(parse_settings(deep_object.as_bytes()), serde_json::json!({}));
    }

    /// Every count is pushed by a page through `set_unsaved_state`, so the
    /// decision is `any`, never the total, and no arithmetic a page can steer
    /// reaches it: two windows reporting 2^31 each sum to exactly 2^32, which
    /// panics with overflow checks on and wraps to zero with them off (the
    /// release profile `tauri build` ships).
    #[test]
    fn quit_never_skips_the_prompt_for_hostile_unsaved_counts() {
        let halves = [
            UnsavedState {
                databases: 1 << 31,
            },
            UnsavedState {
                databases: 1 << 31,
            },
        ];
        // Neither a panic (overflow checks on) nor a wrap to Proceed
        // (overflow checks off): the pair that used to be exactly 2^32 asks.
        assert!(matches!(
            quit_decision(&halves),
            CloseDecision::Confirm { .. }
        ));

        // The saturating total is only ever the number in the sentence, and
        // it stays a number a human can read.
        let maxed = [
            UnsavedState { databases: u32::MAX },
            UnsavedState { databases: u32::MAX },
        ];
        assert_eq!(
            quit_decision(&maxed),
            CloseDecision::Confirm {
                databases: u32::MAX
            }
        );

        // One window reporting work is enough, however many report none.
        let mut mixed = vec![UnsavedState::default(); 40];
        mixed.push(UnsavedState { databases: 3 });
        assert_eq!(
            quit_decision(&mixed),
            CloseDecision::Confirm { databases: 3 }
        );

        // And the all-clear still proceeds — the fix must not make ⌘Q always ask.
        assert_eq!(quit_decision(&[UnsavedState::default(); 4]), CloseDecision::Proceed);
        assert_eq!(quit_decision(&[]), CloseDecision::Proceed);

        // The count the page pushes is clamped on the way in, so the prompt
        // can never be built from an absurd number in the first place.
        assert_eq!(
            normalise_unsaved(true, u32::MAX),
            UnsavedState {
                databases: MAX_REPORTED_UNSAVED
            }
        );
        assert_eq!(normalise_unsaved(true, 7), UnsavedState { databases: 7 });
    }

    // -- Dispatch, non-regular files, cross-window writers --------------------

    /// Where command bodies run, as an invariant rather than one measurement.
    ///
    /// `#[tauri::command(async)]` on a SYNC body is the trap: it reads like
    /// "off the main thread, therefore safe" and in fact means "on a worker of
    /// a shared pool sized by the user's CPU count". Sync commands are the
    /// other trap: they run on the MAIN thread. Every command whose body can
    /// block must therefore hand that body to `crate::blocking` (the blocking
    /// pool) or, for the one unbounded wait, await it.
    ///
    /// Source-level because this is a property of the DISPATCH ANNOTATIONS,
    /// which nothing else can observe from inside the process.
    #[test]
    fn no_command_body_blocks_the_main_thread_or_a_shared_runtime_worker() {
        for (file, source) in [
            ("lib.rs", include_str!("lib.rs")),
            ("native.rs", include_str!("native.rs")),
            ("clipboard.rs", include_str!("clipboard.rs")),
            ("qa_ipc_bench.rs", include_str!("qa_ipc_bench.rs")),
        ] {
            // The needle is assembled, and matched only where an ATTRIBUTE
            // can start: written out literally and searched for anywhere it
            // would match this test — and the doc comments that explain the
            // trap — and so fail forever.
            let trap = format!("#[tauri::command({})]", "async");
            let offender = source.lines().find(|l| l.trim_start().starts_with(&trap));
            assert!(
                offender.is_none(),
                "{file}: (async) on a sync body occupies a shared runtime worker for the \
                 whole body; make it an `async fn` that uses crate::blocking instead"
            );
        }

        // The commands that MAY stay sync: each one is a bounded state update, and
        // `viewer_ready` must stay on the main thread because it reaches `set_menu`.
        // `save_settings` alone writes a file there (see its comment). Everything
        // else must be `async fn`.
        let allowed_sync = [
            "fn load_settings",
            "fn save_settings",
            "fn set_title",
            "fn adjust_zoom",
            "fn set_unsaved_state",
            "fn opens_waiting",
            "fn viewer_ready",
        ];
        // Assembled and matched as a whole LINE, for the same reason as the
        // needle above.
        let attribute = format!("#[tauri::{}]", "command");
        let mut seen = 0;
        // The measurement build's own commands (`qa_ipc_bench`), counted apart
        // from the shipped surface: they are held to the same dispatch rule
        // because their round trip is what stands in for `native_call`'s.
        let mut bench = 0;
        for (file, source) in [
            ("lib.rs", include_str!("lib.rs")),
            ("native.rs", include_str!("native.rs")),
            ("clipboard.rs", include_str!("clipboard.rs")),
            ("qa_ipc_bench.rs", include_str!("qa_ipc_bench.rs")),
        ] {
            let lines: Vec<&str> = source.lines().collect();
            for (i, line) in lines.iter().enumerate() {
                if line.trim_start() != attribute {
                    continue;
                }
                if file == "qa_ipc_bench.rs" {
                    bench += 1;
                } else {
                    seen += 1;
                }
                let signature = lines[i + 1..]
                    .iter()
                    .find(|l| l.contains("fn "))
                    .copied()
                    .expect("a command attribute is followed by its fn");
                if allowed_sync.iter().any(|s| signature.contains(s)) {
                    continue;
                }
                assert!(
                    signature.contains("async fn"),
                    "{file}:{}: {signature} must be an `async fn` (see crate::blocking)",
                    i + 2
                );
            }
        }
        // Every command in `generate_handler!` is accounted for; a new one
        // added without an annotation would drop this count.
        assert_eq!(seen, 25, "the command surface changed size");
        assert_eq!(bench, 3, "the bench build's command surface changed size");

        // …and the file-I/O commands, the import read included.
        let source = include_str!("lib.rs");
        for command in [
            "async fn read_database_bytes",
            "async fn database_unchanged",
            "async fn database_writable",
            "async fn save_database",
            "async fn read_import_text",
        ] {
            let body = source.split(command).nth(1).expect(command);
            let body = &body[..body.len().min(1600)];
            assert!(
                body.contains("crate::blocking("),
                "{command} must not do its file I/O inline"
            );
        }
        // native_rpc awaits instead — it is the only unbounded wait.
        let rpc = include_str!("native.rs")
            .split("pub(crate) async fn native_rpc")
            .nth(1)
            .expect("native_rpc");
        let rpc = &rpc[..rpc.len().min(600)];
        assert!(rpc.contains("rpc_awaited"), "native_rpc must await, not block");
        // native_read_page awaits its answer too, and hands its gate and both
        // identity stats to the blocking pool.
        let source = include_str!("native.rs");
        let page = source.split("pub(crate) async fn native_read_page").nth(1).expect("native_read_page");
        assert!(page[..page.len().min(600)].contains("page_awaited"), "native_read_page must await, not block");
        // native_stop_console awaits its bounded answer: no thread parks on it.
        let stop = source.split("pub(crate) async fn native_stop_console").nth(1).expect("native_stop_console");
        assert!(stop[..stop.len().min(600)].contains("stop_console_awaited"), "native_stop_console must await, not block");
        let body = source.split("async fn stop_console_awaited").nth(1).expect("stop_console_awaited");
        let body = &body[..body.find("\n}\n").expect("stop_console_awaited ends")];
        assert!(body.contains("tokio::time::timeout(timeout, rx).await"), "the stop's answer is awaited, bounded");
        assert!(!body.contains("crate::blocking(") && !body.contains("recv_timeout"), "nothing in the stop blocks a thread");
        let body = source.split("async fn page_awaited").nth(1).expect("page_awaited");
        let body = &body[..body.find("\n}\n").expect("page_awaited ends")];
        assert_eq!(body.matches("crate::blocking(").count(), 2, "the gate and the identity stats go to the blocking pool");
        assert!(body.contains("tokio::time::timeout(RPC_TIMEOUT, rx).await"), "the answer is awaited, bounded by RPC_TIMEOUT");
        let gate = body.find("gate_page_envelope").expect("gated");
        let before = body.find("assert_file_current").expect("checked before");
        let submit = body.find("submit_awaited_page").expect("submitted");
        assert!(gate < submit && before < submit, "gate and identity before the sidecar sees it");
        assert!(body.rfind("assert_file_current").expect("checked after") > submit, "identity after the answer");

        // copy_ticket gates on the main thread and issues the ticket only after
        // the gate; write_copy redeems it on the main thread before it reads the
        // body, builds the HTML on the blocking pool, answers, and adds the HTML
        // on the main thread from a task of its own; every main-thread hop is
        // awaited on a oneshot, so no thread waits for the main thread, and the
        // answer waits for no clipboard call.
        let source = include_str!("clipboard.rs");
        let body = source
            .split("#[cfg(any(target_os = \"macos\", windows, target_os = \"linux\"))]\nasync fn write_copy_here(")
            .nth(1)
            .expect("the write_copy that adds the HTML");
        let body = &body[..body.find("\n}\n").expect("write_copy_here ends")];
        let gate = body.find("redeem_ticket(").expect("its ticket redeemed");
        let read = body.find("request.body()").expect("the body is read");
        let build = body.find("crate::blocking(").expect("built on the blocking pool");
        let task = body.find("tauri::async_runtime::spawn(async move {").expect("the add runs on a task of its own");
        let add = body.find("platform::add_html(").expect("added");
        assert!(gate < read && read < build && build < task && task < add, "gate, read, build, then the add's task");
        assert!(body.ends_with("    });\n    Ok(true)"), "answered without waiting for the add: {body}");
        assert_eq!(body.matches("on_main_thread(&app, move ||").count(), 1, "the gate");
        assert_eq!(body.matches("on_main_thread(&main, move ||").count(), 1, "the add");
        // Focus is read with the ticket and the change mark, not at the add: the
        // user may be in the spreadsheet by then, and the mark and the text say
        // whether the clipboard still holds this copy.
        assert!(body[..read].contains("platform::window_focused("), "focus at the redeem");
        assert!(!body[task..].contains("window_focused("), "no focus asked at the add: {body}");
        assert!(!body.contains("recv("), "nothing in write_copy blocks a thread");
        assert!(!body.contains("copy_gate(") && !body.contains("take_input("), "the gate is the ticket's");
        let ticket = source
            .split("#[cfg(any(target_os = \"macos\", windows, target_os = \"linux\"))]\nasync fn copy_ticket_here(")
            .nth(1)
            .expect("the copy_ticket that gates");
        let ticket = &ticket[..ticket.find("\n}\n").expect("copy_ticket_here ends")];
        assert_eq!(ticket.matches("on_main_thread(&app, move ||").count(), 1, "{ticket}");
        let focus = ticket.find("platform::window_focused(").expect("focus");
        let gate = ticket.find("copy_gate(focused, || platform::take_input(&window))?").expect("gated, one an input");
        let issue = ticket.find("issue_ticket(").expect("issued");
        assert!(focus < gate && gate < issue, "issued only after the gate passes: {ticket}");
        assert!(!ticket.contains("recv("), "nothing in copy_ticket blocks a thread");
        let hop = source.split("async fn on_main_thread").nth(1).expect("on_main_thread");
        let hop = &hop[..hop.find("\n}\n").expect("on_main_thread ends")];
        assert!(hop.contains("app.run_on_main_thread(") && hop.contains("rx.await"), "{hop}");
        assert!(!hop.contains("recv(") && !hop.contains("blocking_recv"), "the answer is awaited");
    }

    /// bridge.js offers copyTicket and writeCopy on every platform: the first
    /// asks for a ticket with nothing, the second hands the shell the copy body
    /// as the raw request body and the ticket's number in its header.
    #[test]
    fn the_bridge_calls_copy_ticket_and_write_copy_by_name() {
        let bridge = include_str!("../bridge.js");
        assert!(
            bridge.contains(
                "    async copyTicket() {\n      \
                 const number = await invoke('copy_ticket');"
            ),
            "{bridge}"
        );
        assert!(
            bridge.contains(
                "    async writeCopy(bytes, ticket) {\n      \
                 return (await invoke('write_copy', bytes, { headers: { 'x-copy-ticket': String(ticket) } })) === true;"
            ),
            "{bridge}"
        );
        assert_eq!(bridge.matches("copy_ticket").count(), 1, "one call site");
        assert_eq!(bridge.matches("write_copy").count(), 1, "one call site");
        assert!(include_str!("clipboard.rs").contains("const TICKET_HEADER: &str = \"x-copy-ticket\";"));
    }

    /// bridge.js reaches the page route by name, with the dbId and the
    /// envelope and nothing else.
    #[test]
    fn the_bridge_asks_whether_a_database_is_unchanged_by_name() {
        let bridge = include_str!("../bridge.js");
        assert!(bridge.contains("invoke('database_unchanged', {\n        path,"), "{bridge}");
    }

    #[test]
    fn the_bridge_asks_whether_a_database_is_writable_by_name() {
        let bridge = include_str!("../bridge.js");
        assert!(bridge.contains("invoke('database_writable', { path })"), "{bridge}");
    }

    #[test]
    fn the_bridge_calls_the_page_command_by_name() {
        let bridge = include_str!("../bridge.js");
        assert!(bridge.contains("invoke('native_read_page', { dbId, envelope: envelopeJson })"), "{bridge}");
        assert_eq!(bridge.matches("native_read_page").count(), 1, "one call site");
    }

    /// bridge.js reaches the console stop by name, with the dbId, the run's
    /// messageId and the flag, and nothing else.
    #[test]
    fn the_bridge_calls_the_console_stop_by_name() {
        let bridge = include_str!("../bridge.js");
        assert!(bridge.contains("invoke('native_stop_console', { dbId, run, force: force === true })"), "{bridge}");
        assert_eq!(bridge.matches("native_stop_console").count(), 1, "one call site");
    }

    /// The in-app bench (`qa_ipc_bench`) is a measurement build: the hidden
    /// window, the pre-granted fixture and the asset overlay it carries must
    /// never reach a user. Three locks, the first one the compiler's: the module
    /// refuses to compile without `debug_assertions`, so no release profile can
    /// carry it; no default feature names it; no workflow builds with it. And
    /// nothing in the shell reaches it except under its own `cfg`.
    #[test]
    fn the_ipc_bench_is_never_in_a_release_build() {
        let module = include_str!("qa_ipc_bench.rs");
        assert!(
            module.contains("#[cfg(not(debug_assertions))]\ncompile_error!("),
            "the bench must refuse a release profile at compile time"
        );
        let manifest = include_str!("../Cargo.toml");
        assert!(manifest.lines().any(|line| line.trim() == "qa-ipc-bench = []"));
        let default = manifest
            .lines()
            .find(|line| line.trim_start().starts_with("default"))
            .unwrap_or("");
        assert!(!default.contains("qa-ipc-bench"), "qa-ipc-bench is a default feature");
        for workflow in [
            include_str!("../../.github/workflows/release.yml"),
            include_str!("../../.github/workflows/ci.yml"),
        ] {
            assert!(!workflow.contains("qa-ipc-bench"), "a workflow enables the qa-ipc-bench feature");
            assert!(!workflow.contains("--all-features"), "a workflow enables every feature");
        }
        let source = include_str!("lib.rs");
        let shell = &source[..source.find("\nmod tests {").expect("the tests module")];
        let lines: Vec<&str> = shell.lines().collect();
        let gate = format!("#[cfg(feature = \"{}\")]", "qa-ipc-bench");
        let mut uses = 0;
        for (i, line) in lines.iter().enumerate() {
            let code = line.trim_start();
            if code.starts_with("//") {
                continue;
            }
            if code.contains("qa_ipc_bench::") || code.starts_with("mod qa_ipc_bench") {
                uses += 1;
                assert_eq!(lines[i - 1].trim(), gate, "lib.rs:{}: {line} is outside the bench's cfg", i + 1);
            }
        }
        assert!(uses >= 5, "the bench's wiring moved; re-check this pin");
    }

    /// `read_database_bytes` never waits on what it opens. A FIFO at an
    /// allowlisted path makes a plain `open(2)` block forever with no timeout
    /// and nothing to interrupt it — on the main thread, the whole app.
    ///
    /// The read opens `O_NONBLOCK` and `fstat`s the DESCRIPTOR, so the
    /// open returns immediately for every file type and the type check
    /// describes exactly the object about to be read.
    ///
    /// Driven on a worker thread with a deadline on purpose: if the fix is
    /// reverted, this test must FAIL rather than wedge the whole suite on an
    /// un-interruptible open.
    #[cfg(unix)]
    #[test]
    fn a_fifo_at_an_allowlisted_path_is_refused_instead_of_blocking_forever() {
        let dir = scratch_dir("fifo-read");
        let fifo = dir.join("swapped.db");
        let c_path = std::ffi::CString::new(fifo.to_str().unwrap()).unwrap();
        // No writer will ever open this FIFO, which is exactly the case where
        // a plain blocking open never returns.
        assert_eq!(unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) }, 0);

        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let probe = fifo.clone();
        std::thread::spawn(move || {
            let _ = done_tx.send(read_regular_file(&probe));
        });
        let outcome = done_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("the read must return; a blocking open would never come back");
        let err = outcome.expect_err("a FIFO is not a database");
        assert!(err.contains("not a regular file"), "{err}");

        // A directory and a real file at the same gate, so the refusal is
        // about the file TYPE and not about FIFOs specifically.
        assert!(read_regular_file(&dir).unwrap_err().contains("not a regular file"));
        let real = dir.join("real.db");
        fs::write(&real, b"SQLite format 3\0").unwrap();
        assert_eq!(read_regular_file(&real).unwrap(), b"SQLite format 3\0");

        fs::remove_dir_all(&dir).unwrap();
    }

    /// The WASM half: the page-side host falls back to the WASM engine
    /// whenever a native open fails — including when it failed because
    /// another window already has the file open — and the WASM engine's save
    /// writes the WHOLE image, so an unguarded fallback would produce exactly
    /// the two-editable-copies pair the refusal was for, with the second save
    /// silently discarding the first window's edits. In a build with no
    /// native artifacts at all, this guard is the ONLY one.
    ///
    /// `read_database_bytes` therefore refuses when another window holds the
    /// file, and never when the calling one does (that case is a refresh, or
    /// a re-open the host dedupes in-page).
    #[test]
    fn a_wasm_read_is_refused_only_while_another_window_holds_the_file() {
        let dir = scratch_dir("cross-window-read");
        let db = dir.join("shared.db");
        fs::write(&db, b"SQLite format 3\0").unwrap();
        let canonical = fs::canonicalize(&db).unwrap();
        let files = OpenFiles::default();

        // Unheld: no owner, so nothing to refuse.
        native::hold_for_read(&files, &db, "main").expect("free");

        // The message the OTHER window's user sees names the file and says
        // what to do; it must not leak the path or the other window's label.
        let refusal = native::refuse_second_opener(&canonical, "main", "db-0");
        assert!(refusal.contains("shared.db"), "{refusal}");
        assert!(refusal.contains("another SQLite Explorer window"), "{refusal}");
        assert!(!refusal.contains("db-0"), "{refusal}");

        // …and that is exactly what the second window gets, through a
        // non-canonical spelling too.
        let err = native::hold_for_read(&files, &dir.join(".").join("shared.db"), "db-0")
            .unwrap_err();
        assert_eq!(err, refusal);

        // Same window reads on: refresh must keep working.
        native::hold_for_read(&files, &db, "main").expect("a refresh is not a second opener");

        // The page reporting the file closed releases it for everyone.
        native::sync_reported(&files, "main", &[]).unwrap();
        native::hold_for_read(&files, &db, "db-0").expect("reopenable elsewhere after a close");

        fs::remove_dir_all(&dir).unwrap();

        // The primitives above are only half the guarantee: the guard has to
        // be WIRED INTO the read, and no unit test can invoke a tauri command
        // (it needs a live AppHandle). Pin the wiring on the source, the same
        // way the close-prompt ordering is pinned.
        let source = include_str!("lib.rs");
        let body = source
            .split("async fn read_database_bytes")
            .nth(1)
            .expect("read_database_bytes");
        let body = &body[..body.find("async fn save_database").unwrap_or(body.len())];
        // Both WebAssembly reads of a database (the bytes, and whether the bytes
        // the page kept are still the file) go through one gate.
        let gate = source.split("fn admit_database_read(").nth(1).expect("admit_database_read");
        let gate = &gate[..gate.find("fn read_database(").expect("read_database follows")];
        let allowlisted = gate
            .find("assert_allowlisted")
            .expect("the allowlist is still layer 1");
        let guard = gate
            .find("admit_wasm_read")
            .expect("the read must pass the app-global cross-window gate");
        let read = gate
            .find("open_database_bounded")
            .expect("the read must go through the regular-file gate");
        assert!(
            allowlisted < guard && guard < read,
            "order: allowlist, then the cross-window guard, then the read"
        );
        let unchanged = source.split("async fn database_unchanged").nth(1).expect("database_unchanged");
        let unchanged = &unchanged[..unchanged.find("fn cannot_be_written").expect("cannot_be_written follows")];
        for (name, command) in [("read_database_bytes", body), ("database_unchanged", unchanged)] {
            assert!(
                command.contains("window.label()"),
                "{name}: the guard must be taken for THIS window, or a refresh refuses itself"
            );
            assert!(
                command.contains("crate::blocking("),
                "{name}: the read must not run on the main thread or on a shared runtime worker"
            );
        }
        assert!(body.contains("read_database("), "the read goes through its gate");
        let still = source.split("fn database_still_read(").nth(1).expect("database_still_read");
        assert!(still[..still.find("async fn database_unchanged").expect("the command follows")].contains("admit_database_read("));
        assert!(unchanged.contains("database_still_read("), "the answer goes through the gate");
    }

    // -- maxFileSize (shell-enforced, both lanes) ---------------------------

    #[test]
    fn the_size_limit_is_unlimited_for_none_and_zero_and_refuses_with_the_configured_sentence() {
        assert_within_size_limit(u64::MAX, None).unwrap();
        assert_within_size_limit(u64::MAX, Some(0)).unwrap();
        assert_within_size_limit(1024 * 1024, Some(1024 * 1024)).unwrap();
        let err = assert_within_size_limit(5 * 1024 * 1024, Some(1024 * 1024)).unwrap_err();
        assert!(err.starts_with("ERR_FILE_TOO_LARGE: "), "{err}");
        assert!(err.contains("File size (5.00 MB) exceeds the maximum allowed size (1.00 MB)"), "{err}");
        assert!(err.contains("Configure 'maxFileSize' in settings.json (0 = unlimited)"), "{err}");
    }

    #[test]
    fn the_bounded_database_read_refuses_before_allocating_and_returns_the_descriptors_generation() {
        let dir = scratch_dir("bounded-read");
        let db = dir.join("big.db");
        fs::write(&db, vec![7u8; 2 * 1024 * 1024]).unwrap(); // 2 MiB
        let err = read_regular_file_bounded(&db, Some(1024 * 1024)).unwrap_err();
        assert!(err.starts_with("ERR_FILE_TOO_LARGE: "), "{err}");
        let (bytes, generation) = read_regular_file_bounded(&db, Some(2 * 1024 * 1024)).unwrap();
        assert_eq!(bytes.len(), 2 * 1024 * 1024);
        assert_eq!(generation, WasmGeneration::of_path(&db).unwrap());
        let (unbounded, _) = read_regular_file_bounded(&db, None).unwrap();
        assert_eq!(unbounded.len(), 2 * 1024 * 1024);
        let (zero_is_unlimited, _) = read_regular_file_bounded(&db, Some(0)).unwrap();
        assert_eq!(zero_is_unlimited.len(), 2 * 1024 * 1024);
        assert!(read_regular_file_bounded(&dir, None).unwrap_err().contains("not a regular file"));
        fs::remove_dir_all(&dir).unwrap();
    }

    // -- WASM stale-image guard ---------------------------------------------

    #[test]
    fn wasm_generation_detects_replacement_even_with_the_same_length_and_mtime() {
        let dir = scratch_dir("wasm-replacement-time");
        let db = dir.join("live.db");
        let replacement = dir.join("replacement.db");
        fs::write(&db, b"original").unwrap();
        let modified = fs::metadata(&db).unwrap().modified().unwrap();
        let original = WasmGeneration::of_path(&db).unwrap();
        fs::write(&replacement, b"replaced").unwrap();
        fs::OpenOptions::new().write(true).open(&replacement).unwrap()
            .set_times(fs::FileTimes::new().set_modified(modified)).unwrap();
        fs::rename(&replacement, &db).unwrap();
        assert_eq!(fs::metadata(&db).unwrap().modified().unwrap(), modified);
        assert_eq!(fs::metadata(&db).unwrap().len(), original.len);
        assert_ne!(WasmGeneration::of_path(&db).unwrap(), original);
        fs::remove_dir_all(dir).unwrap();
    }

    /// Unlike the native identity pin, the WASM generation must move on an
    /// ordinary in-place write too: the engine holds a SNAPSHOT, and writing it
    /// back over a file another writer touched discards that writer's work.
    #[test]
    fn a_wasm_generation_moves_on_any_write_and_is_lost_with_the_file() {
        use std::io::Write;
        let dir = scratch_dir("wasm-generation");
        let db = dir.join("snap.db");
        fs::write(&db, b"SQLite format 3\0").unwrap();
        let read = WasmGeneration::of_path(&db).unwrap();
        assert_eq!(WasmGeneration::of_path(&db).unwrap(), read, "stable while untouched");

        // In place: same inode, different size/mtime — stale for a snapshot.
        let mut file = fs::OpenOptions::new().append(true).open(&db).unwrap();
        file.write_all(b"a page another writer committed").unwrap();
        drop(file);
        assert_ne!(WasmGeneration::of_path(&db).unwrap(), read);

        // Replaced: different inode.
        let after_write = WasmGeneration::of_path(&db).unwrap();
        write_atomically(&db, b"SQLite format 3\0saved").unwrap();
        assert_ne!(WasmGeneration::of_path(&db).unwrap(), after_write);

        // Gone, or not a file: no generation.
        fs::remove_file(&db).unwrap();
        assert!(WasmGeneration::of_path(&db).is_err());
        assert!(WasmGeneration::of_path(&dir).unwrap_err().contains("not a regular file"));
        fs::remove_dir_all(&dir).unwrap();
    }

    /// What a user does to a picked path that is not a link keeps working: a folder on it
    /// renamed in case only (`Data` to `data`) while the database is open, on a volume
    /// that matches names without regard to case (APFS's default, NTFS). The route is
    /// compared by the file it reaches, not by how the volume spells it now.
    #[cfg(unix)]
    #[test]
    fn a_folder_renamed_in_case_only_is_still_the_picked_route() {
        let dir = scratch_dir("case-only-rename");
        let folder = dir.join("CaseX");
        fs::create_dir_all(&folder).unwrap();
        let picked = folder.join("x.db");
        fs::write(&picked, b"SQLite format 3\0picked").unwrap();
        if !dir.join("casex").join("x.db").exists() {
            eprintln!("skipped: {} tells names apart by case", dir.display());
            fs::remove_dir_all(&dir).unwrap();
            return;
        }
        let allowlist = SessionAllowlist::default();
        allowlist_insert_for_tests(&allowlist, picked.clone());
        let files = native::OpenFiles::default();
        let state = WindowState::default();
        let spelled = picked.to_str().unwrap().to_string();
        assert_eq!(read_database(&allowlist, &files, &state, "main", &spelled, None).unwrap(), b"SQLite format 3\0picked");
        fs::rename(&folder, dir.join("tmp-rename")).unwrap();
        fs::rename(dir.join("tmp-rename"), dir.join("casex")).unwrap();
        let read = read_database(&allowlist, &files, &state, "main", &spelled, None);
        assert_eq!(read.as_deref().map_err(String::as_str), Ok(&b"SQLite format 3\0picked"[..]), "the WebAssembly read after a case-only rename");
        let bound = native::resolve_bound_path(&allowlist, &picked);
        assert_eq!(bound, Ok(fs::canonicalize(&picked).unwrap()), "the native open after a case-only rename");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// A folder or the file on a picked path that is swapped for a link AFTER the pick is
    /// not followed by the WebAssembly read, so the picked name never reads another file
    /// through it. The controls keep what a user does today: an ordinary file reads, a path the
    /// user picked THROUGH a link reads its target, and that link retargeted since the
    /// pick reads the new target, as it always did.
    #[cfg(unix)]
    #[test]
    fn a_link_swapped_into_a_picked_path_after_the_pick_is_not_read() {
        use std::os::unix::fs::symlink;
        let dir = scratch_dir("swapped-link");
        let shared = dir.join("shared");
        let sub = shared.join("sub");
        fs::create_dir_all(&sub).unwrap();
        let picked = sub.join("x.db");
        fs::write(&picked, b"SQLite format 3\0picked").unwrap();
        // Another of the user's databases, same name, in a folder only the user reaches.
        let private = dir.join("private");
        fs::create_dir_all(&private).unwrap();
        fs::write(private.join("x.db"), b"SQLite format 3\0private").unwrap();
        let allowlist = SessionAllowlist::default();
        allowlist_insert_for_tests(&allowlist, picked.clone());
        let files = native::OpenFiles::default();
        let state = WindowState::default();
        let spelled = picked.to_str().unwrap().to_string();
        assert_eq!(read_database(&allowlist, &files, &state, "main", &spelled, None).unwrap(), b"SQLite format 3\0picked");

        // A folder on the path renamed away and replaced by a link.
        fs::rename(&sub, shared.join("sub.away")).unwrap();
        symlink(&private, &sub).unwrap();
        let read = read_database(&allowlist, &files, &state, "main", &spelled, None);
        assert!(read.is_err(), "a folder link swapped in after the pick was followed: read {:?}", read.map(|b| String::from_utf8_lossy(&b).into_owned()));
        let err = read.unwrap_err();
        assert!(err.contains("ERR_FILE_LINKED"), "{err}");
        assert!(database_still_read(&allowlist, &files, &state, "main", &spelled, None).unwrap_err().contains("ERR_FILE_LINKED"));

        // The file itself replaced by a link.
        fs::remove_file(&sub).unwrap();
        fs::rename(shared.join("sub.away"), &sub).unwrap();
        fs::rename(&picked, sub.join("x.db.away")).unwrap();
        symlink(private.join("x.db"), &picked).unwrap();
        let read = read_database(&allowlist, &files, &state, "main", &spelled, None);
        assert!(read.is_err(), "a file link swapped in after the pick was followed: read {:?}", read.map(|b| String::from_utf8_lossy(&b).into_owned()));

        // Put back: the picked file reads again, nothing else changed for it.
        fs::remove_file(&picked).unwrap();
        fs::rename(sub.join("x.db.away"), &picked).unwrap();
        assert_eq!(read_database(&allowlist, &files, &state, "main", &spelled, None).unwrap(), b"SQLite format 3\0picked");

        // Controls: a path picked through a link reads its target, and the link
        // retargeted since the pick is followed to the new target, as today.
        let elsewhere = dir.join("elsewhere");
        fs::create_dir_all(&elsewhere).unwrap();
        fs::write(elsewhere.join("y.db"), b"SQLite format 3\0first").unwrap();
        fs::write(elsewhere.join("z.db"), b"SQLite format 3\0second").unwrap();
        let via_link = dir.join("current.db");
        symlink(elsewhere.join("y.db"), &via_link).unwrap();
        let folder_link = dir.join("releases");
        symlink(&elsewhere, &folder_link).unwrap();
        let through_folder = folder_link.join("y.db");
        allowlist_insert_for_tests(&allowlist, via_link.clone());
        allowlist_insert_for_tests(&allowlist, through_folder.clone());
        let via = via_link.to_str().unwrap().to_string();
        let folder = through_folder.to_str().unwrap().to_string();
        assert_eq!(read_database(&allowlist, &files, &state, "other", &via, None).unwrap(), b"SQLite format 3\0first");
        assert_eq!(read_database(&allowlist, &files, &state, "other", &folder, None).unwrap(), b"SQLite format 3\0first");
        fs::remove_file(&via_link).unwrap();
        symlink(elsewhere.join("z.db"), &via_link).unwrap();
        assert_eq!(read_database(&allowlist, &files, &state, "third", &via, None).unwrap(), b"SQLite format 3\0second");
        let renamed = dir.join("elsewhere2");
        fs::rename(&elsewhere, &renamed).unwrap();
        fs::remove_file(&folder_link).unwrap();
        symlink(&renamed, &folder_link).unwrap();
        assert_eq!(read_database(&allowlist, &files, &state, "fourth", &folder, None).unwrap(), b"SQLite format 3\0first");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// The picked file replaced, after the pick, by a file with more than one name, here a
    /// second name of another file: neither engine opens it. A file an ordinary save puts in
    /// place (one name) still opens, and so does a picked file with two names of its own.
    #[cfg(unix)]
    #[test]
    fn a_picked_file_replaced_by_another_files_second_name_is_not_opened() {
        let dir = scratch_dir("relinked");
        let shared = dir.join("shared");
        let private = dir.join("private");
        fs::create_dir_all(&shared).unwrap();
        fs::create_dir_all(&private).unwrap();
        let picked = shared.join("x.db");
        let other = private.join("ledger.db");
        fs::write(&picked, b"SQLite format 3\0picked").unwrap();
        fs::write(&other, b"SQLite format 3\0other").unwrap();
        let allowlist = SessionAllowlist::default();
        allowlist.add_picked(picked.clone());
        let files = native::OpenFiles::default();
        let state = WindowState::default();
        let spelled = picked.to_str().unwrap().to_string();
        let admit = |allowlist: &SessionAllowlist, path: &Path| {
            let bound = native::resolve_bound_path(allowlist, path)?;
            native::admit_file(&bound, None, allowlist.picked_file(path)).map(|admitted| admitted.identity)
        };
        assert_eq!(read_database(&allowlist, &files, &state, "main", &spelled, None).unwrap(), b"SQLite format 3\0picked");
        assert_eq!(admit(&allowlist, &picked), native::FileIdentity::of(&picked));

        fs::hard_link(&other, shared.join("x.db.new")).unwrap();
        fs::rename(shared.join("x.db.new"), &picked).unwrap();
        let read = read_database(&allowlist, &files, &state, "main", &spelled, None);
        assert!(read.is_err(), "the other file's second name was read: {:?}", read.map(|b| String::from_utf8_lossy(&b).into_owned()));
        assert!(read.unwrap_err().contains("ERR_FILE_LINKED"));
        let pinned = admit(&allowlist, &picked);
        assert!(pinned.as_ref().is_err_and(|e| e.contains("ERR_FILE_LINKED")), "the native engine pinned {pinned:?}");

        // An ordinary save by another program: a new file with one name.
        fs::write(shared.join("x.db.tmp"), b"SQLite format 3\0saved").unwrap();
        fs::rename(shared.join("x.db.tmp"), &picked).unwrap();
        assert_eq!(read_database(&allowlist, &files, &state, "main", &spelled, None).unwrap(), b"SQLite format 3\0saved");
        assert_eq!(admit(&allowlist, &picked), native::FileIdentity::of(&picked));

        // A picked file with two names of its own.
        let twin = dir.join("twin.db");
        fs::write(&twin, b"SQLite format 3\0twin").unwrap();
        fs::hard_link(&twin, dir.join("twin-alias.db")).unwrap();
        allowlist.add_picked(twin.clone());
        assert_eq!(read_database(&allowlist, &files, &state, "main", twin.to_str().unwrap(), None).unwrap(), b"SQLite format 3\0twin");
        assert_eq!(admit(&allowlist, &twin), native::FileIdentity::of(&twin));
        fs::remove_dir_all(&dir).unwrap();
    }

    /// The same path delivered again (Open Recent, a Finder open of it) after a folder
    /// on it was swapped for a link keeps the route it was picked by: neither engine
    /// follows the link.
    #[cfg(unix)]
    #[test]
    fn a_path_delivered_again_keeps_the_route_it_was_picked_by() {
        use std::os::unix::fs::symlink;
        let dir = scratch_dir("redelivered");
        let shared = dir.join("shared");
        let sub = shared.join("sub");
        fs::create_dir_all(&sub).unwrap();
        let picked = sub.join("x.db");
        fs::write(&picked, b"SQLite format 3\0picked").unwrap();
        let private = dir.join("private");
        fs::create_dir_all(&private).unwrap();
        fs::write(private.join("x.db"), b"SQLite format 3\0private").unwrap();
        let allowlist = SessionAllowlist::default();
        allowlist.add_picked(picked.clone());
        let files = native::OpenFiles::default();
        let state = WindowState::default();
        let spelled = picked.to_str().unwrap().to_string();

        fs::rename(&sub, shared.join("sub.away")).unwrap();
        symlink(&private, &sub).unwrap();
        allowlist.add_delivered(picked.clone());
        let read = read_database(&allowlist, &files, &state, "main", &spelled, None);
        assert!(read.is_err(), "a redelivered path followed a link swapped in since its pick: read {:?}", read.map(|b| String::from_utf8_lossy(&b).into_owned()));
        assert!(read.unwrap_err().contains("ERR_FILE_LINKED"));
        let bound = native::resolve_bound_path(&allowlist, &picked);
        assert!(bound.as_ref().is_err_and(|e| e.contains("ERR_FILE_LINKED")), "{bound:?}");

        // Put back, and delivered again: it reads as before.
        fs::remove_file(&sub).unwrap();
        fs::rename(shared.join("sub.away"), &sub).unwrap();
        allowlist.add_delivered(picked.clone());
        assert_eq!(read_database(&allowlist, &files, &state, "main", &spelled, None).unwrap(), b"SQLite format 3\0picked");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// A save that cannot look at the file does not say that the file changed, whose way out
    /// is a reload that drops the edits: it says that it could not look, and the save goes
    /// through once it can. Gone from its name still counts as changed.
    #[cfg(unix)]
    #[test]
    fn a_save_that_cannot_look_at_the_file_does_not_call_it_changed() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch_dir("unlooked");
        let db = dir.join("x.db");
        fs::write(&db, b"SQLite format 3\0mine").unwrap();
        let set_mode = |mode: u32| fs::set_permissions(&db, fs::Permissions::from_mode(mode)).unwrap();
        let state = WindowState::default();
        record_written(&state, &db, b"SQLite format 3\0mine", None);
        assert_eq!(assert_generation_current(&state, &db), Ok(()), "control: the file as it was recorded");
        set_mode(0o000);
        if File::open(&db).is_ok() {
            eprintln!("skipped: this user reads a file no mode lets it read");
            fs::remove_dir_all(&dir).unwrap();
            return;
        }
        let refused = assert_generation_current(&state, &db).unwrap_err();
        assert!(refused.starts_with("ERR_FILE_UNCHECKED: ") && refused.contains("\"x.db\""), "{refused}");
        assert!(refused.contains("Your unsaved changes remain available") && refused.contains("Export Database"), "{refused}");
        assert!(!refused.contains("changed on disk") && !refused.contains("Reload"), "{refused}");
        // Nor do the looks right before the rename: the one at the log beside the file, which
        // comes first and has words of its own, and the one at the locks.
        let refused = write_over_database(&state, &db, b"SQLite format 3\0next").unwrap_err();
        assert!(!refused.contains("changed on disk") && !refused.contains("Reload"), "{refused}");
        assert_eq!(write_lock_refusal(&state, &db), assert_generation_current(&state, &db).err());
        // Nor the read of the bytes behind a generation whose times moved.
        let recorded = state.generations.lock().unwrap()[&db].clone();
        assert!(holds_recorded_bytes(&state, &db, &recorded).is_err());
        set_mode(0o600);
        assert_eq!(assert_generation_current(&state, &db), Ok(()), "looked at again");

        // The look right after a save, where another program can have the new file already: the
        // save's own file is recorded, and the next save goes by its bytes.
        let published = write_published(&db, b"SQLite format 3\0saved").unwrap();
        set_mode(0o000);
        record_written(&state, &db, b"SQLite format 3\0saved", published);
        set_mode(0o600);
        assert_eq!(assert_generation_current(&state, &db), Ok(()), "the save after it");
        fs::write(&db, b"SQLite format 3\0other").unwrap();
        assert!(assert_generation_current(&state, &db).unwrap_err().contains("changed on disk"));

        fs::remove_file(&db).unwrap();
        assert!(assert_generation_current(&state, &db).unwrap_err().starts_with("ERR_FILE_CHANGED: The database file changed on disk"));
        fs::remove_dir_all(&dir).unwrap();
    }

    /// A file whose folder is away (its drive pulled out, the folder moved) is not called
    /// changed either, whose way out drops the edits: the save says that it could not look, and
    /// goes through once the folder is back. So does the save after one whose folder went away
    /// right behind it, by the bytes it wrote.
    #[test]
    fn a_save_whose_folder_is_away_does_not_call_the_file_changed() {
        let dir = scratch_dir("folder-away");
        let (folder, away) = (dir.join("drive"), dir.join("away"));
        fs::create_dir(&folder).unwrap();
        let db = folder.join("x.db");
        fs::write(&db, b"SQLite format 3\0mine").unwrap();
        let state = WindowState::default();
        record_written(&state, &db, b"SQLite format 3\0mine", None);
        let code = |refusal: Result<(), String>| refusal.unwrap_err().split(':').next().unwrap().to_string();

        fs::rename(&folder, &away).unwrap();
        assert_eq!(code(assert_generation_current(&state, &db)), "ERR_FILE_UNCHECKED", "the folder is gone");
        assert!(write_lock_refusal(&state, &db).unwrap().starts_with("ERR_FILE_UNCHECKED: "));
        fs::create_dir(&folder).unwrap();
        assert_eq!(code(assert_generation_current(&state, &db)), "ERR_FILE_UNCHECKED", "an empty folder in its place");
        fs::write(&db, b"SQLite format 3\0mine").unwrap();
        assert_eq!(code(assert_generation_current(&state, &db)), "ERR_FILE_CHANGED", "another file under the name");
        fs::remove_dir_all(&folder).unwrap();
        fs::rename(&away, &folder).unwrap();
        assert_eq!(assert_generation_current(&state, &db), Ok(()), "back");

        let published = write_published(&db, b"SQLite format 3\0saved").unwrap();
        fs::rename(&folder, &away).unwrap();
        record_written(&state, &db, b"SQLite format 3\0saved", published);
        assert_eq!(code(assert_generation_current(&state, &db)), "ERR_FILE_UNCHECKED", "gone right after the save");
        fs::rename(&away, &folder).unwrap();
        assert_eq!(assert_generation_current(&state, &db), Ok(()), "the save after it");

        fs::remove_file(&db).unwrap();
        assert_eq!(code(assert_generation_current(&state, &db)), "ERR_FILE_CHANGED", "deleted from its folder");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// Only ERROR_FILE_NOT_FOUND and ERROR_PATH_NOT_FOUND can say on Windows that a file is
    /// gone, and then the folder it was in decides (`native::FolderMark::judge`). Everything a
    /// drive that was removed, a share that was disconnected or a server that does not answer
    /// gives says nothing of the file, whatever kind Rust makes of it. The codes and their
    /// names are those of Microsoft's "System Error Codes" pages (0-499, 1000-1299, 1300-1699);
    /// one that is not listed is no "gone" either.
    #[test]
    fn a_windows_drive_or_share_that_is_away_does_not_say_the_file_is_gone() {
        use std::io::ErrorKind::{NotFound, Other, TimedOut};
        for (code, name) in [
            (15, "ERROR_INVALID_DRIVE"), (20, "ERROR_BAD_UNIT"), (21, "ERROR_NOT_READY"), (23, "ERROR_CRC"),
            (31, "ERROR_GEN_FAILURE"), (34, "ERROR_WRONG_DISK"), (51, "ERROR_REM_NOT_LIST"), (53, "ERROR_BAD_NETPATH"),
            (54, "ERROR_NETWORK_BUSY"), (55, "ERROR_DEV_NOT_EXIST"), (57, "ERROR_ADAP_HDW_ERR"), (58, "ERROR_BAD_NET_RESP"),
            (59, "ERROR_UNEXP_NET_ERR"), (64, "ERROR_NETNAME_DELETED"), (67, "ERROR_BAD_NET_NAME"), (121, "ERROR_SEM_TIMEOUT"),
            (1005, "ERROR_UNRECOGNIZED_VOLUME"), (1006, "ERROR_FILE_INVALID"), (1110, "ERROR_MEDIA_CHANGED"),
            (1112, "ERROR_NO_MEDIA_IN_DRIVE"), (1117, "ERROR_IO_DEVICE"), (1167, "ERROR_DEVICE_NOT_CONNECTED"),
            (1201, "ERROR_CONNECTION_UNAVAIL"), (1203, "ERROR_NO_NET_OR_BAD_PATH"), (1231, "ERROR_NETWORK_UNREACHABLE"),
            (1232, "ERROR_HOST_UNREACHABLE"), (1236, "ERROR_CONNECTION_ABORTED"), (1617, "ERROR_DEVICE_REMOVED"),
            (424242, "a number nobody documents"),
        ] {
            for kind in [NotFound, Other, TimedOut] {
                assert!(!gone(kind, Some(code), true), "{name} ({code}) as {kind:?}");
            }
            if cfg!(windows) {
                let error = std::io::Error::from_raw_os_error(code);
                assert!(!says_gone(&error), "{name} ({code}): {error:?}");
                assert!(unlooked_error(Path::new("/data/x.db"), &error).starts_with("ERR_FILE_UNCHECKED: "), "{name} ({code})");
            }
        }
        for (code, name) in [(2, "ERROR_FILE_NOT_FOUND"), (3, "ERROR_PATH_NOT_FOUND")] {
            assert!(gone(NotFound, Some(code), true), "{name}: the folder decides");
        }
    }

    /// What a save says of a look at its file that failed, by the failure alone: the case only
    /// Windows can make for real (the test below) is decided here on every system, where the
    /// same number is another error.
    #[test]
    fn a_failed_look_at_the_file_is_called_a_change_only_when_the_file_is_gone() {
        use std::io::{Error, ErrorKind};
        let dir = scratch_dir("failed-looks");
        let said = |error: Error| unlooked_error(Path::new("/data/x.db"), &error);
        assert_eq!(said(ErrorKind::NotFound.into()), file_changed_error());
        assert_eq!(said(WasmGeneration::opened(&dir).unwrap_err()), file_changed_error(), "a folder in its place");
        for error in [Error::from(ErrorKind::PermissionDenied), Error::other("the network name is gone")] {
            let sentence = said(error);
            assert!(sentence.starts_with("ERR_FILE_UNCHECKED: SQLite Explorer could not look at \"x.db\" ("), "{sentence}");
            assert!(sentence.ends_with(UNCHECKED_BEFORE_SAVE), "{sentence}");
        }
        // A Windows share that cannot be reached is "not found" to Rust, and says nothing of the file.
        for (code, windows, is_gone) in [(2, true, true), (3, true, true), (53, true, false), (67, true, false), (15, true, false), (2, false, true)] {
            assert_eq!(gone(ErrorKind::NotFound, Some(code), windows), is_gone, "{code}, Windows: {windows}");
        }
        assert!(!gone(ErrorKind::PermissionDenied, Some(5), true));
        for code in [53, 67] {
            let unreachable = said(Error::from_raw_os_error(code));
            assert!(unreachable.starts_with("ERR_FILE_UNCHECKED: ") && !unreachable.contains("changed on disk"), "{unreachable}");
        }
        let shared_with_no_one = said(Error::from_raw_os_error(32));
        if cfg!(windows) {
            assert_eq!(shared_with_no_one, held_open_error(Path::new("/data/x.db")));
        } else {
            assert!(shared_with_no_one.starts_with("ERR_FILE_UNCHECKED: "), "{shared_with_no_one}");
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    /// Windows: a program that opened the file sharing it with no one keeps every other look
    /// at it out. The save names that program's hold, leaves the file as it is, and goes
    /// through once the file is let go. A process with the backup privilege turned on (Git Bash
    /// gives it to what an administrator starts, as CI does) can look all the same
    /// (`regular_read_options`): there the rename fails, and the words are the same.
    #[cfg(windows)]
    #[test]
    fn a_save_names_a_program_that_shares_the_file_with_no_one() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = scratch_dir("shared-with-no-one");
        let db = dir.join("x.db");
        fs::write(&db, b"SQLite format 3\0mine").unwrap();
        let state = WindowState::default();
        record_written(&state, &db, b"SQLite format 3\0mine", None);
        // As `save_database` runs them.
        let save = || {
            assert_generation_current(&state, &db)
                .and_then(|()| write_over_database(&state, &db, b"SQLite format 3\0ours").map(|_| ()))
        };
        let there = || (fs::read(&db).unwrap(), fs::read_dir(&dir).unwrap().count());
        let held = fs::OpenOptions::new().read(true).share_mode(0).open(&db).unwrap();
        let refused = save().unwrap_err();
        assert_eq!(refused, held_open_error(&db));
        assert!(refused.contains("Your unsaved changes remain available") && !refused.contains("Reload"), "{refused}");
        drop(held);
        assert_eq!(there(), (b"SQLite format 3\0mine".to_vec(), 1), "the file as it was, and nothing beside it");
        assert_eq!(save(), Ok(()), "let go");
        assert_eq!(there(), (b"SQLite format 3\0ours".to_vec(), 1));
        fs::remove_dir_all(&dir).unwrap();
    }

    /// A change to the file's metadata alone moves its change time and nothing a write
    /// to the bytes changes: an extended attribute (LaunchServices writes
    /// `com.apple.lastuseddate#PS` on each open it delivers, so Finder or `open`
    /// handing the app a file it already holds), a permission or attribute bit. The
    /// bytes this window read are still the file's, which the content check shows, so
    /// its save goes through and its reopen takes the bytes it kept.
    #[test]
    fn a_metadata_only_change_keeps_the_save_and_the_reopen() {
        use std::io::Write;
        let dir = scratch_dir("metadata-only");
        let db = dir.join("meta.db");
        fs::write(&db, b"SQLite format 3\0meta").unwrap();
        let spelled = db.to_str().unwrap().to_string();
        let allowlist = SessionAllowlist::default();
        allowlist.add_picked(db.clone());
        let files = native::OpenFiles::default();
        let state = WindowState::default();
        assert_eq!(read_database(&allowlist, &files, &state, "main", &spelled, None).unwrap(), b"SQLite format 3\0meta");
        let read = WasmGeneration::of_path(&db).unwrap();
        let before = fs::metadata(&db).unwrap();
        let changed = change_time_of(&db);

        // The control: the change time moves (retried, since a coarse clock can give
        // the same tick), and the size, modification time and identity do not.
        let mut moved = false;
        for _ in 0..200 {
            change_metadata_only(&db);
            if change_time_of(&db) != changed {
                moved = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        assert!(moved, "a metadata change moved the change time");
        let after = fs::metadata(&db).unwrap();
        assert_eq!(after.len(), before.len());
        assert_eq!(after.modified().unwrap(), before.modified().unwrap());
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            assert_eq!((after.dev(), after.ino()), (before.dev(), before.ino()));
        }

        assert_ne!(WasmGeneration::of_path(&db).unwrap(), read, "the change time is part of the generation");
        assert_generation_current(&state, &db).expect("the save goes through");
        assert_eq!(
            state.generations.lock().unwrap().get(&db).unwrap().generation,
            WasmGeneration::of_path(&db).unwrap(),
            "the generation the content check passed is the one recorded now"
        );
        assert!(
            database_still_read(&allowlist, &files, &state, "main", &spelled, None).unwrap(),
            "the reopen takes the kept bytes"
        );

        // A write still refuses both.
        let mut file = fs::OpenOptions::new().append(true).open(&db).unwrap();
        file.write_all(b" theirs").unwrap();
        drop(file);
        assert!(assert_generation_current(&state, &db).unwrap_err().starts_with("ERR_FILE_CHANGED: "));
        assert!(!database_still_read(&allowlist, &files, &state, "main", &spelled, None).unwrap());
        native::forget_window_holds(&files, "main");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// The writer the change time is kept for: the same size, other bytes, and the
    /// modification time put back (`touch -r`, `utimes`). The change time moved and the
    /// bytes are not the ones this window read, so its save and its reopen refuse.
    #[test]
    fn a_same_size_rewrite_with_its_modification_time_put_back_is_refused() {
        use std::io::{Seek, SeekFrom, Write};
        let dir = scratch_dir("mtime-put-back");
        let db = dir.join("forged.db");
        fs::write(&db, b"SQLite format 3\0mine").unwrap();
        let spelled = db.to_str().unwrap().to_string();
        let allowlist = SessionAllowlist::default();
        allowlist.add_picked(db.clone());
        let files = native::OpenFiles::default();
        let state = WindowState::default();
        read_database(&allowlist, &files, &state, "main", &spelled, None).unwrap();
        let before = fs::metadata(&db).unwrap();
        let modified = before.modified().unwrap();
        let changed = change_time_of(&db);

        let mut file = fs::OpenOptions::new().write(true).open(&db).unwrap();
        let mut moved = false;
        for _ in 0..200 {
            file.seek(SeekFrom::Start(0)).unwrap();
            file.write_all(b"SQLite format 3\0your").unwrap();
            file.set_times(fs::FileTimes::new().set_modified(modified)).unwrap();
            if change_time_of(&db) != changed {
                moved = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        drop(file);
        assert!(moved, "the rewrite moved the change time");
        let after = fs::metadata(&db).unwrap();
        assert_eq!((after.len(), after.modified().unwrap()), (before.len(), modified));
        assert_eq!(fs::read(&db).unwrap(), b"SQLite format 3\0your");

        let refused = assert_generation_current(&state, &db).unwrap_err();
        assert_eq!(refused, format!("ERR_FILE_CHANGED: {FILE_CHANGED_SENTENCE}"));
        assert!(!database_still_read(&allowlist, &files, &state, "main", &spelled, None).unwrap());
        native::forget_window_holds(&files, "main");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// After this window's own Save (and a Save As adoption, which records through the
    /// same `record_written`), a change to the file's metadata alone keeps the next save:
    /// the digest is taken of what the save wrote.
    #[test]
    fn a_metadata_only_change_after_the_apps_own_save_keeps_the_next_save() {
        let dir = scratch_dir("metadata-after-save");
        let db = dir.join("saved.db");
        fs::write(&db, b"SQLite format 3\0read").unwrap();
        let state = WindowState::default();
        let (_bytes, generation) = read_regular_file_bounded(&db, None).unwrap();
        record_generation(&state, &db, Some(generation));
        write_atomically(&db, b"SQLite format 3\0saved").unwrap();
        record_written(&state, &db, b"SQLite format 3\0saved", None);
        assert!(move_change_time_only(&db), "a metadata change moved the change time");
        assert_generation_current(&state, &db).expect("the next save goes through");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// The folder is moved away while a save writes into it, and another program puts a file
    /// of the same size at the path: that file is not the one the save wrote, so the next
    /// save does not write over it. One that holds the same bytes may be written over.
    #[cfg(unix)]
    #[test]
    fn a_file_that_took_the_path_during_a_save_is_not_recorded_as_the_saved_one() {
        for (theirs, passes) in [(&b"SQLite format 3\0your"[..], false), (&b"SQLite format 3\0mine"[..], true)] {
            let root = scratch_dir("save-moved-folder");
            let folder = root.join("d");
            fs::create_dir(&folder).unwrap();
            let db = folder.join("x.db");
            fs::write(&db, b"SQLite format 3\0read").unwrap();
            let state = WindowState::default();
            let (from, to, at) = (folder.clone(), root.join("d-moved"), db.clone());
            let published = with_write_hook(
                move |step, _tmp| {
                    if step == WriteStep::Written {
                        fs::rename(&from, &to).unwrap();
                        fs::create_dir(&from).unwrap();
                        fs::write(&at, theirs).unwrap();
                    }
                },
                || write_published(&db, b"SQLite format 3\0mine"),
            )
            .unwrap();
            record_written(&state, &db, b"SQLite format 3\0mine", published);
            let checked = assert_generation_current(&state, &db);
            let saved = fs::read(root.join("d-moved").join("x.db")).unwrap();
            fs::remove_dir_all(&root).unwrap();
            assert_eq!(saved, b"SQLite format 3\0mine");
            assert_eq!(checked.is_ok(), passes, "{checked:?}");
        }
    }

    /// Another program sees the file a save has just put in place and writes it before the
    /// save has recorded it: the next save finds that, whatever the size, after a Save and
    /// after a Save As that adopts its file. An attribute alone changed, or nothing, keeps
    /// the next save.
    #[test]
    fn a_write_between_the_rename_and_the_record_of_a_save_is_found_by_the_next() {
        const MINE: &[u8] = b"SQLite format 3\0mine";
        let writes = |db: &Path, theirs: &[u8]| {
            fs::OpenOptions::new().write(true).open(db).unwrap().write_all(theirs).unwrap();
            // As a later write would, however coarse this volume's clock.
            move_write_time(db);
        };
        type Meanwhile<'a> = &'a dyn Fn(&Path);
        let cases: [(&str, Meanwhile, bool); 4] = [
            ("written at the same size", &|db| writes(db, b"SQLite format 3\0your"), false),
            ("written longer", &|db| writes(db, b"SQLite format 3\0theirs, longer"), false),
            ("an attribute changed", &|db| assert!(move_change_time_only(db)), true),
            ("untouched", &|_| (), true),
        ];
        type Write<'a> = &'a dyn Fn(&WindowState, &Path) -> Result<Published, String>;
        let saves: [(&str, Write); 2] = [
            ("Save", &|state, db| write_over_database(state, db, MINE)),
            ("Save As", &|_, db| write_published(db, MINE)),
        ];
        let dir = scratch_dir("written-before-the-record");
        let mut wrong = Vec::new();
        for (save, write) in saves {
            for (case, meanwhile, passes) in cases {
                let db = dir.join("x.db");
                fs::write(&db, b"SQLite format 3\0read").unwrap();
                let state = WindowState::default();
                let (_bytes, generation) = read_regular_file_bounded(&db, None).unwrap();
                record_generation(&state, &db, Some(generation));
                let published = write(&state, &db).unwrap();
                meanwhile(&db);
                record_written(&state, &db, MINE, published);
                let next = assert_generation_current(&state, &db);
                if next.is_ok() != passes || next.as_ref().is_err_and(|e| !e.starts_with("ERR_FILE_CHANGED: ")) {
                    wrong.push(format!("{save}, {case}: {next:?}"));
                }
            }
        }
        fs::remove_dir_all(&dir).unwrap();
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// Both times can move after this window's save with nothing written: a CIFS client
    /// closes the saved file up to a second later. The next save and the reopen go through
    /// and take the times the file has now; a rewrite of the same size is still refused.
    #[test]
    fn times_that_moved_over_the_same_bytes_keep_the_save_and_the_reopen() {
        let dir = scratch_dir("moved-times");
        let db = dir.join("moved.db");
        fs::write(&db, b"SQLite format 3\0read").unwrap();
        let spelled = db.to_str().unwrap().to_string();
        let allowlist = SessionAllowlist::default();
        allowlist.add_picked(db.clone());
        let files = native::OpenFiles::default();
        let state = WindowState::default();
        read_database(&allowlist, &files, &state, "main", &spelled, None).unwrap();
        move_write_time(&db);
        assert!(database_still_read(&allowlist, &files, &state, "main", &spelled, None).unwrap(), "the reopen");
        move_write_time(&db);
        assert_generation_current(&state, &db).expect("a save after the read");
        write_atomically(&db, b"SQLite format 3\0saved").unwrap();
        record_written(&state, &db, b"SQLite format 3\0saved", None);
        move_write_time(&db);
        assert_generation_current(&state, &db).expect("a save right after the last");
        let recorded = state.generations.lock().unwrap().get(&db).unwrap().generation;
        assert_eq!(recorded, WasmGeneration::of_path(&db).unwrap(), "the record takes the generation the file has now");

        fs::write(&db, b"SQLite format 3\0other").unwrap();
        assert_eq!(fs::metadata(&db).unwrap().len(), recorded.len);
        let refused = assert_generation_current(&state, &db).unwrap_err();
        assert_eq!(refused, format!("ERR_FILE_CHANGED: {FILE_CHANGED_SENTENCE}"));
        native::forget_window_holds(&files, "main");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// Times that move while the bytes are compared are looked at again, and a file whose
    /// times never hold still is refused after a bounded number of reads.
    #[test]
    fn times_that_move_during_the_comparison_are_read_again_a_bounded_number_of_times() {
        let dir = scratch_dir("moving-times");
        let db = dir.join("moving.db");
        fs::write(&db, b"SQLite format 3\0").unwrap();
        for (moves, passes, reads) in [(1, true, 2), (usize::MAX, false, RECORDED_BYTES_READS)] {
            let state = WindowState::default();
            record_written(&state, &db, b"SQLite format 3\0", None);
            move_write_time(&db);
            let (moving, mut left) = (db.clone(), moves);
            AFTER_DIGEST.with(|after| {
                *after.borrow_mut() = Some(Box::new(move || {
                    if left > 0 {
                        left -= 1;
                        move_write_time(&moving);
                    }
                }))
            });
            let before = FILES_DIGESTED.with(|files| files.get());
            let checked = assert_generation_current(&state, &db);
            AFTER_DIGEST.with(|after| *after.borrow_mut() = None);
            assert_eq!(checked.is_ok(), passes, "{moves} moves: {checked:?}");
            assert_eq!(FILES_DIGESTED.with(|files| files.get()) - before, reads, "{moves} moves");
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    /// Where a volume keeps whole-second write times (FAT32: every 2 seconds), a write
    /// right after the read or the save can be given the time the file had, so an equal
    /// generation is checked by the bytes: another program's are refused, the same pass.
    /// Played on this volume by setting such a time and recording the file's generation
    /// after the other write.
    #[test]
    fn a_write_within_the_same_coarse_tick_is_refused() {
        let dir = scratch_dir("coarse-tick");
        let db = dir.join("coarse.db");
        let whole_second = || UNIX_EPOCH + std::time::Duration::from_secs(SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs());
        let written = |bytes: &[u8]| {
            fs::write(&db, bytes).unwrap();
            fs::OpenOptions::new().write(true).open(&db).unwrap().set_modified(whole_second()).unwrap();
        };
        for (theirs, passes) in [(&b"SQLite format 3\0mine"[..], true), (&b"SQLite format 3\0your"[..], false)] {
            let state = WindowState::default();
            written(b"SQLite format 3\0mine");
            record_written(&state, &db, b"SQLite format 3\0mine", None);
            written(theirs);
            let now = WasmGeneration::of_path(&db).unwrap();
            state.generations.lock().unwrap().get_mut(&db).unwrap().generation = now;
            let checked = assert_generation_current(&state, &db);
            assert_eq!(checked.is_ok(), passes, "{checked:?}");
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    /// The bytes are read only where the times cannot answer: never for a save after a
    /// read or another save on a volume with finer times, nor for a file whose
    /// whole-second time is old (an archive's); once within a coarse tick.
    #[test]
    fn an_untouched_file_is_not_read_again_where_its_times_answer() {
        let dir = scratch_dir("digest-count");
        let db = dir.join("counted.db");
        let bytes = b"SQLite format 3\0counted";
        let spelled = db.to_str().unwrap().to_string();
        let allowlist = SessionAllowlist::default();
        allowlist.add_picked(db.clone());
        let files = native::OpenFiles::default();
        let state = WindowState::default();
        let read = || read_database(&allowlist, &files, &state, "main", &spelled, None).unwrap();
        let reads_for = |check: &dyn Fn()| {
            let before = FILES_DIGESTED.with(|files| files.get());
            check();
            FILES_DIGESTED.with(|files| files.get()) - before
        };
        // Written until its time has a part below a second, which any one write can lack.
        let finely = |write: &mut dyn FnMut()| loop {
            write();
            if WasmGeneration::of_path(&db).unwrap().tick_open_at(UNIX_EPOCH) {
                continue;
            }
            break;
        };
        finely(&mut || fs::write(&db, bytes).unwrap());
        read();
        let quick = reads_for(&|| {
            for _ in 0..3 {
                assert_generation_current(&state, &db).unwrap();
                let mut published = None;
                finely(&mut || published = write_published(&db, bytes).unwrap());
                record_written(&state, &db, bytes, published);
            }
            read();
            assert!(database_still_read(&allowlist, &files, &state, "main", &spelled, None).unwrap());
            assert_generation_current(&state, &db).unwrap();
        });
        assert_eq!(quick, 0, "three saves, a refresh and a reopen in a row");

        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs();
        for (age, reads) in [(3600, 0), (0, 1)] {
            let whole_second = UNIX_EPOCH + std::time::Duration::from_secs(now - age);
            fs::OpenOptions::new().write(true).open(&db).unwrap().set_modified(whole_second).unwrap();
            read();
            assert_eq!(reads_for(&|| assert_generation_current(&state, &db).unwrap()), reads, "written {age} s ago");
        }
        native::forget_window_holds(&files, "main");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// Moves `path`'s write time by less than a second, and its change time with it, as a
    /// CIFS server does when the client closes a file it has renamed into place.
    fn move_write_time(path: &Path) {
        let file = fs::OpenOptions::new().write(true).open(path).unwrap();
        let moved = file.metadata().unwrap().modified().unwrap() + std::time::Duration::from_micros(1300);
        file.set_modified(moved).unwrap();
        assert_eq!(file.metadata().unwrap().modified().unwrap(), moved, "the volume keeps the time");
    }

    /// With no digest of the recorded bytes, a change to the change time alone refuses, as
    /// any change does.
    #[test]
    fn a_change_time_change_with_no_digest_refuses() {
        let dir = scratch_dir("no-digest");
        let db = dir.join("unhashed.db");
        fs::write(&db, b"SQLite format 3\0").unwrap();
        let state = WindowState::default();
        let (_bytes, generation) = read_regular_file_bounded(&db, None).unwrap();
        record_generation(&state, &db, Some(generation));
        assert!(move_change_time_only(&db), "a metadata change moved the change time");
        assert_eq!(assert_generation_current(&state, &db).unwrap_err(), format!("ERR_FILE_CHANGED: {FILE_CHANGED_SENTENCE}"));
        fs::remove_dir_all(&dir).unwrap();
    }

    /// The digest of bytes in memory (the read's, the save's) and of the same bytes read
    /// back from a file agree at every piece boundary, and one changed byte changes it.
    #[test]
    fn the_content_digest_of_bytes_and_of_their_file_agree() {
        let dir = scratch_dir("content-digest");
        let db = dir.join("hashed.db");
        let sizes = [0, 1, DIGEST_PIECE - 1, DIGEST_PIECE, DIGEST_PIECE + 1, 9 * DIGEST_PIECE + 5];
        for size in sizes {
            let bytes: Vec<u8> = (0..size).map(|i| (i % 251) as u8).collect();
            fs::write(&db, &bytes).unwrap();
            let (file, _) = WasmGeneration::opened(&db).unwrap();
            assert_eq!(file_digest(&file).unwrap(), content_digest(&bytes), "size {size}");
            if size > 0 {
                let mut other = bytes.clone();
                other[size / 2] ^= 1;
                assert_ne!(content_digest(&other), content_digest(&bytes), "size {size}");
            }
        }
        // The length is part of it: trailing zeros are not the same bytes.
        assert_ne!(content_digest(&[0u8; 3]), content_digest(&[0u8; 4]));
        fs::remove_dir_all(&dir).unwrap();
    }

    /// Changes `path`'s metadata until its change time moves (a coarse clock can give the
    /// same tick), and says whether it did.
    fn move_change_time_only(path: &Path) -> bool {
        let changed = change_time_of(path);
        for _ in 0..200 {
            change_metadata_only(path);
            if change_time_of(path) != changed {
                return true;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        false
    }

    /// The file's change time as the system reports it.
    fn change_time_of(path: &Path) -> (i64, i64) {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let meta = fs::metadata(path).unwrap();
            (meta.ctime(), meta.ctime_nsec())
        }
        #[cfg(windows)]
        {
            (windows_file_info::change_time(&fs::File::open(path).unwrap()).unwrap(), 0)
        }
    }

    /// One change to `path`'s metadata and not its bytes: on macOS the extended
    /// attribute LaunchServices writes, elsewhere on Unix a chmod to the mode it has
    /// (POSIX marks the change time on any chmod), on Windows the read-only attribute
    /// set and cleared.
    fn change_metadata_only(path: &Path) {
        #[cfg(target_os = "macos")]
        {
            use std::os::unix::ffi::OsStrExt;
            let target = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
            let name = std::ffi::CString::new("com.apple.lastuseddate#PS").unwrap();
            let value = [7u8; 16];
            // Both strings are NUL-terminated and live across the call; the value's
            // length is its own.
            let status = unsafe { libc::setxattr(target.as_ptr(), name.as_ptr(), value.as_ptr().cast(), value.len(), 0, 0) };
            assert_eq!(status, 0, "setxattr: {}", std::io::Error::last_os_error());
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(path).unwrap().permissions().mode();
            fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
        }
        #[cfg(windows)]
        {
            let mut permissions = fs::metadata(path).unwrap().permissions();
            permissions.set_readonly(true);
            fs::set_permissions(path, permissions.clone()).unwrap();
            // On Windows this clears the read-only attribute and nothing else.
            #[allow(clippy::permissions_set_readonly_false)]
            permissions.set_readonly(false);
            fs::set_permissions(path, permissions).unwrap();
        }
    }

    /// The guard as `save_database` runs it: a save is refused until this window
    /// has read the file, allowed while the file is exactly what it read, refused
    /// after an external in-place write or a replacement, and allowed again once
    /// the post-write record follows the shell's own rename.
    #[test]
    fn an_in_place_save_is_refused_unless_the_file_is_the_generation_this_window_read() {
        use std::io::Write;
        let dir = scratch_dir("stale-save");
        let db = dir.join("edited.db");
        fs::write(&db, b"SQLite format 3\0").unwrap();
        let state = WindowState::default();

        // Never read here: fail closed, naming the remedies.
        let err = assert_generation_current(&state, &db).unwrap_err();
        assert!(err.starts_with("ERR_FILE_CHANGED: "), "{err}");
        assert!(err.contains("no recorded on-disk generation"), "{err}");
        // The remedies a database that stays open has: File > Refresh From Disk, not the button of a
        // retired one.
        let names_the_remedies = |err: &str| {
            err.contains("File > Export Database") && err.contains("File > Refresh From Disk") && !err.contains("Reload")
        };
        assert!(names_the_remedies(&err), "{err}");

        // Read (what read_database_bytes records): saving is allowed.
        let (_bytes, generation) = read_regular_file_bounded(&db, None).unwrap();
        record_generation(&state, &db, Some(generation));
        assert_generation_current(&state, &db).unwrap();

        // Another writer's in-place change: refused with the sentence.
        let mut file = fs::OpenOptions::new().append(true).open(&db).unwrap();
        file.write_all(b"their rows").unwrap();
        drop(file);
        let err = assert_generation_current(&state, &db).unwrap_err();
        assert_eq!(err, format!("ERR_FILE_CHANGED: {FILE_CHANGED_SENTENCE}"));
        assert!(err.contains("Your unsaved changes remain available") && names_the_remedies(&err), "{err}");

        // Reload re-records the current generation; the shell's own save then
        // passes, and re-recording after the rename keeps the NEXT save passing.
        let (_bytes, generation) = read_regular_file_bounded(&db, None).unwrap();
        record_generation(&state, &db, Some(generation));
        assert_generation_current(&state, &db).unwrap();
        write_atomically(&db, b"SQLite format 3\0mine").unwrap();
        assert!(
            assert_generation_current(&state, &db).is_err(),
            "the rename made a new inode; without re-recording the next save would refuse"
        );
        record_written(&state, &db, b"SQLite format 3\0mine", None);
        assert_generation_current(&state, &db).unwrap();

        // Replaced outside the app (mv over it): refused; deleted: refused.
        let replacement = dir.join("theirs.db");
        fs::write(&replacement, b"SQLite format 3\0theirs").unwrap();
        fs::rename(&replacement, &db).unwrap();
        assert!(assert_generation_current(&state, &db).unwrap_err().starts_with("ERR_FILE_CHANGED: "));
        fs::remove_file(&db).unwrap();
        assert!(assert_generation_current(&state, &db).unwrap_err().starts_with("ERR_FILE_CHANGED: "));
        // A dropped record (unverifiable post-write stat) fails closed too.
        record_generation(&state, &dir.join("other.db"), None);
        fs::remove_dir_all(&dir).unwrap();

        // Wired in, on the source (no unit test can invoke a command): the save
        // checks the generation AFTER the allowlist and BEFORE the write, then
        // re-records; the read records what it read; Save As records on adopt.
        let source = include_str!("lib.rs");
        let save = source.split("async fn save_database").nth(1).expect("save_database");
        let save = &save[..save.find("async fn save_file_as").expect("save_file_as follows")];
        let allowlisted = save.find("assert_allowlisted").expect("layer 1");
        let guard = save.find("assert_generation_current").expect("the stale-image guard");
        let write = save.find("write_over_database(").expect("the write");
        let rerecord = save.find("record_written").expect("re-record after the rename");
        assert!(allowlisted < guard && guard < write && write < rerecord, "order: allowlist, guard, write, re-record");
        assert!(save.contains("crate::blocking("), "the guard and the write share one blocking body");
        let read = source.split("async fn read_database_bytes").nth(1).expect("read_database_bytes");
        let read = &read[..read.find("async fn save_database").expect("save follows")];
        assert!(read.contains("max_bytes"), "the read enforces the page's bound");
        let body = source.split("fn read_database(").nth(1).expect("read_database");
        let body = &body[..body.find("fn database_still_read(").expect("database_still_read follows")];
        assert!(body.find("read_opened_bounded").unwrap() < body.find("record_read").unwrap(), "the read records what it read");
        let save_as = source.split("async fn save_file_as").nth(1).expect("save_file_as");
        let save_as = &save_as[..save_as.find("fn urlencoding_decode").expect("decoder follows")];
        let adopt = save_as.find("if adopt {").expect("the adoption branch");
        assert!(save_as[adopt..].contains("record_written"), "an adopted path must be saveable in place");
    }

    /// A file this process may not write is answered so, and neither an in-place save nor
    /// a Save As that keeps the database there replaces it. Asking changes nothing in the
    /// file, and only a refusal of permission counts.
    #[test]
    fn a_read_only_file_is_known_before_an_edit_and_never_replaced_in_place() {
        let dir = scratch_dir("read-only-file");
        let (locked, open, missing) = (dir.join("locked.db"), dir.join("open.db"), dir.join("missing.db"));
        for file in [&locked, &open] {
            fs::write(file, b"SQLite format 3\0").unwrap();
        }
        let set_read_only = |path: &Path, on: bool| {
            let mut permissions = fs::metadata(path).unwrap().permissions();
            permissions.set_readonly(on);
            fs::set_permissions(path, permissions).unwrap();
        };
        let before = |path: &Path| {
            let meta = fs::metadata(path).unwrap();
            (meta.modified().unwrap(), meta.len(), fs::read(path).unwrap())
        };
        set_read_only(&locked, true);
        let (locked_before, open_before) = (before(&locked), before(&open));

        let allowlist = SessionAllowlist::default();
        let ask = |path: &Path| database_is_writable(&allowlist, path.to_str().unwrap());
        let unpicked = ask(&open);
        for file in [&locked, &open, &missing] {
            allowlist.add_picked(file.clone());
        }
        let answers = (ask(&locked), ask(&open), ask(&missing));
        // Another program that lets no one else write for now has not made it read-only.
        #[cfg(windows)]
        let busy = {
            use std::os::windows::fs::OpenOptionsExt;
            let _held = fs::OpenOptions::new().read(true).share_mode(0).open(&open).unwrap();
            ask(&open)
        };
        let save = (read_only_refusal(&locked), read_only_refusal(&open));
        let adopt = (adoption_refusal(&locked), adoption_refusal(&open), adoption_refusal(&missing));
        // A Save As replaces a link and leaves the file it names alone.
        #[cfg(unix)]
        let through_a_link = {
            let link = dir.join("link.db");
            std::os::unix::fs::symlink(&locked, &link).unwrap();
            allowlist.add_picked(link.clone());
            (ask(&link), read_only_refusal(&link).is_some(), adoption_refusal(&link))
        };
        let (locked_after, open_after) = (before(&locked), before(&open));
        set_read_only(&locked, false);
        let writable_again = ask(&locked);
        fs::remove_dir_all(&dir).unwrap();

        assert!(unpicked.unwrap_err().starts_with("path not allowlisted: "));
        assert_eq!(answers, (Ok(false), Ok(true), Ok(true)));
        #[cfg(windows)]
        assert_eq!(busy, Ok(true));
        let refused = save.0.expect("an in-place save is refused");
        assert!(refused.starts_with("ERR_FILE_READ_ONLY: \"locked.db\" is read-only"), "{refused}");
        assert!(refused.contains("Your unsaved changes remain available") && refused.contains("Export Database"), "{refused}");
        assert_eq!(save.1, None);
        assert!(adopt.0.is_some_and(|e| e.starts_with("ERR_FILE_READ_ONLY: \"locked.db\" is read-only")));
        assert_eq!((adopt.1, adopt.2), (None, None));
        #[cfg(unix)]
        assert_eq!(through_a_link, (Ok(false), true, None));
        assert_eq!((locked_after, open_after), (locked_before, open_before), "asking changed a file");
        assert_eq!(writable_again, Ok(true));

        // Wired in, on the source: the save asks after the checks that name a change to
        // the file, and before the write.
        let source = include_str!("lib.rs");
        let save = source.split("async fn save_database").nth(1).expect("save_database");
        let save = &save[..save.find("async fn save_file_as").expect("save_file_as follows")];
        let log = save.find("snapshot_refusal(").expect("the log check");
        let asked = save.find("read_only_refusal(").expect("the read-only check");
        assert!(log < asked && asked < save.find("write_over_database(").expect("the write"));
    }

    /// An in-place save never replaces a link: it would put a new file in its place and leave
    /// the file it leads to as it was. No database is opened by a link, so this is one put at
    /// an open database's name: the look at the generation calls the file changed, also where
    /// the window has the file it leads to open as well, or it leads to the same file moved
    /// away, and the look for a link names it. A link further up the path changes nothing.
    #[cfg(unix)]
    #[test]
    fn a_link_put_at_an_open_databases_name_is_not_saved_over() {
        let dir = fs::canonicalize(scratch_dir("save-by-link")).unwrap();
        let (moved, other) = (dir.join("moved.db"), dir.join("other.db"));
        let folder = dir.with_extension("folder-link");
        std::os::unix::fs::symlink(&dir, &folder).unwrap();
        let through_folder = folder.join("other.db");
        let allowlist = SessionAllowlist::default();
        let (files, state) = (native::OpenFiles::default(), WindowState::default());
        for (path, bytes) in [(&moved, b"SQLite format 3\0moved"), (&other, b"SQLite format 3\0other")] {
            fs::write(path, bytes).unwrap();
            allowlist.add_picked(path.clone());
            read_database(&allowlist, &files, &state, "main", path.to_str().unwrap(), None).unwrap();
        }
        allowlist.add_picked(through_folder.clone());
        for path in [&moved, &other, &through_folder] {
            assert_eq!(database_is_writable(&allowlist, path.to_str().unwrap()), Ok(true));
            assert_eq!(read_only_refusal(path), None, "{}", path.display());
        }

        fs::remove_file(&moved).unwrap();
        std::os::unix::fs::symlink(&other, &moved).unwrap();
        assert_eq!(assert_generation_current(&state, &moved), Err(file_changed_error()));
        let refused = read_only_refusal(&moved).expect("a save over the link");
        assert!(refused.starts_with(&format!("ERR_FILE_READ_ONLY: \"moved.db\" is a link to {} now", other.display())), "{refused}");
        assert!(refused.contains("Your unsaved changes remain available") && refused.contains("Export Database"), "{refused}");
        let away = dir.join("away.db");
        fs::rename(&other, &away).unwrap();
        std::os::unix::fs::symlink(&away, &other).unwrap();
        assert_eq!(assert_generation_current(&state, &other), Err(file_changed_error()), "the same file, moved away");
        fs::remove_file(&folder).unwrap();
        fs::remove_dir_all(&dir).unwrap();
    }

    /// A database handed over by a link to it, as GTK's and Windows' Open dialogs, a drop and
    /// an Apple Event hand one over, is the real file from then on: that path is granted,
    /// bound by the native engine, read and saved on the other, and the link stays the link it was.
    /// A link in a folder further up stays part of the path. A link that leads to no file is
    /// refused by name.
    #[cfg(any(unix, windows))]
    #[test]
    fn a_database_handed_over_by_a_link_is_opened_as_the_real_file() {
        #[cfg(unix)]
        use std::os::unix::fs::{symlink as link_to_file, symlink as link_to_folder};
        #[cfg(windows)]
        use std::os::windows::fs::{symlink_dir as link_to_folder, symlink_file as link_to_file};
        let dir = scratch_dir("handed-over");
        let (data, desk) = (dir.join("data"), dir.join("desk"));
        fs::create_dir_all(&data).unwrap();
        fs::create_dir_all(&desk).unwrap();
        let real = data.join("real.db");
        fs::write(&real, b"SQLite format 3\0real").unwrap();
        let (link, second, folder) = (desk.join("shortcut.db"), desk.join("second.db"), desk.join("folder"));
        link_to_file(&real, &link).expect("a file link (on Windows: Developer Mode, or run elevated)");
        link_to_file(&link, &second).unwrap();
        link_to_folder(&data, &folder).unwrap();
        let canonical = fs::canonicalize(&real).unwrap();

        let allowlist = SessionAllowlist::default();
        for path in [&link, &second] {
            assert_eq!(real_file(path), Ok(canonical.clone()));
            assert_eq!(opened_file(&allowlist, path), Ok(canonical.clone()));
        }
        let through_folder = folder.join("real.db");
        for path in [&real, &through_folder] {
            assert_eq!(opened_file(&allowlist, path), Ok(path.clone()), "no link at the file's own name");
        }

        // What the drop does with it, and what each engine then does with what is granted.
        let (paths, refused) = droppable_paths(std::slice::from_ref(&link), |path| opened_file(&allowlist, path));
        assert_eq!((&paths, refused), (&vec![canonical.clone()], vec![]));
        allowlist.add_delivered(paths[0].clone());
        let spelled = canonical.to_str().unwrap().to_string();
        let (files, state) = (native::OpenFiles::default(), WindowState::default());
        assert!(assert_allowlisted(&allowlist, &link).is_err(), "the link itself is not granted");
        assert_eq!(native::resolve_bound_path(&allowlist, &canonical), Ok(canonical.clone()));
        assert_eq!(read_database(&allowlist, &files, &state, "main", &spelled, None).unwrap(), b"SQLite format 3\0real");
        assert_eq!(database_is_writable(&allowlist, &spelled), Ok(true));
        assert_eq!(read_only_refusal(&canonical), None);
        write_over_database(&state, &canonical, b"SQLite format 3\0saved").unwrap();
        assert!(is_link(&link).unwrap(), "the link is still one");
        assert_eq!(fs::read(&link).unwrap(), b"SQLite format 3\0saved", "and leads to the saved file");

        let (gone, not_a_file) = (desk.join("gone.db"), desk.join("folder.db"));
        link_to_file(data.join("nothing.db"), &gone).unwrap();
        link_to_folder(&data, &not_a_file).unwrap();
        assert_eq!(real_file(&gone), Err("\"gone.db\" is a link to a file that no longer exists.".to_string()));
        let folder_named = path_for_people(&fs::canonicalize(&data).unwrap());
        assert_eq!(real_file(&not_a_file), Err(format!("\"folder.db\" is a link to {folder_named}, which is not a file.")));
        let (kept, refused) = droppable_paths(&[gone.clone(), link.clone(), not_a_file], |path| opened_file(&allowlist, path));
        assert_eq!((kept, refused.len()), (vec![canonical.clone()], 2), "each is named, and the rest of the drop opens");

        fs::remove_dir_all(&dir).unwrap();
    }

    /// Every route a path is handed over by, in its own body: the Open dialog, a drop, what
    /// macOS delivers, a start argument. Each answers the files it keeps and the sentences the
    /// user is told, with what the session was granted.
    #[cfg(any(unix, windows))]
    fn handed_over(path: &Path) -> Vec<(&'static str, Vec<PathBuf>, Vec<String>, SessionAllowlist)> {
        let deliver = |allowlist: &SessionAllowlist, paths: &[PathBuf]| {
            paths.iter().for_each(|path| allowlist.add_delivered(path.clone()));
        };
        let split = |answer: Result<PathBuf, String>| match answer {
            Ok(file) => (vec![file], vec![]),
            Err(refusal) => (vec![], vec![refusal]),
        };
        let dialog = SessionAllowlist::default();
        let (picked, picked_refused) = split(keep_picked(&dialog, path).map(|(file, _)| file));
        let drop = SessionAllowlist::default();
        let (dropped, drop_refused) = droppable_paths(&[path.to_path_buf()], |path| opened_file(&drop, path));
        deliver(&drop, &dropped);
        let delivery = SessionAllowlist::default();
        let (delivered, delivery_refused) = delivered_files(&delivery, &[path.to_path_buf()]);
        deliver(&delivery, &delivered);
        let start = SessionAllowlist::default();
        let (started, start_refused) = startup_database_paths([path.as_os_str().to_os_string()]);
        deliver(&start, &started);
        vec![
            ("the dialog", picked, picked_refused, dialog),
            ("a drop", dropped, drop_refused, drop),
            ("a delivery", delivered, delivery_refused, delivery),
            ("a start argument", started, start_refused, start),
        ]
    }

    /// What a link handed over may lead to is judged by the real file, the same on every route:
    /// a SQLite database whatever its name, an empty file with a database's name, and nothing
    /// else. So is a file picked in the dialog or delivered by macOS whose own name has no database
    /// extension, where a link may have been resolved before the shell saw the path. Dropped or handed over
    /// at a start by that name it is left alone, with no message. A file with a database's own name
    /// opens as it did. What is refused is named, with the file a link leads to, and nothing of it
    /// is granted, so no read and no save of it passes.
    #[cfg(any(unix, windows))]
    #[test]
    fn what_a_path_handed_over_leads_to_is_a_database_or_is_refused_by_name() {
        #[cfg(unix)]
        use std::os::unix::fs::symlink as link_to_file;
        #[cfg(windows)]
        use std::os::windows::fs::symlink_file as link_to_file;
        let dir = fs::canonicalize(scratch_dir("leads-to")).unwrap();
        let (data, desk) = (dir.join("data"), dir.join("desk"));
        fs::create_dir_all(&data).unwrap();
        fs::create_dir_all(&desk).unwrap();
        let mut wrong = Vec::new();
        for (name, contents, itself, by_link) in [
            ("real.db", &b"SQLite format 3\0 and its pages"[..], true, true),
            ("History", b"SQLite format 3\0", true, true),
            ("empty.db", b"", true, true),
            ("blank", b"", false, false),
            ("text.db", b"not a database", true, false),
            ("notes.txt", b"SQLite format 3", false, false),
        ] {
            let file = data.join(name);
            fs::write(&file, contents).unwrap();
            let link = desk.join(format!("{name}.link.db"));
            link_to_file(&file, &link).expect("a file link (on Windows: Developer Mode, or run elevated)");
            let led = format!("\"{name}.link.db\" is a link to {}, which is not a SQLite database.", path_for_people(&file));
            for (path, taken, sentence) in
                [(&file, itself, format!("\"{name}\" is not a SQLite database.")), (&link, by_link, led)]
            {
                for (route, kept, refused, granted) in handed_over(path) {
                    let left_alone = path == &file && !has_database_extension(path) && ["a drop", "a start argument"].contains(&route);
                    let expected = match (left_alone, taken) {
                        (true, _) => (vec![], vec![]),
                        (false, true) => (vec![file.clone()], vec![]),
                        (false, false) => (vec![], vec![sentence.clone()]),
                    };
                    let grants: Vec<PathBuf> = granted.0.lock().unwrap().keys().cloned().collect();
                    if (&kept, &refused) != (&expected.0, &expected.1) || grants != expected.0 {
                        wrong.push(format!("{route}, {}: {kept:?} {refused:?}, granted {grants:?}", path.display()));
                    }
                }
            }
        }
        fs::remove_dir_all(&dir).unwrap();
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// A folder and a pipe are no database's file: at the path itself each goes the way it did
    /// (a drop and a start argument leave it out, the engine refuses it), without waiting for
    /// the pipe; behind a link each is named, a start argument included. A file that cannot be
    /// read for its header is refused with the reason, but for one with a database's own name,
    /// which is not read here.
    #[cfg(unix)]
    #[test]
    fn a_folder_a_pipe_and_a_file_that_cannot_be_read_are_told_apart_when_handed_over() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = fs::canonicalize(scratch_dir("no-database-file")).unwrap();
        for name in ["folder", "folder.db", "pipe", "pipe.db"] {
            let path = dir.join(name);
            if name.starts_with("folder") {
                fs::create_dir(&path).unwrap();
            } else {
                let c_path = std::ffi::CString::new(path.to_str().unwrap()).unwrap();
                assert_eq!(unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) }, 0);
            }
            // What the Open dialog and macOS hand over; a database's own name is not looked into.
            let own = if name.ends_with(".db") { Ok(path.clone()) } else { Err(format!("\"{name}\" is not a file.")) };
            assert_eq!(real_file(&path), own);
            // macOS hands a folder over with a slash at its end.
            let handed = if name.starts_with("folder") { dir.join(format!("{name}/")) } else { path.clone() };
            assert_eq!(delivered_files(&SessionAllowlist::default(), &[handed]), (vec![], vec![format!("\"{name}\" is not a file.")]));
            assert_eq!(droppable_paths(std::slice::from_ref(&path), real_file), (vec![], vec![]), "{name}");
            assert_eq!(startup_database_paths([path.clone().into_os_string()]), (vec![], vec![]), "{name}");
            let link = dir.join(format!("{name}.link.db"));
            symlink(&path, &link).unwrap();
            let named = format!("\"{name}.link.db\" is a link to {}, which is not a file.", path.display());
            for (route, kept, refused, _) in handed_over(&link) {
                assert_eq!((kept, refused), (vec![], vec![named.clone()]), "{route}, {name}");
            }
        }

        let (named, unnamed) = (dir.join("closed.db"), dir.join("closed"));
        for path in [&named, &unnamed] {
            fs::write(path, b"SQLite format 3\0").unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o000)).unwrap();
        }
        if File::open(&named).is_err() {
            assert_eq!(real_file(&named), Ok(named.clone()), "the engine says why");
            let refused = real_file(&unnamed).unwrap_err();
            assert!(refused.starts_with("\"closed\" could not be looked at (Permission denied"), "{refused}");
            let link = dir.join("link.db");
            symlink(&named, &link).unwrap();
            let refused = real_file(&link).unwrap_err();
            let led = format!("\"link.db\" is a link to {}, which could not be looked at (Permission denied", named.display());
            assert!(refused.starts_with(&led), "{refused}");
        } else {
            eprintln!("part skipped: this user reads a file no mode lets it read");
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    /// A drop, or the arguments of a start, open the files with a database's name among them and
    /// leave every other alone: none is opened to look inside, a database without the extension
    /// included, and no message is shown. So for a database dropped with its `-wal` and `-shm`, and for
    /// many other files at once.
    #[test]
    fn other_files_in_a_drop_or_at_a_start_are_left_alone() {
        let dir = fs::canonicalize(scratch_dir("others-left-alone")).unwrap();
        let named = |name: &str, bytes: &[u8]| {
            fs::write(dir.join(name), bytes).unwrap();
            dir.join(name)
        };
        let (database, last) = (named("x.db", b"SQLite format 3\0"), named("y.db", b"SQLite format 3\0"));
        let mut paths = vec![database.clone(), named("x.db-wal", b"frames"), named("x.db-shm", &[0; 64]), named("History", b"SQLite format 3\0")];
        paths.extend((0..3 * MAX_DROPPED_PATHS).map(|n| named(&format!("{n}.jpg"), b"a picture")));
        paths.push(last.clone());
        let looked = files_looked_into();
        let dropped = droppable_paths(&paths, real_file);
        let started = startup_database_paths(paths.iter().map(|path| path.clone().into_os_string()));
        let looked = files_looked_into() - looked;
        let arguments: Vec<_> = paths.iter().map(|path| path.clone().into_os_string()).collect();
        let apart = [names_a_link(&paths), starts_by_a_link(&arguments)];
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(apart, [false; 2], "taken where they come in, before the call returns");
        assert_eq!(dropped, (vec![database.clone(), last.clone()], vec![]), "a drop");
        assert_eq!(started, (vec![database, last], vec![]), "a start");
        assert_eq!(looked, 0, "files looked into");
    }

    /// Of more databases than a window holds, dropped or in one start, the first ones open and the user
    /// is told of the others.
    #[test]
    fn databases_past_what_a_window_holds_are_told() {
        let dir = fs::canonicalize(scratch_dir("past-a-window")).unwrap();
        let paths: Vec<PathBuf> = (0..MAX_DROPPED_PATHS + 2).map(|n| dir.join(format!("{n}.db"))).collect();
        paths.iter().for_each(|path| fs::write(path, b"SQLite format 3\0").unwrap());
        let of = |many: usize| {
            let paths = &paths[..many];
            [droppable_paths(paths, real_file), startup_database_paths(paths.iter().map(|path| path.clone().into_os_string()))]
        };
        let (all, past) = (of(MAX_DROPPED_PATHS), of(MAX_DROPPED_PATHS + 2));
        fs::remove_dir_all(&dir).unwrap();
        let first = paths[..MAX_DROPPED_PATHS].to_vec();
        assert_eq!(all, [(first.clone(), vec![]), (first.clone(), vec![])]);
        let told = "SQLite Explorer opens at most 16 databases at once. \"16.db\" and any after it were not opened.".to_string();
        assert_eq!(past, [(first.clone(), vec![told.clone()]), (first, vec![told])]);
    }

    /// What has to be looked into is known without opening it, so that the look is done off the main
    /// thread (`hand_over`): a link on every route, and what macOS delivers without a database's
    /// extension unless the session holds it. Nothing else is.
    #[cfg(any(unix, windows))]
    #[test]
    fn what_has_to_be_looked_into_is_known_without_opening_it() {
        #[cfg(unix)]
        use std::os::unix::fs::symlink as link_to_file;
        #[cfg(windows)]
        use std::os::windows::fs::symlink_file as link_to_file;
        let dir = fs::canonicalize(scratch_dir("looked-into")).unwrap();
        let (database, unnamed, held) = (dir.join("x.db"), dir.join("History"), dir.join("held"));
        for path in [&database, &unnamed, &held] {
            fs::write(path, b"SQLite format 3\0").unwrap();
        }
        let (link, dangling) = (dir.join("link.db"), dir.join("dangling"));
        link_to_file(&unnamed, &link).expect("a link (on Windows: Developer Mode, or run elevated)");
        link_to_file(dir.join("gone"), &dangling).unwrap();
        let allowlist = SessionAllowlist::default();
        allowlist.add_picked(held.clone());
        let looked = files_looked_into();
        let missing = dir.join("missing.db");
        for (path, by_macos, elsewhere) in [
            (&database, true, false),
            (&unnamed, true, false),
            (&held, false, false),
            (&missing, true, false),
            (&link, true, true),
            (&dangling, true, true),
        ] {
            assert_eq!(is_looked_into(&allowlist, path), by_macos, "macOS delivers {}", path.display());
            assert_eq!(names_a_link(&[database.clone(), path.clone()]), elsewhere, "a drop of {}", path.display());
            let url = tauri::Url::from_file_path(path).unwrap().to_string();
            for argument in [path.clone().into_os_string(), url.into()] {
                assert_eq!(starts_by_a_link(&["--switch".into(), argument]), elsewhere, "a start with {}", path.display());
            }
        }
        assert_eq!(files_looked_into(), looked, "and none is opened to tell");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// The window a file was handed over to is found again by its state once the file has been
    /// looked into: a window closed meanwhile gets nothing, also where something has made a state
    /// under its label since.
    #[test]
    fn a_window_closed_while_a_file_is_looked_into_is_not_found_again() {
        let windows = Windows::default();
        let state = window_state(&windows, "main");
        assert!(is_current(&windows, "main", &state));
        forget_window(&windows, "main");
        assert!(!is_current(&windows, "main", &state));
        window_state(&windows, "main");
        assert!(!is_current(&windows, "main", &state));
    }

    /// One message names a bounded number of the files that were not opened, and counts the rest.
    #[cfg(unix)]
    #[test]
    fn a_drop_of_many_links_to_other_files_is_told_in_one_message() {
        let dir = fs::canonicalize(scratch_dir("many-links")).unwrap();
        fs::write(dir.join("picture.jpg"), b"a picture").unwrap();
        let links: Vec<PathBuf> = (0..3 * MAX_DROPPED_PATHS).map(|n| dir.join(format!("{n}.db"))).collect();
        links.iter().for_each(|link| std::os::unix::fs::symlink(dir.join("picture.jpg"), link).unwrap());
        let (kept, refused) = droppable_paths(&links, real_file);
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!((kept, refused.len()), (vec![], links.len()));
        let told = for_people(&refused);
        assert!(told.contains("\"0.db\" is a link to") && told.lines().count() < 20, "{told}");
        assert!(told.ends_with(&format!("And {} more.", links.len() - TOLD_AT_ONCE)), "{told}");
    }

    /// The recorded file is the only one a save replaces, so the entry in the folder it writes in
    /// has to be it: with another file there, a link to the recorded one, or nothing, the save is
    /// refused as for a changed file, both folders are as they were, and the next save goes through.
    #[cfg(any(unix, windows))]
    #[test]
    fn a_save_replaces_only_the_recorded_file_in_the_folder_it_opened() {
        #[cfg(unix)]
        use std::os::unix::fs::{symlink as link_to_file, symlink as link_to_folder};
        #[cfg(windows)]
        use std::os::windows::fs::{symlink_dir as link_to_folder, symlink_file as link_to_file};
        fn lead(current: &Path, to: &Path) {
            #[cfg(unix)]
            let _ = fs::remove_file(current);
            #[cfg(windows)]
            let _ = fs::remove_dir(current);
            link_to_folder(to, current).expect("a link (on Windows: Developer Mode, or run elevated)");
        }
        for case in ["another file", "a link to the recorded file", "nothing"] {
            let dir = fs::canonicalize(scratch_dir("opened-folder")).unwrap();
            let (current, v1, v2) = (dir.join("current"), dir.join("v1"), dir.join("v2"));
            fs::create_dir(&v1).unwrap();
            fs::create_dir(&v2).unwrap();
            fs::write(v1.join("x.db"), b"SQLite format 3\0one").unwrap();
            match case {
                "another file" => fs::write(v2.join("x.db"), b"SQLite format 3\0two").unwrap(),
                "nothing" => {}
                _ => link_to_file(v1.join("x.db"), v2.join("x.db")).unwrap(),
            }
            lead(&current, &v1);
            let (allowlist, files, state) = (SessionAllowlist::default(), native::OpenFiles::default(), WindowState::default());
            let path = current.join("x.db");
            allowlist.add_picked(path.clone());
            read_database(&allowlist, &files, &state, "main", path.to_str().unwrap(), None).unwrap();
            assert_generation_current(&state, &path).unwrap();

            lead(&current, &v2);
            let (link, back) = (current.clone(), v1.clone());
            let saved = with_write_hook(
                move |step, _| {
                    if step == WriteStep::Resolved {
                        lead(&link, &back);
                    }
                },
                || write_over_database(&state, &path, b"SQLite format 3\0mine"),
            );
            assert_eq!(saved.map(|_| ()), Err(file_changed_error()), "{case}");
            assert_eq!(fs::read(v1.join("x.db")).unwrap(), b"SQLite format 3\0one", "{case}");
            match case {
                "another file" => assert_eq!(fs::read(v2.join("x.db")).unwrap(), b"SQLite format 3\0two"),
                "nothing" => assert!(fs::symlink_metadata(v2.join("x.db")).is_err()),
                _ => assert!(is_link(&v2.join("x.db")).unwrap(), "the link is still one"),
            }
            for folder in [&v1, &v2] {
                let names: Vec<_> = fs::read_dir(folder).unwrap().map(|entry| entry.unwrap().file_name()).collect();
                assert!(names.iter().all(|name| name == "x.db"), "{case}: left {names:?}");
            }
            assert_generation_current(&state, &path).unwrap();
            write_over_database(&state, &path, b"SQLite format 3\0next").unwrap();
            assert_eq!(fs::read(v1.join("x.db")).unwrap(), b"SQLite format 3\0next", "{case}: the next save");
            fs::remove_dir_all(&dir).unwrap();
        }
    }

    /// A window holds the file it read last under a path it has open. The page names a path, and a
    /// push looks up none it knows, so a read tells the registry where the path led: after a
    /// refresh through a folder link that moved on, the window holds the file it has now and lets
    /// the one before go. A read that is refused changes nothing: the page still has the file before.
    #[cfg(unix)]
    #[test]
    fn a_window_holds_the_file_it_read_last_under_a_path_it_has_open() {
        use std::os::unix::fs::symlink;
        let dir = fs::canonicalize(scratch_dir("holds-what-it-read")).unwrap();
        let current = dir.join("current");
        for (folder, bytes) in [("v1", b"SQLite format 3\0one"), ("v2", b"SQLite format 3\0two")] {
            fs::create_dir(dir.join(folder)).unwrap();
            fs::write(dir.join(folder).join("x.db"), bytes).unwrap();
        }
        symlink(dir.join("v1"), &current).unwrap();
        let (first, second, through) = (dir.join("v1").join("x.db"), dir.join("v2").join("x.db"), current.join("x.db"));
        let (allowlist, files, state) = (SessionAllowlist::default(), native::OpenFiles::default(), WindowState::default());
        allowlist.add_picked(through.clone());
        let read = |max| read_database(&allowlist, &files, &state, "main", through.to_str().unwrap(), max);
        let push = || native::sync_reported(&files, "main", std::slice::from_ref(&through)).unwrap().installed;
        let held = |path: &Path| native::holder_of(&files, path).is_some();
        read(None).unwrap();
        assert_eq!((push(), held(&first), held(&second)), (1, true, false));

        fs::remove_file(&current).unwrap();
        symlink(dir.join("v2"), &current).unwrap();
        assert_eq!((push(), held(&first), held(&second)), (1, true, false), "a push looks up no path it knows");
        assert!(read(Some(4)).unwrap_err().starts_with("ERR_FILE_TOO_LARGE: "));
        assert_eq!((push(), held(&first), held(&second)), (1, true, false), "a read that was refused");

        assert_eq!(read(None).unwrap(), b"SQLite format 3\0two");
        assert!(held(&first) && held(&second), "both, until the page says what it has");
        assert_eq!((push(), held(&first), held(&second)), (1, false, true), "the file it read");
        assert!(native::claim_native(&files, &second, "db-2").is_err(), "another window is refused it");
        assert!(native::claim_native(&files, &first, "db-2").is_ok(), "and may open the other");

        // The link moves on while the file is read: the window has the file the bytes came from.
        let (link, away) = (current.clone(), dir.join("v1"));
        let moves = move |_| {
            fs::remove_file(&link).unwrap();
            symlink(&away, &link).unwrap();
        };
        READ_HOOK.with(|slot| *slot.borrow_mut() = Some(Box::new(moves)));
        let during = read(None);
        READ_HOOK.with(|slot| *slot.borrow_mut() = None);
        assert_eq!(during.unwrap(), b"SQLite format 3\0two");
        assert_eq!((push(), held(&first), held(&second)), (1, false, true), "the file it was handed");
        assert_eq!(assert_generation_current(&state, &through), Err(file_changed_error()), "the link leads elsewhere");
        fs::remove_file(&current).unwrap();
        symlink(dir.join("v2"), &current).unwrap();
        assert_eq!(assert_generation_current(&state, &through), Ok(()), "and there again");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// An in-place save writes only over the file its database was read from. A folder link on
    /// the path that leads elsewhere since, here to the folder of another database this window
    /// has open, makes it a changed file: neither file is written, and the edits stay.
    #[cfg(any(unix, windows))]
    #[test]
    fn a_save_writes_only_over_the_file_its_database_was_read_from() {
        #[cfg(unix)]
        use std::os::unix::fs::symlink as link_to_folder;
        #[cfg(windows)]
        use std::os::windows::fs::symlink_dir as link_to_folder;
        let dir = fs::canonicalize(scratch_dir("save-its-own")).unwrap();
        let current = dir.join("current");
        let lead_to = |folder: &str| {
            #[cfg(unix)]
            let _ = fs::remove_file(&current);
            #[cfg(windows)]
            let _ = fs::remove_dir(&current);
            link_to_folder(dir.join(folder), &current).expect("a link (on Windows: Developer Mode, or run elevated)");
        };
        let (first, second, through) = (dir.join("v1").join("x.db"), dir.join("v2").join("x.db"), current.join("x.db"));
        for (path, bytes) in [(&first, b"SQLite format 3\0one"), (&second, b"SQLite format 3\0two")] {
            fs::create_dir(path.parent().unwrap()).unwrap();
            fs::write(path, bytes).unwrap();
        }
        lead_to("v1");
        let allowlist = SessionAllowlist::default();
        let (files, state) = (native::OpenFiles::default(), WindowState::default());
        let read = |path: &Path| read_database(&allowlist, &files, &state, "main", path.to_str().unwrap(), None).unwrap();
        for path in [&through, &second] {
            allowlist.add_picked(path.clone());
            read(path);
        }
        assert_eq!(assert_generation_current(&state, &through), Ok(()), "control: the link leads where it did");

        lead_to("v2");
        let changed = Err(file_changed_error());
        assert_eq!(assert_generation_current(&state, &through), changed);
        assert_eq!(write_over_database(&state, &through, b"SQLite format 3\0mine").map(|_| ()), changed, "right before the rename");
        assert_eq!(fs::read(&first).unwrap(), b"SQLite format 3\0one");
        assert_eq!(fs::read(&second).unwrap(), b"SQLite format 3\0two");
        assert_eq!(assert_generation_current(&state, &second), Ok(()), "the other database still saves");
        lead_to("v1");
        assert_eq!(assert_generation_current(&state, &through), Ok(()), "the link leads there again");

        // Read again where the link leads now, the database is that file's and no longer the first's.
        lead_to("v2");
        assert_eq!(read(&through), b"SQLite format 3\0two");
        lead_to("v1");
        assert_eq!(assert_generation_current(&state, &through), changed);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// One file under two spellings in one window, by a folder link and, where the volume
    /// ignores case, by case: a save, and the save after it, go through under the spelling that
    /// read the file or wrote it last (a Save As adoption included), and are refused under the
    /// other, whose image is from before that write.
    #[cfg(any(unix, windows))]
    #[test]
    fn a_save_under_another_spelling_of_the_file_does_not_undo_the_last() {
        #[cfg(unix)]
        use std::os::unix::fs::symlink as link_to_folder;
        #[cfg(windows)]
        use std::os::windows::fs::symlink_dir as link_to_folder;
        let dir = fs::canonicalize(scratch_dir("two-spellings")).unwrap();
        let folder = dir.join("folder");
        fs::create_dir(&folder).unwrap();
        link_to_folder(&folder, dir.join("alias")).expect("a link (on Windows: Developer Mode, or run elevated)");
        let (db, aliased, upper) = (folder.join("x.db"), dir.join("alias").join("x.db"), folder.join("X.DB"));
        fs::write(&db, b"SQLite format 3\0read").unwrap();
        let ignores_case = fs::metadata(&upper).is_ok();
        for other in [Some(&aliased), ignores_case.then_some(&upper)].into_iter().flatten() {
            let allowlist = SessionAllowlist::default();
            let (files, state) = (native::OpenFiles::default(), WindowState::default());
            let save = |path: &Path, bytes: &[u8]| -> Result<(), String> {
                assert_generation_current(&state, path)?;
                let published = write_over_database(&state, path, bytes)?;
                record_written(&state, path, bytes, published);
                Ok(())
            };
            for path in [&db, other] {
                allowlist.add_picked(path.clone());
                read_database(&allowlist, &files, &state, "main", path.to_str().unwrap(), None).unwrap();
            }
            // Each round saves bytes of its own: a new file can be given the number of one just
            // deleted (ext4), and one with the recorded number and bytes is the recorded one.
            for (saves, refused, twice) in [(&db, other, b"SQLite format 3\0twice"), (other, &db, b"SQLite format 3\0again")] {
                assert_eq!(save(saves, b"SQLite format 3\0once"), Ok(()), "{}", saves.display());
                assert_eq!(save(saves, twice), Ok(()), "{}", saves.display());
                assert_eq!(save(refused, b"SQLite format 3\0older"), Err(file_changed_error()), "{}", refused.display());
                assert_eq!(fs::read(&db).unwrap(), twice);
                read_database(&allowlist, &files, &state, "main", refused.to_str().unwrap(), None).unwrap();
            }
            // A Save As that adopts the path, then saves.
            let published = write_published(other, b"SQLite format 3\0adopted").unwrap();
            record_written(&state, other, b"SQLite format 3\0adopted", published);
            assert_eq!(save(other, b"SQLite format 3\0saved"), Ok(()));
            assert_eq!(save(&db, b"SQLite format 3\0older"), Err(file_changed_error()));
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    /// A link put at a path after the path was handed over is not taken for the user's
    /// choice, however the path comes again and also before its file was first read: it is not
    /// resolved into a grant of what it leads to, and neither engine follows it. A pick in the
    /// Open dialog is a new choice.
    #[cfg(unix)]
    #[test]
    fn a_link_put_at_a_path_after_it_was_handed_over_is_not_resolved() {
        use std::os::unix::fs::symlink;
        let dir = scratch_dir("link-after");
        let (shared, private) = (dir.join("shared"), dir.join("private"));
        fs::create_dir_all(shared.join("sub")).unwrap();
        fs::create_dir_all(&private).unwrap();
        fs::write(private.join("x.db"), b"SQLite format 3\0private").unwrap();
        let elsewhere = fs::canonicalize(private.join("x.db")).unwrap();
        for (case, read_first) in [("read before", true), ("not read yet", false)] {
            let path = shared.join("sub").join("x.db");
            fs::write(&path, b"SQLite format 3\0mine").unwrap();
            let allowlist = SessionAllowlist::default();
            let (files, state) = (native::OpenFiles::default(), WindowState::default());
            let spelled = path.to_str().unwrap().to_string();
            allowlist.add_delivered(opened_file(&allowlist, &path).unwrap());
            if read_first {
                read_database(&allowlist, &files, &state, "main", &spelled, None).unwrap();
            }
            fs::remove_file(&path).unwrap();
            symlink(&elsewhere, &path).unwrap();
            let again = opened_file(&allowlist, &path).unwrap();
            assert_eq!(again, path, "{case}: not its target");
            allowlist.add_delivered(again);
            assert!(assert_allowlisted(&allowlist, &elsewhere).is_err(), "{case}: the target is not granted");
            let read = read_database(&allowlist, &files, &state, "main", &spelled, None);
            assert!(read.as_ref().is_err_and(|e| e.contains("ERR_FILE_LINKED")), "{case}: read {read:?}");
            let bound = native::resolve_bound_path(&allowlist, &path);
            assert!(bound.as_ref().is_err_and(|e| e.contains("ERR_FILE_LINKED")), "{case}: bound {bound:?}");
            assert_eq!(real_file(&path), Ok(elsewhere.clone()), "{case}: picked in the dialog");
            fs::remove_file(&path).unwrap();
        }

        // The same for a folder on the path.
        let path = shared.join("sub").join("x.db");
        fs::write(&path, b"SQLite format 3\0mine").unwrap();
        let allowlist = SessionAllowlist::default();
        allowlist.add_picked(real_file(&path).unwrap());
        fs::rename(shared.join("sub"), shared.join("away")).unwrap();
        symlink(&private, shared.join("sub")).unwrap();
        assert_eq!(opened_file(&allowlist, &path), Ok(path.clone()));
        assert!(native::resolve_bound_path(&allowlist, &path).unwrap_err().contains("ERR_FILE_LINKED"));
        fs::remove_dir_all(&dir).unwrap();
    }

    /// An Open Recent entry is an earlier pick and names the file itself, so a link at its name
    /// was put there since. A click opens nothing then, whether or not the session holds the
    /// path (a new session holds none): what the link leads to is not granted and the list
    /// stays as it is. An ordinary file opens, and so does one reached through a link in a
    /// folder further up. The click itself is held on the source: no unit test has a menu.
    #[cfg(any(unix, windows))]
    #[test]
    fn an_open_recent_entry_that_is_a_link_now_opens_nothing() {
        #[cfg(unix)]
        use std::os::unix::fs::{symlink as link_to_file, symlink as link_to_folder};
        #[cfg(windows)]
        use std::os::windows::fs::{symlink_dir as link_to_folder, symlink_file as link_to_file};
        let dir = scratch_dir("recent-link");
        let (shared, private) = (dir.join("shared"), dir.join("private"));
        fs::create_dir_all(&shared).unwrap();
        fs::create_dir_all(&private).unwrap();
        let (entry, other) = (shared.join("x.db"), private.join("other.db"));
        fs::write(&entry, b"SQLite format 3\0mine").unwrap();
        fs::write(&other, b"SQLite format 3\0other").unwrap();
        link_to_folder(&shared, dir.join("folder")).expect("a link (on Windows: Developer Mode, or run elevated)");
        assert_eq!(recent_link_refusal(&entry), None);
        assert_eq!(recent_link_refusal(&dir.join("folder").join("x.db")), None, "a link in a folder further up");

        fs::remove_file(&entry).unwrap();
        link_to_file(&other, &entry).unwrap();
        let leads_to = fs::canonicalize(&other).unwrap();
        assert_eq!(
            recent_link_refusal(&entry),
            Some(format!(
                "\"x.db\" is a link to {} now, so it was not opened from Open Recent. To open that file, use File > Open Database.",
                path_for_people(&leads_to)
            ))
        );
        // A link put there after that look: the path is delivered as it is, and not followed.
        let allowlist = SessionAllowlist::default();
        allowlist.add_delivered(entry.clone());
        let spelled = entry.to_str().unwrap();
        let read = read_database(&allowlist, &native::OpenFiles::default(), &WindowState::default(), "main", spelled, None);
        assert!(read.as_ref().is_err_and(|e| e.contains("ERR_FILE_LINKED")), "read {read:?}");
        assert!(native::resolve_bound_path(&allowlist, &entry).is_err_and(|e| e.contains("ERR_FILE_LINKED")));
        for path in [&other, &leads_to] {
            assert!(assert_allowlisted(&allowlist, path).is_err(), "what the link leads to is granted");
        }
        fs::remove_dir_all(&dir).unwrap();

        let source = include_str!("lib.rs");
        let click = source.split("id if id.starts_with(RECENT_MENU_PREFIX) => {").nth(1).expect("the click");
        let click = &click[..click.find("\"clear-recents\" =>").expect("the next item")];
        let refused = click.find("recent_link_refusal(&path)").expect("the click asks");
        let answered = refused + click[refused..].find("return;").expect("and stops there");
        assert!(answered < click.find("open_into_window(").expect("the open"), "before anything is opened");
        assert!(!click[refused..answered].contains("_recents("), "and changes no entry");
        let open = source.split("fn open_into_window(").nth(1).expect("open_into_window");
        for (part, code) in [("the click", click), ("the open", &open[..open.find("\n}\n").expect("its end")])] {
            assert!(!code.contains("opened_file(") && !code.contains("real_file("), "{part} resolves the entry");
        }
    }

    /// Every way a path comes in resolves it before anything keeps it, and no command does
    /// with a path the page sends. No unit test can show a dialog or make a window, so this
    /// is held on the source.
    #[test]
    fn a_link_is_resolved_before_the_path_is_kept_and_never_for_the_page() {
        let source = include_str!("lib.rs");
        let live = &source[..source.find("#[cfg(test)]\nmod tests").expect("tests module")];
        let body = |start: &str| {
            let rest = live.split(start).nth(1).unwrap_or_else(|| panic!("{start}"));
            &rest[..rest.find("\n}\n").expect("its end")]
        };
        let before = |start: &str, first: &str, then: &str| {
            let body = body(start);
            let first = body.find(first).unwrap_or_else(|| panic!("{start}: {first}"));
            assert!(first < body.find(then).unwrap_or_else(|| panic!("{start}: {then}")), "{start}");
        };
        before("async fn pick_database(", "keep_picked(&app.state::<SessionAllowlist>(), &path)?;", "list_picked(&app, &path);");
        // Save As lists the file it made the database's, once it is written; an export is not listed.
        before("async fn save_file_as(", "let published = write_published(&path, &bytes)?;\n        if adopt {", "list_picked(&app, &path);\n        }");
        for kept in ["fs::metadata(&path)", ".file_name()", "add_picked(path.clone())"] {
            before("fn keep_picked(", "let path = real_file(picked)?;", kept);
        }
        let part = |start: &str, end: &str| {
            let rest = live.split(start).nth(1).unwrap_or_else(|| panic!("{start}"));
            &rest[..rest.find(end).unwrap_or_else(|| panic!("{start}: {end}"))]
        };
        // A drop, a delivery and a start go through `hand_over`, which looks into a file on another
        // thread and grants, lists and opens what came of it on this one.
        for (route, code, files, apart) in [
            ("a drop", part("tauri::DragDropEvent::Drop { paths, .. }) => {", "tauri::WindowEvent::CloseRequested"), "droppable_paths(&paths, |path| opened_file(allowlist, path))", "names_a_link(paths)"),
            ("a delivery", part("tauri::RunEvent::Opened { urls } => {", "tauri::RunEvent::Exit"), "delivered_files(allowlist, &paths)", "is_looked_into(&app.state::<SessionAllowlist>(), path)"),
            ("a start", part("let arguments: Vec<_> = std::env::args_os()", "Ok(())"), "startup_database_paths(arguments)", "starts_by_a_link(&arguments)"),
        ] {
            assert!(code.contains("hand_over(") && code.contains(files) && code.contains(apart), "{route}: {code}");
            for on_main in ["open_into_window(", "drop_into_window(", "tell_user("] {
                assert!(!code.contains(on_main), "{route}: {on_main}");
            }
        }
        assert!(body("fn delivered_files(").contains("opened_file(allowlist, path)"));
        before("fn hand_over(", "look_apart(LOOK_WAIT, look,", "app.run_on_main_thread(");
        before("fn hand_over(", "app.run_on_main_thread(", "is_current(");
        before("fn hand_over(", "is_current(", ".looked(id, look)");
        for taken in ["real_file(", "opened_file(", "add_delivered(", "_recents("] {
            assert!(!body("fn hand_over(").contains(taken) && !body("fn open_due(").contains(taken), "{taken}");
        }
        before("fn startup_database_paths(", "real_file(&path)", "resolve_for_guard(&path)");
        // The definition, `opened_file`, the Open dialog and a start, which holds no path yet.
        assert_eq!(live.matches("real_file(").count(), 4, "the Open dialog alone starts over");
        for command in live.split("\n#[tauri::command").skip(1) {
            let command = &command[..command.find("\n}\n").expect("its end")];
            if !command.contains("async fn pick_database(") {
                for resolves in ["real_file(", "opened_file(", "keep_picked("] {
                    assert!(!command.contains(resolves), "{command}");
                }
            }
        }
    }

    /// `database_unchanged` (its body, `database_still_read`) refuses every file the
    /// WebAssembly read refuses, with the read's own sentence, because both go through
    /// one gate (`admit_database_read`); and asking takes this window's provisional
    /// hold, as the read does, so another window's read is refused after it.
    #[cfg(unix)]
    #[test]
    fn whether_a_database_is_unchanged_is_asked_behind_the_reads_own_gate() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch_dir("unchanged-gate");
        let db = dir.join("kept.db");
        fs::write(&db, b"SQLite format 3\0kept").unwrap();
        let allowlist = SessionAllowlist::default();
        let files = native::OpenFiles::default();
        let both = |allowlist: &SessionAllowlist, path: &Path, max: Option<u64>| {
            let spelled = path.to_str().unwrap();
            let read = read_database(allowlist, &files, &WindowState::default(), "main", spelled, max).map(|_| ());
            let asked = database_still_read(allowlist, &files, &WindowState::default(), "main", spelled, max).map(|_| ());
            (read, asked)
        };
        let mut wrong = Vec::new();
        let mut expect = |case: &str, (read, asked): (Result<(), String>, Result<(), String>), refusal: &dyn Fn(&str) -> bool| {
            if !(read.as_ref().is_err_and(|e| refusal(e)) && read == asked) {
                wrong.push(format!("{case}: read {read:?}, asked {asked:?}"));
            }
        };

        expect("not picked", both(&allowlist, &db, None), &|e| e.starts_with("path not allowlisted: "));
        allowlist.add_picked(db.clone());
        expect("over the page's size bound", both(&allowlist, &db, Some(4)), &|e| e.starts_with("ERR_FILE_TOO_LARGE: "));

        // Another window's read holds it (as its open does until its page reports it).
        // The refusals above held it for this window first (the hold comes before the
        // descriptor's checks, for both): let it go, as this window's close would.
        native::forget_window_holds(&files, "main");
        native::admit_wasm_read(&files, &db, "other").unwrap();
        expect("open in another window", both(&allowlist, &db, None), &|e| e.contains("kept.db") && e.contains("already open"));
        native::forget_window_holds(&files, "other");

        let journal = dir.join("kept.db-journal");
        let mut hot = JOURNAL_MAGIC.to_vec();
        hot.resize(512, 0);
        fs::write(&journal, &hot).unwrap();
        expect("a rollback journal beside it", both(&allowlist, &db, None), &|e| e.starts_with("ERR_DATABASE_HAS_JOURNAL: "));
        fs::remove_file(&journal).unwrap();

        let folder = dir.join("folder.db");
        fs::create_dir(&folder).unwrap();
        allowlist.add_picked(folder.clone());
        expect("a folder at the picked path", both(&allowlist, &folder, None), &|e| e.contains("not a regular file"));

        let gone = dir.join("gone.db");
        allowlist.add_picked(gone.clone());
        expect("gone from its name", both(&allowlist, &gone, None), &|e| !e.is_empty());

        let locked = dir.join("locked");
        fs::create_dir_all(&locked).unwrap();
        fs::write(locked.join("x.db"), b"SQLite format 3\0").unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        let hidden = locked.join("x.db");
        allowlist.add_picked(hidden.clone());
        let unresolvable = both(&allowlist, &hidden, None);
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
        expect("a location the volume will not resolve", unresolvable, &|e| e.starts_with("ERR_FILE_UNRESOLVABLE: "));

        // Asking holds the file for this window, as the read does.
        let state = WindowState::default();
        database_still_read(&allowlist, &files, &state, "main", db.to_str().unwrap(), None).unwrap();
        let elsewhere = read_database(&allowlist, &files, &WindowState::default(), "other", db.to_str().unwrap(), None);
        if !elsewhere.as_ref().is_err_and(|e| e.contains("already open")) {
            wrong.push(format!("the question took no hold: another window read {elsewhere:?}"));
        }
        fs::remove_dir_all(&dir).unwrap();
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// A database read with a program that writes the file played by `other`, which is called
    /// at each `ReadStep` with how often that step came: what the page is handed, and how
    /// often the file was read.
    fn read_beside(state: &WindowState, db: &Path, mut other: impl FnMut(ReadStep, usize) + 'static) -> (Result<Vec<u8>, String>, usize) {
        let allowlist = SessionAllowlist::default();
        allowlist.add_picked(db.to_path_buf());
        let files = native::OpenFiles::default();
        let reads = std::rc::Rc::new(std::cell::Cell::new(0));
        let (counted, mut again) = (reads.clone(), 0);
        let hook = move |step| {
            let nth = match step {
                ReadStep::Read => counted.replace(counted.get() + 1) + 1,
                ReadStep::Again => {
                    again += 1;
                    again
                }
            };
            other(step, nth)
        };
        READ_HOOK.with(|slot| *slot.borrow_mut() = Some(Box::new(hook)));
        let read = read_database(&allowlist, &files, state, "main", db.to_str().unwrap(), None);
        READ_HOOK.with(|slot| *slot.borrow_mut() = None);
        (read, reads.get())
    }

    /// The journal of a transaction under way beside `db`.
    fn put_journal(db: &Path) {
        let mut hot = JOURNAL_MAGIC.to_vec();
        hot.resize(512, 0);
        fs::write(db.with_extension("db-journal"), &hot).unwrap();
    }

    /// Another program writes the file while it is read for the WebAssembly engine: the page
    /// is handed the file as it is after that write, never the bytes read meanwhile. A file
    /// nobody writes, or whose attributes alone change, is read once and not hashed again.
    #[test]
    fn a_database_written_while_it_is_read_is_read_again() {
        use ReadStep::{Again, Read};
        const BEFORE: &[u8] = b"SQLite format 3\0before";
        const AFTER: &[u8] = b"SQLite format 3\0after.";
        const LONGER: &[u8] = b"SQLite format 3\0after, and longer";
        let dir = scratch_dir("written-while-read");
        let db = dir.join("x.db");
        let write = |bytes: &'static [u8]| {
            let db = db.clone();
            move || fs::OpenOptions::new().write(true).open(&db).unwrap().write_all(bytes).unwrap()
        };
        type Other = Box<dyn FnMut(ReadStep, usize)>;
        let (same_size, longer) = (write(AFTER), write(LONGER));
        let cases: [(&str, Other, &[u8], usize); 5] = [
            ("nobody writes", Box::new(|_, _| ()), BEFORE, 1),
            ("an attribute changes", {
                let db = db.clone();
                Box::new(move |_, _| assert!(move_change_time_only(&db)))
            }, BEFORE, 1),
            ("written at the same size", {
                let db = db.clone();
                Box::new(move |step, nth| if (step, nth) == (Read, 1) {
                    same_size();
                    move_write_time(&db);
                })
            }, AFTER, 2),
            ("written longer, its write time put back", {
                let db = db.clone();
                Box::new(move |step, nth| if (step, nth) == (Read, 1) {
                    let modified = fs::metadata(&db).unwrap().modified().unwrap();
                    longer();
                    fs::OpenOptions::new().write(true).open(&db).unwrap().set_modified(modified).unwrap();
                })
            }, LONGER, 2),
            // Nothing of the transaction is in the file yet; its journal is still there at the
            // second look, and gone at the third.
            ("a transaction begins and ends", {
                let db = db.clone();
                Box::new(move |step, nth| match (step, nth) {
                    (Read, 1) => put_journal(&db),
                    (Again, 2) => fs::remove_file(db.with_extension("db-journal")).unwrap(),
                    _ => (),
                })
            }, BEFORE, 2),
        ];
        let mut wrong = Vec::new();
        for (case, other, want, times) in cases {
            fs::write(&db, BEFORE).unwrap();
            let state = WindowState::default();
            let digested = FILES_DIGESTED.with(|files| files.get());
            let (read, reads) = read_beside(&state, &db, other);
            let digested = FILES_DIGESTED.with(|files| files.get()) - digested;
            let _ = fs::remove_file(db.with_extension("db-journal"));
            // What was handed over is what the record is of.
            let saved = assert_generation_current(&state, &db);
            if read.as_deref() != Ok(want) || (reads, digested) != (times, 0) || saved.is_err() {
                let read = read.map(|bytes| String::from_utf8_lossy(&bytes).into_owned());
                wrong.push(format!("{case}: {read:?}, {reads} reads, {digested} hashed again, the next save {saved:?}"));
            }
        }
        fs::remove_dir_all(&dir).unwrap();
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// A program that writes the file all the time, or whose transaction does not end: the
    /// read ends in a sentence, soon (none begins once the ones before it took long), and what
    /// this window read before stays what its next save is checked against.
    #[test]
    fn a_database_that_is_written_all_the_time_is_refused_in_words() {
        let dir = scratch_dir("written-all-the-time");
        let db = dir.join("x.db");
        let mut wrong = Vec::new();
        for (case, code, times, saves) in [
            ("written at every read", "ERR_DATABASE_LOCKED: Another program is writing \"x.db\"", 4, false),
            ("a journal that stays", "ERR_DATABASE_HAS_JOURNAL: \"x.db\"", 1, true),
        ] {
            fs::write(&db, b"SQLite format 3\0before").unwrap();
            let state = WindowState::default();
            read_beside(&state, &db, |_, _| ()).0.unwrap();
            let theirs = db.clone();
            let (read, reads) = read_beside(&state, &db, move |step, _| {
                if step == ReadStep::Read {
                    if saves {
                        put_journal(&theirs);
                    } else {
                        fs::OpenOptions::new().write(true).open(&theirs).unwrap().write_all(b"SQLite format 3\0theirs").unwrap();
                        move_write_time(&theirs);
                    }
                }
            });
            let _ = fs::remove_file(db.with_extension("db-journal"));
            let saved = assert_generation_current(&state, &db);
            if !read.as_ref().is_err_and(|e| e.starts_with(code)) || reads != times || saved.is_ok() != saves {
                wrong.push(format!("{case}: {read:?}, {reads} reads, the next save {saved:?}"));
            }
        }
        fs::remove_dir_all(&dir).unwrap();
        assert!(wrong.is_empty(), "{wrong:#?}");
        assert!(reads_again(1, Duration::ZERO) && !reads_again(DATABASE_READS, Duration::ZERO));
        assert!(!reads_again(1, DATABASE_READS_WITHIN));
    }

    /// `database_unchanged`'s answer: true only while this window's record of the file
    /// is its read of it under the same spelling, at the generation the file still has.
    /// No record (never read here, or a new window: the record dies with
    /// `WindowState`), another spelling, a write by another program or another window,
    /// a replacement, and this window's own Save or Save As adoption are all false.
    #[cfg(unix)]
    #[test]
    fn a_database_is_unchanged_only_for_this_windows_read_of_it_under_the_same_spelling() {
        use std::io::Write;
        let dir = scratch_dir("unchanged-answer");
        let db = dir.join("kept.db");
        fs::write(&db, b"SQLite format 3\0kept").unwrap();
        let spelled = db.to_str().unwrap().to_string();
        std::os::unix::fs::symlink(&dir, dir.join("alias")).unwrap();
        let alias = dir.join("alias").join("kept.db").to_str().unwrap().to_string();
        let allowlist = SessionAllowlist::default();
        allowlist.add_picked(db.clone());
        allowlist.add_picked(PathBuf::from(&alias));
        let files = native::OpenFiles::default();
        let state = WindowState::default();
        let ask = |path: &str| database_still_read(&allowlist, &files, &state, "main", path, None).unwrap();
        let read = |path: &str| read_database(&allowlist, &files, &state, "main", path, None).unwrap();

        assert!(!ask(&spelled), "never read in this window");
        assert_eq!(read(&spelled), b"SQLite format 3\0kept");
        assert!(ask(&spelled), "untouched since this window's read");
        assert!(ask(&spelled), "asking changes nothing");
        assert!(!ask(&alias), "another spelling of the same file");
        read(&alias);
        assert!(ask(&alias) && !ask(&spelled), "the last read is the one under the other spelling");
        read(&spelled);

        // Another program's in-place write.
        let mut file = fs::OpenOptions::new().append(true).open(&db).unwrap();
        file.write_all(b" theirs").unwrap();
        drop(file);
        assert!(!ask(&spelled), "written since the read");
        read(&spelled);
        assert!(ask(&spelled));

        // Replaced by a file of the same bytes: a new inode.
        let replacement = dir.join("replacement.db");
        fs::write(&replacement, fs::read(&db).unwrap()).unwrap();
        fs::rename(&replacement, &db).unwrap();
        assert!(!ask(&spelled), "replaced since the read");
        read(&spelled);

        // This window's own Save, and a Save As that adopts the path: each records the
        // generation it wrote, with no spelling.
        write_atomically(&db, b"SQLite format 3\0saved").unwrap();
        record_written(&state, &db, b"SQLite format 3\0saved", None);
        assert!(!ask(&spelled), "saved since the read");
        read(&spelled);
        assert!(ask(&spelled));

        // A window that closed took its record with it: a new window has none.
        native::forget_window_holds(&files, "main");
        let new_window = WindowState::default();
        assert!(!database_still_read(&allowlist, &files, &new_window, "db-1", &spelled, None).unwrap());
        native::forget_window_holds(&files, "db-1");

        // A second window opens the file: this window's question is refused as its
        // read would be; once that window wrote it and let it go, the answer is false.
        native::admit_wasm_read(&files, &db, "db-1").unwrap();
        let held = database_still_read(&allowlist, &files, &state, "main", &spelled, None);
        assert!(held.as_ref().is_err_and(|e| e.contains("already open")), "{held:?}");
        write_atomically(&db, b"SQLite format 3\0db-1").unwrap();
        native::forget_window_holds(&files, "db-1");
        assert!(!ask(&spelled), "written by the other window");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// The other end of the same mechanism: the push has to actually be
    /// wired into `set_unsaved_state`, and it has to be the ABSENT-vs-empty
    /// shape. No unit test can invoke the command, so this is pinned on the
    /// source next to the primitives' own tests in native.rs.
    #[test]
    fn the_unsaved_push_carries_this_windows_open_files() {
        let source = include_str!("lib.rs");
        let body = source
            .split("fn set_unsaved_state")
            .nth(1)
            .expect("set_unsaved_state's definition");
        let body = &body[..body.find("fn allowlisted_open_paths").unwrap_or(body.len())];
        assert!(
            body.contains("open_paths: Option<Vec<String>>"),
            "absent must be distinguishable from empty, or an old bundle releases every hold"
        );
        let narrowed = body
            .find("allowlisted_open_paths")
            .expect("the reported set must be narrowed to what the user picked");
        let installed = body
            .find("sync_reported")
            .expect("the reported set must reach the app-global registry");
        assert!(narrowed < installed, "narrow before installing, not after");
        assert!(
            body.contains("window.label()"),
            "the set must be keyed by THIS window"
        );

        // The bridge half. `openPaths: null` when the host does not supply
        // an array is the whole absent-vs-empty contract on the JS side.
        let bridge = include_str!("../bridge.js");
        assert!(
            bridge.contains("openPaths: Array.isArray(openPaths) ? openPaths.map(String) : null"),
            "bridge.js must forward the open-path list and send null (not []) when it has none"
        );

        // …and the SHIPPED viewer bundle must actually call it with three
        // arguments. A bundle that predates the open-path push degrades to
        // "this window does not report", which is safe but leaves WASM-only
        // duplicate opens uncovered — exactly the residue this closes — so
        // catch the skew at build time rather than in a smoke pass.
        //
        // Asserted on ARITY, not on parameter names: the bundle is minified,
        // so `openPaths` is renamed to a single letter and only the shape of
        // the call site survives.
        let bundle = fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../viewer-dist/web/viewer.html"),
        )
        .expect("the built viewer bundle");
        let call = bundle
            .split("setUnsavedState?.(")
            .nth(1)
            .expect("viewer-dist does not push its unsaved state at all");
        let args = &call[..call.find(')').expect("an unterminated call")];
        assert_eq!(
            args.matches(',').count(),
            2,
            "viewer-dist predates the open-path push (call args: {args:?}); \
             rebuild it — npm run build:viewer"
        );
    }

    /// `bundle.fileAssociations` is the Info.plist side of `DB_EXTENSIONS`; JSON can't
    /// carry the cross-reference comment, so this test is what actually holds the two
    /// lists in lockstep.
    #[test]
    fn file_associations_mirror_db_extensions() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json"))
            .expect("tauri.conf.json parses");
        let exts: Vec<&str> = conf["bundle"]["fileAssociations"][0]["ext"]
            .as_array()
            .expect("fileAssociations[0].ext is an array")
            .iter()
            .map(|v| v.as_str().expect("ext entries are strings"))
            .collect();
        assert_eq!(exts, DB_EXTENSIONS);
    }

    /// `save_file_as` is one command with two meanings, and the whole difference —
    /// whether the destination becomes writable in place for the rest of the session
    /// — hangs on one header. Nothing in Tauri keeps the two ends in step, and a drift
    /// is not harmless in either direction: lose the header and Save As writes the
    /// bytes but leaves the database unable to save over the file the user just
    /// picked; set it on the EXPORT wrapper and every CSV/blob/copy the user exports
    /// becomes silently overwritable by the page.
    #[test]
    fn the_save_as_adopt_header_matches_the_bridge() {
        let bridge = include_str!("../bridge.js");
        let literal = format!("'{ADOPT_HEADER}': '{ADOPT_HEADER_VALUE}'");
        assert!(
            bridge.contains(&literal),
            "bridge.js does not send {literal}: Save As cannot adopt its path"
        );
        assert_eq!(
            bridge.matches(&format!("'{ADOPT_HEADER}'")).count(),
            1,
            "exactly one bridge method may request the allowlist grant (saveDatabaseAs)"
        );
        // …and the shell reads that same constant and actually acts on it. No unit
        // test can invoke the command (it needs a live AppHandle and a dialog), so
        // the wiring is pinned on the source the way the read guard's is.
        let source = include_str!("lib.rs");
        let body = source
            .split("async fn save_file_as")
            .nth(1)
            .expect("save_file_as");
        let body = &body[..body.find("fn urlencoding_decode").unwrap_or(body.len())];
        assert!(body.contains(".get(ADOPT_HEADER)"), "the header is not read");
        assert!(
            body.contains("if adopt {") && body.contains("SessionAllowlist"),
            "the grant is not wired to the flag: Save As could not adopt its path"
        );
    }

    /// The File menu is the ONLY way to reach `exportDb`: the whole-database export is
    /// implemented on both engines and covered by the viewer's unit tests, but for one
    /// release it had no entry point at all. The viewer half is pinned in
    /// `viewer/tests/unit/desktop_ui_surface.test.ts` (it greps the built bundle);
    /// this is the shell half.
    #[test]
    fn the_file_menu_offers_the_whole_database_export() {
        let source = include_str!("lib.rs");
        // Both needles are BUILT, never written out: `include_str!` pulls this test in
        // too, so a literal would match itself and prove nothing.
        let quoted = format!("{q}export-db{q}", q = '"');
        assert!(source.contains(&quoted), "no export-db menu item");
        // Defined AND in the File submenu's item list — a MenuItem nobody adds to a
        // menu is exactly the unreachable-feature shape this test exists to catch.
        let file_menu = source
            .split(&format!("{q}File{q},", q = '"'))
            .nth(1)
            .expect("the File submenu");
        let file_menu = &file_menu[..file_menu.find(")?;").unwrap_or(file_menu.len())];
        assert!(
            file_menu.contains("&export,"),
            "export-db exists but is not in the File menu"
        );
        // It must ride the default passthrough arm, not be intercepted shell-side:
        // the viewer owns the export (it picks native vs WASM and reports the result).
        assert!(
            !source.contains(&format!("{quoted} =>")),
            "export-db must fall through to the per-window menu emit"
        );
    }

    // -- CSV/JSON import: a read-only grant on its own list --------------------

    #[test]
    fn import_snapshot_refuses_changed_source_bytes_and_metadata() {
        for replacement in [b"id\n2\n".as_slice(), b"id\n2\n3\n".as_slice(), b"id\n".as_slice()] {
            let dir = std::env::temp_dir().join(format!("sqlite-import-generation-{}-{}", std::process::id(), replacement.len()));
            fs::create_dir_all(&dir).unwrap();
            let path = dir.join("source.csv");
            fs::write(&path, b"id\n1\n").unwrap();
            let file = File::open(&path).unwrap();
            let before = file.metadata().unwrap();
            fs::write(&path, replacement).unwrap();
            File::options().write(true).open(&path).unwrap().set_times(
                fs::FileTimes::new().set_modified(SystemTime::now() + std::time::Duration::from_secs(2))
            ).unwrap();
            let error = read_import_snapshot(file, &path, before, 64).unwrap_err();
            assert!(error.contains("changed while reading"), "{error}");
            fs::remove_dir_all(&dir).unwrap();
        }
    }

    /// `read_import_text` takes a webview-supplied path, so its allowlist is the
    /// whole authority — and it is the IMPORT list, not the session one: a database
    /// the user has open is refused here exactly like an unpicked path.
    #[test]
    fn an_import_read_accepts_only_paths_the_import_dialog_returned() {
        let dir = scratch_dir("import-read");
        let csv = dir.join("rows.csv");
        fs::write(&csv, "id,name\n1,a\n").unwrap();
        let imports = ImportSourceAllowlist::default();

        let err = assert_import_allowlisted(&imports, &csv).unwrap_err();
        assert!(err.contains("not an import source picked this session"), "{err}");
        assert!(err.contains("rows.csv"), "{err}");

        // A database on the SESSION allowlist buys nothing here.
        let databases = SessionAllowlist::default();
        allowlist_insert_for_tests(&databases, csv.clone());
        assert!(assert_import_allowlisted(&imports, &csv).is_err());

        allowlist_import_for_tests(&imports, csv.clone());
        assert_import_allowlisted(&imports, &csv).expect("picked this session");
        assert_eq!(read_text_bounded(&csv, IMPORT_MAX_BYTES).unwrap(), b"id,name\n1,a\n");
        // Exact match: another spelling of the same file is not the picked path.
        // (`..` is kept as a Path component; a bare `.` would be normalised away.)
        assert!(assert_import_allowlisted(&imports, &dir.join("sub").join("..").join("rows.csv")).is_err());

        fs::remove_dir_all(&dir).unwrap();
    }

    /// The cap is enforced from the open descriptor's size BEFORE the buffer
    /// exists, the read is bounded so a file growing underneath it is caught, and
    /// the bytes must be UTF-8 — a Latin-1 CSV is a refusal, not mojibake.
    #[test]
    fn an_import_read_refuses_oversize_grown_and_non_utf8_sources_before_handing_them_over() {
        let dir = scratch_dir("import-bounds");
        let at_cap = dir.join("at-cap.csv");
        fs::write(&at_cap, "a".repeat(16)).unwrap();
        assert_eq!(read_text_bounded(&at_cap, 16).unwrap().len(), 16, "the cap is inclusive");

        let over = dir.join("over.csv");
        fs::write(&over, "a".repeat(17)).unwrap();
        let err = read_text_bounded(&over, 16).unwrap_err();
        assert!(err.contains("17 bytes"), "{err}");
        assert!(err.contains("import limit is 16 bytes"), "{err}");
        assert!(err.contains("Split the file"), "{err}");

        let latin1 = dir.join("latin1.csv");
        fs::write(&latin1, b"name\nJos\xe9\n").unwrap();
        let err = read_text_bounded(&latin1, IMPORT_MAX_BYTES).unwrap_err();
        assert!(err.contains("not valid UTF-8"), "{err}");

        // A BOM'd UTF-8 file is fine here; the page's parser strips the BOM.
        let bom = dir.join("bom.csv");
        fs::write(&bom, "\u{feff}id\n1\n").unwrap();
        assert_eq!(read_text_bounded(&bom, IMPORT_MAX_BYTES).unwrap(), "\u{feff}id\n1\n".as_bytes());

        // Not a regular file: refused by type, like the database read.
        assert!(read_text_bounded(&dir, IMPORT_MAX_BYTES).unwrap_err().contains("not a regular file"));

        // The shipped constant is the viewer parser's 64 MiB, and the message
        // the user sees quotes it.
        assert_eq!(IMPORT_MAX_BYTES, 64 * 1024 * 1024);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// The window's spare starts when an open becomes likely: before the Open dialog is
    /// shown (the menu's Open reaches it through the page), and when a path the OS
    /// delivered or a drop is delivered or parked for the window; never when a window is
    /// made, nor for the import dialog. No unit test can show a dialog or make a window,
    /// so the wiring is pinned on the source; native.rs holds what a start does.
    #[test]
    fn an_open_becoming_likely_starts_the_windows_spare() {
        let source = include_str!("lib.rs");
        let body = |start: &str| {
            let rest = source.split(start).nth(1).unwrap_or_else(|| panic!("{start}"));
            rest[..rest.find("\n}\n").expect("its end")].to_string()
        };
        let pick = body("async fn pick_database(");
        let started = pick.find("expect_open(&app, state)").expect("the Open dialog starts the spare");
        assert!(started < pick.find("file_dialog(").expect("the dialog"), "before the dialog is shown");
        assert!(pick.contains(".states.lock().unwrap().get(window.label()).cloned()"), "a window already gone gets none");
        let open = body("fn open_into_window(");
        assert!(
            open.contains("if !matches!(admitted, OpenAdmission::Refused(_)) {\n        expect_open(app, Arc::clone(&state));"),
            "a path delivered or parked for the window"
        );
        assert!(body("fn drop_into_window(").contains("expect_open(app, Arc::clone(&state));"), "a drop");
        assert!(body("fn expect_open(").contains("std::thread::spawn(move || native::replenish_spare(&app, &state.sidecars));"));
        for made in ["fn open_new_window(", "async fn pick_import_source("] {
            assert!(!body(made).contains("expect_open("), "{made} starts no spare");
        }
    }

    /// As for the database read, a FIFO planted at the picked path
    /// must be refused, not waited on forever. Driven on a worker thread with a
    /// deadline so a regression fails instead of wedging the suite.
    #[cfg(unix)]
    #[test]
    fn a_fifo_at_an_import_path_is_refused_instead_of_blocking_forever() {
        let dir = scratch_dir("import-fifo");
        let fifo = dir.join("swapped.csv");
        let c_path = std::ffi::CString::new(fifo.to_str().unwrap()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) }, 0);

        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let probe = fifo.clone();
        std::thread::spawn(move || {
            let _ = done_tx.send(read_text_bounded(&probe, IMPORT_MAX_BYTES));
        });
        let outcome = done_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("the read must return; a blocking open would never come back");
        let err = outcome.expect_err("a FIFO is not an import source");
        assert!(err.contains("not a regular file"), "{err}");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// The three properties that make the import grant READ-ONLY, pinned on the
    /// source because no unit test can invoke a command: the pick writes the import
    /// list and neither the session allowlist nor the recents; the read gates on
    /// the import list, on the blocking pool, under the cap; and nothing that
    /// WRITES a file consults the import list.
    #[test]
    fn an_import_pick_never_widens_the_database_allowlist() {
        let source = include_str!("lib.rs");
        let pick = source
            .split("async fn pick_import_source")
            .nth(1)
            .expect("pick_import_source");
        let pick = &pick[..pick.find("async fn read_import_text").expect("read follows pick")];
        assert!(pick.contains("ImportSourceAllowlist"), "the pick must record its path");
        assert!(!pick.contains("SessionAllowlist"), "an import source must never join the database allowlist");
        assert!(!pick.contains("add_recent"), "an import source must never enter Open Recent");
        assert!(pick.contains("IMPORT_EXTENSIONS"), "the dialog must be filtered to the import formats");
        assert!(pick.contains("crate::blocking("), "the dialog must not block the main thread");

        let read = source
            .split("async fn read_import_text")
            .nth(1)
            .expect("read_import_text");
        let read = &read[..read.find("async fn read_database_bytes").expect("database read follows")];
        let gate = read.find("assert_import_allowlisted").expect("the import list is the gate");
        let bounded = read.find("read_text_bounded").expect("the read is the bounded text read");
        assert!(gate < bounded, "order: import allowlist, then the bounded read");
        assert!(read.contains("IMPORT_MAX_BYTES"), "the read must carry the cap");
        assert!(!read.contains("SessionAllowlist"), "the import read must not accept database paths");
        assert!(!read.contains("hold_for_read"), "reading text takes no editing hold");
        assert!(read.contains("crate::blocking("), "the read must not run on the main thread");

        // Nothing that writes a file ever consults the import list.
        for writer in ["async fn save_database", "async fn save_file_as"] {
            let body = source.split(writer).nth(1).expect(writer);
            let body = &body[..body.len().min(4000)];
            assert!(!body.contains("ImportSourceAllowlist"), "{writer} must not write import sources");
        }
        // …and the only two places that read the list are the pick and the read.
        let live = &source[..source.find("#[cfg(test)]\nmod tests").expect("tests module")];
        assert_eq!(
            live.matches("state::<ImportSourceAllowlist>()").count(),
            2,
            "exactly the pick and the read touch the import allowlist"
        );
    }

    /// The shell's 64 MiB is the viewer parser's 64 MiB: the built desktop
    /// bundle carries the parser's own refusal text for that size, so the two gates
    /// cannot drift apart unnoticed on a re-pin.
    #[test]
    fn the_import_cap_matches_the_viewer_parser() {
        let bundle = fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../viewer-dist/web/viewer.html"
        ))
        .expect("viewer-dist/web/viewer.html is built");
        assert!(
            bundle.contains("exceeds the 64 MiB limit"),
            "the built viewer's parseImport no longer refuses at 64 MiB; re-derive IMPORT_MAX_BYTES"
        );
        assert_eq!(IMPORT_MAX_BYTES / (1024 * 1024), 64);
        // The viewer's import flow is in the bundle at all (a sync to a bundle
        // without it would make File ▸ Import a dead menu item).
        assert!(bundle.contains("importDataModal"), "the built viewer has no import modal");
    }

    /// File ▸ Import CSV/JSON… exists, sits in the File menu, and rides the default
    /// per-window passthrough — the viewer owns the whole flow.
    #[test]
    fn the_import_menu_item_reaches_the_viewer() {
        let source = include_str!("lib.rs");
        let quoted = format!("{q}import-data{q}", q = '"');
        assert!(source.contains(&quoted), "no import-data menu item");
        let file_menu = source
            .split(&format!("{q}File{q},", q = '"'))
            .nth(1)
            .expect("the File submenu");
        let file_menu = &file_menu[..file_menu.find(")?;").unwrap_or(file_menu.len())];
        assert!(file_menu.contains("&import,"), "import-data exists but is not in the File menu");
        assert!(
            !source.contains(&format!("{quoted} =>")),
            "import-data must fall through to the per-window menu emit"
        );
        // …and the viewer bundle actually listens for it.
        let bundle = fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../viewer-dist/web/viewer.html"
        ))
        .expect("viewer-dist/web/viewer.html is built");
        assert!(bundle.contains("import-data"), "the built viewer does not handle the import-data menu id");
    }

    /// bridge.js calls exactly the two import commands, by these names, and decodes
    /// the read as UTF-8 text — the shell validated the bytes, the bridge still
    /// decodes fatally so a shell regression cannot produce mojibake silently.
    #[test]
    fn the_bridge_calls_the_import_commands_by_name() {
        let bridge = include_str!("../bridge.js");
        assert!(bridge.contains("invoke('pick_import_source')"), "{bridge}");
        assert!(bridge.contains("invoke('read_import_text', { path })"), "{bridge}");
        assert!(bridge.contains("fatal: true"), "the import text must be decoded fatally");
        // The bridge names no other path-taking read for imports.
        assert_eq!(bridge.matches("read_import_text").count(), 1);
    }
}
