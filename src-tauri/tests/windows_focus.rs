//! The copy gate's focus test on Windows (`clipboard.rs`, `win_clipboard.rs`
//! `window_focused`). Opens two windows on the desktop and clicks into each:
//! run it alone, in a desktop session no one is using, with
//! `cargo test --test windows_focus -- --ignored`.
#![cfg(windows)]

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use sqlite_explorer_desktop_lib::copy_window_focused;
use tauri::{WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEINPUT,
};
use windows_sys::Win32::UI::WindowsAndMessaging::SetCursorPos;

/// A left click at the middle of `window`'s page, as the user's: Windows puts
/// a window in front for input, never for a program that asks from behind,
/// and the click puts the keyboard focus in the page (WebView2's window).
fn click_into(window: &WebviewWindow) {
    let at = window.inner_position().expect("its position");
    let size = window.inner_size().expect("its size");
    let (x, y) = (at.x + size.width as i32 / 2, at.y + size.height as i32 / 2);
    let button = |flags| INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 { mi: MOUSEINPUT { dx: 0, dy: 0, mouseData: 0, dwFlags: flags, time: 0, dwExtraInfo: 0 } },
    };
    let inputs = [button(MOUSEEVENTF_LEFTDOWN), button(MOUSEEVENTF_LEFTUP)];
    // SAFETY: plain calls with values that live through them.
    unsafe {
        SetCursorPos(x, y);
        std::thread::sleep(Duration::from_millis(100));
        SendInput(inputs.len() as u32, inputs.as_ptr(), std::mem::size_of::<INPUT>() as i32);
    }
}

/// `check` read until it answers `wanted` or five seconds pass; the last answer.
fn settle(wanted: bool, check: impl Fn() -> bool) -> bool {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let answer = check();
        if answer == wanted || Instant::now() >= deadline {
            return answer;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// A window whose WebView2 holds the keyboard focus is the foreground window,
/// and tao reports it unfocused then (its top-level window gave the focus to
/// WebView2's own window). The gate reads it focused, and unfocused once
/// another window is in front.
#[test]
#[ignore = "opens windows on the desktop"]
fn a_window_whose_webview_has_the_keyboard_focus_is_focused() {
    let mut context = tauri::generate_context!();
    // No window of the app's own: the test opens its two.
    context.config_mut().app.windows.clear();
    let app = tauri::Builder::default().any_thread().build(context).expect("the app");
    let handle = app.handle().clone();
    let found: Arc<Mutex<Vec<String>>> = Arc::default();
    let failures = found.clone();
    std::thread::spawn(move || {
        let failed = |what: String| failures.lock().unwrap().push(what);
        let open = |label: &str| {
            let blank = WebviewUrl::External("about:blank".parse().expect("a URL"));
            let window = WebviewWindowBuilder::new(&handle, label, blank).focused(true).build().expect("a window");
            std::thread::sleep(Duration::from_millis(1500));
            click_into(&window);
            window
        };
        let focused = |window: &WebviewWindow| copy_window_focused(&window.as_ref().window()).expect("an answer");
        let first = open("focus-first");
        if !settle(true, || focused(&first)) {
            failed(format!("the window in front, its page focused, read unfocused (tao: {:?})", first.is_focused()));
        }
        eprintln!("first in front: gate {}, tao {:?}", focused(&first), first.is_focused());
        // Control: another window in front.
        let second = open("focus-second");
        if !settle(true, || focused(&second)) {
            failed("the second window in front read unfocused".to_string());
        }
        if settle(false, || focused(&first)) {
            failed("the first window read focused behind the second".to_string());
        }
        eprintln!("second in front: gate first {} second {}", focused(&first), focused(&second));
        handle.exit(0);
    });
    app.run_return(|_, _| {});
    let found = found.lock().unwrap();
    assert!(found.is_empty(), "{found:?}");
}
