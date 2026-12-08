/**
 * The shell-originated export against a staging folder someone swapped.
 *
 * The shell makes `<dest's folder>/.sqlite-export-*` (0700) and names
 * `<that folder>/export` in the export frame, with the folder's identity as
 * its own descriptor reports it (`stage`: dev, ino). Whoever can rename
 * entries in dest's folder can rename that folder away and put something else
 * at its name before the sidecar writes. Each arm below does that to a folder
 * the shell made, then sends the frame the shell sent for it. On macOS the
 * sidecar names the folder by its identity (/.vol) and the export must land in
 * the shell's folder wherever it now is; elsewhere it must refuse. Either way
 * nothing may reach the attacker's folder or what a link there names. The
 * control arms, with nothing swapped, must land as before, and every success
 * must name the file the sidecar made.
 *
 *   arm 1  the attacker's folder, whose `export` links to a file in another
 *          folder (VACUUM INTO follows a link at the last component);
 *   arm 2  a link to another folder (an exclusive create of `export` lands
 *          inside it);
 *   arm 3  the attacker's own empty folder (the export would be theirs to
 *          read, at the engine's default mode).
 *
 * Unix only: on Windows the shell pins no staging folder (`stage: null`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NO_STAGE, startSidecar, stageFactsOf } from './native-sidecar-lane.mjs';

const TABLE_ARGS = [{ table: 't' }, [], null, null, { format: 'csv', header: true, maxExportBytes: 1 << 20 }];

/**
 * `byIdentity` is whether the sidecar names the staging folder by its identity
 * (macOS); `sidecarOptions` go to `startSidecar`. Together they let a bundle
 * whose `folderByIdentity` answers null run the path route on macOS, by hand.
 */
export async function runExportStageCase({ binary, scratch, check, byIdentity = process.platform === 'darwin', sidecarOptions = {} }) {
    if (process.platform === 'win32') {
        console.log('  --  sidecar/export-stage/* skipped: the Windows shell pins no staging folder');
        return;
    }
    const root = path.join(scratch, 'export-stage');
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(root, { recursive: true });
    const dbPath = path.join(root, 'src.sqlite');
    {
        const db = new DatabaseSync(dbPath);
        db.exec("CREATE TABLE t(a); INSERT INTO t VALUES ('payload-line')");
        db.close();
    }
    const victim = path.join(root, 'victim-home');
    fs.mkdirSync(victim);
    // A folder as the shell makes it, and its identity as the shell sends it.
    const staged = (name) => {
        const dir = path.join(root, name);
        fs.mkdirSync(dir, { mode: 0o700 });
        fs.chmodSync(dir, 0o700);
        return { dir, stage: stageFactsOf(dir) };
    };
    // The attacker takes the shell's folder out of the way; it must stay empty.
    const moveAway = (dir) => {
        fs.renameSync(dir, `${dir}-moved`);
        return `${dir}-moved`;
    };
    const entries = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : null);
    const header = (file) => (fs.existsSync(file) ? fs.readFileSync(file).subarray(0, 15).toString('latin1') : null);
    // The reply names the file the sidecar made (ExportStage::publish publishes only
    // that one): device and inode as decimal strings.
    const namesFile = (reply, file) => {
        if (!fs.existsSync(file)) return false;
        const st = fs.lstatSync(file, { bigint: true });
        return reply.content?.fileDev === String(st.dev) && reply.content?.fileIno === String(st.ino);
    };

    const session = startSidecar(binary, dbPath, 'rw', sidecarOptions);
    try {
        const init = await session.invoke('initializeDatabase', ['src.sqlite', { path: dbPath, readOnlyMode: false, queryTimeout: 30000 }]);
        check(init.content?.success === true, 'sidecar/export-stage/opens', JSON.stringify(init.content));

        // Controls: the shell's own folders, nothing swapped.
        const c1 = staged('stage-control-db');
        const r1 = await session.shellExport('exportDatabase', path.join(c1.dir, 'export'), undefined, 30000, c1.stage);
        const size1 = fs.existsSync(path.join(c1.dir, 'export')) ? fs.statSync(path.join(c1.dir, 'export')).size : -1;
        check(r1.content?.success === true && header(path.join(c1.dir, 'export')) === 'SQLite format 3'
            && r1.content?.bytesWritten === size1 && namesFile(r1, path.join(c1.dir, 'export')),
            'sidecar/export-stage/control-database-lands', JSON.stringify({ reply: r1.content, size1 }));
        const c2 = staged('stage-control-table');
        const r2 = await session.shellExport('exportTable', path.join(c2.dir, 'export'), TABLE_ARGS, 30000, c2.stage);
        const csv = fs.existsSync(path.join(c2.dir, 'export')) ? fs.readFileSync(path.join(c2.dir, 'export'), 'utf8') : '';
        check(r2.content?.success === true && csv.includes('payload-line') && r2.content?.bytesWritten === Buffer.byteLength(csv)
            && namesFile(r2, path.join(c2.dir, 'export')),
            'sidecar/export-stage/control-table-lands', JSON.stringify({ reply: r2.content, csv }));

        // Control: dest's folder a drop box (write and search, no read), as a save
        // into one has always worked, by either route (/.vol looks the folder up by
        // its identity; elsewhere VACUUM INTO's path comes from getcwd).
        const dropBox = path.join(root, 'drop-box');
        fs.mkdirSync(dropBox);
        const inBox = path.join(dropBox, 'stage');
        fs.mkdirSync(inBox, { mode: 0o700 });
        fs.chmodSync(inBox, 0o700);
        const boxStage = stageFactsOf(inBox);
        const inBox2 = path.join(dropBox, 'stage2');
        fs.mkdirSync(inBox2, { mode: 0o700 });
        fs.chmodSync(inBox2, 0o700);
        const boxStage2 = stageFactsOf(inBox2);
        fs.chmodSync(dropBox, 0o300);
        let boxDb;
        let boxTable;
        try {
            boxDb = await session.shellExport('exportDatabase', path.join(inBox, 'export'), undefined, 30000, boxStage);
            boxTable = await session.shellExport('exportTable', path.join(inBox2, 'export'), TABLE_ARGS, 30000, boxStage2);
        } finally {
            fs.chmodSync(dropBox, 0o700);
        }
        check(boxDb.content?.success === true && header(path.join(inBox, 'export')) === 'SQLite format 3'
            && boxTable.content?.success === true && fs.readFileSync(path.join(inBox2, 'export'), 'utf8').includes('payload-line'),
            'sidecar/export-stage/control-drop-box-folder-lands', JSON.stringify({ database: boxDb.content, table: boxTable.content }));

        // On macOS the sidecar names the staging folder by its identity (/.vol, which
        // APFS answers) and never by the path, so each arm's export lands in the
        // shell's folder wherever the attacker moved it. Elsewhere it goes by the path,
        // finds the folder there is not the shell's, and refuses. Either way nothing
        // reaches the attacker's folder or anything a link there names.
        const landed = (reply, moved, method) => {
            const file = path.join(moved, 'export');
            if (reply.content?.success !== true || entries(moved).join() !== 'export' || !namesFile(reply, file)) return false;
            return method === 'exportDatabase'
                ? header(file) === 'SQLite format 3'
                : fs.readFileSync(file, 'utf8').includes('payload-line');
        };
        const refused = (reply, moved) => reply.content?.success === false && entries(moved).length === 0;
        const asExpected = (reply, moved, method) => (byIdentity ? landed(reply, moved, method) : refused(reply, moved));
        const route = byIdentity ? 'lands in the shell\'s folder' : 'is refused';

        // Arm 1: the attacker's folder at the name, its export a link to a file
        // that does not exist yet in another folder.
        const a1 = staged('stage-arm1');
        const moved1 = moveAway(a1.dir);
        fs.mkdirSync(a1.dir);
        const target1 = path.join(victim, '.zshenv');
        fs.symlinkSync(target1, path.join(a1.dir, 'export'));
        const x1 = await session.shellExport('exportDatabase', path.join(a1.dir, 'export'), undefined, 30000, a1.stage);
        check(asExpected(x1, moved1, 'exportDatabase') && !fs.existsSync(target1),
            `sidecar/export-stage/arm1-a-link-in-a-swapped-folder-is-not-followed (${route})`,
            JSON.stringify({ reply: x1.content, createdThroughLink: fs.existsSync(target1), header: header(target1), inShells: entries(moved1) }));

        // Arm 2: a link to another folder at the name.
        for (const method of ['exportTable', 'exportDatabase']) {
            const a2 = staged(`stage-arm2-${method}`);
            const moved2 = moveAway(a2.dir);
            fs.symlinkSync(victim, a2.dir);
            const x2 = await session.shellExport(method, path.join(a2.dir, 'export'), method === 'exportTable' ? TABLE_ARGS : undefined, 30000, a2.stage);
            check(asExpected(x2, moved2, method) && !fs.existsSync(path.join(victim, 'export')),
                `sidecar/export-stage/arm2-a-link-to-another-folder-receives-nothing-${method} (${route})`,
                JSON.stringify({ reply: x2.content, inVictim: entries(victim), inShells: entries(moved2) }));
        }

        // Arm 3: the attacker's own empty folder, open to everyone.
        for (const method of ['exportDatabase', 'exportTable']) {
            const a3 = staged(`stage-arm3-${method}`);
            const moved3 = moveAway(a3.dir);
            fs.mkdirSync(a3.dir, { mode: 0o777 });
            fs.chmodSync(a3.dir, 0o777);
            const x3 = await session.shellExport(method, path.join(a3.dir, 'export'), method === 'exportTable' ? TABLE_ARGS : undefined, 30000, a3.stage);
            check(asExpected(x3, moved3, method) && entries(a3.dir).length === 0,
                `sidecar/export-stage/arm3-the-attackers-folder-receives-nothing-${method} (${route})`,
                JSON.stringify({ reply: x3.content, inAttackerFolder: entries(a3.dir), inShells: entries(moved3) }));
        }

        // Arm 4: dest's folder closed (000) by its owner when the sidecar looks the
        // staging folder up. On macOS that refuses the export rather than take the
        // path route, whose timing the owner would then control; elsewhere the path
        // route itself is refused. Nothing is written anywhere.
        const closedParent = path.join(root, 'closed-parent');
        fs.mkdirSync(closedParent);
        const a4 = path.join(closedParent, 'stage');
        fs.mkdirSync(a4, { mode: 0o700 });
        fs.chmodSync(a4, 0o700);
        const a4stage = stageFactsOf(a4);
        fs.chmodSync(closedParent, 0o000);
        let x4;
        try {
            x4 = await session.shellExport('exportDatabase', path.join(a4, 'export'), undefined, 30000, a4stage);
        } finally {
            fs.chmodSync(closedParent, 0o755);
        }
        check(x4.content?.success === false && entries(a4).length === 0
            && (!byIdentity || String(x4.content?.error?.message).includes('could not be reached by its identity')),
            'sidecar/export-stage/arm4-a-folder-closed-at-the-lookup-is-refused-not-taken-by-path',
            JSON.stringify({ reply: x4.content, inShells: entries(a4) }));

        // A frame with no stage is refused outright on Unix: the shell always sends one.
        const c4 = staged('stage-no-identity');
        const r4 = await session.shellExport('exportDatabase', path.join(c4.dir, 'export'), undefined, 30000, NO_STAGE);
        check(r4.content?.success === false && entries(c4.dir).length === 0,
            'sidecar/export-stage/a-frame-without-the-folders-identity-is-refused', JSON.stringify(r4.content));

        session.endStdin();
        check(await session.untilExit() === 0, 'sidecar/export-stage/clean-shutdown');
    } finally {
        if (session.exitCode === null) session.child.kill('SIGKILL');
    }
}
