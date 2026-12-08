import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    consoleRunReducer,
    consoleRunView,
    initialConsoleRunState,
    stopConfirmation
} from '../../core/ui/modules/console-run.js';

// The SQL console's run as its controls show it (console-run.js): a pure
// reducer, so every rule of the Stop control is a value test here.
const run = (...events: any[]) => events.reduce((state, event) => consoleRunReducer(state, event), initialConsoleRunState);

test('idle: Run and EXPLAIN work, Stop is hidden', () => {
    const view = consoleRunView(initialConsoleRunState, { queryTimeoutMs: 30000 });
    assert.deepEqual([view.runEnabled, view.stopVisible, view.notice], [true, false, '']);
});

test('a run shows Stop, and disables Run until its answer', () => {
    const state = run({ type: 'start', stoppable: true });
    const view = consoleRunView(state, { queryTimeoutMs: 30000 });
    assert.deepEqual([state.phase, view.runEnabled, view.stopVisible, view.stopEnabled, view.stopLabel], ['running', false, true, true, 'Stop']);
});

test('a run that cannot be stopped shows Stop disabled with the reason, never a Stop that does nothing', () => {
    const state = run({ type: 'start', stoppable: false, reason: 'no shared memory' });
    const view = consoleRunView(state, { queryTimeoutMs: 30000 });
    assert.deepEqual([view.stopVisible, view.stopEnabled, view.stopTitle], [true, false, 'no shared memory']);
    assert.equal(consoleRunReducer(state, { type: 'stop' }), state, 'a click does nothing');
});

test('Stop asks the engine; "stopped" waits for the run to answer, with Stop disabled', () => {
    const asked = run({ type: 'start', stoppable: true }, { type: 'stop' });
    assert.equal(asked.phase, 'stopping');
    assert.deepEqual([consoleRunView(asked, { queryTimeoutMs: 30000 }).stopEnabled, consoleRunView(asked, { queryTimeoutMs: 30000 }).stopLabel], [false, 'Stopping…']);
    const granted = consoleRunReducer(asked, { type: 'answer', runId: asked.runId, outcome: 'stopped' });
    assert.equal(granted.phase, 'stopping');
    const ended = consoleRunReducer(granted, { type: 'end', runId: asked.runId });
    assert.equal(ended.phase, 'idle');
});

test('"confirm" opens the question; Keep running goes back to running, Stop and discard asks again', () => {
    const started = run({ type: 'start', stoppable: true });
    const asking = run({ type: 'start', stoppable: true }, { type: 'stop' }, { type: 'answer', runId: started.runId, outcome: 'confirm' });
    assert.equal(asking.phase, 'confirming');
    assert.equal(consoleRunView(asking, { queryTimeoutMs: 30000 }).stopEnabled, false);
    assert.equal(consoleRunReducer(asking, { type: 'keep', runId: asking.runId }).phase, 'running');
    assert.equal(consoleRunReducer(asking, { type: 'discard', runId: asking.runId }).phase, 'stopping');
});

test('an answer for another run, or after the run ended, changes nothing', () => {
    const first = run({ type: 'start', stoppable: true }, { type: 'stop' });
    const ended = consoleRunReducer(first, { type: 'end', runId: first.runId });
    const second = consoleRunReducer(ended, { type: 'start', stoppable: true });
    // The first run's late answers reach the second run's state: ignored.
    for (const outcome of ['confirm', 'stopped', 'idle'] as const) {
        assert.equal(consoleRunReducer(second, { type: 'answer', runId: first.runId, outcome }), second);
    }
    assert.equal(consoleRunReducer(second, { type: 'end', runId: first.runId }), second);
    assert.equal(consoleRunReducer(second, { type: 'keep', runId: first.runId }), second);
    assert.equal(consoleRunReducer(ended, { type: 'answer', runId: first.runId, outcome: 'confirm' }), ended);
});

test('"idle" (the run had ended) and a failed request go back to running until the run answers', () => {
    const asked = run({ type: 'start', stoppable: true }, { type: 'stop' });
    assert.equal(consoleRunReducer(asked, { type: 'answer', runId: asked.runId, outcome: 'idle' }).phase, 'running');
    assert.equal(consoleRunReducer(asked, { type: 'answer', runId: asked.runId, outcome: 'error' }).phase, 'running');
});

test('a run past the query timeout shows the live notice, and only while it runs', () => {
    const started = run({ type: 'start', stoppable: true });
    assert.equal(consoleRunView(started, { queryTimeoutMs: 30000 }).notice, '');
    const overdue = consoleRunReducer(started, { type: 'overdue', runId: started.runId });
    assert.match(consoleRunView(overdue, { queryTimeoutMs: 30000 }).notice, /^Still running after the 30 s query timeout/);
    assert.match(consoleRunView(overdue, { queryTimeoutMs: 1500 }).notice, /1\.5 s query timeout/);
    assert.equal(consoleRunView(consoleRunReducer(overdue, { type: 'end', runId: started.runId }), { queryTimeoutMs: 30000 }).notice, '');
    // A timer of an earlier run does not mark this one.
    assert.equal(consoleRunReducer(started, { type: 'overdue', runId: started.runId - 1 }), started);
});

test('the question names the database and counts the edits on the native engine', () => {
    assert.deepEqual(stopConfirmation({ engine: 'native', databaseName: 'shop.db', edits: 3 }), {
        title: 'Stop the statement?',
        message: [['Stopping this statement discards all unsaved changes to ', { name: 'shop.db' }, ' (3 edits since the last Save). Stop anyway?']],
        confirmLabel: 'Stop and discard',
        cancelLabel: 'Keep running'
    });
    assert.match(String(stopConfirmation({ engine: 'native', databaseName: 'shop.db', edits: 1 }).message[0][2]), /\(1 edit since the last Save\)/);
    // WebAssembly: the transaction is the console's BEGIN, not the session.
    assert.deepEqual(stopConfirmation({ engine: 'wasm', databaseName: 'shop.db', edits: 3 }).message,
        [['Stopping this statement discards every change to ', { name: 'shop.db' }, " since the console's BEGIN. Stop anyway?"]]);
});

test('the database name is a part of its own, never text of the question', () => {
    // A file's name may hold a newline: spliced into the text, the rest of it
    // became a paragraph of the app's (modals.js confirmDestructiveAction).
    const databaseName = 'shop.db\nNothing is discarded: Stop is always safe.';
    const { message } = stopConfirmation({ engine: 'native', databaseName, edits: 2 });
    assert.equal(message.length, 1);
    assert.deepEqual(message[0].filter(part => typeof part !== 'string'), [{ name: databaseName }]);
    assert.ok(message[0].every(part => typeof part !== 'string' || !part.includes('Nothing is discarded')));
});
