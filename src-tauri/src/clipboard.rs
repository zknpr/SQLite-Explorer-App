//! A grid copy's HTML on the clipboard, added by the shell beside the text the
//! page wrote.
//!
//! A copy whose cells a spreadsheet could misread goes on the clipboard in two
//! flavors: the text, unchanged, and an HTML table whose risky cells carry a
//! text mark, so Excel and LibreOffice paste them as text. A page that writes
//! HTML itself in WKWebView (`DataTransfer.setData('text/html')`, `ClipboardItem`)
//! goes through WebKit's markup sanitizer, whose cost grows with the HTML. So the
//! page writes the text alone (`navigator.clipboard.writeText`), and then sends
//! the shell the copy's cells and marks (`write_copy`, bridge `writeCopy`). The
//! shell builds the HTML and adds it to what the page's write put on the
//! clipboard while the clipboard still holds that write: its change count is the
//! one it had when the command arrived (macOS `changeCount`; Windows
//! `GetClipboardSequenceNumber` and the owner window, which must belong to this
//! app's WebView2 browser process; Linux: this process still owns the clipboard
//! and no later copy has come), and its text is the copy's text. Otherwise
//! another write came after it, or the write was not this app's, and the shell
//! adds nothing.
//!
//! The page sends cells, never markup. The shell builds the HTML from them with
//! the page's own rule (`CopyBody::html`; the page's builder is `cellsHtml` in
//! viewer/core/ui/modules/clipboard.js, and tests/fixtures/copy-html.json holds
//! the two to the same bytes), so a page cannot put an image, a link or a script
//! on the clipboard, and what it adds renders the text already there.
//!
//! The gate runs as the copy starts, not when its body arrives: at the copy
//! key's keydown, before any of the copy's work, the page asks for a ticket
//! (`copy_ticket`, bridge `copyTicket`), and the shell issues the window one
//! (`copy_gate`, `take_input`) when the window has focus (Windows: it is the
//! foreground window, `GetForegroundWindow`, since tao reports it unfocused
//! while its WebView2 holds the keyboard focus); the user pressed or released a
//! key or a mouse button at most a second ago (macOS the presses and releases
//! AppKit delivered to that window, which a local event monitor notes,
//! `install_input_monitor`; Linux the presses and releases the window's
//! WebKitWebView received; Windows `GetLastInputInfo`, any input, a pointer
//! moved included); and no earlier ticket was issued on that same input. Copies
//! queued behind a busy page ask late and together: on macOS and Linux each
//! takes the window's oldest press no other took (`Presses`); Windows tells only
//! of the last input, which gives one ticket. A
//! window holds one ticket, the last issued, by its number; `write_copy`
//! redeems it (`redeem_ticket`): the number the page was given, from the
//! calling window, once, within `TICKET_LIFETIME` of its issue, while the window
//! still has focus. So the time the copy's own work takes, however long, does
//! not count against the user's input, and a copy still needs input the user
//! has just made. The command answers once the ticket and the body are
//! accepted, before it looks at the clipboard: its answer says nothing about
//! what the clipboard holds. A page can
//! write the clipboard without this command: wry does not set
//! `javaScriptCanAccessClipboard`, so it writes within a user gesture, and then
//! any text it likes.
//!
//! The body, little-endian:
//!
//! - "SXCP", then the version, a u32: 1.
//! - rows and columns, two u32s: each at least 1, at most 16,777,216 cells.
//! - each cell's length in UTF-16 code units, a u32 a cell, row-major.
//! - the marks: ceil(cells / 8) bytes, bit `i & 7` of byte `i >> 3` set when cell
//!   `i` needs the text mark; the bits past the last cell are 0.
//! - the rest: the copy's text as UTF-8, exactly what the page wrote as text: the
//!   cells row-major, a tab between two cells of a row and a line break between
//!   two rows. A cell may hold tabs and line breaks of its own; the lengths say
//!   where it ends.
//!
//! At most 256 MiB in all. Anything else is refused, and so is a copy whose
//! HTML would pass 1 GiB (a space at the end of a cell is 44 bytes of HTML).

// The parser, the HTML and the gate run where a platform module adds the HTML
// (and in every test build).
#![cfg_attr(not(any(target_os = "macos", windows, target_os = "linux")), allow(dead_code))]

use std::time::Instant;

use tauri::AppHandle;

/// The body's first four bytes.
const MAGIC: &[u8; 4] = b"SXCP";
/// The one version this shell reads.
const VERSION: u32 = 1;
/// The header: the magic, the version, rows and columns.
const HEADER_BYTES: usize = 16;
/// The most cells one copy may carry.
const MAX_COPY_CELLS: u64 = 16_777_216;
/// The largest body the command reads.
const MAX_COPY_BODY: usize = 256 * 1024 * 1024;
/// The largest HTML the shell builds for one copy. A cell's line break is 41
/// bytes of HTML, so a body within its own bound could otherwise ask for
/// gigabytes, and the main thread copies the HTML once more for the clipboard.
const MAX_COPY_HTML: usize = 1024 * 1024 * 1024;
/// How long after a key or a mouse button was last pressed or released a copy
/// ticket may still be issued: room for the page's request after a key press,
/// and short enough that a copy needs input the user has just made.
const GESTURE_SECONDS: f64 = 1.0;
/// The most presses and releases a window's list keeps (`Presses`): a held
/// key repeats at some thirty a second.
#[cfg(any(target_os = "macos", target_os = "linux", test))]
const KEPT_PRESSES: usize = 32;
/// How long a copy ticket stays redeemable: a copy whose own work (the page's
/// text, its write and its body) takes up to this long still gets its HTML.
const TICKET_LIFETIME: std::time::Duration = std::time::Duration::from_secs(30);
/// The request header that carries the ticket's number (bridge.js writeCopy).
const TICKET_HEADER: &str = "x-copy-ticket";

/// The page's markup, byte for byte (viewer/core/ui/modules/clipboard.js).
const HTML_HEAD: &str = r#"<meta charset="utf-8"><table>"#;
const HTML_TAIL: &str = "</table>";
const ROW_START: &str = "<tr>";
const ROW_END: &str = "</tr>";
/// A cell that needs the text mark: Excel reads it from mso-number-format,
/// LibreOffice from sdnum. One backslash before the @.
const TEXT_CELL: &str = r#"<td style="mso-number-format:'\@'" sdnum="1033;0;@">"#;
const PLAIN_CELL: &str = "<td>";
const CELL_END: &str = "</td>";
/// A line break kept inside its cell.
const LINE_BREAK: &str = r#"<br style="mso-data-placement:same-cell">"#;
/// A run of spaces HTML would collapse or trim, as Office marks one, and a run
/// of tabs, kept as written.
const SPACES_START: &str = r#"<span style="mso-spacerun:yes">"#;
const NBSP: &str = "&nbsp;";
const TABS_START: &str = r#"<span style="white-space:pre">"#;
const TAB: &str = "&#9;";
const SPAN_END: &str = "</span>";

const ERR_NOT_FOCUSED: &str = "ERR_COPY_REFUSED: the copy's HTML was not added: its window does not have focus";
const ERR_NO_INPUT: &str =
    "ERR_COPY_REFUSED: the copy's HTML was not added: it did not follow the user's input";
const ERR_SAME_INPUT: &str =
    "ERR_COPY_REFUSED: the copy's HTML was not added: the input it follows already made a copy";
const ERR_NO_TICKET: &str =
    "ERR_COPY_REFUSED: the copy's HTML was not added: its window holds no ticket for it";
const ERR_TICKET_EXPIRED: &str = "ERR_COPY_REFUSED: the copy's HTML was not added: its ticket expired";

/// What became of a copy's HTML, on stderr (`report`): never its content.
const ADDED: &str = "added the copy's HTML";
const CHANGED: &str = "added nothing: the clipboard changed after the copy";
const OTHER_TEXT: &str = "added nothing: the clipboard holds other text";

/// A body refusal, as the page sees it.
fn refused(why: &str) -> String {
    format!("ERR_COPY_BODY: the copy's HTML was not added: {why}")
}

/// One line on stderr for each copy's add, with how long after the request it
/// came.
fn report(outcome: Result<&str, String>, started: Instant) {
    let after = started.elapsed().as_secs_f64() * 1000.0;
    match outcome {
        Ok(outcome) => eprintln!("write_copy: {outcome} ({after:.1} ms after the request)"),
        Err(e) => eprintln!("write_copy: the copy's HTML was not added: {e} ({after:.1} ms after the request)"),
    }
}

/// The system's last input, as Windows reports it.
#[cfg(any(windows, test))]
struct LastInput {
    /// Seconds since it.
    seconds: f64,
    /// The tick it came at: two readings of one input give the same.
    at: u32,
}

/// Adds a grid copy's HTML to what the page's own write of its text put on the
/// clipboard (elsewhere than macOS, Windows and Linux it answers false and reads
/// nothing).
///
/// True once the ticket and the body are accepted: the HTML is then added if
/// the clipboard still holds the page's write, which the answer does not wait
/// for. False where the shell has no clipboard route, and the page then writes
/// the copy itself; an error when the ticket or the body refused the copy.
#[tauri::command]
pub(crate) async fn write_copy(
    app: AppHandle,
    window: tauri::Window,
    request: tauri::ipc::Request<'_>,
) -> Result<bool, String> {
    write_copy_here(app, window, request).await
}

#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
async fn write_copy_here(
    _app: AppHandle,
    _window: tauri::Window,
    _request: tauri::ipc::Request<'_>,
) -> Result<bool, String> {
    Ok(false)
}

/// Issues the calling window a copy ticket, the gate of a copy about to be made
/// (see the module's comment): its number once issued; null where the shell
/// has no clipboard route; an error when the gate refuses.
#[tauri::command]
pub(crate) async fn copy_ticket(app: AppHandle, window: tauri::Window) -> Result<Option<u64>, String> {
    copy_ticket_here(app, window).await
}

#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
async fn copy_ticket_here(_app: AppHandle, _window: tauri::Window) -> Result<Option<u64>, String> {
    Ok(None)
}

#[cfg(any(target_os = "macos", windows, target_os = "linux"))]
async fn copy_ticket_here(app: AppHandle, window: tauri::Window) -> Result<Option<u64>, String> {
    on_main_thread(&app, move || {
        let focused = platform::window_focused(&window).map_err(|e| {
            format!("ERR_COPY_REFUSED: could not tell whether the window has focus: {e}")
        })?;
        copy_gate(focused, || platform::take_input(&window))?;
        let mut tickets = TICKETS.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        Ok(Some(issue_ticket(&mut tickets, window.label(), Instant::now())))
    })
    .await
}

#[cfg(any(target_os = "macos", windows, target_os = "linux"))]
async fn write_copy_here(
    app: AppHandle,
    window: tauri::Window,
    request: tauri::ipc::Request<'_>,
) -> Result<bool, String> {
    let started = Instant::now();
    // The ticket comes first, before the body is read: this window's own, the
    // one its page was given, once. The clipboard's change mark is read with
    // it, which the add then holds to.
    let ticket = request
        .headers()
        .get(TICKET_HEADER)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .ok_or_else(|| ERR_NO_TICKET.to_string())?;
    let asking = window.clone();
    let mark = on_main_thread(&app, move || {
        let mut tickets = TICKETS.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        redeem_ticket(&mut tickets, asking.label(), ticket, Instant::now())?;
        drop(tickets);
        let focused = platform::window_focused(&asking).map_err(|e| {
            format!("ERR_COPY_REFUSED: could not tell whether the window has focus: {e}")
        })?;
        if !focused {
            return Err(ERR_NOT_FOCUSED.to_string());
        }
        platform::change_mark()
    })
    .await?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(refused("expected a raw byte body"));
    };
    if bytes.len() > MAX_COPY_BODY {
        return Err(refused("the body is larger than 256 MiB"));
    }
    // Owned to cross onto the blocking pool, since `ipc::Request` only lends it
    // (as in save_database). The parse and the HTML are CPU work over up to
    // 256 MiB, which belongs on neither the main thread nor a runtime worker.
    let bytes = bytes.clone();
    let (text, html) = crate::blocking(move || {
        let (text_at, html) = {
            let copy = CopyBody::parse(&bytes)?;
            (copy.text_at, copy.html()?)
        };
        let mut text = bytes;
        text.drain(..text_at);
        Ok((text, html))
    })
    .await?;
    // Answered now, before the clipboard is looked at: whether the HTML is added
    // depends on what the clipboard holds, which the page is not told.
    let main = app.clone();
    tauri::async_runtime::spawn(async move {
        let added = on_main_thread(&main, move || {
            // Whether the window still has focus is not asked: the user may be
            // in the spreadsheet by now, about to paste. The mark, read when
            // the ticket was redeemed, and the text tie the add to this copy.
            platform::add_html(&window, mark, text, html, started);
            Ok(())
        })
        .await;
        if let Err(e) = added {
            report(Err(e), started);
        }
    });
    Ok(true)
}

/// A window's copy ticket: its number and when it was issued.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Ticket {
    number: u64,
    issued: Instant,
}

/// The ticket each window holds, by window label (`copy_ticket`).
static TICKETS: std::sync::Mutex<std::collections::BTreeMap<String, Ticket>> =
    std::sync::Mutex::new(std::collections::BTreeMap::new());

/// Issues `window` a ticket, in place of the one it held, and answers its number.
/// Numbers are never reused, so a page holding an earlier copy's number cannot
/// redeem a later copy's ticket. Tickets past their lifetime go, whichever
/// window held them.
fn issue_ticket(tickets: &mut std::collections::BTreeMap<String, Ticket>, window: &str, now: Instant) -> u64 {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let number = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    tickets.retain(|_, ticket| now.saturating_duration_since(ticket.issued) <= TICKET_LIFETIME);
    tickets.insert(window.to_owned(), Ticket { number, issued: now });
    number
}

/// Takes `window`'s ticket when it is `number` and still within its lifetime.
/// Another number (an earlier copy's, another window's) leaves the window's
/// ticket where it is, for the copy it was issued to.
fn redeem_ticket(
    tickets: &mut std::collections::BTreeMap<String, Ticket>,
    window: &str,
    number: u64,
    now: Instant,
) -> Result<(), String> {
    match tickets.get(window) {
        Some(ticket) if ticket.number == number => {
            let ticket = tickets.remove(window).expect("just found");
            if now.saturating_duration_since(ticket.issued) > TICKET_LIFETIME {
                return Err(ERR_TICKET_EXPIRED.to_string());
            }
            Ok(())
        }
        _ => Err(ERR_NO_TICKET.to_string()),
    }
}

/// Runs `body` on the main thread and awaits its answer, so no thread waits.
/// The window and clipboard calls belong there, and tauri's window getters
/// answer there without a round trip through the event loop.
#[cfg(any(target_os = "macos", windows, target_os = "linux"))]
async fn on_main_thread<T: Send + 'static>(
    app: &AppHandle,
    body: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    use std::panic::{self, AssertUnwindSafe};
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        // A panic here would unwind into the event loop and end the app with
        // every unsaved edit in it. The copy is refused instead.
        let answer = panic::catch_unwind(AssertUnwindSafe(body)).unwrap_or_else(|_| {
            Err("ERR_COPY_REFUSED: the clipboard call failed on the main thread".to_string())
        });
        // The receiver is gone only when the command itself was dropped (its
        // window closed), and then no one is waiting for the answer.
        let _ = tx.send(answer);
    })
    .map_err(|e| format!("ERR_COPY_REFUSED: could not reach the main thread: {e}"))?;
    rx.await
        .map_err(|_| "ERR_COPY_REFUSED: the main thread dropped the copy".to_string())?
}

/// Whether a copy ticket may be issued: its window has focus, and an input the
/// user has just made is there to issue it on (`take_input`: the platform's,
/// asked second, so a window without focus uses up none).
///
/// One ticket an input: a ticket is redeemed once, so the shell compares the
/// clipboard's text with a copy's at most once for each press or release of the
/// user's.
fn copy_gate(focused: bool, take_input: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
    if !focused {
        return Err(ERR_NOT_FOCUSED.to_string());
    }
    take_input()
}

/// Whether an input this old may still open the gate. NaN may not.
fn fresh(seconds_since_input: f64) -> bool {
    seconds_since_input <= GESTURE_SECONDS
}

/// The keys and mouse buttons each window `K` received pressed or released in
/// the last second, oldest first, each with whether a ticket was issued on it.
/// More than the last is kept because copies queued behind a busy page ask for
/// their tickets late and together, and each has a press of its own.
#[cfg(any(target_os = "macos", target_os = "linux", test))]
struct Presses<K>(std::collections::BTreeMap<K, std::collections::VecDeque<(Instant, bool)>>);

#[cfg(any(target_os = "macos", target_os = "linux", test))]
impl<K: Ord> Presses<K> {
    const fn new() -> Self {
        Presses(std::collections::BTreeMap::new())
    }

    /// Notes a press or release `window` received at `now`, in place of its
    /// oldest when it holds `KEPT_PRESSES`. Presses past the gate's second go,
    /// whichever window had them, since none can open it.
    fn note(&mut self, window: K, now: Instant) {
        self.0.retain(|_, presses| {
            presses.retain(|(at, _)| fresh(now.saturating_duration_since(*at).as_secs_f64()));
            !presses.is_empty()
        });
        let presses = self.0.entry(window).or_default();
        if presses.len() == KEPT_PRESSES {
            presses.pop_front();
        }
        presses.push_back((now, false));
    }

    /// Uses up `window`'s oldest press of the last second that no ticket was
    /// issued on.
    fn take(&mut self, window: &K, now: Instant) -> Result<(), String> {
        let mut refusal = ERR_NO_INPUT;
        for (at, used) in self.0.get_mut(window).into_iter().flatten() {
            if !fresh(now.saturating_duration_since(*at).as_secs_f64()) {
                continue;
            }
            if !std::mem::replace(used, true) {
                return Ok(());
            }
            refusal = ERR_SAME_INPUT;
        }
        Err(refusal.to_string())
    }
}

/// Uses up the one input Windows tells of, the system's last: refused when it
/// is no longer fresh, or is the one the last ticket was issued on (`taken`).
#[cfg(any(windows, test))]
fn take_last_input(input: &LastInput, taken: &mut Option<u32>) -> Result<(), String> {
    if !fresh(input.seconds) {
        return Err(ERR_NO_INPUT.to_string());
    }
    if *taken == Some(input.at) {
        return Err(ERR_SAME_INPUT.to_string());
    }
    *taken = Some(input.at);
    Ok(())
}

/// A checked copy body. Every cell has been walked once (`parse`), so the text
/// splits into exactly rows x columns cells with the separators between them.
struct CopyBody<'a> {
    columns: usize,
    /// Each cell's length in UTF-16 code units, 4 bytes a cell.
    lengths: &'a [u8],
    marks: &'a [u8],
    text: &'a str,
    /// Where the text starts in the body.
    text_at: usize,
    /// The HTML's exact length in bytes.
    html_len: usize,
}

impl<'a> CopyBody<'a> {
    fn parse(body: &'a [u8]) -> Result<Self, String> {
        Self::parse_within(body, MAX_COPY_HTML)
    }

    fn parse_within(body: &'a [u8], max_html: usize) -> Result<Self, String> {
        if body.len() > MAX_COPY_BODY {
            return Err(refused("the body is larger than 256 MiB"));
        }
        let word = |at: usize| {
            body.get(at..at + 4)
                .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
                .ok_or_else(|| refused("the body ends inside its header"))
        };
        if body.get(..4).is_some_and(|magic| magic != MAGIC) {
            return Err(refused("the body is not a copy"));
        }
        if word(4)? != VERSION {
            return Err(refused("the body's version is not 1"));
        }
        let (rows, columns) = (word(8)?, word(12)?);
        if rows == 0 || columns == 0 {
            return Err(refused("a copy has at least one row and one column"));
        }
        // u32 x u32 always fits a u64.
        let cells = u64::from(rows) * u64::from(columns);
        if cells > MAX_COPY_CELLS {
            return Err(refused("the copy has more than 16,777,216 cells"));
        }
        let too_large = || refused("the copy is too large");
        let cells = usize::try_from(cells).map_err(|_| too_large())?;
        let lengths_end = cells
            .checked_mul(4)
            .and_then(|bytes| bytes.checked_add(HEADER_BYTES))
            .ok_or_else(too_large)?;
        let marks_end = lengths_end.checked_add(cells.div_ceil(8)).ok_or_else(too_large)?;
        let lengths = body
            .get(HEADER_BYTES..lengths_end)
            .ok_or_else(|| refused("the body ends inside the cell lengths"))?;
        let marks = body
            .get(lengths_end..marks_end)
            .ok_or_else(|| refused("the body ends inside the marks"))?;
        let spare = cells % 8;
        if spare != 0 && marks.last().is_some_and(|&last| last >> spare != 0) {
            return Err(refused("a mark is set past the last cell"));
        }
        let text = body
            .get(marks_end..)
            .and_then(|text| std::str::from_utf8(text).ok())
            .ok_or_else(|| refused("the text is not UTF-8"))?;
        let mut copy = CopyBody {
            columns: usize::try_from(columns).map_err(|_| too_large())?,
            lengths,
            marks,
            text,
            text_at: marks_end,
            html_len: 0,
        };
        // Walks every cell, which checks the lengths and the separators, and
        // counts the HTML the write pass will build.
        let mut count = Count(0);
        copy.build(&mut count)?;
        if count.0 > max_html {
            return Err(refused("its HTML would be larger than 1 GiB"));
        }
        copy.html_len = count.0;
        Ok(copy)
    }

    /// The copy's text, as it goes on the pasteboard.
    #[cfg(test)]
    fn text(&self) -> &'a str {
        self.text
    }

    /// The copy's HTML table, byte for byte what the page's `cellsHtml` writes, in
    /// one allocation of its exact size.
    fn html(&self) -> Result<String, String> {
        let mut html = String::new();
        html.try_reserve_exact(self.html_len)
            .map_err(|_| refused("there is no memory for its HTML"))?;
        self.build(&mut html)?;
        if html.len() != self.html_len {
            return Err(refused("its HTML did not come out at the length it was counted at"));
        }
        Ok(html)
    }

    /// The page's `cellsHtml` over the cells.
    fn build<S: Sink>(&self, out: &mut S) -> Result<(), String> {
        let columns = self.columns;
        out.put(HTML_HEAD);
        self.walk(|column, text, marked| {
            if column == 0 {
                out.put(ROW_START);
            }
            out.put(if marked { TEXT_CELL } else { PLAIN_CELL });
            cell_html(text, out);
            out.put(CELL_END);
            if column + 1 == columns {
                out.put(ROW_END);
            }
        })?;
        out.put(HTML_TAIL);
        Ok(())
    }

    /// Hands `visit` each cell in row-major order, with its column and its mark,
    /// and refuses a body whose lengths and separators do not split the text into
    /// exactly its cells.
    fn walk(&self, mut visit: impl FnMut(usize, &'a str, bool)) -> Result<(), String> {
        let text = self.text.as_bytes();
        let cells = self.lengths.len() / 4;
        let mut at = 0usize;
        for (index, length) in self.lengths.as_chunks::<4>().0.iter().enumerate() {
            let units = u32::from_le_bytes(*length);
            let end = advance_utf16(text, at, units)?;
            let cell = self
                .text
                .get(at..end)
                .ok_or_else(|| refused("a cell's length ends inside a character"))?;
            let column = index % self.columns;
            let marked = self
                .marks
                .get(index >> 3)
                .is_some_and(|byte| (byte >> (index & 7)) & 1 == 1);
            visit(column, cell, marked);
            at = end;
            if index + 1 == cells {
                break;
            }
            let (separator, missing) = if column + 1 < self.columns {
                (b'\t', "a cell is not followed by a tab")
            } else {
                (b'\n', "a row is not followed by a line break")
            };
            match text.get(at) {
                Some(&byte) if byte == separator => at += 1,
                Some(_) => return Err(refused(missing)),
                None => return Err(refused("the text ends before the last cell")),
            }
        }
        if at != text.len() {
            return Err(refused("text is left over after the last cell"));
        }
        Ok(())
    }

    /// The cells and their marks, row by row.
    #[cfg(test)]
    fn cells(&self) -> Result<CellsAndMarks, String> {
        let (mut cells, mut marks) = (Vec::new(), Vec::new());
        self.walk(|column, text, marked| {
            if column == 0 {
                cells.push(Vec::new());
                marks.push(Vec::new());
            }
            if let (Some(row), Some(row_marks)) = (cells.last_mut(), marks.last_mut()) {
                row.push(text.to_string());
                row_marks.push(marked);
            }
        })?;
        Ok((cells, marks))
    }
}

/// A copy's cells and marks, row by row (tests).
#[cfg(test)]
type CellsAndMarks = (Vec<Vec<String>>, Vec<Vec<bool>>);

/// The byte offset `units` UTF-16 code units past `start` in valid UTF-8 text,
/// `start` on a character boundary. Refused when the text ends first, or when the
/// count ends between the two halves of a character outside the BMP.
fn advance_utf16(text: &[u8], start: usize, units: u32) -> Result<usize, String> {
    let units = units as usize;
    // ASCII is one byte a unit: most cells end here.
    if let Some(run) = text.get(start..start.saturating_add(units)) {
        if run.is_ascii() {
            return Ok(start + units);
        }
    }
    let mut at = start;
    let mut left = units;
    while left > 0 {
        let Some(&lead) = text.get(at) else {
            return Err(refused("the text ends before the last cell"));
        };
        // The text is valid UTF-8 and `at` a boundary, so `lead` starts a character.
        let (bytes, width) = match lead {
            0x00..=0x7F => (1, 1),
            0xC0..=0xDF => (2, 1),
            0xE0..=0xEF => (3, 1),
            _ => (4, 2),
        };
        if width > left {
            return Err(refused("a cell's length ends inside a character"));
        }
        left -= width;
        at += bytes;
    }
    Ok(at)
}

/// Where the HTML goes: counted first, to size the one allocation, then written.
trait Sink {
    fn put(&mut self, piece: &str);
}

struct Count(usize);

impl Sink for Count {
    fn put(&mut self, piece: &str) {
        self.0 = self.0.saturating_add(piece.len());
    }
}

impl Sink for String {
    fn put(&mut self, piece: &str) {
        self.push_str(piece);
    }
}

/// The page's `cellHtml`: the cell split into lines at CRLF, CR or LF, each line
/// as `line_html` writes it, joined by the in-cell line break.
fn cell_html<S: Sink>(text: &str, out: &mut S) {
    let bytes = text.as_bytes();
    let mut start = 0;
    loop {
        let end = bytes[start..]
            .iter()
            .position(|&b| b == b'\r' || b == b'\n')
            .map_or(bytes.len(), |offset| start + offset);
        line_html(&text[start..end], out);
        if end == bytes.len() {
            return;
        }
        out.put(LINE_BREAK);
        start = if bytes[end] == b'\r' && bytes.get(end + 1) == Some(&b'\n') {
            end + 2
        } else {
            end + 1
        };
    }
}

/// One line of a cell: & < > " escaped, a run of tabs as one &#9; a tab in
/// their span, and a run of spaces as one &nbsp; a space in theirs where the
/// page's `/ {2,}|^ +| +$/g` matches it: two or more spaces, or a run at the
/// start or the end of the line. Every byte it looks at is ASCII, so the slices
/// between them are whole characters.
fn line_html<S: Sink>(line: &str, out: &mut S) {
    let bytes = line.as_bytes();
    let mut copied = 0;
    let mut at = 0;
    while at < bytes.len() {
        let escape = match bytes[at] {
            b'&' => "&amp;",
            b'<' => "&lt;",
            b'>' => "&gt;",
            b'"' => "&quot;",
            space @ (b' ' | b'\t') => {
                let run = bytes[at..].iter().take_while(|&&b| b == space).count();
                if space == b'\t' || run >= 2 || at == 0 || at + run == bytes.len() {
                    let (start, one) = if space == b'\t' { (TABS_START, TAB) } else { (SPACES_START, NBSP) };
                    out.put(&line[copied..at]);
                    out.put(start);
                    for _ in 0..run {
                        out.put(one);
                    }
                    out.put(SPAN_END);
                    copied = at + run;
                }
                at += run;
                continue;
            }
            _ => {
                at += 1;
                continue;
            }
        };
        out.put(&line[copied..at]);
        out.put(escape);
        at += 1;
        copied = at;
    }
    out.put(&line[copied..]);
}

/// The macOS side: the input clock and NSPasteboard, through the objc runtime
/// (objc2 alone, as in terminate.rs; no AppKit bindings).
/// CF_HTML ("HTML Format", Windows): a header of the byte offsets of the page and
/// of the fragment in it, then the page around the fragment, laid out as
/// Chromium's `HtmlToCFHtml` lays it out (no SourceURL). The offsets count UTF-8
/// bytes from the start, ten digits each, so the header's length is fixed.
#[cfg(any(windows, test))]
fn cf_html(fragment: &str) -> String {
    const START_MARKUP: &str = "<html>\r\n<body>\r\n<!--StartFragment-->";
    const END_MARKUP: &str = "<!--EndFragment-->\r\n</body>\r\n</html>";
    let header = |start_html: usize, end_html: usize, start_fragment: usize, end_fragment: usize| {
        format!(
            "Version:0.9\r\nStartHTML:{start_html:010}\r\nEndHTML:{end_html:010}\r\n\
             StartFragment:{start_fragment:010}\r\nEndFragment:{end_fragment:010}\r\n"
        )
    };
    let start_html = header(0, 0, 0, 0).len();
    let start_fragment = start_html + START_MARKUP.len();
    let end_fragment = start_fragment + fragment.len();
    let end_html = end_fragment + END_MARKUP.len();
    let mut page = header(start_html, end_html, start_fragment, end_fragment);
    page.reserve_exact(end_html - start_html);
    page.push_str(START_MARKUP);
    page.push_str(fragment);
    page.push_str(END_MARKUP);
    page
}

/// Whether the UTF-16 a Windows clipboard holds as CF_UNICODETEXT (`held`, as
/// much of its memory as there is) is `text` followed by a NUL: as the page wrote
/// it, or with every line ending (CR, LF, CR LF) written CR LF, as Blink writes a
/// page's text on Windows (`SystemClipboard::WritePlainText`,
/// `NormalizeLineEndingsToCrLf`). A NUL inside `text` is compared like any other
/// unit, so a clipboard whose text stops there holds other text.
#[cfg(any(windows, test))]
fn holds_windows_text(held: &[u16], text: &str) -> bool {
    fn followed_by_nul(held: &[u16], mut wanted: impl Iterator<Item = u16>) -> bool {
        let mut at = 0;
        wanted.all(|unit| {
            let same = held.get(at) == Some(&unit);
            at += 1;
            same
        }) && held.get(at) == Some(&0)
    }
    let crlf = {
        let mut units = text.encode_utf16().peekable();
        let mut pending: Option<u16> = None;
        std::iter::from_fn(move || {
            if let Some(unit) = pending.take() {
                return Some(unit);
            }
            match units.next()? {
                0x0D => {
                    if units.peek() == Some(&0x0A) {
                        units.next();
                    }
                    pending = Some(0x0A);
                    Some(0x0D)
                }
                0x0A => {
                    pending = Some(0x0A);
                    Some(0x0D)
                }
                unit => Some(unit),
            }
        })
    };
    followed_by_nul(held, text.encode_utf16()) || followed_by_nul(held, crlf)
}

/// The platform's clipboard route.
#[cfg(target_os = "macos")]
use pasteboard as platform;
#[cfg(windows)]
#[path = "win_clipboard.rs"]
mod platform;
#[cfg(target_os = "linux")]
#[path = "gtk_clipboard.rs"]
mod platform;
#[cfg(target_os = "linux")]
pub(crate) use platform::track_input;
#[cfg(windows)]
pub(crate) use platform::{track_browser, window_focused};
#[cfg(target_os = "macos")]
pub(crate) use platform::{install_input_monitor, remove_input_monitor};

#[cfg(target_os = "macos")]
mod pasteboard {
    use std::cell::RefCell;
    use std::ffi::c_void;
    use std::panic::{self, AssertUnwindSafe};
    use std::ptr::NonNull;
    use std::time::Instant;

    use block2::RcBlock;
    use objc2::rc::{autoreleasepool, Allocated, Retained};
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2::{msg_send, MainThreadMarker};

    use super::{report, Presses, ADDED, CHANGED, ERR_NO_INPUT, OTHER_TEXT};

    /// `NSPasteboardTypeString` and `NSPasteboardTypeHTML`.
    pub(super) const PLAIN_TEXT_TYPE: &str = "public.utf8-plain-text";
    pub(super) const HTML_TYPE: &str = "public.html";
    /// `NSUTF8StringEncoding`.
    const NS_UTF8_STRING_ENCODING: usize = 4;
    /// The events a copy follows (NSEvent.h `NSEventType`): `KeyDown`, `KeyUp`,
    /// `LeftMouseDown`, `LeftMouseUp`, `RightMouseDown`, `RightMouseUp`,
    /// `OtherMouseDown`, `OtherMouseUp`. Not a pointer moved or a wheel turned,
    /// which a user gives a window without meaning to act in it, nor a modifier
    /// alone (`FlagsChanged`).
    pub(super) const PRESS_EVENTS: [usize; 8] = [10, 11, 1, 2, 3, 4, 25, 26];
    /// The monitor's `NSEventMask`: bit `1 << type` of each of `PRESS_EVENTS`
    /// (`NSEventMaskFromType`).
    pub(super) const INPUT_MASK: u64 = {
        let mut mask = 0;
        let mut i = 0;
        while i < PRESS_EVENTS.len() {
            mask |= 1 << PRESS_EVENTS[i];
            i += 1;
        }
        mask
    };

    thread_local! {
        /// The presses and releases each window, by its `windowNumber`, received.
        /// Main thread: the monitor runs there and so does the gate.
        static PRESSES: RefCell<Presses<isize>> = const { RefCell::new(Presses::new()) };
        /// The monitor `install_input_monitor` added, for `remove_input_monitor`.
        static MONITOR: RefCell<Option<Retained<AnyObject>>> = const { RefCell::new(None) };
    }

    // NSPasteboard is AppKit's. The app links AppKit through tao already; named
    // here so the class resolves in a test binary as well.
    #[link(name = "AppKit", kind = "framework")]
    extern "C" {}

    /// Starts noting, for each window, when AppKit delivers it a key or a mouse
    /// button pressed or released (`PRESSES`), which is the input a copy's gate
    /// reads. An `NSEvent` local monitor: it sees the events this app
    /// receives, as AppKit takes them, before any window or the page does, and
    /// none another app receives. Not a key released while Command is held:
    /// tao's `sendEvent:` hands that to the key window without AppKit's (none of
    /// 22 such releases was seen, measured); the press before it is seen. It keeps the time of the press and the window's
    /// number, never the key, its characters or the modifiers, and hands AppKit
    /// every event back as it came. A page cannot make one: its DOM events never
    /// reach AppKit. Main thread, once, from tauri's `setup`, after tao built the
    /// `NSApplication`; `remove_input_monitor` takes it off at exit. Without it
    /// no ticket is issued, and the page writes every copy itself.
    ///
    /// The input is the window's own rather than the system's. The system's,
    /// `CGEventSourceSecondsSinceLastEventType` under the HID system state,
    /// counted input to every app, and on macOS 27.2 it reported posted key
    /// presses and clicks late and on a half-second grid (measured: 40 readings,
    /// each on the grid, a posted Escape absent right after it and present 2.5 s
    /// later; hardware input was not measured): of 31 posted copies made with a
    /// click and Cmd+C at once, 8 passed the gate.
    pub(crate) fn install_input_monitor() -> Result<(), String> {
        if MainThreadMarker::new().is_none() {
            return Err("the input monitor must be installed on the main thread".into());
        }
        let class = AnyClass::get(c"NSEvent").ok_or("there is no NSEvent class")?;
        MONITOR.with(|monitor| {
            if monitor.borrow().is_some() {
                return Err("the input monitor is already installed".to_string());
            }
            let handler: RcBlock<dyn Fn(NonNull<AnyObject>) -> *mut AnyObject> =
                RcBlock::new(|event: NonNull<AnyObject>| -> *mut AnyObject {
                    // A panic must not unwind into AppKit, and the event goes back
                    // whatever happens here: a nil answer would swallow it.
                    let _ = panic::catch_unwind(AssertUnwindSafe(|| {
                        // SAFETY: AppKit hands the handler a live NSEvent for the
                        // call. -type and -windowNumber answer for every event type
                        // (0 when there is no window), take nothing and return an
                        // NSUInteger and an NSInteger.
                        let (kind, number): (usize, isize) = unsafe {
                            let event = event.as_ref();
                            (msg_send![event, type], msg_send![event, windowNumber])
                        };
                        PRESSES.with(|presses| {
                            if let Ok(mut presses) = presses.try_borrow_mut() {
                                note_press(&mut presses, kind, number, Instant::now());
                            }
                        });
                    }));
                    event.as_ptr()
                });
            // SAFETY: a class method that takes an NSEventMask (unsigned long
            // long) and a block taking and returning an NSEvent, which it copies,
            // and returns the monitor (autoreleased; retained here), or nil.
            let added: Option<Retained<AnyObject>> =
                unsafe { msg_send![class, addLocalMonitorForEventsMatchingMask: INPUT_MASK, handler: &*handler] };
            *monitor.borrow_mut() = Some(added.ok_or("AppKit added no monitor")?);
            Ok(())
        })
    }

    /// Takes the input monitor off (at exit). Main thread; elsewhere, or with
    /// none installed, it does nothing.
    pub(crate) fn remove_input_monitor() {
        let Some(monitor) = MONITOR.with(|monitor| monitor.borrow_mut().take()) else {
            return;
        };
        if let Some(class) = AnyClass::get(c"NSEvent") {
            // SAFETY: a class method that takes the monitor it returned.
            let () = unsafe { msg_send![class, removeMonitor: &*monitor] };
        }
    }

    /// Notes a press or release AppKit delivered to window `number` at `now`.
    /// Another event type, or no window (0 or less), notes nothing.
    pub(super) fn note_press(presses: &mut Presses<isize>, kind: usize, number: isize, now: Instant) {
        if number > 0 && PRESS_EVENTS.contains(&kind) {
            presses.note(number, now);
        }
    }

    /// Uses up a key or mouse button pressed or released in `window`, as AppKit
    /// delivered it (`install_input_monitor`). Main thread.
    pub(super) fn take_input(window: &tauri::Window) -> Result<(), String> {
        let number = window_number(window).ok_or(ERR_NO_INPUT)?;
        PRESSES.with(|presses| presses.borrow_mut().take(&number, Instant::now()))
    }

    /// `window`'s NSWindow `windowNumber`, the number its events carry.
    fn window_number(window: &tauri::Window) -> Option<isize> {
        let ns_window = window.ns_window().ok()?.cast::<AnyObject>();
        // SAFETY: tauri hands the window's live NSWindow, or null; -windowNumber
        // takes nothing and returns an NSInteger. The gate runs on the main thread.
        let number: isize = unsafe { msg_send![ns_window.as_ref()?, windowNumber] };
        (number > 0).then_some(number)
    }

    /// The general pasteboard, or None where AppKit gives none.
    fn general() -> Option<Retained<AnyObject>> {
        let class = AnyClass::get(c"NSPasteboard")?;
        // SAFETY: a class method that takes nothing and returns the shared
        // pasteboard, retained here.
        unsafe { msg_send![class, generalPasteboard] }
    }

    /// Whether `window` has focus.
    pub(super) fn window_focused(window: &tauri::Window) -> tauri::Result<bool> {
        window.is_focused()
    }

    /// The general pasteboard's change count. Main thread.
    pub(super) fn change_mark() -> Result<u64, String> {
        autoreleasepool(|_| {
            let general = general().ok_or("ERR_COPY_REFUSED: there is no pasteboard")?;
            Ok(change_count(&general))
        })
    }

    pub(super) fn change_count(pasteboard: &AnyObject) -> u64 {
        // SAFETY: -changeCount takes nothing and returns an NSInteger.
        let count: isize = unsafe { msg_send![pasteboard, changeCount] };
        count as u64
    }

    /// The copy's HTML added to the general pasteboard. Main thread.
    pub(super) fn add_html(_window: &tauri::Window, mark: u64, text: Vec<u8>, html: String, started: Instant) {
        let added = autoreleasepool(|_| match general() {
            Some(general) => add_html_to(&general, mark, &text, &html),
            None => Err("there is no pasteboard".to_string()),
        });
        report(added, started);
    }

    /// Adds `html` to `pasteboard` as `public.html` while its change count is
    /// still `mark` and its text is `text`, compared as the bytes of its UTF-8
    /// data (WebKit writes a NUL, a byte order mark and a carriage return as they
    /// are; measured). `-addTypes:owner:` declares the type on what the
    /// pasteboard holds without clearing it and leaves the change count as it
    /// is (measured), so a program that saw the page's write sees the same count.
    /// When its answer is another count, another program wrote in the moment
    /// after the last check: the type is then declared on that program's contents
    /// with no data given for it, and the HTML is not written. Takes the pasteboard so a test can use
    /// one of its own.
    pub(super) fn add_html_to(pasteboard: &AnyObject, mark: u64, text: &[u8], html: &str) -> Result<&'static str, String> {
        add_html_with(pasteboard, mark, text, html, || ())
    }

    /// `add_html_to`, with `text_checked` run once the text has been compared, where
    /// a test writes the pasteboard as another program would.
    pub(super) fn add_html_with(
        pasteboard: &AnyObject,
        mark: u64,
        text: &[u8],
        html: &str,
        text_checked: impl FnOnce(),
    ) -> Result<&'static str, String> {
        autoreleasepool(|_| {
            // Made first: a large copy's string takes time, and between the last
            // look at the count and the add nothing else may.
            let (Some(html_type), Some(html)) = (ns_string(HTML_TYPE), ns_string(html)) else {
                return Err("the HTML could not be made a string".to_string());
            };
            let array_class = AnyClass::get(c"NSArray").ok_or("there is no NSArray")?;
            // SAFETY: +arrayWithObject: takes one object and returns an array of it.
            let types: Option<Retained<AnyObject>> = unsafe { msg_send![array_class, arrayWithObject: &*html_type] };
            let types = types.ok_or("the type could not be put in an array")?;
            if change_count(pasteboard) != mark {
                return Ok(CHANGED);
            }
            if read(pasteboard, PLAIN_TEXT_TYPE).as_deref() != Some(text) {
                return Ok(OTHER_TEXT);
            }
            text_checked();
            // Again, since reading and comparing the text takes time too.
            if change_count(pasteboard) != mark {
                return Ok(CHANGED);
            }
            // SAFETY: -addTypes:owner: takes an array of NSStrings and an owner (nil:
            // the data is given here) and returns the change count (NSInteger);
            // -setString:forType: takes two NSStrings and returns a BOOL.
            unsafe {
                let owner: Option<&AnyObject> = None;
                let after: isize = msg_send![pasteboard, addTypes: &*types, owner: owner];
                if after as u64 != mark {
                    return Ok(CHANGED);
                }
                let wrote: bool = msg_send![pasteboard, setString: &*html, forType: &*html_type];
                if wrote {
                    Ok(ADDED)
                } else {
                    Err("the pasteboard refused the HTML".to_string())
                }
            }
        })
    }

    /// `pasteboard`'s data for `kind`, as its bytes.
    pub(super) fn read(pasteboard: &AnyObject, kind: &str) -> Option<Vec<u8>> {
        let kind = ns_string(kind)?;
        // SAFETY: -dataForType: takes an NSString and returns NSData or nil;
        // -length and -bytes describe that data, copied before it is released.
        unsafe {
            let data: Option<Retained<AnyObject>> = msg_send![pasteboard, dataForType: &*kind];
            let data = data?;
            let length: usize = msg_send![&*data, length];
            if length == 0 {
                return Some(Vec::new());
            }
            let bytes: *const c_void = msg_send![&*data, bytes];
            (!bytes.is_null()).then(|| std::slice::from_raw_parts(bytes.cast::<u8>(), length).to_vec())
        }
    }

    /// An NSString of `text`'s UTF-8 bytes; NUL and every other character kept.
    pub(super) fn ns_string(text: &str) -> Option<Retained<AnyObject>> {
        let class = AnyClass::get(c"NSString")?;
        // SAFETY: alloc then -initWithBytes:length:encoding:, which copies the
        // bytes and returns nil for bytes the encoding refuses.
        unsafe {
            let allocated: Allocated<AnyObject> = msg_send![class, alloc];
            msg_send![
                allocated,
                initWithBytes: text.as_ptr().cast::<c_void>(),
                length: text.len(),
                encoding: NS_UTF8_STRING_ENCODING
            ]
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(serde::Deserialize)]
    struct Fixture {
        cases: Vec<Case>,
    }

    #[derive(serde::Deserialize)]
    struct Case {
        cells: Vec<Vec<String>>,
        marks: Vec<Vec<bool>>,
        html: String,
        /// The body the page's `shellCopyBody` sends for this copy, in hex.
        body: String,
    }

    fn fixture() -> Vec<Case> {
        let fixture: Fixture =
            serde_json::from_str(include_str!("../tests/fixtures/copy-html.json")).expect("the fixture parses");
        assert_eq!(fixture.cases.len(), 450);
        fixture.cases
    }

    /// The body the page sends for these cells and marks.
    fn encode(cells: &[Vec<String>], marks: &[Vec<bool>]) -> Vec<u8> {
        let mut body = MAGIC.to_vec();
        for word in [VERSION, cells.len() as u32, cells[0].len() as u32] {
            body.extend_from_slice(&word.to_le_bytes());
        }
        for cell in cells.iter().flatten() {
            body.extend_from_slice(&(cell.encode_utf16().count() as u32).to_le_bytes());
        }
        let flat: Vec<bool> = marks.iter().flatten().copied().collect();
        let mut bits = vec![0u8; flat.len().div_ceil(8)];
        for (i, _) in flat.iter().enumerate().filter(|(_, &marked)| marked) {
            bits[i >> 3] |= 1 << (i & 7);
        }
        body.extend_from_slice(&bits);
        let rows: Vec<String> = cells.iter().map(|row| row.join("\t")).collect();
        body.extend_from_slice(rows.join("\n").as_bytes());
        body
    }

    fn from_hex(text: &str) -> Vec<u8> {
        assert_eq!(text.len() % 2, 0);
        (0..text.len())
            .step_by(2)
            .map(|at| u8::from_str_radix(&text[at..at + 2], 16).expect("hex"))
            .collect()
    }

    /// The bodies the page itself sent (viewer/tests/unit/clipboard_spreadsheet_guard.test.ts
    /// writes them into the fixture): the shell reads back the page's cells and
    /// marks, the text, and builds the page's HTML from them.
    #[test]
    fn the_shell_reads_the_body_the_page_sends() {
        for (i, case) in fixture().iter().enumerate() {
            let body = from_hex(&case.body);
            assert_eq!(body, encode(&case.cells, &case.marks), "case {i}: the page's body is the wire format");
            let copy = CopyBody::parse(&body).unwrap_or_else(|e| panic!("case {i}: {e}"));
            assert_eq!(copy.cells().unwrap(), (case.cells.clone(), case.marks.clone()), "case {i}");
            let rows: Vec<String> = case.cells.iter().map(|row| row.join("\t")).collect();
            assert_eq!(copy.text(), rows.join("\n"), "case {i}");
            assert_eq!(copy.html().unwrap_or_else(|e| panic!("case {i}: {e}")), case.html, "case {i}");
        }
    }

    fn strings(rows: &[&[&str]]) -> Vec<Vec<String>> {
        rows.iter().map(|row| row.iter().map(|s| s.to_string()).collect()).collect()
    }

    /// The page's fixture: 450 copies, their cells, marks and the HTML the page
    /// writes for them. The shell's HTML is the same bytes for every one.
    #[test]
    fn the_shell_builds_the_html_the_page_builds() {
        for (i, case) in fixture().iter().enumerate() {
            let body = encode(&case.cells, &case.marks);
            let copy = CopyBody::parse(&body).unwrap_or_else(|e| panic!("case {i}: {e}"));
            let html = copy.html().unwrap_or_else(|e| panic!("case {i}: {e}"));
            assert_eq!(html, case.html, "case {i}: {:?}", case.cells);
            assert_eq!(html.capacity(), html.len(), "case {i}: one allocation of the exact size");
        }
    }

    #[test]
    fn a_body_parses_back_to_its_cells_and_marks() {
        for (i, case) in fixture().iter().enumerate() {
            let body = encode(&case.cells, &case.marks);
            let copy = CopyBody::parse(&body).unwrap_or_else(|e| panic!("case {i}: {e}"));
            assert_eq!(copy.cells().unwrap(), (case.cells.clone(), case.marks.clone()), "case {i}");
            let rows: Vec<String> = case.cells.iter().map(|row| row.join("\t")).collect();
            assert_eq!(copy.text(), rows.join("\n"), "case {i}");
        }
    }

    /// The wire format written out by hand, so the page's encoder has one body
    /// to match that no Rust encoder produced: 3 x 3 cells, little-endian
    /// words, row-major lengths, and marks on cells 1 and 8 (bit 1 of byte 0,
    /// bit 0 of byte 1).
    #[test]
    fn the_wire_format_byte_by_byte() {
        let mut body: Vec<u8> = vec![
            b'S', b'X', b'C', b'P', 1, 0, 0, 0, // magic, version 1
            3, 0, 0, 0, 3, 0, 0, 0, // 3 rows, 3 columns
            1, 0, 0, 0, 2, 0, 0, 0, 1, 0, 0, 0, // "a" "bb" "c"
            1, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, // "d" "" "\u{1F600}"
            3, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, // "f\ng" "<" " "
            0b0000_0010, 0b0000_0001, // marks: cell 1, cell 8
        ];
        body.extend_from_slice("a\tbb\tc\nd\t\t\u{1F600}\nf\ng\t<\t ".as_bytes());
        let copy = CopyBody::parse(&body).unwrap();
        assert_eq!(
            copy.cells().unwrap(),
            (
                strings(&[&["a", "bb", "c"], &["d", "", "\u{1F600}"], &["f\ng", "<", " "]]),
                vec![vec![false, true, false], vec![false, false, false], vec![false, false, true]],
            )
        );
        assert_eq!(
            copy.html().unwrap(),
            concat!(
                r#"<meta charset="utf-8"><table>"#,
                r#"<tr><td>a</td><td style="mso-number-format:'\@'" sdnum="1033;0;@">bb</td><td>c</td></tr>"#,
                "<tr><td>d</td><td></td><td>\u{1F600}</td></tr>",
                r#"<tr><td>f<br style="mso-data-placement:same-cell">g</td><td>&lt;</td>"#,
                r#"<td style="mso-number-format:'\@'" sdnum="1033;0;@"><span style="mso-spacerun:yes">&nbsp;</span></td></tr>"#,
                "</table>"
            )
        );
    }

    #[test]
    fn cells_hold_nul_carriage_returns_tabs_and_characters_outside_the_bmp() {
        let cells = strings(&[
            &["a\u{0}b", "\r", "x\r\r\ny"],
            &["\u{1F600}\u{10FFFF}", "\t\n", "  two  "],
            &["\u{E0001}", "a  b c", " \u{3000}"],
        ]);
        let marks = vec![vec![true, false, false], vec![false, true, false], vec![false, false, true]];
        let body = encode(&cells, &marks);
        let copy = CopyBody::parse(&body).unwrap();
        assert_eq!(copy.cells().unwrap(), (cells, marks));
        let br = LINE_BREAK;
        let two = format!("{SPACES_START}&nbsp;&nbsp;</span>");
        assert_eq!(
            copy.html().unwrap(),
            format!(
                "{HTML_HEAD}<tr>{TEXT_CELL}a\u{0}b{CELL_END}<td>{br}</td><td>x{br}{br}y</td></tr>\
                 <tr><td>\u{1F600}\u{10FFFF}</td>{TEXT_CELL}{TABS_START}&#9;</span>{br}{CELL_END}<td>{two}two{two}</td></tr>\
                 <tr><td>\u{E0001}</td><td>a{two}b c</td>{TEXT_CELL}{SPACES_START}&nbsp;</span>\u{3000}{CELL_END}</tr>{HTML_TAIL}"
            )
        );
    }

    /// A valid body cut anywhere before its end is refused, never read short.
    #[test]
    fn every_strict_prefix_of_a_body_is_refused() {
        for case in fixture().iter().take(40) {
            let body = encode(&case.cells, &case.marks);
            for end in 0..body.len() {
                let cut = &body[..end];
                // A cut inside a character is not UTF-8; on a boundary the text is short.
                assert!(CopyBody::parse(cut).is_err(), "{end} of {} bytes: {:?}", body.len(), case.cells);
            }
        }
    }

    fn header(rows: u32, columns: u32) -> Vec<u8> {
        let mut body = MAGIC.to_vec();
        for word in [VERSION, rows, columns] {
            body.extend_from_slice(&word.to_le_bytes());
        }
        body
    }

    /// One cell per (length in UTF-16 units) with these marks and this text.
    fn body_of(rows: u32, columns: u32, lengths: &[u32], marks: &[u8], text: &[u8]) -> Vec<u8> {
        let mut body = header(rows, columns);
        for length in lengths {
            body.extend_from_slice(&length.to_le_bytes());
        }
        body.extend_from_slice(marks);
        body.extend_from_slice(text);
        body
    }

    fn refusal(body: &[u8]) -> String {
        match CopyBody::parse(body) {
            Ok(_) => panic!("accepted {body:?}"),
            Err(e) => e,
        }
    }

    #[test]
    fn a_malformed_body_is_refused_with_a_sentence() {
        let ok = body_of(1, 2, &[1, 1], &[0], b"a\tb");
        assert!(CopyBody::parse(&ok).is_ok());
        let cases: Vec<(Vec<u8>, &str)> = vec![
            ({ let mut b = ok.clone(); b[0] = b'X'; b }, "not a copy"),
            ({ let mut b = ok.clone(); b[4] = 2; b }, "version"),
            ({ let mut b = ok.clone(); b[4..8].copy_from_slice(&0u32.to_le_bytes()); b }, "version"),
            (body_of(0, 2, &[], &[], b""), "at least one row"),
            (body_of(2, 0, &[], &[], b""), "at least one row"),
            (header(4097, 4097), "more than 16,777,216"),
            (header(u32::MAX, u32::MAX), "more than 16,777,216"),
            (header(65_536, 256), "ends inside the cell lengths"),
            (body_of(1, 2, &[1], &[], b""), "ends inside the cell lengths"),
            (body_of(1, 2, &[1, 1], &[], b""), "ends inside the marks"),
            (body_of(1, 2, &[1, 1], &[0b100], b"a\tb"), "past the last cell"),
            (body_of(1, 2, &[1, 1], &[0], b"a\t\xff"), "not UTF-8"),
            (body_of(1, 2, &[1, 1], &[0], b"a\tbc"), "left over"),
            (body_of(1, 2, &[1, 1], &[0], b"a\tb\n"), "left over"),
            (body_of(1, 2, &[1, 2], &[0], b"a\tb"), "ends before the last cell"),
            (body_of(1, 2, &[1, 1], &[0], b"a\nb"), "not followed by a tab"),
            (body_of(1, 2, &[1, 1], &[0], b"a b"), "not followed by a tab"),
            (body_of(2, 1, &[1, 1], &[0], b"a\tb"), "not followed by a line break"),
            (body_of(2, 1, &[1, 1], &[0], b"a\r\nb"), "not followed by a line break"),
            (body_of(1, 1, &[1], &[0], "\u{1F600}".as_bytes()), "inside a character"),
            (body_of(1, 2, &[1, 1], &[0], "\u{1F600}\tb".as_bytes()), "inside a character"),
            (body_of(1, 1, &[u32::MAX], &[0], b"abc"), "ends before the last cell"),
            (body_of(1, 1, &[0], &[0], b"a"), "left over"),
            (MAGIC.to_vec(), "ends inside its header"),
            (Vec::new(), "ends inside its header"),
        ];
        for (body, why) in cases {
            let e = refusal(&body);
            assert!(e.starts_with("ERR_COPY_BODY: the copy's HTML was not added: "), "{e}");
            assert!(e.contains(why), "{why:?} for {body:?}: {e}");
        }
        // Over the size bound, refused before anything else is read. calloc'd,
        // so its pages are never touched.
        let mut large = vec![0u8; MAX_COPY_BODY + 1];
        large[..4].copy_from_slice(MAGIC);
        assert!(refusal(&large).contains("larger than 256 MiB"));
    }

    /// The HTML is sized before it is built: a copy whose HTML would pass the
    /// bound is refused before any of it is allocated.
    #[test]
    fn a_copy_whose_html_would_pass_its_bound_is_refused() {
        let cells = strings(&[&["\n\n\n"]]);
        let body = encode(&cells, &[vec![false]]);
        let html = CopyBody::parse(&body).unwrap().html().unwrap();
        assert!(CopyBody::parse_within(&body, html.len()).is_ok());
        let e = CopyBody::parse_within(&body, html.len() - 1).err().expect("refused");
        assert!(e.contains("larger than 1 GiB"), "{e}");
    }

    #[test]
    fn the_gate_wants_focus_and_input_within_a_second() {
        let gate = |focused, seconds| copy_gate(focused, || take_last_input(&LastInput { seconds, at: 0 }, &mut None));
        assert!(gate(true, 0.0).is_ok());
        assert!(gate(true, 0.5).is_ok());
        assert!(gate(true, 1.0).is_ok());
        assert_eq!(gate(true, 1.000_001).err().as_deref(), Some(ERR_NO_INPUT));
        assert_eq!(gate(true, 3600.0).err().as_deref(), Some(ERR_NO_INPUT));
        assert_eq!(gate(true, f64::INFINITY).err().as_deref(), Some(ERR_NO_INPUT));
        assert_eq!(gate(true, f64::NAN).err().as_deref(), Some(ERR_NO_INPUT));
        for seconds in [0.0, 0.5, 1.0, 2.0, f64::NAN] {
            assert_eq!(gate(false, seconds).err().as_deref(), Some(ERR_NOT_FOCUSED));
        }
        // Focus comes first: a window without it uses up no input.
        let mut presses = Presses::new();
        let at = Instant::now();
        presses.note("main", at);
        assert_eq!(copy_gate(false, || presses.take(&"main", at)), Err(ERR_NOT_FOCUSED.to_string()));
        assert_eq!(copy_gate(true, || presses.take(&"main", at)), Ok(()));
    }

    /// The gate counts a key or a mouse button pressed or released (NSEvent.h
    /// `NSEventType`: KeyDown 10, KeyUp 11, Left/Right/OtherMouseDown 1, 3, 25 and
    /// Up 2, 4, 26), never a pointer moved or dragged, a wheel turned or a modifier
    /// alone (MouseMoved 5, LeftMouseDragged 6, RightMouseDragged 7, ScrollWheel 22,
    /// OtherMouseDragged 27, FlagsChanged 12), nor every type at once (all bits).
    /// The monitor asks AppKit for those eight alone, and notes nothing else.
    #[cfg(target_os = "macos")]
    #[test]
    fn the_gate_counts_presses_and_releases_not_pointer_moves() {
        let mut presses = pasteboard::PRESS_EVENTS.to_vec();
        presses.sort_unstable();
        assert_eq!(presses, [1, 2, 3, 4, 10, 11, 25, 26]);
        for moved in [5, 6, 7, 12, 22, 27, 0xFFFF_FFFF] {
            assert!(!pasteboard::PRESS_EVENTS.contains(&moved), "event type {moved}");
        }
        assert_eq!(pasteboard::INPUT_MASK, 0x0600_0C1E);
        let at = Instant::now();
        for kind in 0..64 {
            let mut presses = Presses::new();
            pasteboard::note_press(&mut presses, kind, 7, at);
            assert_eq!(presses.0.contains_key(&7), pasteboard::PRESS_EVENTS.contains(&kind), "event type {kind}");
            assert_eq!(pasteboard::INPUT_MASK >> kind & 1 == 1, pasteboard::PRESS_EVENTS.contains(&kind), "event type {kind}");
        }
    }

    /// macOS: a window's input is the presses AppKit delivered to that window. One
    /// another window received, another app's (which this app never receives),
    /// or one with no window does not open its gate.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_windows_input_is_its_own_press_not_another_windows() {
        use pasteboard::note_press;
        let press = 10;
        let at = Instant::now();
        let soon = at + std::time::Duration::from_millis(50);
        let mut presses = Presses::new();
        note_press(&mut presses, press, 7, at);
        assert_eq!(presses.take(&8, soon).err().as_deref(), Some(ERR_NO_INPUT));
        assert_eq!(presses.take(&7, soon), Ok(()));
        // No window: nothing noted, for any window.
        let mut presses = Presses::new();
        for nowhere in [0, -1, isize::MIN] {
            note_press(&mut presses, press, nowhere, at);
        }
        assert!(presses.0.is_empty());
        // Each window has its own presses, and one press is one input.
        let mut presses = Presses::new();
        note_press(&mut presses, press, 7, at);
        note_press(&mut presses, 1, 8, soon);
        for window in [7, 8] {
            assert_eq!(presses.take(&window, soon), Ok(()));
            assert_eq!(presses.take(&window, soon).err().as_deref(), Some(ERR_SAME_INPUT));
        }
    }

    /// A press more than a second old does not open the gate, a later one does,
    /// and presses past the second are let go and a window's list is bounded, so
    /// what is kept stays small.
    #[test]
    fn a_press_past_the_second_does_not_open_the_gate() {
        let at = Instant::now();
        let ms = std::time::Duration::from_millis;
        let mut presses = Presses::new();
        presses.note(7, at);
        assert_eq!(presses.take(&7, at + ms(1_500)).err().as_deref(), Some(ERR_NO_INPUT));
        assert_eq!(presses.take(&7, at + ms(1_000)), Ok(()));
        // The first, used and stale, is passed over for the later one.
        presses.note(7, at + ms(900));
        assert_eq!(presses.take(&7, at + ms(1_500)), Ok(()));
        // Window 8's press, 1.2 s after window 7's last: 7's go, 8's stays.
        presses.note(8, at + ms(2_100));
        assert_eq!(presses.0.keys().copied().collect::<Vec<_>>(), [8]);
        // The newest are kept.
        for press in 0..100 {
            presses.note(8, at + ms(2_200 + press));
        }
        let kept: Vec<Instant> = presses.0[&8].iter().map(|(at, _)| *at).collect();
        assert_eq!(kept, (100 - KEPT_PRESSES as u64..100).map(|press| at + ms(2_200 + press)).collect::<Vec<_>>());
    }

    /// Copies queued behind a busy page ask for their tickets together: each
    /// takes a press of its own, the oldest first, and none takes one twice, also
    /// when another window's copy came between.
    #[test]
    fn each_queued_copy_takes_a_press_of_its_own_and_none_twice() {
        let at = Instant::now();
        let ms = |ms| at + std::time::Duration::from_millis(ms);
        let mut presses = Presses::new();
        presses.note(7, ms(0));
        presses.note(7, ms(200));
        presses.note(8, ms(300));
        // The oldest first, so the later press is there for the copy it made.
        assert_eq!(presses.take(&7, ms(800)), Ok(()));
        assert_eq!(presses.0[&7], [(ms(0), true), (ms(200), false)]);
        assert_eq!(presses.take(&7, ms(800)), Ok(()));
        assert_eq!(presses.take(&7, ms(800)), Err(ERR_SAME_INPUT.to_string()));
        assert_eq!(presses.take(&8, ms(800)), Ok(()));
        assert_eq!(presses.take(&7, ms(800)), Err(ERR_SAME_INPUT.to_string()));
    }

    /// Windows, which tells only of the last input: the same input again is
    /// refused, another one taken.
    #[test]
    fn a_copy_is_taken_once_an_input() {
        let input = |at| LastInput { seconds: 0.0, at };
        let mut taken = None;
        assert!(take_last_input(&input(1_000), &mut taken).is_ok());
        assert_eq!(take_last_input(&input(1_000), &mut taken).err().as_deref(), Some(ERR_SAME_INPUT));
        assert!(take_last_input(&input(1_001), &mut taken).is_ok());
        // The tick count wraps: a later input may have a smaller tick.
        assert!(take_last_input(&input(0), &mut taken).is_ok());
        // A stale input is refused and takes nothing.
        let stale = LastInput { seconds: 1.5, at: 7 };
        assert_eq!(take_last_input(&stale, &mut taken).err().as_deref(), Some(ERR_NO_INPUT));
        assert_eq!(taken, Some(0));
    }

    /// The gate runs as the copy starts (`copy_ticket`, at its key press) and
    /// the copy's body redeems the ticket later: a copy whose own work takes
    /// longer than the second the gate gives the input still gets its HTML.
    #[test]
    fn a_copy_whose_own_work_passes_a_second_still_redeems_its_ticket() {
        let mut tickets = std::collections::BTreeMap::new();
        let keydown = Instant::now();
        // The key press: the input 50 ms old, the window focused.
        assert!(fresh(0.05));
        let number = issue_ticket(&mut tickets, "main", keydown);
        // The body after 1.5 s of the page's work: the input is 1.55 s old.
        let body = keydown + std::time::Duration::from_millis(1_500);
        assert!(!fresh(1.55), "past the input's second");
        assert_eq!(redeem_ticket(&mut tickets, "main", number, body), Ok(()));
        // And so on to the ticket's lifetime.
        let number = issue_ticket(&mut tickets, "main", keydown);
        assert_eq!(redeem_ticket(&mut tickets, "main", number, keydown + TICKET_LIFETIME), Ok(()));
    }

    #[test]
    fn a_ticket_is_refused_when_missing_expired_reused_stale_or_another_windows() {
        let at = Instant::now();
        let refused = |answer: Result<(), String>| answer.err();
        let no_ticket = Some(ERR_NO_TICKET.to_string());
        let mut tickets = std::collections::BTreeMap::new();
        // None issued.
        assert_eq!(refused(redeem_ticket(&mut tickets, "main", 1, at)), no_ticket);
        // Expired, and gone with it.
        let number = issue_ticket(&mut tickets, "main", at);
        let late = at + TICKET_LIFETIME + std::time::Duration::from_millis(1);
        assert_eq!(refused(redeem_ticket(&mut tickets, "main", number, late)), Some(ERR_TICKET_EXPIRED.to_string()));
        assert_eq!(refused(redeem_ticket(&mut tickets, "main", number, at)), no_ticket);
        // Used once.
        let number = issue_ticket(&mut tickets, "main", at);
        assert_eq!(redeem_ticket(&mut tickets, "main", number, at), Ok(()));
        assert_eq!(refused(redeem_ticket(&mut tickets, "main", number, at)), no_ticket);
        // Another window's: its number does not redeem from this window, nor
        // this window's number from it, and the refusals leave both in place.
        let theirs = issue_ticket(&mut tickets, "db-2", at);
        let mine = issue_ticket(&mut tickets, "main", at);
        assert_eq!(refused(redeem_ticket(&mut tickets, "main", theirs, at)), no_ticket);
        assert_eq!(refused(redeem_ticket(&mut tickets, "db-2", mine, at)), no_ticket);
        assert_eq!(redeem_ticket(&mut tickets, "db-2", theirs, at), Ok(()));
        assert_eq!(redeem_ticket(&mut tickets, "main", mine, at), Ok(()));
        // An earlier copy's number: the later ticket replaced it, and the stale
        // number leaves the later one for its own copy.
        let first = issue_ticket(&mut tickets, "main", at);
        let second = issue_ticket(&mut tickets, "main", at);
        assert_ne!(first, second);
        assert_eq!(refused(redeem_ticket(&mut tickets, "main", first, at)), no_ticket);
        assert_eq!(redeem_ticket(&mut tickets, "main", second, at), Ok(()));
    }

    #[test]
    fn issuing_a_ticket_drops_those_past_their_lifetime() {
        let at = Instant::now();
        let mut tickets = std::collections::BTreeMap::new();
        issue_ticket(&mut tickets, "db-1", at);
        issue_ticket(&mut tickets, "db-2", at + TICKET_LIFETIME);
        assert_eq!(tickets.keys().map(String::as_str).collect::<Vec<_>>(), ["db-1", "db-2"]);
        issue_ticket(&mut tickets, "db-3", at + TICKET_LIFETIME + std::time::Duration::from_millis(1));
        assert_eq!(tickets.keys().map(String::as_str).collect::<Vec<_>>(), ["db-2", "db-3"]);
    }

    /// CF_HTML's offsets name the page and the fragment in it, in UTF-8 bytes.
    #[test]
    fn the_cf_html_offsets_point_at_the_page_and_the_fragment() {
        let long = "x".repeat(100_000);
        for fragment in ["", "<table><tr><td>a</td></tr></table>", "<td>\u{1F600}é\u{0}</td>", &long] {
            let page = cf_html(fragment);
            let offset = |name: &str| -> usize {
                let at = page.find(&format!("\r\n{name}:")).expect(name) + name.len() + 3;
                assert_eq!(&page[at + 10..at + 12], "\r\n", "{name}");
                page[at..at + 10].parse().expect("ten digits")
            };
            let (start_html, end_html) = (offset("StartHTML"), offset("EndHTML"));
            let (start_fragment, end_fragment) = (offset("StartFragment"), offset("EndFragment"));
            assert!(page.starts_with("Version:0.9\r\n"));
            assert_eq!(&page[start_html..start_fragment], "<html>\r\n<body>\r\n<!--StartFragment-->");
            assert_eq!(&page[start_fragment..end_fragment], fragment);
            assert_eq!(&page[end_fragment..end_html], "<!--EndFragment-->\r\n</body>\r\n</html>");
            assert_eq!(end_html, page.len());
        }
    }

    /// The text a Windows clipboard holds is the copy's as the page wrote it, or
    /// with every line ending CR LF (Blink's NormalizeLineEndingsToCrLf), then a
    /// NUL; the memory may run on past it.
    #[test]
    fn windows_text_is_the_copy_as_written_or_with_its_line_endings_cr_lf() {
        let units = |text: &str| -> Vec<u16> { text.encode_utf16().chain([0]).collect() };
        let held_as = [
            ("a\tb", "a\tb"),
            ("a\nb", "a\nb"),
            ("a\r\nb", "a\nb"),
            ("a\r\nb", "a\rb"),
            ("a\r\nb", "a\r\nb"),
            ("a\r\n\r\nb", "a\n\rb"),
            ("a\r\n\r\nb", "a\r\r\nb"),
            ("\r\n", "\n"),
            ("a\u{0}b", "a\u{0}b"),
            ("a", "a"),
            ("\u{1F600}", "\u{1F600}"),
            ("", ""),
        ];
        for (held, text) in held_as {
            assert!(holds_windows_text(&units(held), text), "{held:?} holds {text:?}");
            let mut slack = units(held);
            slack.extend([0x41, 0x42, 0]);
            assert!(holds_windows_text(&slack, text), "{held:?} with slack holds {text:?}");
        }
        let other = [
            ("a\r\nb", "a\n\nb"),
            ("a\r\r\nb", "a\rb"),
            ("ab", "a"),
            ("a", "ab"),
            ("a\u{0}", "a\u{0}b"),
            ("a", "a\u{0}b"),
            ("A", "a"),
            ("", "a"),
        ];
        for (held, text) in other {
            assert!(!holds_windows_text(&units(held), text), "{held:?} does not hold {text:?}");
        }
        // Memory that ends before the NUL holds nothing.
        assert!(!holds_windows_text(&[0x61], "a"));
        assert!(!holds_windows_text(&[], ""));
    }

    /// The add, end to end, on a pasteboard of the test's own
    /// (`pasteboardWithUniqueName`, released globally at the end): never the
    /// user's.
    #[cfg(target_os = "macos")]
    #[test]
    fn the_html_goes_beside_the_text_while_the_pasteboard_holds_the_copy() {
        use objc2::msg_send;
        use objc2::rc::{autoreleasepool, Retained};
        use objc2::runtime::{AnyClass, AnyObject};
        use pasteboard::{add_html_to, add_html_with, change_count, ns_string, read, HTML_TYPE, PLAIN_TEXT_TYPE};

        struct Unique(Retained<AnyObject>);
        impl Drop for Unique {
            fn drop(&mut self) {
                // SAFETY: -releaseGlobally takes nothing and returns nothing.
                unsafe {
                    let _: () = msg_send![&*self.0, releaseGlobally];
                }
            }
        }

        /// A program's write of `text`: the pasteboard cleared, then the text;
        /// the change count after it.
        fn write_text(pasteboard: &AnyObject, text: &str) -> u64 {
            let (text, kind) = (ns_string(text).unwrap(), ns_string(PLAIN_TEXT_TYPE).unwrap());
            // SAFETY: -clearContents takes nothing and returns an NSInteger;
            // -setString:forType: takes two NSStrings and returns a BOOL.
            unsafe {
                let _: isize = msg_send![pasteboard, clearContents];
                let wrote: bool = msg_send![pasteboard, setString: &*text, forType: &*kind];
                assert!(wrote);
            }
            change_count(pasteboard)
        }

        fn items(pasteboard: &AnyObject) -> usize {
            // SAFETY: -pasteboardItems returns an NSArray or nil; -count an NSUInteger.
            unsafe {
                let items: Option<Retained<AnyObject>> = msg_send![pasteboard, pasteboardItems];
                items.map_or(0, |items| msg_send![&*items, count])
            }
        }

        /// Whether `pasteboard` declares `kind`, with data for it or not.
        fn declares(pasteboard: &AnyObject, kind: &str) -> bool {
            let kind = ns_string(kind).unwrap();
            // SAFETY: -types returns an NSArray of NSStrings or nil;
            // -containsObject: takes an object and returns a BOOL.
            unsafe {
                let types: Option<Retained<AnyObject>> = msg_send![pasteboard, types];
                types.is_some_and(|types| msg_send![&*types, containsObject: &*kind])
            }
        }

        let cells = strings(&[
            &["=1+1", "a\u{0}b", "x\u{FEFF}\u{2028}y\u{85}"],
            &["line\r\nnext\ttab", "<b>&amp;</b>", "\r\u{E0001}"],
        ]);
        let marks = vec![vec![true, false, false], vec![false, false, true]];
        let body = encode(&cells, &marks);
        let copy = CopyBody::parse(&body).unwrap();
        let (text, html) = (copy.text(), copy.html().unwrap());

        autoreleasepool(|_| {
            let class = AnyClass::get(c"NSPasteboard").expect("AppKit is linked");
            // SAFETY: a class method that takes nothing and returns a new,
            // uniquely named pasteboard.
            let unique: Option<Retained<AnyObject>> = unsafe { msg_send![class, pasteboardWithUniqueName] };
            let unique = Unique(unique.expect("a pasteboard of the test's own"));
            let pasteboard = &*unique.0;

            // The page's write, then the add: the count stays the one the page's
            // write produced, and both flavors are on its one item.
            let mark = write_text(pasteboard, text);
            assert_eq!(add_html_to(pasteboard, mark, text.as_bytes(), &html), Ok(ADDED));
            assert_eq!(change_count(pasteboard), mark);
            assert_eq!(items(pasteboard), 1);
            assert_eq!(read(pasteboard, PLAIN_TEXT_TYPE).as_deref(), Some(text.as_bytes()));
            assert_eq!(read(pasteboard, HTML_TYPE).as_deref(), Some(html.as_bytes()));
            assert!(declares(pasteboard, HTML_TYPE));

            // Another write between the page's and the add, of other text or of
            // the same: nothing is added.
            for other in ["something else", text] {
                let mark = write_text(pasteboard, text);
                write_text(pasteboard, other);
                assert_eq!(add_html_to(pasteboard, mark, text.as_bytes(), &html), Ok(CHANGED), "{other:?}");
                assert_eq!(read(pasteboard, HTML_TYPE), None, "{other:?}");
                assert_eq!(read(pasteboard, PLAIN_TEXT_TYPE).as_deref(), Some(other.as_bytes()));
            }

            // Another program's write once the text was compared: its contents
            // stay its own, with no HTML type declared on them.
            for other in ["something else", text] {
                let mark = write_text(pasteboard, text);
                let write = || {
                    write_text(pasteboard, other);
                };
                assert_eq!(add_html_with(pasteboard, mark, text.as_bytes(), &html, write), Ok(CHANGED), "{other:?}");
                assert!(!declares(pasteboard, HTML_TYPE), "{other:?}");
                assert_eq!(read(pasteboard, PLAIN_TEXT_TYPE).as_deref(), Some(other.as_bytes()));
            }

            // Other text under the count the add holds to: the start of the
            // copy's, or the copy's with one character more.
            for other in ["=1+1\ta", &format!("{text}x")] {
                let mark = write_text(pasteboard, other);
                assert_eq!(add_html_to(pasteboard, mark, text.as_bytes(), &html), Ok(OTHER_TEXT), "{other:?}");
                assert_eq!(read(pasteboard, HTML_TYPE), None, "{other:?}");
                assert_eq!(change_count(pasteboard), mark);
            }
        });
    }
}
