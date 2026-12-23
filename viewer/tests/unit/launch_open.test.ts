/**
 * A window whose launch brings files (the shell holds them for its page,
 * bridge.opensWaiting) starts without the empty first database, and ends with
 * exactly what a window that started with it would have: the files open, or
 * the empty database when none did.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDesktopHost } from '../../core/ui/modules/desktop-host.js';

type Call = { method: string; worker: number; name?: unknown; content: boolean };
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 5));

/** The page's half: a host over fake workers and, with `native`, a fake sidecar. */
function launch(bridgeOverrides: Record<string, unknown> = {}, { native = false, workerFails = false } = {}) {
  const calls: Call[] = [];
  const workers: Array<{ terminated: boolean }> = [];
  const nativeCalls: string[] = [];
  const held: Array<() => void> = [];
  const control = { holdBoot: false, releaseBoot: () => { for (const go of held.splice(0)) go(); } };
  const bridge = {
    pickDatabase: async () => null,
    readDatabaseBytes: async (path: string) => {
      if (path.includes('missing')) throw new Error('No such file');
      return new Uint8Array([1, 2, 3]);
    },
    saveDatabase: async () => {}, saveFileAs: async () => null, saveDatabaseAs: async () => null,
    loadSettings: async () => ({}), saveSettings: async () => {},
    onMenu: () => {}, setTitle: async () => {},
    ...(native ? {
      nativeAvailable: async () => true,
      nativeOpen: async (path: string) => {
        nativeCalls.push(path);
        if (path.includes('missing')) throw new Error('ERR_NATIVE_OPEN');
        return { dbId: 'native-' + nativeCalls.length, boundPath: path };
      },
      nativeRpc: async (_dbId: string, envelope: string) => {
        const { messageId, targetMethod } = JSON.parse(envelope).content;
        const data = targetMethod === 'initializeDatabase' ? { isReadOnly: false, moduleCandidates: 0 } : [];
        return JSON.stringify({ channel: 'rpc', content: { kind: 'response', messageId, success: true, data } });
      },
      nativeClose: async () => {}
    } : {}),
    ...bridgeOverrides
  };
  const host = createDesktopHost({
    bridge,
    createWorker: () => {
      const index = workers.length;
      const worker = {
        terminated: false,
        onmessage: null as null | ((event: { data: unknown }) => void),
        onerror: null,
        postMessage(message: any) {
          if (message?.channel !== 'rpc') return;
          const { messageId, targetMethod, payload } = message.content;
          const content = payload[1]?.content instanceof Uint8Array;
          calls.push({ method: targetMethod, worker: index, name: payload[0], content });
          const answer = () => {
            if (worker.terminated) return;
            worker.onmessage?.({ data: { channel: 'rpc', content: workerFails
              ? { kind: 'response', messageId, success: false, errorMessage: 'sql.js did not load' }
              : { kind: 'response', messageId, success: true, data: { isReadOnly: false } } } });
          };
          if (control.holdBoot && targetMethod === 'initializeDatabase' && !content) held.push(answer);
          else queueMicrotask(answer);
        },
        terminate() { worker.terminated = true; }
      };
      workers.push(worker);
      return worker as unknown as Worker;
    }
  } as unknown as Parameters<typeof createDesktopHost>[0]);
  const shown: string[] = [];
  host.setWebviewMethods({ refreshContent: async (name: unknown) => { shown.push(String(name)); return { success: true }; } });
  const names = () => host.listDatabases().map(database => database.name + (database.isActive ? '*' : ''));
  return { host, calls, workers, nativeCalls, shown, names, control };
}

test('a launch with a file starts no WebAssembly worker, and its native open is the only database', async () => {
  const { host, workers, nativeCalls, names, shown } = launch({ opensWaiting: async () => true }, { native: true });
  await host.start();
  assert.deepEqual(names(), []);
  assert.equal(host.activeDatabaseId(), null);
  await host.openFromShellPath('/tmp/a.db');
  await host.ensureDatabase();
  assert.deepEqual(names(), ['a.db*']);
  assert.deepEqual(nativeCalls, ['/tmp/a.db']);
  assert.deepEqual(shown, ['a.db']);
  assert.equal(workers.length, 0);
});

test('without the native engine the file opens in a worker of its own', async () => {
  const { host, workers, calls, names } = launch({ opensWaiting: async () => true });
  await host.start();
  assert.equal(workers.length, 0);
  await host.openFromShellPath('/tmp/a.db');
  await host.ensureDatabase();
  assert.deepEqual(names(), ['a.db*']);
  assert.deepEqual(calls.filter(call => call.method === 'initializeDatabase'), [{ method: 'initializeDatabase', worker: 0, name: 'a.db', content: true }]);
  assert.equal(workers.length, 1);
});

test('a file the native engine does not open is opened by WebAssembly, in a worker of its own', async () => {
  const refused: string[] = [];
  const { host, workers, calls, names, shown } = launch({
    opensWaiting: async () => true,
    nativeOpen: async (path: string) => { refused.push(path); throw new Error('ERR_NATIVE_OPEN'); }
  }, { native: true });
  await host.start();
  await host.openFromShellPath('/tmp/a.db');
  await host.ensureDatabase();
  assert.deepEqual(refused, ['/tmp/a.db'], 'the native engine was asked, once');
  assert.deepEqual(names(), ['a.db*']);
  assert.deepEqual(shown, ['a.db']);
  assert.deepEqual(calls.filter(call => call.method === 'initializeDatabase'), [{ method: 'initializeDatabase', worker: 0, name: 'a.db', content: true }]);
  assert.equal(workers.length, 1);
});

test('a file that does not open leaves the window with the empty database, and says why', async () => {
  for (const native of [true, false]) {
    const { host, names, shown, calls } = launch({ opensWaiting: async () => true }, { native });
    await host.start();
    await assert.rejects(host.openFromShellPath('/tmp/missing.db'), /No such file/);
    // Shown before the open rejects: what the page then writes on the status line stays.
    assert.deepEqual(names(), ['untitled.db*']);
    assert.deepEqual(shown, ['untitled.db']);
    await host.ensureDatabase();
    assert.equal(calls.filter(call => call.method === 'initializeDatabase' && !call.content).length, 1, 'started once');
    // The next file of the same launch replaces it, as in any window.
    await host.openFromShellPath('/tmp/b.db');
    assert.deepEqual(names(), ['b.db*']);
  }
});

test('a launch whose files never came gets the empty database when the page asks', async () => {
  const { host, names, shown } = launch({ opensWaiting: async () => true });
  await host.start();
  await host.ensureDatabase();
  assert.deepEqual(names(), ['untitled.db*']);
  assert.deepEqual(shown, ['untitled.db']);
});

test('the empty database is not started while an open is under way, nor kept beside one that finished first', async () => {
  let letRead = () => {};
  const read = new Promise<void>(resolve => { letRead = resolve; });
  const slow = launch({ opensWaiting: async () => true, readDatabaseBytes: async () => { await read; return new Uint8Array([1]); } });
  await slow.host.start();
  const open = slow.host.openFromShellPath('/tmp/a.db');
  await settle();
  await slow.host.ensureDatabase();
  assert.deepEqual(slow.names(), [], 'the open under way brings the database');
  letRead();
  await open;
  assert.deepEqual(slow.names(), ['a.db*']);

  const late = launch({ opensWaiting: async () => true });
  late.control.holdBoot = true;
  await late.host.start();
  const ensured = late.host.ensureDatabase();
  await settle();
  await late.host.openFromShellPath('/tmp/b.db');
  late.control.releaseBoot();
  await ensured;
  assert.deepEqual(late.names(), ['b.db*'], 'the file stays active and the empty database is gone');
  assert.equal(late.workers.filter(worker => !worker.terminated).length, 1);
});

test('no file waiting, a failed question or a shell without it: the window starts with the empty database', async () => {
  for (const overrides of [{ opensWaiting: async () => false }, { opensWaiting: async () => { throw new Error('gone'); } }, {}]) {
    const { host, names, workers } = launch(overrides, { native: true });
    await host.start();
    assert.deepEqual(names(), ['untitled.db*']);
    await host.ensureDatabase();
    assert.equal(workers.length, 1);
    await host.openFromShellPath('/tmp/a.db');
    assert.deepEqual(names(), ['a.db*']);
    assert.equal(workers[0].terminated, true);
  }
});

test('a launch opens its file natively where WebAssembly does not start, and reports both failures where neither works', async () => {
  const works = launch({ opensWaiting: async () => true }, { native: true, workerFails: true });
  await works.host.start();
  await works.host.openFromShellPath('/tmp/a.db');
  assert.deepEqual(works.names(), ['a.db*']);

  const fails = launch({ opensWaiting: async () => true }, { native: true, workerFails: true });
  await fails.host.start();
  await assert.rejects(fails.host.openFromShellPath('/tmp/missing.db'), /No such file/, 'the open keeps its own reason');
  await assert.rejects(fails.host.ensureDatabase(), /sql\.js did not load/);
  assert.deepEqual(fails.names(), []);
});
