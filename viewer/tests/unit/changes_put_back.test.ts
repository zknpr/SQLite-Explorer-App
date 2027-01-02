/**
 * What the desktop host does once SQLite took the unsaved changes back: it has
 * the sidecar put them back before anything else of that database is sent, and
 * follows the answer (desktop-host.js putBack). The sidecar's side is the native
 * lane's (scripts/lib/native-kept-changes.mjs), and so is a comparison of both
 * together with a database that loses nothing (native-host-random.mjs). Every
 * place a loss is noticed in is here once.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { openSession } from './helpers/native-session-fake';

type Content = Record<string, any>;
const OPEN = { nativeSession: { open: false } };

/**
 * openSession whose sidecar keeps the unsaved changes as the real one does:
 * `answers` is what the next restores answer (the last one goes on), by default
 * that everything is back. `failNext` has a call fail and take them along.
 */
async function keepingSession(options: Record<string, unknown> = {}, settings: Record<string, unknown> = {}) {
  const session = await openSession(options, settings);
  const { engine, bridge } = session;
  const answers: Array<Content | (() => Content)> = [];
  let lost = 0;
  let kept: string[] = [];
  let ids: number[] = [];
  let failing: string | null = null;
  let more: Content = {};
  const lose = () => { if (engine.pending.length > 0) kept = engine.pending.splice(0); engine.open = false; lost += 1; };
  const { nativeRpc } = bridge;
  bridge.nativeRpc = async (dbId: string, json: string) => {
    const { content } = JSON.parse(json);
    const reply = (fields: Content) => JSON.stringify({ channel: 'rpc', content: {
      kind: 'response', messageId: content.messageId, ...fields, ...(lost > 0 ? { sessionsLost: lost } : {})
    } });
    if (content.targetMethod === 'restoreUnsavedChanges') {
      engine.sent.push(content);
      await engine.before?.(content);
      const planned = answers.length > 1 ? answers.shift() : answers[0];
      const answer: Content = typeof planned === 'function' ? planned() : planned
        ?? { state: 'restored', restored: kept.length, of: kept.length, own: 0, stoppedBy: null, applied: ids, redoable: [], others: 0, open: kept.length > 0 };
      if (answer.state === 'restored') { engine.pending.push(...kept.slice(0, answer.restored)); engine.open = answer.open; }
      return reply({ success: true, data: answer });
    }
    if (content.targetMethod === 'historyEntriesHeld') {
      engine.sent.push(content);
      const restored: Content = [...answers].reverse().find(answer => typeof answer === 'object' && answer.state === 'restored') as Content ?? { applied: ids, redoable: [] };
      return reply({ success: true, data: { held: content.payload[0].filter((id: number) => [...restored.applied, ...restored.redoable].includes(id)) } });
    }
    if (content.targetMethod === failing || (content.targetMethod === 'runQuery' && content.payload[0] === failing)) {
      failing = null;
      engine.sent.push(content);
      await engine.before?.(content);
      lose();
      return reply({ success: false, errorMessage: 'disk I/O error', ...more });
    }
    const answer = JSON.parse(await nativeRpc(dbId, json)).content;
    if (answer.data?.history) ids.push(answer.data.history.id);
    return reply(answer);
  };
  const order = () => engine.sent.map(({ targetMethod, payload }) => (targetMethod === 'runQuery' ? payload[0] : targetMethod));
  return {
    ...session, answers, lose, order,
    failNext: (what: string, fields: Content = {}) => { failing = what; more = fields; },
    told: (name: string) => session.told.filter(([method]) => method === name).map(([, notice]) => notice)
  };
}
const read = (host: any) => host.invoke('getTableInfo', ['t']);
const settled = () => new Promise(resolve => setTimeout(resolve, 5));
const undo = (host: any) => host.invoke('triggerUndo', []) as Promise<any>;
const redo = (host: any) => host.invoke('triggerRedo', []) as Promise<any>;
const part = (restored: number, of: number, more: Content = {}) => ({
  state: 'restored', restored, of, own: 0, stoppedBy: 'console', applied: Array.from({ length: restored }, (_, index) => index + 1), redoable: [], others: 0, open: true, ...more
});
const refused = (code: string, more: Content = {}) => ({ state: 'refused', code, message: 'why', of: 1, own: 0, open: false, ...more });
const notStarted = { error: { code: 'ERR_NATIVE_SESSION_LOST_BEFORE_CALL' }, errorMessage: 'The request did not run.' };

test('only a refusal before the call lets a change run after a restore, ahead of the next read', async () => {
  const { host, edit, order, failNext, engine } = await keepingSession();
  await edit('one');
  failNext('updateCellBatch', notStarted);
  let queued: Promise<unknown> | undefined;
  engine.before = ({ targetMethod }) => {
    if (targetMethod === 'restoreUnsavedChanges') queued = read(host);
  };
  await edit('two');
  await queued;
  assert.deepEqual(order().slice(-4), ['updateCellBatch', 'restoreUnsavedChanges', 'updateCellBatch', 'getTableInfo']);
  assert.deepEqual(engine.pending, ['edit', 'edit']);
  assert.deepEqual(engine.saved, []);
  await host.saveToDisk();
  assert.deepEqual(engine.saved, [2]);
});

test('a Save refused before the call tries once after the changes are all back on a new connection', async () => {
  const { host, edit, order, failNext, engine, answers } = await keepingSession();
  await edit('one');
  answers.push(part(1, 1, { reopened: 1, stoppedBy: null }));
  failNext('COMMIT', notStarted);
  await host.saveToDisk();
  assert.deepEqual(order().slice(-3), ['COMMIT', 'restoreUnsavedChanges', 'COMMIT']);
  assert.deepEqual(engine.saved, [1]);
  assert.equal(host.hasUnsavedChanges(), false);
});

test('a second loss before the call stops there with the first change still unsaved', async () => {
  const { host, edit, order, failNext, engine } = await keepingSession();
  await edit('one');
  failNext('updateCellBatch', notStarted);
  engine.before = ({ targetMethod }) => {
    if (targetMethod === 'restoreUnsavedChanges') failNext('updateCellBatch', notStarted);
  };
  await assert.rejects(edit('two'), /did not run/);
  assert.deepEqual(order().slice(-4), ['updateCellBatch', 'restoreUnsavedChanges', 'updateCellBatch', 'restoreUnsavedChanges']);
  assert.equal(host.hasUnsavedChanges(), true);
  await host.saveToDisk();
  assert.deepEqual(engine.saved, [1]);
});

test('a refusal before the call never repeats a change after a partial restore or when a change is held', async () => {
  for (const result of [part(1, 2), refused('unreadable')]) {
    const { host, edit, failNext, answers, engine } = await keepingSession();
    await edit('one');
    await edit('two');
    answers.push(result);
    failNext('updateCellBatch', notStarted);
    await assert.rejects(edit('three'));
    assert.equal(engine.sent.filter(c => c.targetMethod === 'updateCellBatch').length, 3);
    assert.deepEqual(engine.saved, []);
    assert.equal(host.hasUnsavedChanges(), true);
    if (result.state === 'refused') await host.discardHeldChanges(host.activeDatabaseId());
  }
});

test('a refusal before the call cannot repeat an undo against another history', async () => {
  const { host, edit, order, failNext, answers } = await keepingSession();
  await edit('one');
  answers.push(part(1, 1, { reopened: 1, stoppedBy: null }));
  failNext('undoHistoryEntry', notStarted);
  await assert.rejects(undo(host));
  assert.equal(order().filter(name => name === 'undoHistoryEntry').length, 1);
  assert.equal((await undo(host)).performed, true);
});

test('a console run stopped during the restore after a refusal before the call is never sent again', async () => {
  const { host, bridge, edit, order, failNext, engine } = await keepingSession();
  await edit('one');
  failNext('runConsole', notStarted);
  bridge.nativeStopConsole = async () => 'idle';
  let stop: Promise<unknown> | undefined;
  engine.before = ({ targetMethod }) => {
    if (targetMethod === 'restoreUnsavedChanges') stop = host.stopConsoleRun(false);
  };
  await assert.rejects(host.invoke('runConsole', ['UPDATE t SET v = 2', {}]), /did not run|stopped/);
  await stop;
  assert.equal(order().filter(name => name === 'runConsole').length, 1);
  assert.deepEqual(engine.pending, ['edit']);
});

test('a failure with the same words but no refusal before the call cannot repeat a change', async () => {
  const { edit, order, failNext, engine } = await keepingSession();
  await edit('one');
  failNext('updateCellBatch', { errorMessage: notStarted.errorMessage });
  await assert.rejects(edit('two'), /did not run/);
  assert.deepEqual(order().slice(-2), ['updateCellBatch', 'restoreUnsavedChanges']);
  assert.deepEqual(engine.pending, ['edit']);
});

test('a read that fails: the changes are back before the next call, nothing of a loss is told, and the page is loaded again', async () => {
  const { host, edit, failNext, told, order, engine, titles } = await keepingSession();
  await edit('one');
  const loads = told('refreshContent').length;
  failNext('getTableInfo');
  const [failed] = await Promise.allSettled([read(host), edit('two')]);
  assert.match(String((failed as PromiseRejectedResult).reason), /disk I\/O error/);
  assert.deepEqual(order().slice(-3), ['getTableInfo', 'restoreUnsavedChanges', 'updateCellBatch']);
  await settled();
  assert.deepEqual([told('changesLost'), told('changesPartlyBack'), told('changesHeld')], [[], [], []]);
  assert.equal(told('refreshContent').length, loads + 1);
  assert.match(titles.at(-1)!, /Edited/);
  await host.saveToDisk();
  assert.deepEqual(engine.saved, [2], 'both changes are saved');
  assert.deepEqual([(await undo(host)).performed, (await undo(host)).performed, (await undo(host)).performed], [true, true, false]);
});

test('the sidecar is asked for them with no argument and outside the session', async () => {
  const { host, edit, failNext, engine } = await keepingSession();
  await edit('one');
  failNext('getTableInfo');
  await assert.rejects(read(host));
  const asked = engine.sent.filter(content => content.targetMethod === 'restoreUnsavedChanges');
  assert.deepEqual(asked.map(({ payload, inSession }) => [payload, inSession]), [[[], undefined]]);
});

test('a page load that fails again and again is tried once more, not for ever', async () => {
  const { host, edit, bridge, lose, told, order } = await keepingSession();
  await edit('one');
  const { nativeRpc } = bridge;
  let lost = 0;
  bridge.nativeRpc = async (dbId: string, json: string) => {
    const answer = JSON.parse(await nativeRpc(dbId, json));
    if (JSON.parse(json).content.targetMethod === 'getTableInfo') {
      lose();
      Object.assign(answer.content, { success: false, errorMessage: 'disk I/O error', sessionsLost: ++lost });
    }
    return JSON.stringify(answer);
  };
  host.setWebviewMethods({ refreshContent: async () => { await read(host).catch(() => {}); return { success: false }; } } as any);
  await assert.rejects(read(host));
  await settled();
  assert.equal(order().filter(method => method === 'getTableInfo').length, 2);
  assert.equal(host.hasUnsavedChanges(), true);
  assert.deepEqual(told('changesLost'), []);
});

test('a change that fails says its own error, and the changes before it stay with their undo', async () => {
  const { host, edit, failNext, told, engine, answers } = await keepingSession();
  await edit('one');
  failNext('updateCellBatch', OPEN);
  // What the failed change had done before it failed is not missed.
  answers.push(part(1, 2, { own: 1, stoppedBy: 'unknown' }));
  await assert.rejects(edit('two'), (error: Error) => error.message === 'disk I/O error');
  assert.deepEqual([told('changesLost'), told('changesPartlyBack'), host.hasUnsavedChanges()], [[], [], true]);
  await host.saveToDisk();
  assert.deepEqual(engine.saved, [1]);
  assert.deepEqual([(await undo(host)).performed, (await undo(host)).performed], [true, false]);
});

test('a change answered as made that went before its answer did is no change', async () => {
  const { host, edit, bridge, answers, lose } = await keepingSession();
  await edit('one');
  const { nativeRpc } = bridge;
  bridge.nativeRpc = async (dbId: string, json: string) => {
    const answer = JSON.parse(await nativeRpc(dbId, json));
    if (JSON.parse(json).content.targetMethod !== 'updateCellBatch') return JSON.stringify(answer);
    lose();
    return JSON.stringify({ ...answer, content: { ...answer.content, sessionsLost: 1 } });
  };
  answers.push(part(1, 2, { own: 1, stoppedBy: 'unknown' }));
  await assert.rejects(edit('two'), /The change could not be made/);
  assert.deepEqual([(await undo(host)).performed, (await undo(host)).performed], [true, false]);
});

test('a change answered as made that is back with the rest stays one, and so does one that is kept', async () => {
  for (const answer of [part(2, 2, { own: 1, stoppedBy: null }), refused('conflict', { of: 2, own: 1 })]) {
    const { host, edit, failNext, answers, told } = await keepingSession();
    await edit('one');
    answers.push(answer);
    failNext('updateCellBatch', { success: true, errorMessage: undefined, data: { history: { id: 2, bytes: 10, cells: 1, rows: 1 }, moved: [] } });
    await edit('two');
    assert.deepEqual([host.hasUnsavedChanges(), told('changesLost'), told('changesPartlyBack')], [true, [], []]);
    if (answer.state === 'restored') assert.deepEqual([(await undo(host)).performed, (await undo(host)).performed, (await undo(host)).performed], [true, true, false]);
  }
});

test('a change or a console run answered as made that was given up with the rest is none', async () => {
  for (const method of ['updateCellBatch', 'runConsole']) {
    const { host, edit, failNext, answers, told } = await keepingSession();
    await edit('one');
    answers.push({ state: 'lost', of: 2, open: false });
    failNext(method, { success: true, errorMessage: undefined, ...(method === 'runConsole'
      ? { data: { results: [], mutated: true, rolledBack: false, committed: false }, nativeSession: { open: true } }
      : { data: { history: { id: 2, bytes: 10, cells: 1, rows: 1 }, moved: [] } }) });
    if (method === 'runConsole') {
      const run = await host.invoke('runConsole', ["UPDATE t SET v = 'two'", {}]) as any;
      assert.deepEqual([run.mutated, run.rolledBackBy], [false, 'error']);
      assert.match(JSON.stringify(run), /were discarded/);
    } else {
      await assert.rejects(edit('two'), /The change could not be made/);
      assert.equal(told('changesLost').length, 1);
    }
    assert.equal(host.hasUnsavedChanges(), false, method);
  }
});

test('an answer that got lost had said what is gone: the next one tells the user', async () => {
  for (const [before, expected] of [
    [{ said: 1, restored: 1, of: 2, stoppedBy: 'console' }, { part: [[1, 2, 'console']], lost: 0, unsaved: true }],
    [{ said: 1, restored: null }, { part: [], lost: 1, unsaved: false }]
  ] as const) {
    const { host, edit, lose, answers, told, order } = await keepingSession();
    await edit('one');
    answers.push(() => { throw new Error('ERR_NATIVE_RPC_TIMEOUT: restoreUnsavedChanges'); }, { ...part(1, 1, { stoppedBy: null }), said: 1, before: [before] });
    lose();
    await assert.rejects(read(host), /file cannot be read/);
    assert.equal(told('changesHeld').length, 1);
    await host.tryHeldChanges(host.activeDatabaseId());
    assert.deepEqual({
      part: told('changesPartlyBack').map(({ restored, of, stoppedBy }: any) => [restored, of, stoppedBy]),
      lost: told('changesLost').length, unsaved: host.hasUnsavedChanges()
    }, expected);
    assert.equal(order().includes('ROLLBACK'), before.restored === null);
    // Said again after another loss, it is known.
    if (before.restored === null) await edit('two');
    lose();
    await read(host);
    assert.deepEqual([told('changesPartlyBack').length, told('changesLost').length], [expected.part.length, expected.lost]);
  }
});

test('a repeated partial restore is counted once, a later partial restore of the same size counts again', async () => {
  const { host, edit, lose, answers, told } = await keepingSession();
  await edit('one');
  await edit('two');
  for (const [said, expected] of [[1, 1], [1, 1], [2, 2]]) {
    if (said === 2) await edit('three');
    answers[0] = part(1, 2, { said });
    lose();
    await read(host);
    assert.deepEqual([host.hasUnsavedChanges(), told('changesPartlyBack').length, told('changesLost').length], [true, expected, 0]);
  }
});

test('a COMMIT in the console behind a loss saved nothing of what was lost, also where that is not known yet', async () => {
  const { host, edit, answers, failNext, told } = await keepingSession();
  await edit('one');
  answers.push(() => { throw new Error('ERR_NATIVE_RPC_TIMEOUT: restoreUnsavedChanges'); }, { state: 'nothing', open: false });
  failNext('runConsole', { success: true, errorMessage: undefined, nativeSession: { open: false },
    data: { results: [], mutated: false, rolledBack: false, committed: true } });
  await host.invoke('runConsole', ['COMMIT', {}]);
  assert.deepEqual([host.hasUnsavedChanges(), told('changesHeld').length, told('changesLost').length], [true, 1, 0]);
  await host.tryHeldChanges(host.activeDatabaseId());
  assert.deepEqual([host.hasUnsavedChanges(), told('changesLost').length], [false, 1]);
});

test('an undo that got in before the restore goes with the history it was of', async () => {
  const { host, edit, failNext, answers, told, order } = await keepingSession();
  await edit('one');
  await host.saveToDisk();
  await edit('two');
  answers.push({ state: 'standing', lost: 1, said: 1, open: true });
  failNext('undoHistoryEntry', { success: true, errorMessage: undefined, data: { performed: true } });
  const outcome = await undo(host).catch((error: Error) => error.message);
  await settled();
  assert.notEqual((outcome as any).performed, true);
  assert.deepEqual([order().filter(sent => sent === 'ROLLBACK').length, told('changesLost').length, host.hasUnsavedChanges()], [1, 1, false]);
});

for (const held of [false, true]) test('an unconfirmed rollback of a change outside the history ends its session' + (held ? ' on retry' : ''), async () => {
  const { host, edit, failNext, answers, engine, bridge } = await keepingSession();
  await edit('one');
  const { nativeRpc } = bridge;
  bridge.nativeRpc = async (id: string, json: string) => {
    const { content } = JSON.parse(json);
    if (content.targetMethod === 'runQuery' && content.payload[0] === 'ROLLBACK') {
      return JSON.stringify({ channel: 'rpc', content: { kind: 'response', messageId: content.messageId,
        success: false, errorMessage: 'disk I/O error', nativeSession: { open: true } } });
    }
    return nativeRpc(id, json);
  };
  if (held) {
    answers.push(refused('conflict'), { state: 'standing', lost: 1, open: true });
    failNext('getTableInfo');
    await assert.rejects(read(host), /disk I\/O error/);
    await assert.rejects(host.tryHeldChanges(host.activeDatabaseId()), /Reload Database/);
  } else {
    answers.push({ state: 'standing', lost: 1, open: true });
    failNext('undoHistoryEntry', { success: true, errorMessage: undefined, data: { performed: true } });
    await assert.rejects(undo(host), /Reload Database/);
  }
  await assert.rejects(edit('two'), /Reload Database/);
  assert.equal((await host.saveToDisk() as Content).success, false);
  assert.deepEqual(engine.saved, []);
});

test('the first change, made and kept, whose restore is not answered: it is waited for, not given up', async () => {
  const { host, edit, failNext, answers, told, order } = await keepingSession();
  answers.push(() => { throw new Error('ERR_NATIVE_RPC_TIMEOUT: restoreUnsavedChanges'); }, part(1, 1, { stoppedBy: null }));
  failNext('updateCellBatch', { success: true, errorMessage: undefined, data: { history: { id: 1, bytes: 10, cells: 1, rows: 1 }, moved: [] } });
  await edit('one');
  assert.deepEqual([order().includes('ROLLBACK'), told('changesHeld').length, host.hasUnsavedChanges()], [false, 1, true]);
  await host.tryHeldChanges(host.activeDatabaseId());
  assert.deepEqual([told('changesHeld').at(-1).back, told('changesLost').length, (await undo(host)).performed], [true, 0, true]);
});

test('nothing was unsaved, and what is back would be: it is taken back, and what was saved can still be undone', async () => {
  for (const answer of [part(1, 3, { stoppedBy: 'view' }), refused('conflict'), refused('unreadable')]) {
    const { host, edit, lose, answers, told, order } = await keepingSession();
    await edit('one');
    await host.saveToDisk();
    await edit('two');
    await undo(host);
    answers.push(answer, part(1, 3, { stoppedBy: 'view' }), part(1, 1));
    lose();
    if ('code' in answer && answer.code === 'unreadable') {
      await assert.rejects(read(host), /file cannot be read/);
      assert.equal(order().includes('ROLLBACK'), false);
    }
    await read(host);
    await settled();
    assert.equal(order().includes('ROLLBACK'), true);
    assert.deepEqual([host.hasUnsavedChanges(), told('changesLost'), told('changesPartlyBack'), told('changesHeld')], [false, [], [], []]);
    assert.deepEqual([(await redo(host)).performed, (await undo(host)).performed], [false, true]);
  }
});

test('a change that fails only because the loss came first says so in words', async () => {
  const { edit, failNext } = await keepingSession();
  await edit('one');
  failNext('updateCellBatch', { errorMessage: 'no such savepoint: sp_create_table_1' });
  await assert.rejects(edit('two'), /^Error: The change could not be made: an error while the file was read or written took it back\.$/);
});

test('an undo or a redo that fails is still there to be made', async () => {
  const { host, edit, failNext, told } = await keepingSession();
  await edit('one');
  await edit('two');
  failNext('undoHistoryEntry', OPEN);
  await assert.rejects(undo(host), (error: Error) => error.message === 'disk I/O error');
  assert.equal((await undo(host)).performed, true);
  failNext('redoHistoryEntry', OPEN);
  await assert.rejects(redo(host), (error: Error) => error.message === 'disk I/O error');
  assert.equal((await redo(host)).performed, true);
  assert.deepEqual([(await redo(host)).performed, host.hasUnsavedChanges(), told('changesLost')], [false, true, []]);
});

test('a Save that fails stays a failed Save, and says that the changes are still there', async () => {
  const { host, edit, failNext, engine, told } = await keepingSession();
  await edit('one');
  failNext('COMMIT', OPEN);
  await assert.rejects(host.saveToDisk(), (error: Error) => error.message === 'a.db was not saved: disk I/O error. Your changes are still there, unsaved.');
  assert.deepEqual([host.hasUnsavedChanges(), told('changesLost'), engine.saved], [true, [], []]);
  await host.saveToDisk();
  assert.deepEqual([host.hasUnsavedChanges(), engine.saved], [false, [1]]);
});

test('a Save that finds no transaction without a refusal before the call stays a failed Save', async () => {
  const { host, edit, lose, engine, bridge, order } = await keepingSession();
  await edit('one');
  const { nativeRpc } = bridge;
  bridge.nativeRpc = async (dbId: string, json: string) => {
    const { content } = JSON.parse(json);
    if (content.payload?.[0] === 'COMMIT' && !engine.open) {
      engine.sent.push(content);
      return JSON.stringify({ channel: 'rpc', content: { kind: 'response', messageId: content.messageId, success: false, errorMessage: 'cannot commit - no transaction is active', sessionsLost: 1, ...OPEN } });
    }
    return nativeRpc(dbId, json);
  };
  lose();
  await assert.rejects(host.saveToDisk(), /was not saved/);
  assert.deepEqual([engine.saved, host.hasUnsavedChanges(), order().slice(-2)], [[], true, ['COMMIT', 'restoreUnsavedChanges']]);
});

for (const end of ['cancelled', 'stopped', 'changed']) {
  test('a waiting Save ' + end + ' during its file check sends no COMMIT', async () => {
    const { host, edit, lose, engine, states, order } = await keepingSession();
    await edit('one');
    engine.locked = true;
    assert.equal((await host.saveToDisk(null, undefined, { waitForLock: true }) as any).reason, 'waiting');
    engine.locked = false;
    let change: Promise<unknown> | undefined;
    engine.before = ({ targetMethod }) => {
      if (targetMethod === 'getTableInfo') throw new Error('ERR_NATIVE_FILE_UNREACHABLE: file away');
      if (targetMethod !== 'ping') return;
      engine.before = undefined;
      if (end === 'cancelled') host.cancelSave(host.activeDatabaseId()!);
      if (end === 'stopped') lose();
      if (end === 'changed') change = edit('two');
    };
    await assert.rejects(read(host), /file away/);
    await new Promise(resolve => setTimeout(resolve, 800));
    await change;
    assert.ok(order().includes('ping'));
    assert.deepEqual([states(), engine.commits().length, engine.saved, host.hasUnsavedChanges()], [['waiting', end], 1, [], true]);
    await host.saveToDisk();
    assert.deepEqual(engine.saved, [end === 'changed' ? 2 : 1]);
  });
}

test('a waiting Save that meets a refusal before the call leaves the changes unsaved', async () => {
  const { host, edit, failNext, engine, states } = await keepingSession();
  await edit('one');
  engine.locked = true;
  assert.equal((await host.saveToDisk(null, undefined, { waitForLock: true }) as any).reason, 'waiting');
  engine.locked = false;
  failNext('COMMIT', notStarted);
  await new Promise(resolve => setTimeout(resolve, 800));
  assert.deepEqual([engine.commits().length, engine.saved, host.hasUnsavedChanges()], [2, [], true]);
  assert.deepEqual(states(), ['waiting', 'stopped']);
});

test('Auto-Commit: a change whose own Save failed is kept as unsaved, and the next one saves both', async () => {
  const { host, edit, failNext, engine, told } = await keepingSession({}, { instantCommit: 'always' });
  failNext('COMMIT', OPEN);
  await edit('one');
  assert.deepEqual(told('changeNotSaved'), [{ dbId: host.activeDatabaseId(), name: 'a.db', reason: 'disk I/O error' }]);
  assert.deepEqual([host.hasUnsavedChanges(), engine.saved], [true, []]);
  await edit('two');
  assert.deepEqual([host.hasUnsavedChanges(), engine.saved], [false, [2]]);
});

test('a Save that waits for another program ends, and says that it is to be asked for again', async () => {
  const { host, edit, engine, failNext, states } = await keepingSession();
  await edit('one');
  engine.locked = true;
  assert.equal((await host.saveToDisk(null, undefined, { waitForLock: true }) as any).reason, 'waiting');
  failNext('getTableInfo');
  await assert.rejects(read(host));
  engine.locked = false;
  await new Promise(resolve => setTimeout(resolve, 800));
  assert.deepEqual([states(), engine.saved, host.hasUnsavedChanges()], [['waiting', 'stopped'], [], true]);
});

test('a console run that took them along changed nothing, and they are there', async () => {
  const { host, edit, bridge, lose, answers, told, engine } = await keepingSession();
  await edit('one');
  const { nativeRpc } = bridge;
  let failing = true;
  bridge.nativeRpc = async (dbId: string, json: string) => {
    const answer = JSON.parse(await nativeRpc(dbId, json));
    if (JSON.parse(json).content.targetMethod !== 'runConsole' || !failing) return JSON.stringify(answer);
    failing = false;
    engine.pending.splice(1);
    lose();
    Object.assign(answer.content, { sessionsLost: 1, ...OPEN });
    Object.assign(answer.content.data, { error: 'disk I/O error', multiStatement: true, mutated: false, rolledBack: true, rolledBackTo: 'transaction', rolledBackBy: 'error' });
    return JSON.stringify(answer);
  };
  answers.push(part(1, 2, { own: 1 }));
  const run = await host.invoke('runConsole', ["UPDATE t SET v = 'x'; SELECT * FROM big", {}]) as Content;
  assert.deepEqual([run.error, run.multiStatement, run.notice],
    ['disk I/O error', false, 'This run changed nothing. The unsaved changes made before it are still there.']);
  assert.deepEqual([host.hasUnsavedChanges(), told('changesLost'), told('changesPartlyBack')], [true, [], []]);
  assert.equal((await undo(host)).performed, true, 'no barrier stands in the way');
});

test('a stopped write with nothing unsaved says that it was taken back, not that nothing was', async () => {
  const { host, bridge, told } = await keepingSession();
  const { nativeRpc } = bridge;
  bridge.nativeRpc = async (dbId: string, json: string) => {
    const { content } = JSON.parse(json);
    const answer = JSON.parse(await nativeRpc(dbId, json));
    if (content.targetMethod === 'restoreUnsavedChanges') answer.content.data = { state: 'nothing', open: false };
    if (content.targetMethod === 'runConsole') {
      Object.assign(answer.content, { sessionsLost: 1, ...OPEN });
      Object.assign(answer.content.data, { error: 'statement 1: Stopped', stopped: true, mutated: false, rolledBack: true, rolledBackTo: 'transaction', rolledBackBy: 'error' });
    }
    return JSON.stringify(answer);
  };
  const run = await host.invoke('runConsole', ["UPDATE t SET v = 'x'", {}]) as Content;
  assert.match(run.notice, /^Stopped\. SQLite rolled back the open transaction, with this run's changes; a\.db had no unsaved changes\.$/);
  assert.deepEqual([run.rolledBackTo, told('changesLost')], ['transaction', []]);
});

test('a console run whose answer was lost: what the probe brings back is not saved by it', async () => {
  const { host, edit, bridge, lose, engine, order } = await keepingSession();
  await edit('one');
  const { nativeRpc } = bridge;
  bridge.nativeRpc = async (dbId: string, json: string) => {
    if (JSON.parse(json).content.targetMethod !== 'runConsole') return nativeRpc(dbId, json);
    lose();
    throw new Error('ERR_NATIVE_RPC_TIMEOUT: no answer');
  };
  await assert.rejects(host.invoke('runConsole', ["UPDATE t SET v = 'x'", {}]));
  assert.deepEqual([order().slice(-2), engine.saved, host.hasUnsavedChanges()], [['ping', 'restoreUnsavedChanges'], [], true]);
});

for (const method of ['updateCellBatch', 'runConsole']) {
  for (const reason of ['unreadable', 'conflict']) {
    test('a first unanswered ' + method + ' stays unsaved when the restore says ' + reason, async () => {
      const { host, edit, bridge, lose, answers, engine, told, order } = await keepingSession();
      const { nativeRpc } = bridge;
      bridge.nativeRpc = async (id: string, json: string) => {
        const answer = await nativeRpc(id, json);
        if (JSON.parse(json).content.targetMethod !== method) return answer;
        lose();
        throw new Error('ERR_NATIVE_RPC_TIMEOUT: no answer');
      };
      const consoleRun = method === 'runConsole';
      answers.push(refused(reason), consoleRun ? part(0, 1, { open: false }) : part(1, 1, { stoppedBy: null }));
      const pending = consoleRun ? host.invoke('runConsole', ["UPDATE t SET v = 'x'", {}]) : edit('one');
      await assert.rejects(pending, /no usable answer/);
      assert.deepEqual([host.hasUnsavedChanges(), told('changesHeld').at(-1)?.held, order().includes('ROLLBACK')], [true, true, false]);
      assert.equal(host.hasUnsavedWork(host.activeDatabaseId()!), true);
      await host.tryHeldChanges(host.activeDatabaseId());
      if (consoleRun) {
        assert.deepEqual([host.hasUnsavedChanges(), engine.saved, told('changesLost').length], [false, [], 1]);
        return;
      }
      assert.deepEqual([host.hasUnsavedChanges(), engine.saved, told('changesHeld').at(-1)?.back], [true, [], true]);
      assert.equal((await undo(host)).reason, 'barrier');
      await host.saveToDisk();
      assert.deepEqual([engine.saved, host.hasUnsavedChanges()], [[1], false]);
    });
  }
}

test('a console timeout followed by a held restore keeps the database open without a probe transaction', async () => {
  const { host, edit, bridge, lose, answers, engine, order } = await keepingSession();
  await edit('one');
  const { nativeRpc } = bridge;
  bridge.nativeRpc = async (dbId: string, json: string) => {
    if (JSON.parse(json).content.targetMethod !== 'runConsole') return nativeRpc(dbId, json);
    lose();
    throw new Error('ERR_NATIVE_RPC_TIMEOUT: no answer');
  };
  answers.push(refused('unreadable'), part(1, 1, { stoppedBy: null }));
  await assert.rejects(host.invoke('runConsole', ["UPDATE t SET v = 'x'", {}]), /no usable answer/);
  assert.deepEqual([order().slice(-2), engine.saved, host.hasUnsavedChanges()], [['ping', 'restoreUnsavedChanges'], [], true]);
  await host.saveToDisk();
  assert.deepEqual(engine.saved, [1]);
});

for (const at of ['openCellReadSession', 'closeCellReadSession']) {
  for (const recovery of ['held', 'partial']) test('Save Full at ' + at + ' with changes ' + recovery, async () => {
    const { host, edit, bridge, answers, lose, order } = await keepingSession();
    await edit('one');
    await edit('two');
    answers.push(recovery === 'held' ? refused('conflict') : part(1, 2));
    const { nativeRpc } = bridge;
    let interrupted = false;
    let dialogs = 0;
    bridge.nativeRpc = async (id: string, json: string) => {
      const { targetMethod } = JSON.parse(json).content;
      if (!interrupted && targetMethod === at) { interrupted = true; lose(); }
      const reply = JSON.parse(await nativeRpc(id, json));
      if (targetMethod === 'openCellReadSession') reply.content.data = { sessionId: 'snapshot', metadata: { byteLength: 0 } };
      return JSON.stringify(reply);
    };
    bridge.saveFileAs = async () => { dialogs++; return 't.bin'; };
    await assert.rejects(host.invoke('openCellEditor', [{ table: 't' }, 1, 'v', {}, { download: true }]),
      recovery === 'held' ? /changed the same data/ : /Nothing was exported/);
    assert.deepEqual([interrupted, order().filter(method => method === 'closeCellReadSession').length, dialogs], [true, 1, 0]);
  });
}

for (const outcome of ['not sent', 'refused', 'unresponsive', 'no transaction', 'no state']) {
  test('a table export waits for confirmation of unsaved changes, check ' + outcome, async () => {
    const { host, edit, bridge, engine } = await keepingSession();
    await edit('one');
    let exports = 0;
    bridge.nativeExportTable = async () => { exports++; return { success: true, savedAs: 't.csv' }; };
    const { nativeRpc } = bridge;
    bridge.nativeRpc = async (id: string, json: string) => {
      if (JSON.parse(json).content.targetMethod !== 'ping') return nativeRpc(id, json);
      if (outcome === 'not sent') throw new Error('ERR_NATIVE_FILE_UNREACHABLE: file away');
      const answer = JSON.parse(await nativeRpc(id, json));
      if (outcome === 'refused') Object.assign(answer.content, { success: false, errorMessage: 'busy' });
      if (outcome === 'unresponsive') answer.content.data = false;
      if (outcome === 'no transaction') answer.content.nativeSession.open = false;
      if (outcome === 'no state') delete answer.content.nativeSession;
      return JSON.stringify(answer);
    };
    const run = () => host.invoke('exportTable', [{ table: 't' }, ['v'], {}, null, null]);
    await assert.rejects(run(), /file away|busy|not confirm|cannot be read/);
    assert.deepEqual([exports, engine.saved, host.hasUnsavedChanges()], [0, [], true]);
    bridge.nativeRpc = nativeRpc;
    await run();
    assert.deepEqual([exports, engine.saved, host.hasUnsavedChanges()], [1, [], true]);
  });
}

test('an export already queued when only part comes back waits for another request', async () => {
  const { host, edit, bridge, failNext, answers } = await keepingSession();
  await edit('one');
  await edit('two');
  failNext('getTableInfo');
  answers.push(part(1, 2));
  let exports = 0;
  bridge.nativeExportTable = async () => { exports++; return { success: true, savedAs: 't.csv' }; };
  const run = () => host.invoke('exportTable', [{ table: 't' }, ['v'], {}, null, null]);
  await Promise.all([assert.rejects(read(host), /disk I\/O/), assert.rejects(run(), /Nothing was exported/)]);
  assert.equal(exports, 0);
  await run();
  assert.equal(exports, 1);
});

test('a table export asks for a loss first, and is made with the changes back in', async () => {
  const { host, edit, lose, bridge, order, engine } = await keepingSession();
  await edit('one');
  lose();
  let exported: string[] | null = null;
  bridge.nativeExportTable = async () => { exported = [...engine.pending]; return { success: true, savedAs: 't.csv' }; };
  await host.invoke('exportTable', [{ table: 't' }, ['v'], {}, null, null]);
  assert.deepEqual([exported, order().slice(-2)], [['edit'], ['ping', 'restoreUnsavedChanges']]);
  bridge.nativeExportTable = async () => { lose(); throw new Error('ERR_NATIVE_EXPORT_FAILED: disk I/O error'); };
  await assert.rejects(host.invoke('exportTable', [{ table: 't' }, ['v'], {}, null, null]), /disk I\/O error/);
  assert.deepEqual([engine.pending, host.hasUnsavedChanges()], [['edit'], true], 'and behind one that failed');
});

test('only the first of them come back: told how many and why, and the undo history is theirs', async () => {
  const { host, edit, failNext, told, answers, engine } = await keepingSession();
  for (const value of ['one', 'two', 'three']) await edit(value);
  failNext('getTableInfo');
  answers.push(part(2, 4));
  const [, save] = await Promise.allSettled([read(host), host.saveToDisk()]);
  assert.match(String((save as PromiseRejectedResult).reason), /a\.db was not saved: only 2 of its 4 unsaved changes are still there/);
  assert.deepEqual(told('changesPartlyBack'), [{ dbId: host.activeDatabaseId(), name: 'a.db', restored: 2, of: 4, stoppedBy: 'console' }]);
  assert.deepEqual([told('changesLost'), engine.saved, host.hasUnsavedChanges()], [[], [], true]);
  assert.deepEqual([(await undo(host)).performed, (await undo(host)).performed, (await undo(host)).performed], [true, true, false]);
  assert.equal(host.hasUnsavedChanges(), false);
  await redo(host);
  await host.saveToDisk();
  assert.equal(engine.saved.length, 1, 'a Save asked for since is a Save');
});

test('an undo asked for while a read loses some of them is not sent for an entry that may be gone', async () => {
  const { host, edit, failNext, answers, order } = await keepingSession();
  for (const value of ['one', 'two']) await edit(value);
  failNext('getTableInfo');
  answers.push(part(1, 2));
  const [, undone] = await Promise.allSettled([read(host), undo(host)]);
  assert.match(String((undone as PromiseRejectedResult).reason), /Nothing was undone/);
  assert.equal(order().includes('undoHistoryEntry'), false);
  assert.deepEqual([(await undo(host)).performed, (await undo(host)).performed], [true, false]);
});

for (const [name, answer] of Object.entries({
  'an answer that they are gone': { state: 'lost', of: 1, open: false },
  'an answer that a change came first': { state: 'standing', lost: 1, open: true },
  'an answer that nothing was lost': { state: 'nothing', open: false },
  'none of them back': part(0, 2, { open: false }),
  'an answer that they are back with nothing unsaved there': part(1, 1, { open: false }),
  'an answer that says something else': { state: 'maybe' },
  'an answer without its counts': { state: 'restored', open: true }
})) {
  test(`${name} is told as a loss`, async () => {
    const { host, edit, failNext, told, answers } = await keepingSession();
    await edit('one');
    failNext('getTableInfo');
    answers.push(answer);
    await assert.rejects(read(host));
    assert.deepEqual([told('changesLost').map(loss => loss.reason), host.hasUnsavedChanges()], [['disk I/O error'], false]);
  });
}

test('with nothing unsaved nothing is told, and the saved changes can still be undone', async () => {
  const { host, edit, failNext, told, answers, order } = await keepingSession();
  await edit('one');
  await host.saveToDisk();
  failNext('updateCellBatch', OPEN);
  answers.push({ state: 'nothing', open: false });
  await assert.rejects(edit('two'), (error: Error) => error.message === 'disk I/O error');
  assert.deepEqual([told('changesLost'), host.hasUnsavedChanges()], [[], false]);
  assert.equal((await undo(host)).performed, true);
  assert.equal(order().filter(method => method === 'COMMIT').length, 1);
});

test('held: nothing changes, saves or exports the file, and it is still said to be edited', async () => {
  const { host, edit, failNext, answers, told, engine, titles, order } = await keepingSession();
  await edit('one');
  failNext('getTableInfo');
  answers.push(refused('conflict'));
  await assert.rejects(read(host), /disk I\/O error/);
  const why = /wait for the unsaved changes to a\.db.*another program has changed the same data.*Try again or Discard changes/;
  const before = order().length;
  await assert.rejects(edit('two'), why);
  await assert.rejects(undo(host), why);
  await assert.rejects(host.invoke('runConsole', ['SELECT 1', {}]), why);
  await assert.rejects(host.invoke('setPragma', ['foreign_keys', 1]), why);
  await assert.rejects(host.invoke('createTable', ['n', [{ name: 'x', type: 'TEXT' }]]), why);
  await assert.rejects(host.invoke('exportTable', [{ table: 't' }, ['v'], {}, null, null]), why);
  await assert.rejects(host.invoke('exportDb', ['copy.db']), why);
  await assert.rejects(host.invoke('openCellEditor', [{ table: 't' }, 1, 'v', {}, { download: true }]), why);
  assert.equal(order().length, before, 'nothing was sent');
  await assert.rejects(host.saveToDisk(), /a\.db was not saved\. The unsaved changes are kept: another program/);
  assert.deepEqual([order().slice(before), engine.saved], [['restoreUnsavedChanges'], []], 'a Save tries them first');
  await read(host);
  assert.deepEqual([host.hasUnsavedChanges(), host.listDatabases()[0].isDirty, /Edited/.test(titles.at(-1)!)], [true, true, true]);
  const line = told('changesHeld')[0];
  assert.deepEqual([line.held, line.choices, told('changesLost')], [true, true, []]);
  assert.match(line.text, /The unsaved changes to a\.db are not in what is shown\./);
  // The other program put its value back.
  answers.splice(0);
  await host.saveToDisk();
  assert.deepEqual([engine.saved, host.hasUnsavedChanges(), told('changesHeld').at(-1)!.held], [[1], false, false]);
});

test('held: a change that waited behind the loss is not made on the file without them', async () => {
  const { host, edit, failNext, answers, order } = await keepingSession();
  await edit('one');
  failNext('getTableInfo');
  answers.push(refused('full'));
  const [, change] = await Promise.allSettled([read(host), edit('two')]);
  assert.match(String((change as PromiseRejectedResult).reason), /no room for them on the disk/);
  assert.equal(order().at(-1), 'restoreUnsavedChanges');
});

test('held: Try again puts them back, with their undo', async () => {
  const { host, edit, failNext, answers, told, engine } = await keepingSession();
  await edit('one');
  await edit('two');
  await undo(host);
  failNext('getTableInfo');
  answers.push(refused('failed'));
  await assert.rejects(read(host));
  const id = host.activeDatabaseId();
  await host.tryHeldChanges(id);
  assert.equal(told('changesHeld').at(-1)!.held, true);
  answers.splice(0);
  await host.tryHeldChanges(id);
  await settled();
  assert.deepEqual([told('changesHeld').at(-1)!.held, engine.open, host.hasUnsavedChanges()], [false, true, true]);
  assert.deepEqual([(await redo(host)).performed, (await undo(host)).performed, (await undo(host)).performed], [true, true, true]);
});

test('held: Discard changes asks, and gives them up in the engine too', async () => {
  let confirm = false;
  const asked: any[] = [];
  const { host, edit, failNext, answers, order, told } = await keepingSession({ confirmAction: async (question: any) => { asked.push(question); return confirm; } });
  await edit('one');
  await host.saveToDisk();
  await edit('two');
  failNext('getTableInfo');
  answers.push(refused('conflict'));
  await assert.rejects(read(host));
  const id = host.activeDatabaseId();
  assert.deepEqual(await host.discardHeldChanges(id), { discarded: false });
  assert.equal(host.hasUnsavedChanges(), true);
  confirm = true;
  assert.deepEqual(await host.discardHeldChanges(id), { discarded: true });
  assert.deepEqual([asked.length, order().includes('ROLLBACK'), host.hasUnsavedChanges(), told('changesHeld').at(-1)!.held], [2, true, false, false]);
  await edit('three');
  assert.deepEqual([(await undo(host)).performed, (await undo(host)).performed, (await undo(host)).performed], [true, true, false], 'the saved change is still there to undo');
});

test('held: Refresh From Disk discards them as it discards any, and a close ends the tries', async () => {
  const { host, edit, failNext, answers, told, order } = await keepingSession();
  for (const end of [() => host.refreshFromDisk(), () => host.closeDatabase(host.activeDatabaseId()!)]) {
    await edit('one');
    failNext('getTableInfo');
    answers.splice(0, answers.length, refused('unreadable'));
    await assert.rejects(read(host));
    assert.equal(host.hasUnsavedChanges(), true);
    await end();
    assert.deepEqual([host.hasUnsavedChanges(), told('changesHeld').at(-1)!.held], [false, false]);
  }
  assert.equal(order().filter(method => method === 'initializeDatabase').length, 2);
});

test('held while the file cannot be read: tried again by itself, every 2 s and after a minute every 10 s, and when the user looks', async (t) => {
  const { host, edit, failNext, answers, told, order } = await keepingSession();
  await edit('one');
  const real = setTimeout;
  const pause = () => new Promise(resolve => real(resolve, 2));
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  failNext('getTableInfo');
  answers.push(refused('unreadable'));
  await assert.rejects(read(host));
  const tries = () => order().filter(method => method === 'restoreUnsavedChanges').length;
  const pass = async (ms: number) => { t.mock.timers.tick(ms); await pause(); };
  assert.deepEqual([tries(), told('changesHeld')[0].choices], [1, false]);
  assert.match(told('changesHeld')[0].text, /a\.db are on hold because the file cannot be read right now/);
  await pass(1900);
  assert.equal(tries(), 1);
  await pass(100);
  assert.equal(tries(), 2);
  for (let second = 0; second < 58; second += 2) await pass(2000);
  const afterMinute = tries();
  assert.equal(afterMinute, 31);
  await pass(8000);
  assert.equal(tries(), afterMinute);
  await pass(2000);
  assert.equal(tries(), afterMinute + 1);
  // Loading the table asks at once.
  await host.invoke('fetchTableData', ['t', {}]).catch(() => {});
  assert.equal(tries(), afterMinute + 2);
  answers.splice(0);
  await pass(10000);
  assert.deepEqual([tries(), told('changesHeld').at(-1)!.held], [afterMinute + 3, false]);
  await pass(60000);
  assert.equal(tries(), afterMinute + 3, 'and then no more');
});

test('no answer to the restore while the sidecar lives: held, and tried again', async () => {
  const { host, edit, failNext, bridge, told } = await keepingSession();
  await edit('one');
  const { nativeRpc } = bridge;
  let silent = true;
  bridge.nativeRpc = async (dbId: string, json: string) => {
    const answer = await nativeRpc(dbId, json);
    if (silent && JSON.parse(json).content.targetMethod === 'restoreUnsavedChanges') { silent = false; throw new Error('ERR_NATIVE_RPC_TIMEOUT: no answer'); }
    return answer;
  };
  failNext('getTableInfo');
  await assert.rejects(read(host));
  assert.deepEqual([told('changesHeld').at(-1)!.held, host.hasUnsavedChanges()], [true, true]);
  const notice = told('changesHeld').at(-1)!.text;
  assert.match(notice, /a\.db may be missing from the table/);
  assert.doesNotMatch(notice, /cannot be read|are not in what is shown/);
  await assert.rejects(edit('two'), /may be missing from the table/);
  bridge.nativeRpc = async (id: string, json: string) => {
    if (JSON.parse(json).content.targetMethod === 'restoreUnsavedChanges') throw new Error('ERR_NATIVE_FILE_UNREACHABLE: file away');
    return nativeRpc(id, json);
  };
  await assert.rejects(host.saveToDisk(), /may be missing from the table/);
  assert.equal(told('changesHeld').at(-1)!.text, notice);
  bridge.nativeRpc = nativeRpc;
  await host.tryHeldChanges(host.activeDatabaseId());
  assert.deepEqual([told('changesHeld').at(-1)!.held, host.hasUnsavedChanges(), told('changesLost')], [false, true, []]);
});

for (const held of [false, true]) test('a sidecar that ends in the middle of a restore' + (held ? ' of changes that are held' : '') + ': they are lost, and every call says so', async () => {
  const { host, edit, failNext, bridge, answers, told, engine } = await keepingSession();
  await edit('one');
  const { nativeRpc } = bridge;
  let ended = !held;
  bridge.nativeRpc = async (dbId: string, json: string) => {
    if (ended && JSON.parse(json).content.targetMethod === 'restoreUnsavedChanges') throw new Error('ERR_NATIVE_SIDECAR_EXITED: the sidecar ended');
    return nativeRpc(dbId, json);
  };
  failNext('getTableInfo');
  if (held) answers.push(refused('conflict'));
  const loads = told('refreshContent').length;
  const first = read(host);
  if (held) {
    await assert.rejects(first, /disk I\/O error/);
    ended = true;
    await assert.rejects(host.tryHeldChanges(host.activeDatabaseId()), /stopped .* Changes that were not saved are lost/);
    assert.deepEqual(told('changesHeld').at(-1), { dbId: host.activeDatabaseId(), name: 'a.db', held: false, back: false });
  } else {
    await assert.rejects(first, /stopped .* Changes that were not saved are lost/);
  }
  await settled();
  assert.ok(told('refreshContent').length > loads, 'the page is loaded again, and its first read says it');
  assert.equal(host.hasUnsavedChanges(), false);
  await assert.rejects(read(host), /stopped .* Changes that were not saved are lost/);
  assert.match((await host.saveToDisk() as Content).message, /stopped .* Changes that were not saved are lost/);
  assert.deepEqual(engine.saved, []);
});

for (const action of ['Save', 'Try again']) {
  for (const [result, amount] of [['all', 'both'], ['part', 'one'], ['lost', 'neither']]) {
    test(action + ' on two held edits follows a read that restored ' + amount, async () => {
      const { host, edit, failNext, answers, engine, order, told } = await keepingSession();
      await edit('one');
      await edit('two');
      failNext('getTableInfo');
      answers.push(refused('unreadable'));
      await assert.rejects(read(host), /disk I\/O error/);
      answers.splice(0);
      if (result === 'part') answers.push(part(1, 2));
      if (result === 'lost') answers.push({ state: 'lost', of: 2, open: false });
      let queued: Promise<unknown> | undefined;
      engine.before = ({ targetMethod }) => {
        if (targetMethod === 'restoreUnsavedChanges' && !queued) {
          queued = action === 'Save' ? host.saveToDisk() : host.tryHeldChanges(host.activeDatabaseId());
        }
      };
      failNext('getTableInfo');
      await assert.rejects(read(host), /disk I\/O error/);
      assert.ok(queued);
      if (result === 'all') {
        const answer = await queued;
        assert.equal(action === 'Save' ? (answer as Content).success : answer, true);
      } else {
        await assert.rejects(queued, /changed while|were discarded|was not saved/);
        assert.equal(told(result === 'part' ? 'changesPartlyBack' : 'changesLost').length, 1);
      }
      const saved = action === 'Save' && result === 'all';
      assert.equal(order().filter(name => name === 'restoreUnsavedChanges').length, 2);
      assert.equal(engine.pending.length, result === 'all' ? 2 : result === 'part' ? 1 : 0);
      assert.deepEqual(engine.saved, saved ? [2] : []);
      assert.equal(host.hasUnsavedChanges(), !saved && result !== 'lost');
    });
  }
  for (const end of ['replaced', 'stopped', 'closed']) {
    test(action + ' on held changes reports a database ' + end + ' during the restore', async () => {
      const { host, edit, failNext, answers, engine } = await keepingSession();
      await edit('one');
      failNext('getTableInfo');
      answers.push(refused('conflict'));
      await assert.rejects(read(host), /disk I\/O error/);
      const id = host.activeDatabaseId()!;
      engine.before = async ({ targetMethod }) => {
        if (targetMethod !== 'restoreUnsavedChanges') return;
        if (end === 'closed') {
          await host.closeDatabase(id);
          return;
        }
        throw new Error(end === 'replaced' ? 'ERR_NATIVE_FILE_CHANGED: another file' : 'ERR_NATIVE_SIDECAR_EXITED: ended');
      };
      await assert.rejects(action === 'Save' ? host.saveToDisk() : host.tryHeldChanges(id), new RegExp(end));
      assert.deepEqual(engine.saved, []);
    });
  }
}

test('Try again cannot use an earlier full restore after a second loss', async () => {
  const { host, edit, failNext, answers, engine, told } = await keepingSession();
  await edit('one');
  await edit('two');
  failNext('getTableInfo');
  answers.push(refused('unreadable'), part(2, 2, { stoppedBy: null }), part(1, 2));
  await assert.rejects(read(host), /disk I\/O error/);
  let again: Promise<unknown> | undefined;
  let second: Promise<unknown> | undefined;
  engine.before = ({ targetMethod }) => {
    if (targetMethod === 'restoreUnsavedChanges' && !again) {
      failNext('getTableInfo');
      second = assert.rejects(read(host), /disk I\/O error/);
      again = host.tryHeldChanges(host.activeDatabaseId());
    }
  };
  failNext('getTableInfo');
  await assert.rejects(read(host), /disk I\/O error/);
  assert.ok(again && second);
  await second;
  await assert.rejects(again, /changed while/);
  assert.equal(told('changesPartlyBack').length, 1);
  assert.deepEqual(engine.pending, ['edit']);
});

test('Auto-Commit: a change whose Save failed and could not be put back is held, and the change is answered as made', async () => {
  const { host, edit, failNext, answers, told } = await keepingSession({}, { instantCommit: 'always' });
  failNext('COMMIT', OPEN);
  answers.push(refused('full'));
  await edit('one');
  assert.deepEqual([told('changeNotSaved'), told('changesHeld').length, host.hasUnsavedChanges()], [[], 1, true]);
});

test('held for an answer that got lost, and a change had come first: told as lost, and nothing of it stands', async () => {
  const { host, edit, failNext, answers, told, order, engine } = await keepingSession();
  await edit('one');
  failNext('getTableInfo');
  answers.push(() => { throw new Error('ERR_NATIVE_RPC_TIMEOUT: restoreUnsavedChanges'); }, { state: 'standing', lost: 1, open: true });
  await assert.rejects(read(host));
  assert.equal(told('changesHeld').at(-1)!.held, true);
  await host.tryHeldChanges(host.activeDatabaseId());
  assert.deepEqual([order().includes('ROLLBACK'), told('changesLost').length, host.hasUnsavedChanges(), engine.saved], [true, 1, false, []]);
});

test('held changes that are given up by the engine after all are told as lost', async () => {
  const { host, edit, failNext, answers, told } = await keepingSession();
  await edit('one');
  failNext('getTableInfo');
  answers.push(refused('conflict'), { state: 'lost', of: 1, open: false });
  await assert.rejects(read(host));
  await assert.rejects(host.saveToDisk(), /were discarded/);
  assert.deepEqual([told('changesLost').length, host.hasUnsavedChanges(), told('changesHeld').at(-1)!.held], [1, false, false]);
});

test('after the file was opened again, only the changes put back can be undone', async () => {
  for (const state of ['all', 'part', 'nothing']) {
    const { host, edit, lose, answers, engine, told } = await keepingSession();
    await edit('saved');
    await host.saveToDisk();
    const before = (await host.invoke('initialize', []) as any).connectionGeneration;
    if (state !== 'nothing') await edit('kept');
    if (state === 'part') await edit('gone');
    answers.push(state === 'nothing' ? { state, open: false, reopened: 1 }
      : part(1, state === 'part' ? 2 : 1, { applied: [2], reopened: 1 }));
    lose();
    await read(host);
    const after = (await host.invoke('initialize', []) as any).connectionGeneration;
    assert.equal(after, before + 1, state);
    assert.deepEqual([host.hasUnsavedChanges(), told('changesPartlyBack').length], [state !== 'nothing', Number(state === 'part')]);
    if (state !== 'nothing') assert.equal((await undo(host)).performed, true);
    assert.deepEqual(await undo(host), { performed: false, reason: 'empty' }, state);
    assert.deepEqual(engine.sent.filter(c => c.targetMethod === 'undoHistoryEntry').map(c => c.payload[0]), state === 'nothing' ? [] : [2]);
  }
});

test('a refused restore on a new connection waits for its list of changes, then follows it just once', async () => {
  const { host, edit, lose, answers, engine } = await keepingSession();
  await edit('saved');
  await host.saveToDisk();
  await edit('kept');
  answers.push(refused('conflict', { reopened: 1 }), part(1, 1, { applied: [2], reopened: 1 }));
  lose();
  await read(host);
  await host.tryHeldChanges(host.activeDatabaseId());
  await host.saveToDisk();
  await edit('next');
  answers.splice(0, answers.length, part(1, 1, { applied: [3], reopened: 1 }));
  lose();
  await read(host);
  assert.deepEqual([(await undo(host)).performed, (await undo(host)).performed, (await undo(host)).performed], [true, true, false]);
  assert.deepEqual(engine.sent.filter(c => c.targetMethod === 'undoHistoryEntry').map(c => c.payload[0]), [3, 2]);
});

test('discard after a refusal on a new connection has no earlier undo history', async () => {
  const { host, edit, lose, answers } = await keepingSession();
  await edit('saved');
  await host.saveToDisk();
  await edit('kept');
  answers.push(refused('conflict', { reopened: 1 }));
  lose();
  await read(host);
  assert.deepEqual(await host.discardHeldChanges(host.activeDatabaseId()), { discarded: true });
  assert.deepEqual(await undo(host), { performed: false, reason: 'empty' });
});

test('a change answered as made on a new connection is counted only by its caller', async () => {
  const { host, edit, failNext, answers } = await keepingSession();
  await edit('first');
  failNext('updateCellBatch', { success: true, errorMessage: undefined, data: { history: { id: 2, bytes: 10, cells: 1, rows: 1 }, moved: [] } });
  answers.push(part(2, 2, { reopened: 1, stoppedBy: null }));
  await edit('second');
  assert.deepEqual([(await undo(host)).performed, (await undo(host)).performed, host.hasUnsavedChanges()], [true, true, false]);
});

const unavailable = () => { throw new Error('ERR_NATIVE_FILE_UNREACHABLE: The file is away.'); };
const malformed = { errorMessage: 'database disk image is malformed (SQLITE_CORRUPT)' };

test('after a shell refusal the next console run waits for a check of the file and any restore', async () => {
  for (const dead of [false, true]) {
    const { host, edit, bridge, lose, answers, engine, order } = await keepingSession();
    await edit('one');
    const { nativeRpc } = bridge;
    bridge.nativeRpc = unavailable;
    await assert.rejects(host.saveToDisk(), /file is away/);
    bridge.nativeRpc = nativeRpc;
    const sent = order().length;
    engine.before = ({ targetMethod, payload }) => {
      if (targetMethod === 'ping' && payload[0] === 'file' && dead) lose();
    };
    answers.push(part(1, 1, { reopened: 1, stoppedBy: null }));
    await host.invoke('runConsole', ['UPDATE t SET v = 2', {}]);
    assert.deepEqual(order().slice(sent), dead ? ['ping', 'restoreUnsavedChanges', 'runConsole'] : ['ping', 'runConsole']);
    await host.saveToDisk();
    assert.deepEqual(engine.saved, [2]);
  }
});

test('a Save after a shell refusal cannot save just the part put back by the file check', async () => {
  const { host, edit, bridge, lose, answers, engine, order } = await keepingSession();
  await edit('one');
  await edit('two');
  const { nativeRpc } = bridge;
  bridge.nativeRpc = unavailable;
  await assert.rejects(host.saveToDisk(), /file is away/);
  bridge.nativeRpc = nativeRpc;
  answers.push(part(1, 2, { reopened: 1, applied: [1] }));
  lose();
  await assert.rejects(host.saveToDisk(), /only 1 of its 2/);
  assert.equal(order().includes('COMMIT'), false);
  await host.saveToDisk();
  assert.deepEqual(engine.saved, [1]);
});

test('the first Undo on return picks an entry from the restored history', async () => {
  const { host, edit, bridge, lose, answers, engine } = await keepingSession();
  await edit('one');
  const { nativeRpc } = bridge;
  bridge.nativeRpc = unavailable;
  await assert.rejects(host.saveToDisk(), /file is away/);
  bridge.nativeRpc = nativeRpc;
  answers.push(part(1, 1, { reopened: 1, applied: [1], stoppedBy: null }));
  lose();
  assert.equal((await undo(host)).performed, true);
  assert.equal(host.hasUnsavedChanges(), false);
  assert.deepEqual(engine.sent.filter(c => c.targetMethod === 'undoHistoryEntry').map(c => c.payload), [[1]]);
});

test('a later Save may save everything put back after the user saw an earlier partial restore', async () => {
  const { host, edit, bridge, lose, answers, engine } = await keepingSession();
  await edit('one');
  await edit('two');
  answers.push(part(1, 2, { applied: [1] }), part(1, 1, { reopened: 1, applied: [1], stoppedBy: null }));
  lose();
  await read(host);
  const { nativeRpc } = bridge;
  bridge.nativeRpc = unavailable;
  await assert.rejects(host.saveToDisk(), /file is away/);
  bridge.nativeRpc = nativeRpc;
  lose();
  await host.saveToDisk();
  assert.deepEqual(engine.saved, [1]);
});

test('a restore the shell cannot confirm keeps the edits until the next confirmed answer', async () => {
  const { host, edit, lose, answers, told, engine } = await keepingSession();
  await edit('one');
  answers.push(unavailable, part(1, 1, { reopened: 1 }));
  lose();
  await assert.rejects(read(host), /file cannot be read/);
  assert.deepEqual([host.hasUnsavedChanges(), told('changesHeld').at(-1)?.choices, engine.saved], [true, false, []]);
  assert.equal((await host.saveToDisk()).success, true);
  assert.deepEqual([host.hasUnsavedChanges(), told('changesHeld').at(-1)?.held, engine.saved], [false, false, [1]]);
});

test('with nothing unsaved the next read keeps asking for a connection without announcing edits', async () => {
  for (const first of [refused('unreadable', { of: 0 }), unavailable]) {
    const { host, failNext, answers, order, told } = await keepingSession();
    answers.push(first, unavailable, { state: 'nothing', open: false, reopened: 1 });
    failNext('getTableInfo', malformed);
    await assert.rejects(read(host), /cannot be read|file is away/);
    await assert.rejects(read(host), /cannot be read|file is away/);
    await read(host);
    await read(host);
    assert.deepEqual(order().slice(-6), ['getTableInfo', 'restoreUnsavedChanges', 'restoreUnsavedChanges',
      'restoreUnsavedChanges', 'getTableInfo', 'getTableInfo']);
    assert.deepEqual([host.hasUnsavedChanges(), told('changesLost'), told('changesHeld'), order().includes('ROLLBACK')], [false, [], [], false]);
  }
});

test('Discard opens the bound file again when there is no connection for a rollback', async () => {
  const { host, edit, lose, answers, engine, bridge, order } = await keepingSession();
  await edit('one');
  answers.push(refused('unreadable'));
  lose();
  await assert.rejects(read(host), /file cannot be read/);
  const { nativeRpc } = bridge;
  bridge.nativeRpc = async (id: string, json: string) => {
    const reply = JSON.parse(await nativeRpc(id, json));
    if (JSON.parse(json).content.payload[0] === 'ROLLBACK') Object.assign(reply.content, { success: false, errorMessage: 'No database initialized' });
    return JSON.stringify(reply);
  };
  assert.deepEqual(await host.discardHeldChanges(host.activeDatabaseId()), { discarded: true });
  assert.deepEqual(order().slice(-2), ['ROLLBACK', 'initializeDatabase']);
  assert.equal(engine.sent.at(-1)?.payload[1].path, '/tmp/a.db');
  assert.equal(host.hasUnsavedChanges(), false);
  await read(host);
  assert.equal((await undo(host)).performed, false);
});

test('Discard checks the file after a rollback on the old connection, even if the rollback succeeded', async () => {
  const { host, edit, lose, answers, order } = await keepingSession();
  await edit('saved');
  await host.saveToDisk();
  await edit('discard');
  answers.push(unavailable, { state: 'nothing', open: false, reopened: 1 });
  lose();
  await assert.rejects(read(host), /file cannot be read/);
  assert.deepEqual(await host.discardHeldChanges(host.activeDatabaseId()), { discarded: true });
  await read(host);
  assert.deepEqual(order().slice(order().indexOf('ROLLBACK')).filter(name => name !== 'dropHistoryEntries'),
    ['ROLLBACK', 'restoreUnsavedChanges', 'getTableInfo']);
  assert.equal(host.hasUnsavedChanges(), false);
  assert.equal((await undo(host)).performed, false);
});

test('a refused Discard keeps the changes until the bound file can be opened', async () => {
  const { host, edit, lose, answers, engine, told } = await keepingSession();
  await edit('one');
  answers.push(refused('unreadable'));
  lose();
  await assert.rejects(read(host), /file cannot be read/);
  engine.before = ({ targetMethod, payload }) => {
    if (targetMethod === 'initializeDatabase' || payload[0] === 'ROLLBACK') unavailable();
  };
  const id = host.activeDatabaseId();
  await assert.rejects(host.discardHeldChanges(id), /file is away/);
  assert.deepEqual([host.hasUnsavedChanges(), told('changesHeld').at(-1)?.held], [true, true]);
  engine.before = ({ payload }) => { if (payload[0] === 'ROLLBACK') unavailable(); };
  assert.deepEqual(await host.discardHeldChanges(id), { discarded: true });
  assert.deepEqual([host.hasUnsavedChanges(), told('changesHeld').at(-1)?.held], [false, false]);
});

test('a page that loses the file while reading its columns tells the user to wait for the file', async () => {
  const { host, edit, failNext, answers, told } = await keepingSession();
  await edit('one');
  answers.push(refused('unreadable'), part(1, 1, { reopened: 1 }));
  failNext('fetchTableData', { errorMessage: 'Cell containment requires a positive column count, got 0' });
  await assert.rejects(host.invoke('fetchTableData', ['t', { columns: ['v'], limit: 1, offset: 0 }]), /file cannot be read right now/);
  assert.equal(told('changesHeld').at(-1)?.held, true);
  assert.equal(await host.tryHeldChanges(host.activeDatabaseId()), true);
  assert.equal(host.hasUnsavedChanges(), true);
});

test('a failed read is sent once more on a replacement connection before a queued edit', async () => {
  const { host, edit, failNext, answers, order, told } = await keepingSession();
  await edit('one');
  answers.push(part(1, 1, { reopened: 1 }));
  failNext('getTableInfo', malformed);
  await Promise.all([read(host), edit('two')]);
  assert.deepEqual(order().slice(-4), ['getTableInfo', 'restoreUnsavedChanges', 'getTableInfo', 'updateCellBatch']);
  assert.deepEqual([host.hasUnsavedChanges(), told('changesLost')], [true, []]);
  failNext('getTableInfo', malformed);
  await assert.rejects(read(host), /malformed/);
  assert.deepEqual(order().slice(-2), ['getTableInfo', 'restoreUnsavedChanges']);
});

test('a read that finds another lost connection stops after its one retry', async () => {
  const { host, failNext, answers, order, engine } = await keepingSession();
  answers.push({ state: 'nothing', open: false, reopened: 1 }, { state: 'nothing', open: false, reopened: 2 });
  engine.before = ({ targetMethod }) => { if (targetMethod === 'getTableInfo') failNext('getTableInfo', malformed); };
  failNext('getTableInfo', malformed);
  await assert.rejects(read(host), /reopened|cannot be read/);
  assert.deepEqual(order().slice(-4), ['getTableInfo', 'restoreUnsavedChanges', 'getTableInfo', 'restoreUnsavedChanges']);
});

test('a failed change on a connection that went away never runs twice or reports file damage', async () => {
  const { edit, failNext, answers, order } = await keepingSession();
  await edit('one');
  answers.push(part(1, 1, { reopened: 1 }));
  failNext('updateCellBatch', { ...malformed, ...OPEN });
  await assert.rejects(edit('two'), /could not be made/);
  assert.deepEqual(order().slice(-2), ['updateCellBatch', 'restoreUnsavedChanges']);
});

test('after a Refresh refused before sending, the first console run checks the old file too', async () => {
  const { host, engine, lose, answers, order } = await keepingSession();
  engine.before = ({ targetMethod }) => {
    if (targetMethod === 'initializeDatabase') unavailable();
  };
  await assert.rejects(host.refreshFromDisk(), /file is away/);
  const sent = order().length;
  engine.before = ({ targetMethod, payload }) => {
    if (targetMethod === 'ping' && payload[0] === 'file') lose();
  };
  answers.push({ state: 'nothing', reopened: 1, open: false });
  await host.invoke('runConsole', ['UPDATE t SET v = 2', {}]);
  assert.deepEqual(order().slice(sent), ['ping', 'restoreUnsavedChanges', 'runConsole']);
  await host.saveToDisk();
  assert.deepEqual(engine.saved, [1]);
});

test('after an unconfirmed Refresh a successful open precedes ordinary calls again', async () => {
  const { host, engine, order } = await keepingSession();
  let proven = true;
  let left = 2;
  engine.before = ({ targetMethod }) => {
    if (targetMethod === 'initializeDatabase') proven = left-- === 0;
    if (!proven) unavailable();
  };
  await assert.rejects(host.refreshFromDisk(), /file is away/);
  await assert.rejects(read(host), /file is away/);
  await read(host);
  assert.deepEqual(order().slice(-6), ['initializeDatabase', 'ping', 'initializeDatabase', 'ping', 'initializeDatabase', 'getTableInfo']);
  assert.equal(host.hasUnsavedChanges(), false);
});

test('while a restore waits, reads report the file as unavailable and the edits stay unsaved', async () => {
  const { host, edit, failNext, answers, told } = await keepingSession();
  await edit('one');
  answers.push(unavailable);
  failNext('getTableInfo', malformed);
  await assert.rejects(read(host), /cannot be read/);
  assert.deepEqual([host.hasUnsavedChanges(), told('changesHeld').at(-1)?.choices], [true, false]);
  const id = host.activeDatabaseId();
  assert.ok(id);
  await host.closeDatabase(id);
});

test('the console names a lost handle only when the file had to be opened again', async () => {
  for (const reopened of [0, 1]) {
    const { host, edit, failNext, answers, order } = await keepingSession();
    await edit('one');
    answers.push(part(1, 1, { reopened }));
    failNext('runConsole', {
      success: true, errorMessage: undefined, data: { results: [], mutated: false, error: 'statement 1: ' + malformed.errorMessage,
        rolledBack: false, committed: false }, nativeSession: { open: true }
    });
    const run = await host.invoke('runConsole', ['SELECT 1', {}]) as Content;
    if (reopened) {
      assert.match(run.error, /reopened/);
      assert.doesNotMatch(run.error + run.notice, /malformed|file is damaged/);
    } else assert.match(run.error, /malformed/);
    assert.equal(order().filter(word => word === 'runConsole').length, 1);
  }
});

test('a page from before the restore is read from what actually came back, also on the original connection', async () => {
  for (const reopened of [0, 1]) {
    const { host, edit, lose, answers, bridge, told } = await keepingSession();
    let pages = 0;
    bridge.nativeReadPage = async (id: string, json: string) => {
      const answer = JSON.parse(await bridge.nativeRpc(id, json));
      answer.content.data = { headers: ['v'], rows: [[++pages === 1 ? 'before' : 'after']] };
      return new TextEncoder().encode(JSON.stringify(answer));
    };
    await edit('one');
    await edit('two');
    answers.push(part(1, 2, { reopened }));
    lose();
    const page = await host.invoke('fetchTableData', ['t', { columns: ['v'], limit: 1, offset: 0 }]) as any;
    assert.deepEqual([page.rows, pages, told('changesPartlyBack').length], [[['after']], 2, 1]);
  }
});

test('a second interruption cannot return a page from before that restore', async () => {
  const { host, edit, lose, answers, order, engine } = await keepingSession();
  await edit('one');
  answers.push(part(1, 1, { reopened: 1 }), part(1, 1, { reopened: 2 }));
  engine.before = ({ targetMethod }) => { if (targetMethod === 'getTableInfo') lose(); };
  await assert.rejects(read(host), /Try again/);
  assert.deepEqual(order().slice(-4), ['getTableInfo', 'restoreUnsavedChanges', 'getTableInfo', 'restoreUnsavedChanges']);
});

test('the packed page route also reads again on the replacement connection', async () => {
  const { host, edit, failNext, answers, order, bridge } = await keepingSession();
  let pages = 0;
  bridge.nativeReadPage = async (id: string, json: string) => {
    pages++;
    const answer = JSON.parse(await bridge.nativeRpc(id, json));
    if (answer.content.success) answer.content.data = { headers: ['v'], rows: [['one']] };
    return new TextEncoder().encode(JSON.stringify(answer));
  };
  await edit('one');
  answers.push(part(1, 1, { reopened: 1 }));
  failNext('fetchTableData', malformed);
  const page = await host.invoke('fetchTableData', ['t', { columns: ['v'], limit: 1, offset: 0 }]) as any;
  assert.deepEqual([page.rows, pages], [[['one']], 2]);
  assert.deepEqual(order().slice(-3), ['fetchTableData', 'restoreUnsavedChanges', 'fetchTableData']);
});
