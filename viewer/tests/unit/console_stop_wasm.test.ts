import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Worker as NodeWorker } from 'node:worker_threads';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';
import { createDesktopHost } from '../../core/ui/modules/desktop-host.js';
import {
    ANSWER_CONFIRM,
    ANSWER_STOPPED,
    CONSOLE_STOP_WORDS,
    PENDING_WORD_CHANNEL,
    STATEMENT_NONE,
    STATEMENT_READ,
    STATEMENT_WRITE_DISCARDS,
    STOP_FORCE,
    STOP_IF_SAFE,
    WORD_ANSWER,
    WORD_REQUEST,
    WORD_STATEMENT,
    allocateSharedWords,
    decideConsoleStop,
    isSharedInt32Array
} from '../../src/core/console-stop';

// The console's Stop on the WebAssembly engine: the page and the worker in
// two threads, as in the app, sharing the run's words (src/core/console-stop.ts).
// sql.js blocks the worker while a statement steps, so only shared memory
// reaches it; the progress handler reads the request and the engine decides.
// The native lane drives the native engine (native-console-stop-lane.mjs).

const VIEWER = process.cwd();
const BUNDLE = path.resolve(VIEWER, '../viewer-dist/web/worker.js');
const SQL_JS = path.resolve(VIEWER, 'vendor/sql.js/sql-wasm.js');
const WASM = path.resolve(VIEWER, 'vendor/sql.js/sql-wasm.wasm');
const SEED = "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1, 'a'), (2, 'b'); CREATE TABLE big (i INTEGER);";
const ENDLESS_READ = 'WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c) SELECT count(*) FROM c';
const ENDLESS_WRITE = 'WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c) INSERT INTO big SELECT i FROM c';
const finiteWrite = (n: number) => `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c LIMIT ${n}) INSERT INTO big SELECT i FROM c`;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** The committed worker bundle in a thread of its own, behind the Worker surface the host uses. */
const BOOT = `
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const vm = require('node:vm');
const initSqlJs = require(workerData.sqlJs);
const wasmBinary = fs.readFileSync(workerData.wasm);
// The worker reads its engine's bytes itself where fetch exists; here they are handed over.
delete globalThis.fetch;
globalThis.self = globalThis;
globalThis.initSqlJs = (config) => initSqlJs({ ...config, wasmBinary });
globalThis.importScripts = () => {};
globalThis.postMessage = (message) => parentPort.postMessage(message);
parentPort.on('message', (data) => { globalThis.onmessage?.({ data }); });
vm.runInThisContext(fs.readFileSync(workerData.bundle, 'utf8'), { filename: 'worker.js' });
`;
const threads = new Set<NodeWorker>();
/** The stop words the last posted console run carries (null: none); undefined before a host's first run. */
let runWords: Int32Array | null | undefined;
/**
 * `through` stands for what the page's postMessage does with a message: it
 * may throw, as a refused clone does, hand on a changed message, or return
 * null to drop it. `sent` keeps each message as the host posted it.
 */
function threadWorker(through: (message: any) => any = (message) => message, sent: any[] = []) {
    const thread = new NodeWorker(BOOT, { eval: true, workerData: { sqlJs: SQL_JS, wasm: WASM, bundle: BUNDLE } });
    threads.add(thread);
    const worker: any = {
        onmessage: null,
        onerror: null,
        postMessage(message: unknown, transfer?: Transferable[]) {
            sent.push(message);
            const content = (message as any)?.content;
            if (content?.targetMethod === 'runConsole') runWords = content.payload.find(isSharedInt32Array) ?? null;
            const delivered = through(message);
            if (delivered !== null) thread.postMessage(delivered, transfer as any);
        },
        terminate() { threads.delete(thread); void thread.terminate(); }
    };
    thread.on('message', (data) => worker.onmessage?.({ data }));
    thread.on('error', (error) => worker.onerror?.(error));
    return worker;
}

async function seedImage() {
    const SQL = await initSqlJs({ wasmBinary: new Uint8Array(readFileSync(WASM)).buffer });
    const db = new SQL.Database();
    db.exec(SEED);
    const image = db.export();
    db.close();
    return image;
}

/**
 * How the open gets its worker (desktop-host.js openEngineFor): 'adopted', the
 * clean boot placeholder's, which the first open after start takes; or
 * 'started-during-read', one of its own, started while the shell reads the
 * file, as when another database is open (here: the placeholder, edited by a
 * console write, which keeps it); or 'spare', the worker the page keeps ready
 * while a WebAssembly database is open (desktop-viewer.js asks for it), taken
 * by an open beside another file.
 */
type OpenPath = 'adopted' | 'started-during-read' | 'spare';
const OPEN_PATHS: OpenPath[] = ['adopted', 'started-during-read', 'spare'];

async function hostOverThread(createWorker: () => any = threadWorker, openPath: OpenPath = 'adopted') {
    const image = await seedImage();
    runWords = undefined;
    let workers = 0;
    const counting = () => { workers++; return createWorker(); };
    const refreshes = { count: 0 };
    const saved: Uint8Array[] = [];
    const bridge = {
        loadSettings: async () => ({}), saveSettings: async () => {}, setTitle: async () => {},
        setUnsavedState: async () => {}, onMenu() {}, pickDatabase: async () => null,
        readDatabaseBytes: async () => image.slice(),
        saveDatabase: async (_path: string, bytes: Uint8Array) => { saved.push(bytes.slice()); },
        nativeAvailable: async () => false
    };
    const host: any = createDesktopHost({ bridge, createWorker: counting, confirmAction: async () => true, prepareSpareWorker: openPath === 'spare' } as any);
    host.setWebviewMethods(new Proxy({}, { get: (_target, name) => async () => {
        if (name === 'refreshContent') refreshes.count++;
        return { success: true };
    } }) as any);
    await host.start();
    if (openPath === 'started-during-read') {
        const kept = await host.invoke('runConsole', ['CREATE TABLE kept (x)', {}]);
        assert.equal(kept.error, undefined, kept.error);
        assert.equal(host.hasUnsavedChanges(), true);
    }
    // The other file takes the placeholder's worker; the spare starts after it.
    if (openPath === 'spare') await host.openFromShellPath('/tmp/console-stop-other.db');
    await host.openFromShellPath('/tmp/console-stop-wasm.db');
    // The path the open took: the placeholder's worker, a second one, or the
    // spare (then a new spare for the next open: three).
    assert.equal(workers, openPath === 'adopted' ? 1 : openPath === 'started-during-read' ? 2 : 3);
    assert.equal(host.listDatabases().find((entry: any) => entry.isActive).name, 'console-stop-wasm.db');
    const scalar = async (sql: string) => (await host.invoke('runQuery', [sql]))[0].rows[0][0];
    const values = () => scalar('SELECT group_concat(v) FROM (SELECT v FROM t ORDER BY id)');
    const edit = (first: string, second: string) => host.invoke('updateCellBatch', ['t', [
        { rowId: 1, column: 'v', value: first }, { rowId: 2, column: 'v', value: second }
    ], 'Edit 2 cells', 1048576]);
    const consoleRun = (sql: string) => host.invoke('runConsole', [sql, {}]);
    return { host, scalar, values, edit, consoleRun, refreshes, saved };
}

/**
 * Waits until the worker has published the class of a statement of the run
 * (WORD_STATEMENT): it is about to step it, or is, however long the thread took
 * to get there. A run that carries no words is given time alone.
 */
async function stepping(host: any) {
    for (let i = 0; i < 200 && host.consoleRunState().running !== true; i++) await sleep(5);
    const waiting = () => runWords === undefined || (runWords !== null && Atomics.load(runWords, WORD_STATEMENT) === STATEMENT_NONE);
    for (let i = 0; i < 4000 && waiting(); i++) await sleep(5);
    await sleep(60);
}

describe('console stop on the WebAssembly engine', () => {
    let isolated: unknown;
    before(() => {
        // As on the app's Linux page (WebKitGTK, tauri://): not cross-origin
        // isolated, with memory that reaches the worker shared. The host asks
        // the worker, never the flag.
        isolated = (globalThis as any).crossOriginIsolated;
        (globalThis as any).crossOriginIsolated = false;
    });
    after(async () => {
        (globalThis as any).crossOriginIsolated = isolated;
        await Promise.all([...threads].map(thread => thread.terminate()));
    });

    it('decides a stop by the statement the engine classed', () => {
        assert.equal(decideConsoleStop(STOP_IF_SAFE, STATEMENT_READ), 'stop');
        assert.equal(decideConsoleStop(STOP_IF_SAFE, STATEMENT_WRITE_DISCARDS), 'confirm');
        assert.equal(decideConsoleStop(STOP_FORCE, STATEMENT_WRITE_DISCARDS), 'stop');
        assert.equal(decideConsoleStop(0, STATEMENT_READ), 'none');
    });

    for (const openPath of OPEN_PATHS) it(`a stopped read keeps the unsaved edits (${openPath} worker)`, async () => {
        const { host, values, edit, consoleRun } = await hostOverThread(threadWorker, openPath);
        await edit('x', 'y');
        const running = consoleRun(ENDLESS_READ);
        await stepping(host);
        const stop = await host.stopConsoleRun(false);
        const run = await running;
        assert.equal(stop.outcome, 'stopped');
        assert.deepEqual([run.stopped, run.error, run.rolledBack], [true, 'statement 1: Stopped', false]);
        assert.match(run.notice, /^Stopped\. Nothing before the stopped statement was rolled back/);
        assert.equal(await values(), 'x,y');
        assert.equal(host.hasUnsavedChanges(), true);
    });

    it('outside a console BEGIN, a stopped write undoes only that statement, with no question', async () => {
        const { host, scalar, values, edit, consoleRun } = await hostOverThread();
        await edit('x', 'y');
        const running = consoleRun("INSERT INTO t VALUES (3, 'c'); " + ENDLESS_WRITE);
        await stepping(host);
        const stop = await host.stopConsoleRun(false);
        const run = await running;
        assert.equal(stop.outcome, 'stopped', 'nothing unsaved is in a transaction: no question');
        assert.deepEqual([run.stopped, run.error, run.rolledBack], [true, 'statement 2: Stopped', false]);
        assert.equal(await scalar('SELECT count(*) FROM big'), 0);
        assert.equal(await values(), 'x,y,c', 'the edits and the earlier statement stay');
        assert.equal(host.hasUnsavedChanges(), true);
    });

    it('inside a console BEGIN, a write asks first, then takes back every change since the BEGIN', async () => {
        const { host, scalar, values, edit, consoleRun, refreshes } = await hostOverThread();
        await consoleRun('BEGIN');
        await edit('x', 'y');
        const running = consoleRun(ENDLESS_WRITE);
        await stepping(host);
        const ask = await host.stopConsoleRun(false);
        assert.deepEqual([ask.outcome, ask.engine, ask.databaseName], ['confirm', 'wasm', 'console-stop-wasm.db']);
        await sleep(100);
        assert.equal(host.consoleRunState().running, true, 'the write goes on until the user answers');
        const before = refreshes.count;
        const stop = await host.stopConsoleRun(true);
        const run = await running;
        assert.equal(stop.outcome, 'stopped');
        assert.deepEqual([run.stopped, run.rolledBack, run.rolledBackTo], [true, true, 'transaction']);
        assert.match(run.notice, /every change to console-stop-wasm\.db since its BEGIN was discarded/);
        assert.equal(await values(), 'a,b');
        assert.equal(await scalar('SELECT count(*) FROM big'), 0);
        assert.ok(refreshes.count > before, 'the grid is refreshed from the engine');
        // Where the database stands against the history is not known after a
        // rollback to a console BEGIN: a barrier, as for a console ROLLBACK.
        assert.deepEqual(await host.invoke('triggerUndo', []), { performed: false, reason: 'barrier', barrierDescription: 'runConsole' });
    });

    it('Keep running: the write inside the BEGIN completes and the edits survive', async () => {
        const { host, scalar, values, edit, consoleRun } = await hostOverThread();
        await consoleRun('BEGIN');
        await edit('x', 'y');
        const running = consoleRun(finiteWrite(1500000));
        await stepping(host);
        const ask = await host.stopConsoleRun(false);
        const run = await running;
        assert.equal(ask.outcome, 'confirm');
        assert.deepEqual([run.error ?? null, run.stopped ?? false], [null, false]);
        assert.equal(await scalar('SELECT count(*) FROM big'), 1500000);
        assert.equal(await values(), 'x,y');
        await consoleRun('COMMIT');
        assert.equal(await values(), 'x,y');
    });

    // The run's `unsavedEdits` is the page's history when the run is issued
    // (desktop-host.js startConsoleRun). A grid edit issued just before it, and
    // not answered yet, runs first in the engine (the worker takes messages in
    // order), inside the console's BEGIN, but the page has not recorded it.
    it('a write issued while a grid edit in the BEGIN awaits its answer still asks before it takes the edit back', async () => {
        let editPosted!: () => void;
        const posted = new Promise<void>((resolve) => { editPosted = resolve; });
        const watching = () => threadWorker((message) => {
            if (message?.content?.targetMethod === 'updateCellBatch') editPosted();
            return message;
        });
        const { host, values, edit, consoleRun } = await hostOverThread(watching);
        await consoleRun('BEGIN');
        assert.equal(host.hasUnsavedChanges(), false);
        const editing = edit('x', 'y');
        await posted;
        // The edit is on its way to the worker, its answer not back.
        assert.equal(host.listDatabases()[0].isDirty, false);
        assert.equal(host.hasUnsavedChanges(), true);
        const running = consoleRun(ENDLESS_WRITE);
        await editing;
        await stepping(host);
        const ask = await host.stopConsoleRun(false);
        assert.equal(ask.outcome, 'confirm', 'stopping the write takes back the grid edit in the BEGIN');
        await sleep(100);
        assert.equal(host.consoleRunState().running, true);
        const stop = await host.stopConsoleRun(true);
        const run = await running;
        assert.deepEqual([stop.outcome, run.stopped, run.rolledBackTo], ['stopped', true, 'transaction']);
        assert.equal(await values(), 'a,b');
    });

    it('a write issued while a grid edit that fails awaits its answer does not ask', async () => {
        let editPosted!: () => void;
        const posted = new Promise<void>((resolve) => { editPosted = resolve; });
        const watching = () => threadWorker((message) => {
            if (message?.content?.targetMethod === 'updateCellBatch') editPosted();
            return message;
        });
        const { host, values, consoleRun } = await hostOverThread(watching);
        await consoleRun('BEGIN');
        // No row 99: the edit fails in the engine and changes nothing.
        const editing = host.invoke('updateCellBatch', ['t', [{ rowId: 99, column: 'v', value: 'z' }], 'Edit 1 cell', 1048576])
            .then(() => 'applied', (error: Error) => error.message);
        await posted;
        const running = consoleRun(ENDLESS_WRITE);
        assert.notEqual(await editing, 'applied');
        await stepping(host);
        const stop = await host.stopConsoleRun(false);
        const run = await running;
        assert.equal(stop.outcome, 'stopped', 'nothing but the run is in the BEGIN: no question');
        assert.deepEqual([run.stopped, run.rolledBackTo], [true, 'transaction']);
        assert.equal(await values(), 'a,b');
    });

    it('a script of short writes stops between two statements, or in one: what ran stays, the rest does not run', async () => {
        const { host, scalar, consoleRun } = await hostOverThread();
        const script = Array.from({ length: 20000 }, (_, i) => `INSERT INTO big VALUES (${i + 1});`).join('\n');
        const running = consoleRun(script);
        await stepping(host);
        const stop = await host.stopConsoleRun(false);
        const run = await running;
        assert.equal(stop.outcome, 'stopped');
        const match = /^(?:Stopped before statement (\d+)|statement (\d+): Stopped)$/.exec(run.error);
        assert.ok(match, run.error);
        const next = Number(match[1] ?? match[2]);
        assert.ok(next >= 1 && next <= 20000, run.error);
        // Outside a transaction each statement commits as it ends; an
        // interrupted one undoes only itself.
        assert.equal(await scalar('SELECT count(*) FROM big'), next - 1);
        assert.deepEqual([run.stopped, run.rolledBack], [true, false]);
        assert.equal(await scalar('SELECT coalesce(max(i), 0) FROM big'), next - 1);
    });

    it('a stop after its run ended reaches nothing, and the next run is not stopped', async () => {
        const { host, scalar, consoleRun } = await hostOverThread();
        await consoleRun('SELECT 1');
        assert.deepEqual(await host.stopConsoleRun(true), { outcome: 'idle' });
        const running = consoleRun(finiteWrite(300000));
        const run = await running;
        assert.equal(run.error ?? null, null);
        assert.equal(await scalar('SELECT count(*) FROM big'), 300000);
    });

    it('a stopped run leaves nothing behind for the next runs, which share the host\'s words', async () => {
        const { host, scalar, consoleRun } = await hostOverThread();
        const running = consoleRun(ENDLESS_READ);
        await stepping(host);
        assert.equal((await host.stopConsoleRun(false)).outcome, 'stopped');
        assert.equal((await running).stopped, true);
        // The granted request is still in the words the next run is handed:
        // startConsoleRun clears them, or the next run stops before it starts.
        for (let i = 0; i < 3; i++) {
            const run = await consoleRun(finiteWrite(200000));
            assert.deepEqual([run.error ?? null, run.stopped ?? false], [null, false]);
        }
        assert.equal(await scalar('SELECT count(*) FROM big'), 600000);
    });

    it('the worker answers a stop on the words it was given, and only those', async () => {
        const worker = threadWorker();
        let id = 0;
        const call = (method: string, payload: unknown[]) => new Promise<any>((resolve) => {
            const messageId = `m${++id}`;
            const previous = worker.onmessage;
            worker.onmessage = (event: any) => {
                if (event.data?.content?.messageId !== messageId) return previous?.(event);
                worker.onmessage = previous;
                resolve(event.data.content);
            };
            worker.postMessage({ channel: 'rpc', content: { kind: 'invoke', messageId, targetMethod: method, payload } });
        });
        assert.equal((await call('initializeDatabase', ['w.db', { content: await seedImage() }])).success, true);
        // A finished run's words, with a stop written into them late.
        const first = allocateSharedWords(CONSOLE_STOP_WORDS)!;
        assert.equal((await call('runConsole', ['SELECT 1', {}, first])).data.error, undefined);
        Atomics.store(first, WORD_REQUEST, STOP_FORCE);
        const second = allocateSharedWords(CONSOLE_STOP_WORDS)!;
        const done = await call('runConsole', [finiteWrite(200000), {}, second]);
        assert.equal(done.data.error, undefined, 'the next run is not stopped by the late stop');
        assert.equal(Atomics.load(second, WORD_ANSWER), 0);
        // A run's words carry the class it published and the engine's answer.
        const words = allocateSharedWords(CONSOLE_STOP_WORDS)!;
        const reading = call('runConsole', [ENDLESS_READ, {}, words]);
        for (let i = 0; i < 400 && Atomics.load(words, WORD_STATEMENT) !== STATEMENT_READ; i++) await sleep(5);
        assert.equal(Atomics.load(words, WORD_STATEMENT), STATEMENT_READ);
        Atomics.store(words, WORD_REQUEST, STOP_IF_SAFE);
        const stopped = await reading;
        assert.deepEqual([stopped.data.stopped, Atomics.load(words, WORD_ANSWER)], [true, ANSWER_STOPPED]);
        // Inside a BEGIN with unsaved edits, the answer is a question, asked once.
        await call('runConsole', ['BEGIN', {}]);
        const asking = allocateSharedWords(CONSOLE_STOP_WORDS)!;
        const writing = call('runConsole', [ENDLESS_WRITE, { unsavedEdits: true }, asking]);
        for (let i = 0; i < 400 && Atomics.load(asking, WORD_STATEMENT) !== STATEMENT_WRITE_DISCARDS; i++) await sleep(5);
        Atomics.store(asking, WORD_REQUEST, STOP_IF_SAFE);
        for (let i = 0; i < 400 && Atomics.load(asking, WORD_ANSWER) === 0; i++) await sleep(5);
        assert.deepEqual([Atomics.load(asking, WORD_ANSWER), Atomics.load(asking, WORD_REQUEST)], [ANSWER_CONFIRM, 0]);
        Atomics.store(asking, WORD_REQUEST, STOP_FORCE);
        const forced = await writing;
        assert.deepEqual([forced.data.stopped, forced.data.rolledBackTo, Atomics.load(asking, WORD_ANSWER)], [true, 'transaction', ANSWER_STOPPED]);
        worker.terminate();
    });

});

/** Each Int32Array over shared memory in `value` replaced by `map(words)`: the probe's word, a run's third argument. */
function mapSharedWords(value: any, map: (words: Int32Array) => unknown, depth = 0): any {
    if (isSharedInt32Array(value)) return map(value);
    if (depth > 6 || value === null || typeof value !== 'object' || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;
    if (Array.isArray(value)) return value.map(item => mapSharedWords(item, map, depth + 1));
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapSharedWords(item, map, depth + 1)]));
}
function holdsSharedWords(message: unknown) {
    let found = false;
    mapSharedWords(message, (words) => { found = true; return words; });
    return found;
}

/**
 * The ways a page's shared memory can fail to reach its worker shared, each
 * standing in for the page's postMessage, and what the console says for it.
 */
const NOT_SHARED: Record<string, { through: (message: any) => any; reason: RegExp }> = {
    // WebKitGTK without JSC_useSharedArrayBuffer: the sender refuses the
    // clone ("The object can not be cloned.", measured on 2.52.6).
    'the clone is refused': {
        through: (message) => {
            if (holdsSharedWords(message)) throw new DOMException('The object can not be cloned.', 'DataCloneError');
            return message;
        },
        reason: /, and this window cannot send it any \(The object can not be cloned\.\)\.$/
    },
    // Shared memory arrives, but not the page's: the tag says shared, so
    // only a write seen on the other side tells.
    'the buffer arrives copied into other shared memory': {
        through: (message) => mapSharedWords(message, (words) => {
            const copy = new Int32Array(new SharedArrayBuffer(words.byteLength));
            copy.set(words);
            return copy;
        }),
        reason: /, and what this window sent it arrived as a copy\.$/
    },
    'the buffer arrives copied into plain memory': {
        through: (message) => mapSharedWords(message, (words) => Int32Array.from(words)),
        reason: /, and what this window sent it arrived as a copy\.$/
    },
    // The worker never sees the check: it answers its RPCs and nothing else.
    'the worker never answers the check': {
        through: (message) => (message?.channel === 'rpc' ? message : null),
        reason: /, and the worker did not answer the check for it\.$/
    }
};

const finiteRead = (n: number) => `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c LIMIT ${n}) SELECT count(*) FROM c`;
/** The runConsole messages the host sent with a third argument: the run's stop words. */
const runsCarryingWords = (sent: any[]) => sent.filter(message => message?.content?.targetMethod === 'runConsole' && message.content.payload.length > 2);

describe('the WebAssembly Stop is offered only where shared memory reaches the worker', () => {
    let isolated: unknown;
    before(() => { isolated = (globalThis as any).crossOriginIsolated; });
    after(async () => {
        (globalThis as any).crossOriginIsolated = isolated;
        await Promise.all([...threads].map(thread => thread.terminate()));
    });

    for (const openPath of OPEN_PATHS) it(`shared memory reaches the worker: Stop is offered on a page that is not cross-origin isolated (${openPath} worker)`, async () => {
        // The app's page on Linux (WebKitGTK, tauri://) is never isolated,
        // and still shares memory with its worker.
        (globalThis as any).crossOriginIsolated = false;
        const sent: any[] = [];
        const { host, consoleRun } = await hostOverThread(() => threadWorker(undefined, sent), openPath);
        // The placeholder's own console write, on the other path, carried words too.
        const before = runsCarryingWords(sent).length;
        const availability = await host.invoke('consoleStopAvailability', []);
        assert.deepEqual([availability.stoppable, availability.reason], [true, undefined]);
        const running = consoleRun(ENDLESS_READ);
        await stepping(host);
        assert.equal((await host.stopConsoleRun(false)).outcome, 'stopped');
        assert.equal((await running).stopped, true);
        assert.equal(runsCarryingWords(sent).length, before + 1, 'the run carried the shared words');
        const next = await consoleRun('SELECT 1');
        assert.deepEqual([next.error, next.results[0].rows], [undefined, [[1]]]);
    });

    for (const openPath of OPEN_PATHS) it(`each worker that shares memory is handed one pending word, and takes every message counted on it off as it arrives (${openPath} worker)`, async () => {
        (globalThis as any).crossOriginIsolated = false;
        const sent: any[][] = [];
        const { values, edit, consoleRun } = await hostOverThread(() => {
            const mine: any[] = [];
            sent.push(mine);
            return threadWorker(undefined, mine);
        }, openPath);
        await edit('x', 'y');
        assert.equal(await values(), 'x,y');
        assert.deepEqual((await consoleRun('SELECT 2')).results[0].rows, [[2]]);
        const handOver = (messages: any[]) => messages.findIndex(message => message?.channel === PENDING_WORD_CHANNEL);
        // A spare started last may not have answered its check yet.
        for (let i = 0; i < 200 && sent.some(messages => handOver(messages) === -1); i++) await sleep(5);
        let countedSends = 0;
        for (const [index, messages] of sent.entries()) {
            const at = handOver(messages);
            assert.notEqual(at, -1, 'no word handed to worker ' + index);
            assert.equal(messages.filter(message => message?.channel === PENDING_WORD_CHANNEL).length, 1, 'words handed to worker ' + index);
            countedSends += messages.length - at - 1;
            const word: Int32Array = messages[at].word;
            for (let i = 0; i < 200 && Atomics.load(word, 0) !== 0; i++) await sleep(5);
            assert.equal(Atomics.load(word, 0), 0, "worker " + index + "'s count");
        }
        assert.ok(countedSends > 3, countedSends + ' messages sent after a word');
    });

    for (const [arm, { through, reason }] of Object.entries(NOT_SHARED)) for (const openPath of OPEN_PATHS) {
        it(`${arm}: the console still reads, writes and saves, and Stop is disabled with its reason (${openPath} worker)`, async () => {
            // Whatever the page reports: a page that says it is cross-origin
            // isolated and still cannot share with its worker offers no Stop.
            (globalThis as any).crossOriginIsolated = true;
            const sent: any[] = [];
            const { host, values, consoleRun, saved } = await hostOverThread(() => threadWorker(through, sent), openPath);
            const read = await consoleRun('SELECT v FROM t ORDER BY id');
            assert.equal(read.error, undefined, read.error);
            assert.deepEqual(read.results[0].rows, [['a'], ['b']]);
            const write = await consoleRun("INSERT INTO t VALUES (3, 'c')");
            assert.equal(write.error, undefined, write.error);
            assert.equal(await values(), 'a,b,c');
            // A run in flight cannot be stopped, and asking does not hurt it.
            const running = consoleRun(finiteRead(3000000));
            await stepping(host);
            assert.equal((await host.stopConsoleRun(false)).outcome, 'unavailable');
            const counted = await running;
            assert.deepEqual([counted.error, counted.results[0].rows], [undefined, [[3000000]]]);
            await host.saveToDisk();
            const SQL = await initSqlJs({ wasmBinary: new Uint8Array(readFileSync(WASM)).buffer });
            const file = new SQL.Database(saved.at(-1)!);
            assert.deepEqual(file.exec('SELECT group_concat(v) FROM (SELECT v FROM t ORDER BY id)')[0].values, [['a,b,c']]);
            file.close();
            assert.deepEqual(runsCarryingWords(sent), [], 'no run carried words the worker was not shown to share');
            assert.equal(sent.some(message => message?.channel === PENDING_WORD_CHANNEL), false, 'a pending word went to a worker not shown to share');

            const availability = await host.invoke('consoleStopAvailability', []);
            assert.equal(availability.stoppable, false);
            assert.match(availability.reason, /^Stopping a statement on the WebAssembly engine needs memory shared with its worker, and /);
            assert.match(availability.reason, reason);
            assert.doesNotMatch(availability.reason, /cross-origin/);
            assert.equal(availability.queryTimeoutMs, 30000);
            assert.equal(host.consoleRunState().running, false);
        });
    }
});

describe('the console run has no client deadline', () => {
    // A write inside the open transaction runs until it ends or is stopped;
    // the page's 60 s RPC timeout rejected it while it went on.
    it('runConsole is not raced against the RPC timeout', async () => {
        // A module path in a variable: rpc-constants.js has no declarations.
        const rpcConstants: string = '../../core/ui/modules/rpc-constants.js';
        const { getRpcTimeoutMs } = await import(rpcConstants);
        assert.equal(getRpcTimeoutMs('runConsole'), undefined);
        assert.equal(getRpcTimeoutMs('runQuery'), 60000);
    });
});
