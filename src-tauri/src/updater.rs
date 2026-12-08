//! In-app updates through tauri-plugin-updater, driven by the shell alone.
//!
//! The page has no part in it. No capability grants an updater permission
//! (`the_capability_grants_only_what_the_bridge_calls`), no app command reaches
//! this module, and its one file, `updater.json`, is written only here, so a
//! compromised page can neither start an install nor turn the checks off.
//!
//! An install trusts one thing: the minisign public key in tauri.conf.json
//! (`plugins.updater.pubkey`). The manifest a check reads (`latest.json` on the
//! latest GitHub release) is not signed. The plugin checks the downloaded package
//! against that key and, with `requireSignedVersion`, that the version the signature
//! was made for is the version the manifest announces, so an older signed package
//! cannot be passed off as a newer one. The plugin offers only a release newer than
//! the version this process started as; the copy an install replaces can be newer
//! than that by the time the user answers (another instance updated it, or a newer
//! copy was put in its place), so `not_older_than_installed` also reads that copy's
//! version (the bundle's Info.plist, dpkg's record, the installer's uninstall entry)
//! just before the install and refuses any release older than it. The same
//! version again is installed, as it was before this floor: an instance started
//! before another one updated is offered the release that one installed. The private key stays offline with the maintainer
//! (`scripts/release/sign-update.mjs` signs a draft release's packages before it
//! is published), so control of the GitHub repository alone cannot ship an update.
//!
//! Each check is one GET of that manifest from github.com, plus the package's
//! download when there is an update; GitHub redirects both to its download server
//! (release-assets.githubusercontent.com). `allowed_download` holds the package
//! request to this repository's releases; the redirect is GitHub's and is not
//! pinned, since a host list here would stop every installed copy updating if
//! GitHub moved its downloads. Nothing about the user or their files is sent.

use std::path::{Path, PathBuf};
use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::menu::CheckMenuItem;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::{
    answer_on, inform, reports_decision, target_window, unsaved_prompt, unsaved_reports_for, write_atomically,
    CloseDecision, QuitPrompt, UnsavedReport, Windows, QUIT_PROMPT,
};

pub(crate) const MENU_CHECK_NOW: &str = "check-for-updates";
pub(crate) const MENU_CHECK_AUTOMATICALLY: &str = "check-for-updates-automatically";

/// At most one automatic check a day.
const AUTO_CHECK_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
/// How long after launch the automatic check waits, so it never competes with
/// the files the app was opened with.
const AUTO_CHECK_DELAY: Duration = Duration::from_secs(10);

const TITLE: &str = "Software Update";

/// What `updater.json` holds. Shell-written only, like `recents.json`: the page
/// must not be able to turn the checks on or off.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct UpdaterState {
    /// `None` until the user answers the first-launch question: nothing is
    /// checked automatically before they agree, so the app sends nothing to a
    /// network the user did not ask for (docs/code-signing-policy.md, Privacy).
    pub(crate) check_automatically: Option<bool>,
    /// Seconds since the Unix epoch of the last check that got an answer.
    pub(crate) last_check: u64,
}

/// The first-launch question.
const CONSENT_QUESTION: &str = "Check for updates automatically?\n\n\
When it starts, at most once a day, SQLite Explorer can check GitHub for a new version. \
If there is one, it downloads it from the project's releases there and asks before installing it. \
GitHub sees your IP address and the updater's name, nothing about you or your files. \
You can change this later in the SQLite Explorer menu.";

/// The "Check for Updates Automatically" item on screen. Replaced with the
/// menu, after `set_menu` succeeds, for the reason `rebuild_menu` gives for the
/// theme items.
#[derive(Default)]
pub(crate) struct UpdaterMenu(pub(crate) Mutex<Option<CheckMenuItem<tauri::Wry>>>);

/// Serializes every read-modify-write of `updater.json`: the automatic check's
/// thread records `last_check` while the menu may be toggling the setting.
static STATE_LOCK: Mutex<()> = Mutex::new(());

pub(crate) fn state_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("updater.json"))
}

/// The saved state, or the defaults (not asked yet) when there is none or it
/// cannot be read; the reason is reported on stderr.
pub(crate) fn load_state_from(path: &Path) -> UpdaterState {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|e| {
            eprintln!("updater: {} is not valid ({e}); using the defaults", path.display());
            UpdaterState::default()
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => UpdaterState::default(),
        Err(e) => {
            eprintln!("updater: cannot read {} ({e}); using the defaults", path.display());
            UpdaterState::default()
        }
    }
}

fn save_state_to(path: &Path, state: &UpdaterState) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let bytes = serde_json::to_vec_pretty(state).map_err(|e| e.to_string())?;
    write_atomically(path, &bytes)
}

/// Applies `change` to the saved state and writes it back; returns the state
/// as saved.
fn update_state(app: &AppHandle, change: impl FnOnce(&mut UpdaterState)) -> Result<UpdaterState, String> {
    let _serialized = STATE_LOCK.lock().unwrap();
    let path = state_path(app)?;
    let mut state = load_state_from(&path);
    change(&mut state);
    save_state_to(&path, &state)?;
    Ok(state)
}

/// Whether the saved state asks for automatic checks (the menu's initial mark).
pub(crate) fn checks_automatically(app: &AppHandle) -> bool {
    let _serialized = STATE_LOCK.lock().unwrap();
    match state_path(app) {
        Ok(path) => load_state_from(&path).check_automatically == Some(true),
        Err(e) => {
            eprintln!("updater: no state path ({e}); no automatic checks");
            false
        }
    }
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |since| since.as_secs())
}

/// Whether an automatic check is due at `now`. A last check in the future (the
/// clock was set back) counts as due rather than postponing checks until then.
pub(crate) fn auto_check_due(state: &UpdaterState, now: u64) -> bool {
    state.check_automatically == Some(true)
        && (state.last_check > now || now - state.last_check >= AUTO_CHECK_INTERVAL.as_secs())
}

/// The first-launch answer, saved only while the setting is still unanswered:
/// a menu choice made while the question was open stands.
fn record_answer(state: &mut UpdaterState, agreed: bool) {
    if state.check_automatically.is_none() {
        state.check_automatically = Some(agreed);
    }
}

/// Admits an automatic check when one is due and records it as made, answered
/// or not, so the daily limit holds when the server fails too. Decided under
/// `STATE_LOCK` once the flight slot is held, so a manual check or an opt-out
/// that landed in between is seen.
fn admit_automatic(state: &mut UpdaterState, now: u64) -> bool {
    let due = auto_check_due(state, now);
    if due {
        state.last_check = now;
    }
    due
}

/// The setting a click on the menu item asks for: unchecked (off, or not yet
/// asked) becomes on, on becomes off. Choosing it from the menu answers the
/// first-launch question too.
fn toggled(current: Option<bool>) -> Option<bool> {
    Some(current != Some(true))
}

/// The menu's "Check for Updates Automatically": flips the saved setting, then
/// puts the mark where the file says, also when the write failed.
pub(crate) fn toggle_automatic_checks(app: &AppHandle) {
    if let Err(e) = update_state(app, |state| state.check_automatically = toggled(state.check_automatically)) {
        eprintln!("updater: could not save the setting: {e}");
    }
    refresh_mark(app);
}

/// Puts the menu mark where the saved setting says, on the main thread and
/// without waiting for it. Off the main thread, `set_checked` blocks until the
/// main thread runs it, and `rebuild_menu` takes the `UpdaterMenu` lock there:
/// a worker holding that lock across the call could deadlock with it. Reading
/// the setting when the refresh runs, not passing a value in, also keeps a
/// newer choice from being painted over by an older one.
fn refresh_mark(app: &AppHandle) {
    let handle = app.clone();
    let queued = app.run_on_main_thread(move || {
        let app = handle;
        let enabled = checks_automatically(&app);
        let item = app.state::<UpdaterMenu>().0.lock().unwrap().clone();
        if let Some(item) = item {
            if let Err(e) = item.set_checked(enabled) {
                eprintln!("updater: could not update the menu mark: {e}");
            }
        }
    });
    if let Err(e) = queued {
        eprintln!("updater: could not schedule the menu mark: {e}");
    }
}

/// QA builds only (`--features qa-updater`, never in a release): with
/// `SQLITE_EXPLORER_QA_UPDATE=1` the app runs one Check for Updates… a few
/// seconds after launch and answers every question with its first button, both
/// logged on stderr, so an end-to-end update runs with nobody at the screen.
#[cfg(feature = "qa-updater")]
fn qa_mode() -> bool {
    std::env::var("SQLITE_EXPLORER_QA_UPDATE").as_deref() == Ok("1")
}

#[cfg(not(feature = "qa-updater"))]
fn qa_mode() -> bool {
    false
}

/// One check, download or install at a time, app-wide.
static IN_FLIGHT: AtomicBool = AtomicBool::new(false);

struct InFlight;

impl InFlight {
    fn begin() -> Option<Self> {
        IN_FLIGHT.compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed).ok().map(|_| Self)
    }
}

impl Drop for InFlight {
    fn drop(&mut self) {
        IN_FLIGHT.store(false, Ordering::Release);
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Trigger {
    Automatic,
    Menu,
}

/// A little after launch: the first-launch question while it is unanswered,
/// then the automatic check when the setting is on and the last check is a day
/// old. Never in a development build: those are not installed, and a check
/// there would offer to replace whatever surrounds the binary.
pub(crate) fn schedule_automatic_check(app: &AppHandle) {
    if cfg!(debug_assertions) {
        return;
    }
    let app = app.clone();
    if qa_mode() {
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(3));
            run(&app, Trigger::Menu);
        });
        return;
    }
    std::thread::spawn(move || {
        std::thread::sleep(AUTO_CHECK_DELAY);
        let state = {
            let _serialized = STATE_LOCK.lock().unwrap();
            match state_path(&app) {
                Ok(path) => load_state_from(&path),
                Err(e) => {
                    eprintln!("updater: no state path ({e}); not checking");
                    return;
                }
            }
        };
        let state = if state.check_automatically.is_none() {
            let agreed = ask(&app, TITLE, CONSENT_QUESTION, false, ("Check Automatically", "Don't Check"));
            // Unsaved, the answer is asked again at the next launch rather than
            // acted on now.
            match update_state(&app, |state| record_answer(state, agreed)) {
                Ok(saved) => {
                    refresh_mark(&app);
                    saved
                }
                Err(e) => {
                    eprintln!("updater: could not save the answer: {e}");
                    return;
                }
            }
        } else {
            state
        };
        if auto_check_due(&state, now_secs()) {
            run(&app, Trigger::Automatic);
        }
    });
}

/// The menu's "Check for Updates…". Runs on a thread of its own: the flow waits
/// on the network and on dialogs, and neither may hold the main thread or one
/// of tauri's few runtime workers (see `crate::blocking`).
pub(crate) fn check_now(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || run(&app, Trigger::Menu));
}

fn run(app: &AppHandle, trigger: Trigger) {
    let manual = trigger == Trigger::Menu;
    if cfg!(debug_assertions) {
        if manual {
            say(app, "A development build does not update itself.", MessageDialogKind::Info);
        }
        return;
    }
    if let Some(version) = AWAITING_RESTART.lock().unwrap().clone() {
        if manual {
            say(app, &format!("SQLite Explorer {version} is installed and starts the next time you open the app."), MessageDialogKind::Info);
        }
        return;
    }
    let Some(_flight) = InFlight::begin() else {
        if manual {
            say(app, "An update check is already in progress.", MessageDialogKind::Info);
        }
        return;
    };
    if trigger == Trigger::Automatic {
        let mut admitted = false;
        if let Err(e) = update_state(app, |state| admitted = admit_automatic(state, now_secs())) {
            eprintln!("updater: could not record the automatic check ({e}); not checking");
            return;
        }
        if !admitted {
            return;
        }
    }
    let current = app.package_info().version.to_string();
    // The plugin's own check reads the manifest whole, however large it is: the
    // shell fetches it within MAX_MANIFEST_BYTES and hands the plugin the parsed
    // manifest, which it judges as its check would have.
    let found = updater(app).and_then(|updater| {
        let config = updater_config(app).map_err(Unanswered::Failed)?;
        let manifest = tauri::async_runtime::block_on(fetch_manifest(&config)).map_err(Unanswered::Failed)?;
        manifest.map_or(Ok(None), |manifest| updater.restore_update(manifest)).map_err(|e| match e {
            tauri_plugin_updater::Error::TargetNotFound(_) | tauri_plugin_updater::Error::TargetsNotFound(_) => {
                Unanswered::NoPackageForThisCopy
            }
            other => Unanswered::Failed(other.to_string()),
        })
    });
    // A manual check that got an answer postpones the next automatic one; an
    // automatic one was recorded when it was admitted.
    if manual && !matches!(found, Err(Unanswered::Failed(_))) {
        if let Err(e) = update_state(app, |state| state.last_check = now_secs()) {
            eprintln!("updater: could not record the check: {e}");
        }
    }
    let mut update = match found {
        Ok(Some(update)) => update,
        Ok(None) => {
            if manual {
                say(app, &format!("SQLite Explorer {current} is the latest version."), MessageDialogKind::Info);
            }
            return;
        }
        Err(Unanswered::NoPackageForThisCopy) => {
            if manual {
                say(app, ELSEWHERE, MessageDialogKind::Info);
            }
            return;
        }
        Err(Unanswered::Failed(e)) => {
            complain(app, manual, &format!("Could not check for updates: {e}"));
            return;
        }
    };
    let route = match install_route() {
        Ok(route) => route,
        Err(reason) => {
            say(app, &format!("SQLite Explorer {} is available; you have {current}. {reason}", update.version), MessageDialogKind::Info);
            return;
        }
    };
    let endpoint = configured_endpoint(app);
    if !endpoint.as_deref().is_some_and(|endpoint| allowed_download(endpoint, update.download_url.as_str())) {
        complain(
            app,
            manual,
            &format!("Did not download SQLite Explorer {}: the release names a package outside this project's releases ({}).", update.version, update.download_url),
        );
        return;
    }
    // The plugin builds the update with `timeout: None`, and the download reads
    // that.
    update.timeout = Some(UPDATE_REQUEST_TIMEOUT);
    // The size counted is the larger of what the server announced and what has
    // arrived, so a response with no length is bounded too.
    let received = AtomicU64::new(0);
    let announced = AtomicU64::new(0);
    let download = update.download(
        |chunk, length| {
            received.fetch_add(chunk as u64, Ordering::Relaxed);
            if let Some(length) = length {
                announced.store(length, Ordering::Relaxed);
            }
        },
        || {},
    );
    let size = || received.load(Ordering::Relaxed).max(announced.load(Ordering::Relaxed));
    let bytes = match tauri::async_runtime::block_on(within_cap(download, size, MAX_UPDATE_BYTES)) {
        Ok(bytes) => bytes,
        Err(Capped::TooLarge) => {
            complain(
                app,
                manual,
                &format!("Did not download SQLite Explorer {}: its package is larger than {} MB.", update.version, MAX_UPDATE_BYTES / (1024 * 1024)),
            );
            return;
        }
        Err(Capped::Failed(e)) => {
            complain(app, manual, &format!("Could not download SQLite Explorer {}: {e}", update.version));
            return;
        }
    };
    let question = format!(
        "SQLite Explorer {} has been downloaded and verified; you have {current}. Install it now? The app restarts.",
        update.version
    );
    if !ask(app, TITLE, &question, false, ("Install and Restart", "Later")) {
        return;
    }
    let Some(agreed) = agreed_to_close(app, INSTALL_QUESTION, INSTALL_ANYWAY) else {
        return;
    };
    // The plugin compared the release with this process's own version when it
    // checked, and the questions since can stay open indefinitely: the copy the
    // install replaces may have been updated meanwhile, by another instance or
    // by hand. Read after the last question, with nothing waiting between this
    // and the install on macOS and Linux.
    if let Err(reason) = not_older_than_installed(&update.version, &app.package_info().name) {
        say(app, &format!("SQLite Explorer {} was not installed: {reason}", update.version), MessageDialogKind::Warning);
        return;
    }
    // Windows: the plugin closes the engines (about a second), starts the
    // installer and ends the process, with nothing asked in between, so an edit
    // made meanwhile would be lost. The windows go out of reach first.
    let hidden = if cfg!(windows) {
        match out_of_reach_for_install(app, agreed) {
            Ok(Some(hidden)) => Some(hidden),
            Ok(None) => return,
            // A window left in reach: nothing was closed, the windows are back.
            Err(why) => {
                say(app, &format!("SQLite Explorer {} was not installed: {why}", update.version), MessageDialogKind::Warning);
                return;
            }
        }
    } else {
        None
    };
    let installed = install(&update, &bytes, route);
    // Reached on Windows only when the installer did not start: the windows come
    // back before anything is asked, since a dialog on a hidden window may not show.
    drop(hidden);
    if let Err(e) = installed {
        if ENGINES_CLOSED.load(Ordering::Acquire) {
            // Windows: the hook closed every engine, then the installer did not
            // start. The registries now refuse every new native open until the
            // app restarts, and the user has already agreed to close their work.
            let text = format!(
                "SQLite Explorer {} was not installed: {e}\n\nThe app has to restart to open databases again.",
                update.version
            );
            if ask(app, TITLE, &text, true, ("Restart", "Quit")) {
                // `finish_app_exit` ends a Windows process inside RunEvent::Exit,
                // before Tauri's own restart runs; this has it relaunch there.
                RELAUNCH_ON_EXIT.store(true, Ordering::Release);
                app.request_restart();
            } else {
                app.exit(0);
            }
        } else {
            say(app, &format!("SQLite Explorer {} was not installed: {e}", update.version), MessageDialogKind::Warning);
        }
        return;
    }
    // Asked again: on Linux the install waited on pkexec and dpkg, and on macOS
    // perhaps on an administrator prompt, while the windows stayed editable.
    // Windows does not get here; the plugin has ended the process.
    finish_after_install(
        || unsaved_work_may_close(app, "The update is installed; restarting closes them without saving. Restart now?", "Restart Now"),
        || app.request_restart(),
        || {
            *AWAITING_RESTART.lock().unwrap() = Some(update.version.clone());
            say(
                app,
                &format!("SQLite Explorer {} is installed and starts the next time you open the app.", update.version),
                MessageDialogKind::Info,
            )
        },
    );
}

/// After a successful install: restart only when the unsaved-work question
/// allows it; otherwise the installed version waits for the next launch.
fn finish_after_install(may_close: impl FnOnce() -> bool, restart: impl FnOnce(), later: impl FnOnce()) {
    if may_close() {
        restart();
    } else {
        later();
    }
}

/// The endpoint tauri.conf.json (or a QA build's override) gives the updater.
fn configured_endpoint(app: &AppHandle) -> Option<String> {
    app.config().plugins.0.get("updater")?.get("endpoints")?.get(0)?.as_str().map(str::to_string)
}

/// Whether a package URL from the manifest may be fetched. The manifest is not
/// signed, so whoever controls it could name any host, and that host would get
/// the request (the user's address) before the signature is checked. Held to
/// the endpoint's origin (scheme, host and port) and, for a GitHub releases
/// endpoint, to that repository's releases path. URL parsing has already
/// resolved any `..`.
fn allowed_download(endpoint: &str, download: &str) -> bool {
    let (Ok(endpoint), Ok(download)) = (tauri::Url::parse(endpoint), tauri::Url::parse(download)) else {
        return false;
    };
    let path = endpoint.path();
    let prefix = path.find("/releases/").map_or("/", |at| &path[..at + "/releases/".len()]);
    endpoint.origin() == download.origin() && download.path().starts_with(prefix)
}

/// The private folder the verified .deb is written to before dpkg reads it.
/// tempfile creates folders 0777 minus the umask unless told otherwise; 0700
/// keeps every other user from replacing the package before dpkg reads it.
#[cfg(unix)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn staging_dir() -> std::io::Result<tempfile::TempDir> {
    use std::os::unix::fs::PermissionsExt;
    tempfile::Builder::new()
        .prefix("sqlite-explorer-update")
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir()
}

enum Unanswered {
    /// The release has no package for how this copy was installed.
    NoPackageForThisCopy,
    Failed(String),
}

const ELSEWHERE: &str = "This copy of SQLite Explorer does not update itself. Update it the way you installed it.";

/// The plugin's updater, with the Windows hook that stops every engine process
/// before the installer starts: the plugin ends the process right after
/// launching it, with no `RunEvent::Exit`, and a running `tjs.exe` would stop the
/// installer from replacing it.
fn updater(app: &AppHandle) -> Result<tauri_plugin_updater::Updater, Unanswered> {
    let builder = app.updater_builder().timeout(UPDATE_REQUEST_TIMEOUT);
    #[cfg(windows)]
    let builder = {
        let app = app.clone();
        builder.on_before_exit(move || {
            crate::close_all_sidecars(&app);
            ENGINES_CLOSED.store(true, Ordering::Release);
        })
    };
    builder.build().map_err(|e| Unanswered::Failed(e.to_string()))
}

/// A bound on the manifest request (`manifest_client`) and on the package
/// download (set on the update in `run`), each: without
/// one a stalled connection kept the flight slot, and every later Check for
/// Updates… said a check was in progress, until the app restarted. Long enough
/// for a package of about 25 MB on a slow link.
const UPDATE_REQUEST_TIMEOUT: Duration = Duration::from_secs(15 * 60);

/// Set by the Windows hook once every engine process is closed (see `run`).
static ENGINES_CLOSED: AtomicBool = AtomicBool::new(false);

/// Set when the user picks Restart after a failed Windows installer handoff, so
/// `finish_app_exit` relaunches the app (see `run`).
static RELAUNCH_ON_EXIT: AtomicBool = AtomicBool::new(false);

/// Whether the app relaunches itself as it exits (Windows; see `run`).
#[cfg(windows)]
pub(crate) fn relaunch_requested() -> bool {
    RELAUNCH_ON_EXIT.load(Ordering::Acquire)
}

/// The largest package the app downloads. Today's are under 10 MB. The plugin
/// holds the whole package in memory before it checks the signature, so without
/// a bound whoever controls the releases could exhaust the app's memory during a
/// check; the bound is generous because a release past it could never reach an
/// installed copy.
const MAX_UPDATE_BYTES: u64 = 512 * 1024 * 1024;

/// Why a capped download ended without a package.
enum Capped<E> {
    /// The server announced, or sent, more than the cap.
    TooLarge,
    Failed(E),
}

/// Runs `download` until it finishes or `size()` passes `cap`, whichever comes
/// first. The plugin's chunk callback cannot stop its download; checked after
/// every poll, the cap drops it instead, which closes the connection.
async fn within_cap<T, E>(download: impl Future<Output = Result<T, E>>, size: impl Fn() -> u64, cap: u64) -> Result<T, Capped<E>> {
    let mut download = std::pin::pin!(download);
    std::future::poll_fn(|cx| {
        let polled = download.as_mut().poll(cx);
        if size() > cap {
            return std::task::Poll::Ready(Err(Capped::TooLarge));
        }
        polled.map(|done| done.map_err(Capped::Failed))
    })
    .await
}

/// The largest update manifest a check reads. `latest.json` holds one package
/// URL and signature for each updater target (three today) and a link for its
/// notes (scripts/release/sign-update.mjs `updateManifest`). The plugin's own check
/// reads the whole response into memory and parses it, with no bound but the
/// request's deadline, so whoever controls the releases could make every check
/// use as much memory as the body they serve.
const MAX_MANIFEST_BYTES: usize = 256 * 1024;

/// The User-Agent the plugin's check sends (its `UPDATER_USER_AGENT`), for the
/// version Cargo.toml pins, so the manifest request stays the one it made.
const MANIFEST_USER_AGENT: &str = "tauri-plugin-updater/2.14.1";

/// The updater's configuration as the plugin reads it: tauri.conf.json's, or a QA
/// build's override.
fn updater_config(app: &AppHandle) -> Result<tauri_plugin_updater::Config, String> {
    let config = app.config().plugins.0.get("updater").cloned().unwrap_or_default();
    serde_json::from_value(config).map_err(|e| e.to_string())
}

/// The update manifest, requested as the plugin's check requested it (each
/// configured endpoint in order, until one answers with a release; `None` when
/// one answers 204 No Content) but read to at most `MAX_MANIFEST_BYTES`. A
/// failure reads as the check's did.
async fn fetch_manifest(config: &tauri_plugin_updater::Config) -> Result<Option<serde_json::Value>, String> {
    // The plugin's check fills `{{current_version}}`, `{{target}}`, `{{arch}}` and
    // `{{bundle_type}}` in an endpoint (URL-encoded where the URL put them in its
    // path). Nothing here fills them, so an endpoint naming one is refused before
    // any request, rather than requested as written.
    if let Some(endpoint) = config
        .endpoints
        .iter()
        .find(|endpoint| endpoint.as_str().contains("{{") || endpoint.as_str().to_ascii_uppercase().contains("%7B%7B"))
    {
        return Err(format!("the update endpoint {endpoint} names a variable this app does not fill"));
    }
    let client = manifest_client(config)?;
    let mut last_error = None;
    for endpoint in &config.endpoints {
        let response = match client.get(endpoint.clone()).header(reqwest::header::ACCEPT, "application/json").send().await {
            Ok(response) => response,
            Err(e) => {
                last_error = Some(e.to_string());
                continue;
            }
        };
        // As the check: any other status goes on to the next endpoint and leaves
        // the last error as it was.
        if !response.status().is_success() {
            continue;
        }
        if response.status() == reqwest::StatusCode::NO_CONTENT {
            return Ok(None);
        }
        let manifest = read_manifest(response, MAX_MANIFEST_BYTES).await?;
        match serde_json::from_value::<tauri_plugin_updater::RemoteRelease>(manifest.clone()) {
            Ok(_) => return Ok(Some(manifest)),
            Err(e) => last_error = Some(e.to_string()),
        }
    }
    Err(last_error.unwrap_or_else(|| tauri_plugin_updater::Error::ReleaseNotFound.to_string()))
}

/// The client the plugin's check builds: its User-Agent, the configuration's
/// certificate relaxations (a release has none), the requests' deadline, and
/// reqwest's default proxy and redirects.
fn manifest_client(config: &tauri_plugin_updater::Config) -> Result<reqwest::Client, String> {
    // reqwest is built without a crypto provider of its own (the plugin's
    // `rustls-no-provider`) and panics building a client when none is installed.
    // The plugin's check installed ring before its request, and its download,
    // which installs none, relied on that: this does the same.
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    reqwest::Client::builder()
        .user_agent(MANIFEST_USER_AGENT)
        .tls_danger_accept_invalid_certs(config.dangerous_accept_invalid_certs)
        .tls_danger_accept_invalid_hostnames(config.dangerous_accept_invalid_hostnames)
        .timeout(UPDATE_REQUEST_TIMEOUT)
        .build()
        .map_err(|e| e.to_string())
}

/// One endpoint's answer, read to at most `cap` bytes and parsed; past the cap
/// the response is dropped, which closes its connection. A failed read or a
/// body that is not JSON reads as reqwest's `Response::json` gave it to the
/// check, naming the URL the answer came from.
async fn read_manifest(mut response: reqwest::Response, cap: usize) -> Result<serde_json::Value, String> {
    let url = response.url().clone();
    let body = read_capped(response.content_length(), async || response.chunk().await, cap).await.map_err(|e| match e {
        Capped::TooLarge => format!("the update manifest is larger than {} KB", cap / 1024),
        Capped::Failed(e) => e.with_url(url.clone()).to_string(),
    })?;
    serde_json::from_slice(&body).map_err(|_| format!("error decoding response body for url ({url})"))
}

/// Reads a body chunk by chunk until it ends or would pass `cap` bytes; one
/// announced larger than `cap` is refused before any of it is read.
async fn read_capped<B: AsRef<[u8]>, E>(
    announced: Option<u64>,
    mut next: impl AsyncFnMut() -> Result<Option<B>, E>,
    cap: usize,
) -> Result<Vec<u8>, Capped<E>> {
    if announced.is_some_and(|length| length > cap as u64) {
        return Err(Capped::TooLarge);
    }
    let mut body = Vec::new();
    while let Some(chunk) = next().await.map_err(Capped::Failed)? {
        let chunk = chunk.as_ref();
        if body.len() + chunk.len() > cap {
            return Err(Capped::TooLarge);
        }
        body.extend_from_slice(chunk);
    }
    Ok(body)
}

/// The version installed this session whose restart the user put off. Until the
/// app restarts it still reports the version it started as, so a check would
/// offer this update again, or an older release than the one installed.
static AWAITING_RESTART: Mutex<Option<String>> = Mutex::new(None);

const INSTALL_QUESTION: &str = "Installing the update closes them without saving. Install anyway?";
const INSTALL_ANYWAY: &str = "Install Anyway";

/// How long, once the windows are hidden, a change the page made just before
/// gets to arrive as its next unsaved-state report.
const UNSAVED_REPORT_SETTLE: Duration = Duration::from_millis(300);

/// The windows hidden for the Windows installer handoff, shown again when this
/// is dropped, which happens only if the installer did not start.
struct HiddenWindows(Vec<tauri::WebviewWindow>);

impl HiddenWindows {
    /// Hides every visible window, or shows them all again and says why when
    /// one is not out of reach (`out_of_reach`).
    fn hide(app: &AppHandle) -> Result<Self, String> {
        let windows: Vec<_> = app.webview_windows().into_values().filter(|window| window.is_visible().unwrap_or(true)).collect();
        let hides: Vec<_> = windows.iter().map(|window| window.hide().map_err(|e| e.to_string())).collect();
        // From this thread hide() only queues the change; a query queued behind
        // it returns once the event loop has applied it.
        let outcomes: Vec<_> = windows
            .iter()
            .zip(hides)
            .map(|(window, hide)| (window.label().to_string(), hide, window.is_visible().map_err(|e| e.to_string())))
            .collect();
        let hidden = Self(windows);
        // On a failure `hidden` is dropped here, which shows every window again.
        out_of_reach(&outcomes).map(|()| hidden)
    }
}

/// Each window the handoff hid: its label, what hide() answered, and whether
/// it reported itself visible once the event loop had applied the hide.
type HideOutcome = (String, Result<(), String>, Result<bool, String>);

/// Whether every window the handoff hid is out of reach: hide() succeeded and
/// the window then reports itself not visible. A window left in reach could
/// take an edit after the unsaved-work check, which the plugin's engine
/// shutdown would lose with nothing asked; one whose visibility cannot be read
/// is not known to be out of reach. The reason names the window.
fn out_of_reach(outcomes: &[HideOutcome]) -> Result<(), String> {
    for (label, hide, visible) in outcomes {
        let why = match (hide, visible) {
            (Err(e), _) => format!("could not be hidden ({e})"),
            (Ok(()), Ok(true)) => "stayed visible after it was hidden".to_string(),
            (Ok(()), Err(e)) => format!("could not be checked after it was hidden ({e})"),
            (Ok(()), Ok(false)) => continue,
        };
        return Err(format!(
            "the window {label} {why}, so changes made in it while the installer closes the databases would be lost. \
             Nothing was closed; try again."
        ));
    }
    Ok(())
}

impl Drop for HiddenWindows {
    fn drop(&mut self) {
        for window in &self.0 {
            if let Err(e) = window.show() {
                eprintln!("updater: could not show {} again: {e}", window.label());
            }
        }
    }
}

/// Whether what is unsaved now is still covered by what the user agreed to
/// close: every window with unsaved work now has made no report since the
/// answer. A report carries a count, not which databases, so a count alone
/// cannot tell database A saved while B became unsaved (one each time) from
/// nothing changing; a window that reported since and still has unsaved work
/// is asked about again, even when the count went down. A window that saved
/// everything, or closed, is not.
fn still_agreed(agreed: &[UnsavedReport], now: &[UnsavedReport]) -> bool {
    now.iter().all(|window| {
        window.databases == 0
            || agreed.iter().any(|then| then.window == window.window && then.reports == window.reports)
    })
}

/// Windows, before the installer handoff: hides the windows, then makes sure
/// nothing became unsaved since the answer `agreed`, asking again if it did.
/// `Ok(None)` when the user, asked again, keeps their work; an error, with the
/// windows shown again, when one could not be put out of reach.
fn out_of_reach_for_install(app: &AppHandle, mut agreed: Vec<UnsavedReport>) -> Result<Option<HiddenWindows>, String> {
    loop {
        let hidden = HiddenWindows::hide(app)?;
        std::thread::sleep(UNSAVED_REPORT_SETTLE);
        if still_agreed(&agreed, &unsaved_reports_for(&app.state::<Windows>())) {
            return Ok(Some(hidden));
        }
        drop(hidden);
        let Some(again) = agreed_to_close(app, INSTALL_QUESTION, INSTALL_ANYWAY) else {
            return Ok(None);
        };
        agreed = again;
    }
}

/// How this copy installs an update.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Route {
    /// The plugin's own installer: the app bundle on macOS, the NSIS installer on Windows.
    Plugin,
    /// `pkexec dpkg -i`, for a copy the system's dpkg installed from our .deb.
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    Dpkg,
}

fn install_route() -> Result<Route, &'static str> {
    let exe = std::env::current_exe()
        .and_then(std::fs::canonicalize)
        .map_err(|_| "Its location could not be determined, so update it by downloading the new version.")?;
    #[cfg(target_os = "macos")]
    return bundle_route(&exe);
    #[cfg(windows)]
    return {
        let _ = exe;
        Ok(Route::Plugin)
    };
    #[cfg(target_os = "linux")]
    return {
        let is_deb = tauri::utils::platform::bundle_type() == Some(tauri::utils::config::BundleType::Deb);
        let list = std::fs::read_to_string(DPKG_LIST).ok();
        dpkg_route(&exe, is_deb, list.as_deref())
    };
}

/// macOS: the plugin replaces the directory three levels above the executable,
/// which is the app only when the executable is in `<name>.app/Contents/MacOS`. A
/// copy on a disk image, or one macOS runs from a temporary read-only place
/// (App Translocation, for an app opened where it was downloaded), cannot be
/// replaced either.
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn bundle_route(exe: &Path) -> Result<Route, &'static str> {
    let macos_dir = exe.parent();
    let bundle = macos_dir.and_then(Path::parent).and_then(Path::parent);
    let in_bundle = macos_dir.is_some_and(|dir| dir.ends_with("Contents/MacOS"))
        && bundle.is_some_and(|bundle| bundle.extension().is_some_and(|ext| ext == "app"));
    if !in_bundle {
        return Err(ELSEWHERE);
    }
    let text = exe.to_string_lossy();
    if text.starts_with("/Volumes/") || text.contains("/AppTranslocation/") {
        return Err("Move SQLite Explorer to the Applications folder, open it from there, and check again.");
    }
    Ok(Route::Plugin)
}

/// What dpkg records for the package our .deb installs (scripts/release/deb-control.mjs).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const DPKG_LIST: &str = "/var/lib/dpkg/info/sqlite-explorer.list";

/// Linux: only a copy dpkg installed from our .deb installs the next .deb. The
/// AUR package carries the same binary, with the same .deb marker, but pacman
/// installed it, so dpkg must not touch it.
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
fn dpkg_route(exe: &Path, is_deb: bool, dpkg_list: Option<&str>) -> Result<Route, &'static str> {
    let owned = dpkg_list.is_some_and(|list| {
        list.lines().map(Path::new).any(|listed| {
            listed == exe
                || (listed.file_name() == exe.file_name()
                    && std::fs::canonicalize(listed).is_ok_and(|resolved| resolved == exe))
        })
    });
    if is_deb && owned {
        Ok(Route::Dpkg)
    } else {
        Err(ELSEWHERE)
    }
}

/// Refuses an install when `offered` is older than the copy it would replace,
/// as that copy is on disk now (see `run`). macOS: the bundle the plugin swaps,
/// three levels above `tauri::utils::platform::current_exe()`, the path its
/// `build()` takes it from. Linux: what dpkg records for our package. Windows: the
/// version the uninstall entry of `product` records (`registered_version`), the
/// installation the plugin's installer replaces.
fn not_older_than_installed(offered: &str, product: &str) -> Result<(), String> {
    #[cfg(not(windows))]
    let _ = product;
    #[cfg(target_os = "macos")]
    return not_older_than(offered, &bundle_version()?);
    #[cfg(target_os = "linux")]
    return not_older_than(offered, &dpkg_version()?);
    #[cfg(windows)]
    return not_older_than_registered(offered, registered_version(product)?.as_deref());
}

/// Whether `offered` may replace the copy installed as `installed`: unless it is
/// older, in the semver order the plugin's own check uses. The same version is
/// installed again, as the plugin installed it before this floor existed; only a
/// downgrade is refused. An installed version that is not semver is not known to
/// be older, so it refuses too.
fn not_older_than(offered: &str, installed: &str) -> Result<(), String> {
    let on_disk = semver::Version::parse(installed.trim())
        .map_err(|e| format!("the version installed ({installed:?}) could not be read ({e})"))?;
    let release = semver::Version::parse(offered).map_err(|e| format!("its version ({offered:?}) could not be read ({e})"))?;
    if release >= on_disk {
        Ok(())
    } else {
        Err(format!("SQLite Explorer {on_disk} is already installed. Quit the app and open it again to use it."))
    }
}

/// Windows: whether `offered` may replace the installation the uninstall entry
/// records as `registered`. The NSIS installer the plugin starts (with `/P` and
/// `/UPDATE`) installs into the folder that installation is in, and tauri's
/// template compiles its own downgrade check out unless `allowDowngrades` is
/// false, which this app leaves at its default; a process running a copy from
/// elsewhere (an older copy of the program folder) would replace a newer
/// installation with an older release. With no entry, nothing is installed for
/// this user and nothing is replaced.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn not_older_than_registered(offered: &str, registered: Option<&str>) -> Result<(), String> {
    registered.map_or(Ok(()), |installed| not_older_than(offered, installed))
}

/// The uninstall entry tauri's NSIS installer writes for `product`, under
/// HKEY_CURRENT_USER: the template's `UNINSTKEY`, in its default (and this app's)
/// `currentUser` install mode, where its `SHCTX` is HKCU.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn uninstall_key(product: &str) -> String {
    format!("Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{product}")
}

/// Windows: the `DisplayVersion` the installer recorded in the uninstall entry,
/// `None` when there is no such entry. Any other failure refuses the install,
/// as an unreadable version does on macOS and Linux.
#[cfg(windows)]
fn registered_version(product: &str) -> Result<Option<String>, String> {
    use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_SZ};
    let wide = |text: &str| text.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let (key, value) = (wide(&uninstall_key(product)), wide("DisplayVersion"));
    let mut data = [0u16; 128];
    let mut size = std::mem::size_of_val(&data) as u32;
    // SAFETY: both names are NUL-terminated and outlive the call, `data` holds
    // `size` bytes, and with RRF_RT_REG_SZ the value written there ends in a NUL.
    let status = unsafe {
        RegGetValueW(HKEY_CURRENT_USER, key.as_ptr(), value.as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), data.as_mut_ptr().cast(), &mut size)
    };
    match status {
        ERROR_SUCCESS => {
            let text = &data[..(size as usize / 2).min(data.len())];
            let text = text.strip_suffix(&[0]).unwrap_or(text);
            String::from_utf16(text)
                .map(Some)
                .map_err(|_| "the version installed could not be read from its uninstall entry".to_string())
        }
        ERROR_FILE_NOT_FOUND => Ok(None),
        error => Err(format!("the version installed could not be read from its uninstall entry (error {error})")),
    }
}

/// macOS: the version in the Info.plist of the bundle an install replaces.
#[cfg(target_os = "macos")]
fn bundle_version() -> Result<String, String> {
    let exe = tauri::utils::platform::current_exe()
        .map_err(|e| format!("the location of the installed copy could not be determined ({e})"))?;
    let Some(plist) = exe.parent().and_then(Path::parent).map(|contents| contents.join("Info.plist")) else {
        return Err("the location of the installed copy could not be determined".into());
    };
    let text = std::fs::read_to_string(&plist)
        .map_err(|e| format!("the version installed could not be read from {} ({e})", plist.display()))?;
    plist_short_version(&text)
        .map(str::to_string)
        .ok_or_else(|| format!("the version installed could not be read from {}", plist.display()))
}

/// `CFBundleShortVersionString` in an Info.plist as tauri-bundler writes it (XML:
/// the key, then its `<string>`). `None` for anything else, which refuses.
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn plist_short_version(plist: &str) -> Option<&str> {
    let (_, after) = plist.split_once("<key>CFBundleShortVersionString</key>")?;
    let (version, _) = after.trim_start().strip_prefix("<string>")?.split_once("</string>")?;
    Some(version)
}

/// What dpkg records about every installed package.
#[cfg(target_os = "linux")]
const DPKG_STATUS: &str = "/var/lib/dpkg/status";

/// The package our .deb installs (scripts/release/deb-control.mjs; `DPKG_LIST`).
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
const DPKG_PACKAGE: &str = "sqlite-explorer";

/// Linux: the version dpkg records as installed for our package.
#[cfg(target_os = "linux")]
fn dpkg_version() -> Result<String, String> {
    let status = std::fs::read_to_string(DPKG_STATUS)
        .map_err(|e| format!("the version installed could not be read from {DPKG_STATUS} ({e})"))?;
    dpkg_installed_version(&status, DPKG_PACKAGE)
        .map(str::to_string)
        .ok_or_else(|| format!("{DPKG_STATUS} records no installed {DPKG_PACKAGE}"))
}

/// The `Version` of `package`'s stanza in dpkg's status file, when its
/// `Status` says it is installed (not, say, removed with its configuration kept).
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
fn dpkg_installed_version<'a>(status: &'a str, package: &str) -> Option<&'a str> {
    status.split("\n\n").find_map(|stanza| {
        let field = |name: &str| stanza.lines().find_map(|line| line.strip_prefix(name)?.strip_prefix(':')).map(str::trim);
        let installed = field("Package") == Some(package) && field("Status").is_some_and(|state| state.ends_with(" installed"));
        if installed {
            field("Version")
        } else {
            None
        }
    })
}

fn install(update: &Update, bytes: &[u8], route: Route) -> Result<(), String> {
    match route {
        Route::Plugin => update.install(bytes).map_err(|e| e.to_string()),
        #[cfg(target_os = "linux")]
        Route::Dpkg => install_with_dpkg(bytes),
        #[cfg(not(target_os = "linux"))]
        Route::Dpkg => Err("not a dpkg system".into()),
    }
}

/// pkexec by its full path. Started by its bare name it was looked up on the
/// app's PATH, where a program of this user's (`~/.local/bin` comes first under
/// the stock Debian and Ubuntu `~/.profile`) would run instead and be handed the
/// verified package's path; it could raise the same prompt for a package of its
/// own. pkexec's own path is not part of the prompt, which names the command it
/// runs.
#[cfg(target_os = "linux")]
const PKEXEC: &str = "/usr/bin/pkexec";

/// Installs the verified .deb with `pkexec dpkg -i`, never the plugin's .deb
/// installer: when pkexec fails, or the user cancels its prompt, that one asks
/// for the password in a zenity or kdialog box of its own and pipes it to sudo.
/// The app would then hold the user's password, and Cancel would not cancel.
/// pkexec leaves the password with polkit. The package is written to a private
/// (0700) temporary folder (`staging_dir`), so no other user can replace it
/// before dpkg reads it.
#[cfg(target_os = "linux")]
fn install_with_dpkg(bytes: &[u8]) -> Result<(), String> {
    let dir = staging_dir().map_err(|e| format!("could not create a temporary folder: {e}"))?;
    let package = dir.path().join("sqlite-explorer.deb");
    std::fs::write(&package, bytes).map_err(|e| format!("could not write the package: {e}"))?;
    // JavaScriptCore's SharedArrayBuffer is for the app's own web processes
    // (crate::share_memory_with_web_workers); pkexec clears the environment it
    // hands dpkg, and this keeps the option out of pkexec itself.
    let mut install = std::process::Command::new(PKEXEC);
    install.arg("/usr/bin/dpkg").arg("-i").arg(&package).env_remove(crate::JSC_SHARED_ARRAY_BUFFER);
    match install.status() {
        Ok(status) if status.success() => Ok(()),
        // pkexec(1): 126 when the authentication dialog was dismissed, 127 when
        // authorization failed or could not be obtained.
        Ok(status) => Err(match status.code() {
            Some(126) => "the administrator authentication was cancelled".to_string(),
            Some(127) => "authorization to install it was not granted".to_string(),
            code => format!("dpkg could not install it (exit status {code:?})"),
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            Err("pkexec is not installed; download the package from the release page instead".to_string())
        }
        Err(e) => Err(format!("could not run pkexec: {e}")),
    }
}

/// Installing restarts the app, so every window's unsaved work goes: asked as
/// Quit asks, with `question` for Quit's "Close anyway?", in the same single slot
/// (`QuitPrompt`), so a Quit and an update never put two of these questions on
/// screen.
fn unsaved_work_may_close(app: &AppHandle, question: &str, confirm: &str) -> bool {
    agreed_to_close(app, question, confirm).is_some()
}

/// `unsaved_work_may_close`, returning what the user agreed to close: every
/// window's report as the question was asked (nothing unsaved in any when
/// nothing was asked), `None` when they kept their work.
fn agreed_to_close(app: &AppHandle, question: &str, confirm: &str) -> Option<Vec<UnsavedReport>> {
    let reports = unsaved_reports_for(&app.state::<Windows>());
    let CloseDecision::Confirm { databases } = reports_decision(&reports) else {
        return Some(reports);
    };
    let Some(_asking) = QuitPrompt::begin(&QUIT_PROMPT) else {
        say(app, "Answer the open question about unsaved changes first.", MessageDialogKind::Info);
        return None;
    };
    let text = unsaved_prompt(databases).replace("Close anyway?", question);
    ask(app, "Unsaved Changes", &text, true, (confirm, "Cancel")).then_some(reports)
}

/// Asks on the focused window and waits; `true` only for the first button.
fn ask(app: &AppHandle, title: &str, text: &str, warning: bool, buttons: (&str, &str)) -> bool {
    if qa_mode() {
        eprintln!("qa-updater: {title}: {text} -> {}", buttons.0);
        return true;
    }
    let parent = target_window(app).and_then(|label| app.get_webview_window(&label));
    let attached = parent.as_ref().map(|window| window.as_ref().window());
    answer_on(attached.as_ref(), title, text, warning, Some(buttons), || {
        let kind = if warning { MessageDialogKind::Warning } else { MessageDialogKind::Info };
        let mut prompt = app
            .dialog()
            .message(text)
            .title(title)
            .kind(kind)
            .buttons(MessageDialogButtons::OkCancelCustom(buttons.0.into(), buttons.1.into()));
        if let Some(window) = &parent {
            prompt = prompt.parent(window);
        }
        prompt.blocking_show()
    })
}

fn say(app: &AppHandle, text: &str, kind: MessageDialogKind) {
    if qa_mode() {
        eprintln!("qa-updater: {text}");
        return;
    }
    inform(app, target_window(app).as_deref(), TITLE, text.to_string(), kind);
}

/// A failure the user asked about is shown; one from an automatic check only
/// goes to stderr, so a laptop offline at launch gets no dialog.
fn complain(app: &AppHandle, manual: bool, text: &str) {
    if manual {
        say(app, text, MessageDialogKind::Warning);
    } else {
        eprintln!("updater: {text}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The updater's tauri.conf.json block, parsed.
    fn updater_config() -> serde_json::Value {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri.conf.json parses");
        conf["plugins"]["updater"].clone()
    }

    #[test]
    fn the_updater_reads_only_the_latest_release_over_https_and_requires_the_signed_version() {
        let config = updater_config();
        assert_eq!(
            config["endpoints"],
            serde_json::json!(["https://github.com/zknpr/SQLite-Explorer-App/releases/latest/download/latest.json"])
        );
        assert_eq!(config["requireSignedVersion"], serde_json::json!(true));
        assert_eq!(config["windows"]["installMode"], serde_json::json!("passive"));
        let keys: Vec<&String> = config.as_object().expect("an object").keys().collect();
        assert!(
            keys.iter().all(|key| !key.starts_with("dangerous") && key.as_str() != "allowDowngrades"),
            "no transport, certificate or downgrade relaxation in a release config: {keys:?}"
        );
    }

    /// The public key every installed copy trusts (minisign key id
    /// C79712E825E62926; its private half is offline with the maintainer). Pinned
    /// here so that changing it takes two edits, and a QA build's key, given
    /// through a --config override, never lands in this file.
    #[test]
    fn the_updater_trusts_the_release_key_not_the_qa_key() {
        let pubkey = updater_config()["pubkey"].as_str().expect("a pubkey").to_string();
        assert_ne!(pubkey, QA_ONLY_PUBKEY, "tauri.conf.json carries the QA-only updater key");
        assert_eq!(pubkey, RELEASE_PUBKEY, "tauri.conf.json's updater key is not the release key");
    }

    const RELEASE_PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDI2MjlFNjI1RTgxMjk3QzcKUldUSGx4TG9KZVlwSm5PeE9nSFpnU1RjWllMQWxDUDhwMEUxaUtHUys5MU5VcXJsaEpoYmR3eloK";

    /// scripts/qa/updater: the key the end-to-end QA builds sign with.
    const QA_ONLY_PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDMxMjNBRjY4ODE5NkI5M0MKUldROHVaYUJhSzhqTVRiaUs4d1ZzUmJwTVBKaWp1cmxTa0I2K29NdTFrTENXU3oxd0xZNGJjKzYK";

    /// On Linux the install waits on pkexec and dpkg, and on macOS possibly on an
    /// administrator prompt, while every window stays editable: an edit made
    /// then must not be discarded by the restart (Codex review, #9).
    #[test]
    fn a_restart_after_an_install_asks_about_unsaved_work_again() {
        let source = include_str!("updater.rs");
        let run = &source[source.find("fn run(app: &AppHandle").expect("fn run")..];
        let run = &run[..run.find("\nenum Unanswered").expect("the end of fn run")];
        let install = run.find("install(&update").expect("run installs");
        let finish = run[install..].find("finish_after_install(").expect("run finishes through finish_after_install") + install;
        let call = &run[finish..finish + run[finish..].find("\n    );").expect("the end of the call")];
        let may_close = call.find("unsaved_work_may_close(").expect("may_close asks about unsaved work");
        let restart = call.find("request_restart()").expect("restart requests the restart");
        assert!(may_close < restart, "the question is finish_after_install's may_close, the restart its restart");
    }

    /// CodeRabbit review, #9: a menu choice made while the first-launch question
    /// is open must not be overwritten by the answer.
    #[test]
    fn the_first_launch_answer_never_replaces_a_choice_already_made() {
        let mut state = UpdaterState { check_automatically: Some(false), last_check: 0 };
        record_answer(&mut state, true);
        assert_eq!(state.check_automatically, Some(false));
        let mut state = UpdaterState::default();
        record_answer(&mut state, true);
        assert_eq!(state.check_automatically, Some(true));
    }

    /// CodeRabbit review, #9: an automatic attempt counts toward the daily limit
    /// whether or not it gets an answer, so a failing server is not asked again
    /// at every launch, and the admission is decided once, under the lock.
    #[test]
    fn an_automatic_attempt_is_recorded_when_it_is_admitted() {
        let day = AUTO_CHECK_INTERVAL.as_secs();
        let mut state = UpdaterState { check_automatically: Some(true), last_check: 0 };
        assert!(admit_automatic(&mut state, 10 * day));
        assert_eq!(state.last_check, 10 * day);
        assert!(!admit_automatic(&mut state, 10 * day + 60), "a second launch the same day sends nothing");
        let mut off = UpdaterState { check_automatically: Some(false), last_check: 0 };
        assert!(!admit_automatic(&mut off, 10 * day));
        assert_eq!(off.last_check, 0);
    }

    /// CodeRabbit review, #9: the decision itself, both ways.
    #[test]
    fn declining_the_second_question_leaves_the_update_for_the_next_launch() {
        let (mut restarted, mut later) = (false, false);
        finish_after_install(|| false, || restarted = true, || later = true);
        assert!(!restarted && later);
        let (mut restarted, mut later) = (false, false);
        finish_after_install(|| true, || restarted = true, || later = true);
        assert!(restarted && !later);
    }

    /// CodeRabbit review, #9: the manifest is not signed, so the package URL it
    /// names is held to the endpoint's origin and its releases path; whoever
    /// controls the manifest cannot send the request elsewhere.
    #[test]
    fn a_package_is_fetched_only_from_the_endpoints_releases() {
        let endpoint = "https://github.com/zknpr/SQLite-Explorer-App/releases/latest/download/latest.json";
        let ok = "https://github.com/zknpr/SQLite-Explorer-App/releases/download/v0.4.1/SQLite-Explorer-0.4.1-linux-amd64.deb";
        assert!(allowed_download(endpoint, ok));
        for refused in [
            "https://attacker.example/SQLite-Explorer-0.4.1-linux-amd64.deb",
            "http://github.com/zknpr/SQLite-Explorer-App/releases/download/v0.4.1/x.deb",
            "https://github.com/someone-else/SQLite-Explorer-App/releases/download/v0.4.1/x.deb",
            "https://github.com.attacker.example/zknpr/SQLite-Explorer-App/releases/download/v0.4.1/x.deb",
            "https://github.com:8443/zknpr/SQLite-Explorer-App/releases/download/v0.4.1/x.deb",
            "https://github.com/zknpr/SQLite-Explorer-App/releases/download/../../../evil",
        ] {
            assert!(!allowed_download(endpoint, refused), "{refused}");
        }
        // A QA build's local endpoint: the same origin, any path.
        assert!(allowed_download("http://127.0.0.1:8765/latest.json", "http://127.0.0.1:8765/B.app.tar.gz"));
        assert!(!allowed_download("http://127.0.0.1:8765/latest.json", "http://127.0.0.1:9999/B.app.tar.gz"));
    }

    /// CodeRabbit review, #9: tempfile creates folders 0777 minus the umask, so a
    /// shared-group user could have swapped the verified .deb before dpkg read it.
    #[cfg(unix)]
    #[test]
    fn the_update_staging_folder_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let dir = staging_dir().expect("a staging folder");
        let mode = std::fs::metadata(dir.path()).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700, "staging folder mode {mode:o}");
    }

    /// CodeRabbit review, #9: requests time out, and the menu mark is refreshed on
    /// the main thread from the saved setting, never by a worker holding the
    /// menu lock while set_checked waits for the main thread.
    #[test]
    fn updater_requests_are_bounded_and_the_mark_is_refreshed_on_the_main_thread() {
        let source = include_str!("updater.rs");
        let builder = &source[source.find("fn updater(app: &AppHandle").expect("fn updater")..];
        let builder = &builder[..builder.find("\n}\n").expect("its end")];
        assert!(builder.contains(".timeout(UPDATE_REQUEST_TIMEOUT)"), "no request deadline");
        let refresh = &source[source.find("fn refresh_mark(app: &AppHandle").expect("fn refresh_mark")..];
        let refresh = &refresh[..refresh.find("\n}\n").expect("its end")];
        assert!(refresh.contains("run_on_main_thread"));
        assert!(refresh.contains("checks_automatically(&app)"), "the mark reads the saved setting");
        let worker = &source[source.find("pub(crate) fn schedule_automatic_check").expect("the worker")..];
        let worker = &worker[..worker.find("\n}\n").expect("its end")];
        assert!(!worker.contains("show_mark("), "the worker sets the mark itself");
    }

    #[test]
    fn no_release_build_enables_the_qa_mode() {
        for workflow in [include_str!("../../.github/workflows/release.yml"), include_str!("../../.github/workflows/ci.yml")] {
            assert!(!workflow.contains("qa-updater"), "a workflow enables the qa-updater feature");
        }
        let manifest = include_str!("../Cargo.toml");
        let default = manifest.lines().find(|line| line.trim_start().starts_with("default")).unwrap_or("");
        assert!(!default.contains("qa-updater"), "qa-updater is a default feature");
    }

    #[test]
    fn nothing_is_checked_until_asked_and_the_state_survives_a_bad_file() {
        let dir = std::env::temp_dir().join(format!("updater-state-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("updater.json");
        let _ = std::fs::remove_file(&path);
        assert_eq!(load_state_from(&path), UpdaterState::default());
        assert_eq!(UpdaterState::default().check_automatically, None, "not asked yet");
        std::fs::write(&path, b"{not json").unwrap();
        assert_eq!(load_state_from(&path), UpdaterState::default());
        let state = UpdaterState { check_automatically: Some(false), last_check: 42 };
        save_state_to(&path, &state).unwrap();
        assert_eq!(load_state_from(&path), state);
        std::fs::write(&path, br#"{"checkAutomatically":true}"#).unwrap();
        assert_eq!(load_state_from(&path), UpdaterState { check_automatically: Some(true), last_check: 0 });
        std::fs::write(&path, br#"{"checkAutomatically":null,"lastCheck":7}"#).unwrap();
        assert_eq!(load_state_from(&path), UpdaterState { check_automatically: None, last_check: 7 });
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn an_automatic_check_is_due_once_a_day_only_after_the_user_agreed() {
        let day = AUTO_CHECK_INTERVAL.as_secs();
        let on = |last_check| UpdaterState { check_automatically: Some(true), last_check };
        assert!(auto_check_due(&on(0), 10 * day));
        assert!(!auto_check_due(&on(10 * day), 10 * day + day - 1));
        assert!(auto_check_due(&on(10 * day), 11 * day));
        assert!(auto_check_due(&on(12 * day), 11 * day), "a last check in the future");
        for answer in [None, Some(false)] {
            assert!(!auto_check_due(&UpdaterState { check_automatically: answer, last_check: 0 }, 10 * day));
        }
    }

    #[test]
    fn the_menu_item_turns_checks_on_from_unasked_or_off_and_off_from_on() {
        assert_eq!(toggled(None), Some(true));
        assert_eq!(toggled(Some(false)), Some(true));
        assert_eq!(toggled(Some(true)), Some(false));
    }

    #[test]
    fn macos_replaces_only_an_app_bundle_it_can_write() {
        let exe = |p: &str| PathBuf::from(p);
        assert_eq!(
            bundle_route(&exe("/Applications/SQLite Explorer.app/Contents/MacOS/sqlite-explorer-desktop")),
            Ok(Route::Plugin)
        );
        // A bare release binary: three levels up is the checkout, not an app.
        assert!(bundle_route(&exe("/Users/me/dev/app/src-tauri/target/release/sqlite-explorer-desktop")).is_err());
        assert!(bundle_route(&exe("/Volumes/SQLite Explorer/SQLite Explorer.app/Contents/MacOS/x")).is_err());
        assert!(bundle_route(&exe(
            "/private/var/folders/ab/T/AppTranslocation/1234/d/SQLite Explorer.app/Contents/MacOS/x"
        ))
        .is_err());
    }

    #[test]
    fn linux_installs_with_dpkg_only_where_dpkg_installed_this_copy() {
        let exe = Path::new("/usr/bin/sqlite-explorer");
        let list = "/.\n/usr\n/usr/bin\n/usr/bin/sqlite-explorer\n/usr/share/applications/SQLite Explorer.desktop\n";
        assert_eq!(dpkg_route(exe, true, Some(list)), Ok(Route::Dpkg));
        // The AUR package: the .deb marker in the binary, but pacman installed it.
        assert!(dpkg_route(exe, true, None).is_err());
        assert!(dpkg_route(exe, true, Some("/usr/bin/something-else\n")).is_err());
        // Not built as a .deb (an AUR source build, a local build).
        assert!(dpkg_route(exe, false, Some(list)).is_err());
    }

    /// tauri-plugin-updater 2.14.1 builds the update with `timeout: None`
    /// (`update_from_release`), and `download` reads only that: the builder's
    /// deadline covered the manifest request, never the package.
    #[test]
    fn the_package_download_has_its_own_deadline() {
        let source = include_str!("updater.rs");
        let run = &source[source.find("fn run(app: &AppHandle").expect("fn run")..];
        let run = &run[..run.find("\n}\n").expect("its end")];
        let bound = run.find("update.timeout = Some(UPDATE_REQUEST_TIMEOUT);").expect("no deadline on the download");
        assert!(bound < run.find("update.download(").expect("the download"));
    }

    /// On Windows `finish_app_exit` ends the process inside `RunEvent::Exit`,
    /// before Tauri's restart-on-exit runs, so the Restart offered after a
    /// failed installer handoff has to relaunch there.
    #[test]
    fn restart_after_a_failed_windows_handoff_relaunches() {
        let source = include_str!("updater.rs");
        let run = &source[source.find("fn run(app: &AppHandle").expect("fn run")..];
        let run = &run[..run.find("\n}\n").expect("its end")];
        let asked = run.find("RELAUNCH_ON_EXIT.store(true").expect("Restart does not ask for a relaunch");
        assert!(asked < run.find("app.request_restart()").expect("the restart"));
        let lib = include_str!("lib.rs");
        let exit = &lib[lib.find("fn finish_app_exit(").expect("fn finish_app_exit")..];
        let exit = &exit[..exit.find("\n}\n").expect("its end")];
        let relaunch = exit.find("updater::relaunch_requested()").expect("the exit never relaunches");
        assert!(exit.contains("tauri::process::restart(&app.env())"));
        assert!(relaunch < exit.find("std::process::exit(0)").expect("the exit"));
    }

    /// Windows: the plugin closes the engines, starts the installer and ends the
    /// process with nothing asked in between, so the windows are hidden after the
    /// unsaved-work answer and shown again whenever the installer did not start.
    #[test]
    fn windows_go_out_of_reach_before_the_installer_handoff() {
        let source = include_str!("updater.rs");
        let run = &source[source.find("fn run(app: &AppHandle").expect("fn run")..];
        let run = &run[..run.find("\n}\n").expect("its end")];
        let agreed = run.find("agreed_to_close(app, INSTALL_QUESTION, INSTALL_ANYWAY)").expect("the unsaved-work answer");
        let hidden = run.find("out_of_reach_for_install(app, agreed)").expect("the windows are not hidden");
        let install = run.find("install(&update, &bytes, route)").expect("the install");
        let shown = run.find("drop(hidden);").expect("the windows are not shown again");
        let failure = run.find("ENGINES_CLOSED.load").expect("the failed handoff");
        assert!(agreed < hidden && hidden < install && install < shown && shown < failure);
        // A window left in reach stops the handoff before the install, and says why.
        let left = run.find("was not installed: {why}").expect("a window left in reach is not reported");
        assert!(hidden < left && left < install);
    }

    /// A window that could not be hidden, or stayed visible, could take an edit
    /// after the unsaved-work check that the installer's engine shutdown loses:
    /// the handoff fails instead, naming the window. One whose visibility cannot
    /// be read is not known to be out of reach either.
    #[test]
    fn a_window_left_in_reach_fails_the_installer_handoff() {
        let hidden = |label: &str| (label.to_string(), Ok(()), Ok(false));
        assert_eq!(out_of_reach(&[hidden("main"), hidden("db-1")]), Ok(()));
        assert_eq!(out_of_reach(&[]), Ok(()));
        let failed = out_of_reach(&[hidden("main"), ("db-1".into(), Err("access denied".into()), Ok(true))]);
        assert!(failed.as_ref().is_err_and(|e| e.contains("db-1") && e.contains("access denied")), "{failed:?}");
        let visible = out_of_reach(&[("main".into(), Ok(()), Ok(true))]);
        assert!(visible.as_ref().is_err_and(|e| e.contains("main")), "{visible:?}");
        let unknown = out_of_reach(&[("main".into(), Ok(()), Err("the window is gone".into()))]);
        assert!(unknown.as_ref().is_err_and(|e| e.contains("main")), "{unknown:?}");
    }

    fn report(window: &str, databases: u32, reports: u64) -> UnsavedReport {
        UnsavedReport { window: window.into(), databases, reports }
    }

    /// A change reported after the answer, once the windows are hidden, is
    /// asked about again; a window that saved everything, or reported nothing
    /// since, is not.
    #[test]
    fn a_change_reported_after_the_answer_is_asked_about_again() {
        assert!(still_agreed(&[report("main", 0, 1)], &[report("main", 0, 1)]));
        assert!(!still_agreed(&[report("main", 0, 1)], &[report("main", 1, 2)]));
        assert!(still_agreed(&[report("main", 2, 3)], &[report("main", 2, 3)]));
        assert!(!still_agreed(&[report("main", 1, 3)], &[report("main", 2, 4)]));
        // Saved everything; another window untouched.
        assert!(still_agreed(&[report("main", 2, 3), report("db-1", 1, 1)], &[report("main", 0, 4), report("db-1", 1, 1)]));
        // A window that closed takes nothing with it; a new one with unsaved work is asked about.
        assert!(still_agreed(&[report("main", 1, 1), report("db-1", 1, 2)], &[report("main", 1, 1)]));
        assert!(!still_agreed(&[report("main", 1, 1)], &[report("main", 1, 1), report("db-2", 1, 1)]));
    }

    /// A report carries a count, not which databases: database A unsaved at
    /// the answer, then A saved while B became unsaved, is one database each
    /// time. The window reported since the answer and still has unsaved work,
    /// so it may be work the user was not asked about: asked again. So is a
    /// window that reported fewer, still unsaved: the one left need not be one
    /// the user was asked about.
    #[test]
    fn a_window_that_reported_since_the_answer_with_unsaved_work_is_asked_about_again() {
        assert!(!still_agreed(&[report("main", 1, 4)], &[report("main", 1, 6)]));
        assert!(!still_agreed(&[report("main", 2, 4)], &[report("main", 1, 5)]));
    }

    /// The plugin holds the whole package in memory before it checks the
    /// signature: past the cap the download stops at the next chunk and is
    /// dropped, which closes its connection.
    #[test]
    fn a_download_past_the_cap_is_dropped_before_it_finishes() {
        use std::sync::Arc;
        use std::task::{Context, Poll};
        struct Chunks {
            left: u32,
            size: Arc<AtomicU64>,
            dropped: Arc<AtomicBool>,
        }
        impl Future for Chunks {
            type Output = Result<u32, ()>;
            fn poll(mut self: std::pin::Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
                if self.left == 0 {
                    return Poll::Ready(Ok(7));
                }
                self.left -= 1;
                self.size.fetch_add(1024, Ordering::Relaxed);
                cx.waker().wake_by_ref();
                Poll::Pending
            }
        }
        impl Drop for Chunks {
            fn drop(&mut self) {
                self.dropped.store(true, Ordering::Relaxed);
            }
        }
        let fetch = |chunks: u32, cap: u64| {
            let size = Arc::new(AtomicU64::new(0));
            let dropped = Arc::new(AtomicBool::new(false));
            let download = Chunks { left: chunks, size: size.clone(), dropped: dropped.clone() };
            let outcome = tauri::async_runtime::block_on(within_cap(download, || size.load(Ordering::Relaxed), cap));
            (outcome, size.load(Ordering::Relaxed), dropped.load(Ordering::Relaxed))
        };
        let (outcome, received, dropped) = fetch(8, 64 * 1024);
        assert!(matches!(outcome, Ok(7)) && received == 8 * 1024 && dropped);
        let (outcome, received, dropped) = fetch(1_000, 4 * 1024);
        assert!(matches!(outcome, Err(Capped::TooLarge)));
        assert_eq!(received, 5 * 1024, "stopped at the first chunk past the cap");
        assert!(dropped, "the download was dropped, closing its connection");
    }

    #[test]
    fn the_package_download_is_capped() {
        let source = include_str!("updater.rs");
        let run = &source[source.find("fn run(app: &AppHandle").expect("fn run")..];
        let run = &run[..run.find("\n}\n").expect("its end")];
        let download = run.find("update.download(").expect("the download");
        let capped = run.find("within_cap(download, size, MAX_UPDATE_BYTES)").expect("the download is not capped");
        assert!(download < capped);
    }

    /// After "Later", the running app still reports the version it was started
    /// as; a check would compare against that and could offer an older release,
    /// or the installed one again.
    #[test]
    fn no_check_runs_while_an_installed_update_waits_for_its_restart() {
        let source = include_str!("updater.rs");
        let run = &source[source.find("fn run(app: &AppHandle").expect("fn run")..];
        let run = &run[..run.find("\n}\n").expect("its end")];
        let gate = run.find("AWAITING_RESTART.lock().unwrap().clone()").expect("run does not wait for the restart");
        assert!(gate < run.find("updater(app)").expect("the check"));
        let finish = run.find("finish_after_install(").expect("the finish");
        assert!(run[finish..].contains("*AWAITING_RESTART.lock().unwrap() = Some(update.version.clone());"), "Later does not record the installed version");
    }

    /// The plugin compares a release with this process's version when it checks;
    /// by the time the user answers, the copy on disk can be newer (another
    /// instance updated it). No release older than that copy is installed; the
    /// same version again is, as it was before the floor (an instance started
    /// before another one updated is offered the release that one installed).
    #[test]
    fn no_release_older_than_the_copy_on_disk_is_installed() {
        assert_eq!(not_older_than("0.4.2", "0.4.1"), Ok(()));
        assert_eq!(not_older_than("0.4.2", " 0.4.1\n"), Ok(()));
        assert_eq!(not_older_than("1.0.0", "1.0.0-beta.2"), Ok(()));
        assert_eq!(not_older_than("0.4.2", "0.4.2"), Ok(()), "the same version is installed again");
        for installed in ["0.4.3", "1.0.0"] {
            let refused = not_older_than("0.4.2", installed);
            let named = format!("SQLite Explorer {installed} is already installed");
            assert!(refused.as_ref().is_err_and(|e| e.contains(&named)), "{installed}: {refused:?}");
        }
        // Not known to be older.
        for installed in ["", "0.4", "1:0.4.1", "garbage"] {
            assert!(not_older_than("0.4.2", installed).is_err(), "{installed:?}");
        }
    }

    #[test]
    fn the_installed_bundle_version_is_read_from_its_info_plist() {
        let plist = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<plist version=\"1.0\">\n<dict>\n\
                     \t<key>CFBundleName</key>\n\t<string>SQLite Explorer</string>\n\
                     \t<key>CFBundleShortVersionString</key>\n\t<string>0.4.2</string>\n\
                     \t<key>CFBundleVersion</key>\n\t<string>0.4.2</string>\n</dict>\n</plist>\n";
        assert_eq!(plist_short_version(plist), Some("0.4.2"));
        assert_eq!(plist_short_version(&plist.replace("CFBundleShortVersionString", "CFBundleOther")), None);
        assert_eq!(plist_short_version("<key>CFBundleShortVersionString</key><integer>4</integer>"), None);
        assert_eq!(plist_short_version("<key>CFBundleShortVersionString</key><string>0.4.2"), None);
        assert_eq!(plist_short_version("bplist00"), None);
    }

    #[test]
    fn the_installed_deb_version_is_the_one_dpkg_records_as_installed() {
        let status = "Package: sq-lite-explorer\nStatus: deinstall ok config-files\nVersion: 0.3.2\n\n\
                      Package: sqlite-explorer\nStatus: install ok installed\nPriority: optional\nVersion: 0.4.2\n\
                      Description: SQLite Explorer\n Package: not-a-field\n\n\
                      Package: zlib1g\nStatus: install ok installed\nVersion: 1:1.3.dfsg-3\n";
        assert_eq!(dpkg_installed_version(status, DPKG_PACKAGE), Some("0.4.2"));
        assert_eq!(dpkg_installed_version(status, "sq-lite-explorer"), None, "removed, its configuration kept");
        assert_eq!(dpkg_installed_version("Package: sqlite-explorer\nStatus: install ok installed\n", DPKG_PACKAGE), None);
        assert_eq!(dpkg_installed_version("", DPKG_PACKAGE), None);
    }

    /// The questions before the install can stay open indefinitely, so the copy
    /// on disk is read after the last of them, before the Windows handoff and the
    /// install.
    #[test]
    fn the_copy_on_disk_is_read_after_the_last_question_before_the_install() {
        let source = include_str!("updater.rs");
        let run = &source[source.find("fn run(app: &AppHandle").expect("fn run")..];
        let run = &run[..run.find("\n}\n").expect("its end")];
        let agreed = run.find("agreed_to_close(app, INSTALL_QUESTION, INSTALL_ANYWAY)").expect("the last question");
        let floor = run.find("not_older_than_installed(&update.version, &app.package_info().name)").expect("the copy on disk is not read");
        let hidden = run.find("out_of_reach_for_install(app, agreed)").expect("the Windows handoff");
        let install = run.find("install(&update, &bytes, route)").expect("the install");
        assert!(agreed < floor && floor < hidden && hidden < install);
    }

    /// The plugin's check read the manifest whole, with no bound but the
    /// deadline: `run` fetches it within MAX_MANIFEST_BYTES, under the same
    /// deadline and User-Agent, and hands the plugin the parsed manifest.
    #[test]
    fn the_manifest_is_read_within_its_cap() {
        let source = include_str!("updater.rs");
        let body = |signature: &str| {
            let body = &source[source.find(signature).expect(signature)..];
            &body[..body.find("\n}\n").expect("its end")]
        };
        let run = body("fn run(app: &AppHandle");
        assert!(!run.contains(".check()"), "run reads the manifest through the plugin's uncapped check");
        let fetched = run.find("fetch_manifest(&config)").expect("the capped fetch");
        assert!(fetched < run.find("updater.restore_update(manifest)").expect("the manifest handed to the plugin"));
        assert!(body("async fn fetch_manifest(").contains("read_manifest(response, MAX_MANIFEST_BYTES)"));
        let read = body("async fn read_manifest(");
        assert!(read.find("read_capped(").expect("the capped read") < read.find("serde_json::from_slice(").expect("the parse"));
        assert!(body("fn manifest_client(").contains(".timeout(UPDATE_REQUEST_TIMEOUT)"), "no deadline on the manifest request");
        // The client builds (reqwest panics on one with no crypto provider) from
        // the plugin's own reading of the configuration. Building it connects nowhere.
        let config: tauri_plugin_updater::Config = serde_json::from_value(updater_config()).expect("the plugin reads its configuration");
        assert_eq!(config.endpoints.iter().map(tauri::Url::as_str).collect::<Vec<_>>(), [updater_config()["endpoints"][0].as_str().unwrap()]);
        assert!(!config.dangerous_accept_invalid_certs && !config.dangerous_accept_invalid_hostnames);
        assert!(manifest_client(&config).is_ok());
        let version = MANIFEST_USER_AGENT.strip_prefix("tauri-plugin-updater/").expect("the plugin's name");
        assert!(include_str!("../Cargo.toml").contains(&format!("tauri-plugin-updater = \"={version}\"")), "the User-Agent names another plugin version");
    }

    /// A body is read until it ends or would pass the cap, whichever comes
    /// first, and one announced past the cap is not read at all.
    #[test]
    fn a_manifest_past_its_cap_is_not_read_on() {
        let read = |announced: Option<u64>, chunks: &[&'static [u8]], cap: usize| {
            let mut chunks = chunks.iter().copied();
            let mut polled = 0;
            let outcome = tauri::async_runtime::block_on(read_capped(
                announced,
                async || {
                    polled += 1;
                    Ok::<_, ()>(chunks.next())
                },
                cap,
            ));
            (outcome, polled)
        };
        let (outcome, polled) = read(None, &[b"{\"a\":", b"1}"], 8);
        assert!(matches!(outcome, Ok(ref body) if body.as_slice() == b"{\"a\":1}"));
        assert_eq!(polled, 3);
        let (outcome, _) = read(Some(8), &[b"12345678"], 8);
        assert!(matches!(outcome, Ok(ref body) if body.len() == 8), "a body of exactly the cap is read");
        let (outcome, polled) = read(None, &[b"1234", b"5678", b"9", b"never read"], 8);
        assert!(matches!(outcome, Err(Capped::TooLarge)));
        assert_eq!(polled, 3, "stopped at the first chunk past the cap");
        let (outcome, polled) = read(Some(9), &[b"1"], 8);
        assert!(matches!(outcome, Err(Capped::TooLarge)));
        assert_eq!(polled, 0, "refused on its announced length");
        let failed = tauri::async_runtime::block_on(read_capped(None, async || Err::<Option<&[u8]>, _>("reset"), 8));
        assert!(matches!(failed, Err(Capped::Failed("reset"))));
    }

    fn answer(body: impl Into<reqwest::Body>) -> reqwest::Response {
        reqwest::Response::from(tauri::http::Response::new(body))
    }

    /// A manifest the check would have read is read the same, and one it could
    /// not parse fails with the text reqwest's `Response::json` gave the check,
    /// naming the URL. One past the cap is refused, not read.
    #[test]
    fn a_manifest_reads_as_the_plugins_check_read_it() {
        let manifest = r#"{"version":"9.9.9","notes":"n","platforms":{}}"#;
        let read = tauri::async_runtime::block_on(read_manifest(answer(manifest), MAX_MANIFEST_BYTES));
        assert_eq!(read, Ok(serde_json::from_str::<serde_json::Value>(manifest).unwrap()));
        for body in ["<html>", "", "{\"version\":"] {
            let theirs = tauri::async_runtime::block_on(answer(body).json::<serde_json::Value>()).unwrap_err().to_string();
            let ours = tauri::async_runtime::block_on(read_manifest(answer(body), MAX_MANIFEST_BYTES));
            assert_eq!(ours, Err(theirs), "{body:?}");
        }
        let past = " ".repeat(MAX_MANIFEST_BYTES + 1);
        let ours = tauri::async_runtime::block_on(read_manifest(answer(past), MAX_MANIFEST_BYTES));
        assert_eq!(ours, Err("the update manifest is larger than 256 KB".to_string()));
        let at = format!("{manifest}{}", " ".repeat(MAX_MANIFEST_BYTES - manifest.len()));
        let ours = tauri::async_runtime::block_on(read_manifest(answer(at), MAX_MANIFEST_BYTES));
        assert_eq!(ours, Ok(serde_json::from_str::<serde_json::Value>(manifest).unwrap()), "a manifest of exactly the cap is read");
    }

    /// One HTTP answer, on a port of its own on 127.0.0.1: `head` (the status line
    /// and any headers), then `body` piece by piece until the client goes away. The
    /// handle gives the body bytes written, or `None` when nothing connected within
    /// `wait`.
    fn answer_once(
        head: String,
        body: impl Iterator<Item = Vec<u8>> + Send + 'static,
        wait: Duration,
    ) -> (tauri::Url, std::thread::JoinHandle<Option<u64>>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("a local port");
        let url = tauri::Url::parse(&format!("http://{}/latest.json", listener.local_addr().unwrap())).unwrap();
        listener.set_nonblocking(true).unwrap();
        let server = std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + wait;
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock && std::time::Instant::now() < deadline => {
                        std::thread::sleep(Duration::from_millis(5))
                    }
                    Err(_) => return None,
                }
            };
            stream.set_nonblocking(false).unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
            let mut request = Vec::new();
            let mut read = [0u8; 1024];
            while !request.windows(4).any(|end| end == b"\r\n\r\n") {
                match stream.read(&mut read) {
                    Ok(0) | Err(_) => return Some(0),
                    Ok(n) => request.extend_from_slice(&read[..n]),
                }
            }
            if stream.write_all(format!("{head}\r\nConnection: close\r\n\r\n").as_bytes()).is_err() {
                return Some(0);
            }
            let mut written = 0;
            for piece in body {
                if stream.write_all(&piece).is_err() {
                    break;
                }
                written += piece.len() as u64;
            }
            Some(written)
        });
        (url, server)
    }

    /// A 200 answer carrying `body` with its length.
    fn answer_json(body: &str) -> (tauri::Url, std::thread::JoinHandle<Option<u64>>) {
        let head = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}", body.len());
        answer_once(head, std::iter::once(body.as_bytes().to_vec()), Duration::from_secs(10))
    }

    /// `fetch_manifest` over `endpoints`, as a check runs it, within a minute.
    fn fetch(endpoints: Vec<tauri::Url>) -> Result<Option<serde_json::Value>, String> {
        let config = tauri_plugin_updater::Config { endpoints, ..Default::default() };
        tauri::async_runtime::block_on(async { tokio::time::timeout(Duration::from_secs(60), fetch_manifest(&config)).await })
            .expect("the fetch ended within a minute")
    }

    const A_RELEASE: &str = r#"{"version":"9.9.9","notes":"n","platforms":{}}"#;

    /// F18: a manifest whose length is not announced is read up to the cap and the
    /// connection dropped there: the server is cut off long before it has sent the
    /// 256 MiB it would (what the sockets buffer between the two is a few MiB).
    #[test]
    fn a_manifest_without_a_length_is_cut_at_the_cap() {
        const PIECE: usize = 64 * 1024;
        const PIECES: usize = 4 * 1024;
        let head = "HTTP/1.1 200 OK\r\nContent-Type: application/json".to_string();
        let (endpoint, server) = answer_once(head, std::iter::repeat_n(vec![b' '; PIECE], PIECES), Duration::from_secs(10));
        assert_eq!(fetch(vec![endpoint]), Err(format!("the update manifest is larger than {} KB", MAX_MANIFEST_BYTES / 1024)));
        let sent = server.join().unwrap().expect("the request arrived");
        assert!(sent < (PIECE * PIECES / 8) as u64, "the server sent {sent} bytes before the client went away");
    }

    /// F18: 204 No Content is the plugin's "no update".
    #[test]
    fn a_manifest_answered_with_no_content_is_no_update() {
        let (endpoint, server) = answer_once("HTTP/1.1 204 No Content".into(), std::iter::empty(), Duration::from_secs(10));
        assert_eq!(fetch(vec![endpoint]), Ok(None));
        assert!(server.join().unwrap().is_some(), "the endpoint was not asked");
    }

    /// F18: an endpoint whose connection fails, or that answers with an error
    /// status, is passed over for the next, as the plugin's check passes it over.
    #[test]
    fn a_failing_endpoint_falls_through_to_the_next() {
        // Accepted and closed before any answer: the request fails to send. (A
        // port bound and released could be taken by a listener of a test running
        // beside this one.)
        let (dropping, dropper) = {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let url = tauri::Url::parse(&format!("http://{}/latest.json", listener.local_addr().unwrap())).unwrap();
            (url, std::thread::spawn(move || drop(listener.accept())))
        };
        let (failing, failing_server) =
            answer_once("HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0".into(), std::iter::empty(), Duration::from_secs(10));
        let (answering, answering_server) = answer_json(A_RELEASE);
        assert_eq!(fetch(vec![dropping, failing, answering]), Ok(Some(serde_json::from_str(A_RELEASE).unwrap())));
        dropper.join().unwrap();
        assert!(failing_server.join().unwrap().is_some() && answering_server.join().unwrap().is_some());
    }

    /// F18: a body that is JSON but not a release, or not JSON, is an error and not
    /// "no update"; endpoints that all answer with an error status are the plugin's
    /// ReleaseNotFound.
    #[test]
    fn a_manifest_that_is_not_a_release_is_an_error() {
        let (endpoint, _) = answer_json(r#"{"hello":"world"}"#);
        let fetched = fetch(vec![endpoint]);
        assert!(fetched.as_ref().is_err_and(|e| e.contains("missing field `version`")), "{fetched:?}");
        let (endpoint, _) = answer_json("<html>");
        let fetched = fetch(vec![endpoint]);
        assert!(fetched.as_ref().is_err_and(|e| e.starts_with("error decoding response body")), "{fetched:?}");
        // Not a release first, then an error status: the first endpoint's reason stands.
        let (first, _) = answer_json(r#"{"hello":"world"}"#);
        let (second, _) = answer_once("HTTP/1.1 404 Not Found\r\nContent-Length: 0".into(), std::iter::empty(), Duration::from_secs(10));
        let fetched = fetch(vec![first, second]);
        assert!(fetched.as_ref().is_err_and(|e| e.contains("missing field `version`")), "{fetched:?}");
        let (endpoint, _) = answer_once("HTTP/1.1 404 Not Found\r\nContent-Length: 0".into(), std::iter::empty(), Duration::from_secs(10));
        assert_eq!(fetch(vec![endpoint]), Err(tauri_plugin_updater::Error::ReleaseNotFound.to_string()));
    }

    /// F18: the plugin's check fills `{{current_version}}`, `{{target}}`, `{{arch}}`
    /// and `{{bundle_type}}` in an endpoint; this fetch fills none, so an endpoint
    /// that names one is refused before anything is requested, not requested as
    /// written. The configuration a release builds with names none.
    #[test]
    fn an_endpoint_naming_a_variable_is_refused_unrequested() {
        for template in ["/{{target}}/{{arch}}/latest.json", "/latest.json?version={{current_version}}", "/%7B%7Bbundle_type%7D%7D.json"] {
            let (endpoint, server) = answer_once(
                format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}", A_RELEASE.len()),
                std::iter::once(A_RELEASE.as_bytes().to_vec()),
                Duration::from_millis(500),
            );
            let endpoint = endpoint.join(template).unwrap();
            let fetched = fetch(vec![endpoint]);
            assert!(fetched.as_ref().is_err_and(|e| e.contains("names a variable")), "{template}: {fetched:?}");
            assert_eq!(server.join().unwrap(), None, "{template} was requested");
        }
        for endpoint in updater_config()["endpoints"].as_array().expect("endpoints") {
            let endpoint = endpoint.as_str().unwrap();
            assert!(!endpoint.contains("{{") && !endpoint.to_ascii_uppercase().contains("%7B%7B"), "{endpoint}");
        }
    }

    /// F15: the installer the plugin starts on Windows installs over the copy its
    /// uninstall entry names, and the plugin's floor is this process's version.
    #[test]
    fn windows_reads_the_installed_version_before_it_installs() {
        let source = include_str!("updater.rs");
        let floor = &source[source.find("fn not_older_than_installed(").expect("fn not_older_than_installed")..];
        let floor = &floor[..floor.find("\n}\n").expect("its end")];
        let windows = &floor[floor.find("#[cfg(windows)]").expect("a Windows arm")..];
        assert!(windows.contains("registered_version("), "Windows keeps the plugin's floor, this process's version");
    }

    /// Windows replaces the installation its uninstall entry records: a release
    /// older than that is refused, and with no entry nothing is replaced.
    #[test]
    fn windows_never_installs_over_a_newer_registered_installation() {
        assert_eq!(not_older_than_registered("0.4.2", Some("0.4.1")), Ok(()));
        assert_eq!(not_older_than_registered("0.4.2", Some("0.4.2")), Ok(()));
        assert_eq!(not_older_than_registered("0.4.2", None), Ok(()));
        assert!(not_older_than_registered("0.4.2", Some("0.4.3")).is_err());
        assert!(not_older_than_registered("0.4.2", Some("")).is_err(), "a version that cannot be read is not known to be older");
        let product = serde_json::from_str::<serde_json::Value>(include_str!("../tauri.conf.json")).unwrap()["productName"].clone();
        assert_eq!(uninstall_key(product.as_str().unwrap()), "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\SQLite Explorer");
    }

    /// The uninstall entry is read under HKEY_CURRENT_USER, where tauri's NSIS
    /// installer writes it in its default `currentUser` mode. A configuration that
    /// picked `perMachine` or `both` would move it to HKLM, and the floor would
    /// find no entry and let any release through.
    #[test]
    fn the_windows_installer_records_its_installation_for_the_current_user() {
        for (name, text) in [
            ("tauri.conf.json", include_str!("../tauri.conf.json")),
            ("tauri.windows.conf.json", include_str!("../tauri.windows.conf.json")),
            ("tauri.qa.conf.json", include_str!("../tauri.qa.conf.json")),
        ] {
            let config: serde_json::Value = serde_json::from_str(text).unwrap();
            let mode = &config["bundle"]["windows"]["nsis"]["installMode"];
            assert!(mode.is_null() || mode == "currentUser", "{name} installs {mode}");
            assert!(config["bundle"]["targets"].as_array().is_none_or(|targets| !targets.iter().any(|target| target == "msi")), "{name} builds an MSI, which records its installation elsewhere");
        }
    }

    /// F4, route 1: pkexec was started by its bare name, so it was looked up on
    /// the app's PATH, where a program of this user's (`~/.local/bin`, which the
    /// stock Debian and Ubuntu `~/.profile` puts first) would have been started
    /// instead, with the verified package's path, and could have raised the same
    /// prompt for a package of its own. pkexec is now started by its full path.
    #[test]
    fn pkexec_is_started_by_its_full_path() {
        let source = include_str!("updater.rs");
        let live = &source[..source.find("#[cfg(test)]\nmod tests").expect("the tests")];
        let dpkg = &live[live.find("fn install_with_dpkg(").expect("fn install_with_dpkg")..];
        let dpkg = &dpkg[..dpkg.find("\n}\n").expect("its end")];
        assert!(dpkg.contains("Command::new(PKEXEC)"), "install_with_dpkg must start pkexec by its full path (PKEXEC), never by a PATH lookup");
        assert!(live.contains("const PKEXEC: &str = \"/usr/bin/pkexec\";"), "PKEXEC must be pkexec's full path, /usr/bin/pkexec");
    }
}
