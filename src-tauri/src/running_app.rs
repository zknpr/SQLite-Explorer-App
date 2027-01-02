//! A start while the app is already running (Windows, Linux): the new process hands its files to
//! the running app, which opens them as tabs, and ends. macOS does this itself (`RunEvent::Opened`).
//!
//! The rule over everything here: a file is never lost. Whatever goes wrong, a running app that
//! hangs, is ending or is not the user's, the start goes on as a copy of its own, as every start did
//! before, and becomes the running app if the other is gone soon (`RunningApp::beside`). So the running
//! app answers only once it has the files (`TAKEN`, from its main thread), and a start that has waited
//! long enough says that it gives up (`GIVEN_UP`), which the running app looks for right before it
//! takes anything: nothing is opened twice. Only a process stopped between that look and
//! its answer for longer than `Waits::given_up` would open a file the start opens too.
//!
//! Explorer starts one process for each file of a selection, so with the app closed they all come at
//! once: one becomes the app, and the others wait for it to have started (`STARTING`).
//!
//! What crosses is paths, one way, and nothing comes back but the answer. A process that can reach the
//! address (this user's own, checked on both sides by the transport) could as well start the app with
//! the same file. The page has no part in it: no command, no capability.

use std::ffi::{OsStr, OsString};
use std::io;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

#[cfg(windows)]
pub(crate) use crate::running_app_pipe as transport;
#[cfg(unix)]
pub(crate) use crate::running_app_socket as transport;

/// The two ends of one start's request.
pub(crate) trait Line: Send {
    fn send(&mut self, bytes: &[u8]) -> io::Result<()>;
    /// Fills `buffer`. `TimedOut` where that takes longer than `deadline`; a deadline that is past
    /// still takes what is there.
    fn receive(&mut self, buffer: &mut [u8], deadline: Instant) -> io::Result<()>;
}

/// Before the length of a request. The last byte is the version: an app updated while it runs is
/// asked by the new one, and refuses what it does not know.
const HEAD: [u8; 8] = *b"SQLXRUN\x01";
/// More than a selection's paths need, and no more than a pipe takes without the other end reading.
pub(crate) const MAX_REQUEST: usize = 64 * 1024;
/// Starts served at once: a selection Explorer opens has 15 files at most.
const MAX_SERVED: usize = 32;

/// The app is still starting: wait longer.
const STARTING: u8 = b'S';
/// The app is running and looks at the files.
const RUNNING: u8 = b'R';
/// The files are the app's now.
const TAKEN: u8 = b'T';
/// The app does not take them.
const NOT_TAKEN: u8 = b'N';
/// From the start: it has waited long enough and opens its files itself.
const GIVEN_UP: u8 = b'G';

/// What a start asks for.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct Request {
    /// The desktop's permission to come to the front that this start was given (Linux). Empty for none.
    pub(crate) activation: String,
    /// Absolute paths and `file://` URLs, as a start gets them.
    pub(crate) files: Vec<OsString>,
}

#[cfg(unix)]
fn as_bytes(text: &OsStr) -> Vec<u8> {
    std::os::unix::ffi::OsStrExt::as_bytes(text).to_vec()
}

#[cfg(unix)]
fn from_bytes(bytes: &[u8]) -> Option<OsString> {
    Some(std::os::unix::ffi::OsStringExt::from_vec(bytes.to_vec()))
}

/// UTF-16 as the system has it: a name can hold half a surrogate pair.
#[cfg(windows)]
fn as_bytes(text: &OsStr) -> Vec<u8> {
    std::os::windows::ffi::OsStrExt::encode_wide(text).flat_map(u16::to_le_bytes).collect()
}

#[cfg(windows)]
fn from_bytes(bytes: &[u8]) -> Option<OsString> {
    let units: Vec<u16> = bytes.chunks_exact(2).map(|unit| u16::from_le_bytes([unit[0], unit[1]])).collect();
    bytes.len().is_multiple_of(2).then(|| std::os::windows::ffi::OsStringExt::from_wide(&units))
}

impl Request {
    /// `None` for one over `MAX_REQUEST`.
    fn encoded(&self) -> Option<Vec<u8>> {
        let mut body = Vec::new();
        for text in std::iter::once(self.activation.as_bytes().to_vec()).chain(self.files.iter().map(|file| as_bytes(file))) {
            body.extend(u32::try_from(text.len()).ok()?.to_le_bytes());
            body.extend(text);
        }
        let mut request = HEAD.to_vec();
        request.extend(u32::try_from(body.len()).ok()?.to_le_bytes());
        request.extend(body);
        (request.len() <= MAX_REQUEST).then_some(request)
    }

    fn receive(line: &mut dyn Line, deadline: Instant) -> io::Result<Request> {
        let refused = || io::Error::from(io::ErrorKind::InvalidData);
        let mut head = [0; HEAD.len() + 4];
        line.receive(&mut head, deadline)?;
        let (magic, length) = head.split_at(HEAD.len());
        let length = u32::from_le_bytes(length.try_into().expect("four bytes")) as usize;
        if magic != HEAD || length > MAX_REQUEST - head.len() {
            return Err(refused());
        }
        let mut body = vec![0; length];
        line.receive(&mut body, deadline)?;
        let mut texts = Vec::new();
        let mut rest = body.as_slice();
        while !rest.is_empty() {
            let (length, after) = rest.split_first_chunk::<4>().ok_or_else(refused)?;
            let (text, after) = after.split_at_checked(u32::from_le_bytes(*length) as usize).ok_or_else(refused)?;
            texts.push(text);
            rest = after;
        }
        let mut texts = texts.into_iter();
        let activation = String::from_utf8(texts.next().ok_or_else(refused)?.to_vec()).map_err(|_| refused())?;
        let files = texts.map(from_bytes).collect::<Option<_>>().ok_or_else(refused)?;
        Ok(Request { activation, files })
    }
}

/// How long a start waits for the running app.
#[derive(Debug, Clone, Copy)]
struct Waits {
    /// For the first answer, which needs nothing but a thread of the app.
    first: Duration,
    /// For an app that is still starting. And how long an app without the address asks for it.
    starting: Duration,
    /// For a running one to take the files: it looks at them, and its main thread takes them. A file
    /// on a share that does not answer is better waited for by a copy of its own, and an app that hangs is no use.
    running: Duration,
    /// For the answer to `GIVEN_UP`.
    given_up: Duration,
    /// How long it asks again where the app is just ending, or another start is just becoming the app.
    again: Duration,
}

const WAITS: Waits = Waits {
    first: Duration::from_secs(2),
    starting: Duration::from_secs(30),
    running: Duration::from_secs(3),
    given_up: Duration::from_secs(1),
    again: Duration::from_secs(2),
};

#[derive(Debug, PartialEq, Eq)]
enum Asked {
    Taken,
    /// Refused, or the app ended: there may be nobody to ask by now.
    NotTaken,
    /// It hangs.
    GaveUp,
}

fn answer(line: &mut dyn Line, deadline: Instant) -> io::Result<u8> {
    let mut answer = [0];
    line.receive(&mut answer, deadline).map(|()| answer[0])
}

/// The start's side.
fn ask(line: &mut dyn Line, request: &[u8], waits: Waits) -> Asked {
    let asked = line.send(request).and_then(|()| {
        let mut said = answer(line, Instant::now() + waits.first)?;
        if said == STARTING {
            said = answer(line, Instant::now() + waits.starting)?;
        }
        if said == RUNNING {
            said = answer(line, Instant::now() + waits.running)?;
        }
        Ok(said)
    });
    match asked {
        Ok(TAKEN) => return Asked::Taken,
        Err(e) if e.kind() == io::ErrorKind::TimedOut => {}
        _ => return Asked::NotTaken,
    }
    let until = Instant::now() + waits.given_up;
    // Not sent where the app has just hung up, which it does with its answer: that is read below.
    let _ = line.send(&[GIVEN_UP]);
    loop {
        match answer(line, until) {
            Ok(TAKEN) => return Asked::Taken,
            Ok(STARTING | RUNNING) => {}
            _ => return Asked::GaveUp,
        }
    }
}

/// What opens a request in the running app. It has the line, and answers on it (`take`).
type Open = Arc<dyn Fn(Request, Box<dyn Line>) + Send + Sync>;

/// Whether the app takes requests.
enum Phase {
    Starting,
    Running(Open),
    /// It is ending, or is about to be replaced by an update.
    Stopped,
}

struct Shared {
    phase: Mutex<Phase>,
    changed: Condvar,
    served: AtomicUsize,
    address: transport::Address,
    listener: Mutex<Option<Arc<transport::Listener>>>,
    waits: Waits,
}

impl Shared {
    fn set(&self, phase: Phase) {
        *self.phase.lock().unwrap() = phase;
        self.changed.notify_all();
    }

    /// Serves the starts that come to `listener`, unless `RunningApp::stop` came first.
    fn listen(self: &Arc<Self>, listener: transport::Listener) {
        let listener = Arc::new(listener);
        let mut held = self.listener.lock().unwrap();
        if matches!(*self.phase.lock().unwrap(), Phase::Stopped) {
            return listener.stop();
        }
        *held = Some(Arc::clone(&listener));
        let shared = Arc::clone(self);
        std::thread::spawn(move || {
            while let Some(line) = listener.accept() {
                // One past the bound is let go, and starts a copy of its own.
                if shared.served.fetch_add(1, Ordering::AcqRel) < MAX_SERVED {
                    let shared = Arc::clone(&shared);
                    std::thread::spawn(move || {
                        serve(Box::new(line), &shared);
                        shared.served.fetch_sub(1, Ordering::AcqRel);
                    });
                } else {
                    shared.served.fetch_sub(1, Ordering::AcqRel);
                }
            }
        });
    }

    /// Asks for the address once. Whether that settled it: not where another process has it, or a start
    /// this app still serves.
    fn take_address(self: &Arc<Self>) -> bool {
        if self.listener.lock().unwrap().is_some() {
            return true;
        }
        match self.address.listen() {
            Ok(Some(listener)) => self.listen(listener),
            Ok(None) => return false,
            Err(e) => eprintln!("files opened from now on start a copy of the app: {e}"),
        }
        true
    }
}

/// The running app's side, on a thread of its own for each start.
fn serve(mut line: Box<dyn Line>, app: &Shared) {
    let request = match Request::receive(&mut *line, Instant::now() + app.waits.first) {
        Ok(request) => request,
        Err(e) => return eprintln!("not opening what another start asked for: {e}"),
    };
    let mut phase = app.phase.lock().unwrap();
    if matches!(*phase, Phase::Starting) {
        // The start may be gone: found out before anything is opened (`take`).
        let _ = line.send(&[STARTING]);
        phase = app.changed.wait_timeout_while(phase, app.waits.starting, |phase| matches!(phase, Phase::Starting)).unwrap().0;
    }
    let open = match &*phase {
        Phase::Running(open) => Some(Arc::clone(open)),
        _ => None,
    };
    drop(phase);
    match open {
        Some(open) => {
            let _ = line.send(&[RUNNING]);
            open(request, line);
        }
        None => drop(line.send(&[NOT_TAKEN])),
    }
}

/// Answers a start: `opens` opens its files, unless the start has given up or is gone or the app takes
/// none any more (`running`), and says whether it did. An update hides the windows from another thread:
/// where the app stopped while the files were opened, the start opens them too. Twice is better than
/// where nobody sees them. This runs on the main thread, where nothing may wait.
pub(crate) fn take(mut line: Box<dyn Line>, running: impl Fn() -> bool, opens: impl FnOnce() -> bool) {
    let waiting = matches!(answer(&mut *line, Instant::now()), Err(e) if e.kind() == io::ErrorKind::TimedOut);
    let taken = waiting && running() && opens() && running();
    if let Err(e) = line.send(&[if taken { TAKEN } else { NOT_TAKEN }]) {
        if taken {
            eprintln!("another start asked for files and ended before it was told they are open: {e}");
        }
    }
}

/// The address, held by the app that is running or asked for by one that goes on by itself.
pub(crate) struct RunningApp {
    shared: Arc<Shared>,
}

impl RunningApp {
    fn new(address: transport::Address, waits: Waits) -> RunningApp {
        let (phase, changed) = (Mutex::new(Phase::Starting), Condvar::new());
        let shared = Arc::new(Shared { phase, changed, served: AtomicUsize::new(0), address, listener: Mutex::new(None), waits });
        RunningApp { shared }
    }

    fn at(address: transport::Address, listener: transport::Listener, waits: Waits) -> RunningApp {
        let app = RunningApp::new(address, waits);
        app.shared.listen(listener);
        app
    }

    /// A copy beside a process that has the address and did not take its files. One that crashed is gone
    /// once the system has looked at it, seconds later. One that only hung keeps the address.
    fn beside(address: transport::Address, waits: Waits) -> RunningApp {
        let app = RunningApp::new(address, waits);
        app.asks();
        app
    }

    /// Asks for the address, for a while, unless the app ends first.
    fn asks(&self) {
        let shared = Arc::clone(&self.shared);
        std::thread::spawn(move || {
            let mut until = Instant::now() + shared.waits.starting;
            while Instant::now() < until {
                std::thread::sleep(Duration::from_millis(25));
                if matches!(*shared.phase.lock().unwrap(), Phase::Stopped) || shared.take_address() {
                    return;
                }
                // Counted from when the last start from before is served: its file can be on a volume that does not answer.
                if shared.served.load(Ordering::Acquire) > 0 {
                    until = Instant::now() + shared.waits.starting;
                }
            }
            eprintln!("another copy of the app opens files from now on");
        });
    }

    /// The app has started: what waited is opened now.
    pub(crate) fn opens(&self, open: impl Fn(Request, Box<dyn Line>) + Send + Sync + 'static) {
        self.shared.set(Phase::Running(Arc::new(open)));
    }

    /// Whether it takes files now. Asked right before they are opened and right after (`take`): a request can be
    /// on its way to the main thread, or on it, when `stop` comes.
    pub(crate) fn takes(&self) -> bool {
        matches!(*self.shared.phase.lock().unwrap(), Phase::Running(_))
    }

    /// Takes nothing more and gives the address up, before the app ends or is replaced: the next
    /// start is an app of its own.
    pub(crate) fn stop(&self) {
        self.shared.set(Phase::Stopped);
        if let Some(listener) = self.shared.listener.lock().unwrap().take() {
            listener.stop();
        }
    }

    /// After `stop`, where the app goes on after all. On Windows the address is taken for as long as a
    /// start that came before `stop` is served, so it is asked for until that is over. Another start may
    /// have it by now, and keeps it.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub(crate) fn go_on(&self, open: impl Fn(Request, Box<dyn Line>) + Send + Sync + 'static) {
        self.opens(open);
        if !self.shared.take_address() {
            self.asks();
        }
    }
}

/// How a start goes on.
pub(crate) enum Start {
    /// The running app has its files: this process ends.
    HandedOver,
    /// As an app of its own, which takes the files of later starts where it could take the address, or can soon.
    Here(Option<RunningApp>),
}

/// Hands `request` to the app running at `address`, or becomes it.
fn start_at(address: transport::Address, request: &Request, waits: Waits) -> Start {
    let Some(request) = request.encoded() else {
        eprintln!("too many files for the running app: opening them here");
        return Start::Here(None);
    };
    let until = Instant::now() + waits.again;
    loop {
        let asked = match address.connect() {
            Ok(Some(mut line)) => ask(&mut line, &request, waits),
            Ok(None) => match address.listen() {
                Ok(Some(listener)) => return Start::Here(Some(RunningApp::at(address, listener, waits))),
                Ok(None) => Asked::NotTaken,
                Err(e) => {
                    eprintln!("files opened from now on start a copy of the app: {e}");
                    return Start::Here(None);
                }
            },
            // On Windows also a process that crashed, once a start has taken the one free end of its pipe.
            Err(e) => {
                eprintln!("could not ask the running app: {e}");
                return Start::Here(Some(RunningApp::beside(address, waits)));
            }
        };
        match asked {
            Asked::Taken => return Start::HandedOver,
            Asked::NotTaken if Instant::now() < until => std::thread::sleep(Duration::from_millis(25)),
            Asked::NotTaken | Asked::GaveUp => {
                eprintln!("the running app did not take the files: opening them here");
                return Start::Here(Some(RunningApp::beside(address, waits)));
            }
        }
    }
}

/// Whether this build hands files over. A build for tests or development does not: it would send its
/// files to the installed app. `SQLITE_EXPLORER_QA_RUNNING_APP=1` lets a debug build do it, to try this.
fn takes_part() -> bool {
    if cfg!(any(feature = "qa-webdriver", feature = "qa-ipc-bench", feature = "qa-updater")) {
        return false;
    }
    !cfg!(debug_assertions) || std::env::var_os("SQLITE_EXPLORER_QA_RUNNING_APP").is_some_and(|value| value == "1")
}

/// The first thing a start does, before any window or webview: hands `files` to the running app,
/// or goes on.
pub(crate) fn start(files: Vec<OsString>) -> Start {
    if !takes_part() {
        return Start::Here(None);
    }
    match transport::Address::of_this_session() {
        Ok(Some(address)) => start_at(address, &Request { activation: activation(), files }, WAITS),
        Ok(None) => Start::Here(None),
        Err(e) => {
            eprintln!("files opened from now on start a copy of the app: {e}");
            Start::Here(None)
        }
    }
}

/// What the desktop gave this start so that its window may come to the front: the Wayland token, or
/// the startup notification's id. Read before GTK starts, which takes it out of the environment.
#[cfg(target_os = "linux")]
fn activation() -> String {
    ["XDG_ACTIVATION_TOKEN", "DESKTOP_STARTUP_ID"].into_iter().find_map(|name| std::env::var(name).ok().filter(|id| !id.is_empty())).unwrap_or_default()
}

/// Windows: the transport lets the running app come to the front as it asks (`AllowSetForegroundWindow`).
#[cfg(not(target_os = "linux"))]
fn activation() -> String {
    String::new()
}

/// When the user started what `activation` was given to, in X11's time: a window manager lets no
/// window come to the front for an older reason than what the user did last. 0, "now", where it does
/// not say, as a Wayland token.
#[cfg(any(test, target_os = "linux"))]
pub(crate) fn time_of(activation: &str) -> u32 {
    activation.rsplit_once("_TIME").and_then(|(_, time)| time.parse().ok()).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    const SHORT: Waits = Waits {
        first: Duration::from_secs(20),
        starting: Duration::from_secs(20),
        running: Duration::from_secs(20),
        given_up: Duration::from_secs(20),
        again: Duration::from_secs(20),
    };

    /// An address of the test's own. Kept: what has to live as long.
    #[cfg(unix)]
    fn address(kept: &tempfile::TempDir) -> transport::Address {
        transport::Address::in_folder(kept.path().join("app"), &[])
    }

    #[cfg(windows)]
    fn address(kept: &str) -> transport::Address {
        transport::Address::named(kept)
    }

    /// Short: a socket's path has little room.
    #[cfg(unix)]
    fn place() -> tempfile::TempDir {
        tempfile::Builder::new().prefix("sqlx-run").tempdir_in("/tmp").unwrap()
    }

    #[cfg(windows)]
    fn place() -> String {
        static PLACES: AtomicUsize = AtomicUsize::new(0);
        format!("test-{}-{}", std::process::id(), PLACES.fetch_add(1, Ordering::Relaxed))
    }

    fn files(names: &[&str]) -> Request {
        Request { activation: "token".into(), files: names.iter().map(OsString::from).collect() }
    }

    fn becomes_the_app(start: Start) -> RunningApp {
        match start {
            Start::Here(Some(app)) => app,
            Start::Here(None) => panic!("a copy that takes no files"),
            Start::HandedOver => panic!("handed over"),
        }
    }

    /// Opens everything and says what.
    fn opens_all(app: &RunningApp) -> mpsc::Receiver<Request> {
        let (opened, all) = mpsc::channel();
        app.opens(move |request, line| take(line, || true, || opened.send(request).is_ok()));
        all
    }

    fn has_it(app: &RunningApp) -> bool {
        app.shared.listener.lock().unwrap().is_some()
    }

    /// Waits until `app` has the address: a process another test starts just then holds what it was let go
    /// with (the lock's file, elsewhere than on Windows) until it has become its own program.
    fn has_the_address(app: &RunningApp) {
        let until = Instant::now() + SHORT.first;
        while !has_it(app) {
            assert!(Instant::now() < until, "it does not have the address");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn a_start_hands_its_files_to_the_running_app() {
        let place = place();
        let app = becomes_the_app(start_at(address(&place), &files(&["/first.db"]), SHORT));
        let opened = opens_all(&app);
        let asked = files(&["/a.db", "/with a space|and a bar.db", "file:///b%20c.db"]);
        assert!(matches!(start_at(address(&place), &asked, SHORT), Start::HandedOver));
        assert_eq!(opened.try_iter().collect::<Vec<_>>(), [asked]);
        assert!(matches!(start_at(address(&place), &files(&[]), SHORT), Start::HandedOver), "no file: a new window");
        assert_eq!(opened.try_iter().collect::<Vec<_>>(), [files(&[])]);
    }

    /// Names the system takes and no text can hold arrive as they are.
    #[test]
    fn a_name_that_is_no_text_arrives_as_it_is() {
        #[cfg(unix)]
        let odd = from_bytes(b"/not \xff\xfe text.db").unwrap();
        #[cfg(windows)]
        let odd = from_bytes(&[0x43, 0, 0x3a, 0, 0x5c, 0, 0x00, 0xd8]).unwrap();
        assert!(odd.to_str().is_none());
        let place = place();
        let app = becomes_the_app(start_at(address(&place), &files(&[]), SHORT));
        let opened = opens_all(&app);
        let asked = Request { activation: String::new(), files: vec![odd] };
        assert!(matches!(start_at(address(&place), &asked, SHORT), Start::HandedOver));
        assert_eq!(opened.try_iter().collect::<Vec<_>>(), [asked]);
    }

    /// Explorer starts a process for each selected file. One becomes the app; the others wait until it
    /// has started, and every file is opened once.
    #[test]
    fn of_many_starts_at_once_one_becomes_the_app_and_gets_the_other_files() {
        let place = place();
        let (started, starts) = mpsc::channel();
        std::thread::scope(|scope| {
            for at in 0..15 {
                let (address, started) = (address(&place), started.clone());
                scope.spawn(move || started.send((at, start_at(address, &files(&[&format!("/{at}.db")]), SHORT))).unwrap());
            }
            let (first, start) = starts.recv_timeout(SHORT.first).unwrap();
            let app = becomes_the_app(start);
            assert!(starts.recv_timeout(Duration::from_millis(300)).is_err(), "the others wait for the app to have started");
            let opened = opens_all(&app);
            for _ in 1..15 {
                assert!(matches!(starts.recv_timeout(SHORT.first).unwrap().1, Start::HandedOver));
            }
            let mut names: Vec<_> = opened.try_iter().flat_map(|request| request.files).collect();
            names.push(format!("/{first}.db").into());
            names.sort();
            let mut all: Vec<_> = (0..15).map(|at| OsString::from(format!("/{at}.db"))).collect();
            all.sort();
            assert_eq!(names, all);
        });
    }

    /// An app that hangs: the start opens its files itself, and the app does not open them later.
    #[test]
    fn a_start_gives_up_on_an_app_that_hangs_which_then_opens_nothing() {
        let place = place();
        let waits = Waits { running: Duration::from_millis(50), given_up: Duration::from_millis(50), ..SHORT };
        let app = becomes_the_app(start_at(address(&place), &files(&[]), waits));
        let (asked, hung) = mpsc::channel();
        app.opens(move |_, line| asked.send(line).unwrap());
        let copy = becomes_the_app(start_at(address(&place), &files(&["/a.db"]), waits));
        take(hung.recv().unwrap(), || true, || panic!("opened twice"));
        // It hangs no more, and its address is still its own.
        let opened = opens_all(&app);
        std::thread::sleep(Duration::from_millis(200));
        assert!(!has_it(&copy));
        assert!(matches!(start_at(address(&place), &files(&["/b.db"]), SHORT), Start::HandedOver));
        assert_eq!(opened.try_iter().collect::<Vec<_>>(), [files(&["/b.db"])]);
    }

    /// A process that crashed answers nothing and keeps the address for as long as the system looks at it.
    /// The starts meanwhile open their own files, and one of them is the app once it is gone, unless it ends first.
    #[test]
    fn a_start_beside_a_process_that_crashed_is_the_app_once_that_is_gone() {
        let waits = Waits { first: Duration::from_millis(50), given_up: Duration::from_millis(50), ..SHORT };
        for ends in [false, true] {
            let place = place();
            let crashed = address(&place).listen().unwrap().expect("nobody else is there");
            // On Windows nothing is left to connect to for the second.
            let copies = ["/a.db", "/b.db"].map(|file| becomes_the_app(start_at(address(&place), &files(&[file]), waits)));
            assert!(!copies.iter().any(has_it), "the address is taken");
            if ends {
                copies.iter().for_each(RunningApp::stop);
            }
            drop(crashed);
            if ends {
                std::thread::sleep(Duration::from_millis(200));
                assert!(!copies.iter().any(has_it));
                becomes_the_app(start_at(address(&place), &files(&["/c.db"]), SHORT));
                continue;
            }
            let until = Instant::now() + SHORT.first;
            while !copies.iter().any(has_it) {
                assert!(Instant::now() < until, "no copy has the address");
                std::thread::sleep(Duration::from_millis(10));
            }
            let (opened, all) = mpsc::channel();
            std::thread::scope(|scope| {
                let start = scope.spawn(|| start_at(address(&place), &files(&["/c.db"]), SHORT));
                std::thread::sleep(Duration::from_millis(100));
                assert!(!start.is_finished(), "it waits for the copy to have started");
                for copy in &copies {
                    let opened = opened.clone();
                    copy.opens(move |request, line| take(line, || true, || opened.send(request).is_ok()));
                }
                assert!(matches!(start.join().unwrap(), Start::HandedOver));
            });
            assert_eq!(all.try_iter().collect::<Vec<_>>(), [files(&["/c.db"])]);
            assert_eq!(copies.iter().filter(|copy| has_it(copy)).count(), 1);
            // The other is the app after it.
            let (first, other) = if has_it(&copies[0]) { (&copies[0], &copies[1]) } else { (&copies[1], &copies[0]) };
            first.stop();
            has_the_address(other);
        }
    }

    /// The answer of an app that took the files crosses the start's giving up: the start believes it.
    #[test]
    fn files_taken_just_as_the_start_gives_up_are_the_apps() {
        let place = place();
        let waits = Waits { running: Duration::from_millis(50), ..SHORT };
        let app = becomes_the_app(start_at(address(&place), &files(&[]), waits));
        app.opens(move |_, mut line| {
            std::thread::sleep(Duration::from_millis(300));
            line.send(&[TAKEN]).unwrap();
            // The end is kept until the start has read it.
            let _ = line.receive(&mut [0; 2], Instant::now() + SHORT.first);
        });
        assert!(matches!(start_at(address(&place), &files(&["/a.db"]), waits), Start::HandedOver));
    }

    /// The app took the files and hung up before the start said that it gives up: the answer is there to be read.
    #[test]
    fn files_taken_right_before_the_start_gives_up_are_the_apps() {
        struct HungUp(Vec<Option<u8>>);
        impl Line for HungUp {
            fn send(&mut self, bytes: &[u8]) -> io::Result<()> {
                if bytes == [GIVEN_UP] { Err(io::ErrorKind::BrokenPipe.into()) } else { Ok(()) }
            }
            fn receive(&mut self, buffer: &mut [u8], _: Instant) -> io::Result<()> {
                buffer[0] = self.0.remove(0).ok_or(io::ErrorKind::TimedOut)?;
                Ok(())
            }
        }
        assert_eq!(ask(&mut HungUp(vec![Some(RUNNING), None, Some(TAKEN)]), b"", SHORT), Asked::Taken);
        assert_eq!(ask(&mut HungUp(vec![Some(RUNNING), None, None]), b"", SHORT), Asked::GaveUp);
    }

    /// The app does not take them, and goes on not taking them: opened by the start.
    #[test]
    fn a_start_opens_what_the_app_refuses() {
        let place = place();
        let waits = Waits { again: Duration::from_millis(100), ..SHORT };
        let app = becomes_the_app(start_at(address(&place), &files(&[]), waits));
        app.opens(|_, line| take(line, || true, || false));
        assert!(!has_it(&becomes_the_app(start_at(address(&place), &files(&["/a.db"]), waits))));
    }

    /// An app that is ending gives the address up first: the next start, its own restart after an update too,
    /// is the app then, also one that asked it just before.
    #[test]
    fn the_start_after_an_app_that_ends_is_the_app() {
        let place = place();
        let app = becomes_the_app(start_at(address(&place), &files(&[]), SHORT));
        let next = std::thread::scope(|scope| {
            let waiting = scope.spawn(|| start_at(address(&place), &files(&["/a.db"]), SHORT));
            std::thread::sleep(Duration::from_millis(100));
            app.stop();
            becomes_the_app(waiting.join().unwrap())
        });
        app.stop();
        let opened = opens_all(&next);
        assert!(matches!(start_at(address(&place), &files(&["/b.db"]), SHORT), Start::HandedOver));
        assert_eq!(opened.try_iter().count(), 1);

        // Windows: an update whose installer did not start.
        next.stop();
        let (opened, again) = mpsc::channel();
        next.go_on(move |request, line| take(line, || true, || opened.send(request).is_ok()));
        has_the_address(&next);
        assert!(matches!(start_at(address(&place), &files(&["/c.db"]), SHORT), Start::HandedOver));
        assert_eq!(again.try_iter().count(), 1);
    }

    /// Windows: an update's installer did not start while a start was still served, whose end of the pipe
    /// keeps the name taken. The app has it again once that start is let go, unless it ends first. (The start,
    /// which asks for it too from then on, is given no time to here.)
    #[test]
    fn an_app_that_goes_on_has_the_address_again_once_the_starts_before_are_let_go() {
        for ends in [false, true] {
            let place = place();
            let app = becomes_the_app(start_at(address(&place), &files(&[]), SHORT));
            let (asked, served) = mpsc::channel();
            app.opens(move |_, line| asked.send(line).unwrap());
            let (opened, again) = mpsc::channel();
            let at = address(&place);
            std::thread::scope(|scope| {
                let waits = Waits { starting: Duration::ZERO, again: Duration::ZERO, ..SHORT };
                let start = scope.spawn(move || start_at(at, &files(&["/a.db"]), waits));
                let line = served.recv().unwrap();
                app.stop();
                app.go_on(move |request, line| take(line, || true, || opened.send(request).is_ok()));
                #[cfg(windows)]
                assert!(!has_it(&app), "the pipe's name is taken");
                if ends {
                    app.stop();
                }
                take(line, || false, || panic!("opened"));
                assert!(!has_it(&becomes_the_app(start.join().unwrap())));
            });
            if ends {
                std::thread::sleep(Duration::from_millis(200));
                assert!(!has_it(&app));
                becomes_the_app(start_at(address(&place), &files(&["/b.db"]), SHORT));
                continue;
            }
            has_the_address(&app);
            assert!(matches!(start_at(address(&place), &files(&["/b.db"]), SHORT), Start::HandedOver));
            assert_eq!(again.try_iter().count(), 1);
        }
    }

    /// A request that is on its way to the main thread when the app stops taking them, or whose files are
    /// just being opened there: opened by its start.
    #[test]
    fn a_request_that_crosses_the_apps_end_is_not_the_apps() {
        for opening in [false, true] {
            let place = place();
            let app = becomes_the_app(start_at(address(&place), &files(&[]), SHORT));
            let (asked, on_its_way) = mpsc::channel();
            app.opens(move |_, line| asked.send(line).unwrap());
            assert!(app.takes());
            std::thread::scope(|scope| {
                let start = scope.spawn(|| start_at(address(&place), &files(&["/a.db"]), Waits { again: Duration::ZERO, ..SHORT }));
                let line = on_its_way.recv().unwrap();
                if !opening {
                    app.stop();
                }
                let opens = || {
                    assert!(opening, "opened by an app that has stopped");
                    app.stop();
                    true
                };
                take(line, || app.takes(), opens);
                assert!(matches!(start.join().unwrap(), Start::Here(_)));
            });
        }
    }

    /// An app that goes on asks for the address for as long as it serves a start that came before, whose
    /// file can be on a volume that does not answer. On Windows that start's end of the pipe keeps the
    /// name taken; elsewhere another app has the address here.
    #[test]
    fn an_app_that_goes_on_asks_for_the_address_while_it_serves_a_start() {
        let place = place();
        let soon = Duration::from_millis(50);
        let waits = Waits { starting: soon, running: soon, given_up: soon, again: Duration::ZERO, ..SHORT };
        let app = becomes_the_app(start_at(address(&place), &files(&[]), waits));
        let (answers, volume) = mpsc::channel::<()>();
        let volume = Mutex::new(volume);
        app.opens(move |_, line| {
            volume.lock().unwrap().recv_timeout(SHORT.first).expect("the volume answers in the end");
            take(line, || true, || panic!("opened, and the start has given up"));
        });
        let alone = Waits { starting: Duration::ZERO, ..waits };
        assert!(!has_it(&becomes_the_app(start_at(address(&place), &files(&["/a.db"]), alone))));
        app.stop();
        #[cfg(unix)]
        let other = becomes_the_app(start_at(address(&place), &files(&[]), SHORT));
        app.go_on(|_, line| take(line, || true, || true));
        std::thread::sleep(8 * soon);
        assert!(!has_it(&app), "the address is taken");
        #[cfg(unix)]
        other.stop();
        #[cfg(windows)]
        answers.send(()).unwrap();
        has_the_address(&app);
        #[cfg(unix)]
        answers.send(()).unwrap();
    }

    /// What is not a request of this version is refused before anything is opened or much is read.
    #[test]
    fn a_request_that_is_not_one_opens_nothing() {
        let place = place();
        let app = becomes_the_app(start_at(address(&place), &files(&[]), SHORT));
        app.opens(|request, _| panic!("opened {request:?}"));
        let whole = files(&["/a.db"]).encoded().unwrap();
        let with = |at: usize, byte: u8| {
            let mut changed = whole.clone();
            changed[at] = byte;
            changed
        };
        let refused = [
            ("another version", with(HEAD.len() - 1, 2)),
            ("no request", b"GET / HTTP/1.1\r\n\r\n".to_vec()),
            ("longer than any", with(HEAD.len() + 2, 0xff)),
            ("a text longer than the request", with(HEAD.len() + 4, 0xff)),
            ("a rest", with(HEAD.len() + 4, 4)),
        ];
        for (case, bytes) in refused {
            let mut line = address(&place).connect().unwrap().expect("the app");
            line.send(&bytes).unwrap();
            let refused = line.receive(&mut [0], Instant::now() + SHORT.first).map_err(|e| e.kind());
            assert!(matches!(refused, Err(io::ErrorKind::UnexpectedEof | io::ErrorKind::ConnectionReset)), "{case}: {refused:?}");
        }
        assert_eq!(files(&[&"x".repeat(MAX_REQUEST)]).encoded(), None);
    }

    /// The socket a crash leaves is nobody.
    #[cfg(unix)]
    #[test]
    fn what_a_crash_leaves_does_not_stop_the_next_start() {
        let place = place();
        let app = becomes_the_app(start_at(address(&place), &files(&[]), SHORT));
        let left = std::fs::read_dir(place.path().join("app")).unwrap().map(|entry| entry.unwrap().path()).find(|path| path.extension().unwrap() == "sock").unwrap();
        app.stop();
        drop(std::os::unix::net::UnixListener::bind(&left).unwrap());
        assert!(left.exists());
        becomes_the_app(start_at(address(&place), &files(&[]), SHORT));
    }

    /// A folder others can enter, or a link to one, is not used, and every screen has its own app.
    #[cfg(unix)]
    #[test]
    fn the_address_is_the_users_own_and_the_screens() {
        use std::os::unix::fs::PermissionsExt;
        let place = place();
        let open = place.path().join("app");
        std::fs::create_dir(&open).unwrap();
        std::fs::set_permissions(&open, PermissionsExt::from_mode(0o755)).unwrap();
        assert!(matches!(start_at(address(&place), &files(&[]), SHORT), Start::Here(None)));
        assert_eq!(std::fs::read_dir(&open).unwrap().count(), 0);
        let private = place.path().join("private");
        std::fs::create_dir(&private).unwrap();
        std::fs::set_permissions(&private, PermissionsExt::from_mode(0o700)).unwrap();
        std::fs::remove_dir(&open).unwrap();
        std::os::unix::fs::symlink(&private, &open).unwrap();
        assert!(matches!(start_at(address(&place), &files(&[]), SHORT), Start::Here(None)));

        let on = |screen: &str| transport::Address::in_folder(private.clone(), &[None, Some(screen.into())]);
        let here = becomes_the_app(start_at(on(":0"), &files(&[]), SHORT));
        let _there = becomes_the_app(start_at(on(":10"), &files(&[]), SHORT));
        let _second = becomes_the_app(start_at(on(":0.1"), &files(&[]), SHORT));
        let opened = opens_all(&here);
        assert!(matches!(start_at(on(":0.0"), &files(&["/a.db"]), SHORT), Start::HandedOver), "the same screen as :0");
        assert_eq!(opened.try_iter().count(), 1);
    }

    #[test]
    fn the_time_of_a_start_is_read_from_its_notification() {
        assert_eq!(time_of("thunar-1234-host-/usr/bin/app-3_TIME8812345"), 8812345);
        assert_eq!(time_of("a-wayland-token"), 0);
        assert_eq!(time_of("odd_TIME"), 0);
    }
}
