//! Linux: where a start finds the running app (`running_app`), a Unix socket in the session's runtime
//! folder (`XDG_RUNTIME_DIR`), which only its user can enter. In a folder of the app's own there,
//! made and checked as private, with a lock file beside it: whoever holds the lock is the running
//! app, so the socket a crash left is known for what it is. Both ends ask the system who the other is.

use std::ffi::OsString;
use std::fs::{DirBuilder, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::running_app::Line;

impl Line for UnixStream {
    fn send(&mut self, bytes: &[u8]) -> io::Result<()> {
        self.write_all(bytes)
    }

    fn receive(&mut self, buffer: &mut [u8], deadline: Instant) -> io::Result<()> {
        let mut filled = 0;
        while filled < buffer.len() {
            // Zero would mean no limit.
            let left = deadline.saturating_duration_since(Instant::now()).max(Duration::from_millis(1));
            self.set_read_timeout(Some(left))?;
            match self.read(&mut buffer[filled..]) {
                Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
                Ok(read) => filled += read,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => return Err(io::ErrorKind::TimedOut.into()),
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }
}

pub(crate) struct Address {
    folder: PathBuf,
    name: String,
}

impl Address {
    /// `None` without a runtime folder of this user's own (`su` and `sudo` can keep another's).
    pub(crate) fn of_this_session() -> io::Result<Option<Address>> {
        let Some(runtime) = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from).filter(|folder| folder.is_absolute()) else {
            return Ok(None);
        };
        if !is_private(&runtime)? {
            return Ok(None);
        }
        // One user can have several screens at once, over ssh or VNC, and one runtime folder: a file is
        // opened on the screen it was started from.
        let screen = ["WAYLAND_DISPLAY", "DISPLAY"].map(std::env::var_os);
        Ok(Some(Address::in_folder(runtime.join("sqlite-explorer"), &screen)))
    }

    pub(crate) fn in_folder(folder: PathBuf, screen: &[Option<OsString>]) -> Address {
        let mut digest = ring::digest::Context::new(&ring::digest::SHA256);
        for part in screen {
            let part = part.as_deref().unwrap_or_default().as_bytes();
            // ":0.0" is ":0": Xfce's panel starts programs with the one, its file manager with the other.
            digest.update(part.strip_suffix(b".0").unwrap_or(part));
            digest.update(&[0]);
        }
        // Short: a socket's whole path has room for 107 bytes.
        let name = digest.finish().as_ref()[..8].iter().map(|byte| format!("{byte:02x}")).collect();
        Address { folder, name }
    }

    fn socket(&self) -> PathBuf {
        self.folder.join(format!("{}.sock", self.name))
    }

    /// The running app, or `None` for nobody there.
    pub(crate) fn connect(&self) -> io::Result<Option<UnixStream>> {
        let line = match UnixStream::connect(self.socket()) {
            Ok(line) => line,
            Err(e) if matches!(e.kind(), io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused) => return Ok(None),
            Err(e) => return Err(e),
        };
        if user_of(&line)? != this_user() {
            return Err(io::Error::other("another user listens there"));
        }
        line.set_write_timeout(Some(Duration::from_secs(1)))?;
        Ok(Some(line))
    }

    /// Becomes the running app, or `None` where another process is it.
    pub(crate) fn listen(&self) -> io::Result<Option<Listener>> {
        match DirBuilder::new().mode(0o700).create(&self.folder) {
            Err(e) if e.kind() != io::ErrorKind::AlreadyExists => return Err(e),
            _ => {}
        }
        if !is_private(&self.folder)? {
            return Err(io::Error::other(format!("{} can be entered by others", self.folder.display())));
        }
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(self.folder.join(format!("{}.lock", self.name)))?;
        // SAFETY: the descriptor is open for the length of the call. The lock goes with it, however the process ends.
        if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            let e = io::Error::last_os_error();
            return if e.kind() == io::ErrorKind::WouldBlock { Ok(None) } else { Err(e) };
        }
        let socket = self.socket();
        match std::fs::remove_file(&socket) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
            _ => {}
        }
        let listener = UnixListener::bind(&socket)?;
        Ok(Some(Listener { listener, held: Mutex::new(Some((lock, socket))) }))
    }
}

pub(crate) struct Listener {
    listener: UnixListener,
    /// The lock and the socket's path, until `stop`.
    held: Mutex<Option<(File, PathBuf)>>,
}

impl Listener {
    /// The next start, or `None` once stopped.
    pub(crate) fn accept(&self) -> Option<UnixStream> {
        loop {
            let accepted = self.listener.accept();
            if self.held.lock().unwrap().is_none() {
                // Let go: that start asks again, and finds nobody.
                return None;
            }
            let checked = accepted.and_then(|(line, _)| {
                line.set_write_timeout(Some(Duration::from_secs(1)))?;
                Ok((user_of(&line)?, line))
            });
            match checked {
                Ok((user, line)) if user == this_user() => return Some(line),
                Ok(_) => eprintln!("another user asked for a file to be opened: not opened"),
                Err(e) => {
                    eprintln!("could not take a file from another start: {e}");
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
        }
    }

    pub(crate) fn stop(&self) {
        let Some((lock, socket)) = self.held.lock().unwrap().take() else { return };
        // The name goes first: once the lock is free, the name can be the next app's.
        if let Err(e) = std::fs::remove_file(&socket) {
            eprintln!("could not remove {}: {e}", socket.display());
        }
        drop(lock);
        // Ends an `accept` that waits. SAFETY: the descriptor is open as long as `self`.
        unsafe { libc::shutdown(self.listener.as_raw_fd(), libc::SHUT_RDWR) };
    }
}

/// Whether `folder` is one, not a link, this user's, and closed to everybody else.
fn is_private(folder: &Path) -> io::Result<bool> {
    let folder = OpenOptions::new().read(true).custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW).open(folder)?.metadata()?;
    Ok(folder.uid() == this_user() && folder.mode() & 0o077 == 0)
}

fn this_user() -> u32 {
    // SAFETY: takes nothing and cannot fail.
    unsafe { libc::geteuid() }
}

/// Who the process at the other end ran as when it connected or began to listen.
#[cfg(target_os = "linux")]
fn user_of(line: &UnixStream) -> io::Result<u32> {
    let mut peer = libc::ucred { pid: 0, uid: 0, gid: 0 };
    let mut length = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    // SAFETY: `peer` and `length` are live and as large as the option's value.
    let asked = unsafe { libc::getsockopt(line.as_raw_fd(), libc::SOL_SOCKET, libc::SO_PEERCRED, (&raw mut peer).cast(), &mut length) };
    if asked == 0 { Ok(peer.uid) } else { Err(io::Error::last_os_error()) }
}

/// For the tests on a Mac.
#[cfg(not(target_os = "linux"))]
fn user_of(line: &UnixStream) -> io::Result<u32> {
    let (mut user, mut group) = (0, 0);
    // SAFETY: both are live and of the types the call writes.
    let asked = unsafe { libc::getpeereid(line.as_raw_fd(), &mut user, &mut group) };
    if asked == 0 { Ok(user) } else { Err(io::Error::last_os_error()) }
}
