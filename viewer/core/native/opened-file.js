/**
 * Which file the sidecar's own SQLite open reached (F13).
 *
 * The shell checks the picked file and pins its identity (native.rs admit_file:
 * device and inode, looked up with no link followed anywhere on the bound
 * path), then the sidecar opens the bound path BY NAME: SQLite has no way to
 * be handed a descriptor, and names its journals after the path. A folder on
 * the path, or the file, swapped for a link (or for another file) between the
 * shell's check and that open, and swapped back after it, bound the session to
 * a file the shell never checked, and every later identity check passed.
 *
 * So the sidecar asks its own process which file the open reached: the
 * descriptors that exist after the open and did not before it are SQLite's
 * (it opens the database file in the open, and its -wal, -shm and -journal
 * only at the first read or write, after this check), and exactly one regular
 * file among them must be open, and be the pinned file. A count of descriptors
 * on the pinned file would not do: the pinned file hard-linked as another
 * database's -wal keeps one open while the session runs on that database.
 *
 * Most opens are confirmed from one descriptor instead (`openPinnedFile`).
 * open(2) takes the lowest free number. Just before the open, /dev/null is
 * opened and closed again, which names that number (`freeDescriptor`); and
 * nothing else in this process makes or closes a descriptor between that close
 * and the check: the open is one synchronous call on the runtime's only
 * JavaScript thread, initializeDatabase awaits nothing else in between (the
 * one thing it runs beside `freeDescriptor` is a `stat`, which makes none),
 * and what the sidecar runs meanwhile (its stdin read and stdout write, on
 * pipes it already holds; the parent-watch timer, which reads the parent's
 * pid; a console stop, which interrupts a statement) opens no file. So
 * SQLite's descriptor is that number, and when it holds the pinned file the
 * open reached it: the number was free just before the open, so no earlier
 * connection's descriptor on the pinned file is read, and nothing in the
 * process but this open opens the bound path. If either assumption fails, the
 * number is free, not a file or another file, and that connection is closed
 * unread and the database opened again under the full check, as every open
 * was before: every new descriptor read, exactly one regular file among them,
 * and it the pinned one. The prediction passes only an open that reached the
 * pinned file; what it does not check is whether anything else newly opened
 * a regular file meanwhile, which (above) nothing does, and which has no
 * bearing on the file the session is bound to.
 *
 * Which descriptors are new is told by name, with the listing taken before the
 * open kept open until the check ends, so the open cannot take its number; and
 * each new one is read by opening /dev/fd/N (a dup on macOS) and asking that
 * handle, never by a `stat` of /dev/fd/N. Measured on macOS 27.2.1, 12 processes
 * opening at once, 4,800 opens each way: such a `stat` answered EBADF for the
 * database's own open descriptor in 9 to 24 opens of 4,800 (one at a time or
 * side by side, the earlier listing closed or kept open), and asked again
 * after EBADF it answered 6 opens of 4,800 as something other than a regular
 * file; opening /dev/fd/N and asking the handle answered every one of 19,200.
 *
 * Unix only: /dev/fd lists the process's descriptors (Linux's is a link to
 * /proc/self/fd). On Windows the shell instead keeps the file from being
 * renamed until the open has it (native.rs admit_file).
 *
 * The filesystem is passed in (the runtime's in the sidecar, a stand-in in the
 * unit tests): `readDir` (an async iterable of `{ name }` with `close()`) and
 * `open(path, 'r')` (a handle with `stat()`, `{ isFile, dev, ino }`,
 * `fileno()`, and `close()`).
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
 * matching; two such files match only within that rounding (2^-52 of the value).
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

/** A file's identity as `stat` gives it, spelled as `parsePinnedIdentity` spells the pin. */
function identityOf(stat) {
    return `${statNumber(stat.dev)}:${statNumber(stat.ino)}`;
}

/** How often a descriptor that answers EBADF is asked again, and the pauses between (ms). */
const EBADF_RETRY_PAUSES_MS = [1, 2, 4, 8, 16, 32];

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function unchecked(name, error) {
    return new Error(
        `ERR_NATIVE_FILE_UNCHECKED: cannot tell which file descriptor ${name} of this process holds ` +
        `(${error?.code ?? error?.message ?? error}), so the open could not be checked`
    );
}

/**
 * `read()` for descriptor `name`, which a listing showed open. EBADF is asked
 * again a few times (see the header); a descriptor that still cannot be read is
 * the check failing, never a descriptor counted as absent.
 */
async function readDescriptor(name, read) {
    for (let attempt = 0; ; attempt++) {
        try {
            return await read();
        } catch (error) {
            if (error?.code !== 'EBADF' || attempt >= EBADF_RETRY_PAUSES_MS.length) throw unchecked(name, error);
            await pause(EBADF_RETRY_PAUSES_MS[attempt]);
        }
    }
}

/**
 * What this process has open: the names /dev/fd lists, with the listing itself
 * still open (`close()`). Taken just before the open, it stays open until
 * `assertOpenedPinnedFile` (or `close()`, when the open itself fails) closes it,
 * so the open cannot take its number: the runtime closes a listing only when
 * asked, not when it runs out.
 */
export async function snapshotDescriptors(fs) {
    const listing = await fs.readDir('/dev/fd');
    try {
        const names = new Set();
        for await (const entry of listing) names.add(entry.name);
        return { names, close: () => listing.close() };
    } catch (error) {
        await listing.close();
        throw error;
    }
}

/** Whether descriptor `name` holds a regular file, and which: opening /dev/fd/N is a dup on macOS, a reopen of that file on Linux. */
async function descriptorFile(fs, name) {
    const handle = await readDescriptor(name, () => fs.open(`/dev/fd/${name}`, 'r'));
    try {
        const stat = await readDescriptor(name, () => handle.stat());
        return { isFile: stat.isFile, identity: identityOf(stat) };
    } finally {
        await handle.close();
    }
}

/**
 * The number the next descriptor this process makes will take, if nothing else
 * makes or closes one first: the lowest free one, as /dev/null opened and
 * closed again shows it.
 */
export async function freeDescriptor(fs) {
    const handle = await fs.open('/dev/null', 'r');
    let number;
    try {
        number = handle.fileno();
    } finally {
        await handle.close();
    }
    if (!Number.isSafeInteger(number) || number < 0) {
        throw new Error(`ERR_NATIVE_FILE_UNCHECKED: the runtime named descriptor ${number}, so the open could not be checked`);
    }
    return String(number);
}

/**
 * Whether descriptor `name` holds the pinned file, read once as
 * `descriptorFile` reads one. Anything else, a failure included, is "not
 * confirmed": the full check then reads every new descriptor and reports what
 * it finds, so nothing is lost by not retrying here (an EBADF retry would wait
 * up to 63 ms on a number nothing holds).
 */
async function holdsPinnedFile(fs, name, pinned) {
    let handle;
    try {
        handle = await fs.open(`/dev/fd/${name}`, 'r');
    } catch {
        return false;
    }
    try {
        const stat = await handle.stat();
        return stat.isFile === true && identityOf(stat) === pinned;
    } catch {
        return false;
    } finally {
        await handle.close();
    }
}

function openedAnotherFile(boundPath, detail) {
    return new Error(
        `ERR_NATIVE_FILE_CHANGED: the database file at ${boundPath} is not the file the shell checked (${detail}): ` +
        'it was replaced, or reached through a link, while it was being opened'
    );
}

/**
 * Throws unless the regular files open now on descriptors `before` (a
 * `snapshotDescriptors` taken just before the open) did not list are one, and
 * it is the file `pinned` names. Closes `before`'s listing either way.
 */
export async function assertOpenedPinnedFile(fs, before, pinned, boundPath) {
    try {
        const after = await snapshotDescriptors(fs);
        let opened;
        try {
            // One at a time: two of them, the database's and this listing's.
            opened = [];
            for (const name of after.names) {
                if (before.names.has(name)) continue;
                const found = await descriptorFile(fs, name);
                if (found.isFile) opened.push(found.identity);
            }
        } finally {
            await after.close();
        }
        if (opened.length !== 1) {
            throw openedAnotherFile(boundPath, `the open left ${opened.length} new files open, not one`);
        }
        if (opened[0] !== pinned) {
            throw openedAnotherFile(boundPath, `the open reached ${opened[0]}, the shell pinned ${pinned}`);
        }
    } finally {
        await before.close();
    }
}

/**
 * Opens the database (`open()`, synchronous) and returns it once the open is
 * known to have reached the pinned file, before any statement reads it; closes
 * (`close(db)`) every connection it does not return. `free` is
 * `freeDescriptor`'s answer, taken just before: when that descriptor holds the
 * pinned file the open is confirmed (see the header); otherwise the connection
 * is closed unread and the database opened again between two listings, under
 * `assertOpenedPinnedFile`.
 */
export async function openPinnedFile(fs, free, open, close, pinned, boundPath) {
    let db = open();
    let confirmed;
    try {
        confirmed = await holdsPinnedFile(fs, free, pinned);
    } catch (error) {
        close(db);
        throw error;
    }
    if (confirmed) return db;
    close(db);
    const before = await snapshotDescriptors(fs);
    try {
        db = open();
    } catch (error) {
        await before.close();
        throw error;
    }
    try {
        await assertOpenedPinnedFile(fs, before, pinned, boundPath);
    } catch (error) {
        close(db);
        throw error;
    }
    return db;
}
