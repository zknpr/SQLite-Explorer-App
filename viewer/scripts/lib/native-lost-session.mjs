/**
 * A session transaction SQLite ends by itself in a call that is no change and
 * no Save, through the real desktop-host.js over the built sidecar bundle in the
 * real binary: the page hears of it with the next answer it takes, tells the
 * user, and never calls the lost changes saved (native-host.js sessionsLost,
 * desktop-host.js noteLostSessions). The error is SQLite's own: the file is in
 * WAL mode with its pages in the log, and the log is cut short while the read
 * runs. WebAssembly has its file in memory, and no session transaction.
 */
import path from 'node:path';
import { closeSync, openSync, readFileSync, truncateSync, writeSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createDesktopHost } from '../../core/ui/modules/desktop-host.js';
import { nativePageResponse } from '../../core/native/native-page.js';
import { parsePackedPagePayload } from '../../core/native/packed-page-frame.js';
import { makeLaneBridge, scratchWorker } from './native-large-value-lane.mjs';
import { startSidecar } from './native-sidecar-lane.mjs';

const EDIT_LIMIT = 1048576;
const TABLES = 'PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;' +
    "CREATE TABLE t(id INTEGER PRIMARY KEY, code TEXT); INSERT INTO t VALUES (1, 'a'), (2, 'b'), (3, 'c');" +
    "CREATE VIRTUAL TABLE words USING fts5(word); INSERT INTO words VALUES ('one');" +
    'CREATE TABLE big(id INTEGER PRIMARY KEY, v TEXT);' +
    'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400) INSERT INTO big SELECT i, hex(randomblob(3000)) FROM n;';

const same = (actual, expected, what) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${what}: ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
};
const refusedFor = (outcome, reason, what) => {
    if (outcome === 'ok' || !reason.test(outcome)) throw new Error(`${what} was not refused as expected: ${outcome}`);
};
/** Rows of `big` at a page the connection has not read yet. */
const BIG_PAGE = ['big', { columns: ['rowid', 'v'], limit: 20, offset: 300 }];

/**
 * An edit, and a DDL statement taken back: SQLite then opens each virtual table
 * again when a statement first names it, and a full-text table reads its own
 * tables for that, as the statement compiles. The small cache holds none of them.
 */
async function editThenForgetSchema({ host, edit }) {
    await host.invoke('runConsole', ['PRAGMA cache_size = 10', {}]);
    same(await edit(1, 'first'), 'ok', 'the edit');
    const run = await host.invoke('runConsole', ['SAVEPOINT s; CREATE TABLE later(x); ROLLBACK TO s; RELEASE s; SELECT sum(length(v)) FROM big', {}]);
    same([run.error, run.mutated, host.hasUnsavedChanges()], [undefined, false, true], 'the DDL taken back');
}

const CASES = [
    {
        name: 'a page that fails: the user is told, and the next Save writes what was made after it',
        async run({ host, edit, call, failing, page, told, codes }) {
            same(await edit(1, 'first'), 'ok', 'the first edit');
            refusedFor(await failing(() => call('fetchTableData', ...BIG_PAGE)), /disk I\/O error/, 'the read');
            same([host.hasUnsavedChanges(), told.length, /disk I\/O error/.test(told[0]?.reason)], [false, 1, true], 'after the read');
            same(await page(), 'a b c', 'the page');
            same(await edit(2, 'second'), 'ok', 'the second edit');
            same(host.hasUnsavedChanges(), true, 'the second edit is unsaved');
            await host.saveToDisk();
            same([codes(), host.hasUnsavedChanges(), told.length], ['a second c', false, 1], 'after the Save');
        }
    },
    {
        name: 'a Save asked for behind that page is no Save',
        async run({ host, edit, call, failing, codes, told }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            const [read, save] = await failing(() => Promise.all([
                call('fetchTableData', ...BIG_PAGE),
                host.saveToDisk().then(() => 'ok', error => String(error?.message ?? error))
            ]));
            refusedFor(read, /disk I\/O error/, 'the read');
            refusedFor(save, /was not saved.*were discarded/, 'the Save');
            same([codes(), host.hasUnsavedChanges(), told.length], ['a b c', false, 1], 'after it');
        }
    },
    {
        name: 'a page whose answer never came: told with the next answer, which keeps its own change',
        async run({ host, edit, call, failing, losing, page, codes, told }) {
            same(await edit(1, 'first'), 'ok', 'the first edit');
            refusedFor(await failing(() => losing('fetchTableData', () => call('fetchTableData', ...BIG_PAGE))), /TIMEOUT/, 'the read');
            same([host.hasUnsavedChanges(), told.length], [true, 0], 'nothing can be known yet');
            same(await edit(2, 'second'), 'ok', 'the second edit');
            same([host.hasUnsavedChanges(), told.length], [true, 1], 'after the second edit');
            same(await page(), 'a second c', 'the page');
            same((await host.invoke('triggerUndo', [])).performed, true, 'the undo of the second edit');
            same([await page(), (await host.invoke('triggerUndo', [])).performed], ['a b c', false], 'and nothing before it');
            same((await host.invoke('triggerRedo', [])).performed, true, 'its redo');
            await host.saveToDisk();
            same([codes(), told.length], ['a second c', 1], 'after the Save');
        }
    },
    {
        name: 'the same, and the next thing asked for is the Save',
        async run({ host, edit, call, failing, losing, codes }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            await failing(() => losing('fetchTableData', () => call('fetchTableData', ...BIG_PAGE)));
            const save = await host.saveToDisk().then(() => 'ok', error => String(error?.message ?? error));
            refusedFor(save, /Committing the changes failed/, 'the Save');
            same([codes(), host.hasUnsavedChanges()], ['a b c', false], 'after it');
        }
    },
    {
        name: 'the same, and the next thing asked for is the undo: refused, and not there to undo again',
        async run({ host, edit, call, failing, losing, codes, told }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            await failing(() => losing('fetchTableData', () => call('fetchTableData', ...BIG_PAGE)));
            const undone = await host.invoke('triggerUndo', []).then(() => 'ok', error => String(error?.message ?? error));
            if (undone === 'ok') throw new Error('undid a change that was not there');
            same((await host.invoke('triggerUndo', [])).performed, false, 'the undo again');
            same([host.hasUnsavedChanges(), told.length], [false, 1], 'after it');
            await host.saveToDisk();
            same(codes(), 'a b c', 'the file');
        }
    },
    {
        name: 'an edit that fails takes the unsaved ones with it, and says so itself',
        async run({ host, edit, call, failing, codes, told }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            const outcome = await failing(() => call('updateCellBatch', 'big', [{ rowId: 350, column: 'v', value: 'x' }], 'Edit', EDIT_LIMIT));
            refusedFor(outcome, /disk I\/O error.*were discarded/, 'the edit');
            same([host.hasUnsavedChanges(), told.length], [false, 0], 'after it');
            await edit(2, 'second');
            same([host.hasUnsavedChanges(), told.length], [true, 0], 'the next edit is told nothing');
            await host.saveToDisk();
            same(codes(), 'a second c', 'the file');
        }
    },
    {
        name: 'a change made in the console is told of like any other',
        async run({ host, edit, call, failing, page, codes, told }) {
            const run = await host.invoke('runConsole', ["UPDATE t SET code = 'first' WHERE id = 1", {}]);
            same([run.mutated, host.hasUnsavedChanges()], [true, true], 'the console change');
            refusedFor(await failing(() => call('fetchTableData', 'big', { columns: ['rowid', 'v'], limit: 400, offset: 0 })), /disk I\/O error/, 'the page');
            same([host.hasUnsavedChanges(), told.length, await page()], [false, 1, 'a b c'], 'after it');
            same(await edit(2, 'second'), 'ok', 'an edit after it');
            await host.saveToDisk();
            same([codes(), told.length], ['a second c', 1], 'the file');
        }
    },
    {
        name: 'a console query that fails',
        async run({ host, edit, failing, page, codes, told }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            const run = await failing(() => host.invoke('runConsole', ['SELECT v FROM big WHERE id > 300', { maxRows: 50 }]));
            refusedFor(JSON.stringify(run), /disk I\/O error.*were discarded/, 'the query');
            same([host.hasUnsavedChanges(), told.length, await page()], [false, 0, 'a b c'], 'after it: the console has said so');
            await edit(2, 'second');
            await host.saveToDisk();
            same([codes(), told.length], ['a second c', 0], 'the file');
        }
    },
    // The table cannot be read again either, so it still shows the lost edit.
    ...Object.entries({
        'a console query': ({ host }) => host.invoke('runConsole', ['SELECT v FROM big WHERE id > 300', { maxRows: 50 }]).then(JSON.stringify),
        'an edit': ({ call }) => call('updateCellBatch', 'big', [{ rowId: 350, column: 'v', value: 'x' }], 'Edit', EDIT_LIMIT)
    }).map(([what, lose]) => ({
        name: `${what} that fails beside a table that stays unread: the next Save is none, until the table is read`,
        async run({ host, edit, call, failing, codes }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            let unread = true;
            host.setWebviewMethods({ refreshContent: async () => ({ success: !unread }) });
            refusedFor(await failing(() => lose({ host, call })), /disk I\/O error.*were discarded/, what);
            const save = () => host.saveToDisk().then(() => 'ok', error => String(error?.message ?? error));
            refusedFor(await save(), /disk I\/O error/, 'a Save while the table is unread');
            unread = false;
            refusedFor(await save(), /disk I\/O error/, 'the Save that reads it');
            same([await save(), codes()], ['ok', 'a b c'], 'after it');
        }
    })),
    {
        name: 'a Save asked for behind that query is no Save',
        async run({ host, edit, failing, codes }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            const [run, save] = await failing(() => Promise.all([
                host.invoke('runConsole', ['SELECT v FROM big WHERE id > 300', { maxRows: 50 }]),
                host.saveToDisk().then(() => 'ok', error => String(error?.message ?? error))
            ]));
            refusedFor(JSON.stringify(run), /disk I\/O error.*were discarded/, 'the query');
            refusedFor(save, /was not saved.*were discarded/, 'the Save');
            await host.saveToDisk();
            same([codes(), host.hasUnsavedChanges()], ['a b c', false], 'after it');
        }
    },
    // editThenForgetSchema: the statement below fails as it compiles.
    ...['SELECT * FROM words', "INSERT INTO words VALUES ('two')", "UPDATE t SET code = 'third' WHERE id = 3; SELECT * FROM words"].map((sql) => ({
        name: `a console statement that fails before it runs: ${sql}`,
        async run({ host, edit, failing, page, codes }) {
            await editThenForgetSchema({ host, edit });
            const run = await failing(() => host.invoke('runConsole', [sql, {}]));
            refusedFor(JSON.stringify(run), /vtable constructor failed.*were discarded/, 'the statement');
            same([run.rolledBackTo, host.hasUnsavedChanges(), await page()], ['transaction', false, 'a b c'], 'after it');
            await edit(2, 'second');
            await host.saveToDisk();
            same(codes(), 'a second c', 'the file');
        }
    })),
    {
        name: 'a console query that fails and whose answer never came',
        async run({ host, edit, failing, losing, page, codes, told }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            const run = await failing(() => losing('runConsole', () => host.invoke('runConsole', ['SELECT v FROM big WHERE id > 300', { maxRows: 50 }])
                .then(() => 'ok', error => String(error?.message ?? error))));
            if (run === 'ok') throw new Error('the run was answered');
            same([told.length, host.hasUnsavedChanges(), await page()], [1, false, 'a b c'], 'after it');
            same(await edit(2, 'second'), 'ok', 'an edit after it');
            await host.saveToDisk();
            same([codes(), told.length], ['a second c', 1], 'the file');
        }
    },
    {
        name: 'closing a value beside an unsaved edit while the file cannot be read loses nothing',
        async run({ host, edit, call, failing, page, codes, told }) {
            await host.invoke('runConsole', ['PRAGMA cache_size = 10', {}]);
            same(await edit(1, 'first'), 'ok', 'the edit');
            const { sessionId } = await host.invoke('openCellReadSession', [{ table: 'big', rowId: 350, column: 'v' }]);
            same(await failing(() => call('closeCellReadSession', sessionId)), 'ok', 'its close');
            same([host.hasUnsavedChanges(), told.length, await page()], [true, 0, 'first b c'], 'after it');
            await host.saveToDisk();
            same(codes(), 'first b c', 'the file');
        }
    },
    {
        name: 'an explained statement that fails',
        async run({ host, edit, failing, page, codes, told }) {
            await editThenForgetSchema({ host, edit });
            const run = await failing(() => host.invoke('runConsole', ['SELECT * FROM words', { explain: true }]));
            refusedFor(run.error ?? 'ok', /vtable constructor failed/, 'the plan');
            same([host.hasUnsavedChanges(), told.length, await page()], [false, 1, 'a b c'], 'after it');
            await edit(2, 'second');
            await host.saveToDisk();
            same([codes(), told.length], ['a second c', 1], 'the file');
        }
    },
    {
        name: 'a console script that ends the transaction itself loses nothing',
        async run({ host, edit, page, codes, told }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            await host.invoke('runConsole', ['COMMIT', {}]);
            same([codes(), host.hasUnsavedChanges(), told.length], ['first b c', false, 0], 'after a COMMIT');
            same(await edit(2, 'second'), 'ok', 'an edit after it');
            await host.invoke('runConsole', ['ROLLBACK', {}]);
            same([await page(), host.hasUnsavedChanges(), told.length], ['first b c', false, 0], 'after a ROLLBACK');
            await host.invoke('runConsole', ['ROLLBACK', {}]);
            same([await edit(3, 'third'), told.length], ['ok', 0], 'an edit after a ROLLBACK of nothing');
            await host.saveToDisk();
            same(codes(), 'first b third', 'the file');
        }
    },
    {
        name: 'a read session beside an unsaved edit: the edit is lost, and the database stays open',
        async run({ host, edit, call, failing, page, codes, told, other }) {
            await host.invoke('runConsole', ['PRAGMA cache_size = 10', {}]);
            other.exec('UPDATE big SET v = hex(zeroblob(200000)) WHERE id = 350');
            same(await edit(1, 'first'), 'ok', 'the first edit');
            const { sessionId } = await host.invoke('openCellReadSession', [{ table: 'big', rowId: 350, column: 'v' }]);
            refusedFor(await failing(() => call('readCellChunk', sessionId, 100000, 1000)), /disk I\/O error/, 'its read');
            same(await call('closeCellReadSession', sessionId), 'ok', 'its close');
            same([host.hasUnsavedChanges(), told.length, await page()], [false, 1, 'a b c'], 'after it');
            same(await edit(2, 'second'), 'ok', 'the second edit');
            await host.saveToDisk();
            same(codes(), 'a second c', 'the file');
        }
    },
    {
        name: 'a read session that fails as it opens leaves the database open',
        async run({ host, edit, call, failing, page, told }) {
            same(await edit(1, 'first'), 'ok', 'the edit');
            refusedFor(await failing(() => call('openCellReadSession', { table: 'big', rowId: 350, column: 'v' })), /disk I\/O error/, 'the session');
            same([host.hasUnsavedChanges(), told.length, await page()], [false, 1, 'a b c'], 'after it');
        }
    },
    {
        name: 'a read session with nothing unsaved: nothing is lost, and the history stays',
        async run({ host, edit, call, failing, page, codes, told, other }) {
            await host.invoke('runConsole', ['PRAGMA cache_size = 10', {}]);
            same(await edit(1, 'first'), 'ok', 'the edit');
            await host.saveToDisk();
            // The Save moved the log into the file. This value is in the log again, and longer than the page cache.
            other.exec('UPDATE big SET v = hex(zeroblob(200000)) WHERE id = 350');
            const { sessionId } = await host.invoke('openCellReadSession', [{ table: 'big', rowId: 350, column: 'v' }]);
            refusedFor(await failing(() => call('readCellChunk', sessionId, 100000, 1000)), /disk I\/O error/, 'its read');
            refusedFor(await call('readCellChunk', sessionId, 0, 1000), /closed or expired/, 'a read after it');
            same(await call('closeCellReadSession', sessionId), 'ok', 'its close');
            same([host.hasUnsavedChanges(), told.length], [false, 0], 'after it');
            same((await host.invoke('triggerUndo', [])).performed, true, 'the undo');
            await host.saveToDisk();
            same([await page(), codes()], ['a b c', 'a b c'], 'the page and the file');
        }
    }
];

/** `action` while the log of `dbPath` is cut short: the pages it held cannot be read. */
export async function withoutLog(dbPath, action) {
    const log = readFileSync(`${dbPath}-wal`);
    truncateSync(`${dbPath}-wal`, 32);
    try {
        return await action();
    } finally {
        const file = openSync(`${dbPath}-wal`, 'r+');
        writeSync(file, log, 0, log.length, 0);
        closeSync(file);
    }
}

/**
 * The shell's export, whose answer the page never sees, at the sidecar itself:
 * every answer after it says so, a packed page (the shell's native_read_page) included.
 */
async function exportCase(binary, scratch) {
    const dbPath = path.join(scratch, 'lost-session-export.db');
    const other = new DatabaseSync(dbPath, { timeout: 0 });
    other.exec(TABLES);
    const session = startSidecar(binary, dbPath, 'rw');
    try {
        const ask = async (method, payload) => {
            const answer = await session.invoke(method, payload);
            return (answer.packed ? nativePageResponse(answer.packed, parsePackedPagePayload(answer.packed).head.messageId) : answer).content;
        };
        const pageOf = (transport) => ask('fetchTableData', ['t', { columns: ['rowid', 'code'], limit: 10, offset: 0, ...transport }]);
        await ask('initializeDatabase', ['x.db', { path: dbPath, readOnlyMode: false }]);
        await ask('runQuery', ['BEGIN']);
        await ask('runQuery', ["UPDATE t SET code = 'first' WHERE id = 1"]);
        same('sessionsLost' in await pageOf({ pageTransport: 'packed' }), false, 'a page before it says nothing');
        const exported = await withoutLog(dbPath, () => session.shellExport('exportTable', path.join(scratch, 'lost-session.csv'),
            [{ table: 'big' }, [], null, null, { format: 'csv', header: false, maxExportBytes: 1 << 24 }]));
        same(exported.content?.success, false, 'the export');
        const packed = await session.invoke('fetchTableData', ['t', { columns: ['rowid', 'code'], limit: 10, offset: 0, pageTransport: 'packed' }]);
        same([packed.packed !== undefined, nativePageResponse(packed.packed, parsePackedPagePayload(packed.packed).head.messageId).content.sessionsLost], [true, 1], 'a packed page');
        same((await ask('fetchSchema', [])).sessionsLost, 1, 'the list of tables');
        same([(await pageOf({})).sessionsLost, (await ask('runQuery', ['COMMIT'])).sessionsLost], [1, 1], 'a page of rows, and a refused COMMIT');
        await ask('runQuery', ['BEGIN']);
        same((await ask('runQuery', ['ROLLBACK'])).sessionsLost, 1, 'a transaction the host ends is none of them');
    } finally {
        other.close();
        session.endStdin();
        await session.untilExit();
    }
}

/**
 * The connection cannot be asked for its transaction while the key order of a
 * table is read between frames (worker.js startKeyOrderBackground): the page's
 * word for that table, answered beside the read, has to be answered all the same.
 */
async function answerBesideReadCase(binary, scratch) {
    const dbPath = path.join(scratch, 'lost-session-beside.db');
    const other = new DatabaseSync(dbPath, { timeout: 0 });
    other.exec(TABLES + `; CREATE TABLE keyed (k TEXT PRIMARY KEY, v) WITHOUT ROWID;
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400000) INSERT INTO keyed SELECT printf('%08d', i), i FROM n`);
    other.close();
    const session = startSidecar(binary, dbPath, 'rw');
    try {
        const ask = async (method, payload) => (await session.invoke(method, payload, 10000)).content;
        await ask('initializeDatabase', ['x.db', { path: dbPath, readOnlyMode: false }]);
        await ask('runConsole', ["BEGIN; UPDATE t SET code = 'first' WHERE id = 1", {}]);
        await ask('fetchTableData', ['keyed', { columns: ['rowid', 'v'], limit: 10, offset: 0 }]);
        for (let asked = 0; asked < 5; asked++) same(await ask('startKeyOrderRead', ['keyed']).then(answer => answer.data), true, 'the word');
        same((await ask('runQuery', ['COMMIT'])).success, true, 'the COMMIT');
    } finally {
        session.endStdin();
        await session.untilExit();
    }
}

/** A read session ends the transaction it began as its time runs out, between two frames: the next one is a change's, and its loss counts. */
async function expiredReadSessionCase(binary, scratch) {
    const dbPath = path.join(scratch, 'lost-session-expired.db');
    const other = new DatabaseSync(dbPath, { timeout: 0 });
    const session = startSidecar(binary, dbPath, 'rw');
    try {
        other.exec(TABLES);
        const ask = async (method, payload) => (await session.invoke(method, payload, 10000)).content;
        await ask('initializeDatabase', ['x.db', { path: dbPath, readOnlyMode: false, cellReadSessionIdleTimeoutMs: 1 }]);
        same((await ask('openCellReadSession', [{ table: 't', rowId: 1, column: 'code' }])).success, true, 'the read session');
        await new Promise(resolve => setTimeout(resolve, 60));
        const run = await ask('runConsole', ["BEGIN; UPDATE t SET code = 'first' WHERE id = 1", {}]);
        same([run.data?.mutated, run.sessionsLost], [true, undefined], 'the change after it');
        const read = await withoutLog(dbPath, () => ask('fetchTableData', BIG_PAGE));
        same([read.success, read.sessionsLost], [false, 1], 'the read that fails');
    } finally {
        other.close();
        session.endStdin();
        await session.untilExit();
    }
}

/** The count stays for good, so an answer that fits its frame without it only would fail each time it is asked for. */
async function fullFrameCase(binary, scratch) {
    const dbPath = path.join(scratch, 'lost-session-full-frame.db');
    const other = new DatabaseSync(dbPath, { timeout: 0 });
    const session = startSidecar(binary, dbPath, 'rw');
    try {
        other.exec(TABLES + '; CREATE TABLE "x"(a)');
        const ask = async (method, payload = []) => (await session.invoke(method, payload, 20000)).content;
        await ask('initializeDatabase', ['x.db', { path: dbPath, readOnlyMode: false }]);
        const size = (content) => Buffer.byteLength(JSON.stringify({ channel: 'rpc', content }));
        const small = await ask('fetchSchema');
        const longer = 16 * 1048576 - 8 - size(small);
        other.exec(`ALTER TABLE "x" RENAME TO "${'x'.repeat(longer + 1)}"`);
        same(size(await ask('fetchSchema')), 16 * 1048576 - 8, 'the frame of the list of tables');
        await ask('runConsole', ["BEGIN; UPDATE t SET code = 'first' WHERE id = 1", {}]);
        same((await withoutLog(dbPath, () => ask('fetchTableData', BIG_PAGE))).sessionsLost, 1, 'the read that fails');
        for (let asked = 0; asked < 2; asked++) {
            const schema = await ask('fetchSchema');
            same([schema.success, schema.errorMessage, schema.sessionsLost], [true, undefined, undefined], 'the list of tables after it');
        }
        // The usual way an answer is sent.
        const query = (units) => ask('runQuery', [`SELECT substr(hex(zeroblob(${units})), 1, ${units}) AS v`]);
        const { sessionsLost, ...answer } = await query(1);
        same([answer.success, sessionsLost], [true, 1], 'a query');
        const full = 16 * 1048576 - 8 - size(answer) + 1;
        const filled = await query(full);
        same([filled.success, filled.errorMessage, filled.sessionsLost], [true, undefined, undefined], 'a query that fills its frame');
        same((await query(full + 100)).sessionsLost, 1, 'the refusal of one that does not fit');
        same((await ask('fetchTableCount', ['t', {}])).sessionsLost, 1, 'the next answer');
    } finally {
        other.close();
        session.endStdin();
        await session.untilExit();
    }
}

/** Answers the number of checks. */
export async function runLostSessionCases({ binary, scratch, note, only }) {
    let checks = 0;
    for (const [name, run] of [
        ['an export that fails is told by the answers after it', exportCase],
        ['an answer given while a read between frames holds the connection', answerBesideReadCase],
        ['a change made after a read session expired', expiredReadSessionCase],
        ['an answer that fills its frame goes without the count, which the next one carries', fullFrameCase]
    ]) {
        const label = 'lost-session/' + name;
        if (only && !only.test(label)) continue;
        checks++;
        await run(binary, scratch).then(() => note(true, label, ''), error => note(false, label, String(error?.message ?? error)));
    }
    for (const [index, { name, run }] of CASES.entries()) {
        const label = `lost-session/${name}`;
        if (only && !only.test(label)) continue;
        checks++;
        const dbPath = path.join(scratch, `lost-session-${index}.db`);
        const other = new DatabaseSync(dbPath, { timeout: 0 });
        let lost = null;
        const { bridge, sidecars } = makeLaneBridge(binary, {
            maxUndoMemory: 52428800,
            // The shell gives up on a call the sidecar still serves: the answer is dropped.
            intercept: async (json, send) => {
                const answer = await send();
                if (lost !== null && JSON.parse(json).content.targetMethod === lost) throw new Error(`ERR_NATIVE_RPC_TIMEOUT: ${lost}`);
                return answer;
            }
        });
        const host = createDesktopHost({ bridge, createWorker: scratchWorker });
        const told = [];
        try {
            other.exec(TABLES);
            await host.start();
            host.setWebviewMethods({ refreshContent: async () => ({ success: true }), changesLost: async (notice) => { told.push(notice); } });
            await host.openFromShellPath(dbPath);
            if ((await host.invoke('initialize', []))?.engine !== 'native') throw new Error('not opened natively');
            const call = (method, ...args) => host.invoke(method, args).then(() => 'ok', error => String(error?.message ?? error));
            const page = async () => (await host.invoke('fetchTableData', ['t', { columns: ['rowid', 'code'], limit: 100, offset: 0 }]))
                .rows.map(row => row[1]).join(' ');
            same(await page(), 'a b c', 'the first page');
            await run({
                host, call, page, told, other,
                edit: (id, value) => call('updateCell', 't', id, 'code', value, undefined, EDIT_LIMIT),
                codes: () => other.prepare("SELECT group_concat(code, ' ') AS codes FROM (SELECT code FROM t ORDER BY id)").get().codes,
                failing: (action) => withoutLog(dbPath, action),
                async losing(method, action) {
                    lost = method;
                    try {
                        return await action();
                    } finally {
                        lost = null;
                    }
                }
            });
            note(true, label, '');
        } catch (error) {
            note(false, label, String(error?.message ?? error));
        } finally {
            other.close();
            for (const [dbId, sidecar] of [...sidecars]) {
                sidecars.delete(dbId);
                await sidecar.close();
            }
        }
    }
    return checks;
}
