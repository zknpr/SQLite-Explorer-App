// Where a shell-originated export writes on Unix: the staging folder the shell made,
// as the export frame identifies it (`stage`). native-host.js handleShellExport
// carries the contract and the attack it answers; this module holds the folder
// checks and the choice of route, with the file system handed in so the unit
// tests can answer for it.

/**
 * The staging folder's identity from an export frame, as the runtime reports a
 * folder's `stat`: `null` (Windows), or refused when absent or malformed.
 * Device and inode arrive as decimal strings because they are 64-bit; the
 * runtime hands them over as a JS number converted from a signed 64-bit value,
 * so each is converted the same way here (equal below 2^53, rounded alike above).
 * The strings are kept as sent, to name the folder by them (`folderByIdentity`).
 * Device and inode only: owner and mode add nothing a matching inode does not
 * already pin, and a network volume's attribute cache could misreport them.
 */
export function stagingFolderOf(content) {
  const stage = content.stage;
  if (stage === null) return null;
  const decimal = /^-?[0-9]{1,20}$/;
  if (stage === undefined || typeof stage !== 'object' || Array.isArray(stage)
      || typeof stage.dev !== 'string' || !decimal.test(stage.dev)
      || typeof stage.ino !== 'string' || !decimal.test(stage.ino)) {
    throw new Error('shell export request does not identify its temp directory');
  }
  const asReported = (value) => Number(BigInt.asIntN(64, BigInt(value)));
  return { dev: asReported(stage.dev), ino: asReported(stage.ino), devText: stage.dev, inoText: stage.ino };
}

export function isStagingFolder(st, stage) {
  return st.dev === stage.dev && st.ino === stage.ino;
}

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;

/**
 * The staging folder named by its identity rather than by its path: macOS's
 * `/.vol/<device>/<inode>` (volfs), when that names a folder with exactly that
 * identity, else `null`. The kernel finds the folder from its identity, not from
 * its name in dest's folder: with that name swapped for a link about 8,000 times a
 * second, none of 9,000,000 lookups under it were redirected, against 29-30%
 * through the path (measured, APFS). It still checks search permission along the
 * folder's current path (a parent at mode 000 refuses it), so how it resolves is
 * the kernel's own and undocumented; this rests on that measurement. SQLite, which
 * resolves every component of a path it opens, finds no link along it, and VACUUM
 * INTO, its journal and its folder flush all stay under it (measured on the
 * shipped runtime). APFS and HFS+ answer; exFAT and FAT32 do not (ENOENT,
 * measured), nor does any other system (ENOENT there), and those keep the path
 * route below. Only a lookup refused with EACCES, or answered by another object,
 * refuses the export instead; every other failure takes the path route.
 */
export async function folderByIdentity(stage, fs) {
  const folder = `/.vol/${stage.devText}/${stage.inoText}`;
  let st;
  try {
    st = await fs.lstat(folder);
  } catch (error) {
    // EACCES: a folder on its current path is closed to this user right now. The
    // owner of dest's folder can close it at will (mode 000, or a deny entry for
    // search), and the path route below would then be theirs to time (measured:
    // under a folder flipped between 000 and 0755, about two exports in three took
    // it). The shell opened that path a moment ago, so an ordinary export does not
    // meet this. Every other failure takes the path route as before: EPERM, which
    // the privacy layer (TCC) and the sandbox give, and which no mode, flag, access
    // entry or quarantine attribute a folder's owner could set produced (measured,
    // macOS 27: user flags uchg, uappnd and hidden, a deny entry of each kind on the
    // folder and on its parent, a quarantine attribute; schg, sappnd and restricted
    // need root); and ENOENT, ENOTSUP or EXDEV, a volume volfs does not serve.
    if (error?.code === 'EACCES') {
      throw new Error('the export temp directory could not be reached by its identity');
    }
    return null;
  }
  // The kernel found this identity's folder, or something else in a lost race.
  if ((st.mode & S_IFMT) !== S_IFDIR || !isStagingFolder(st, stage)) {
    throw new Error('the export temp directory is not the one the shell made');
  }
  return folder;
}

/**
 * Runs `body` on `tempPath`'s last component inside the staging folder `stage`
 * names, and returns what it returns. `fs` is the runtime's file system (lstat,
 * stat, chdir, cwd) and `path` its path module (dirname, basename): native-host.js
 * hands it tjs's, the unit tests a stand-in. Where the folder can be named by its identity
 * (`folderByIdentity`), `body` gets the name under that. Elsewhere this process
 * changes into `tempPath`'s folder, checks that the folder it is IN is the one
 * `stage` names, hands `body` the bare name to use relative to it, and comes
 * back to the previous working folder after; the folder at the path must still be
 * the staging folder then. Every frame runs one at a time (`frameChain`), and
 * nothing else in the sidecar names a relative path, so the change reaches nothing
 * else.
 */
export async function inStagingFolder(tempPath, stage, body, fs, path) {
  const folder = path.dirname(tempPath);
  const name = path.basename(tempPath);
  if (name === '' || name === '.' || name === '..' || folder === tempPath) {
    throw new Error('shell export tempPath names no file inside a folder');
  }
  const byIdentity = await folderByIdentity(stage, fs);
  if (byIdentity !== null) return body(`${byIdentity}/${name}`);
  const previous = fs.cwd();
  fs.chdir(folder);
  let result;
  try {
    // '.' is the folder this process is now in, whatever the path names by now.
    if (!isStagingFolder(await fs.stat('.'), stage)) {
      throw new Error('the export temp directory is not the one the shell made');
    }
    result = await body(name);
  } finally {
    try {
      fs.chdir(previous);
    } catch (error) {
      console.error(`[native-worker] could not return to ${previous} after an export: ${error?.message ?? error}`);
    }
  }
  let atPath = null;
  try {
    atPath = await fs.lstat(folder);
  } catch {
    // Gone from its path: not the folder the shell will publish from.
  }
  if (atPath === null || !isStagingFolder(atPath, stage)) {
    throw new Error('the export temp directory was replaced while the export was written');
  }
  return result;
}
