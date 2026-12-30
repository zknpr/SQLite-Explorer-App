import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createDeferred } from './helpers/deferred';
import { createDesktopHost, MAX_OPEN_DATABASES } from '../../core/ui/modules/desktop-host.js';
import { backendApi, initDesktopApi } from '../../core/ui/modules/desktop-api.js';
import { estimateUndoMemoryBytes as estimateEntryBytes } from '../../src/core/undo-history.ts';
import { MAX_FRAME_BYTES as FRAME_CAP, encodeFrameValue as encodeWire, decodeFrameValue as decodeWire } from '../../core/native/frame-codec.js';
import { encodeTransferText as transferText, sliceTransferText as slicePieces } from '../../core/native/native-transfer.js';
import { HISTORY_VALUE_TAG } from '../../src/core/history-codec.ts';
import { encodePackedPageFrame } from '../../core/native/packed-page-frame.js';
import { PENDING_WORDS, PENDING_WORD_CHANNEL, SHARED_WORDS_PROBE } from '../../src/core/console-stop.ts';
import { MAX_CELL_READ_CHUNK_BYTES, validateCellReadWindow } from '../../src/core/cell-read.ts';

// Untyped UI modules: resolved through a path variable inside a hook, so tsc
// does not demand declaration files for them — the same convention the other
// webview-module tests use (crud_identity, grid_render, …). These are the very
// modules desktop-host.js already pulled in above, so the bindings below are
// the same live instances the host mutates.
const stateModulePath = '../../core/ui/modules/state.js';
const dbUiStateModulePath = '../../core/ui/modules/db-ui-state.js';
const countCacheModulePath = '../../core/ui/modules/count-cache.js';
/** The live viewer state singleton the desktop host swaps per database. */
let state: Record<string, any>;
let PER_DB_STATE_FIELDS: readonly string[];
let TRANSIENT_STATE_FIELDS: readonly string[];
let GLOBAL_STATE_FIELDS: readonly string[];

before(async () => {
  ({ state } = await import(stateModulePath));
  ({ PER_DB_STATE_FIELDS, TRANSIENT_STATE_FIELDS, GLOBAL_STATE_FIELDS } = await import(dbUiStateModulePath));
});

/**
 * Handler sentinel: the fake worker sends NO response at all, leaving the call
 * in flight. Needed by the cross-database settle/fanout tests, which have to
 * hold a pending entry open while another database's transport misbehaves.
 */
const NO_REPLY = Symbol('no reply');

type Envelope = {
  channel: string;
  content: { kind: string; messageId: string; targetMethod: string; payload: unknown[] };
};

/**
 * One fake sql.js worker. Each open WASM database gets its OWN instance (the
 * registry boots a Worker per database), so `posted` is shared by the whole
 * host: it stays the flat, ordered trace of every envelope the host sent to
 * any of its workers, which is what the assertions below read.
 *
 * `terminate()` really stops it answering — a terminated worker that kept
 * replying would hide a closed database still serving.
 */
function makeFakeWorker(handlers: Record<string, (args: unknown[]) => unknown>, posted: Envelope[]) {
  let busy: Promise<void> | null = null;
  const worker = {
    terminated: false,
    onmessage: null as null | ((ev: { data: unknown }) => void),
    onerror: null as null | ((err: unknown) => void),
    postMessage(msg: Envelope) {
      // The RPC channel only. The host's check for shared memory
      // (probeSharedWords) goes unanswered, as by a worker that never saw it:
      // the console's Stop stays unavailable on these fakes.
      if (msg?.channel !== 'rpc') return;
      posted.push(msg);
      const { messageId, targetMethod, payload } = msg.content;
      const answer = (data: unknown) => {
        if (data === NO_REPLY) return;   // stays in flight on purpose
        worker.onmessage?.({ data: { channel: 'rpc', content: { kind: 'response', messageId, success: true, data } } });
      };
      const refuse = (error: unknown) => worker.onmessage?.({ data: { channel: 'rpc', content: {
        kind: 'response', messageId, success: false,
        errorMessage: error instanceof Error ? error.message : String(error)
      } } });
      const run = () => {
        if (worker.terminated) return;
        try {
          const handler = handlers[targetMethod];
          if (!handler) throw new Error(`no fake for ${targetMethod}`);
          const data = handler(payload);
          // A handler that answers later holds up the calls behind it, as a
          // worker busy with a statement does.
          if (data instanceof Promise) busy = data.then(answer, refuse);
          else answer(data);
        } catch (error) {
          refuse(error);
        }
      };
      if (busy) busy = busy.then(run);
      else queueMicrotask(run);
    },
    terminate() { worker.terminated = true; }
  };
  return worker;
}

type FakeWorker = ReturnType<typeof makeFakeWorker>;

function makeFakeBridge(overrides: Record<string, unknown> = {}) {
  const saved: {
    path?: string; bytes?: Uint8Array; settings?: unknown;
    /** Save As destination, recorded separately from the in-place `path`. */
    savedAsPath?: string;
  } = {};
  return {
    saved,
    bridge: {
      pickDatabase: async () => ({ path: '/tmp/x.db', name: 'x.db', size: 3 }),
      readDatabaseBytes: async (_p: string) => new Uint8Array([1, 2, 3]),
      saveDatabase: async (path: string, bytes: Uint8Array) => { saved.path = path; saved.bytes = bytes; },
      saveFileAs: async (_n: string, _b: Uint8Array) => '/tmp/out',
      // Save As: the shell's dialog + allowlist grant. Separate recorder from
      // `saveDatabase` so a test can tell an in-place save over the database's
      // own file from a save to a newly picked one.
      saveDatabaseAs: async (_n: string, _b: Uint8Array) => { saved.savedAsPath = '/tmp/as.db'; return '/tmp/as.db'; },
      loadSettings: async () => ({}),
      saveSettings: async (s: unknown) => { saved.settings = s; },
      onMenu: (_h: (id: string) => void) => {},
      setTitle: async (_t: string) => {},
      ...overrides
    }
  };
}

/** A cell of a batch edit's request, as the test's fakes read it back. */
type DecodedCellEdit = { rowId: number | string; column: string; value: unknown; operation: 'set' | 'json_patch' };

/**
 * The test's decoder of the request history-codec.ts encodeCellEdits makes
 * (worker.js decodes it for real): each cell's rowid, column, value and
 * operation. Rowid identities only; these fakes edit no WITHOUT ROWID table.
 */
function decodeCellEditsForTest(request: { identity: string; columns: string[]; edits: string; n: number }): DecodedCellEdit[] {
  assert.equal(request.identity, 'rowid', 'the fake worker decodes rowid identities only');
  const tag = HISTORY_VALUE_TAG;
  const hexBytes = (text: string) => Uint8Array.from(text.match(/../g) ?? [], pair => parseInt(pair, 16));
  const value = (element: unknown[], at: number): unknown => {
    switch (element[at]) {
      case tag.NULL: return null;
      case tag.INTEGER: return typeof element[at + 1] === 'number' ? element[at + 1] : BigInt(element[at + 1] as string);
      case tag.REAL: return (element[at + 1] as number) * 2 ** (element[at + 2] as number);
      case tag.NEG_ZERO: return -0;
      case tag.POS_INF: return Infinity;
      case tag.NEG_INF: return -Infinity;
      case tag.TEXT: return element[at + 1];
      case tag.TEXT_BYTES: return new TextDecoder().decode(hexBytes(element[at + 1] as string));
      case tag.BLOB: return hexBytes(element[at + 1] as string);
      default: throw new Error(`the fake worker cannot decode value tag ${String(element[at])}`);
    }
  };
  const edits = JSON.parse(request.edits) as unknown[][];
  assert.equal(edits.length, request.n);
  return edits.map(element => ({
    rowId: typeof element[0] === 'number' ? element[0] : String(value(element[0] as unknown[], 0)),
    column: request.columns[element[1] as number],
    value: value(element, 2),
    operation: element[5] === 1 ? 'json_patch' : 'set'
  }));
}

/**
 * The host never sends `updateCell` or `insertRow` as themselves: single-cell
 * edits ride `updateCellBatch` and inserts ride `insertRowWithHistory`. A
 * batch edit crosses as the request history-codec.ts encodes and is answered
 * as engine history answers it (worker/engine-history.js): a handle
 * {id, bytes, cells, rows}, whose undo and redo the host sends as
 * `undoHistoryEntry` / `redoHistoryEntry` with the id, and the rows whose
 * identity the edit moved. A fake written for the direct call answers the
 * routed one on its behalf (a different identity from `updateCell` is a moved
 * row), and a test's `undoModification` / `redoModification` fake answers an
 * engine-history replay too (its args are then `[id]`), so a test can keep
 * describing the edit it makes rather than the wire it produces.
 */
function withHistoryRoutes<T extends Record<string, (args: any[], ...rest: any[]) => unknown>>(handlers: T): T {
  const routed: Record<string, (args: any[], ...rest: any[]) => unknown> = { ...handlers };
  let historyIds = 0;
  if (!routed.updateCellBatch && routed.updateCell) {
    routed.updateCellBatch = (args, ...rest) => {
      const [table, request, , , , , limit] = args as [string, Parameters<typeof decodeCellEditsForTest>[0], ...unknown[]];
      const updates = decodeCellEditsForTest(request);
      const moved: Array<[number, unknown]> = [];
      const rows = new Map<string, number>();
      updates.forEach((update, index) => {
        const answered = routed.updateCell([table, update.rowId, update.column, update.value], ...rest);
        if (!rows.has(String(update.rowId))) rows.set(String(update.rowId), index);
        const newRowId = typeof answered === 'number' || typeof answered === 'string' ? answered : update.rowId;
        if (newRowId !== update.rowId && !moved.some(([first]) => first === rows.get(String(update.rowId)))) {
          moved.push([rows.get(String(update.rowId))!, newRowId]);
        }
      });
      // What the engine charges: the host's reserve, the priors (none here) and a key a cell.
      const reserved = (limit as { reservedBytes?: number } | null | undefined)?.reservedBytes ?? 0;
      return {
        history: { id: ++historyIds, bytes: reserved + 24 * updates.length, cells: updates.length, rows: rows.size },
        moved
      };
    };
  }
  if (!routed.undoHistoryEntry && routed.undoModification) routed.undoHistoryEntry = routed.undoModification;
  if (!routed.redoHistoryEntry && routed.redoModification) routed.redoHistoryEntry = routed.redoModification;
  if (!routed.insertRowWithHistory && routed.insertRow) {
    // The engine keeps the inserted row's image: the answer is its identity
    // and the entry's handle (charged the host's reserve and a row here).
    routed.insertRowWithHistory = (args, ...rest) => {
      const [table, data, , limit] = args as [string, Record<string, unknown>, unknown, { reservedBytes?: number } | null | undefined];
      const rowId = routed.insertRow([table, data], ...rest);
      return { rowId, history: { id: ++historyIds, bytes: (limit?.reservedBytes ?? 0) + 64, rows: 1 } };
    };
  }
  return routed as T;
}

// `confirmAction` defaults to a user who confirms: the tests that refresh or
// export a dirty database are about what happens once they have said yes.
// The tests of the question itself pass their own.
function makeHost(
  handlers: Record<string, (args: unknown[]) => unknown>,
  bridgeOverrides = {},
  hostOptions: Record<string, unknown> = {}
) {
  const workerHandlers = withHistoryRoutes({
    initializeDatabase: () => ({ isReadOnly: false, storage: 'memory' }),
    ping: () => true,
    ...handlers
  });
  const posted: Envelope[] = [];
  const workers: FakeWorker[] = [];
  const { bridge, saved } = makeFakeBridge(bridgeOverrides);
  const host = createDesktopHost({
    bridge,
    createWorker: () => {
      const worker = makeFakeWorker(workerHandlers, posted);
      workers.push(worker);
      return worker as unknown as Worker;
    },
    confirmAction: async () => true,
    ...hostOptions
  } as Parameters<typeof createDesktopHost>[0]);
  // `workers` grows as databases are opened; the last one is the newest WASM
  // database's. Tests that need "the worker serving the active database" take
  // it after the open they care about.
  return { host, posted, saved, bridge, workers };
}

test('start boots an empty database and initialize reports connected', async () => {
  const { host, posted } = makeHost({});
  await host.start();
  assert.equal(posted[0].content.targetMethod, 'initializeDatabase');
  const init = await host.invoke('initialize', []);
  // `engine` drives the desktop status-bar badge; the empty startup DB is WASM.
  // `connectionGeneration` is what the page's async intents capture: 1 after
  // the boot open, and it advances only on a real (re)open.
  assert.deepEqual(init, {
    connected: true, isReadOnly: false, filename: 'untitled.db', engine: 'wasm', connectionGeneration: 1
  });
});

test('shell-open names handle Windows paths without splitting a literal Unix backslash', async () => {
  for (const [file, name] of [
    ['C:\\data\\東京.sqlite', '東京.sqlite'],
    ['\\\\?\\C:\\data\\東京.sqlite', '東京.sqlite'],
    ['\\\\server\\share\\database.db', 'database.db'],
    ['/tmp/literal\\name.db', 'literal\\name.db']
  ]) {
    const { host } = makeHost({});
    await host.start();
    await host.openFromShellPath(file);
    const result = await host.invoke('initialize', []) as { filename: string };
    assert.equal(result.filename, name);
  }
});

test('a WASM database over the single-message aggregate bound still opens: its image crosses by transfer', async () => {
  // 30 MiB, past the 32 MiB aggregate bound once the estimator counts the
  // image as base64 (about 40 MiB). The bytes are transferred to the worker,
  // never encoded, so only the binary bound (maxFileSize) may refuse them.
  const image = new Uint8Array(30 * 1024 * 1024);
  const { host, posted } = makeHost({}, { readDatabaseBytes: async () => image });
  await host.start();
  await host.openFromShellPath('/tmp/large-wasm.db');
  const init = posted.filter(envelope => envelope.content.targetMethod === 'initializeDatabase').at(-1)!;
  const config = init.content.payload[1] as { content?: Uint8Array };
  assert.equal(config.content?.byteLength, image.byteLength);
  const result = await host.invoke('initialize', []) as { filename: string; engine: string };
  assert.equal(result.filename, 'large-wasm.db');
  assert.equal(result.engine, 'wasm');
});

/**
 * A host whose boot placeholder the first open replaced, and the bridge's
 * readDatabaseBytes for the open after it (`read`): a WebAssembly open then
 * starts a worker of its own while the shell reads the file.
 */
async function hostWithDatabaseOpen(read: (path: string) => Promise<Uint8Array>, overrides: Record<string, unknown> = {}) {
  let reading: (path: string) => Promise<Uint8Array> = async () => new Uint8Array([9, 9, 9]);
  const made = makeHost({}, { readDatabaseBytes: (path: string) => reading(path), ...overrides });
  await made.host.start();
  await made.host.openFromShellPath('/tmp/first.db');
  assert.deepEqual(made.host.listDatabases().map(entry => entry.name), ['first.db']);
  reading = read;
  return made;
}

test('a WebAssembly open with a database already open starts its worker while the shell reads the file', async () => {
  let workersAtRead = -1;
  let postedAtRead = -1;
  const { host, posted, workers } = await hostWithDatabaseOpen(async () => {
    workersAtRead = workers.length;
    postedAtRead = posted.length;
    return new Uint8Array([1, 2, 3]);
  });
  assert.equal(workers.length, 1);
  const postedBefore = posted.length;
  await host.openFromShellPath('/tmp/early.db');
  // first.db's worker and the open's, created before the read; nothing sent
  // to the new one until the bytes are there.
  assert.equal(workersAtRead, 2);
  assert.equal(postedAtRead, postedBefore);
  const init = posted.filter(envelope => envelope.content.targetMethod === 'initializeDatabase').at(-1)!;
  assert.deepEqual([...(init.content.payload[1] as { content: Uint8Array }).content], [1, 2, 3]);
  assert.equal(workers[1].terminated, false);
  assert.equal(workers[0].terminated, false);
  assert.equal((await host.invoke('initialize', []) as { filename: string }).filename, 'early.db');
});

test('a WebAssembly open whose read the shell refuses ends the worker it started and fails with the refusal', async () => {
  const { host, posted, workers } = await hostWithDatabaseOpen(async () => {
    throw new Error('ERR_DATABASE_LOG_BESIDE: a log beside the database');
  });
  const postedBefore = posted.length;
  await assert.rejects(host.openFromShellPath('/tmp/refused.db'), { message: 'a log beside the database', code: 'ERR_DATABASE_LOG_BESIDE' });
  assert.equal(workers.length, 2);
  assert.equal(workers[1].terminated, true);
  assert.equal(workers[0].terminated, false);
  // Nothing reached the open's worker, and the open database stays.
  assert.equal(posted.length, postedBefore);
  assert.equal((await host.invoke('initialize', []) as { filename: string }).filename, 'first.db');
  assert.deepEqual(host.listDatabases().map(entry => entry.name), ['first.db']);
});

test('a WebAssembly open whose worker fails during the read fails, ends the worker and says the file is not held', async () => {
  const pushes: unknown[][] = [];
  let workers: FakeWorker[] = [];
  const made = await hostWithDatabaseOpen(async () => {
    // A worker error with no call in flight yet.
    workers.at(-1)!.onerror?.({ message: 'the worker script did not load' });
    return new Uint8Array([1, 2, 3]);
  }, { setUnsavedState: async (...args: unknown[]) => { pushes.push(args); } });
  workers = made.workers;
  const before = pushes.length;
  const inits = made.posted.filter(envelope => envelope.content.targetMethod === 'initializeDatabase').length;
  await assert.rejects(made.host.openFromShellPath('/tmp/crashed.db'), /Worker crashed: the worker script did not load/);
  assert.equal(workers[1].terminated, true);
  assert.equal(made.posted.filter(envelope => envelope.content.targetMethod === 'initializeDatabase').length, inits);
  // The read took the shell's hold on the file; the push without it releases it.
  assert.ok(pushes.length > before);
  assert.deepEqual(pushes.at(-1)![2], ['/tmp/first.db']);
  assert.deepEqual(made.host.listDatabases().map(entry => entry.name), ['first.db']);
});

test("a WebAssembly open takes the clean boot placeholder's worker once the bytes are there", async () => {
  let workersAtRead = -1;
  const { host, posted, workers } = makeHost({ fetchSchema: () => ({ tables: [], views: [], indexes: [] }) }, {
    readDatabaseBytes: async () => { workersAtRead = workers.length; return new Uint8Array([4, 5, 6]); }
  });
  await host.start();
  await host.openFromShellPath('/tmp/adopted.db');
  // No worker started: the placeholder's, which has sql.js loaded, opened the file.
  assert.equal(workersAtRead, 1);
  assert.equal(workers.length, 1);
  assert.equal(workers[0].terminated, false);
  const inits = posted.filter(envelope => envelope.content.targetMethod === 'initializeDatabase');
  assert.equal(inits.length, 2);
  assert.deepEqual([...(inits[1].content.payload[1] as { content: Uint8Array }).content], [4, 5, 6]);
  // The placeholder is gone; its worker answers for the new database.
  assert.deepEqual(host.listDatabases().map(entry => entry.name), ['adopted.db']);
  assert.equal((await host.invoke('initialize', []) as { filename: string }).filename, 'adopted.db');
  assert.deepEqual(await host.invoke('fetchSchema', []), { tables: [], views: [], indexes: [] });
});

test("a refused read leaves the boot placeholder its worker; an open that fails in the placeholder's worker gives it a new one", async () => {
  let refuse = true;
  let failInit = false;
  const { host, posted, workers } = makeHost({
    initializeDatabase: (args) => {
      if (failInit && (args[1] as { content?: Uint8Array }).content) throw new Error('file is not a database');
      return { isReadOnly: false, storage: 'memory' };
    },
    fetchSchema: () => ({ tables: [], views: [], indexes: [] })
  }, {
    readDatabaseBytes: async () => {
      if (refuse) throw new Error('ERR_FILE_CHANGED: the file changed on disk');
      return new Uint8Array([7]);
    }
  });
  await host.start();
  await assert.rejects(host.openFromShellPath('/tmp/changed.db'), { message: 'the file changed on disk', code: 'ERR_FILE_CHANGED' });
  assert.equal(workers.length, 1);
  assert.equal(workers[0].terminated, false);
  assert.equal(posted.filter(envelope => envelope.content.targetMethod === 'initializeDatabase').length, 1);
  assert.deepEqual(await host.invoke('fetchSchema', []), { tables: [], views: [], indexes: [] });

  refuse = false;
  failInit = true;
  await assert.rejects(host.openFromShellPath('/tmp/garbage.db'), /file is not a database/);
  // The placeholder's worker went with the open; the placeholder has a new
  // one, with its empty database again.
  assert.equal(workers.length, 2);
  assert.equal(workers[0].terminated, true);
  assert.equal(workers[1].terminated, false);
  const inits = posted.filter(envelope => envelope.content.targetMethod === 'initializeDatabase');
  assert.equal(inits.length, 3);
  assert.equal((inits[2].content.payload[1] as { content?: Uint8Array }).content, undefined);
  assert.deepEqual(host.listDatabases().map(entry => entry.name), ['untitled.db']);
  assert.equal((await host.invoke('initialize', []) as { filename: string }).filename, 'untitled.db');
  assert.deepEqual(await host.invoke('fetchSchema', []), { tables: [], views: [], indexes: [] });
});

test("two WebAssembly opens racing for the boot placeholder: one takes its worker, the other starts one after its read", async () => {
  // A cold-start Finder multi-selection: both opens see the clean placeholder
  // before their reads, so neither starts a worker then.
  const { host, posted, workers } = makeHost({ fetchSchema: () => ({ tables: [], views: [], indexes: [] }) });
  await host.start();
  await Promise.all([host.openFromShellPath('/tmp/one.db'), host.openFromShellPath('/tmp/two.db')]);
  assert.equal(workers.length, 2);
  assert.equal(workers[0].terminated, false);
  assert.equal(workers[1].terminated, false);
  assert.deepEqual(host.listDatabases().map(entry => entry.name).sort(), ['one.db', 'two.db']);
  // Each worker opened exactly one of the files after the placeholder's boot.
  const inits = posted.filter(envelope => envelope.content.targetMethod === 'initializeDatabase');
  assert.equal(inits.length, 3);
  for (const entry of host.listDatabases()) {
    await host.setActiveDb(entry.dbId);
    assert.deepEqual(await host.invoke('fetchSchema', []), { tables: [], views: [], indexes: [] });
  }
});

/** A host whose page asks for a spare WebAssembly worker, as desktop-viewer.js does; `messages` lists what each worker was sent, by its index in `workers`. */
function makeSpareHost(handlers: Record<string, (args: unknown[]) => unknown>, bridgeOverrides: Record<string, unknown> = {}) {
  const messages: unknown[][] = [];
  const made = makeHost(handlers, bridgeOverrides, { prepareSpareWorker: true });
  const host = createDesktopHost({
    bridge: made.bridge,
    createWorker: () => {
      const worker = makeFakeWorker(withHistoryRoutes({ initializeDatabase: () => ({ isReadOnly: false, storage: 'memory' }), ping: () => true, ...handlers }), made.posted);
      const index = made.workers.length;
      messages[index] = [];
      const post = worker.postMessage.bind(worker);
      worker.postMessage = (msg: Envelope) => { messages[index].push(msg); post(msg); };
      made.workers.push(worker);
      return worker as unknown as Worker;
    },
    confirmAction: async () => true,
    prepareSpareWorker: true
  } as Parameters<typeof createDesktopHost>[0]);
  return { ...made, host, messages };
}
const rpcTargets = (sent: unknown[]) => sent.filter((msg: any) => msg?.channel === 'rpc').map((msg: any) => msg.content.targetMethod);

test('a spare WebAssembly worker: none at start, one once a WebAssembly database is open, holding no database', async () => {
  const { host, workers, messages } = makeSpareHost({});
  await host.start();
  assert.equal(workers.length, 1, 'the boot placeholder only');
  await host.openFromShellPath('/tmp/a.db');
  // a.db took the placeholder's worker; a spare is ready for the next open.
  assert.equal(workers.length, 2);
  assert.deepEqual(rpcTargets(messages[1]), [], 'the spare was sent no RPC: no database');
  assert.equal(messages[1].length, 1, 'only the check for shared memory');
  // Closing the last WebAssembly database ends it (the new placeholder is replaced by the next open).
  await host.closeDatabase(host.listDatabases()[0].dbId);
  assert.equal(workers[1].terminated, true);
  assert.deepEqual(host.listDatabases().map(entry => entry.name), ['untitled.db']);
});

test('a window with native databases only keeps no spare WebAssembly worker', async () => {
  const { members } = makeNativeBridgeMembers({ initializeDatabase: () => ({ isReadOnly: false, storage: 'memory', moduleCandidates: 0 }), ping: () => true });
  const { host, workers } = makeSpareHost({}, members);
  await host.start();
  await host.openFromShellPath('/tmp/a.db');
  await host.openFromShellPath('/tmp/b.db');
  assert.deepEqual(host.listDatabases().map(entry => entry.engine), ['native', 'native']);
  // The boot placeholder's worker, ended when the first open replaced it; nothing since.
  assert.equal(workers.length, 1);
  assert.equal(workers[0].terminated, true);
});

test('an open beside another WebAssembly database takes the spare once the read answered, and a new one is made', async () => {
  let workersAtRead = -1;
  const made = makeSpareHost({}, {
    readDatabaseBytes: async (path: string) => {
      if (path === '/tmp/b.db') workersAtRead = made.workers.length;
      return new Uint8Array([1, 2, 3]);
    }
  });
  const { host, workers, messages } = made;
  await host.start();
  await host.openFromShellPath('/tmp/a.db');
  assert.equal(workers.length, 2);
  await host.openFromShellPath('/tmp/b.db');
  // No worker started for b.db: the spare (worker 1) opened it, and worker 2 is the next spare.
  assert.equal(workersAtRead, 2);
  assert.deepEqual(rpcTargets(messages[1]), ['initializeDatabase']);
  assert.equal(workers.length, 3);
  assert.deepEqual(rpcTargets(messages[2]), []);
  assert.equal((await host.invoke('initialize', []) as { filename: string }).filename, 'b.db');
});

test('a refused read leaves the spare as it was; a spare that failed is not taken', async () => {
  let refuse = false;
  const made = makeSpareHost({}, {
    readDatabaseBytes: async () => {
      if (refuse) throw new Error('ERR_DATABASE_LOG_BESIDE: a log beside the database');
      return new Uint8Array([1]);
    }
  });
  const { host, workers, messages } = made;
  await host.start();
  await host.openFromShellPath('/tmp/a.db');
  refuse = true;
  await assert.rejects(host.openFromShellPath('/tmp/refused.db'), { message: 'a log beside the database', code: 'ERR_DATABASE_LOG_BESIDE' });
  // The open's own worker was never started: the spare was there to take.
  assert.equal(workers.length, 2);
  assert.equal(workers[1].terminated, false);
  assert.deepEqual(rpcTargets(messages[1]), []);
  // The spare reports an error: the next open starts a worker of its own,
  // the failed spare is ended, and none is started again this session.
  workers[1].onerror?.({ message: 'the worker script did not load' });
  refuse = false;
  await host.openFromShellPath('/tmp/c.db');
  assert.deepEqual(rpcTargets(messages[1]), [], 'the failed spare was not used');
  assert.equal(workers[1].terminated, true);
  assert.deepEqual(rpcTargets(messages[2]), ['initializeDatabase']);
  assert.equal(workers.length, 3);
});

test('a call and a Save that name their database go there, whichever one is active', async () => {
  const { host, saved } = makeHost({ updateCell: () => 1, exportDatabase: (args) => new Uint8Array([args[0] === 'a.db' ? 1 : 2]) });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/a.db');
  const a = host.activeDatabaseId()!;
  await host.openFromShellPath('/tmp/b.db');
  const dirty = () => host.listDatabases().filter(entry => entry.isDirty).map(entry => entry.name);
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576], a);
  assert.deepEqual(dirty(), ['a.db']);
  assert.deepEqual(await host.saveToDisk(a), { success: true, savedAs: 'a.db' });
  assert.deepEqual([saved.path, saved.bytes, dirty()], ['/tmp/a.db', new Uint8Array([1]), []]);
  await host.closeDatabase(a);
  // Closed: refused by name, never run on the active one.
  await assert.rejects(host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576], a), /was closed before the change was made/);
  assert.deepEqual(await host.saveToDisk(a), { success: false, reason: 'no-database' });
  assert.deepEqual(dirty(), []);
});

test('a boot placeholder kept as a tab is not taken by an open made from another database', async () => {
  // Edited, so the first open keeps it; its edit undone, so it is clean again;
  // another database active, so the open's commit does not replace it.
  const { host, workers } = makeHost({
    updateCell: () => 1,
    undoModification: () => ({ success: true }),
    fetchSchema: () => ({ tables: [], views: [], indexes: [] })
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  await host.openFromShellPath('/tmp/a.db');
  const placeholder = host.listDatabases().find(entry => entry.name === 'untitled.db')!;
  const a = host.listDatabases().find(entry => entry.name === 'a.db')!;
  await host.setActiveDb(placeholder.dbId);
  await host.invoke('triggerUndo', []);
  assert.equal(host.listDatabases().find(entry => entry.name === 'untitled.db')!.isDirty, false);
  await host.setActiveDb(a.dbId);
  await host.openFromShellPath('/tmp/b.db');
  assert.deepEqual(host.listDatabases().map(entry => entry.name).sort(), ['a.db', 'b.db', 'untitled.db']);
  // The placeholder still has its engine: it answers.
  await host.setActiveDb(placeholder.dbId);
  assert.deepEqual(await host.invoke('fetchSchema', []), { tables: [], views: [], indexes: [] });
  assert.equal(workers[0].terminated, false);
});

test('a boot placeholder an open took the worker of is removed at its commit, whichever database is active then', async () => {
  let host: ReturnType<typeof makeHost>['host'];
  let firstDbId: string | null = null;
  const made = makeHost({
    initializeDatabase: (args) => {
      // The user moves to another database while the open's initializeDatabase runs.
      if ((args[0] as string) === 'b.db' && firstDbId !== null) void host.setActiveDb(firstDbId);
      return { isReadOnly: false, storage: 'memory' };
    },
    updateCell: () => 1,
    undoModification: () => ({ success: true }),
    fetchSchema: () => ({ tables: [], views: [], indexes: [] })
  });
  host = made.host;
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  await host.openFromShellPath('/tmp/a.db');
  firstDbId = host.listDatabases().find(entry => entry.name === 'a.db')!.dbId;
  const placeholder = host.listDatabases().find(entry => entry.name === 'untitled.db')!;
  // The placeholder clean again, and the active database: the open takes its worker.
  await host.setActiveDb(placeholder.dbId);
  await host.invoke('triggerUndo', []);
  const workersBefore = made.workers.length;
  await host.openFromShellPath('/tmp/b.db');
  assert.equal(made.workers.length, workersBefore);
  // Gone, not left as a tab with no engine.
  assert.deepEqual(host.listDatabases().map(entry => entry.name).sort(), ['a.db', 'b.db']);
  for (const entry of host.listDatabases()) {
    await host.setActiveDb(entry.dbId);
    assert.deepEqual(await host.invoke('fetchSchema', []), { tables: [], views: [], indexes: [] });
  }
});

test('a boot placeholder with a call in flight or an edit keeps its worker, and is refused as closed once an open took it', async () => {
  // A call in flight: the open starts a worker of its own.
  {
    const { host, workers } = makeHost({ fetchSchema: () => NO_REPLY });
    await host.start();
    void host.invoke('fetchSchema', []).catch(() => {});
    await host.openFromShellPath('/tmp/busy.db');
    assert.equal(workers.length, 2);
  }
  // An edit (the tracker records it): kept, with its worker.
  {
    const { host, workers } = makeHost({ updateCell: () => 1 });
    await host.start();
    host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
    await host.invoke('updateCell', ['t', 1, 'c', 'v', 'old', 1048576]);
    assert.equal(host.hasUnsavedChanges(), true);
    await host.openFromShellPath('/tmp/edited.db');
    assert.equal(workers.length, 2);
    assert.equal(workers[0].terminated, false);
    assert.deepEqual(host.listDatabases().map(entry => entry.name).sort(), ['edited.db', 'untitled.db']);
  }
  // Taken: while the open's initializeDatabase runs, a call on the
  // placeholder (still the active database) is refused, never sent.
  {
    let during: Promise<unknown> | null = null;
    let host: ReturnType<typeof makeHost>['host'];
    const made = makeHost({
      initializeDatabase: (args) => {
        if ((args[1] as { content?: Uint8Array }).content) during = host.invoke('fetchSchema', []).then(() => 'answered', (error: Error) => error.message);
        return { isReadOnly: false, storage: 'memory' };
      },
      fetchSchema: () => ({ tables: [], views: [], indexes: [] })
    });
    host = made.host;
    await host.start();
    await host.openFromShellPath('/tmp/taken.db');
    assert.match(String(await during), /Cannot run fetchSchema: the database "untitled.db" is closed/);
    assert.equal(made.posted.filter(envelope => envelope.content.targetMethod === 'fetchSchema').length, 0);
  }
});

test('unknown methods forward to the worker verbatim', async () => {
  const { host, posted } = makeHost({ fetchSchema: () => ({ tables: [], views: [], indexes: [] }) });
  await host.start();
  const schema = await host.invoke('fetchSchema', []);
  assert.deepEqual(schema, { tables: [], views: [], indexes: [] });
  assert.equal(posted.at(-1)!.content.targetMethod, 'fetchSchema');
});

test('getExtensionSettings maps stored keys onto the VS Code wire shape', async () => {
  const { host } = makeHost({}, { loadSettings: async () => ({ doubleClickBehavior: 'modal', instantCommit: 'always' }) });
  await host.start();
  const settings = await host.invoke('getExtensionSettings', []) as Record<string, unknown>;
  // hostBridge.ts parity: panel-facing keys, not the persisted config keys.
  // consoleHistory has no VS Code twin — the SQL console is desktop-only.
  // defaultPageSize/maxInlineCellBytes/sidebarWidth were declared in
  // DEFAULT_SETTINGS and delivered to nobody, which is exactly why all three
  // read as inert settings; they are part of the wire shape now.
  // cellEditBehaviorOptions/autoCommitSupported are the 1.7.2 keys the
  // settings panel builds its controls from: no VS Code editor tab here, and
  // auto-commit is real (unlike the web demo).
  assert.deepEqual(settings, {
    autoCommit: true,
    cellEditBehavior: 'modal',
    fileOperations: 'native',
    cellEditBehaviorOptions: ['inline', 'modal'],
    autoCommitSupported: true,
    theme: 'system',
    defaultPageSize: 5000,
    maxInlineCellBytes: 1048576,
    sidebarWidth: 0,
    consoleHistory: []
  });
});

test('updateExtensionSetting persists the delta through the bridge', async () => {
  const { host, saved } = makeHost({});
  await host.start();
  await host.invoke('updateExtensionSetting', ['doubleClickBehavior', 'modal']);
  assert.deepEqual(saved.settings, { doubleClickBehavior: 'modal' });
  const settings = await host.invoke('getExtensionSettings', []) as Record<string, unknown>;
  assert.equal(settings.cellEditBehavior, 'modal');
});

test('updateExtensionSetting translates autoCommit onto instantCommit', async () => {
  const { host, saved } = makeHost({});
  await host.start();
  await host.invoke('updateExtensionSetting', ['autoCommit', true]);
  assert.deepEqual(saved.settings, { instantCommit: 'always' });
  let settings = await host.invoke('getExtensionSettings', []) as Record<string, unknown>;
  assert.equal(settings.autoCommit, true);
  await host.invoke('updateExtensionSetting', ['autoCommit', false]);
  assert.deepEqual(saved.settings, { instantCommit: null });   // back to its default: out of the file
  settings = await host.invoke('getExtensionSettings', []) as Record<string, unknown>;
  assert.equal(settings.autoCommit, false);
});

/**
 * Two windows of one app over one settings.json: `file` is what the shell's
 * save_settings and load_settings make of it (lib.rs merge_settings), and a
 * window hears of another's save, never of its own.
 */
function twoWindows(file: Record<string, unknown>) {
  const listeners: Array<(() => void) | undefined> = [];
  const saves: Array<Record<string, unknown>[]> = [[], []];
  const themes: unknown[][] = [[], []];
  const windows = [0, 1].map(at => {
    const { host, saved } = makeHost({ updateCell: () => 1, exportDatabase: () => new Uint8Array([9]) }, {
      loadSettings: async () => ({ ...file }),
      saveSettings: async (changes: Record<string, unknown>) => {
        saves[at].push(changes);
        for (const [key, value] of Object.entries(changes)) {
          if (value === null) delete file[key];
          else file[key] = value;
        }
        listeners[1 - at]?.();
      },
      onSettingsChanged: (handler: () => void) => { listeners[at] = handler; }
    });
    host.setWebviewMethods({
      refreshContent: async () => ({ success: true }),
      updateTheme: async (value: unknown) => { themes[at].push(value); }
    });
    return { host, saved };
  });
  return { windows, saves, themes };
}
const settled = () => new Promise(resolve => setTimeout(resolve, 5));

test('auto-commit turned off in one window is off in the other one, and stays off', async () => {
  const file: Record<string, unknown> = { instantCommit: 'always', maxFileSize: 0 };
  const { windows: [a, b], saves, themes } = twoWindows(file);
  await a.host.start();
  await b.host.start();
  await b.host.openFromShellPath('/tmp/b.db');

  await a.host.invoke('updateExtensionSetting', ['autoCommit', false]);
  await settled();
  // The other window stops writing each edit into its file.
  await b.host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  assert.equal(b.saved.path, undefined, 'the edit waits for a save');
  assert.equal(b.host.hasUnsavedChanges(), true);
  assert.deepEqual(saves[1], [], 'hearing of a setting saves nothing');

  // What it saves for itself afterwards brings nothing back, and takes out
  // nothing the user put into the file by hand.
  await b.host.invoke('updateExtensionSetting', ['consoleHistory', ['SELECT 1']]);
  await b.host.invoke('updateExtensionSetting', ['theme', 'nord']);
  await settled();
  assert.deepEqual(file, { maxFileSize: 0, consoleHistory: ['SELECT 1'], theme: 'nord' });
  assert.deepEqual(themes, [['nord'], []]);
});

test('a setting read while this window saves its own change does not take it back', async () => {
  const answers: Array<() => void> = [];
  let file: Record<string, unknown> = {};
  let changed = () => {};
  const { host, saved } = makeHost({ updateCell: () => 1, exportDatabase: () => new Uint8Array([9]) }, {
    loadSettings: async () => {
      const read = { ...file };
      if (answers.length > 0 || Object.keys(file).length > 0) await new Promise<void>(answer => answers.push(answer));
      return read;
    },
    saveSettings: async (changes: Record<string, unknown>) => { file = { ...file, ...changes }; },
    onSettingsChanged: (handler: () => void) => { changed = handler; }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/w.db');

  // Another window turned auto-commit on; this window turns it off while it
  // still waits for the answer that says so.
  file = { instantCommit: 'always' };
  changed();
  await settled();
  await host.invoke('updateExtensionSetting', ['autoCommit', false]);
  answers[0]?.();
  await settled();
  answers[1]?.();
  await settled();
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  assert.equal(saved.path, undefined, 'the edit waits for a save');
  assert.equal(answers.length, 2, 'the settings were read once more');
});

test('a refused setting goes back alone', async () => {
  const answers: Array<(error?: Error) => void> = [];
  const { host } = makeHost({}, {
    saveSettings: () => new Promise<void>((resolve, reject) => {
      answers.push(error => error ? reject(error) : resolve());
    })
  });
  await host.start();
  const refused = host.invoke('updateExtensionSetting', ['autoCommit', true]);
  const taken = host.invoke('updateExtensionSetting', ['theme', 'nord']);
  await settled();
  answers[1]();
  await taken;
  answers[0](new Error('disk full'));
  await assert.rejects(refused, /disk full/);
  const settings = await host.invoke('getExtensionSettings', []) as Record<string, unknown>;
  assert.equal(settings.autoCommit, false);
  assert.equal(settings.theme, 'nord');
});

test('cell-edit behavior is pushed to the webview at start and on change', async () => {
  const pushed: unknown[] = [];
  const { host } = makeHost({}, { loadSettings: async () => ({ doubleClickBehavior: 'modal' }) });
  host.setWebviewMethods({
    updateCellEditBehavior: async (value: unknown) => { pushed.push(value); return { success: true }; }
  });
  await host.start();
  assert.deepEqual(pushed, ['modal']);
  await host.invoke('updateExtensionSetting', ['doubleClickBehavior', 'vscode']);
  assert.deepEqual(pushed, ['modal', 'vscode']);
});

test('updateCell records an undoable modification; triggerUndo replays it and refreshes the UI', async () => {
  const calls: unknown[][] = [];
  const { host, posted } = makeHost({
    updateCell: () => 7,                       // worker returns (possibly new) rowId
    undoModification: (args) => { calls.push(args); return { success: true }; }
  });
  await host.start();
  let refreshed = 0;
  host.setWebviewMethods({ refreshContent: async () => { refreshed++; return { success: true }; } });

  await host.invoke('updateCell', ['users', 7, 'name', 'Alice2', 'Alice', 1048576]);
  assert.equal(host.hasUnsavedChanges(), true);
  // A single-cell edit rides updateCellBatch (the host never sends updateCell
  // itself), as the one request history-codec.ts encodes: one cell, its new
  // value, and nothing of the page's prior ('Alice'). The old record kept the
  // worker's exact prior and post states (once); the engine keeps them now.
  const edit = posted.filter(envelope => envelope.content.targetMethod === 'updateCellBatch').at(-1)!.content;
  const request = edit.payload[1] as { identity: string; columns: string[]; edits: string; n: number };
  assert.equal(edit.payload[0], 'users');
  assert.deepEqual(request.columns, ['name']);
  assert.equal(request.n, 1);
  assert.deepEqual(decodeCellEditsForTest(request), [{ rowId: 7, column: 'name', value: 'Alice2', operation: 'set' }]);
  assert.equal(request.edits.includes('Alice"'), false);

  await host.invoke('triggerUndo', []);
  assert.equal(refreshed, 1);
  // The undo sends only the entry's handle: the id the edit's answer named.
  assert.equal(posted.at(-1)!.content.targetMethod, 'undoHistoryEntry');
  assert.deepEqual(calls, [[1]]);
});

test('triggerRedo replays the undone modification via redoHistoryEntry', async () => {
  const redone: unknown[][] = [];
  const { host } = makeHost({
    updateCell: () => 7,
    undoModification: () => ({ success: true }),
    redoModification: (args) => { redone.push(args); return { success: true }; }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.invoke('updateCell', ['users', 7, 'name', 'B', 'A', 1048576]);
  await host.invoke('triggerUndo', []);
  await host.invoke('triggerRedo', []);
  assert.deepEqual(redone, [[1]]);
});

// updateCellBatch's entry is built from the worker's answer (the engine's
// history handle and the rows it moved), never from the caller's request
// beyond what the request is: the request carries no prior (a caller's
// `originalValue` can be stale and is not sent), and only the engine knows
// which rows a key write moved and where to. (The row-at-a-time worker
// answered a CellUpdateResult a cell, with prior and post states the entry
// kept; those states live in the engine's TEMP history now.)
test('updateCellBatch descriptor carries the worker\'s authoritative per-cell result, not the caller\'s stale args', async () => {
  const undone: unknown[][] = [];
  const answered: unknown[] = [];
  const { host, posted } = makeHost({
    // The engine's answer: a handle, and the row it moved (the first cell's
    // row, from rowid 5 to 9: a rowid-alias write).
    updateCellBatch: () => ({ history: { id: 41, bytes: 96, cells: 1, rows: 1 }, moved: [[0, 9]] }),
    undoModification: (args) => { undone.push(args); return { success: true }; }
  });
  await host.start();
  host.setWebviewMethods({
    refreshContent: async (...args: unknown[]) => { answered.push(args); return { success: true }; }
  });

  // Caller-supplied args deliberately disagree with the worker's result
  // (stale originalValue, no newRowId at all) to prove the entry is built
  // from the RESULT, not the request.
  const outcomes = await host.invoke('updateCellBatch', ['items', [
    { rowId: 5, column: 'sku', value: 'B', originalValue: 'STALE' }
  ]]);
  // The page's answer, one outcome a cell, rebuilt from the request and the
  // engine's moved rows: newRowId from the worker, args had no such field.
  assert.deepEqual(outcomes, [{ rowId: 5, newRowId: 9, columnName: 'sku' }]);
  const request = posted.filter(envelope => envelope.content.targetMethod === 'updateCellBatch').at(-1)!.content.payload[1] as {
    identity: string; columns: string[]; edits: string; n: number;
  };
  assert.deepEqual(decodeCellEditsForTest(request), [{ rowId: 5, column: 'sku', value: 'B', operation: 'set' }]);
  // Not args' stale 'STALE': the request carries no prior at all.
  assert.equal(JSON.stringify(request).includes('STALE'), false);
  await host.invoke('triggerUndo', []);
  // The undo names the worker's handle, and its refresh the row the edit moved
  // (back from 9 to 5).
  assert.deepEqual(undone, [[41]]);
  assert.deepEqual((answered.at(-1) as unknown[])[2], {
    modificationType: 'cell_update',
    rowIdentity: { table: 'items', removedRowIds: [], movedRowIds: [[9, 5]] }
  });
});

test('updateCellBatch defaults newRowId to the unchanged rowId when the worker result omits it (rowid-table path)', async () => {
  const undone: unknown[][] = [];
  const { host } = makeHost({
    // The engine names only rows whose identity changed: a rowid table's
    // plain edit moves none.
    updateCellBatch: () => ({ history: { id: 3, bytes: 30, cells: 1, rows: 1 }, moved: [] }),
    undoModification: (args) => { undone.push(args); return { success: true }; }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  const outcomes = await host.invoke('updateCellBatch', ['items', [{ rowId: 3, column: 'name', value: 'new' }]]);
  assert.deepEqual(outcomes, [{ rowId: 3, newRowId: 3, columnName: 'name' }]);   // defaulted to rowId, not left undefined
  await host.invoke('triggerUndo', []);
  assert.deepEqual(undone, [[3]]);
});

// Redo-direction coverage: the recorded entry must survive undo→redo intact:
// its redo names the same handle the edit's answer did (the engine replays
// the edit's post states from it).
test('updateCellBatch descriptor survives undo→redo intact: the history handle reaches redoHistoryEntry', async () => {
  const redone: unknown[][] = [];
  const { host, posted } = makeHost({
    updateCellBatch: () => ({ history: { id: 41, bytes: 96, cells: 1, rows: 1 }, moved: [[0, 9]] }),
    undoModification: () => ({ success: true }),
    redoModification: (args) => { redone.push(args); return { success: true }; }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.invoke('updateCellBatch', ['items', [
    { rowId: 5, column: 'sku', value: 'B', originalValue: 'STALE' }
  ]]);
  await host.invoke('triggerUndo', []);
  await host.invoke('triggerRedo', []);

  assert.deepEqual(redone, [[41]]);
  assert.deepEqual(
    posted.map(envelope => envelope.content.targetMethod).filter(method => /HistoryEntry|Modification$/.test(method)),
    ['undoHistoryEntry', 'redoHistoryEntry']
  );
});

// The inserted row's image stays in the engine (worker/engine-history.js):
// the entry keeps the handle and the row's identity, undone and redone by the
// handle's id. (The row-at-a-time worker answered the post-image, which the
// entry carried, once, as insertedRow, and sent back with the undo and redo.)
test('insertRow rides insertRowWithHistory and records the engine\'s handle for undo and redo', async () => {
  const undone: unknown[][] = [];
  const redone: unknown[][] = [];
  const refreshes: unknown[][] = [];
  const { host, posted } = makeHost({
    insertRow: () => 42,   // the direct call's answer; the routed fake answers it with a handle
    undoModification: (args) => { undone.push(args); return { success: true }; },
    redoModification: (args) => { redone.push(args); return { success: true }; }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async (...args: unknown[]) => { refreshes.push(args); return { success: true }; } });

  assert.equal(await host.invoke('insertRow', ['users', { name: 'Bob' }]), 42);
  assert.equal(host.hasUnsavedChanges(), true);
  // The wire carries the history-capturing method, with the undo memory
  // limit the worker enforces before releasing the insert.
  const sent = posted.at(-1)!.content;
  assert.equal(sent.targetMethod, 'insertRowWithHistory');
  assert.equal(sent.payload[0], 'users');
  assert.deepEqual(sent.payload[1], { name: 'Bob' });
  const insertLimit = sent.payload[3] as { limitBytes: number; reservedBytes: number };
  assert.equal(insertLimit.limitBytes, 50 * 1024 * 1024);
  assert.ok(Number.isSafeInteger(insertLimit.reservedBytes) && insertLimit.reservedBytes > 0);

  await host.invoke('triggerUndo', []);
  // The undo names the handle and carries nothing of the row; its refresh
  // names the row it removed.
  assert.equal(posted.at(-1)!.content.targetMethod, 'undoHistoryEntry');
  assert.deepEqual(undone, [[1]]);
  assert.deepEqual((refreshes.at(-1) as unknown[])[2], {
    modificationType: 'row_insert', rowIdentity: { table: 'users', removedRowIds: [42], movedRowIds: [] }
  });

  await host.invoke('triggerRedo', []);
  assert.equal(posted.at(-1)!.content.targetMethod, 'redoHistoryEntry');
  assert.deepEqual(redone, [[1]]);
});

/**
 * The test's decoder of the identities history-codec.ts encodeRowIds encodes
 * (worker.js decodes them for real). Rowid identities only.
 */
function decodeRowIdsForTest(request: { identity: string; ids: string; n: number }): Array<number | string> {
  assert.equal(request.identity, 'rowid', 'the fake worker decodes rowid identities only');
  const ids = JSON.parse(request.ids) as unknown[][];
  assert.equal(ids.length, request.n);
  return ids.map(([id]) => (typeof id === 'number' ? id : String((id as unknown[])[1])));
}

// A delete's images stay in the engine (worker/engine-history.js): the host
// sends the identities as history-codec.ts encodes them, records the engine's
// handle and the page's identities, and undoes and redoes by the handle's id.
// (The row-at-a-time worker answered, and the entry kept, a compact snapshot
// of the rows: asked for with 'snapshots', and sent back with the undo.)
test('deleteRows sends the encoded identities and records the engine\'s handle for undo', async () => {
  const undone: unknown[][] = [];
  const asked: unknown[][] = [];
  const { host, posted } = makeHost({
    deleteRows: (args) => { asked.push(args); return { history: { id: 17, bytes: 120, rows: 1 } }; },
    undoModification: (args) => { undone.push(args); return { success: true }; }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.invoke('deleteRows', ['users', [1]]);
  assert.equal(asked[0].length, 3);
  assert.equal(asked[0][0], 'users');
  assert.deepEqual(decodeRowIdsForTest(asked[0][1] as Parameters<typeof decodeRowIdsForTest>[0]), [1]);
  await host.invoke('triggerUndo', []);
  // The undo names the handle, and carries nothing of the row.
  assert.equal(posted.at(-1)!.content.targetMethod, 'undoHistoryEntry');
  assert.deepEqual(undone, [[17]]);
});

// The recorded entry must survive undo→redo intact: its redo names the same
// handle (the engine re-deletes only rows still exactly their images).
test('deleteRows keeps its handle through undo→redo so triggerRedo can re-delete', async () => {
  const redone: unknown[][] = [];
  const { host, posted } = makeHost({
    deleteRows: () => ({ history: { id: 17, bytes: 120, rows: 1 } }),
    undoModification: () => ({ success: true }),
    redoModification: (args) => { redone.push(args); return { success: true }; }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.invoke('deleteRows', ['users', [1]]);
  await host.invoke('triggerUndo', []);
  await host.invoke('triggerRedo', []);
  assert.deepEqual(redone, [[17]]);
  assert.deepEqual(
    posted.map(envelope => envelope.content.targetMethod).filter(method => /HistoryEntry|Modification$/.test(method)),
    ['undoHistoryEntry', 'redoHistoryEntry']
  );
});

test('DDL operations are barriers: undo stops at them', async () => {
  const { host } = makeHost({ addColumn: () => ({ success: true }), undoModification: () => ({ success: true }) });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.invoke('addColumn', ['users', 'extra', 'TEXT', null]);
  const result = await host.invoke('triggerUndo', []) as { performed: boolean };
  assert.equal(result.performed, false);   // barrier blocks stepping back
});

test('insertRowBatch is a barrier: undo stops at it', async () => {
  const { host } = makeHost({ insertRowBatch: () => ({ success: true }), undoModification: () => ({ success: true }) });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.invoke('insertRowBatch', ['users', [{ name: 'x' }]]);
  const result = await host.invoke('triggerUndo', []) as { performed: boolean };
  assert.equal(result.performed, false);   // no undo/redo design yet — barrier-by-default
});

// createView/editView/dropView descriptors must hold real ViewDefinition
// OBJECTS (identifier/sql/selectSql/triggers — src/core/types.ts:196), never
// the raw SELECT-body string the user typed. applyViewHistoryState's CAS
// guard (assertViewDefinitionStateCurrent, src/core/view-utils.ts:919)
// compares `expected.sql` byte-for-byte against sqlite_schema's stored
// CREATE VIEW text, so a bare string there would always fail the guard.
test('createView records the worker-returned ViewDefinition object (not the raw SQL string) for undo', async () => {
  const undone: unknown[][] = [];
  const viewDef = {
    identifier: 'v_active',
    sql: 'CREATE VIEW "v_active" AS SELECT * FROM users WHERE active = 1',
    selectSql: 'SELECT * FROM users WHERE active = 1',
    triggers: []
  };
  const { host } = makeHost({
    createView: () => viewDef,   // createView's own return IS the post-create ViewDefinition
    undoModification: (args) => { undone.push(args); return { success: true }; }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.invoke('createView', ['v_active', 'SELECT * FROM users WHERE active = 1']);
  await host.invoke('triggerUndo', []);
  const mod = (undone[0] as unknown[])[0] as Record<string, unknown>;
  assert.equal(mod.modificationType, 'view_create');
  assert.deepEqual(mod.viewDefAfter, viewDef);
  assert.equal((mod.viewDefAfter as Record<string, unknown>).sql, viewDef.sql);
});

// Redo-direction coverage: redoModification's view_create case
// (worker.js ~line 2204) reads viewDefAfter to replay the create — must
// survive undo→redo as the real object, not be dropped or stringified.
test('createView descriptor survives undo→redo intact: ViewDefinition object (with .sql) reaches redoModification', async () => {
  const redone: unknown[][] = [];
  const viewDef = {
    identifier: 'v_active',
    sql: 'CREATE VIEW "v_active" AS SELECT * FROM users WHERE active = 1',
    selectSql: 'SELECT * FROM users WHERE active = 1',
    triggers: []
  };
  const { host } = makeHost({
    createView: () => viewDef,
    undoModification: () => ({ success: true }),
    redoModification: (args) => { redone.push(args); return { success: true }; }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.invoke('createView', ['v_active', 'SELECT * FROM users WHERE active = 1']);
  await host.invoke('triggerUndo', []);
  await host.invoke('triggerRedo', []);

  assert.equal(redone.length, 1);
  const mod = (redone[0] as unknown[])[0] as Record<string, unknown>;
  assert.equal(mod.modificationType, 'view_create');
  assert.deepEqual(mod.viewDefAfter, viewDef);
  assert.equal((mod.viewDefAfter as Record<string, unknown>).sql, viewDef.sql);
});

test('editView records the worker-returned {before, after} ViewDefinition pair for undo', async () => {
  const undone: unknown[][] = [];
  const before = {
    identifier: 'v1', sql: 'CREATE VIEW "v1" AS SELECT a FROM t', selectSql: 'SELECT a FROM t', triggers: []
  };
  const after = {
    identifier: 'v1', sql: 'CREATE VIEW "v1" AS SELECT a, b FROM t', selectSql: 'SELECT a, b FROM t', triggers: []
  };
  const { host } = makeHost({
    // editView's own result is { before, after } (types.ts ViewEditResult) —
    // no separate getViewDefinition pre-fetch is registered here, which also
    // proves desktop-host.js no longer makes that call (it would throw
    // "no fake for getViewDefinition" if it still did).
    editView: () => ({ before, after }),
    undoModification: (args) => { undone.push(args); return { success: true }; }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.invoke('editView', ['v1', 'SELECT a, b FROM t']);
  await host.invoke('triggerUndo', []);
  const mod = (undone[0] as unknown[])[0] as Record<string, unknown>;
  assert.equal(mod.modificationType, 'view_edit');
  assert.deepEqual(mod.viewDefBefore, before);
  assert.deepEqual(mod.viewDefAfter, after);
});

// Redo-direction coverage: redoModification's view_edit case
// (worker.js ~line 2211) requires BOTH viewDefBefore and viewDefAfter to
// replay the edit — must survive undo→redo as the real objects.
test('editView descriptor survives undo→redo intact: {before, after} ViewDefinitions reach redoModification', async () => {
  const redone: unknown[][] = [];
  const before = {
    identifier: 'v1', sql: 'CREATE VIEW "v1" AS SELECT a FROM t', selectSql: 'SELECT a FROM t', triggers: []
  };
  const after = {
    identifier: 'v1', sql: 'CREATE VIEW "v1" AS SELECT a, b FROM t', selectSql: 'SELECT a, b FROM t', triggers: []
  };
  const { host } = makeHost({
    editView: () => ({ before, after }),
    undoModification: () => ({ success: true }),
    redoModification: (args) => { redone.push(args); return { success: true }; }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.invoke('editView', ['v1', 'SELECT a, b FROM t']);
  await host.invoke('triggerUndo', []);
  await host.invoke('triggerRedo', []);

  assert.equal(redone.length, 1);
  const mod = (redone[0] as unknown[])[0] as Record<string, unknown>;
  assert.equal(mod.modificationType, 'view_edit');
  assert.deepEqual(mod.viewDefBefore, before);
  assert.deepEqual(mod.viewDefAfter, after);
});

test('dropView records the worker-returned pre-drop ViewDefinition for undo', async () => {
  const undone: unknown[][] = [];
  const before = {
    identifier: 'v2', sql: 'CREATE VIEW "v2" AS SELECT * FROM t2', selectSql: 'SELECT * FROM t2', triggers: []
  };
  const { host } = makeHost({
    dropView: () => before,   // dropView's own return IS the pre-drop ViewDefinition
    undoModification: (args) => { undone.push(args); return { success: true }; }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.invoke('dropView', ['v2']);
  await host.invoke('triggerUndo', []);
  const mod = (undone[0] as unknown[])[0] as Record<string, unknown>;
  assert.equal(mod.modificationType, 'view_drop');
  assert.deepEqual(mod.viewDefBefore, before);
});

// Redo-direction coverage (the rest of the class a review flagged):
// redoModification's view_drop case (worker.js ~line
// 2218) reads viewDefBefore to replay the drop — must survive undo→redo.
test('dropView descriptor survives undo→redo intact: pre-drop ViewDefinition reaches redoModification', async () => {
  const redone: unknown[][] = [];
  const before = {
    identifier: 'v2', sql: 'CREATE VIEW "v2" AS SELECT * FROM t2', selectSql: 'SELECT * FROM t2', triggers: []
  };
  const { host } = makeHost({
    dropView: () => before,
    undoModification: () => ({ success: true }),
    redoModification: (args) => { redone.push(args); return { success: true }; }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.invoke('dropView', ['v2']);
  await host.invoke('triggerUndo', []);
  await host.invoke('triggerRedo', []);

  assert.equal(redone.length, 1);
  const mod = (redone[0] as unknown[])[0] as Record<string, unknown>;
  assert.equal(mod.modificationType, 'view_drop');
  assert.deepEqual(mod.viewDefBefore, before);
});

test('open → edit → saveToDisk writes exported bytes to the opened path and checkpoints', async () => {
  const bytes = new Uint8Array([9, 9, 9]);
  const { host, saved } = makeHost({ exportDatabase: () => bytes, updateCell: () => 1 });
  await host.start();
  const opened = await host.openDatabaseViaDialog();
  assert.equal(opened, true);
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  const ok = await host.saveToDisk();
  assert.equal(ok.success, true);
  assert.equal(saved.path, '/tmp/x.db');
  assert.deepEqual(saved.bytes, bytes);
  assert.equal(host.hasUnsavedChanges(), false);
});

/**
 * A WebAssembly host over one cell that keeps its value, whose file writes
 * wait for `write()`: whether the database is unsaved can be held to what the
 * file holds. `tick` lets everything already answered settle.
 */
async function hostWithSlowWrites(bridgeOverrides: Record<string, unknown> = {}, engine: Record<string, (args: unknown[]) => unknown> = {}) {
  const cell = { value: 'original', file: 'original' };
  const undo: string[] = [];
  const redo: string[] = [];
  const writes: Array<{ image: string; done: () => void; fail: (error: Error) => void }> = [];
  const write = (bytes: Uint8Array, target: string | undefined) => new Promise<string | undefined>((resolve, reject) => {
    const image = new TextDecoder().decode(bytes);
    writes.push({ image, done: () => { cell.file = image; resolve(target); }, fail: reject });
  });
  const made = makeHost({
    updateCell: (args) => { undo.push(cell.value); redo.length = 0; cell.value = String(args[3]); return 1; },
    undoModification: () => { redo.push(cell.value); cell.value = undo.pop()!; return { success: true }; },
    redoModification: () => { undo.push(cell.value); cell.value = redo.pop()!; return { success: true }; },
    exportDatabase: () => new TextEncoder().encode(cell.value),
    ...engine
  }, {
    saveDatabase: (_path: string, bytes: Uint8Array) => write(bytes, undefined),
    saveDatabaseAs: (_name: string, bytes: Uint8Array) => write(bytes, '/tmp/as.db'),
    ...bridgeOverrides
  });
  await made.host.start();
  made.host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  const tick = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
  const editTo = (value: string) => made.host.invoke('updateCell', ['t', 1, 'c', value, null, 1048576]);
  const isDirty = () => made.host.listDatabases()[0].isDirty;
  return { ...made, cell, writes, tick, editTo, isDirty };
}

test('an edit made while a Save writes the file stays unsaved, and the next Save writes it', async () => {
  const { host, cell, writes, tick, editTo, isDirty } = await hostWithSlowWrites();
  await host.openFromShellPath('/tmp/a.db');
  await editTo('first');
  const save = host.saveToDisk();
  await tick();
  assert.equal(writes[0].image, 'first');
  await editTo('second');
  writes[0].done();
  assert.equal((await save).success, true);
  assert.deepEqual([cell.file, isDirty()], ['first', true]);
  const next = host.saveToDisk();
  await tick();
  writes[1].done();
  await next;
  assert.deepEqual([cell.file, isDirty()], ['second', false]);
});

test('more edits than the history holds, made while a Save writes the file, stay unsaved', async () => {
  const { host, cell, writes, tick, editTo, isDirty } = await hostWithSlowWrites();
  await host.openFromShellPath('/tmp/a.db');
  await editTo('first');
  const save = host.saveToDisk();
  await tick();
  for (let edit = 1; edit <= 101; edit++) await editTo(`later ${edit}`);
  writes[0].done();
  await save;
  assert.equal(isDirty(), true);
  while ((await host.invoke('triggerUndo', []) as { performed: boolean }).performed) { /* all that is left */ }
  assert.deepEqual([cell.file, cell.value, isDirty()], ['first', 'later 1', true]);
});

test('an edit made while a database without a file is being saved to a new one stays unsaved', async () => {
  const { host, cell, writes, tick, editTo, isDirty } = await hostWithSlowWrites();
  await editTo('first');
  const save = host.saveToDisk();
  await tick();
  await editTo('second');   // while the save dialog is open
  writes[0].done();
  assert.deepEqual(await save, { success: true, savedAs: 'as.db' });
  assert.deepEqual([cell.file, isDirty()], ['first', true]);
});

test('Saves on each edit write the file one after another, the newest image last', async () => {
  const { host, cell, writes, tick, editTo, isDirty } = await hostWithSlowWrites({ loadSettings: async () => ({ instantCommit: 'always' }) });
  await host.openFromShellPath('/tmp/a.db');
  const first = editTo('first');
  await tick();
  const second = editTo('second');
  await tick();
  assert.deepEqual(writes.map(write => write.image), ['first'], 'the second waits for the first');
  // A refused write keeps its edit, which is answered as made, and holds up nothing.
  writes[0].fail(new Error('disk full'));
  await first;
  assert.equal(isDirty(), true);
  await tick();
  assert.deepEqual(writes.map(write => write.image), ['first', 'second']);
  writes[1].done();
  await second;
  assert.deepEqual([cell.file, isDirty()], ['second', false]);
});

// The maxFileSize bound is the SHELL's to enforce (read_database_bytes refuses
// before it allocates, native_open before it spawns): the host's job is to
// hand the configured bound to both lanes and surface the refusal sentence.
const SIZE_REFUSAL = "ERR_FILE_TOO_LARGE: File size (5.00 MB) exceeds the maximum allowed size (1.00 MB). "
  + "Configure 'maxFileSize' in settings.json (0 = unlimited) to increase the limit.";
const SIZE_SENTENCE = SIZE_REFUSAL.slice('ERR_FILE_TOO_LARGE: '.length);

test('openDatabaseViaDialog hands the configured maxFileSize to the shell read and surfaces its refusal without the code', async () => {
  const reads: unknown[][] = [];
  const { host } = makeHost(
    {},
    {
      pickDatabase: async () => ({ path: '/tmp/huge.db', name: 'huge.db', size: 5 * 1024 * 1024 }),
      readDatabaseBytes: async (...args: unknown[]) => { reads.push(args); throw new Error(SIZE_REFUSAL); },
      loadSettings: async () => ({ maxFileSize: 1 })   // 1 MiB cap
    }
  );
  await host.start();
  await assert.rejects(() => host.openDatabaseViaDialog(), (error: Error & { code?: string }) => {
    assert.equal(error.message, SIZE_SENTENCE);
    assert.equal(error.code, 'ERR_FILE_TOO_LARGE');
    return true;
  });
  assert.deepEqual(reads, [['/tmp/huge.db', 1024 * 1024]]);     // the bound in bytes rides the read
  assert.deepEqual(host.listDatabases().map(d => d.name), ['untitled.db']);   // nothing was registered
});

test('maxFileSize is sanitized before it reaches the shell: 0 = unlimited, non-numbers and negatives fall back to the default, the ceiling is 4000 MiB', async () => {
  const MIB = 1024 * 1024;
  for (const [configured, expected] of [
    [undefined, 4000 * MIB],
    [0, 0],
    [1, MIB],
    [99999, 4000 * MIB],
    ['abc', 4000 * MIB],
    [-5, 4000 * MIB],
    [Number.NaN, 4000 * MIB]
  ] as Array<[unknown, number]>) {
    const bounds: unknown[] = [];
    const { host } = makeHost({}, {
      readDatabaseBytes: async (_p: string, maxBytes: unknown) => { bounds.push(maxBytes); return new Uint8Array([1]); },
      loadSettings: async () => (configured === undefined ? {} : { maxFileSize: configured })
    });
    await host.start();
    host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
    await host.openFromShellPath('/tmp/x.db');
    assert.deepEqual(bounds, [expected], `maxFileSize=${String(configured)}`);
  }
});

test('refreshFile re-reads a WebAssembly database under the configured maxFileSize and keeps it open when the shell refuses', async () => {
  // The file may have grown or been replaced since it was opened: the refresh
  // read carries the same bound as the open's, so the shell refuses it before
  // it allocates, and the refusal comes before the engine is touched.
  const reads: unknown[][] = [];
  const { host, posted } = makeHost({}, {
    readDatabaseBytes: async (...args: unknown[]) => {
      reads.push(args);
      if (reads.length > 1) throw new Error(SIZE_REFUSAL);
      return new Uint8Array([1, 2, 3]);
    },
    loadSettings: async () => ({ maxFileSize: 1 })   // 1 MiB cap
  });
  await host.start();
  await host.openDatabaseViaDialog();
  const inits = posted.filter(p => p.content.targetMethod === 'initializeDatabase').length;
  await assert.rejects(() => host.invoke('refreshFile', []), (error: Error & { code?: string }) => {
    assert.equal(error.message, SIZE_SENTENCE);
    assert.equal(error.code, 'ERR_FILE_TOO_LARGE');
    return true;
  });
  assert.deepEqual(reads, [['/tmp/x.db', 1024 * 1024], ['/tmp/x.db', 1024 * 1024]]);
  assert.equal(posted.filter(p => p.content.targetMethod === 'initializeDatabase').length, inits);
  assert.ok(host.listDatabases().some(d => d.name === 'x.db'));
  const state = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(state.connected, true);
  assert.equal(state.filename, 'x.db');
});

test('exportDb routes exported bytes through bridge.saveFileAs', async () => {
  let savedAs: { name?: string; len?: number } = {};
  const { host } = makeHost(
    { exportDatabase: () => new Uint8Array([1]) },
    { saveFileAs: async (name: string, b: Uint8Array) => { savedAs = { name, len: b.byteLength }; return '/tmp/e.db'; } }
  );
  await host.start();
  await host.openDatabaseViaDialog();
  await host.invoke('exportDb', ['x.db']);
  assert.equal(savedAs.name, 'x.db');
  assert.equal(savedAs.len, 1);
});

test('saveFile reports the picked filename', async () => {
  const { host } = makeHost({}, { saveFileAs: async () => '/tmp/picked-name.bin' });
  await host.start();
  const res = await host.invoke('saveFile', ['default.bin', new Uint8Array([1])]) as Record<string, unknown>;
  assert.deepEqual(res, { success: true, savedAs: 'picked-name.bin' });
});

test('refreshFile re-reads the current file from disk and reinitializes the worker', async () => {
  const { host, posted } = makeHost({});
  await host.start();
  await host.openDatabaseViaDialog();
  const before = posted.filter(p => p.content.targetMethod === 'initializeDatabase').length;
  await host.invoke('refreshFile', []);
  const after = posted.filter(p => p.content.targetMethod === 'initializeDatabase').length;
  assert.equal(after, before + 1);
});

test('exportTable assembles worker chunks and saves via bridge.saveFileAs', async () => {
  let savedAs: { name?: string; text?: string } = {};
  const { host } = makeHost(
    { exportTable: () => ({ contentChunks: ['a,b\n', '1,2\n'], filename: 'users.csv', mimeType: 'text/csv' }) },
    { saveFileAs: async (name: string, b: Uint8Array) => { savedAs = { name, text: new TextDecoder().decode(b) }; return '/tmp/u.csv'; } }
  );
  await host.start();
  await host.invoke('exportTable', [{ table: 'users' }, ['a', 'b'], null, null, { format: 'csv' }]);
  assert.equal(savedAs.name, 'users.csv');
  assert.equal(savedAs.text, 'a,b\n1,2\n');
});

test('exportTable asks a WebAssembly worker for UTF-8 chunks and saves their bytes joined', async () => {
  const file = new TextEncoder().encode('a,b\né,世界\n');
  let saved: Uint8Array | undefined;
  let recordedArgs: unknown[] = [];
  const { host } = makeHost(
    {
      exportTable: (args: unknown[]) => {
        recordedArgs = args;
        // The second chunk starts inside a character.
        return { contentChunks: [file.slice(0, 5), file.slice(5)], filename: 'users.csv', mimeType: 'text/csv' };
      }
    },
    { saveFileAs: async (_name: string, b: Uint8Array) => { saved = b; return '/tmp/u.csv'; } }
  );
  await host.start();
  await host.invoke('exportTable', [{ table: 'users' }, ['a', 'b'], null, null, { format: 'csv' }]);
  assert.equal((recordedArgs[4] as Record<string, unknown>).utf8Chunks, true);
  assert.deepEqual(Array.from(saved ?? []), Array.from(file));
});

test('exportTable injects the desktop export cap while preserving caller-passed options', async () => {
  let recordedArgs: unknown[] = [];
  const { host } = makeHost(
    {
      exportTable: (args: unknown[]) => {
        recordedArgs = args;
        return { contentChunks: [], filename: 'users.csv', mimeType: 'text/csv' };
      }
    },
    { saveFileAs: async () => '/tmp/u.csv' }
  );
  await host.start();
  await host.invoke(
    'exportTable',
    [{ table: 'users' }, ['a', 'b'], null, null, { format: 'csv', header: false }]
  );
  const exportOptions = recordedArgs[4] as Record<string, unknown>;
  assert.equal(exportOptions.maxExportBytes, 536870912);
  // Host policy must override, not replace: caller-passed keys still survive the spread.
  assert.equal(exportOptions.format, 'csv');
  assert.equal(exportOptions.header, false);
});

test('exportTable host cap wins over a conflicting caller-passed maxExportBytes', async () => {
  let recordedArgs: unknown[] = [];
  const { host } = makeHost(
    {
      exportTable: (args: unknown[]) => {
        recordedArgs = args;
        return { contentChunks: [], filename: 'users.csv', mimeType: 'text/csv' };
      }
    },
    { saveFileAs: async () => '/tmp/u.csv' }
  );
  await host.start();
  // No live caller passes maxExportBytes today, but if one ever did, host
  // policy must still win rather than merge under a smaller caller value.
  await host.invoke(
    'exportTable',
    [{ table: 'users' }, ['a', 'b'], null, null, { format: 'csv', maxExportBytes: 1 }]
  );
  const exportOptions = recordedArgs[4] as Record<string, unknown>;
  assert.equal(exportOptions.maxExportBytes, 536870912);
});

test('theme defaults to system and round-trips through the wire shape', async () => {
  const { host, saved } = makeHost({});
  await host.start();
  let settings = await host.invoke('getExtensionSettings', []) as Record<string, unknown>;
  assert.equal(settings.theme, 'system');
  await host.invoke('updateExtensionSetting', ['theme', 'nord']);
  assert.deepEqual(saved.settings, { theme: 'nord' });
  settings = await host.invoke('getExtensionSettings', []) as Record<string, unknown>;
  assert.equal(settings.theme, 'nord');
});

test('stored theme loads at start', async () => {
  const { host } = makeHost({}, { loadSettings: async () => ({ theme: 'solarized' }) });
  await host.start();
  const settings = await host.invoke('getExtensionSettings', []) as Record<string, unknown>;
  assert.equal(settings.theme, 'solarized');
});

test('openFromShellPath reads through the bridge and boots the database', async () => {
  const reads: string[] = [];
  const { host, posted } = makeHost({}, {
    readDatabaseBytes: async (p: string) => { reads.push(p); return new Uint8Array([1]); }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/from-finder.db');
  assert.deepEqual(reads, ['/tmp/from-finder.db']);
  assert.equal(posted.at(-1)!.content.targetMethod !== undefined, true);
  const init = await host.invoke('initialize', []);
  assert.equal((init as { filename: string }).filename, 'from-finder.db');
});

test('runConsole with mutations records a barrier and refreshes', async () => {
  const { host } = makeHost({
    runConsole: () => ({ results: [], mutated: true, changes: 2, durationMs: 1 })
  });
  await host.start();
  let refreshed = 0;
  host.setWebviewMethods({ refreshContent: async () => { refreshed++; return { success: true }; } });
  const res = await host.invoke('runConsole', ['INSERT ...', {}]) as Record<string, unknown>;
  assert.equal(res.mutated, true);
  assert.equal(host.hasUnsavedChanges(), true);
  assert.equal(refreshed, 1);
});

test('runConsole without mutations stays clean', async () => {
  const { host } = makeHost({
    runConsole: () => ({ results: [{ headers: ['1'], rows: [[1]], truncated: false }], mutated: false, changes: 0, durationMs: 1 })
  });
  await host.start();
  let refreshed = 0;
  host.setWebviewMethods({ refreshContent: async () => { refreshed++; return { success: true }; } });
  await host.invoke('runConsole', ['SELECT 1', {}]);
  assert.equal(host.hasUnsavedChanges(), false);
  assert.equal(refreshed, 0);
});

test('a console EXPLAIN records nothing: no barrier, no dirty flag, no refresh', async () => {
  const plan = {
    results: [{ headers: ['id', 'parent', 'notused', 'detail'], rows: [[2, 0, 0, 'SCAN t']], truncated: false }],
    explain: true, mutated: false, changes: 0, durationMs: 1, statementsSkipped: false
  };
  const { host } = makeHost({ runConsole: () => plan });
  await host.start();
  let refreshed = 0;
  host.setWebviewMethods({ refreshContent: async () => { refreshed++; return { success: true }; } });

  const res = await host.invoke('runConsole', ['SELECT * FROM t', { explain: true }]);

  assert.deepEqual(res, plan);
  assert.equal(host.hasUnsavedChanges(), false);
  assert.equal(refreshed, 0);
});

test('an EXPLAIN that somehow mutated is still barriered: the bypass rests on the worker\'s measured report, not on trust', async () => {
  const { host } = makeHost({
    runConsole: () => ({ results: [], explain: true, mutated: true, changes: 1, durationMs: 1 })
  });
  await host.start();
  let refreshed = 0;
  host.setWebviewMethods({ refreshContent: async () => { refreshed++; return { success: true }; } });

  await host.invoke('runConsole', ['SELECT 1', { explain: true }]);

  assert.equal(host.hasUnsavedChanges(), true);
  assert.equal(refreshed, 1);
});

test('console history round-trips through the settings wire shape', async () => {
  const { host, saved } = makeHost({});
  await host.start();

  // Default: the console asks for its history before anything has been saved.
  const initial = await host.invoke('getExtensionSettings', []) as Record<string, unknown>;
  assert.deepEqual(initial.consoleHistory, []);

  await host.invoke('updateExtensionSetting', ['consoleHistory', ['SELECT 2', 'SELECT 1']]);
  const after = await host.invoke('getExtensionSettings', []) as Record<string, unknown>;
  assert.deepEqual(after.consoleHistory, ['SELECT 2', 'SELECT 1']);

  // The delta-persist compares against DEFAULT_SETTINGS by reference, so any
  // saved array always lands in the file — including an empty one.
  assert.deepEqual(saved.settings, { consoleHistory: ['SELECT 2', 'SELECT 1'] });
  await host.invoke('updateExtensionSetting', ['consoleHistory', []]);
  assert.deepEqual(saved.settings, { consoleHistory: [] });
});

test('stored console history loads at start', async () => {
  const { host } = makeHost({}, { loadSettings: async () => ({ consoleHistory: ['SELECT 1'] }) });
  await host.start();
  const settings = await host.invoke('getExtensionSettings', []) as Record<string, unknown>;
  assert.deepEqual(settings.consoleHistory, ['SELECT 1']);
});

test('a console script that failed after mutating still records a barrier and refreshes', async () => {
  // runConsole RESOLVES with {error, mutated} once execution has begun (see the
  // worker). The host must key off the resolved `mutated`, not off whether the
  // call threw — otherwise the writes a half-applied script made are never
  // recorded, never mark the file dirty, and are never auto-committed.
  const { host } = makeHost({
    runConsole: () => ({
      results: [],
      error: 'statement 2: no such table: nope',
      multiStatement: true,
      mutated: true,
      changes: 1,
      durationMs: 3
    })
  });
  await host.start();
  let refreshed = 0;
  host.setWebviewMethods({ refreshContent: async () => { refreshed++; return { success: true }; } });

  const res = await host.invoke('runConsole', ['INSERT ...; SELECT * FROM nope;', {}]) as Record<string, unknown>;

  assert.equal(res.error, 'statement 2: no such table: nope');
  assert.equal(host.hasUnsavedChanges(), true);
  assert.equal(refreshed, 1);
});

test('a console script that failed without mutating leaves the document clean', async () => {
  const { host } = makeHost({
    runConsole: () => ({
      results: [], error: 'statement 1: no such table: nope',
      multiStatement: false, mutated: false, changes: 0, durationMs: 1
    })
  });
  await host.start();
  let refreshed = 0;
  host.setWebviewMethods({ refreshContent: async () => { refreshed++; return { success: true }; } });

  await host.invoke('runConsole', ['SELECT * FROM nope', {}]);

  assert.equal(host.hasUnsavedChanges(), false);
  assert.equal(refreshed, 0);
});

// ============================================================================
// Native engine — selection, transport seam, session-transaction save model
// ============================================================================
//
// The fakes below stand in for the shell's bridge surface: nativeOpen returns a
// CANONICALIZED path (deliberately different from the input spelling — the
// shell canonicalises; layer 3 and the sidecar compare exact strings, so the
// host must carry the RETURNED value into initializeDatabase), and nativeRpc
// is a scripted transport that records every decoded envelope it was sent and
// answers with canned response envelopes, exactly the JSON the Rust proxy
// hands back verbatim.

const CANONICAL_PREFIX = '/private';

type NativeLog = {
  opens: Array<{ path: string; readOnly: boolean }>;
  /** dbIds issued by nativeOpen, in order. */
  openedIds: string[];
  closes: number;
  /** dbIds passed to nativeClose, in order — a double close would show here. */
  closedIds: string[];
  envelopes: Envelope[];
  /** dbId each envelope was addressed to, index-aligned with `envelopes`. */
  envelopeIds: string[];
  // Out-of-band export route: both calls carry the dbId; the table call also
  // carries the JSON.stringify'd exportTable args so tests can assert the
  // host-injected maxExportBytes crossed WITHOUT any byte frame.
  exportDbCalls: number;
  exportTableArgs: string[];
};

/**
 * The shell's native surface, verbatim: `nativeOpen` returns an opaque
 * shell-issued `dbId` plus the CANONICALIZED `boundPath` (deliberately a
 * different spelling from the input — the shell canonicalises, and layer 3 and
 * the sidecar compare exact strings, so the host must carry the RETURNED value
 * into initializeDatabase). Every other call is addressed by `dbId`; an
 * unknown or already-closed id is refused with `ERR_NATIVE_UNKNOWN_DB` and is
 * NEVER retargeted, exactly as the shell behaves.
 *
 * Handlers receive `(payload, dbId)` so a test can give two open databases
 * different answers.
 */
function makeNativeBridgeMembers(
  handlers: Record<string, (args: unknown[], dbId: string) => unknown>,
  opts: {
    available?: boolean; openError?: string;
    /**
     * The sidecar's session transaction (core/native/native-host.js
     * dispatchFrame): a change sent inSession opens one when none is open, and
     * a refused change or COMMIT says whether one is open after it. A refused
     * change ends a transaction that holds nothing and says so. Without it the
     * answers say nothing, as a lost one does, and the host probes.
     */
    session?: { isOpen: () => boolean; begin: () => unknown; rollback: () => unknown };
  } = {}
) {
  const log: NativeLog = {
    opens: [], openedIds: [], closes: 0, closedIds: [],
    envelopes: [], envelopeIds: [], exportDbCalls: 0, exportTableArgs: []
  };
  const live = new Set<string>();
  let idSeq = 0;
  /** Whether the session transaction may hold something (worker.js transactionHoldsWork, transactionMayHoldMore). */
  let holds = false;
  const requireLive = (dbId: string) => {
    if (!live.has(dbId)) throw new Error(`ERR_NATIVE_UNKNOWN_DB: ${String(dbId)}`);
  };
  handlers = withHistoryRoutes(handlers);
  const members = {
    nativeAvailable: async () => opts.available ?? true,
    nativeOpen: async (path: string, readOnly: boolean) => {
      log.opens.push({ path, readOnly });
      if (opts.openError) throw new Error(opts.openError);
      const dbId = `db_${idSeq++}`;
      live.add(dbId);
      log.openedIds.push(dbId);
      return { dbId, boundPath: CANONICAL_PREFIX + path };
    },
    nativeRpc: async (dbId: string, envelopeJson: string) => {
      requireLive(dbId);
      const envelope = JSON.parse(envelopeJson) as Envelope;
      log.envelopes.push(envelope);
      log.envelopeIds.push(dbId);
      const { messageId, targetMethod, payload } = envelope.content;
      const handler = handlers[targetMethod];
      const respond = (success: boolean, data: unknown, errorMessage?: string, more?: Record<string, unknown>) =>
        JSON.stringify({ channel: 'rpc', content: { kind: 'response', messageId, success, data, errorMessage, ...more } });
      if (!handler) return respond(false, undefined, `no native fake for ${targetMethod}`);
      const { session } = opts;
      const inSession = (envelope.content as { inSession?: boolean }).inSession === true;
      const saysSession = session !== undefined && (inSession || (targetMethod === 'runQuery' && payload[0] === 'COMMIT'));
      try {
        if (session && !session.isOpen()) holds = false;
        if (session && inSession && !session.isOpen()) session.begin();
        if (targetMethod === 'runConsole' || targetMethod === 'setPragma') holds = true;
        const given = handler(payload, dbId);
        const answer = given instanceof Promise ? await given : given;
        if (inSession) holds = true;
        return answer instanceof WithContent ? respond(true, answer.data, undefined, answer.more) : respond(true, answer);
      } catch (error) {
        const heldNothing = saysSession && inSession && !holds && session!.isOpen();
        if (heldNothing) session!.rollback();
        return respond(false, undefined, error instanceof Error ? error.message : String(error), {
          ...(error as { more?: Record<string, unknown> })?.more,
          ...(saysSession ? { nativeSession: { open: session!.isOpen(), ...(heldNothing ? { heldNothing } : {}) } } : {})
        });
      }
    },
    // Deliberately NOT idempotent, matching the shell: a second close of the
    // same id rejects instead of silently doing nothing.
    nativeClose: async (dbId: string) => {
      requireLive(dbId);
      live.delete(dbId);
      log.closes += 1;
      log.closedIds.push(dbId);
    },
    // Shell-owned out-of-band export: the sidecar writes to a shell temp and
    // the shell moves it to the dialog-picked dest, returning the dest's
    // basename as savedAs. The default is a clean success; tests override for
    // cancel/empty scenarios. Deliberately NOT reachable by the framed
    // saveFileAs path — asserting exportDbCalls/exportTableArgs proves the host
    // took this route instead of framing bytes.
    nativeExportDatabase: async (dbId: string) => {
      requireLive(dbId);
      log.exportDbCalls += 1;
      return { success: true, savedAs: 'export.db' };
    },
    nativeExportTable: async (dbId: string, argsJson: string) => {
      requireLive(dbId);
      log.exportTableArgs.push(argsJson);
      return { success: true, savedAs: 'export.csv' };
    }
  };
  return { members, log };
}

/**
 * Stateful transaction fake mirroring SQLite's real autocommit answers: nested
 * BEGIN and txn-less COMMIT/ROLLBACK throw. The host's post-console
 * reconciliation probe (a bare BEGIN) is only meaningful against a fake that
 * answers it the way an engine would — the old stateless `runQuery: () => []`
 * would make every probe "discover" autocommit.
 *
 * Two message flavors, both real: 'classic' throws sql.js/sqlite3's
 * contextual messages ("cannot start a transaction within a transaction");
 * 'fork' throws the bundled tjs binary's per-errno generic strings — probed
 * ground truth: nested BEGIN, txn-less COMMIT/ROLLBACK and missing tables ALL
 * answer exactly "SQL logic error" (errno 1, which never crosses the wire).
 * The fork flavor exists because message-based tolerance that only knows the
 * classic strings is dead code on the real sidecar — the live smoke caught
 * exactly that.
 *
 * `applied` records the successful state TRANSITIONS only (failed probes and
 * tolerated no-ops never appear), so tests can assert the engine-side truth
 * (what actually opened/committed/rolled back) instead of wire noise.
 */
function makeTxnFake(flavor: 'classic' | 'fork' = 'classic') {
  // `autoRollbackNextCommit` models SQLite's documented behavior on
  // SQLITE_FULL/IOERR/NOMEM/INTERRUPT: the COMMIT fails AND the engine rolls
  // the transaction back automatically, leaving autocommit active — which is
  // exactly what a post-failure BEGIN probe then observes. Without this mode
  // the fake could only express "failed COMMIT keeps the txn open", hiding
  // the discarded-session family entirely (the same "the fakes lied" gap the
  // fork-message flavor closed for error strings).
  const txn = {
    open: false,
    applied: [] as string[],
    autoRollbackNextCommit: false,
    autoRollbackNextMutation: false,
    /**
     * Whether an enclosing transaction existed when each successful mutation
     * body ran (recorded by `mutate` below). `false` is the
     * persist-without-Save signature: the worker's SAVEPOINT/RELEASE around a
     * mutation autocommits straight to the real file when no session
     * transaction encloses it.
     */
    mutationsInTxn: [] as boolean[]
  };
  const msg = (classic: string) => (flavor === 'fork' ? 'SQL logic error' : classic);
  const exec = (sql: unknown) => {
    const s = String(sql).trim().toUpperCase();
    if (s === 'BEGIN') {
      if (txn.open) throw new Error(msg('cannot start a transaction within a transaction'));
      txn.open = true;
      txn.applied.push('BEGIN');
    } else if (s === 'COMMIT' || s === 'END') {
      if (!txn.open) throw new Error(msg('cannot commit - no transaction is active'));
      if (txn.autoRollbackNextCommit) {
        txn.autoRollbackNextCommit = false;
        txn.open = false;                       // the engine discarded the txn
        txn.applied.push('AUTO-ROLLBACK');
        // Same string on both flavors: sqlite3_errstr(SQLITE_FULL).
        throw new Error('database or disk is full');
      }
      txn.open = false;
      txn.applied.push('COMMIT');
    } else if (s === 'ROLLBACK') {
      if (!txn.open) throw new Error(msg('cannot rollback - no transaction is active'));
      txn.open = false;
      txn.applied.push('ROLLBACK');
    }
    return [];
  };
  /**
   * Models a worker mutation method (a SAVEPOINT-wrapped body). When
   * `autoRollbackNextMutation` is armed the call rejects abort-class
   * (SQLITE_FULL — same sqlite3_errstr string on both flavors, like the
   * COMMIT hook above) AND the engine rolls the WHOLE enclosing transaction
   * back, leaving autocommit active — exactly what a post-failure BEGIN
   * probe then observes. Successful runs record `txn.open` into
   * `mutationsInTxn` so tests can catch a mutation executing with no
   * enclosing transaction (its RELEASE would autocommit to the real file).
   */
  const mutate = () => {
    if (txn.autoRollbackNextMutation) {
      txn.autoRollbackNextMutation = false;
      if (txn.open) {
        txn.open = false;                     // the engine discarded the txn
        txn.applied.push('AUTO-ROLLBACK');
      }
      throw new Error('database or disk is full');
    }
    txn.mutationsInTxn.push(txn.open);
    return 1;
  };
  return { txn, exec, mutate };
}

/** A fake's answer that carries more in its response content than its data (runConsole's nativeSession). */
class WithContent {
  constructor(readonly data: unknown, readonly more: Record<string, unknown>) {}
}

/**
 * The sidecar's runConsoleInFrame (core/native/native-host.js) over the txn
 * fake: a run that carries `nativeSession: { begin }` gets the BEGIN when none
 * is open before it, the COMMIT of a transaction the run leaves open with
 * nothing in it, or its ROLLBACK where that is refused or the run was, and the
 * engine's state after the frame in the response
 * content, refusal or not. The handler sees the options without nativeSession,
 * as the worker does.
 */
function inFrameConsole(
  run: (args: unknown[], dbId: string) => unknown,
  txn: { open: boolean },
  exec: (sql: unknown) => unknown
) {
  return (args: unknown[], dbId: string) => {
    const options = args[1] as Record<string, unknown> | undefined;
    const session = options?.nativeSession as { begin: boolean } | undefined;
    if (session === undefined) return run(args, dbId);
    const { nativeSession: _session, ...runOptions } = options!;
    let began = false;
    const refuse = (error: unknown): never => {
      let state: Record<string, unknown> = {};
      try {
        if (began && txn.open) exec('ROLLBACK');
      } catch (rollbackError) {
        state = { commitError: { name: 'Error', message: (rollbackError as Error).message } };
      }
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), { more: { nativeSession: { open: txn.open, ...state } } });
    };
    const finish = (data: unknown) => {
      let state: Record<string, unknown> = { open: txn.open };
      const ran = data as { mutated?: boolean; pendingAtEnd?: boolean; committed?: boolean; rolledBackTo?: string } | undefined;
      if (txn.open && !(ran?.pendingAtEnd ?? ran?.mutated) && (began || ran?.committed === true || ran?.rolledBackTo === 'transaction')) {
        try {
          exec('COMMIT');
          state = { open: txn.open };
        } catch (error) {
          let { message } = error as Error;
          try {
            if (txn.open) exec('ROLLBACK');
          } catch (rollbackError) {
            message += '. ' + (rollbackError as Error).message;
          }
          state = { open: txn.open, commitError: { name: 'Error', message } };
        }
      }
      return new WithContent(data, { nativeSession: state });
    };
    let data: unknown;
    try {
      if (session.begin && !txn.open) {
        exec('BEGIN');
        began = true;
      }
      data = run([args[0], runOptions, ...args.slice(2)], dbId);
    } catch (error) {
      return refuse(error);
    }
    return data instanceof Promise ? data.then(finish, refuse) : finish(data);
  };
}

/** A native host's handlers, or what makes them from the transaction fake's `exec`. */
type NativeHandlers = Record<string, (args: unknown[]) => unknown>
  | ((exec: (sql: unknown) => unknown) => Record<string, (args: unknown[]) => unknown>);

function makeNativeHost(
  nativeHandlers: NativeHandlers = {},
  workerHandlers: Record<string, (args: unknown[]) => unknown> = {},
  bridgeOverrides: Record<string, unknown> = {},
  nativeOpts: { available?: boolean; openError?: string; txnFlavor?: 'classic' | 'fork'; reportsSession?: boolean } = {},
  hostOptions: Record<string, unknown> = {}
) {
  const { txn, exec, mutate } = makeTxnFake(nativeOpts.txnFlavor);
  const handlers: Record<string, (args: unknown[], dbId: string) => unknown> = {
    // Re-init opens a fresh engine session: any transaction is implicitly gone.
    initializeDatabase: () => { txn.open = false; return { isReadOnly: false, storage: 'memory' }; },
    runQuery: (args) => exec(args[0]),
    ping: () => true,
    ...(typeof nativeHandlers === 'function' ? nativeHandlers(exec) : nativeHandlers)
  };
  // The frame runs its BEGIN and COMMIT as the statements runQuery runs, so a
  // test's runQuery fake (a failing COMMIT) answers them too.
  if (handlers.runConsole) handlers.runConsole = inFrameConsole(handlers.runConsole, txn, (sql) => handlers.runQuery([sql], ''));
  const { members, log } = makeNativeBridgeMembers(handlers, nativeOpts.reportsSession
    ? { ...nativeOpts, session: { isOpen: () => txn.open, begin: () => exec('BEGIN'), rollback: () => exec('ROLLBACK') } } : nativeOpts);
  const made = makeHost(workerHandlers, { ...members, ...bridgeOverrides }, hostOptions);
  return { ...made, nativeLog: log, txn, execTxnSql: exec, mutateTxn: mutate };
}

/** targetMethods of everything sent over the native transport, in order. */
const nativeMethods = (log: NativeLog) => log.envelopes.map(e => e.content.targetMethod);
/** The catalog query every native open sends for the virtual-table module check. */
const MODULE_CHECK_PREFIX = 'SELECT CASE WHEN length(CAST(name AS BLOB))';
/** First-arg SQL of every runQuery envelope, in order (the txn-control trace), without the open's module check. */
const nativeSql = (log: NativeLog) =>
  log.envelopes
    .filter(e => e.content.targetMethod === 'runQuery')
    .map(e => e.content.payload[0])
    .filter(sql => !String(sql).startsWith(MODULE_CHECK_PREFIX));

test('native selection: open routes through nativeOpen and initializeDatabase carries the RETURNED canonical path', async () => {
  const initConfigs: unknown[] = [];
  const { host, nativeLog, posted } = makeNativeHost({
    initializeDatabase: (args) => { initConfigs.push(args); return { isReadOnly: false, storage: 'memory' }; },
    fetchSchema: () => ({ tables: [], views: [], indexes: [] })
  });
  await host.start();
  const postedAfterStart = posted.length;
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });

  const opened = await host.openFromShellPath('/tmp/from-finder.db');
  assert.equal(opened, true);
  assert.deepEqual(nativeLog.opens, [{ path: '/tmp/from-finder.db', readOnly: false }]);
  // The canonical returned string, not the input spelling.
  const [name, config] = initConfigs[0] as [string, Record<string, unknown>];
  assert.equal(name, 'from-finder.db');
  assert.equal(config.path, '/private/tmp/from-finder.db');
  assert.equal(config.readOnlyMode, false);
  assert.equal(config.content, undefined);

  // Subsequent RPCs ride the native transport, not the WASM worker.
  await host.invoke('fetchSchema', []);
  assert.equal(nativeMethods(nativeLog).includes('fetchSchema'), true);
  assert.equal(posted.length, postedAfterStart);   // nothing further to the worker

  const init = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(init.engine, 'native');
});

test('nativeOpen failure falls back to the WASM bytes path with engine wasm', async () => {
  const reads: string[] = [];
  const { host, nativeLog, posted } = makeNativeHost({}, {}, {
    readDatabaseBytes: async (p: string) => { reads.push(p); return new Uint8Array([1, 2, 3]); }
  }, { openError: 'ERR_NATIVE_PATH_NOT_ALLOWED: nope' });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });

  const opened = await host.openFromShellPath('/tmp/x.db');
  assert.equal(opened, true);
  assert.deepEqual(reads, ['/tmp/x.db']);
  assert.equal(nativeLog.envelopes.length, 0);          // nothing spoke native
  assert.equal(nativeLog.closes, 0);                    // no sidecar existed to close
  const lastInit = posted.filter(p => p.content.targetMethod === 'initializeDatabase').at(-1)!;
  assert.deepEqual((lastInit.content.payload[1] as Record<string, unknown>).content, new Uint8Array([1, 2, 3]));
  const init = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(init.engine, 'wasm');
});

// The shell refuses a sidecar whose files it cannot list when it starts (native.rs
// `handshake`, `a_sidecar_whose_files_cannot_be_listed_at_its_start_is_not_used`): the
// open reads the file and runs on WebAssembly, with no sidecar to close.
test('a native open refused because the shell cannot list the engine\'s files opens in WebAssembly', async () => {
  const reads: string[] = [];
  const { host, nativeLog } = makeNativeHost({}, {}, {
    readDatabaseBytes: async (p: string) => { reads.push(p); return new Uint8Array([1, 2, 3]); }
  }, { openError: 'ERR_NATIVE_UNAVAILABLE: the shell cannot read which files the native engine holds (cannot list /proc/7/fd: Permission denied (os error 13)), so the native engine is not used for this database' });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  assert.equal(await host.openFromShellPath('/tmp/x.db'), true);
  assert.deepEqual(reads, ['/tmp/x.db']);
  assert.equal(nativeLog.envelopes.length, 0);
  assert.equal(nativeLog.closes, 0);
  const init = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(init.engine, 'wasm');
});

test('native initializeDatabase refusal closes the sidecar and falls back to WASM', async () => {
  const { host, nativeLog } = makeNativeHost({
    initializeDatabase: () => { throw new Error('ERR_NATIVE_PATH_MISMATCH: refused'); }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  const opened = await host.openFromShellPath('/tmp/x.db');
  assert.equal(opened, true);
  assert.equal(nativeLog.closes, 1);                    // never leave a half-open sidecar
  const init = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(init.engine, 'wasm');
});

const LOCKED_COPY = 'Another program has this database locked. This copy may hold its unfinished changes. Close that program, then use File > Refresh From Disk.';
/** The sidecar's refusal of an open while another program holds the file's lock (worker.js, native-sidecar-lane.mjs runLockWaitCase). */
const lockedOpen = () => Object.assign(new Error('database is locked (SQLITE_BUSY: another connection holds a write lock on this file)'),
  { more: { error: { code: 'ERR_NATIVE_DATABASE_LOCKED' } } });

test('a database another program has locked opens as a copy that says so, and no other fallback does', async () => {
  const openedAs = async (native: Parameters<typeof makeNativeHost>[0], bridge: Record<string, unknown> = {}, opts: { available?: boolean; openError?: string } = {}) => {
    const { host, nativeLog } = makeNativeHost(native, {
      initializeDatabase: (args) => ({ isReadOnly: (args[1] as Record<string, unknown>)?.readOnlyMode === true, storage: 'memory' })
    }, bridge, opts);
    await host.start();
    const refreshes = recordRefreshes(host);
    await host.openFromShellPath('/tmp/x.db');
    const shown = refreshes.at(-1)![1] as Record<string, unknown>;
    assert.equal(shown.engine, 'wasm');
    return { host, nativeLog, shown };
  };
  const locked = { initializeDatabase: () => { throw lockedOpen(); } };
  assert.equal((await openedAs(locked)).shown.openNotice, LOCKED_COPY);

  // A file this process cannot write either says both.
  const readOnly = (await openedAs(locked, { databaseWritable: async () => false })).shown;
  assert.equal(readOnly.openNotice, `${LOCKED_COPY} ${readOnly.readOnlyReason}`);
  assert.match(String(readOnly.readOnlyReason), /open read-only/);

  // Told by the refusal's code, never by its words.
  for (const other of [
    await openedAs({ initializeDatabase: () => { throw new Error('database is locked'); } }),
    await openedAs({}, {}, { openError: 'database is locked' }),
    await openedAs({}, {}, { available: false })
  ]) {
    assert.equal('openNotice' in other.shown, false);
    // Refresh From Disk reads such a copy's file again and asks for no native session.
    const asked = other.nativeLog.opens.length;
    await other.host.refreshFromDisk();
    assert.equal(other.nativeLog.opens.length, asked);
    assert.deepEqual(other.host.listDatabases().map(d => d.engine), ['wasm']);
  }
});

/** /tmp/x.db, open as the copy another program's lock made it. `file` says what the shell and the user answer from then on. */
async function lockedCopyHost(native: Record<string, (args: unknown[]) => unknown> = {}, bridge: Record<string, unknown> = {}) {
  const file = { locked: true, failRead: false, discard: true, questions: 0 };
  const titles: string[] = [];
  const lists: Array<Array<{ engine: string }>> = [];
  const refreshes: unknown[][] = [];
  const made = makeNativeHost({
    updateCell: () => 1,
    // The module check: no table that only the WebAssembly engine reads.
    executeReadQuery: () => ({ headers: ['name'], rows: [] }),
    ...native,
    initializeDatabase: () => { if (file.locked) throw lockedOpen(); return { isReadOnly: false, storage: 'memory' }; }
  }, {
    updateCell: () => 1,
    undoModification: () => ({ success: true }),
    fetchSchema: () => NO_REPLY
  }, {
    readDatabaseBytes: async () => {
      if (file.failRead) throw new Error('EACCES: read refused');
      return new Uint8Array([1, 2, 3]);
    },
    setTitle: async (title: string) => { titles.push(title); },
    ...bridge
  }, {}, { confirmAction: async () => { file.questions++; return file.discard; } });
  await made.host.start();
  made.host.setWebviewMethods({
    refreshContent: async (...args: unknown[]) => { refreshes.push(args); return { success: true }; },
    databasesChanged: async (list: unknown) => { lists.push(list as Array<{ engine: string }>); return { success: true }; }
  });
  await made.host.openFromShellPath('/tmp/x.db');
  const shown = () => refreshes.at(-1)![1] as Record<string, unknown>;
  assert.deepEqual([shown().engine, shown().openNotice], ['wasm', LOCKED_COPY]);
  return { ...made, file, titles, lists, shown, edit: () => made.host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]) };
}

test('Refresh From Disk of the copy of a locked database is a new copy while the lock is held, and the live file once it is gone', async () => {
  const { host, nativeLog, workers, file, titles, lists, shown, edit } = await lockedCopyHost();
  const opened = shown().connectionGeneration as number;
  await host.refreshFromDisk();
  assert.deepEqual([shown().engine, shown().openNotice, shown().connectionGeneration], ['wasm', LOCKED_COPY, opened + 1]);
  // The sidecar the lock refused is ended each time.
  assert.deepEqual([nativeLog.openedIds, nativeLog.closedIds], [['db_0', 'db_1'], ['db_0', 'db_1']]);

  await edit();
  const inFlight = assert.rejects(host.invoke('fetchSchema', []), /was reloaded meanwhile/);
  file.locked = false;
  const answer = await host.invoke('refreshFile', []) as Record<string, unknown>;
  assert.equal(file.questions, 1);
  assert.deepEqual([answer.connected, answer.readOnly, 'openNotice' in answer, answer.connectionGeneration], [true, false, false, opened + 2]);
  // The tab, its title and the engine the page is told.
  assert.deepEqual(host.listDatabases().map(d => [d.name, d.path, d.engine, d.isDirty]), [['x.db', '/tmp/x.db', 'native', false]]);
  assert.deepEqual(lists.at(-1)!.map(d => d.engine), ['native']);
  assert.equal(titles.at(-1), 'x.db — SQLite Explorer');
  await host.openFromShellPath('/tmp/x.db');
  assert.deepEqual([shown().engine, 'openNotice' in shown()], ['native', false]);
  // The copy is over: its worker, what was asked of it, and its history.
  await inFlight;
  assert.equal(workers.at(-1)!.terminated, true);
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: false, reason: 'empty' });

  // From here it is as any database on its sidecar, and a Refresh keeps that one.
  await edit();
  assert.equal(nativeLog.envelopeIds.at(-1), 'db_2');
  await host.saveToDisk();
  await host.refreshFromDisk();
  assert.deepEqual([nativeLog.openedIds, nativeLog.closedIds], [['db_0', 'db_1', 'db_2'], ['db_0', 'db_1']]);
  await host.closeDatabase(host.listDatabases()[0].dbId);
  assert.deepEqual(nativeLog.closedIds, ['db_0', 'db_1', 'db_2']);
});

test('Refresh From Disk of the copy of a locked database leaves it as it was when the file cannot be read or the question is answered no', async () => {
  const { host, nativeLog, workers, file, shown, edit } = await lockedCopyHost();
  const { connectionGeneration } = shown();
  await edit();
  const asItWas = async () => {
    assert.deepEqual(host.listDatabases().map(d => [d.engine, d.isDirty]), [['wasm', true]]);
    await host.openFromShellPath('/tmp/x.db');
    assert.deepEqual([shown().connectionGeneration, shown().openNotice, 'reloadRequiredReason' in shown()], [connectionGeneration, LOCKED_COPY, false]);
    assert.equal(workers.at(-1)!.terminated, false);
    assert.deepEqual(nativeLog.closedIds, nativeLog.openedIds);
  };
  file.discard = false;
  assert.deepEqual(await host.refreshFromDisk(), { cancelled: true });
  assert.equal(nativeLog.opens.length, 1, 'nothing is asked of the native engine before the answer');
  await asItWas();

  file.discard = true;
  file.failRead = true;
  await assert.rejects(() => host.refreshFromDisk(), /EACCES/);
  assert.equal(nativeLog.opens.length, 2);
  await asItWas();
  assert.equal((await host.invoke('triggerUndo', []) as { performed: boolean }).performed, true);
});

test('the copy of a locked database asks the native engine at every refresh until that engine takes the file, whatever refused it in between', async () => {
  const refusal = { now: '' };
  const { host, bridge, nativeLog, file, shown } = await lockedCopyHost();
  const shell = bridge as unknown as { nativeOpen: (...args: unknown[]) => Promise<unknown> };
  const nativeOpen = shell.nativeOpen;
  shell.nativeOpen = async (...args: unknown[]) => {
    if (refusal.now) throw new Error(refusal.now);
    return nativeOpen(...args);
  };
  for (const other of ['ERR_NATIVE_TOO_MANY_OPEN: 16 databases are open', 'ERR_NATIVE_UNAVAILABLE: spawn failed']) {
    refusal.now = other;
    await host.refreshFromDisk();
    // A copy still, but not for a lock this time.
    assert.deepEqual([shown().engine, 'openNotice' in shown()], ['wasm', false], other);
  }
  refusal.now = '';
  await host.refreshFromDisk();
  assert.deepEqual([shown().engine, shown().openNotice], ['wasm', LOCKED_COPY], 'locked again, and said again');
  refusal.now = 'ERR_NATIVE_UNAVAILABLE: spawn failed';
  await host.refreshFromDisk();
  refusal.now = '';
  file.locked = false;
  await host.refreshFromDisk();
  assert.deepEqual([shown().engine, 'openNotice' in shown()], ['native', false]);
  assert.deepEqual([nativeLog.openedIds, nativeLog.closedIds], [['db_0', 'db_1', 'db_2'], ['db_0', 'db_1']]);
});

test('Refresh From Disk of the copy of a locked database stays on WebAssembly when only that engine can read its tables', async () => {
  const check = moduleCheckNative({ tables: ['docs'], errors: { docs: 'no such module: fts4' } });
  const { host, nativeLog, file, shown } = await lockedCopyHost(check.handlers);
  assert.equal(host.walHidesTables(), false);
  file.locked = false;
  await host.refreshFromDisk();
  assert.deepEqual([shown().engine, 'openNotice' in shown(), host.walHidesTables()], ['wasm', false, true]);
  assert.deepEqual([nativeLog.openedIds, nativeLog.closedIds], [['db_0', 'db_1'], ['db_0', 'db_1']]);
  // Settled: a later refresh reads the file and asks the native engine no more.
  await host.refreshFromDisk();
  assert.deepEqual([shown().engine, nativeLog.openedIds], ['wasm', ['db_0', 'db_1']]);
});

test('Refresh From Disk of the copy of a locked database keeps the copy until the native engine has said which tables it can read', async () => {
  const errors: Record<string, string> = { docs: 'database is locked' };
  const check = moduleCheckNative({ tables: ['docs'], errors });
  let failing = '';
  const { host, nativeLog, file, shown } = await lockedCopyHost({
    ...check.handlers,
    executeReadQuery: (args) => {
      if (failing) throw new Error(failing);
      return check.handlers.executeReadQuery(args);
    }
  });
  file.locked = false;
  // The lock is back when the check runs, at a table or at its first query.
  for (const failed of ['', 'database is locked']) {
    failing = failed;
    await host.refreshFromDisk();
    assert.deepEqual([shown().engine, shown().openNotice], ['wasm', LOCKED_COPY], failed);
  }
  // It failed for another reason: a copy still, and nothing said about a lock.
  failing = 'interrupted';
  await host.refreshFromDisk();
  assert.deepEqual([shown().engine, 'openNotice' in shown(), host.walHidesTables()], ['wasm', false, false]);
  assert.deepEqual(nativeLog.closedIds, nativeLog.openedIds);
  // Asked again each time, until it has an answer.
  failing = '';
  delete errors.docs;
  await host.refreshFromDisk();
  assert.deepEqual([shown().engine, 'openNotice' in shown()], ['native', false]);
});

test('a tab closed while Refresh From Disk asks the native engine again takes no sidecar', async () => {
  let closing: Promise<unknown> | null = null;
  let closeOn = '';
  const { host, nativeLog, file } = await lockedCopyHost({
    executeReadQuery: () => {
      if (closeOn === 'check') closing = host.closeDatabase(host.listDatabases()[0].dbId);
      return { headers: ['1'], rows: [] };
    }
  });
  file.locked = false;
  closeOn = 'check';
  await assert.rejects(() => host.refreshFromDisk(), /Cannot run Refresh From Disk: the database "x\.db" is closed/);
  await closing;
  assert.deepEqual(nativeLog.closedIds, nativeLog.openedIds);
  assert.deepEqual(host.listDatabases().map(d => d.name), ['untitled.db']);
});

test('Refresh From Disk of a live database another program has locked keeps the tab: a copy that says so, or the reason beside Reload Database', async () => {
  for (const failRead of [false, true]) {
    const file = { locked: false, failRead: false };
    const { host, nativeLog } = makeNativeHost({
      initializeDatabase: () => { if (file.locked) throw lockedOpen(); return { isReadOnly: false, storage: 'memory', moduleCandidates: 0 }; },
      updateCell: () => 1
    }, {}, {
      readDatabaseBytes: async () => {
        if (file.failRead) throw new Error('EACCES: read refused');
        return new Uint8Array([1, 2, 3]);
      }
    });
    await host.start();
    const refreshes = recordRefreshes(host);
    const shown = () => refreshes.at(-1)![1] as Record<string, unknown>;
    await host.openFromShellPath('/tmp/x.db');
    const { dbId } = host.listDatabases()[0];
    await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
    file.locked = true;
    file.failRead = failRead;
    if (failRead) {
      await assert.rejects(() => host.refreshFromDisk(), /EACCES/);
      assert.equal(shown().reloadRequiredReason,
        'Another program has this database locked, so it could not be read again. Close that program, then use Reload Database.');
    } else {
      await host.refreshFromDisk();
      assert.deepEqual([shown().engine, shown().openNotice, 'reloadRequiredReason' in shown()], ['wasm', LOCKED_COPY, false]);
    }
    assert.deepEqual(host.listDatabases().map(d => [d.dbId, d.name, d.isDirty]), [[dbId, 'x.db', false]]);
    assert.deepEqual(nativeLog.closedIds, nativeLog.openedIds);

    // The program closed: the same command (Reload Database is it, too) opens the file itself.
    file.locked = file.failRead = false;
    await host.refreshFromDisk();
    assert.deepEqual([shown().engine, 'openNotice' in shown(), 'reloadRequiredReason' in shown()], ['native', false, false]);
    assert.deepEqual(host.listDatabases().map(d => [d.dbId, d.engine]), [[dbId, 'native']]);
  }
});

test('reloading a database whose file was replaced opens the copy that says so while another program has the new one locked', async () => {
  const shell = { locked: false };
  const { members } = makeNativeBridgeMembers({
    initializeDatabase: () => { if (shell.locked) throw lockedOpen(); return { isReadOnly: false, storage: 'memory' }; }
  });
  const { host } = makeHost({ initializeDatabase: () => ({ isReadOnly: false, storage: 'memory' }) }, {
    ...members,
    nativeRpc: async (dbId: string, json: string) => {
      if ((JSON.parse(json) as Envelope).content.targetMethod === 'fetchSchema') throw new Error(FILE_CHANGED_REFUSAL);
      return members.nativeRpc(dbId, json);
    }
  });
  await host.start();
  const refreshes = recordRefreshes(host);
  await host.openFromShellPath('/tmp/x.db');
  assert.equal('openNotice' in (refreshes.at(-1)![1] as object), false);
  await assert.rejects(() => host.invoke('fetchSchema', []), { name: 'DatabaseFileChangedError' });
  shell.locked = true;
  const reloaded = await host.invoke('refreshFile', []) as Record<string, unknown>;
  assert.equal(reloaded.connected, true);
  assert.equal(reloaded.openNotice, LOCKED_COPY);
  assert.deepEqual(host.listDatabases().map(d => d.engine), ['wasm']);
  // Until the page has shown it, any refresh of the same open may.
  await host.openFromShellPath('/tmp/x.db');
  assert.equal((refreshes.at(-1)![1] as Record<string, unknown>).openNotice, LOCKED_COPY);
});

test('an open, a Refresh From Disk and a reload the shell refuses say its sentence, and the code stays on the error', async () => {
  const shell = { read: '', native: '', replaced: false };
  const { members } = makeNativeBridgeMembers({ initializeDatabase: () => ({ isReadOnly: false, storage: 'memory' }) });
  const { host } = makeHost({ initializeDatabase: () => ({ isReadOnly: false, storage: 'memory' }) }, {
    ...members,
    nativeOpen: async (path: string, readOnly: boolean) => {
      if (shell.native) throw new Error(shell.native);
      return members.nativeOpen(path, readOnly);
    },
    nativeRpc: async (dbId: string, json: string) => {
      if (shell.replaced) throw new Error(FILE_CHANGED_REFUSAL);
      return members.nativeRpc(dbId, json);
    },
    readDatabaseBytes: async () => {
      if (shell.read) throw new Error(shell.read);
      return new Uint8Array([1, 2, 3]);
    }
  });
  await host.start();
  const names = () => host.listDatabases().map(entry => entry.name);
  const refused = async (code: string, act: () => Promise<unknown>) => {
    const sentence = '"x.db" cannot be opened: the reason, and what to do.';
    shell[code === 'ERR_NATIVE_DB_ALREADY_OPEN' ? 'native' : 'read'] = `${code}: ${sentence}`;
    await assert.rejects(act, { message: sentence, code }, code);
    shell.read = '';
  };

  shell.native = 'spawn failed';
  for (const code of ['ERR_DATABASE_HAS_JOURNAL', 'ERR_DATABASE_HAS_WAL', 'ERR_DATABASE_LOG_UNCHECKED', 'ERR_DATABASE_LOCKED',
    'ERR_FILE_CHANGED', 'ERR_FILE_LINKED', 'ERR_FILE_UNRESOLVABLE', 'ERR_FILE_TOO_LARGE', 'ERR_NATIVE_DB_ALREADY_OPEN']) {
    await refused(code, () => host.openFromShellPath('/tmp/x.db'));
  }
  // The copy a refresh reads again, which stays as it was.
  shell.native = 'spawn failed';
  await host.openFromShellPath('/tmp/x.db');
  await refused('ERR_DATABASE_HAS_JOURNAL', () => host.refreshFromDisk());
  assert.deepEqual([names(), host.listDatabases()[0].engine], [['x.db'], 'wasm']);
  await host.closeDatabase(host.listDatabases()[0].dbId);

  // The reload of a database whose file was replaced: the tab keeps the reason.
  shell.native = '';
  await host.openFromShellPath('/tmp/x.db');
  shell.replaced = true;
  await assert.rejects(() => host.invoke('fetchSchema', []), { name: 'DatabaseFileChangedError' });
  for (const code of ['ERR_NATIVE_DB_ALREADY_OPEN', 'ERR_DATABASE_HAS_JOURNAL']) {
    await refused(code, () => host.invoke('refreshFile', []));
    const { reloadRequiredReason } = await host.invoke('initialize', []) as Record<string, unknown>;
    assert.equal(reloadRequiredReason, '"x.db" cannot be opened: the reason, and what to do.');
    shell.native = 'spawn failed';
  }
  await host.invoke('refreshFile', []);
  assert.deepEqual(names(), ['x.db']);
});

test('nativeAvailable=false goes straight to WASM without attempting nativeOpen', async () => {
  const { host, nativeLog } = makeNativeHost({}, {}, {}, { available: false });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/x.db');
  assert.equal(nativeLog.opens.length, 0);
  const init = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(init.engine, 'wasm');
});

// Multi-database semantics: a second open ADDS a database, it does not replace
// the first. The old single-document host shut the live sidecar down here; now
// both stay open and only the active pointer moves.
test('a WASM open alongside a live native database leaves the native sidecar running', async () => {
  let failNextOpen = false;
  const { members, log } = makeNativeBridgeMembers({
    initializeDatabase: () => ({ isReadOnly: false, storage: 'memory' }),
    runQuery: () => [],
    ping: () => true
  });
  const realOpen = members.nativeOpen;
  members.nativeOpen = async (path: string, readOnly: boolean) => {
    if (failNextOpen) { log.opens.push({ path, readOnly }); throw new Error('spawn failed'); }
    return realOpen(path, readOnly);
  };
  const { host } = makeHost({}, { ...members });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });

  await host.openFromShellPath('/tmp/first.db');        // native session live
  failNextOpen = true;
  await host.openFromShellPath('/tmp/second.db');       // falls back to WASM
  assert.equal(log.closes, 0);                          // first sidecar untouched by the second open
  const init = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(init.engine, 'wasm');                    // …but the WASM one is now active

  const open = host.listDatabases();
  assert.deepEqual(open.map(d => [d.name, d.engine, d.isActive]), [
    ['first.db', 'native', false],
    ['second.db', 'wasm', true]
  ]);
});

test('the configured maxFileSize binds BOTH engines: nativeOpen receives the bound, and its refusal never falls back to WASM', async () => {
  // A user-selected limit — the VS Code host refuses before choosing an engine
  // for the same reason: changing engine must not make a refused file admissible.
  const opens: unknown[][] = [];
  const reads: unknown[][] = [];
  const { members, log } = makeNativeBridgeMembers({
    initializeDatabase: () => ({ isReadOnly: false, storage: 'memory' }),
    ping: () => true
  });
  let refuse = false;
  const { host } = makeHost({}, {
    ...members,
    nativeOpen: async (...args: unknown[]) => {
      opens.push(args);
      if (refuse) throw new Error(SIZE_REFUSAL);
      return members.nativeOpen(args[0] as string, args[1] as boolean);
    },
    pickDatabase: async () => ({ path: '/tmp/huge.db', name: 'huge.db', size: 5 * 1024 * 1024 }),
    readDatabaseBytes: async (...args: unknown[]) => { reads.push(args); return new Uint8Array([1]); },
    loadSettings: async () => ({ maxFileSize: 1 })
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });

  refuse = true;
  await assert.rejects(() => host.openDatabaseViaDialog(), (error: Error & { code?: string }) => {
    assert.equal(error.message, SIZE_SENTENCE);
    assert.equal(error.code, 'ERR_FILE_TOO_LARGE');
    return true;
  });
  assert.deepEqual(opens, [['/tmp/huge.db', false, 1024 * 1024]]);   // the bound rides the native open
  assert.deepEqual(reads, []);                                       // and the refusal is final: no WASM lane
  assert.equal(log.openedIds.length, 0);
  assert.deepEqual(host.listDatabases().map(d => d.name), ['untitled.db']);

  // Under the bound the native lane serves as before, still carrying it.
  refuse = false;
  assert.equal(await host.openDatabaseViaDialog(), true);
  assert.deepEqual(opens.at(-1), ['/tmp/huge.db', false, 1024 * 1024]);
  assert.deepEqual(reads, []);
  assert.equal((await host.invoke('initialize', []) as Record<string, unknown>).engine, 'native');
});

test('native txn model: first mutation BEGINs once, save COMMITs without exporting, next mutation BEGINs afresh', async () => {
  const { host, nativeLog, saved } = makeNativeHost({ updateCell: () => 1 });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');

  await host.invoke('updateCell', ['t', 1, 'c', 'v1', 'o1', 1048576]);
  await host.invoke('updateCell', ['t', 1, 'c', 'v2', 'v1', 1048576]);
  assert.deepEqual(nativeSql(nativeLog), ['BEGIN']);    // exactly one BEGIN for two mutations
  assert.equal(host.hasUnsavedChanges(), true);

  const ok = await host.saveToDisk();
  assert.equal(ok.success, true);
  assert.deepEqual(nativeSql(nativeLog), ['BEGIN', 'COMMIT']);
  assert.equal(nativeMethods(nativeLog).includes('exportDatabase'), false);  // no byte export
  assert.equal(saved.path, undefined);                  // and no bridge.saveDatabase file rewrite
  assert.equal(host.hasUnsavedChanges(), false);

  await host.invoke('updateCell', ['t', 1, 'c', 'v3', 'v2', 1048576]);
  assert.deepEqual(nativeSql(nativeLog), ['BEGIN', 'COMMIT', 'BEGIN']);
});

test('no desktop module asks through window.confirm, and the desktop entry hands the host the in-page question', async () => {
  const { readFileSync } = await import('node:fs');
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  for (const path of [
    '../../core/ui/modules/desktop-host.js',
    '../../core/ui/modules/desktop-api.js',
    '../../core/ui/modules/db-tabs.js',
    '../../core/ui/desktop-viewer.js'
  ]) {
    // Comment lines may name it, to say why it is not used.
    const code = read(path).split('\n').filter(line => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
    assert.doesNotMatch(code, /\b(window|globalThis)\.confirm\b|(^|[^.\w])confirm\(/, path);
  }
  assert.match(read('../../core/ui/desktop-viewer.js'), /confirmAction: confirmDestructiveAction/);
});

test('refresh asks before it discards unsaved edits, from the menu and from the sidebar; a clean refresh does not ask', async () => {
  const asked: string[] = [];
  let answer = false;
  const { host, nativeLog } = makeNativeHost(
    { updateCell: () => 1 },
    {},
    {},
    {},
    {
      // The file's name arrives as a part of its own (modals.js
      // confirmDestructiveAction); joined here as it was given.
      confirmAction: async ({ message }: { message: string | ReadonlyArray<string | ReadonlyArray<string | { name: string }>> }) => {
        asked.push(typeof message === 'string' ? message : message.map(paragraph => typeof paragraph === 'string'
          ? paragraph
          : paragraph.map(part => (typeof part === 'string' ? part : part.name)).join('')).join('\n'));
        return answer;
      }
    }
  );
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/r.db');

  await host.refreshFromDisk();                           // nothing unsaved: no question
  assert.equal(asked.length, 0);

  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  assert.equal(host.hasUnsavedChanges(), true);
  // Declined, from File > Refresh (Cmd+R / Ctrl+R) and from the sidebar's
  // reload button (backendApi.refreshFile): the edit stays pending and the
  // engine is not touched.
  assert.deepEqual(await host.refreshFromDisk(), { cancelled: true });
  assert.deepEqual(await host.invoke('refreshFile', []), { cancelled: true });
  assert.equal(asked.length, 2);
  assert.match(asked[0], /"r\.db" has unsaved changes/);
  assert.equal(host.hasUnsavedChanges(), true);
  assert.deepEqual(nativeSql(nativeLog), ['BEGIN']);      // no ROLLBACK

  answer = true;                                          // confirmed: discarded
  await host.refreshFromDisk();
  assert.equal(asked.length, 3);
  assert.deepEqual(nativeSql(nativeLog), ['BEGIN', 'ROLLBACK']);
  assert.equal(host.hasUnsavedChanges(), false);
});

test('native refresh with an open transaction ROLLBACKs then reopens the bound path in place', async () => {
  const initConfigs: unknown[] = [];
  let reads = 0;
  const { host, nativeLog } = makeNativeHost({
    updateCell: () => 1,
    initializeDatabase: (args) => { initConfigs.push(args); return { isReadOnly: false, storage: 'memory' }; }
  }, {}, { readDatabaseBytes: async () => { reads += 1; return new Uint8Array([1]); } });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);

  await host.refreshFromDisk();
  assert.deepEqual(nativeSql(nativeLog), ['BEGIN', 'ROLLBACK']);
  assert.equal(initConfigs.length, 2);                  // open + refresh reopen
  const [, refreshConfig] = initConfigs[1] as [string, Record<string, unknown>];
  assert.equal(refreshConfig.path, '/private/tmp/y.db');
  assert.equal(reads, 0);                               // refresh never rides the bytes path
  assert.equal(host.hasUnsavedChanges(), false);
});

test("instantCommit='always' on native commits each mutation immediately", async () => {
  const { host, nativeLog } = makeNativeHost(
    { updateCell: () => 1 },
    {},
    { loadSettings: async () => ({ instantCommit: 'always' }) }
  );
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v1', 'o1', 1048576]);
  assert.deepEqual(nativeSql(nativeLog), ['BEGIN', 'COMMIT']);
  await host.invoke('updateCell', ['t', 1, 'c', 'v2', 'v1', 1048576]);
  assert.deepEqual(nativeSql(nativeLog), ['BEGIN', 'COMMIT', 'BEGIN', 'COMMIT']);
  assert.equal(host.hasUnsavedChanges(), false);
});

/**
 * A database with Auto-Commit on whose Saves are refused while `refusal.now`
 * holds a reason, the change staying pending: natively the COMMIT, on
 * WebAssembly the shell's write.
 */
async function autoCommitHost(engine: 'native' | 'wasm') {
  const refusal: { now: string | null } = { now: null };
  const notices: Array<{ dbId: string; name: string; reason: string }> = [];
  const shell: Array<[boolean, number]> = [];
  let title = '';
  let refreshes = 0;
  const changes = {
    updateCell: () => 1,
    undoModification: () => ({ success: true }),
    redoModification: () => ({ success: true }),
    addColumn: () => undefined,
    runConsole: () => ({ results: [], mutated: true, changes: 1, durationMs: 1 })
  };
  const bridge = {
    loadSettings: async () => ({ instantCommit: 'always' }),
    setTitle: async (text: string) => { title = text; },
    setUnsavedState: async (unsaved: boolean, count: number) => { shell.push([unsaved, count]); }
  };
  const made = engine === 'native'
    ? makeNativeHost((exec) => ({
      ...changes,
      runQuery: ([sql]) => {
        if (sql === 'COMMIT' && refusal.now) throw new Error(refusal.now);
        return exec(sql);
      }
    }), {}, bridge, { reportsSession: true })
    : makeHost({ ...changes, exportDatabase: () => new Uint8Array([1]) }, {
      ...bridge,
      saveDatabase: async () => { if (refusal.now) throw new Error(refusal.now); }
    });
  const { host } = made;
  await host.start();
  host.setWebviewMethods({
    refreshContent: async () => { refreshes += 1; return { success: true }; },
    changeNotSaved: (notice: any) => { notices.push(notice); }
  });
  await host.openFromShellPath('/tmp/y.db');
  const edit = () => host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  /** What the title, the shell and the tab say: all three, or a list of what differs. */
  const unsaved = () => {
    const said = [title.includes('Edited'), shell.at(-1)![0], host.listDatabases()[0].isDirty];
    return said.every(value => value === said[0]) ? said[0] : said;
  };
  return { host, bridge: made.bridge, refusal, notices, edit, unsaved, refreshes: () => refreshes };
}

for (const engine of ['native', 'wasm'] as const) {
  test(`Auto-Commit (${engine}): a change whose Save is refused is answered as made, stays unsaved, and the page is told why`, async () => {
    const { host, refusal, notices, edit, unsaved, refreshes } = await autoCommitHost(engine);
    const steps: Array<[string, () => Promise<unknown>, unknown]> = [
      ['a cell edit', edit, 1],
      ['an undo', () => host.invoke('triggerUndo', []), { performed: true }],
      ['a redo', () => host.invoke('triggerRedo', []), { performed: true }],
      ['a schema change', () => host.invoke('addColumn', ['t', 'd', 'TEXT', null]), undefined]
    ];
    // An undo or redo has something to replay, saved before it.
    await edit();
    assert.equal(unsaved(), false);
    for (const [what, change, answer] of steps) {
      refusal.now = null;
      await host.saveToDisk();
      refusal.now = 'database is locked';
      const before = notices.length;
      assert.deepEqual(await change(), answer, what);
      assert.equal(unsaved(), true, what);
      assert.deepEqual(notices.slice(before), [{ dbId: notices.at(-1)?.dbId, name: 'y.db', reason: 'database is locked' }], what);
      refusal.now = null;
      await host.saveToDisk();
      assert.equal(unsaved(), false, what);
    }
    refusal.now = 'database is locked';
    const refreshed = refreshes();
    const run = await host.invoke('runConsole', ['UPDATE t SET c = 1', {}]) as { mutated: boolean };
    assert.deepEqual([run.mutated, unsaved(), notices.length, refreshes()], [true, true, steps.length + 1, refreshed + 1]);
  });

  test(`Auto-Commit (${engine}) saves an undo and a redo as it saves the change`, async () => {
    const { host, edit, unsaved, notices } = await autoCommitHost(engine);
    await edit();
    assert.deepEqual(await host.invoke('triggerUndo', []), { performed: true });
    assert.equal(unsaved(), false, 'after the undo');
    assert.deepEqual(await host.invoke('triggerRedo', []), { performed: true });
    assert.equal(unsaved(), false, 'after the redo');
    assert.deepEqual(notices, []);
  });
}

test('Auto-Commit: a change whose COMMIT ended the transaction is refused, since it may be lost', async () => {
  const notices: unknown[] = [];
  const { host, txn } = makeNativeHost({ updateCell: () => 1 }, {}, { loadSettings: async () => ({ instantCommit: 'always' }) },
    { reportsSession: true });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }), changeNotSaved: (notice) => { notices.push(notice); } });
  await host.openFromShellPath('/tmp/y.db');
  txn.autoRollbackNextCommit = true;
  await assert.rejects(host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]), /may or may not be in the database file/);
  assert.deepEqual([host.hasUnsavedChanges(), notices], [false, []]);
});

test('Auto-Commit: a change whose Save was not sent, since the file could not be looked at, stays unsaved and the page is told why', async () => {
  const { bridge, host, edit, unsaved, notices } = await autoCommitHost('native');
  const native = bridge as unknown as { nativeRpc: (dbId: string, json: string) => Promise<string> };
  const send = native.nativeRpc;
  let gone = false;
  native.nativeRpc = async (dbId, json) => {
    gone ||= json.includes('"COMMIT"');
    if (gone) throw new Error('ERR_NATIVE_FILE_UNREACHABLE: could not look at "y.db"');
    return send(dbId, json);
  };
  assert.equal(await edit(), 1);
  assert.deepEqual([unsaved(), notices.map(notice => notice.reason)], [true, ['could not look at "y.db"']]);
  native.nativeRpc = send;
  await host.saveToDisk();
  assert.equal(unsaved(), false);
});

test('Auto-Commit: an undo back to what the file holds ends the transaction its refused Save left open', async () => {
  const { host, refusal, edit, unsaved, notices } = await autoCommitHost('native');
  refusal.now = 'database is locked';
  await edit();
  refusal.now = null;
  await host.invoke('triggerUndo', []);
  assert.deepEqual([unsaved(), notices.length], [false, 1]);
});

/** A database on `engine` that takes an edit and a console write, and the changes and runs its engine was sent, in order. */
async function changesAndRuns(engine: 'native' | 'wasm') {
  const handlers = { updateCell: () => 1, runConsole: () => ({ results: [], mutated: true, changes: 1, durationMs: 1 }) };
  const bridge = { nativeStopConsole: async () => 'idle' };
  const made = engine === 'native' ? makeNativeHost(handlers, {}, bridge, { reportsSession: true })
    : makeHost({ ...handlers, exportDatabase: () => new Uint8Array([1]) }, bridge);
  await made.host.start();
  made.host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await made.host.openFromShellPath('/tmp/y.db');
  const sent = () => (engine === 'native' ? (made as ReturnType<typeof makeNativeHost>).nativeLog.envelopes : made.posted)
    .map(({ content }) => content.targetMethod).filter(method => method === 'updateCellBatch' || method === 'runConsole');
  const tick = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
  return { host: made.host, sent, tick, edit: () => made.host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]) };
}

test('a refused change the sidecar ended the empty session of keeps the history, and the next change opens one', async () => {
  let refuse = false;
  let refreshes = 0;
  const { host, txn } = makeNativeHost({
    updateCell: () => { if (refuse) throw new Error('UNIQUE constraint failed: t.c'); return 1; },
    undoModification: () => ({ success: true })
  }, {}, {}, { reportsSession: true });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => { refreshes += 1; return { success: true }; } });
  await host.openFromShellPath('/tmp/y.db');
  const edit = () => host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  await edit();
  await host.saveToDisk();
  refuse = true;
  const refreshed = refreshes;
  await assert.rejects(edit(), { message: 'UNIQUE constraint failed: t.c' });
  assert.deepEqual([txn.open, host.hasUnsavedChanges(), refreshes], [false, false, refreshed]);
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: true });
  assert.deepEqual([txn.open, host.hasUnsavedChanges()], [true, true]);
  // Now there is unsaved work, which a refused change leaves where it is.
  await assert.rejects(edit(), /UNIQUE/);
  assert.deepEqual([txn.open, host.hasUnsavedChanges()], [true, true]);
});

for (const engine of ['native', 'wasm'] as const) {
  test(`a console run (${engine}) runs after the change the page was about to ask for`, async () => {
    const { host, sent, tick, edit } = await changesAndRuns(engine);
    const asked = host.changeComing();   // the page reads the cell first
    const run = host.invoke('runConsole', ['UPDATE t SET c = 1', {}]);
    await tick();
    assert.deepEqual(sent(), []);
    const edited = edit();
    asked();
    await Promise.all([edited, run]);
    assert.deepEqual(sent(), ['updateCellBatch', 'runConsole']);
  });

  test(`a console run (${engine}) stopped while it waits for a change never runs, and the change is made`, async () => {
    const { host, sent, tick, edit } = await changesAndRuns(engine);
    const asked = host.changeComing();
    const run = host.invoke('runConsole', ['UPDATE t SET c = 1', {}]) as Promise<{ stopped: boolean; mutated: boolean }>;
    await tick();
    assert.equal((await host.stopConsoleRun(false)).outcome, 'stopped');
    const { stopped, mutated } = await run;
    assert.deepEqual([stopped, mutated], [true, false]);
    const edited = edit();
    asked();
    await edited;
    await host.saveToDisk();   // its turn is not held up by the run
    assert.deepEqual([sent(), host.hasUnsavedChanges()], [['updateCellBatch'], false]);
  });
}

test('Auto-Commit: a WebAssembly database whose worker died while its file was written refuses the change', async () => {
  let workers: FakeWorker[] = [];
  const notices: unknown[] = [];
  const made = makeHost({ updateCell: () => 1, exportDatabase: () => new Uint8Array([1]) }, {
    loadSettings: async () => ({ instantCommit: 'always' }),
    saveDatabase: async () => { workers.at(-1)!.onerror?.({ message: 'gone' }); throw new Error('disk full'); }
  });
  workers = made.workers;
  await made.host.start();
  made.host.setWebviewMethods({ refreshContent: async () => ({ success: true }), changeNotSaved: (notice) => { notices.push(notice); } });
  await made.host.openFromShellPath('/tmp/y.db');
  await assert.rejects(made.host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]), /disk full/);
  assert.deepEqual(notices, []);
});

test('undo/redo replay through the native engine inside the open session transaction', async () => {
  const { host, nativeLog } = makeNativeHost({
    updateCell: () => 1,
    undoModification: () => ({ success: true }),
    redoModification: () => ({ success: true })
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);

  await host.invoke('triggerUndo', []);
  await host.invoke('triggerRedo', []);
  // Replay rides the SAME transaction: no extra BEGIN, and both replay
  // envelopes (a cell edit's: its engine-history handle) went over the
  // native transport.
  assert.deepEqual(nativeSql(nativeLog), ['BEGIN']);
  assert.equal(nativeMethods(nativeLog).includes('undoHistoryEntry'), true);
  assert.equal(nativeMethods(nativeLog).includes('redoHistoryEntry'), true);
});

test('undo after a save opens a fresh transaction before replaying', async () => {
  const { host, nativeLog } = makeNativeHost({
    updateCell: () => 1,
    undoModification: () => ({ success: true })
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  await host.saveToDisk();
  await host.invoke('triggerUndo', []);
  assert.deepEqual(nativeSql(nativeLog), ['BEGIN', 'COMMIT', 'BEGIN']);
  const undoIndex = nativeMethods(nativeLog).lastIndexOf('undoHistoryEntry');
  const beginIndex = nativeMethods(nativeLog).lastIndexOf('runQuery');
  assert.equal(undoIndex >= 0, true);
  assert.equal(beginIndex < undoIndex, true);           // BEGIN precedes the replay
});

test('a read-only console run closes the transaction it opened; a mutating run leaves it pending', async () => {
  // Asserted on the txn fake's ENGINE state, not the wire trace: the
  // post-console reconciliation probe adds a failing BEGIN after
  // every native console run, so raw trace shapes now carry probe noise. The
  // contract under test is unchanged — what matters is whether a transaction
  // (and its SHARED lock on the real file) is left open on the engine.
  const { host, txn } = makeNativeHost({
    runConsole: (args) => (String(args[0]).startsWith('SELECT')
      ? { results: [{ headers: ['1'], rows: [[1]], truncated: false }], mutated: false, changes: 0, durationMs: 1 }
      : { results: [], mutated: true, changes: 1, durationMs: 1 }),
    updateCell: () => 1
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');

  await host.invoke('runConsole', ['SELECT 1', {}]);
  // A pure read must not leave a transaction dangling until save.
  assert.equal(txn.open, false);
  assert.deepEqual(txn.applied, ['BEGIN', 'COMMIT']);
  assert.equal(host.hasUnsavedChanges(), false);

  await host.invoke('runConsole', ['INSERT INTO t DEFAULT VALUES', {}]);
  assert.equal(txn.open, true);                         // mutations stay pending until ⌘S
  assert.equal(host.hasUnsavedChanges(), true);

  await host.invoke('runConsole', ['SELECT 2', {}]);    // txn was already open: not this run's to close
  assert.equal(txn.open, true);
  assert.equal(host.hasUnsavedChanges(), true);
});

test('a native console run is one round trip: its session transaction rides the run', async () => {
  const { host, txn, nativeLog } = makeNativeHost({
    runConsole: (args) => (String(args[0]).startsWith('SELECT')
      ? { results: [{ headers: ['1'], rows: [[1]], truncated: false }], mutated: false, changes: 0, durationMs: 1 }
      : { results: [], mutated: true, changes: 1, durationMs: 1 })
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  const sentBefore = nativeLog.envelopes.length;

  const read = await host.invoke('runConsole', ['SELECT 1', { maxRows: 10 }]) as Record<string, unknown>;
  // The page gets the worker's answer as it was, and no session field.
  assert.deepEqual(read, { results: [{ headers: ['1'], rows: [[1]], truncated: false }], mutated: false, changes: 0, durationMs: 1 });
  await host.invoke('runConsole', ['INSERT INTO t DEFAULT VALUES', {}]);
  await host.invoke('runConsole', ['SELECT 2', {}]);
  const sent = nativeLog.envelopes.slice(sentBefore);
  assert.deepEqual(sent.map(e => e.content.targetMethod), ['runConsole', 'runConsole', 'runConsole']);
  // Every run asks for a transaction, and the frame begins one only where none
  // is open; the page's own options ride along.
  assert.deepEqual(sent.map(e => (e.content.payload[1] as Record<string, unknown>).nativeSession), [{ begin: true }, { begin: true }, { begin: true }]);
  assert.equal((sent[0].content.payload[1] as Record<string, unknown>).maxRows, 10);
  assert.deepEqual(txn.applied, ['BEGIN', 'COMMIT', 'BEGIN']);
  assert.equal(txn.open, true);
  assert.equal(host.hasUnsavedChanges(), true);
});

test('a native console write asked for while a Save is on its way stays pending until the next Save', async () => {
  const committed = createDeferred<void>();
  let first = true;
  const pendingWhenRun: boolean[] = [];
  const made: ReturnType<typeof makeNativeHost> = makeNativeHost({
    runConsole: () => { pendingWhenRun.push(made.txn.open); return { results: [], mutated: true, changes: 1, durationMs: 1 }; },
    runQuery: async ([sql]) => {
      if (sql === 'COMMIT' && first) { first = false; await committed.promise; }
      return made.execTxnSql(sql);
    }
  });
  const { host, txn } = made;
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  await host.invoke('runConsole', ['UPDATE t SET v = 1', {}]);
  const save = host.saveToDisk();
  const run = host.invoke('runConsole', ['UPDATE t SET v = 2', {}]);
  committed.resolve();
  assert.equal((await save).success, true);
  await run;
  // The second write ran in a transaction of its own, which the next Save commits.
  assert.deepEqual(pendingWhenRun, [true, true]);
  assert.equal(host.hasUnsavedChanges(), true);
  assert.equal((await host.saveToDisk()).success, true);
  assert.deepEqual(txn.applied, ['BEGIN', 'COMMIT', 'BEGIN', 'COMMIT']);
  assert.equal(host.hasUnsavedChanges(), false);
});

test('a refused native console run leaves no transaction open, and the next edit begins its own', async () => {
  const { host, txn, nativeLog } = makeNativeHost({
    runConsole: () => { throw new Error('SQL contains a NUL byte; SQLite stops compiling at the first NUL, so the rest of the script would be silently skipped'); },
    updateCell: () => 1
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  await assert.rejects(() => host.invoke('runConsole', ['SELECT 1\u0000', {}]), /NUL byte/);
  assert.equal(txn.open, false);
  // The flag says so too: the edit has the session opened for it.
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  assert.deepEqual(nativeSql(nativeLog), ['BEGIN']);
  assert.deepEqual([txn.applied, host.hasUnsavedChanges()], [['BEGIN', 'ROLLBACK', 'BEGIN'], true]);
});

// SQLite ends the transaction with one result code whether it rolled the changes
// back or wrote them and then could not remove its journal: the message claims
// neither, and names where the user sees which.
const COMMIT_ENDED = (error: Error) => {
  assert.match(error.message, /^Committing the changes failed \(.+\)\. They may or may not be in the database file\./);
  assert.match(error.message, /The table now shows what the file holds/);
  assert.doesNotMatch(error.message, /discarded|not saved|rolled/);
  return true;
};

test('a native console run whose empty transaction could not be committed says so beside what it read, and nothing is lost or kept open', async () => {
  let failing: string[] = [];
  let run: Record<string, unknown> = {};
  let refreshed = 0;
  const { host, txn, execTxnSql } = makeNativeHost({
    runQuery: (args) => {
      if (failing.includes(String(args[0]).trim().toUpperCase())) throw new Error(args[0] === 'COMMIT' ? 'database is locked' : 'ROLLBACK refused');
      return execTxnSql(args[0]);
    },
    runConsole: () => {
      if (run.refusedAtFirst) throw new Error('SQL contains a NUL byte');
      return { results: [{ headers: ['1'], rows: [[1]], truncated: false }], mutated: false, changes: 0, durationMs: 1, ...run };
    },
    updateCell: () => 1
  });
  const read = [[[1]]];
  const said = async () => {
    const answer = await host.invoke('runConsole', ['SELECT 1', {}]) as Record<string, any>;
    return [answer.results.map((set: { rows: unknown }) => set.rows), answer.error, answer.multiStatement, answer.notice];
  };
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => { refreshed++; return { success: true }; } });
  await host.openFromShellPath('/tmp/y.db');

  refreshed = 0;
  failing = ['COMMIT'];
  assert.deepEqual(await said(), [read, 'database is locked', false, undefined]);
  // Behind the run's own error, which stays; no statement is said to be applied, since TEMP went back.
  run = { results: [], error: 'statement 2: no such table: nope', multiStatement: true };
  assert.deepEqual(await said(), [[], 'statement 2: no such table: nope. database is locked', false, undefined]);
  assert.deepEqual([txn.open, host.hasUnsavedChanges(), refreshed, txn.applied], [false, false, 0, ['BEGIN', 'ROLLBACK', 'BEGIN', 'ROLLBACK']]);
  // Unless the script committed a change before that.
  run = { mutated: true, committed: true, pendingAtEnd: false };
  assert.deepEqual(await said(), [read, 'database is locked', true, undefined]);
  assert.deepEqual([txn.open, host.hasUnsavedChanges()], [false, false]);

  // Refused before it began: no transaction stays, or the refusal says so.
  run = { refusedAtFirst: true };
  await assert.rejects(said, { message: 'SQL contains a NUL byte' });
  assert.equal(txn.open, false);
  failing = ['ROLLBACK'];
  await assert.rejects(said, { message: 'SQL contains a NUL byte. ROLLBACK refused' });
  assert.equal(txn.open, true);
  failing = [];
  await host.saveToDisk();
  assert.equal(txn.open, false);
  run = {};

  // SQLite ended it with the failure: it held nothing, so nothing is said to be lost.
  refreshed = 0;
  txn.autoRollbackNextCommit = true;
  const [rows, error] = await said();
  assert.deepEqual([rows, txn.open, host.hasUnsavedChanges(), refreshed], [read, false, false, 0]);
  assert.doesNotMatch(String(error), /may or may not|unsaved|lost/);

  // Neither COMMIT nor ROLLBACK: said, and the next Save ends it.
  failing = ['COMMIT', 'ROLLBACK'];
  assert.deepEqual(await said(), [read, 'database is locked. ROLLBACK refused', false, undefined]);
  assert.equal(txn.open, true);
  failing = [];
  assert.equal((await host.saveToDisk()).success, true);
  assert.deepEqual([txn.open, txn.applied.at(-1)], [false, 'COMMIT']);
  await host.invoke('updateCell', EDIT_CELL);
  assert.deepEqual([txn.applied.at(-1), host.hasUnsavedChanges()], ['BEGIN', true], 'the next change is in a transaction of its own');
});

test('a native console answer with no session state falls back to the probe', async () => {
  // A sidecar that ignores nativeSession (none ships so: the page and the
  // sidecar are built together) ran the script as it came, with no BEGIN of
  // its own: the host asks the engine, as it did after every run before.
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(String(args[0])); };
  try {
    const { txn, exec } = makeTxnFake();
    const { members, log } = makeNativeBridgeMembers({
      initializeDatabase: () => { txn.open = false; return { isReadOnly: false, storage: 'memory' }; },
      runQuery: (args) => exec(args[0]),
      runConsole: () => ({ results: [], mutated: true, changes: 1, durationMs: 1 }),
      updateCell: () => 1,
      fetchSchema: () => ({ tables: [], views: [], indexes: [] })
    });
    const { host } = makeHost({}, members);
    await host.start();
    host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
    await host.openFromShellPath('/tmp/y.db');
    const sentBefore = log.envelopes.length;
    const result = await host.invoke('runConsole', ['INSERT INTO t DEFAULT VALUES', {}]) as Record<string, unknown>;
    assert.equal(result.mutated, true);
    assert.ok(warnings.some(w => /did not report its session transaction/.test(w)), warnings.join('\n'));
    const sent = log.envelopes.slice(sentBefore);
    assert.deepEqual(sent.map(e => e.content.targetMethod === 'runQuery' ? e.content.payload[0] : e.content.targetMethod),
      ['runConsole', 'BEGIN', 'COMMIT']);                        // the probe pair: the engine was in autocommit
    assert.equal(txn.open, false);
    await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
    assert.equal(txn.open, true);                                 // the flag was false: the edit began its own
  } finally {
    console.warn = warn;
  }
});

test('a console run on a read-only native database opens no session transaction', async () => {
  // The worker runs only the console's reads on a read-only session and
  // refuses runQuery there, BEGIN and COMMIT included: the session bracket's
  // BEGIN failed every run before it reached the worker, and nothing a run
  // can do there would leave anything pending to bracket.
  const ran: unknown[] = [];
  const { host, txn, nativeLog } = makeNativeHost({
    initializeDatabase: () => { txn.open = false; return { isReadOnly: true, storage: 'memory' }; },
    runQuery: () => { throw new Error('Ad hoc SQL execution is unavailable because the database is read-only'); },
    executeReadQuery: () => ({ headers: ['name'], rows: [] }),
    runConsole: (args) => {
      ran.push(args[0]);
      return { results: [{ headers: ['1'], rows: [[1]], truncated: false }], mutated: false, changes: 0, durationMs: 1, statementsSkipped: false };
    }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/read-only.db');

  const result = await host.invoke('runConsole', ['SELECT 1', {}]) as { results: Array<{ rows: unknown[][] }> };
  assert.deepEqual(result.results[0].rows, [[1]]);
  assert.deepEqual(ran, ['SELECT 1']);
  assert.deepEqual(nativeSql(nativeLog), []);              // no BEGIN, no COMMIT, no probe
  assert.deepEqual(txn.applied, []);
  assert.equal(host.hasUnsavedChanges(), false);
});

test('a native console EXPLAIN opens no session transaction and runs no probe', async () => {
  // A plan lookup compiles and lists; it must not take a SHARED lock on the
  // real file (BEGIN) or leave a phantom "unsaved" session, and it does not
  // need the post-run reconcile probe either -- nothing could have changed
  // the transaction state.
  const { host, txn, nativeLog } = makeNativeHost({
    runConsole: (args) => ((args[1] as Record<string, unknown>)?.explain === true
      ? {
        results: [{ headers: ['id', 'parent', 'notused', 'detail'], rows: [[2, 0, 0, 'SCAN t']], truncated: false }],
        explain: true, mutated: false, changes: 0, durationMs: 1, statementsSkipped: false
      }
      : { results: [], mutated: true, changes: 1, durationMs: 1 })
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  const sqlBefore = nativeSql(nativeLog).length;

  const res = await host.invoke('runConsole', ['SELECT * FROM t', { explain: true }]) as Record<string, unknown>;

  assert.equal(res.explain, true);
  assert.equal(txn.open, false);
  assert.deepEqual(txn.applied, []);                      // no BEGIN, no COMMIT
  assert.deepEqual(nativeSql(nativeLog).slice(sqlBefore), []); // and no probe round trip
  assert.equal(host.hasUnsavedChanges(), false);

  // With a dirty session already open, EXPLAIN leaves it exactly as it was.
  await host.invoke('runConsole', ['INSERT INTO t DEFAULT VALUES', {}]);
  assert.equal(txn.open, true);
  await host.invoke('runConsole', ['SELECT * FROM t', { explain: true }]);
  assert.equal(txn.open, true);
  assert.equal(host.hasUnsavedChanges(), true);
});

test('BEGIN tolerance: a console-opened transaction is adopted instead of failing the mutation', async () => {
  const { host, nativeLog } = makeNativeHost({
    runQuery: (args) => {
      if (args[0] === 'BEGIN') throw new Error('cannot start a transaction within a transaction');
      return [];
    },
    updateCell: () => 1
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);   // must not reject
  await host.saveToDisk();
  assert.deepEqual(nativeSql(nativeLog), ['BEGIN', 'COMMIT']);         // adopted, then committed
});

test('a COMMIT that finds no transaction saves nothing: tolerated with nothing unsaved, a failure with unsaved edits', async () => {
  let commits = 0;
  const { host } = makeNativeHost({
    runQuery: (args) => {
      if (args[0] !== 'COMMIT') return [];
      commits += 1;
      throw new Error('cannot commit - no transaction is active');
    },
    updateCell: () => 1,
    undoModification: () => ({ success: true })
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  // Nothing unsaved: an edit and its undo, whose transaction the engine ended.
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  await host.invoke('triggerUndo', []);
  assert.equal((await host.saveToDisk()).success, true);
  assert.equal(commits, 1);
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  await assert.rejects(() => host.saveToDisk(), COMMIT_ENDED);
  assert.equal(commits, 2);
  // The table shows the file again, and so does the history: nothing is left to save or undo.
  assert.equal(host.hasUnsavedChanges(), false);
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: false, reason: 'empty' });
});

test('a genuine BEGIN failure fails the mutation before it executes', async () => {
  const { host, nativeLog } = makeNativeHost({
    runQuery: (args) => {
      if (args[0] === 'BEGIN') throw new Error('database is locked');
      return [];
    },
    updateCell: () => 1
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  await assert.rejects(() => host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]), /database is locked/);
  // The edit rides updateCellBatch on the wire; neither spelling may have gone out.
  assert.equal(nativeMethods(nativeLog).some(m => m === 'updateCell' || m === 'updateCellBatch'), false);
  assert.equal(host.hasUnsavedChanges(), false);
});

// ---------------------------------------------------------------------------
// Native out-of-band export route: native exportDatabase/exportTable
// would return the whole result as ONE stdio frame, capped at 16 MiB, so a
// large export fails on native where WASM does 512 MiB. The host instead routes
// native exports through bridge.nativeExportDatabase()/nativeExportTable(json)
// — the shell drives the sidecar to write to a shell-owned temp and moves it to
// the dialog-picked dest; only a {success, savedAs} result crosses the pipe.
// The WASM path (existing tests above) is UNCHANGED: callWorker + saveFileAs.
// ---------------------------------------------------------------------------

test('native whole-DB export routes through bridge.nativeExportDatabase, never framing bytes via saveFileAs', async () => {
  let saveFileAsCalls = 0;
  const { host, nativeLog } = makeNativeHost(
    // A framed exportDatabase must never run on native — throw if the host
    // wrongly reaches for it.
    { exportDatabase: () => { throw new Error('framed exportDatabase must not run on native'); } },
    {},
    { saveFileAs: async () => { saveFileAsCalls += 1; return '/tmp/out'; } }
  );
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');            // clean native session, no open txn

  const res = await host.invoke('exportDb', ['y.db']) as Record<string, unknown>;
  assert.equal(res.success, true);
  assert.equal(res.savedAs, 'export.db');               // shell-provided basename, surfaced verbatim
  assert.equal(nativeLog.exportDbCalls, 1);             // the out-of-band bridge call
  assert.equal(saveFileAsCalls, 0);                     // no framed byte save
  assert.equal(nativeMethods(nativeLog).includes('exportDatabase'), false);  // no worker frame crossed
});

test('native table export routes through bridge.nativeExportTable with maxExportBytes in the serialized args, never framing bytes via saveFileAs', async () => {
  let saveFileAsCalls = 0;
  const { host, nativeLog } = makeNativeHost(
    { exportTable: () => { throw new Error('framed exportTable must not run on native'); } },
    {},
    { saveFileAs: async () => { saveFileAsCalls += 1; return '/tmp/u.csv'; } }
  );
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');

  const res = await host.invoke(
    'exportTable',
    [{ table: 'users' }, ['a', 'b'], null, null, { format: 'csv', header: false }]
  ) as Record<string, unknown>;
  assert.equal(res.success, true);
  assert.equal(res.savedAs, 'export.csv');
  assert.equal(saveFileAsCalls, 0);                     // no framed byte save
  assert.equal(nativeMethods(nativeLog).includes('exportTable'), false);   // no worker frame crossed

  // The serialized args carry the desktop 512 MiB ceiling (so the sidecar's
  // in-process exportTable isn't clipped by the worker's 16 MiB web-demo cap)
  // AND preserve the caller-passed options.
  assert.equal(nativeLog.exportTableArgs.length, 1);
  const serialized = JSON.parse(nativeLog.exportTableArgs[0]) as unknown[];
  const exportOptions = serialized[4] as Record<string, unknown>;
  assert.equal(exportOptions.maxExportBytes, 536870912);
  assert.equal(exportOptions.format, 'csv');
  assert.equal(exportOptions.header, false);
});

test('native exportDb save-first-if-dirty: cancel aborts before the export; accept COMMITs, THEN routes through nativeExportDatabase', async () => {
  const order: string[] = [];
  let answer = false;
  const asked: string[] = [];
  const { host, nativeLog, execTxnSql } = makeNativeHost(
    {
      updateCell: () => 1,
      // Record the moment the session COMMIT reaches the engine, then defer to
      // the shared txn fake (execTxnSql is only referenced at run time — after
      // makeNativeHost has assigned it).
      runQuery: (args) => {
        if (String(args[0]).trim().toUpperCase() === 'COMMIT') order.push('commit');
        return execTxnSql(args[0]);
      }
    },
    {},
    { nativeExportDatabase: async () => { order.push('export'); return { success: true, savedAs: 'y.db' }; } },
    {},
    { confirmAction: async ({ message }: { message: string }) => { asked.push(message); return answer; } }
  );
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);   // dirty: session txn open

  // The shell's window.confirm is the dialog plugin's async stand-in, whose
  // IPC the capabilities refuse: it never presents and answers a Promise, so
  // the export said "cancelled" without asking. It must not be consulted.
  const originalConfirm = (globalThis as { confirm?: unknown }).confirm;
  try {
    (globalThis as { confirm?: unknown }).confirm = () => { throw new Error('window.confirm must not be called'); };
    const refused = await host.invoke('exportDb', ['y.db']) as Record<string, unknown>;
    assert.equal(asked.length, 1, 'the in-page question was asked');
    assert.match(asked[0], /unsaved changes/);
    assert.equal(refused.success, false);
    assert.deepEqual(order, []);                         // nothing committed, nothing exported
    assert.equal(host.hasUnsavedChanges(), true);        // still dirty — the snapshot was never taken

    answer = true;
    const okResult = await host.invoke('exportDb', ['y.db']) as Record<string, unknown>;
    assert.equal(okResult.success, true);
    assert.equal(okResult.savedAs, 'y.db');
    // The save (COMMIT) must precede the out-of-band export — never export an
    // uncommitted, snapshot-inconsistent session.
    assert.deepEqual(order, ['commit', 'export']);
    assert.equal(nativeSql(nativeLog).includes('COMMIT'), true);
    assert.equal(nativeMethods(nativeLog).includes('exportDatabase'), false);   // still no framed bytes
    assert.equal(host.hasUnsavedChanges(), false);
  } finally {
    if (originalConfirm === undefined) delete (globalThis as { confirm?: unknown }).confirm;
    else (globalThis as { confirm?: unknown }).confirm = originalConfirm;
  }
});

test('native export dialog cancel ({success:false}) is a clean no-op — no error, no savedAs — for both DB and table exports', async () => {
  const { host } = makeNativeHost(
    {},
    {},
    {
      nativeExportDatabase: async () => ({ success: false }),
      nativeExportTable: async () => ({ success: false })
    }
  );
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  // `{success:false, cancelled:true}` is the shape export.js and the blob
  // inspector read (the VS Code host's saveFile contract): "Export cancelled",
  // not "Export failed".
  const db = await host.invoke('exportDb', ['y.db']) as Record<string, unknown>;
  assert.deepEqual(db, { success: false, cancelled: true });
  const table = await host.invoke('exportTable', [{ table: 't' }, ['a'], null, null, { format: 'csv' }]) as Record<string, unknown>;
  assert.deepEqual(table, { success: false, cancelled: true });
});

test('native empty-table export surfaces as a successful (0-byte) export, not an error', async () => {
  // Parity with the WASM route's empty Blob: the sidecar writes a 0-byte file
  // and the shell replies {success:true} — the host must NOT treat empty as
  // failure.
  const { host } = makeNativeHost(
    {},
    {},
    { nativeExportTable: async () => ({ success: true, savedAs: 'empty.csv' }) }
  );
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  const res = await host.invoke('exportTable', [{ table: 'empty' }, ['a'], null, null, { format: 'csv' }]) as Record<string, unknown>;
  assert.deepEqual(res, { success: true, savedAs: 'empty.csv' });
});

test('native exportDb is refused while a cell read session is open (dispatch-guard parity), then routes out-of-band once closed', async () => {
  const { host, nativeLog } = makeNativeHost({
    openCellReadSession: () => ({ sessionId: 's1', byteLength: 10, storageClass: 'blob' }),
    closeCellReadSession: () => ({ success: true })
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  await host.invoke('openCellReadSession', [{ table: 't', rowId: 1, column: 'c' }]);
  // Refused BEFORE any export is attempted — the out-of-band bridge is never hit.
  await assert.rejects(() => host.invoke('exportDb', ['y.db']), /cell read snapshot is active/);
  assert.equal(nativeLog.exportDbCalls, 0);
  await host.invoke('closeCellReadSession', ['s1']);
  const ok = await host.invoke('exportDb', ['y.db']) as Record<string, unknown>;
  assert.equal(ok.success, true);
  assert.equal(nativeLog.exportDbCalls, 1);             // now the out-of-band route runs
});

test('initialize and refreshContent surface the active engine for the badge', async () => {
  const engines: unknown[] = [];
  const { host } = makeNativeHost({});
  host.setWebviewMethods({
    refreshContent: async (_f: unknown, result: unknown) => {
      engines.push((result as Record<string, unknown>).engine);
      return { success: true };
    }
  });
  await host.start();
  const boot = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(boot.engine, 'wasm');                    // the empty startup DB is WASM
  await host.openFromShellPath('/tmp/y.db');
  assert.deepEqual(engines, ['native']);
  const init = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(init.engine, 'native');
});

test('a WASM-only bridge (no native members) reports engine wasm end to end', async () => {
  const { host } = makeHost({});
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/x.db');
  const init = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(init.engine, 'wasm');
});

test('setPragma on native does not open the session transaction (pragmas are untransactable)', async () => {
  const { host, nativeLog } = makeNativeHost({ setPragma: () => undefined });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  await host.invoke('setPragma', ['journal_mode', 'wal']);
  assert.deepEqual(nativeSql(nativeLog), []);           // no BEGIN wrapped around it
  // Still a history barrier, but on the file already: nothing for Save to write.
  assert.equal(host.hasUnsavedChanges(), false);
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: false, reason: 'barrier', barrierDescription: 'setPragma' });
});

// A pragma change on a native database runs outside the session transaction
// when none is open, in autocommit: whatever it writes (journal_mode's header,
// auto_vacuum's flag) is on the file when it answers. A clean database stays
// clean; the history barrier stays, because a replay across a foreign_keys or
// temp_store change would not do what the entry recorded (temp_store drops the
// TEMP tables that hold the engine's history).
test('a pragma change on a clean native database is on the file already: it stays clean, and undo still stops at it', async () => {
  const pushes: unknown[][] = [];
  const { host, txn } = makeNativeHost(
    { updateCell: () => 1, setPragma: (args) => ({ previous: null, value: args[1] }) },
    {},
    { setUnsavedState: async (...args: unknown[]) => { pushes.push(args); } }
  );
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  await host.saveToDisk();
  assert.equal(host.hasUnsavedChanges(), false);
  for (const [pragma, value] of [
    ['journal_mode', 'wal'], ['foreign_keys', false], ['synchronous', 1], ['cache_size', -4000],
    ['locking_mode', 'normal'], ['temp_store', 2], ['auto_vacuum', 2]
  ] as Array<[string, unknown]>) {
    await host.invoke('setPragma', [pragma, value]);
    assert.equal(txn.open, false, `${pragma} opened a transaction`);
    assert.equal(host.hasUnsavedChanges(), false, `${pragma} left the database unsaved`);
    // What ⌘Q and the window close read.
    assert.deepEqual(pushes.at(-1)?.slice(0, 2), [false, 0], `${pragma} told the shell there is unsaved work`);
  }
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: false, reason: 'barrier', barrierDescription: 'setPragma' });
});

test('a pragma change on a native database with unsaved edits leaves it unsaved until Save', async () => {
  const { host, txn } = makeNativeHost({ updateCell: () => 1, setPragma: (args) => ({ previous: null, value: args[1] }) });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);   // txn open
  await host.invoke('setPragma', ['synchronous', 1]);
  assert.equal(txn.open, true);
  assert.equal(host.hasUnsavedChanges(), true);
  await host.saveToDisk();
  assert.equal(host.hasUnsavedChanges(), false);
});

test('a pragma change whose engine answer has no reports counts as unsaved on WebAssembly', async () => {
  const { host } = makeHost({ setPragma: () => undefined });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/x.db');
  assert.equal(host.hasUnsavedChanges(), false);
  await host.invoke('setPragma', ['foreign_keys', true]);
  assert.equal(host.hasUnsavedChanges(), true);
});

// A change queued behind a console run or a Save that ends the session
// transaction would run with none open and reach the file before Save; its
// own frame asks the sidecar to open one (native-host.js). setPragma stays
// outside the session.
test('every native change but setPragma asks its own frame for the session transaction', async () => {
  const { host, nativeLog } = makeNativeHost({
    updateCell: () => 1,
    deleteRows: () => ({ history: { id: 9, bytes: 64, rows: 1 } }),
    undoHistoryEntry: () => ({}),
    addColumn: () => ({}),
    setPragma: (args) => ({ previous: null, value: args[1] })
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  await host.invoke('deleteRows', ['t', [2]]);
  await host.invoke('triggerUndo', []);
  await host.invoke('addColumn', ['t', 'n', 'TEXT']);
  await host.saveToDisk();
  await host.invoke('setPragma', ['synchronous', 1]);
  const flags = nativeLog.envelopes
    .filter(e => ['updateCellBatch', 'deleteRows', 'undoHistoryEntry', 'addColumn', 'setPragma', 'runQuery'].includes(e.content.targetMethod))
    .map(e => [e.content.targetMethod, (e.content as { inSession?: boolean }).inSession === true]);
  assert.deepEqual(flags.filter(([method]) => method !== 'runQuery'), [
    ['updateCellBatch', true], ['deleteRows', true], ['undoHistoryEntry', true], ['addColumn', true], ['setPragma', false]
  ]);
  // The host's own statements (BEGIN, COMMIT) are not changes.
  assert.equal(flags.filter(([method, flag]) => method === 'runQuery' && flag).length, 0);
});

// What the page showed of the rows (src/core/shown-rows.ts): the version alone,
// then the values in the same turn once the engine asks for them.
test('a native change carries what its page showed, and a WebAssembly one does not', async () => {
  const refusal = (error: Record<string, unknown>) => Object.assign(new Error(String(error.message)), { more: { error } });
  const needed = () => refusal({ name: 'ShownRowsNeededError', code: 'ERR_SHOWN_ROWS_NEEDED', message: 'needed' });
  const changed = () => refusal({ name: 'RowsChangedError', code: 'ERR_ROWS_CHANGED', question: 4, rows: 1, changed: 1, unknown: 1, message: 'changed' });
  const answers: Array<() => unknown> = [];
  const pages: unknown[] = [];
  const made = (page: unknown, answer: unknown) => { pages.push(page); (answers.shift() ?? (() => undefined))(); return answer; };
  const history = { id: 9, bytes: 64, rows: 1 };
  const { host, nativeLog } = makeNativeHost({
    updateCellBatch: (args) => made((args[1] as { page?: unknown }).page, { history, moved: [] }),
    deleteRows: (args) => made((args[1] as { page?: unknown }).page, { history })
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  const guard = { readAt: '7:1', shown: () => ({ columns: ['c'], rows: '[[1,0]]' }) };
  const changes: Array<[string, unknown[]]> = [
    ['updateCell', ['t', 1, 'c', 'v', 'o', 1048576, guard]],
    ['updateCellBatch', ['t', [{ rowId: 1, column: 'c', value: 'v' }], undefined, 1048576, guard]],
    ['deleteRows', ['t', [1], guard]]
  ];
  for (const [method, args] of changes) {
    pages.length = 0;
    await host.invoke(method, args);
    assert.deepEqual(pages, [{ readAt: '7:1' }], `${method}: one request, and no value in it`);
    // A Save asked for meanwhile waits for both requests: they are one turn.
    pages.length = 0;
    answers.push(() => { throw needed(); });
    const from = nativeLog.envelopes.length;
    await Promise.all([host.invoke(method, args), host.saveToDisk()]);
    assert.deepEqual(pages, [{ readAt: '7:1' }, { readAt: '7:1', columns: ['c'], rows: '[[1,0]]' }], method);
    const engineMethod = method === 'deleteRows' ? method : 'updateCellBatch';
    assert.deepEqual(nativeLog.envelopes.slice(from).map(e => (e.content.payload[0] === 'COMMIT' ? 'COMMIT' : e.content.targetMethod))
      .filter(name => name === engineMethod || name === 'COMMIT'), [engineMethod, engineMethod, 'COMMIT']);
    // The question reaches the page with its fields, and its answer the engine.
    answers.push(() => { throw changed(); });
    await assert.rejects(host.invoke(method, args), (error: any) => error.code === 'ERR_ROWS_CHANGED' && error.question === 4 && error.unknown === 1);
    pages.length = 0;
    await host.invoke(method, [...args.slice(0, -1), { ...guard, anyway: 4 }]);
    assert.deepEqual(pages, [{ readAt: '7:1', columns: ['c'], rows: '[[1,0]]', anyway: 4 }], method);
    pages.length = 0;
    await host.invoke(method, args.slice(0, -1));
    assert.deepEqual(pages, [undefined], `${method}: held to nothing where the page says nothing`);
  }

  const sent: unknown[][] = [];
  const own = makeHost(withHistoryRoutes({
    initializeDatabase: () => ({ isReadOnly: false, storage: 'memory' }), ping: () => true,
    deleteRows: (args: unknown[]) => { sent.push(args); return { history }; }
  }) as never, { readDatabaseBytes: async () => new Uint8Array(16) });
  await own.host.start();
  own.host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await own.host.openFromShellPath('/tmp/w.db');
  await own.host.invoke('deleteRows', ['t', [1], guard]);
  assert.equal(sent.length, 1);
  assert.equal(JSON.stringify(sent[0]).includes('readAt'), false);
});

test('the undo and redo of a native cell edit carry what its page showed of the rows, where the edit kept it', async () => {
  const more: Record<string, unknown> = {};
  let id = 0;
  let replays: unknown[][] = [];
  const engine = {
    updateCellBatch: () => ({ history: { id: ++id, bytes: 64 }, moved: [], madeUnder: '7:3', ...more }),
    undoHistoryEntry: (args: unknown[]) => { replays.push(args); return {}; },
    redoHistoryEntry: (args: unknown[]) => { replays.push(args); return {}; }
  };
  const { host } = makeNativeHost(engine, {}, { loadSettings: async () => ({ maxUndoMemory: 1048576 }) });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  const shown = { columns: ['c', 'd'], rows: '[[1,[6,"a"],[6,"b"]]]' };
  const guard = { readAt: '7:1', shown: () => shown, keep: () => ({ bytes: 100, shown: () => shown }) };
  const edit = (held: unknown) => host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576, held]);
  const undone = async () => {
    replays = [];
    assert.equal((await host.invoke('triggerUndo', []) as { performed: boolean }).performed, true);
    return replays[0];
  };
  await edit(guard);
  const page = { readAt: '7:3', ...shown };
  assert.deepEqual(await undone(), [id, page], 'under the version the edit was made in');
  await host.invoke('triggerRedo', []);
  assert.deepEqual(replays[1], [id, page]);

  // As before: an answered question, more than is kept, a moved row, an engine that names no version.
  for (const [held, answer] of [
    [{ ...guard, anyway: 4 }, {}], [{ ...guard, keep: () => null }, {}], [{ readAt: '7:1', shown: guard.shown }, {}], [undefined, {}],
    [guard, { moved: [[0, 5]] }], [guard, { madeUnder: undefined }]
  ] as Array<[unknown, Record<string, unknown>]>) {
    Object.assign(more, { moved: [], madeUnder: '7:3' }, answer);
    await edit(held);
    assert.deepEqual(await undone(), [id], JSON.stringify([held, answer]));
  }
  Object.assign(more, { moved: [], madeUnder: '7:3' });
  // Sent behind another change, whose value the page need not show yet.
  await Promise.all([edit(guard), edit(guard)]);
  assert.deepEqual([await undone(), await undone()], [[id], [id - 1, page]]);
  // What is kept counts against the undo memory.
  const large = { ...guard, keep: () => ({ bytes: 600000, shown: () => shown }) };
  await edit(large);
  await edit(large);
  await undone();
  assert.equal((await host.invoke('triggerUndo', []) as { performed: boolean }).performed, false);

  const own = makeHost(withHistoryRoutes({
    initializeDatabase: () => ({ isReadOnly: false, storage: 'memory' }), ping: () => true,
    updateCellBatch: () => ({ history: { id: 9, bytes: 64 }, moved: [] }),
    undoHistoryEntry: engine.undoHistoryEntry
  }) as never, { readDatabaseBytes: async () => new Uint8Array(16) });
  await own.host.start();
  own.host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await own.host.openFromShellPath('/tmp/w.db');
  await own.host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576, { ...guard, keep: () => assert.fail('kept on WebAssembly') }]);
  replays = [];
  await own.host.invoke('triggerUndo', []);
  assert.deepEqual(replays, [[9]]);
});

test('native transport errors reject the pending call with the structured reason', async () => {
  const { members } = makeNativeBridgeMembers({
    initializeDatabase: () => ({ isReadOnly: false, storage: 'memory' }),
    ping: () => true
  });
  const { host } = makeHost({}, {
    ...members,
    nativeRpc: async (_dbId: string, json: string) => {
      const envelope = JSON.parse(json) as Envelope;
      if (envelope.content.targetMethod === 'fetchSchema') {
        throw new Error('ERR_NATIVE_SIDECAR_EXITED: exited with code 1');
      }
      return JSON.stringify({ channel: 'rpc', content: {
        kind: 'response', messageId: envelope.content.messageId, success: true,
        data: { isReadOnly: false, storage: 'memory' }
      } });
    }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  await assert.rejects(() => host.invoke('fetchSchema', []), /ERR_NATIVE_SIDECAR_EXITED/);
});

test('outbound native envelopes are frame-codec encoded: Uint8Array args become base64 markers', async () => {
  let rawJson = '';
  const { members } = makeNativeBridgeMembers({
    initializeDatabase: () => ({ isReadOnly: false, storage: 'memory' }),
    runQuery: () => [],
    ping: () => true
  });
  let editJson = '';
  const innerRpc = members.nativeRpc;
  members.nativeRpc = async (dbId: string, json: string) => {
    const envelope = JSON.parse(json) as Envelope;
    if (envelope.content.targetMethod === 'insertRowWithHistory') rawJson = json;
    if (envelope.content.targetMethod === 'updateCellBatch') editJson = json;
    return innerRpc(dbId, json);
  };
  const { host } = makeHost({}, {
    ...members,
    nativeRpc: members.nativeRpc
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');

  // A blob in a row: the bytes must cross as the codec's exact-two-key marker,
  // which is what the sidecar's reader decodes back into a Uint8Array.
  await host.invoke('insertRow', ['t', { c: new Uint8Array([7, 8]) }])
    .catch(() => { /* no insertRowWithHistory fake — the send is what matters */ });
  const parsed = JSON.parse(rawJson) as { content: { payload: [string, Record<string, unknown>] } };
  assert.deepEqual(parsed.content.payload[1].c, { __type: 'Uint8Array', base64: 'Bwg=' });
  // A blob cell edit crosses inside the request's one JSON text, as
  // history-codec.ts tags it (BLOB, hex), with no byte array beside it.
  // (This test used the cell edit for the marker until edits crossed so.)
  await host.invoke('updateCell', ['t', 1, 'c', new Uint8Array([7, 8]), null, 1048576])
    .catch(() => { /* no updateCellBatch fake — the send is what matters */ });
  const edit = JSON.parse(editJson) as { content: { payload: [string, { edits: string }] } };
  assert.deepEqual(JSON.parse(edit.content.payload[1].edits), [[1, 0, HISTORY_VALUE_TAG.BLOB, '0708']]);
  assert.equal(editJson.includes('__type'), false);
});

// ============================================================================
// Defects a review found
// ============================================================================

// CRITICAL 1, under the registry. The old single-document host tore the live
// native session down to make room for the new open, which left the shared WASM
// worker NOT holding the document currentPath named — so a failed fallback made
// ⌘S export a stale/empty image over the user's REAL file, and the host needed
// an invalidate-the-document recovery to stop it.
//
// A registry open builds a NEW entry with its OWN engine and only commits it on
// success, so the property is now stronger and structural: a failed open cannot
// touch — let alone damage — the database that was already open. This is the
// same scenario, asserting that.
test('a failed open leaves the live native database completely intact: no teardown, still dirty, still saveable to its own path', async () => {
  let declineNative = false;
  let failRead = false;
  const { txn, exec } = makeTxnFake();
  const { members, log } = makeNativeBridgeMembers({
    initializeDatabase: () => { txn.open = false; return { isReadOnly: false, storage: 'memory' }; },
    runQuery: (args) => exec(args[0]),
    updateCell: () => 1,
    ping: () => true
  });
  const realOpen = members.nativeOpen;
  members.nativeOpen = async (path: string, readOnly: boolean) => {
    if (declineNative) throw new Error('ERR_NATIVE_OPEN_FAILED: symlinked final component');
    return realOpen(path, readOnly);
  };
  const { host, posted, saved } = makeHost(
    { exportDatabase: () => new Uint8Array([9, 9, 9]) },   // what a rogue ⌘S would write
    {
      ...members,
      readDatabaseBytes: async () => {
        if (failRead) throw new Error('EACCES: read refused');
        return new Uint8Array([1, 2, 3]);
      }
    }
  );
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });

  await host.openFromShellPath('/tmp/precious.db');              // native session
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  assert.equal(host.hasUnsavedChanges(), true);                  // dirty, txn open

  declineNative = true;
  failRead = true;
  await assert.rejects(() => host.openFromShellPath('/tmp/second.db'), /EACCES/);
  assert.equal(log.closes, 0);                                   // the live sidecar was never touched
  assert.equal(host.listDatabases().length, 1);                  // and no half-built entry was kept

  // The pending edit survived, and ⌘S is a real COMMIT on precious.db's own
  // sidecar — never a byte export of some other image over the file.
  assert.equal(host.hasUnsavedChanges(), true);
  assert.equal((await host.saveToDisk()).success, true);
  assert.equal(saved.path, undefined);                           // bridge.saveDatabase never ran
  assert.equal(posted.filter(p => p.content.targetMethod === 'exportDatabase').length, 0);
  assert.equal(host.hasUnsavedChanges(), false);
  assert.deepEqual(txn.applied, ['BEGIN', 'COMMIT']);

  const init = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(init.filename, 'precious.db');
  assert.equal(init.engine, 'native');
});

// Companion boundary: when NO native teardown happened and the failure fired
// before the worker was touched (the maxFileSize cap), the previous document
// is still fully intact in the worker — a failed open must not destroy it.
test('a failed pure-WASM second open before the worker is touched preserves the current document', async () => {
  const { host, saved } = makeHost(
    { exportDatabase: () => new Uint8Array([7]), updateCell: () => 1 },
    {
      pickDatabase: async () => ({ path: '/tmp/huge.db', name: 'huge.db', size: 5 * 1024 * 1024 }),
      // The shell refuses the oversize read before allocating anything.
      readDatabaseBytes: async (p: string) => {
        if (p === '/tmp/huge.db') throw new Error(SIZE_REFUSAL);
        return new Uint8Array([1, 2, 3]);
      },
      loadSettings: async () => ({ maxFileSize: 1 })
    }
  );
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/keep.db');                  // WASM open (no native bridge)
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);

  await assert.rejects(() => host.openDatabaseViaDialog(), /maximum allowed size/);

  // The old document survived: still saveable to its own path.
  assert.equal(host.hasUnsavedChanges(), true);
  const ok = await host.saveToDisk();
  assert.equal(ok.success, true);
  assert.equal(saved.path, '/tmp/keep.db');
  const init = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(init.filename, 'keep.db');
});

// IMPORTANT 2: a bare COMMIT in the console reports mutated:false, so nothing
// used to reconcile nativeTxnOpen — the stale-true flag made ensureSessionTxn
// early-return and every later grid mutation autocommitted straight into the
// user's file (persist-without-⌘S), while ⌘S "succeeded" via the tolerance
// path writing nothing. The post-console probe must resynchronize the flag.
test('console COMMIT divergence: the next grid edit still runs inside a fresh transaction and ⌘S is a real COMMIT', async () => {
  const editsUnderTxn: boolean[] = [];
  const { host, txn, execTxnSql } = makeNativeHost({
    updateCell: () => { editsUnderTxn.push(txn.open); return 1; },
    runConsole: (args) => {
      execTxnSql(String(args[0]));   // the script's raw COMMIT reaches the engine
      return { results: [], mutated: false, changes: 0, durationMs: 1 };
    }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');

  await host.invoke('updateCell', ['t', 1, 'c', 'v1', 'o', 1048576]);   // BEGIN + pending edit
  await host.invoke('runConsole', ['COMMIT', {}]);                       // script commits underneath
  assert.equal(txn.open, false);                                         // engine is in autocommit

  // The divergence victim: without reconciliation this edit ran OUTSIDE any
  // transaction (txn.open false ⇒ instantly persisted to the real file).
  await host.invoke('updateCell', ['t', 1, 'c', 'v2', 'v1', 1048576]);
  assert.deepEqual(editsUnderTxn, [true, true]);                         // both edits were pending
  assert.equal(txn.open, true);

  // ⌘S must be an honest COMMIT that actually closes the transaction.
  const ok = await host.saveToDisk();
  assert.equal(ok.success, true);
  assert.equal(txn.open, false);
  assert.equal(host.hasUnsavedChanges(), false);
  // Engine-side truth, in order: edit#1's BEGIN, the script's COMMIT, edit#2's
  // fresh BEGIN, then the real ⌘S COMMIT. The run's frame read the engine's
  // state (inTransaction), so no probe transaction was opened in between.
  assert.deepEqual(txn.applied, ['BEGIN', 'COMMIT', 'BEGIN', 'COMMIT']);
});

test('console ROLLBACK divergence reconciles the same way: later edits are pending again, not autocommitted', async () => {
  const editsUnderTxn: boolean[] = [];
  const { host, txn, execTxnSql } = makeNativeHost({
    updateCell: () => { editsUnderTxn.push(txn.open); return 1; },
    runConsole: (args) => {
      execTxnSql(String(args[0]));
      return { results: [], mutated: false, changes: 0, durationMs: 1 };
    }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');

  await host.invoke('updateCell', ['t', 1, 'c', 'v1', 'o', 1048576]);
  await host.invoke('runConsole', ['ROLLBACK', {}]);
  assert.equal(txn.open, false);

  await host.invoke('updateCell', ['t', 1, 'c', 'v2', 'v1', 1048576]);
  assert.deepEqual(editsUnderTxn, [true, true]);
  assert.equal(txn.open, true);                                  // pending until ⌘S
});

test('a mutating console script with a COMMIT tail reconciles too: the next mutation BEGINs afresh', async () => {
  const editsUnderTxn: boolean[] = [];
  const { host, txn, execTxnSql } = makeNativeHost({
    updateCell: () => { editsUnderTxn.push(txn.open); return 1; },
    runConsole: () => {
      // Simulates `INSERT ...; COMMIT` while the session txn was open: the
      // worker reports mutated:true (the INSERT) but the tail COMMIT already
      // closed the transaction under the host.
      execTxnSql('COMMIT');
      return { results: [], mutated: true, changes: 1, durationMs: 1 };
    }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');

  await host.invoke('updateCell', ['t', 1, 'c', 'v1', 'o', 1048576]);   // txn open
  await host.invoke('runConsole', ['INSERT INTO t DEFAULT VALUES; COMMIT', {}]);
  assert.equal(txn.open, false);                                 // reconciled to autocommit truth

  await host.invoke('updateCell', ['t', 1, 'c', 'v2', 'v1', 1048576]);
  assert.deepEqual(editsUnderTxn, [true, true]);                 // never autocommitted
  assert.equal(txn.open, true);
});

// IMPORTANT 4: the most dangerous transition — a genuine COMMIT failure must
// keep the transaction open and the session dirty so the user can retry.
test('a genuine COMMIT failure keeps the session dirty and open; a second save retries the COMMIT without re-BEGIN', async () => {
  let failCommitOnce = true;
  const { host, txn, execTxnSql } = makeNativeHost({
    updateCell: () => 1,
    runQuery: (args) => {
      const sql = String(args[0]).trim().toUpperCase();
      if (sql === 'COMMIT' && failCommitOnce) {
        failCommitOnce = false;
        throw new Error('disk I/O error');   // SQLite keeps the txn open on failed COMMIT
      }
      return execTxnSql(args[0]);
    }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);

  await assert.rejects(() => host.saveToDisk(), /disk I\/O error/);
  assert.equal(host.hasUnsavedChanges(), true);                  // still dirty — retry possible
  assert.equal(txn.open, true);                                  // engine still holds the txn

  const ok = await host.saveToDisk();                            // retry
  assert.equal(ok.success, true);
  assert.equal(host.hasUnsavedChanges(), false);
  assert.equal(txn.open, false);
  assert.deepEqual(txn.applied, ['BEGIN', 'COMMIT']);            // one txn: no re-BEGIN between saves
});

// CONCERN 5: PRAGMA foreign_keys is a SILENT SQLite no-op inside an open
// transaction — the engine neither applies nor reports it. The host must
// refuse loudly instead of letting a data-integrity control silently no-op.
test('setPragma foreign_keys is refused while a native transaction is open, and allowed once the session is clean', async () => {
  const pragmas: unknown[][] = [];
  const { host, nativeLog } = makeNativeHost({
    updateCell: () => 1,
    setPragma: (args) => { pragmas.push(args); return undefined; }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);   // txn open

  await assert.rejects(
    () => host.invoke('setPragma', ['foreign_keys', true]),
    /Save or discard/
  );
  // Refused host-side: the envelope never reached the engine, and no barrier
  // was recorded for an action that did not happen.
  assert.equal(nativeMethods(nativeLog).includes('setPragma'), false);

  // journal_mode IS gated with a clear message: inside a native txn the fork's
  // own error is a misleading generic "SQL logic error", so the host pre-empts
  // it with "save or discard first" and never forwards the pragma.
  await assert.rejects(
    host.invoke('setPragma', ['journal_mode', 'wal']),
    /Save or discard the pending changes before changing the journal mode/
  );
  assert.notDeepEqual(pragmas.at(-1), ['journal_mode', 'wal']);

  await host.saveToDisk();                                       // txn closed
  await host.invoke('setPragma', ['foreign_keys', true]);        // now allowed
  assert.deepEqual(pragmas.at(-1), ['foreign_keys', true]);
});

test('setPragma foreign_keys passes through on WASM regardless of dirty state (in-memory image, no session txn)', async () => {
  const pragmas: unknown[][] = [];
  const { host } = makeHost({
    updateCell: () => 1,
    setPragma: (args) => { pragmas.push(args); return undefined; }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/x.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  await host.invoke('setPragma', ['foreign_keys', true]);
  assert.deepEqual(pragmas.at(-1), ['foreign_keys', true]);
});

// MINOR: the pending map is shared by both transports (and, now, by every open
// database). A WASM worker error while the native engine is active must fail
// only its own (WASM) calls — in-flight native RPCs are alive on
// bridge.nativeRpc and must settle. Here the WASM worker under test is the boot
// placeholder's, still live because the native open only made it inactive.
test('worker.onerror rejects only WASM-transport pendings; in-flight native calls still settle', async () => {
  let releaseNative!: () => void;
  const gate = new Promise<void>((resolve) => { releaseNative = resolve; });
  const schema = { tables: [{ name: 't' }], views: [], indexes: [] };
  const { members } = makeNativeBridgeMembers({
    initializeDatabase: () => ({ isReadOnly: false, storage: 'memory' }),
    runQuery: () => [],
    ping: () => true,
    fetchSchema: () => schema
  });
  const innerRpc = members.nativeRpc;
  members.nativeRpc = async (dbId: string, json: string) => {
    const envelope = JSON.parse(json) as Envelope;
    if (envelope.content.targetMethod === 'fetchSchema') await gate;   // hold the call in flight
    return innerRpc(dbId, json);
  };
  const realOpen = members.nativeOpen;
  members.nativeOpen = async (path: string, readOnly: boolean) => {
    if (path === '/tmp/wasm-only.db') throw new Error('ERR_NATIVE_UNAVAILABLE');   // force the WASM lane
    return realOpen(path, readOnly);
  };
  const { host, workers } = makeHost({}, { ...members });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  // A WASM database the user keeps open alongside the native one (the boot
  // placeholder is dropped by the first real open, so open a real file).
  await host.openFromShellPath('/tmp/wasm-only.db');
  const wasmWorker = workers.at(-1)!;
  await host.openFromShellPath('/tmp/y.db');            // native; now active

  const inFlight = host.invoke('fetchSchema', []);
  wasmWorker.onerror?.(new Error('wasm worker crashed'));   // must not touch the native pending
  releaseNative();
  // Settled by the NATIVE response, not spuriously rejected by another
  // database's WASM crash.
  assert.deepEqual(await inFlight, schema);
});

// ---------------------------------------------------------------------------
// Fork-message engine (live-smoke regression): the real sidecar's tjs fork
// answers "SQL logic error" for EVERY errno-1 condition, so any transaction
// tolerance keyed on the classic contextual strings is dead code natively.
// The live drive caught this: the reconciliation probe's nested BEGIN came
// back generic, was treated as a genuine failure, and every mutating console
// run on native errored out. These tests run the key transitions against the
// fork's actual message behavior.
// ---------------------------------------------------------------------------

test('fork messages: a mutating console run still lands — the probe adopts the generic nesting answer', async () => {
  const { host, txn } = makeNativeHost({
    runConsole: () => ({ results: [], mutated: true, changes: 1, durationMs: 1 })
  }, {}, {}, { txnFlavor: 'fork' });
  await host.start();
  let refreshed = 0;
  host.setWebviewMethods({ refreshContent: async () => { refreshed++; return { success: true }; } });
  await host.openFromShellPath('/tmp/y.db');
  refreshed = 0;   // the open itself refreshes once; count only the console's

  // Must resolve (the live symptom was a rejection rendered as a console
  // error), record the barrier, and leave the mutation pending.
  const res = await host.invoke('runConsole', ['INSERT INTO t DEFAULT VALUES', {}]) as Record<string, unknown>;
  assert.equal(res.mutated, true);
  assert.equal(host.hasUnsavedChanges(), true);
  assert.equal(refreshed, 1);
  assert.equal(txn.open, true);

  const ok = await host.saveToDisk();
  assert.equal(ok.success, true);
  assert.equal(txn.open, false);
  assert.equal(host.hasUnsavedChanges(), false);
});

test('fork messages: console COMMIT divergence reconciles through the state probe', async () => {
  const editsUnderTxn: boolean[] = [];
  const { host, txn, execTxnSql } = makeNativeHost({
    updateCell: () => { editsUnderTxn.push(txn.open); return 1; },
    runConsole: (args) => {
      execTxnSql(String(args[0]));
      return { results: [], mutated: false, changes: 0, durationMs: 1 };
    }
  }, {}, {}, { txnFlavor: 'fork' });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');

  await host.invoke('updateCell', ['t', 1, 'c', 'v1', 'o', 1048576]);
  await host.invoke('runConsole', ['COMMIT', {}]);
  assert.equal(txn.open, false);

  await host.invoke('updateCell', ['t', 1, 'c', 'v2', 'v1', 1048576]);
  assert.deepEqual(editsUnderTxn, [true, true]);         // never autocommitted
  const ok = await host.saveToDisk();
  assert.equal(ok.success, true);
  assert.equal(txn.open, false);
  // No probe transaction between the script's COMMIT and edit#2's BEGIN: the
  // run's frame reported the engine's state.
  assert.deepEqual(txn.applied, ['BEGIN', 'COMMIT', 'BEGIN', 'COMMIT']);
});

test('fork messages: a genuine COMMIT failure is still separated from the generic no-txn answer by probing the engine', async () => {
  let failCommitOnce = true;
  const { host, txn, execTxnSql } = makeNativeHost({
    updateCell: () => 1,
    runQuery: (args) => {
      const sql = String(args[0]).trim().toUpperCase();
      if (sql === 'COMMIT' && failCommitOnce) {
        failCommitOnce = false;
        // Fork errstr for SQLITE_IOERR — a REAL failure; the txn stays open.
        throw new Error('disk I/O error');
      }
      return execTxnSql(args[0]);
    }
  }, {}, {}, { txnFlavor: 'fork' });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);

  // The COMMIT failure is not the classic no-txn message, so the host probes:
  // the transaction is still open (probe BEGIN answers the generic nesting
  // refusal) ⇒ genuine failure ⇒ reject, stay dirty, keep the txn.
  await assert.rejects(() => host.saveToDisk(), /disk I\/O error/);
  assert.equal(host.hasUnsavedChanges(), true);
  assert.equal(txn.open, true);

  const ok = await host.saveToDisk();
  assert.equal(ok.success, true);
  assert.equal(txn.open, false);
  assert.deepEqual(txn.applied, ['BEGIN', 'COMMIT']);    // one txn; retry did not re-BEGIN
});

// ============================================================================
// Defects a second review found
// ============================================================================

// STILL-OPEN CRITICAL slice, under the registry. The nastiest ordering: the new
// open's nativeOpen SUCCEEDS (a second sidecar is live), its init refuses, and
// the WASM lane then fails on the cap. The single-document host had to arm an
// invalidation here or ⌘S would overwrite the old file with the empty startup
// image; the registry instead has to (a) reap the second sidecar it spawned and
// (b) leave the first database — its sidecar, its pending edit, its identity —
// untouched.
test('init-refusal slice: native open ok, native init refuses, cap fails the WASM lane — the second sidecar is reaped and the first database is untouched', async () => {
  let refuseNativeInit = false;
  const { txn, exec } = makeTxnFake();
  const { members, log } = makeNativeBridgeMembers({
    initializeDatabase: () => {
      if (refuseNativeInit) throw new Error('file is not a database');
      txn.open = false;
      return { isReadOnly: false, storage: 'memory' };
    },
    runQuery: (args) => exec(args[0]),
    updateCell: () => 1,
    ping: () => true
  });
  const { host, posted, saved } = makeHost(
    { exportDatabase: () => new Uint8Array([9, 9, 9]) },   // what a rogue ⌘S would write
    {
      ...members,
      pickDatabase: async () => ({ path: '/tmp/huge-corrupt.db', name: 'huge-corrupt.db', size: 5 * 1024 * 1024 }),
      // The shell refuses the WASM lane's oversize read (native init already refused).
      readDatabaseBytes: async (p: string) => {
        if (p === '/tmp/huge-corrupt.db') throw new Error(SIZE_REFUSAL);
        return new Uint8Array([1, 2, 3]);
      },
      loadSettings: async () => ({ maxFileSize: 1 })
    }
  );
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/precious.db');              // native
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  assert.equal(host.hasUnsavedChanges(), true);

  refuseNativeInit = true;
  await assert.rejects(() => host.openDatabaseViaDialog(), /maximum allowed size/);
  // Exactly the SECOND sidecar was reaped, by its own id — never the first.
  assert.deepEqual(log.closedIds, [log.openedIds[1]]);
  assert.equal(host.listDatabases().length, 1);                  // no half-built entry survived

  // The first database is fully intact: its pending edit, and a ⌘S that is a
  // COMMIT on its own sidecar rather than a byte export over the file.
  assert.equal(host.hasUnsavedChanges(), true);
  assert.equal((await host.saveToDisk()).success, true);
  assert.equal(saved.path, undefined);                           // bridge.saveDatabase never ran
  assert.equal(posted.filter(p => p.content.targetMethod === 'exportDatabase').length, 0);
  const init = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(init.filename, 'precious.db');
  assert.equal(init.engine, 'native');
});

test('init-refusal slice, read-throw variant: a readDatabaseBytes failure after the refusal also leaves the first database intact', async () => {
  let refuseNativeInit = false;
  const { txn, exec } = makeTxnFake();
  const { members, log } = makeNativeBridgeMembers({
    initializeDatabase: () => {
      if (refuseNativeInit) throw new Error('file is not a database');
      txn.open = false;
      return { isReadOnly: false, storage: 'memory' };
    },
    runQuery: (args) => exec(args[0]),
    updateCell: () => 1,
    ping: () => true
  });
  const { host, saved } = makeHost(
    { exportDatabase: () => new Uint8Array([9, 9, 9]) },
    {
      ...members,
      readDatabaseBytes: async () => { throw new Error('EACCES: read refused'); }
    }
  );
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/precious.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);

  refuseNativeInit = true;
  await assert.rejects(() => host.openFromShellPath('/tmp/corrupt.db'), /EACCES/);
  assert.deepEqual(log.closedIds, [log.openedIds[1]]);           // only the refused sidecar
  assert.equal(host.listDatabases().length, 1);
  assert.equal(host.hasUnsavedChanges(), true);                  // the pending edit is still there
  assert.equal((await host.saveToDisk()).success, true);
  assert.equal(saved.path, undefined);
  assert.equal(host.hasUnsavedChanges(), false);
});

// NEW IMPORTANT (introduced by round 1): autocommit after a failed COMMIT is
// SQLite's documented auto-rollback signature (SQLITE_FULL/IOERR/NOMEM/
// INTERRUPT may roll the transaction back; checking autocommit is the
// official detection). The probe-false branch used to read that as tolerable
// state noise and let saveToDisk checkpoint + clean the title — a silent
// discard of the session. It must reject loudly instead.
test('an auto-rolled-back COMMIT is a loud failure, not a fake save (fork messages)', async () => {
  const { host, txn } = makeNativeHost({ updateCell: () => 1 }, {}, {}, { txnFlavor: 'fork' });
  await host.start();
  let refreshes = 0;
  host.setWebviewMethods({ refreshContent: async () => { refreshes++; return { success: true }; } });
  await host.openFromShellPath('/tmp/y.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  refreshes = 0;

  txn.autoRollbackNextCommit = true;
  await assert.rejects(() => host.saveToDisk(), COMMIT_ENDED);
  // The edit is gone from the engine, so it is neither unsaved nor undoable:
  // left "Edited", the next Save had nothing to commit and said "Saved".
  assert.equal(host.hasUnsavedChanges(), false);
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: false, reason: 'empty' });
  assert.equal(txn.open, false);                          // engine really is in autocommit
  assert.equal(refreshes, 1);                             // grid told to reload the engine truth
  // Edit txn, the engine's auto-rollback, then the classifying probe's own
  // empty open/close pair (real transitions, so the fake logs them).
  assert.deepEqual(txn.applied, ['BEGIN', 'AUTO-ROLLBACK', 'BEGIN', 'COMMIT']);

  // The session is recoverable: a new edit opens a fresh transaction and a
  // clean save commits it.
  await host.invoke('updateCell', ['t', 1, 'c', 'v2', 'v', 1048576]);
  const ok = await host.saveToDisk();
  assert.equal(ok.success, true);
  assert.deepEqual(txn.applied, ['BEGIN', 'AUTO-ROLLBACK', 'BEGIN', 'COMMIT', 'BEGIN', 'COMMIT']);
});

test('a failed Save takes the history back to the last one: earlier edits stay undoable, an undone one is applied again', async () => {
  const undone: unknown[] = [];
  const { host, txn } = makeNativeHost({
    updateCell: () => 1,
    undoModification: (args) => { undone.push(args[0]); return { success: true }; }
  }, {}, {}, { reportsSession: true });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  for (const value of ['saved 1', 'saved 2']) await host.invoke('updateCell', ['t', 1, 'c', value, 'o', 1048576]);
  await host.saveToDisk();
  await host.invoke('triggerUndo', []);
  await host.invoke('updateCell', ['t', 1, 'c', 'lost', 'o', 1048576]);
  txn.autoRollbackNextCommit = true;
  await assert.rejects(() => host.saveToDisk(), COMMIT_ENDED);
  assert.equal(host.hasUnsavedChanges(), false);
  // The second saved edit is in the file, so it is the next one undone.
  await host.invoke('triggerUndo', []);
  assert.deepEqual(undone, [2, 2]);
  assert.equal(host.hasUnsavedChanges(), true);
});

test('an edit made while a Save fails is kept unsaved, and only the lost ones leave the history', async () => {
  const { host, txn } = makeNativeHost({ updateCell: () => 1 }, {}, {}, { reportsSession: true });
  await host.start();
  let refreshes = 0;
  host.setWebviewMethods({ refreshContent: async () => { refreshes++; return { success: true }; } });
  await host.openFromShellPath('/tmp/y.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'lost', 'o', 1048576]);
  refreshes = 0;
  txn.autoRollbackNextCommit = true;
  const save = host.saveToDisk().then(() => null, (error: Error) => error);
  // Queued behind the COMMIT, in a transaction its own frame opens.
  const edit = host.invoke('updateCell', ['t', 2, 'c', 'late', 'o', 1048576]);
  COMMIT_ENDED((await save)!);
  await edit;
  assert.equal(refreshes, 1);
  // No question of the host's own ran between: the COMMIT's answer said it.
  assert.deepEqual(txn.applied, ['BEGIN', 'AUTO-ROLLBACK', 'BEGIN']);
  assert.equal(host.hasUnsavedChanges(), true);
  assert.equal((await host.saveToDisk()).success, true);
  assert.deepEqual(txn.applied, ['BEGIN', 'AUTO-ROLLBACK', 'BEGIN', 'COMMIT']);
  assert.equal(host.hasUnsavedChanges(), false);
});

test('a Save whose failure cannot be read is not saved by the next one', async () => {
  // The COMMIT rolled the changes back, and the question after it failed too
  // (a file with a damaged page, a disk that went away).
  let broken = false;
  const { host, txn, execTxnSql } = makeNativeHost({
    updateCell: () => 1,
    runQuery: (args) => {
      if (broken && args[0] === 'BEGIN') { broken = false; throw new Error('disk I/O error'); }
      return execTxnSql(args[0]);
    }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  txn.autoRollbackNextCommit = true;
  broken = true;
  await assert.rejects(() => host.saveToDisk(), /disk I\/O error/);
  assert.equal(host.hasUnsavedChanges(), true);
  await assert.rejects(() => host.saveToDisk(), COMMIT_ENDED);
  assert.equal(host.hasUnsavedChanges(), false);
  assert.equal(txn.applied.includes('COMMIT'), false);
});

test('a Save after one that lost the changes is not "Saved" while the table still shows them', async () => {
  let unreadable = false;
  const { host, txn } = makeNativeHost({ updateCell: () => 1 });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => {
    if (unreadable) throw new Error('disk I/O error');
    return { success: true };
  } });
  await host.openFromShellPath('/tmp/y.db');
  const edit = () => host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  await edit();
  txn.autoRollbackNextCommit = true;
  unreadable = true;
  await assert.rejects(() => host.saveToDisk(), /disk is full.* Use Refresh From Disk to see what the file holds/);
  await assert.rejects(() => host.saveToDisk(), /disk is full.* Use Refresh From Disk to see what the file holds/);
  unreadable = false;
  await assert.rejects(() => host.saveToDisk(), /disk is full.* The table now shows what the file holds/);
  assert.equal((await host.saveToDisk()).success, true);
  // A later change is saved whether or not the table could be reloaded.
  await edit();
  txn.autoRollbackNextCommit = true;
  unreadable = true;
  await assert.rejects(() => host.saveToDisk(), /disk is full/);
  await edit();
  assert.equal((await host.saveToDisk()).success, true);
  assert.equal(txn.applied.at(-1), 'COMMIT');
});

test('an auto-rolled-back ROLLBACK stays tolerated: the discard intent was fulfilled', async () => {
  // ROLLBACK that fails non-classically while the engine lands in autocommit:
  // the transaction is gone, which is exactly what refresh wanted — the
  // refresh must complete, not error.
  const { txn, exec } = makeTxnFake('fork');
  const initConfigs: unknown[] = [];
  const { host } = makeNativeHost({
    updateCell: () => 1,
    initializeDatabase: (args) => { initConfigs.push(args); txn.open = false; return { isReadOnly: false, storage: 'memory' }; },
    runQuery: (args) => {
      const sql = String(args[0]).trim().toUpperCase();
      if (sql === 'ROLLBACK' && txn.open) {
        txn.open = false;                                 // engine discarded the txn while erroring
        throw new Error('disk I/O error');
      }
      return exec(args[0]);
    }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);

  await host.refreshFromDisk();                           // must not reject
  assert.equal(initConfigs.length, 2);                    // open + refresh reopen (start rides the WASM worker)
  assert.equal(host.hasUnsavedChanges(), false);
});

// ============================================================================
// Final-review fix — I1: grid-mutation-failure txn reconciliation
// ============================================================================

// The grid twin of the auto-rolled-back COMMIT test above: an abort-class
// failure (FULL/IOERR/NOMEM, or INTERRUPT from the sidecar's query deadline)
// on mutation N rolls the WHOLE session transaction back underneath the flag.
// Without reconciliation the grid keeps showing edits 1..N-1 (phantoms) and —
// worse — the NEXT edit rides the stale-true flag: ensureSessionTxn
// early-returns and the SAVEPOINT/RELEASE autocommits straight into the real
// file (persist-without-Save), unrecoverable by Refresh's then-txn-less
// ROLLBACK.
test('an auto-rolled-back mutation reconciles to engine truth: no phantom edits, no persist-without-Save (fork messages)', async () => {
  const { txn, exec, mutate } = makeTxnFake('fork');
  const { host } = makeNativeHost({
    initializeDatabase: () => { txn.open = false; return { isReadOnly: false, storage: 'memory' }; },
    runQuery: (args) => exec(args[0]),
    updateCell: () => mutate()
  });
  await host.start();
  let refreshes = 0;
  host.setWebviewMethods({ refreshContent: async () => { refreshes++; return { success: true }; } });
  await host.openFromShellPath('/tmp/y.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v1', 'o', 1048576]);   // edit 1
  await host.invoke('updateCell', ['t', 1, 'c', 'v2', 'v1', 1048576]);  // edit 2
  assert.equal(host.hasUnsavedChanges(), true);
  refreshes = 0;

  txn.autoRollbackNextMutation = true;                    // disk fills up on edit 3
  await assert.rejects(
    () => host.invoke('updateCell', ['t', 1, 'c', 'v3', 'v2', 1048576]),
    // The mutation's own error, not a probe artifact, and what went with it.
    { message: 'database or disk is full. SQLite rolled back the open transaction: the unsaved changes to y.db '
      + 'were discarded, back to the last Save. The undo history was cleared.' }
  );
  // Engine truth adopted: the whole session was discarded, so nothing is
  // pending anymore (no "Edited" title over phantom values) and the grid was
  // told to reload the engine's real state.
  assert.equal(host.hasUnsavedChanges(), false);
  assert.equal(txn.open, false);
  assert.equal(refreshes, 1);
  // Edit txn, the engine's auto-rollback, then the classifying probe's own
  // empty BEGIN/COMMIT pair — the same signature as the COMMIT-path test.
  assert.deepEqual(txn.applied, ['BEGIN', 'AUTO-ROLLBACK', 'BEGIN', 'COMMIT']);

  // Edit N+1 must open a FRESH transaction (no early-return on a stale flag)
  // and stay pending until ⌘S. mutationsInTxn records whether an enclosing
  // txn existed when each mutation body ran — a false entry means the edit
  // autocommitted to the real file, the exact defect this fix closes.
  await host.invoke('updateCell', ['t', 1, 'c', 'v4', 'v2', 1048576]);
  assert.deepEqual(txn.applied, ['BEGIN', 'AUTO-ROLLBACK', 'BEGIN', 'COMMIT', 'BEGIN']);
  assert.deepEqual(txn.mutationsInTxn, [true, true, true]);  // edits 1, 2 and N+1 all inside a txn
  assert.equal(txn.open, true);                              // still pending…
  assert.equal(host.hasUnsavedChanges(), true);

  const ok = await host.saveToDisk();                        // …until Save commits it
  assert.equal(ok.success, true);
  assert.deepEqual(txn.applied, ['BEGIN', 'AUTO-ROLLBACK', 'BEGIN', 'COMMIT', 'BEGIN', 'COMMIT']);
  assert.equal(host.hasUnsavedChanges(), false);
});

test('a change whose failure ended the transaction names only what was unsaved before it', async () => {
  const { host, txn } = makeNativeHost({
    updateCell: () => mutate(),
    undoModification: () => mutate()
  }, {}, {}, { reportsSession: true });
  function mutate() {
    if (txn.autoRollbackNextMutation) {
      txn.autoRollbackNextMutation = false;
      txn.open = false;
      throw new Error('disk I/O error');
    }
    return 1;
  }
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  const editTo = (value: string) => host.invoke('updateCell', ['t', 1, 'c', value, null, 1048576]);
  const failNext = () => { txn.autoRollbackNextMutation = true; };
  // The first change since the last Save, and an undo of a saved one.
  failNext();
  await assert.rejects(editTo('a'), { message: 'disk I/O error' });
  await editTo('b');
  await host.saveToDisk();
  failNext();
  await assert.rejects(host.invoke('triggerUndo', []) as Promise<unknown>, { message: 'disk I/O error' });
  assert.equal(host.hasUnsavedChanges(), false);
  // With a change queued behind it, which opens a transaction of its own:
  // what was unsaved before the failure is gone, and only that change is kept.
  await editTo('c');
  failNext();
  const failed = assert.rejects(editTo('d'), /unsaved changes to y\.db were discarded/);
  await editTo('e');
  await failed;
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: true });
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: false, reason: 'empty' });
});

test('a console statement whose failure rolled back the session says which changes went with it', async () => {
  const { host, txn } = makeNativeHost({
    updateCell: () => 1,
    runConsole: () => {
      txn.open = false;
      return {
        results: [], error: 'statement 1: database or disk is full (SQLITE_FULL)', mutated: false, changes: 0,
        rolledBack: true, rolledBackTo: 'transaction'
      };
    }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  const run = () => host.invoke('runConsole', ['INSERT INTO t SELECT * FROM t']) as Promise<{ notice?: string }>;
  assert.equal((await run()).notice, undefined, 'nothing was unsaved');
  await host.invoke('updateCell', ['t', 1, 'c', 'v1', 'o', 1048576]);
  assert.equal((await run()).notice, 'SQLite rolled back the open transaction: the unsaved changes to y.db were discarded, back to the last Save.');
  assert.equal(host.hasUnsavedChanges(), false);
});

test('a console run that failed after its own COMMIT or ROLLBACK says what became of what it changed since', async () => {
  const discarded = 'SQLite rolled back the open transaction: the unsaved changes to y.db were discarded, back to the last Save.';
  const kept = 'What the run changed after its last COMMIT or ROLLBACK is kept, and unsaved.';
  const lost = 'SQLite rolled back what the run changed after its last COMMIT or ROLLBACK.';
  const rollback = { rolledBack: true, rolledBackTo: 'transaction', committed: false };
  const commit = { rolledBack: false, committed: true };
  const failed = { results: [], error: 'statement 3: no such table: nope', changes: 1 };
  const stopped = { ...failed, error: 'statement 3: Stopped', stopped: true };
  const pending = { mutated: true, pendingAtEnd: true };
  const gone = { mutated: false, pendingAtEnd: false, rolledBackLater: true };
  for (const [answer, notice, unsaved, instantCommit] of [
    [{ ...failed, ...rollback, ...pending }, `${discarded} ${kept}`, true],
    [{ ...failed, ...rollback, ...gone }, `${discarded} ${lost}`, false],
    [{ ...failed, ...rollback, mutated: false, pendingAtEnd: false }, discarded, false],
    [{ ...failed, ...commit, ...pending }, kept, true],
    [{ ...failed, ...commit, ...gone }, lost, false],
    [{ ...failed, ...commit, mutated: false, pendingAtEnd: false }, undefined, false],
    [{ ...stopped, ...rollback, ...pending }, `Stopped. ${discarded} ${kept}`, true],
    [{ ...stopped, ...commit, ...gone }, `Stopped. ${lost}`, false],
    [{ ...stopped, ...commit, mutated: false, pendingAtEnd: false },
      'Stopped. Nothing before the stopped statement was rolled back; the statements after it did not run.', false],
    // Saved with the run.
    [{ ...failed, ...commit, ...pending }, kept.replace(', and unsaved', ''), false, 'always']
  ] as const) {
    const { host, txn } = makeNativeHost({
      updateCell: () => 1,
      runConsole: () => { txn.open = answer.pendingAtEnd; return { ...answer }; }
    }, {}, instantCommit ? { loadSettings: async () => ({ instantCommit }) } : {});
    await host.start();
    host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
    await host.openFromShellPath('/tmp/y.db');
    await host.invoke('updateCell', ['t', 1, 'c', 'v1', 'o', 1048576]);
    const run = await host.invoke('runConsole', ['the script', {}]) as { notice?: string };
    assert.deepEqual([run.notice, host.hasUnsavedChanges()], [notice, unsaved], JSON.stringify(answer));
  }
});

test('what a console run says of itself is told with what a failure or a Stop did', async () => {
  const hint = 'SQLite ignored PRAGMA foreign_keys = OFF because a transaction was open.';
  const answer = { results: [], notice: hint, changes: 0, mutated: false, pendingAtEnd: false, rolledBack: true, rolledBackTo: 'transaction', committed: false };
  const discarded = 'SQLite rolled back the open transaction: the unsaved changes to y.db were discarded, back to the last Save.';
  for (const [run, notice] of [
    [{ error: 'statement 2: Stopped', stopped: true }, `Stopped. ${discarded} ${hint}`],
    [{ error: 'statement 2: Stopped', stopped: true, notice: undefined }, `Stopped. ${discarded}`],
    [{ error: 'statement 2: no such table: nope' }, `${hint} ${discarded}`]
  ] as const) {
    const { host, txn } = makeNativeHost({ updateCell: () => 1, runConsole: () => { txn.open = false; return { ...answer, ...run }; } });
    await host.start();
    host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
    await host.openFromShellPath('/tmp/y.db');
    await host.invoke('updateCell', ['t', 1, 'c', 'v1', 'o', 1048576]);
    assert.equal((await host.invoke('runConsole', ['the script', {}]) as { notice?: string }).notice, notice);
  }
});

test('a statement that meets damage while changes are unsaved says that a Save may be refused', async () => {
  const damage = 'database disk image is malformed (SQLITE_CORRUPT)';
  const { host } = makeNativeHost({
    updateCell: () => 1,
    fetchTableData: () => { throw new Error(damage); },
    runConsole: () => ({ results: [], error: `statement 1: ${damage}`, mutated: false, changes: 0, rolledBack: false })
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  const look = () => host.invoke('fetchTableData', ['log', {}]) as Promise<unknown>;
  const run = () => host.invoke('runConsole', ['SELECT * FROM log']) as Promise<{ notice?: string }>;
  await assert.rejects(look(), { message: damage });
  assert.equal((await run()).notice, undefined);
  await host.invoke('updateCell', ['t', 1, 'c', 'v1', 'o', 1048576]);
  const warning = 'The file is damaged, and SQLite may now refuse to save the unsaved changes to y.db. '
    + 'A SELECT in the SQL console still reads them: copy what you need before you save.';
  await assert.rejects(look(), { message: `${damage}. ${warning}` });
  assert.equal((await run()).notice, warning);
  assert.equal(host.hasUnsavedChanges(), true);
});

// The probe must CLASSIFY, not blanket-discard: a statement-level failure
// (constraint violation et al.) keeps the transaction open and edits 1..N-1
// validly pending — discarding them here would be the opposite data-loss bug.
// The failing mutation deliberately throws the fork's generic "SQL logic
// error" — the same string as the probe's nesting refusal — proving the
// classification comes from engine state, never from error-string matching.
test('a mutation failure that KEEPS the transaction stays pending: no discard, no stale re-BEGIN', async () => {
  const { txn, exec, mutate } = makeTxnFake('fork');
  let failNext = false;
  const { host } = makeNativeHost({
    initializeDatabase: () => { txn.open = false; return { isReadOnly: false, storage: 'memory' }; },
    runQuery: (args) => exec(args[0]),
    updateCell: () => {
      if (failNext) { failNext = false; throw new Error('SQL logic error'); }  // txn survives (statement-level)
      return mutate();
    }
  });
  await host.start();
  let refreshes = 0;
  host.setWebviewMethods({ refreshContent: async () => { refreshes++; return { success: true }; } });
  await host.openFromShellPath('/tmp/y.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v1', 'o', 1048576]);
  refreshes = 0;

  failNext = true;
  await assert.rejects(() => host.invoke('updateCell', ['t', 1, 'c', 'v2', 'v1', 1048576]), /SQL logic error/);
  assert.equal(host.hasUnsavedChanges(), true);           // edit 1 is still validly pending
  assert.equal(txn.open, true);                           // probe saw the open txn and kept it
  assert.equal(refreshes, 0);                             // nothing was discarded, nothing to reload

  await host.invoke('updateCell', ['t', 1, 'c', 'v3', 'v1', 1048576]);
  const ok = await host.saveToDisk();
  assert.equal(ok.success, true);
  assert.deepEqual(txn.applied, ['BEGIN', 'COMMIT']);     // ONE txn throughout — no spurious re-BEGIN
  assert.deepEqual(txn.mutationsInTxn, [true, true]);     // both surviving edits ran inside it
});

// ---- I1 completeness: the same stale-flag desync on the two other native
// mutation-failure lanes (barrier DDL, undo/redo replays). All mutation paths
// now ride callMutationGuarded; the console lane is the deliberate exception
// (execution-phase script errors RESOLVE, reconciled on the resolve path).

test('an auto-rolled-back barrier DDL reconciles too: phantom cleared, fresh txn afterwards', async () => {
  const { txn, exec, mutate } = makeTxnFake('fork');
  const { host } = makeNativeHost({
    initializeDatabase: () => { txn.open = false; return { isReadOnly: false, storage: 'memory' }; },
    runQuery: (args) => exec(args[0]),
    updateCell: () => mutate(),
    createTable: () => mutate()
  });
  await host.start();
  let refreshes = 0;
  host.setWebviewMethods({ refreshContent: async () => { refreshes++; return { success: true }; } });
  await host.openFromShellPath('/tmp/y.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v1', 'o', 1048576]);   // pending edit
  refreshes = 0;

  txn.autoRollbackNextMutation = true;                    // disk fills up on the DDL
  await assert.rejects(() => host.invoke('createTable', ['CREATE TABLE q (a)']), /disk is full/);
  assert.equal(host.hasUnsavedChanges(), false);          // the pending edit died with the session
  assert.equal(txn.open, false);
  assert.equal(refreshes, 1);
  assert.deepEqual(txn.applied, ['BEGIN', 'AUTO-ROLLBACK', 'BEGIN', 'COMMIT']);

  await host.invoke('updateCell', ['t', 1, 'c', 'v2', 'o', 1048576]);   // N+1: fresh txn, pending
  assert.deepEqual(txn.applied, ['BEGIN', 'AUTO-ROLLBACK', 'BEGIN', 'COMMIT', 'BEGIN']);
  assert.deepEqual(txn.mutationsInTxn, [true, true]);     // never a bare autocommitted write
  assert.equal(txn.open, true);
  assert.equal(host.hasUnsavedChanges(), true);
});

test('an auto-rolled-back undo replay reconciles AND leaves no dangling history entry', async () => {
  const { txn, exec, mutate } = makeTxnFake('fork');
  const { host } = makeNativeHost({
    initializeDatabase: () => { txn.open = false; return { isReadOnly: false, storage: 'memory' }; },
    runQuery: (args) => exec(args[0]),
    updateCell: () => mutate(),
    undoModification: () => mutate()
  });
  await host.start();
  let refreshes = 0;
  host.setWebviewMethods({ refreshContent: async () => { refreshes++; return { success: true }; } });
  await host.openFromShellPath('/tmp/y.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v1', 'o', 1048576]);
  await host.invoke('updateCell', ['t', 1, 'c', 'v2', 'v1', 1048576]);
  refreshes = 0;

  txn.autoRollbackNextMutation = true;                    // the replay hits the abort
  await assert.rejects(() => host.invoke('triggerUndo', []), /disk is full\. .*unsaved changes to y\.db were discarded/);
  assert.equal(host.hasUnsavedChanges(), false);          // whole session gone — nothing pending
  assert.equal(txn.open, false);
  assert.equal(refreshes, 1);
  assert.deepEqual(txn.applied, ['BEGIN', 'AUTO-ROLLBACK', 'BEGIN', 'COMMIT']);
  // The stepped entry must NOT dangle: the history died with the session, so
  // BOTH directions are empty — no stepForward-resurrected phantom on the
  // fresh tracker, nothing left to undo.
  // `reason: 'empty'` — not 'barrier'. The viewer reports the two differently
  // ("Nothing to undo" vs naming the operation that walled the history off).
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: false, reason: 'empty' });
  assert.deepEqual(await host.invoke('triggerRedo', []), { performed: false, reason: 'empty' });

  await host.invoke('updateCell', ['t', 1, 'c', 'v3', 'o', 1048576]);   // fresh txn, pending
  assert.deepEqual(txn.applied, ['BEGIN', 'AUTO-ROLLBACK', 'BEGIN', 'COMMIT', 'BEGIN']);
  assert.deepEqual(txn.mutationsInTxn, [true, true, true]);
  assert.equal(txn.open, true);
  assert.equal(host.hasUnsavedChanges(), true);
});

test('an undo replay failure that KEEPS the transaction restores the stepped entry', async () => {
  const { txn, exec } = makeTxnFake('fork');
  const undoPayloads: unknown[] = [];
  let failUndo = false;
  const { host } = makeNativeHost({
    initializeDatabase: () => { txn.open = false; return { isReadOnly: false, storage: 'memory' }; },
    runQuery: (args) => exec(args[0]),
    updateCell: () => 1,
    undoModification: (args) => {
      undoPayloads.push(args[0]);
      if (failUndo) { failUndo = false; throw new Error('SQL logic error'); }  // txn survives
      return { success: true };
    }
  });
  await host.start();
  let refreshes = 0;
  host.setWebviewMethods({ refreshContent: async () => { refreshes++; return { success: true }; } });
  await host.openFromShellPath('/tmp/y.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v1', 'o', 1048576]);
  await host.invoke('updateCell', ['t', 1, 'c', 'v2', 'v1', 1048576]);
  refreshes = 0;

  failUndo = true;
  await assert.rejects(() => host.invoke('triggerUndo', []), /SQL logic error/);
  assert.equal(txn.open, true);                           // probe saw the survivor and kept it
  assert.equal(host.hasUnsavedChanges(), true);
  assert.equal(refreshes, 0);

  // The stepped entry went BACK: the retry pops the SAME modification (the
  // v2 edit, the second history handle), not its predecessor — history and
  // database stayed in step.
  const res = await host.invoke('triggerUndo', []) as Record<string, unknown>;
  assert.equal(res.performed, true);
  assert.deepEqual(undoPayloads, [2, 2]);
  assert.deepEqual(txn.applied, ['BEGIN']);               // one txn throughout
});

test('an auto-rolled-back redo replay reconciles symmetrically', async () => {
  const { txn, exec, mutate } = makeTxnFake('fork');
  const { host } = makeNativeHost({
    initializeDatabase: () => { txn.open = false; return { isReadOnly: false, storage: 'memory' }; },
    runQuery: (args) => exec(args[0]),
    updateCell: () => mutate(),
    undoModification: () => ({ success: true }),
    redoModification: () => mutate()
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/y.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v1', 'o', 1048576]);
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: true });

  txn.autoRollbackNextMutation = true;
  // The one edit was undone, so nothing was unsaved and nothing is said to be lost.
  await assert.rejects(() => host.invoke('triggerRedo', []), { message: 'database or disk is full' });
  assert.equal(host.hasUnsavedChanges(), false);          // no stepForward-dangled entry on the fresh tracker
  assert.equal(txn.open, false);
  assert.deepEqual(await host.invoke('triggerRedo', []), { performed: false, reason: 'empty' });
  assert.deepEqual(txn.applied, ['BEGIN', 'AUTO-ROLLBACK', 'BEGIN', 'COMMIT']);

  await host.invoke('updateCell', ['t', 1, 'c', 'v2', 'o', 1048576]);   // fresh txn, pending
  assert.deepEqual(txn.applied, ['BEGIN', 'AUTO-ROLLBACK', 'BEGIN', 'COMMIT', 'BEGIN']);
  assert.equal(txn.open, true);
});

// ============================================================================
// Multi-database registry: N open databases, one active, swap-on-switch
// ============================================================================

/** Settles to 'pending' if `promise` has not settled within a macrotask hop. */
async function stillPending(promise: Promise<unknown>): Promise<string> {
  return Promise.race([
    promise.then(() => 'resolved', () => 'rejected'),
    new Promise<string>(resolve => setTimeout(() => resolve('pending'), 5))
  ]);
}

/** A host with N independent native sidecars, each with its own txn state. */
function makeMultiNativeHost(extraHandlers: Record<string, (args: unknown[], dbId: string) => unknown> = {}) {
  const txns = new Map<string, ReturnType<typeof makeTxnFake>>();
  const txnFor = (dbId: string) => {
    if (!txns.has(dbId)) txns.set(dbId, makeTxnFake());
    return txns.get(dbId)!;
  };
  const { members, log } = makeNativeBridgeMembers({
    initializeDatabase: (_args, dbId) => { txnFor(dbId).txn.open = false; return { isReadOnly: false, storage: 'memory' }; },
    runQuery: (args, dbId) => txnFor(dbId).exec(args[0]),
    updateCell: () => 1,
    undoModification: () => ({ success: true }),
    ping: () => true,
    ...extraHandlers
  });
  const made = makeHost({}, members);
  return { ...made, nativeLog: log, txnFor };
}

// ---------------------------------------------------------------------------
// The classification itself. A per-database field wrongly classified global (or
// simply forgotten) leaks one database's grid, filters or selection into
// another — the defining defect of swap-on-switch. This test makes the
// classification exhaustive by construction, so a field added to `state` later
// fails here instead of leaking silently.
// ---------------------------------------------------------------------------

test('state field classification covers every field of the state singleton exactly once', async () => {
  const classified = [...PER_DB_STATE_FIELDS, ...TRANSIENT_STATE_FIELDS, ...GLOBAL_STATE_FIELDS];
  assert.equal(new Set(classified).size, classified.length, 'a field is classified twice');
  assert.deepEqual(
    [...classified].sort(),
    Object.keys(state).sort(),
    'every state field must be per-database, transient, or explicitly global'
  );
});

// ---------------------------------------------------------------------------
// Two databases, independent in every dimension the host owns.
// ---------------------------------------------------------------------------

test('two open databases keep independent undo history, dirty state and session transactions', async () => {
  const { host, nativeLog, txnFor } = makeMultiNativeHost();
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });

  await host.openFromShellPath('/tmp/a.db');
  const [idA] = nativeLog.openedIds;
  await host.invoke('updateCell', ['t', 1, 'c', 'a1', 'a0', 1048576]);   // A is dirty
  const dbA = host.activeDatabaseId()!;

  await host.openFromShellPath('/tmp/b.db');
  const idB = nativeLog.openedIds[1];
  const dbB = host.activeDatabaseId()!;
  assert.notEqual(dbA, dbB);

  // B is clean and has no transaction; A still holds both. Per-database dirt
  // is read from listDatabases — hasUnsavedChanges() is the app-wide question.
  const dirtyOf = (name: string) => host.listDatabases().find(d => d.name === name)!.isDirty;
  assert.deepEqual([dirtyOf('a.db'), dirtyOf('b.db')], [true, false]);
  assert.equal(txnFor(idA).txn.open, true);
  assert.equal(txnFor(idB).txn.open, false);
  assert.deepEqual(
    host.listDatabases().map(d => [d.name, d.isDirty, d.isActive]),
    [['a.db', true, false], ['b.db', false, true]]
  );

  // B's own edit opens B's OWN transaction and does not touch A's history.
  await host.invoke('updateCell', ['t', 2, 'c', 'b1', 'b0', 1048576]);
  assert.equal(txnFor(idB).txn.open, true);
  assert.deepEqual(txnFor(idA).txn.applied, ['BEGIN']);
  assert.deepEqual(txnFor(idB).txn.applied, ['BEGIN']);

  // Saving B commits B's transaction only: A stays dirty and pending.
  assert.equal((await host.saveToDisk()).success, true);
  assert.deepEqual(txnFor(idB).txn.applied, ['BEGIN', 'COMMIT']);
  assert.deepEqual(txnFor(idA).txn.applied, ['BEGIN']);
  assert.deepEqual([dirtyOf('a.db'), dirtyOf('b.db')], [true, false]);

  // Switching back finds A exactly as it was left: dirty, with its own undo
  // entry still on the stack.
  assert.equal(await host.setActiveDb(dbA), true);
  assert.equal(dirtyOf('a.db'), true);
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: true });
  assert.deepEqual([dirtyOf('a.db'), dirtyOf('b.db')], [false, false]);
  // …and B's history was never consumed by A's undo.
  await host.setActiveDb(dbB);
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: true });
});

test('a database that comes back says whether its rows can have moved while another was in front', async () => {
  const { currentRowOrder, noteCellValuesChanged } = await import(countCacheModulePath);
  let slow: Promise<unknown> | null = null;
  const { host } = makeMultiNativeHost({ updateCell: () => (slow === null ? 1 : slow.then(() => 1)) });
  await host.start();
  let unmoved: unknown;
  host.setWebviewMethods({
    refreshContent: async (_name: unknown, connection: any) => { unmoved = connection?.rowsUnmoved; return { success: true }; }
  });
  await host.openFromShellPath('/tmp/a.db');
  const a = host.activeDatabaseId()!;
  await host.openFromShellPath('/tmp/b.db');
  const b = host.activeDatabaseId()!;
  const edit = (dbId: string) => host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576], dbId);
  /** Leaves a.db with a page read just now, does `meanwhile`, and comes back. */
  const awayAndBack = async (meanwhile: () => unknown = () => {}, leave: () => unknown = () => {}) => {
    await host.setActiveDb(a);
    state.keysetAnchors = { rowOrder: currentRowOrder() };
    await leave();
    await host.setActiveDb(b);
    await meanwhile();
    await host.setActiveDb(a);
    return unmoved;
  };
  assert.equal(await awayAndBack(), true, 'nothing changed');
  assert.equal(await awayAndBack(() => edit(b)), true, 'the other database changed');
  assert.equal(await awayAndBack(() => edit(a)), undefined, 'a change made behind the other');
  assert.equal(await awayAndBack(undefined, () => noteCellValuesChanged('t')), undefined, 'a page older than the last change');
  let answer!: () => void;
  let late: Promise<unknown> | null = null;
  const leaveWithAnEdit = () => { slow = new Promise<void>(resolve => { answer = resolve; }); late = edit(a); slow = null; };
  assert.equal(await awayAndBack(async () => { answer(); await late; }, leaveWithAnEdit), undefined, 'a change answered behind the other');
  assert.equal(await awayAndBack(() => host.invoke('triggerUndo', [], a)), undefined, 'an undo behind the other');
  assert.equal(await awayAndBack(), true, 'nothing changed since');
});

test('the page is told before another database takes the place of the one in front, and what it writes then goes to that one', async () => {
  const { host, nativeLog, txnFor } = makeMultiNativeHost({ updateCell: () => 1, fetchSchema: () => ({ tables: [], views: [], indexes: [] }) });
  await host.start();
  let write: Promise<unknown> | null = null;
  let told = 0;
  host.setWebviewMethods({
    refreshContent: async () => ({ success: true }),
    // What the page does with a text still in a cell editor.
    leavingDatabase: async () => { if (told++ > 0) write = host.invoke('updateCell', ['t', 1, 'c', 'typed', 'o', 1048576]); }
  });
  await host.openFromShellPath('/tmp/a.db');
  const dbA = host.activeDatabaseId()!;
  assert.equal(told, 1, 'the boot placeholder');
  // An open that does not come from the page: Finder, a drop, the menu.
  await host.openFromShellPath('/tmp/b.db');
  assert.equal(told, 2);
  await write;
  const [idA, idB] = nativeLog.openedIds;
  assert.deepEqual([txnFor(idA).txn.applied, txnFor(idB).txn.applied], [['BEGIN'], []]);
  assert.deepEqual(host.listDatabases().map(d => [d.name, d.isDirty]), [['a.db', true], ['b.db', false]]);
  // A click on the tab in front is no switch.
  await host.setActiveDb(host.activeDatabaseId()!);
  assert.equal(told, 2);
  assert.notEqual(host.activeDatabaseId(), dbA);
});

test('every native envelope carries its own database\'s sidecar id — never another\'s', async () => {
  const { host, nativeLog } = makeMultiNativeHost({ fetchSchema: (_a, dbId) => ({ tables: [{ name: dbId }], views: [], indexes: [] }) });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/a.db');
  const dbA = host.activeDatabaseId()!;
  await host.openFromShellPath('/tmp/b.db');
  const [idA, idB] = nativeLog.openedIds;

  const fromB = await host.invoke('fetchSchema', []) as { tables: Array<{ name: string }> };
  assert.deepEqual(fromB.tables, [{ name: idB }]);
  await host.setActiveDb(dbA);
  const fromA = await host.invoke('fetchSchema', []) as { tables: Array<{ name: string }> };
  assert.deepEqual(fromA.tables, [{ name: idA }]);

  // Every envelope's addressed id matches the database whose open produced it:
  // A's initializeDatabase must never be framed at B's sidecar, and vice versa.
  const initIds = nativeLog.envelopes
    .map((envelope, index) => [envelope.content.targetMethod, nativeLog.envelopeIds[index]] as const)
    .filter(([method]) => method === 'initializeDatabase')
    .map(([, id]) => id);
  assert.deepEqual(initIds, [idA, idB]);
  const initPaths = nativeLog.envelopes
    .filter(envelope => envelope.content.targetMethod === 'initializeDatabase')
    .map(envelope => (envelope.content.payload[1] as Record<string, unknown>).path);
  assert.deepEqual(initPaths, ['/private/tmp/a.db', '/private/tmp/b.db']);
});

// ---------------------------------------------------------------------------
// Swap-on-switch: `state` keeps its identity, its per-database fields do not.
// ---------------------------------------------------------------------------

test('setActiveDb restores the incoming database\'s UI state and preserves the outgoing one\'s', async () => {
  const { host } = makeHost({ fetchSchema: () => ({ tables: [], views: [], indexes: [] }) });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  const stateIdentity = state;

  await host.openFromShellPath('/tmp/a.db');
  const dbA = host.activeDatabaseId()!;
  // What the user did in A.
  state.selectedTable = 'users';
  state.selectedTableType = 'table';
  state.currentPageIndex = 3;
  state.columnFilters = { name: 'ali' };
  state.filterQuery = 'ali';
  state.selectedRowIds = new Set([1, 2, 3]);
  state.columnWidths = { name: 240 };
  state.gridData = [['a']];
  state.schemaCache = { tables: [{ name: 'users' }], views: [], indexes: [] };
  state.sidebarFilter = 'us';
  state.matchNav = { scope: 'name', term: 'ali', matches: [{ rowIdx: 0, colIdx: 0 }], currentIndex: 0 };
  const aRowIds = state.selectedRowIds;

  await host.openFromShellPath('/tmp/b.db');
  const dbB = host.activeDatabaseId()!;
  // B starts clean: nothing of A's survived into it. The column dictionaries
  // are null-prototype (state.js createSafeColumnState), so a column named
  // `__proto__` stays a key — hence the prototype-exact comparison.
  assert.equal(state.selectedTable, null);
  assert.deepEqual(state.columnFilters, Object.create(null));
  assert.equal(Object.getPrototypeOf(state.columnFilters), null);
  assert.equal(state.filterQuery, '');
  assert.equal(state.selectedRowIds.size, 0);
  assert.notEqual(state.selectedRowIds, aRowIds);          // a fresh Set, not A's
  assert.deepEqual(state.columnWidths, Object.create(null));
  assert.equal(Object.getPrototypeOf(state.columnWidths), null);
  assert.deepEqual(state.gridData, []);
  assert.deepEqual(state.schemaCache, { tables: [], views: [], indexes: [] });
  assert.equal(state.sidebarFilter, '');
  assert.deepEqual(state.matchNav, { scope: null, term: null, matches: [], currentIndex: -1 });

  state.selectedTable = 'orders';
  state.columnFilters = { total: '>100' };
  state.selectedRowIds = new Set([9]);

  // Back to A: its state comes back intact, including container identity.
  assert.equal(await host.setActiveDb(dbA), true);
  assert.equal(state, stateIdentity, 'the state object identity must survive the swap');
  assert.equal(state.selectedTable, 'users');
  assert.equal(state.currentPageIndex, 3);
  assert.deepEqual(state.columnFilters, { name: 'ali' });
  assert.equal(state.filterQuery, 'ali');
  assert.deepEqual([...state.selectedRowIds], [1, 2, 3]);
  assert.equal(state.selectedRowIds, aRowIds);
  assert.deepEqual(state.columnWidths, { name: 240 });
  assert.deepEqual(state.schemaCache, { tables: [{ name: 'users' }], views: [], indexes: [] });
  assert.equal(state.sidebarFilter, 'us');
  assert.equal(state.matchNav.term, 'ali');

  // And B's edits since the switch were preserved on B, not lost or merged.
  assert.equal(await host.setActiveDb(dbB), true);
  assert.equal(state.selectedTable, 'orders');
  assert.deepEqual(state.columnFilters, { total: '>100' });
  assert.deepEqual([...state.selectedRowIds], [9]);
});

test('a switch resets transient interaction state and leaves global preferences alone', async () => {
  const { host } = makeHost({});
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/a.db');
  const dbA = host.activeDatabaseId()!;
  await host.openFromShellPath('/tmp/b.db');

  // Global preferences the user set once, for the whole app.
  state.rowsPerPage = 250;
  state.dateFormat = 'iso';
  state.cellEditBehavior = 'modal';
  state.cellPreviewWrapEnabled = false;
  state.isDesktop = true;
  // Mid-interaction junk that must NOT travel to another database.
  state.isGridReloading = true;
  state.isSavingCell = true;
  state.resizingColumn = 'name';
  state.resizeStartX = 42;
  state.activeCellInput = { fake: 'dom node' } as unknown as null;
  state.filterApplyPending = true;
  state.filterApplyTable = 'users';
  state.lastDoubleClickTime = 999;
  state.filterTimer = setTimeout(() => { throw new Error('a stale debounce fired into another database'); }, 50) as unknown as null;

  await host.setActiveDb(dbA);

  assert.equal(state.rowsPerPage, 250);
  assert.equal(state.dateFormat, 'iso');
  assert.equal(state.cellEditBehavior, 'modal');
  assert.equal(state.cellPreviewWrapEnabled, false);
  assert.equal(state.isDesktop, true);

  assert.equal(state.isGridReloading, false);
  assert.equal(state.isSavingCell, false);
  assert.equal(state.resizingColumn, null);
  assert.equal(state.resizeStartX, 0);
  assert.equal(state.activeCellInput, null);
  assert.equal(state.filterApplyPending, false);
  assert.equal(state.filterApplyTable, null);
  assert.equal(state.lastDoubleClickTime, 0);
  assert.equal(state.filterTimer, null);
  // The armed debounce was CLEARED, not merely forgotten: give it more than its
  // own delay to prove it never fires.
  await new Promise(resolve => setTimeout(resolve, 60));
});

test('the switch notifies the page after the swap and before the reload, and reports the registry', async () => {
  const order: string[] = [];
  let switchedTable: unknown = 'unset';
  const lists: Array<Array<Record<string, unknown>>> = [];
  const { host } = makeHost({});
  host.setWebviewMethods({
    refreshContent: async () => { order.push('refreshContent'); return { success: true }; },
    databaseSwitched: async () => {
      order.push('databaseSwitched');
      switchedTable = state.selectedTable;   // the swap has already happened
      return { success: true };
    },
    databasesChanged: async (list: unknown) => { lists.push(list as Array<Record<string, unknown>>); return undefined; }
  });
  await host.start();
  await host.openFromShellPath('/tmp/a.db');
  const dbA = host.activeDatabaseId()!;
  state.selectedTable = 'users';
  await host.openFromShellPath('/tmp/b.db');

  order.length = 0;
  await host.setActiveDb(dbA);
  assert.deepEqual(order, ['databaseSwitched', 'refreshContent']);
  assert.equal(switchedTable, 'users');   // A's selection was already restored

  const latest = lists.at(-1)!;
  assert.deepEqual(latest.map(d => [d.name, d.isActive]), [['a.db', true], ['b.db', false]]);
});

// ---------------------------------------------------------------------------
// Call settlement: one pending map, N databases, no cross-talk.
// ---------------------------------------------------------------------------

test('a pending call for one database is never settled by another database\'s response', async () => {
  const foreignRows = { tables: [{ name: 'B_ROWS' }], views: [], indexes: [] };
  const ownRows = { tables: [{ name: 'A_ROWS' }], views: [], indexes: [] };
  const { host, posted, workers } = makeHost({ fetchSchema: () => NO_REPLY });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/a.db');
  const workerA = workers.at(-1)!;
  await host.openFromShellPath('/tmp/b.db');
  const workerB = workers.at(-1)!;
  const dbA = host.listDatabases()[0].dbId;

  await host.setActiveDb(dbA);
  const inFlight = host.invoke('fetchSchema', []);        // held open by NO_REPLY
  const messageId = posted.at(-1)!.content.messageId;

  // B's worker answers with A's messageId — the shape a mis-routed or hostile
  // response takes. It must not settle A's caller.
  workerB.onmessage?.({ data: { channel: 'rpc', content: { kind: 'response', messageId, success: true, data: foreignRows } } });
  assert.equal(await stillPending(inFlight), 'pending');

  // The call is still A's to settle, and A's own answer still works.
  workerA.onmessage?.({ data: { channel: 'rpc', content: { kind: 'response', messageId, success: true, data: ownRows } } });
  assert.deepEqual(await inFlight, ownRows);
});

test('a worker crash fans out only its own database\'s calls', async () => {
  const { host, posted, workers } = makeHost({ fetchSchema: () => NO_REPLY });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/a.db');
  const workerA = workers.at(-1)!;
  await host.openFromShellPath('/tmp/b.db');
  const workerB = workers.at(-1)!;
  const [dbA, dbB] = host.listDatabases().map(d => d.dbId);

  const inFlightB = host.invoke('fetchSchema', []);       // B is active
  const messageIdB = posted.at(-1)!.content.messageId;
  await host.setActiveDb(dbA);
  const inFlightA = host.invoke('fetchSchema', []);
  assert.equal(dbA !== dbB, true);

  workerA.onerror?.(new Error('boom'));
  await assert.rejects(() => inFlightA, /Worker crashed: boom/);
  assert.equal(await stillPending(inFlightB), 'pending');

  const rows = { tables: [], views: [], indexes: [] };
  workerB.onmessage?.({ data: { channel: 'rpc', content: { kind: 'response', messageId: messageIdB, success: true, data: rows } } });
  assert.deepEqual(await inFlightB, rows);
});

// ---------------------------------------------------------------------------
// Close.
// ---------------------------------------------------------------------------

test('closing one database leaves the other serving, closes exactly its own sidecar, and fails only its own calls', async () => {
  const { host, nativeLog } = makeMultiNativeHost({
    fetchSchema: (_args, dbId) => ({ tables: [{ name: dbId }], views: [], indexes: [] })
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/a.db');
  const dbA = host.activeDatabaseId()!;
  await host.openFromShellPath('/tmp/b.db');
  const dbB = host.activeDatabaseId()!;
  const [idA, idB] = nativeLog.openedIds;

  await host.setActiveDb(dbA);
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);   // A is dirty
  assert.equal(host.hasUnsavedChanges(), true);

  assert.equal(await host.closeDatabase(dbA), true);
  // Exactly one close, addressed to A's own sidecar. nativeClose is NOT
  // idempotent shell-side, so a second one would reject loudly.
  assert.deepEqual(nativeLog.closedIds, [idA]);
  // B became active and answers from its OWN sidecar.
  assert.equal(host.activeDatabaseId(), dbB);
  assert.deepEqual(host.listDatabases().map(d => d.name), ['b.db']);
  assert.deepEqual(await host.invoke('fetchSchema', []), { tables: [{ name: idB }], views: [], indexes: [] });
  assert.equal(host.hasUnsavedChanges(), false);          // A's dirty flag left with A
  assert.equal((await host.invoke('initialize', []) as Record<string, unknown>).filename, 'b.db');
});

test('closing a database rejects its in-flight calls and only those', async () => {
  const { host, workers } = makeHost({ fetchSchema: () => NO_REPLY });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/a.db');
  await host.openFromShellPath('/tmp/b.db');
  const workerB = workers.at(-1)!;
  const [dbA, dbB] = host.listDatabases().map(d => d.dbId);

  const inFlightB = host.invoke('fetchSchema', []);       // B active
  await host.setActiveDb(dbA);
  const inFlightA = host.invoke('fetchSchema', []);

  await host.closeDatabase(dbA);
  await assert.rejects(() => inFlightA, /Database "a\.db" was closed/);
  assert.equal(await stillPending(inFlightB), 'pending');
  assert.equal(host.activeDatabaseId(), dbB);
  assert.equal(workerB.terminated, false);                // B's engine untouched
  // inFlightB is deliberately left unsettled — that IS the assertion. Attach a
  // handler so an unhandled-rejection warning can never appear if it ever does.
  void inFlightB.catch(() => undefined);
});

test('closing the last database leaves a fresh empty one, not a dead host', async () => {
  const { host, nativeLog } = makeMultiNativeHost();
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/a.db');
  const dbA = host.activeDatabaseId()!;

  assert.equal(await host.closeDatabase(dbA), true);
  assert.deepEqual(nativeLog.closedIds, nativeLog.openedIds);
  const open = host.listDatabases();
  assert.equal(open.length, 1);
  assert.deepEqual([open[0].name, open[0].path, open[0].engine, open[0].isActive], ['untitled.db', null, 'wasm', true]);
  // Still a working host: the replacement answers RPCs.
  assert.equal((await host.invoke('initialize', []) as Record<string, unknown>).filename, 'untitled.db');
  assert.equal(await host.invoke('ping', []), true);
});

test('closing a background database keeps the active one active', async () => {
  const { host } = makeHost({});
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/a.db');
  await host.openFromShellPath('/tmp/b.db');
  const [dbA, dbB] = host.listDatabases().map(d => d.dbId);

  state.selectedTable = 'orders';                          // B's selection
  await host.closeDatabase(dbA);
  assert.equal(host.activeDatabaseId(), dbB);
  assert.equal(state.selectedTable, 'orders');             // no swap happened
  assert.deepEqual(host.listDatabases().map(d => d.name), ['b.db']);
});

test('setActiveDb and closeDatabase refuse an unknown id instead of picking another database', async () => {
  const { host } = makeHost({});
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/a.db');
  const dbA = host.activeDatabaseId()!;

  await assert.rejects(() => host.setActiveDb('db#999'), /unknown database id/);
  await assert.rejects(() => host.closeDatabase(''), /unknown database id/);
  assert.equal(host.activeDatabaseId(), dbA);
  assert.deepEqual(host.listDatabases().map(d => d.name), ['a.db']);
  // Re-selecting the active database is a no-op, not an error.
  assert.equal(await host.setActiveDb(dbA), false);
});

// ---------------------------------------------------------------------------
// The open cap. Each WASM database is its own Worker holding its own copy of
// the file; each native one is its own sidecar process. The shell caps
// sidecars at 16 — nothing capped the WASM lane, and tabs make N reachable.
// ---------------------------------------------------------------------------

test('opening past the cap is refused with a message naming it, and the registry is untouched', async () => {
  const { host, workers } = makeHost({});
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });

  // The boot placeholder is clean, so the first open replaces it: filling the
  // registry to the cap takes exactly MAX_OPEN_DATABASES opens.
  for (let i = 0; i < MAX_OPEN_DATABASES; i++) {
    assert.equal(await host.openFromShellPath(`/tmp/db${i}.db`), true);
  }
  assert.equal(host.listDatabases().length, MAX_OPEN_DATABASES);
  const workersAtCap = workers.length;

  await assert.rejects(
    () => host.openFromShellPath('/tmp/one-too-many.db'),
    { message: `Cannot open "one-too-many.db": ${MAX_OPEN_DATABASES} databases are already open. Close one first.`,
      windowFull: 'one-too-many.db' }
  );
  // Refused BEFORE anything was built: no worker booted, no entry added, and
  // the database the user was looking at is still the active one.
  assert.equal(workers.length, workersAtCap);
  assert.equal(host.listDatabases().length, MAX_OPEN_DATABASES);
  assert.equal(host.listDatabases().find(d => d.isActive)!.name, `db${MAX_OPEN_DATABASES - 1}.db`);

  // A file that is ALREADY open still switches at the cap: the dedupe runs
  // first, so the cap can never wall the user off from an open database.
  const first = host.listDatabases()[0].dbId;
  assert.equal(await host.openFromShellPath('/tmp/db0.db'), true);
  assert.equal(host.activeDatabaseId(), first);

  // Closing one makes room again.
  assert.equal(await host.closeDatabase(first), true);
  assert.equal(await host.openFromShellPath('/tmp/one-too-many.db'), true);
  assert.equal(host.listDatabases().length, MAX_OPEN_DATABASES);
});

test('the drag-and-drop lane is capped too', async () => {
  // Drag-and-drop no longer has a lane of its own: Tauri handles OS file drops
  // natively, so a dropped database arrives as a PATH through the bridge's
  // onDragDropPaths and opens through openFromShellPath — the same lane, and
  // therefore the same cap, as Open With and Open Recent. (The removed
  // host.openDatabaseFromFile(File) had no call site in core/ at all.)
  const { host } = makeHost({});
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  for (let i = 0; i < MAX_OPEN_DATABASES; i++) await host.openFromShellPath(`/tmp/db${i}.db`);

  await assert.rejects(
    () => host.openFromShellPath('/tmp/dropped.db'),
    new RegExp(`${MAX_OPEN_DATABASES} databases are already open`)
  );
  assert.equal(host.listDatabases().length, MAX_OPEN_DATABASES);
});

test('the cap holds when opens RACE, not only when they are awaited one at a time', async () => {
  // Found live: 14 files "Open With"-ed at once against 3 already open left 17
  // databases against a cap of 16, and the shell — whose MAX_NATIVE_SIDECARS is
  // the SAME number, enforced synchronously in Rust — refused the surplus a
  // sidecar, so it silently ran on WASM instead.
  //
  // This is a real race, not a simulation of one: openFromShellPath runs
  // SYNCHRONOUSLY as far as its first await (readDatabaseBytes), which is after
  // the cap check, so every request below passes that check in the same
  // synchronous burst, while the registry still holds one database.
  // Serialising a caller cannot fix this — a Finder multi-selection, an OS file
  // drop and a dialog open are three separate callers that can race each other.
  const { host, workers } = makeHost({});
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  // One sequential open first, so the boot placeholder is already replaced and
  // the arithmetic below is exact: the cap counts the scratch database like any
  // other while it is still registered.
  await host.openFromShellPath('/tmp/first.db');

  const overshoot = 4;
  const burst = Array.from(
    { length: MAX_OPEN_DATABASES - 1 + overshoot },
    (_, i) => `/tmp/race${i}.db`
  );
  const settled = await Promise.allSettled(burst.map(p => host.openFromShellPath(p)));

  const refused = settled.filter(r => r.status === 'rejected') as PromiseRejectedResult[];
  assert.equal(settled.filter(r => r.status === 'fulfilled').length, MAX_OPEN_DATABASES - 1);
  assert.equal(refused.length, overshoot);
  for (const rejection of refused) {
    assert.match(
      String(rejection.reason?.message),
      new RegExp(`${MAX_OPEN_DATABASES} databases are already open`)
    );
  }
  // The registry itself is the invariant: at most one database per slot, no
  // matter how the opens interleaved.
  assert.equal(host.listDatabases().length, MAX_OPEN_DATABASES);

  // …and the refusals cost nothing: one worker per opened database (the
  // first took the boot placeholder's), none for the four turned away.
  assert.equal(workers.length, MAX_OPEN_DATABASES);

  // The cap is not merely sticky: closing one makes room for exactly one more,
  // so the in-flight accounting released every reservation it took.
  assert.equal(await host.closeDatabase(host.listDatabases()[0].dbId), true);
  assert.equal(await host.openFromShellPath('/tmp/after-close.db'), true);
  assert.equal(host.listDatabases().length, MAX_OPEN_DATABASES);
  await assert.rejects(
    () => host.openFromShellPath('/tmp/one-too-many.db'),
    new RegExp(`${MAX_OPEN_DATABASES} databases are already open`)
  );
});

test('a failed open releases its cap reservation', async () => {
  // The reservation is taken before the engine work and released in a finally,
  // so a burst that mostly FAILS must not leave the cap permanently consumed —
  // otherwise a run of unreadable files would wall the user off from every
  // database until the window was reopened.
  const failing = new Set(['/tmp/bad0.db', '/tmp/bad1.db', '/tmp/bad2.db']);
  const { host } = makeHost({}, {
    readDatabaseBytes: async (p: string) => {
      if (failing.has(p)) throw new Error(`EACCES: ${p}`);
      return new Uint8Array([1, 2, 3]);
    }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });

  const settled = await Promise.allSettled([...failing].map(p => host.openFromShellPath(p)));
  assert.equal(settled.filter(r => r.status === 'rejected').length, failing.size);

  // Room for a full registry afterwards: the boot placeholder is still the only
  // entry, so MAX_OPEN_DATABASES more opens must all succeed.
  for (let i = 0; i < MAX_OPEN_DATABASES; i++) {
    assert.equal(await host.openFromShellPath(`/tmp/ok${i}.db`), true);
  }
  assert.equal(host.listDatabases().length, MAX_OPEN_DATABASES);
});

test('saving a READ-ONLY database is refused by name instead of reported as saved', async () => {
  // Found live on a database in a read-only directory: ⌘S put "Saved
  // locked.db" in the status bar while the file on disk was untouched, right
  // after the grid had failed. Nothing was pending (a read-only database
  // refuses every mutation), so it was not a write that failed — it was a
  // completed-sounding report of an operation that never ran, on the one file
  // where that matters most.
  const READ_ONLY_REASON =
    'This database cannot be written by this process, so it is open read-only.';
  const { host, saved } = makeHost({
    initializeDatabase: (args: unknown[]) =>
      // The boot placeholder is writable; only the opened file is not.
      (args[1] as { content?: unknown })?.content === undefined
        ? { isReadOnly: false, storage: 'memory' }
        : { isReadOnly: true, storage: 'memory', readOnlyReason: READ_ONLY_REASON }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/locked.db');

  const result = await host.saveToDisk() as {
    success: boolean; reason?: string; message?: string; savedAs?: string;
  };
  assert.equal(result.success, false);
  assert.equal(result.reason, 'read-only');
  // The engine's own words, so the refusal says WHY rather than just "no".
  assert.equal(result.message, READ_ONLY_REASON);
  assert.equal(result.savedAs, 'locked.db');
  // …and nothing was written: the refusal happens before the save path runs.
  assert.equal(saved.path, undefined);
  assert.equal(saved.savedAsPath, undefined);
});

test('a writable database still saves normally', async () => {
  // The control for the refusal above: the read-only branch must not swallow
  // the ordinary save.
  const { host, saved } = makeHost({ exportDatabase: () => new Uint8Array([7, 8, 9]) });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/writable.db');
  assert.deepEqual(await host.saveToDisk(), { success: true, savedAs: 'writable.db' });
  assert.equal(saved.path, '/tmp/writable.db');
  assert.deepEqual([...(saved.bytes ?? [])], [7, 8, 9]);
});

// ---------------------------------------------------------------------------
// Dedupe: one file, one entry. The shell does not de-duplicate, so a second
// open of one file would otherwise spawn a second WRITABLE sidecar on it, with
// its own session transaction — SQLITE_BUSY and two racing saves.
// ---------------------------------------------------------------------------

test('opening an already-open file switches to it instead of opening a second instance', async () => {
  const { host, nativeLog } = makeMultiNativeHost();
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/a.db');
  const dbA = host.activeDatabaseId()!;
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);   // pending edit in A
  await host.openFromShellPath('/tmp/b.db');
  assert.equal(nativeLog.opens.length, 2);

  assert.equal(await host.openFromShellPath('/tmp/a.db'), true);
  assert.equal(host.activeDatabaseId(), dbA);              // switched, not duplicated
  assert.equal(nativeLog.opens.length, 2);                 // no third sidecar spawned
  assert.deepEqual(host.listDatabases().map(d => d.name), ['a.db', 'b.db']);
  // Re-opening did NOT discard the pending edit by re-reading the file.
  assert.equal(host.hasUnsavedChanges(), true);
});

for (const [plain, extended] of [
  [String.raw`C:\data\東京 space.sqlite`, String.raw`\\?\C:\data\東京 space.sqlite`],
  [String.raw`\\server\share\data.sqlite`, String.raw`\\?\UNC\server\share\data.sqlite`]
]) {
  for (const paths of [[plain, extended], [extended, plain]]) {
    test('Windows extended and dialog spellings reuse pending native work: ' + paths[0], async () => {
      const { host, nativeLog } = makeMultiNativeHost();
      await host.start();
      host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
      await host.openFromShellPath(paths[0]);
      const original = host.activeDatabaseId();
      await host.invoke('updateCell', ['t', 1, 'c', 'pending', 'old', 1048576]);
      await host.openFromShellPath(paths[1]);
      assert.equal(host.activeDatabaseId(), original);
      assert.equal(host.listDatabases().length, 1);
      assert.equal(nativeLog.opens.length, 1);
      assert.equal(host.hasUnsavedChanges(), true);
    });
  }
}

test('a native ownership refusal never falls back to a second WASM copy', async () => {
  const { members } = makeNativeBridgeMembers({}, {
    openError: 'ERR_NATIVE_DB_ALREADY_OPEN: close the existing database first'
  });
  let reads = 0;
  const { host } = makeHost({}, {
    ...members,
    readDatabaseBytes: async () => { reads++; return new Uint8Array([1, 2, 3]); }
  });
  await host.start();
  await assert.rejects(host.openFromShellPath('/tmp/alias.db'), { message: 'close the existing database first', code: 'ERR_NATIVE_DB_ALREADY_OPEN' });
  assert.equal(reads, 0);
  assert.deepEqual(host.listDatabases().map(db => db.name), ['untitled.db']);
});

test('concurrent Windows spellings share one WASM open without rereading', async () => {
  let reads = 0;
  const { host } = makeHost({}, {
    readDatabaseBytes: async () => { reads++; return new Uint8Array([1, 2, 3]); }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await Promise.all([
    host.openFromShellPath('C:\\data\\a.db'),
    host.openFromShellPath('\\\\?\\C:\\data\\a.db')
  ]);
  assert.equal(reads, 1);
  assert.equal(host.listDatabases().length, 1);
});

for (const [first, second] of [
  ['/tmp/a\\b.db', '/tmp/a/b.db'],
  ['C:\\data.\\a.db', '\\\\?\\C:\\data.\\a.db'],
  ['C:\\data\\CON.db', '\\\\?\\C:\\data\\CON.db']
]) {
  test('path dedupe preserves distinct Unix or verbatim-only names: ' + first, async () => {
    const { host } = makeHost({});
    await host.start();
    host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
    await host.openFromShellPath(first);
    await host.openFromShellPath(second);
    assert.equal(host.listDatabases().length, 2);
  });
}

test('a second spelling of an already-open native file resolves to the same entry and reaps the duplicate sidecar', async () => {
  // The shell canonicalises, so one file has two spellings the host can be
  // handed. The canonical one is caught before any spawn; a symlink (or any
  // other alias) is only revealed by the RETURNED boundPath, and the sidecar
  // that probe spawned must then be reaped — exactly once, by its own id.
  const { members, log } = makeNativeBridgeMembers({
    initializeDatabase: () => ({ isReadOnly: false, storage: 'memory' }),
    runQuery: () => [],
    ping: () => true
  });
  const realOpen = members.nativeOpen;
  members.nativeOpen = async (path: string, readOnly: boolean) => {
    const opened = await realOpen(path, readOnly);
    // A symlink: a different spelling, the same file underneath.
    return path === '/tmp/link-to-a.db' ? { ...opened, boundPath: '/private/tmp/a.db' } : opened;
  };
  const { host } = makeHost({}, members);
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/a.db');
  const dbA = host.activeDatabaseId()!;
  await host.openFromShellPath('/tmp/b.db');
  assert.equal(host.listDatabases().length, 2);

  // The canonical spelling: caught by the pre-open pass, nothing spawned.
  assert.equal(await host.openFromShellPath('/private/tmp/a.db'), true);
  assert.equal(host.activeDatabaseId(), dbA);
  assert.equal(log.opens.length, 2);
  assert.deepEqual(log.closedIds, []);

  await host.setActiveDb(host.listDatabases()[1].dbId);    // back to b.db
  // The symlink: only the boundPath reveals it, so a sidecar IS spawned — and
  // immediately reaped, leaving the original entry active.
  assert.equal(await host.openFromShellPath('/tmp/link-to-a.db'), true);
  assert.equal(host.activeDatabaseId(), dbA);
  assert.equal(host.listDatabases().length, 2);            // still two databases
  assert.equal(log.opens.length, 3);
  assert.deepEqual(log.closedIds, [log.openedIds[2]]);     // only the duplicate
});

test('WASM opens de-duplicate by path too, without re-reading the file', async () => {
  let reads = 0;
  const { host } = makeHost({}, {
    readDatabaseBytes: async () => { reads += 1; return new Uint8Array([1, 2, 3]); }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/a.db');
  const dbA = host.activeDatabaseId()!;
  await host.openFromShellPath('/tmp/b.db');
  assert.equal(reads, 2);

  await host.openFromShellPath('/tmp/a.db');
  assert.equal(host.activeDatabaseId(), dbA);
  assert.equal(reads, 2);                                  // no re-read, no second worker
  assert.equal(host.listDatabases().length, 2);
});

// ---------------------------------------------------------------------------
// The boot placeholder.
// ---------------------------------------------------------------------------

test('the empty boot database is replaced by the first real open, not left behind as a tab', async () => {
  const { host, workers } = makeHost({});
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  assert.deepEqual(host.listDatabases().map(d => d.name), ['untitled.db']);
  const scratchWorker = workers[0];

  await host.openFromShellPath('/tmp/a.db');
  assert.deepEqual(host.listDatabases().map(d => [d.name, d.isActive]), [['a.db', true]]);
  // Its engine was reclaimed: the open took its worker, and started none.
  assert.equal(scratchWorker.terminated, false);
  assert.equal(workers.length, 1);
});

test('an EDITED boot database is kept: it has no path, so dropping it would destroy the work', async () => {
  const { host } = makeHost({ updateCell: () => 1 });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  assert.equal(host.hasUnsavedChanges(), true);

  await host.openFromShellPath('/tmp/a.db');
  assert.deepEqual(
    host.listDatabases().map(d => [d.name, d.isDirty, d.isActive]),
    [['untitled.db', true, false], ['a.db', false, true]]
  );
});

// ---------------------------------------------------------------------------
// Single-database behavior is the status quo: one open file is one tab, and the
// public shape Tasks 3/4 render from is exactly this.
// ---------------------------------------------------------------------------

test('listDatabases reports the documented shape for a single open database', async () => {
  const { host } = makeMultiNativeHost();
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/only.db');
  const [only, ...rest] = host.listDatabases();
  assert.deepEqual(rest, []);
  assert.deepEqual(Object.keys(only).sort(), ['dbId', 'engine', 'isActive', 'isDirty', 'name', 'path'].sort());
  assert.deepEqual(
    [only.name, only.path, only.engine, only.isDirty, only.isActive],
    ['only.db', '/tmp/only.db', 'native', false, true]
  );
  assert.equal(only.dbId, host.activeDatabaseId());
});

test('two concurrent opens of one path resolve to a single database, not two sidecars', async () => {
  let releaseOpen!: () => void;
  const gate = new Promise<void>((resolve) => { releaseOpen = resolve; });
  const { members, log } = makeNativeBridgeMembers({
    initializeDatabase: () => ({ isReadOnly: false, storage: 'memory' }),
    runQuery: () => [],
    ping: () => true
  });
  const realOpen = members.nativeOpen;
  members.nativeOpen = async (path: string, readOnly: boolean) => {
    await gate;                                          // hold the first open mid-spawn
    return realOpen(path, readOnly);
  };
  const { host } = makeHost({}, members);
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });

  // Back-to-back shell deliveries of the same file (a double-clicked Finder
  // item), the second arriving before the first finished spawning.
  const first = host.openFromShellPath('/tmp/twice.db');
  const second = host.openFromShellPath('/tmp/twice.db');
  releaseOpen();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);

  assert.equal(log.opens.length, 1);                     // one sidecar, not two
  assert.deepEqual(host.listDatabases().map(d => d.name), ['twice.db']);
});

// ============================================================================
// Defects a review found
// ============================================================================

// An inline edit is a <textarea> the incoming database's render destroys, and
// `editingCellInfo`/`activeCellInput` are set and cleared together. If the
// descriptor were per-database while its input is transient, switching BACK to
// a database left mid-edit would restore a non-null editingCellInfo with a null
// activeCellInput — a state the codebase reads as "an editor is live":
// editorHoldsWindow() returns true so the virtual window freezes, and grid
// clicks/Enter/shortcuts are swallowed.
// Reachable with no tab strip at all — Open Recent and the open-dedupe switch
// both call setActiveDb.
test('an inline edit does not survive a database switch in either direction', async () => {
  assert.equal(TRANSIENT_STATE_FIELDS.includes('editingCellInfo'), true,
    'editingCellInfo must be transient: its <textarea> cannot survive the switch');
  assert.equal(PER_DB_STATE_FIELDS.includes('editingCellInfo'), false);
  // The pair must stay in the SAME class — that is the invariant, not the class.
  assert.equal(TRANSIENT_STATE_FIELDS.includes('activeCellInput'), true);

  const { host } = makeHost({});
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/a.db');
  const dbA = host.activeDatabaseId()!;
  await host.openFromShellPath('/tmp/b.db');
  const dbB = host.activeDatabaseId()!;

  // The user is mid-edit in A when a Finder open / recent switches away.
  await host.setActiveDb(dbA);
  state.selectedTable = 'users';
  state.editingCellInfo = { table: 'users', rowId: 1, column: 'name' };
  state.activeCellInput = { fake: 'textarea' } as unknown as null;

  await host.setActiveDb(dbB);
  assert.equal(state.editingCellInfo, null);
  assert.equal(state.activeCellInput, null);

  // …and coming back does not resurrect it.
  await host.setActiveDb(dbA);
  assert.equal(state.selectedTable, 'users');       // the selection DID survive
  assert.equal(state.editingCellInfo, null);        // the editor did not
  assert.equal(state.activeCellInput, null);
});

test('a throwing databaseSwitched handler cannot leave the switch half-applied', async () => {
  const { host } = makeHost({});
  let refreshed = 0;
  host.setWebviewMethods({
    refreshContent: async () => { refreshed++; return { success: true }; },
    databaseSwitched: async () => { throw new Error('page handler blew up'); }
  });
  await host.start();
  await host.openFromShellPath('/tmp/a.db');
  const dbA = host.activeDatabaseId()!;
  await host.openFromShellPath('/tmp/b.db');
  refreshed = 0;

  // activeId and `state` have already moved by the time the handler runs, so a
  // rejection must not abort the reload — that would strand the incoming
  // database behind the outgoing one's grid.
  assert.equal(await host.setActiveDb(dbA), true);
  assert.equal(host.activeDatabaseId(), dbA);
  assert.equal(refreshed, 1);
});

test('hasUnsavedChanges covers every open database, including the unreachable edited placeholder', async () => {
  const { host } = makeHost({ updateCell: () => 1 });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });

  // Edit the boot placeholder, then open a file: the placeholder is retained
  // (it has no path, so dropping it would destroy the work) but nothing in the
  // UI can reach it until the tab strip exists.
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  await host.openFromShellPath('/tmp/a.db');
  assert.deepEqual(
    host.listDatabases().map(d => [d.name, d.isDirty, d.isActive]),
    [['untitled.db', true, false], ['a.db', false, true]]
  );

  // Active-only would answer false here and a quit prompt would never fire.
  assert.equal(host.hasUnsavedChanges(), true);

  // …and it goes quiet only when nothing anywhere is dirty.
  await host.closeDatabase(host.listDatabases()[0].dbId);
  assert.equal(host.hasUnsavedChanges(), false);
});

test('a background database going dirty is visible to the app-level unsaved check', async () => {
  const { host } = makeHost({ updateCell: () => 1, exportDatabase: () => new Uint8Array([1]) });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/a.db');
  const dbA = host.activeDatabaseId()!;
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  await host.openFromShellPath('/tmp/b.db');

  assert.equal(host.hasUnsavedChanges(), true);                 // A is dirty in the background
  assert.equal(host.listDatabases().find(d => d.isActive)!.isDirty, false);
  await host.setActiveDb(dbA);
  await host.saveToDisk();
  assert.equal(host.hasUnsavedChanges(), false);
});

// Refresh is the ONE lane that re-initializes an entry's engine in place.
// initializeDatabase tears the previous image down before it can refuse, so a
// failure leaves the engine not holding the document the entry's path, name and
// tracker still describe — a later Save would COMMIT an empty native session
// ("saved" having written nothing) or export whatever the worker now holds over
// the real file. It must fail CLOSED.
test('a failed native refresh closes that database instead of leaving it describing a document its engine no longer holds', async () => {
  let failReinit = false;
  const { txn, exec } = makeTxnFake();
  const { members, log } = makeNativeBridgeMembers({
    initializeDatabase: () => {
      if (failReinit) throw new Error('file is not a database');
      txn.open = false;
      return { isReadOnly: false, storage: 'memory' };
    },
    runQuery: (args) => exec(args[0]),
    updateCell: () => 1,
    ping: () => true
  });
  const { host, saved } = makeHost({ exportDatabase: () => new Uint8Array([9, 9, 9]) }, members);
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/a.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);

  failReinit = true;
  await assert.rejects(() => host.refreshFromDisk(), /Refreshing "a\.db" failed .* it was closed/s);

  // The database is gone — sidecar reaped, entry removed — and the host fell
  // back to a fresh empty database rather than a lying one.
  assert.deepEqual(log.closedIds, log.openedIds);
  assert.deepEqual(host.listDatabases().map(d => [d.name, d.path]), [['untitled.db', null]]);
  assert.equal(host.hasUnsavedChanges(), false);
  // The dangerous ⌘S cannot reach a.db any more: the replacement database has
  // no path, so Save routes to Save As and writes only where that dialog says.
  assert.deepEqual(await host.saveToDisk(), { success: true, savedAs: 'as.db' });
  assert.equal(saved.path, undefined, 'nothing was written in place');
  assert.equal(saved.savedAsPath, '/tmp/as.db');
});

test('a failed WASM refresh fails closed the same way, and a failed READ leaves the database untouched', async () => {
  let failReinit = false;
  let failRead = false;
  const { host, saved } = makeHost(
    {
      initializeDatabase: () => {
        // One-shot: the FILE is corrupt, not the WASM runtime — so the empty
        // replacement database the host falls back to still boots.
        if (failReinit) { failReinit = false; throw new Error('file is not a database'); }
        return { isReadOnly: false, storage: 'memory' };
      },
      updateCell: () => 1,
      exportDatabase: () => new Uint8Array([9, 9, 9])
    },
    {
      readDatabaseBytes: async () => {
        if (failRead) throw new Error('EACCES: read refused');
        return new Uint8Array([1, 2, 3]);
      }
    }
  );
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/a.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);

  // A failed READ happens before the engine is touched: the document survives
  // intact, still dirty, still saveable to its own path.
  failRead = true;
  await assert.rejects(() => host.refreshFromDisk(), /EACCES/);
  assert.deepEqual(host.listDatabases().map(d => d.name), ['a.db']);
  assert.equal(host.hasUnsavedChanges(), true);

  // A failed RE-INIT is past that point: fail closed.
  failRead = false;
  failReinit = true;
  await assert.rejects(() => host.refreshFromDisk(), /Refreshing "a\.db" failed .* it was closed/s);
  assert.deepEqual(host.listDatabases().map(d => [d.name, d.path]), [['untitled.db', null]]);
  // Same as the native variant: the path-less replacement can only be saved
  // through Save As, never in place over the database that was closed.
  assert.deepEqual(await host.saveToDisk(), { success: true, savedAs: 'as.db' });
  assert.equal(saved.path, undefined, 'nothing was written in place');
});

// The pending map is shared by every database. A call issued against an entry
// whose transport is already gone used to register a pending entry and only
// then throw inside the Promise executor — the caller rejected, but the entry
// stayed in the map forever. Reachable when a close lands during a refresh's
// readDatabaseBytes await.
test('a call issued against a closed database is refused without stranding a pending entry', async () => {
  let releaseRead!: () => void;
  const gate = new Promise<void>((resolve) => { releaseRead = resolve; });
  let closeDuringRead: (() => Promise<unknown>) | null = null;
  const { host, workers } = makeHost({}, {
    readDatabaseBytes: async () => {
      // Only the refresh read is held: the opens above run through this same
      // fake and must not block on a gate released after them.
      if (closeDuringRead) {
        const run = closeDuringRead;
        closeDuringRead = null;
        await run();          // the user closes the tab mid-read
        await gate;
      }
      return new Uint8Array([1, 2, 3]);
    }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/a.db');
  const dbA = host.activeDatabaseId()!;
  const workerA = workers.at(-1)!;
  await host.openFromShellPath('/tmp/b.db');
  await host.setActiveDb(dbA);

  closeDuringRead = () => host.closeDatabase(dbA);
  const refresh = host.refreshFromDisk();
  releaseRead();
  // Loud and specific, not a hang and not a confusing transport error.
  await assert.rejects(() => refresh, /database "a\.db" is closed/);
  assert.equal(workerA.terminated, true);
  assert.deepEqual(host.listDatabases().map(d => d.name), ['b.db']);
  // The surviving database still serves — the shared pending map was not left
  // holding a corpse that a later fanout would trip over.
  assert.equal(await host.invoke('ping', []), true);
});

test('when even the replacement empty database cannot boot, the host is empty and quiet rather than lying', async () => {
  // A dead WASM runtime: every initializeDatabase after the first refuses, so
  // the fail-closed refresh has nothing to fall back to.
  let bootsLeft = 2;                                   // start() + the open
  const { host, saved } = makeHost(
    {
      initializeDatabase: () => {
        if (bootsLeft-- <= 0) throw new Error('worker is gone');
        return { isReadOnly: false, storage: 'memory' };
      },
      updateCell: () => 1,
      exportDatabase: () => new Uint8Array([9, 9, 9])
    }
  );
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/a.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);

  await assert.rejects(() => host.refreshFromDisk(), /Refreshing "a\.db" failed/);

  assert.deepEqual(host.listDatabases(), []);
  assert.equal(host.activeDatabaseId(), null);
  assert.equal(host.currentFilename(), null);
  assert.equal(host.hasUnsavedChanges(), false);
  // ⌘S and ⌘R are quiet no-ops, and nothing was written anywhere. `reason`
  // is what keeps that quiet without lying: there is no database to save, so
  // the page says nothing rather than reporting a cancelled dialog.
  assert.deepEqual(await host.saveToDisk(), { success: false, reason: 'no-database' });
  assert.equal(await host.refreshFromDisk(), undefined);
  assert.equal(saved.path, undefined);
  // A page RPC still fails loudly: it is asking an engine that does not exist.
  await assert.rejects(() => host.invoke('fetchSchema', []), /No database is open/);
});

test('state.dbId always names the active database, from boot through every switch', async () => {
  // The term grid-data.js's superseded-load gate compares against: if it ever
  // lagged the active pointer, a load fetched for one database could commit
  // into another's state.
  const { host } = makeHost({});
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  assert.equal(state.dbId, host.activeDatabaseId());

  await host.openFromShellPath('/tmp/a.db');
  const dbA = host.activeDatabaseId()!;
  assert.equal(state.dbId, dbA);

  await host.openFromShellPath('/tmp/b.db');
  const dbB = host.activeDatabaseId()!;
  assert.equal(state.dbId, dbB);
  assert.notEqual(dbA, dbB);

  await host.setActiveDb(dbA);
  assert.equal(state.dbId, dbA);

  await host.closeDatabase(dbA);
  assert.equal(state.dbId, host.activeDatabaseId());
  assert.equal(state.dbId, dbB);

  await host.closeDatabase(dbB);            // last one out: a fresh placeholder
  assert.equal(state.dbId, host.activeDatabaseId());
  assert.notEqual(state.dbId, dbB);
});

test('the unsaved summary is pushed to the shell on every dirty-state and registry change', async () => {
  // The shell has to answer the OS synchronously when a window is asked to
  // close, so it cannot ask the page then — the page pushes instead, and this
  // is what proves the push tracks every transition rather than only boot.
  const pushes: Array<[boolean, number]> = [];
  const { host } = makeHost({
    updateCell: () => 7,
    exportDatabase: () => new Uint8Array([1, 2, 3])
  }, {
    setUnsavedState: async (hasUnsaved: boolean, count: number) => {
      pushes.push([hasUnsaved, count]);
    }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  assert.deepEqual(pushes.at(-1), [false, 0], 'a clean boot reports nothing unsaved');

  await host.invoke('updateCell', ['t', 7, 'c', 'v', 'o', 1048576]);
  assert.deepEqual(pushes.at(-1), [true, 1]);
  assert.equal(host.hasUnsavedChanges(), true);

  // A SECOND dirty database must be counted, not collapsed to "some" — the
  // shell names the number in its confirm.
  await host.openFromShellPath('/tmp/second.db');
  await host.invoke('updateCell', ['t', 7, 'c', 'v', 'o', 1048576]);
  assert.deepEqual(pushes.at(-1), [true, 2]);

  // The count is exactly `hasUnsavedChanges`' own population: both walk every
  // entry, so a background or UI-unreachable dirty database is included.
  const dirty = host.listDatabases().filter(database => database.isDirty).length;
  assert.equal(pushes.at(-1)?.[1], dirty);

  // Saving clears it again.
  await host.saveToDisk();
  assert.deepEqual(pushes.at(-1), [true, 1]);
  assert.equal(host.hasUnsavedChanges(), true);
});

test('a typed cell text counts as unsaved work in the push while it lasts, once for each database', async () => {
  const pushes: Array<[boolean, number]> = [];
  const { host } = makeHost({ updateCell: () => 7 }, {
    setUnsavedState: async (hasUnsaved: boolean, count: number) => { pushes.push([hasUnsaved, count]); }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/a.db');
  const dbA = host.activeDatabaseId()!;
  pushes.length = 0;
  for (const has of [true, true, true]) host.noteCellDraft(dbA, has);
  assert.deepEqual(pushes, [[true, 1]], 'pushed when it starts, not on every key');
  assert.equal(host.hasCellDraft(dbA), true);
  assert.equal(host.hasUnsavedWork(dbA), true);
  assert.equal(host.hasUnsavedChanges(), true);
  assert.equal(host.listDatabases()[0].isDirty, false, 'the engine holds no change');
  host.noteCellDraft(dbA, false);
  host.noteCellDraft(dbA, false);
  assert.deepEqual(pushes.splice(0), [[true, 1], [false, 0]]);

  // Stored: the change takes its place with no moment between them.
  host.noteCellDraft(dbA, true);
  await host.invoke('updateCell', ['t', 7, 'c', 'v', 'o', 1048576]);
  host.noteCellDraft(dbA, false);
  assert.deepEqual([...new Set(pushes.splice(0).map(String))], ['true,1']);

  // One left behind with its answer due stays counted until it comes, or its database is closed.
  await host.openFromShellPath('/tmp/b.db');
  const dbB = host.activeDatabaseId()!;
  host.noteCellDraft(dbB, true);
  assert.deepEqual(pushes.at(-1), [true, 2]);
  await host.setActiveDb(dbA);
  assert.deepEqual(pushes.at(-1), [true, 2]);
  await host.closeDatabase(dbB);
  assert.deepEqual(pushes.at(-1), [true, 1]);
  host.noteCellDraft(dbB, true);
  assert.deepEqual(pushes.at(-1), [true, 1], 'a closed database has none');
});

test('the same push reports which files this window has open', async () => {
  // The shell refuses a second window opening a file this one already has —
  // two editable copies of one database silently overwrite each other — and
  // for the WASM engine this push is the ONLY thing it can see. It has to
  // report opens AND closes, or a legitimate close-then-reopen-elsewhere
  // stays refused forever.
  const paths: Array<string[]> = [];
  const { host } = makeHost({ updateCell: () => 7 }, {
    setUnsavedState: async (_hasUnsaved: boolean, _count: number, openPaths?: string[]) => {
      paths.push(openPaths ?? ['<absent>']);
    }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  // The boot placeholder has no file, so there is nothing to collide over.
  assert.deepEqual(paths.at(-1), [], 'a path-less database must not be reported');

  await host.openFromShellPath('/tmp/first.db');
  assert.deepEqual(paths.at(-1), ['/tmp/first.db']);
  const first = host.activeDatabaseId();
  assert.ok(first, 'the open must have produced an active database');
  await host.openFromShellPath('/tmp/second.db');
  assert.deepEqual(paths.at(-1)?.slice().sort(), ['/tmp/first.db', '/tmp/second.db']);

  // A close drops out of the list — that is the release.
  await host.closeDatabase(first);
  assert.deepEqual(paths.at(-1), ['/tmp/second.db']);

  // …and it is an ARRAY on every push, never undefined, so the shell can tell
  // "nothing open" apart from "this host does not report".
  assert.ok(paths.every(entry => Array.isArray(entry) && entry[0] !== '<absent>'));
});

test('a failed open reports the registry it did NOT gain', async () => {
  // The shell holds the file from the moment it hands over the bytes (its
  // cross-window guard cannot wait for a push that has not happened yet). If
  // the open then throws, only a push says so — otherwise the file stays
  // unopenable anywhere until that hold times out.
  const paths: Array<string[]> = [];
  let failNext = false;
  const { host } = makeHost({
    initializeDatabase: () => {
      if (failNext) throw new Error('corrupt image');
      return { isReadOnly: false, storage: 'memory' };
    }
  }, {
    setUnsavedState: async (_h: boolean, _c: number, openPaths?: string[]) => {
      paths.push(openPaths ?? []);
    }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });

  failNext = true;
  const before = paths.length;
  await assert.rejects(host.openFromShellPath('/tmp/broken.db'), /corrupt image/);
  assert.ok(paths.length > before, 'the failure has to push, not stay silent');
  assert.ok(
    !paths.at(-1)?.includes('/tmp/broken.db'),
    'a database that failed to open must not be reported as open'
  );
});

test('a shell without setUnsavedState still works — the push is optional', async () => {
  // Older shells (and the dev harness) omit it; an unconditional call would
  // throw inside updateTitle and take every edit down with it.
  const { host } = makeHost({ updateCell: () => 7 });   // fake bridge has no setUnsavedState
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.invoke('updateCell', ['t', 7, 'c', 'v', 'o', 1048576]);
  assert.equal(host.hasUnsavedChanges(), true);
});

// ---------------------------------------------------------------------------
// Settings that used to be declared and never consumed, and the undo
// refusal the page could not tell apart from a dead keystroke.
// ---------------------------------------------------------------------------

test('the maxInlineCellBytes setting reaches the engine on every page fetch', async () => {
  // Declared in DEFAULT_SETTINGS since the port and read by nobody: the grid
  // never asks for a cell budget, so the worker always fell back to its own
  // default and a user who set the key got silence.
  const seen: unknown[] = [];
  const { host } = makeHost(
    { fetchTableData: (args) => { seen.push(args[1]); return { headers: [], rows: [] }; } },
    { loadSettings: async () => ({ maxInlineCellBytes: 4096 }) }
  );
  await host.start();
  await host.invoke('fetchTableData', ['t', { limit: 10 }]);
  assert.deepEqual(seen[0], { limit: 10, maxInlineCellBytes: 4096, pageTransport: 'columns' });

  // Default when unset, and the caller's own options are preserved.
  const { host: plain } = makeHost({
    fetchTableData: (args) => { seen.push(args[1]); return { headers: [], rows: [] }; }
  });
  await plain.start();
  await plain.invoke('fetchTableData', ['t', undefined]);
  assert.deepEqual(seen[1], { maxInlineCellBytes: 1048576, pageTransport: 'columns' });
});

test('a WebAssembly page asks for columns and reaches its caller as rows; a native page asks as before', async () => {
  // The worker sends a plain page as columns (src/core/grid-page-columns.ts):
  // the caller gets the rows, where the rows are in every other answer.
  const seen: unknown[] = [];
  const columns = {
    rowCount: 2, columnCount: 2,
    kinds: new Uint8Array([3, 1, 0, 3]), numbers: new Float64Array([5]), units: new Uint32Array([2, 1]), text: 'abc',
    integers: new BigInt64Array(0), blobLengths: new Uint32Array(0), blobs: new Uint8Array(0)
  };
  const answers: unknown[] = [
    { headers: ['a', 'b'], columns, exactIntegerTexts: undefined, oversizedCells: { 1: { 1: { storageClass: 'text', byteLength: 70000 } } }, keysetAnchors: { first: 'f' } },
    { headers: ['a'], rows: [[1]], exactIntegerTexts: undefined },
    { headers: ['a', 'b'], columns: { ...columns, text: 'abcd' } }
  ];
  const { host } = makeHost({ fetchTableData: (args) => { seen.push(args[1]); return answers.shift(); } });
  await host.start();
  const page = await host.invoke('fetchTableData', ['t', { limit: 10 }]) as Record<string, unknown>;
  assert.deepEqual(seen[0], { limit: 10, maxInlineCellBytes: 1048576, pageTransport: 'columns' });
  assert.deepEqual(page, {
    headers: ['a', 'b'], rows: [['ab', 5], [null, 'c']], exactIntegerTexts: undefined,
    oversizedCells: { 1: { 1: { storageClass: 'text', byteLength: 70000 } } }, keysetAnchors: { first: 'f' }
  });
  assert.deepEqual(Object.keys(page), ['headers', 'rows', 'exactIntegerTexts', 'oversizedCells', 'keysetAnchors']);
  // A page sent as rows reaches the caller as it came.
  assert.deepEqual(await host.invoke('fetchTableData', ['t', { limit: 10 }]), { headers: ['a'], rows: [[1]], exactIntegerTexts: undefined });
  // Columns that do not describe their cells exactly are refused, not rendered.
  await assert.rejects(() => host.invoke('fetchTableData', ['t', { limit: 10 }]), /Grid page columns are malformed/);

  const nativeSeen: unknown[] = [];
  const { host: native, nativeLog } = makeNativeHost({
    fetchTableData: (args) => { nativeSeen.push(args[1]); return { headers: [], rows: [] }; },
    fetchSchema: () => ({ tables: [], views: [], indexes: [] })
  });
  await native.start();
  native.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await native.openFromShellPath('/tmp/a.db');
  await native.invoke('fetchTableData', ['t', { limit: 10 }]);
  assert.equal(nativeMethods(nativeLog).includes('fetchTableData'), true);
  assert.deepEqual(nativeSeen.at(-1), { limit: 10, maxInlineCellBytes: 1048576 });
});

test('the sidebar width persists, and a nonsense one is refused', async () => {
  // saveSidebarState was `async () => undefined` — a no-op — so the dragged
  // width died with the window even though the desktop has a settings store.
  const { host, saved } = makeHost({});
  await host.start();
  await host.invoke('saveSidebarState', ['left', 234.6]);
  assert.deepEqual(saved.settings, { sidebarWidth: 235 });
  assert.equal(
    (await host.invoke('getExtensionSettings', []) as Record<string, unknown>).sidebarWidth,
    235
  );

  // Webview-supplied input landing in the one webview-writable file: refuse,
  // never clamp-and-store, so nothing bogus is persisted quietly.
  for (const bad of [['right', 200], ['left', 10], ['left', 10000], ['left', 'wide']]) {
    await assert.rejects(() => host.invoke('saveSidebarState', bad));
  }
  assert.deepEqual(saved.settings, { sidebarWidth: 235 });
});

test('a refused undo says WHY: a barrier is not an empty history', async () => {
  const { host } = makeHost({
    updateCell: () => ({ success: true }),
    deleteColumns: () => undefined,
    fetchSchema: () => ({ tables: [], views: [], indexes: [] })
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });

  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: false, reason: 'empty' });

  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  await host.invoke('deleteColumns', ['t', ['c']]);          // records a BARRIER

  // Undo stops at the barrier and NAMES the operation. Before this, ⌘Z after a
  // column drop was indistinguishable from a keystroke that did nothing.
  assert.deepEqual(await host.invoke('triggerUndo', []), {
    performed: false,
    reason: 'barrier',
    barrierDescription: 'deleteColumns'
  });
});

// ---------------------------------------------------------------------------
// CSV/JSON import: one worker call, one history entry, host-owned budgets
// ---------------------------------------------------------------------------

// The engine's answer to a two-row import: the count, the entry's handle and
// the rows' identities. (The row-at-a-time worker answered the rows' compact
// post-images, which the entry carried as importedRows.)
const IMPORTED = { rowCount: 2, history: { id: 31, bytes: 300, rows: 2 }, rowIds: [1, 2] };

test('importRows is ONE undoable entry: host budgets replace the page\'s, the engine\'s handle is recorded, undo/redo replay it', async () => {
  const undone: unknown[][] = [];
  const redone: unknown[][] = [];
  const { host, posted } = makeHost({
    importRows: () => IMPORTED,
    undoModification: (args) => { undone.push(args); return { success: true }; },
    redoModification: (args) => { redone.push(args); return { success: true }; }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });

  const result = await host.invoke('importRows', ['users', [{ id: 1, name: 'a' }, { id: 2, name: 'b' }], {
    maxEditValueBytes: 1048576,
    // A page cannot lift the budgets: both are replaced by host policy below.
    maxUndoSnapshotBytes: 1,
    maxSnapshotTransportBytes: 1
  }]);
  assert.deepEqual(result, IMPORTED);
  assert.equal(host.hasUnsavedChanges(), true);

  const sent = posted.at(-1)!.content;
  assert.equal(sent.targetMethod, 'importRows');
  assert.equal(sent.payload[0], 'users');
  assert.deepEqual(sent.payload[1], [{ id: 1, name: 'a' }, { id: 2, name: 'b' }]);
  const options = sent.payload[2] as Record<string, unknown>;
  assert.equal(options.maxEditValueBytes, 1048576, 'the page\'s per-value cap rides through');
  // maxUndoMemory (50 MiB default), with the entry's own metadata reserved.
  const importLimit = options.maxUndoSnapshotBytes as { limitBytes: number; reservedBytes: number };
  assert.equal(importLimit.limitBytes, 50 * 1024 * 1024);
  assert.ok(importLimit.reservedBytes > 0 && importLimit.reservedBytes < 4096);
  // The answer carries no images: no transport cap is asked for.
  assert.equal('maxSnapshotTransportBytes' in options, false);

  // One entry, replayed by the handle: a single undo clears the import, and
  // its label is the import's (what a refused undo names).
  await host.invoke('triggerUndo', []);
  assert.equal(posted.at(-1)!.content.targetMethod, 'undoHistoryEntry');
  assert.deepEqual(undone, [[31]]);
  assert.equal(host.hasUnsavedChanges(), false, 'one entry: a single undo clears the import');

  await host.invoke('triggerRedo', []);
  assert.deepEqual(redone, [[31]]);
  assert.equal(host.hasUnsavedChanges(), true);
});

test('a refused importRows records nothing', async () => {
  const { host } = makeHost({
    importRows: () => { throw new Error('UNIQUE constraint failed: users.id'); }
  });
  await host.start();
  await assert.rejects(host.invoke('importRows', ['users', [{ id: 1 }], {}]), /UNIQUE/);
  assert.equal(host.hasUnsavedChanges(), false);
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: false, reason: 'empty' });
});

test('importRows on a native database asks for no transport cap and opens the session transaction first', async () => {
  const { host, nativeLog, txn } = makeNativeHost({
    importRows: () => ({ rowCount: 1, history: { id: 4, bytes: 200, rows: 1 }, rowIds: [1] })
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/import-target.db');

  await host.invoke('importRows', ['t', [{ id: 1, name: 'a' }], { maxEditValueBytes: 10 }]);
  const envelope = nativeLog.envelopes.find(e => e.content.targetMethod === 'importRows');
  assert.ok(envelope, 'the import rode the native transport');
  // The rows as one JSON text (import-request.ts), which one statement writes.
  assert.deepEqual(envelope!.content.payload.slice(0, 2), ['t', { columns: ['id', 'name'], kinds: [0, 0], n: 1, rows: '[[1,"a"]]' }]);
  const options = envelope!.content.payload[2] as Record<string, unknown>;
  assert.equal(options.maxEditValueBytes, 10);
  assert.equal((options.maxUndoSnapshotBytes as { limitBytes: number }).limitBytes, 50 * 1024 * 1024);
  // The native answer carried the rows' images and was held to one transfer
  // (256 MiB); the images stay in the sidecar now, and nothing crosses back
  // that a transport cap would bound.
  assert.equal('maxSnapshotTransportBytes' in options, false);
  // Pending until Save, like every other native mutation.
  assert.deepEqual(nativeSql(nativeLog), ['BEGIN']);
  assert.equal(txn.open, true);
  assert.equal(host.hasUnsavedChanges(), true);
});

test('importRows on a native database sends rows that are not alike as objects', async () => {
  const { host, nativeLog } = makeNativeHost({
    importRows: () => ({ rowCount: 2, history: { id: 4, bytes: 200, rows: 2 }, rowIds: [1, 2] })
  });
  await host.start();
  await host.openFromShellPath('/tmp/import-target.db');
  // The second row leaves b to its DEFAULT; and a value over the edit limit is the worker's to refuse.
  const rows = [[{ a: 1, b: 2 }, { a: 3 }], [{ a: 'x'.repeat(11) }]];
  for (const sent of rows) await host.invoke('importRows', ['t', sent, { maxEditValueBytes: 10 }]);
  const envelopes = nativeLog.envelopes.filter(e => e.content.targetMethod === 'importRows');
  assert.deepEqual(envelopes.map(e => e.content.payload[1]), rows);
});

// 7 Mi control characters: 14 MiB of undo memory (two bytes a character),
// about 42 MiB once each is escaped as \u0001 — past the 32 MiB a single
// webview message may hold, within the 50 MiB maxUndoMemory default.
const OVER_THE_MESSAGE_BOUND = '\u0001'.repeat(7 * 1024 * 1024);

test('on the WebAssembly engine a history-bearing request is bounded by the undo budget, not the 32 MiB message bound', async () => {
  const replayed: string[] = [];
  const { host, posted } = makeHost({
    importRows: () => ({ rowCount: 1, history: { id: 8, bytes: 14 * 1024 * 1024, rows: 1 }, rowIds: [1] }),
    undoModification: () => { replayed.push('undo'); return undefined; },
    redoModification: () => { replayed.push('redo'); return undefined; },
    runQuery: () => []
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });

  // The import's request was refused before it was sent (aggregate-payload);
  // its undo and redo, which carried the row back, are a handle now.
  const imported = await host.invoke('importRows', ['t', [{ v: OVER_THE_MESSAGE_BOUND }], {}]) as { rowCount: number };
  assert.equal(imported.rowCount, 1);
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: true });
  assert.deepEqual(await host.invoke('triggerRedo', []), { performed: true });
  assert.deepEqual(replayed, ['undo', 'redo']);

  // A request that carries no undo limit keeps the single-message bound:
  // one with no history, a view's (the worker takes no undo budget for it),
  // and a history-bearing call the page sends without the host's limit.
  const sentBefore = posted.length;
  for (const [method, args] of [
    ['runQuery', [`SELECT '${OVER_THE_MESSAGE_BOUND}'`]],
    ['createView', ['v', `SELECT '${OVER_THE_MESSAGE_BOUND}'`]],
    ['insertRowWithHistory', ['t', { v: OVER_THE_MESSAGE_BOUND }]]
  ] as const) {
    await assert.rejects(host.invoke(method, [...args]), /exceeds the 33554432-byte aggregate-payload limit/, method);
  }
  assert.equal(posted.length, sentBefore, 'refused before they were sent');
});

test('the native engine keeps its request bounds: a request that cannot cross in pieces is held to the message bound', async () => {
  const { host, nativeLog } = makeNativeHost({ runQuery: () => [] });
  await host.start();
  await host.openFromShellPath('/tmp/native-bounds.db');
  const sentBefore = nativeLog.envelopes.length;
  await assert.rejects(
    host.invoke('runQuery', [`SELECT '${OVER_THE_MESSAGE_BOUND}'`]),
    /exceeds the 33554432-byte aggregate-payload limit/
  );
  assert.equal(nativeLog.envelopes.length, sentBefore, 'refused before it was sent');
});

test('the import source pick and read ride the bridge, and refuse loudly on a shell without them', async () => {
  const reads: string[] = [];
  const { host } = makeHost({}, {
    pickImportSource: async () => ({ path: '/tmp/rows.csv', name: 'rows.csv', size: 12 }),
    readImportText: async (path: string) => { reads.push(path); return 'id,name\n1,a'; }
  });
  await host.start();
  assert.deepEqual(await host.invoke('pickImportSource', []), { path: '/tmp/rows.csv', name: 'rows.csv', size: 12 });
  assert.equal(await host.invoke('readImportSource', ['/tmp/rows.csv']), 'id,name\n1,a');
  assert.deepEqual(reads, ['/tmp/rows.csv']);
  await assert.rejects(host.invoke('readImportSource', ['']), /path the import dialog returned/);

  // A cancelled dialog is null, never an error.
  const { host: cancelled } = makeHost({}, { pickImportSource: async () => null });
  await cancelled.start();
  assert.equal(await cancelled.invoke('pickImportSource', []), null);

  // Older shells: no silent in-page fallback (it could not enforce the 64 MiB cap).
  const { host: old } = makeHost({});
  await old.start();
  await assert.rejects(old.invoke('pickImportSource', []), /shell bridge has no pickImportSource/);
  await assert.rejects(old.invoke('readImportSource', ['/tmp/rows.csv']), /shell bridge has no readImportText/);
});

test('a grid copy the shell writes rides bridge.copyTicket and bridge.writeCopy, and a shell without them writes none', async () => {
  const sent: Array<[Uint8Array, number]> = [];
  let asked = 0;
  const copies = {
    copyTicket: async () => 41 + asked++,
    writeCopy: async (body: Uint8Array, ticket: number) => { sent.push([body, ticket]); return true; }
  };
  const { host } = makeHost({}, copies);
  await host.start();
  assert.equal(host.writesCopies, true);
  // The bridge is asked before the host awaits anything.
  const ticket = host.invoke('copyTicket', []);
  assert.equal(asked, 1);
  assert.equal(await ticket, 41);
  const body = Uint8Array.of(0x53, 0x58, 0x43, 0x50);
  assert.equal(await host.invoke('writeCopy', [body, 41]), true);
  assert.deepEqual(sent, [[body, 41]]);

  // A ticket that is not a positive whole number is none; a shell answering
  // anything but true is a copy it did not write.
  for (const answer of [null, 0, -1, 1.5, '7', Number.MAX_SAFE_INTEGER + 2]) {
    const { host: odd } = makeHost({}, { ...copies, copyTicket: async () => answer });
    await odd.start();
    assert.equal(await odd.invoke('copyTicket', []), null, String(answer));
  }
  const { host: unwritten } = makeHost({}, { ...copies, writeCopy: async () => 'yes' });
  await unwritten.start();
  assert.equal(await unwritten.invoke('writeCopy', [body, 41]), false);

  // A bridge with only one of the two writes no copies.
  for (const one of [{ copyTicket: copies.copyTicket }, { writeCopy: copies.writeCopy }]) {
    const { host: half } = makeHost({}, one);
    await half.start();
    assert.equal(half.writesCopies, false);
  }
  // No route at all: the page builds no body.
  const { host: elsewhere } = makeHost({});
  await elsewhere.start();
  assert.equal(elsewhere.writesCopies, false);
  assert.equal(await elsewhere.invoke('copyTicket', []), null);
  assert.equal(await elsewhere.invoke('writeCopy', [body, 41]), false);
});

// ============================================================================
// External file replacement — retirement and Reload
// ============================================================================
//
// The SHELL pins each native database's file identity (device + inode) at
// open and refuses every later native_rpc for that DbId with
// ERR_NATIVE_FILE_CHANGED once the file at the bound path is no longer that
// file (an atomic rename over it, a move, a delete). The refusal is a REJECTED
// bridge promise — the envelope never reached the sidecar — not an in-band
// worker error, which is what the fakes below model. Ordinary external writes
// (another process's DML, a WAL checkpoint) keep the inode and never refuse.

// ============================================================================
// A sidecar that exits takes its session transaction with it
// ============================================================================
//
// The shell answers every envelope for a sidecar that has exited with
// ERR_NATIVE_SIDECAR_EXITED (an unknown id with ERR_NATIVE_UNKNOWN_DB). SQLite's
// journal rolls the session transaction back when the process dies, so the
// database's pending edits are gone: the console and mutation lanes retire it,
// as a replaced file does, instead of leaving it dirty with nothing to save.

const SIDECAR_EXITED_REFUSAL = 'ERR_NATIVE_SIDECAR_EXITED: exited with code 1';
const ENGINE_STOPPED_MESSAGE = `The native engine for this database stopped (${SIDECAR_EXITED_REFUSAL}). `
  + 'Changes that were not saved are lost; use Reload Database to open the file again. '
  + 'The previous undo/redo history has been invalidated.';

function makeExitingNativeHost() {
  const { txn, exec, mutate } = makeTxnFake();
  const { members, log } = makeNativeBridgeMembers({
    initializeDatabase: () => { txn.open = false; return { isReadOnly: false, storage: 'memory' }; },
    runQuery: (args) => exec(args[0]),
    updateCell: () => mutate(),
    runConsole: (args) => {
      // The worker's own pre-execution refusal, answered in band.
      if ((args[1] as { params?: unknown })?.params === 'bad') throw new Error('Console parameters must be a JSON array.');
      return { results: [], mutated: true, changes: 1, durationMs: 1 };
    },
    fetchSchema: () => ({ tables: [], views: [], indexes: [] }),
    ping: () => true
  });
  // `exitOn`: the targetMethod whose envelope finds the sidecar gone; every
  // envelope after it does too, as after `exited` is set.
  // `deadIds`: sidecars that have exited while a newly opened one still answers.
  const shell = { exitOn: null as string | null, exited: false, deadIds: new Set<string>() };
  const made = makeHost({}, {
    ...members,
    nativeRpc: async (dbId: string, json: string) => {
      if (shell.deadIds.has(dbId)) throw new Error(SIDECAR_EXITED_REFUSAL);
      if (shell.exited || (JSON.parse(json) as Envelope).content.targetMethod === shell.exitOn) {
        shell.exited = true;
        throw new Error(SIDECAR_EXITED_REFUSAL);
      }
      return members.nativeRpc(dbId, json);
    }
  });
  made.host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  return { ...made, nativeLog: log, txn, shell };
}

async function assertRetiredAfterExit(host: ReturnType<typeof makeExitingNativeHost>['host'], nativeLog: NativeLog) {
  assert.equal(host.hasUnsavedChanges(), false, 'nothing is left to save');
  assert.deepEqual(host.listDatabases().map(d => [d.name, d.isDirty]), [['a.db', false]]);
  const retired = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(retired.isReadOnly, true);
  assert.equal(retired.reloadRequiredReason, ENGINE_STOPPED_MESSAGE);
  const envelopes = nativeLog.envelopes.length;
  await assert.rejects(() => host.invoke('fetchSchema', []), { message: ENGINE_STOPPED_MESSAGE });
  // ⌘S reports the loss and sends nothing: no COMMIT is attempted.
  assert.deepEqual(await host.saveToDisk(), {
    success: false, reason: 'read-only', savedAs: 'a.db', message: ENGINE_STOPPED_MESSAGE
  });
  assert.equal(nativeLog.envelopes.length, envelopes);
}

test('a console run that finds the sidecar gone retires the database and says its pending edits are lost', async () => {
  const { host, nativeLog, txn, shell } = makeExitingNativeHost();
  await host.start();
  await host.openFromShellPath('/tmp/a.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  assert.equal(host.hasUnsavedChanges(), true);
  assert.equal(txn.open, true);

  shell.exitOn = 'runConsole';
  const failure = await host.invoke('runConsole', ['INSERT INTO t DEFAULT VALUES', {}]).then(
    () => null, (error: Error) => error
  );
  assert.ok(failure, 'the run must fail');
  assert.equal(failure!.message, ENGINE_STOPPED_MESSAGE);
  assert.equal((failure as { code?: string }).code, 'ERR_NATIVE_ENGINE_STOPPED');
  assert.equal((failure as { cause?: Error }).cause?.message, SIDECAR_EXITED_REFUSAL);
  await assertRetiredAfterExit(host, nativeLog);
});

test('a mutation that finds the sidecar gone retires the database through the transaction probe', async () => {
  const { host, nativeLog, shell } = makeExitingNativeHost();
  await host.start();
  await host.openFromShellPath('/tmp/a.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  assert.equal(host.hasUnsavedChanges(), true);

  shell.exited = true;
  // The mutation's own refusal already retires the database, so the caller
  // sees the loss and its remedy; the probe after it adds nothing.
  await assert.rejects(() => host.invoke('updateCell', ['t', 1, 'c', 'w', 'v', 1048576]), { message: ENGINE_STOPPED_MESSAGE });
  await assertRetiredAfterExit(host, nativeLog);
});

test('a read that finds the sidecar gone retires the database, so the page offers Reload Database', async () => {
  const { host, nativeLog, shell } = makeExitingNativeHost();
  await host.start();
  await host.openFromShellPath('/tmp/a.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  assert.equal(host.hasUnsavedChanges(), true);

  shell.exited = true;
  await assert.rejects(() => host.invoke('fetchTableData', ['t', {}]), { message: ENGINE_STOPPED_MESSAGE });
  await assertRetiredAfterExit(host, nativeLog);
});

test('a Save that finds the sidecar gone retires the database and reports the loss, not the raw refusal', async () => {
  const { host, nativeLog, shell } = makeExitingNativeHost();
  await host.start();
  await host.openFromShellPath('/tmp/a.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);

  shell.exited = true;
  // The COMMIT's failure reaches the page (which reports "Save failed: ...")
  // as the loss and its remedy, not as the shell's code.
  await assert.rejects(() => host.saveToDisk(), { message: ENGINE_STOPPED_MESSAGE });
  await assertRetiredAfterExit(host, nativeLog);
});

test('opening a database again after its sidecar stopped reopens it in place on a new sidecar', async () => {
  const { host, nativeLog, shell } = makeExitingNativeHost();
  await host.start();
  await host.openFromShellPath('/tmp/a.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);

  // Nothing has been sent since the sidecar exited: the open must find out itself.
  shell.deadIds.add(nativeLog.openedIds[0]);
  await host.openFromShellPath('/tmp/a.db');
  assert.deepEqual(nativeLog.openedIds, ['db_0', 'db_1']);
  assert.deepEqual(host.listDatabases().map(d => [d.name, d.isDirty]), [['a.db', false]]);
  const info = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(info.reloadRequiredReason, undefined);
  assert.equal(info.isReadOnly, false);
  assert.deepEqual(await host.invoke('fetchSchema', []), { tables: [], views: [], indexes: [] });
});

test('a sidecar that exits during an open\'s initializeDatabase still falls back to WebAssembly', async () => {
  const { members, log } = makeNativeBridgeMembers({
    initializeDatabase: () => ({ isReadOnly: false, storage: 'memory' }),
    fetchSchema: () => ({ tables: [], views: [], indexes: [] }),
    ping: () => true
  });
  const { host } = makeHost({
    initializeDatabase: () => ({ isReadOnly: false, storage: 'memory' }),
    fetchSchema: () => ({ tables: [], views: [], indexes: [] })
  }, {
    ...members,
    nativeRpc: async (dbId: string, json: string) => {
      if ((JSON.parse(json) as Envelope).content.targetMethod === 'initializeDatabase') {
        throw new Error('ERR_NATIVE_SIDECAR_EXITED: exited with code 1');
      }
      return members.nativeRpc(dbId, json);
    }
  });
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.start();
  await host.openFromShellPath('/tmp/init-exit.db');
  const info = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(info.engine, 'wasm');
  assert.equal(info.reloadRequiredReason, undefined);
  assert.deepEqual(log.openedIds, ['db_0']);
  assert.deepEqual(log.closedIds, ['db_0']);
});

test('a sidecar that exits during a reload\'s initializeDatabase still falls back to WebAssembly, read-only where the file is', async () => {
  const shell = { initExits: false };
  const { members, log } = makeNativeBridgeMembers({
    initializeDatabase: () => ({ isReadOnly: false, storage: 'memory' }),
    fetchSchema: () => ({ tables: [], views: [], indexes: [] }),
    ping: () => true
  });
  const { host } = makeHost({
    initializeDatabase: (args) => ({ isReadOnly: (args[1] as Record<string, unknown>)?.readOnlyMode === true, storage: 'memory' }),
    fetchSchema: () => ({ tables: [], views: [], indexes: [] })
  }, {
    ...members,
    databaseWritable: async () => false,
    nativeRpc: async (dbId: string, json: string) => {
      const method = (JSON.parse(json) as Envelope).content.targetMethod;
      if (shell.initExits && method === 'initializeDatabase') throw new Error('ERR_NATIVE_SIDECAR_EXITED: exited with code 1');
      if (dbId === 'db_0' && method === 'fetchSchema') throw new Error(FILE_CHANGED_REFUSAL);
      return members.nativeRpc(dbId, json);
    }
  });
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.start();
  await host.openFromShellPath('/tmp/reload-exit.db');
  await assert.rejects(() => host.invoke('fetchSchema', []));
  shell.initExits = true;
  await host.openFromShellPath('/tmp/reload-exit.db');
  const info = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(info.engine, 'wasm');
  assert.equal(info.reloadRequiredReason, undefined);
  assert.equal(info.isReadOnly, true);
  assert.deepEqual(log.openedIds, ['db_0', 'db_1']);
});

test('a file the shell reports as replaced at a reload\'s initializeDatabase still falls back to WebAssembly', async () => {
  const shell = { initRefused: false };
  const { members, log } = makeNativeBridgeMembers({
    initializeDatabase: () => ({ isReadOnly: false, storage: 'memory' }),
    fetchSchema: () => ({ tables: [], views: [], indexes: [] }),
    ping: () => true
  });
  const { host } = makeHost({
    initializeDatabase: () => ({ isReadOnly: false, storage: 'memory' }),
    fetchSchema: () => ({ tables: [], views: [], indexes: [] })
  }, {
    ...members,
    nativeRpc: async (dbId: string, json: string) => {
      const method = (JSON.parse(json) as Envelope).content.targetMethod;
      if (shell.initRefused && method === 'initializeDatabase') throw new Error(FILE_CHANGED_REFUSAL);
      if (dbId === 'db_0' && method === 'fetchSchema') throw new Error(FILE_CHANGED_REFUSAL);
      return members.nativeRpc(dbId, json);
    }
  });
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.start();
  await host.openFromShellPath('/tmp/reload-replaced.db');
  await assert.rejects(() => host.invoke('fetchSchema', []));
  shell.initRefused = true;
  await host.openFromShellPath('/tmp/reload-replaced.db');
  const info = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(info.engine, 'wasm');
  assert.equal(info.reloadRequiredReason, undefined);
  assert.deepEqual(log.openedIds, ['db_0', 'db_1']);
  assert.deepEqual(log.closedIds, ['db_0', 'db_1']);
  assert.deepEqual(await host.invoke('fetchSchema', []), { tables: [], views: [], indexes: [] });
});

test('a read in flight when a reload moves the database to WebAssembly leaves the reloaded database open, and a console run waits for the reload', async () => {
  // The reload of a retired database binds a fresh sidecar, finds tables only
  // the WebAssembly engine can read, and closes that sidecar to switch. A
  // read sent to it meanwhile is answered as the sidecar exiting; that
  // refusal is about the sidecar the reload replaced, not the database. A
  // console run is not sent: it was meant for the connection before.
  const refuse = () => { throw new Error('Ad hoc SQL execution is unavailable because the database is read-only'); };
  const fts = { on: false };
  const readAnswer = (sql: string) => {
    if (sql.includes("sql LIKE 'CREATE VIRTUAL TABLE%'")) return { headers: ['name'], rows: fts.on ? [['docs']] : [] };
    if (/SELECT 1 FROM main\."docs"/.test(sql)) throw new Error('no such module: fts3');
    if (/pragma_journal_mode/.test(sql)) return { headers: ['journal_mode'], rows: [['delete']] };
    return { headers: ['1'], rows: [] };
  };
  const { members } = makeNativeBridgeMembers({
    initializeDatabase: () => ({ isReadOnly: true, storage: 'memory' }),
    runQuery: refuse,
    executeReadQuery: (args: unknown[]) => readAnswer(String(args[0])),
    runConsole: () => ({ results: [], mutated: false, changes: 0, durationMs: 1 }),
    fetchSchema: () => ({ tables: [], views: [], indexes: [] }),
    ping: () => true
  }, {});
  const sent: string[] = [];
  const closed = new Set<string>();
  const closeWaiters = new Map<string, () => void>();
  const whenClosed = (dbId: string) => new Promise<void>(resolve => {
    if (closed.has(dbId)) resolve(); else closeWaiters.set(dbId, resolve);
  });
  const shell = { replaced: false, read: null as Promise<unknown> | null, console: null as Promise<unknown> | null };
  let host!: ReturnType<typeof makeHost>['host'];
  const made = makeHost({
    initializeDatabase: () => ({ isReadOnly: true, storage: 'memory' }),
    runQuery: refuse,
    executeReadQuery: () => ({ headers: ['count(*)'], rows: [[0]] }),
    fetchSchema: () => ({ tables: [], views: [], indexes: [] })
  }, {
    ...members,
    nativeRpc: async (dbId: string, json: string) => {
      if (shell.replaced) throw new Error(FILE_CHANGED_REFUSAL);
      const content = (JSON.parse(json) as Envelope).content;
      const sql = String((content.payload as unknown[])?.[0] ?? '');
      if (fts.on && content.targetMethod === 'executeReadQuery' && /pragma_journal_mode/.test(sql) && !shell.read) {
        // The reload's last module-check read: a read issued now waits its
        // turn behind it, and is in flight when the switch closes the sidecar.
        shell.read = host.invoke('fetchSchema', []).then(() => 'resolved', (error: Error) => error);
        shell.console = host.invoke('runConsole', ['SELECT 1', {}]).then(() => 'resolved', (error: Error) => error);
      }
      sent.push(content.targetMethod);
      if (fts.on && content.targetMethod === 'fetchSchema') {
        await whenClosed(dbId);
        throw new Error(SIDECAR_EXITED_REFUSAL);
      }
      return members.nativeRpc(dbId, json);
    },
    nativeClose: async (dbId: string) => {
      await members.nativeClose(dbId);
      closed.add(dbId);
      closeWaiters.get(dbId)?.();
    },
    // The switch reads the file after closing the sidecar; the call's refusal
    // is handled while that read is still out, with the database not yet
    // on its new engine.
    readDatabaseBytes: async () => {
      await shell.read;
      return new Uint8Array([1]);
    }
  });
  host = made.host;
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.start();
  await host.openFromShellPath('/tmp/a.db');
  shell.replaced = true;
  await assert.rejects(() => host.invoke('fetchSchema', []), { name: 'DatabaseFileChangedError' });
  await settle();
  shell.replaced = false;
  fts.on = true;
  await host.invoke('refreshFile', []);
  assert.ok(await shell.read instanceof Error, 'the read in flight fails');
  assert.match(String(await shell.console), /was reloaded meanwhile/);
  assert.equal(sent.includes('runConsole'), false);
  await settle();
  const after = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(after.engine, 'wasm');
  assert.equal(after.reloadRequiredReason, undefined, 'the reloaded database stays open');
  await host.invoke('fetchSchema', []);
});

// A console run the shell could not get an answer for, with the sidecar
// still there, may have written. The exact refusals are the shell's
// (src-tauri/src/native.rs): RPC_TIMEOUT abandons a request the sidecar keeps
// running; an answer over the frame comes back in band as the sidecar's frame
// refusal. Refusals made before the envelope is queued (the envelope gate,
// WRITE_BACKPRESSURE's full queue, a duplicate id) never reached the sidecar.

const RPC_TIMEOUT_REFUSAL = 'ERR_NATIVE_RPC_TIMEOUT: the sidecar did not answer within 600s; the request was abandoned';
const FRAME_DESYNC_REFUSAL = 'ERR_NATIVE_FRAME_DESYNC: the sidecar declared an impossible 4294967295-byte frame '
  + '(> 268435456); stream unrecoverable, sidecar terminated (force-killed; killed by signal Some(9))';
const FRAME_REFUSAL_MESSAGE = 'Native frame rejected: outgoing payload is 17825838 bytes and exceeds the 16777216-byte frame limit.';
const NOT_SENT_REFUSALS = [
  'ERR_NATIVE_WRITE_BACKPRESSURE: the sidecar is not draining its pipe (4 frames already queued); refusing to buffer more',
  'ERR_NATIVE_FRAME_TOO_LARGE: envelope is 16777300 bytes; the frame cap is 16777216 bytes (inclusive)',
  'ERR_NATIVE_ENVELOPE_MALFORMED: envelope is not valid JSON: EOF while parsing a value at line 1 column 0',
  'ERR_NATIVE_METHOD_UNLISTED: method "runConsole" is not in the shell\'s audited method list and is not forwarded',
  'ERR_NATIVE_DUPLICATE_MESSAGE_ID: a request with messageId "rpc_9" is already pending'
];

function makeConsoleOutcomeHost() {
  const { txn, exec, mutate } = makeTxnFake();
  const { members, log } = makeNativeBridgeMembers({
    initializeDatabase: () => { txn.open = false; return { isReadOnly: false, storage: 'memory' }; },
    runQuery: (args) => exec(args[0]),
    updateCell: () => mutate(),
    runConsole: inFrameConsole(() => { mutate(); return { results: [], mutated: true, changes: 1, durationMs: 1 }; }, txn, exec),
    fetchSchema: () => ({ tables: [], views: [], indexes: [] }),
    ping: () => true
  });
  // `next`: how the shell answers the next runConsole. `ran` lets the fake
  // sidecar run it first (its write lands in the session transaction).
  // `after`: the refusal every later envelope gets, when set.
  const shell = {
    next: null as null | { ran: boolean; answer: (messageId: string) => string },
    after: null as string | null
  };
  let refreshes = 0;
  const made = makeHost({}, {
    ...members,
    nativeRpc: async (dbId: string, json: string) => {
      if (shell.after) throw new Error(shell.after);
      const content = (JSON.parse(json) as Envelope).content;
      if (content.targetMethod === 'runConsole' && shell.next) {
        const { ran, answer } = shell.next;
        shell.next = null;
        if (ran) await members.nativeRpc(dbId, json);
        return answer(String(content.messageId));
      }
      return members.nativeRpc(dbId, json);
    }
  });
  made.host.setWebviewMethods({ refreshContent: async () => { refreshes += 1; return { success: true }; } });
  return { ...made, nativeLog: log, txn, shell, refreshes: () => refreshes };
}

const refusedBy = (refusal: string) => () => { throw new Error(refusal); };
const frameRefusalInBand = (messageId: string) => JSON.stringify({
  channel: 'rpc',
  content: {
    kind: 'response', messageId, success: false, errorMessage: FRAME_REFUSAL_MESSAGE,
    error: { name: 'NativeFrameError', message: FRAME_REFUSAL_MESSAGE, code: 'ERR_NATIVE_FRAME_TOO_LARGE' }
  }
});

for (const [label, answer, causeMessage] of [
  ['the shell abandons it (RPC_TIMEOUT)', refusedBy(RPC_TIMEOUT_REFUSAL), RPC_TIMEOUT_REFUSAL],
  ['its answer is over the frame (an in-band frame refusal)', frameRefusalInBand, FRAME_REFUSAL_MESSAGE]
] as const) {
  test(`a console run whose outcome is unknown because ${label} is kept as an unsaved change and said to be unknown`, async () => {
    const { host, nativeLog, txn, shell, refreshes } = makeConsoleOutcomeHost();
    await host.start();
    await host.openFromShellPath('/tmp/a.db');
    assert.equal(host.hasUnsavedChanges(), false);
    const refreshesBefore = refreshes();
    const sentBefore = nativeLog.envelopes.length;

    shell.next = { ran: true, answer };
    const failure = await host.invoke('runConsole', ['INSERT INTO t DEFAULT VALUES', {}]).then(
      () => null, (error: Error) => error
    );
    assert.ok(failure, 'the run must still fail');
    assert.equal((failure as { code?: string }).code, 'ERR_CONSOLE_OUTCOME_UNKNOWN');
    assert.equal((failure as { cause?: Error }).cause?.message, causeMessage);
    // True as well for a script that ended the session itself and wrote on.
    assert.equal(failure!.message, `The console run got no usable answer (${causeMessage}), so its statements may have changed the database. `
      + 'What the run did not commit or roll back itself is kept as unsaved: Save keeps it, File > Refresh discards it.');
    // The write the fake sidecar made sits in the session transaction: the
    // probe found it open, the history is walled off and the file is marked
    // unsaved, as after a mutating run, and the page was refreshed.
    assert.deepEqual(txn.mutationsInTxn, [true]);
    const sent = nativeSql({ ...nativeLog, envelopes: nativeLog.envelopes.slice(sentBefore) } as NativeLog);
    // The session BEGIN rode the run's own frame (nativeSession); the probe is
    // the one round trip after it.
    assert.deepEqual(sent, ['BEGIN'], 'only the probe after the run');
    assert.equal(txn.open, true);
    assert.equal(host.hasUnsavedChanges(), true);
    assert.deepEqual(await host.invoke('triggerUndo', []), { performed: false, reason: 'barrier', barrierDescription: 'runConsole' });
    assert.ok(refreshes() > refreshesBefore);
    const live = await host.invoke('initialize', []) as Record<string, unknown>;
    assert.equal(live.reloadRequiredReason, undefined);
    // Save commits what the session holds.
    await host.saveToDisk();
    assert.equal(txn.applied.at(-1), 'COMMIT');
    assert.equal(host.hasUnsavedChanges(), false);
  });
}

test('a console run of unknown outcome that left no transaction open leaves nothing to save', async () => {
  const { host, txn, shell } = makeConsoleOutcomeHost();
  await host.start();
  await host.openFromShellPath('/tmp/a.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  // The script committed, or rolled back, and its answer was lost.
  shell.next = { ran: true, answer: () => { txn.open = false; return refusedBy(RPC_TIMEOUT_REFUSAL)(); } };
  await assert.rejects(() => host.invoke('runConsole', ['INSERT INTO t DEFAULT VALUES; COMMIT', {}]), (error: Error) => {
    assert.equal((error as { code?: string }).code, 'ERR_CONSOLE_OUTCOME_UNKNOWN');
    assert.match(error.message, /are in the file or were rolled back\. The table now shows what the file holds\.$/);
    return true;
  });
  assert.equal(host.hasUnsavedChanges(), false);
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: false, reason: 'barrier', barrierDescription: 'runConsole' });
  assert.equal((await host.saveToDisk()).success, true);
});

for (const [label, refusal] of [
  ['the probe is abandoned too', RPC_TIMEOUT_REFUSAL],
  ['the stream desynchronised and the shell terminated the sidecar', FRAME_DESYNC_REFUSAL]
] as const) {
  test(`a console run of unknown outcome retires the database when ${label}`, async () => {
    const { host, nativeLog, shell } = makeConsoleOutcomeHost();
    await host.start();
    await host.openFromShellPath('/tmp/a.db');
    await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
    shell.next = { ran: true, answer: (messageId) => { shell.after = refusal; return refusedBy(refusal)(); } };
    const failure = await host.invoke('runConsole', ['INSERT INTO t DEFAULT VALUES', {}]).then(
      () => null, (error: Error) => error
    );
    assert.ok(failure);
    assert.equal((failure as { code?: string }).code, 'ERR_NATIVE_ENGINE_STOPPED');
    assert.equal((failure as { cause?: Error }).cause?.message, refusal);
    assert.equal(host.hasUnsavedChanges(), false);
    const retired = await host.invoke('initialize', []) as Record<string, unknown>;
    assert.equal(retired.reloadRequiredReason, failure!.message);
    const envelopes = nativeLog.envelopes.length;
    assert.deepEqual(await host.saveToDisk(), {
      success: false, reason: 'read-only', savedAs: 'a.db', message: failure!.message
    });
    assert.equal(nativeLog.envelopes.length, envelopes, 'no COMMIT is attempted');
  });
}

test('a console run the shell refused before queueing it leaves the database as it was', async () => {
  for (const refusal of NOT_SENT_REFUSALS) {
    const { host, nativeLog, txn, shell } = makeConsoleOutcomeHost();
    await host.start();
    await host.openFromShellPath('/tmp/a.db');
    shell.next = { ran: false, answer: refusedBy(refusal) };
    await assert.rejects(() => host.invoke('runConsole', ['INSERT INTO t DEFAULT VALUES', {}]), { message: refusal }, refusal);
    assert.deepEqual(txn.mutationsInTxn, [], refusal);
    assert.equal(host.hasUnsavedChanges(), false, refusal);
    const consoleAt = nativeLog.envelopes.findIndex(e => e.content.targetMethod === 'runConsole');
    assert.equal(consoleAt, -1, 'the fake never delivered it');
    const live = await host.invoke('initialize', []) as Record<string, unknown>;
    assert.equal(live.reloadRequiredReason, undefined, refusal);
  }
});

// An edit, an undo or a redo whose answer the shell lost with the sidecar
// still there may have been applied, with no history entry to say so. These
// fakes reject as Tauri rejects a command that returned Err: with the string.

function makeMutationOutcomeHost() {
  const { txn, exec, mutate } = makeTxnFake();
  const { members, log } = makeNativeBridgeMembers({
    initializeDatabase: () => { txn.open = false; return { isReadOnly: false, storage: 'memory' }; },
    runQuery: (args) => exec(args[0]),
    updateCell: (args) => {
      if (args[3] === 'duplicate') throw new Error('UNIQUE constraint failed: t.id');
      return mutate();
    },
    undoModification: () => { mutate(); return { success: true }; },
    redoModification: () => { mutate(); return { success: true }; },
    createTable: () => { mutate(); return undefined; },
    fetchSchema: () => ({ tables: [], views: [], indexes: [] }),
    ping: () => true
  });
  // `next`: how the shell answers the next envelope for `method`; `ran` lets
  // the fake sidecar apply it first. `after`: what every later envelope gets.
  const shell = {
    next: null as null | { method: string; ran: boolean; answer: (messageId: string) => string },
    after: null as string | null
  };
  let refreshes = 0;
  const made = makeHost({}, {
    ...members,
    nativeRpc: async (dbId: string, json: string) => {
      if (shell.after) throw shell.after;
      const content = (JSON.parse(json) as Envelope).content;
      if (shell.next && content.targetMethod === shell.next.method) {
        const { ran, answer } = shell.next;
        shell.next = null;
        if (ran) await members.nativeRpc(dbId, json);
        return answer(String(content.messageId));
      }
      return members.nativeRpc(dbId, json);
    }
  });
  made.host.setWebviewMethods({ refreshContent: async () => { refreshes += 1; return { success: true }; } });
  return { ...made, nativeLog: log, txn, shell, refreshes: () => refreshes };
}

const rejectedWith = (refusal: string) => (): string => { throw refusal; };
const EDIT_CELL = ['t', 1, 'c', 'v', 'o', 1048576];
const sentFor = (log: NativeLog, method: string) => log.envelopes.filter(e => e.content.targetMethod === method).length;

for (const [label, method, run, answer, causeMessage] of [
  ['an edit the shell abandoned (RPC_TIMEOUT)', 'updateCellBatch',
    (host: ReturnType<typeof makeHost>['host']) => host.invoke('updateCell', EDIT_CELL), rejectedWith(RPC_TIMEOUT_REFUSAL), RPC_TIMEOUT_REFUSAL],
  ['a table creation answered by the sidecar\'s frame refusal after it ran', 'createTable',
    (host: ReturnType<typeof makeHost>['host']) => host.invoke('createTable', ['u', [{ name: 'a', type: 'TEXT' }], {}]), frameRefusalInBand, FRAME_REFUSAL_MESSAGE]
] as const) {
  test(`${label} is kept as an unsaved change of unknown outcome`, async () => {
    const { host, txn, shell, refreshes } = makeMutationOutcomeHost();
    await host.start();
    await host.openFromShellPath('/tmp/a.db');
    const refreshesBefore = refreshes();
    shell.next = { method, ran: true, answer };
    const failure = await run(host).then(() => null, (error: Error) => error);
    assert.ok(failure, 'the change must still fail');
    assert.equal((failure as { code?: string }).code, 'ERR_MUTATION_OUTCOME_UNKNOWN');
    assert.equal((failure as { cause?: Error }).cause?.message, causeMessage);
    assert.match(failure!.message, /^The change got no usable answer .* Save keeps it, File > Refresh discards it\.$/);
    assert.deepEqual(txn.mutationsInTxn, [true], 'the fake sidecar applied it inside the session');
    assert.equal(txn.open, true);
    assert.equal(host.hasUnsavedChanges(), true);
    assert.deepEqual(await host.invoke('triggerUndo', []), { performed: false, reason: 'barrier', barrierDescription: method });
    assert.ok(refreshes() > refreshesBefore);
    assert.equal((await host.invoke('initialize', []) as Record<string, unknown>).reloadRequiredReason, undefined);
    await host.saveToDisk();
    assert.equal(txn.applied.at(-1), 'COMMIT');
  });
}

// What the page goes by when the dialog is gone (unsaved-notice.js showChangeFailed).
test('every change the page asks for in a dialog says by its code that its answer was lost', async () => {
  const lost: Record<string, unknown> = {};
  for (const [method, args] of [
    ['insertRow', ['t', { c: 1 }]], ['deleteRows', ['t', [1]]], ['deleteColumns', ['t', ['c']]], ['createTable', ['u', [{ name: 'a', type: 'TEXT' }], {}]],
    ['addColumn', ['t', 'd', 'TEXT', null]], ['createView', ['w', 'SELECT 1']], ['editView', ['w', 'SELECT 2', {}]]
  ] as Array<[string, unknown[]]>) {
    const { host, shell } = makeMutationOutcomeHost();
    await host.start();
    await host.openFromShellPath('/tmp/a.db');
    shell.next = { method: method === 'insertRow' ? 'insertRowWithHistory' : method, ran: false, answer: rejectedWith(RPC_TIMEOUT_REFUSAL) };
    const failure = await host.invoke(method, args).then(() => null, (error: Error) => error);
    lost[method] = [(failure as { code?: string } | null)?.code, host.hasUnsavedChanges()];
  }
  assert.deepEqual(lost, Object.fromEntries(Object.keys(lost).map(method => [method, ['ERR_MUTATION_OUTCOME_UNKNOWN', true]])));
});

test('an undo whose answer was lost leaves its entry on neither side of the history', async () => {
  const { host, nativeLog, shell } = makeMutationOutcomeHost();
  await host.start();
  await host.openFromShellPath('/tmp/a.db');
  await host.invoke('updateCell', EDIT_CELL);
  // A cell edit's undo is its engine-history handle's.
  shell.next = { method: 'undoHistoryEntry', ran: true, answer: rejectedWith(RPC_TIMEOUT_REFUSAL) };
  const failure = await host.invoke('triggerUndo', []).then(() => null, (error: Error) => error);
  assert.equal((failure as { code?: string } | null)?.code, 'ERR_MUTATION_OUTCOME_UNKNOWN');
  assert.match(failure!.message, /^The undo got no usable answer/);
  // Neither replayed again: the undo may already have happened.
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: false, reason: 'barrier', barrierDescription: 'undoHistoryEntry' });
  assert.deepEqual(await host.invoke('triggerRedo', []), { performed: false, reason: 'empty' });
  assert.equal(sentFor(nativeLog, 'undoHistoryEntry'), 1);
  assert.equal(sentFor(nativeLog, 'redoHistoryEntry'), 0);
  assert.equal(host.hasUnsavedChanges(), true);
});

test('a redo whose answer was lost leaves its entry on neither side of the history', async () => {
  const { host, nativeLog, shell } = makeMutationOutcomeHost();
  await host.start();
  await host.openFromShellPath('/tmp/a.db');
  await host.invoke('updateCell', EDIT_CELL);
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: true });
  shell.next = { method: 'redoHistoryEntry', ran: true, answer: rejectedWith(RPC_TIMEOUT_REFUSAL) };
  const failure = await host.invoke('triggerRedo', []).then(() => null, (error: Error) => error);
  assert.equal((failure as { code?: string } | null)?.code, 'ERR_MUTATION_OUTCOME_UNKNOWN');
  assert.match(failure!.message, /^The redo got no usable answer/);
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: false, reason: 'barrier', barrierDescription: 'redoHistoryEntry' });
  assert.deepEqual(await host.invoke('triggerRedo', []), { performed: false, reason: 'empty' });
  assert.equal(sentFor(nativeLog, 'undoHistoryEntry'), 1);
  assert.equal(sentFor(nativeLog, 'redoHistoryEntry'), 1);
  assert.equal(host.hasUnsavedChanges(), true);
});

test('an edit of unknown outcome retires the database when the probe after it gets no answer', async () => {
  const { host, nativeLog, shell } = makeMutationOutcomeHost();
  await host.start();
  await host.openFromShellPath('/tmp/a.db');
  shell.next = {
    method: 'updateCellBatch', ran: true,
    answer: () => { shell.after = RPC_TIMEOUT_REFUSAL; throw RPC_TIMEOUT_REFUSAL; }
  };
  const failure = await host.invoke('updateCell', EDIT_CELL).then(() => null, (error: Error) => error);
  assert.equal((failure as { code?: string } | null)?.code, 'ERR_NATIVE_ENGINE_STOPPED');
  assert.equal((failure as { cause?: Error }).cause?.message, RPC_TIMEOUT_REFUSAL);
  assert.equal(host.hasUnsavedChanges(), false);
  assert.equal((await host.invoke('initialize', []) as Record<string, unknown>).reloadRequiredReason, failure!.message);
  const envelopes = nativeLog.envelopes.length;
  assert.deepEqual(await host.saveToDisk(), { success: false, reason: 'read-only', savedAs: 'a.db', message: failure!.message });
  assert.equal(nativeLog.envelopes.length, envelopes, 'no COMMIT is attempted');
});

test('an edit refused before it was queued, or by the worker, keeps its known outcome', async () => {
  for (const [refusal, ran] of [
    ...NOT_SENT_REFUSALS.map(text => [text, false] as const),
    ['UNIQUE constraint failed: t.id', true] as const
  ]) {
    const { host, txn, shell } = makeMutationOutcomeHost();
    await host.start();
    await host.openFromShellPath('/tmp/a.db');
    if (ran) {
      await assert.rejects(() => host.invoke('updateCell', ['t', 1, 'c', 'duplicate', 'o', 1048576]), { message: refusal });
    } else {
      shell.next = { method: 'updateCellBatch', ran: false, answer: rejectedWith(refusal) };
      await assert.rejects(() => host.invoke('updateCell', EDIT_CELL), { message: refusal }, refusal);
    }
    assert.deepEqual(txn.mutationsInTxn, [], refusal);
    assert.equal(host.hasUnsavedChanges(), false, refusal);
    assert.deepEqual(await host.invoke('triggerUndo', []), { performed: false, reason: 'empty' }, refusal);
    assert.equal((await host.invoke('initialize', []) as Record<string, unknown>).reloadRequiredReason, undefined, refusal);
  }
});

test('a console run the worker refuses in band leaves its database open, edits pending', async () => {
  const { host } = makeExitingNativeHost();
  await host.start();
  await host.openFromShellPath('/tmp/a.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  await assert.rejects(() => host.invoke('runConsole', ['SELECT 1', { params: 'bad' }]), {
    message: 'Console parameters must be a JSON array.'
  });
  assert.equal(host.hasUnsavedChanges(), true);
  const live = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(live.reloadRequiredReason, undefined);
  await host.invoke('fetchSchema', []);
});

const FILE_CHANGED_REFUSAL = 'ERR_NATIVE_FILE_CHANGED: the database file at the bound path is not the file this '
  + 'sidecar opened (device/inode differ): replaced, moved, or deleted outside SQLite Explorer';
const FILE_UNREACHABLE_MESSAGE = 'SQLite Explorer could not look at "a.db" (Operation timed out (os error 60)), so this was not done. '
  + 'Unsaved changes are kept: try again when the file can be reached.';
const FILE_CHANGED_MESSAGE = 'The database file was replaced, moved, deleted, or became unavailable outside SQLite Explorer. '
  + 'Use Reload Database to open the current file. The previous undo/redo history has been invalidated.';

/**
 * A native host whose shell can be told to refuse every envelope as
 * file-changed (`shell.replaced = true`, or one sidecar's by its id), or not to send those `shell.unreachable`
 * picks since it cannot look at the file, plus a readDatabaseBytes the test can fail, so both reload lanes can be
 * driven.
 */
function makeReplaceableNativeHost(nativeOpts: { available?: boolean; openError?: string } = {}) {
  const { txn, exec } = makeTxnFake();
  const { members, log } = makeNativeBridgeMembers({
    initializeDatabase: () => { txn.open = false; return { isReadOnly: false, storage: 'memory' }; },
    runQuery: (args) => exec(args[0]),
    updateCell: () => 1,
    undoModification: () => ({ success: true }),
    fetchSchema: () => ({ tables: [], views: [], indexes: [] }),
    ping: () => true
  }, nativeOpts);
  const shell: { replaced: boolean | string; failRead: boolean; unreachable: ((method: string, sql: unknown) => boolean) | null } =
    { replaced: false, failRead: false, unreachable: null };
  const refuse = (dbId: string, json: string) => {
    if (shell.replaced === true || shell.replaced === dbId) throw new Error(FILE_CHANGED_REFUSAL);
    const { targetMethod, payload } = (JSON.parse(json) as Envelope).content;
    if (shell.unreachable?.(targetMethod, (payload as unknown[] | undefined)?.[0])) {
      throw new Error(`ERR_NATIVE_FILE_UNREACHABLE: ${FILE_UNREACHABLE_MESSAGE}`);
    }
  };
  const reads: unknown[][] = [];
  const refreshes: Array<Record<string, unknown>> = [];
  const made = makeHost({}, {
    ...members,
    nativeRpc: async (dbId: string, json: string) => {
      refuse(dbId, json);
      return members.nativeRpc(dbId, json);
    },
    // The page route, refused alike; otherwise the sidecar's JSON answer.
    nativeReadPage: async (dbId: string, json: string) => {
      refuse(dbId, json);
      return new TextEncoder().encode(await members.nativeRpc(dbId, json));
    },
    readDatabaseBytes: async (...args: unknown[]) => {
      reads.push(args);
      if (shell.failRead) throw new Error('EACCES: permission denied');
      return new Uint8Array([1, 2, 3]);
    }
  });
  made.host.setWebviewMethods({
    refreshContent: async (_name: unknown, result: unknown) => {
      refreshes.push(result as Record<string, unknown>);
      return { success: true };
    }
  });
  return { ...made, nativeLog: log, txn, shell, reads, refreshes };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

test('the shell\'s ERR_NATIVE_FILE_CHANGED refusal retires the database: typed error, history discarded, sidecar closed, every engine call answers the reason', async () => {
  const { host, nativeLog, txn, shell, refreshes } = makeReplaceableNativeHost();
  await host.start();
  await host.openFromShellPath('/tmp/a.db');
  const [firstId] = nativeLog.openedIds;
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);   // dirty, session txn open
  assert.equal(host.hasUnsavedChanges(), true);
  assert.equal(txn.open, true);
  const before = await host.invoke('initialize', []) as Record<string, unknown>;

  // The file is replaced underneath the sidecar; the NEXT operation is refused
  // by the shell. A mutation, so the failure also crosses the txn-reconcile
  // path — which must not fire another envelope at the dead sidecar.
  shell.replaced = true;
  const envelopesBefore = nativeLog.envelopes.length;
  const failure = await host.invoke('updateCell', ['t', 1, 'c', 'w', 'v', 1048576]).then(
    () => null, (error: Error) => error
  );
  assert.ok(failure, 'the mutation must fail');
  assert.equal(failure!.name, 'DatabaseFileChangedError');
  assert.equal((failure as { code?: string }).code, 'SQLITE_EXPLORER_DATABASE_FILE_CHANGED');
  assert.equal(failure!.message, FILE_CHANGED_MESSAGE);
  assert.equal((failure as { cause?: Error }).cause?.message, FILE_CHANGED_REFUSAL);
  await settle();

  // Retired: the sidecar is closed (its descriptor pointed at the orphaned
  // inode), the history is gone, the generation advanced, the page was told.
  assert.deepEqual(nativeLog.closedIds, [firstId]);
  assert.equal(host.hasUnsavedChanges(), false);
  assert.deepEqual(host.listDatabases().map(d => [d.name, d.isDirty]), [['a.db', false]]);
  const retired = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(retired.connected, true);
  assert.equal(retired.isReadOnly, true);
  assert.equal(retired.reloadRequiredReason, FILE_CHANGED_MESSAGE);
  assert.ok((retired.connectionGeneration as number) > (before.connectionGeneration as number));
  const pushed = refreshes.at(-1)!;
  assert.equal(pushed.reloadRequiredReason, FILE_CHANGED_MESSAGE);
  assert.equal(pushed.isReadOnly, true);
  assert.equal(pushed.connected, true);

  // Every engine-bound method answers the reason, and nothing more reaches the
  // bridge — the reconcile probe included (exactly the refused envelope's
  // worth of traffic happened, and that never reached the fake's handlers).
  const envelopesAfter = nativeLog.envelopes.length;
  assert.equal(envelopesAfter, envelopesBefore);
  for (const [method, args] of [
    ['updateCell', ['t', 1, 'c', 'x', 'w', 1048576]],
    ['fetchSchema', []],
    ['runConsole', ['SELECT 1', {}]],
    ['exportDb', ['a.db']],
    ['triggerUndo', []],
    ['setPragma', ['journal_mode', 'wal']]
  ] as Array<[string, unknown[]]>) {
    await assert.rejects(() => host.invoke(method, args), { name: 'DatabaseFileChangedError' }, method);
  }
  assert.equal(nativeLog.envelopes.length, envelopesAfter);
  // ⌘S names the reason and the remedy, never "Saved".
  assert.deepEqual(await host.saveToDisk(), {
    success: false, reason: 'read-only', savedAs: 'a.db', message: FILE_CHANGED_MESSAGE
  });
  // Settings and other host-only methods still answer.
  assert.equal(typeof await host.invoke('getExtensionSettings', []), 'object');
});

test('while the file cannot be looked at every call says so and the unsaved changes stay; Save writes them once it can', async () => {
  const { host, nativeLog, txn, shell } = makeReplaceableNativeHost();
  await host.start();
  await host.openFromShellPath('/tmp/a.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  const sent = nativeLog.envelopes.length;
  const said = { message: FILE_UNREACHABLE_MESSAGE };
  shell.unreachable = () => true;
  for (const [method, args] of [
    // Changes and a run first: a lost answer of theirs is one that may have run.
    ['updateCell', ['t', 1, 'c', 'w', 'v', 1048576]],
    ['runConsole', ['UPDATE t SET c = 1', {}]],
    ['triggerUndo', []],
    ['fetchSchema', []],
    ['fetchTableData', ['t', { columns: ['c'], limit: 5, offset: 0 }]],
    ['refreshFile', []]
  ] as Array<[string, unknown[]]>) {
    await assert.rejects(() => host.invoke(method, args), said, method);
  }
  await assert.rejects(() => host.saveToDisk(), said);
  await settle();
  assert.equal(nativeLog.envelopes.length, sent, 'none reached the sidecar');
  assert.deepEqual([nativeLog.closedIds, txn.open, host.hasUnsavedChanges()], [[], true, true]);
  const live = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.deepEqual([live.reloadRequiredReason, live.isReadOnly], [undefined, false]);

  shell.unreachable = null;
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: true }, 'the refused undo is still there to make');
  await host.invoke('updateCell', ['t', 1, 'c', 'w', 'o', 1048576]);
  assert.equal((await host.saveToDisk()).success, true);
  assert.equal(txn.applied.at(-1), 'COMMIT');
  assert.equal(host.hasUnsavedChanges(), false);
  assert.equal(nativeLog.openedIds.length, 1, 'on the sidecar it was opened with');
});

test('a Refresh From Disk that cannot look at the file leaves the database as it is, or beside Reload Database once its changes are discarded', async () => {
  const nativeOpts: { openError?: string } = {};
  const { host, nativeLog, txn, shell } = makeReplaceableNativeHost(nativeOpts);
  await host.start();
  await host.openFromShellPath('/tmp/a.db');
  shell.unreachable = method => method === 'initializeDatabase';
  await assert.rejects(host.refreshFromDisk(), { message: FILE_UNREACHABLE_MESSAGE });
  assert.deepEqual([nativeLog.closedIds, host.listDatabases().map(d => d.engine)], [[], ['native']]);
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);

  // The ROLLBACK went through, and the file was gone from reach right after it.
  nativeOpts.openError = 'ERR_NATIVE_PATH_NOT_ALLOWED: cannot resolve /tmp/a.db';
  shell.failRead = true;
  await assert.rejects(host.refreshFromDisk(), { message: 'EACCES: permission denied' });
  assert.deepEqual([txn.open, host.hasUnsavedChanges(), host.listDatabases().length], [false, false, 1]);
  assert.match(String((await host.invoke('initialize', []) as Record<string, unknown>).reloadRequiredReason), /EACCES/);
  nativeOpts.openError = undefined;
  shell.unreachable = null;
  await host.refreshFromDisk();
  await host.invoke('fetchSchema', []);
});

test('Reload of a retired database reopens the same file in place: a fresh sidecar, the same entry, clean history, no transaction', async () => {
  const { host, nativeLog, txn, shell } = makeReplaceableNativeHost();
  await host.start();
  await host.openFromShellPath('/tmp/a.db');
  const dbId = host.activeDatabaseId();
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
  shell.replaced = true;
  await assert.rejects(() => host.invoke('fetchSchema', []), { name: 'DatabaseFileChangedError' });
  await settle();

  // The replacement settled; the user clicks Reload Database (sidebar.js
  // reloadFromDisk → backendApi.refreshFile).
  shell.replaced = false;
  const reloaded = await host.invoke('refreshFile', []) as Record<string, unknown>;
  assert.deepEqual(reloaded, {
    connected: true, filename: 'a.db', readOnly: false,
    connectionGeneration: reloaded.connectionGeneration
  });
  assert.equal(nativeLog.openedIds.length, 2, 'a NEW sidecar, through nativeOpen (the allowlist and OpenFiles gates)');
  assert.deepEqual(nativeLog.opens.at(-1), { path: '/tmp/a.db', readOnly: false });
  assert.equal(host.activeDatabaseId(), dbId, 'the same entry');
  assert.equal(host.listDatabases().length, 1);
  const init = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(init.reloadRequiredReason, undefined);
  assert.equal(init.isReadOnly, false);
  assert.equal(init.engine, 'native');
  assert.equal(host.hasUnsavedChanges(), false);
  assert.equal(txn.open, false);
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: false, reason: 'empty' });

  // …and it is a working database again: edits, undo, save on the new sidecar.
  await host.invoke('updateCell', ['t', 1, 'c', 'x', 'v', 1048576]);
  assert.equal(host.hasUnsavedChanges(), true);
  assert.equal(txn.open, true);
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: true });
  assert.equal((await host.saveToDisk()).success, true);
  assert.deepEqual(nativeLog.envelopeIds.slice(-3).every(id => id === nativeLog.openedIds[1]), true,
    'every envelope after the reload is addressed to the NEW sidecar');
});

for (const unsaved of [false, true]) {
  test(`Refresh From Disk opens a file that replaced the open one (${unsaved ? 'unsaved changes, discarded' : 'nothing unsaved'})`, async () => {
    const nativeOpts: { openError?: string } = {};
    const { host, nativeLog, txn, shell } = makeReplaceableNativeHost(nativeOpts);
    await host.start();
    await host.openFromShellPath('/tmp/a.db');
    const dbId = host.activeDatabaseId();
    if (unsaved) await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
    // Nothing was read since: Refresh is the first to find out.
    shell.replaced = nativeLog.openedIds[0];
    await host.refreshFromDisk();
    assert.deepEqual(host.listDatabases().map(d => [d.dbId, d.name, d.engine, d.isDirty]), [[dbId, 'a.db', 'native', false]]);
    assert.deepEqual([nativeLog.openedIds.length, nativeLog.closedIds.length, txn.open], [2, 1, false]);
    assert.equal((await host.invoke('initialize', []) as Record<string, unknown>).reloadRequiredReason, undefined);
    await host.invoke('fetchSchema', []);

    // A file that cannot be opened leaves the database there to reload.
    shell.replaced = nativeLog.openedIds[1];
    nativeOpts.openError = 'ERR_NATIVE_PATH_NOT_ALLOWED: cannot resolve /tmp/a.db';
    shell.failRead = true;
    await assert.rejects(host.refreshFromDisk(), { message: 'EACCES: permission denied' });
    assert.deepEqual(host.listDatabases().map(d => d.name), ['a.db']);
    assert.match(String((await host.invoke('initialize', []) as Record<string, unknown>).reloadRequiredReason), /EACCES/);
    nativeOpts.openError = undefined;
    await host.refreshFromDisk();
    await host.invoke('fetchSchema', []);
  });
}

for (const during of ['the open of its engine', 'the engine\'s first call']) {
  test(`a database closed while it is reloaded, in ${during}, leaves no engine behind`, async () => {
    const { host, nativeLog, shell, bridge, workers, reads } = makeReplaceableNativeHost();
    await host.start();
    await host.openFromShellPath('/tmp/a.db');
    const dbId = host.activeDatabaseId()!;
    await host.openFromShellPath('/tmp/b.db');
    await host.setActiveDb(dbId);
    shell.replaced = nativeLog.openedIds[0];
    await assert.rejects(() => host.invoke('fetchSchema', []), { name: 'DatabaseFileChangedError' });
    await settle();
    const native = bridge as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const held = createDeferred<void>();
    const method = during === 'the open of its engine' ? 'nativeOpen' : 'nativeRpc';
    const real = native[method];
    native[method] = async (...args) => {
      if (method === 'nativeOpen' || (args[0] === nativeLog.openedIds[2] && String(args[1]).includes('initializeDatabase'))) await held.promise;
      return real(...args);
    };
    const [booted, read] = [workers.length, reads.length];
    const reload = host.invoke('refreshFile', []).then(() => 'reloaded', (error: Error) => error.message);
    await settle();
    await host.closeDatabase(dbId);
    held.resolve();
    assert.match(await reload, /"a\.db" (is|was) closed/);
    assert.deepEqual(host.listDatabases().map(d => d.name), ['b.db']);
    assert.deepEqual(nativeLog.openedIds.filter(id => !nativeLog.closedIds.includes(id)), [nativeLog.openedIds[1]]);
    assert.deepEqual([workers.length - booted, reads.length - read], [0, 0], 'nor the file in a worker of its own');
  });
}

for (const first of ['the open', 'the reload']) {
  test(`a replaced file opened again and reloaded at once, ${first} first, keeps its tab and one engine`, async () => {
    const { host, nativeLog, shell, bridge } = makeReplaceableNativeHost();
    await host.start();
    await host.openFromShellPath('/tmp/a.db');
    const dbId = host.activeDatabaseId();
    shell.replaced = nativeLog.openedIds[0];
    await assert.rejects(() => host.invoke('fetchSchema', []), { name: 'DatabaseFileChangedError' });
    await settle();
    const native = bridge as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const held = createDeferred<void>();
    const { nativeOpen } = native;
    native.nativeOpen = async (...args) => { await held.promise; return nativeOpen(...args); };
    const asked = [() => host.openFromShellPath('/tmp/a.db'), () => host.refreshFromDisk()];
    if (first === 'the reload') asked.reverse();
    const answers: Promise<unknown>[] = [];
    for (const ask of asked) {
      answers.push(ask());
      await settle();
    }
    held.resolve();
    await Promise.all(answers);
    assert.deepEqual(host.listDatabases().map(d => [d.dbId, d.name]), [[dbId, 'a.db']]);
    assert.equal(nativeLog.openedIds.length - nativeLog.closedIds.length, 1);
    assert.equal((await host.invoke('initialize', []) as Record<string, unknown>).reloadRequiredReason, undefined);
    await host.invoke('fetchSchema', []);
  });
}

test('a failed reopen keeps the database retired with the NEW reason; a later Reload can still succeed (and may land on WASM)', async () => {
  const nativeOpts: { available?: boolean; openError?: string } = {};
  const { host, nativeLog, shell, reads } = makeReplaceableNativeHost(nativeOpts);
  await host.start();
  await host.openFromShellPath('/tmp/a.db');
  shell.replaced = true;
  await assert.rejects(() => host.invoke('fetchSchema', []), { name: 'DatabaseFileChangedError' });
  await settle();
  shell.replaced = false;

  // The file is gone for now: the native bind fails, the WASM read fails.
  nativeOpts.openError = 'ERR_NATIVE_PATH_NOT_ALLOWED: cannot resolve /tmp/a.db';
  shell.failRead = true;
  await assert.rejects(() => host.invoke('refreshFile', []), /EACCES/);
  assert.deepEqual(reads.map(r => r[0]), ['/tmp/a.db']);
  const stillRetired = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.match(String(stillRetired.reloadRequiredReason), /EACCES/);
  assert.equal(stillRetired.isReadOnly, true);
  assert.equal(host.listDatabases().length, 1, 'the tab stays');
  await assert.rejects(() => host.invoke('fetchSchema', []), /EACCES/);
  assert.equal(nativeLog.openedIds.length, 1, 'no sidecar was bound');

  // The file is back but the native bind still fails: the reload falls back to
  // the WASM lane, exactly like a first open would.
  shell.failRead = false;
  const reloaded = await host.invoke('refreshFile', []) as Record<string, unknown>;
  assert.equal(reloaded.connected, true);
  assert.equal(reloaded.reloadRequiredReason, undefined);
  const init = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(init.engine, 'wasm');
  assert.equal(init.reloadRequiredReason, undefined);
  assert.equal(host.listDatabases().length, 1);
});

test('opening a retired database\'s path again reopens it in place instead of switching to its error state or adding a second entry', async () => {
  const { host, nativeLog, shell } = makeReplaceableNativeHost();
  await host.start();
  await host.openFromShellPath('/tmp/a.db');
  const dbId = host.activeDatabaseId();
  shell.replaced = true;
  await assert.rejects(() => host.invoke('fetchSchema', []), { name: 'DatabaseFileChangedError' });
  await settle();
  shell.replaced = false;

  assert.equal(await host.openFromShellPath('/tmp/a.db'), true);
  assert.equal(host.listDatabases().length, 1);
  assert.equal(host.activeDatabaseId(), dbId);
  assert.equal(nativeLog.openedIds.length, 2);
  const init = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(init.reloadRequiredReason, undefined);
  assert.equal(init.engine, 'native');
});

test('retirement is per database: the other open databases keep serving, and closing a retired tab is clean', async () => {
  const { host, nativeLog, shell } = makeReplaceableNativeHost();
  await host.start();
  await host.openFromShellPath('/tmp/a.db');
  const dbA = host.activeDatabaseId()!;
  await host.openFromShellPath('/tmp/b.db');
  const dbB = host.activeDatabaseId()!;
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);   // B is dirty

  // Only A's shell refusals: the fake refuses everything, so scope it by
  // activating A first and restoring afterwards.
  await host.setActiveDb(dbA);
  shell.replaced = true;
  await assert.rejects(() => host.invoke('fetchSchema', []), { name: 'DatabaseFileChangedError' });
  shell.replaced = false;
  await settle();
  assert.deepEqual(nativeLog.closedIds, [nativeLog.openedIds[0]]);

  await host.setActiveDb(dbB);
  assert.equal(host.hasUnsavedChanges(), true, 'B\'s pending edit survived A\'s retirement');
  assert.deepEqual(await host.invoke('fetchSchema', []), { tables: [], views: [], indexes: [] });
  const initB = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(initB.reloadRequiredReason, undefined);

  // Closing the retired tab: nothing to close on the shell (already closed),
  // no double close, B stays.
  assert.equal(await host.closeDatabase(dbA), true);
  assert.deepEqual(nativeLog.closedIds, [nativeLog.openedIds[0]]);
  assert.deepEqual(host.listDatabases().map(d => d.name), ['b.db']);
});

test('a WASM save the shell refuses as stale (ERR_FILE_CHANGED) surfaces the sentence and leaves the edits pending and the connection live', async () => {
  const refusal = 'ERR_FILE_CHANGED: The database file changed on disk since it was opened or last saved. '
    + 'Your unsaved changes remain available. Use File > Export Database to save them to a different file, '
    + 'then File > Refresh From Disk to open the current file without them.';
  let stale = true;
  let writes = 0;
  const { host } = makeHost(
    { updateCell: () => 1, exportDatabase: () => new Uint8Array([9]) },
    { saveDatabase: async () => { if (stale) throw new Error(refusal); writes += 1; } }
  );
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/w.db');                     // WASM (no native bridge)
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);

  await assert.rejects(() => host.saveToDisk(), (error: Error) => {
    assert.equal(error.message, refusal.slice('ERR_FILE_CHANGED: '.length));
    return true;
  });
  // Nothing was lost and nothing was retired: the image predates another
  // writer's changes, so the WRITE was refused — the connection is fine.
  assert.equal(host.hasUnsavedChanges(), true);
  const init = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(init.reloadRequiredReason, undefined);
  assert.equal(init.isReadOnly, false);
  assert.deepEqual(host.listDatabases().map(d => [d.name, d.isDirty]), [['w.db', true]]);

  // After the user reloads (or the file settles), the same save goes through.
  stale = false;
  assert.deepEqual(await host.saveToDisk(), { success: true, savedAs: 'w.db' });
  assert.equal(writes, 1);
  assert.equal(host.hasUnsavedChanges(), false);
});

test('a WASM save refused while another program writes the file is told in words and keeps the edits', async () => {
  const refusal = 'ERR_DATABASE_LOCKED: Another program is writing "w.db" or keeps it locked, so it was not saved: '
    + 'what that program writes would be lost. Your unsaved changes remain available: save again once it has '
    + 'finished, or use File > Export Database to save them to a different file.';
  let locked = true;
  const { host } = makeHost(
    { updateCell: () => 1, exportDatabase: () => new Uint8Array([9]) },
    { saveDatabase: async () => { if (locked) throw new Error(refusal); } }
  );
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/w.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);

  await assert.rejects(() => host.saveToDisk(), { message: refusal.slice('ERR_DATABASE_LOCKED: '.length) });
  assert.equal(host.hasUnsavedChanges(), true);
  locked = false;
  assert.deepEqual(await host.saveToDisk(), { success: true, savedAs: 'w.db' });
  assert.equal(host.hasUnsavedChanges(), false);
});

test('a WASM save whose file the shell could not look at is told in words and keeps the edits', async () => {
  for (const code of ['ERR_FILE_UNCHECKED', 'ERR_FILE_UNRESOLVABLE']) {
    const sentence = 'SQLite Explorer could not look at "w.db" (Permission denied), so it cannot check that the file is '
      + 'unchanged before writing over it. Your unsaved changes remain available: use File > Export Database to save '
      + 'them to a different file.';
    const { host } = makeHost(
      { updateCell: () => 1, exportDatabase: () => new Uint8Array([9]) },
      { saveDatabase: async () => { throw new Error(`${code}: ${sentence}`); } }
    );
    await host.start();
    host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
    await host.openFromShellPath('/tmp/w.db');
    await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
    await assert.rejects(() => host.saveToDisk(), { message: sentence });
    assert.equal(host.hasUnsavedChanges(), true);
  }
});

test('the reload-required reason is per-database UI state', () => {
  assert.equal(PER_DB_STATE_FIELDS.includes('reloadRequiredReason'), true,
    'a retired database\'s Reload prompt must not follow the user to another tab');
  assert.equal(GLOBAL_STATE_FIELDS.includes('reloadRequiredReason'), false);
  assert.equal(TRANSIENT_STATE_FIELDS.includes('reloadRequiredReason'), false);
});

test('stored-cell download preserves UTF-16 bytes and closes its snapshot before the save dialog', async () => {
  const bytes = new Uint8Array([0x41, 0, 0xa9, 3, 0, 0]);
  let closed = false;
  let downloaded: Uint8Array | undefined;
  const { host } = makeHost({
    openCellReadSession: ([target]) => {
      assert.deepEqual(target, { table: 't', rowId: 0, column: 'generated' });
      return { sessionId: 'raw', metadata: { storageClass: 'text', textEncoding: 'utf-16le', byteLength: bytes.length } };
    },
    readCellChunk: ([id, offset]) => {
      assert.equal(id, 'raw');
      assert.equal(offset, 0);
      return { byteOffset: 0, bytes, done: true };
    },
    closeCellReadSession: ([id]) => { assert.equal(id, 'raw'); closed = true; }
  }, {
    saveFileAs: async (name: string, data: Uint8Array) => {
      assert.equal(closed, true, 'the dialog must not hold a SQLite read lock');
      assert.equal(name, 't_generated.txt');
      downloaded = data;
      return '/tmp/exact.txt';
    }
  });
  await host.start();
  const result = await host.invoke('openCellEditor', [{ table: 't' }, 0, 'generated', {}, { download: true, type: { ext: 'txt' } }]);
  assert.deepEqual(result, { success: true, savedAs: 'exact.txt', mode: 'download' });
  assert.deepEqual(downloaded, bytes);
});

test('stored-cell download reads a large value in the largest chunks the worker answers', async () => {
  const bytes = Uint8Array.from({ length: 2 * MAX_CELL_READ_CHUNK_BYTES + 12345 }, (_, index) => (index * 31 + (index >>> 9)) & 255);
  const asked: unknown[] = [];
  let downloaded: Uint8Array | undefined;
  const { host } = makeHost({
    openCellReadSession: () => ({ sessionId: 'raw', metadata: { storageClass: 'blob', byteLength: bytes.length } }),
    readCellChunk: ([, offset, wanted]: any) => {
      asked.push([offset, wanted]);
      validateCellReadWindow(offset, wanted);
      return { byteOffset: offset, bytes: bytes.slice(offset, offset + wanted), done: offset + wanted >= bytes.length };
    },
    closeCellReadSession: () => {}
  }, { saveFileAs: async (_name: string, data: Uint8Array) => { downloaded = data; return '/tmp/large.bin'; } });
  await host.start();
  await host.invoke('openCellEditor', [{ table: 't' }, 1, 'value', {}, { download: true }]);
  assert.deepEqual(asked, [[0, MAX_CELL_READ_CHUNK_BYTES], [MAX_CELL_READ_CHUNK_BYTES, MAX_CELL_READ_CHUNK_BYTES], [2 * MAX_CELL_READ_CHUNK_BYTES, 12345]]);
  assert.ok(Buffer.from(downloaded!).equals(Buffer.from(bytes)));
});

for (const failure of ['oversized', 'truncated', 'offset', 'read', 'close']) {
  test(`stored-cell download refuses ${failure} reads without opening a save dialog`, async () => {
    let closes = 0, dialogs = 0;
    const { host } = makeHost({
      openCellReadSession: () => ({ sessionId: 'raw', metadata: { storageClass: 'blob', byteLength: failure === 'oversized' ? 512 * 1024 * 1024 + 1 : 4 } }),
      readCellChunk: () => {
        if (failure === 'read') throw new Error('snapshot expired');
        return { byteOffset: failure === 'offset' ? 1 : 0, bytes: new Uint8Array(failure === 'truncated' ? 2 : 4), done: true };
      },
      closeCellReadSession: () => { closes++; if (failure === 'close') throw new Error('snapshot close failed'); }
    }, { saveFileAs: async () => { dialogs++; return '/tmp/wrong.bin'; } });
    await host.start();
    await assert.rejects(host.invoke('openCellEditor', [{ table: 't' }, 1, 'value', {}, { download: true }]), /limit|incomplete|invalid|expired|close failed/i);
    assert.equal(closes, 1);
    assert.equal(dialogs, 0);
  });
}

test('empty stored-cell download and cancelled dialog produce an honest cancellation', async () => {
  let reads = 0, closes = 0;
  const { host } = makeHost({
    openCellReadSession: () => ({ sessionId: 'empty', metadata: { storageClass: 'blob', byteLength: 0 } }),
    readCellChunk: () => { reads++; throw new Error('empty values need no reads'); },
    closeCellReadSession: () => { closes++; }
  }, { saveFileAs: async (_name: string, data: Uint8Array) => { assert.equal(data.byteLength, 0); return null; } });
  await host.start();
  assert.deepEqual(await host.invoke('openCellEditor', [{ table: 't' }, 1, 'value', {}, { download: true }]), { success: false, cancelled: true });
  assert.equal(reads, 0);
  assert.equal(closes, 1);
});

// ============================================================================
// Engine choice for FTS3/FTS4 files
// ============================================================================
//
// The native build leaves FTS3 and FTS4 out on purpose
// (src/core/virtual-table-modules.ts). A file with such a table opens on the
// WebAssembly engine, as the extension does since 1.9.0, and native stays open
// until the WebAssembly engine has the file, so every reason not to switch
// keeps the native session.

function moduleCheckNative(opts: { tables?: string[]; errors?: Record<string, string>; journal?: string; readOnly?: boolean; candidates?: number } = {}) {
  const log: string[] = [];
  const answer = (sql: string) => {
    log.push(sql);
    if (sql.includes("FROM main.sqlite_schema WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%'")) {
      return { headers: ['name'], rows: (opts.tables ?? []).map(table => [table]) };
    }
    const explained = sql.match(/^(?:EXPLAIN )?SELECT 1 FROM main\."(.+)"(?: LIMIT 0)?$/);
    if (explained) {
      const error = opts.errors?.[explained[1]];
      if (error) throw new Error(error);
      return null;
    }
    if (/^PRAGMA journal_mode$/i.test(sql) || /pragma_journal_mode/.test(sql)) return { headers: ['journal_mode'], rows: [[opts.journal ?? 'delete']] };
    return null;
  };
  const refuseReadOnly = () => {
    if (opts.readOnly === true) throw new Error('Ad hoc SQL execution is unavailable because the database is read-only');
  };
  return {
    log,
    handlers: {
      initializeDatabase: () => ({
        isReadOnly: opts.readOnly === true,
        storage: 'memory',
        // The native worker's count of the check's first query (worker.js countModuleCandidates).
        ...(opts.candidates !== undefined ? { moduleCandidates: opts.candidates } : {})
      }),
      // As the real worker: runQuery refuses every statement on a read-only
      // session; the read workspace (executeReadQuery) answers one SELECT on
      // any session and rejects with SQLite's own message.
      runQuery: (args: unknown[]) => {
        refuseReadOnly();
        const result = answer(String(args[0]));
        return result ? [result] : [];
      },
      executeReadQuery: (args: unknown[]) => answer(String(args[0])) ?? { headers: ['1'], rows: [] }
    }
  };
}

async function openWithModuleCheck(
  check: ReturnType<typeof moduleCheckNative>,
  { read, wasmInit }: { read?: (path: string, max: unknown) => Promise<Uint8Array>; wasmInit?: (args: unknown[]) => unknown } = {}
) {
  const order: string[] = [];
  const reads: unknown[][] = [];
  let started = false;
  let wasmReadOnly = false;
  const made = makeNativeHost(check.handlers, {
    initializeDatabase: (args) => {
      order.push('wasm-init');
      // The boot scratch database is not the file under test.
      if (!started) return { isReadOnly: false, storage: 'memory' };
      wasmReadOnly = (args[1] as Record<string, unknown>)?.readOnlyMode === true;
      return wasmInit ? wasmInit(args) : { isReadOnly: wasmReadOnly, storage: 'memory' };
    },
    // As the real worker: runQuery refuses every statement on a read-only
    // session; the read workspace answers one SELECT on any session.
    runQuery: () => {
      order.push('wasm-query');
      if (wasmReadOnly) throw new Error('Ad hoc SQL execution is unavailable because the database is read-only');
      return [];
    },
    executeReadQuery: () => { order.push('wasm-query'); return { headers: ['count(*)'], rows: [[0]] }; }
  }, {
    readDatabaseBytes: async (path: string, max: unknown) => {
      order.push('read');
      reads.push([path, max]);
      return read ? read(path, max) : new Uint8Array([1]);
    }
  });
  await made.host.start();
  started = true;
  made.host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  order.length = 0;
  const close = (made.bridge as Record<string, unknown>).nativeClose as (id: string) => Promise<void>;
  (made.bridge as Record<string, unknown>).nativeClose = async (id: string) => { order.push('native-close'); return close(id); };
  const opened = await made.host.openFromShellPath('/tmp/fts.db');
  const init = await made.host.invoke('initialize', []) as Record<string, unknown>;
  return { ...made, order, reads, opened, engine: init.engine };
}

test('a file whose virtual tables need FTS4 opens on WebAssembly, and native closes only after it has the file', async () => {
  const check = moduleCheckNative({ tables: ['docs'], errors: { docs: 'no such module: fts4' } });
  const { opened, engine, order, reads, nativeLog } = await openWithModuleCheck(check);
  assert.equal(opened, true);
  assert.equal(engine, 'wasm');
  assert.deepEqual(order, ['read', 'wasm-init', 'wasm-query', 'native-close']);
  assert.equal(nativeLog.closes, 1);
  // Bounded by what the WebAssembly engine is given to hold, never more than maxFileSize.
  assert.deepEqual(reads, [['/tmp/fts.db', 512 * 1024 * 1024]]);
});

test('every reason not to switch keeps the native session and reads nothing', async () => {
  const cases: Array<[string, ReturnType<typeof moduleCheckNative>]> = [
    ['no candidate tables', moduleCheckNative()],
    ['a candidate that compiles', moduleCheckNative({ tables: ['docs'] })],
    ['an error that is not a missing module', moduleCheckNative({ tables: ['docs'], errors: { docs: 'vtable constructor failed: no such module: fts4' } })],
    ['a module the native build has', moduleCheckNative({ tables: ['docs'], errors: { docs: 'no such module: rtree' } })],
    ['WAL mode', moduleCheckNative({ tables: ['docs'], errors: { docs: 'no such module: fts4' }, journal: 'wal' })]
  ];
  for (const [label, check] of cases) {
    const { engine, order, nativeLog } = await openWithModuleCheck(check);
    assert.equal(engine, 'native', label);
    assert.deepEqual(order, [], label);
    assert.equal(nativeLog.closes, 0, label);
  }
  // An ordinary database pays one catalog query for the check, and nothing else.
  const ordinary = moduleCheckNative();
  await openWithModuleCheck(ordinary);
  assert.deepEqual(ordinary.log.map(sql => sql.startsWith(MODULE_CHECK_PREFIX)), [true]);
});

test('an open whose engine counted no candidate tables runs no module check; any other count runs it', async () => {
  const ordinary = moduleCheckNative({ candidates: 0 });
  const plain = await openWithModuleCheck(ordinary);
  assert.equal(plain.engine, 'native');
  assert.deepEqual(ordinary.log, [], 'no catalog query: the open answered it');
  const fts = moduleCheckNative({ tables: ['docs'], errors: { docs: 'no such module: fts4' }, candidates: 1 });
  const switched = await openWithModuleCheck(fts);
  assert.equal(switched.engine, 'wasm');
  assert.equal(fts.log.filter(sql => sql.startsWith(MODULE_CHECK_PREFIX)).length, 1);
});

test('a native open asks the shell whether the native engine is there until it says it is', async () => {
  let asked = 0;
  let available = false;
  const { members } = makeNativeBridgeMembers({
    initializeDatabase: () => ({ isReadOnly: false, storage: 'memory', moduleCandidates: 0 }),
    ping: () => true
  });
  const { host } = makeHost({}, { ...members, nativeAvailable: async () => { asked++; return available; } });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/no-native.db');
  assert.equal((await host.invoke('initialize', []) as { engine: string }).engine, 'wasm');
  available = true;
  await host.openFromShellPath('/tmp/a.db');
  await host.openFromShellPath('/tmp/b.db');
  assert.equal((await host.invoke('initialize', []) as { engine: string }).engine, 'native');
  // Asked for the first two opens (no, then yes), not for the third.
  assert.equal(asked, 2);
});

test('a file the WebAssembly engine cannot take stays on native', async () => {
  const fts = () => moduleCheckNative({ tables: ['docs'], errors: { docs: 'no such module: fts4' } });
  const tooLarge = await openWithModuleCheck(fts(), {
    read: async () => { throw new Error('ERR_FILE_TOO_LARGE: the database is 900 MiB'); }
  });
  assert.equal(tooLarge.engine, 'native');
  assert.deepEqual(tooLarge.order, ['read']);
  assert.equal(tooLarge.nativeLog.closes, 0);

  const refused = await openWithModuleCheck(fts(), {
    wasmInit: () => { throw new Error('malformed database schema (idx) - no such function: ln'); }
  });
  assert.equal(refused.engine, 'native');
  assert.deepEqual(refused.order, ['read', 'wasm-init']);
  assert.equal(refused.nativeLog.closes, 0);
});

test('a read-only native session opens read-only on WebAssembly', async () => {
  const check = moduleCheckNative({ tables: ['docs'], errors: { docs: 'no such module: fts3' }, readOnly: true });
  const { engine, posted, order } = await openWithModuleCheck(check);
  assert.equal(engine, 'wasm');
  assert.deepEqual(order, ['read', 'wasm-init', 'wasm-query', 'native-close']);
  const init = posted.filter(p => p.content.targetMethod === 'initializeDatabase').at(-1)!;
  assert.equal((init.content.payload[1] as Record<string, unknown>).readOnlyMode, true);
});

test('a reload that moves a read-only native session onto WebAssembly reads its schema there', async () => {
  // reopenOnWasmForMissingModules: the WebAssembly engine opened read-only
  // refuses runQuery, so the schema probe goes through the read workspace.
  const refuse = () => { throw new Error('Ad hoc SQL execution is unavailable because the database is read-only'); };
  const fts = { on: false };
  const readAnswer = (sql: string) => {
    if (sql.includes("sql LIKE 'CREATE VIRTUAL TABLE%'")) return { headers: ['name'], rows: fts.on ? [['docs']] : [] };
    if (/SELECT 1 FROM main\."docs"/.test(sql)) throw new Error('no such module: fts3');
    if (/pragma_journal_mode/.test(sql)) return { headers: ['journal_mode'], rows: [['delete']] };
    return { headers: ['1'], rows: [] };
  };
  const { members } = makeNativeBridgeMembers({
    initializeDatabase: () => ({ isReadOnly: true, storage: 'memory' }),
    runQuery: refuse,
    executeReadQuery: (args: unknown[]) => readAnswer(String(args[0])),
    fetchSchema: () => ({ tables: [], views: [], indexes: [] }),
    ping: () => true
  }, {});
  let wasmReadOnly = false;
  const shell = { replaced: false };
  const made = makeHost({
    initializeDatabase: (args) => {
      wasmReadOnly = (args[1] as Record<string, unknown>)?.readOnlyMode === true;
      return { isReadOnly: wasmReadOnly, storage: 'memory' };
    },
    runQuery: () => (wasmReadOnly ? refuse() : []),
    executeReadQuery: () => ({ headers: ['count(*)'], rows: [[0]] }),
    fetchSchema: () => ({ tables: [], views: [], indexes: [] })
  }, {
    ...members,
    nativeRpc: async (dbId: string, json: string) => {
      if (shell.replaced) throw new Error(FILE_CHANGED_REFUSAL);
      return members.nativeRpc(dbId, json);
    },
    readDatabaseBytes: async () => new Uint8Array([1])
  });
  made.host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await made.host.start();
  await made.host.openFromShellPath('/tmp/a.db');
  shell.replaced = true;
  await assert.rejects(() => made.host.invoke('fetchSchema', []), { name: 'DatabaseFileChangedError' });
  await settle();
  shell.replaced = false;
  fts.on = true;
  const reloaded = await made.host.invoke('refreshFile', []) as Record<string, unknown>;
  assert.equal(reloaded.readOnly, true);
  assert.equal((await made.host.invoke('initialize', []) as Record<string, unknown>).engine, 'wasm');
});

// ---------------------------------------------------------------------------
// Undo/redo refreshes: the history change, no connection object
// ---------------------------------------------------------------------------

/**
 * The page's refreshContent arguments, one entry per call. An undo or redo
 * leaves the connection as it was, so (like the VS Code host,
 * editorController.ts onDidChangeContent) it passes no connection object and
 * names the entry it applied; every other refresh passes the connection and
 * no change.
 */
function recordRefreshes(host: { setWebviewMethods(methods: Record<string, (...args: unknown[]) => unknown>): void }) {
  const refreshes: unknown[][] = [];
  host.setWebviewMethods({
    refreshContent: async (...args: unknown[]) => { refreshes.push(args); return { success: true }; }
  });
  return refreshes;
}

test('undo and redo of a key-changing cell edit refresh with the move and no connection object', async () => {
  const { host } = makeHost({
    // The engine names the moved row (5 -> 9) by its first cell; row 6's
    // identity is unchanged, which is not a move, and is not named.
    updateCellBatch: () => ({ history: { id: 1, bytes: 48, cells: 2, rows: 2 }, moved: [[0, 9]] }),
    undoModification: () => ({ success: true }),
    redoModification: () => ({ success: true })
  });
  await host.start();
  const refreshes = recordRefreshes(host);
  await host.invoke('updateCellBatch', ['items', [
    { rowId: 5, column: 'sku', value: 'B', originalValue: 'A' },
    { rowId: 6, column: 'name', value: 'y', originalValue: 'x' }
  ]]);
  assert.equal(refreshes.length, 0, 'an ordinary edit gets no refresh');

  await host.invoke('triggerUndo', []);
  await host.invoke('triggerRedo', []);
  assert.deepEqual(refreshes, [
    ['untitled.db', undefined, {
      modificationType: 'cell_update',
      rowIdentity: { table: 'items', removedRowIds: [], movedRowIds: [[9, 5]] }
    }],
    ['untitled.db', undefined, {
      modificationType: 'cell_update',
      rowIdentity: { table: 'items', removedRowIds: [], movedRowIds: [[5, 9]] }
    }]
  ]);
});

test('undo and redo of row changes name the rows each direction removed', async () => {
  // The engine's answer to a delete: a handle. The rows a redo removes are
  // the identities the page asked to delete, which the entry keeps.
  const deleted = { history: { id: 5, bytes: 200, rows: 2 } };
  const { host } = makeHost({
    insertRow: () => 12,
    deleteRows: () => deleted,
    importRows: () => IMPORTED,
    undoModification: () => ({ success: true }),
    redoModification: () => ({ success: true })
  });
  await host.start();
  const refreshes = recordRefreshes(host);
  const change = (index: number) => refreshes[index].slice(1);
  const removes = (removedRowIds: unknown[]) => ({ removedRowIds, movedRowIds: [] });

  await host.invoke('insertRow', ['users', { name: 'n' }]);
  await host.invoke('triggerUndo', []);
  await host.invoke('triggerRedo', []);
  assert.deepEqual(change(0), [undefined, { modificationType: 'row_insert', rowIdentity: { table: 'users', ...removes([12]) } }]);
  assert.deepEqual(change(1), [undefined, { modificationType: 'row_insert', rowIdentity: { table: 'users', ...removes([]) } }]);

  await host.invoke('deleteRows', ['users', [3, 4]]);
  await host.invoke('triggerUndo', []);
  await host.invoke('triggerRedo', []);
  assert.deepEqual(change(2), [undefined, { modificationType: 'row_delete', rowIdentity: { table: 'users', ...removes([]) } }]);
  assert.deepEqual(change(3), [undefined, { modificationType: 'row_delete', rowIdentity: { table: 'users', ...removes([3, 4]) } }]);

  // A desktop import records the rows' identities the engine answered (the
  // extension's history never carries an import): undoing it removes them.
  await host.invoke('importRows', ['users', [{ id: 1, name: 'a' }, { id: 2, name: 'b' }], {}]);
  await host.invoke('triggerUndo', []);
  await host.invoke('triggerRedo', []);
  assert.deepEqual(change(4), [undefined, { modificationType: 'row_insert', rowIdentity: { table: 'users', ...removes([1, 2]) } }]);
  assert.deepEqual(change(5), [undefined, { modificationType: 'row_insert', rowIdentity: { table: 'users', ...removes([]) } }]);
  assert.equal(refreshes.length, 6);
});

test('an import whose answer could not name its rows refreshes its undo without naming any', async () => {
  // Past 1 MiB of record ids the engine answers no rowIds (worker.js), and
  // the entry says the rows are unknown: the page then clears what it pins
  // rather than keep identities that may be gone.
  const { host } = makeHost({
    importRows: () => ({ rowCount: 2, history: { id: 6, bytes: 300, rows: 2 } }),
    undoModification: () => ({ success: true }),
    redoModification: () => ({ success: true })
  });
  await host.start();
  const refreshes = recordRefreshes(host);
  await host.invoke('importRows', ['users', [{ id: 1, name: 'a' }, { id: 2, name: 'b' }], {}]);
  await host.invoke('triggerUndo', []);
  await host.invoke('triggerRedo', []);
  assert.deepEqual(refreshes.map(refresh => refresh.slice(1)), [
    [undefined, { modificationType: 'row_insert' }],
    [undefined, { modificationType: 'row_insert', rowIdentity: { table: 'users', removedRowIds: [], movedRowIds: [] } }]
  ]);
});

test('refreshes that are not a history step still pass the connection and no change', async () => {
  const { host } = makeHost({
    runConsole: () => ({ results: [], mutated: true, changes: 1, durationMs: 1 })
  });
  await host.start();
  const refreshes = recordRefreshes(host);
  const assertFull = (args: unknown[], label: string) => {
    assert.equal(args.length, 2, `${label}: no history change`);
    const connection = args[1] as Record<string, unknown>;
    assert.equal(connection?.connected, true, `${label}: the connection object`);
    assert.equal(typeof connection.connectionGeneration, 'number', label);
  };

  await host.invoke('runConsole', ['UPDATE t SET a = 1', {}]);
  assertFull(refreshes.at(-1)!, 'a mutating console run');
  await host.refreshFromDisk();
  assertFull(refreshes.at(-1)!, 'File > Refresh');
  await host.openFromShellPath('/tmp/x.db');
  assertFull(refreshes.at(-1)!, 'an open that activates a database');
  assert.equal(refreshes.length, 3);
});

test('a reload that falls back to native and whose re-bound init fails closes that sidecar', async () => {
  const { txn, exec } = makeTxnFake();
  const fts = { on: false };
  let inits = 0;
  const readAnswer = (sql: string) => {
    if (sql.includes("sql LIKE 'CREATE VIRTUAL TABLE%'")) return { headers: ['name'], rows: fts.on ? [['docs']] : [] };
    if (/SELECT 1 FROM main\."docs"/.test(sql)) throw new Error('no such module: fts4');
    if (/pragma_journal_mode/.test(sql)) return { headers: ['journal_mode'], rows: [['delete']] };
    return { headers: ['1'], rows: [] };
  };
  const { members, log } = makeNativeBridgeMembers({
    initializeDatabase: () => {
      inits += 1;
      if (inits === 3) throw new Error('database is locked');
      txn.open = false; return { isReadOnly: false, storage: 'memory' };
    },
    runQuery: (args: unknown[]) => exec(String(args[0])),
    executeReadQuery: (args: unknown[]) => readAnswer(String(args[0])),
    fetchSchema: () => ({ tables: [], views: [], indexes: [] }),
    ping: () => true
  }, {});
  const shell = { replaced: false };
  const made = makeHost({}, {
    ...members,
    nativeRpc: async (dbId: string, json: string) => {
      if (shell.replaced) throw new Error(FILE_CHANGED_REFUSAL);
      return members.nativeRpc(dbId, json);
    },
    readDatabaseBytes: async () => { throw new Error('ERR_FILE_TOO_LARGE: 900 MiB'); }
  });
  made.host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await made.host.start();
  await made.host.openFromShellPath('/tmp/a.db');
  shell.replaced = true;
  await assert.rejects(() => made.host.invoke('fetchSchema', []), { name: 'DatabaseFileChangedError' });
  await settle();
  shell.replaced = false;
  fts.on = true;
  // Module check finds fts4, the WebAssembly read is refused, and the native
  // sidecar bound again for the fallback fails to initialise.
  await assert.rejects(() => made.host.invoke('refreshFile', []));
  const open = log.openedIds.filter((id: string) => !log.closedIds.includes(id));
  assert.deepEqual(open, [], 'a failed reload leaves no sidecar open');
});

// ============================================================================
// Native request order: one native call per database in flight
// ============================================================================
//
// The shell runs each native_rpc body as its own task on tauri's multi-thread
// runtime, so two calls the page issues in order can reach the sidecar's stdin
// in the other order. The fake below plays that shell: it holds the first call
// of a chosen method back before delivering it, and records the order in which
// envelopes (and export commands) actually reach the fake sidecar.

function makeReorderingNativeHost() {
  const { txn, exec } = makeTxnFake();
  const arrivals: string[] = [];
  const { members, log } = makeNativeBridgeMembers({
    initializeDatabase: () => { txn.open = false; return { isReadOnly: false, storage: 'memory' }; },
    runQuery: (args) => exec(args[0]),
    fetchSchema: () => ({ tables: [], views: [], indexes: [] }),
    getPragmas: () => ({}),
    executeReadQuery: () => ({ columns: [], rows: [] }),
    ping: () => true
  });
  const shell = {
    /** targetMethod whose next delivery is held back. */
    holdBack: null as string | null,
    holdMs: 30,
    /** targetMethod whose next delivery is refused instead of delivered. */
    refuse: null as string | null,
    refusal: 'ERR_NATIVE_SIDECAR_EXITED: exited with code 1'
  };
  const deliver = members.nativeRpc;
  const nativeRpc = async (dbId: string, json: string) => {
    const method = (JSON.parse(json) as Envelope).content.targetMethod;
    if (shell.holdBack === method) {
      shell.holdBack = null;
      await new Promise(resolve => setTimeout(resolve, shell.holdMs));
    }
    if (shell.refuse === method) {
      shell.refuse = null;
      throw new Error(shell.refusal);
    }
    arrivals.push(method);
    return deliver(dbId, json);
  };
  const nativeExportTable = async (dbId: string, argsJson: string) => {
    arrivals.push('nativeExportTable');
    return members.nativeExportTable(dbId, argsJson);
  };
  const made = makeHost({}, { ...members, nativeRpc, nativeExportTable });
  made.host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  return { ...made, arrivals, shell, nativeLog: log, txn };
}

test('native calls for one database reach the sidecar in the order the page issued them', async () => {
  const { host, arrivals, shell } = makeReorderingNativeHost();
  await host.start();
  await host.openFromShellPath('/tmp/order.db');
  arrivals.length = 0;

  shell.holdBack = 'fetchSchema';
  await Promise.all([host.invoke('fetchSchema', []), host.invoke('getPragmas', [])]);
  assert.deepEqual(arrivals, ['fetchSchema', 'getPragmas']);
});

test('a native export command waits for the calls issued before it', async () => {
  const { host, arrivals, shell } = makeReorderingNativeHost();
  await host.start();
  await host.openFromShellPath('/tmp/order-export.db');
  arrivals.length = 0;

  shell.holdBack = 'fetchSchema';
  await Promise.all([
    host.invoke('fetchSchema', []),
    host.invoke('exportTable', [{ table: 't' }, [], null, null, { format: 'csv' }])
  ]);
  assert.deepEqual(arrivals, ['fetchSchema', 'nativeExportTable']);
});

test('a refused native call does not hold up the calls queued behind it', async () => {
  const { host, arrivals, shell } = makeReorderingNativeHost();
  await host.start();
  await host.openFromShellPath('/tmp/order-refused.db');
  arrivals.length = 0;

  shell.holdBack = 'fetchSchema';
  shell.refuse = 'fetchSchema';
  // A refusal that leaves the session alive: one that ends it retires the
  // database, which refuses everything queued behind it on purpose.
  shell.refusal = 'ERR_NATIVE_WRITE_BACKPRESSURE: the sidecar is not reading its input';
  const [first, second] = await Promise.allSettled([
    host.invoke('fetchSchema', []),
    host.invoke('getPragmas', [])
  ]);
  assert.equal(first.status, 'rejected');
  assert.match(String((first as PromiseRejectedResult).reason), /ERR_NATIVE_WRITE_BACKPRESSURE/);
  assert.equal(second.status, 'fulfilled');
  assert.deepEqual(arrivals, ['getPragmas']);
});

test('a call queued behind an in-flight one is refused at its turn once the database closes, and never sent', async () => {
  const { host, arrivals, shell } = makeReorderingNativeHost();
  await host.start();
  await host.openFromShellPath('/tmp/order-close.db');
  const dbId = host.activeDatabaseId()!;
  arrivals.length = 0;

  shell.holdBack = 'fetchSchema';
  shell.holdMs = 40;
  const inFlight = host.invoke('fetchSchema', []).then(() => 'resolved', (error: Error) => error.message);
  const queued = host.invoke('getPragmas', []).then(() => 'resolved', (error: Error) => error.message);
  await new Promise(resolve => setTimeout(resolve, 5));   // fetchSchema is now with the shell
  await host.closeDatabase(dbId);
  assert.match(await inFlight, /was closed/);
  assert.match(await queued, /Cannot run getPragmas: the database "order-close\.db" is closed/);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(arrivals.includes('getPragmas'), false, 'a closed database must not be sent the queued call');
});

test('a call queued behind one the shell refuses as ERR_NATIVE_FILE_CHANGED answers the retirement reason, unsent', async () => {
  const { host, arrivals, shell } = makeReorderingNativeHost();
  await host.start();
  await host.openFromShellPath('/tmp/order-retire.db');
  arrivals.length = 0;

  shell.holdBack = 'fetchSchema';
  shell.refuse = 'fetchSchema';
  shell.refusal = 'ERR_NATIVE_FILE_CHANGED: the file at the bound path was replaced';
  const [first, second] = await Promise.allSettled([
    host.invoke('fetchSchema', []),
    host.invoke('getPragmas', [])
  ]);
  assert.equal(first.status, 'rejected');
  assert.equal((first as PromiseRejectedResult).reason.name, 'DatabaseFileChangedError');
  assert.equal(second.status, 'rejected');
  assert.equal((second as PromiseRejectedResult).reason.name, 'DatabaseFileChangedError');
  assert.deepEqual(arrivals, []);
});

// ============================================================================
// Undo budgets the host hands the worker for cell edits and deletes
// ============================================================================


test('cell edits, deletes, inserts and imports carry the configured undo limit and what the rest of their entry takes', async () => {
  const sent: Envelope[] = [];
  const { host, posted } = makeHost({
    updateCellBatch: () => ({ history: { id: 1, bytes: 100, cells: 1, rows: 1 }, moved: [] }),
    deleteRows: () => ({ history: { id: 2, bytes: 100, rows: 1 } }),
    insertRow: () => 9,
    importRows: () => IMPORTED
  }, { loadSettings: async () => ({ maxUndoMemory: 4 * 1024 * 1024 }) });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });

  await host.invoke('updateCell', ['users', 7, 'name', 'Bea', 'Ann', 1048576]);
  await host.invoke('updateCellBatch', ['users', [{ rowId: 8, column: 'name', value: 'Cy' }], 'Paste', 1048576]);
  await host.invoke('deleteRows', ['users', [3]]);
  await host.invoke('insertRow', ['users', { name: 'Dee' }, 1048576]);
  await host.invoke('importRows', ['users', [{ id: 1, name: 'a' }, { id: 2, name: 'b' }], {}]);
  for (const envelope of posted) {
    if (['updateCellBatch', 'deleteRows', 'insertRowWithHistory', 'importRows'].includes(envelope.content.targetMethod)) {
      sent.push(envelope);
    }
  }
  const [single, batch, removal, insert, imported] = sent.map(envelope => envelope.content.payload);
  // The limit itself, never what is left of it: a refusal states what the
  // whole entry needs against this number, and names what the desktop user
  // can raise.
  const limit = (shape: unknown) => ({
    limitBytes: 4 * 1024 * 1024, reservedBytes: estimateEntryBytes(shape), setting: "'maxUndoMemory' in settings.json"
  });

  // Everything the entry holds besides the values the worker reads: the new
  // value twice (newValue, postState.value), the identity and the labels.
  const cellShape = (rowId: number, value: string, label: string) => ({
    label, description: label, modificationType: 'cell_update', targetTable: 'users',
    affectedCells: [{
      rowId, newRowId: rowId, columnName: 'name', newValue: value,
      priorState: { storageClass: 'null', value: null }, postState: { storageClass: 'text', value }, operation: 'set'
    }]
  });
  assert.equal(single.length, 7);
  assert.equal(single[3], 1048576);
  assert.deepEqual(single[6], limit(cellShape(7, 'Bea', 'Edit 1 cells')));
  assert.equal(batch.length, 7);
  assert.equal(batch[2], 'Paste');
  assert.deepEqual(batch[6], limit(cellShape(8, 'Cy', 'Paste')));
  // The encoded identities and the limit: no answer shape any more (the
  // images stay in the engine, which measures them, and the identities'
  // cost rides the request as identityBytes).
  assert.equal(removal.length, 3);
  assert.deepEqual(decodeRowIdsForTest(removal[1] as Parameters<typeof decodeRowIdsForTest>[0]), [3]);
  assert.equal((removal[1] as { identityBytes: number }).identityBytes, 8);
  // The rows, images and identities are the worker's to measure; the entry's
  // metadata and the keys that will hold them are reserved.
  assert.deepEqual(removal[2], limit({
    label: 'Delete rows', description: 'Delete rows', modificationType: 'row_delete', targetTable: 'users',
    deletedRowSnapshots: { columns: [], storageClassPatterns: [], rows: [] }
  }));
  assert.deepEqual(insert[3], limit({
    label: 'Insert row', description: 'Insert row', modificationType: 'row_insert', targetTable: 'users',
    targetRowId: null, insertedRow: null
  }));
  assert.deepEqual((imported[2] as Record<string, unknown>).maxUndoSnapshotBytes, limit({
    label: 'Import 2 rows', description: 'Import 2 rows into users', modificationType: 'row_insert', targetTable: 'users',
    importedRows: null
  }));
});

// ============================================================================
// Values larger than one native frame, through callWorker
// ============================================================================
//
// The shell refuses any frame over MAX_FRAME_BYTES; the fake below does too,
// and speaks the sidecar's transfer protocol (native-host.js) around the same
// handlers the other native fakes use.


function makePiecesNativeHost(
  handlers: Record<string, (args: unknown[]) => unknown>,
  maxUndoMemory = 512 * 1024 * 1024,
  opts: { commit?: (messageId: string, id: string) => string } = {}
) {
  const { txn, exec } = makeTxnFake();
  const frames: Array<{ method: string; op?: string; bytes: number }> = [];
  let request: string[] = [];
  let parked: { id: string; pieces: string[] } | null = null;
  const { members } = makeNativeBridgeMembers({
    initializeDatabase: () => { txn.open = false; return { isReadOnly: false, storage: 'memory' }; },
    runQuery: (args) => exec(args[0]),
    executeReadQuery: () => ({ columns: [], rows: [] }),
    ping: () => true,
    ...handlers
  });
  const plain = members.nativeRpc;
  const nativeRpc = async (dbId: string, json: string) => {
    const bytes = Buffer.byteLength(json);
    if (bytes > FRAME_CAP) throw new Error(`ERR_NATIVE_FRAME_TOO_LARGE: envelope is ${bytes} bytes`);
    const { content } = decodeWire(JSON.parse(json)) as any;
    const op = content.targetMethod === 'nativeTransfer' ? content.payload[0] : undefined;
    frames.push({ method: content.targetMethod, op, bytes });
    const reply = (data: unknown) => JSON.stringify(encodeWire({ channel: 'rpc', content: { kind: 'response', messageId: content.messageId, success: true, data } }));
    if (op === 'push') {
      if (content.payload[2] === 0) request = [];
      request.push(content.payload[5]);
      return reply({ id: content.payload[1], index: content.payload[2] });
    }
    if (op === 'pull') return reply({ id: parked!.id, index: content.payload[2], piece: parked!.pieces[content.payload[2]] });
    if (op === 'commit') {
      if (opts.commit) return opts.commit(content.messageId, content.payload[1]);
      parked = null;
      return reply({ id: content.payload[1], committed: true });
    }
    const envelope = content.payloadTransfer
      ? { channel: 'rpc', content: { kind: 'invoke', messageId: content.messageId, targetMethod: content.targetMethod,
          payload: decodeWire(JSON.parse(request.join(''))) } }
      : { channel: 'rpc', content };
    const answer = await plain(dbId, JSON.stringify(encodeWire(envelope)));
    if (Buffer.byteLength(answer) <= FRAME_CAP) return answer;
    const text = transferText((decodeWire(JSON.parse(answer)) as any).content.data);
    parked = { id: 'reply_1', pieces: slicePieces(text) };
    return JSON.stringify({ channel: 'rpc', content: {
      kind: 'transfer', messageId: content.messageId, transfer: { id: 'reply_1', length: text.length, parts: parked.pieces.length }
    } });
  };
  const made = makeHost({}, { ...members, nativeRpc, loadSettings: async () => ({ maxUndoMemory }) });
  made.host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  return { ...made, frames, txn };
}

// The row-at-a-time worker answered an edit with its priors and took them
// back with the undo, so a 40 MiB prior crossed twice, in pieces. The engine
// keeps the priors: what can pass one frame is the edit's request (its new
// values), and what crosses back is a handle, which the undo sends alone.
test('an edit whose request is larger than the web limits crosses the native transport in pieces; its answer and its undo are a handle', async () => {
  const MiB = 1024 * 1024;
  // Three 14 MiB new values, each under the 16 MiB edit limit: 42 MiB of
  // request, over the 32 MiB aggregate a single request may hold.
  const value = 'n'.repeat(14 * MiB);
  const edited: unknown[] = [];
  const undone: unknown[] = [];
  const { host, frames } = makePiecesNativeHost({
    updateCellBatch: (args) => { edited.push(args[1]); return { history: { id: 7, bytes: 3 * 24, cells: 3, rows: 3 }, moved: [] }; },
    undoHistoryEntry: (args) => { undone.push(args[0]); return { performed: true }; }
  });
  await host.start();
  await host.openFromShellPath('/tmp/pieces.db');

  await host.invoke('updateCellBatch', ['t', [1, 2, 3].map(rowId => ({ rowId, column: 'v', value })), 'Edit 3 cells', 16 * MiB]);
  const editFrames = frames.splice(0);
  assert.ok(editFrames.filter(frame => frame.op === 'push').length > 1, 'the request was pushed in pieces');
  assert.equal(editFrames.filter(frame => frame.op === 'pull').length, 0, 'the answer crossed in one frame');
  assert.equal(editFrames.at(-1)!.method, 'updateCellBatch');
  // The request arrived whole.
  assert.deepEqual(
    decodeCellEditsForTest(edited[0] as Parameters<typeof decodeCellEditsForTest>[0]).map(cell => (cell.value as string).length),
    [14 * MiB, 14 * MiB, 14 * MiB]
  );

  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: true });
  const undoFrames = frames.splice(0);
  assert.deepEqual(undoFrames.map(frame => frame.method), ['undoHistoryEntry'], 'the undo is one frame');
  assert.ok(undoFrames[0].bytes < 1024);
  assert.ok([...editFrames, ...undoFrames].every(frame => frame.bytes <= FRAME_CAP));
  assert.deepEqual(undone, [7]);
});

test('the undo setting a refusal names is the settings.json key the desktop persists and reads', async () => {
  const { host, posted, saved } = makeHost({ updateCell: () => 1 });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  // The Configuration modal has no undo field; the value is this key of
  // settings.json, which the host writes and then enforces.
  await host.invoke('updateExtensionSetting', ['maxUndoMemory', 3 * 1024 * 1024]);
  assert.deepEqual(saved.settings, { maxUndoMemory: 3 * 1024 * 1024 });
  await host.invoke('updateCell', ['users', 1, 'name', 'b', 'a', 1048576]);
  const limit = posted.filter(envelope => envelope.content.targetMethod === 'updateCellBatch').at(-1)!.content.payload[6] as Record<string, unknown>;
  assert.equal(limit.limitBytes, 3 * 1024 * 1024);
  assert.equal(limit.setting, "'maxUndoMemory' in settings.json");
  assert.doesNotMatch(String(limit.setting), /sqliteExplorer\./);
});

test('a commit the sidecar cannot account for retires the database instead of recording or dropping the edit', async () => {
  const MiB = 1024 * 1024;
  const movedTo = 'p'.repeat(20 * MiB);
  const { host } = makePiecesNativeHost({
    // An answer past one frame, which crosses as a transfer the host must
    // commit: the edit moved its row to a 20 MiB identity. (The row-at-a-time
    // worker's answer was this large with a 20 MiB prior in it; the engine
    // keeps priors, and only the moved identities can make its answer large.)
    updateCellBatch: () => ({ history: { id: 1, bytes: 24, cells: 1, rows: 1 }, moved: [[0, movedTo]] })
  }, 512 * MiB, {
    commit: (messageId, id) => JSON.stringify({ channel: 'rpc', content: {
      kind: 'response', messageId, success: false,
      errorMessage: `Native transfer ${id} is not open, and this sidecar cannot tell whether the write it carried was committed or rolled back`,
      error: { name: 'Error', message: 'unknown', code: 'ERR_NATIVE_TRANSFER_UNKNOWN' }
    } })
  });
  await host.start();
  await host.openFromShellPath('/tmp/unknown-commit.db');
  await assert.rejects(
    host.invoke('updateCellBatch', ['t', [{ rowId: 1, column: 'v', value: 'x' }], 'Edit 1 cells', 16 * MiB]),
    (error: any) => error.code === 'ERR_NATIVE_TRANSFER_UNCONFIRMED'
  );
  await new Promise(resolve => setTimeout(resolve, 0));
  const after = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.match(String(after.reloadRequiredReason), /could not be confirmed/);
  assert.equal(host.hasUnsavedChanges(), false, 'no history entry for an edit it cannot account for');
});

test('a commit refused because the file was replaced retires the database with that reason', async () => {
  const MiB = 1024 * 1024;
  const movedTo = 'p'.repeat(20 * MiB);
  const { host } = makePiecesNativeHost({
    // An answer past one frame, which crosses as a transfer the host must
    // commit: the edit moved its row to a 20 MiB identity. (The row-at-a-time
    // worker's answer was this large with a 20 MiB prior in it; the engine
    // keeps priors, and only the moved identities can make its answer large.)
    updateCellBatch: () => ({ history: { id: 1, bytes: 24, cells: 1, rows: 1 }, moved: [[0, movedTo]] })
  }, 512 * MiB, {
    commit: () => { throw new Error('ERR_NATIVE_FILE_CHANGED: the file at the bound path is not the file this sidecar opened'); }
  });
  await host.start();
  await host.openFromShellPath('/tmp/replaced-at-commit.db');
  await assert.rejects(
    host.invoke('updateCellBatch', ['t', [{ rowId: 1, column: 'v', value: 'x' }], 'Edit 1 cells', 16 * MiB]),
    (error: any) => error.name === 'DatabaseFileChangedError'
  );
  await new Promise(resolve => setTimeout(resolve, 0));
  const after = await host.invoke('initialize', []) as Record<string, unknown>;
  assert.equal(typeof after.reloadRequiredReason, 'string');
  assert.doesNotMatch(String(after.reloadRequiredReason), /could not be confirmed/);
});

test('a maxUndoMemory settings.json cannot hold as a byte count is read the way VS Code reads it, and said so once', async () => {
  const MiB = 1024 * 1024;
  const warned: string[] = [];
  const realWarn = console.warn;
  console.warn = (...args: unknown[]) => { warned.push(args.map(String).join(' ')); };
  try {
    for (const [configured, expected] of [
      ['52428800', 50 * MiB],          // quoted: not a number, the default
      [null, 50 * MiB],
      [52428800.5, 52428800],          // floored
      [0, MiB],                        // below the schema's minimum: clamped
      [1e12, 512 * MiB],               // above its maximum: clamped
      [4 * MiB, 4 * MiB]               // valid: used as it is, unreported
    ] as const) {
      warned.length = 0;
      const { host, posted } = makeHost({ updateCell: () => 1 }, { loadSettings: async () => ({ maxUndoMemory: configured }) });
      await host.start();
      host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
      await host.invoke('updateCell', ['users', 1, 'name', 'b', 'a', 1048576]);
      await host.invoke('updateCell', ['users', 1, 'name', 'c', 'b', 1048576]);
      const sentLimits = posted.filter(envelope => envelope.content.targetMethod === 'updateCellBatch')
        .map(envelope => envelope.content.payload[6] as { limitBytes: number; raisable?: boolean });
      const limits = sentLimits.map(limit => limit.limitBytes);
      assert.deepEqual(limits, [expected, expected], String(configured));
      // At the schema's maximum there is nothing left to raise, so the worker
      // is told not to advise it; below it the field is absent.
      assert.deepEqual(sentLimits.map(limit => limit.raisable), expected === 512 * MiB ? [false, false] : [undefined, undefined], String(configured));
      const reports = warned.filter(line => line.includes('maxUndoMemory'));
      assert.equal(reports.length, configured === 4 * MiB ? 0 : 1, `${String(configured)}: ${JSON.stringify(reports)}`);
      if (reports.length) assert.match(reports[0], new RegExp(`using ${expected}\\.$`));
    }
  } finally {
    console.warn = realWarn;
  }
});


// ---------------------------------------------------------------------------
// Engine-side history's lifetime: the host drops what the tracker lets go of
// (dropHistoryEntries), and reconciles its history with what the engine still
// holds after a console run ended the session transaction (historyEntriesHeld)
// ---------------------------------------------------------------------------

/** Let the host's unawaited dropHistoryEntries calls reach the fake and answer. */
const settleDrops = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setTimeout(resolve, 0)); };

test('an entry evicted for undo memory leaves the engine before the next edit, whatever the batch', async () => {
  // maxUndoMemory 4 MiB, entries of 3 MiB: each delete evicts the one before.
  // The evicted entry's TEMP rows are what the limit is for, so the host must
  // not hold its drop for the 64-id batch.
  const MiB = 1024 * 1024;
  const drops: number[][] = [];
  let ids = 0;
  const { host } = makeHost({
    deleteRows: () => ({ history: { id: ++ids, bytes: 3 * MiB, rows: 1 } }),
    dropHistoryEntries: (args) => { drops.push(args[0] as number[]); return { dropped: (args[0] as number[]).length }; }
  }, { loadSettings: async () => ({ maxUndoMemory: 4 * MiB }) });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.invoke('deleteRows', ['users', [1]]);
  await host.invoke('deleteRows', ['users', [2]]);
  await settleDrops();
  assert.deepEqual(drops, [[1]]);
  await host.invoke('deleteRows', ['users', [3]]);
  await settleDrops();
  assert.deepEqual(drops, [[1], [2]]);
});

test('edits past the 100-entry history send dropHistoryEntries with exactly the evicted ids, 64 at a time, as no mutation', async () => {
  const drops: number[][] = [];
  const { host, posted } = makeHost({
    updateCell: () => 1,
    undoModification: () => ({ success: true }),
    dropHistoryEntries: (args) => { drops.push(args[0] as number[]); return { dropped: (args[0] as number[]).length }; }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  for (let edit = 1; edit <= 100; edit++) await host.invoke('updateCell', ['users', 1, 'name', `v${edit}`, null, 1048576]);
  await settleDrops();
  assert.deepEqual(drops, [], 'nothing evicted at 100 entries');
  // Each further edit evicts the oldest entry; the host batches the
  // evictions (a drop an edit was a second round trip for every edit).
  for (let edit = 101; edit <= 163; edit++) await host.invoke('updateCell', ['users', 1, 'name', `v${edit}`, null, 1048576]);
  await settleDrops();
  assert.deepEqual(drops, [], '63 evictions wait for the batch');
  await host.invoke('updateCell', ['users', 1, 'name', 'v164', null, 1048576]);
  await settleDrops();
  // The fake numbers the handles 1, 2, 3...: the 64 oldest go, in one call.
  assert.deepEqual(drops, [Array.from({ length: 64 }, (_, index) => index + 1)]);
  // The drops ride the worker as plain calls, after the edits that evicted them.
  const methods = posted.map(envelope => envelope.content.targetMethod).filter(method => method === 'dropHistoryEntries');
  assert.equal(methods.length, 1);
  // A new edit cutting the redo stack waits with the evictions.
  await host.invoke('triggerUndo', []);
  await host.invoke('updateCell', ['users', 1, 'name', 'v165', null, 1048576]);
  await settleDrops();
  assert.equal(drops.length, 1, 'the cut entry waits with the next evictions');
});

/** A host with /tmp/a.db open on the named engine, over the same handlers on both. */
async function hostOn(
  engine: 'native' | 'wasm',
  handlers: NativeHandlers,
  bridgeOverrides: Record<string, unknown> = {},
  hostOptions: Record<string, unknown> = {}
) {
  const made = engine === 'native'
    ? makeNativeHost(handlers, {}, bridgeOverrides, {}, hostOptions)
    : { ...makeHost(typeof handlers === 'function' ? handlers(() => []) : handlers, bridgeOverrides, hostOptions), nativeLog: null, txn: null };
  await made.host.start();
  made.host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await made.host.openFromShellPath('/tmp/a.db');
  assert.equal((await made.host.invoke('initialize', []) as { engine: string }).engine, engine);
  return made;
}
const ENGINES = ['native', 'wasm'] as const;

/**
 * A host over one cell on the named engine, with a history, a file that only
 * a Save changes, and calls a test can hold back: `hold` stops the next one of
 * its kind before it does anything and returns what lets it go on, or fail. An engine takes one call after another, so what is sent behind a held
 * call waits for it.
 */
async function cellHost(engine: 'native' | 'wasm', hostOptions: Record<string, unknown> = {}) {
  const cell = { value: 'original' as unknown, file: 'original' as unknown };
  const history = new Map<number, { before: unknown; after: unknown }>();
  /** How many databases the shell was told have unsaved work, at each push. */
  const told: number[] = [];
  const held = new Map<string, Promise<void>>();
  const hold = (call: 'open' | 'begin' | 'edit' | 'undo' | 'redo' | 'save' | 'metadata' | 'console') => {
    let release!: (error?: Error) => void;
    held.set(call, new Promise<void>((resolve, reject) => { release = (error) => (error ? reject(error) : resolve()); }));
    return release;
  };
  const gated = (call: string, run: () => unknown) => {
    const gate = held.get(call);
    held.delete(call);
    return gate ? gate.then(run) : run();
  };
  const opened = () => {
    cell.value = cell.file;
    return { isReadOnly: false, storage: 'memory' };
  };
  const move = (id: unknown, from: 'before' | 'after', to: 'before' | 'after') => {
    const entry = history.get(id as number)!;
    if (cell.value !== entry[from]) throw new Error('the cell no longer holds what the history recorded');
    cell.value = entry[to];
    return { success: true };
  };
  const made = await hostOn(engine, (exec) => ({
    initializeDatabase: ([name]) => (name !== 'a.db' ? { isReadOnly: false, storage: 'memory' } : engine === 'native' ? gated('open', opened) : opened()),
    getCellMetadata: () => gated('metadata', () => ({ storageClass: 'text', byteLength: 5 })),
    updateCellBatch: (args) => gated('edit', () => {
      const [edit] = decodeCellEditsForTest(args[1] as Parameters<typeof decodeCellEditsForTest>[0]);
      const id = history.size + 1;
      history.set(id, { before: cell.value, after: edit.value });
      cell.value = edit.value;
      return { history: { id, bytes: 100, cells: 1, rows: 1 }, moved: [] };
    }),
    undoHistoryEntry: ([id]) => gated('undo', () => move(id, 'after', 'before')),
    redoHistoryEntry: ([id]) => gated('redo', () => move(id, 'before', 'after')),
    // A console run writes its script's text into the cell.
    runConsole: ([sql]) => gated('console', () => {
      cell.value = sql;
      return { results: [], mutated: true, rolledBack: false, changes: 1 };
    }),
    exportDatabase: () => new TextEncoder().encode(JSON.stringify(cell.value)),
    ...(engine === 'native' ? {
      runQuery: ([sql]: unknown[]) => (sql === 'COMMIT'
        ? gated('save', () => { exec(sql); cell.file = cell.value; return []; })
        : sql === 'BEGIN' ? gated('begin', () => exec(sql)) : exec(sql))
    } : {})
  }), {
    readDatabaseBytes: async () => gated('open', () => new Uint8Array([1, 2, 3])) as Promise<Uint8Array>,
    saveDatabase: async (_path: string, bytes: Uint8Array) => {
      await gated('save', () => { cell.file = JSON.parse(new TextDecoder().decode(bytes)); });
    },
    nativeStopConsole: async () => 'idle',
    setUnsavedState: async (_unsaved: boolean, count: number) => { told.push(count); }
  }, hostOptions);
  const tick = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
  const editTo = (value: unknown, label?: string) =>
    made.host.invoke('updateCellBatch', ['t', [{ rowId: 1, column: 'c', value }], label, 1048576]);
  const undo = () => made.host.invoke('triggerUndo', []);
  const redo = () => made.host.invoke('triggerRedo', []);
  const isDirty = () => made.host.hasUnsavedChanges();
  return { ...made, cell, hold, tick, editTo, undo, redo, isDirty, told };
}

for (const engine of ENGINES) {
  test(`a change on its way is unsaved work: at once for its tab, for the shell once it takes long (${engine})`, async (t) => {
    const { host, hold, editTo, undo, told } = await cellHost(engine);
    const dbId = host.activeDatabaseId()!;
    const unsaved = () => [host.hasUnsavedWork(dbId), host.listDatabases()[0].isDirty];
    let drawn = 0;
    host.setWebviewMethods({ refreshContent: async () => ({ success: true }), databasesChanged: async () => { drawn += 1; } });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
    // Out for as long as the test holds it, then answered or refused.
    const slow = async (call: 'edit' | 'undo' | 'save' | 'console' | 'metadata', ask: () => Promise<unknown>, answer?: Error) => {
      told.length = 0;
      const release = hold(call);
      const asked = ask().then(() => 'answered', () => 'refused');
      await settle();
      const seen = { atOnce: unsaved(), told: [] as number[], outcome: '' };
      t.mock.timers.tick(199);
      assert.deepEqual(told, [], 'a quick change costs no message');
      const before = drawn;
      t.mock.timers.tick(1);
      await settle();
      assert.equal(drawn, before, 'the tabs are for what is answered');
      seen.told = told.splice(0);
      release(answer);
      seen.outcome = await asked;
      await settle();
      return seen;
    };

    assert.deepEqual(await slow('edit', () => editTo('refused'), new Error('no')), { atOnce: [true, false], told: [1], outcome: 'refused' });
    assert.deepEqual([told, unsaved()], [[0], [false, false]], 'a refused change leaves nothing');
    assert.deepEqual(await slow('edit', () => editTo('typed')), { atOnce: [true, false], told: [1], outcome: 'answered' });
    assert.deepEqual([[...new Set(told)], unsaved()], [[1], [true, true]], 'counted without a moment between');
    // The history is back at the last Save as the undo is asked for, the engine when it answers.
    assert.deepEqual(await slow('undo', undo), { atOnce: [true, false], told: [1], outcome: 'answered' });
    assert.deepEqual([told.at(-1), unsaved()], [0, [false, false]]);
    // The page's word that a change is coming, before the host is asked for it.
    const asked = host.changeComing();
    assert.deepEqual(unsaved(), [true, false]);
    asked();
    assert.deepEqual(unsaved(), [false, false]);

    told.length = 0;
    await editTo('quick');
    const pushed = told.length;
    t.mock.timers.tick(10_000);
    assert.deepEqual([told.at(-1), told.length], [1, pushed]);
    // A Save changes nothing in the database.
    assert.deepEqual(await slow('save', () => host.saveToDisk()), { atOnce: [true, true], told: [], outcome: 'answered' });
    assert.deepEqual([told.at(-1), unsaved()], [0, [false, false]]);

    // Closed under it: the database is gone from the count, and nothing is said of it later.
    const release = hold('edit');
    const lost = editTo('lost').then(() => 'answered', () => 'refused');
    await settle();
    t.mock.timers.tick(200);
    assert.equal(told.at(-1), 1);
    await host.closeDatabase(dbId);
    assert.deepEqual([told.at(-1), host.hasUnsavedWork(dbId)], [0, false]);
    release();
    assert.equal(await lost, 'refused');
    await settle();
    t.mock.timers.tick(10_000);
    assert.equal(told.at(-1), 0);
  });

  test(`a console run on its way is unsaved work unless its text can only read (${engine})`, async () => {
    const { host, hold, tick } = await cellHost(engine);
    const dbId = host.activeDatabaseId()!;
    const counted = async (sql: string, options = {}) => {
      const release = hold('console');
      const run = host.invoke('runConsole', [sql, options]).catch(() => {});
      await tick();
      const answer = host.hasUnsavedWork(dbId);
      release(new Error('refused before it ran'));
      await run;
      assert.equal(host.hasUnsavedWork(dbId), false, sql);
      return answer;
    };
    for (const sql of ['SELECT 1', '  values (1);  ', 'explain DELETE FROM t']) assert.equal(await counted(sql), false, sql);
    assert.equal(await counted('DELETE FROM t', { explain: true }), false);
    for (const sql of ['UPDATE t SET c = 1', 'SELECT 1; DELETE FROM t', 'WITH a AS (SELECT 1) DELETE FROM t', 'PRAGMA user_version = 3', 'selection', '']) {
      assert.equal(await counted(sql), true, sql);
    }
  });
}

test('changes asked for right after a Save reach the engine in the order they were asked for', async () => {
  const reached: unknown[] = [];
  let begun = 0;
  const { host } = await hostOn('native', (exec) => ({
    runQuery: async ([sql]: unknown[]) => {
      if (sql === 'BEGIN') await new Promise(resolve => setTimeout(resolve, 20));
      try { return exec(sql); } finally { if (sql === 'BEGIN') begun += 1; }
    },
    updateCellBatch: (args) => {
      const [change] = decodeCellEditsForTest(args[1] as Parameters<typeof decodeCellEditsForTest>[0]);
      reached.push(change.value);
      return { history: { id: reached.length, bytes: 100, cells: 1, rows: 1 }, moved: [] };
    }
  }));
  const change = (value: string) => host.invoke('updateCellBatch', ['t', [{ rowId: 1, column: 'c', value }], undefined, 1048576]);
  const asked = [change('first'), change('second')];
  while (begun === 0) await new Promise(resolve => setTimeout(resolve, 1));
  // The session is open now, and the second change may not have been sent yet.
  await new Promise(resolve => setTimeout(resolve, 5));
  asked.push(change('third'));
  await Promise.all(asked);
  assert.deepEqual(reached, ['first', 'second', 'third']);
});

test('a change waits for the BEGIN of one asked for before it, though another has opened the session', async () => {
  const { host, cell, hold, tick } = await cellHost('native');
  const answered: string[] = [];
  const change = (value: string) => host.invoke('updateCellBatch', ['t', [{ rowId: 1, column: 'c', value }], undefined, 1048576])
    .then(() => { answered.push(value); });
  await change('saved');
  const commit = hold('save');
  const save = host.saveToDisk();
  await tick();
  // Sent behind the COMMIT: its own frame opens the next session.
  const opens = change('opens the session');
  const answer = hold('edit');
  commit();
  await save;
  const begin = hold('begin');
  const second = change('second');
  answer();
  await opens;
  const third = change('third');
  begin();
  await Promise.all([second, third]);
  assert.deepEqual(answered, ['saved', 'opens the session', 'second', 'third']);
  assert.equal(cell.value, 'third');
});

for (const engine of ENGINES) {
  test(`what is asked for while Refresh From Disk runs waits for it and is refused by name (${engine})`, async () => {
    const made = await cellHost(engine);
    const { host, cell, hold, tick, editTo, isDirty } = made;
    const reloaded = hold('open');
    const refresh = host.refreshFromDisk();
    await tick();
    const answers: string[] = [];
    const asked = Object.entries({
      edit: () => editTo('typed meanwhile'), undo: made.undo, run: () => host.invoke('runConsole', ['from the console', {}]), save: () => host.saveToDisk()
    }).map(([what, ask]) => ask().then((answer: unknown) => { answers.push(what + ': ' + JSON.stringify(answer)); }, (error: Error) => { answers.push(what + ': ' + error.message); }));
    await tick();
    assert.deepEqual(answers, []);
    reloaded();
    await refresh;
    await Promise.all(asked);
    assert.equal(answers.length, 4);
    for (const answer of answers) assert.match(answer, /the database "a\.db" was reloaded meanwhile/);
    assert.deepEqual([cell.value, cell.file, isDirty()], ['original', 'original', false]);
    await editTo('after');
    assert.deepEqual([cell.value, isDirty()], ['after', true]);
  });

  test(`Refresh From Disk asks about a change that was still on its way (${engine})`, async () => {
    const questions: unknown[] = [];
    let discard = false;
    const { host, cell, hold, tick, editTo, isDirty } = await cellHost(engine, { confirmAction: async (question: unknown) => { questions.push(question); return discard; } });
    const edited = hold('edit');
    const edit = editTo('typed');
    const refresh = host.refreshFromDisk();
    await tick();
    assert.equal(questions.length, 0);
    edited();
    await edit;
    assert.deepEqual(await refresh, { cancelled: true });
    assert.deepEqual([questions.length, cell.value, isDirty()], [1, 'typed', true]);
    // Two at once: the second reads the file again, with nothing left to ask about.
    discard = true;
    await Promise.all([host.refreshFromDisk(), host.refreshFromDisk()]);
    assert.deepEqual([questions.length, isDirty()], [2, false]);
  });
}

for (const engine of ENGINES) {
  test(`a console run that waits for a cell edit still comes before the Save or undo asked for after it (${engine})`, async () => {
    for (const next of ['save', 'undo']) {
      const { host, cell, hold, tick, undo, isDirty } = await cellHost(engine);
      initDesktopApi(host as Parameters<typeof initDesktopApi>[0]);
      const read = hold('metadata');
      const edited = backendApi.updateCell('t', 1, 'c', 'typed', null);
      const run = host.invoke('runConsole', ['from the console', {}]);
      await tick();
      const after = next === 'save' ? host.saveToDisk() : undo();
      await tick();
      read();
      await Promise.all([edited, run]);
      const answer = await after as { success?: boolean; performed?: boolean };
      assert.equal(cell.value, 'from the console');
      if (next === 'save') assert.deepEqual([answer.success, cell.file, isDirty()], [true, 'from the console', false]);
      else assert.equal(answer.performed, false, 'nothing undoes what a console run did');
    }
  });
}

for (const engine of ENGINES) {
  test(`a console run stopped while it waits for a cell edit holds up nothing asked for after it (${engine})`, async () => {
    const { host, cell, hold, tick, isDirty } = await cellHost(engine);
    initDesktopApi(host as Parameters<typeof initDesktopApi>[0]);
    const read = hold('metadata');
    const edited = backendApi.updateCell('t', 1, 'c', 'typed', null);
    const run = host.invoke('runConsole', ['from the console', {}]);
    await tick();
    const save = host.saveToDisk();
    await tick();
    assert.equal((await host.stopConsoleRun(false)).outcome, 'stopped');
    assert.equal((await run as { stopped: boolean }).stopped, true);
    read();
    await edited;
    assert.equal((await save).success, true);
    assert.deepEqual([cell.value, cell.file, isDirty()], ['typed', 'typed', false]);
    assert.equal(host.hasUnsavedWork(host.activeDatabaseId()!), false);
    await host.invoke('runConsole', ['from the console', {}]);
    assert.equal(cell.value, 'from the console');
  });
}

test('opening a file keeps the empty database while a console run is making something in it', async () => {
  const made = createDeferred<unknown>();
  const { host } = makeHost({ runConsole: () => made.promise });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  const run = host.invoke('runConsole', ['CREATE TABLE made AS SELECT 1', {}]);
  await host.openFromShellPath('/tmp/a.db');
  made.resolve({ results: [], mutated: true, rolledBack: false, changes: 1 });
  assert.equal((await run as { mutated: boolean }).mutated, true);
  assert.deepEqual(host.listDatabases().map(d => [d.name, d.isDirty]), [['untitled.db', true], ['a.db', false]]);
});

test('a console run waits for a change whose BEGIN is still on its way', async () => {
  const { host, cell, hold, tick, editTo } = await cellHost('native');
  const begin = hold('begin');
  const edited = editTo('edited');
  const run = host.invoke('runConsole', ['from the console', {}]);
  await tick();
  begin();
  await Promise.all([edited, run]);
  assert.equal(cell.value, 'from the console', 'the run came last');
});

for (const engine of ENGINES) {
  test(`undo pressed while a change is on its way takes back that change (${engine})`, async () => {
    const { cell, hold, tick, editTo, undo, redo, isDirty } = await cellHost(engine);
    await editTo('first');
    const release = hold('edit');
    const clear = editTo(null, 'Clear cells');
    const pressed = undo();
    await tick();
    release();
    await clear;
    assert.deepEqual(await pressed, { performed: true });
    assert.deepEqual([cell.value, isDirty()], ['first', true]);
    await undo();
    assert.deepEqual([cell.value, isDirty()], ['original', false]);
    await redo();
    await redo();
    assert.deepEqual([cell.value, isDirty()], [null, true]);
    // A change that was refused leaves the one before it to undo.
    const refuse = hold('edit');
    const refused = assert.rejects(editTo('third'), /no space/);
    const next = undo();
    await tick();
    refuse(new Error('no space'));
    await refused;
    assert.deepEqual(await next, { performed: true });
    assert.equal(cell.value, 'first');
  });

  test(`undo and redo pressed while a Save runs leave a database that differs from its file (${engine})`, async () => {
    const { host, cell, hold, tick, editTo, undo, redo, isDirty } = await cellHost(engine);
    await editTo('first');
    await editTo('second');
    const during = async (press: () => Promise<unknown>) => {
      const release = hold('save');
      const save = host.saveToDisk();
      await tick();
      const step = press();
      await tick();
      release();
      assert.equal((await save).success, true);
      assert.deepEqual(await step, { performed: true });
    };
    await during(undo);
    assert.deepEqual([cell.file, cell.value, isDirty()], ['second', 'first', true]);
    await undo();
    await during(redo);
    assert.deepEqual([cell.file, cell.value, isDirty()], ['original', 'first', true]);
    await host.saveToDisk();
    assert.deepEqual([cell.file, cell.value, isDirty()], ['first', 'first', false]);
  });

  test(`a Save asked for while an undo runs saves what the undo leaves (${engine})`, async () => {
    const { host, cell, hold, tick, editTo, undo, isDirty } = await cellHost(engine);
    await editTo('first');
    await editTo('second');
    const refuse = hold('undo');
    const refused = assert.rejects(undo(), /refused/);
    const first = host.saveToDisk();
    await tick();
    refuse(new Error('refused'));
    await refused;
    await first;
    assert.deepEqual([cell.file, cell.value, isDirty()], ['second', 'second', false]);
    const release = hold('undo');
    const step = undo();
    const second = host.saveToDisk();
    await tick();
    release();
    await Promise.all([step, second]);
    assert.deepEqual([cell.file, cell.value, isDirty()], ['first', 'first', false]);
  });

  test(`what waits for an undo does not reach a database closed meanwhile (${engine})`, async () => {
    const { host, cell, hold, tick, editTo, undo } = await cellHost(engine);
    await editTo('first');
    hold('undo');
    const waiting = [undo(), editTo('second'), host.saveToDisk()].map(call => assert.rejects(call, /closed/));
    await tick();
    await host.closeDatabase(host.activeDatabaseId()!);
    await Promise.all(waiting);
    assert.deepEqual([cell.file, cell.value], ['original', 'first']);
  });
}

for (const engine of ENGINES) {
  test(`a Save waits for the changes asked for before it, and saves them (${engine})`, async () => {
    const { host, cell, hold, tick, editTo, isDirty } = await cellHost(engine);
    const savedAfter = async (call: Parameters<typeof hold>[0], change: () => Promise<unknown>) => {
      const release = hold(call);
      const changed = change();
      let waiting = 0;
      let answered = false;
      const save = host.saveToDisk(null, () => { waiting += 1; }).then(result => { answered = true; return result; });
      await tick();
      assert.deepEqual([answered, waiting > 0], [false, true]);
      release();
      await changed;
      assert.equal((await save).success, true);
      return [cell.file, isDirty()];
    };
    // The first change since the last Save: nothing is unsaved until it is answered.
    assert.deepEqual(await savedAfter('edit', () => editTo('first')), ['first', false]);
    assert.deepEqual(await savedAfter('console', () => host.invoke('runConsole', ['written by a script'])), ['written by a script', false]);
    // As the grid edits a cell: it reads the cell's size before it asks for the change.
    initDesktopApi(host);
    const gridEdit = () => backendApi.updateCell('t', 1, 'c', 'typed', null);
    assert.deepEqual(await savedAfter('metadata', gridEdit), ['typed', false]);
    // Nothing to wait for: it says nothing.
    await editTo('last');
    await host.saveToDisk(null, () => assert.fail('no change is on its way'));
    assert.deepEqual([cell.file, isDirty()], ['last', false]);
  });

  test(`a change that is refused holds up neither a Save nor undo (${engine})`, async () => {
    const { host, cell, hold, tick, editTo, undo, isDirty } = await cellHost(engine);
    initDesktopApi(host);
    await editTo('first');
    const refuseEdit = hold('edit');
    const refusedEdit = assert.rejects(editTo('second'), /no space/);
    const save = host.saveToDisk();
    await tick();
    refuseEdit(new Error('no space'));
    await refusedEdit;
    await save;
    assert.deepEqual([cell.file, isDirty()], ['first', false]);
    const refuseRead = hold('metadata');
    const refusedRead = assert.rejects(backendApi.updateCell('t', 1, 'c', 'typed', null), /no such row/);
    const step = undo();
    await tick();
    refuseRead(new Error('no such row'));
    await refusedRead;
    assert.deepEqual(await step, { performed: true });
    assert.deepEqual([cell.value, isDirty()], ['original', true]);
  });
}

test('a console run that waits for an undo can be stopped, and none of it runs', async () => {
  const { host, hold, tick, editTo, undo, nativeLog } = await cellHost('native');
  await editTo('first');
  const release = hold('undo');
  const step = undo();
  const run = host.invoke('runConsole', ['DELETE FROM t']) as Promise<{ stopped: boolean; notice: string }>;
  await tick();
  assert.equal((await host.stopConsoleRun(false)).outcome, 'stopped');
  const { stopped, notice } = await run;
  assert.deepEqual([stopped, notice], [true, 'Stopped. The run was waiting for an earlier call on this database, and none of it ran.']);
  release();
  await step;
  await tick();
  assert.equal(nativeMethods(nativeLog!).includes('runConsole'), false);
});

for (const engine of ENGINES) {
  test(`a database whose oldest unsaved edits left the history stays Edited when the rest are undone (${engine})`, async () => {
    const MiB = 1024 * 1024;
    let ids = 0;
    const handlers = {
      updateCell: () => 1,
      deleteRows: () => ({ history: { id: ++ids, bytes: 30 * MiB, rows: 1 } }),
      undoModification: () => ({ success: true }),
      dropHistoryEntries: (args: unknown[]) => ({ dropped: (args[0] as number[]).length }),
      exportDatabase: () => new Uint8Array([1])
    };
    // 101 edits: the history holds 100, so one stays in the database.
    const edits = await hostOn(engine, handlers);
    for (let edit = 1; edit <= 101; edit++) await edits.host.invoke('updateCell', ['users', 1, 'name', `v${edit}`, null, 1048576]);
    while ((await edits.host.invoke('triggerUndo', []) as { performed: boolean }).performed) { /* all that is left */ }
    assert.equal(edits.host.hasUnsavedChanges(), true);
    await edits.host.saveToDisk();
    assert.equal(edits.host.hasUnsavedChanges(), false);
    // Two deletes of 30 MiB of history each against the 50 MiB limit.
    const deletes = await hostOn(engine, handlers);
    await deletes.host.invoke('deleteRows', ['users', [1]]);
    await deletes.host.invoke('deleteRows', ['users', [2]]);
    assert.deepEqual(await deletes.host.invoke('triggerUndo', []), { performed: true });
    assert.deepEqual(await deletes.host.invoke('triggerUndo', []), { performed: false, reason: 'empty' });
    assert.equal(deletes.host.hasUnsavedChanges(), true, 'the first delete is still in the database');
    // The control: nothing left the history, and all of it is undone.
    const control = await hostOn(engine, handlers);
    await control.host.invoke('updateCell', ['users', 1, 'name', 'v1', null, 1048576]);
    await control.host.invoke('triggerUndo', []);
    assert.equal(control.host.hasUnsavedChanges(), false);
  });
}

for (const engine of ENGINES) {
  test(`changes after an unsaved schema change are recorded past the history's limits, and none is refused (${engine})`, async () => {
    const MiB = 1024 * 1024;
    const applied: string[] = [];
    let ids = 0;
    const handlers = {
      addColumn: () => { applied.push('addColumn'); },
      updateCell: () => { applied.push('edit'); return 1; },
      replaceOversizedCell: () => { applied.push('replace'); return { success: true }; },
      deleteRows: () => { applied.push('delete'); return { history: { id: ++ids, bytes: 30 * MiB, rows: 1 } }; },
      undoModification: () => ({ success: true }),
      dropHistoryEntries: (args: unknown[]) => ({ dropped: (args[0] as number[]).length }),
      exportDatabase: () => new Uint8Array([1])
    };
    const { host } = await hostOn(engine, handlers);
    await host.invoke('addColumn', ['users', 'extra', 'TEXT', null]);
    for (let edit = 1; edit <= 120; edit++) await host.invoke('updateCell', ['users', 1, 'name', `v${edit}`, null, 1048576]);
    assert.equal(applied.length, 121);
    let undone = 0;
    while ((await host.invoke('triggerUndo', []) as { performed: boolean }).performed) undone++;
    assert.equal(undone, 100, 'the newest 100 are undone, the rest are still there');
    assert.equal(host.hasUnsavedChanges(), true);
    await host.saveToDisk();
    assert.equal(host.hasUnsavedChanges(), false);
    // The same by memory: a large cell replaced (its old value is not kept, so
    // no undo passes it), 60 MiB of history behind it, and a change after that.
    const large = await hostOn(engine, handlers);
    await large.host.invoke('replaceOversizedCell', ['users', 9, 'data', 'new', { storageClass: 'blob', byteLength: 14680064 }]);
    for (const row of [1, 2]) await large.host.invoke('deleteRows', ['users', [row]]);
    await large.host.invoke('updateCell', ['users', 3, 'name', 'last', null, 1048576]);
    assert.deepEqual(await large.host.invoke('triggerUndo', []), { performed: true });
    assert.equal(large.host.hasUnsavedChanges(), true);
  });
}

test('an edit after an undo sends the cut redo entries\' ids once they hold a MiB of history, with what waits', async () => {
  // A cut entry is unreachable, so a small one waits for the batch
  // (dropEngineHistory); a large one is sent with the edit that cut it.
  const drops: number[][] = [];
  const { host } = makeHost({
    updateCell: () => 1,
    undoModification: () => ({ success: true }),
    dropHistoryEntries: (args) => { drops.push(args[0] as number[]); return { dropped: (args[0] as number[]).length }; }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  for (const value of ['a', 'b', 'c']) await host.invoke('updateCell', ['users', 1, 'name', value, null, 1048576]);
  await host.invoke('triggerUndo', []);
  await host.invoke('triggerUndo', []);
  await settleDrops();
  assert.deepEqual(drops, [], 'an undo keeps the entry for redo');
  await host.invoke('updateCell', ['users', 1, 'name', 'd', null, 1048576]);
  await settleDrops();
  assert.deepEqual(drops, [], 'two small cut entries wait');
  await host.invoke('updateCell', ['users', 1, 'name', 'x'.repeat(600000), null, 1048576]);
  await host.invoke('triggerUndo', []);
  await host.invoke('updateCell', ['users', 1, 'name', 'e', null, 1048576]);
  await settleDrops();
  assert.deepEqual(drops, [[3, 2, 5]]);
});

test('a native drop opens no transaction and leaves the database clean', async () => {
  const drops: number[][] = [];
  const { host, nativeLog } = makeNativeHost({
    updateCell: () => 1,
    undoModification: () => ({ success: true }),
    redoModification: () => ({ success: true }),
    dropHistoryEntries: (args) => { drops.push(args[0] as number[]); return { dropped: (args[0] as number[]).length }; }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/drops.db');
  // An entry of a MiB or more: its cut is sent with the edit that cuts it.
  await host.invoke('updateCell', ['t', 1, 'c', 'a'.repeat(600000), 'o', 1048576]);
  await host.saveToDisk();
  await host.invoke('triggerUndo', []);
  await host.invoke('triggerRedo', []);
  assert.equal(host.hasUnsavedChanges(), false);
  await host.invoke('triggerUndo', []);
  await host.saveToDisk();
  assert.equal(host.hasUnsavedChanges(), false);
  const sqlBefore = nativeSql(nativeLog).length;
  // The redo entry is cut by a new edit's record, after the edit's own BEGIN.
  await host.invoke('updateCell', ['t', 1, 'c', 'b', 'o', 1048576]);
  await settleDrops();
  assert.deepEqual(drops, [[1]]);
  assert.deepEqual(nativeSql(nativeLog).slice(sqlBefore), ['BEGIN'], 'the drop itself sent no SQL');
  assert.equal(nativeMethods(nativeLog).includes('dropHistoryEntries'), true);
});

test('a refresh or reopen sends no drops for the old connection: its history went with it', async () => {
  const drops: number[][] = [];
  const handlers = {
    updateCell: () => 1,
    dropHistoryEntries: (args: unknown[]) => { drops.push(args[0] as number[]); return { dropped: (args[0] as number[]).length }; }
  };
  // Native: Refresh From Disk reopens the bound path on a new session.
  const native = makeNativeHost(handlers);
  await native.host.start();
  native.host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await native.host.openFromShellPath('/tmp/refresh-native.db');
  for (const value of ['a', 'b']) await native.host.invoke('updateCell', ['t', 1, 'c', value, 'o', 1048576]);
  await native.host.refreshFromDisk();
  await settleDrops();
  assert.equal(native.host.hasUnsavedChanges(), false);
  assert.equal(nativeMethods(native.nativeLog).includes('dropHistoryEntries'), false);
  // WebAssembly: the same refresh over a reread image.
  const wasm = makeHost(handlers, { readDatabaseBytes: async () => new Uint8Array([1]) });
  await wasm.host.start();
  wasm.host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await wasm.host.openFromShellPath('/tmp/refresh-wasm.db');
  for (const value of ['a', 'b']) await wasm.host.invoke('updateCell', ['t', 1, 'c', value, 'o', 1048576]);
  await wasm.host.refreshFromDisk();
  await settleDrops();
  assert.equal(wasm.posted.some(envelope => envelope.content.targetMethod === 'dropHistoryEntries'), false);
  assert.deepEqual(drops, []);
});

test('an auto-rolled-back mutation drops the old entries\' history: the connection lives on and holds it', async () => {
  const { txn, exec, mutate } = makeTxnFake('fork');
  const drops: number[][] = [];
  const { host } = makeNativeHost({
    initializeDatabase: () => { txn.open = false; return { isReadOnly: false, storage: 'memory' }; },
    runQuery: (args) => exec(args[0]),
    updateCell: () => mutate(),
    dropHistoryEntries: (args) => { drops.push(args[0] as number[]); return { dropped: (args[0] as number[]).length }; }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/auto-rollback.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'v1', 'o', 1048576]);
  await host.saveToDisk();
  await host.invoke('updateCell', ['t', 1, 'c', 'v2', 'v1', 1048576]);
  txn.autoRollbackNextMutation = true;
  await assert.rejects(() => host.invoke('updateCell', ['t', 1, 'c', 'v3', 'v2', 1048576]), /disk is full/);
  await settleDrops();
  // Both entries the fresh history no longer holds: the saved one and the
  // one the rollback took back.
  assert.deepEqual(drops.flat().sort(), [1, 2]);
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: false, reason: 'empty' });
});

/**
 * A native host whose console run ends the session transaction (its script's
 * COMMIT or ROLLBACK, executed on the txn fake), and whose engine answers
 * historyEntriesHeld from `held`.
 */
function makeConsoleHistoryHost() {
  const drops: number[][] = [];
  const undone: unknown[][] = [];
  const asked: number[][] = [];
  const state = { held: null as Set<number> | null, fail: false };
  const made = makeNativeHost({
    updateCell: () => 1,
    undoModification: (args) => { undone.push(args); return { success: true }; },
    redoModification: () => ({ success: true }),
    dropHistoryEntries: (args) => { drops.push(args[0] as number[]); return { dropped: (args[0] as number[]).length }; },
    historyEntriesHeld: (args) => {
      asked.push(args[0] as number[]);
      if (state.fail) throw new Error('engine gone');
      return { held: (args[0] as number[]).filter(id => state.held === null || state.held.has(id)) };
    },
    runConsole: (args) => {
      made.execTxnSql(String(args[0]));
      return { results: [], mutated: false, changes: 0, durationMs: 1 };
    }
  });
  made.host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  return { ...made, drops, undone, asked, state };
}

test('a console ROLLBACK that took back an entry\'s history reverts the undo history to the last Save', async () => {
  const { host, drops, undone, asked, state, txn } = makeConsoleHistoryHost();
  await host.start();
  await host.openFromShellPath('/tmp/console-rollback.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'a', 'o', 1048576]);   // entry 1
  await host.saveToDisk();
  await host.invoke('updateCell', ['t', 1, 'c', 'b', 'a', 1048576]);   // entry 2, in the new session
  // The engine took back entry 2's history with the ROLLBACK.
  state.held = new Set([1]);
  await host.invoke('runConsole', ['ROLLBACK', {}]);
  assert.equal(txn.open, false);
  assert.deepEqual(asked, [[1, 2]]);
  await settleDrops();
  assert.deepEqual(drops, [[2]]);
  assert.equal(host.hasUnsavedChanges(), false, 'the database is at its last Save, and so is the history');
  // Undo reaches the saved entry only, then nothing; no redo of entry 2.
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: true });
  assert.deepEqual(undone, [[1]]);
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: false, reason: 'empty' });
  assert.deepEqual(await host.invoke('triggerRedo', []), { performed: true });
  assert.deepEqual(await host.invoke('triggerRedo', []), { performed: false, reason: 'empty' });
});

test('a console ROLLBACK before any Save empties the history the engine no longer holds', async () => {
  const { host, drops, state } = makeConsoleHistoryHost();
  await host.start();
  await host.openFromShellPath('/tmp/console-rollback-unsaved.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'a', 'o', 1048576]);   // entry 1
  await host.invoke('updateCell', ['t', 1, 'c', 'b', 'a', 1048576]);   // entry 2
  state.held = new Set();
  await host.invoke('runConsole', ['ROLLBACK', {}]);
  await settleDrops();
  assert.deepEqual(drops.flat().sort(), [1, 2]);
  assert.equal(host.hasUnsavedChanges(), false);
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: false, reason: 'empty' });
});

test('a console run that ended the session with every entry held changes nothing (a COMMIT)', async () => {
  const { host, drops, undone, asked } = makeConsoleHistoryHost();
  await host.start();
  await host.openFromShellPath('/tmp/console-commit.db');
  await host.invoke('updateCell', ['t', 1, 'c', 'a', 'o', 1048576]);   // entry 1
  await host.invoke('updateCell', ['t', 1, 'c', 'b', 'a', 1048576]);   // entry 2
  await host.invoke('runConsole', ['COMMIT', {}]);                    // every id held
  assert.deepEqual(asked, [[1, 2]]);
  await settleDrops();
  assert.deepEqual(drops, []);
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: true });
  assert.deepEqual(undone, [[2]]);
});

test('a console run that leaves the session open, or none was open, does not ask', async () => {
  const { host, asked } = makeConsoleHistoryHost();
  await host.start();
  await host.openFromShellPath('/tmp/console-open.db');
  await host.invoke('runConsole', ['SELECT 1', {}]);                  // no session yet
  await host.invoke('updateCell', ['t', 1, 'c', 'a', 'o', 1048576]);
  await host.invoke('runConsole', ['SELECT 1', {}]);                  // session stays open
  assert.deepEqual(asked, []);
});

test('a failed historyEntriesHeld leaves the history as it was and the console answer intact', async () => {
  const { host, state, txn } = makeConsoleHistoryHost();
  const warnings: unknown[][] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args); };
  try {
    await host.start();
    await host.openFromShellPath('/tmp/console-held-fails.db');
    await host.invoke('updateCell', ['t', 1, 'c', 'a', 'o', 1048576]);   // entry 1
    state.held = new Set();
    // The engine cannot answer: the reconcile gives up, loudly, and changes nothing.
    state.fail = true;
    const answer = await host.invoke('runConsole', ['ROLLBACK', {}]);
    assert.deepEqual(answer, { results: [], mutated: false, changes: 0, durationMs: 1 });
    assert.equal(txn.open, false);
    assert.equal(warnings.some(args => /history entries survive failed/.test(String(args[0]))), true);
    assert.equal(host.hasUnsavedChanges(), true, 'history not reverted on a failed read');
  } finally {
    console.warn = warn;
  }
});

// ============================================================================
// The native grid page as packed bytes (native_read_page)
// ============================================================================
//
// A native page read goes over bridge.nativeReadPage with pageTransport
// 'packed'; the sidecar answers a plain page as packed rows
// (core/native/packed-page-frame.js), which the page reads into the rows that
// page would have carried. A page the reader declines is asked for again over
// nativeRpc, as rows; any JSON answer settles the call as native_rpc's does.

/** One packed row (sqlite_explorer_cell_pack's format): an INTEGER, then TEXT or a BLOB. */
function packedRow(integer: number, second: string | Uint8Array) {
  const text = typeof second === 'string' ? new TextEncoder().encode(second) : undefined;
  const blob = typeof second === 'string' ? undefined : second;
  const descriptors = 9 + (text ? 9 : 5 + blob!.length);
  const bytes = new Uint8Array(6 + descriptors + (text?.length ?? 0));
  const view = new DataView(bytes.buffer);
  bytes[0] = 1;
  bytes[1] = 2;
  view.setUint32(2, 6 + descriptors, true);
  bytes[6] = 1;
  view.setUint32(7, integer >>> 0, true);
  view.setInt32(11, integer < 0 ? -1 : 0, true);
  if (text) {
    bytes[15] = 3;
    view.setUint32(16, (second as string).length, true);
    view.setUint32(20, text.length, true);
    bytes.set(text, 24);
  } else {
    bytes[15] = 7;
    view.setUint32(16, blob!.length, true);
    bytes.set(blob!, 20);
  }
  return bytes;
}

function packedAnswer(messageId: string, rows: Uint8Array[]) {
  const head = { messageId, headers: ['a', 'b'], inlineCellBytes: 65, realTextChunks: 1, maxPageResponseBytes: 16 * 1024 * 1024 };
  const bytes = rows.reduce((sum, row) => sum + row.length, 0);
  return encodePackedPageFrame(head, rows.map((row) => [row]), 1, bytes, 16 * 1024 * 1024).subarray(4);
}

test('a native page crosses as packed bytes; a page the reader declines is asked for again as rows', async () => {
  const reads: Envelope[] = [];
  const asRows: unknown[] = [];
  let answer: (envelope: Envelope) => Uint8Array = () => new Uint8Array(0);
  const { host, nativeLog } = makeNativeHost({
    fetchTableData: (args) => { asRows.push(args[1]); return { headers: ['a', 'b'], rows: [[9, 'json']] }; },
    fetchSchema: () => ({ tables: [], views: [], indexes: [] })
  }, {}, {
    nativeReadPage: async (_dbId: string, json: string) => {
      const envelope = JSON.parse(json) as Envelope;
      reads.push(envelope);
      return answer(envelope);
    }
  });
  await host.start();
  host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
  await host.openFromShellPath('/tmp/a.db');

  answer = (envelope) => packedAnswer(envelope.content.messageId, [packedRow(5, 'ab'), packedRow(-3, '東京😀')]);
  const page = await host.invoke('fetchTableData', ['t', { limit: 10 }]);
  assert.deepEqual(page, { headers: ['a', 'b'], rows: [[5, 'ab'], [-3, '東京😀']], exactIntegerTexts: undefined });
  assert.equal(reads.length, 1);
  assert.equal(reads[0].content.targetMethod, 'fetchTableData');
  assert.deepEqual(reads[0].content.payload, ['t', { limit: 10, maxInlineCellBytes: 1048576, pageTransport: 'packed' }]);
  assert.equal(nativeMethods(nativeLog).includes('fetchTableData'), false, 'one round trip, over the page route');

  // A BLOB crosses the same way.
  answer = (envelope) => packedAnswer(envelope.content.messageId, [packedRow(5, 'ab'), packedRow(6, new Uint8Array([0, 255]))]);
  assert.deepEqual(await host.invoke('fetchTableData', ['b', { limit: 10 }]), { headers: ['a', 'b'], rows: [[5, 'ab'], [6, new Uint8Array([0, 255])]], exactIntegerTexts: undefined });
  assert.equal(reads.length, 2);
  assert.deepEqual(asRows, []);

  // TEXT that is not plain on the second row (it leads with a BOM): declined, and asked for again as rows.
  answer = (envelope) => packedAnswer(envelope.content.messageId, [packedRow(5, 'ab'), packedRow(6, '\ufeffx')]);
  assert.deepEqual(await host.invoke('fetchTableData', ['t', { limit: 10 }]), { headers: ['a', 'b'], rows: [[9, 'json']] });
  assert.deepEqual(asRows, [{ limit: 10, maxInlineCellBytes: 1048576 }]);
  // The rest of that table's pages go as rows at once; another table's are still packed.
  assert.deepEqual(await host.invoke('fetchTableData', ['t', { limit: 10, offset: 10 }]), { headers: ['a', 'b'], rows: [[9, 'json']] });
  assert.equal(reads.length, 3, 'the declined table is not asked for packed rows again');
  assert.deepEqual(asRows.at(-1), { limit: 10, offset: 10, maxInlineCellBytes: 1048576 });
  answer = (envelope) => packedAnswer(envelope.content.messageId, [packedRow(7, 'cd')]);
  assert.deepEqual(await host.invoke('fetchTableData', ['u', { limit: 10 }]), { headers: ['a', 'b'], rows: [[7, 'cd']], exactIntegerTexts: undefined });
  assert.equal(reads.length, 4);
  asRows.length = 0;

  // The sidecar's JSON answer settles the call: an error is the caller's.
  answer = (envelope) => new TextEncoder().encode(JSON.stringify({
    channel: 'rpc', content: { kind: 'response', messageId: envelope.content.messageId, success: false, errorMessage: 'no such table: t' }
  }));
  await assert.rejects(() => host.invoke('fetchTableData', ['v', {}]), /no such table: t/);
  assert.equal(asRows.length, 0, 'an error is not a decline');

  // A packed page for some other request is refused, never shown.
  answer = () => packedAnswer('rpc_other', [packedRow(1, 'x')]);
  await assert.rejects(() => host.invoke('fetchTableData', ['w', {}]), /answers another request/);
});

test('the page route\'s ERR_NATIVE_FILE_CHANGED retires the database as native_rpc\'s does', async () => {
  const { host, nativeLog, shell } = makeReplaceableNativeHost();
  await host.start();
  await host.openFromShellPath('/tmp/a.db');
  const [firstId] = nativeLog.openedIds;
  shell.replaced = true;
  await assert.rejects(() => host.invoke('fetchTableData', ['t', { limit: 10 }]), { name: 'DatabaseFileChangedError' });
  await settle();
  assert.deepEqual(nativeLog.closedIds, [firstId]);
  const envelopes = nativeLog.envelopes.length;
  await assert.rejects(() => host.invoke('fetchTableData', ['t', { limit: 10 }]), { name: 'DatabaseFileChangedError' });
  assert.equal(nativeLog.envelopes.length, envelopes, 'nothing more reaches the bridge');
});


/**
 * A host over fake workers that answer the check for shared memory as a
 * worker that shares it does (`shares`; else they leave it unanswered), and
 * count the page's messages off the pending word they are handed, as
 * worker.js does: each fake's `words` are the words it was handed, `after`
 * the messages sent after the first, and `uncounted` those that reached it
 * with none counted.
 */
function makePendingWordHost(shares: (index: number) => boolean, hostOptions: Record<string, unknown> = {}) {
  const posted: Envelope[] = [];
  const fakes: Array<{ words: Int32Array[]; uncounted: string[]; after: string[]; terminated: () => boolean }> = [];
  const { bridge, saved } = makeFakeBridge();
  const host = createDesktopHost({
    bridge,
    createWorker: () => {
      const worker = makeFakeWorker(withHistoryRoutes({
        initializeDatabase: () => ({ isReadOnly: false, storage: 'memory' }), ping: () => true, exportDatabase: () => new Uint8Array([1, 2, 3])
      }), posted);
      const fake = { words: [] as Int32Array[], uncounted: [] as string[], after: [] as string[], terminated: () => worker.terminated };
      const sharing = shares(fakes.length);
      fakes.push(fake);
      const post = worker.postMessage.bind(worker);
      worker.postMessage = (message: any) => {
        if (message?.channel === SHARED_WORDS_PROBE) {
          if (!sharing) return;
          Atomics.store(message.words, 0, message.nonce);
          queueMicrotask(() => worker.onmessage?.({ data: { channel: SHARED_WORDS_PROBE, nonce: message.nonce } }));
          return;
        }
        if (message?.channel === PENDING_WORD_CHANNEL) {
          fake.words.push(message.word);
          return;
        }
        if (fake.words.length > 0) {
          const kind = String(message?.content?.targetMethod ?? message?.op ?? message?.channel);
          fake.after.push(kind);
          if (Atomics.sub(fake.words[0], 0, 1) < 1) fake.uncounted.push(kind);
        }
        post(message);
      };
      return worker as unknown as Worker;
    },
    confirmAction: async () => true,
    ...hostOptions
  } as Parameters<typeof createDesktopHost>[0]);
  return { host, posted, saved, fakes };
}

test('a worker whose check found shared memory is handed one pending word, which counts every message posted to it; one whose check did not, none', async () => {
  // The scratch database's worker (taken by the first open) and the first
  // spare (taken by the second) share; the second spare does not.
  const { host, fakes } = makePendingWordHost((index) => index !== 2, { keepFileImages: true, prepareSpareWorker: true });
  await host.start();
  await host.openFromShellPath('/tmp/pending-first.db');
  await host.openFromShellPath('/tmp/pending-second.db');
  await host.invoke('ping', []);
  // A Save lets the kept image go (a 'drop'); a close asks for it back (a 'take').
  await host.saveToDisk();
  for (const entry of host.listDatabases()) if (entry.name === 'pending-first.db') await host.closeDatabase(entry.dbId);
  await settle();
  assert.equal(fakes.length, 3, fakes.length + ' workers');
  assert.deepEqual(fakes.map(fake => fake.words.length), [1, 1, 0], 'words handed to each worker');
  for (const [index, fake] of fakes.entries()) {
    assert.deepEqual(fake.uncounted, [], 'worker ' + index + ' was sent messages the page did not count');
    if (fake.words.length > 0) assert.equal(Atomics.load(fake.words[0], 0), 0, 'worker ' + index + "'s count");
  }
  for (const kind of ['initializeDatabase', 'take']) assert.ok(fakes[0].after.includes(kind), kind + ' was not sent to the first after the word: ' + fakes[0].after.join(', '));
  for (const kind of ['initializeDatabase', 'ping', 'drop']) assert.ok(fakes[1].after.includes(kind), kind + ' was not sent to the second after the word: ' + fakes[1].after.join(', '));
  const words = fakes.filter(fake => fake.words.length > 0).map(fake => fake.words[0]);
  assert.equal(new Set(words.map(word => word.byteOffset)).size, words.length, 'two workers hold one word');
});

test('a terminated worker gives its pending word back: past PENDING_WORDS opens and closes, each new worker is handed one, never handed out before while any is left, then the ones given back, oldest first', async () => {
  const { host, fakes } = makePendingWordHost(() => true);
  await host.start();
  for (let i = 0; i < PENDING_WORDS + 6; i++) {
    await host.openFromShellPath('/tmp/pending-cycle-' + i + '.db');
    await settle();
    for (const entry of host.listDatabases()) if (entry.name === 'pending-cycle-' + i + '.db') await host.closeDatabase(entry.dbId);
  }
  await settle();
  assert.ok(fakes.length > PENDING_WORDS, fakes.length + ' workers');
  assert.deepEqual(fakes.map((fake, index) => [index, fake.words.length]).filter(([, held]) => held !== 1), [], 'workers with no word, or more than one');
  // No word is held by two live workers.
  const live = fakes.filter(fake => !fake.terminated()).map(fake => fake.words[0].byteOffset);
  assert.equal(new Set(live).size, live.length);
  // Workers are terminated here in the order they were made.
  const handed = fakes.map(fake => fake.words[0].byteOffset);
  assert.equal(new Set(handed.slice(0, PENDING_WORDS)).size, PENDING_WORDS, 'a word given back was handed out while others never were');
  assert.deepEqual(handed.slice(PENDING_WORDS), handed.slice(0, handed.length - PENDING_WORDS));
});
