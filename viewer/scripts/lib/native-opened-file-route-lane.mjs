/**
 * What the sidecar opens itself while it opens the database, on the real binary
 * (native-host.js databaseOpenPath and createNativeEngine, opened-file.js
 * openNamedFile). The shipped sources are built with every file open the host
 * makes (tjs.open, tjs.readFile) reported on stderr; SQLite's own opens of the
 * database and its journals are not among them. The runtime names the
 * connection's file (tjs:sqlite mainFileIdentity, which the lane requires), so the
 * check opens nothing: the host's opens are exactly the folder its route pins, if
 * any, and never /dev/null or /dev/fd/N.
 *
 * The first write's folder flush (macOS, where volfs names the folder): SQLite
 * opens the folder of the journal it has just made by name, read-only. Every
 * open(2) and openat(2) of the sidecar is recorded (open-recorder.c, through
 * DYLD_INSERT_LIBRARIES). A runtime that holds the folder by its identity name
 * (pinFolderByIdentity) opens the database at the bound path, which SQLite keeps,
 * and SQLite opens it and its journal under the folder's identity name; a runtime
 * with mapFolderFlush alone opens the database inside the folder's identity name.
 * Either way the flush opens the bound folder by its path, never the identity
 * name. Any other runtime opens the bound path, as 0.4.1 did: nothing under
 * /.vol is opened at all. A refused hold takes mapFolderFlush's route; the
 * pinned runtime refuses none here, so a build whose pinFolderByIdentity throws
 * runs that route on it: the database and its journal are opened inside the
 * folder's identity name, and the flush opens the bound folder by its path.
 *
 * A refresh does not look the database's folder up again (macOS, the sidecar's
 * lookups of /.vol names reported on stderr): with pinFolderByIdentity or
 * mapFolderFlush, a second open in the same sidecar goes through the name the
 * first one found, and is still opened and checked: after the folder's name is
 * swapped for a link to another folder it reads the pinned folder's rows, with the
 * folder's path closed it is refused, a file put in the pinned file's place is
 * refused, and an open that failed makes the next one look the folder up again.
 * A lookup that found no folder (refused with EPERM, as the privacy layer refuses
 * one) is not kept either: that open takes the bound path, and the next one looks
 * again. Any other runtime looks nothing up.
 *
 * A stack trace reads no file (macOS, opens recorded the same way): the sidecar
 * opens its loader and its bytecode image once, to run them, and never the
 * bundle, and a statement that fails with an Error carrying frames opens none of
 * them again (plain-stack-traces.js).
 *
 * A runtime folder pin that pins nothing (pinFolder answering false) takes the next
 * route: a build whose pinFolder declines, run on any runtime and system (macOS
 * included, where the sidecar does not use the pin), opens the database
 * through its folder's identity where the system names folders so (which
 * PRAGMA database_list shows unless the runtime holds the folder by that name
 * and keeps the bound path: sidecarDatabaseName); the bound path elsewhere.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { buildDesktopNativeWorkerSource } from '../build.mjs';
import { SIDECAR_IMAGE, SIDECAR_LOADER, SIDECAR_SOURCE } from './native-image.mjs';
import {
    BUNDLE_PATH, namesFoldersByIdentity, pinnedFolderOf, runtimeHoldsFoldersByIdentity, runtimeMapsFolderFlushes,
    runtimePinsFolders, sidecarDatabaseName, sidecarOpensThroughFolderIdentity, startSidecar
} from './native-sidecar-lane.mjs';

const RECORDED = ['open', 'readFile'];
const OPEN_MARK = '[sqlx-host-open] ';
const DECLINE_MARK = '[sqlx-pin-folder] declined';
const PIN_FOLDER = "const pinFolder = !onMacOS && typeof tjsSqlite.pinFolder === 'function' ? tjsSqlite.pinFolder : null;";
const LOOKUP_MARK = '[sqlx-folder-lookup] ';
const FOLDER_LSTAT = 'lstat: (target) => tjs.lstat(target)';
const HOLD_BY_IDENTITY = "const pinFolderByIdentity = onMacOS && typeof tjsSqlite.pinFolderByIdentity === 'function'\n  ? tjsSqlite.pinFolderByIdentity\n  : null;";
const HOLD_REFUSED = 'the lane refuses the hold, as the runtime refuses one';
const HOLD_REFUSED_LOG = `[native-worker] the database's folder is not held by its identity name: ${HOLD_REFUSED}`;

/** The shipped sources with native-host.js passed through `transform`. */
function hostVariant(transform) {
    return {
        name: 'native-host-variant',
        setup(build) {
            build.onLoad({ filter: /core[\\/]native[\\/]native-host\.js$/ }, async (args) => (
                { contents: transform(await fs.promises.readFile(args.path, 'utf8')), loader: 'js' }
            ));
        }
    };
}

/** native-host.js with each of its file opens reported on stderr before it is made. */
function recordingHost(source) {
    let contents = source;
    for (const op of RECORDED) {
        const call = `tjs.${op}(`;
        if (!contents.includes(call)) throw new Error(`native-host.js no longer calls ${call}: the recorder needs updating`);
        contents = contents.split(call).join(`__sqlxRecorded_${op}(`);
    }
    const recorders = RECORDED.map((op) => `function __sqlxRecorded_${op}(target, ...rest) {
  console.error(${JSON.stringify(OPEN_MARK + op + ' ')} + JSON.stringify(String(target)));
  return tjs.${op}(target, ...rest);
}`).join('\n');
    return `${recorders}\n${contents}`;
}

/** native-host.js with a pinFolder that pins nothing and answers false, as the runtime's does on some volumes. */
function decliningPinHost(source) {
    if (source.split(PIN_FOLDER).length !== 2) throw new Error('native-host.js no longer takes pinFolder as the lane expects');
    return source.replace(PIN_FOLDER, () => `const pinFolder = () => { console.error(${JSON.stringify(DECLINE_MARK)}); return false; };`);
}

/**
 * native-host.js whose identity hold throws where the shipped one would hold, as
 * the runtime throws when it refuses a hold (another folder already held in the
 * process, say): holdFolderByIdentity logs it and the open takes the next route.
 */
function refusingHoldHost(source) {
    if (source.split(HOLD_BY_IDENTITY).length !== 2) throw new Error('native-host.js no longer takes pinFolderByIdentity as the lane expects');
    return source.replace(HOLD_BY_IDENTITY, () => `const pinFolderByIdentity = onMacOS && typeof tjsSqlite.pinFolderByIdentity === 'function'
  ? () => { throw new Error(${JSON.stringify(HOLD_REFUSED)}); }
  : null;`);
}

/** native-host.js with each lookup of a folder by its identity (a /.vol name) reported on stderr. */
function countingLookupHost(source) {
    if (source.split(FOLDER_LSTAT).length !== 2) throw new Error('native-host.js no longer hands opened-file.js tjs.lstat as the lane expects');
    return source.replace(FOLDER_LSTAT, () => `lstat: (target) => {
    if (String(target).startsWith('/.vol/')) console.error(${JSON.stringify(LOOKUP_MARK)} + String(target));
    return tjs.lstat(target);
  }`);
}

/** `countingLookupHost` whose first lookup of a /.vol name is refused with EPERM, as the privacy layer refuses one. */
function firstLookupRefusedHost(source) {
    if (source.split(FOLDER_LSTAT).length !== 2) throw new Error('native-host.js no longer hands opened-file.js tjs.lstat as the lane expects');
    return source.replace(FOLDER_LSTAT, () => `lstat: (target) => {
    if (String(target).startsWith('/.vol/')) {
      console.error(${JSON.stringify(LOOKUP_MARK)} + String(target));
      if (!globalThis.__sqlxLookupRefused) {
        globalThis.__sqlxLookupRefused = true;
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      }
    }
    return tjs.lstat(target);
  }`);
}

/** The folder the host opens to pin it, by its identity where the system names folders so. */
function pinnedFolderName(folder) {
    if (!namesFoldersByIdentity(folder)) return folder;
    return `/.vol/${pinnedFolderOf(path.join(folder, 'x.db')).replace(':', '/')}`;
}

export async function runOpenedFileRouteCase(binary, scratch, note) {
    if (process.platform === 'win32') return 0;
    let checks = 0;
    const check = (ok, label, detail) => { note(ok, label, detail); checks++; };
    const show = (value) => String(JSON.stringify(value)).slice(0, 400);
    const root = fs.realpathSync(fs.mkdtempSync(path.join(scratch, 'opened-file-route-')));
    const shipped = await buildDesktopNativeWorkerSource();
    check(shipped === fs.readFileSync(BUNDLE_PATH, 'utf8'), 'sidecar/opened-file-route/the-shipped-bundle-is-these-sources');
    const write = async (name, transform) => {
        const file = path.join(root, name);
        fs.writeFileSync(file, await buildDesktopNativeWorkerSource({ plugins: [hostVariant(transform)] }));
        return file;
    };
    const recording = await write('recording-host.js', recordingHost);
    // Every file open in the bundle is one of the recorders': nothing else reaches tjs's.
    const bundle = fs.readFileSync(recording, 'utf8');
    const calls = RECORDED.map((op) => bundle.split(`tjs.${op}(`).length - 1);
    check(calls.every((count) => count === 1), 'sidecar/opened-file-route/every-host-open-is-recorded', `calls per recorder: ${calls.join(', ')}`);
    const declining = await write('declining-pin-host.js', decliningPinHost);

    const pins = runtimePinsFolders(binary);
    const openOnce = async (script, label, mode) => {
        const folder = path.join(root, label);
        fs.mkdirSync(folder);
        const picked = path.join(folder, 'x.db');
        const db = new DatabaseSync(picked);
        db.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('PICKED');");
        db.close();
        const session = startSidecar(binary, picked, mode, { script });
        try {
            const init = await session.invoke('initializeDatabase', ['x.db', { path: picked, readOnlyMode: mode === 'ro', queryTimeout: 30000 }]);
            const read = await session.invoke('executeReadQuery', ["SELECT (SELECT v FROM t), (SELECT file FROM pragma_database_list WHERE name = 'main')"]);
            session.endStdin();
            const exit = await session.untilExit();
            const lines = session.stderr.split('\n');
            const opens = lines.filter((line) => line.startsWith(OPEN_MARK)).map((line) => line.slice(OPEN_MARK.length));
            return {
                folder, picked, init: init.content, row: read.content?.data?.rows?.[0] ?? null, exit, opens,
                declined: lines.includes(DECLINE_MARK), stderr: session.stderr
            };
        } finally {
            if (session.exitCode === null) session.child.kill('SIGKILL');
        }
    };

    for (const mode of ['rw', 'ro']) {
        const run = await openOnce(recording, `recorded-${mode}`, mode);
        const name = (what) => `sidecar/opened-file-route/${mode}/${what}`;
        check(run.init?.success === true && run.row?.[0] === 'PICKED', name('opens-the-picked-file'), show({ init: run.init, row: run.row }));
        check(run.exit === 0, name('clean-shutdown'), run.stderr.slice(-300));
        const deviceOpens = run.opens.filter((open) => /^\w+ "\/dev\/(null|fd)(\/|")/.test(open));
        // The route's own open, if it pins the folder; nothing for the check.
        const expected = pins ? [`open ${JSON.stringify(pinnedFolderName(run.folder))}`] : [];
        check(deviceOpens.length === 0 && JSON.stringify(run.opens) === JSON.stringify(expected),
            name('the-check-opens-nothing'), `opens ${show(run.opens)}, expected ${show(expected)}`);
    }

    // pinFolder answering false: the next route, by the folder's identity where it can.
    for (const mode of ['rw', 'ro']) {
        const run = await openOnce(declining, `declined-${mode}`, mode);
        const name = (what) => `sidecar/opened-file-route/pin-declined-${mode}/${what}`;
        const expected = sidecarDatabaseName(binary, run.picked);
        check(run.declined, name('the-pin-was-asked'), run.stderr.slice(-300));
        check(run.init?.success === true && run.row?.[0] === 'PICKED' && run.row?.[1] === expected,
            name('takes-the-next-route'), `${show({ init: run.init, row: run.row })}, expected the name ${expected}`);
        check(run.exit === 0, name('clean-shutdown'), run.stderr.slice(-300));
    }

    if (process.platform !== 'darwin') {
        console.log('  --   sidecar/stack-trace, sidecar/opened-file-route/first-write-flush: not run (opens are recorded on macOS)');
        return checks;
    }
    const recorder = path.join(root, 'open-recorder.dylib');
    execFileSync('cc', ['-dynamiclib', '-o', recorder, path.join(path.dirname(fileURLToPath(import.meta.url)), 'open-recorder.c')]);
    const recordedOpens = (record) => fs.readFileSync(record, 'utf8').split('\n').filter(Boolean).map((line) => {
        const [call, flags, ...rest] = line.split(' ');
        return { call, flags: Number(flags), path: rest.join(' ') };
    });

    // A stack trace reads no file: the sidecar opens its loader and its bytecode
    // image once, to run them, and never the bundle (the image is what runs), and a
    // statement that fails with an Error carrying frames opens none of them again
    // (plain-stack-traces.js; the runtime's own formatter reads the script for a
    // source map at the first stack).
    {
        const folder = path.join(root, 'stack');
        fs.mkdirSync(folder);
        const picked = path.join(folder, 'x.db');
        const seed = new DatabaseSync(picked);
        seed.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('PICKED');");
        seed.close();
        const record = path.join(root, 'stack-opens.txt');
        const session = startSidecar(binary, picked, 'rw', { env: { ...process.env, DYLD_INSERT_LIBRARIES: recorder, SQLX_OPEN_RECORD: record } });
        try {
            const init = await session.invoke('initializeDatabase', ['x.db', { path: picked, readOnlyMode: false, queryTimeout: 30000 }]);
            const failed = await session.invoke('runConsole', ['SELEC 1', {}]);
            session.endStdin();
            const exit = await session.untilExit();
            const opensOf = (name) => recordedOpens(record).filter((open) => path.basename(open.path) === name);
            const runOpens = { [SIDECAR_LOADER]: opensOf(SIDECAR_LOADER), [SIDECAR_IMAGE]: opensOf(SIDECAR_IMAGE), [SIDECAR_SOURCE]: opensOf(SIDECAR_SOURCE) };
            const answer = JSON.stringify(failed.content ?? null);
            check(init.content?.success === true && answer.includes('near \\"SELEC\\": syntax error') && exit === 0,
                'sidecar/stack-trace/the-failed-statement-is-answered', show({ init: init.content, failed: failed.content, exit }));
            check(runOpens[SIDECAR_LOADER].length === 1 && runOpens[SIDECAR_IMAGE].length === 1 && runOpens[SIDECAR_SOURCE].length === 0,
                'sidecar/stack-trace/a-stack-reads-no-file', `opens: ${show(runOpens)}`);
        } finally {
            if (session.exitCode === null) session.child.kill('SIGKILL');
        }
    }

    // A refresh looks the database's folder up once (native-host.js
    // folderIdentityLookup); every open still runs and is checked.
    {
        const counting = await write('counting-lookup-host.js', countingLookupHost);
        const parent = path.join(root, 'lookup');
        const folder = path.join(parent, 'picked');
        const away = `${folder}.away`;
        const otherFolder = path.join(parent, 'other');
        fs.mkdirSync(folder, { recursive: true });
        fs.mkdirSync(otherFolder);
        const picked = path.join(folder, 'x.db');
        for (const [file, value] of [[picked, 'PICKED'], [path.join(otherFolder, 'x.db'), 'OTHER']]) {
            const db = new DatabaseSync(file);
            db.exec(`PRAGMA journal_mode = DELETE; CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('${value}');`);
            db.close();
        }
        const otherFiles = () => fs.readdirSync(otherFolder).sort().join(',');
        const otherBefore = otherFiles();
        const session = startSidecar(binary, picked, 'rw', { script: counting });
        const lookups = () => session.stderr.split(LOOKUP_MARK).length - 1;
        const open = async () => (await session.invoke('initializeDatabase', ['x.db', { path: picked, readOnlyMode: false, queryTimeout: 30000 }])).content;
        const rows = async () => ((await session.invoke('executeReadQuery', ['SELECT v FROM t'])).content?.data?.rows ?? []).map((row) => row[0]).join('|');
        const name = (what) => `sidecar/opened-file-route/folder-lookup/${what}`;
        let swapped = false;
        let closed = false;
        try {
            const first = await open();
            const second = await open();
            const read = await rows();
            const both = { first, second, read, lookups: lookups() };
            if (!sidecarOpensThroughFolderIdentity(binary, folder)) {
                check(first?.success === true && second?.success === true && read === 'PICKED' && lookups() === 0,
                    name('without-mapfolderflush-nothing-is-looked-up'), show(both));
            } else {
                check(first?.success === true && second?.success === true && read === 'PICKED' && lookups() === 1,
                    name('a-refresh-looks-the-folder-up-once'), show(both));
                fs.renameSync(folder, away);
                fs.symlinkSync(otherFolder, folder);
                swapped = true;
                const third = await open();
                const during = await rows();
                fs.unlinkSync(folder);
                fs.renameSync(away, folder);
                swapped = false;
                check(third?.success === true && during === 'PICKED' && otherFiles() === otherBefore && lookups() === 1,
                    name('a-refresh-after-the-folder-is-swapped-for-a-link-reads-the-pinned-folder'),
                    show({ third, during, other: otherFiles(), lookups: lookups() }));
                fs.chmodSync(parent, 0o000);
                closed = true;
                const refused = await open();
                fs.chmodSync(parent, 0o755);
                closed = false;
                check(refused?.success === false, name('a-refresh-under-a-closed-folder-path-is-refused'), show(refused));
                const reopened = await open();
                check(reopened?.success === true && await rows() === 'PICKED' && lookups() === 2,
                    name('an-open-after-a-failed-one-looks-the-folder-up-again'), show({ reopened, lookups: lookups() }));
                const other = new DatabaseSync(path.join(folder, 'y.db'));
                other.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('REPLACED');");
                other.close();
                fs.renameSync(path.join(folder, 'y.db'), picked);
                const replaced = await open();
                check(replaced?.success === false && /^ERR_NATIVE_FILE_CHANGED: /.test(replaced?.errorMessage ?? ''),
                    name('a-refresh-of-a-file-put-in-the-pinned-files-place-is-refused'), show(replaced));
            }
            session.endStdin();
            check(await session.untilExit() === 0, name('clean-shutdown'), session.stderr.slice(-300));
        } finally {
            if (closed) fs.chmodSync(parent, 0o755);
            if (swapped) {
                fs.unlinkSync(folder);
                fs.renameSync(away, folder);
            }
            if (session.exitCode === null) session.child.kill('SIGKILL');
        }
    }

    // A lookup that found no folder (refused with EPERM, as the privacy layer refuses
    // one) is not kept: that open takes the bound path, and the next one looks again
    // and goes through the folder's identity name, which is then kept. Where the
    // runtime holds the folder by that name, SQLite keeps the bound path as the name
    // on every open (sidecarDatabaseName), and the lookups tell the routes apart.
    {
        const refusing = await write('first-lookup-refused-host.js', firstLookupRefusedHost);
        const folder = path.join(root, 'lookup-refused');
        fs.mkdirSync(folder);
        const picked = path.join(folder, 'x.db');
        const db = new DatabaseSync(picked);
        db.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('PICKED');");
        db.close();
        if (sidecarOpensThroughFolderIdentity(binary, folder)) {
            const session = startSidecar(binary, picked, 'rw', { script: refusing });
            const lookups = () => session.stderr.split(LOOKUP_MARK).length - 1;
            const openOnceMore = async () => {
                const init = await session.invoke('initializeDatabase', ['x.db', { path: picked, readOnlyMode: false, queryTimeout: 30000 }]);
                const read = await session.invoke('executeReadQuery', ["SELECT (SELECT v FROM t), (SELECT file FROM pragma_database_list WHERE name = 'main')"]);
                return { ok: init.content?.success === true, row: read.content?.data?.rows?.[0] ?? null, lookups: lookups() };
            };
            const name = (what) => `sidecar/opened-file-route/folder-lookup/${what}`;
            try {
                const byIdentity = sidecarDatabaseName(binary, picked);
                const first = await openOnceMore();
                const second = await openOnceMore();
                const third = await openOnceMore();
                check(first.ok && first.row?.[0] === 'PICKED' && first.row?.[1] === picked && first.lookups === 1
                    && second.ok && second.row?.[0] === 'PICKED' && second.row?.[1] === byIdentity && second.lookups === 2
                    && third.ok && third.row?.[1] === byIdentity && third.lookups === 2,
                    name('a-lookup-that-found-no-folder-is-not-kept'), show({ first, second, third, byIdentity }));
                session.endStdin();
                check(await session.untilExit() === 0, name('clean-shutdown-after-a-lookup-that-found-no-folder'), session.stderr.slice(-300));
            } finally {
                if (session.exitCode === null) session.child.kill('SIGKILL');
            }
        }
    }

    // The first write's folder flush, by which name (macOS, where volfs names the folder).
    const flushFolder = path.join(root, 'flush');
    fs.mkdirSync(flushFolder);
    if (!namesFoldersByIdentity(flushFolder)) {
        console.log('  --   sidecar/opened-file-route/first-write-flush: not run (no folder named by its identity here)');
        return checks;
    }
    const flushPicked = path.join(flushFolder, 'x.db');
    const seed = new DatabaseSync(flushPicked);
    seed.exec("PRAGMA journal_mode = DELETE; CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('PICKED');");
    seed.close();
    const record = path.join(root, 'opens.txt');
    const session = startSidecar(binary, flushPicked, 'rw', { env: { ...process.env, DYLD_INSERT_LIBRARIES: recorder, SQLX_OPEN_RECORD: record } });
    try {
        const init = await session.invoke('initializeDatabase', ['x.db', { path: flushPicked, readOnlyMode: false, queryTimeout: 30000 }]);
        const named = await session.invoke('executeReadQuery', ["SELECT file FROM pragma_database_list WHERE name = 'main'"]);
        const write = await session.invoke('runConsole', ["INSERT INTO t VALUES ('W')", {}]);
        session.endStdin();
        const exit = await session.untilExit();
        const name = (what) => `sidecar/opened-file-route/first-write-flush/${what}`;
        const onDisk = new DatabaseSync(flushPicked, { readOnly: true });
        const rows = onDisk.prepare('SELECT count(*) AS n FROM t').get().n;
        onDisk.close();
        check(init.content?.success === true && write.content?.success === true && rows === 2 && exit === 0,
            name('the-write-is-committed'), show({ init: init.content, write: write.content, rows, exit }));
        const opens = recordedOpens(record);
        const byIdentity = pinnedFolderName(flushFolder);
        // O_ACCMODE (3): Node's fs.constants has no O_ACCMODE.
        const readOnly = (open) => (open.flags & 3) === fs.constants.O_RDONLY;
        const ofFolderByPath = opens.filter((open) => open.path === flushFolder);
        const underVol = opens.filter((open) => open.path.startsWith('/.vol/'));
        const recorded = `folder by path: ${show(ofFolderByPath)}; under /.vol: ${show(underVol)}`;
        const openedAs = named.content?.data?.rows?.[0]?.[0];
        check(ofFolderByPath.length > 0 && ofFolderByPath.every(readOnly), name('opens-the-bound-folder-by-its-path'), recorded);
        if (runtimeHoldsFoldersByIdentity(binary)) {
            // The name is the bound path; SQLite opens the database and its journal
            // under the folder's identity name, never the bound names, and never the
            // folder itself there.
            const ofBoundNames = opens.filter((open) => open.path.startsWith(`${flushPicked}`));
            const underVolNames = underVol.map((open) => open.path);
            check(openedAs === flushPicked && underVolNames.includes(`${byIdentity}/x.db`)
                && underVolNames.includes(`${byIdentity}/x.db-journal`) && !underVolNames.includes(byIdentity) && ofBoundNames.length === 0,
                name('the-folder-is-held-by-its-identity-and-the-flush-is-not'),
                `opened as ${openedAs}; ${recorded}; by the bound names: ${show(ofBoundNames)}`);
        } else if (sidecarOpensThroughFolderIdentity(binary, flushFolder)) {
            check(openedAs === `${byIdentity}/x.db` && !underVol.some((open) => open.path === byIdentity),
                name('the-database-is-opened-through-its-folder-identity-and-the-flush-is-not'), `opened as ${openedAs}; ${recorded}`);
        } else {
            // Without mapFolderFlush: the bound path, as 0.4.1.
            check(openedAs === flushPicked && underVol.length === 0,
                name('without-mapfolderflush-the-bound-path-and-nothing-under-vol'), `opened as ${openedAs}; ${recorded}`);
        }
    } finally {
        if (session.exitCode === null) session.child.kill('SIGKILL');
    }

    // A refused hold (native-host.js holdFolderByIdentity, which logs it) takes
    // mapFolderFlush's route. The pinned runtime holds every folder volfs names, so
    // that route runs here only with the refusal forced: a build whose
    // pinFolderByIdentity throws, as the runtime's refusals do. The database is
    // opened inside the folder's identity name and its journal there; the flush of
    // the journal's folder opens the bound folder by its path, read-only, never the
    // identity name.
    if (!runtimeHoldsFoldersByIdentity(binary) || !runtimeMapsFolderFlushes(binary)) {
        console.log('  --   sidecar/opened-file-route/first-write-flush/hold-refused: not run (the runtime lacks pinFolderByIdentity or mapFolderFlush)');
        return checks;
    }
    const refusing = await write('refusing-hold-host.js', refusingHoldHost);
    const refusedFolder = path.join(root, 'flush-hold-refused');
    fs.mkdirSync(refusedFolder);
    const refusedPicked = path.join(refusedFolder, 'x.db');
    const refusedSeed = new DatabaseSync(refusedPicked);
    refusedSeed.exec("PRAGMA journal_mode = DELETE; CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('PICKED');");
    refusedSeed.close();
    const refusedRecord = path.join(root, 'hold-refused-opens.txt');
    const refused = startSidecar(binary, refusedPicked, 'rw', {
        script: refusing,
        env: { ...process.env, DYLD_INSERT_LIBRARIES: recorder, SQLX_OPEN_RECORD: refusedRecord }
    });
    try {
        const init = await refused.invoke('initializeDatabase', ['x.db', { path: refusedPicked, readOnlyMode: false, queryTimeout: 30000 }]);
        const named = await refused.invoke('executeReadQuery', ["SELECT file FROM pragma_database_list WHERE name = 'main'"]);
        const written = await refused.invoke('runConsole', ["INSERT INTO t VALUES ('W')", {}]);
        refused.endStdin();
        const exit = await refused.untilExit();
        const name = (what) => `sidecar/opened-file-route/first-write-flush/hold-refused/${what}`;
        check(refused.stderr.split('\n').includes(HOLD_REFUSED_LOG), name('the-hold-is-refused-and-logged'), refused.stderr.slice(-300));
        const onDisk = new DatabaseSync(refusedPicked, { readOnly: true });
        const rows = onDisk.prepare('SELECT count(*) AS n FROM t').get().n;
        onDisk.close();
        check(init.content?.success === true && written.content?.success === true && rows === 2 && exit === 0,
            name('the-write-is-committed'), show({ init: init.content, write: written.content, rows, exit }));
        const opens = recordedOpens(refusedRecord);
        const byIdentity = pinnedFolderName(refusedFolder);
        const readOnly = (open) => (open.flags & 3) === fs.constants.O_RDONLY;
        const ofFolderByPath = opens.filter((open) => open.path === refusedFolder);
        const underVol = opens.filter((open) => open.path.startsWith('/.vol/')).map((open) => open.path);
        const ofBoundNames = opens.filter((open) => open.path.startsWith(refusedPicked)).map((open) => open.path);
        const recorded = `folder by path: ${show(ofFolderByPath)}; under /.vol: ${show(underVol)}; by the bound names: ${show(ofBoundNames)}`;
        const openedAs = named.content?.data?.rows?.[0]?.[0];
        check(openedAs === `${byIdentity}/x.db` && underVol.includes(`${byIdentity}/x.db`)
            && underVol.includes(`${byIdentity}/x.db-journal`) && ofBoundNames.length === 0,
            name('the-database-and-its-journal-are-opened-inside-the-folders-identity-name'), `opened as ${openedAs}; ${recorded}`);
        check(ofFolderByPath.length > 0 && ofFolderByPath.every(readOnly) && !underVol.includes(byIdentity),
            name('the-flush-opens-the-bound-folder-by-its-path'), recorded);
    } finally {
        if (refused.exitCode === null) refused.child.kill('SIGKILL');
    }
    return checks;
}
