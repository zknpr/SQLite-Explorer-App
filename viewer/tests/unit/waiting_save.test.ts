/**
 * A Save that another program's lock refused (desktop-host.js waitToSave): the
 * host finishes it by itself once the lock is gone, saves nothing that was not
 * there when Save was pressed, and tells the page where it stands. The locks
 * themselves are the native lane's (scripts/lib/native-idle-lock.mjs).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { openSession } from './helpers/native-session-fake';

const SENTENCE = 'Another program is using "a.db", so its changes are not saved. They are kept: save again when that program is done.';
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** Longer than the host leaves between two tries. */
const TRY = 700;
const until = async (done: () => boolean, what: string) => {
  for (const end = Date.now() + 4000; !done(); await pause(10)) if (Date.now() > end) assert.fail('never: ' + what);
};
const save = (host: any) => host.saveToDisk(null, undefined, { waitForLock: true });

/** /tmp/a.db with one unsaved edit, and a Save of it refused by a lock. */
async function refused(options?: Record<string, unknown>, settings?: Record<string, unknown>) {
  const session = await openSession(options, settings);
  const { host, engine, edit } = session;
  await edit('one');
  engine.locked = true;
  assert.deepEqual(await save(host), { success: false, reason: 'waiting', savedAs: 'a.db' });
  return { ...session, dbId: host.activeDatabaseId() as string };
}

test('a Save refused by a lock is finished by itself, and says so until then', async () => {
  const { host, engine, told, titles, states, dbId } = await refused();
  assert.deepEqual(told.filter(([name]) => name === 'saveProgress'), [['saveProgress', { dbId, name: 'a.db', state: 'waiting' }]]);
  assert.deepEqual([host.hasUnsavedChanges(), titles.at(-1)], [true, 'a.db — Edited — SQLite Explorer']);
  const began = Date.now();
  await until(() => engine.commits().length === 4, 'three more tries');
  assert.ok(Date.now() - began >= 1400, 'the tries are about half a second apart');
  assert.deepEqual(engine.commits().map((content: any) => content.lockWait), [undefined, false, false, false], 'a try does not wait in SQLite');
  assert.deepEqual([states(), engine.saved], [['waiting'], []]);
  engine.locked = false;
  await until(() => !host.hasUnsavedChanges(), 'the Save');
  assert.deepEqual([states(), engine.saved, titles.at(-1)], [['waiting', 'saved'], [1], 'a.db — SQLite Explorer']);
  const sent = engine.commits().length;
  await pause(TRY);
  assert.equal(engine.commits().length, sent, 'nothing is tried after it');
});

// It never saves what was not there when Save was pressed.
const change = { edit: ['updateCell', ['t', 1, 'v', 'two']], 'a console write': ['runConsole', ['UPDATE t SET v = 1', {}]], 'a pragma change': ['setPragma', ['user_version', 3]], undo: ['triggerUndo', []] } as const;
for (const [what, [method, args]] of Object.entries(change)) {
  test(`${what} ends the wait without a Save, and the next Save writes both`, async () => {
    const { host, engine, states } = await refused();
    const tried = engine.commits().length;
    await host.invoke(method, args as any);
    engine.locked = false;
    await pause(TRY);
    assert.deepEqual([states(), engine.commits().length, engine.saved], [['waiting', 'changed'], tried, []]);
    assert.deepEqual(await save(host), { success: true, savedAs: 'a.db' });
    assert.deepEqual([states().at(-1), engine.saved], ['saved', [2]]);
  });
}

test('a redo ends the wait', async () => {
  const { host, engine, edit, states } = await openSession();
  await edit('one');
  await edit('two');
  await host.invoke('triggerUndo', []);
  engine.locked = true;
  await save(host);
  await host.invoke('triggerRedo', []);
  engine.locked = false;
  await pause(TRY);
  assert.deepEqual([states(), engine.saved], [['waiting', 'changed'], []]);
});

test('what only reads does not end the wait', async () => {
  const { host, engine, states } = await refused();
  await host.invoke('runConsole', ['SELECT * FROM t', {}]);
  await host.invoke('fetchTableCount', ['t', {}]);
  engine.locked = false;
  await until(() => engine.saved.length === 1, 'the Save');
  assert.deepEqual(states(), ['waiting', 'saved']);
});

test('a change asked for while the refused COMMIT is out is not saved by itself', async () => {
  const { host, engine, edit, states } = await openSession();
  await edit('one');
  engine.locked = true;
  let changed: Promise<unknown> | undefined;
  engine.before = async ({ payload }) => {
    if (payload[0] !== 'COMMIT' || changed) return;
    changed = edit('two');
    await pause(20);
  };
  await save(host);
  await changed;
  engine.locked = false;
  await pause(TRY + 100);
  assert.deepEqual([states(), engine.saved], [['waiting', 'changed'], []]);
});

test('a change that failed and took the unsaved ones with it leaves nothing to wait for', async () => {
  const { host, engine, edit, states } = await openSession();
  await edit('one');
  engine.locked = engine.endOnEdit = true;
  let changed: Promise<unknown> | undefined;
  engine.before = async ({ payload }) => {
    if (payload[0] !== 'COMMIT' || changed) return;
    changed = assert.rejects(edit('two'), /disk is full/);
    await pause(20);
  };
  await save(host);
  await changed;
  await pause(TRY);
  assert.deepEqual([states(), host.hasUnsavedChanges(), engine.commits().length], [['waiting', 'ended'], false, 1]);
});

test('a change asked for while a try is out: the try saves what Save was pressed for, and the change stays unsaved', async () => {
  const { host, engine, edit, states } = await refused();
  engine.locked = false;
  let changed: Promise<unknown> | undefined;
  engine.before = async ({ payload }) => {
    if (payload[0] !== 'COMMIT' || changed) return;
    changed = edit('two');
    await pause(20);
  };
  await until(() => changed !== undefined, 'the try');
  await changed;
  assert.deepEqual([states(), engine.saved, host.hasUnsavedChanges()], [['waiting', 'changed', 'saved'], [1], true]);
});

test('Cancel ends the wait and keeps the changes', async () => {
  const { host, engine, states, dbId } = await refused();
  host.cancelSave(dbId);
  engine.locked = false;
  await pause(TRY);
  assert.deepEqual([states(), engine.saved, host.hasUnsavedChanges()], [['waiting', 'cancelled'], [], true]);
  host.cancelSave(dbId);
  assert.equal(states().length, 2, 'nothing left to cancel');
});

test('Cancel while a try is out: the page is told last how that try ended', async () => {
  for (const [locked, last] of [[false, 'saved'], [true, 'cancelled']] as const) {
    const { host, engine, states, dbId } = await refused();
    engine.locked = locked;
    const tried = engine.commits().length;
    engine.before = async ({ payload }) => {
      if (payload[0] !== 'COMMIT') return;
      host.cancelSave(dbId);
      await pause(20);
    };
    await until(() => engine.commits().length > tried, 'the try');
    await pause(TRY);
    assert.deepEqual([states().at(-1), host.hasUnsavedChanges(), engine.commits().length], [last, locked, tried + 1]);
  }
});

// An undo of a very large change, or of a view's, keeps the transaction and its lock.
test('a Save with nothing unsaved but its transaction to end waits too', async () => {
  const { host, engine, edit, states } = await openSession();
  await edit('one');
  await host.invoke('triggerUndo', []);
  assert.equal(host.hasUnsavedChanges(), false);
  engine.locked = true;
  assert.deepEqual(await save(host), { success: false, reason: 'waiting', savedAs: 'a.db' });
  assert.equal(engine.open, true);
  engine.locked = false;
  await until(() => !engine.open, 'the end of the transaction');
  assert.deepEqual(states(), ['waiting', 'saved']);
});

test('nor does Auto-Commit leave that transaction open', async () => {
  const { host, engine, edit, states } = await openSession({}, { instantCommit: 'always' });
  engine.locked = true;
  await edit('one');
  await host.invoke('triggerUndo', []);
  assert.deepEqual([states().at(-1), host.hasUnsavedChanges(), engine.open], ['waiting', false, true]);
  engine.locked = false;
  await until(() => !engine.open, 'the end of the transaction');
  assert.equal(states().at(-1), 'saved');
});

test('Refresh From Disk: no try behind its question, and none after it discarded the changes', async () => {
  let answer = false;
  let asked = async () => {};
  const { host, engine, states } = await refused({ confirmAction: async () => { await asked(); return answer; } });
  const tried = engine.commits().length;
  engine.locked = false;
  asked = async () => { await pause(TRY); assert.equal(engine.commits().length, tried); };
  await host.refreshFromDisk();
  await until(() => engine.saved.length === 1, 'the Save after the question was answered no');
  assert.deepEqual(states(), ['waiting', 'saved']);

  await host.invoke('updateCell', ['t', 1, 'v', 'two']);
  engine.locked = true;
  await save(host);
  asked = async () => {};
  answer = true;
  await host.refreshFromDisk();
  engine.locked = false;
  await pause(TRY);
  assert.deepEqual([states().slice(2), engine.saved, host.hasUnsavedChanges()], [['waiting', 'ended'], [1], false]);
});

test('closing: no try while its question is open, none after it', async () => {
  const { host, engine, dbId } = await refused();
  const tried = engine.commits().length;
  engine.locked = false;
  const release = host.holdSave(dbId);
  await pause(TRY);
  assert.equal(engine.commits().length, tried);
  release();
  await host.closeDatabase(dbId);
  await pause(TRY);
  assert.deepEqual([engine.commits().length, engine.saved], [tried, []]);
});

test('no try while the page has a call out or a change coming', async () => {
  const { host, engine } = await refused();
  engine.locked = false;
  const tried = engine.commits().length;
  let answer = () => {};
  engine.before = ({ targetMethod }) => (targetMethod === 'fetchTableCount' ? new Promise<void>(resolve => { answer = resolve; }) : undefined);
  const count = host.invoke('fetchTableCount', ['t', {}]);
  await pause(TRY);
  assert.equal(engine.commits().length, tried, 'a count is out');
  const asked = host.changeComing();
  answer();
  await count;
  await pause(TRY);
  assert.equal(engine.commits().length, tried, 'a change is coming');
  asked();
  await until(() => engine.saved.length === 1, 'the Save');
});

test('Save pressed again starts over', async () => {
  const { host, engine, states } = await refused();
  assert.deepEqual(await save(host), { success: false, reason: 'waiting', savedAs: 'a.db' });
  engine.locked = false;
  assert.deepEqual(await save(host), { success: true, savedAs: 'a.db' });
  await pause(TRY);
  assert.deepEqual([states(), engine.saved, engine.commits().length], [['waiting', 'waiting', 'saved'], [1], 3]);
});

test('any other failure is a failure, of a Save and of a try', async () => {
  const { host, engine, edit, states } = await openSession();
  await edit('one');
  engine.failure = 'disk I/O error';
  await assert.rejects(save(host), { message: 'disk I/O error' });
  assert.deepEqual(states(), []);
  engine.locked = true;
  await save(host);
  engine.locked = false;
  await until(() => states().length === 2, 'the try');
  await pause(TRY);
  assert.deepEqual([states(), engine.commits().length], [['waiting', 'failed'], 3]);
  engine.locked = true;
  await save(host);
  engine.locked = false;
  await assert.rejects(save(host), { message: 'disk I/O error' });
  assert.deepEqual(states().slice(2), ['waiting', 'ended'], 'a Save that fails during the wait ends it');
});

test('a caller that needs the Save done gets the refusal at once, in plain words, and no later Save', async () => {
  const { host, engine, edit, states } = await openSession();
  await edit('one');
  engine.locked = true;
  await assert.rejects(host.saveToDisk(), { message: SENTENCE });
  await assert.rejects(host.invoke('exportDb', []) as Promise<unknown>, { message: SENTENCE });
  engine.locked = false;
  await pause(TRY);
  assert.deepEqual([states(), engine.saved, host.hasUnsavedChanges()], [[], [], true]);
});

test('an export that saves during the wait ends it', async () => {
  const { host, engine, states } = await refused();
  engine.locked = false;
  await host.invoke('exportDb', []);
  await pause(TRY);
  assert.deepEqual([states(), engine.saved, engine.commits().length], [['waiting', 'saved'], [1], 2]);
});

test('Auto-Commit waits too, and starts over with the next change', async () => {
  const { host, engine, edit, states, told } = await openSession({}, { instantCommit: 'always' });
  engine.locked = true;
  await edit('one');
  await edit('two');
  assert.deepEqual([states(), host.hasUnsavedChanges()], [['waiting', 'waiting'], true]);
  engine.refuseEdits = true;
  await assert.rejects(edit('three'), /CHECK constraint failed/);
  assert.deepEqual(states(), ['waiting', 'waiting', 'changed'], 'the refused change ended the wait and made no Save of its own');
  engine.refuseEdits = false;
  await edit('three');
  engine.locked = false;
  await until(() => !host.hasUnsavedChanges(), 'the Save');
  assert.deepEqual([states().slice(3), engine.saved], [['waiting', 'saved'], [3]]);
  assert.equal(told.some(([name]) => name === 'changeNotSaved'), false);
});

test('a database in the background goes on waiting, and what is told is about it', async () => {
  const { host, engine, told, dbId } = await refused();
  await host.openFromShellPath('/tmp/b.db');
  assert.notEqual(host.activeDatabaseId(), dbId);
  engine.locked = false;
  await until(() => engine.saved.length === 1, 'the Save');
  assert.deepEqual(told.filter(([name]) => name === 'saveProgress').at(-1), ['saveProgress', { dbId, name: 'a.db', state: 'saved' }]);
  assert.equal(host.listDatabases().find((database: any) => database.dbId === dbId)!.isDirty, false);
});
