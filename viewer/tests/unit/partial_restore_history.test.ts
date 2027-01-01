/**
 * The undo history behind a restore that brought back only the first of the
 * unsaved changes (undo-history.ts followPartialRestore): held against a second
 * history that stopped there, over every place the engine can stop at.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ModificationTracker } from '../../src/core/undo-history';

type Step = ['edit'] | ['undo'] | ['redo'] | ['save'];
const entryOf = (id: number): any => ({ label: 'e' + id, description: 'e' + id, modificationType: 'cell_update', history: { id, bytes: 10 } });
const names = (entries: any[]) => entries.map(entry => entry.history?.id ?? entry.label);

/** The history and, as the engine keeps them, the operations since the last Save. */
function replayed(steps: Step[], limit = 100) {
    const discarded: number[] = [];
    const tracker = new ModificationTracker<any>(limit, 1e9, { neverReplayed: true, onDiscard: entries => discarded.push(...names(entries)) });
    let id = 0;
    let operations: Array<[number, 'done' | 'undone' | 'redone']> = [];
    for (const [step] of steps) {
        if (step === 'edit') { tracker.record(entryOf(++id)); operations.push([id, 'done']); }
        if (step === 'undo') { const entry = tracker.stepBack(); if (entry) operations.push([entry.history.id, 'undone']); }
        if (step === 'redo') { const entry = tracker.stepForward(); if (entry) operations.push([entry.history.id, 'redone']); }
        if (step === 'save') { void tracker.createCheckpoint(); operations = []; }
    }
    return { tracker, operations, discarded };
}
/** What a user can do from here: every redo, then every undo, and how far the file is. */
function offers(tracker: ModificationTracker<any>) {
    const unsaved = tracker.uncommittedCount();
    const redo: number[] = [];
    for (let entry = tracker.stepForward(); entry; entry = tracker.stepForward()) redo.push(...names([entry]));
    for (const _ of redo) tracker.stepBack();
    const undo: number[] = [];
    for (let entry = tracker.stepBack(); entry; entry = tracker.stepBack()) undo.push(...names([entry]));
    for (const _ of undo) tracker.stepForward();
    return { unsaved, redo, undo };
}

test('at every place the engine can stop, the history is the one that stood there', () => {
    let checked = 0;
    const kinds: Step[] = [['edit'], ['undo'], ['redo'], ['save']];
    for (const limit of [100, 2]) for (let code = 0; code < 4 ** 7; code++) {
        const steps = Array.from({ length: 7 }, (_, at) => kinds[Math.floor(code / 4 ** at) % 4]);
        const whole = replayed(steps, limit);
        for (let back = 0; back < whole.operations.length; back++) {
            const { tracker, operations, discarded } = replayed(steps, limit);
            // The steps up to there, the ones that did nothing left out of the count.
            let length = 0;
            while (replayed(steps.slice(0, length), limit).operations.length !== back || steps.slice(length).some(([step]) => step === 'save')) length++;
            const there = replayed(steps.slice(0, length), limit);
            const made = new Set(operations.filter(([, operation]) => operation === 'done').map(([id]) => id));
            const before = new Map<number, string>();
            for (const [id, operation] of operations) if (!before.has(id)) before.set(id, { done: 'absent', undone: 'done', redone: 'undone' }[operation]);
            const now = new Map([...before].filter(([, state]) => state !== 'absent'));
            for (const [id, operation] of operations.slice(0, back)) now.set(id, operation);
            const dropped = new Set(discarded);
            // Let go of, and not as the file has it.
            const others = [...now].filter(([id, operation]) => dropped.has(id)
                && (operation !== 'undone') !== (before.get(id) === 'done')).length;
            const named = [...now].filter(([id]) => !dropped.has(id));
            const held = new Set(names(tracker.allEntries()).filter(id => !made.has(id) || now.has(id)));
            tracker.followPartialRestore({
                held, others, open: there.tracker.hasUncommittedChanges(),
                applied: new Set(named.filter(([, operation]) => operation !== 'undone').map(([id]) => id)),
                redoable: new Set(named.filter(([, operation]) => operation === 'undone').map(([id]) => id))
            });
            const expected = offers(there.tracker);
            // An entry let go of since cannot come back, so its undo or redo is not offered.
            const gone = (ids: number[]) => ids.filter(id => !dropped.has(id));
            const actual = offers(tracker);
            const what = steps.join(' ') + ' back to ' + back + ' of at most ' + limit;
            assert.deepEqual(actual.undo, gone(expected.undo), what);
            if (expected.redo.some(id => dropped.has(id))) {
                // The one to redo first is gone: one undone before it may be offered, where nothing made after it stands.
                const standing = [...now].filter(([, operation]) => operation !== 'undone').map(([id]) => id);
                assert.ok(actual.redo.every(id => now.get(id) === 'undone' && standing.every(other => other < id)), what);
            } else {
                assert.deepEqual(actual.redo, expected.redo, what);
            }
            assert.equal(actual.unsaved > 0, expected.unsaved > 0, what + ': unsaved');
            checked++;
        }
    }
    assert.ok(checked > 10000, String(checked));
});

test('changes whose entries were evicted still count as unsaved, and only while some are back', () => {
    for (const [others, unsaved] of [[3, true], [0, false]] as const) {
        const { tracker } = replayed(Array.from({ length: 8 }, () => ['edit'] as Step), 4);
        tracker.followPartialRestore({ held: new Set(), applied: new Set(), redoable: new Set(), others, open: others > 0 });
        assert.deepEqual([tracker.hasUncommittedChanges(), tracker.allEntries().length], [unsaved, 0]);
    }
});

test('a change the history has no entry for is unsaved and not offered; barriers and views since the Save go, saved ones stay', () => {
    const { tracker, discarded } = replayed([['edit']]);
    tracker.record({ label: 'saved barrier', undoPolicy: 'barrier' });
    void tracker.createCheckpoint();
    tracker.record(entryOf(7));
    tracker.record({ label: 'barrier', undoPolicy: 'barrier' });
    tracker.record({ label: 'view', modificationType: 'view_create' });
    tracker.followPartialRestore({ held: new Set([1]), applied: new Set([9]), redoable: new Set(), others: 0, open: true });
    assert.deepEqual([names(tracker.allEntries()), tracker.hasUncommittedChanges()], [[1, 'saved barrier'], true]);
    assert.deepEqual(discarded, [7, 'barrier', 'view']);
});

test('where the engine could not say what it holds, saved entries stay', () => {
    const { tracker } = replayed([['edit'], ['edit'], ['save'], ['undo'], ['edit']]);
    tracker.followPartialRestore({ held: null, applied: new Set(), redoable: new Set([2]), others: 0, open: true });
    assert.deepEqual(offers(tracker), { unsaved: 1, undo: [1], redo: [2] });
});

test('a new connection keeps only the entries its restore names, including a saved change now undone', () => {
    const { tracker } = replayed([['edit']]);
    tracker.record({ label: 'a view', modificationType: 'view_create' });
    tracker.record({ label: 'a barrier', undoPolicy: 'barrier' });
    tracker.record(entryOf(2));
    void tracker.createCheckpoint();
    tracker.stepBack();
    tracker.followPartialRestore({
        held: new Set([1, 2]), applied: new Set(), redoable: new Set([2]), others: 0, open: true, reopened: true
    });
    assert.deepEqual(names(tracker.allEntries()), [2]);
    assert.deepEqual(offers(tracker), { unsaved: 1, redo: [2], undo: [] });
    assert.equal(tracker.stepForward()?.history.id, 2);
    assert.equal(tracker.hasUncommittedChanges(), false);
});

test('until the next Save a rollback on a new connection takes even the history of earlier saved changes', () => {
    for (const save of [false, true]) {
        const { tracker } = replayed([['edit'], ['save'], ['undo']]);
        tracker.followPartialRestore({
            held: null, applied: new Set(), redoable: new Set([1]), others: 0, open: true, reopened: true
        });
        if (save) {
            tracker.stepForward();
            void tracker.createCheckpoint();
            tracker.stepBack();
        }
        tracker.revertToCheckpoint();
        assert.deepEqual(offers(tracker), { unsaved: 0, redo: [], undo: save ? [1] : [] });
    }
});
