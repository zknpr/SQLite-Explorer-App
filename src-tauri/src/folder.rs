//! Writes into one folder through a single descriptor on it (Unix).
//!
//! A save or an export is handed a path. The folder is opened once and every step after
//! that (the create, the mode copy, the rename, the cleanup) is named relative to the
//! descriptor (`openat`, `mkdirat`, `renameat`, `unlinkat`, `fstatat`), and a mode goes on
//! through the file's own descriptor (`fchmod`), so a rename or a link swapped in along
//! the path after the open cannot redirect any of them.
use std::ffi::{CString, OsStr, OsString};
use std::fs::File;
use std::io;
use std::mem::MaybeUninit;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::path::Path;

/// A file's identity: its device and inode, as `fstat` and `fstatat` report them.
pub(crate) type Identity = (libc::dev_t, libc::ino_t);

/// A descriptor that only searches a folder, for one its user may enter but not list
/// (a drop box, or a folder macOS's privacy settings keep the app from reading): a save
/// into it has always worked, and opening it to read would not.
#[cfg(target_os = "macos")]
const SEARCH_ONLY: libc::c_int = libc::O_SEARCH;
#[cfg(target_os = "linux")]
const SEARCH_ONLY: libc::c_int = libc::O_PATH | libc::O_DIRECTORY;
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
const SEARCH_ONLY: libc::c_int = libc::O_RDONLY | libc::O_DIRECTORY;

fn cvt(ret: libc::c_int) -> io::Result<libc::c_int> {
    if ret == -1 {
        Err(io::Error::last_os_error())
    } else {
        Ok(ret)
    }
}

/// This thread's errno.
#[cfg(target_os = "macos")]
use libc::__error as errno;
#[cfg(not(target_os = "macos"))]
use libc::__errno_location as errno;

/// The next entry's name in the stream `dir`, or `None` after the last. readdir answers
/// null both there and where it failed; only errno, cleared before it, tells them apart,
/// and a list cut short by a failure must not read as a whole one.
///
/// # Safety
/// `dir` is a live stream that no other thread uses.
unsafe fn next_entry(dir: *mut libc::DIR) -> io::Result<Option<Vec<u8>>> {
    // SAFETY: errno is this thread's own; `dir` is live (the caller's promise).
    let entry = unsafe {
        *errno() = 0;
        libc::readdir(dir)
    };
    if entry.is_null() {
        let failed = io::Error::last_os_error();
        return if failed.raw_os_error() == Some(0) { Ok(None) } else { Err(failed) };
    }
    // SAFETY: a non-null entry's d_name is a NUL-terminated string.
    Ok(Some(unsafe { std::ffi::CStr::from_ptr((*entry).d_name.as_ptr()) }.to_bytes().to_vec()))
}

/// One entry's name for the *at calls: a single component, so a lookup can never
/// leave the folder.
fn entry_name(name: &OsStr) -> io::Result<CString> {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes == b"." || bytes == b".." || bytes.contains(&b'/') {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "not a name inside one folder"));
    }
    CString::new(bytes).map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "a name with a NUL byte"))
}

fn fstat(fd: RawFd) -> io::Result<libc::stat> {
    let mut st = MaybeUninit::<libc::stat>::uninit();
    // SAFETY: `st` is a buffer of the struct fstat fills; `fd` is owned by the caller.
    cvt(unsafe { libc::fstat(fd, st.as_mut_ptr()) })?;
    // SAFETY: fstat succeeded, so it filled the whole struct.
    Ok(unsafe { st.assume_init() })
}

pub(crate) fn identity_of(st: &libc::stat) -> Identity {
    (st.st_dev, st.st_ino)
}

/// The identity of an open file.
pub(crate) fn identity(file: &impl AsRawFd) -> io::Result<Identity> {
    fstat(file.as_raw_fd()).map(|st| identity_of(&st))
}

/// `create_folder`'s refusal of a folder whose mode this user may not set: not theirs,
/// or a volume that keeps no mode they can set (where the path-based code failed too,
/// on the 0700 it set).
#[derive(Debug)]
pub(crate) struct ModeRefused(pub(crate) io::Error);

impl std::fmt::Display for ModeRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(f)
    }
}

impl std::error::Error for ModeRefused {}

#[cfg(test)]
thread_local! {
    /// Tests: how many folders this thread has opened (`Folder::open`, and `openat` of
    /// a folder), each a cost on the export path.
    pub(crate) static FOLDERS_OPENED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    /// Tests: how many folders this thread has listed (`Folder::entries`).
    pub(crate) static FOLDERS_LISTED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    /// Tests: the 8.3 short name every file has on this thread (`Folder::short_name`), for
    /// a volume that gives none.
    pub(crate) static SHORT_NAME: std::cell::RefCell<Option<OsString>> = const { std::cell::RefCell::new(None) };
    /// Tests: every lookup this thread makes in a folder is answered as by a drive that does
    /// not answer.
    pub(crate) static SILENT: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// A folder held open by one descriptor.
pub(crate) struct Folder {
    fd: OwnedFd,
    /// False for a search-only descriptor, which `fsync` refuses.
    listable: bool,
}

impl Folder {
    /// Opens the folder at `path`, following links in it as the path's other uses do:
    /// this is the one time it is resolved.
    pub(crate) fn open(path: &Path) -> io::Result<Folder> {
        let path = CString::new(path.as_os_str().as_bytes())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "a path with a NUL byte"))?;
        // SAFETY: `path` is a NUL-terminated string that outlives the call.
        Self::adopt(|flags| unsafe { libc::open(path.as_ptr(), flags) })
    }

    /// Opens the folder at `path` to search only, with no link followed anywhere on it:
    /// `Ok(None)` when one stands on it. macOS 11 and later refuse a link at any component
    /// in the kernel (`O_NOFOLLOW_ANY`), Linux 5.6 and later through `openat2` with
    /// `RESOLVE_NO_SYMLINKS` (`crate::open_no_symlinks`). Where neither is there the call
    /// fails, and the caller looks the path itself up.
    pub(crate) fn open_unlinked(path: &Path) -> io::Result<Option<Folder>> {
        #[cfg(target_os = "macos")]
        {
            let path = CString::new(path.as_os_str().as_bytes())
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "a path with a NUL byte"))?;
            // SAFETY: `path` is a NUL-terminated string that outlives the call.
            match cvt(unsafe { libc::open(path.as_ptr(), SEARCH_ONLY | libc::O_NOFOLLOW_ANY | libc::O_CLOEXEC) }) {
                // SAFETY: open returned a new descriptor that nothing else owns.
                Ok(fd) => Ok(Some(Folder { fd: unsafe { OwnedFd::from_raw_fd(fd) }, listable: false })),
                Err(e) if e.raw_os_error() == Some(libc::ELOOP) => Ok(None),
                Err(e) => Err(e),
            }
        }
        #[cfg(target_os = "linux")]
        {
            Ok(crate::open_no_symlinks(path, SEARCH_ONLY)?.map(|file| Folder { fd: OwnedFd::from(file), listable: false }))
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = path;
            Err(io::Error::new(io::ErrorKind::Unsupported, "no lookup here refuses a link on the way"))
        }
    }

    fn adopt(open: impl Fn(libc::c_int) -> libc::c_int) -> io::Result<Folder> {
        let (fd, listable) = match cvt(open(libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC)) {
            Ok(fd) => (fd, true),
            // EPERM is macOS's privacy settings (TCC) denying the app the Desktop, Documents,
            // Downloads or another volume: a file may still be made and renamed there.
            Err(e) if matches!(e.raw_os_error(), Some(libc::EACCES | libc::EPERM)) => {
                (cvt(open(SEARCH_ONLY | libc::O_CLOEXEC))?, false)
            }
            Err(e) => return Err(e),
        };
        #[cfg(test)]
        FOLDERS_OPENED.with(|opened| opened.set(opened.get() + 1));
        // SAFETY: open returned a new descriptor that nothing else owns.
        Ok(Folder { fd: unsafe { OwnedFd::from_raw_fd(fd) }, listable })
    }

    pub(crate) fn identity(&self) -> io::Result<Identity> {
        identity(&self.fd)
    }

    /// macOS: the folder's path as the system names it from the descriptor
    /// (`F_GETPATH`), links resolved.
    #[cfg(target_os = "macos")]
    fn path(&self) -> io::Result<std::path::PathBuf> {
        let mut path = vec![0u8; libc::PATH_MAX as usize];
        // SAFETY: the descriptor is live and `path` is the MAXPATHLEN-byte buffer F_GETPATH fills.
        cvt(unsafe { libc::fcntl(self.fd.as_raw_fd(), libc::F_GETPATH, path.as_mut_ptr()) })?;
        let end = path.iter().position(|&b| b == 0).ok_or_else(|| io::Error::other("F_GETPATH answered no path"))?;
        path.truncate(end);
        if path.first() != Some(&b'/') {
            return Err(io::Error::other("F_GETPATH answered a path that is not absolute"));
        }
        Ok(std::path::PathBuf::from(OsString::from_vec(path)))
    }

    /// The folder's own `stat`, through its descriptor.
    pub(crate) fn status(&self) -> io::Result<libc::stat> {
        fstat(self.fd.as_raw_fd())
    }

    /// macOS: what tells the volume the folder is on from any other. The system gives a
    /// device number to the next volume once one is unmounted, so that and an inode number
    /// do not: two images attached after each other had the same of both, folder and file
    /// (measured, macOS 27, on HFS+, APFS, exFAT and FAT). The volume's UUID, which those
    /// four give; for a volume of no local disk (a share), its type and what it is mounted
    /// from. `None` for a disk that gives no UUID (measured: UDF).
    #[cfg(target_os = "macos")]
    pub(crate) fn volume(&self) -> Option<String> {
        /// What getattrlist writes: its own length, then the one attribute asked for.
        #[repr(C)]
        struct Answer {
            length: u32,
            uuid: [u8; 16],
        }
        let mut wanted = libc::attrlist {
            bitmapcount: libc::ATTR_BIT_MAP_COUNT,
            reserved: 0,
            commonattr: 0,
            volattr: libc::ATTR_VOL_INFO | libc::ATTR_VOL_UUID,
            dirattr: 0,
            fileattr: 0,
            forkattr: 0,
        };
        let mut answer = Answer { length: 0, uuid: [0; 16] };
        // SAFETY: the descriptor is live, `wanted` is the struct the call reads and `answer`
        // the buffer of the size given that it fills.
        let got = unsafe {
            libc::fgetattrlist(
                self.fd.as_raw_fd(),
                (&raw mut wanted).cast(),
                (&raw mut answer).cast(),
                std::mem::size_of::<Answer>(),
                0,
            )
        };
        if got == 0 && answer.length as usize == std::mem::size_of::<Answer>() && answer.uuid != [0; 16] {
            return Some(answer.uuid.iter().map(|byte| format!("{byte:02x}")).collect());
        }
        let mut fs = MaybeUninit::<libc::statfs>::uninit();
        // SAFETY: as in `free_space`.
        cvt(unsafe { libc::fstatfs(self.fd.as_raw_fd(), fs.as_mut_ptr()) }).ok()?;
        // SAFETY: fstatfs succeeded, so it filled the whole struct.
        let fs = unsafe { fs.assume_init() };
        // SAFETY: the kernel ends both names within their arrays.
        let text = |name: &[libc::c_char]| unsafe { std::ffi::CStr::from_ptr(name.as_ptr()) }.to_string_lossy().into_owned();
        let from = text(&fs.f_mntfromname);
        (!from.is_empty() && !from.starts_with("/dev/")).then(|| format!("{} {from}", text(&fs.f_fstypename)))
    }

    /// The bytes this user may still write on the folder's volume.
    #[allow(clippy::unnecessary_cast)] // the fields' widths differ by system
    pub(crate) fn free_space(&self) -> io::Result<u64> {
        // macOS's statvfs counts blocks in 32 bits.
        #[cfg(target_os = "macos")]
        {
            let mut fs = MaybeUninit::<libc::statfs>::uninit();
            // SAFETY: the folder's descriptor is live and `fs` is a buffer of the struct fstatfs fills.
            cvt(unsafe { libc::fstatfs(self.fd.as_raw_fd(), fs.as_mut_ptr()) })?;
            // SAFETY: fstatfs succeeded, so it filled the whole struct.
            let fs = unsafe { fs.assume_init() };
            Ok((fs.f_bavail as u64).saturating_mul(fs.f_bsize as u64))
        }
        #[cfg(not(target_os = "macos"))]
        {
            let mut fs = MaybeUninit::<libc::statvfs>::uninit();
            // SAFETY: as above, for fstatvfs.
            cvt(unsafe { libc::fstatvfs(self.fd.as_raw_fd(), fs.as_mut_ptr()) })?;
            // SAFETY: fstatvfs succeeded, so it filled the whole struct.
            let fs = unsafe { fs.assume_init() };
            Ok((fs.f_bavail as u64).saturating_mul(fs.f_frsize as u64))
        }
    }

    /// `fstatat` on one entry, following a link at the name only when `follow`.
    pub(crate) fn stat(&self, name: &OsStr, follow: bool) -> io::Result<libc::stat> {
        #[cfg(test)]
        if SILENT.with(std::cell::Cell::get) {
            return Err(io::Error::from_raw_os_error(libc::EIO));
        }
        let name = entry_name(name)?;
        let flags = if follow { 0 } else { libc::AT_SYMLINK_NOFOLLOW };
        let mut st = MaybeUninit::<libc::stat>::uninit();
        // SAFETY: the folder's descriptor is live, `name` is NUL-terminated, and `st`
        // is a buffer of the struct fstatat fills.
        cvt(unsafe { libc::fstatat(self.fd.as_raw_fd(), name.as_ptr(), st.as_mut_ptr(), flags) })?;
        // SAFETY: fstatat succeeded, so it filled the whole struct.
        Ok(unsafe { st.assume_init() })
    }

    /// Whether `file`, found at `name` here, has exactly one more name and that one is the
    /// 8.3 short name an NTFS volume keeps beside `name`, which ntfs-3g counts among a
    /// file's names. The short name (`short_name`) must be another name than `name` and lead
    /// here to the same file, so that of the two names the file has, none is left over.
    pub(crate) fn has_only_a_short_name_more(&self, name: &OsStr, file: Identity) -> bool {
        self.short_name(name, file).is_some_and(|short| {
            !short.as_bytes().eq_ignore_ascii_case(name.as_bytes())
                && self.stat(&short, false).is_ok_and(|st| identity_of(&st) == file && st.st_nlink == 2)
        })
    }

    /// The 8.3 short name of `file`, found at `name` here. Linux: the extended attribute
    /// ntfs-3g gives it as, read through a descriptor on the file (no link at the name
    /// followed). ntfs-3g answers it only for a file with no further name (measured,
    /// 2022.10.3: EMLINK for one with a hard link). Elsewhere none.
    #[cfg_attr(not(target_os = "linux"), allow(unused_variables))]
    fn short_name(&self, name: &OsStr, file: Identity) -> Option<OsString> {
        #[cfg(test)]
        if let Some(short) = SHORT_NAME.with(|short| short.borrow().clone()) {
            return Some(short);
        }
        #[cfg(target_os = "linux")]
        {
            let held = self.open_at(name, libc::O_PATH | libc::O_NOFOLLOW, 0).ok()?;
            if identity(&held).ok()? != file {
                return None;
            }
            let path = CString::new(format!("/proc/self/fd/{}", held.as_raw_fd())).expect("no NUL in a number");
            linux_acl::read(&path, c"system.ntfs_dos_name").ok()?.map(OsString::from_vec)
        }
        #[cfg(not(target_os = "linux"))]
        None
    }

    // mode_t is u16 on macOS and u32 on Linux; the vararg is an unsigned int on both.
    #[allow(clippy::useless_conversion)]
    fn open_at(&self, name: &OsStr, flags: libc::c_int, mode: libc::mode_t) -> io::Result<OwnedFd> {
        let name = entry_name(name)?;
        // SAFETY: as `stat`; openat takes the mode as an unsigned int vararg.
        let fd = cvt(unsafe {
            libc::openat(self.fd.as_raw_fd(), name.as_ptr(), flags | libc::O_CLOEXEC, libc::c_uint::from(mode))
        })?;
        #[cfg(test)]
        if flags & libc::O_DIRECTORY != 0 {
            FOLDERS_OPENED.with(|opened| opened.set(opened.get() + 1));
        }
        // SAFETY: openat returned a new descriptor that nothing else owns.
        Ok(unsafe { OwnedFd::from_raw_fd(fd) })
    }

    /// Creates the file `name` for reading and writing, exclusively (O_EXCL fails on
    /// anything already there, a link to nothing included) and never through a link,
    /// with `mode` before the umask.
    pub(crate) fn create_file(&self, name: &OsStr, mode: libc::mode_t) -> io::Result<File> {
        let flags = libc::O_RDWR | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW;
        self.open_at(name, flags, mode).map(File::from)
    }

    /// Opens the file `name` to read, without blocking on a FIFO or a device, and
    /// following a link at the name only when `follow`.
    pub(crate) fn open_file(&self, name: &OsStr, follow: bool) -> io::Result<File> {
        let mut flags = libc::O_RDONLY | libc::O_NONBLOCK | libc::O_NOCTTY;
        if !follow {
            flags |= libc::O_NOFOLLOW;
        }
        self.open_at(name, flags, 0).map(File::from)
    }

    /// Linux: holds the file at `name` (following a link at the name) by an `O_PATH`
    /// descriptor, which opens nothing for reading and so needs no permission on the
    /// file and cannot block. `None` when there is nothing to hold.
    #[cfg(target_os = "linux")]
    fn pin(&self, name: &OsStr) -> Option<OwnedFd> {
        self.open_at(name, libc::O_PATH, 0).ok()
    }

    /// Elsewhere nothing is held (see `Prior`).
    #[cfg(not(target_os = "linux"))]
    fn pin(&self, _name: &OsStr) -> Option<OwnedFd> {
        None
    }

    /// Makes the folder `name` (mode 0700 before the umask, failing on anything
    /// already there) and opens it, never through a link at the name.
    ///
    /// Where others may rename entries here, what opens at the name may not be the folder
    /// the mkdir made. Only an empty folder this user owns is taken; anything else is refused
    /// and left exactly as it is (no mode, access list or entry of it changed), since it is
    /// not this write's.
    /// Ownership is the system's answer, not a uid compared here: a volume that maps
    /// ids (sshfs, NFS with squash, cifs) can report another owner for a folder this
    /// user just made and may still change.
    pub(crate) fn create_folder(&self, name: &OsStr) -> io::Result<Folder> {
        let c_name = entry_name(name)?;
        // SAFETY: as `stat`.
        cvt(unsafe { libc::mkdirat(self.fd.as_raw_fd(), c_name.as_ptr(), 0o700) })?;
        let made = match self.open_at(name, libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW, 0) {
            Ok(fd) => Folder { fd, listable: true },
            Err(e) => {
                // Best effort, so a failed open leaves no folder behind: this removes
                // only an empty folder, and never a link at the name.
                // SAFETY: as `stat`.
                unsafe { libc::unlinkat(self.fd.as_raw_fd(), c_name.as_ptr(), libc::AT_REMOVEDIR) };
                return Err(e);
            }
        };
        // Only a folder's owner may set its mode, so setting the mode it already has asks
        // the system whether this user owns it, and changes nothing.
        let mode = made.status()?.st_mode & 0o7777;
        if let Err(e) = made.set_mode(mode) {
            // Removed only if empty, as the path-based code removed a folder it could not
            // restrict; never a link at the name.
            // SAFETY: as `stat`.
            unsafe { libc::unlinkat(self.fd.as_raw_fd(), c_name.as_ptr(), libc::AT_REMOVEDIR) };
            return Err(io::Error::new(e.kind(), ModeRefused(e)));
        }
        if !made.entries()?.is_empty() {
            return Err(io::Error::other("another folder took its name before it could be opened"));
        }
        Ok(made)
    }

    /// `create_folder` in a folder `open_closed` found closed (the direct export route):
    /// there only this user and root can put anything at a name, and the volume enforces
    /// the owners and modes it reports (`volume_refusal`), so the folder opened is the one
    /// made, empty and this user's. The ownership probe and the emptiness listing
    /// `create_folder` makes for the other routes guard against other accounts and
    /// id-mapping volumes, which that walk has ruled out; they cost about 0.03 ms an export.
    pub(crate) fn create_folder_in_closed(&self, name: &OsStr) -> io::Result<Folder> {
        let c_name = entry_name(name)?;
        // SAFETY: as `stat`.
        cvt(unsafe { libc::mkdirat(self.fd.as_raw_fd(), c_name.as_ptr(), 0o700) })?;
        match self.open_at(name, libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW, 0) {
            Ok(fd) => Ok(Folder { fd, listable: true }),
            Err(e) => {
                // As in `create_folder`.
                // SAFETY: as `stat`.
                unsafe { libc::unlinkat(self.fd.as_raw_fd(), c_name.as_ptr(), libc::AT_REMOVEDIR) };
                Err(e)
            }
        }
    }

    /// Renames `from` in this folder to `to` in `to_folder`, but only while `from`
    /// is still the file `expected` names: a file swapped in at the name since is
    /// refused, not moved into place.
    pub(crate) fn rename(&self, from: &OsStr, expected: Identity, to_folder: &Folder, to: &OsStr) -> io::Result<()> {
        if identity_of(&self.stat(from, false)?) != expected {
            return Err(io::Error::other(format!(
                "{} was replaced before it could be moved into place",
                from.to_string_lossy()
            )));
        }
        let (from, to) = (entry_name(from)?, entry_name(to)?);
        // SAFETY: both descriptors are live and both names are NUL-terminated.
        cvt(unsafe { libc::renameat(self.fd.as_raw_fd(), from.as_ptr(), to_folder.fd.as_raw_fd(), to.as_ptr()) })?;
        Ok(())
    }

    fn unlink(&self, name: &OsStr, flags: libc::c_int) -> io::Result<()> {
        let name = entry_name(name)?;
        // SAFETY: as `stat`.
        cvt(unsafe { libc::unlinkat(self.fd.as_raw_fd(), name.as_ptr(), flags) })?;
        Ok(())
    }

    /// Removes `name` if it is still the file `expected` names. Someone else's file
    /// at that name stays.
    pub(crate) fn remove_file_if(&self, name: &OsStr, expected: Identity) -> io::Result<()> {
        if identity_of(&self.stat(name, false)?) != expected {
            return Err(io::Error::other("another file now has its name"));
        }
        self.unlink(name, 0)
    }

    /// Removes the file `name`.
    pub(crate) fn remove_file(&self, name: &OsStr) -> io::Result<()> {
        self.unlink(name, 0)
    }

    /// Removes the empty folder `name` if it is still the folder `expected` names.
    pub(crate) fn remove_folder_if(&self, name: &OsStr, expected: Identity) -> io::Result<()> {
        if identity_of(&self.stat(name, false)?) != expected {
            return Err(io::Error::other("another folder now has its name"));
        }
        self.unlink(name, libc::AT_REMOVEDIR)
    }

    /// Every entry's name, and whether it is a folder (never following a link).
    pub(crate) fn entries(&self) -> io::Result<Vec<(OsString, bool)>> {
        #[cfg(test)]
        FOLDERS_LISTED.with(|listed| listed.set(listed.get() + 1));
        // fdopendir takes the descriptor it is given, so it gets its own copy.
        // SAFETY: the folder's descriptor is live.
        let copy = cvt(unsafe { libc::fcntl(self.fd.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 0) })?;
        // SAFETY: `copy` is a descriptor this call owns; on success the stream owns it.
        let dir = unsafe { libc::fdopendir(copy) };
        if dir.is_null() {
            let e = io::Error::last_os_error();
            // SAFETY: fdopendir failed, so `copy` is still ours to close.
            unsafe { libc::close(copy) };
            return Err(e);
        }
        // The copy shares the original's read position; start from the first entry.
        // SAFETY: `dir` is the live stream just opened.
        unsafe { libc::rewinddir(dir) };
        let mut names = Vec::new();
        let listed = loop {
            // SAFETY: `dir` is live, and no other thread has it.
            match unsafe { next_entry(dir) } {
                Ok(Some(name)) if name == b"." || name == b".." => {}
                Ok(Some(name)) => names.push(OsString::from_vec(name)),
                Ok(None) => break Ok(()),
                Err(e) => break Err(e),
            }
        };
        // SAFETY: `dir` is live and is closed exactly once, with its descriptor.
        unsafe { libc::closedir(dir) };
        listed?;
        names
            .into_iter()
            .map(|name| {
                let st = self.stat(&name, false)?;
                Ok((name, (st.st_mode & libc::S_IFMT) == libc::S_IFDIR))
            })
            .collect()
    }

    /// Sets the folder's own mode through its descriptor.
    pub(crate) fn set_mode(&self, mode: libc::mode_t) -> io::Result<()> {
        // SAFETY: the folder's descriptor is live.
        cvt(unsafe { libc::fchmod(self.fd.as_raw_fd(), mode) })?;
        Ok(())
    }

    /// Opens the folder `name` here, never through a link at the name.
    pub(crate) fn open_folder(&self, name: &OsStr) -> io::Result<Folder> {
        let fd = self.open_at(name, libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW, 0)?;
        Ok(Folder { fd, listable: true })
    }

    /// Opens the file `name` here for reading and writing, never through a link at the
    /// name and without blocking on a FIFO or a device.
    #[cfg(target_os = "macos")]
    pub(crate) fn open_file_rw(&self, name: &OsStr) -> io::Result<File> {
        let flags = libc::O_RDWR | libc::O_NONBLOCK | libc::O_NOCTTY | libc::O_NOFOLLOW;
        self.open_at(name, flags, 0).map(File::from)
    }

    /// Takes this descriptor's exclusive `flock`, without waiting: `false` when another
    /// descriptor holds it. Held until every copy of this descriptor is closed, so a
    /// process that ends for any reason lets it go.
    pub(crate) fn try_lock(&self) -> io::Result<bool> {
        // SAFETY: the folder's descriptor is live.
        match cvt(unsafe { libc::flock(self.fd.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) }) {
            Ok(_) => Ok(true),
            Err(e) if e.raw_os_error() == Some(libc::EWOULDBLOCK) => Ok(false),
            Err(e) => Err(e),
        }
    }

    /// macOS: makes `name` here a clone of `source` (APFS: the data is shared, not
    /// copied). The clone is made in this folder as a new file is: it takes this folder's
    /// group and the access entries it hands its files, not `source`'s; it keeps
    /// `source`'s mode and extended attributes. Fails on anything already at the name, a
    /// link included, and with EXDEV or ENOTSUP where the volume cannot clone `source`.
    #[cfg(target_os = "macos")]
    pub(crate) fn clone_from(&self, source: &File, name: &OsStr) -> io::Result<()> {
        let name = entry_name(name)?;
        // SAFETY: both descriptors are live and `name` is NUL-terminated.
        cvt(unsafe { libc::fclonefileat(source.as_raw_fd(), self.fd.as_raw_fd(), name.as_ptr(), 0) })?;
        Ok(())
    }

    /// Takes away every access entry this folder has, so it grants nothing beyond its mode
    /// and hands nothing to what is made inside it. Nothing to do where the volume keeps
    /// no access lists.
    pub(crate) fn clear_access_list(&self) -> io::Result<()> {
        clear_access_list(self.fd.as_raw_fd())
    }

    /// Flushes the folder so a rename into it survives a crash, with the call the
    /// path-based code made on it, `File::sync_all` (`F_FULLFSYNC` on Apple, `fsync`
    /// elsewhere), on a copy of this descriptor. A search-only descriptor cannot be
    /// flushed; the path-based code could not open such a folder to flush it either.
    /// Callers treat it as best effort: not every filesystem allows it, and a failure
    /// does not make the write wrong.
    pub(crate) fn sync(&self) -> io::Result<()> {
        if !self.listable {
            return Ok(());
        }
        File::from(self.fd.try_clone()?).sync_all()
    }
}

/// Opens the folder at `path` as a private one: made (0700) where it is missing, and
/// taken only when no one but this user can rename or remove anything along it. It is
/// reached from `/` one folder at a time without following a link (so it is the folder
/// every step checked), and each folder on the way must be root's or this user's and
/// closed to everyone else's writes, unless it is sticky (`/tmp`), where only an entry's
/// owner or the folder's may rename it and the next folder must be root's or this
/// user's. On macOS no access entry may let anyone else add or remove an entry of a
/// folder on the way or remove the next one. Linux keeps no such entry outside the
/// mode's group bits, which a writable one shows; a group that is this user's alone
/// (`private_group`) is no one else's. Every folder on the way must be on a volume that
/// enforces those owners and modes (`volume_refusal`). The folder itself must be this
/// user's; it is set to 0700 and loses every access entry, so whatever is made inside
/// takes none.
pub(crate) fn open_private(path: &Path) -> io::Result<(std::path::PathBuf, Folder)> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(path)?;
    let canonical = std::fs::canonicalize(path)?;
    // SAFETY: geteuid has no preconditions.
    let me = unsafe { libc::geteuid() };
    let refuse = |at: &Path, why: &str| {
        io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("{} is not private to this user: {} {why}", canonical.display(), at.display()),
        )
    };
    let mut at = std::path::PathBuf::from("/");
    let mut current = Folder::open(&at)?;
    let mut status = current.status()?;
    if status.st_uid != 0 && status.st_uid != me {
        return Err(refuse(&at, "belongs to another user"));
    }
    if let Some(why) = volume_refusal(&current, me)? {
        return Err(refuse(&at, why));
    }
    let names: Vec<&OsStr> = canonical.iter().skip(1).collect();
    if names.is_empty() {
        return Err(refuse(&at, "is the root folder"));
    }
    for (index, name) in names.iter().enumerate() {
        if writable_by_others(&current, &status) && status.st_mode & libc::S_ISVTX == 0 {
            return Err(refuse(&at, "can be written by others"));
        }
        #[cfg(target_os = "macos")]
        if macos_acl::lets_others(current.fd.as_raw_fd(), macos_acl::CHANGE_ENTRIES, me)? {
            return Err(refuse(&at, "has an access entry that lets others change its entries"));
        }
        let fd = match current.open_at(name, libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW, 0) {
            Ok(fd) => fd,
            Err(e) if e.raw_os_error() == Some(libc::EACCES) => {
                current.open_at(name, SEARCH_ONLY | libc::O_NOFOLLOW, 0)?
            }
            Err(e) => return Err(e),
        };
        let next = Folder { listable: true, fd };
        at.push(name);
        let next_status = next.status()?;
        if next_status.st_mode & libc::S_IFMT != libc::S_IFDIR {
            return Err(refuse(&at, "is not a folder"));
        }
        let last = index + 1 == names.len();
        if next_status.st_uid != me && (last || next_status.st_uid != 0) {
            return Err(refuse(&at, "belongs to another user"));
        }
        if next_status.st_dev != status.st_dev {
            if let Some(why) = volume_refusal(&next, me)? {
                return Err(refuse(&at, why));
            }
        }
        #[cfg(target_os = "macos")]
        if macos_acl::lets_others(next.fd.as_raw_fd(), macos_acl::REMOVE_ITSELF, me)? {
            return Err(refuse(&at, "has an access entry that lets others remove it"));
        }
        current = next;
        status = next_status;
    }
    current.set_mode(0o700)?;
    current.clear_access_list()?;
    Ok((canonical, current))
}

/// Opens the folder at `path` when no account but this user and root can redirect what
/// is written by path into a folder this user makes in it: reached from `/` one folder
/// at a time without following a link (the folder every step checked), every folder on
/// the way root's or this user's and on a volume that enforces its owners and modes
/// (`volume_refusal`) or that no other account can reach at all (Linux,
/// `on_private_fuse_mount`), and none of them, the folder itself included, letting anyone
/// else rename or remove an entry of this user's (`writable_by_others` unless sticky,
/// and on macOS no access entry letting anyone else change its entries or remove the
/// next folder). The folder itself may be root's (`/tmp`).
///
/// Only an owner (or root) can change a folder's owner, mode or access list, so what
/// this finds about one cannot be undone by another account after it looks: nothing it
/// checks races against anyone it guards against. A mount over a folder needs that
/// folder to be the mounter's (macOS refuses a mount by anyone else; Linux's
/// `fusermount` needs write access to it), which the owner and mode checks deny to
/// every other account. Anything it cannot read counts as open. `Err` names the first
/// folder that does not pass and why; it is a route not taken (native.rs
/// `ExportStage::create`), never shown to the user.
///
/// macOS judges each folder by a lookup of its path and opens only dest's folder
/// (`open_closed_by_lookup`); elsewhere it opens each folder on the way
/// (`open_closed_by_descriptors`).
#[cfg(target_os = "macos")]
pub(crate) fn open_closed(path: &Path) -> Result<(std::path::PathBuf, Folder), String> {
    open_closed_by_lookup(path)
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn open_closed(path: &Path) -> Result<(std::path::PathBuf, Folder), String> {
    open_closed_by_descriptors(path)
}

/// `open_closed` by opening every folder from `/` down, each relative to the one before
/// without following a link, and checking each through its descriptor. On macOS it is
/// the reference `open_closed_by_lookup` is tested against.
#[cfg(any(test, not(target_os = "macos")))]
pub(crate) fn open_closed_by_descriptors(path: &Path) -> Result<(std::path::PathBuf, Folder), String> {
    let canonical = std::fs::canonicalize(path).map_err(|e| format!("{}: {e}", path.display()))?;
    // SAFETY: geteuid has no preconditions.
    let me = unsafe { libc::geteuid() };
    let open = |at: &Path, why: &str| format!("{} {why}", at.display());
    let failed = |at: &Path, e: io::Error| format!("{}: {e}", at.display());
    let mut at = std::path::PathBuf::from("/");
    let mut current = Folder::open(&at).map_err(|e| failed(&at, e))?;
    let mut status = current.status().map_err(|e| failed(&at, e))?;
    if status.st_uid != 0 && status.st_uid != me {
        return Err(open(&at, "belongs to another user"));
    }
    if let Some(why) = volume_refusal(&current, me).map_err(|e| failed(&at, e))? {
        return Err(open(&at, why));
    }
    for name in canonical.iter().skip(1) {
        if others_may_change_entries(&current, &status, me).map_err(|e| failed(&at, e))? {
            return Err(open(&at, "lets others rename or remove its entries"));
        }
        let fd = match current.open_at(name, libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW, 0) {
            Ok(fd) => fd,
            Err(e) if e.raw_os_error() == Some(libc::EACCES) => {
                current.open_at(name, SEARCH_ONLY | libc::O_NOFOLLOW, 0).map_err(|e| failed(&at.join(name), e))?
            }
            Err(e) => return Err(failed(&at.join(name), e)),
        };
        let next = Folder { listable: true, fd };
        at.push(name);
        let next_status = next.status().map_err(|e| failed(&at, e))?;
        if next_status.st_mode & libc::S_IFMT != libc::S_IFDIR {
            return Err(open(&at, "is not a folder"));
        }
        if next_status.st_uid != 0 && next_status.st_uid != me {
            return Err(open(&at, "belongs to another user"));
        }
        if next_status.st_dev != status.st_dev {
            let refusal = volume_refusal(&next, me).map_err(|e| failed(&at, e))?;
            #[cfg(target_os = "linux")]
            let refusal = refusal.filter(|_| !on_private_fuse_mount(&next, me));
            if let Some(why) = refusal {
                return Err(open(&at, why));
            }
        }
        #[cfg(target_os = "macos")]
        if macos_acl::lets_others(next.fd.as_raw_fd(), macos_acl::REMOVE_ITSELF, me).map_err(|e| failed(&at, e))? {
            return Err(open(&at, "has an access entry that lets others remove it"));
        }
        current = next;
        status = next_status;
    }
    if others_may_change_entries(&current, &status, me).map_err(|e| failed(&at, e))? {
        return Err(open(&at, "lets others rename or remove its entries"));
    }
    Ok((canonical, current))
}

/// macOS: `open_closed` without opening the folders on the way. Opening a folder to read
/// it cost about 6 us in a loop and 11-15 us within an export on the Mac this was
/// measured on, so a descriptor on each took 0.15-0.2 ms for a folder ten deep (release
/// build); a lookup of a path took about 0.6 us.
///
/// It opens the folder at `path` once, as `Folder::open` does (the one time the path is
/// resolved), and takes that folder's own path from its descriptor (`F_GETPATH`: the
/// path `fs::canonicalize` gives, links resolved). Then it judges every folder on that
/// path from `/` down, as the descriptor walk does, by a lookup of its path that does
/// not follow the last component (`getattrlist`, `FSOPT_NOFOLLOW`, which every macOS
/// honours; nothing here rests on `FSOPT_NOFOLLOW_ANY`): a folder, root's or this
/// user's, on a volume that vouches for both (`volume_refusal` at each change of
/// device), with no mode or access entry that lets anyone else rename or remove its
/// entries, and no access entry that lets anyone else remove it (`/` aside, as there).
/// Each folder is judged before the next lookup goes through it, and once judged only
/// this user or root can rename, replace or link anything in it, or change its owner,
/// mode or access list; so every later lookup reaches, through the folders judged, what
/// their names led to when they were judged, whatever any other account does. The last
/// lookup must find the folder the descriptor holds (device and inode), which ties the
/// descriptor to the folders judged. A lookup that fails or answers without the type,
/// device, owner, mode or file id counts as open; so does an access list this user may
/// not read, which fails the whole lookup (`EACCES`, measured with a deny entry for
/// `readsecurity`), as `acl_get_fd_np` fails on it. An access list the answer leaves out
/// is none, as `acl_get_fd_np` answers `ENOENT` for a folder without one.
///
/// The verdict is not kept between exports: checking that a kept one still holds needs
/// the same lookup of every folder on the way (their identities), and that lookup
/// already answers the owner, mode and access list, so a fresh verdict costs no more;
/// and an identity alone would keep a verdict that this user's own `chmod`, or a
/// sharing change in the Finder, has undone since.
#[cfg(target_os = "macos")]
fn open_closed_by_lookup(path: &Path) -> Result<(std::path::PathBuf, Folder), String> {
    let failed = |at: &Path, e: io::Error| format!("{}: {e}", at.display());
    let open = |at: &Path, why: &str| format!("{} {why}", at.display());
    let folder = Folder::open(path).map_err(|e| failed(path, e))?;
    let canonical = folder.path().map_err(|e| failed(path, e))?;
    // SAFETY: geteuid has no preconditions.
    let me = unsafe { libc::geteuid() };
    // Each folder's path as the lookup takes it, NUL-terminated, grown by one name a
    // step; made a Path only for an error.
    let mut at: Vec<u8> = b"/\0".to_vec();
    let here = |at: &[u8]| std::path::PathBuf::from(OsStr::from_bytes(&at[..at.len() - 1]));
    let mut device = None;
    let mut last = None;
    let mut reply = vec![0u8; LOOKUP_REPLY_BYTES];
    let names: Vec<&OsStr> = canonical.iter().skip(1).collect();
    for step in std::iter::once(None).chain(names.into_iter().map(Some)) {
        if let Some(name) = step {
            at.pop();
            if at.len() > 1 {
                at.push(b'/');
            }
            at.extend_from_slice(name.as_bytes());
            at.push(0);
        }
        let c_at = std::ffi::CStr::from_bytes_with_nul(&at).map_err(|_| open(&here(&at), "has a NUL byte"))?;
        let found = look_up(c_at, &mut reply).map_err(|e| failed(&here(&at), e))?;
        if !found.is_folder {
            return Err(open(&here(&at), "is not a folder"));
        }
        if found.owner != 0 && found.owner != me {
            return Err(open(&here(&at), "belongs to another user"));
        }
        if device != Some(found.identity.0) {
            if let Some(why) = volume_refusal_at(c_at, me).map_err(|e| failed(&here(&at), e))? {
                return Err(open(&here(&at), why));
            }
            device = Some(found.identity.0);
        }
        let acl = found.access_list.as_deref();
        if step.is_some()
            && macos_acl::stored_lets_others(acl, macos_acl::REMOVE_ITSELF, me).map_err(|e| failed(&here(&at), e))?
        {
            return Err(open(&here(&at), "has an access entry that lets others remove it"));
        }
        if mode_lets_others_change_entries(found.mode)
            || macos_acl::stored_lets_others(acl, macos_acl::CHANGE_ENTRIES, me).map_err(|e| failed(&here(&at), e))?
        {
            return Err(open(&here(&at), "lets others rename or remove its entries"));
        }
        last = Some(found.identity);
    }
    let held = folder.identity().map_err(|e| failed(&canonical, e))?;
    if last != Some(held) {
        return Err(open(&canonical, "is not the folder its path leads to"));
    }
    Ok((canonical, folder))
}

/// The bytes a lookup's answer takes at most: the fixed attributes, and an access list
/// of at most 128 entries of 24 bytes (KAUTH_ACL_MAX_ENTRIES) after its 44-byte head.
#[cfg(target_os = "macos")]
const LOOKUP_REPLY_BYTES: usize = 8192;

/// macOS: a folder's type in a lookup's answer (`enum vtype`, `<sys/vnode.h>`).
#[cfg(target_os = "macos")]
const VDIR: u32 = 2;

/// macOS: `others_may_change_entries`'s judgement of a mode: any group or other write
/// bit, as `writable_by_others` reads one on macOS, in a folder that is not sticky.
#[cfg(target_os = "macos")]
fn mode_lets_others_change_entries(mode: libc::mode_t) -> bool {
    mode & 0o022 != 0 && mode & libc::S_ISVTX == 0
}

/// macOS: what `look_up` found at a path.
#[cfg(target_os = "macos")]
struct LookedUp {
    is_folder: bool,
    identity: Identity,
    owner: libc::uid_t,
    mode: libc::mode_t,
    access_list: AccessList,
}

/// macOS: the object a path names, its last component not followed (a link there is
/// reported as what it is): its type, identity, owner, mode and access list, in one
/// `getattrlist`, with no descriptor. `reply` is the buffer the answer is read into.
#[cfg(target_os = "macos")]
fn look_up(path: &std::ffi::CStr, reply: &mut [u8]) -> io::Result<LookedUp> {
    const WANTED: libc::attrgroup_t = libc::ATTR_CMN_DEVID
        | libc::ATTR_CMN_OBJTYPE
        | libc::ATTR_CMN_OWNERID
        | libc::ATTR_CMN_ACCESSMASK
        | libc::ATTR_CMN_FILEID;
    // SAFETY: attrlist is a plain C struct; all zeroes is a valid empty request.
    let mut request: libc::attrlist = unsafe { std::mem::zeroed() };
    request.bitmapcount = libc::ATTR_BIT_MAP_COUNT;
    request.commonattr = libc::ATTR_CMN_RETURNED_ATTRS | WANTED | libc::ATTR_CMN_EXTENDED_SECURITY;
    // FSOPT_PACK_INVAL_ATTRS keeps every requested attribute's place in the answer, so
    // the offsets below hold whether or not the object has an access list.
    // SAFETY: `path` is NUL-terminated and `reply` is writable for its length.
    cvt(unsafe {
        libc::getattrlist(
            path.as_ptr(),
            (&mut request as *mut libc::attrlist).cast(),
            reply.as_mut_ptr().cast(),
            reply.len(),
            libc::FSOPT_NOFOLLOW | libc::FSOPT_PACK_INVAL_ATTRS,
        )
    })?;
    // Laid out as: the length; the returned attribute set (five groups); then in bit
    // order the device, the type, the owner, the mode, the access list's reference (an
    // offset from the reference itself, and a length), the file id.
    let malformed = || io::Error::other("getattrlist answered a reply this code cannot read");
    let u32_at = |at: usize| reply.get(at..at + 4).map(|b| u32::from_ne_bytes(b.try_into().expect("4 bytes")));
    let length = u32_at(0).ok_or_else(malformed)? as usize;
    if !(56..=reply.len()).contains(&length) {
        return Err(malformed());
    }
    let returned = u32_at(4).ok_or_else(malformed)?;
    if returned & WANTED != WANTED {
        return Err(io::Error::other("getattrlist did not answer every attribute asked"));
    }
    let word = |at: usize| u32_at(at).expect("inside the checked length");
    let dev = word(24) as i32;
    let kind = word(28);
    let owner = word(32);
    let mode = word(36);
    let offset = word(40) as i32;
    let acl_length = word(44) as usize;
    let file_id = u64::from_ne_bytes(reply[48..56].try_into().expect("8 bytes"));
    // Not returned where the object has none (and where the volume keeps none), as
    // acl_get_fd_np answers ENOENT or ENOTSUP there.
    let access_list = if returned & libc::ATTR_CMN_EXTENDED_SECURITY == 0 || acl_length == 0 {
        None
    } else {
        let start = usize::try_from(40 + i64::from(offset)).map_err(|_| malformed())?;
        let bytes = reply.get(start..start + acl_length).filter(|_| start + acl_length <= length).ok_or_else(malformed)?;
        // A kauth_filesec: magic, owner and group (16 bytes each), the entry count and
        // flags, then 24 bytes an entry.
        let count = u32::from_ne_bytes(bytes.get(36..40).ok_or_else(malformed)?.try_into().expect("4 bytes"));
        if count != u32::MAX && (count > 128 || 44 + count as usize * 24 > bytes.len()) {
            return Err(malformed());
        }
        (count != u32::MAX).then(|| bytes.to_vec())
    };
    Ok(LookedUp {
        is_folder: kind == VDIR,
        identity: (dev as libc::dev_t, file_id as libc::ino_t),
        owner,
        mode: (mode & 0o7777) as libc::mode_t,
        access_list,
    })
}

/// Whether anyone but this user and root may rename or remove an entry of the open
/// folder `folder` (`status`) that this user owns: its mode lets others write and it is
/// not sticky (in a sticky folder only an entry's owner, the folder's and root may), or
/// on macOS an access entry lets someone else add or remove entries.
fn others_may_change_entries(folder: &Folder, status: &libc::stat, me: libc::uid_t) -> io::Result<bool> {
    if writable_by_others(folder, status) && status.st_mode & libc::S_ISVTX == 0 {
        return Ok(true);
    }
    #[cfg(target_os = "macos")]
    if macos_acl::lets_others(folder.fd.as_raw_fd(), macos_acl::CHANGE_ENTRIES, me)? {
        return Ok(true);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = me;
    Ok(false)
}

/// Whether the mode of the open folder `folder` (`status`) lets anyone but its owner
/// write: everyone, or a group, unless (Linux) the group is this user's alone
/// (`private_group`) and no access list lends the group bits to others (with one, they
/// are its mask; one that cannot be read counts as lending them).
#[cfg_attr(not(target_os = "linux"), allow(unused_variables))]
fn writable_by_others(folder: &Folder, status: &libc::stat) -> bool {
    if status.st_mode & 0o002 != 0 {
        return true;
    }
    if status.st_mode & 0o020 == 0 {
        return false;
    }
    #[cfg(target_os = "linux")]
    {
        let path = CString::new(format!("/proc/self/fd/{}", folder.fd.as_raw_fd())).expect("no NUL in a number");
        let private = private_group() == Some(status.st_gid)
            && matches!(linux_acl::read(&path, linux_acl::ACCESS), Ok(None));
        !private
    }
    #[cfg(not(target_os = "linux"))]
    true
}

/// Why the volume of the open folder `folder` cannot vouch for the owners and modes on
/// it, `None` when it can. macOS: a network volume (others' accounts live on the server),
/// a volume mounted to ignore ownership (`noowners`, the default for external disks: every
/// item reads as owned by whoever looks), or one another user mounted (they can unmount
/// it and put anything at its folder). Linux: anything but a local disk or memory file
/// system the kernel enforces modes on (network, FUSE and other user-space volumes are
/// not on the list).
fn volume_refusal(folder: &Folder, me: libc::uid_t) -> io::Result<Option<&'static str>> {
    let mut fs = MaybeUninit::<libc::statfs>::uninit();
    // SAFETY: the folder's descriptor is live and `fs` is a buffer of the struct fstatfs fills.
    cvt(unsafe { libc::fstatfs(folder.fd.as_raw_fd(), fs.as_mut_ptr()) })?;
    // SAFETY: fstatfs succeeded, so it filled the whole struct.
    Ok(volume_refusal_of(&unsafe { fs.assume_init() }, me))
}

/// macOS: `volume_refusal` for the folder at `path` (followed), which
/// `open_closed_by_lookup` has just found to be a folder, not a link.
#[cfg(target_os = "macos")]
fn volume_refusal_at(path: &std::ffi::CStr, me: libc::uid_t) -> io::Result<Option<&'static str>> {
    let mut fs = MaybeUninit::<libc::statfs>::uninit();
    // SAFETY: `path` is NUL-terminated and `fs` is a buffer of the struct statfs fills.
    cvt(unsafe { libc::statfs(path.as_ptr(), fs.as_mut_ptr()) })?;
    // SAFETY: statfs succeeded, so it filled the whole struct.
    Ok(volume_refusal_of(&unsafe { fs.assume_init() }, me))
}

/// `volume_refusal`'s judgement of a volume's `statfs`.
fn volume_refusal_of(fs: &libc::statfs, me: libc::uid_t) -> Option<&'static str> {
    #[cfg(target_os = "macos")]
    {
        if fs.f_flags & MNT_LOCAL == 0 {
            return Some("is on a network volume");
        }
        if fs.f_flags & MNT_IGNORE_OWNERSHIP != 0 {
            return Some("is on a volume that ignores ownership");
        }
        if fs.f_owner != 0 && fs.f_owner != me {
            return Some("is on a volume another user mounted");
        }
        None
    }
    #[cfg(target_os = "linux")]
    {
        let _ = me;
        // The magic numbers of <linux/magic.h>; f_type's width differs by architecture.
        #[allow(clippy::unnecessary_cast)]
        let kind = fs.f_type as u32;
        (!LOCAL_VOLUMES.contains(&kind)).then_some("is on a network or user-space volume")
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (fs, me);
        Some("is on a volume this build does not check")
    }
}

/// Linux: whether the open folder `folder` is on a FUSE mount only this user's processes
/// can reach (`is_private_fuse_mount`), from the mount its descriptor is on
/// (`/proc/self/fdinfo`, `mnt_id`) and the mount table: an export into an encrypting vault
/// is written there, not staged unencrypted in the cache folder. What cannot be read
/// proves nothing.
#[cfg(target_os = "linux")]
fn on_private_fuse_mount(folder: &Folder, me: libc::uid_t) -> bool {
    let Ok(info) = std::fs::read_to_string(format!("/proc/self/fdinfo/{}", folder.fd.as_raw_fd())) else {
        return false;
    };
    let Some(mount) = info.lines().find_map(|line| line.strip_prefix("mnt_id:")) else {
        return false;
    };
    // Any name in the table may hold bytes that are not UTF-8; the fields read are ASCII.
    std::fs::read("/proc/self/mountinfo")
        .is_ok_and(|table| is_private_fuse_mount(&String::from_utf8_lossy(&table), mount.trim(), me))
}

/// The encrypting vaults `is_private_fuse_mount` takes, as the mount table spells them (libfuse
/// and go-fuse: `fuse.` and the subtype): gocryptfs (its mount.go; its reverse mode, a view of
/// a plain folder, is `gocryptfs-reverse`), CryFS (Cli.cpp, Fuse.cpp), securefs (commands.cpp,
/// `--fssubtype`'s default) and Cryptomator (fuse-nio-adapter's LinuxFuseMountProvider, whose
/// program name libfuse makes the subtype).
#[cfg(any(target_os = "linux", test))]
const VAULTS: [&str; 4] = ["fuse.gocryptfs", "fuse.cryfs", "fuse.securefs", "fuse.fuse-nio-adapter"];

/// Whether the mount table `table` (`/proc/self/mountinfo`, proc(5)) has mount `mount` as
/// one of the `VAULTS`, which user `me` mounted without `allow_other` (which `allow_root` is to the
/// kernel too): the kernel then turns every other account away from all of it, root
/// included unless the system lets administrators in, whatever owners and modes the file
/// system reports. That says who can use the mount, not who can change what is behind it:
/// a vault keeps its files encrypted and authenticated there, while another FUSE file
/// system (sshfs, bindfs, mergerfs, rclone) may show files other accounts also reach, so
/// only the vaults are taken.
#[cfg(any(target_os = "linux", test))]
pub(crate) fn is_private_fuse_mount(table: &str, mount: &str, me: libc::uid_t) -> bool {
    let Some(line) = table.lines().find(|line| line.split(' ').next() == Some(mount)) else {
        return false;
    };
    // Every name in a line has its spaces escaped, so the first " - " ends the mount's own
    // fields; the file system's type, source and options follow.
    let Some((_, volume)) = line.split_once(" - ") else {
        return false;
    };
    let mut fields = volume.split(' ');
    let (Some(kind), Some(_source), Some(options)) = (fields.next(), fields.next(), fields.next()) else {
        return false;
    };
    let mounted_by_me = format!("user_id={me}");
    VAULTS.contains(&kind)
        && options.split(',').any(|option| option == mounted_by_me)
        && !options.split(',').any(|option| option == "allow_other")
}

/// macOS `statfs` flags (`<sys/mount.h>`).
#[cfg(target_os = "macos")]
const MNT_LOCAL: u32 = 0x0000_1000;
#[cfg(target_os = "macos")]
const MNT_IGNORE_OWNERSHIP: u32 = 0x0020_0000;

/// macOS: `Folder::ignores_ownership_locally` for the folder at `path`, without opening
/// it: whether the held route can apply there at all. A gate only (`HeldExport::create`
/// opens the folder and asks its descriptor before taking the route), so a database
/// export to an ordinary volume opens nothing for it.
#[cfg(target_os = "macos")]
pub(crate) fn ignores_ownership_locally_at(path: &Path) -> bool {
    let Ok(path) = CString::new(path.as_os_str().as_bytes()) else { return false };
    let mut fs = MaybeUninit::<libc::statfs>::uninit();
    // SAFETY: `path` is NUL-terminated and `fs` is a buffer of the struct statfs fills.
    if unsafe { libc::statfs(path.as_ptr(), fs.as_mut_ptr()) } != 0 {
        return false;
    }
    // SAFETY: statfs succeeded, so it filled the whole struct.
    volume_ignores_ownership_locally(&unsafe { fs.assume_init() })
}

/// macOS: whether a volume's `statfs` is a local APFS or HFS+ volume mounted to ignore
/// ownership by this user or root.
#[cfg(target_os = "macos")]
fn volume_ignores_ownership_locally(fs: &libc::statfs) -> bool {
    // SAFETY: geteuid has no preconditions.
    let me = unsafe { libc::geteuid() };
    // SAFETY: f_fstypename is a NUL-terminated name inside the struct.
    let kind = unsafe { std::ffi::CStr::from_ptr(fs.f_fstypename.as_ptr()) };
    fs.f_flags & MNT_LOCAL != 0
        && fs.f_flags & MNT_IGNORE_OWNERSHIP != 0
        && (fs.f_owner == 0 || fs.f_owner == me)
        && (kind == c"apfs" || kind == c"hfs")
}

/// Linux: the file systems `volume_refusal` takes, by `statfs` type: ext2/3/4, XFS, Btrfs,
/// tmpfs, ramfs, F2FS, bcachefs, ZFS, JFS, ReiserFS, NILFS2, overlayfs, FAT, exFAT, NTFS3,
/// HFS+, ISO 9660, UDF and SquashFS.
#[cfg(target_os = "linux")]
const LOCAL_VOLUMES: [u32; 19] = [
    0xEF53, 0x5846_5342, 0x9123_683E, 0x0102_1994, 0x8584_58F6, 0xF2F5_2010, 0xCA45_1A4E, 0x2FC1_2FC1, 0x3153_464A,
    0x5265_4973, 0x3434, 0x794C_7630, 0x4D44, 0x2011_BAB0, 0x7366_746E, 0x482B, 0x9660, 0x1501_3346, 0x7371_7368,
];

impl Folder {
    /// macOS: whether a file in a folder made here can be named by the folder's identity
    /// (`/.vol/<device>/<inode>/<name>`, which no rename or link along a path can
    /// redirect): an APFS or HFS+ volume, local, that enforces ownership and that this
    /// user or root mounted (`volume_refusal`).
    #[cfg(target_os = "macos")]
    pub(crate) fn reachable_by_identity(&self) -> bool {
        // SAFETY: geteuid has no preconditions.
        if !matches!(volume_refusal(self, unsafe { libc::geteuid() }), Ok(None)) {
            return false;
        }
        let mut fs = MaybeUninit::<libc::statfs>::uninit();
        // SAFETY: as in `volume_refusal`.
        if unsafe { libc::fstatfs(self.fd.as_raw_fd(), fs.as_mut_ptr()) } != 0 {
            return false;
        }
        // SAFETY: fstatfs succeeded, so it filled the whole struct.
        let fs = unsafe { fs.assume_init() };
        // SAFETY: f_fstypename is a NUL-terminated name inside the struct.
        let kind = unsafe { std::ffi::CStr::from_ptr(fs.f_fstypename.as_ptr()) };
        kind == c"apfs" || kind == c"hfs"
    }

    /// macOS: whether this folder is on a local APFS or HFS+ volume mounted to ignore
    /// ownership (`noowners`, as macOS mounts an external disk by default) by this user or
    /// root: where the held export route (`native::HeldExport`) applies.
    #[cfg(target_os = "macos")]
    pub(crate) fn ignores_ownership_locally(&self) -> bool {
        let mut fs = MaybeUninit::<libc::statfs>::uninit();
        // SAFETY: as in `volume_refusal`.
        if unsafe { libc::fstatfs(self.fd.as_raw_fd(), fs.as_mut_ptr()) } != 0 {
            return false;
        }
        // SAFETY: fstatfs succeeded, so it filled the whole struct.
        volume_ignores_ownership_locally(&unsafe { fs.assume_init() })
    }

    /// Whether anyone but this user may add, rename or remove an entry of this folder,
    /// through its mode or (macOS) an access entry, for one this user just made: a folder
    /// takes access entries its parent hands to its subfolders.
    pub(crate) fn lets_others_change_entries(&self) -> io::Result<bool> {
        // SAFETY: geteuid has no preconditions.
        others_may_change_entries(self, &self.status()?, unsafe { libc::geteuid() })
    }
}

/// Linux: the group that is this user's alone, if one is: the user private group of
/// Debian, Ubuntu and Fedora (a group named as the user, the user's primary group, with
/// no other member), where a umask of 002 leaves the user's folders writable by it.
/// Proven from the local account files only (`is_private_group`), once per process;
/// `None` when they do not prove it.
#[cfg(target_os = "linux")]
fn private_group() -> Option<libc::gid_t> {
    static GROUP: std::sync::OnceLock<Option<libc::gid_t>> = std::sync::OnceLock::new();
    *GROUP.get_or_init(|| {
        // SAFETY: geteuid has no preconditions.
        let me = unsafe { libc::geteuid() };
        let mut buffer = vec![0u8; 16 * 1024];
        let mut entry = MaybeUninit::<libc::passwd>::uninit();
        let mut found: *mut libc::passwd = std::ptr::null_mut();
        // SAFETY: `entry` and `buffer` are writable for their lengths; `found` receives a
        // pointer to `entry` or null.
        let done = unsafe { libc::getpwuid_r(me, entry.as_mut_ptr(), buffer.as_mut_ptr().cast(), buffer.len(), &mut found) };
        if done != 0 || found.is_null() {
            return None;
        }
        // SAFETY: getpwuid_r filled `entry`, whose strings point into `buffer`.
        let (name, gid) = unsafe {
            let entry = entry.assume_init();
            (std::ffi::CStr::from_ptr(entry.pw_name).to_str().ok()?.to_owned(), entry.pw_gid)
        };
        let nsswitch = match std::fs::read_to_string("/etc/nsswitch.conf") {
            Ok(text) => text,
            Err(e) if e.kind() == io::ErrorKind::NotFound => String::new(),
            Err(_) => return None,
        };
        let passwd = std::fs::read_to_string("/etc/passwd").ok()?;
        let group = std::fs::read_to_string("/etc/group").ok()?;
        is_private_group(&name, me, gid, &passwd, &group, &nsswitch).then_some(gid)
    })
}

/// Whether `gid` is the private group of the user `name` (`uid`) by the account files
/// given: the user's own entry has it as the primary group and no other user's does; one
/// group has that number, it is named as the user and lists no member but the user; and
/// `nsswitch` takes accounts and groups from local sources only (`files`, `compat`
/// without a `+`/`-` include, `systemd`, whose dynamic and home users get groups of their
/// own), since a directory service (sss, ldap, winbind, nis) can hold members these files
/// do not show. No `nsswitch` text is the C library's default, the files. A malformed
/// line proves nothing.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn is_private_group(name: &str, uid: libc::uid_t, gid: libc::gid_t, passwd: &str, group: &str, nsswitch: &str) -> bool {
    for database in ["passwd", "group"] {
        let line = nsswitch
            .lines()
            .map(|line| line.split('#').next().unwrap_or("").trim())
            .find(|line| line.split(':').next().map(str::trim) == Some(database));
        if let Some(line) = line {
            let sources = line.split_once(':').map_or("", |(_, sources)| sources);
            let local = sources
                .split_whitespace()
                .filter(|source| !source.starts_with('['))
                .all(|source| matches!(source, "files" | "compat" | "systemd"));
            if !local {
                return false;
            }
        }
    }
    let (uid, gid) = (uid.to_string(), gid.to_string());
    let mut own = false;
    for line in passwd.lines().filter(|line| !line.trim().is_empty() && !line.starts_with('#')) {
        if line.starts_with('+') || line.starts_with('-') {
            return false;
        }
        let fields: Vec<&str> = line.split(':').collect();
        if fields.len() < 4 {
            return false;
        }
        if fields[3] == gid {
            if fields[0] == name && fields[2] == uid {
                own = true;
            } else {
                return false;
            }
        }
    }
    let mut named = false;
    for line in group.lines().filter(|line| !line.trim().is_empty() && !line.starts_with('#')) {
        if line.starts_with('+') || line.starts_with('-') {
            return false;
        }
        let fields: Vec<&str> = line.split(':').collect();
        if fields.len() < 4 {
            return false;
        }
        if fields[2] == gid {
            let members_mine = fields[3].split(',').filter(|m| !m.is_empty()).all(|m| m == name);
            if named || fields[0] != name || !members_mine {
                return false;
            }
            named = true;
        }
    }
    own && named
}

#[cfg(target_os = "macos")]
fn clear_access_list(fd: RawFd) -> io::Result<()> {
    use macos_acl::*;
    // SAFETY: `fd` is live; a null answer is checked.
    let acl = unsafe { acl_get_fd_np(fd, ACL_TYPE_EXTENDED) };
    if acl.is_null() {
        let e = io::Error::last_os_error();
        return match e.raw_os_error() {
            Some(libc::ENOENT) | Some(libc::ENOTSUP) | Some(libc::EOPNOTSUPP) => Ok(()),
            _ => Err(e),
        };
    }
    let mut entry: AclEntry = std::ptr::null_mut();
    // SAFETY: `acl` is live; `entry` receives a pointer into it.
    let has_entries = unsafe { acl_get_entry(acl, ACL_FIRST_ENTRY, &mut entry) } == 0;
    // SAFETY: `acl` came from acl_get_fd_np and is freed once.
    unsafe { acl_free(acl) };
    if !has_entries {
        return Ok(());
    }
    set_access_list(fd, None)
}

#[cfg(target_os = "linux")]
fn clear_access_list(fd: RawFd) -> io::Result<()> {
    for name in [linux_acl::ACCESS, linux_acl::DEFAULT] {
        // SAFETY: `fd` is live and `name` is NUL-terminated.
        if let Err(e) = cvt(unsafe { libc::fremovexattr(fd, name.as_ptr()) }) {
            match e.raw_os_error() {
                Some(libc::ENODATA) | Some(libc::ENOTSUP) => {}
                _ => return Err(e),
            }
        }
    }
    Ok(())
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn clear_access_list(_fd: RawFd) -> io::Result<()> {
    Ok(())
}

/// macOS: gives the open file `fd` the access list `acl` (a `kauth_filesec` as
/// `getattrlist` reports it), or none.
#[cfg(target_os = "macos")]
fn set_access_list(fd: RawFd, acl: Option<&[u8]>) -> io::Result<()> {
    use macos_acl::*;
    let list = match acl {
        // SAFETY: `acl` holds a whole kauth_filesec as the kernel wrote it; the call reads
        // its entry count and that many entries, which `AccessList::read` checked fit.
        Some(bytes) => unsafe { acl_copy_int_native(bytes.as_ptr().cast()) },
        // SAFETY: no preconditions.
        None => unsafe { acl_init(0) },
    };
    if list.is_null() {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: `fd` and `list` are live.
    let set = cvt(unsafe { acl_set_fd_np(fd, list, ACL_TYPE_EXTENDED) });
    // SAFETY: `list` was made above and is freed once.
    unsafe { acl_free(list) };
    set.map(drop)
}

/// The access list of a file, as the system stores it: macOS's `kauth_filesec`, Linux's
/// `system.posix_acl_access` value. `None` for a file that has none.
type AccessList = Option<Vec<u8>>;

/// macOS: the identity and the access list of what `name` in `folder` leads to (a link
/// at the name followed, as `Prior::of` follows it), in one call, without opening it.
#[cfg(target_os = "macos")]
fn identity_and_access_list(folder: &Folder, name: &OsStr) -> io::Result<(Identity, AccessList)> {
    let c_name = entry_name(name)?;
    let mut request: libc::attrlist = unsafe { std::mem::zeroed() };
    request.bitmapcount = libc::ATTR_BIT_MAP_COUNT;
    request.commonattr = libc::ATTR_CMN_DEVID | libc::ATTR_CMN_EXTENDED_SECURITY | libc::ATTR_CMN_FILEID;
    // A list holds at most 128 entries of 24 bytes (KAUTH_ACL_MAX_ENTRIES).
    let mut reply = vec![0u8; 8192];
    // SAFETY: the folder's descriptor is live, `c_name` is NUL-terminated, and `reply`
    // is a writable buffer of the length given.
    cvt(unsafe {
        libc::getattrlistat(
            folder.fd.as_raw_fd(),
            c_name.as_ptr(),
            (&mut request as *mut libc::attrlist).cast(),
            reply.as_mut_ptr().cast(),
            reply.len(),
            0,
        )
    })?;
    // Laid out in attribute order: the length, the device, the access list's reference
    // (an offset from the reference itself, and a length), the file id.
    let u32_at = |at: usize| u32::from_ne_bytes(reply[at..at + 4].try_into().expect("4 bytes"));
    let malformed = || io::Error::other("getattrlist answered a reply this code cannot read");
    let length = u32_at(0) as usize;
    if length < 24 || length > reply.len() {
        return Err(malformed());
    }
    let dev = i32::from_ne_bytes(reply[4..8].try_into().expect("4 bytes"));
    let offset = i32::from_ne_bytes(reply[8..12].try_into().expect("4 bytes"));
    let acl_length = u32_at(12) as usize;
    let file_id = u64::from_ne_bytes(reply[16..24].try_into().expect("8 bytes"));
    let acl = if acl_length == 0 {
        None
    } else {
        let start = usize::try_from(8 + i64::from(offset)).map_err(|_| malformed())?;
        let bytes = reply.get(start..start + acl_length).ok_or_else(malformed)?;
        // A kauth_filesec: magic, owner and group (16 bytes each), the entry count and
        // flags, then 24 bytes an entry.
        let count = u32::from_ne_bytes(bytes.get(36..40).ok_or_else(malformed)?.try_into().expect("4 bytes"));
        if count != u32::MAX && (count > 128 || 44 + count as usize * 24 > bytes.len()) {
            return Err(malformed());
        }
        (count != u32::MAX).then(|| bytes.to_vec())
    };
    Ok(((dev as libc::dev_t, file_id as libc::ino_t), acl))
}

/// Linux: reading and writing POSIX access lists, the `system.posix_acl_*` extended
/// attributes, as opaque values.
#[cfg(target_os = "linux")]
mod linux_acl {
    use super::*;
    pub(super) const ACCESS: &std::ffi::CStr = c"system.posix_acl_access";
    pub(super) const DEFAULT: &std::ffi::CStr = c"system.posix_acl_default";

    /// The list `kind` of the file at `path` (followed), `None` when it has none or the
    /// volume keeps none.
    pub(super) fn read(path: &CString, kind: &std::ffi::CStr) -> io::Result<AccessList> {
        let mut value = vec![0u8; 4096];
        loop {
            // SAFETY: both strings are NUL-terminated and `value` is writable for its length.
            let got = unsafe { libc::getxattr(path.as_ptr(), kind.as_ptr(), value.as_mut_ptr().cast(), value.len()) };
            if got >= 0 {
                value.truncate(got as usize);
                return Ok(Some(value));
            }
            let e = io::Error::last_os_error();
            match e.raw_os_error() {
                Some(libc::ENODATA) | Some(libc::ENOTSUP) => return Ok(None),
                Some(libc::ERANGE) if value.len() < 1 << 20 => value.resize(value.len() * 4, 0),
                _ => return Err(e),
            }
        }
    }

    /// Gives the open file `fd` the access list `acl`, or takes away the one it has.
    pub(super) fn set(fd: RawFd, acl: Option<&[u8]>) -> io::Result<()> {
        let done = match acl {
            // SAFETY: `fd` is live, the name is NUL-terminated, and `bytes` is readable.
            Some(bytes) => cvt(unsafe { libc::fsetxattr(fd, ACCESS.as_ptr(), bytes.as_ptr().cast(), bytes.len(), 0) }),
            // SAFETY: as above.
            None => cvt(unsafe { libc::fremovexattr(fd, ACCESS.as_ptr()) }),
        };
        match done {
            Ok(_) => Ok(()),
            Err(e) if acl.is_none() && matches!(e.raw_os_error(), Some(libc::ENODATA) | Some(libc::ENOTSUP)) => Ok(()),
            Err(e) => Err(e),
        }
    }
}

/// macOS: the extended attribute `name` of the open file `file`, `None` when it has none.
#[cfg(target_os = "macos")]
pub(crate) fn extended_attribute(file: &File, name: &std::ffi::CStr) -> io::Result<Option<Vec<u8>>> {
    let mut value = vec![0u8; 256];
    // SAFETY: `file` is open, `name` is NUL-terminated and `value` is writable for its length.
    let got = unsafe { libc::fgetxattr(file.as_raw_fd(), name.as_ptr(), value.as_mut_ptr().cast(), value.len(), 0, 0) };
    if got < 0 {
        let e = io::Error::last_os_error();
        return match e.raw_os_error() {
            Some(libc::ENOATTR) => Ok(None),
            _ => Err(e),
        };
    }
    value.truncate(got as usize);
    Ok(Some(value))
}

/// macOS: sets the extended attribute `name` of the open file `file` to `value`, or
/// removes it.
#[cfg(target_os = "macos")]
pub(crate) fn set_extended_attribute(file: &File, name: &std::ffi::CStr, value: Option<&[u8]>) -> io::Result<()> {
    let fd = file.as_raw_fd();
    match value {
        // SAFETY: `fd` is open, `name` is NUL-terminated and `value` readable.
        Some(value) => cvt(unsafe { libc::fsetxattr(fd, name.as_ptr(), value.as_ptr().cast(), value.len(), 0, 0) })?,
        // SAFETY: as above.
        None => cvt(unsafe { libc::fremovexattr(fd, name.as_ptr(), 0) })?,
    };
    Ok(())
}

/// Linux: whether the file at `path` (followed) has an access list.
#[cfg(target_os = "linux")]
pub(crate) fn has_access_list(path: &CString) -> io::Result<bool> {
    Ok(linux_acl::read(path, linux_acl::ACCESS)?.is_some())
}

/// macOS: whether the open file `file` has an access list with an entry in it.
#[cfg(target_os = "macos")]
pub(crate) fn file_has_access_list(file: &File) -> io::Result<bool> {
    use macos_acl::*;
    // SAFETY: the descriptor is live; a null answer is checked.
    let acl = unsafe { acl_get_fd_np(file.as_raw_fd(), ACL_TYPE_EXTENDED) };
    if acl.is_null() {
        let e = io::Error::last_os_error();
        return match e.raw_os_error() {
            Some(libc::ENOENT) => Ok(false),
            _ => Err(e),
        };
    }
    let mut entry: AclEntry = std::ptr::null_mut();
    // SAFETY: `acl` is live; `entry` receives a pointer into it.
    let has_entries = unsafe { acl_get_entry(acl, ACL_FIRST_ENTRY, &mut entry) } == 0;
    // SAFETY: `acl` came from acl_get_fd_np and is freed once.
    unsafe { acl_free(acl) };
    Ok(has_entries)
}

/// Copies `from`'s bytes into `to`, both from their start: `fcopyfile` on macOS,
/// `copy_file_range` (through `io::copy`) on Linux.
pub(crate) fn copy_data(from: &File, to: &File) -> io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        // SAFETY: both descriptors are live; a null state copies with no callbacks.
        cvt(unsafe { libc::fcopyfile(from.as_raw_fd(), to.as_raw_fd(), std::ptr::null_mut(), libc::COPYFILE_DATA) })?;
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let (mut from, mut to) = (from, to);
        io::copy(&mut from, &mut to).map(drop)
    }
}

/// The file a write replaces, as it was when the write began.
///
/// Its mode, group and access list are read when the bytes are in (a change made while
/// the write ran is kept), but only from that same file: never from whatever else sits
/// at the name by then, which in a folder someone else can write may be a file they put
/// there. With nothing at the name when the write began, the new file is a new file,
/// whatever appears there later, and keeps what it was made with in its folder.
///
/// "The same file" is its device and inode, which a file put at the name later can
/// only share if the number is reused. APFS never reuses one and HFS+ only after its
/// 32-bit catalog IDs wrap; ext4 and others hand a freed number to the next file made,
/// so on Linux the file is held by an `O_PATH` descriptor (no read permission needed,
/// never blocks, reads nothing) for the length of the write, which keeps its number
/// taken. Elsewhere nothing is opened, only looked up (`stat`, `getattrlist`), as the
/// path-based write did: an open of a macOS file can have side effects (an evicted
/// iCloud file is downloaded).
pub(crate) struct Prior {
    /// Linux: the replaced file, held so that its inode number stays its own.
    pin: Option<OwnedFd>,
    at_start: libc::stat,
    /// macOS: its access list when the write began, read with its identity in one call;
    /// `None` when that call failed or found another file.
    #[cfg(target_os = "macos")]
    access_list_at_start: Option<AccessList>,
}

impl Prior {
    /// What is at `name` in `folder` now, following a link at the name as a save
    /// always has (a database reached through a link keeps the mode of the file it
    /// names). `None` when nothing is there or it cannot be examined, which the write
    /// treats as a new file, as it always has.
    pub(crate) fn of(folder: &Folder, name: &OsStr) -> Option<Prior> {
        if let Some(pin) = folder.pin(name) {
            if let Ok(at_start) = fstat(pin.as_raw_fd()) {
                return Some(Prior::with(folder, name, Some(pin), at_start));
            }
        }
        folder.stat(name, true).ok().map(|at_start| Prior::with(folder, name, None, at_start))
    }

    #[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
    fn with(folder: &Folder, name: &OsStr, pin: Option<OwnedFd>, at_start: libc::stat) -> Prior {
        Prior {
            #[cfg(target_os = "macos")]
            access_list_at_start: identity_and_access_list(folder, name)
                .ok()
                .filter(|(identity, _)| *identity == identity_of(&at_start))
                .map(|(_, acl)| acl),
            pin,
            at_start,
        }
    }

    /// The mode the temp file is created with: the owner's read and write and nothing
    /// for anyone else, until it takes the replaced file's mode, group and access list.
    pub(crate) fn creation_mode(&self) -> libc::mode_t {
        0o600
    }

    /// The replaced file's group now (`now`).
    pub(crate) fn group(&self, folder: &Folder, name: &OsStr) -> libc::gid_t {
        self.now(folder, name).st_gid
    }

    /// The replaced file's `stat` now: through the held file, else from the name while
    /// it still leads to the same file, else as it was at the start.
    fn now(&self, folder: &Folder, name: &OsStr) -> libc::stat {
        match &self.pin {
            Some(pin) => fstat(pin.as_raw_fd()).unwrap_or(self.at_start),
            None => folder
                .stat(name, true)
                .ok()
                .filter(|st| identity_of(st) == identity_of(&self.at_start))
                .unwrap_or(self.at_start),
        }
    }

    /// The replaced file's access list now, by the same rule as `now`; `None` when it
    /// cannot be read from that file.
    #[cfg(target_os = "macos")]
    fn access_list_now(&self, folder: &Folder, name: &OsStr) -> Option<AccessList> {
        identity_and_access_list(folder, name)
            .ok()
            .filter(|(identity, _)| *identity == identity_of(&self.at_start))
            .map(|(_, acl)| acl)
            .or_else(|| self.access_list_at_start.clone())
    }

    #[cfg(target_os = "linux")]
    fn access_list_now(&self, _folder: &Folder, _name: &OsStr) -> Option<AccessList> {
        let pin = self.pin.as_ref()?;
        let path = CString::new(format!("/proc/self/fd/{}", pin.as_raw_fd())).expect("no NUL in a number");
        linux_acl::read(&path, linux_acl::ACCESS).ok()
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    fn access_list_now(&self, _folder: &Folder, _name: &OsStr) -> Option<AccessList> {
        None
    }

    /// Gives `file` what the replaced file has, through `file`'s own descriptor, so an
    /// overwrite neither widens nor narrows access: its group, its access list (or none),
    /// then its mode, in that order (a change of group can clear the set-ID bits, and on
    /// Linux the mode's group bits are the access list's mask). A group this user may not
    /// give a file stays the one `file` has, and the mode then gives that group nothing.
    /// Set-user-ID and set-group-ID are kept only from a file this user owns: on someone
    /// else's they named that owner, and on this user's new file they would name this
    /// user instead. A failure is logged and the next step still runs.
    pub(crate) fn give_attributes_to(&self, folder: &Folder, name: &OsStr, file: &File) {
        let st = self.now(folder, name);
        let fd = file.as_raw_fd();
        let group_taken = match fstat(fd) {
            Ok(mine) if mine.st_gid == st.st_gid => true,
            // SAFETY: `file` is open; -1 leaves the owner as it is.
            _ => match cvt(unsafe { libc::fchown(fd, libc::uid_t::MAX, st.st_gid) }) {
                Ok(_) => true,
                Err(e) => {
                    eprintln!("[write] could not give the new file the group {} of the file it replaces: {e}", st.st_gid);
                    false
                }
            },
        };
        if let Some(acl) = self.access_list_now(folder, name) {
            if let Err(e) = set_file_access_list(fd, acl.as_deref()) {
                eprintln!("[write] could not give the new file the access list of the file it replaces: {e}");
            }
        }
        let mut mode: libc::mode_t = st.st_mode & 0o7777;
        // SAFETY: geteuid has no preconditions.
        if st.st_uid != unsafe { libc::geteuid() } {
            mode &= !(libc::S_ISUID | libc::S_ISGID);
        }
        if !group_taken {
            mode &= !0o070;
        }
        // SAFETY: `file` is open. A mode the system refuses as a whole (macOS refuses
        // the sticky bit on a file) is applied without its special bits.
        let applied = cvt(unsafe { libc::fchmod(fd, mode) }).or_else(|_| cvt(unsafe { libc::fchmod(fd, mode & 0o777) }));
        if let Err(e) = applied {
            eprintln!("[write] could not give the new file the mode {mode:o} of the file it replaces: {e}");
        }
    }
}

/// Gives the open file `fd` the access list `acl`, or takes away any it has. With no
/// list to give, one it does not have is not touched.
#[cfg(target_os = "macos")]
fn set_file_access_list(fd: RawFd, acl: Option<&[u8]>) -> io::Result<()> {
    match acl {
        Some(_) => set_access_list(fd, acl),
        None => clear_access_list(fd),
    }
}

#[cfg(target_os = "linux")]
fn set_file_access_list(fd: RawFd, acl: Option<&[u8]>) -> io::Result<()> {
    linux_acl::set(fd, acl)
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn set_file_access_list(_fd: RawFd, _acl: Option<&[u8]>) -> io::Result<()> {
    Ok(())
}

#[cfg(target_os = "macos")]
mod macos_acl {
    //! The few calls of macOS's access-list API (`<sys/acl.h>`, in libSystem) the
    //! staging and save code needs. The enums are C ints.
    use std::ffi::c_void;
    use std::io;
    pub(super) type Acl = *mut c_void;
    pub(super) type AclEntry = *mut c_void;
    pub(super) type AclFlagset = *mut c_void;
    pub(super) type AclPermset = *mut c_void;
    pub(super) const ACL_TYPE_EXTENDED: libc::c_int = 0x0000_0100;
    pub(super) const ACL_FIRST_ENTRY: libc::c_int = 0;
    pub(super) const ACL_NEXT_ENTRY: libc::c_int = -1;
    pub(super) const ACL_ENTRY_ONLY_INHERIT: libc::c_int = 1 << 8;
    const ACL_EXTENDED_ALLOW: libc::c_int = 1;
    /// The rights that let whoever holds them add, rename or remove an entry of a folder:
    /// ACL_ADD_FILE, ACL_ADD_SUBDIRECTORY, ACL_DELETE_CHILD.
    pub(super) const CHANGE_ENTRIES: &[libc::c_int] = &[1 << 2, 1 << 5, 1 << 6];
    /// The right that lets whoever holds it rename or remove the object itself: ACL_DELETE.
    pub(super) const REMOVE_ITSELF: &[libc::c_int] = &[1 << 4];
    extern "C" {
        pub(super) fn acl_get_fd_np(fd: libc::c_int, kind: libc::c_int) -> Acl;
        pub(super) fn acl_set_fd_np(fd: libc::c_int, acl: Acl, kind: libc::c_int) -> libc::c_int;
        pub(super) fn acl_get_entry(acl: Acl, which: libc::c_int, entry: *mut AclEntry) -> libc::c_int;
        pub(super) fn acl_get_flagset_np(object: AclEntry, flags: *mut AclFlagset) -> libc::c_int;
        pub(super) fn acl_free(object: *mut c_void) -> libc::c_int;
        pub(super) fn acl_init(count: libc::c_int) -> Acl;
        pub(super) fn acl_copy_int_native(buf: *const c_void) -> Acl;
        fn acl_get_flag_np(flags: AclFlagset, flag: libc::c_int) -> libc::c_int;
        fn acl_get_tag_type(entry: AclEntry, tag: *mut libc::c_int) -> libc::c_int;
        fn acl_get_permset(entry: AclEntry, permset: *mut AclPermset) -> libc::c_int;
        fn acl_get_perm_np(permset: AclPermset, perm: libc::c_int) -> libc::c_int;
        fn acl_get_qualifier(entry: AclEntry) -> *mut c_void;
        fn mbr_uid_to_uuid(uid: libc::uid_t, uuid: *mut u8) -> libc::c_int;
    }

    /// Whether the access list of the open folder `fd` lets anyone but the user `me`
    /// do one of `rights` to it: an allow entry that applies to the folder itself (not
    /// one only handed to what is made inside) and names someone else, a group included.
    pub(super) fn lets_others(fd: libc::c_int, rights: &[libc::c_int], me: libc::uid_t) -> io::Result<bool> {
        // SAFETY: `fd` is live; a null answer is checked.
        let acl = unsafe { acl_get_fd_np(fd, ACL_TYPE_EXTENDED) };
        if acl.is_null() {
            let e = io::Error::last_os_error();
            return match e.raw_os_error() {
                Some(libc::ENOENT) | Some(libc::ENOTSUP) | Some(libc::EOPNOTSUPP) => Ok(false),
                _ => Err(e),
            };
        }
        Ok(judged(acl, rights, me))
    }

    /// `lets_others` for an access list as the system stores it (a `kauth_filesec`, as
    /// a lookup answers it, `super::look_up`); `None` for an object that has none.
    pub(super) fn stored_lets_others(stored: Option<&[u8]>, rights: &[libc::c_int], me: libc::uid_t) -> io::Result<bool> {
        let Some(stored) = stored else { return Ok(false) };
        // SAFETY: `stored` is a whole kauth_filesec whose entry count `look_up` checked
        // against its length; the call copies it and a null answer is checked.
        let acl = unsafe { acl_copy_int_native(stored.as_ptr().cast()) };
        if acl.is_null() {
            return Err(io::Error::last_os_error());
        }
        Ok(judged(acl, rights, me))
    }

    /// The judgement of `lets_others` on the list `acl`, which it frees.
    fn judged(acl: Acl, rights: &[libc::c_int], me: libc::uid_t) -> bool {
        // This user's UUID, asked of the membership service only for an entry that
        // grants one of `rights` (a deny entry, the usual one, never needs it).
        let mut asked_uuid: Option<Option<[u8; 16]>> = None;
        let mut found = false;
        let mut which = ACL_FIRST_ENTRY;
        loop {
            let mut entry: AclEntry = std::ptr::null_mut();
            // SAFETY: `acl` is live; `entry` receives a pointer into it.
            if unsafe { acl_get_entry(acl, which, &mut entry) } != 0 {
                break;
            }
            which = ACL_NEXT_ENTRY;
            let mut tag = 0;
            let mut flags: AclFlagset = std::ptr::null_mut();
            let mut perms: AclPermset = std::ptr::null_mut();
            // SAFETY: `entry` is an entry of the live `acl`; each pointer points into it.
            let read = unsafe {
                acl_get_tag_type(entry, &mut tag) == 0
                    && acl_get_flagset_np(entry, &mut flags) == 0
                    && acl_get_permset(entry, &mut perms) == 0
            };
            if !read {
                found = true;
                break;
            }
            // SAFETY: as above.
            if tag != ACL_EXTENDED_ALLOW || unsafe { acl_get_flag_np(flags, ACL_ENTRY_ONLY_INHERIT) } == 1 {
                continue;
            }
            // SAFETY: as above.
            if !rights.iter().any(|&right| unsafe { acl_get_perm_np(perms, right) } == 1) {
                continue;
            }
            let my_uuid = *asked_uuid.get_or_insert_with(|| {
                let mut uuid = [0u8; 16];
                // SAFETY: `uuid` is the 16-byte buffer the call fills.
                (unsafe { mbr_uid_to_uuid(me, uuid.as_mut_ptr()) } == 0).then_some(uuid)
            });
            // SAFETY: as above; the qualifier of an extended entry is a 16-byte guid_t,
            // freed with acl_free.
            let qualifier = unsafe { acl_get_qualifier(entry) };
            let mine = !qualifier.is_null()
                // SAFETY: a non-null qualifier points to 16 readable bytes.
                && my_uuid.is_some_and(|uuid| unsafe { std::slice::from_raw_parts(qualifier as *const u8, 16) } == uuid);
            if !qualifier.is_null() {
                // SAFETY: freed once.
                unsafe { acl_free(qualifier) };
            }
            if !mine {
                found = true;
                break;
            }
        }
        // SAFETY: `acl` came from acl_get_fd_np or acl_copy_int_native and is freed once.
        unsafe { acl_free(acl) };
        found
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A folder whose listing fails part way is an error, never a shorter list. The stream's
    /// descriptor is swapped for one that is no folder, which readdir then fails on.
    #[test]
    fn a_listing_that_fails_is_not_the_end_of_the_folder() {
        let not_a_folder = File::open("/dev/null").unwrap();
        // SAFETY: a NUL-terminated path; the stream is this test's alone and closed once.
        unsafe {
            let dir = libc::opendir(c"/".as_ptr());
            assert!(!dir.is_null());
            assert!(libc::dup2(not_a_folder.as_raw_fd(), libc::dirfd(dir)) != -1);
            let next = next_entry(dir);
            libc::closedir(dir);
            assert!(next.is_err(), "{next:?}");
        }
    }
}
