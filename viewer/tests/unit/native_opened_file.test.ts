import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    assertOpenedAtItsName,
    assertSameFileAsFirst,
    fileIdentityAt,
    folderByIdentity,
    isPinnedFolder,
    parseFolderArgument,
    parsePinnedFolder,
    parseIdentityArgument,
    parsePinnedIdentity,
    openNamedFile
} from '../../core/native/opened-file.js';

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


    it('reads the folder the shell pinned, keeping the texts that name it', () => {
        assert.deepEqual(parseFolderArgument('--folder=16777234:4242'), { dev: 16777234, ino: 4242, devText: '16777234', inoText: '4242' });
        assert.deepEqual(parsePinnedFolder('-2009560679:7'), { dev: -2009560679, ino: 7, devText: '-2009560679', inoText: '7' });
        for (const refused of ['--folder=', '--folder=1', '--folder=1:x', '--folder=1:2:3', '--identity=1:2', '1:2', null, 12]) {
            assert.equal(parseFolderArgument(refused), null, String(refused));
        }
        assert.equal(parsePinnedFolder(undefined), null);
    });

    it('names the pinned folder by its identity, and refuses a folder closed to it or another object there', async () => {
        const folder = parsePinnedFolder('16777232:4242')!;
        const VOL = '/.vol/16777232/4242';
        const theFolder = { dev: 16777232, ino: 4242, mode: 0o040700 };
        // A file system whose /.vol lookup answers `lookup`: a stat, or an error code to throw.
        const fileSystem = (lookup: typeof theFolder | string) => {
            const calls: string[] = [];
            return {
                calls,
                fs: {
                    lstat: async (target: string) => {
                        calls.push(target);
                        if (typeof lookup === 'string') throw Object.assign(new Error(`${lookup}: test`), { code: lookup });
                        return lookup;
                    }
                }
            };
        };
        const found = fileSystem(theFolder);
        assert.equal(await folderByIdentity(folder, found.fs), VOL);
        assert.deepEqual(found.calls, [VOL], 'one lookup, of the identity name');
        // EPERM is what the privacy layer (TCC) and the sandbox give; a refusal there would
        // fail ordinary opens in Documents, Desktop, Downloads or iCloud Drive. The others: a
        // volume, or a system, with no such names. Each opens the bound path instead.
        for (const code of ['EPERM', 'ENOENT', 'ENOTSUP', 'EXDEV']) {
            assert.equal(await folderByIdentity(folder, fileSystem(code).fs), null, code);
        }
        // A folder above is closed to this user: refused, never the path instead.
        await assert.rejects(folderByIdentity(folder, fileSystem('EACCES').fs), /^Error: the database's folder could not be reached by its identity$/);
        for (const other of [{ ...theFolder, ino: 4243 }, { ...theFolder, dev: 16777233 }, { ...theFolder, mode: 0o100600 }]) {
            await assert.rejects(folderByIdentity(folder, fileSystem(other).fs), /^Error: the database's folder is not the one the shell checked$/, JSON.stringify(other));
        }
        assert.equal(isPinnedFolder(theFolder, folder), true);
        assert.equal(isPinnedFolder({ ...theFolder, ino: 4243 }, folder), false);
        assert.equal(isPinnedFolder({ ...theFolder, dev: 16777233 }, folder), false);
    });

    it('checks the open from the runtime\'s own answer for the connection\'s file, and refuses a runtime that cannot give it', () => {
        // tjs:sqlite mainFileIdentity: an fstat of SQLite's own descriptor, as BigInts.
        const connection = (identity: () => { dev: bigint; ino: bigint }) => ({ backingDatabase: { mainFileIdentity: identity } });
        const closed: unknown[] = [];
        const close = (db: unknown) => { closed.push(db); };

        const picked = connection(() => ({ dev: 16777232n, ino: 4242n }));
        assert.equal(openNamedFile(() => picked, close, '16777232:4242', '/x.db'), picked);
        // A macOS device read signed, as the shell sends it.
        const signed = connection(() => ({ dev: -2009560679n, ino: 7n }));
        assert.equal(openNamedFile(() => signed, close, '-2009560679:7', '/x.db'), signed);
        assert.deepEqual(closed, []);

        // Another file at the name when SQLite opened it: refused, the connection closed unread.
        const other = connection(() => ({ dev: 16777232n, ino: 777n }));
        assert.throws(() => openNamedFile(() => other, close, '16777232:4242', '/x.db'),
            /^Error: ERR_NATIVE_FILE_CHANGED: .*\/x\.db.*reached 16777232:777, the shell pinned 16777232:4242/);
        assert.deepEqual(closed, [other]);

        // A runtime that cannot name the file: unchecked, never passed.
        const unnamed = connection(() => { throw new Error('The main database is not open on a file'); });
        assert.throws(() => openNamedFile(() => unnamed, close, '16777232:4242', '/x.db'),
            /^Error: ERR_NATIVE_FILE_UNCHECKED: cannot tell which file the open of \/x\.db reached \(The main database is not open on a file\)/);
        assert.deepEqual(closed, [other, unnamed]);

        // A runtime without mainFileIdentity: unchecked, never passed, the connection closed unread.
        const without = { backingDatabase: {} } as unknown as ReturnType<typeof connection>;
        assert.throws(() => openNamedFile(() => without, close, '16777232:4242', '/x.db'),
            /^Error: ERR_NATIVE_FILE_UNCHECKED: cannot tell which file the open of \/x\.db reached/);
        assert.deepEqual(closed, [other, unnamed, without]);
    });

    it('refuses an open whose name SQLite did not keep', () => {
        assertOpenedAtItsName('/.vol/1/2/x.db', '/.vol/1/2/x.db', '/a/x.db');
        assert.throws(() => assertOpenedAtItsName('/b/x.db', '/.vol/1/2/x.db', '/a/x.db'),
            /^Error: ERR_NATIVE_FILE_CHANGED: the database file at \/a\/x\.db is not the file the shell checked \(the open went through a link\)/);
        assert.throws(() => assertOpenedAtItsName(undefined, '/a/x.db', '/a/x.db'), /ERR_NATIVE_FILE_CHANGED/);
    });

    it('holds an open that stands in for the first one to the file that one had', async () => {
        const at = (answer: { dev: number; ino: number } | null) => fileIdentityAt('C:\\x.db', {
            stat: async () => { if (answer === null) throw new Error('ENOENT'); return answer; }
        });
        const first = await at({ dev: 7, ino: 42 });
        assertSameFileAsFirst(first, await at({ dev: 7, ino: 42 }), 'C:\\x.db');
        for (const other of [{ dev: 7, ino: 43 }, { dev: 8, ino: 42 }]) {
            const reached = await at(other);
            assert.throws(() => assertSameFileAsFirst(first, reached, 'C:\\x.db'), /^Error: ERR_NATIVE_FILE_CHANGED: .*the first one 7:42/);
        }
        // One of the two is not known: refused, never taken for the same.
        assert.equal(await at(null), null);
        for (const [one, two] of [[null, '7:42'], ['7:42', null], [null, null]]) {
            assert.throws(() => assertSameFileAsFirst(one, two, 'C:\\x.db'), /^Error: ERR_NATIVE_FILE_UNCHECKED: /);
        }
    });
});
