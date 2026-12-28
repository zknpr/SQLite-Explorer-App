/**
 * An undo or a redo that left nothing in the native session transaction, which
 * the sidecar then ended (worker.js endUndoneTransaction), as the desktop host
 * takes its answer. What it does to the file's locks is the native lane's
 * (scripts/lib/native-idle-lock.mjs).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { openSession } from './helpers/native-session-fake';

const requests = (engine: any) => engine.sent.map((content: any) => (content.targetMethod === 'runQuery' ? content.payload[0] : content.targetMethod))
  .filter((name: string) => /BEGIN|COMMIT|Batch|Entry/.test(name));

test('the host takes the session for ended, and the next change begins one', async () => {
  const { host, engine, edit } = await openSession();
  await edit('one');
  engine.replaySays = { nativeSession: { open: false } };
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: true });
  assert.equal(host.hasUnsavedChanges(), false);
  await host.saveToDisk();
  engine.replaySays = undefined;
  assert.deepEqual(await host.invoke('triggerRedo', []), { performed: true });
  await host.saveToDisk();
  assert.deepEqual(requests(engine), ['BEGIN', 'updateCellBatch', 'undoHistoryEntry', 'BEGIN', 'redoHistoryEntry', 'COMMIT'],
    'the Save with nothing unsaved sent no COMMIT, and the redo began a session');
});

test('a history the engine could not write again leaves nothing to redo', async () => {
  const { host, engine, edit } = await openSession();
  await edit('one');
  engine.replaySays = { nativeSession: { open: false, historyLost: true } };
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: true });
  assert.deepEqual(await host.invoke('triggerRedo', []), { performed: false, reason: 'empty' });
  assert.equal(host.hasUnsavedChanges(), false);
});

/** Two edits at once: the first one's transaction is ended with nothing in it, and the answer to the second is lost. */
async function answerLostBehindRefused(isMade: boolean) {
  const session = await openSession();
  const { engine, bridge, edit } = session;
  await edit('saved');
  await session.host.saveToDisk();
  const { nativeRpc } = bridge;
  bridge.nativeRpc = async (dbId: string, json: string) => {
    const { content } = JSON.parse(json);
    if (content.targetMethod !== 'updateCellBatch') return nativeRpc(dbId, json);
    if (json.includes('refused')) {
      engine.open = false;
      return JSON.stringify({ channel: 'rpc', content: { kind: 'response', messageId: content.messageId, success: false, errorMessage: 'no', nativeSession: { open: false, heldNothing: true } } });
    }
    if (isMade) await nativeRpc(dbId, json);
    throw new Error('the engine did not answer in time');
  };
  const outcomes = await Promise.allSettled([edit('refused'), edit('lost')]);
  bridge.nativeRpc = nativeRpc;
  return { ...session, told: outcomes.map(outcome => (outcome as PromiseRejectedResult).reason?.message) };
}

test('a change whose answer is lost behind a refused one is unsaved, and said to be', async () => {
  const { host, engine, told } = await answerLostBehindRefused(true);
  assert.equal(told[0], 'no');
  assert.match(told[1], /may have been applied/);
  assert.equal(host.hasUnsavedChanges(), true);
  await host.saveToDisk();
  assert.equal(engine.saved.at(-1), 2, 'the Save writes it');
});

test('one that was not made leaves the undo history as it was', async () => {
  const { host, told } = await answerLostBehindRefused(false);
  assert.match(told[1], /did not answer in time/);
  assert.equal(host.hasUnsavedChanges(), false);
  assert.deepEqual(await host.invoke('triggerUndo', []), { performed: true });
});
