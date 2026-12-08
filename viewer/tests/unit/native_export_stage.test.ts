import assert from 'node:assert/strict';
import { it } from 'node:test';
import path from 'node:path';
import { inStagingFolder, stagingFolderOf } from '../../core/native/export-stage.js';
import type { StageStat } from '../../core/native/export-stage.js';

const errno = (code: string) => Object.assign(new Error(`${code}: test`), { code });

const stage = stagingFolderOf({ stage: { dev: '16777232', ino: '4242' } })!;
const VOL = '/.vol/16777232/4242';
const FOLDER = '/Users/someone/Exports/.sqlite-export-1-0-0';
const TEMP = `${FOLDER}/export`;
const DIR = 0o040700;
const theFolder: StageStat = { dev: 16777232, ino: 4242, mode: DIR };

/**
 * A file system whose /.vol lookup answers `lookup` (a stat, or an error code to
 * throw), whose folder at the path and '.' after the chdir are the staging folder,
 * and which records every call.
 */
function fileSystem(lookup: StageStat | string) {
    const calls: string[] = [];
    let cwd = '/where/the/sidecar/runs';
    const fs = {
        lstat: async (target: string) => {
            calls.push(`lstat ${target}`);
            if (target === VOL) {
                if (typeof lookup === 'string') throw errno(lookup);
                return lookup;
            }
            if (target === FOLDER) return theFolder;
            throw errno('ENOENT');
        },
        stat: async (target: string) => {
            calls.push(`stat ${target} in ${cwd}`);
            if (target === '.' && cwd === FOLDER) return theFolder;
            throw errno('ENOENT');
        },
        chdir: (target: string) => {
            calls.push(`chdir ${target}`);
            cwd = target;
        },
        cwd: () => cwd
    };
    return { fs, calls };
}

for (const code of ['EPERM', 'ENOENT', 'ENOTSUP', 'EXDEV']) {
    it(`a /.vol lookup that fails with ${code} takes the path route and the export goes ahead`, async () => {
        // EPERM is what the privacy layer (TCC) and the sandbox give; a refusal there
        // would fail ordinary exports into Documents, Desktop, Downloads or iCloud Drive.
        const { fs, calls } = fileSystem(code);
        const names: string[] = [];
        const result = await inStagingFolder(TEMP, stage, async (name) => {
            names.push(name);
            return 'written';
        }, fs, path.posix);
        assert.equal(result, 'written');
        assert.deepEqual(names, ['export'], 'the body gets the bare name, relative to the folder it is in');
        assert.deepEqual(calls, [
            `lstat ${VOL}`,
            `chdir ${FOLDER}`,
            `stat . in ${FOLDER}`,
            'chdir /where/the/sidecar/runs',
            `lstat ${FOLDER}`
        ]);
    });
}

it('a /.vol lookup refused with EACCES refuses the export: the folder\'s owner can close it at will', async () => {
    const { fs, calls } = fileSystem('EACCES');
    await assert.rejects(
        inStagingFolder(TEMP, stage, async () => assert.fail('nothing may be written'), fs, path.posix),
        /could not be reached by its identity/
    );
    assert.deepEqual(calls, [`lstat ${VOL}`], 'the path route is never taken');
});

it('a /.vol lookup that names the staging folder writes under it and never looks at the path', async () => {
    const { fs, calls } = fileSystem(theFolder);
    const names: string[] = [];
    await inStagingFolder(TEMP, stage, async (name) => names.push(name), fs, path.posix);
    assert.deepEqual(names, [`${VOL}/export`]);
    assert.deepEqual(calls, [`lstat ${VOL}`]);
});

it('a /.vol lookup that answers another object refuses the export', async () => {
    for (const other of [{ ...theFolder, ino: 4243 }, { ...theFolder, mode: 0o100600 }]) {
        const { fs, calls } = fileSystem(other);
        await assert.rejects(
            inStagingFolder(TEMP, stage, async () => assert.fail('nothing may be written'), fs, path.posix),
            /not the one the shell made/
        );
        assert.deepEqual(calls, [`lstat ${VOL}`]);
    }
});
