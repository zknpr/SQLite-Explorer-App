import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    assertOpenedPinnedFile,
    parseIdentityArgument,
    parsePinnedIdentity,
    freeDescriptor,
    openPinnedFile,
    snapshotDescriptors,
    type OpenedFileSystem
} from '../../core/native/opened-file.js';

type Entry = { isFile: boolean; dev: number | bigint; ino: number | bigint };

/**
 * A process's descriptor table, as /dev/fd shows it. `flaky` answers EBADF to
 * that many opens of a descriptor that is open (macOS does under load); a
 * listing records whether it was closed.
 */
function lowestFree(table: Map<string, Entry>): string {
    let number = 0;
    while (table.has(String(number))) number++;
    return String(number);
}

function standInFs(table: Map<string, Entry>, flaky = new Map<string, number>()) {
    const listings: { closed: boolean }[] = [];
    const opened: string[] = [];
    const fs: OpenedFileSystem = {
        async readDir(target) {
            assert.equal(target, '/dev/fd');
            const names = [...table.keys()];
            const listing = { closed: false };
            listings.push(listing);
            return Object.assign((async function* () { for (const name of names) yield { name }; })(), {
                close: async () => { listing.closed = true; }
            });
        },
        async open(target) {
            if (target === '/dev/null') {
                // The lowest free number, held until the handle is closed.
                const number = lowestFree(table);
                table.set(number, pipe(-1));
                return { stat: async () => pipe(-1), fileno: () => Number(number), close: async () => { table.delete(number); } };
            }
            const name = target.slice('/dev/fd/'.length);
            opened.push(name);
            const left = flaky.get(name) ?? 0;
            if (left > 0) {
                flaky.set(name, left - 1);
                throw Object.assign(new Error('EBADF'), { code: 'EBADF' });
            }
            const entry = table.get(name);
            if (entry === undefined) throw Object.assign(new Error('EBADF'), { code: 'EBADF' });
            return { stat: async () => entry, fileno: () => -1, close: async () => {} };
        }
    };
    return { fs, listings, opened };
}

const pipe = (ino: number): Entry => ({ isFile: false, dev: 0, ino });
const regular = (dev: number | bigint, ino: number | bigint): Entry => ({ isFile: true, dev, ino });

/**
 * SQLite's open, standing in: each call takes the lowest free number for the next
 * of `reached` (after `meanwhile`, something else making a descriptor first, on
 * the first call); `close` lets it go.
 */
function sqliteOpens(table: Map<string, Entry>, reached: Entry[], meanwhile?: () => void) {
    const opens = { opens: 0, closed: [] as string[] };
    return Object.assign(opens, {
        open: () => {
            if (opens.opens === 0) meanwhile?.();
            const entry = reached[opens.opens++];
            const at = lowestFree(table);
            table.set(at, entry);
            return { at, entry };
        },
        close: (db: { at: string }) => {
            table.delete(db.at);
            opens.closed.push(db.at);
        }
    });
}

describe('the native open reaches the file the shell pinned (opened-file.js)', () => {
    it('reads the pin as the runtime spells a stat', () => {
        assert.equal(parsePinnedIdentity('16777232:1191844314'), '16777232:1191844314');
        // A macOS device is a signed 32-bit value; the shell sends it signed.
        assert.equal(parsePinnedIdentity('-2009560679:42'), '-2009560679:42');
        assert.equal(parsePinnedIdentity('007:01'), '7:1');
        // Past 2^53 both sides round to one Number; past 2^63 the runtime reads it signed.
        assert.equal(parsePinnedIdentity('1:9007199254740993'), `1:${Number(9007199254740993n)}`);
        assert.equal(parsePinnedIdentity('1:18446744073709551615'), '1:-1');
        for (const bad of ['', '1', '1:', ':1', '1:2:3', 'a:b', '1:-2', ' 1:2', '1:2 ', `${'1'.repeat(21)}:2`]) {
            assert.equal(parsePinnedIdentity(bad), null, bad);
        }
        assert.equal(parsePinnedIdentity(undefined), null);
        assert.equal(parsePinnedIdentity(12), null);
        assert.equal(parseIdentityArgument('--identity=1:2'), '1:2');
        assert.equal(parseIdentityArgument('1:2'), null);
        assert.equal(parseIdentityArgument('--identity='), null);
    });

    it('passes the one new regular file when it is the pinned one, and refuses anything else', async () => {
        const table = new Map<string, Entry>([['0', pipe(1)], ['1', pipe(2)], ['2', pipe(3)], ['5', regular(16777232, 900)]]);
        const { fs, listings } = standInFs(table);

        // The open reached the pinned file.
        let before = await snapshotDescriptors(fs);
        table.set('7', regular(16777232, 4242));
        await assertOpenedPinnedFile(fs, before, '16777232:4242', '/x.db');
        table.delete('7');
        // A bigint stat reads the same.
        before = await snapshotDescriptors(fs);
        table.set('7', regular(16777232n, 4242n));
        await assertOpenedPinnedFile(fs, before, '16777232:4242', '/x.db');
        table.delete('7');
        assert.ok(listings.every((listing) => listing.closed), 'every listing is closed');

        // Another file (a link swapped in for the bound path, or a folder on it).
        before = await snapshotDescriptors(fs);
        table.set('7', regular(16777232, 777));
        await assert.rejects(assertOpenedPinnedFile(fs, before, '16777232:4242', '/x.db'),
            /^Error: ERR_NATIVE_FILE_CHANGED: .*\/x\.db.*reached 16777232:777, the shell pinned 16777232:4242/);
        table.delete('7');

        // The pinned file open beside another (hard-linked as that database's -wal): two new files.
        before = await snapshotDescriptors(fs);
        table.set('7', regular(16777232, 777));
        table.set('8', regular(16777232, 4242));
        await assert.rejects(assertOpenedPinnedFile(fs, before, '16777232:4242', '/x.db'), /left 2 new files open, not one/);
        table.delete('7');
        table.delete('8');

        // Nothing new open at all.
        before = await snapshotDescriptors(fs);
        await assert.rejects(assertOpenedPinnedFile(fs, before, '16777232:4242', '/x.db'), /left 0 new files open, not one/);

        // A number the snapshot listed is never taken as the open's, whatever it holds
        // now: refused, never passed.
        before = await snapshotDescriptors(fs);
        table.set('5', regular(16777232, 4242));
        await assert.rejects(assertOpenedPinnedFile(fs, before, '16777232:4242', '/x.db'), /left 0 new files open, not one/);
        assert.ok(listings.every((listing) => listing.closed), 'every listing is closed, refusals included');
    });

    it('confirms most opens from the descriptor the open takes, with no listing', async () => {
        // A hole below the highest open number: open(2) takes the lowest free one.
        const table = new Map<string, Entry>([['0', pipe(1)], ['1', pipe(2)], ['2', pipe(3)], ['4', pipe(5)], ['5', regular(1, 900)]]);
        const { fs, listings, opened } = standInFs(table);
        const free = await freeDescriptor(fs);
        assert.equal(free, '3');
        assert.equal(table.has('3'), false, '/dev/null was closed again');
        const sqlite = sqliteOpens(table, [regular(1, 4242)]);
        const db = await openPinnedFile(fs, free, sqlite.open, sqlite.close, '1:4242', '/x.db');
        assert.equal(db.at, '3');
        assert.equal(listings.length, 0, 'no listing');
        assert.deepEqual(opened, ['3'], 'one descriptor read');
        assert.deepEqual(sqlite.closed, []);
    });

    it('opens again under the full check when the open did not take the predicted descriptor', async () => {
        const base = () => new Map<string, Entry>([['0', pipe(1)], ['1', pipe(2)], ['2', pipe(3)]]);

        // Something else took the number first: the open's own is found by the full check.
        let table = base();
        let { fs, listings } = standInFs(table);
        let free = await freeDescriptor(fs);
        let sqlite = sqliteOpens(table, [regular(1, 4242), regular(1, 4242)], () => table.set('3', pipe(9)));
        let db = await openPinnedFile(fs, free, sqlite.open, sqlite.close, '1:4242', '/x.db');
        assert.equal(sqlite.opens, 2, 'opened again');
        assert.deepEqual(sqlite.closed, ['4'], 'the first connection closed unread');
        assert.equal(db.at, '4');
        assert.ok(listings.length === 2 && listings.every((listing) => listing.closed));

        // A link swapped in for the bound path: the predicted descriptor holds another
        // file, the open again reaches it, and it is refused with both connections closed.
        table = base();
        ({ fs, listings } = standInFs(table));
        free = await freeDescriptor(fs);
        sqlite = sqliteOpens(table, [regular(1, 777), regular(1, 777)]);
        await assert.rejects(openPinnedFile(fs, free, sqlite.open, sqlite.close, '1:4242', '/x.db'),
            /^Error: ERR_NATIVE_FILE_CHANGED: .*reached 1:777, the shell pinned 1:4242/);
        assert.deepEqual(sqlite.closed, ['3', '3']);
        assert.ok(listings.every((listing) => listing.closed));

        // Swapped back before the second open: that open reached the pinned file, and the
        // full check passes it.
        table = base();
        ({ fs } = standInFs(table));
        free = await freeDescriptor(fs);
        sqlite = sqliteOpens(table, [regular(1, 777), regular(1, 4242)]);
        db = await openPinnedFile(fs, free, sqlite.open, sqlite.close, '1:4242', '/x.db');
        assert.equal(db.entry.ino, 4242);
        assert.deepEqual(sqlite.closed, ['3']);

        // An EBADF at the predicted number is not asked again (it would wait up to 63 ms):
        // the full check decides.
        table = base();
        const flaky = new Map<string, number>([['3', 1]]);
        ({ fs } = standInFs(table, flaky));
        free = await freeDescriptor(fs);
        sqlite = sqliteOpens(table, [regular(1, 4242), regular(1, 4242)]);
        db = await openPinnedFile(fs, free, sqlite.open, sqlite.close, '1:4242', '/x.db');
        assert.equal(flaky.get('3'), 0);
        assert.equal(sqlite.opens, 2);
    });

    it('never takes a descriptor open before the open for the open\'s, even one on the pinned file', async () => {
        // A Refresh whose earlier connection still held the pinned file on 3, and an open
        // that reached another file: the prediction is 4, never 3, and the open is refused.
        const table = new Map<string, Entry>([['0', pipe(1)], ['1', pipe(2)], ['2', pipe(3)], ['3', regular(1, 4242)]]);
        const { fs } = standInFs(table);
        const free = await freeDescriptor(fs);
        assert.equal(free, '4');
        const sqlite = sqliteOpens(table, [regular(1, 777), regular(1, 777)]);
        await assert.rejects(openPinnedFile(fs, free, sqlite.open, sqlite.close, '1:4242', '/x.db'), /reached 1:777, the shell pinned 1:4242/);
        assert.deepEqual(sqlite.closed, ['4', '4']);
    });

    it('asks a descriptor that answers EBADF again, and fails as unchecked, never as absent, when it keeps answering it', async () => {
        const table = new Map<string, Entry>([['0', pipe(1)], ['5', regular(1, 900)]]);
        // macOS answered EBADF for the database's own descriptor under concurrent opens.
        const flaky = new Map<string, number>();
        const { fs, listings } = standInFs(table, flaky);
        let before = await snapshotDescriptors(fs);
        table.set('7', regular(1, 4242));
        flaky.set('7', 3);
        await assertOpenedPinnedFile(fs, before, '1:4242', '/x.db');
        assert.equal(flaky.get('7'), 0, 'asked again until it answered');
        table.delete('7');

        before = await snapshotDescriptors(fs);
        table.set('7', regular(1, 4242));
        flaky.set('7', 1000);
        await assert.rejects(assertOpenedPinnedFile(fs, before, '1:4242', '/x.db'),
            /^Error: ERR_NATIVE_FILE_UNCHECKED: cannot tell which file descriptor 7 of this process holds \(EBADF\)/);
        assert.ok(listings.every((listing) => listing.closed), 'every listing is closed');
    });
});
