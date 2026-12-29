//! Windows: where a start finds the running app (`running_app`), a named pipe. Its name holds the
//! session and the user, its access list names this user alone, and it takes nobody from another
//! computer. Only one process can make its first instance: that one is the running app. Both ends ask
//! the system who the other is.
//!
//! A copy started as administrator takes no part, on either side: a file opened from Explorer must
//! not run with those rights, and one opened with them must not end up in a copy without.

use std::io;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{
    ERROR_ACCESS_DENIED, ERROR_BROKEN_PIPE, ERROR_FILE_NOT_FOUND, ERROR_IO_PENDING, ERROR_NO_DATA, ERROR_OPERATION_ABORTED,
    ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED, ERROR_PIPE_NOT_CONNECTED, GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE,
    WAIT_OBJECT_0,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, ReadFile, WriteFile, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, OPEN_EXISTING, PIPE_ACCESS_DUPLEX,
    SECURITY_IDENTIFICATION, SECURITY_SQOS_PRESENT,
};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, GetNamedPipeClientProcessId, GetNamedPipeServerProcessId, WaitNamedPipeW,
    PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
};
use windows_sys::Win32::System::Threading::{CreateEventW, SetEvent, WaitForMultipleObjects, WaitForSingleObject, INFINITE};
use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
use windows_sys::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow;

use crate::running_app::{Line, MAX_REQUEST};
use crate::windows_security::{is_a_process_like_this, runs_as_administrator, this_user_and_session, OwnerOnly};

/// One end of a pipe. Its calls are overlapped, so that each can be given up at its deadline.
pub(crate) struct PipeLine {
    pipe: OwnedHandle,
    /// Set when the call under way ends. One call at a time: every use takes `&mut self`.
    ended: OwnedHandle,
}

fn last_error() -> u32 {
    io::Error::last_os_error().raw_os_error().unwrap_or_default() as u32
}

fn error(code: u32) -> io::Error {
    match code {
        ERROR_OPERATION_ABORTED => io::ErrorKind::TimedOut.into(),
        ERROR_BROKEN_PIPE | ERROR_PIPE_NOT_CONNECTED | ERROR_NO_DATA => io::ErrorKind::UnexpectedEof.into(),
        code => io::Error::from_raw_os_error(code as i32),
    }
}

fn owned(handle: windows_sys::Win32::Foundation::HANDLE) -> io::Result<OwnedHandle> {
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: a new handle from the call just made, which nothing else owns.
    Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
}

/// An event that stays set until the next overlapped call, which the system resets it for as it begins.
fn event() -> io::Result<OwnedHandle> {
    // SAFETY: no attributes and no name.
    owned(unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) })
}

impl PipeLine {
    fn new(pipe: OwnedHandle) -> io::Result<PipeLine> {
        Ok(PipeLine { pipe, ended: event()? })
    }

    /// Runs one overlapped call to its end and answers the bytes it moved. `wait` returns when it has
    /// ended or is to be given up. `TimedOut` where it was.
    fn overlapped(&mut self, call: impl FnOnce(*mut OVERLAPPED) -> i32, wait: impl FnOnce(&OwnedHandle)) -> io::Result<usize> {
        // SAFETY: all zero is a valid OVERLAPPED.
        let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
        overlapped.hEvent = self.ended.as_raw_handle();
        if call(&mut overlapped) == 0 {
            match last_error() {
                ERROR_IO_PENDING => {
                    wait(&self.ended);
                    // Nothing to cancel where it has ended. SAFETY: the handle and `overlapped` are live.
                    unsafe { CancelIoEx(self.pipe.as_raw_handle(), &overlapped) };
                }
                code => return Err(error(code)),
            }
        }
        let mut moved = 0;
        // Waits for the end, a cancelled call's too: until then the system may write to `overlapped` and
        // the caller's buffer. SAFETY: as above.
        if unsafe { GetOverlappedResult(self.pipe.as_raw_handle(), &overlapped, &mut moved, 1) } == 0 {
            return Err(error(last_error()));
        }
        Ok(moved as usize)
    }
}

fn wait_until(ended: &OwnedHandle, deadline: Instant) {
    let left = deadline.saturating_duration_since(Instant::now()).as_millis().min(u128::from(INFINITE - 1)) as u32;
    // SAFETY: the event is live. Whatever it answers, `overlapped` finds out how the call ended.
    unsafe { WaitForSingleObject(ended.as_raw_handle(), left) };
}

impl Line for PipeLine {
    fn send(&mut self, bytes: &[u8]) -> io::Result<()> {
        let pipe = self.pipe.as_raw_handle();
        let length = bytes.len() as u32;
        let deadline = Instant::now() + Duration::from_secs(1);
        // SAFETY: `bytes` outlives the call, which `overlapped` runs to its end.
        let sent = self.overlapped(
            |overlapped| unsafe { WriteFile(pipe, bytes.as_ptr(), length, std::ptr::null_mut(), overlapped) },
            |ended| wait_until(ended, deadline),
        )?;
        if sent == bytes.len() { Ok(()) } else { Err(io::ErrorKind::WriteZero.into()) }
    }

    fn receive(&mut self, buffer: &mut [u8], deadline: Instant) -> io::Result<()> {
        let mut filled = 0;
        while filled < buffer.len() {
            let pipe = self.pipe.as_raw_handle();
            let rest = &mut buffer[filled..];
            let (at, length) = (rest.as_mut_ptr(), rest.len() as u32);
            // SAFETY: `rest` outlives the call, which `overlapped` runs to its end.
            filled += self.overlapped(
                |overlapped| unsafe { ReadFile(pipe, at, length, std::ptr::null_mut(), overlapped) },
                |ended| wait_until(ended, deadline),
            )?;
        }
        Ok(())
    }
}

pub(crate) struct Address {
    name: Vec<u16>,
}

impl Address {
    /// `None` for a copy started as administrator.
    pub(crate) fn of_this_session() -> io::Result<Option<Address>> {
        if runs_as_administrator()? {
            return Ok(None);
        }
        Ok(Some(Address::named(&this_user_and_session()?)))
    }

    pub(crate) fn named(name: &str) -> Address {
        Address { name: format!(r"\\.\pipe\xyz.zknpr.sqlite-explorer-{name}").encode_utf16().chain(Some(0)).collect() }
    }

    /// The running app, or `None` for nobody there. Lets it come to the front, which this process may
    /// as long as the user's click that started it is the last thing they did.
    pub(crate) fn connect(&self) -> io::Result<Option<PipeLine>> {
        let until = Instant::now() + Duration::from_secs(2);
        let pipe = loop {
            // Identification only: the other end can ask who this is, not act as it. SAFETY: the name ends in NUL.
            let opened = owned(unsafe {
                CreateFileW(
                    self.name.as_ptr(),
                    GENERIC_READ | GENERIC_WRITE,
                    0,
                    std::ptr::null(),
                    OPEN_EXISTING,
                    FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                    std::ptr::null_mut(),
                )
            });
            match opened {
                Ok(pipe) => break pipe,
                Err(e) => match e.raw_os_error().unwrap_or_default() as u32 {
                    ERROR_FILE_NOT_FOUND => return Ok(None),
                    // Another start took the free instance, and the app is just making the next one.
                    ERROR_PIPE_BUSY if Instant::now() < until => unsafe {
                        // SAFETY: as above.
                        WaitNamedPipeW(self.name.as_ptr(), 100);
                    },
                    _ => return Err(e),
                },
            }
        };
        let mut app = 0;
        // SAFETY: the handle and `app` are live.
        if unsafe { GetNamedPipeServerProcessId(pipe.as_raw_handle(), &mut app) } == 0 {
            return Err(io::Error::last_os_error());
        }
        if !is_a_process_like_this(app)? {
            return Err(io::Error::other("the process there is another user's or has other rights"));
        }
        // SAFETY: takes a process id. Refused, the app's button flashes in the taskbar instead.
        unsafe { AllowSetForegroundWindow(app) };
        PipeLine::new(pipe).map(Some)
    }

    /// Becomes the running app, or `None` where another process is it.
    pub(crate) fn listen(&self) -> io::Result<Option<Listener>> {
        match instance(&self.name, FILE_FLAG_FIRST_PIPE_INSTANCE) {
            Ok(first) => Ok(Some(Listener {
                name: self.name.clone(),
                next: std::sync::Mutex::new(Some(first)),
                stopped: event()?,
            })),
            Err(e) if e.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32) => Ok(None),
            Err(e) => Err(e),
        }
    }
}

/// One instance of the pipe, for one start.
fn instance(name: &[u16], first: u32) -> io::Result<PipeLine> {
    let private = OwnerOnly::new(false)?;
    let attributes = private.attributes();
    // The buffer takes a whole request, so a start never waits for this end to read. SAFETY: the name
    // ends in NUL, and the attributes point into `private`.
    PipeLine::new(owned(unsafe {
        CreateNamedPipeW(
            name.as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | first,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            PIPE_UNLIMITED_INSTANCES,
            64,
            MAX_REQUEST as u32,
            0,
            &attributes,
        )
    })?)
}

pub(crate) struct Listener {
    name: Vec<u16>,
    /// What the next start connects to. Locked by `accept` as long as it waits.
    next: std::sync::Mutex<Option<PipeLine>>,
    stopped: OwnedHandle,
}

impl Listener {
    /// The next start, or `None` once stopped.
    pub(crate) fn accept(&self) -> Option<PipeLine> {
        let mut next = self.next.lock().unwrap();
        loop {
            let mut line = next.take()?;
            let pipe = line.pipe.as_raw_handle();
            let stopped = self.stopped.as_raw_handle();
            // SAFETY: the handles are live for the length of both calls.
            let connected = line.overlapped(
                |overlapped| unsafe { ConnectNamedPipe(pipe, overlapped) },
                |ended| unsafe {
                    WaitForMultipleObjects(2, [ended.as_raw_handle(), stopped].as_ptr(), 0, INFINITE);
                },
            );
            // SAFETY: the event is live.
            if unsafe { WaitForSingleObject(stopped, 0) } == WAIT_OBJECT_0 {
                return None;
            }
            // Before this one is served, so that the name is never without an instance to connect to.
            match instance(&self.name, 0) {
                Ok(instance) => *next = Some(instance),
                Err(e) => eprintln!("files opened from now on start a copy of the app: {e}"),
            }
            let checked = match connected {
                Err(e) if e.raw_os_error() != Some(ERROR_PIPE_CONNECTED as i32) => Err(e),
                _ => {
                    let mut start = 0;
                    // SAFETY: the handle and `start` are live.
                    if unsafe { GetNamedPipeClientProcessId(pipe, &mut start) } == 0 {
                        Err(io::Error::last_os_error())
                    } else {
                        is_a_process_like_this(start)
                    }
                }
            };
            match checked {
                Ok(true) => return Some(line),
                Ok(false) => eprintln!("another user, or a process with other rights, asked for a file to be opened: not opened"),
                Err(e) => eprintln!("could not take a file from another start: {e}"),
            }
        }
    }

    /// Returns once the name is free, but for the starts being served.
    pub(crate) fn stop(&self) {
        // SAFETY: the event is live.
        unsafe { SetEvent(self.stopped.as_raw_handle()) };
        // The thread in `accept` holds it until it has seen the event.
        self.next.lock().unwrap().take();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::Security::{
        CreateWellKnownSid, DuplicateTokenEx, SecurityImpersonation, SetTokenInformation, TokenIntegrityLevel, TokenPrimary,
        WinLowLabelSid, SID_AND_ATTRIBUTES, TOKEN_ADJUST_DEFAULT, TOKEN_ASSIGN_PRIMARY, TOKEN_DUPLICATE, TOKEN_MANDATORY_LABEL,
        TOKEN_QUERY,
    };
    use windows_sys::Win32::System::Threading::{
        CreateProcessAsUserW, GetCurrentProcess, OpenProcessToken, TerminateProcess, CREATE_NO_WINDOW, CREATE_SUSPENDED,
        PROCESS_INFORMATION, STARTUPINFOW,
    };

    fn done(ok: windows_sys::core::BOOL) {
        assert_ne!(ok, 0, "{}", io::Error::last_os_error());
    }

    /// A process of this user at a lower integrity level is not this user's app.
    #[test]
    fn a_confined_process_takes_no_part() {
        assert!(is_a_process_like_this(std::process::id()).unwrap());
        let access = TOKEN_QUERY | TOKEN_DUPLICATE | TOKEN_ADJUST_DEFAULT | TOKEN_ASSIGN_PRIMARY;
        let (mut own, mut confined) = (std::ptr::null_mut(), std::ptr::null_mut());
        let mut low = [0u64; 9];
        let mut size = std::mem::size_of_val(&low) as u32;
        let mut command: Vec<u16> = "cmd.exe\0".encode_utf16().collect();
        // SAFETY: every pointer is to a live local of the type and size the call takes; both structures may
        // start as zero. The process never runs: it is ended while still suspended.
        let (process, id) = unsafe {
            done(OpenProcessToken(GetCurrentProcess(), access, &mut own));
            let own = owned(own).unwrap();
            done(DuplicateTokenEx(own.as_raw_handle(), access, std::ptr::null(), SecurityImpersonation, TokenPrimary, &mut confined));
            let confined = owned(confined).unwrap();
            done(CreateWellKnownSid(WinLowLabelSid, std::ptr::null_mut(), low.as_mut_ptr().cast(), &mut size));
            let label = TOKEN_MANDATORY_LABEL { Label: SID_AND_ATTRIBUTES { Sid: low.as_mut_ptr().cast(), Attributes: 0x20 } };
            let length = std::mem::size_of_val(&label) as u32 + size;
            done(SetTokenInformation(confined.as_raw_handle(), TokenIntegrityLevel, (&raw const label).cast(), length));
            let mut startup: STARTUPINFOW = std::mem::zeroed();
            startup.cb = std::mem::size_of_val(&startup) as u32;
            let mut started: PROCESS_INFORMATION = std::mem::zeroed();
            done(CreateProcessAsUserW(
                confined.as_raw_handle(),
                std::ptr::null(),
                command.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                0,
                CREATE_SUSPENDED | CREATE_NO_WINDOW,
                std::ptr::null(),
                std::ptr::null(),
                &startup,
                &mut started,
            ));
            drop(owned(started.hThread));
            (owned(started.hProcess).unwrap(), started.dwProcessId)
        };
        let taken = is_a_process_like_this(id);
        // SAFETY: the process this test started.
        done(unsafe { TerminateProcess(process.as_raw_handle(), 1) });
        assert!(!taken.unwrap());
    }
}
