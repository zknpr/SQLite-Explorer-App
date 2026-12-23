//! The Windows clipboard for `clipboard.rs`: the copy's HTML added as CF_HTML
//! beside the CF_UNICODETEXT the page's write put there.

use windows_sys::Win32::Foundation::{GlobalFree, HANDLE, HWND};
use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, GetClipboardData, GetClipboardOwner, GetClipboardSequenceNumber, OpenClipboard,
    RegisterClipboardFormatW, SetClipboardData,
};
use windows_sys::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE};
use windows_sys::Win32::System::SystemInformation::GetTickCount;
use windows_sys::Win32::System::Threading::Sleep;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
use windows_sys::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};

use std::sync::Mutex;
use std::time::Instant;

use super::{report, take_last_input, LastInput, ADDED, CHANGED, ERR_NO_INPUT, OTHER_TEXT};

/// `CF_UNICODETEXT` (WinUser.h).
const CF_UNICODETEXT: u32 = 13;
const ANOTHER_OWNER: &str = "added nothing: a window of another program owns the clipboard";
const NO_BROWSER: &str = "added nothing: this app's WebView2 browser process is not known";

/// The process ids of this app's WebView2 browser processes, which write a
/// page's copy to the clipboard: one is recorded as each webview is ready
/// (`track_browser`).
static BROWSERS: Mutex<Vec<u32>> = Mutex::new(Vec::new());

/// Records the WebView2 browser process of `webview`, whose window owns the
/// clipboard after its page writes a copy.
pub(crate) fn track_browser<R: tauri::Runtime>(webview: &tauri::Webview<R>) {
    let label = webview.label().to_string();
    let asked = webview.with_webview(move |platform| {
        let mut pid = 0_u32;
        // SAFETY: COM calls on this webview's own controller, on the main thread
        // where with_webview runs them; the call writes the id it is given.
        let got = unsafe { platform.controller().CoreWebView2().and_then(|core| core.BrowserProcessId(&mut pid)) };
        match got {
            Ok(()) if pid != 0 => {
                let mut browsers = BROWSERS.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                if !browsers.contains(&pid) {
                    browsers.push(pid);
                }
            }
            Ok(()) => eprintln!("write_copy: window {label}: WebView2 gave no browser process id"),
            Err(e) => eprintln!("write_copy: window {label}: no WebView2 browser process id: {e}"),
        }
    });
    if let Err(e) = asked {
        eprintln!("write_copy: could not ask a webview for its WebView2 browser process: {e}");
    }
}

/// The clipboard as the page's write left it: its sequence number and the
/// window that owns it, read when the copy arrives.
#[derive(Clone, Copy, Debug)]
pub(super) struct Mark {
    sequence: u32,
    owner: isize,
}

/// The input the last copy ticket was issued on (`take_input`).
static TAKEN_INPUT: Mutex<Option<u32>> = Mutex::new(None);

/// Uses up the system's last input: any key, button or pointer move
/// (`GetLastInputInfo`). WebView2 takes its input in its browser process, where
/// this process sees none of it, and Windows tells only of the last.
pub(super) fn take_input(_window: &tauri::Window) -> Result<(), String> {
    let mut info = LASTINPUTINFO { cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
    // SAFETY: fills the structure it is given, whose size it is told.
    if unsafe { GetLastInputInfo(&mut info) } == 0 {
        return Err(ERR_NO_INPUT.to_string());
    }
    // SAFETY: takes nothing. Both are the one millisecond tick count, which wraps
    // every 49.7 days, as the difference does.
    let now = unsafe { GetTickCount() };
    let input = LastInput { seconds: f64::from(now.wrapping_sub(info.dwTime)) / 1000.0, at: info.dwTime };
    take_last_input(&input, &mut TAKEN_INPUT.lock().unwrap_or_else(std::sync::PoisonError::into_inner))
}

/// Whether `window` is the foreground window. Not tao's focus: WebView2's own
/// window takes the keyboard focus from the top-level window while the page has
/// it, and tao then reports the window unfocused (measured on WebView2 158).
pub(crate) fn window_focused(window: &tauri::Window) -> tauri::Result<bool> {
    let hwnd = window.hwnd()?.0 as HWND;
    // SAFETY: takes nothing; null when no window is in the foreground.
    Ok(unsafe { GetForegroundWindow() } == hwnd)
}

/// The clipboard's sequence number and owner window. Main thread.
pub(super) fn change_mark() -> Result<Mark, String> {
    // SAFETY: takes nothing; 0 when the window station gives none.
    let sequence = unsafe { GetClipboardSequenceNumber() };
    if sequence == 0 {
        return Err("ERR_COPY_REFUSED: the clipboard has no sequence number".to_string());
    }
    // SAFETY: takes nothing; null when no window owns the clipboard.
    let owner = unsafe { GetClipboardOwner() } as isize;
    Ok(Mark { sequence, owner })
}

/// The copy's HTML added to the clipboard as CF_HTML. Main thread.
pub(super) fn add_html(window: &tauri::Window, mark: Mark, text: Vec<u8>, html: String, started: Instant) {
    let added = (|| {
        let text = String::from_utf8(text).map_err(|_| "the text is not UTF-8".to_string())?;
        // Built before the clipboard is opened, which holds every other program off it.
        let page = super::cf_html(&html);
        drop(html);
        let hwnd = window.hwnd().map_err(|e| format!("the window has no handle: {e}"))?.0 as HWND;
        let browsers = BROWSERS.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone();
        if browsers.is_empty() {
            return Ok(NO_BROWSER);
        }
        add_html_to(hwnd, mark, &browsers, &text, page.as_bytes())
    })();
    report(added, started);
}

/// Under one OpenClipboard, so no program writes between the checks and the
/// add: while the sequence number and the owner window are still `mark`'s, the
/// owner is a window of one of `writers` (the processes that write a page's
/// copy: this app's WebView2 browser processes) and the text is `text`
/// (`holds_windows_text`), `page` goes on as "HTML Format" beside it, with no
/// EmptyClipboard, which would take the text with it. The sequence number and
/// the owner are the window station's own state; the owner is what ties the
/// write to this app, since another program's write makes its own window (or
/// none) the owner.
pub(super) fn add_html_to(
    hwnd: HWND,
    mark: Mark,
    writers: &[u32],
    text: &str,
    page: &[u8],
) -> Result<&'static str, String> {
    let format = html_format()?;
    let _open = Opened::clipboard(hwnd)?;
    // SAFETY: both take nothing; the clipboard is open, so neither changes
    // until it is closed.
    let (sequence, owner) = unsafe { (GetClipboardSequenceNumber(), GetClipboardOwner()) };
    if sequence != mark.sequence || owner as isize != mark.owner {
        return Ok(CHANGED);
    }
    if !writers.contains(&process_of(owner)) {
        return Ok(ANOTHER_OWNER);
    }
    if !holds_text(text) {
        return Ok(OTHER_TEXT);
    }
    set(format, &[page, &[0]])?;
    Ok(ADDED)
}

/// The process a window belongs to; 0 for none.
fn process_of(window: HWND) -> u32 {
    if window.is_null() {
        return 0;
    }
    let mut pid = 0_u32;
    // SAFETY: writes the id it is given; 0 when the window is gone.
    unsafe { GetWindowThreadProcessId(window, &mut pid) };
    pid
}

/// The registered "HTML Format".
fn html_format() -> Result<u32, String> {
    let name: Vec<u16> = "HTML Format".encode_utf16().chain([0]).collect();
    // SAFETY: a NUL-terminated UTF-16 name.
    match unsafe { RegisterClipboardFormatW(name.as_ptr()) } {
        0 => Err(format!("could not register HTML Format: {}", std::io::Error::last_os_error())),
        format => Ok(format),
    }
}

/// The clipboard, open for one window until dropped. Another program may hold
/// it for a moment: tried five times, 5 ms apart.
struct Opened;

impl Opened {
    fn clipboard(hwnd: HWND) -> Result<Self, String> {
        for attempt in 0..5 {
            if attempt > 0 {
                // SAFETY: takes a duration in milliseconds.
                unsafe { Sleep(5) };
            }
            // SAFETY: a window of this process.
            if unsafe { OpenClipboard(hwnd) } != 0 {
                return Ok(Opened);
            }
        }
        Err(format!("could not open the clipboard: {}", std::io::Error::last_os_error()))
    }
}

impl Drop for Opened {
    fn drop(&mut self) {
        // SAFETY: closes the clipboard this value opened.
        unsafe { CloseClipboard() };
    }
}

/// Whether the open clipboard's CF_UNICODETEXT is `text`.
fn holds_text(text: &str) -> bool {
    // SAFETY: the clipboard is open; the handle stays the clipboard's.
    let handle = unsafe { GetClipboardData(CF_UNICODETEXT) };
    if handle.is_null() {
        return false;
    }
    // SAFETY: a global memory handle the clipboard gave, locked while it is read
    // and read within the size it reports.
    unsafe {
        let units = GlobalLock(handle).cast::<u16>();
        if units.is_null() {
            return false;
        }
        let held = std::slice::from_raw_parts(units.cast_const(), GlobalSize(handle) / 2);
        let same = super::holds_windows_text(held, text);
        GlobalUnlock(handle);
        same
    }
}

/// Puts `parts`, one after another, on the open clipboard as `format`, which
/// then owns the memory.
fn set(format: u32, parts: &[&[u8]]) -> Result<(), String> {
    let size: usize = parts.iter().map(|part| part.len()).sum();
    // SAFETY: allocates a movable block, fills it within the size allocated and
    // unlocks it; the clipboard owns it once SetClipboardData takes it, and it is
    // freed here otherwise.
    unsafe {
        let memory: HANDLE = GlobalAlloc(GMEM_MOVEABLE, size);
        if memory.is_null() {
            return Err("there is no memory for the HTML".to_string());
        }
        let mut target = GlobalLock(memory).cast::<u8>();
        if target.is_null() {
            GlobalFree(memory);
            return Err("the HTML's memory could not be locked".to_string());
        }
        for part in parts {
            std::ptr::copy_nonoverlapping(part.as_ptr(), target, part.len());
            target = target.add(part.len());
        }
        GlobalUnlock(memory);
        if SetClipboardData(format, memory).is_null() {
            let error = std::io::Error::last_os_error();
            GlobalFree(memory);
            return Err(format!("the clipboard refused the HTML: {error}"));
        }
    }
    Ok(())
}

/// The add on the system clipboard, which this test writes: run with --ignored,
/// on a machine whose clipboard nobody needs meanwhile.
#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::System::DataExchange::{EmptyClipboard, GetClipboardOwner, IsClipboardFormatAvailable};
    use windows_sys::Win32::UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow, HWND_MESSAGE};

    /// A message-only window to open the clipboard with.
    struct Owner(HWND);

    impl Owner {
        fn new() -> Self {
            let class: Vec<u16> = "STATIC".encode_utf16().chain([0]).collect();
            // SAFETY: a message-only window of a system class, destroyed on drop.
            let hwnd = unsafe {
                CreateWindowExW(
                    0,
                    class.as_ptr(),
                    std::ptr::null(),
                    0,
                    0,
                    0,
                    0,
                    0,
                    HWND_MESSAGE,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null(),
                )
            };
            assert!(!hwnd.is_null(), "a window: {}", std::io::Error::last_os_error());
            Owner(hwnd)
        }
    }

    impl Drop for Owner {
        fn drop(&mut self) {
            // SAFETY: the window this value made.
            unsafe { DestroyWindow(self.0) };
        }
    }

    /// The clipboard, open for `owner`, however long another thread holds it.
    fn open(owner: &Owner) -> Opened {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            match Opened::clipboard(owner.0) {
                Ok(open) => return open,
                Err(error) => assert!(std::time::Instant::now() < deadline, "{error}"),
            }
        }
    }

    /// Empties the clipboard and puts `text` on it as CF_UNICODETEXT, as a
    /// program's write does; answers the sequence number after it.
    fn write_text(owner: &Owner, text: &str) -> Mark {
        {
            let _open = open(owner);
            // SAFETY: the clipboard is open.
            assert_ne!(unsafe { EmptyClipboard() }, 0);
            set(CF_UNICODETEXT, &[&utf16_bytes(text)]).expect("the text");
        }
        change_mark().expect("a sequence number")
    }

    /// `text` as UTF-16LE with its NUL.
    fn utf16_bytes(text: &str) -> Vec<u8> {
        text.encode_utf16().chain([0]).flat_map(u16::to_le_bytes).collect()
    }

    fn read(owner: &Owner, format: u32) -> Option<Vec<u8>> {
        let _open = open(owner);
        read_open(format)
    }

    /// The open clipboard's data for `format`.
    fn read_open(format: u32) -> Option<Vec<u8>> {
        // SAFETY: the clipboard is open; the memory is read within its size.
        unsafe {
            let handle = GetClipboardData(format);
            if handle.is_null() {
                return None;
            }
            let at = GlobalLock(handle).cast::<u8>();
            let bytes = std::slice::from_raw_parts(at.cast_const(), GlobalSize(handle)).to_vec();
            GlobalUnlock(handle);
            Some(bytes)
        }
    }

    #[test]
    #[ignore = "writes the system clipboard"]
    fn live_the_html_goes_beside_the_text_while_the_clipboard_still_holds_the_copy() {
        let owner = Owner::new();
        let format = html_format().unwrap();
        let page = super::super::cf_html("<table><tr><td>=1+1</td></tr></table>");

        // The page's write, then the add.
        let this = [std::process::id()];
        let mark = write_text(&owner, "=1+1\r\nx");
        assert_eq!(add_html_to(owner.0, mark, &this, "=1+1\nx", page.as_bytes()), Ok(ADDED));
        let html = read(&owner, format).expect("HTML Format");
        assert_eq!(&html[..page.len() + 1], [page.as_bytes(), &[0]].concat().as_slice());
        let text = read(&owner, CF_UNICODETEXT).expect("the text stays");
        let wrote = utf16_bytes("=1+1\r\nx");
        assert_eq!(&text[..wrote.len()], wrote.as_slice());

        // Another write between the page's and the add, even of the same text:
        // nothing is added.
        for other in ["something else", "=1+1\r\nx"] {
            let mark = write_text(&owner, "=1+1\r\nx");
            write_text(&owner, other);
            assert_eq!(add_html_to(owner.0, mark, &this, "=1+1\nx", page.as_bytes()), Ok(CHANGED), "{other}");
            assert_eq!(read(&owner, format), None, "{other}");
        }

        // The clipboard holds other text than the copy's.
        let mark = write_text(&owner, "=1+2");
        assert_eq!(add_html_to(owner.0, mark, &this, "=1+1", page.as_bytes()), Ok(OTHER_TEXT));
        assert_eq!(read(&owner, format), None);

        // The copy's own text, from a window of a process that does not write
        // a page's copy: nothing is added.
        let mark = write_text(&owner, "=1+1\r\nx");
        assert_eq!(add_html_to(owner.0, mark, &[std::process::id() ^ 1], "=1+1\nx", page.as_bytes()), Ok(ANOTHER_OWNER));
        assert_eq!(read(&owner, format), None);
    }
    /// Set for the process the race test starts as the other program.
    const OTHER_PROGRAM: &str = "SQLX_CLIPBOARD_OTHER_PROGRAM";

    /// The other program of `live_no_write_lands_between_the_check_and_the_add`,
    /// run in a process of its own: writes the clipboard as fast as it can until
    /// its input closes (two minutes at most), and counts the writes of its own
    /// it finds HTML beside when it next takes the clipboard. Does nothing unless
    /// the race test starts it.
    #[test]
    #[ignore = "the other program of the race test"]
    fn live_other_program_writing_the_clipboard() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;

        if std::env::var_os(OTHER_PROGRAM).is_none() {
            return;
        }
        let stop = Arc::new(AtomicBool::new(false));
        {
            let stop = stop.clone();
            std::thread::spawn(move || {
                let _ = std::io::Read::read(&mut std::io::stdin(), &mut [0_u8; 1]);
                stop.store(true, Ordering::Relaxed);
            });
        }
        let owner = Owner::new();
        let format = html_format().unwrap();
        let text = utf16_bytes("something else");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(120);
        let (mut writes, mut html_beside_its_text) = (0_u64, 0_u64);
        while !stop.load(Ordering::Relaxed) && std::time::Instant::now() < deadline {
            // Takes the clipboard the moment it is free.
            // SAFETY: a window of this thread.
            if unsafe { OpenClipboard(owner.0) } == 0 {
                std::hint::spin_loop();
                continue;
            }
            let open = Opened;
            // This program emptied the clipboard last, so what is there is its
            // write; HTML there was added to it.
            // SAFETY: the clipboard is open.
            if unsafe { GetClipboardOwner() } == owner.0 && unsafe { IsClipboardFormatAvailable(format) } != 0 {
                html_beside_its_text += 1;
            }
            // SAFETY: the clipboard is open.
            assert_ne!(unsafe { EmptyClipboard() }, 0);
            set(CF_UNICODETEXT, &[&text]).expect("the text");
            drop(open);
            writes += 1;
            std::thread::yield_now();
        }
        println!("{OTHER_PROGRAM} {writes} {html_beside_its_text}");
    }

    /// Another program writes the clipboard as fast as it can while copies are
    /// written and their HTML added. The check and the add are under one
    /// OpenClipboard, so no write lands between them: the HTML is never added to
    /// the other program's write.
    #[test]
    #[ignore = "writes the system clipboard"]
    fn live_no_write_lands_between_the_check_and_the_add() {
        /// The other program, killed however the test ends.
        struct Other(Option<std::process::Child>);
        impl Drop for Other {
            fn drop(&mut self) {
                if let Some(child) = self.0.as_mut() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }
        }

        let format = html_format().unwrap();
        let page = super::super::cf_html("<table><tr><td>=1+1</td></tr></table>");
        let name = concat!(module_path!(), "::live_other_program_writing_the_clipboard");
        let name = &name[name.find("::").expect("a crate prefix") + 2..];
        let mut other = Other(Some(
            std::process::Command::new(std::env::current_exe().expect("this test binary"))
                .args(["--ignored", "--exact", name, "--nocapture", "--test-threads", "1"])
                .env(OTHER_PROGRAM, "1")
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null())
                .spawn()
                .expect("the other program"),
        ));
        // Until it writes. A window station nothing has written since it was
        // made has no sequence number yet (change_mark refuses it), and its
        // first write gives it one.
        let sequence = || change_mark().map(|mark| mark.sequence).ok();
        let start = sequence();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        while sequence() == start {
            assert!(std::time::Instant::now() < deadline, "the other program never wrote");
            std::thread::yield_now();
        }

        let owner = Owner::new();
        let this = [std::process::id()];
        let (mut added, mut changed, mut another_owner, mut other_text, mut busy, mut beside_its_write) = (0, 0, 0, 0, 0, 0);
        for _ in 0..2_000 {
            let mark = write_text(&owner, "=1+1\r\nx");
            match add_html_to(owner.0, mark, &this, "=1+1\nx", page.as_bytes()) {
                Ok(ADDED) => added += 1,
                Ok(CHANGED) => changed += 1,
                // Its write landed between this write and the mark.
                Ok(ANOTHER_OWNER) => another_owner += 1,
                Ok(OTHER_TEXT) => other_text += 1,
                Ok(outcome) => panic!("{outcome}"),
                // The other program held the clipboard through every try.
                Err(_) => busy += 1,
            }
            let _open = open(&owner);
            // SAFETY: the clipboard is open.
            if unsafe { IsClipboardFormatAvailable(format) } != 0 && unsafe { GetClipboardOwner() } != owner.0 {
                beside_its_write += 1;
            }
            drop(_open);
            std::thread::yield_now();
        }
        let mut child = other.0.take().expect("the other program");
        drop(child.stdin.take());
        let output = child.wait_with_output().expect("the other program ends");
        let stdout = String::from_utf8_lossy(&output.stdout);
        // libtest writes the test's name on the line its output starts on.
        let line = stdout.lines().find_map(|line| line.split_once(OTHER_PROGRAM)).map(|(_, counts)| counts).expect("its counts");
        let counts: Vec<u64> = line.split_whitespace().map(|n| n.parse().expect("a count")).collect();
        let (writes, html_beside_its_text) = (counts[0], counts[1]);
        eprintln!("{added} added, {changed} changed, {another_owner} another owner, {other_text} other text, {busy} busy; {writes} other writes, {html_beside_its_text} of them found with HTML, {beside_its_write} HTML found beside one");
        assert_eq!(html_beside_its_text + beside_its_write, 0, "HTML added to another program's write");
        assert!(added > 0 && changed > 0 && writes > 0, "the writes raced: {added} added, {changed} changed, {writes} other writes");
    }
}
