//! The in-app IPC and operation bench (`--features qa-ipc-bench`): what the
//! native-engine split rests on and only the real app can measure, Tauri's own
//! per-call dispatch cost and WKWebView's JavaScript speed on the viewer's own
//! code. Never a default feature and never in a release: it refuses to compile
//! without `debug_assertions` (below), and
//! `the_ipc_bench_is_never_in_a_release_build` holds the manifest and the
//! workflows. `viewer/scripts/bench/run-in-app.mjs` builds and drives it.
//!
//! What the feature changes, and nothing else:
//! - three app commands: `qa_ipc_echo` (raw bytes in, raw `Response` out: the
//!   shape `native_call` will have), `qa_ipc_json_echo` (a JSON string argument
//!   and result: the shape `native_rpc` has today) and `qa_ipc_bench_report`
//!   (appends one line from the page to the run's report, and ends the process
//!   when the page says it is done);
//! - a page script, the run's `bench.js`, appended after the bridge;
//! - assets named `/qa-ipc-bench-<name>` served from the run's directories, so a
//!   wrapper worker can load `./worker.js` from the app's own origin (CSP
//!   `worker-src 'self'` refuses a blob worker);
//! - the run's fixture (and, for a scenario that opens one database beside
//!   another, its second copy) put on the session allowlist, the grant a
//!   dialog pick would make and a run cannot, and its import source (`importSource`) on the
//!   import allowlist, the grant the import dialog would make;
//! - every save panel answered at once, never presented: Save with the name the
//!   panel was given, in the run's `saveDir` (Cancel when the run names none),
//!   so an export or a Save As runs the shipped command end to end
//!   (`answer_save_panels`); an open panel is always cancelled;
//! - no window on screen and no Dock icon (the main window is built hidden, with
//!   WebKit's background suspension off, `ActivationPolicy::Accessory`), and its
//!   own identifier, so a run never
//!   reads or writes the user's settings, recents, window state or updater
//!   state;
//! - unless the run asks for background priority (`backgroundPriority` in its
//!   config), WebKit counts the hidden page as visible
//!   (`count_hidden_view_as_visible`), so its WebContent process runs at the
//!   priority a window on screen gets;
//! - the web process's pid on stderr, for the runner's priority sampling.
//!
//! Everything else is the shipped app: the bridge, the CSP, the capabilities,
//! the commands, the sidecar and its gates.

#[cfg(not(debug_assertions))]
compile_error!("qa-ipc-bench is a measurement build and must not be enabled in a release build");

use std::borrow::Cow;
use std::io::Write;
use std::path::{Path, PathBuf};

use tauri::utils::assets::{AssetKey, AssetsIter, CspHash};
use tauri::{AppHandle, Manager, Runtime};

/// The run's directory: `config.json` (read here and served to the page) and
/// `report.jsonl` (written here). Required: a bench build without a run has
/// nothing to do, so it stops rather than start as a half-configured app.
const RUN_DIR_ENV: &str = "SQLITE_EXPLORER_QA_IPC_BENCH_RUN";
const IDENTIFIER: &str = "xyz.zknpr.sqlite-explorer.qa-ipc-bench";
const ASSET_PREFIX: &str = "/qa-ipc-bench-";
/// The largest answer a one-way size run may ask for (the runs use up to 16 MiB).
const MAX_ANSWER_BYTES: usize = 64 * 1024 * 1024;
const COMMANDS: [&str; 3] = ["qa_ipc_echo", "qa_ipc_json_echo", "qa_ipc_bench_report"];

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunConfig {
    /// The shared directory: `bench.js` and the assets every run serves.
    assets: PathBuf,
    /// The fixture copy this run opens, if it opens one.
    database: Option<PathBuf>,
    /// A second copy, for a scenario that opens a database while another is
    /// open (scenarios.mjs open-beside): granted as the first is.
    #[serde(default)]
    other_database: Option<PathBuf>,
    /// The folder every save panel answers into (an export's destination).
    #[serde(default)]
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    save_dir: Option<PathBuf>,
    /// A CSV/JSON file granted as the import dialog would grant it.
    #[serde(default)]
    import_source: Option<PathBuf>,
    /// Measure the hidden page as WebKit treats it by default: its WebContent
    /// process at RunningBoard's Background role. Off unless the run asks.
    #[serde(default)]
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    background_priority: bool,
}

pub(crate) struct Bench {
    run: PathBuf,
    /// One line at a time: the page does not wait for every report, and two
    /// appends racing on the blocking pool once ran together on one line.
    report: std::sync::Mutex<()>,
    assets: PathBuf,
    database: Option<PathBuf>,
    other_database: Option<PathBuf>,
    import_source: Option<PathBuf>,
    script: String,
}

impl Bench {
    pub(crate) fn from_env() -> Bench {
        let run = PathBuf::from(
            std::env::var_os(RUN_DIR_ENV).unwrap_or_else(|| panic!("{RUN_DIR_ENV} is not set")),
        );
        let config = std::fs::read(run.join("config.json"))
            .unwrap_or_else(|e| panic!("{}: {e}", run.join("config.json").display()));
        let config: RunConfig = serde_json::from_slice(&config).expect("config.json");
        // Before anything else: the swizzle must be in place before the first
        // WKWebView is created, and this is run()'s first statement.
        #[cfg(target_os = "macos")]
        if config.background_priority {
            eprintln!("qa-ipc-bench: background priority (the run asked for it): the hidden page is left hidden");
        } else {
            count_hidden_view_as_visible();
        }
        // Also before any panel exists: no save panel of this process is ever
        // presented, whatever asks for one.
        #[cfg(target_os = "macos")]
        answer_save_panels(config.save_dir.as_ref().map(|dir| {
            std::fs::canonicalize(dir).unwrap_or_else(|e| panic!("{}: {e}", dir.display()))
        }));
        let script = std::fs::read_to_string(config.assets.join("bench.js"))
            .unwrap_or_else(|e| panic!("{}: {e}", config.assets.join("bench.js").display()));
        // The allowlist compares exact paths, and the shell binds the canonical one.
        let canonical = |path: PathBuf| {
            std::fs::canonicalize(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
        };
        let database = config.database.map(canonical);
        let other_database = config.other_database.map(canonical);
        // The import allowlist compares exact paths too; the page names the
        // canonical one (the runner passes it).
        let import_source = config.import_source.map(canonical);
        Bench {
            run,
            report: std::sync::Mutex::new(()),
            assets: config.assets,
            database,
            other_database,
            import_source,
            script,
        }
    }

    /// Appended after `bridge.js`, which ends without a semicolon.
    pub(crate) fn page_script(&self) -> String {
        format!(";\n{}", self.script)
    }
}

/// Hidden main window, the bench's own identifier, and the asset overlay.
pub(crate) fn prepare_context<R: Runtime>(
    mut context: tauri::Context<R>,
    bench: &Bench,
) -> tauri::Context<R> {
    let config = context.config_mut();
    config.identifier = IDENTIFIER.into();
    for window in &mut config.app.windows {
        window.visible = false;
        window.focus = false;
        // WebKit fully suspends the tasks of a web view that is not in a visible
        // window (tauri's `Suspend`, the default when no policy is set): a hidden
        // bench page never got past its first timer. The shipped window is on
        // screen whenever it is used, so it never meets that suspension, and the
        // bench turns it off rather than measure a suspended page.
        window.background_throttling =
            Some(tauri::utils::config::BackgroundThrottlingPolicy::Disabled);
    }
    let embedded = context.set_assets(Box::new(NoAssets));
    context.set_assets(Box::new(Overlay {
        embedded,
        run: bench.run.clone(),
        assets: bench.assets.clone(),
    }));
    context
}

/// The app's command handler plus the bench's three. `generate_handler!` takes no
/// `#[cfg]` on its entries, so the bench's commands are dispatched by name in
/// front of the app's list rather than inside it.
pub(crate) fn with_commands(
    app: impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
    let bench = bench_commands();
    move |invoke: tauri::ipc::Invoke| {
        if COMMANDS.contains(&invoke.message.command()) {
            bench(invoke)
        } else {
            app(invoke)
        }
    }
}

fn bench_commands() -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
    tauri::generate_handler![qa_ipc_echo, qa_ipc_json_echo, qa_ipc_bench_report]
}

/// No Dock icon, no nap, and the run's fixture and import source granted as
/// their dialog picks would grant them.
pub(crate) fn setup(app: &mut tauri::App) {
    #[cfg(target_os = "macos")]
    app.set_activation_policy(tauri::ActivationPolicy::Accessory);
    #[cfg(target_os = "macos")]
    keep_awake(app);
    let databases = [app.state::<Bench>().database.clone(), app.state::<Bench>().other_database.clone()];
    for path in databases.into_iter().flatten() {
        app.state::<crate::SessionAllowlist>()
            .0
            .lock()
            .unwrap()
            .insert(path);
    }
    // The read-only import list, never the session list: what `pick_import_source`
    // inserts for a picked file (`ImportSourceAllowlist`).
    let import_source = app.state::<Bench>().import_source.clone();
    if let Some(path) = import_source {
        app.state::<crate::ImportSourceAllowlist>()
            .0
            .lock()
            .unwrap()
            .insert(path);
    }
}

/// What a hidden window costs that a visible one does not (macOS), turned off:
/// the shipped window is on screen whenever it is used, and a bench that
/// measured a napping page would measure the wrong app.
///
/// - WebKit suppresses a page that is not visible (App Nap for its WebContent
///   process: timer coalescing, lower priority). It held a worker's answer
///   100-200 ms on its way to the page on about a third of the timed calls,
///   and nested timers to about 520 ms each. Both preferences are WebKit's
///   private ones, set only when the preferences object answers to them.
/// - AppKit naps an app with no visible window; an activity assertion keeps
///   the shell's threads at full priority for the process's life.
///
/// Neither keeps the WebContent process at foreground priority: WebKit still
/// lets the hidden page's foreground assertion go (`count_hidden_view_as_visible`
/// is what holds it). Both stay on, since the background-priority mode measures
/// the hidden page as the bench used to.
#[cfg(target_os = "macos")]
fn keep_awake(app: &tauri::App) {
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send, sel};
    // NSActivityUserInitiatedAllowingIdleSystemSleep | NSActivityLatencyCritical.
    const OPTIONS: u64 = 0x00EF_FFFF | 0xFF_0000_0000;
    unsafe {
        let info: *mut AnyObject = msg_send![class!(NSProcessInfo), processInfo];
        let reason: *mut AnyObject =
            msg_send![class!(NSString), stringWithUTF8String: c"qa-ipc-bench".as_ptr()];
        let activity: *mut AnyObject =
            msg_send![info, beginActivityWithOptions: OPTIONS, reason: reason];
        // Held for the life of the process: ending the activity is never wanted.
        let _: *mut AnyObject = msg_send![activity, retain];
    }
    eprintln!("qa-ipc-bench: app nap held off (latency-critical activity)");
    let Some(window) = app.get_webview_window(crate::MAIN_WINDOW_LABEL) else {
        eprintln!("qa-ipc-bench: no main window to keep awake");
        return;
    };
    let reached = window.with_webview(|platform| unsafe {
        let webview = platform.inner() as *mut AnyObject;
        let configuration: *mut AnyObject = msg_send![webview, configuration];
        let preferences: *mut AnyObject = msg_send![configuration, preferences];
        let suppression = sel!(_setPageVisibilityBasedProcessSuppressionEnabled:);
        if msg_send![preferences, respondsToSelector: suppression] {
            let _: () =
                msg_send![preferences, _setPageVisibilityBasedProcessSuppressionEnabled: false];
            eprintln!("qa-ipc-bench: page-visibility process suppression off");
        } else {
            eprintln!("qa-ipc-bench: WebKit has no process-suppression preference; left as is");
        }
        let timers = sel!(_setHiddenPageDOMTimerThrottlingEnabled:);
        if msg_send![preferences, respondsToSelector: timers] {
            let _: () = msg_send![preferences, _setHiddenPageDOMTimerThrottlingEnabled: false];
            eprintln!("qa-ipc-bench: hidden-page timer throttling off");
        } else {
            eprintln!("qa-ipc-bench: WebKit has no hidden-page timer preference; left as is");
        }
    });
    if let Err(e) = reached {
        eprintln!("qa-ipc-bench: could not reach the webview to keep it awake: {e}");
    }
}

/// Raw bytes in, raw bytes out: the transport `native_call` will use. With
/// `x-qa-answer-bytes`, answers that many bytes instead of the echo, so each
/// direction can be timed alone. Async, like `native_rpc`, so the round trip
/// includes the hop onto tauri's runtime that a sync command (main thread)
/// would not take.
#[tauri::command]
pub(crate) async fn qa_ipc_echo(
    request: tauri::ipc::Request<'_>,
) -> Result<tauri::ipc::Response, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected raw byte body".into());
    };
    let answer = match request.headers().get("x-qa-answer-bytes") {
        None => bytes.clone(),
        Some(value) => {
            let size: usize = value
                .to_str()
                .ok()
                .and_then(|text| text.parse().ok())
                .ok_or("x-qa-answer-bytes is not a size")?;
            if size > MAX_ANSWER_BYTES {
                return Err(format!("x-qa-answer-bytes over {MAX_ANSWER_BYTES}"));
            }
            vec![b'Z'; size]
        }
    };
    Ok(tauri::ipc::Response::new(answer))
}

/// A JSON string argument and a JSON string result: the transport `native_rpc`
/// uses today (Tauri parses the invoke body and escapes the answer). With
/// `answerBytes`, answers JSON text of that size, quotes included, as an
/// envelope would be, instead of the echo.
#[tauri::command]
pub(crate) async fn qa_ipc_json_echo(
    envelope: String,
    answer_bytes: Option<usize>,
) -> Result<String, String> {
    let Some(size) = answer_bytes else {
        return Ok(envelope);
    };
    if size > MAX_ANSWER_BYTES {
        return Err(format!("answerBytes over {MAX_ANSWER_BYTES}"));
    }
    const ROW: &str = r#"["v1-1",12345,null,"text \"quoted\""],"#;
    let mut answer = ROW.repeat(size / ROW.len() + 1);
    answer.truncate(size);
    Ok(answer)
}

/// The page as WebKit treats a window on screen, while the window stays hidden.
///
/// A hidden view is not visible to WebKit, and that costs more than the two
/// preferences `keep_awake` turns off: about a second after the load WebKit
/// releases the page's foreground assertion (`WebPageProxy::updateThrottleState`
/// takes one only for a visible view, audio or media capture), and RunningBoard
/// then runs the WebContent process at darwin role Background, every thread at
/// priority 4, for the rest of the run. Measured on macOS 27.2.1 (WebKit
/// 22625.2.8): JavaScript and WebAssembly in the page and its workers ran
/// 2.3-2.5x slower than in the jsc shell, the bench's calibration loop 4x;
/// neither the activity assertion nor those preferences changed it, and with
/// this they matched the shell (viewer/scripts/bench/replay/).
///
/// `_backgroundTextExtractionEnabled` on the view's configuration makes
/// WebKit's `PageClientImpl::isViewVisible` skip its window-visible and
/// occlusion checks, so the page counts as visible and WebKit keeps the
/// foreground assertion a window on screen gets (RunningBoard role
/// UserInteractiveFocal; `document.visibilityState` reads "visible"). The
/// window itself is still never ordered on screen; the runner proves that with
/// winid and refuses a run whose page reads "hidden".
///
/// SECURITY / SPI: this is private WebKit SPI (the configuration's
/// `_setBackgroundTextExtractionEnabled:`, and `_webProcessIdentifier` below) reached through an Objective-C
/// method swizzle of `-[WKWebView initWithFrame:configuration:]`. It exists only
/// in this test build: the module refuses to compile without debug_assertions,
/// no default feature or workflow enables it
/// (`the_ipc_bench_is_never_in_a_release_build`), so the shipped app never
/// contains it. It is safe here because the swizzle is installed once, on the
/// main thread, before any webview exists (`Bench::from_env` is run()'s first
/// statement), so no call can race the method swap; the replacement only sets
/// one flag on the configuration it is handed and then calls the original
/// implementation with the same arguments (on aarch64 the CGRect travels in
/// d0-d3 and on x86_64 in memory, as `Rect`'s repr(C) does); it changes only
/// this process's class table; and on a WebKit without the setter it changes
/// nothing, which fails closed: the page reads "hidden" and the runner refuses
/// the run. The flag gives the page no new capability: the bench page is the
/// app's own viewer, under the same CSP, bridge and capabilities.
#[cfg(target_os = "macos")]
fn count_hidden_view_as_visible() {
    use objc2::runtime::{AnyClass, Imp};
    use objc2::sel;
    let installed = AnyClass::get(c"WKWebView")
        .and_then(|class| class.instance_method(sel!(initWithFrame:configuration:)))
        .map(|method| {
            // SAFETY: `init_counted_visible` has the method's own signature
            // (self, _cmd, CGRect, id) -> id, and is entered only through it.
            let replacement = unsafe { std::mem::transmute::<InitWithFrame, Imp>(init_counted_visible) };
            let original = unsafe { method.set_implementation(replacement) };
            ORIGINAL_INIT_WITH_FRAME.set(original).is_ok()
        })
        .unwrap_or(false);
    if installed {
        eprintln!("qa-ipc-bench: foreground priority: every WKWebView counts its view as visible");
    } else {
        eprintln!("qa-ipc-bench: no -[WKWebView initWithFrame:configuration:] to extend; the page stays hidden");
    }
}

/// `-[WKWebView initWithFrame:configuration:]`'s signature; CGRect is four
/// doubles (`Rect`).
#[cfg(target_os = "macos")]
type InitWithFrame = unsafe extern "C-unwind" fn(
    *mut objc2::runtime::AnyObject,
    objc2::runtime::Sel,
    Rect,
    *mut objc2::runtime::AnyObject,
) -> *mut objc2::runtime::AnyObject;

#[cfg(target_os = "macos")]
#[repr(C)]
#[derive(Clone, Copy)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[cfg(target_os = "macos")]
static ORIGINAL_INIT_WITH_FRAME: std::sync::OnceLock<objc2::runtime::Imp> =
    std::sync::OnceLock::new();

#[cfg(target_os = "macos")]
unsafe extern "C-unwind" fn init_counted_visible(
    this: *mut objc2::runtime::AnyObject,
    cmd: objc2::runtime::Sel,
    frame: Rect,
    configuration: *mut objc2::runtime::AnyObject,
) -> *mut objc2::runtime::AnyObject {
    use objc2::runtime::{Bool, Imp};
    use objc2::{msg_send, sel};
    let setter = sel!(_setBackgroundTextExtractionEnabled:);
    // SAFETY: a configuration handed to the initializer is a live
    // WKWebViewConfiguration; the setter is sent only when it answers to it.
    unsafe {
        if !configuration.is_null() && msg_send![configuration, respondsToSelector: setter] {
            let _: () = msg_send![configuration, _setBackgroundTextExtractionEnabled: Bool::YES];
        } else {
            eprintln!("qa-ipc-bench: WebKit has no _setBackgroundTextExtractionEnabled:; the page stays hidden");
        }
        let original = *ORIGINAL_INIT_WITH_FRAME
            .get()
            .expect("installed before the method was swapped");
        let original = std::mem::transmute::<Imp, InitWithFrame>(original);
        original(this, cmd, frame, configuration)
    }
}

/// Every save panel of this process answered at once and never presented.
///
/// A table export, a whole-database export and Save As each ask the shell for a
/// save panel (`crate::file_dialog`, through tauri-plugin-dialog and rfd), and a
/// panel is a window on screen. The bench replaces the panel's modal run, not
/// the command: `-[NSSavePanel runModal]` and
/// `-[NSSavePanel beginSheetModalForWindow:completionHandler:]` answer Save at
/// once, and `-[NSSavePanel URL]` answers the run's `saveDir` joined with the
/// name the panel was given (the one the shell pre-filled), as a user pressing
/// Save in that folder would. So the export command runs as shipped: its
/// destination refusal, the sidecar's out-of-band write and the atomic move,
/// or `save_file_as`'s atomic write. With no `saveDir` the panel answers
/// Cancel. An open panel (NSOpenPanel inherits these three methods and
/// overrides none of them, measured on macOS 27.2.1) always answers Cancel: the
/// run's import source is granted in `setup` instead.
///
/// The panel itself is still created and configured, so its cost (and the hop
/// to the main thread rfd makes for it) stays inside the timed export, as it is
/// in the app; only the time a person spends in it is not.
///
/// SECURITY / swizzle: as `count_hidden_view_as_visible`, an Objective-C method
/// swizzle in a build that cannot be a release (`compile_error!` above), put in
/// place once on the main thread before any panel exists. It only answers a
/// panel the shell itself asked for; the page gains nothing it can call, and
/// the export destination is still the shell's own decision, never the page's.
/// rfd restores the window that was key when the panel was built
/// (`makeKeyAndOrderFront`, its FocusManager), which would put the hidden main
/// window on screen; a hidden window is never key, and should one ever be,
/// the process exits before the panel can be dropped rather than show it.
#[cfg(target_os = "macos")]
fn answer_save_panels(save_dir: Option<PathBuf>) {
    use objc2::runtime::{AnyClass, Imp, Sel};
    use objc2::sel;
    let _ = SAVE_DIR.set(save_dir);
    let Some(class) = AnyClass::get(c"NSSavePanel") else {
        eprintln!("qa-ipc-bench: no NSSavePanel class; a save panel would be presented");
        std::process::exit(70);
    };
    // SAFETY: each replacement has its method's own signature and is entered
    // only through it: runModal (self, _cmd) -> NSInteger;
    // beginSheetModalForWindow:completionHandler: (self, _cmd, id, block) -> void;
    // URL (self, _cmd) -> id.
    let replacements: [(Sel, Imp); 3] = unsafe {
        [
            (sel!(runModal), std::mem::transmute::<RunModal, Imp>(run_modal_answered)),
            (
                sel!(beginSheetModalForWindow:completionHandler:),
                std::mem::transmute::<BeginSheet, Imp>(begin_sheet_answered),
            ),
            (sel!(URL), std::mem::transmute::<PanelUrl, Imp>(url_answered)),
        ]
    };
    for (selector, replacement) in replacements {
        let Some(method) = class.instance_method(selector) else {
            eprintln!("qa-ipc-bench: NSSavePanel has no {selector:?}; a save panel would be presented");
            std::process::exit(70);
        };
        // SAFETY: see above; installed before any panel exists.
        unsafe { method.set_implementation(replacement) };
    }
    eprintln!("qa-ipc-bench: save panels answer at once into the run's folder; open panels cancel");
}

#[cfg(target_os = "macos")]
static SAVE_DIR: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();

/// NSModalResponseOK and NSModalResponseCancel.
#[cfg(target_os = "macos")]
const MODAL_OK: isize = 1;
#[cfg(target_os = "macos")]
const MODAL_CANCEL: isize = 0;

#[cfg(target_os = "macos")]
type RunModal =
    unsafe extern "C-unwind" fn(*mut objc2::runtime::AnyObject, objc2::runtime::Sel) -> isize;
#[cfg(target_os = "macos")]
type BeginSheet = unsafe extern "C-unwind" fn(
    *mut objc2::runtime::AnyObject,
    objc2::runtime::Sel,
    *mut objc2::runtime::AnyObject,
    *mut BlockLiteral,
);
#[cfg(target_os = "macos")]
type PanelUrl = unsafe extern "C-unwind" fn(
    *mut objc2::runtime::AnyObject,
    objc2::runtime::Sel,
) -> *mut objc2::runtime::AnyObject;

/// The head of an Objective-C block (the Blocks ABI): `invoke` takes the block
/// itself, then the block's arguments.
#[cfg(target_os = "macos")]
#[repr(C)]
struct BlockLiteral {
    isa: *const std::ffi::c_void,
    flags: std::ffi::c_int,
    reserved: std::ffi::c_int,
    invoke: unsafe extern "C" fn(*mut BlockLiteral, isize),
    descriptor: *const std::ffi::c_void,
}

/// Save with a configured folder, Cancel otherwise; Cancel for an open panel.
#[cfg(target_os = "macos")]
unsafe fn panel_answer(panel: *mut objc2::runtime::AnyObject) -> isize {
    use objc2::runtime::{AnyObject, Bool};
    use objc2::{class, msg_send};
    // SAFETY: `panel` is the live panel the method was sent to; NSApplication
    // exists by the time the shell asks for a panel.
    unsafe {
        let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
        let key: *mut AnyObject = msg_send![app, keyWindow];
        if !key.is_null() {
            // rfd orders the window that was key back to front when the panel
            // goes: a window on screen. Fail the run instead.
            eprintln!("qa-ipc-bench: a save panel was asked for while a window is key; exiting rather than show it");
            std::process::exit(70);
        }
        let open: Bool = msg_send![panel, isKindOfClass: class!(NSOpenPanel)];
        if open.as_bool() {
            eprintln!("qa-ipc-bench: an open panel was cancelled (the bench answers save panels only)");
            return MODAL_CANCEL;
        }
    }
    if matches!(SAVE_DIR.get(), Some(Some(_))) {
        MODAL_OK
    } else {
        eprintln!("qa-ipc-bench: a save panel was cancelled: the run names no saveDir");
        MODAL_CANCEL
    }
}

#[cfg(target_os = "macos")]
unsafe extern "C-unwind" fn run_modal_answered(
    this: *mut objc2::runtime::AnyObject,
    _cmd: objc2::runtime::Sel,
) -> isize {
    // SAFETY: entered only as -[NSSavePanel runModal] on a live panel.
    unsafe { panel_answer(this) }
}

#[cfg(target_os = "macos")]
unsafe extern "C-unwind" fn begin_sheet_answered(
    this: *mut objc2::runtime::AnyObject,
    _cmd: objc2::runtime::Sel,
    _window: *mut objc2::runtime::AnyObject,
    handler: *mut BlockLiteral,
) {
    // SAFETY: entered only as -[NSSavePanel beginSheetModalForWindow:
    // completionHandler:]; `handler` is the caller's live completion block,
    // `void (^)(NSModalResponse)`, called once, on this (the main) thread, as
    // AppKit would call it when the sheet ends.
    unsafe {
        let answer = panel_answer(this);
        if !handler.is_null() {
            ((*handler).invoke)(handler, answer);
        }
    }
}

#[cfg(target_os = "macos")]
unsafe extern "C-unwind" fn url_answered(
    this: *mut objc2::runtime::AnyObject,
    _cmd: objc2::runtime::Sel,
) -> *mut objc2::runtime::AnyObject {
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};
    let Some(Some(dir)) = SAVE_DIR.get() else {
        return std::ptr::null_mut();
    };
    // SAFETY: `this` is a live panel; its name field is an NSString whose UTF-8
    // buffer lives as long as the string, which is read before anything else.
    unsafe {
        let field: *mut AnyObject = msg_send![this, nameFieldStringValue];
        let name = if field.is_null() {
            String::new()
        } else {
            let utf8: *const std::ffi::c_char = msg_send![field, UTF8String];
            if utf8.is_null() {
                String::new()
            } else {
                std::ffi::CStr::from_ptr(utf8).to_string_lossy().into_owned()
            }
        };
        // A name, never a path: what the shell pre-filled, as a file in the folder.
        let name = Path::new(&name)
            .file_name()
            .map(|n| n.to_owned())
            .unwrap_or_else(|| "export".into());
        let path = dir.join(name);
        let Ok(text) = std::ffi::CString::new(path.to_string_lossy().into_owned()) else {
            return std::ptr::null_mut();
        };
        let string: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: text.as_ptr()];
        msg_send![class!(NSURL), fileURLWithPath: string]
    }
}

/// The web process behind the main window, on stderr once the page has
/// reported (its main frame's process exists by then): the runner samples its
/// threads' priorities with `ps -M`. `_webProcessIdentifier` is private WebKit
/// SPI, sent only when the view answers to it (see `count_hidden_view_as_visible`).
#[cfg(target_os = "macos")]
fn log_web_process(app: &AppHandle) {
    use objc2::runtime::AnyObject;
    use objc2::{msg_send, sel};
    let Some(window) = app.get_webview_window(crate::MAIN_WINDOW_LABEL) else {
        return;
    };
    // Dispatched to the main thread; this does not wait for it.
    let reached = window.with_webview(|platform| unsafe {
        let webview = platform.inner() as *mut AnyObject;
        if msg_send![webview, respondsToSelector: sel!(_webProcessIdentifier)] {
            let pid: i32 = msg_send![webview, _webProcessIdentifier];
            eprintln!("qa-ipc-bench: webcontent pid {pid}");
        }
    });
    if let Err(e) = reached {
        eprintln!("qa-ipc-bench: could not reach the webview for its process: {e}");
    }
}

#[cfg(target_os = "macos")]
static WEB_PROCESS_LOGGED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// One line of the run's report. `done` ends the process after the line is on
/// disk: by direct exit, never through a close or quit path, which would ask
/// about the edits a run leaves pending (a dialog is a window on screen). The
/// sidecars are stopped first, as `finish_app_exit` does.
#[tauri::command]
pub(crate) async fn qa_ipc_bench_report(
    app: AppHandle,
    line: String,
    done: bool,
) -> Result<(), String> {
    let path = app.state::<Bench>().run.join("report.jsonl");
    #[cfg(target_os = "macos")]
    if !WEB_PROCESS_LOGGED.swap(true, std::sync::atomic::Ordering::Relaxed) {
        log_web_process(&app);
    }
    crate::blocking(move || {
        let bench = app.state::<Bench>();
        let _one_at_a_time = bench.report.lock().unwrap();
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .map_err(|e| format!("{}: {e}", path.display()))?;
        // One write of the whole line, never a write per formatted piece.
        let mut record = line.replace('\n', " ");
        record.push('\n');
        // No fsync: the runner reads the file on this machine, and a process
        // that ends still leaves its write in the page cache. A full sync per
        // line (F_FULLFSYNC on macOS) is a disk flush beside every timed call.
        file.write_all(record.as_bytes())
            .map_err(|e| e.to_string())?;
        if done {
            crate::close_all_sidecars(&app);
            std::process::exit(0);
        }
        Ok(())
    })
    .await
}

/// Stands in while the embedded assets move into the overlay.
struct NoAssets;

impl<R: Runtime> tauri::Assets<R> for NoAssets {
    fn get(&self, _key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        None
    }
    fn iter(&self) -> Box<AssetsIter<'_>> {
        Box::new(std::iter::empty())
    }
    fn csp_hashes(&self, _html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        Box::new(std::iter::empty())
    }
}

/// The embedded viewer, plus `/qa-ipc-bench-<name>` read from disk at request
/// time: `config.json` from the run's directory, anything else from the shared
/// assets. Names are one plain component, so nothing outside those two
/// directories is reachable.
struct Overlay<R: Runtime> {
    embedded: Box<dyn tauri::Assets<R>>,
    run: PathBuf,
    assets: PathBuf,
}

impl<R: Runtime> Overlay<R> {
    fn bench_file(&self, key: &AssetKey) -> Option<PathBuf> {
        let name = key.as_ref().strip_prefix(ASSET_PREFIX)?;
        let plain = !name.is_empty()
            && !name.starts_with('.')
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
        if !plain {
            return None;
        }
        let dir: &Path = if name == "config.json" {
            &self.run
        } else {
            &self.assets
        };
        Some(dir.join(name))
    }
}

impl<R: Runtime> tauri::Assets<R> for Overlay<R> {
    fn setup(&self, app: &tauri::App<R>) {
        self.embedded.setup(app)
    }
    fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        match self.bench_file(key) {
            Some(path) => std::fs::read(path).ok().map(Cow::Owned),
            None => self.embedded.get(key),
        }
    }
    fn iter(&self) -> Box<AssetsIter<'_>> {
        self.embedded.iter()
    }
    fn csp_hashes(&self, html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        self.embedded.csp_hashes(html_path)
    }
}
