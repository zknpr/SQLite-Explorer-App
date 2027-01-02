/**
 * Driven by live_joined_host_after_a_drive_returns in native.rs. The shell
 * launches the sidecar before us and closes it after us. Each request gets
 * one line back, the shell's Result with either the reply or its own error.
 */
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { createDesktopHost } from '../../core/ui/modules/desktop-host.js';
import { makeLaneBridge, scratchWorker } from './native-large-value-lane.mjs';

const [file, dbId, first] = process.argv.slice(2);
const input = createInterface({ input: process.stdin });
const lines = input[Symbol.asyncIterator]();
async function ask(text) {
    process.stdout.write(text + '\n');
    const { value, done } = await lines.next();
    assert.ok(!done, 'the shell stopped answering');
    const reply = JSON.parse(value);
    if ('Err' in reply) throw new Error(reply.Err);
    return reply.Ok;
}

const { bridge } = makeLaneBridge('', { maxUndoMemory: 52428800 });
bridge.nativeOpen = async path => {
    assert.equal(path, file);
    return { dbId, boundPath: file };
};
bridge.nativeClose = async id => assert.equal(id, dbId);
bridge.nativeRpc = async (id, json) => {
    assert.equal(id, dbId);
    return ask(json);
};
const host = createDesktopHost({ bridge, createWorker: scratchWorker, confirmAction: async () => true });
const edit = (id, value) => host.invoke('updateCell', ['t', id, 'code', value, undefined, 16777216]);
const losses = [];
try {
    await host.start();
    host.setWebviewMethods({
        refreshContent: async () => ({ success: true }),
        changesLost: async notice => losses.push(notice),
        changesPartlyBack: async notice => losses.push(notice)
    });
    await host.openFromShellPath(file);
    assert.equal((await host.invoke('initialize', [])).engine, 'native');
    if (first !== 'clean') await edit(1, 'one');
    assert.equal(await ask('sqlite3'), 'a b c\nok');
    await ask('detach');
    if (first === 'clean') {
        await assert.rejects(host.refreshFromDisk(), /Unsaved changes are kept/);
        assert.equal(host.hasUnsavedChanges(), false);
    } else {
        await assert.rejects(edit(2, 'two'), /Unsaved changes are kept/);
        await assert.rejects(host.saveToDisk(), /Unsaved changes are kept/);
        assert.equal(host.hasUnsavedChanges(), true);
    }
    await ask('attach');
    if (first === 'console' || first === 'clean') {
        const run = await host.invoke('runConsole', ["UPDATE t SET code = 'third' WHERE id = 3", {}]);
        assert.equal(run.mutated, true);
    } else if (first === 'undo') {
        assert.equal((await host.invoke('triggerUndo', [])).performed, true);
    } else {
        assert.equal(first, 'save');
    }
    assert.equal(host.hasUnsavedChanges(), first !== 'undo');
    assert.equal(await ask('sqlite3'), 'a b c\nok');
    assert.equal((await host.saveToDisk()).success, true);
    assert.equal(host.hasUnsavedChanges(), false);
    assert.deepEqual(losses, []);
    await host.closeDatabase(host.activeDatabaseId());
} finally {
    input.close();
    process.stdin.destroy();
}
