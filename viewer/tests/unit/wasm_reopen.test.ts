import { describe, it, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Worker as NodeWorker } from 'node:worker_threads';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';
import { createDesktopHost } from '../../core/ui/modules/desktop-host.js';
import { FILE_IMAGE_CHANNEL } from '../../src/core/file-image';

// A WebAssembly reopen of an unchanged file (desktop-host.js keptImages): the bytes
// the shell's read handed the open, kept by its worker and handed back at a clean
// close, open anew when the shell says the file is still exactly what that read took
// (bridge.databaseUnchanged). The page and the worker run in two threads, as in the
// app; the bridge stands for the shell, keeping one window's generation records as
// lib.rs does (a read under its spelling, or a write).

const VIEWER = process.cwd();
const BUNDLE = path.resolve(VIEWER, '../viewer-dist/web/worker.js');
const SQL_JS = path.resolve(VIEWER, 'vendor/sql.js/sql-wasm.js');
const WASM = path.resolve(VIEWER, 'vendor/sql.js/sql-wasm.wasm');
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const BOOT = `
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const vm = require('node:vm');
const initSqlJs = require(workerData.sqlJs);
const wasmBinary = fs.readFileSync(workerData.wasm);
delete globalThis.fetch;
globalThis.self = globalThis;
globalThis.initSqlJs = (config) => initSqlJs({ ...config, wasmBinary });
globalThis.importScripts = () => {};
globalThis.postMessage = (message, transfer) => parentPort.postMessage(message, transfer);
parentPort.on('message', (data) => { globalThis.onmessage?.({ data }); });
vm.runInThisContext(fs.readFileSync(workerData.bundle, 'utf8'), { filename: 'worker.js' });
`;
const threads = new Set<NodeWorker>();
function threadWorker() {
    const thread = new NodeWorker(BOOT, { eval: true, workerData: { sqlJs: SQL_JS, wasm: WASM, bundle: BUNDLE } });
    threads.add(thread);
    const worker: any = {
        onmessage: null,
        onerror: null,
        postMessage(message: unknown, transfer?: Transferable[]) { thread.postMessage(message, transfer as any); },
        terminate() { threads.delete(thread); void thread.terminate(); }
    };
    thread.on('message', (data) => worker.onmessage?.({ data }));
    thread.on('error', (error) => worker.onerror?.(error));
    return worker;
}
after(async () => { await Promise.all([...threads].map(thread => thread.terminate())); });

async function imageOf(sql: string) {
    const SQL = await initSqlJs({ wasmBinary: new Uint8Array(readFileSync(WASM)).buffer });
    const db = new SQL.Database();
    db.exec(sql);
    const image = db.export();
    db.close();
    return image;
}
const SEED = "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1, 'a'), (2, 'b');";

/** The files on "disk", and one window's generation records, as the shell keeps them. */
function makeShell() {
    const files = new Map<string, { bytes: Uint8Array; generation: number }>();
    const records = new Map<string, { generation: number; readAs: string | null }>();
    const log = { reads: [] as string[], asks: [] as string[], saves: [] as string[] };
    const readOnly = new Set<string>();
    let generations = 0;
    const write = (filePath: string, bytes: Uint8Array) => { files.set(filePath, { bytes: bytes.slice(), generation: ++generations }); };
    const bridge: any = {
        loadSettings: async () => ({}), saveSettings: async () => {}, setTitle: async () => {},
        setUnsavedState: async () => {}, onMenu() {}, pickDatabase: async () => null,
        nativeAvailable: async () => false,
        readDatabaseBytes: async (filePath: string) => {
            log.reads.push(filePath);
            const file = files.get(filePath);
            if (!file) throw new Error(`ENOENT: ${filePath}`);
            records.set(filePath, { generation: file.generation, readAs: filePath });
            return file.bytes.slice();
        },
        databaseUnchanged: async (filePath: string) => {
            log.asks.push(filePath);
            const file = files.get(filePath);
            const record = records.get(filePath);
            return file !== undefined && record?.readAs === filePath && record.generation === file.generation;
        },
        databaseWritable: async (filePath: string) => !readOnly.has(filePath),
        saveDatabase: async (filePath: string, bytes: Uint8Array) => {
            if (readOnly.has(filePath)) throw 'ERR_FILE_READ_ONLY: "reopen-a.db" is read-only now, so it was not saved.';
            log.saves.push(filePath);
            write(filePath, bytes);
            records.set(filePath, { generation: files.get(filePath)!.generation, readAs: null });
        },
        saveDatabaseAs: async (_name: string, bytes: Uint8Array) => {
            if (readOnly.has('/tmp/reopen-as.db')) throw 'ERR_FILE_READ_ONLY: "reopen-as.db" is read-only, and nothing was written.';
            log.saves.push('/tmp/reopen-as.db');
            write('/tmp/reopen-as.db', bytes);
            records.set('/tmp/reopen-as.db', { generation: files.get('/tmp/reopen-as.db')!.generation, readAs: null });
            return '/tmp/reopen-as.db';
        }
    };
    return { files, records, readOnly, log, write, bridge };
}

async function makeHost(shell: ReturnType<typeof makeShell>, options: Record<string, unknown> = {}) {
    const host: any = createDesktopHost({
        bridge: shell.bridge, createWorker: threadWorker, confirmAction: async () => true,
        prepareSpareWorker: true, keepFileImages: true, ...options
    } as any);
    host.setWebviewMethods(new Proxy({}, { get: () => async () => ({ success: true }) }) as any);
    await host.start();
    const scalar = async (sql: string) => (await host.invoke('runQuery', [sql]))[0].rows[0][0];
    const active = () => host.listDatabases().find((entry: any) => entry.isActive);
    const close = async () => host.closeDatabase(active().dbId);
    return { host, scalar, active, close };
}

const A = '/tmp/reopen-a.db';

describe('a file the shell says this process cannot write', () => {
    const REASON = 'This database file cannot be written by this process, so it is open read-only.';
    const edit = (host: any, value: string) =>
        host.invoke('updateCellBatch', ['t', [{ rowId: 1, column: 'v', value }], 'Edit 1 cell', 1048576]);
    const access = async (host: any) => {
        const { isReadOnly } = await host.invoke('initialize', []);
        const save = await host.saveToDisk();
        return [isReadOnly, save.reason ?? 'saved', save.message];
    };

    it('opens read-only with the reason: it reads, refuses an edit, and a Save writes nothing', async () => {
        const shell = makeShell();
        shell.write(A, await imageOf(SEED));
        shell.readOnly.add(A);
        const { host } = await makeHost(shell);
        await host.openFromShellPath(A);
        assert.deepEqual(await access(host), [true, 'read-only', REASON]);
        await assert.rejects(edit(host, 'x'), /read-only/);
        const { rows } = await host.invoke('executeReadQuery', ['SELECT v FROM t WHERE id = 1', '[]']);
        assert.equal(rows[0][0], 'a');
        assert.equal(host.hasUnsavedChanges(), false);
        assert.deepEqual(shell.log.saves, []);
    });

    it('is asked again by a reopen that reads nothing, and by Refresh From Disk', async () => {
        const shell = makeShell();
        shell.write(A, await imageOf(SEED));
        const { host, close } = await makeHost(shell);
        await host.openFromShellPath(A);
        assert.equal((await access(host))[0], false);
        await close();
        // The Save read nothing back, so this open reads; the next one takes what it kept.
        await host.openFromShellPath(A);
        await close();
        const { length: read } = shell.log.reads;
        shell.readOnly.add(A);
        await host.openFromShellPath(A);
        assert.equal(shell.log.reads.length, read, 'the kept image, not the file');
        assert.deepEqual(await access(host), [true, 'read-only', REASON]);
        shell.readOnly.delete(A);
        await host.refreshFromDisk();
        await edit(host, 'writable again');
        assert.deepEqual((await access(host)).slice(0, 2), [false, 'saved']);
        shell.readOnly.add(A);
        await host.refreshFromDisk();
        assert.deepEqual(await access(host), [true, 'read-only', REASON]);
    });

    it('that became so after the open keeps the edits, and the Save says why in words', async () => {
        const shell = makeShell();
        shell.write(A, await imageOf(SEED));
        const { host, scalar } = await makeHost(shell);
        await host.openFromShellPath(A);
        await edit(host, 'kept');
        shell.readOnly.add(A);
        await assert.rejects(host.saveToDisk(), { message: '"reopen-a.db" is read-only now, so it was not saved.' });
        assert.equal(host.hasUnsavedChanges(), true);
        assert.equal(await scalar('SELECT v FROM t WHERE id = 1'), 'kept');
    });

    it('is not taken by a Save As, which says why in words and keeps the new database', async () => {
        const shell = makeShell();
        shell.readOnly.add('/tmp/reopen-as.db');
        const { host, active } = await makeHost(shell);
        const made = await host.invoke('runConsole', ["CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1, 'new')", {}]);
        assert.equal(made.error, undefined);
        await assert.rejects(host.saveToDisk(), { message: '"reopen-as.db" is read-only, and nothing was written.' });
        assert.equal(active().name, 'untitled.db');
        assert.equal(host.hasUnsavedChanges(), true);
        shell.readOnly.clear();
        assert.deepEqual(await host.saveToDisk(), { success: true, savedAs: 'reopen-as.db' });
    });

    it('still answers a read in the console, and names what it refuses', async () => {
        const shell = makeShell();
        shell.write(A, await imageOf(SEED));
        shell.readOnly.add(A);
        const { host } = await makeHost(shell);
        await host.openFromShellPath(A);
        const read = await host.invoke('runConsole', ['SELECT v FROM t ORDER BY id', {}]);
        assert.deepEqual(read.results[0].rows, [['a'], ['b']]);
        const write = await host.invoke('runConsole', ["UPDATE t SET v = 'x'", {}]);
        assert.match(write.error, /^statement 1: UPDATE is unavailable because the database is read-only/);
    });

    it('is asked while the read runs, not after it, and no answer leaves the database writable', async () => {
        const shell = makeShell();
        shell.write(A, await imageOf(SEED));
        const order: string[] = [];
        const { readDatabaseBytes } = shell.bridge;
        shell.bridge.readDatabaseBytes = async (filePath: string) => {
            await sleep(20);
            order.push('read answered');
            return readDatabaseBytes(filePath);
        };
        shell.bridge.databaseWritable = async () => { order.push('asked'); throw new Error('no answer'); };
        const { host } = await makeHost(shell);
        await host.openFromShellPath(A);
        assert.deepEqual(order, ['asked', 'read answered']);
        await edit(host, 'x');
        assert.deepEqual((await access(host)).slice(0, 2), [false, 'saved']);
    });
});

describe('a WebAssembly reopen of an unchanged file', () => {
    it('opens the image the clean close kept, in a new connection that holds nothing of the old one', async () => {
        const shell = makeShell();
        shell.write(A, await imageOf(SEED));
        const { host, scalar, close } = await makeHost(shell);
        await host.openFromShellPath(A);
        // The session leaves what a connection holds: an edit and its undo (the
        // engine's TEMP history), a TEMP table and a pragma from the console.
        await host.invoke('updateCellBatch', ['t', [{ rowId: 1, column: 'v', value: 'x' }], 'Edit 1 cell', 1048576]);
        await host.invoke('triggerUndo', []);
        for (const sql of ['CREATE TEMP TABLE session_scratch (x)', 'PRAGMA recursive_triggers = ON', 'PRAGMA foreign_keys = OFF']) {
            const run = await host.invoke('runConsole', [sql, {}]);
            assert.equal(run.error, undefined, run.error);
        }
        assert.ok(await scalar('SELECT count(*) FROM sqlite_temp_schema') > 0);
        assert.equal(host.hasUnsavedChanges(), false, 'clean after the undo');
        await close();
        await host.openFromShellPath(A);
        assert.deepEqual([shell.log.reads, shell.log.asks], [[A], [A]], 'asked, not read again');
        const probes = async () => ({
            rows: await scalar("SELECT group_concat(v) FROM (SELECT v FROM t ORDER BY id)"),
            temp: await scalar('SELECT count(*) FROM sqlite_temp_schema'),
            recursiveTriggers: await scalar('SELECT * FROM pragma_recursive_triggers'),
            foreignKeys: await scalar('SELECT * FROM pragma_foreign_keys'),
            undo: await host.invoke('triggerUndo', []),
            unsaved: host.hasUnsavedChanges()
        });
        const reopened = await probes();
        // The same probes on a fresh host that read the file.
        const freshShell = makeShell();
        freshShell.write(A, shell.files.get(A)!.bytes);
        const fresh = await makeHost(freshShell);
        await fresh.host.openFromShellPath(A);
        const scalarFresh = fresh.scalar;
        const opened = {
            rows: await scalarFresh("SELECT group_concat(v) FROM (SELECT v FROM t ORDER BY id)"),
            temp: await scalarFresh('SELECT count(*) FROM sqlite_temp_schema'),
            recursiveTriggers: await scalarFresh('SELECT * FROM pragma_recursive_triggers'),
            foreignKeys: await scalarFresh('SELECT * FROM pragma_foreign_keys'),
            undo: await fresh.host.invoke('triggerUndo', []),
            unsaved: fresh.host.hasUnsavedChanges()
        };
        assert.deepEqual(reopened, opened);
        assert.deepEqual(reopened, { rows: 'a,b', temp: 0, recursiveTriggers: 0, foreignKeys: 1, undo: { performed: false, reason: 'empty' }, unsaved: false });
        // And it keeps working: an edit saves to the file.
        await host.invoke('updateCellBatch', ['t', [{ rowId: 2, column: 'v', value: 'y' }], 'Edit 1 cell', 1048576]);
        await host.saveToDisk();
        assert.deepEqual(shell.log.saves, [A]);
    });

    it('stops a console run on the reopened database', async () => {
        const isolated = (globalThis as any).crossOriginIsolated;
        (globalThis as any).crossOriginIsolated = false;
        try {
            const shell = makeShell();
            shell.write(A, await imageOf(SEED));
            const { host, close } = await makeHost(shell);
            await host.openFromShellPath(A);
            await close();
            await host.openFromShellPath(A);
            assert.deepEqual(shell.log.reads, [A]);
            const running = host.invoke('runConsole', ['WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c) SELECT count(*) FROM c', {}]);
            for (let i = 0; i < 200 && host.consoleRunState().running !== true; i++) await sleep(5);
            await sleep(60);
            assert.equal((await host.stopConsoleRun(false)).outcome, 'stopped');
            assert.equal((await running).stopped, true);
        } finally {
            (globalThis as any).crossOriginIsolated = isolated;
        }
    });

    it('reads the file again when it changed between the close and the reopen', async () => {
        const shell = makeShell();
        shell.write(A, await imageOf(SEED));
        const { host, scalar, close } = await makeHost(shell);
        await host.openFromShellPath(A);
        await close();
        shell.write(A, await imageOf(SEED + " UPDATE t SET v = 'theirs' WHERE id = 1;"));
        await host.openFromShellPath(A);
        assert.deepEqual([shell.log.reads, shell.log.asks], [[A, A], [A]]);
        assert.equal(await scalar('SELECT v FROM t WHERE id = 1'), 'theirs');
    });

    it('after Refresh From Disk, keeps what the refresh read', async () => {
        const shell = makeShell();
        shell.write(A, await imageOf(SEED));
        const { host, scalar, close } = await makeHost(shell);
        await host.openFromShellPath(A);
        shell.write(A, await imageOf(SEED + " UPDATE t SET v = 'refreshed' WHERE id = 1;"));
        await host.refreshFromDisk();
        assert.equal(await scalar('SELECT v FROM t WHERE id = 1'), 'refreshed');
        await close();
        await host.openFromShellPath(A);
        assert.deepEqual([shell.log.reads, shell.log.asks], [[A, A], [A]], 'the refresh read, then the kept image');
        assert.equal(await scalar('SELECT v FROM t WHERE id = 1'), 'refreshed');
    });

    it('closed while Refresh From Disk reads, opens the file as it is now', async () => {
        const shell = makeShell();
        shell.write(A, await imageOf(SEED));
        const { host, scalar, close } = await makeHost(shell);
        await host.openFromShellPath(A);
        shell.write(A, await imageOf(SEED + " UPDATE t SET v = 'theirs' WHERE id = 1;"));
        const read = shell.bridge.readDatabaseBytes;
        let reads!: () => void;
        const reading = new Promise<void>(resolve => { reads = resolve; });
        let deliver!: () => void;
        const delivered = new Promise<void>(resolve => { deliver = resolve; });
        shell.bridge.readDatabaseBytes = async (filePath: string) => {
            const bytes = await read(filePath);
            reads();
            await delivered;
            return bytes;
        };
        const refresh = host.refreshFromDisk();
        await reading;
        await close();
        deliver();
        await assert.rejects(refresh, /is closed/);
        shell.bridge.readDatabaseBytes = read;
        await host.openFromShellPath(A);
        assert.equal(await scalar('SELECT v FROM t WHERE id = 1'), 'theirs');
    });

    it('after a Save, reads the saved file', async () => {
        const shell = makeShell();
        shell.write(A, await imageOf(SEED));
        const { host, scalar, close } = await makeHost(shell);
        await host.openFromShellPath(A);
        await host.invoke('updateCellBatch', ['t', [{ rowId: 1, column: 'v', value: 'saved' }], 'Edit 1 cell', 1048576]);
        await host.saveToDisk();
        await close();
        await host.openFromShellPath(A);
        assert.deepEqual(shell.log.reads, [A, A]);
        assert.equal(await scalar('SELECT v FROM t WHERE id = 1'), 'saved');
    });

    it('after a Save As, reads the file it wrote', async () => {
        const shell = makeShell();
        const AS = '/tmp/reopen-as.db';
        shell.write(AS, await imageOf(SEED));
        const { host, scalar, close } = await makeHost(shell);
        // Kept for the file first, then a Save As writes over it from the placeholder.
        await host.openFromShellPath(AS);
        await close();
        const made = await host.invoke('runConsole', ["CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1, 'as')", {}]);
        assert.equal(made.error, undefined, made.error);
        assert.equal((await host.saveToDisk()).success, true);
        await close();
        await host.openFromShellPath(AS);
        assert.deepEqual(shell.log.reads, [AS, AS], 'the Save As let the kept image go');
        assert.equal(await scalar('SELECT v FROM t WHERE id = 1'), 'as');
    });

    it('after a console COMMIT, a dirty close, or a close inside a transaction, reads the file', async () => {
        for (const [label, sql] of [
            ['a console COMMIT', "BEGIN; UPDATE t SET v = 'committed' WHERE id = 1; COMMIT"],
            ['an edit left unsaved', null],
            ['a transaction left open', 'BEGIN']
        ] as const) {
            const shell = makeShell();
            shell.write(A, await imageOf(SEED));
            const { host, scalar, close } = await makeHost(shell);
            await host.openFromShellPath(A);
            if (sql === null) {
                await host.invoke('updateCellBatch', ['t', [{ rowId: 1, column: 'v', value: 'unsaved' }], 'Edit 1 cell', 1048576]);
            } else {
                const run = await host.invoke('runConsole', [sql, {}]);
                assert.equal(run.error, undefined, run.error);
            }
            await close();
            await host.openFromShellPath(A);
            assert.deepEqual(shell.log.reads, [A, A], label);
            assert.equal(await scalar('SELECT v FROM t WHERE id = 1'), 'a', `${label}: the reopen shows the file`);
        }
    });

    it('reads every time without the option, or without the bridge method, or when the answer is a refusal', async () => {
        for (const [label, options, bridge] of [
            ['no keepFileImages', { keepFileImages: false }, {}],
            ['no databaseUnchanged', {}, { databaseUnchanged: undefined }],
            ['a refused answer', {}, { databaseUnchanged: async () => { throw new Error('ERR_DATABASE_HAS_JOURNAL: refused'); } }]
        ] as const) {
            const shell = makeShell();
            Object.assign(shell.bridge, bridge);
            shell.write(A, await imageOf(SEED));
            const { host, close } = await makeHost(shell, options);
            await host.openFromShellPath(A);
            await close();
            await host.openFromShellPath(A);
            assert.deepEqual(shell.log.reads, [A, A], label);
        }
        // A refusal the read makes too reaches the user as the read's.
        const shell = makeShell();
        shell.write(A, await imageOf(SEED));
        const { host, close } = await makeHost(shell);
        await host.openFromShellPath(A);
        await close();
        shell.bridge.databaseUnchanged = async () => { throw new Error('ERR_DATABASE_HAS_JOURNAL: a journal'); };
        shell.bridge.readDatabaseBytes = async () => { throw new Error('ERR_DATABASE_HAS_JOURNAL: a journal'); };
        await assert.rejects(host.openFromShellPath(A), { message: 'a journal', code: 'ERR_DATABASE_HAS_JOURNAL' });
    });
});

/** A worker that answers initializeDatabase and the file-image take, keeping what it was asked to keep. */
function imageWorker(sent: any[], { takeDelayMs = 0, unanswered = '' } = {}) {
    let kept: Uint8Array | null = null;
    const worker: any = {
        onmessage: null, onerror: null,
        postMessage(message: any) {
            sent.push(message);
            queueMicrotask(() => {
                if (message?.channel === FILE_IMAGE_CHANNEL) {
                    const image = message.op === 'take' ? kept : null;
                    kept = null;
                    const answer = () => worker.onmessage?.({ data: { channel: FILE_IMAGE_CHANNEL, image, inTransaction: false } });
                    if (message.op === 'take') {
                        if (takeDelayMs > 0) setTimeout(answer, takeDelayMs);
                        else answer();
                    }
                    return;
                }
                if (message?.channel !== 'rpc') return;
                const { messageId, targetMethod, payload } = message.content;
                if (targetMethod === unanswered) return;
                if (targetMethod === 'initializeDatabase') kept = payload[1]?.keepImage === true ? payload[1].content : null;
                const data = targetMethod === 'initializeDatabase' ? { isReadOnly: false, storage: 'memory' }
                    : targetMethod === 'runQuery' || targetMethod === 'executeReadQuery' ? [] : true;
                worker.onmessage?.({ data: { channel: 'rpc', content: { kind: 'response', messageId, success: true, data } } });
            });
        },
        terminate() {}
    };
    return worker;
}

function budgetHost(sizes: Record<string, number>, workerOptions: { takeDelayMs?: number; unanswered?: string } = {}) {
    const shell = makeShell();
    for (const [filePath, size] of Object.entries(sizes)) shell.write(filePath, new Uint8Array(size));
    const sent: any[] = [];
    const host: any = createDesktopHost({
        bridge: shell.bridge, createWorker: () => imageWorker(sent, workerOptions), confirmAction: async () => true, keepFileImages: true
    } as any);
    host.setWebviewMethods(new Proxy({}, { get: () => async () => ({ success: true }) }) as any);
    const close = async () => host.closeDatabase(host.listDatabases().find((entry: any) => entry.isActive).dbId);
    return { shell, host, sent, close };
}

const MIB = 1024 * 1024;

/**
 * A native bridge whose file has an FTS4 table the native engine cannot read
 * (desktop-host.js wasmOnlyTables): every open of it moves to the WebAssembly
 * engine, as an FTS3/FTS4 file does in the app.
 */
function ftsNativeBridge(shell: ReturnType<typeof makeShell>) {
    let ids = 0;
    const log = { opens: 0 };
    Object.assign(shell.bridge, {
        nativeAvailable: async () => true,
        nativeOpen: async (filePath: string) => { log.opens++; return { dbId: 'db_' + (ids++), boundPath: filePath }; },
        nativeClose: async () => {},
        nativeRpc: async (_dbId: string, envelopeJson: string) => {
            const { content: { messageId, targetMethod, payload } } = JSON.parse(envelopeJson);
            const reply = (success: boolean, data?: unknown, errorMessage?: string) => JSON.stringify({ channel: 'rpc', content: { kind: 'response', messageId, success, data, errorMessage } });
            if (targetMethod === 'initializeDatabase') return reply(true, { isReadOnly: false, storage: 'memory', moduleCandidates: 1 });
            if (targetMethod === 'executeReadQuery') {
                const sql = String(payload[0]);
                if (sql.includes("sql LIKE 'CREATE VIRTUAL TABLE%'")) return reply(true, { headers: ['name'], rows: [['docs']] });
                if (/^SELECT 1 FROM main\."docs"/.test(sql)) return reply(false, undefined, 'no such module: fts4');
                if (/pragma_journal_mode/.test(sql)) return reply(true, { headers: ['journal_mode'], rows: [['delete']] });
                return reply(true, { headers: ['1'], rows: [] });
            }
            return reply(true, null);
        }
    });
    return log;
}

describe('a close that waits', () => {
    const [B, C] = ['/tmp/reopen-b.db', '/tmp/reopen-c.db'];
    const idOf = (host: any, filePath: string) => host.listDatabases().find((entry: any) => entry.path === filePath).dbId;
    const activePath = (host: any) => host.listDatabases().find((entry: any) => entry.isActive)?.path;

    it('leaves active the database the user activated while the worker handed back its image', async () => {
        const { host } = budgetHost({ [A]: 1024, [B]: 1024, [C]: 1024 }, { takeDelayMs: 100 });
        await host.start();
        for (const filePath of [A, B, C]) await host.openFromShellPath(filePath);
        await host.setActiveDb(idOf(host, A));
        const closing = host.closeDatabase(idOf(host, A));
        await sleep(20);
        await host.setActiveDb(idOf(host, C));
        await closing;
        assert.equal(activePath(host), C);
        assert.deepEqual(host.listDatabases().map((entry: any) => entry.path), [B, C]);
    });

    it('leaves active the database the user activated while a sidecar closed', async () => {
        const shell = makeShell();
        let ids = 0;
        let release: () => void = () => {};
        let closes = 0;
        Object.assign(shell.bridge, {
            nativeAvailable: async () => true,
            nativeOpen: async (filePath: string) => ({ dbId: 'db_' + (ids++), boundPath: filePath }),
            nativeClose: async () => { closes++; await new Promise<void>((resolve) => { release = resolve; }); },
            nativeRpc: async (_dbId: string, envelopeJson: string) => {
                const { content: { messageId, targetMethod } } = JSON.parse(envelopeJson);
                const data = targetMethod === 'initializeDatabase' ? { isReadOnly: false, storage: 'memory', moduleCandidates: 0 } : null;
                return JSON.stringify({ channel: 'rpc', content: { kind: 'response', messageId, success: true, data } });
            }
        });
        const sent: any[] = [];
        const host: any = createDesktopHost({ bridge: shell.bridge, createWorker: () => imageWorker(sent), confirmAction: async () => true, keepFileImages: true } as any);
        host.setWebviewMethods(new Proxy({}, { get: () => async () => ({ success: true }) }) as any);
        await host.start();
        for (const filePath of [A, B, C]) await host.openFromShellPath(filePath);
        await host.setActiveDb(idOf(host, A));
        const closing = host.closeDatabase(idOf(host, A));
        for (let i = 0; i < 100 && closes === 0; i++) await sleep(1);
        await host.setActiveDb(idOf(host, C));
        release();
        await closing;
        assert.equal(activePath(host), C);
    });

    it('does not wait behind a call the worker is still answering, and keeps nothing then', async () => {
        const { shell, host, sent } = budgetHost({ [A]: 1024 }, { unanswered: 'fetchTableData' });
        await host.start();
        await host.openFromShellPath(A);
        const inFlight = host.invoke('fetchTableData', ['t', { columns: ['rowid'], limit: 1, offset: 0 }]).catch((error: Error) => error);
        const started = Date.now();
        await host.closeDatabase(idOf(host, A));
        assert.ok(Date.now() - started < 100, 'the close did not wait for the take');
        assert.equal(sent.some(m => m?.channel === FILE_IMAGE_CHANNEL && m.op === 'take'), false);
        assert.match(String(await inFlight), /was closed/);
        await host.openFromShellPath(A);
        assert.deepEqual([shell.log.reads.length, shell.log.asks.length], [2, 0]);
    });

    it('still activates another database when the closed one stayed active', async () => {
        const { host } = budgetHost({ [A]: 1024, [B]: 1024, [C]: 1024 }, { takeDelayMs: 50 });
        await host.start();
        for (const filePath of [A, B, C]) await host.openFromShellPath(filePath);
        await host.setActiveDb(idOf(host, A));
        await host.closeDatabase(idOf(host, A));
        assert.equal(activePath(host), B);
    });
});

describe('the images a window keeps', () => {
    it('serve the reopen of a file the native engine hands to WebAssembly (FTS3/FTS4)', async () => {
        const { shell, host, close } = budgetHost({ [A]: 1024 });
        const native = ftsNativeBridge(shell);
        await host.start();
        await host.openFromShellPath(A);
        assert.equal((await host.invoke('initialize', [])).engine, 'wasm');
        await close();
        await host.openFromShellPath(A);
        assert.equal((await host.invoke('initialize', [])).engine, 'wasm');
        assert.deepEqual([native.opens, shell.log.reads.length, shell.log.asks.length], [2, 1, 1], 'opened natively twice, read once');
    });

    it('keeps none past 64 MiB', async () => {
        const { shell, host, sent, close } = budgetHost({ [A]: 64 * MIB + 1 });
        await host.start();
        await host.openFromShellPath(A);
        const init = sent.filter(m => m?.content?.targetMethod === 'initializeDatabase').at(-1);
        assert.equal(init.content.payload[1].keepImage, undefined);
        await close();
        await host.openFromShellPath(A);
        assert.deepEqual([shell.log.reads.length, shell.log.asks.length], [2, 0]);
    });

    it('stays within 128 MiB for a window, letting the oldest closed image go first', async () => {
        const [B, C] = ['/tmp/reopen-b.db', '/tmp/reopen-c.db'];
        const { shell, host, close } = budgetHost({ [A]: 50 * MIB, [B]: 50 * MIB, [C]: 50 * MIB });
        await host.start();
        await host.openFromShellPath(A);
        await close();                       // kept: A
        await host.openFromShellPath(B);     // held: B, kept: A (100 MiB)
        await close();                       // kept: A, B
        await host.openFromShellPath(C);     // C needs the room A held
        await close();
        await host.openFromShellPath(B);
        await close();
        await host.openFromShellPath(A);
        assert.deepEqual(shell.log.reads, [A, B, C, A], 'B reopened from its image, A read again');
    });

    it('counts the opens in flight together against the budget', async () => {
        const [B, C] = ['/tmp/reopen-b.db', '/tmp/reopen-c.db'];
        const { host, sent } = budgetHost({ [A]: 50 * MIB, [B]: 50 * MIB, [C]: 50 * MIB });
        await host.start();
        // As a Finder multi-selection: three opens before any has answered.
        await Promise.all([A, B, C].map((filePath) => host.openFromShellPath(filePath)));
        const kept = sent.filter(m => m?.content?.targetMethod === 'initializeDatabase' && m.content.payload[1]?.keepImage === true);
        assert.equal(kept.length, 2, 'two 50 MiB images fit in 128 MiB, three do not');
    });

    it('lets a closed image go after five minutes', async () => {
        const { shell, host, close } = budgetHost({ [A]: 1024 });
        await host.start();
        await host.openFromShellPath(A);
        mock.timers.enable({ apis: ['setTimeout'] });
        try {
            await close();
            mock.timers.tick(5 * 60 * 1000);
        } finally {
            mock.timers.reset();
        }
        await host.openFromShellPath(A);
        assert.deepEqual([shell.log.reads.length, shell.log.asks.length], [2, 0]);
    });
});
