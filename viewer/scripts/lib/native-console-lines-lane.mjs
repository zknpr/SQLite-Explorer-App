/**
 * The SQL console's rows as SQLite's JSON lines (core/native/console-json-rows.js),
 * against the read they replaced, on the real binary. Every case runs on two
 * sidecars over copies of one file: the shipped bundle, and the same sources
 * built with readConsoleJsonLines answering null, which reads the rows as
 * the console read them before. Each answer's frame must be the same bytes,
 * its duration aside. A third build throws where the line read declines, so
 * each case also says which read answered it: a comparison of two runs of the
 * old read would prove nothing.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createFrameReader, encodeFrame } from '../../core/native/frame-codec.js';
import { buildDesktopNativeWorkerSource } from '../build.mjs';
import { BUNDLE_PATH, LOADER_PATH, boundArguments, imageOnlyEnv } from './native-sidecar-lane.mjs';

const LINES_EXPORT = 'export async function readConsoleJsonLines(db, body, columnCount, maxRows, params, signal, rowFunction = false) {';

/** The shipped sources with readConsoleJsonLines replaced by `replacement`, and each [from, to] of `extra` made once. */
function linesVariant(replacement, extra = []) {
    return {
        name: 'console-lines-variant',
        setup(build) {
            build.onLoad({ filter: /console-json-rows\.js$/ }, async (args) => {
                const source = await fs.promises.readFile(args.path, 'utf8');
                if (source.split(LINES_EXPORT).length !== 2) throw new Error('console-json-rows.js no longer exports readConsoleJsonLines as the lane expects');
                let contents = source.replace(LINES_EXPORT, `${replacement}\nasync function linesOn(db, body, columnCount, maxRows, params, signal, rowFunction = false) {`);
                for (const [from, to] of extra) {
                    if (contents.split(from).length !== 2) throw new Error('console-json-rows.js no longer holds what the lane replaces: ' + from.trim().slice(0, 80));
                    contents = contents.replace(from, () => to);
                }
                return { contents, loader: 'js' };
            });
        }
    };
}

/** A client that keeps each answer's raw payload, its answers routed by messageId. */
function startSession(binary, script, dbPath, mode) {
    const child = spawn(binary, ['run', script, ...boundArguments(dbPath, mode)], {
        cwd: path.dirname(BUNDLE_PATH), stdio: ['pipe', 'pipe', 'pipe'], env: imageOnlyEnv()
    });
    const waiters = new Map();
    let raw = null;
    let stderr = '';
    const reader = createFrameReader(
        (message) => {
            const id = message?.content?.messageId;
            const w = waiters.get(id);
            waiters.delete(id);
            w?.resolve({ message, raw });
        },
        (error) => { for (const w of waiters.values()) w.reject(error); waiters.clear(); },
        { onRawPayload: (payload) => { raw = Buffer.from(payload); return false; } }
    );
    child.stdout.on('data', (chunk) => reader.push(new Uint8Array(chunk)));
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    let id = 0;
    const send = (envelope, messageId) => new Promise((resolve, reject) => {
        waiters.set(messageId, { resolve, reject });
        child.stdin.write(Buffer.from(encodeFrame(envelope)));
    });
    return {
        get stderr() { return stderr; },
        /** The messageId the next invoke sends under. */
        nextId: () => `console_lines_${id + 1}`,
        invoke(targetMethod, payload) {
            const messageId = `console_lines_${++id}`;
            return send({ channel: 'rpc', content: { kind: 'invoke', messageId, targetMethod, payload } }, messageId);
        },
        /** The shell's out-of-band stop of the console run sent under `run` (native.rs native_stop_console). */
        stop(run, force) {
            const messageId = `__shell_stop_${++id}`;
            return send({ channel: 'shell', content: { kind: 'stop-console', messageId, run, force } }, messageId);
        },
        async close() {
            child.stdin.end();
            await new Promise((resolve) => child.on('close', resolve));
        }
    };
}

/** An answer as text; an INTEGER past 2^53 in it is a BigInt. */
const shown = (content) => JSON.stringify(content, (_key, value) => (typeof value === 'bigint' ? `${value}n` : value));

/** An answer's bytes as the page receives them, with its duration (wall clock) set aside. */
const comparable = (raw) => raw.toString('utf8').replace(/"durationMs":\d+/g, '"durationMs":0');

const EDGE_VALUES = [
    'NULL', '0', '-1', '9007199254740991', '-9007199254740991', '9007199254740992', '-9007199254740992',
    '9223372036854775807', '-9223372036854775808', '0.0', '-0.0', '1.5', '11.0', '0.1 + 0.2', '1e15', '999999999999999.0',
    '0.0001', '0.00011', '1e-5', '1e21', '1.5e300', '5e-324', '9e999', '-9e999', '1.0 / 3',
    "''", "'abc'", "'~'", "'~abc'", "'~sqlite-explorer-negative-zero'", "'~sqlite-explorer-non-finite:Infinity'",
    "'a\"b\\c'", 'char(1, 2, 3, 8, 9, 10, 12, 13, 27, 31, 127)', 'char(8232, 8233)', "'é漢字'", 'char(128512)',
    "char(1) || 'i5' || char(2)", "char(1) || 'b00' || char(2)", "'[1,2]'", "X''", "X'00FF'", 'zeroblob(3)'
];
const NOT_PLAIN = ["CAST(X'610062' AS TEXT)", "CAST(X'EFBBBF61' AS TEXT)", "CAST(X'EFBFBE' AS TEXT)", "CAST(X'EDA080' AS TEXT)", "CAST(X'C3' AS TEXT)", "CAST(X'F09F98' AS TEXT)"];

// Names of their own: past a few repeats SQLite names a duplicate with a random suffix.
const wide = Array.from({ length: 120 }, (_, index) => index % 3 === 0 ? `'t${index}' AS c${index}` : index % 3 === 1 ? `${index} AS c${index}` : `${index}.25 AS c${index}`).join(', ');

/**
 * [label, sql, options, read]: `read` is the read that must answer, 'lines' or
 * 'declined', or null when either may. The NUL and invalid-byte cases are
 * UTF-8 bytes; a UTF-16 database reads the same blobs as other characters.
 * TEXT that is not plain UTF-8 is read by lines too: the binding decodes its
 * bytes (console-json-rows.js decodeTexts). In the UTF-16 database every case
 * is read the usual way (the runtime writes the lines of a UTF-8 one only).
 */
const CASES = [
    ['edge values in one column', 'SELECT v FROM e ORDER BY id', {}, 'lines'],
    ['edge values in one row', `SELECT ${EDGE_VALUES.join(', ')}`, {}, 'lines'],
    ['a stored -0.0 and a computed one', 'SELECT z, -z, 0.0 * -1, -(0.0) FROM zero', {}, 'lines'],
    ['json values keep their quotes', "SELECT json_object('a', 1), json_array(1, 'x'), json('{\"k\":[1]}')", {}, 'lines'],
    ['not plain UTF-8: NUL', `SELECT 1, ${NOT_PLAIN[0]}`, {}, 'lines'],
    ['not plain UTF-8: a leading BOM', `SELECT ${NOT_PLAIN[1]}`, {}, 'lines'],
    ['not plain UTF-8: U+FFFE', `SELECT ${NOT_PLAIN[2]}`, {}, 'lines'],
    ['not plain UTF-8: a lone surrogate', `SELECT ${NOT_PLAIN[3]}`, {}, 'lines'],
    ['not plain UTF-8: invalid bytes', `SELECT ${NOT_PLAIN[4]} UNION ALL SELECT ${NOT_PLAIN[5]}`, {}, 'lines'],
    ['duplicate and integer-like names', 'SELECT 1 AS a, 2 AS a, 3 AS "1", 4 AS "0", id AS "2" FROM e ORDER BY id LIMIT 3', {}, 'lines'],
    ['120 columns', `SELECT ${wide} FROM e`, {}, 'lines'],
    ['parameters', 'SELECT v, ?1, :n, typeof(?1) FROM e WHERE id > ?2 ORDER BY id', { params: ['p', 5] }, 'lines'],
    ['a BigInt parameter', 'SELECT ? AS big, ? + 0 AS sum', { params: [9007199254740993n, 2n] }, 'lines'],
    ['exactly the cap', 'SELECT value FROM n ORDER BY value LIMIT 7', { maxRows: 7 }, 'lines'],
    ['one past the cap', 'SELECT value, value * 0.5 FROM n ORDER BY value', { maxRows: 7 }, 'lines'],
    ['the default cap', 'SELECT value, printf(\'%08d\', value) FROM n ORDER BY value', {}, 'lines'],
    ['a script of reads, a probed statement and a write', "SELECT v FROM e WHERE id < 4; PRAGMA user_version; INSERT INTO n (value) VALUES (-1) RETURNING value, value * 2.5; SELECT count(*) FROM n; UPDATE n SET value = value WHERE value < 0", {}, 'lines'],
    ['an error after a read', 'SELECT v FROM e WHERE id < 3; SELECT * FROM nope', {}, 'lines'],
    // Fails while it runs (integer overflow): the line read fails too, and the
    // usual read answers with its own error.
    ['a read that fails while it runs', 'SELECT v, abs(-9223372036854775808) FROM e', {}, 'declined'],
    ['plain text at the UTF-8 boundaries', "SELECT char(128), char(2047), char(2048), char(55295), char(57344), char(65533), 'a' || char(65279) || 'b', char(65536), char(1114111), char(128, 2047, 2048, 65533, 65536, 1114111) || '~'", {}, 'lines'],
    ['BLOBs beside plain text', "SELECT id, 'a' || char(65279) || 'b\u00e9', X'', X'00FF7F80', NULL, zeroblob(70000), CAST(printf('%.*c', 40001, '~') AS BLOB), 2.5 FROM e WHERE id < 4", {}, 'lines'],
    ['a body naming the line read’s CTE', 'SELECT * FROM e WHERE id IN (SELECT id FROM "__sqlx_console_rows")', {}, 'declined'],
    ['an answer over the frame', "WITH r(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM r WHERE i < 24) SELECT i, printf('%.*c', 900000, 'x') FROM r", {}, 'lines'],
    ['EXPLAIN', 'SELECT v FROM e WHERE id = 1', { explain: true }, null],
    ['a VALUES read and a CTE read', "VALUES (1, 'a'), (2, 'b'); WITH x(a) AS (SELECT 1) SELECT a, a * 1.0 FROM x", {}, 'lines'],
    ['a read with a comment and no rows', 'SELECT v FROM e WHERE 0 -- nothing', {}, 'lines']
];

/** The cases that answer no row. */
const NO_ROWS = new Set(['a read with a comment and no rows']);

function seed(file, utf16 = false) {
    fs.rmSync(file, { force: true });
    const db = new DatabaseSync(file);
    if (utf16) db.exec("PRAGMA encoding = 'UTF-16le'");
    db.exec('CREATE TABLE e (id INTEGER PRIMARY KEY, v); CREATE TABLE zero (z); CREATE TABLE n (value INTEGER)');
    db.exec(`CREATE TABLE "__sqlx_console_rows" (id INTEGER PRIMARY KEY, v); INSERT INTO "__sqlx_console_rows" (v) VALUES ('a'), (2.5)`);
    db.exec(`INSERT INTO e (v) VALUES ${EDGE_VALUES.map((value) => `(${value})`).join(', ')}`);
    db.exec('INSERT INTO zero VALUES (-0.0), (0.0)');
    db.exec('WITH s(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM s WHERE x < 6000) INSERT INTO n SELECT x FROM s');
    db.close();
}

export async function runConsoleLinesCase(binary, scratch, note) {
    let checks = 0;
    const check = (ok, label, detail) => { note(ok, label, detail); checks++; };
    const shipped = await buildDesktopNativeWorkerSource();
    check(shipped === fs.readFileSync(BUNDLE_PATH, 'utf8'), 'sidecar/console-lines/the-shipped-bundle-is-these-sources');
    const write = async (name, replacement, extra) => {
        const file = path.join(scratch, name);
        fs.writeFileSync(file, await buildDesktopNativeWorkerSource({ plugins: [linesVariant(replacement, extra)] }));
        return file;
    };
    const before = await write('console-lines-before.js', 'export function readConsoleJsonLines() { return null; }');
    // Declined: null, or the runtime's refusal of the database's encoding (CONSOLE_LINES_NOT_UTF8).
    const strictWrapper = 'export async function readConsoleJsonLines(...args) { const read = await linesOn(...args); if (read === null || typeof read === "symbol") throw new Error("console lines declined"); return read; }';
    const strict = await write('console-lines-strict.js', strictWrapper);

    const seeds = [['utf-8', path.join(scratch, 'console-lines-seed.sqlite'), false], ['utf-16', path.join(scratch, 'console-lines-seed16.sqlite'), true]];
    for (const [, file, utf16] of seeds) seed(file, utf16);
    let copies = 0;
    const open = async (script, seedFile, mode) => {
        const file = path.join(scratch, `console-lines-${++copies}.sqlite`);
        fs.copyFileSync(seedFile, file);
        const session = startSession(binary, script, file, mode);
        const init = (await session.invoke('initializeDatabase', [path.basename(file), { path: file, readOnlyMode: mode === 'ro', queryTimeout: 30000 }])).message.content;
        if (init.success !== true) throw new Error('console-lines: open failed: ' + JSON.stringify(init).slice(0, 300));
        return { session, file };
    };

    for (const [encoding, seedFile] of seeds) {
        for (const mode of ['rw', 'ro']) {
            for (const [label, sql, options, read] of CASES) {
                if (mode === 'ro' && /INSERT|UPDATE/.test(sql)) continue;
                const runs = mode === 'rw' ? [['', options], [' (session)', { ...options, nativeSession: { begin: true } }]] : [['', options]];
                for (const [suffix, runOptions] of runs) {
                    const name = (what) => `sidecar/console-lines/${encoding}/${mode}/${label}${suffix}/${what}`;
                    const sessions = await Promise.all([before, LOADER_PATH, strict].map((script) => open(script, seedFile, mode)));
                    try {
                        const [old, now, probe] = await Promise.all(sessions.map(({ session }) => session.invoke('runConsole', [sql, runOptions])));
                        const [a, b] = [comparable(old.raw), comparable(now.raw)];
                        let at = 0;
                        while (at < a.length && a[at] === b[at]) at++;
                        check(a === b, name('same-bytes'), a === b ? '' : `first difference at ${at}: ${JSON.stringify(a.slice(Math.max(0, at - 80), at + 80))} vs ${JSON.stringify(b.slice(Math.max(0, at - 80), at + 80))}`);
                        // The runtime's sqlite_explorer_console_row writes the lines of a
                        // UTF-8 database only; a UTF-16 one is read the usual way, except
                        // where there is no row for the runtime to refuse.
                        const expected = encoding === 'utf-16' && read === 'lines' && !NO_ROWS.has(label) ? 'declined' : read;
                        if (expected !== null) {
                            const declined = /console lines declined/.test(shown(probe.message.content));
                            check(declined === (expected === 'declined'), name(`read-by-${expected}`), shown(probe.message.content).slice(0, 300));
                        }
                    } finally {
                        for (const { session, file } of sessions) {
                            await session.close();
                            for (const suffixName of ['', '-journal', '-wal', '-shm']) fs.rmSync(file + suffixName, { force: true });
                        }
                    }
                }
            }
        }
    }
    // A Stop during the line read interrupts it, as it interrupts any console
    // statement, and the pending edit survives: on the strict build, where a
    // declined line read would answer "declined", it answers "Stopped".
    for (const script of [strict, LOADER_PATH]) {
        const name = (what) => `sidecar/console-lines/stop/${script === strict ? 'strict' : 'shipped'}/${what}`;
        const { session, file } = await open(script, seeds[0][1], 'rw');
        try {
            await session.invoke('runQuery', ['BEGIN']);
            await session.invoke('runQuery', ["INSERT INTO n (value) VALUES (-7)"]);
            const run = session.nextId();
            const running = session.invoke('runConsole', ['WITH RECURSIVE r(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM r) SELECT i, i * 0.5 FROM r WHERE i < 0', { unsavedEdits: true }]);
            await new Promise((resolve) => setTimeout(resolve, 300));
            const askedAt = performance.now();
            const stop = (await session.stop(run, false)).message.content;
            const answer = (await running).message.content;
            const stopMs = performance.now() - askedAt;
            const pending = (await session.invoke('runQuery', ['SELECT count(*) AS c FROM n WHERE value = -7'])).message.content.data;
            const stillOpen = (await session.invoke('runQuery', ['BEGIN'])).message.content.success !== true;
            const outcome = { stop: stop.outcome, stopped: answer.data?.stopped, error: answer.data?.error, rolledBack: answer.data?.rolledBack, pending: pending?.[0]?.rows?.[0]?.[0] ?? pending, open: stillOpen };
            check(JSON.stringify(outcome) === JSON.stringify({ stop: 'stopped', stopped: true, error: 'statement 1: Stopped', rolledBack: false, pending: 1, open: true }),
                name('stops-the-line-read-and-keeps-the-pending-edit'), `${JSON.stringify(outcome)} in ${stopMs.toFixed(1)} ms`);
        } finally {
            await session.close();
            for (const suffixName of ['', '-journal', '-wal', '-shm']) fs.rmSync(file + suffixName, { force: true });
        }
    }
    return checks;
}
