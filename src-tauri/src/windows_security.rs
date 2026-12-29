//! Windows: the access lists of the files and folders the shell makes (the Win32
//! security API). Every folder an export is staged in names this user alone, protected
//! from inheritance (`create_private_folder`), so no other account can open, rename or
//! remove anything in it, whatever the folder above hands down. A file written over an
//! existing one is made with that same list (`create_new_private`) and given the replaced
//! file's list through its own handle before it takes its name (`Dacl`); a file moved into
//! a folder is given the list a file made there gets, read from one made there and
//! removed (`create_probe`).
use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::path::{Path, PathBuf};
use windows_sys::Wdk::Storage::FileSystem::{
    FileRenameInformation, FileRenameInformationEx, NtSetInformationFile, FILE_INFORMATION_CLASS, FILE_RENAME_INFORMATION,
};
use windows_sys::Win32::Foundation::{
    CloseHandle, LocalFree, RtlNtStatusToDosError, ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, ERROR_SHARING_VIOLATION,
    GENERIC_READ, GENERIC_WRITE, HANDLE, INVALID_HANDLE_VALUE, NTSTATUS, STATUS_INVALID_DEVICE_REQUEST,
    STATUS_INVALID_INFO_CLASS, STATUS_INVALID_PARAMETER, STATUS_NOT_SUPPORTED,
};
use windows_sys::Win32::System::IO::IO_STATUS_BLOCK;
use windows_sys::Win32::Security::Authorization::{ConvertSidToStringSidW, GetSecurityInfo, SetSecurityInfo, SE_FILE_OBJECT};
use windows_sys::Win32::Security::{
    AddAccessAllowedAceEx, EqualSid, GetAce, GetFileSecurityW, GetKernelObjectSecurity, GetLengthSid,
    GetSecurityDescriptorControl, GetSecurityDescriptorDacl, GetTokenInformation, InitializeAcl,
    InitializeSecurityDescriptor, SetKernelObjectSecurity, SetSecurityDescriptorControl, SetSecurityDescriptorDacl,
    TokenElevationType, TokenElevationTypeFull, TokenIntegrityLevel, TokenOwner, TokenSessionId, TokenUser,
    ACCESS_ALLOWED_ACE, ACE_HEADER, ACL, ACL_REVISION, CONTAINER_INHERIT_ACE, DACL_SECURITY_INFORMATION, INHERITED_ACE,
    OBJECT_INHERIT_ACE,
    OWNER_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID, SECURITY_ATTRIBUTES,
    SECURITY_DESCRIPTOR, SE_DACL_AUTO_INHERITED, SE_DACL_AUTO_INHERIT_REQ, SE_DACL_PROTECTED, TOKEN_INFORMATION_CLASS,
    TOKEN_MANDATORY_LABEL, TOKEN_OWNER, TOKEN_QUERY, TOKEN_USER,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateDirectoryW, CreateFileW, FileDispositionInfo, FileDispositionInfoEx, FileRemoteProtocolInfo,
    GetDiskFreeSpaceExW, GetFileInformationByHandle, GetFileInformationByHandleEx,
    GetFinalPathNameByHandleW, SetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, CREATE_NEW,
    DELETE, FILE_ALL_ACCESS, FILE_ATTRIBUTE_NORMAL, FILE_DISPOSITION_FLAG_DELETE,
    FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE, FILE_DISPOSITION_FLAG_POSIX_SEMANTICS, FILE_DISPOSITION_INFO,
    FILE_DISPOSITION_INFO_EX, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_DELETE_ON_CLOSE, FILE_FLAG_OPEN_REPARSE_POINT,
    FILE_LIST_DIRECTORY, FILE_NAME_NORMALIZED, FILE_READ_ATTRIBUTES, FILE_REMOTE_PROTOCOL_INFO,
    FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TRAVERSE, GetVolumeInformationByHandleW, READ_CONTROL,
    SYNCHRONIZE, VOLUME_NAME_DOS, VOLUME_NAME_NONE, WRITE_DAC,
};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION};

/// The revision `InitializeSecurityDescriptor` takes (`SECURITY_DESCRIPTOR_REVISION`).
const SECURITY_DESCRIPTOR_REVISION: u32 = 1;

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain(Some(0)).collect()
}

/// `path` absolute and verbatim (`windows_file_info::verbatim`), so a call handed it takes
/// one past MAX_PATH, as std's own calls do.
fn wide_verbatim(path: &Path) -> io::Result<Vec<u16>> {
    let absolute = std::path::absolute(path)?;
    Ok(wide(Path::new(&crate::windows_file_info::verbatim(absolute.as_os_str()))))
}

fn check(ok: windows_sys::core::BOOL) -> io::Result<()> {
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn check_status(status: u32) -> io::Result<()> {
    if status == 0 {
        Ok(())
    } else {
        Err(io::Error::from_raw_os_error(status as i32))
    }
}

/// One class of this process's token information, in an 8-aligned buffer.
fn token_information(class: TOKEN_INFORMATION_CLASS) -> io::Result<Vec<u64>> {
    // SAFETY: the pseudo-handle of this process needs no closing.
    token_information_of(unsafe { GetCurrentProcess() }, class)
}

/// The same of the process open as `process` (with PROCESS_QUERY_LIMITED_INFORMATION).
fn token_information_of(process: HANDLE, class: TOKEN_INFORMATION_CLASS) -> io::Result<Vec<u64>> {
    let mut token: HANDLE = std::ptr::null_mut();
    // SAFETY: `process` is live; `token` receives a handle.
    check(unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) })?;
    let mut length = 0u32;
    // SAFETY: a size query: a null buffer of length 0, the size written to `length`.
    unsafe { GetTokenInformation(token, class, std::ptr::null_mut(), 0, &mut length) };
    let mut buffer = vec![0u64; (length as usize).div_ceil(8).max(1)];
    // SAFETY: `buffer` is a writable, 8-aligned buffer of at least `length` bytes.
    let read = check(unsafe { GetTokenInformation(token, class, buffer.as_mut_ptr().cast(), length, &mut length) });
    // SAFETY: `token` was opened above and is closed once.
    unsafe { CloseHandle(token) };
    read.map(|()| buffer)
}

/// This process's user (`TokenUser`), in a buffer that holds it.
struct TokenSid {
    buffer: Vec<u64>,
    owner: bool,
}

impl TokenSid {
    fn user() -> io::Result<TokenSid> {
        Ok(TokenSid { buffer: token_information(TokenUser)?, owner: false })
    }

    /// Who this process makes the owner of what it creates (`TokenOwner`): the user, or
    /// for an elevated administrator the Administrators group.
    fn default_owner() -> io::Result<TokenSid> {
        Ok(TokenSid { buffer: token_information(TokenOwner)?, owner: true })
    }

    fn sid(&self) -> PSID {
        // SAFETY: the buffer holds the TOKEN_USER or TOKEN_OWNER GetTokenInformation wrote.
        unsafe {
            if self.owner {
                (*(self.buffer.as_ptr() as *const TOKEN_OWNER)).Owner
            } else {
                (*(self.buffer.as_ptr() as *const TOKEN_USER)).User.Sid
            }
        }
    }
}

/// Whether this process has an administrator's rights beside the user's own: started with "Run as
/// administrator" or a prompt for them. Not where Windows gives an account no second, lesser token (its
/// built-in administrator, or no such prompts at all): every process of it has the same rights.
pub(crate) fn runs_as_administrator() -> io::Result<bool> {
    // SAFETY: a buffer of that class holds a TOKEN_ELEVATION_TYPE.
    Ok(unsafe { *(token_information(TokenElevationType)?.as_ptr() as *const i32) } == TokenElevationTypeFull)
}

/// Whether process `id` is this process's user's and has the rights this one has: the same kind of
/// token (`runs_as_administrator`) at the same integrity level (Windows gives what it confines a lower
/// one).
pub(crate) fn is_a_process_like_this(id: u32) -> io::Result<bool> {
    // SAFETY: takes a process id; the handle is checked, and owned from here.
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, id) };
    if process.is_null() {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: a new handle that nothing else owns.
    let process = unsafe { std::os::windows::io::OwnedHandle::from_raw_handle(process) };
    let both = |class| Ok::<_, io::Error>((token_information_of(process.as_raw_handle(), class)?, token_information(class)?));
    let (user, kind, level) = (both(TokenUser)?, both(TokenElevationType)?, both(TokenIntegrityLevel)?);
    // SAFETY: a buffer holds the structure of its class: a TOKEN_USER, a TOKEN_ELEVATION_TYPE, a
    // TOKEN_MANDATORY_LABEL. The SIDs are live in their buffers.
    Ok(unsafe {
        let user_in = |buffer: &[u64]| (*(buffer.as_ptr() as *const TOKEN_USER)).User.Sid;
        let kind_in = |buffer: &[u64]| *(buffer.as_ptr() as *const i32);
        let level_in = |buffer: &[u64]| (*(buffer.as_ptr() as *const TOKEN_MANDATORY_LABEL)).Label.Sid;
        EqualSid(user_in(&user.0), user_in(&user.1)) != 0
            && kind_in(&kind.0) == kind_in(&kind.1)
            && EqualSid(level_in(&level.0), level_in(&level.1)) != 0
    })
}

/// This process's user and logon session, as a name can hold them.
pub(crate) fn this_user_and_session() -> io::Result<String> {
    let user = TokenSid::user()?;
    let mut text: *mut u16 = std::ptr::null_mut();
    // SAFETY: the SID is live in `user`; `text` receives a string ending in NUL.
    check(unsafe { ConvertSidToStringSidW(user.sid(), &mut text) })?;
    // SAFETY: as above; read up to its NUL, then freed once.
    let sid = unsafe {
        let length = (0..).take_while(|&at| *text.add(at) != 0).count();
        let sid = String::from_utf16_lossy(std::slice::from_raw_parts(text, length));
        LocalFree(text.cast());
        sid
    };
    // The buffer holds the session's number, a u32.
    let session = token_information(TokenSessionId)?[0] as u32;
    Ok(format!("{session}-{sid}"))
}

/// A security descriptor whose list allows this process's user everything and names no
/// one else, protected from inheritance: `inherit` hands that entry to what is made
/// inside (a folder's). Boxed and holding its buffers, so the pointers inside stay valid.
pub(crate) struct OwnerOnly {
    descriptor: SECURITY_DESCRIPTOR,
    acl: Vec<u32>,
    _user: TokenSid,
}

impl OwnerOnly {
    pub(crate) fn new(inherit: bool) -> io::Result<Box<OwnerOnly>> {
        let user = TokenSid::user()?;
        let sid = user.sid();
        // SAFETY: `sid` points into `user`, which is live.
        let sid_length = unsafe { GetLengthSid(sid) } as usize;
        let acl_length = std::mem::size_of::<ACL>() + std::mem::size_of::<ACCESS_ALLOWED_ACE>() - 4 + sid_length;
        let mut acl = vec![0u32; acl_length.div_ceil(4)];
        let acl_ptr = acl.as_mut_ptr() as *mut ACL;
        // SAFETY: `acl` is a writable, 4-aligned buffer of at least `acl_length` bytes.
        check(unsafe { InitializeAcl(acl_ptr, acl_length as u32, ACL_REVISION) })?;
        let flags = if inherit { OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE } else { 0 };
        // SAFETY: the list has room for one entry with this SID, which is copied into it.
        check(unsafe { AddAccessAllowedAceEx(acl_ptr, ACL_REVISION, flags, FILE_ALL_ACCESS, sid) })?;
        // SAFETY: an all-zero SECURITY_DESCRIPTOR is a valid value to initialize.
        let mut made = Box::new(OwnerOnly { descriptor: unsafe { std::mem::zeroed() }, acl, _user: user });
        let descriptor = &mut made.descriptor as *mut SECURITY_DESCRIPTOR as PSECURITY_DESCRIPTOR;
        let acl_ptr = made.acl.as_ptr() as *const ACL;
        // SAFETY: `descriptor` is the boxed struct; the list it points to lives in the same box.
        check(unsafe { InitializeSecurityDescriptor(descriptor, SECURITY_DESCRIPTOR_REVISION) })?;
        // SAFETY: as above.
        check(unsafe { SetSecurityDescriptorDacl(descriptor, 1, acl_ptr, 0) })?;
        // SAFETY: as above.
        check(unsafe { SetSecurityDescriptorControl(descriptor, SE_DACL_PROTECTED, SE_DACL_PROTECTED) })?;
        Ok(made)
    }

    pub(crate) fn attributes(&self) -> SECURITY_ATTRIBUTES {
        SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: &self.descriptor as *const SECURITY_DESCRIPTOR as *mut std::ffi::c_void,
            bInheritHandle: 0,
        }
    }

    fn acl(&self) -> *const ACL {
        self.acl.as_ptr() as *const ACL
    }
}

/// Makes the folder `dir` with an access list naming this user alone, handed to
/// everything made inside, protected from inheritance. Fails on anything at the name.
pub(crate) fn create_private_folder(dir: &Path) -> io::Result<()> {
    let owner_only = OwnerOnly::new(true)?;
    let attributes = owner_only.attributes();
    // SAFETY: the name is NUL-terminated and the attributes point into `owner_only`.
    check(unsafe { CreateDirectoryW(wide(dir).as_ptr(), &attributes) })
}

/// The staging root (`native::StagingRoot`): made as `create_private_folder` makes one
/// where it is missing (the folders above it as the system makes them). One already there
/// must be a folder, not a link or a junction, owned by this user (an owner can always
/// change a folder's list back, whatever list it is given), and is given that list through
/// the handle it was checked by.
pub(crate) fn open_private_folder(dir: &Path) -> io::Result<()> {
    if let Some(parent) = dir.parent() {
        std::fs::create_dir_all(parent)?;
    }
    match create_private_folder(dir) {
        Ok(()) => return Ok(()),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e),
    }
    let folder = std::fs::OpenOptions::new()
        .access_mode(READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(dir)?;
    let kind = folder.metadata()?.file_type();
    if !kind.is_dir() || kind.is_symlink() {
        return Err(io::Error::other("not a folder"));
    }
    if !owned_by_this_user(&folder)? {
        return Err(io::Error::other("owned by another account"));
    }
    let owner_only = OwnerOnly::new(true)?;
    // SAFETY: the handle is open with WRITE_DAC; the list is live in `owner_only`.
    check_status(unsafe {
        SetSecurityInfo(
            folder.as_raw_handle(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            owner_only.acl(),
            std::ptr::null(),
        )
    })
}

/// Whether the object open as `handle` (with READ_CONTROL) is owned by this process's
/// user, or by the owner it gives what it creates.
fn owned_by_this_user(handle: &File) -> io::Result<bool> {
    let mut owner: PSID = std::ptr::null_mut();
    let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
    // SAFETY: the handle is open with READ_CONTROL; the out-pointers are written on success.
    check_status(unsafe {
        GetSecurityInfo(
            handle.as_raw_handle(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION,
            &mut owner,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut descriptor,
        )
    })?;
    let mine = (|| {
        for token in [TokenSid::user()?, TokenSid::default_owner()?] {
            // SAFETY: both SIDs are live: `owner` in `descriptor`, the other in `token`.
            if unsafe { EqualSid(owner, token.sid()) } != 0 {
                return Ok(true);
            }
        }
        Ok(false)
    })();
    // SAFETY: the descriptor came from GetSecurityInfo and is freed once.
    unsafe { LocalFree(descriptor) };
    mine
}

/// Holds the folder `dir` open sharing no deletion: until the handle is closed nothing
/// can rename or remove it, and `open_unless_held` sees it in use.
pub(crate) fn hold_folder(dir: &Path) -> io::Result<File> {
    std::fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(dir)
}

/// The bytes this user may still write on the volume of the folder at `dir`.
pub(crate) fn free_space(dir: &Path) -> io::Result<u64> {
    let mut free = 0u64;
    // SAFETY: the name is NUL-terminated; the two totals not asked for are absent.
    check(unsafe { GetDiskFreeSpaceExW(wide(dir).as_ptr(), &mut free, std::ptr::null_mut(), std::ptr::null_mut()) })?;
    Ok(free)
}

/// The serial number of the volume the open file or folder `file` is on.
pub(crate) fn volume_serial(file: &File) -> io::Result<u32> {
    let mut serial = 0u32;
    // SAFETY: the live File owns the handle; every buffer but the serial is absent.
    check(unsafe {
        GetVolumeInformationByHandleW(
            file.as_raw_handle(),
            std::ptr::null_mut(),
            0,
            &mut serial,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            0,
        )
    })?;
    Ok(serial)
}

/// The folder `dir` opened for deletion, `None` while another handle holds it
/// (`hold_folder`) or when it cannot be opened (logged).
pub(crate) fn open_unless_held(dir: &Path) -> Option<File> {
    let opened = std::fs::OpenOptions::new()
        .access_mode(DELETE | FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(dir);
    match opened {
        Ok(file) => Some(file),
        Err(e) if e.raw_os_error() == Some(ERROR_SHARING_VIOLATION as i32) => None,
        Err(e) => {
            eprintln!("[native] could not open {} to remove it: {e}", dir.display());
            None
        }
    }
}

/// Whether another handle keeps the file at `path` from being replaced: one opened without
/// sharing its deletion, as SQLite opens a database. False when that cannot be told.
pub(crate) fn held_open(path: &Path) -> bool {
    std::fs::OpenOptions::new()
        .access_mode(DELETE)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .open(path)
        .is_err_and(|e| e.raw_os_error() == Some(ERROR_SHARING_VIOLATION as i32))
}

/// Makes the file `path` for reading and writing, failing on anything at the name (as
/// `File::create_new`), with an access list naming this user alone: what a write over an
/// existing file starts as, until it takes that file's list (`Dacl::give_to`, through
/// the handle this returns).
pub(crate) fn create_new_private(path: &Path) -> io::Result<File> {
    let owner_only = OwnerOnly::new(false)?;
    let attributes = owner_only.attributes();
    let name = wide_verbatim(path)?;
    // SAFETY: the name is NUL-terminated and the attributes point into `owner_only`.
    let handle = unsafe {
        CreateFileW(
            name.as_ptr(),
            GENERIC_READ | GENERIC_WRITE | READ_CONTROL | WRITE_DAC,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            &attributes,
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: CreateFileW returned a new handle that nothing else owns.
    Ok(unsafe { File::from_raw_handle(handle) })
}

/// Opens the staged export at `path` (in the export's own folder, which no other account
/// can reach) to give it a list and attributes, flush it and read it: shared for deletion,
/// so the same file can be renamed while this handle holds it.
pub(crate) fn open_staged(path: &Path) -> io::Result<File> {
    std::fs::OpenOptions::new()
        .access_mode(GENERIC_READ | GENERIC_WRITE | READ_CONTROL | WRITE_DAC)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .open(path)
}

/// A file's access list (DACL) as Windows keeps it: the security descriptor holding it,
/// with its control bits (protected from inheritance, automatically inherited), in an
/// 8-aligned buffer. Given to another file exactly (`give_to`), never recomputed from
/// the folder that file is in.
pub(crate) struct Dacl {
    descriptor: Vec<u64>,
}

/// `ERROR_INSUFFICIENT_BUFFER`: the descriptor is larger than the buffer given.
const INSUFFICIENT_BUFFER: i32 = 122;

impl Dacl {
    /// The list of the file at `path` (a link followed, as the replaced file's
    /// attributes always were read), `None` when nothing is there.
    pub(crate) fn of(path: &Path) -> io::Result<Option<Dacl>> {
        let name = wide_verbatim(path)?;
        let read = |buffer: PSECURITY_DESCRIPTOR, size: u32, needed: &mut u32| {
            // SAFETY: the name is NUL-terminated; `buffer` is null with size 0 or holds `size` bytes.
            check(unsafe { GetFileSecurityW(name.as_ptr(), DACL_SECURITY_INFORMATION, buffer, size, needed) })
        };
        match Dacl::read_with(read) {
            Err(e) if matches!(e.raw_os_error().map(|c| c as u32), Some(ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND)) => {
                Ok(None)
            }
            other => other.map(Some),
        }
    }

    /// The list of the file open as `file` (with READ_CONTROL).
    pub(crate) fn of_file(file: &File) -> io::Result<Dacl> {
        Dacl::read_with(|buffer, size, needed| {
            // SAFETY: the handle is open; `buffer` is null with size 0 or holds `size` bytes.
            check(unsafe {
                GetKernelObjectSecurity(file.as_raw_handle(), DACL_SECURITY_INFORMATION, buffer, size, needed)
            })
        })
    }

    /// Whether this list is protected from what its folder hands down, and for each entry
    /// whether the folder handed it down; no entries (`None`) where there is no list at all.
    pub(crate) fn inheritance(&self) -> io::Result<(bool, Option<Vec<bool>>)> {
        let sd = self.descriptor.as_ptr() as PSECURITY_DESCRIPTOR;
        let (mut control, mut revision) = (0u16, 0u32);
        // SAFETY: `sd` is this list's live self-relative descriptor.
        check(unsafe { GetSecurityDescriptorControl(sd, &mut control, &mut revision) })?;
        let (mut present, mut defaulted, mut acl) = (0, 0, std::ptr::null_mut::<ACL>());
        // SAFETY: as above; `acl` points into it afterwards.
        check(unsafe { GetSecurityDescriptorDacl(sd, &mut present, &mut acl, &mut defaulted) })?;
        let protected = control & SE_DACL_PROTECTED != 0;
        if present == 0 || acl.is_null() {
            return Ok((protected, None));
        }
        // SAFETY: `acl` is the live list in `sd`.
        let entries = u32::from(unsafe { (*acl).AceCount });
        let inherited = (0..entries).map(|index| {
            let mut entry = std::ptr::null_mut();
            // SAFETY: as above; `entry` points at an entry in it, each of which starts with a header.
            check(unsafe { GetAce(acl, index, &mut entry) })?;
            Ok(u32::from(unsafe { (*entry.cast::<ACE_HEADER>()).AceFlags }) & INHERITED_ACE != 0)
        });
        Ok((protected, Some(inherited.collect::<io::Result<Vec<bool>>>()?)))
    }

    /// Asks `read` for the descriptor's size, then for the descriptor, again if it grew
    /// in between (a few times at most).
    fn read_with(read: impl Fn(PSECURITY_DESCRIPTOR, u32, &mut u32) -> io::Result<()>) -> io::Result<Dacl> {
        let mut needed = 0u32;
        match read(std::ptr::null_mut(), 0, &mut needed) {
            Err(e) if e.raw_os_error() == Some(INSUFFICIENT_BUFFER) => {}
            Err(e) => return Err(e),
            Ok(()) => return Err(io::Error::other("the security descriptor's size was not reported")),
        }
        for _ in 0..4 {
            let mut descriptor = vec![0u64; (needed as usize).div_ceil(8)];
            let size = u32::try_from(descriptor.len() * 8).map_err(io::Error::other)?;
            match read(descriptor.as_mut_ptr().cast(), size, &mut needed) {
                Ok(()) => return Ok(Dacl { descriptor }),
                Err(e) if e.raw_os_error() == Some(INSUFFICIENT_BUFFER) => continue,
                Err(e) => return Err(e),
            }
        }
        Err(io::Error::other("the security descriptor kept growing while it was read"))
    }

    /// Gives the file open as `file` (with WRITE_DAC) this list exactly, its protected and
    /// automatically-inherited marks included, wherever the file is. Given as it is
    /// (`SetKernelObjectSecurity`), Windows clears the automatically-inherited mark, so a
    /// list that has it is given a second time asking for automatic inheritance, which
    /// keeps the entries just given and sets the mark (measured on NTFS).
    pub(crate) fn give_to(&self, file: &File) -> io::Result<()> {
        let mut descriptor = self.descriptor.clone();
        let sd = descriptor.as_mut_ptr() as PSECURITY_DESCRIPTOR;
        // SAFETY: the handle is open with WRITE_DAC; `sd` is a live self-relative copy.
        check(unsafe { SetKernelObjectSecurity(file.as_raw_handle(), DACL_SECURITY_INFORMATION, sd) })?;
        let (mut control, mut revision) = (0u16, 0u32);
        // SAFETY: as above.
        check(unsafe { GetSecurityDescriptorControl(sd, &mut control, &mut revision) })?;
        if control & SE_DACL_AUTO_INHERITED == 0 {
            return Ok(());
        }
        let marks = SE_DACL_AUTO_INHERIT_REQ | SE_DACL_AUTO_INHERITED;
        // SAFETY: as above; the copy is this function's own.
        check(unsafe { SetSecurityDescriptorControl(sd, marks, marks) })?;
        // SAFETY: as above.
        check(unsafe { SetKernelObjectSecurity(file.as_raw_handle(), DACL_SECURITY_INFORMATION, sd) })
    }
}

/// Makes an empty file at `path` (a free name in dest's folder), exclusively, shared with
/// no one and removed when its handle closes (also if the process ends first): what it
/// gets there is what a file made in that folder gets (`Dacl::of_file`).
pub(crate) fn create_probe(path: &Path) -> io::Result<File> {
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .access_mode(READ_CONTROL | DELETE)
        .share_mode(0)
        .custom_flags(FILE_FLAG_DELETE_ON_CLOSE)
        .open(path)
}
/// A volume that keeps access lists (`GetVolumeInformationByHandleW`'s flags, winnt.h).
pub(crate) const FILE_PERSISTENT_ACLS: u32 = 0x0000_0008;
/// A volume that keeps reparse points: links, junctions and mount points.
pub(crate) const FILE_SUPPORTS_REPARSE_POINTS: u32 = 0x0000_0080;
/// FileRenameInformationEx's flags (ntifs.h; winbase.h's FileRenameInfoEx takes the same).
const FILE_RENAME_FLAG_REPLACE_IF_EXISTS: u32 = 0x1;
const FILE_RENAME_FLAG_POSIX_SEMANTICS: u32 = 0x2;
/// What a call that does not know an information class or a flag answers.
const ERROR_INVALID_FUNCTION: i32 = 1;
const ERROR_NOT_SUPPORTED: i32 = 50;
const ERROR_INVALID_PARAMETER: i32 = 87;

/// Holds dest's folder (`native::ExportStage`'s pinned route), links on its path followed
/// as the dialog's path always was, sharing no deletion: until the handle is closed no
/// one can rename or remove it. Opened for traversal and its attributes alone, as the
/// rename into it (`rename_by_handle`) wants the folder it resolves the new name in
/// opened, so the system's own open of it for writing shares with this one.
pub(crate) fn hold_dest_folder(dir: &Path) -> io::Result<File> {
    std::fs::OpenOptions::new()
        .access_mode(FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(dir)
}

/// Holds the folder `dir` an export made, sharing no deletion, and able to remove it
/// through this handle (`dispose`) once it is empty.
pub(crate) fn hold_own_folder(dir: &Path) -> io::Result<File> {
    std::fs::OpenOptions::new()
        .access_mode(DELETE | FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(dir)
}

/// The path the open file or folder `file` has now, every link and junction on it
/// resolved (`GetFinalPathNameByHandleW`), without the `\\?\` prefix where the path
/// is short enough to do without it.
pub(crate) fn final_path(file: &File) -> io::Result<PathBuf> {
    let mut buffer = vec![0u16; 512];
    loop {
        // SAFETY: the handle is open and `buffer` holds its length in UTF-16 units.
        let length = unsafe {
            GetFinalPathNameByHandleW(
                file.as_raw_handle(),
                buffer.as_mut_ptr(),
                buffer.len() as u32,
                FILE_NAME_NORMALIZED | VOLUME_NAME_DOS,
            )
        } as usize;
        if length == 0 {
            return Err(io::Error::last_os_error());
        }
        if length >= buffer.len() {
            buffer.resize(length + 1, 0);
            continue;
        }
        buffer.truncate(length);
        break;
    }
    let prefix: Vec<u16> = "\\\\?\\".encode_utf16().collect();
    let drive = buffer.len() > 6
        && buffer.starts_with(&prefix)
        && buffer[4] < 0x80
        && (buffer[4] as u8).is_ascii_alphabetic()
        && buffer[5] == u16::from(b':')
        && buffer[6] == u16::from(b'\\');
    if drive && buffer.len() < 240 {
        buffer.drain(..4);
    }
    Ok(PathBuf::from(OsString::from_wide(&buffer)))
}

/// The flags of the volume the open file or folder `file` is on.
pub(crate) fn volume_flags(file: &File) -> io::Result<u32> {
    let mut flags = 0u32;
    // SAFETY: the live File owns the handle; every buffer but the flags is absent.
    check(unsafe {
        GetVolumeInformationByHandleW(
            file.as_raw_handle(),
            std::ptr::null_mut(),
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut flags,
            std::ptr::null_mut(),
            0,
        )
    })?;
    Ok(flags)
}

/// Whether the open file or folder `file` is on a network share (SMB, NFS, WebDAV): the
/// system answers its remote protocol only for one.
pub(crate) fn is_remote(file: &File) -> bool {
    // SAFETY: the struct is plain data the call fills.
    let mut info: FILE_REMOTE_PROTOCOL_INFO = unsafe { std::mem::zeroed() };
    // SAFETY: the handle is open; `info` is writable for the size given.
    let answered = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileRemoteProtocolInfo,
            (&mut info as *mut FILE_REMOTE_PROTOCOL_INFO).cast(),
            std::mem::size_of::<FILE_REMOTE_PROTOCOL_INFO>() as u32,
        )
    };
    answered != 0
}

/// Whether the folder open as `folder`, whose final path is `at` (`final_path`), is on a
/// volume reached by its drive letter (`X:\`), not one mounted in a folder of another:
/// its path within its own volume (`VOLUME_NAME_NONE`) is `at` with the drive taken off.
/// A volume mounted in a folder is named through that folder (`C:\mnt\x` for its `\x`),
/// so it is not; one with a drive letter of its own is named by the letter, whatever
/// folder it is also mounted in (measured). `at` is already the final path, so a
/// junction, a subst drive or a link on the way has been resolved, as it was for the
/// path-based `GetVolumePathNameW` this replaces, which took 0.19-0.22 ms of every pinned
/// export where this takes 4-7 us (NTFS, Windows 11, release build). The two agreed on
/// every case measured: drive roots, NTFS and FAT32, a volume mounted in a folder with and
/// without a letter of its own, junctions into each, a subst drive, and a mapped network
/// drive (no drive form, so not on one). It cannot answer true where the path-based check
/// answered false: that would need the DOS path of a volume mounted in a folder to be a
/// drive letter followed by the volume's own path, which the folder in it rules out; and a
/// failed call answers false, which stages the export.
pub(crate) fn on_drive_root(folder: &File, at: &Path) -> bool {
    let at: Vec<u16> = at.as_os_str().encode_wide().collect();
    let drive_form = at.len() >= 3
        && at[0] < 0x80
        && (at[0] as u8).is_ascii_alphabetic()
        && at[1] == u16::from(b':')
        && at[2] == u16::from(b'\\');
    if !drive_form {
        return false;
    }
    let mut buffer = vec![0u16; 512];
    loop {
        // SAFETY: the handle is open and `buffer` holds its length in UTF-16 units.
        let length = unsafe {
            GetFinalPathNameByHandleW(
                folder.as_raw_handle(),
                buffer.as_mut_ptr(),
                buffer.len() as u32,
                FILE_NAME_NORMALIZED | VOLUME_NAME_NONE,
            )
        } as usize;
        if length == 0 {
            return false;
        }
        if length >= buffer.len() {
            buffer.resize(length + 1, 0);
            continue;
        }
        return at[2..] == buffer[..length];
    }
}

/// Opens the export at `path` (in the export's own folder, which no other account can
/// reach) to check it, give it a list, flush it and rename it through this handle: a link
/// at the name is opened as itself, never followed.
pub(crate) fn open_staged_for_move(path: &Path) -> io::Result<File> {
    std::fs::OpenOptions::new()
        .access_mode(GENERIC_READ | GENERIC_WRITE | DELETE | READ_CONTROL | WRITE_DAC)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}

/// How many names the open file `file` has.
pub(crate) fn link_count(file: &File) -> io::Result<u32> {
    // SAFETY: the struct is plain data the call fills.
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    // SAFETY: the handle is open; `info` is the struct the call fills.
    check(unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) })?;
    Ok(info.nNumberOfLinks)
}

/// Renames the open file `file` (with DELETE access) to `name` in the folder open as
/// `folder` (`hold_dest_folder`), resolved relative to that handle, so no rename or link
/// along the folder's path can send it elsewhere; anything at `name` is replaced, a
/// read-only file excepted (as `MoveFileExW` refuses it). POSIX semantics where the volume
/// has them (a file another program holds open is replaced too); where the system does
/// not know the extended class or a flag, the plain rename. Through `NtSetInformationFile`:
/// `SetFileInformationByHandle` takes the name as a path to resolve against the current
/// folder and refuses it with a folder handle (ERROR_INVALID_PARAMETER, measured on
/// Windows 11 26200 for both classes), where the native call resolves it relative to the
/// handle, which needs no more access than `hold_dest_folder` opens it with.
pub(crate) fn rename_by_handle(file: &File, folder: &File, name: &OsStr) -> io::Result<()> {
    let name: Vec<u16> = name.encode_wide().collect();
    let bytes = name.len() * 2;
    let size = std::mem::offset_of!(FILE_RENAME_INFORMATION, FileName) + bytes + 2;
    let attempt = |class: FILE_INFORMATION_CLASS, flags: u32| -> Result<(), NTSTATUS> {
        let mut buffer = vec![0u64; size.div_ceil(8)];
        let info = buffer.as_mut_ptr() as *mut FILE_RENAME_INFORMATION;
        // SAFETY: `buffer` is 8-aligned, zeroed and holds the struct with the name and a
        // NUL after it; the handles are open for the call; the status block is written
        // before the call returns (the file was opened for synchronous I/O).
        let status = unsafe {
            if class == FileRenameInformationEx {
                (*info).Anonymous.Flags = flags;
            } else {
                (*info).Anonymous.ReplaceIfExists = true;
            }
            (*info).RootDirectory = folder.as_raw_handle();
            (*info).FileNameLength = bytes as u32;
            std::ptr::copy_nonoverlapping(name.as_ptr(), std::ptr::addr_of_mut!((*info).FileName).cast::<u16>(), name.len());
            let mut done: IO_STATUS_BLOCK = std::mem::zeroed();
            NtSetInformationFile(file.as_raw_handle(), &mut done, info.cast(), size as u32, class)
        };
        if status >= 0 {
            Ok(())
        } else {
            Err(status)
        }
    };
    let unknown = |status: NTSTATUS| {
        matches!(status, STATUS_INVALID_PARAMETER | STATUS_NOT_SUPPORTED | STATUS_INVALID_INFO_CLASS | STATUS_INVALID_DEVICE_REQUEST)
    };
    let renamed = match attempt(FileRenameInformationEx, FILE_RENAME_FLAG_REPLACE_IF_EXISTS | FILE_RENAME_FLAG_POSIX_SEMANTICS) {
        Err(status) if unknown(status) => match attempt(FileRenameInformationEx, FILE_RENAME_FLAG_REPLACE_IF_EXISTS) {
            Err(status) if unknown(status) => attempt(FileRenameInformation, 0),
            done => done,
        },
        done => done,
    };
    // SAFETY: a pure conversion of the status code.
    renamed.map_err(|status| io::Error::from_raw_os_error(unsafe { RtlNtStatusToDosError(status) } as i32))
}

/// Removes the file or empty folder open as `file` (with DELETE access) when its last
/// handle closes, its name at once where the volume has POSIX semantics.
pub(crate) fn dispose(file: &File) -> io::Result<()> {
    let flags = FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS | FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE;
    let extended = FILE_DISPOSITION_INFO_EX { Flags: flags };
    // SAFETY: the handle is open; the struct is the one the class takes.
    let done = check(unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileDispositionInfoEx,
            (&extended as *const FILE_DISPOSITION_INFO_EX).cast(),
            std::mem::size_of::<FILE_DISPOSITION_INFO_EX>() as u32,
        )
    });
    match done {
        Err(e) if matches!(e.raw_os_error(), Some(ERROR_INVALID_PARAMETER | ERROR_NOT_SUPPORTED | ERROR_INVALID_FUNCTION)) => {
            let plain = FILE_DISPOSITION_INFO { DeleteFile: true };
            // SAFETY: as above.
            check(unsafe {
                SetFileInformationByHandle(
                    file.as_raw_handle(),
                    FileDispositionInfo,
                    (&plain as *const FILE_DISPOSITION_INFO).cast(),
                    std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
                )
            })
        }
        done => done,
    }
}

/// Removes the file at `path` through a handle (`dispose`), a link at the name removed
/// itself, never followed; nothing there is not an error.
pub(crate) fn remove_by_handle(path: &Path) -> io::Result<()> {
    let opened = std::fs::OpenOptions::new()
        .access_mode(DELETE | FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path);
    match opened {
        Ok(file) => dispose(&file),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}