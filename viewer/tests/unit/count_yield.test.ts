import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Worker as NodeWorker } from 'node:worker_threads';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';
import { createDesktopHost } from '../../core/ui/modules/desktop-host.js';
import { SHARED_WORDS_PROBE } from '../../src/core/console-stop';
// @ts-expect-error -- a plain ESM helper shared with the native lane.
import { COUNT_YIELD_CASES, COUNT_YIELD_SCHEMA } from './helpers/count-yield-cases.mjs';

/**
 * A row count that gives way to the next request (helpers/count-yield-cases.mjs) on
 * WebAssembly: the page and the shipped worker (viewer-dist/web/worker.js) run in two
 * threads, as in the app, so the worker sees the request waiting while it counts. The
 * native lane runs the same cases through the sidecar (scripts/lib/native-count-yield.mjs).
 */
const VIEWER = process.cwd();
const BUNDLE = path.resolve(VIEWER, '../viewer-dist/web/worker.js');
const SQL_JS = path.resolve(VIEWER, 'vendor/sql.js/sql-wasm.js');
const WASM = path.resolve(VIEWER, 'vendor/sql.js/sql-wasm.wasm');
const FILE = '/tmp/count-yield.db';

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

async function imageOf(sql: string) {
    const SQL = await initSqlJs({ wasmBinary: new Uint8Array(readFileSync(WASM)).buffer });
    const db = new SQL.Database();
    db.exec(sql);
    const image = db.export();
    db.close();
    return { SQL, image };
}

async function open({ shares = true } = {}) {
    const { SQL, image } = await imageOf(COUNT_YIELD_SCHEMA);
    let file = image;
    let asked = 0;
    const waiting: (() => void)[] = [];
    const createWorker = () => {
        const thread = new NodeWorker(BOOT, { eval: true, workerData: { sqlJs: SQL_JS, wasm: WASM, bundle: BUNDLE } });
        threads.add(thread);
        const worker: any = {
            onmessage: null,
            onerror: null,
            postMessage(message: any, transfer?: Transferable[]) {
                if (!shares && message.channel === SHARED_WORDS_PROBE) throw new Error('The object can not be cloned.');
                thread.postMessage(message, transfer as any);
                if (message.content?.targetMethod !== 'fetchTableCount') return;
                asked += 1;
                for (const wait of waiting.splice(0)) wait();
            },
            terminate() { threads.delete(thread); void thread.terminate(); }
        };
        thread.on('message', (data) => worker.onmessage?.({ data }));
        thread.on('error', (error) => worker.onerror?.(error));
        return worker;
    };
    const bridge: any = {
        // No count here ends by the query timeout.
        loadSettings: async () => ({ queryTimeout: 120000 }), saveSettings: async () => {}, setTitle: async () => {},
        setUnsavedState: async () => {}, onMenu() {}, pickDatabase: async () => null, nativeAvailable: async () => false,
        readDatabaseBytes: async () => file.slice(),
        saveDatabase: async (_path: string, bytes: Uint8Array) => { file = bytes.slice(); }
    };
    const host: any = createDesktopHost({ bridge, createWorker, confirmAction: async () => true } as any);
    host.setWebviewMethods(new Proxy({}, { get: () => async () => ({ success: true }) }) as any);
    await host.start();
    await host.openFromShellPath(FILE);
    return {
        host,
        openOther: () => host.openFromShellPath('/tmp/count-yield-second.db'),
        asked: () => asked,
        async untilAsked(count: number) { while (asked < count) await new Promise<void>(resolve => { waiting.push(resolve); }); },
        async disk(sql: string) {
            const db = new SQL.Database(file);
            try { return db.exec(sql)[0].values[0][0]; } finally { db.close(); }
        }
    };
}

describe('a row count that gives way on WebAssembly', () => {
    for (const { name, run, engines } of COUNT_YIELD_CASES) {
        if (engines && !engines.includes('wasm')) continue;
        it(name, { timeout: 60000 }, async () => { await run(await open()); });
    }

    it('runs to its end, as it did, where the page shares no memory with its worker', { timeout: 60000 }, async () => {
        const { host, asked, untilAsked } = await open({ shares: false });
        const edit = (n: number) => host.invoke('updateCellBatch', ['knob', [{ rowId: 1, column: 'n', value: n }], 'Edit 1 cell', 1048576]);
        await edit(1_000_000);
        const answers: string[] = [];
        const count = host.invoke('fetchTableCount', ['series', { columns: ['i'], filters: [] }]).then((answer: unknown) => { answers.push('count'); return answer; });
        await untilAsked(1);
        await edit(2).then(() => { answers.push('edit'); });
        assert.deepEqual(await count, { count: 1_000_000, isExact: true });
        assert.deepEqual([answers, asked()], [['count', 'edit'], 1]);
    });
});
