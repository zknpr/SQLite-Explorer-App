//! Writes into one folder through a single descriptor on it (Unix).
//!
//! A save or an export is handed a path, and every step after that used to name the
//! folder again by that path: the create, the mode copy, the rename, the cleanup.
//! Anyone who can rename entries along it (the folder's owner, or the owner of the
//! folder above it) could swap a component for a link between two of those steps and
//! send the next one somewhere else. Here the folder is opened once and everything
//! after that is named relative to the descriptor (`openat`, `mkdirat`, `renameat`,
//! `unlinkat`, `fstatat`), and a mode goes on through the file's own descriptor
//! (`fchmod`), so a rename or a link swapped in along the path after the open cannot
//! redirect any of them.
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
/// (a drop box): a save into it has always worked, and opening it to read would not.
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

    fn adopt(open: impl Fn(libc::c_int) -> libc::c_int) -> io::Result<Folder> {
        let (fd, listable) = match cvt(open(libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC)) {
            Ok(fd) => (fd, true),
            Err(e) if e.raw_os_error() == Some(libc::EACCES) => (cvt(open(SEARCH_ONLY | libc::O_CLOEXEC))?, false),
            Err(e) => return Err(e),
        };
        // SAFETY: open returned a new descriptor that nothing else owns.
        Ok(Folder { fd: unsafe { OwnedFd::from_raw_fd(fd) }, listable })
    }

    pub(crate) fn identity(&self) -> io::Result<Identity> {
        identity(&self.fd)
    }

    /// The folder's own `stat`, through its descriptor.
    pub(crate) fn status(&self) -> io::Result<libc::stat> {
        fstat(self.fd.as_raw_fd())
    }

    /// `fstatat` on one entry, following a link at the name only when `follow`.
    pub(crate) fn stat(&self, name: &OsStr, follow: bool) -> io::Result<libc::stat> {
        let name = entry_name(name)?;
        let flags = if follow { 0 } else { libc::AT_SYMLINK_NOFOLLOW };
        let mut st = MaybeUninit::<libc::stat>::uninit();
        // SAFETY: the folder's descriptor is live, `name` is NUL-terminated, and `st`
        // is a buffer of the struct fstatat fills.
        cvt(unsafe { libc::fstatat(self.fd.as_raw_fd(), name.as_ptr(), st.as_mut_ptr(), flags) })?;
        // SAFETY: fstatat succeeded, so it filled the whole struct.
        Ok(unsafe { st.assume_init() })
    }

    // mode_t is u16 on macOS and u32 on Linux; the vararg is an unsigned int on both.
    #[allow(clippy::useless_conversion)]
    fn open_at(&self, name: &OsStr, flags: libc::c_int, mode: libc::mode_t) -> io::Result<OwnedFd> {
        let name = entry_name(name)?;
        // SAFETY: as `stat`; openat takes the mode as an unsigned int vararg.
        let fd = cvt(unsafe {
            libc::openat(self.fd.as_raw_fd(), name.as_ptr(), flags | libc::O_CLOEXEC, libc::c_uint::from(mode))
        })?;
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
    /// Someone who can rename entries here can still put another folder at the name
    /// between the mkdir and the open: their own, or one of this user's. Only an empty
    /// folder this user owns is taken; anything else is refused and left exactly as it
    /// is (no mode, access list or entry of it changed), since it is not this write's.
    /// Ownership is the system's answer, not a uid compared here: a volume that maps
    /// ids (sshfs, NFS with squash, cifs) can report another owner for a folder this
    /// user just made and may still change.
    pub(crate) fn create_folder(&self, name: &OsStr) -> io::Result<Folder> {
        let c_name = entry_name(name)?;
        // SAFETY: as `stat`.
        cvt(unsafe { libc::mkdirat(self.fd.as_raw_fd(), c_name.as_ptr(), 0o700) })?;
        #[cfg(test)]
        after_mkdir(name);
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
        loop {
            // SAFETY: `dir` is live; readdir returns null at the end.
            let entry = unsafe { libc::readdir(dir) };
            if entry.is_null() {
                break;
            }
            // SAFETY: a non-null entry's d_name is a NUL-terminated string.
            let name = unsafe { std::ffi::CStr::from_ptr((*entry).d_name.as_ptr()) }.to_bytes().to_vec();
            if name == b"." || name == b".." {
                continue;
            }
            names.push(OsString::from_vec(name));
        }
        // SAFETY: `dir` is live and is closed exactly once, with its descriptor.
        unsafe { libc::closedir(dir) };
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

    /// macOS: a folder made inside another takes the entries of that folder's access
    /// list marked to be inherited by folders, and they apply to it as well as to what
    /// is made inside it. Marks every entry of this folder's list "only inherit": it no
    /// longer grants anything on the folder itself (no one it names can add, remove or
    /// read entries here), while a file made inside inherits exactly what it did.
    /// Returns `Some` when entries were marked and kept, with the files this check
    /// made here and could not remove (name and identity, as made); `None` when there
    /// were none, or when the marked list kept this user from making, listing or
    /// removing a file here where the list as it was did not, and was put back.
    #[cfg(target_os = "macos")]
    pub(crate) fn keep_inherited_entries_off_itself(&self) -> io::Result<Option<Vec<(OsString, Identity)>>> {
        use macos_acl::*;
        // SAFETY: the folder's descriptor is live; a null answer is checked.
        let acl = unsafe { acl_get_fd_np(self.fd.as_raw_fd(), ACL_TYPE_EXTENDED) };
        if acl.is_null() {
            let e = io::Error::last_os_error();
            // No list (ENOENT), or a filesystem that keeps none: nothing is inherited.
            return match e.raw_os_error() {
                Some(libc::ENOENT) | Some(libc::ENOTSUP) | Some(libc::EOPNOTSUPP) => Ok(None),
                _ => Err(e),
            };
        }
        // The list as it is, kept to put back if the marked one shuts this user out.
        // SAFETY: as above.
        let original = unsafe { acl_get_fd_np(self.fd.as_raw_fd(), ACL_TYPE_EXTENDED) };
        let result = (|| {
            let mut marked = false;
            let mut which = ACL_FIRST_ENTRY;
            loop {
                let mut entry: AclEntry = std::ptr::null_mut();
                // SAFETY: `acl` is live; `entry` receives a pointer into it.
                if unsafe { acl_get_entry(acl, which, &mut entry) } != 0 {
                    break;
                }
                which = ACL_NEXT_ENTRY;
                let mut flags: AclFlagset = std::ptr::null_mut();
                // SAFETY: `entry` is an entry of the live `acl`; `flags` points into it.
                cvt(unsafe { acl_get_flagset_np(entry, &mut flags) })?;
                // SAFETY: as above.
                cvt(unsafe { acl_add_flag_np(flags, ACL_ENTRY_ONLY_INHERIT) })?;
                // SAFETY: as above.
                cvt(unsafe { acl_set_flagset_np(entry, flags) })?;
                marked = true;
            }
            if !marked {
                return Ok(None);
            }
            // SAFETY: the folder's descriptor and `acl` are live.
            cvt(unsafe { acl_set_fd_np(self.fd.as_raw_fd(), acl, ACL_TYPE_EXTENDED) })?;
            // Where this user's own access came from one of those entries (a network
            // share's server can grant it that way rather than by mode), the marked list
            // shuts them out of their own folder: then the list goes back as it was and
            // the folder is used as it always was.
            let mut left = Vec::new();
            let Err((step, refused)) = self.can_add_list_and_remove(OsStr::new(".sqlite-export-probe"), &mut left)
            else {
                return Ok(Some(left));
            };
            if original.is_null() {
                return Err(io::Error::other(format!(
                    "the marked access list refused this user's own files ({refused}) and the original was not kept"
                )));
            }
            // SAFETY: the folder's descriptor and `original` are live.
            cvt(unsafe { acl_set_fd_np(self.fd.as_raw_fd(), original, ACL_TYPE_EXTENDED) }).map_err(|e| {
                io::Error::other(format!(
                    "the marked access list refused this user's own files ({refused}) and could not be put back: {e}"
                ))
            })?;
            // Under the list as it was. Where this user gets no further there either (an
            // entry denying them, which dest's folder's owner can add), putting it back
            // gave them nothing and gave everyone the list names this folder itself:
            // it is marked again and kept.
            match self.can_add_list_and_remove(OsStr::new(".sqlite-export-probe-2"), &mut left) {
                Err((there, _)) if there <= step => {
                    // SAFETY: the folder's descriptor and `acl` are live.
                    cvt(unsafe { acl_set_fd_np(self.fd.as_raw_fd(), acl, ACL_TYPE_EXTENDED) }).map_err(|e| {
                        io::Error::other(format!(
                            "this user's own files are refused here under either access list ({refused}), and the marked one could not be set again: {e}"
                        ))
                    })?;
                    eprintln!(
                        "[folder] this user's own files are refused here under either access list ({refused}); kept marked"
                    );
                    Ok(Some(left))
                }
                _ => {
                    eprintln!(
                        "[folder] the marked access list refused this user's own files ({refused}); put back as it was"
                    );
                    Ok(None)
                }
            }
        })();
        // SAFETY: `acl` and `original` came from acl_get_fd_np and are freed once each.
        unsafe {
            acl_free(acl);
            if !original.is_null() {
                acl_free(original);
            }
        }
        result
    }
}

#[cfg(target_os = "macos")]
impl Folder {
    /// Whether this user can make, list and remove a file here, tried through the
    /// descriptor with a file of its own named `name`. On a failure, the first step
    /// that failed; a file made and not removed goes on `left`, as made.
    fn can_add_list_and_remove(
        &self,
        name: &OsStr,
        left: &mut Vec<(OsString, Identity)>,
    ) -> Result<(), (ProbeStep, io::Error)> {
        let file = self.create_file(name, 0o600).map_err(|e| (ProbeStep::Make, e))?;
        let made = identity(&file);
        drop(file);
        let listed = self.entries();
        let removed = self.remove_file(name);
        if removed.is_err() {
            // One that cannot be identified is not added, so it is never taken for ours.
            if let Ok(made) = made {
                left.push((name.to_os_string(), made));
            }
        }
        match (listed, removed) {
            (Err(e), _) => Err((ProbeStep::List, e)),
            (Ok(_), Err(e)) => Err((ProbeStep::Remove, e)),
            (Ok(_), Ok(())) => Ok(()),
        }
    }
}

/// The steps of `can_add_list_and_remove`, in the order it takes them.
#[cfg(target_os = "macos")]
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum ProbeStep {
    Make,
    List,
    Remove,
}

/// Test only: what to do between `create_folder`'s mkdir and its open, playing someone
/// who swaps the name in that window.
#[cfg(test)]
type MkdirHook = Box<dyn FnMut(&OsStr)>;

#[cfg(test)]
thread_local! {
    static AFTER_MKDIR: std::cell::RefCell<Option<MkdirHook>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn after_mkdir(name: &OsStr) {
    AFTER_MKDIR.with(|hook| {
        if let Some(hook) = hook.borrow_mut().as_mut() {
            hook(name)
        }
    });
}

/// Runs `body` with `hook` called after each `create_folder` mkdir on this thread.
#[cfg(test)]
pub(crate) fn with_mkdir_hook<R>(hook: impl FnMut(&OsStr) + 'static, body: impl FnOnce() -> R) -> R {
    AFTER_MKDIR.with(|slot| *slot.borrow_mut() = Some(Box::new(hook)));
    let out = body();
    AFTER_MKDIR.with(|slot| *slot.borrow_mut() = None);
    out
}

/// The file a write replaces, as it was when the write began.
///
/// Its mode is read when the bytes are in (a chmod made while the write ran is kept),
/// but only from that same file: never from whatever else sits at the name by then,
/// which in a folder someone else can write may be a file they put there. With
/// nothing at the name when the write began, the new file is a new file, whatever
/// appears there later.
///
/// "The same file" is its device and inode, which a file put at the name later can
/// only share if the number is reused. APFS never reuses one and HFS+ only after its
/// 32-bit catalog IDs wrap; ext4 and others hand a freed number to the next file made,
/// so on Linux the file is held by an `O_PATH` descriptor (no read permission needed,
/// never blocks, reads nothing) for the length of the write, which keeps its number
/// taken. Elsewhere nothing is opened, only `stat`ed, as the path-based write did: an
/// open of a macOS file can have side effects (an evicted iCloud file is downloaded).
pub(crate) struct Prior {
    /// Linux: the replaced file, held so that its inode number stays its own.
    pin: Option<OwnedFd>,
    at_start: libc::stat,
}

impl Prior {
    /// What is at `name` in `folder` now, following a link at the name as a save
    /// always has (a database reached through a link keeps the mode of the file it
    /// names). `None` when nothing is there or it cannot be examined, which the write
    /// treats as a new file, as it always has.
    pub(crate) fn of(folder: &Folder, name: &OsStr) -> Option<Prior> {
        if let Some(pin) = folder.pin(name) {
            if let Ok(at_start) = fstat(pin.as_raw_fd()) {
                return Some(Prior { pin: Some(pin), at_start });
            }
        }
        folder.stat(name, true).ok().map(|at_start| Prior { pin: None, at_start })
    }

    /// The mode the temp file is created with: the owner's read and write, and for
    /// everyone else no more than the replaced file gives them, so the new bytes reach
    /// no one the finished file would not.
    pub(crate) fn creation_mode(&self) -> libc::mode_t {
        0o600 | (self.at_start.st_mode & 0o077)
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

    /// Gives `file` the replaced file's mode, through `file`'s own descriptor, so an
    /// overwrite neither widens nor narrows access. Set-user-ID and set-group-ID are
    /// kept only from a file this user owns: on someone else's they named that owner,
    /// and on this user's new file they would name this user instead.
    pub(crate) fn give_mode_to(&self, folder: &Folder, name: &OsStr, file: &File) {
        let st = self.now(folder, name);
        let mut mode: libc::mode_t = st.st_mode & 0o7777;
        // SAFETY: geteuid has no preconditions.
        if st.st_uid != unsafe { libc::geteuid() } {
            mode &= !(libc::S_ISUID | libc::S_ISGID);
        }
        // SAFETY: `file` is open. A mode the system refuses as a whole (macOS refuses
        // the sticky bit on a file) is applied without its special bits.
        let applied = cvt(unsafe { libc::fchmod(file.as_raw_fd(), mode) })
            .or_else(|_| cvt(unsafe { libc::fchmod(file.as_raw_fd(), mode & 0o777) }));
        if let Err(e) = applied {
            eprintln!("[write] could not give the new file the mode {mode:o} of the file it replaces: {e}");
        }
    }
}

#[cfg(target_os = "macos")]
mod macos_acl {
    //! The few calls of macOS's access-list API (`<sys/acl.h>`, in libSystem) the
    //! staging folder needs. The enums are C ints.
    use std::ffi::c_void;
    pub(super) type Acl = *mut c_void;
    pub(super) type AclEntry = *mut c_void;
    pub(super) type AclFlagset = *mut c_void;
    pub(super) const ACL_TYPE_EXTENDED: libc::c_int = 0x0000_0100;
    pub(super) const ACL_FIRST_ENTRY: libc::c_int = 0;
    pub(super) const ACL_NEXT_ENTRY: libc::c_int = -1;
    pub(super) const ACL_ENTRY_ONLY_INHERIT: libc::c_int = 1 << 8;
    extern "C" {
        pub(super) fn acl_get_fd_np(fd: libc::c_int, kind: libc::c_int) -> Acl;
        pub(super) fn acl_set_fd_np(fd: libc::c_int, acl: Acl, kind: libc::c_int) -> libc::c_int;
        pub(super) fn acl_get_entry(acl: Acl, which: libc::c_int, entry: *mut AclEntry) -> libc::c_int;
        pub(super) fn acl_get_flagset_np(object: AclEntry, flags: *mut AclFlagset) -> libc::c_int;
        pub(super) fn acl_add_flag_np(flags: AclFlagset, flag: libc::c_int) -> libc::c_int;
        pub(super) fn acl_set_flagset_np(object: AclEntry, flags: AclFlagset) -> libc::c_int;
        pub(super) fn acl_free(object: *mut c_void) -> libc::c_int;
    }
}
