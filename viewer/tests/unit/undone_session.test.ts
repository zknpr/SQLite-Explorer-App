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
