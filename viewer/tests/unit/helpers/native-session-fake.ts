import { createDesktopHost } from '../../../core/ui/modules/desktop-host.js';

/** The code core/native/native-host.js names a COMMIT with that another program's lock refused (NATIVE_COMMIT_LOCKED). */
export const COMMIT_LOCKED = 'ERR_NATIVE_COMMIT_LOCKED';

type Content = Record<string, any>;

/**
 * A native database as the desktop host sees one: its session transaction and
 * what the sidecar says of it (core/native/native-host.js), with a lock of
 * another program's a test can set. `sent` is every request in order.
 */
export function makeSessionFake() {
  const engine = {
    open: false,
    /** Another program reads the file: a COMMIT is refused and its transaction kept. */
    locked: false,
    /** What a COMMIT fails with besides, with its transaction kept. */
    failure: null as string | null,
    /** Every edit is refused by a constraint. */
    refuseEdits: false,
    /** Every edit fails so that SQLite rolls the transaction back. */
    endOnEdit: false,
    /** The changes the engine made, and how many of them the file holds since each COMMIT. */
    pending: [] as string[],
    saved: [] as number[],
    sent: [] as Content[],
    /** What an undo or a redo adds to its answer. */
    replaySays: undefined as Content | undefined,
    commits: () => engine.sent.filter(content => content.targetMethod === 'runQuery' && content.payload[0] === 'COMMIT'),
    before: undefined as undefined | ((content: Content) => unknown)
  };
  let id = 0;
  const answer = (content: Content): Content => {
    const { targetMethod, payload } = content;
    const ok = (data: unknown, more?: Content) => ({ success: true, data, ...more });
    if (content.inSession) engine.open = true;
    switch (targetMethod) {
      case 'initializeDatabase': return ok({ isReadOnly: false, storage: 'native' });
      case 'ping': return ok(true, { nativeSession: { open: engine.open } });
      case 'runQuery':
        if (payload[0] === 'BEGIN') {
          if (engine.open) return { success: false, errorMessage: 'cannot start a transaction within a transaction' };
          engine.open = true;
        }
        if (payload[0] === 'ROLLBACK') engine.open = false;
        if (payload[0] === 'COMMIT') {
          if (engine.locked) {
            return { success: false, errorMessage: 'database is locked (SQLITE_BUSY: another connection holds a write lock on this file)', error: { code: COMMIT_LOCKED }, nativeSession: { open: true } };
          }
          if (engine.failure) return { success: false, errorMessage: engine.failure, nativeSession: { open: true } };
          engine.open = false;
          engine.saved.push(engine.pending.length);
        }
        return ok([]);
      case 'updateCellBatch':
        if (engine.endOnEdit) {
          engine.open = false;
          return { success: false, errorMessage: 'database or disk is full', nativeSession: { open: false } };
        }
        if (engine.refuseEdits) return { success: false, errorMessage: 'CHECK constraint failed', nativeSession: { open: true } };
        engine.pending.push('edit');
        return ok({ history: { id: ++id, bytes: 100, cells: 1, rows: 1 }, moved: [] });
      case 'undoHistoryEntry': case 'redoHistoryEntry': {
        if (engine.replaySays?.nativeSession?.open === false) engine.open = false;
        engine.pending.push('replay');
        return ok({ performed: true }, engine.replaySays);
      }
      case 'runConsole': {
        const mutated = /^(INSERT|UPDATE|DELETE)/.test(payload[0]);
        if (mutated) engine.pending.push('console');
        return ok({ results: [], mutated, statements: 1, rolledBack: false, committed: false }, { nativeSession: { open: engine.open } });
      }
      case 'setPragma':
        engine.pending.push('pragma');
        return ok({ previous: 0, value: 1 });
      case 'getPragmas': return ok({});
      default: return ok([]);
    }
  };
  let databases = 0;
  const bridge: Record<string, any> = {
    nativeAvailable: async () => true,
    nativeOpen: async (path: string) => ({ dbId: `db_${databases++}`, boundPath: path }),
    nativeRpc: async (_dbId: string, json: string) => {
      const { content } = JSON.parse(json);
      engine.sent.push(content);
      await engine.before?.(content);
      return JSON.stringify({ channel: 'rpc', content: { kind: 'response', messageId: content.messageId, ...answer(content) } });
    },
    nativeClose: async () => {},
    nativeExportDatabase: async () => ({ success: true, savedAs: 'copy.db' }),
    loadSettings: async () => ({}),
    saveSettings: async () => {},
    setTitle: async (title: string) => { titles.push(title); },
    setUnsavedState: async () => {},
    onMenu: () => {},
    pickDatabase: async () => null,
    readDatabaseBytes: async () => { throw new Error('not opened natively'); }
  };
  const titles: string[] = [];
  return { engine, bridge, titles };
}

/** The boot placeholder's worker. */
export function placeholderWorker(): any {
  const worker: any = {
    onmessage: null,
    onerror: null,
    postMessage(message: any) {
      if (message?.channel !== 'rpc') return;
      const { messageId } = message.content;
      queueMicrotask(() => worker.onmessage?.({ data: { channel: 'rpc', content: { kind: 'response', messageId, success: true, data: { isReadOnly: false } } } }));
    },
    terminate() {}
  };
  return worker;
}

/** A host with /tmp/a.db open on the fake; `told` is what the page was called with. */
export async function openSession(options: Record<string, unknown> = {}, settings: Record<string, unknown> = {}) {
  const { engine, bridge, titles } = makeSessionFake();
  bridge.loadSettings = async () => settings;
  const told: Array<[string, ...any[]]> = [];
  const host = createDesktopHost({ bridge, createWorker: placeholderWorker, confirmAction: async () => true, ...options } as any);
  host.setWebviewMethods(new Proxy({}, {
    get: (_target, name) => (name === 'then' ? undefined : async (...args: unknown[]) => { told.push([String(name), ...args]); return { success: true }; })
  }) as any);
  await host.start();
  await host.openFromShellPath('/tmp/a.db');
  const edit = (value: string) => host.invoke('updateCell', ['t', 1, 'v', value]);
  return { host, engine, bridge, titles, told, edit, 
    /** What the footer was told of the database's Saves: 'waiting', 'saved' and so on. */
    states: () => told.filter(([name]) => name === 'saveProgress').map(([, notice]) => notice.state) };
}
