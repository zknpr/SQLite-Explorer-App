import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Worker as NodeWorker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';
import { createDesktopHost } from '../../core/ui/modules/desktop-host.js';

// The FTS3/FTS4 handover (desktop-host.js wasmEntryForMissingModules): with the
// native engine available, a file with a table native cannot read is opened
// natively, checked, and moved to the WebAssembly engine, which in the shipped
// app is how a database reaches WebAssembly. Its worker is taken as the
// WebAssembly branch of an open takes one: the clean boot placeholder's, else
// the spare, else one of its own.

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const FTS = new Set(['/tmp/handover-a.db', '/tmp/handover-b.db', '/tmp/handover-bad.db']);

/**
 * The native side: every file opens; the FTS ones have a table the native engine
 * cannot read. /tmp/link is a link to /tmp, which the bound path resolves.
 */
function nativeMembers(log: string[]) {
    let ids = 0;
    const paths = new Map<string, string>();
    return {
        nativeAvailable: async () => true,
        nativeOpen: async (requested: string) => {
            const filePath = requested.replace('/tmp/link/', '/tmp/');
            const dbId = 'db_' + (ids++);
            paths.set(dbId, filePath);
            log.push('native open ' + filePath);
            return { dbId, boundPath: filePath };
        },
        nativeClose: async (dbId: string) => { log.push('native close ' + paths.get(dbId)); },
        nativeRpc: async (dbId: string, envelopeJson: string) => {
            const { content: { messageId, targetMethod, payload } } = JSON.parse(envelopeJson);
            const fts = FTS.has(paths.get(dbId)!);
            const reply = (success: boolean, data?: unknown, errorMessage?: string) => JSON.stringify({ channel: 'rpc', content: { kind: 'response', messageId, success, data, errorMessage } });
            if (targetMethod === 'initializeDatabase') return reply(true, { isReadOnly: false, storage: 'memory', moduleCandidates: fts ? 1 : 0 });
            if (targetMethod === 'executeReadQuery') {
                const sql = String(payload[0]);
                if (sql.includes("sql LIKE 'CREATE VIRTUAL TABLE%'")) return reply(true, { headers: ['name'], rows: fts ? [['docs']] : [] });
                if (/^SELECT 1 FROM main\."docs"/.test(sql)) return reply(false, undefined, 'no such module: fts4');
                if (/pragma_journal_mode/.test(sql)) return reply(true, { headers: ['journal_mode'], rows: [['delete']] });
                return reply(true, { headers: ['1'], rows: [] });
            }
            return reply(true, null);
        }
    };
}

/** Fake sql.js workers, numbered in the order they are made; each logs the opens it is sent. */
function fakeWorkers(log: string[], { failInit = '', whileOpening = async (_name: string) => {} } = {}) {
    const made: any[] = [];
    const createWorker = () => {
        const index = made.length;
        const worker: any = {
            index, terminated: false, onmessage: null, onerror: null,
            postMessage(message: any) {
                if (message?.channel !== 'rpc') return;
                const { messageId, targetMethod, payload } = message.content;
                if (targetMethod === 'initializeDatabase') log.push(`worker ${index} opens ${payload[0]}`);
                const ready = targetMethod === 'initializeDatabase' ? whileOpening(payload[0]) : Promise.resolve();
                void ready.then(() => {
                    if (worker.terminated) return;
                    const fails = targetMethod === 'initializeDatabase' && failInit && payload[0] === failInit;
                    const data = targetMethod === 'initializeDatabase' ? { isReadOnly: false, storage: 'memory' }
                        : targetMethod === 'executeReadQuery' ? { headers: ['1'], rows: [] } : [];
                    worker.onmessage?.({ data: { channel: 'rpc', content: fails
                        ? { kind: 'response', messageId, success: false, errorMessage: 'file is not a database' }
                        : { kind: 'response', messageId, success: true, data } } });
                });
            },
            terminate() { worker.terminated = true; log.push(`worker ${index} ends`); }
        };
        made.push(worker);
        log.push(`worker ${index} made`);
        return worker;
    };
    return { made, createWorker };
}

function handoverHost(options: Record<string, unknown> = {}, workerOptions: { failInit?: string; whileOpening?: (name: string) => Promise<void> } = {}) {
    const log: string[] = [];
    const { made, createWorker } = fakeWorkers(log, workerOptions);
    const bridge: any = {
        loadSettings: async () => ({}), saveSettings: async () => {}, setTitle: async () => {},
        setUnsavedState: async () => {}, onMenu() {}, pickDatabase: async () => null,
        readDatabaseBytes: async (filePath: string) => { log.push('read ' + filePath); return new Uint8Array([1, 2, 3]); },
        ...nativeMembers(log)
    };
    const host: any = createDesktopHost({ bridge, createWorker, confirmAction: async () => true, ...options } as any);
    host.setWebviewMethods(new Proxy({}, { get: () => async () => ({ success: true }) }) as any);
    const engines = () => host.listDatabases().map((entry: any) => [entry.name, entry.engine]);
    return { host, log, made, engines, bridge };
}

describe('the FTS3/FTS4 handover to WebAssembly', () => {
    it('opens in the clean boot placeholder\'s worker, and closes native only once it has', async () => {
        const { host, log, made, engines } = handoverHost();
        await host.start();
        await host.openFromShellPath('/tmp/handover-a.db');
        assert.deepEqual(engines(), [['handover-a.db', 'wasm']]);
        assert.equal(made.length, 1, 'the placeholder\'s worker, and no other');
        assert.ok(log.includes('worker 0 opens handover-a.db'), log.join('\n'));
        assert.ok(log.indexOf('worker 0 opens handover-a.db') < log.indexOf('native close /tmp/handover-a.db'), log.join('\n'));
    });

    it('opens beside another database in the spare, and a new spare starts', async () => {
        const { host, log, made, engines } = handoverHost({ prepareSpareWorker: true });
        await host.start();
        await host.openFromShellPath('/tmp/handover-a.db');   // the placeholder's worker 0; spare 1 after it
        assert.equal(made.length, 2);
        await host.openFromShellPath('/tmp/handover-b.db');   // the spare; spare 2 after it
        assert.ok(log.includes('worker 1 opens handover-b.db'), log.join('\n'));
        assert.equal(made.length, 3);
        assert.deepEqual(engines(), [['handover-a.db', 'wasm'], ['handover-b.db', 'wasm']]);
    });

    it('beside a native database, with no placeholder or spare, starts a worker of its own before the read', async () => {
        const { host, log, made, engines } = handoverHost({ prepareSpareWorker: true });
        await host.start();
        await host.openFromShellPath('/tmp/plain.db');        // native: replaces the placeholder
        await host.openFromShellPath('/tmp/handover-a.db');
        assert.deepEqual(engines(), [['plain.db', 'native'], ['handover-a.db', 'wasm']]);
        assert.ok(log.indexOf('worker 1 made') < log.indexOf('read /tmp/handover-a.db'), log.join('\n'));
        assert.ok(log.includes('worker 1 opens handover-a.db'), log.join('\n'));
    });

    it('is found again under another spelling of its path, also after a reload', async () => {
        const { host, engines } = handoverHost();
        await host.start();
        await host.openFromShellPath('/tmp/link/handover-a.db');
        const opened = host.activeDatabaseId();
        await host.openFromShellPath('/tmp/plain.db');
        await host.openFromShellPath('/tmp/handover-a.db');
        assert.deepEqual(engines(), [['handover-a.db', 'wasm'], ['plain.db', 'native']]);
        assert.equal(host.activeDatabaseId(), opened);
        await host.refreshFromDisk();
        await host.openFromShellPath('/tmp/plain.db');
        await host.openFromShellPath('/tmp/handover-a.db');
        assert.deepEqual(engines(), [['handover-a.db', 'wasm'], ['plain.db', 'native']]);
    });

    it('is chosen by Refresh From Disk when another program added such a table, native kept where WebAssembly cannot open it', async () => {
        for (const [name, engine] of [['later.db', 'wasm'], ['later-bad.db', 'native']]) {
            const { host, log, engines } = handoverHost({}, { failInit: 'later-bad.db' });
            await host.start();
            await host.openFromShellPath('/tmp/' + name);
            const opened = host.activeDatabaseId();
            await host.refreshFromDisk();
            assert.deepEqual(engines(), [[name, 'native']]);
            FTS.add('/tmp/' + name);
            await host.refreshFromDisk();
            FTS.delete('/tmp/' + name);
            assert.deepEqual(engines(), [[name, engine]]);
            assert.equal(host.activeDatabaseId(), opened);
            const { connected, reloadRequiredReason } = await host.invoke('initialize', []);
            assert.deepEqual([connected, reloadRequiredReason], [true, undefined]);
            await host.invoke('fetchSchema', []);
            const left = log.filter(line => line.startsWith('native open')).length - log.filter(line => line.startsWith('native close')).length;
            assert.equal(left, engine === 'native' ? 1 : 0, log.join('\n'));
        }
    });

    it('leaves no engine behind when the database is closed during it', async () => {
        for (const during of ['the read', 'the open in the worker']) {
            let close = async () => {};
            const { host, log, made, engines, bridge } = handoverHost({}, { whileOpening: async name => { if (name === 'later.db' && during === 'the open in the worker') await close(); } });
            await host.start();
            await host.openFromShellPath('/tmp/later.db');
            const dbId = host.activeDatabaseId();
            await host.openFromShellPath('/tmp/other.db');
            await host.setActiveDb(dbId);
            close = () => host.closeDatabase(dbId);
            const { readDatabaseBytes } = bridge;
            if (during === 'the read') bridge.readDatabaseBytes = async (filePath: string) => { await close(); return readDatabaseBytes(filePath); };
            FTS.add('/tmp/later.db');
            await assert.rejects(host.refreshFromDisk(), /"later\.db" (is|was) closed/).finally(() => FTS.delete('/tmp/later.db'));
            assert.deepEqual(engines(), [['other.db', 'native']], during);
            const count = (start: string) => log.filter(line => line.startsWith(start)).length;
            assert.equal(count('native open /tmp/later.db') - count('native close /tmp/later.db'), 0, during);
            assert.equal(made.filter(worker => !worker.terminated).length, 0, during);
        }
    });

    it('that leaves a refreshed database on neither engine keeps its tab, to reload', async () => {
        const { host, engines, bridge } = handoverHost({}, { failInit: 'later-bad.db' });
        await host.start();
        await host.openFromShellPath('/tmp/later-bad.db');
        FTS.add('/tmp/later-bad.db');
        const { nativeOpen } = bridge;
        bridge.nativeOpen = async () => { throw new Error('ERR_NATIVE_SPAWN_FAILED: no more processes'); };
        await assert.rejects(host.refreshFromDisk(), /file is not a database/);
        assert.deepEqual(engines().map(([name]: string[]) => name), ['later-bad.db']);
        assert.match((await host.invoke('initialize', [])).reloadRequiredReason, /file is not a database/);
        FTS.delete('/tmp/later-bad.db');
        bridge.nativeOpen = nativeOpen;
        await host.refreshFromDisk();
        assert.deepEqual(engines(), [['later-bad.db', 'native']]);
        assert.equal((await host.invoke('initialize', [])).reloadRequiredReason, undefined);
    });

    it('is what a change to WAL mode is asked about: only such a database would lose tables here', async () => {
        const { host } = handoverHost();
        await host.start();
        assert.equal(host.walHidesTables(), false, 'the empty database');
        await host.openFromShellPath('/tmp/handover-a.db');
        assert.equal(host.walHidesTables(), true);
        await host.openFromShellPath('/tmp/plain.db');
        assert.equal(host.walHidesTables(), false, 'the active database counts');
    });

    it('that fails in the placeholder\'s worker stays native, and the native commit removes the placeholder', async () => {
        const { host, log, made, engines } = handoverHost({}, { failInit: 'handover-bad.db' });
        await host.start();
        await host.openFromShellPath('/tmp/handover-bad.db');
        assert.deepEqual(engines(), [['handover-bad.db', 'native']], 'no placeholder left without a worker');
        assert.ok(!log.includes('native close /tmp/handover-bad.db'), 'native kept the file');
        assert.ok(log.includes('worker 0 ends'), log.join('\n'));
        assert.equal(made.length, 1, 'no worker started only to end at the commit');
        assert.equal((await host.invoke('initialize', [])).engine, 'native');
    });

    it('keeps a WAL file native when the file holds a table named pragma_journal_mode', async () => {
        // The journal mode is read through the read workspace; here SQLite
        // itself answers it, over a WAL file whose own table of that name says
        // 'delete'. The WebAssembly engine reads the main file only, so a WAL
        // file must stay native whatever its tables are called.
        const dir = mkdtempSync(path.join(tmpdir(), 'handover-wal-'));
        const wal = new DatabaseSync(path.join(dir, 'wal.db'));
        try {
            wal.exec("PRAGMA journal_mode = WAL; CREATE TABLE pragma_journal_mode (journal_mode); INSERT INTO pragma_journal_mode VALUES ('delete')");
            const log: string[] = [];
            const { createWorker } = fakeWorkers(log);
            const native = nativeMembers(log);
            const bridge: any = {
                loadSettings: async () => ({}), saveSettings: async () => {}, setTitle: async () => {},
                setUnsavedState: async () => {}, onMenu() {}, pickDatabase: async () => null,
                readDatabaseBytes: async (filePath: string) => { log.push('read ' + filePath); return new Uint8Array([1, 2, 3]); },
                ...native,
                nativeRpc: async (dbId: string, envelopeJson: string) => {
                    const { content: { messageId, targetMethod, payload } } = JSON.parse(envelopeJson);
                    if (targetMethod !== 'executeReadQuery' || !/journal_mode/.test(String(payload[0]))) return native.nativeRpc(dbId, envelopeJson);
                    const rows = wal.prepare(String(payload[0])).all().map(row => Object.values(row));
                    return JSON.stringify({ channel: 'rpc', content: { kind: 'response', messageId, success: true, data: { headers: ['journal_mode'], rows } } });
                }
            };
            const host: any = createDesktopHost({ bridge, createWorker, confirmAction: async () => true } as any);
            host.setWebviewMethods(new Proxy({}, { get: () => async () => ({ success: true }) }) as any);
            await host.start();
            await host.openFromShellPath('/tmp/handover-a.db');
            assert.deepEqual(host.listDatabases().map((entry: any) => [entry.name, entry.engine]), [['handover-a.db', 'native']]);
            assert.ok(!log.includes('read /tmp/handover-a.db'), log.join('\n'));
        } finally {
            wal.close();
            rmSync(dir, { recursive: true, force: true });
        }
    });

});

// The same handover with the committed worker bundle in a thread, for the
// console's Stop: the placeholder's answer about shared memory goes with its
// worker, so a run on the handed-over database stops.
const VIEWER = process.cwd();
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
after(async () => { await Promise.all([...threads].map(thread => thread.terminate())); });
function threadWorker() {
    const thread = new NodeWorker(BOOT, { eval: true, workerData: {
        sqlJs: path.resolve(VIEWER, 'vendor/sql.js/sql-wasm.js'),
        wasm: path.resolve(VIEWER, 'vendor/sql.js/sql-wasm.wasm'),
        bundle: path.resolve(VIEWER, '../viewer-dist/web/worker.js')
    } });
    threads.add(thread);
    const worker: any = {
        onmessage: null, onerror: null,
        postMessage(message: unknown, transfer?: Transferable[]) { thread.postMessage(message, transfer as any); },
        terminate() { threads.delete(thread); void thread.terminate(); }
    };
    thread.on('message', (data) => worker.onmessage?.({ data }));
    thread.on('error', (error) => worker.onerror?.(error));
    return worker;
}

describe('the console on a handed-over database', () => {
    it('stops a run: the placeholder\'s answer about shared memory went with its worker', async () => {
        const isolated = (globalThis as any).crossOriginIsolated;
        (globalThis as any).crossOriginIsolated = false;
        try {
            const SQL = await initSqlJs({ wasmBinary: new Uint8Array(readFileSync(path.resolve(VIEWER, 'vendor/sql.js/sql-wasm.wasm'))).buffer });
            const seed = new SQL.Database();
            seed.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1, 'a');");
            const image = seed.export();
            seed.close();
            const log: string[] = [];
            let workers = 0;
            const bridge: any = {
                loadSettings: async () => ({}), saveSettings: async () => {}, setTitle: async () => {},
                setUnsavedState: async () => {}, onMenu() {}, pickDatabase: async () => null,
                readDatabaseBytes: async () => image.slice(),
                ...nativeMembers(log)
            };
            const host: any = createDesktopHost({ bridge, createWorker: () => { workers++; return threadWorker(); }, confirmAction: async () => true } as any);
            host.setWebviewMethods(new Proxy({}, { get: () => async () => ({ success: true }) }) as any);
            await host.start();
            await host.openFromShellPath('/tmp/handover-a.db');
            assert.equal((await host.invoke('initialize', [])).engine, 'wasm');
            assert.equal(workers, 1);
            const running = host.invoke('runConsole', ['WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c) SELECT count(*) FROM c', {}]);
            for (let i = 0; i < 200 && host.consoleRunState().running !== true; i++) await sleep(5);
            await sleep(60);
            assert.equal((await host.stopConsoleRun(false)).outcome, 'stopped');
            assert.equal((await running).stopped, true);
        } finally {
            (globalThis as any).crossOriginIsolated = isolated;
        }
    });
});
