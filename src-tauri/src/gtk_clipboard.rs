//! The GTK clipboard for `clipboard.rs`: the copy's HTML served as text/html
//! beside every target the page's write offered.
//!
//! GTK 3 cannot add a target to the data another owner serves, and WebKitGTK's
//! write is that owner. So, while this process still owns the clipboard, no later
//! copy has come and its UTF8_STRING is the copy's text, the shell serves every
//! target the clipboard offers again, with text/html beside them: the text ones
//! from the copy's text, held once, through the call WebKitGTK answers them with
//! (gtk_selection_data_set_text), and any other as the bytes read from it.

use std::cell::RefCell;
use std::panic::{self, AssertUnwindSafe};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use gtk::gdk;
use gtk::glib::translate::ToGlibPtr;
use gtk::prelude::*;

use super::{report, Presses, ADDED, CHANGED, OTHER_TEXT};

/// Targets GTK answers itself for every owner, never served by one.
const GTK_TARGETS: [&str; 7] =
    ["TARGETS", "TIMESTAMP", "MULTIPLE", "SAVE_TARGETS", "DELETE", "INSERT_SELECTION", "INSERT_PROPERTY"];
const HTML_TARGET: &str = "text/html";
const ANOTHER_OWNER: &str = "added nothing: another program owns the clipboard";

thread_local! {
    /// The keys and mouse buttons each window's webview received pressed or
    /// released, by window label. Main thread: GTK delivers the events there, and
    /// the gate reads them there.
    static PRESSES: RefCell<Presses<String>> = const { RefCell::new(Presses::new()) };
}

/// The copies taken so far: a copy's HTML is added only while no later copy has
/// come (`change_mark`).
static COPIES: AtomicU64 = AtomicU64::new(0);

/// Records the presses and releases `webview` receives, for the gate. Called
/// as each webview is ready.
pub(crate) fn track_input<R: tauri::Runtime>(webview: &tauri::Webview<R>) {
    let label = webview.window().label().to_string();
    let reached = webview.with_webview(move |platform| {
        follow_input(&platform.inner().upcast::<gtk::Widget>(), label);
    });
    if let Err(e) = reached {
        eprintln!("could not reach webview {} to follow its input for copies: {e}", webview.label());
    }
}

/// Connects to `widget`'s key and button presses and releases, recording each
/// for `label`; every event goes on to the widget as before.
fn follow_input(widget: &gtk::Widget, label: String) {
    fn note(label: &str) -> gtk::glib::Propagation {
        PRESSES.with(|presses| presses.borrow_mut().note(label.to_string(), Instant::now()));
        gtk::glib::Propagation::Proceed
    }
    let (down, up, key_down, key_up) = (label.clone(), label.clone(), label.clone(), label);
    widget.connect_button_press_event(move |_, _| note(&down));
    widget.connect_button_release_event(move |_, _| note(&up));
    widget.connect_key_press_event(move |_, _| note(&key_down));
    widget.connect_key_release_event(move |_, _| note(&key_up));
}

/// Uses up a key or mouse button `window`'s webview received pressed or released.
pub(super) fn take_input(window: &tauri::Window) -> Result<(), String> {
    PRESSES.with(|presses| presses.borrow_mut().take(&window.label().to_string(), Instant::now()))
}

/// Whether `window` has focus.
pub(super) fn window_focused(window: &tauri::Window) -> tauri::Result<bool> {
    window.is_focused()
}

/// This copy's number. GTK 3 keeps no change count: another program's write is
/// told by the owner instead (`add_html`).
pub(super) fn change_mark() -> Result<u64, String> {
    Ok(COPIES.fetch_add(1, Ordering::SeqCst) + 1)
}

/// One target to serve again.
struct Served {
    target: String,
    /// As the owner served it; none for a text target, which the copy's text answers.
    data: Option<(gdk::Atom, i32, Vec<u8>)>,
}

/// What becomes of an add, told once.
type Done = Box<dyn FnOnce(Result<&'static str, String>)>;

/// The copy whose HTML is to be added.
struct Copy {
    mark: u64,
    text: String,
    /// Whether the clipboard's UTF8_STRING is `text` (`fetch`).
    text_held: bool,
    html: String,
    done: Done,
}

/// Asks the clipboard for its targets, then for its text and the bytes of each
/// target that is not text, then serves them again with the HTML (`serve`).
/// Main thread; GTK answers there later.
pub(super) fn add_html(_window: &tauri::Window, mark: u64, text: Vec<u8>, html: String, started: Instant) {
    add_html_then(mark, text, html, Box::new(move |outcome| report(outcome, started)));
}

/// `add_html`, telling `done` what became of it.
fn add_html_then(mark: u64, mut text: Vec<u8>, html: String, done: Done) {
    // WebKitGTK serves its text to the first NUL (gtk_selection_data_set_text
    // with length -1).
    if let Some(nul) = text.iter().position(|&byte| byte == 0) {
        text.truncate(nul);
    }
    let text = match String::from_utf8(text) {
        Ok(text) => text,
        Err(e) => return done(Err(format!("the copy's text is not UTF-8: {e}"))),
    };
    let copy = Copy { mark, text, text_held: false, html, done };
    let clipboard = gtk::Clipboard::get(&gdk::SELECTION_CLIPBOARD);
    clipboard.request_contents(&gdk::Atom::intern("TARGETS"), move |clipboard, data| {
        guarded(|| {
            let targets: Vec<String> = data
                .targets()
                .unwrap_or_default()
                .into_iter()
                .map(|atom| atom.name().to_string())
                .filter(|name| !GTK_TARGETS.contains(&name.as_str()) && name != HTML_TARGET)
                // `fetch` takes them from the end: served again in the owner's order.
                .rev()
                .collect();
            fetch(clipboard, targets, Vec::new(), copy);
        });
    });
}

/// Fetches the next of `targets` into `served`; with none left, serves them. Of
/// the text targets only UTF8_STRING is asked for, to compare it with the copy's
/// text: the others are the same text again.
fn fetch(clipboard: &gtk::Clipboard, mut targets: Vec<String>, mut served: Vec<Served>, mut copy: Copy) {
    let Some(target) = targets.pop() else {
        serve(clipboard, served, copy);
        return;
    };
    let atom = gdk::Atom::intern(&target);
    let is_text = gtk::targets_include_text(&[atom]);
    if is_text && target != "UTF8_STRING" {
        served.push(Served { target, data: None });
        return fetch(clipboard, targets, served, copy);
    }
    clipboard.request_contents(&atom, move |clipboard, data| {
        guarded(|| {
            // A target the owner answers nothing for is not offered again.
            if data.length() >= 0 {
                if is_text {
                    copy.text_held = data.data() == copy.text.as_bytes();
                }
                let data = (!is_text).then(|| (data.data_type(), data.format(), data.data()));
                served.push(Served { target, data });
            }
            fetch(clipboard, targets, served, copy);
        });
    });
}

/// Serves `served` and the HTML on the clipboard, while this process still owns
/// it (WebKitGTK's write, in this process), no later copy has come, and its
/// UTF8_STRING is the copy's text.
fn serve(clipboard: &gtk::Clipboard, served: Vec<Served>, copy: Copy) {
    let Copy { mark, text, text_held, html, done } = copy;
    if COPIES.load(Ordering::SeqCst) != mark {
        return done(Ok(CHANGED));
    }
    if !owned_here() {
        return done(Ok(ANOTHER_OWNER));
    }
    if !text_held {
        return done(Ok(OTHER_TEXT));
    }
    let html_info = served.len() as u32;
    let mut entries: Vec<gtk::TargetEntry> = served
        .iter()
        .zip(0u32..)
        .map(|(one, info)| gtk::TargetEntry::new(&one.target, gtk::TargetFlags::empty(), info))
        .collect();
    entries.push(gtk::TargetEntry::new(HTML_TARGET, gtk::TargetFlags::empty(), html_info));
    let wrote = clipboard.set_with_data(&entries, move |_, data, info| {
        guarded(|| match served.get(info as usize) {
            Some(Served { data: Some((kind, format, bytes)), .. }) => data.set(kind, *format, bytes),
            // False where GTK cannot write the text as this target: it is then
            // answered with nothing, as WebKitGTK's own write answers it.
            Some(Served { data: None, .. }) => {
                data.set_text(&text);
            }
            None => data.set(&data.target(), 8, html.as_bytes()),
        });
    });
    if !wrote {
        return done(Err("the clipboard refused the copy's HTML".to_string()));
    }
    // As WebKitGTK does after its own write: a clipboard manager may keep every
    // target once the app quits.
    // SAFETY: the clipboard this process now owns; NULL and 0: all targets.
    unsafe { gtk::ffi::gtk_clipboard_set_can_store(clipboard.to_glib_none().0, std::ptr::null(), 0) };
    done(Ok(ADDED));
}

/// Whether a window of this process owns the CLIPBOARD selection. GDK answers
/// another client's window too, as a foreign one (measured on X11).
fn owned_here() -> bool {
    gdk::selection_owner_get(&gdk::SELECTION_CLIPBOARD).is_some_and(|owner| owner.window_type() != gdk::WindowType::Foreign)
}

/// Runs `body`, a GTK callback's, with any panic caught there: it would
/// otherwise unwind into GTK's C frames and end the app with every unsaved edit.
fn guarded(body: impl FnOnce()) {
    if panic::catch_unwind(AssertUnwindSafe(body)).is_err() {
        eprintln!("write_copy: the clipboard callback failed");
    }
}

/// The add on the X display's CLIPBOARD, which this test writes: run with
/// --ignored, in a desktop session (DISPLAY) with xclip, on a machine whose
/// clipboard nobody needs meanwhile.
#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::io::Write;
    use std::process::{Command, Stdio};
    use std::rc::Rc;
    use std::time::Duration;

    const HTML: &str = "<meta charset=\"utf-8\"><table><tr><td>=1+1</td></tr></table>";

    /// Runs the main loop until \`ready\` or five seconds.
    fn until(ready: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !ready() && Instant::now() < deadline {
            while gtk::events_pending() {
                gtk::main_iteration();
            }
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    fn add(mark: u64, text: &str) -> Result<&'static str, String> {
        let outcome = Rc::new(RefCell::new(None));
        let seen = outcome.clone();
        add_html_then(mark, text.as_bytes().to_vec(), HTML.to_string(), Box::new(move |done| *seen.borrow_mut() = Some(done)));
        until(|| outcome.borrow().is_some());
        let told = outcome.borrow_mut().take();
        told.expect("the add told what became of it")
    }

    fn targets(clipboard: &gtk::Clipboard) -> Vec<String> {
        clipboard.wait_for_targets().unwrap_or_default().into_iter().map(|atom| atom.name().to_string()).collect()
    }

    /// Every target the owner serves but the HTML, each with its type, format and bytes.
    fn contents(clipboard: &gtk::Clipboard) -> Vec<String> {
        targets(clipboard)
            .into_iter()
            .filter(|target| !GTK_TARGETS.contains(&target.as_str()) && target != HTML_TARGET)
            .map(|target| match clipboard.wait_for_contents(&gdk::Atom::intern(&target)) {
                Some(data) => format!("{target}: {} {} {:?}", data.data_type().name(), data.format(), data.data()),
                None => format!("{target}: nothing"),
            })
            .collect()
    }

    #[test]
    #[ignore = "writes the display's CLIPBOARD; needs a desktop session and xclip"]
    fn live_the_html_is_served_only_while_this_process_still_holds_the_copy() {
        gtk::init().expect("a display");
        let clipboard = gtk::Clipboard::get(&gdk::SELECTION_CLIPBOARD);

        // This process writes the copy's text, as WebKitGTK does, then the add:
        // every target as it was, and text/html beside them.
        clipboard.set_text("=1+1");
        until(owned_here);
        assert!(owned_here());
        let before = targets(&clipboard);
        let mark = change_mark().unwrap();
        assert_eq!(add(mark, "=1+1"), Ok(ADDED));
        let mut after = targets(&clipboard);
        assert!(after.contains(&HTML_TARGET.to_string()), "{after:?}");
        after.retain(|target| target != HTML_TARGET);
        assert_eq!(after, before);
        let html = clipboard.wait_for_contents(&gdk::Atom::intern(HTML_TARGET)).expect("the HTML");
        assert_eq!(html.data(), HTML.as_bytes());
        assert_eq!(clipboard.wait_for_text().as_deref(), Some("=1+1"));

        // The text targets are served from the copy's text: the same bytes in
        // each, for text its encodings and line endings change.
        let text = "=1+1\t\u{e9}\n\u{20ac} \u{1f600}\r\nend";
        clipboard.set_text(text);
        let before = contents(&clipboard);
        assert!(before.contains(&format!("UTF8_STRING: UTF8_STRING 8 {:?}", text.as_bytes())), "{before:?}");
        let mark = change_mark().unwrap();
        assert_eq!(add(mark, text), Ok(ADDED));
        assert_eq!(contents(&clipboard), before);

        // A later copy came first.
        clipboard.set_text("=1+1");
        let mark = change_mark().unwrap();
        change_mark().unwrap();
        assert_eq!(add(mark, "=1+1"), Ok(CHANGED));
        assert!(!targets(&clipboard).contains(&HTML_TARGET.to_string()));

        // Other text than the copy's.
        clipboard.set_text("=1+2");
        let mark = change_mark().unwrap();
        assert_eq!(add(mark, "=1+1"), Ok(OTHER_TEXT));
        assert!(!targets(&clipboard).contains(&HTML_TARGET.to_string()));

        // Another program writes, the same text even, between this process's
        // write and the add: nothing is added to its data.
        clipboard.set_text("=1+1");
        let mark = change_mark().unwrap();
        let mut other = Command::new("xclip")
            .args(["-selection", "clipboard", "-i", "-quiet"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("xclip");
        other.stdin.take().expect("its input").write_all(b"=1+1").expect("written");
        until(|| !owned_here());
        assert!(!owned_here(), "xclip owns the clipboard");
        let outcome = add(mark, "=1+1");
        let served = targets(&clipboard);
        let _ = other.kill();
        let _ = other.wait();
        assert_eq!(outcome, Ok(ANOTHER_OWNER));
        assert!(!served.contains(&HTML_TARGET.to_string()), "{served:?}");
    }
}
