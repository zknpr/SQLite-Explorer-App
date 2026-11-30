import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createParentWatch, PARENT_PROBE_SIGNAL } from '../../core/native/parent-watch.js';

const errno = (code: string) => Object.assign(new Error(`${code}: test`), { code });

function windowsWatch(bootPpid: number, answers: Array<string | null>) {
    const calls: Array<[number, string]> = [];
    const warnings: string[] = [];
    const watch = createParentWatch({
        windows: true,
        bootPpid,
        readPpid: () => { throw new Error('Windows never reads the ppid'); },
        kill: (pid, signal) => {
            calls.push([pid, signal]);
            const answer = answers.length > 1 ? answers.shift() : answers[0];
            if (answer !== null && answer !== undefined) throw errno(answer);
        },
        warn: (message) => warnings.push(message)
    });
    return { watch, calls, warnings };
}

it('on Unix reads the parent as gone once the ppid stops being the one at boot, and signals nothing', () => {
    let ppid = 4242;
    const watch = createParentWatch({
        windows: false,
        bootPpid: 4242,
        readPpid: () => ppid,
        kill: () => { throw new Error('Unix never signals the parent'); },
        warn: () => { throw new Error('nothing to warn about'); }
    });
    assert.equal(watch(), null);
    ppid = 1;
    assert.equal(watch(), 'ppid now 1');
});

it('on Windows probes the boot ppid with a signal libuv does not act on, never signal 0 or a default', () => {
    // tjs.kill with no signal sends SIGTERM; libuv's Windows uv_kill
    // terminates for SIGINT, SIGQUIT, SIGTERM and SIGKILL.
    assert.equal(PARENT_PROBE_SIGNAL, 'SIGWINCH');
    const { watch, calls } = windowsWatch(5000, ['ENOSYS']);
    watch();
    watch();
    assert.deepEqual(calls, [[5000, 'SIGWINCH'], [5000, 'SIGWINCH'], [5000, 'SIGWINCH']]);
});

it('on Windows reads the parent as gone only on ESRCH', () => {
    // ENOSYS: a process has the PID (live, or exited with a handle still held).
    // EPERM: one this process may not open. Neither is evidence of a death.
    const { watch, warnings } = windowsWatch(5000, ['ENOSYS', 'ENOSYS', 'EPERM', 'EACCES', 'ENOSYS', 'ESRCH']);
    assert.equal(watch(), null);
    assert.equal(watch(), null);
    assert.equal(watch(), null);
    assert.equal(watch(), null);
    assert.equal(watch(), 'no process has id 5000');
    assert.deepEqual(warnings, []);
});

it('on Windows treats an error that carries no code as the parent still there', () => {
    const calls: number[] = [];
    const watch = createParentWatch({
        windows: true,
        bootPpid: 5000,
        readPpid: () => 5000,
        kill: (pid) => { calls.push(pid); if (calls.length > 1) throw new RangeError('Invalid signal specified'); },
        warn: () => {}
    });
    assert.equal(watch(), null);
    assert.equal(watch(), null);
});

it('on Windows stays off when the parent was already gone at start', () => {
    const { watch, calls, warnings } = windowsWatch(5000, ['ESRCH']);
    assert.equal(watch(), null);
    assert.equal(watch(), null);
    assert.equal(calls.length, 1, 'probed once, at start');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /orphan watchdog off: parent process 5000 was already gone/);
});

it('on Windows never probes a ppid that names no process', () => {
    for (const bootPpid of [-1, 0, 1.5, Number.NaN]) {
        const { watch, calls, warnings } = windowsWatch(bootPpid, ['ESRCH']);
        assert.equal(watch(), null);
        assert.deepEqual(calls, []);
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /orphan watchdog off: no parent process id/);
    }
});
