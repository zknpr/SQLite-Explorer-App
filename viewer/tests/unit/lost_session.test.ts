/**
 * A session transaction SQLite ended by itself in a call that is no change and
 * no Save, as the desktop host takes it from any answer (desktop-host.js
 * noteLostSessions). What the sidecar counts is the native lane's
 * (scripts/lib/native-lost-session.mjs).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { openSession } from './helpers/native-session-fake';

/** openSession whose sidecar counts lost sessions: `lose()` ends the open one, and every answer from then on says so. */
async function losingSession() {
  const session = await openSession();
  const { engine, bridge } = session;
  let lost = 0;
  let failing: string | null = null;
  const { nativeRpc } = bridge;
  bridge.nativeRpc = async (dbId: string, json: string) => {
    const { content } = JSON.parse(json);
    const answer = JSON.parse(await nativeRpc(dbId, json));
    if (content.targetMethod === failing) {
      failing = null;
      lose();
      delete answer.content.data;
      Object.assign(answer.content, { success: false, errorMessage: 'disk I/O error' });
      if (answer.content.nativeSession) answer.content.nativeSession = { open: false };
    }
    if (lost > 0) answer.content.sessionsLost = lost;
    return JSON.stringify(answer);
  };
  const lose = () => { engine.open = false; engine.pending.length = 0; lost += 1; };
  return {
    ...session, lose,
    failNext: (method: string) => { failing = method; },
    losses: () => session.told.filter(([name]) => name === 'changesLost').map(([, notice]) => notice)
  };
}
const read = (host: any) => host.invoke('getTableInfo', ['t']);
/** The refresh noteLostSessions starts by itself. */
const settled = () => new Promise(resolve => setTimeout(resolve, 5));

test('a read that fails and takes the unsaved changes with it is told once, with its reason', async () => {
  const { host, edit, failNext, losses, engine } = await losingSession();
  await edit('one');
  failNext('getTableInfo');
  await assert.rejects(read(host), /disk I\/O error/);
  assert.equal(host.hasUnsavedChanges(), false);
  await read(host);
  assert.deepEqual(losses(), [{ dbId: host.activeDatabaseId(), name: 'a.db', reason: 'disk I/O error' }]);
  await edit('two');
  assert.equal(host.hasUnsavedChanges(), true);
  await host.saveToDisk();
  assert.deepEqual(engine.saved, [1], 'the Save holds the change made after it');
});

test('a console run refused before its first statement tells of them like a read', async () => {
  const { host, edit, failNext, losses, engine } = await losingSession();
  await edit('one');
  failNext('runConsole');
  await assert.rejects(host.invoke('runConsole', ["UPDATE t SET v = 'x'", {}]), /disk I\/O error/);
  assert.equal(host.hasUnsavedChanges(), false);
  assert.deepEqual(losses().map(loss => loss.reason), ['disk I/O error']);
  await edit('two');
  engine.pending.splice(0, engine.pending.length, 'edit');
  await host.saveToDisk();
  assert.deepEqual([engine.saved, losses().length], [[1], 1]);
});

test('one that no answer named is told with the next answer, before that one is recorded', async () => {
  const { host, edit, lose, losses } = await losingSession();
  await edit('one');
  lose();
  await edit('two');
  assert.deepEqual(losses().map(loss => loss.reason), [undefined]);
  assert.equal(host.hasUnsavedChanges(), true);
  assert.equal((await host.invoke('triggerUndo', []) as any).performed, true);
  assert.equal(host.hasUnsavedChanges(), false);
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: false, reason: 'empty' });
});

test('with nothing unsaved nothing is told', async () => {
  const { host, edit, lose, losses } = await losingSession();
  await edit('one');
  await host.saveToDisk();
  lose();
  await read(host);
  assert.deepEqual(losses(), []);
  assert.equal((await host.invoke('triggerUndo', []) as any).performed, true, 'the saved change can still be undone');
});

test('a Save that waits for another program ends, and is not called saved', async () => {
  const { host, edit, engine, failNext, losses, states } = await losingSession();
  await edit('one');
  engine.locked = true;
  assert.equal((await host.saveToDisk(null, undefined, { waitForLock: true }) as any).reason, 'waiting');
  failNext('getTableInfo');
  await assert.rejects(read(host), /disk I\/O error/);
  engine.locked = false;
  // Past its next try.
  await new Promise(resolve => setTimeout(resolve, 800));
  assert.deepEqual(states(), ['waiting', 'ended']);
  assert.equal(losses().length, 1);
  assert.deepEqual(engine.saved, []);
});

test('where the grid could not be read again, the next Save says it once more', async () => {
  const { host, edit, failNext } = await losingSession();
  await edit('one');
  let broken = true;
  host.setWebviewMethods({ refreshContent: async () => { if (broken) throw new Error('disk I/O error'); return { success: true }; } });
  failNext('getTableInfo');
  await assert.rejects(read(host), /disk I\/O error/);
  await settled();
  broken = false;
  await assert.rejects(host.saveToDisk(), /failed \(disk I\/O error\)/);
  await host.saveToDisk();
});
