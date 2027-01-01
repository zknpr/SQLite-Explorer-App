/**
 * Which file the sidecar's own SQLite open reached.
 *
 * The shell checks the picked file and pins its identity (native.rs admit_file:
 * device and inode, looked up with no link followed anywhere on the bound
 * path), then the sidecar opens the bound path BY NAME: SQLite has no way to
 * be handed a descriptor, and names its journals after the path. The name alone
 * does not show that the open reached the file the shell checked.
 *
 * So the runtime is asked which file SQLite's own descriptor holds (tjs:sqlite
 * `mainFileIdentity`, an fstat of it), and that answer decides
 * (`openNamedFile`); nothing is opened for the check. Every runtime the app
 * ships has it: the build refuses one without it (viewer/scripts/build.mjs
 * `assertRuntimeNamesOpenedFile`), and a runtime without it fails every open
 * as unchecked.
 *
 * Unix only. On Windows the shell instead keeps the file from being renamed
 * until the open has it (native.rs admit_file).
 */

/** The argv form of the pin (native.rs spawn_sidecar). */
export const IDENTITY_ARGUMENT_PREFIX = '--identity=';

/** `<dev>:<ino>` in decimal, the device signed (native.rs FileIdentity::sidecar_argument). */
const IDENTITY = /^(-?\d{1,20}):(\d{1,40})$/;

/**
 * One stat field as the runtime's `stat` gives it: a Number made from the
 * field read as a signed 64-bit integer (a macOS device is negative there). The
 * shell's exact integer is brought to the same Number, so a value past 2^53 (an
 * SMB share's file id can be one) rounds alike on both sides rather than never
 * matching.
 */
function statNumber(value) {
    return Number(BigInt.asIntN(64, BigInt(value)));
}

/** The shell's pin as `identityOf` spells a stat, or null when `text` is not one. */
export function parsePinnedIdentity(text) {
    if (typeof text !== 'string') return null;
    const match = IDENTITY.exec(text);
    return match === null ? null : `${statNumber(match[1])}:${statNumber(match[2])}`;
}

/** `parsePinnedIdentity` of an argv `--identity=<dev>:<ino>`; null for anything else. */
export function parseIdentityArgument(argument) {
    return typeof argument === 'string' && argument.startsWith(IDENTITY_ARGUMENT_PREFIX)
        ? parsePinnedIdentity(argument.slice(IDENTITY_ARGUMENT_PREFIX.length))
        : null;
}

/** The argv form of the database's folder (native.rs spawn_sidecar). */
export const FOLDER_ARGUMENT_PREFIX = '--folder=';

/**
 * The database's folder as the shell pinned it (native.rs admit_file), from
 * `<dev>:<ino>` spelled as the pin is: `{ dev, ino }` as the runtime's `stat`
 * gives them, and the decimal texts as sent, which name the folder by its
 * identity (`folderByIdentity`). Null when `text` is not one.
 */
export function parsePinnedFolder(text) {
    if (typeof text !== 'string') return null;
    const match = IDENTITY.exec(text);
    if (match === null) return null;
    return { dev: statNumber(match[1]), ino: statNumber(match[2]), devText: match[1], inoText: match[2] };
}

/** `parsePinnedFolder` of an argv `--folder=<dev>:<ino>`; null for anything else. */
export function parseFolderArgument(argument) {
    return typeof argument === 'string' && argument.startsWith(FOLDER_ARGUMENT_PREFIX)
        ? parsePinnedFolder(argument.slice(FOLDER_ARGUMENT_PREFIX.length))
        : null;
}

/** Whether `st`, a folder's `stat` as the runtime gives it, is the folder the shell pinned: device and inode. */
export function isPinnedFolder(st, folder) {
    return st.dev === folder.dev && st.ino === folder.ino;
}

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;

/**
 * The database's folder named by its identity rather than by its path: macOS's
 * `/.vol/<device>/<inode>` (volfs), when that names a folder with exactly the
 * pinned identity, else `null`. `fs` is the runtime's `lstat` (native-host.js
 * hands it tjs's, the unit tests a stand-in). The kernel finds the folder from
 * its identity, not from its name in the folder above it: with a folder's name
 * changing about 8,000 times a second, 9,000,000 lookups under its identity name
 * all reached it (measured, APFS). It still checks search permission along the
 * folder's current path (a parent at mode 000 refuses it), so how it resolves is the kernel's own and
 * undocumented; this rests on that measurement. APFS and HFS+ answer; exFAT and
 * FAT32 do not (ENOENT, measured), nor does any other system (ENOENT there), and
 * there the bound path is opened. Only a lookup refused with EACCES, or answered
 * by another object, refuses the open instead; every other failure opens the
 * bound path (native-host.js `databaseOpenPath`).
 */
export async function folderByIdentity(folder, fs) {
    const name = `/.vol/${folder.devText}/${folder.inoText}`;
    let st;
    try {
        st = await fs.lstat(name);
    } catch (error) {
        // EACCES: a folder on its current path is closed to this user right now.
        // Refused, never opened by the path instead, so a permission on a folder
        // above it never picks the route. The shell opened that path a moment ago,
        // so an ordinary open does not meet this. Every other failure opens the
        // bound path as before: EPERM, which
        // the privacy layer (TCC) and the sandbox give, and which no mode, flag,
        // access entry or quarantine attribute a folder's owner could set produced
        // (measured, macOS 27: user flags uchg, uappnd and hidden, a deny entry of
        // each kind on the folder and on its parent, a quarantine attribute; schg,
        // sappnd and restricted need root); and ENOENT, ENOTSUP or EXDEV, a volume
        // volfs does not serve.
        if (error?.code === 'EACCES') {
            throw new Error("the database's folder could not be reached by its identity");
        }
        return null;
    }
    // The kernel found this identity's folder, or something else in a lost race.
    if ((st.mode & S_IFMT) !== S_IFDIR || !isPinnedFolder(st, folder)) {
        throw new Error("the database's folder is not the one the shell checked");
    }
    return name;
}

/** A file's identity as `stat` gives it, spelled as `parsePinnedIdentity` spells the pin. */
function identityOf(stat) {
    return `${statNumber(stat.dev)}:${statNumber(stat.ino)}`;
}

/** Whether `st`, a `stat` as the runtime gives it, is the pinned file's (`pinned` as `parsePinnedIdentity` spells it). */
export function namesPinnedFile(st, pinned) {
    return identityOf(st) === pinned;
}

function openedAnotherFile(boundPath, detail) {
    return new Error(
        `ERR_NATIVE_FILE_CHANGED: the database file at ${boundPath} is not the file the shell checked (${detail}): ` +
        'it was replaced, or reached through a link, while it was being opened'
    );
}

/**
 * Throws unless SQLite kept the name it was handed, `openPath`, as the main
 * database's file (`PRAGMA database_list`'s `file`, which `mainFile` is).
 * SQLite resolves every link on the path it is handed and names the database's
 * journals after the result, which the identity check does not see: the
 * session's -wal, -shm and -journal are beside the name it was handed only if
 * that is the name SQLite kept. Run after the open,
 * before any statement reads the database: the pragma reads no page.
 */
export function assertOpenedAtItsName(mainFile, openPath, boundPath) {
    if (mainFile !== openPath) {
        throw openedAnotherFile(boundPath, 'the open went through a link');
    }
}

/** The identity of the file at `target` (`fs.stat`, the runtime's), or null when it cannot be looked up. */
export async function fileIdentityAt(target, fs) {
    try {
        return identityOf(await fs.stat(target));
    } catch {
        return null;
    }
}

/**
 * Throws unless the bound path leads, behind an open that stands in for this
 * process's first one (worker.js openAgain), to the file it led to behind that
 * one. Windows, where `openNamedFile` does not look. A second look at the name
 * and no more: it does not ask SQLite's own handle. That the open reached the
 * pinned file is the shell's to prove, which takes a handle on the file at its
 * name for the frame this runs in, and believes the answer only once that
 * handle has answered behind it (native.rs PinHold).
 */
export function assertSameFileAsFirst(first, reached, boundPath) {
    if (first === null || reached === null) {
        throw new Error(`ERR_NATIVE_FILE_UNCHECKED: cannot tell whether ${boundPath} is still the file that was opened`);
    }
    if (reached !== first) throw openedAnotherFile(boundPath, `the open reached ${reached}, the first one ${first}`);
}

/**
 * Opens the database (`open()`, synchronous) and returns it once the open is
 * known to have reached the pinned file, before any statement reads it, from the
 * runtime's own answer for the connection's main file (tjs:sqlite
 * `mainFileIdentity`: an fstat of the descriptor SQLite opened). This process
 * opens nothing else for the check. Closes (`close(db)`) a connection that
 * reached another file, or whose file the runtime could not name (a runtime
 * without `mainFileIdentity` included).
 */
export function openNamedFile(open, close, pinned, boundPath) {
    const db = open();
    let reached;
    try {
        reached = identityOf(db.backingDatabase.mainFileIdentity());
    } catch (error) {
        close(db);
        throw new Error(
            `ERR_NATIVE_FILE_UNCHECKED: cannot tell which file the open of ${boundPath} reached ` +
            `(${error?.message ?? error}), so the open could not be checked`
        );
    }
    if (reached !== pinned) {
        close(db);
        throw openedAnotherFile(boundPath, `the open reached ${reached}, the shell pinned ${pinned}`);
    }
    return db;
}
