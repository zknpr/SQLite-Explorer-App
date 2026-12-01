import { describe, it } from 'node:test';
import assert from 'node:assert';
import { ModificationTracker } from '../../src/core/undo-history';
import { ModificationType } from '../../src/core/types';

// Mock types
interface MockMod {
    label: string;
    description: string;
    modificationType: ModificationType;
    targetTable: string;
    [key: string]: any;
}

describe('Undo/Redo Logic Coverage', () => {
    it('should correctly report canStepBack and canStepForward', () => {
        const tracker = new ModificationTracker<MockMod>();
        assert.strictEqual(tracker.canStepBack, false);
        assert.strictEqual(tracker.canStepForward, false);

        tracker.record({ label: '1', description: '1', modificationType: 'row_insert', targetTable: 't1' });
        assert.strictEqual(tracker.canStepBack, true);
        assert.strictEqual(tracker.canStepForward, false);

        tracker.stepBack();
        assert.strictEqual(tracker.canStepBack, false);
        assert.strictEqual(tracker.canStepForward, true);
    });

    it('should clear futureStack when new modification is recorded after undo', () => {
        const tracker = new ModificationTracker<MockMod>();
        tracker.record({ label: '1', description: '1', modificationType: 'row_insert', targetTable: 't1' });
        tracker.record({ label: '2', description: '2', modificationType: 'row_delete', targetTable: 't1' });

        tracker.stepBack(); // Undo 2
        assert.strictEqual(tracker.canStepForward, true);

        tracker.record({ label: '3', description: '3', modificationType: 'cell_update', targetTable: 't1' });
        assert.strictEqual(tracker.canStepForward, false);
        assert.strictEqual(tracker.entryCount, 2);
    });

    it('should correctly manage checkpoints and uncommitted changes', async () => {
        const tracker = new ModificationTracker<MockMod>();
        assert.strictEqual(tracker.hasUncommittedChanges(), false);

        tracker.record({ label: '1', description: '1', modificationType: 'row_insert', targetTable: 't1' });
        assert.strictEqual(tracker.hasUncommittedChanges(), true);

        const uncommitted = tracker.getUncommittedEntries();
        assert.strictEqual(uncommitted.length, 1);
        assert.strictEqual(uncommitted[0].label, '1');

        await tracker.createCheckpoint();
        assert.strictEqual(tracker.hasUncommittedChanges(), false);
        assert.strictEqual(tracker.getUncommittedEntries().length, 0);

        tracker.record({ label: '2', description: '2', modificationType: 'row_delete', targetTable: 't1' });
        assert.strictEqual(tracker.hasUncommittedChanges(), true);
        assert.strictEqual(tracker.getUncommittedEntries().length, 1);
        assert.strictEqual(tracker.getUncommittedEntries()[0].label, '2');
    });

    it('should rollback to checkpoint correctly', async () => {
        const tracker = new ModificationTracker<MockMod>();
        tracker.record({ label: '1', description: '1', modificationType: 'row_insert', targetTable: 't1' });
        await tracker.createCheckpoint();

        tracker.record({ label: '2', description: '2', modificationType: 'row_delete', targetTable: 't1' });
        tracker.record({ label: '3', description: '3', modificationType: 'cell_update', targetTable: 't1' });

        assert.strictEqual(tracker.entryCount, 3);
        assert.strictEqual(tracker.hasUncommittedChanges(), true);

        tracker.rollbackToCheckpoint();
        assert.strictEqual(tracker.entryCount, 1);
        assert.strictEqual(tracker.hasUncommittedChanges(), false);
        assert.strictEqual(tracker.canStepForward, true);

        const redo = tracker.stepForward();
        assert.strictEqual(redo?.label, '2');
    });

    it('should return undefined when stepping out of bounds', () => {
        const tracker = new ModificationTracker<MockMod>();
        assert.strictEqual(tracker.stepBack(), undefined);
        assert.strictEqual(tracker.stepForward(), undefined);

        tracker.record({ label: '1', description: '1', modificationType: 'row_insert', targetTable: 't1' });
        tracker.stepBack();
        assert.strictEqual(tracker.stepBack(), undefined);
    });

    it('should evict oldest entries when exceeding maxEntries and adjust checkpoint', async () => {
        const tracker = new ModificationTracker<MockMod>(2); // Max 2 entries

        tracker.record({ label: '1', description: '1', modificationType: 'row_insert', targetTable: 't1' });
        await tracker.createCheckpoint(); // checkpointIndex = 1

        tracker.record({ label: '2', description: '2', modificationType: 'cell_update', targetTable: 't1' });
        // timeline: ['1', '2'], checkpointIndex: 1

        // Add 3rd entry, should evict '1'
        tracker.record({ label: '3', description: '3', modificationType: 'row_delete', targetTable: 't1' });
        // timeline: ['2', '3']
        // checkpointIndex should adjust from 1 to 0 because entry '1' was removed

        assert.strictEqual(tracker.entryCount, 2);
        const uncommitted = tracker.getUncommittedEntries();
        // Since checkpointIndex is 0, both '2' and '3' are uncommitted
        assert.strictEqual(uncommitted.length, 2);
        assert.strictEqual(uncommitted[0].label, '2');
        assert.strictEqual(uncommitted[1].label, '3');
    });
});


// Engine-side history (viewer/worker/engine-history.js) keeps an entry's
// history in the connection; the tracker holds only a handle, and tells its
// owner (desktop-host.js newTracker) of every entry that leaves it for good,
// so the engine can drop that history.
describe('ModificationTracker onDiscard and the engine-history handle', () => {
    const entry = (id: number, bytes = 10): MockMod => ({
        label: String(id), description: String(id), modificationType: 'cell_update', targetTable: 't1',
        history: { id, bytes, cells: 1, rows: 1 }
    });
    const ids = (entries: MockMod[]) => entries.map(modification => modification.history.id);
    function tracked(maxEntries = 100, maxMemory = 50 * 1024 * 1024) {
        const discarded: number[][] = [];
        const tracker = new ModificationTracker<MockMod>(maxEntries, maxMemory, {
            onDiscard: entries => { discarded.push(ids(entries)); }
        });
        return { tracker, discarded };
    }

    it('is told nothing by undo, redo or rollbackToCheckpoint: those entries stay held', async () => {
        const { tracker, discarded } = tracked();
        tracker.record(entry(1));
        await tracker.createCheckpoint();
        tracker.record(entry(2));
        tracker.record(entry(3));
        tracker.stepBack();
        tracker.stepForward();
        tracker.stepBack();
        tracker.rollbackToCheckpoint();
        assert.deepStrictEqual(discarded, []);
        // rollbackToCheckpoint keeps the uncommitted entries for redo.
        assert.deepStrictEqual(ids(tracker.allEntries()).sort(), [1, 2, 3]);
        assert.strictEqual(tracker.canStepForward, true);
    });

    it('is told of the entries evicted past maxEntries, oldest first', () => {
        const { tracker, discarded } = tracked(3);
        for (let id = 1; id <= 5; id++) tracker.record(entry(id));
        assert.deepStrictEqual(discarded, [[1], [2]]);
        assert.deepStrictEqual(ids(tracker.allEntries()), [3, 4, 5]);
    });

    it('evicts by history.bytes, the size the engine measured, not by the handle', () => {
        // Charged 60 each against a 100-byte limit: the second evicts the first.
        const charged = tracked(100, 100);
        charged.tracker.record(entry(1, 60));
        charged.tracker.record(entry(2, 60));
        assert.deepStrictEqual(charged.discarded, [[1]]);
        // A handle whose own estimate is far past the limit (a long label)
        // is charged its history.bytes: nothing is evicted.
        const large = tracked(100, 100);
        for (let id = 1; id <= 3; id++) large.tracker.record({ ...entry(id, 1), label: 'x'.repeat(1000) });
        assert.deepStrictEqual(large.discarded, []);
        assert.strictEqual(large.tracker.entryCount, 3);
        // Without history.bytes the entry is still charged its estimate.
        const plain = tracked(100, 100);
        plain.tracker.record({ label: 'x'.repeat(100), description: 'a', modificationType: 'view_edit', targetTable: 'v', history: { id: 7 } } as unknown as MockMod);
        plain.tracker.record({ label: 'x'.repeat(100), description: 'b', modificationType: 'view_edit', targetTable: 'v', history: { id: 8 } } as unknown as MockMod);
        assert.deepStrictEqual(plain.discarded, [[7]]);
    });

    it('is told of the redo entries a new edit cuts', () => {
        const { tracker, discarded } = tracked();
        tracker.record(entry(1));
        tracker.record(entry(2));
        tracker.record(entry(3));
        tracker.stepBack();
        tracker.stepBack();
        tracker.record(entry(4));
        assert.deepStrictEqual(discarded, [[3, 2]]);
        assert.deepStrictEqual(ids(tracker.allEntries()), [1, 4]);
    });

    it('keeps a saved-then-undone entry a new edit branches past until a checkpoint clears it', async () => {
        const { tracker, discarded } = tracked();
        tracker.record(entry(1));
        tracker.record(entry(2));
        await tracker.createCheckpoint();
        tracker.stepBack();          // 2 is saved, then undone
        tracker.record(entry(3));    // kept for a revert, not discarded
        assert.deepStrictEqual(discarded, []);
        assert.deepStrictEqual(ids(tracker.allEntries()), [1, 3, 2]);
        await tracker.createCheckpoint();
        assert.deepStrictEqual(discarded, [[2]]);

        // The same through createCheckpointAt.
        const at = tracked();
        at.tracker.record(entry(1));
        at.tracker.record(entry(2));
        await at.tracker.createCheckpoint();
        at.tracker.stepBack();
        at.tracker.record(entry(3));
        at.tracker.createCheckpointAt(at.tracker.getCurrentPosition());
        assert.deepStrictEqual(at.discarded, [[2]]);
    });

    it('is told of every entry on resetToCleanState', async () => {
        const { tracker, discarded } = tracked();
        tracker.record(entry(1));
        tracker.record(entry(2));
        await tracker.createCheckpoint();
        tracker.stepBack();
        tracker.record(entry(3));    // 2 kept for a revert
        tracker.record(entry(4));
        tracker.stepBack();          // 4 on the redo stack
        tracker.resetToCleanState();
        assert.deepStrictEqual(discarded.map(list => [...list].sort()), [[1, 2, 3, 4]]);
        assert.deepStrictEqual(tracker.allEntries(), []);
        // Nothing to tell for an empty tracker.
        tracker.resetToCleanState();
        assert.strictEqual(discarded.length, 1);
    });

    it('allEntries lists the timeline, the redo stack and the entries kept for a revert', async () => {
        const { tracker } = tracked();
        tracker.record(entry(1));
        tracker.record(entry(2));
        await tracker.createCheckpoint();
        tracker.stepBack();
        tracker.record(entry(3));
        tracker.record(entry(4));
        tracker.stepBack();
        assert.deepStrictEqual(ids(tracker.allEntries()), [1, 3, 4, 2]);
    });

    it('revertToCheckpoint drops the entries made since the checkpoint and puts the saved-then-undone ones back', async () => {
        const { tracker, discarded } = tracked();
        tracker.record(entry(1));
        tracker.record(entry(2));
        await tracker.createCheckpoint();
        tracker.record(entry(3));
        tracker.record(entry(4));
        tracker.stepBack();          // 4 on the redo stack
        tracker.revertToCheckpoint();
        // Made since the checkpoint: gone, and the engine told.
        assert.deepStrictEqual(discarded.map(list => [...list].sort()), [[3, 4]]);
        assert.deepStrictEqual(ids(tracker.allEntries()), [1, 2]);
        assert.strictEqual(tracker.canStepForward, false);
        assert.strictEqual(tracker.hasUncommittedChanges(), false);
        assert.strictEqual(tracker.stepBack()?.history.id, 2);

        // Saved entries undone since the checkpoint are applied again (the
        // database is back at the saved state), and only the newer ones go.
        const undone = tracked();
        undone.tracker.record(entry(1));
        undone.tracker.record(entry(2));
        await undone.tracker.createCheckpoint();
        undone.tracker.stepBack();   // 2 undone after the save
        undone.tracker.stepBack();   // 1 too
        undone.tracker.revertToCheckpoint();
        assert.deepStrictEqual(undone.discarded, []);
        assert.deepStrictEqual(ids(undone.tracker.allEntries()), [1, 2]);
        assert.strictEqual(undone.tracker.canStepForward, false);
        assert.strictEqual(undone.tracker.hasUncommittedChanges(), false);
        assert.strictEqual(undone.tracker.stepBack()?.history.id, 2);

        // A branch past a saved-then-undone entry: the branch goes, the
        // saved entry comes back.
        const branched = tracked();
        branched.tracker.record(entry(1));
        branched.tracker.record(entry(2));
        await branched.tracker.createCheckpoint();
        branched.tracker.stepBack();
        branched.tracker.record(entry(3));
        branched.tracker.revertToCheckpoint();
        assert.deepStrictEqual(branched.discarded, [[3]]);
        assert.deepStrictEqual(ids(branched.tracker.allEntries()), [1, 2]);
        assert.strictEqual(branched.tracker.canStepForward, false);
    });

    it('revertToCheckpoint at the checkpoint changes nothing and tells nothing', async () => {
        const { tracker, discarded } = tracked();
        tracker.record(entry(1));
        await tracker.createCheckpoint();
        const revision = tracker.getCheckpointInvalidationRevision();
        tracker.revertToCheckpoint();
        assert.deepStrictEqual(discarded, []);
        assert.deepStrictEqual(ids(tracker.allEntries()), [1]);
        assert.strictEqual(tracker.getCheckpointInvalidationRevision(), revision);
    });
});
