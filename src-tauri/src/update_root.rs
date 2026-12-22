//! The root side of a Linux update install, and what the app's side
//! (src/updater.rs `install_with_dpkg`) shares with it.
//!
//! pkexec runs it as root in a program of its own,
//! `/usr/bin/sqlite-explorer-install-update` (src/bin/sqlite-explorer-install-update.rs),
//! which compiles this file and nothing of the app: std, and minisign-verify,
//! base64, semver and libc for the checks below. No library of Tauri, GTK or
//! WebKit is loaded as root. This file uses nothing of the app's crate.
//!
//! It trusts nothing the user's side hands it. It runs only as root under pkexec,
//! clears its environment, checks that its own binary is the copy dpkg installed
//! and root's alone, reads the request on its standard input once (bounded),
//! verifies the package's minisign signature against the update key the build
//! trusts (build.rs reads the app's `plugins.updater.pubkey` into the helper) as
//! the updater plugin does, requires the signed version to be the one announced
//! and not older than dpkg's record, and only then writes the bytes it checked
//! where only root reaches them and runs dpkg on them.

use std::path::Path;
#[cfg(unix)]
use std::path::PathBuf;

/// The largest package the app downloads. Today's are under 10 MB. The plugin
/// holds the whole package in memory to check its signature, so the download is
/// bounded; the bound is generous because a release past it could never reach an
/// installed copy.
pub(crate) const MAX_UPDATE_BYTES: u64 = 512 * 1024 * 1024;

/// What dpkg records for the package our .deb installs (scripts/release/deb-control.mjs).
pub(crate) const DPKG_LIST: &str = "/var/lib/dpkg/info/sqlite-explorer.list";

/// Whether dpkg's file list for our package (`DPKG_LIST`'s text) lists `exe`,
/// by its own path or by one that resolves to it (dpkg lists `/bin/x` on a system
/// where /bin is a link to /usr/bin, say).
pub(crate) fn listed_by_dpkg(exe: &Path, dpkg_list: Option<&str>) -> bool {
    dpkg_list.is_some_and(|list| {
        list.lines().map(Path::new).any(|listed| {
            listed == exe
                || (listed.file_name() == exe.file_name()
                    && std::fs::canonicalize(listed).is_ok_and(|resolved| resolved == exe))
        })
    })
}

/// Whether `offered` may replace the copy installed as `installed`: unless it is
/// older, in the semver order the plugin's own check uses. The same version is
/// installed again; only a downgrade is refused. An installed version that is
/// not semver is not known to be older, so it refuses too.
pub(crate) fn not_older_than(offered: &str, installed: &str) -> Result<(), String> {
    let on_disk = semver::Version::parse(installed.trim())
        .map_err(|e| format!("the version installed ({installed:?}) could not be read ({e})"))?;
    let release = semver::Version::parse(offered).map_err(|e| format!("its version ({offered:?}) could not be read ({e})"))?;
    if release >= on_disk {
        Ok(())
    } else {
        Err(format!("SQLite Explorer {on_disk} is already installed. Quit the app and open it again to use it."))
    }
}

/// What dpkg records about every installed package.
#[cfg(target_os = "linux")]
pub(crate) const DPKG_STATUS: &str = "/var/lib/dpkg/status";

/// The package our .deb installs (scripts/release/deb-control.mjs; `DPKG_LIST`).
pub(crate) const DPKG_PACKAGE: &str = "sqlite-explorer";

/// Linux: the version dpkg records for our package (`dpkg_installed_version`).
/// The app and the update helper both read it here.
#[cfg(target_os = "linux")]
pub(crate) fn dpkg_version() -> Result<String, String> {
    let status = std::fs::read(DPKG_STATUS)
        .map_err(|e| format!("the version installed could not be read from {DPKG_STATUS} ({e})"))?;
    dpkg_installed_version(&status, DPKG_PACKAGE)
        .ok_or_else(|| format!("{DPKG_STATUS} records no installed {DPKG_PACKAGE}"))
}

/// The `Version` of `package`'s stanza in dpkg's status file, when the state in its
/// `Status` (want, flag, state) is one in which its files are unpacked: installed,
/// or short of that because dpkg was interrupted or a dependency is missing, which
/// installing again repairs; or half-installed: dpkg was ended while replacing the copy,
/// installing again repairs that too, and the record keeps the version of the copy being
/// replaced. Not removed with its configuration kept. The file is bytes: other packages'
/// fields need not be UTF-8, and ours are ASCII.
pub(crate) fn dpkg_installed_version(status: &[u8], package: &str) -> Option<String> {
    let status = String::from_utf8_lossy(status);
    status.split("\n\n").find_map(|stanza| {
        let field = |name: &str| stanza.lines().find_map(|line| line.strip_prefix(name)?.strip_prefix(':')).map(str::trim);
        let state = field("Status").and_then(|status| status.split(' ').nth(2));
        let recorded = matches!(
            state,
            Some("installed" | "half-installed" | "unpacked" | "half-configured" | "triggers-awaited" | "triggers-pending")
        );
        if field("Package") == Some(package) && recorded {
            field("Version").map(str::to_string)
        } else {
            None
        }
    })
}

/// The root side's exit statuses that are not dpkg's (dpkg answers 0, 1 or 2).
/// Not root under pkexec, or a command line with an argument.
pub(crate) const ROOT_USAGE: i32 = 64;
/// Not a package the update key signed, for the version announced.
pub(crate) const ROOT_REFUSED: i32 = 65;
/// Signed, but older than the copy dpkg records.
pub(crate) const ROOT_OLDER: i32 = 66;
/// The package could not be staged, or dpkg could not be started.
pub(crate) const ROOT_FAILED: i32 = 74;
/// The environment the root side keeps, and hands dpkg: a fixed PATH, nothing
/// of the user's.
#[cfg(target_os = "linux")]
const ROOT_PATH: &str = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
/// dpkg by its full path.
#[cfg(target_os = "linux")]
const DPKG: &str = "/usr/bin/dpkg";
/// The longest line the root side reads before the package: a version, or a
/// signature (a minisign signature file in base64, under 1 KiB today).
pub(crate) const ROOT_LINE_CAP: usize = 16 * 1024;

/// The helper's whole run: the install, or its refusal, as the exit status, with
/// the reason on standard error. `args` is its command line; `pubkey` the update
/// key the build trusts.
#[cfg(target_os = "linux")]
pub(crate) fn install_as_root(args: &[std::ffi::OsString], pubkey: &str) -> i32 {
    match no_argument(args).and_then(|()| root_install(pubkey)) {
        Ok(()) => 0,
        Err((code, why)) => {
            eprintln!("sqlite-explorer: the update was not installed: {why}");
            code
        }
    }
}

/// pkexec starts the helper by its path alone (`install_with_dpkg`); a command
/// line with anything after it is refused before anything else is looked at.
pub(crate) fn no_argument(args: &[std::ffi::OsString]) -> Result<(), (i32, String)> {
    if args.len() <= 1 {
        Ok(())
    } else {
        Err((ROOT_USAGE, "it takes no argument".to_string()))
    }
}

/// Runs only as root, started by pkexec (which sets `PKEXEC_UID`), never by
/// any other route to root. Clears the environment it was given, then checks
/// that this binary is the copy dpkg installed and root's alone, reads the
/// request from standard input once, verifies it (`install_verified`), and only
/// then writes the package where only root reaches (`stage`) and runs dpkg on it.
#[cfg(target_os = "linux")]
fn root_install(pubkey: &str) -> Result<(), (i32, String)> {
    let started_by_pkexec = std::env::var("PKEXEC_UID").is_ok_and(|uid| uid.parse::<u32>().is_ok());
    // SAFETY: getuid and geteuid cannot fail.
    let root = unsafe { libc::getuid() == 0 && libc::geteuid() == 0 };
    if !(root && started_by_pkexec) {
        return Err((ROOT_USAGE, "this runs only as root, started by pkexec".to_string()));
    }
    // Nothing of the caller's environment is read below or handed to dpkg. The
    // helper starts no thread, so nothing reads the environment meanwhile.
    for (key, _) in std::env::vars_os() {
        std::env::remove_var(key);
    }
    std::env::set_var("PATH", ROOT_PATH);
    let exe = std::fs::canonicalize("/proc/self/exe").map_err(|e| (ROOT_REFUSED, format!("this binary could not be located ({e})")))?;
    let list = std::fs::read_to_string(DPKG_LIST).ok();
    if !listed_by_dpkg(&exe, list.as_deref()) {
        return Err((ROOT_REFUSED, format!("{} is not the copy dpkg installed", exe.display())));
    }
    root_alone(&exe).map_err(|why| (ROOT_REFUSED, why))?;
    if pubkey.is_empty() {
        return Err((ROOT_REFUSED, "this build trusts no update key".to_string()));
    }
    install_verified(std::io::stdin().lock(), MAX_UPDATE_BYTES, pubkey, dpkg_version, |package| {
        let staged = stage(Path::new("/tmp"), package, 0).map_err(|why| (ROOT_FAILED, why))?;
        run_dpkg(staged.package())
    })
}

/// Reads the request (`read_install_request`), then the version installed, which
/// may have changed while the request was awaited, checks the package
/// (`verify_package`), and only for a package that passes hands its bytes, the
/// ones checked, to `install`.
pub(crate) fn install_verified(
    input: impl std::io::Read,
    package_cap: u64,
    pubkey: &str,
    installed: impl FnOnce() -> Result<String, String>,
    install: impl FnOnce(&[u8]) -> Result<(), (i32, String)>,
) -> Result<(), (i32, String)> {
    let request = read_install_request(input, package_cap).map_err(|why| (ROOT_REFUSED, why))?;
    let installed = installed().map_err(|why| (ROOT_REFUSED, why))?;
    verify_package(request.package(), &request.signature, pubkey, &request.version, &installed)?;
    install(request.package())
}

/// A request read by the root side; nothing in it is trusted until
/// `verify_package` has checked the package against it.
pub(crate) struct InstallRequest {
    pub(crate) version: String,
    pub(crate) signature: String,
    /// Everything read, the two lines included: the package is not copied out.
    read: Vec<u8>,
    package_at: usize,
}
impl InstallRequest {
    /// The package: what follows the two lines.
    pub(crate) fn package(&self) -> &[u8] {
        &self.read[self.package_at..]
    }
}

/// Reads the whole request from `input`, once: two lines of at most
/// `ROOT_LINE_CAP` bytes, then a package of at most `package_cap` bytes
/// (`MAX_UPDATE_BYTES`, the download's own cap).
pub(crate) fn read_install_request(input: impl std::io::Read, package_cap: u64) -> Result<InstallRequest, String> {
    use std::io::Read;
    let cap = package_cap + 2 * ROOT_LINE_CAP as u64;
    let too_large = || format!("the package is larger than {package_cap} bytes");
    let mut request = Vec::new();
    input.take(cap + 1).read_to_end(&mut request).map_err(|e| format!("could not read the package ({e})"))?;
    if request.len() as u64 > cap {
        return Err(too_large());
    }
    let mut at = 0;
    let mut line = || {
        let rest = &request[at..];
        let end = rest.iter().take(ROOT_LINE_CAP).position(|&byte| byte == b'\n').ok_or("the request has no such line")?;
        let text = std::str::from_utf8(&rest[..end])
            .ok()
            .filter(|text| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_graphic()))
            .ok_or("the request has a line that is not one")?
            .to_string();
        at += end + 1;
        Ok::<_, &str>(text)
    };
    let (version, signature) = (line()?, line()?);
    if (request.len() - at) as u64 > package_cap {
        return Err(too_large());
    }
    Ok(InstallRequest { version, signature, read: request, package_at: at })
}

/// Whether `package` is one the update key `pubkey` signed, for `version`, and
/// not older than `installed`: the plugin's own check (`verify_signature` in
/// tauri-plugin-updater: the minisign signature over the bytes and over its
/// trusted comment, then the version that comment names), made again by root on
/// the bytes it installs, and the floor `not_older_than_installed` applies.
pub(crate) fn verify_package(package: &[u8], signature: &str, pubkey: &str, version: &str, installed: &str) -> Result<(), (i32, String)> {
    use base64::Engine;
    let refused = |why: String| (ROOT_REFUSED, why);
    let text = |base64: &str| {
        base64::engine::general_purpose::STANDARD.decode(base64).ok().and_then(|bytes| String::from_utf8(bytes).ok())
    };
    let key = text(pubkey)
        .and_then(|key| minisign_verify::PublicKey::decode(&key).ok())
        .ok_or_else(|| refused("the update key this build trusts could not be read".to_string()))?;
    let signature = text(signature)
        .and_then(|signature| minisign_verify::Signature::decode(&signature).ok())
        .ok_or_else(|| refused("its signature could not be read".to_string()))?;
    key.verify(package, &signature, true).map_err(|e| refused(format!("its signature does not verify ({e})")))?;
    // Read only now: the global signature `verify` checked covers the trusted comment.
    let signed = signature
        .trusted_comment()
        .split('\t')
        .find_map(|field| field.strip_prefix("version:"))
        .ok_or_else(|| refused("its signature names no version".to_string()))?;
    let parse = |text: &str| semver::Version::parse(text.trim_start_matches('v'));
    match (parse(signed), parse(version)) {
        (Ok(signed), Ok(announced)) if signed == announced => {}
        _ => return Err(refused(format!("it is signed for {signed}, not for {version}"))),
    }
    not_older_than(signed.trim_start_matches('v'), installed).map_err(|why| (ROOT_OLDER, why))
}

/// Whether only root can change `path` or put something else at it: it and
/// every folder above it belong to root, none is a link, and none can be
/// written by its group or anyone else.
#[cfg(unix)]
pub(crate) fn root_alone(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::MetadataExt;
    for at in path.ancestors().filter(|at| !at.as_os_str().is_empty()) {
        let meta = std::fs::symlink_metadata(at).map_err(|e| format!("{} could not be checked ({e})", at.display()))?;
        if meta.file_type().is_symlink() || !writable_by_root_alone(meta.uid(), meta.mode()) {
            return Err(format!("{} can be changed by someone other than root", at.display()));
        }
    }
    Ok(())
}

/// Owned by root, and writable by neither its group nor anyone else.
#[cfg(unix)]
pub(crate) fn writable_by_root_alone(uid: u32, mode: u32) -> bool {
    uid == 0 && mode & 0o022 == 0
}

/// The package `stage` wrote, and the folder it is in; both are removed when
/// this is dropped.
#[cfg(unix)]
pub(crate) struct Staged {
    folder: PathBuf,
    package: PathBuf,
}

#[cfg(unix)]
impl Staged {
    pub(crate) fn folder(&self) -> &Path {
        &self.folder
    }

    pub(crate) fn package(&self) -> &Path {
        &self.package
    }
}

#[cfg(unix)]
impl Drop for Staged {
    fn drop(&mut self) {
        // The folder is its owner's, 0700, in a parent no one else can rename it
        // out of (`stage`): nothing else can be in it.
        let removed = match std::fs::remove_file(&self.package) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
            _ => std::fs::remove_dir(&self.folder),
        };
        if let Err(e) = removed {
            eprintln!("sqlite-explorer: {} could not be removed ({e})", self.folder.display());
        }
    }
}

/// Writes `package` where only `owner` (root, outside the tests) reaches it: a
/// new 0700 folder in `parent`, which must be `owner`'s and either sticky or
/// writable by `owner` alone, so no one else can rename the new folder away;
/// in it a file made exclusively (O_EXCL), 0600. The folder's name ends in 64
/// random bits (std's `RandomState` keys, from the system's random source), and
/// mkdir makes it or fails: a name someone else put there first is never taken.
#[cfg(unix)]
pub(crate) fn stage(parent: &Path, package: &[u8], owner: u32) -> Result<Staged, String> {
    use std::hash::{BuildHasher, Hasher};
    use std::io::Write;
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
    let held = std::fs::metadata(parent).map_err(|e| format!("{} could not be checked ({e})", parent.display()))?;
    let sticky = held.mode() & 0o1000 != 0;
    if !(held.is_dir() && held.uid() == owner && (sticky || held.mode() & 0o022 == 0)) {
        return Err(format!("{} lets others rename what is in it", parent.display()));
    }
    let mut made = None;
    for _ in 0..16 {
        let random = std::collections::hash_map::RandomState::new().build_hasher().finish();
        let folder = parent.join(format!("sqlite-explorer-update.{random:016x}"));
        match std::fs::DirBuilder::new().mode(0o700).create(&folder) {
            Ok(()) => {
                made = Some(folder);
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("could not create a folder in {} ({e})", parent.display())),
        }
    }
    let folder = made.ok_or_else(|| format!("could not create a folder in {}: every name tried was taken", parent.display()))?;
    let staged = Staged { package: folder.join("sqlite-explorer.deb"), folder };
    let found = std::fs::symlink_metadata(staged.folder()).map_err(|e| format!("could not check {} ({e})", staged.folder().display()))?;
    if !(found.is_dir() && found.uid() == owner && found.mode() & 0o777 == 0o700) {
        return Err(format!("{} is not the private folder it was made as", staged.folder().display()));
    }
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(staged.package())
        .map_err(|e| format!("could not create {} ({e})", staged.package().display()))?;
    // No sync: dpkg reads it next, through the same page cache.
    file.write_all(package).map_err(|e| format!("could not write {} ({e})", staged.package().display()))?;
    Ok(staged)
}

/// `dpkg -i` on the staged package, by dpkg's full path, with the fixed PATH and
/// nothing else in its environment. Its exit status passes through.
#[cfg(target_os = "linux")]
fn run_dpkg(package: &Path) -> Result<(), (i32, String)> {
    let mut dpkg = std::process::Command::new(DPKG);
    dpkg.arg("-i").arg(package).env_clear().env("PATH", ROOT_PATH).stdin(std::process::Stdio::null());
    match dpkg.status() {
        Ok(status) if status.success() => Ok(()),
        Ok(status) => Err((status.code().unwrap_or(1), format!("dpkg could not install it ({status})"))),
        Err(e) => Err((ROOT_FAILED, format!("could not run dpkg ({e})"))),
    }
}
