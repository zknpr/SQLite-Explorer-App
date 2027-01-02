/**
 * The console's session transaction in the run's own frame, against the real
 * sidecar (core/native/native-host.js runConsoleInFrame): for every script
 * and starting state below, a run that carries nativeSession must leave the
 * same answer, the same engine state and the same host flag as the four round
 * trips desktop-host.js sent before (BEGIN when it held no transaction, the
 * run, the BEGIN probe, the COMMIT of a run that changed nothing), each on a
 * fresh session over its own copy of the same file. And a console answer is
 * sent as the bytes encodeFrame writes for it: the text the size check
 * encoded, not a second encode of its own.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createFrameReader, encodeFrame, encodeFrameValue } from '../../core/native/frame-codec.js';
import { SIDECAR_LOADER } from './native-image.mjs';
import { BUNDLE_PATH, boundArguments, cellEditArgs, imageOnlyEnv } from './native-sidecar-lane.mjs';

/** "Already in a transaction" as the host's BEGIN tolerance reads it (desktop-host.js BEGIN_ALREADY_IN_TXN). */
const BEGIN_ALREADY_IN_TXN = /within a transaction|SQL logic error/i;

/** A sequential client that also keeps each answer's raw payload. */
function startSession(binary, dbPath) {
    const child = spawn(binary, ['run', SIDECAR_LOADER, ...boundArguments(dbPath, 'rw')], {
        cwd: path.dirname(BUNDLE_PATH), stdio: ['pipe', 'pipe', 'pipe'], env: imageOnlyEnv()
    });
    let waiter = null;
    let raw = null;
    let stderr = '';
    const reader = createFrameReader(
        (message) => { const w = waiter; waiter = null; w?.resolve({ message, raw }); },
        (error) => { const w = waiter; waiter = null; w?.reject(error); },
        { onRawPayload: (payload) => { raw = new Uint8Array(payload); return false; } }
    );
    child.stdout.on('data', (chunk) => reader.push(new Uint8Array(chunk)));
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    let id = 0;
    return {
        get stderr() { return stderr; },
        invoke(targetMethod, payload, more = {}) {
            const messageId = `console_frame_${++id}`;
            return new Promise((resolve, reject) => {
                waiter = { resolve, reject };
                child.stdin.write(Buffer.from(encodeFrame({ channel: 'rpc', content: { kind: 'invoke', messageId, targetMethod, payload, ...more } })));
            });
        },
        async close() {
            child.stdin.end();
            await new Promise((resolve) => child.on('close', resolve));
        }
    };
}

/** What the frame saves the host, sent one by one: the BEGIN, the probe, and the end of a transaction that holds nothing. */
async function bracketedAsBefore(session, sql, options, flag) {
    const began = !flag;
    if (began) {
        const begin = (await session.invoke('runQuery', ['BEGIN'])).message.content;
        if (begin.success !== true && !BEGIN_ALREADY_IN_TXN.test(begin.errorMessage ?? '')) return { run: begin, flag };
        flag = true;
    }
    const run = (await session.invoke('runConsole', [sql, options])).message.content;
    if (run.success !== true) {
        if (began && (await session.invoke('runQuery', ['ROLLBACK'])).message.content.success === true) flag = false;
        return { run, flag };
    }
    const probe = (await session.invoke('runQuery', ['BEGIN'])).message.content;
    if (probe.success === true) await session.invoke('runQuery', ['COMMIT']);
    flag = probe.success !== true;
    const itsOwn = began || run.data?.committed === true || run.data?.rolledBackTo === 'transaction';
    if (!(run.data?.pendingAtEnd ?? run.data?.mutated) && itsOwn && flag) {
        const commit = (await session.invoke('runQuery', ['COMMIT'])).message.content;
        if (commit.success === true) flag = false;
    }
    return { run, flag };
}

/** The same run in one frame; an answer with no session state leaves the host's flag as it was. */
async function inFrame(session, sql, options, flag) {
    const { message } = await session.invoke('runConsole', [sql, { ...options, nativeSession: { begin: !flag } }]);
    const run = message.content;
    const reported = run.nativeSession;
    return { run, flag: typeof reported?.open === 'boolean' ? reported.open : flag, reported };
}

/** What a session holds: whether a transaction is open, and the table's rows. */
async function engineState(session) {
    const rows = (await session.invoke('runQuery', ['SELECT id, name FROM t ORDER BY id'])).message.content.data;
    const probe = (await session.invoke('runQuery', ['BEGIN'])).message.content;
    if (probe.success === true) await session.invoke('runQuery', ['ROLLBACK']);
    return { open: probe.success !== true, rows };
}

/** An answer as the page compares it: everything but its duration. */
function comparable(content) {
    const { durationMs: _duration, ...data } = content?.data ?? {};
    return JSON.stringify(encodeFrameValue({ success: content?.success, errorMessage: content?.errorMessage, data }));
}

const SCRIPTS = [
    ['a read', 'SELECT id, name FROM t ORDER BY id', {}],
    ['a count', 'SELECT count(*) FROM t', {}],
    ['a write', "INSERT INTO t (name) VALUES ('new')", {}],
    ['BEGIN', 'BEGIN', {}],
    ['COMMIT', 'COMMIT', {}],
    ['ROLLBACK', 'ROLLBACK', {}],
    ['END', 'END', {}],
    ['a savepoint left open', 'SAVEPOINT s1', {}],
    ['a savepoint rolled back', "SAVEPOINT s1; INSERT INTO t (name) VALUES ('sp'); ROLLBACK TO s1; RELEASE s1", {}],
    ['a failing statement', 'SELECT * FROM nope', {}],
    ['a write, then a failing statement', "INSERT INTO t (name) VALUES ('x'); SELECT * FROM nope", {}],
    ['COMMIT then BEGIN', 'COMMIT; BEGIN', {}],
    ['a read then COMMIT', 'SELECT 1; COMMIT', {}],
    ['BEGIN then COMMIT', 'BEGIN; COMMIT', {}],
    ['DDL', 'CREATE TABLE z (a)', {}],
    ['a pre-execution refusal (NUL)', 'SELECT 1\u0000', {}],
    ['a pre-execution refusal (parameters)', 'SELECT ?', { params: 'not an array' }],
    ['a bound read', 'SELECT name FROM t WHERE id = ?', { params: [1] }]
];

export async function runConsoleInFrameCase(binary, scratch, note) {
    let checks = 0;
    const check = (ok, label, detail) => { note(ok, label, detail); checks++; };
    const seed = path.join(scratch, 'console-in-frame-seed.sqlite');
    fs.rmSync(seed, { force: true });
    const db = new DatabaseSync(seed);
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO t (name) VALUES ('alpha'), ('beta');");
    db.close();
    let copies = 0;
    const open = async () => {
        const file = path.join(scratch, `console-in-frame-${++copies}.sqlite`);
        fs.copyFileSync(seed, file);
        const session = startSession(binary, file);
        const init = (await session.invoke('initializeDatabase', [path.basename(file), { path: file, readOnlyMode: false, queryTimeout: 30000 }])).message.content;
        if (init.success !== true) throw new Error('console-in-frame: open failed: ' + JSON.stringify(init));
        return session;
    };
    // The starting states: nothing open (the host sends begin), and a pending
    // edit in the session transaction (the host holds it open).
    const STARTS = [
        ['idle', async () => false],
        ['pending', async (session) => {
            await session.invoke('runQuery', ['BEGIN']);
            await session.invoke('runQuery', ["INSERT INTO t (name) VALUES ('pending')"]);
            return true;
        }]
    ];
    for (const [startLabel, start] of STARTS) {
        for (const [label, sql, options] of SCRIPTS) {
            const name = (what) => `sidecar/console-in-frame/${startLabel}/${label}/${what}`;
            const before = await open();
            const after = await open();
            try {
                const old = await bracketedAsBefore(before, sql, options, await start(before));
                const now = await inFrame(after, sql, options, await start(after));
                check(comparable(old.run) === comparable(now.run), name('same-answer'), `${comparable(old.run).slice(0, 300)} vs ${comparable(now.run).slice(0, 300)}`);
                check(old.flag === now.flag, name('same-host-flag'), `${old.flag} vs ${now.flag} (${JSON.stringify(now.reported)})`);
                const [was, is] = [await engineState(before), await engineState(after)];
                check(JSON.stringify(was) === JSON.stringify(is) && is.open === now.flag, name('same-engine-state'), `${JSON.stringify(was)} vs ${JSON.stringify(is)}`);
            } finally {
                await before.close();
                await after.close();
            }
        }
    }

    // With a cell read snapshot open the worker refuses every other call, the
    // host's BEGIN included: the frame refuses before it runs anything too,
    // and reports no state, so the host's flag stays as it was. The
    // snapshot's own savepoint must never be taken for the session's.
    {
        const before = await open();
        const after = await open();
        try {
            const target = [{ table: 't', rowId: 1, column: 'name' }];
            const [a, b] = [await before.invoke('openCellReadSession', target), await after.invoke('openCellReadSession', target)];
            check(a.message.content.success === true && b.message.content.success === true, 'sidecar/console-in-frame/cell-read-session/opens', JSON.stringify(b.message.content).slice(0, 200));
            const old = await bracketedAsBefore(before, 'SELECT 1', {}, false);
            const now = await inFrame(after, 'SELECT 1', {}, false);
            check(old.run.success === false && now.run.success === false && old.run.errorMessage === now.run.errorMessage
                && /cell read snapshot is active/.test(now.run.errorMessage ?? ''), 'sidecar/console-in-frame/cell-read-session/same-refusal',
                `${old.run.errorMessage} vs ${now.run.errorMessage}`);
            check(old.flag === false && now.flag === false && now.reported === undefined, 'sidecar/console-in-frame/cell-read-session/flag-kept',
                `${old.flag} vs ${now.flag} (${JSON.stringify(now.reported)})`);
            await before.invoke('closeCellReadSession', [a.message.content.data.sessionId]);
            await after.invoke('closeCellReadSession', [b.message.content.data.sessionId]);
            const [was, is] = [await engineState(before), await engineState(after)];
            check(JSON.stringify(was) === JSON.stringify(is) && is.open === false, 'sidecar/console-in-frame/cell-read-session/same-engine-state', `${JSON.stringify(was)} vs ${JSON.stringify(is)}`);
        } finally {
            await before.close();
            await after.close();
        }
    }

    // A console answer crosses as the bytes encodeFrame writes for it.
    const session = await open();
    try {
        for (const [label, sql, options] of [
            ['plain', 'SELECT id, name FROM t ORDER BY id', {}],
            ['in a session', 'SELECT id, name FROM t ORDER BY id', { nativeSession: { begin: true } }],
            ['tagged values', "SELECT 9223372036854775807 AS big, X'00ff' AS b, -0.0 AS z, '~x' AS t, 1e308 * 10 AS inf", {}],
            ['an EXPLAIN', 'SELECT * FROM t', { explain: true }],
            ['an error', 'SELECT * FROM nope', {}],
            ['a refusal', 'SELECT 1\u0000', {}],
            ['a refusal in a session', 'SELECT 1\u0000', { nativeSession: { begin: true } }]
        ]) {
            const { message, raw } = await session.invoke('runConsole', [sql, options]);
            const rebuilt = encodeFrame(message).subarray(4);
            check(raw !== null && Buffer.from(raw).equals(Buffer.from(rebuilt)), `sidecar/console-in-frame/encoded-once-${label}`,
                `${Buffer.from(raw ?? []).toString('utf8').slice(0, 200)} vs ${Buffer.from(rebuilt).toString('utf8').slice(0, 200)}`);
        }
        // Refused, not run: a malformed session, and a session asked of a
        // read-only connection is the next case's.
        const malformed = (await session.invoke('runConsole', ['SELECT 1', { nativeSession: { begin: 'yes' } }])).message.content;
        check(malformed.success === false && /nativeSession must be/.test(malformed.errorMessage ?? ''), 'sidecar/console-in-frame/malformed-session-refused', JSON.stringify(malformed));
    } finally {
        await session.close();
    }

    // A read-only connection runs no session statement: runQuery refuses them there.
    const readOnlyFile = path.join(scratch, 'console-in-frame-read-only.sqlite');
    fs.copyFileSync(seed, readOnlyFile);
    const readOnly = startSession(binary, readOnlyFile);
    try {
        await readOnly.invoke('initializeDatabase', [path.basename(readOnlyFile), { path: readOnlyFile, readOnlyMode: true, queryTimeout: 30000 }]);
        const refused = (await readOnly.invoke('runConsole', ['SELECT 1', { nativeSession: { begin: true } }])).message.content;
        check(refused.success === false && /read-only/.test(refused.errorMessage ?? '') && refused.nativeSession === undefined,
            'sidecar/console-in-frame/read-only-refused-before-running', JSON.stringify(refused));
        // Nor does a script reach a write behind its own COMMIT or ROLLBACK there.
        for (const end of ['COMMIT', 'ROLLBACK']) {
            const { data } = (await readOnly.invoke('runConsole', [`${end}; UPDATE t SET v = 'x'`, {}])).message.content;
            check(new RegExp(`^statement 1: ${end} is unavailable because the database is read-only`).test(data?.error ?? '') && data.pendingAtEnd === false,
                `sidecar/console-in-frame/read-only-${end.toLowerCase()}-refused`, JSON.stringify(data));
        }
    } finally {
        await readOnly.close();
    }
    return checks;
}

/**
 * A refused COMMIT and a refused change in the session say in their own answer
 * whether the session transaction is still open (native-host.js
 * refusalNamesSession): the host goes by that, since the next frame may open
 * another one. Nothing else says it, an answer that succeeded included.
 */
export async function runRefusalSessionStateCase(binary, scratch, note) {
    let checks = 0;
    const check = (ok, label, detail) => { note(ok, `sidecar/refusal-session-state/${label}`, detail); checks++; };
    const file = path.join(scratch, 'refusal-session-state.sqlite');
    fs.rmSync(file, { force: true });
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT NOT NULL, note TEXT);
        INSERT INTO t (name) VALUES ('alpha'), ('beta');
        CREATE TABLE p (id INTEGER PRIMARY KEY);
        CREATE TABLE c (id INTEGER PRIMARY KEY, p INTEGER REFERENCES p(id) DEFERRABLE INITIALLY DEFERRED);`);
    db.close();
    const session = startSession(binary, file);
    const send = async (...args) => (await session.invoke(...args)).message.content;
    const edit = (column, value) => send('updateCellBatch', cellEditArgs('t', [{ rowId: 1, column, value }]), { inSession: true });
    const said = (content) => JSON.stringify({ success: content.success, session: content.nativeSession });
    try {
        const init = await send('initializeDatabase', [path.basename(file), { path: file, readOnlyMode: false, queryTimeout: 30000 }]);
        check(init.success === true, 'opens', JSON.stringify(init).slice(0, 300));
        const none = await send('runQuery', ['COMMIT']);
        check(said(none) === '{"success":false,"session":{"open":false}}', 'a-commit-with-none-open', said(none));
        const made = await edit('name', 'one');
        check(said(made) === '{"success":true}', 'a-change-that-worked-says-nothing', said(made));
        const refused = await edit('name', null);
        check(said(refused) === '{"success":false,"session":{"open":true}}', 'a-refused-change-leaves-it-open', said(refused));
        // The file may not grow, and a write of one cell that cannot fail halfway keeps
        // no statement journal: SQLite ends the transaction with SQLITE_FULL.
        await send('runQuery', ['PRAGMA max_page_count = 1']);
        const ended = await edit('note', 'x'.repeat(900000));
        check(said(ended) === '{"success":false,"session":{"open":false}}', 'a-change-that-ended-it', said(ended));
        const rows = await send('runQuery', ['SELECT name FROM t ORDER BY id']);
        check(JSON.stringify(rows.data?.[0]?.rows) === '[["alpha"],["beta"]]', 'the-edit-before-it-went-with-it', JSON.stringify(rows.data));
        const early = await send('runQuery', ['BEGIN']);
        check(early.success === false && early.error?.code === 'ERR_NATIVE_SESSION_LOST_BEFORE_CALL',
            'a-new-transaction-waits-for-recovery', JSON.stringify(early));
        const restored = await send('restoreUnsavedChanges', []);
        check(restored.data?.state === 'restored' && restored.data.restored === 1 && restored.data.open === true,
            'the-first-edit-is-back', JSON.stringify(restored));
        const discard = await send('runQuery', ['ROLLBACK']);
        check(discard.success === true, 'the-restored-edit-can-be-discarded', JSON.stringify(discard));
        await send('runQuery', ['PRAGMA foreign_keys = ON']);
        const begin = await send('runQuery', ['BEGIN']);
        const insert = await send('runQuery', ['INSERT INTO c (p) VALUES (7)']);
        check(begin.success === true && insert.success === true, 'a-fresh-transaction', JSON.stringify({ begin, insert }));
        const kept = await send('runQuery', ['COMMIT']);
        check(said(kept) === '{"success":false,"session":{"open":true}}', 'a-commit-that-kept-it', said(kept));
        const other = await send('runQuery', ['SELECT * FROM nope']);
        check(said(other) === '{"success":false}', 'any-other-refusal-says-nothing', said(other));
        const rolledBack = await send('runQuery', ['ROLLBACK']);
        check(said(rolledBack) === '{"success":true}', 'rolls-back', said(rolledBack));
    } finally {
        await session.close();
    }
    return checks;
}
