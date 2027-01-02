/**
 * A session transaction SQLite ended by itself in a call that is no change and
 * no Save, as the desktop host takes it from any answer (desktop-host.js
 * noteLostSession), here from a sidecar that cannot put the changes back (what
 * one that can does is changes_put_back.test.ts). What the sidecar counts is the native lane's
 * (scripts/lib/native-lost-session.mjs).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { openSession } from './helpers/native-session-fake';

/** openSession whose sidecar counts lost sessions: `lose()` ends the open one, and every answer from then on says so. */
async function losingSession(options: Record<string, unknown> = {}) {
  const session = await openSession(options);
  const { engine, bridge } = session;
  let lost = 0;
  let failing: string | null = null;
  let failingRun: Record<string, unknown> | null = null;
  const { nativeRpc } = bridge;
  bridge.nativeRpc = async (dbId: string, json: string) => {
    const { content } = JSON.parse(json);
    const answer = JSON.parse(await nativeRpc(dbId, json));
    // SQLite ended the transaction with this refusal, which the sidecar counts too (native-host.js withSessionState).
    if (answer.content.success === false && answer.content.nativeSession?.open === false && engine.pending.length > 0) lose();
    if (content.targetMethod === failing) {
      failing = null;
      lose();
      delete answer.content.data;
      Object.assign(answer.content, { success: false, errorMessage: 'disk I/O error' });
      if (answer.content.nativeSession || content.payload[0] === 'COMMIT') answer.content.nativeSession = { open: false };
    }
    // A console run that ends the transaction answers, and says how.
    if (failingRun && content.targetMethod === 'runConsole') {
      const outcome = failingRun;
      failingRun = null;
      if (outcome.error) lose();
      else { engine.open = false; engine.pending.length = 0; }
      Object.assign(answer.content.data, outcome);
      answer.content.nativeSession = { open: false };
    }
    if (lost > 0) answer.content.sessionsLost = lost;
    return JSON.stringify(answer);
  };
  const lose = () => { engine.open = false; engine.pending.length = 0; lost += 1; };
  return {
    ...session, lose,
    failNext: (method: string) => { failing = method; },
    failNextRun: (outcome = { error: 'disk I/O error', rolledBack: true, rolledBackTo: 'transaction', rolledBackBy: 'error' } as Record<string, unknown>) => { failingRun = outcome; },
    losses: () => session.told.filter(([name]) => name === 'changesLost').map(([, notice]) => notice)
  };
}
const read = (host: any) => host.invoke('getTableInfo', ['t']);
/** The refresh dropLostChanges starts by itself. */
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

// What the page answers a refresh with (desktop-viewer.js refreshContent), and a call that fails.
const UNREAD = [['answers that it could not', async () => ({ success: false })], ['fails', async () => { throw new Error('gone'); }]] as const;
// Each way the changes can go: only the first is told in a message of its own.
const LOSSES = {
  'a read': async ({ host, failNext }: any) => {
    failNext('getTableInfo');
    await assert.rejects(read(host), /disk I\/O error/);
  },
  'an edit': async ({ edit, engine }: any) => {
    engine.endOnEdit = true;
    await assert.rejects(edit('two'), /were discarded/);
    engine.endOnEdit = false;
  },
  'a console run': async ({ host, failNextRun }: any) => {
    failNextRun();
    assert.match((await host.invoke('runConsole', ['SELECT 1', {}])).notice, /were discarded/);
  },
  'a ROLLBACK in the console': async ({ host, failNextRun }: any) => {
    failNextRun({ rolledBack: true, rolledBackTo: 'transaction' });
    await host.invoke('runConsole', ['ROLLBACK', {}]);
  }
};
for (const [name, answer] of UNREAD) {
  for (const [what, lose] of Object.entries(LOSSES)) {
    test(`where ${what} lost them and the grid could not be read again (the page ${name}), the next Save says it once more`, async () => {
      const session = await losingSession();
      const { host, edit } = session;
      await edit('one');
      let broken = true;
      host.setWebviewMethods({ refreshContent: async () => (broken ? answer() : { success: true }) });
      await lose(session);
      await settled();
      assert.equal(host.hasUnsavedChanges(), false);
      await assert.rejects(host.saveToDisk(), /lost before this Save \((disk I\/O error|database or disk is full|rolled back in the SQL console)\)/, 'while it cannot be read');
      broken = false;
      await assert.rejects(host.saveToDisk(), /lost before this Save \((disk I\/O error|database or disk is full|rolled back in the SQL console)\)/);
      await host.saveToDisk();
    });
  }
}

for (const [what, lose] of Object.entries(LOSSES)) {
  test(`a Save asked for while the table is still being read again after ${what} lost them is not called saved`, async () => {
    const session = await losingSession();
    const { host, edit } = session;
    await edit('one');
    let answer: (value: unknown) => void = () => {};
    const reading = new Promise<void>(started => {
      host.setWebviewMethods({ refreshContent: () => { started(); return new Promise(resolve => { answer = resolve; }); } });
    });
    const losing = lose(session);
    await reading;
    const save = host.saveToDisk().then(() => 'saved', (error: Error) => error.message);
    await settled();
    host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
    answer({ success: false });
    await losing;
    assert.notEqual(await save, 'saved');
  });
}

test('lost behind another tab, they are said again only where the tab could not be read as it came forward', async () => {
  for (const readable of [true, false]) {
    const { host, edit, lose, engine } = await losingSession();
    await edit('one');
    const first = host.activeDatabaseId();
    engine.before = async (content: any) => {
      if (content.targetMethod !== 'getTableInfo') return;
      engine.before = undefined;
      await host.openFromShellPath('/tmp/b.db');
      lose();
    };
    await read(host);
    await settled();
    assert.notEqual(host.activeDatabaseId(), first);
    host.setWebviewMethods({ refreshContent: async () => ({ success: readable }) });
    await host.openFromShellPath('/tmp/a.db');
    assert.equal(host.activeDatabaseId(), first);
    if (!readable) await assert.rejects(host.saveToDisk(), /lost before this Save/);
    else await host.saveToDisk();
  }
});

test('a refresh that a newer one replaced is no failed one', async () => {
  const { host, edit, failNext } = await losingSession();
  await edit('one');
  host.setWebviewMethods({ refreshContent: async () => ({ success: false, superseded: true }) });
  failNext('getTableInfo');
  await assert.rejects(read(host), /disk I\/O error/);
  await settled();
  await host.saveToDisk();
});

test('a Save is refused when the changes it was asked for are lost while it waits', async () => {
  const { host, edit, failNext, engine } = await losingSession();
  await edit('one');
  const asked = host.changeComing();
  const save = host.saveToDisk();
  failNext('getTableInfo');
  await assert.rejects(read(host), /disk I\/O error/);
  asked();
  await assert.rejects(save, /a\.db was not saved.*were discarded/);
  assert.deepEqual(engine.saved, []);
  await edit('two');
  await host.saveToDisk();
  assert.deepEqual(engine.saved, [1], 'one asked for after it saves');
});

test('also when a change it waits for came after the loss: that one stays unsaved', async () => {
  const { host, edit, failNext, engine } = await losingSession();
  await edit('one');
  const asked = host.changeComing();
  const save = host.saveToDisk();
  failNext('getTableInfo');
  await assert.rejects(read(host), /disk I\/O error/);
  const second = edit('two');
  asked();
  await second;
  await assert.rejects(save, /was not saved/);
  assert.deepEqual([engine.saved, host.hasUnsavedChanges()], [[], true]);
});

test('also when the change it waits for took them with it', async () => {
  const { host, edit, engine } = await losingSession();
  await edit('one');
  engine.endOnEdit = true;
  const second = edit('two');
  const save = host.saveToDisk();
  await assert.rejects(second, /database or disk is full/);
  await assert.rejects(save, /was not saved/);
  assert.deepEqual(engine.saved, []);
});

test('also one asked for behind a Save that took them with it, or before the page stored an open cell', async () => {
  const { host, edit, failNext, engine } = await losingSession();
  await edit('one');
  failNext('runQuery');
  const saves = await Promise.allSettled([host.saveToDisk(), host.saveToDisk()]);
  assert.deepEqual(saves.map(({ status, reason }: any) => [status, /^Committing the changes failed \(disk I\/O error\)/.test(reason?.message)]),
    [['rejected', true], ['rejected', true]]);
  await host.saveToDisk();

  await edit('two');
  const dbId = host.activeDatabaseId();
  const asked = host.saveAsked(dbId);
  failNext('getTableInfo');
  await assert.rejects(read(host), /disk I\/O error/);
  engine.saved.length = 0;
  await assert.rejects(host.saveToDisk(dbId, undefined, { asked }), /was not saved/);
  assert.deepEqual(engine.saved, []);
  await host.saveToDisk(dbId, undefined, { asked: host.saveAsked(dbId) });
});

test('a reload between the word that a Save is coming and the Save leaves that Save to the changes made since', async () => {
  const { host, edit, failNext, engine } = await losingSession();
  await edit('one');
  failNext('getTableInfo');
  await assert.rejects(read(host), /disk I\/O error/);
  await settled();
  const dbId = host.activeDatabaseId();
  const asked = host.saveAsked(dbId);
  await host.refreshFromDisk();
  await edit('two');
  engine.saved.length = 0;
  assert.equal((await host.saveToDisk(dbId, undefined, { asked })).success, true);
  assert.equal(engine.saved.length, 1);
});

test('Save and export exports nothing when they are lost while it asks', async () => {
  const exported: string[] = [];
  let answerQuestion = (_yes: boolean) => {};
  const { host, edit, failNext, bridge } = await losingSession({ confirmAction: () => new Promise(resolve => { answerQuestion = resolve; }) });
  bridge.nativeExportDatabase = async (dbId: string) => { exported.push(dbId); return { success: true, savedAs: 'copy.db' }; };
  await edit('one');
  const done = host.invoke('exportDb', ['a.db']);
  await settled();
  failNext('getTableInfo');
  await assert.rejects(read(host), /disk I\/O error/);
  answerQuestion(true);
  await assert.rejects(done, /was not saved/);
  assert.deepEqual(exported, []);
});
