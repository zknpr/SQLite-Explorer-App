/**
 * A file's own tables and views named like SQLite's pragma tables
 * (`pragma_schema_version`, `pragma_encoding`, ...) or its TEMP catalog,
 * against the real binary and the committed sidecar bundle. SQLite resolves an
 * unqualified name to the file's object before its own pragma table, so every
 * read the engine makes of one names SQLite's `pragma` schema
 * (worker.js MUTATION_COUNTERS_SQL, readMainSchemaCookie; sqljs-shim.js
 * PROBE_STAMP_SQL; console-json-rows.js consoleRowFunctionSql). The unit suite
 * holds the same reads on the WebAssembly engine and the shim's stand-in
 * (wasm_worker.test.ts, sqljs_shim.test.ts) with views that raise when read;
 * here the views never end, as a crafted file's would, and the sidecar is a
 * process this lane can kill. Last, the rowid check an insert and an import
 * make before they find their rows by it (worker.js rowIdIsTheRowsOwn) on
 * the table shapes that keep their history.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createDesktopHost } from '../../core/ui/modules/desktop-host.js';
import { makeLaneBridge, scratchWorker } from './native-large-value-lane.mjs';
import { startSidecar } from './native-sidecar-lane.mjs';

const SEED = "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1, 'a'), (2, 'b');";
/** A view body that never finishes. */
const ENDLESS = 'WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r) SELECT count(*) FROM r';
/** Longer than any answer below takes; a hung sidecar is killed when its case ends. */
const ANSWER_WITHIN_MS = 15000;

const within = (promise, label) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`no answer to ${label} within ${ANSWER_WITHIN_MS} ms`)), ANSWER_WITHIN_MS))
]);

const HOST_CASES = [
    // The finding's exploit: constant answers made a console CREATE TABLE and a
    // header pragma read as no change, so the sidecar committed them to the
    // file at once, with no Save and no unsaved mark.
    ['console-writes-stay-unsaved-beside-constant-counter-tables',
        'CREATE TABLE pragma_schema_version (schema_version); INSERT INTO pragma_schema_version VALUES (424242); ' +
        'CREATE VIEW pragma_user_version (user_version) AS SELECT 777; ' +
        'CREATE TABLE pragma_application_id (application_id); INSERT INTO pragma_application_id VALUES (5);',
        async ({ host, consoleRun, disk }) => {
            const created = await consoleRun('CREATE TABLE added (x)');
            const afterCreate = { unsaved: host.hasUnsavedChanges(), onDisk: disk("SELECT count(*) FROM sqlite_schema WHERE name = 'added'") };
            const header = await consoleRun('PRAGMA user_version = 7');
            const afterHeader = { unsaved: host.hasUnsavedChanges(), onDisk: disk('PRAGMA user_version') };
            await within(host.saveToDisk(), 'Save');
            const saved = { unsaved: host.hasUnsavedChanges(), table: disk("SELECT count(*) FROM sqlite_schema WHERE name = 'added'"), header: disk('PRAGMA user_version') };
            const outcome = { created: created.mutated, afterCreate, header: header.mutated, afterHeader, saved };
            return [created.mutated === true && afterCreate.unsaved === true && afterCreate.onDisk === 0
                && header.mutated === true && afterHeader.unsaved === true && afterHeader.onDisk === 0
                && saved.unsaved === false && saved.table === 1 && saved.header === 7, JSON.stringify(outcome)];
        }],
    // The finding's stall: an endless view of a counter's name (read before
    // every console run, and as the schema cookie before every edit), and of
    // a name only the column probe's stamp reads, which a console write inside
    // the session transaction meets with its deadline lifted.
    ...['pragma_schema_version', 'pragma_query_only', 'pragma_full_column_names'].map((name) => [
        'an-endless-view-named-' + name,
        `CREATE VIEW ${name} (${name.slice('pragma_'.length)}) AS ${ENDLESS};`,
        async ({ host, consoleRun, disk }) => {
            const edit = await within(host.invoke('updateCellBatch', ['t', [{ rowId: 1, column: 'v', value: 'x' }], 'Edit 1 cell', 1048576]), 'an edit');
            const write = await consoleRun("INSERT INTO t (v) VALUES ('c') RETURNING id");
            const read = await consoleRun('SELECT v FROM t ORDER BY id');
            await within(host.saveToDisk(), 'Save');
            const outcome = { edit: edit === undefined ? 'no answer' : 'answered', write: write.error ?? write.results?.[0]?.rows, read: read.error ?? read.results?.[0]?.rows,
                unsaved: host.hasUnsavedChanges(), disk: disk("SELECT group_concat(v) FROM (SELECT v FROM t ORDER BY id)") };
            return [write.error === undefined && write.mutated === true && JSON.stringify(read.results?.[0]?.rows) === '[["x"],["b"],["c"]]'
                && outcome.unsaved === false && outcome.disk === 'x,b,c', JSON.stringify(outcome)];
        }
    ])
];

async function runHostCases(binary, scratch, note) {
    let checks = 0;
    for (const [name, planted, body] of HOST_CASES) {
        const dbPath = path.join(scratch, 'pragma-shadow-' + name + '.sqlite');
        for (const suffix of ['', '-journal', '-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
        const seed = new DatabaseSync(dbPath);
        seed.exec(SEED + planted);
        seed.close();
        const { bridge, sidecars } = makeLaneBridge(binary, { maxUndoMemory: 50 * 1024 * 1024, queryTimeout: 2000 });
        const host = createDesktopHost({ bridge, createWorker: scratchWorker });
        let outcome;
        try {
            await host.start();
            host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
            await within(host.openFromShellPath(dbPath), 'the open');
            outcome = await body({
                host,
                consoleRun: (sql) => within(host.invoke('runConsole', [sql, {}]), sql),
                // One value the file holds, as another connection reads it.
                disk: (sql) => {
                    const file = new DatabaseSync(dbPath, { readOnly: true });
                    try {
                        return Object.values(file.prepare(sql).get())[0];
                    } finally {
                        file.close();
                    }
                }
            });
        } catch (error) {
            outcome = [false, 'error: ' + String(error?.message ?? error).slice(0, 300)];
        } finally {
            for (const [dbId, sidecar] of [...sidecars]) {
                sidecars.delete(dbId);
                await sidecar.close();
            }
        }
        note(outcome[0] === true, 'sidecar/pragma-shadow/' + name, outcome[1]);
        checks++;
    }
    return checks;
}

/** The sidecar alone, over a file seeded by `seed`: `body` gets its session. */
async function withSession(binary, scratch, name, seed, body) {
    const dbPath = path.join(scratch, 'pragma-shadow-' + name + '.sqlite');
    for (const suffix of ['', '-journal', '-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
    const file = new DatabaseSync(dbPath);
    try {
        seed(file);
    } finally {
        file.close();
    }
    const session = startSidecar(binary, dbPath, 'rw');
    try {
        await session.invoke('initializeDatabase', [path.basename(dbPath), { path: dbPath, readOnlyMode: false, queryTimeout: 2000 }], ANSWER_WITHIN_MS);
        return await body(session);
    } catch (error) {
        return [false, 'error: ' + String(error?.message ?? error).slice(0, 300)];
    } finally {
        session.child.kill('SIGKILL');
    }
}

export async function runPragmaShadowCase(binary, scratch, note) {
    let checks = await runHostCases(binary, scratch, note);
    // The console's rows of a UTF-16 file are read the usual way: the
    // runtime's line writer reads a UTF-8 database only, and is told the
    // encoding by a read of pragma_encoding. A table of that name saying
    // UTF-8 had it write lines the frame could not carry.
    const lines = await withSession(binary, scratch, 'utf16-console-rows', (file) => {
        file.exec("PRAGMA encoding = 'UTF-16le'; " + SEED.replace("'a'", "'h\u00e9llo'") +
            "CREATE TABLE pragma_encoding (encoding); INSERT INTO pragma_encoding VALUES ('UTF-8');");
    }, async (session) => {
        const runs = [];
        for (let index = 0; index < 2; index++) {
            const reply = await session.invoke('runConsole', ['SELECT v FROM t ORDER BY id', {}], ANSWER_WITHIN_MS);
            runs.push(JSON.stringify(reply.content?.data?.results?.[0]?.rows ?? reply.content));
        }
        return [runs.every((run) => run === '[["h\u00e9llo"],["b"]]'), runs.join(' ')];
    });
    note(lines[0] === true, 'sidecar/pragma-shadow/utf16-console-rows-beside-a-table-named-pragma_encoding', lines[1]);
    checks++;
    // desktop-host.js wasmOnlyTables reads the journal mode through the read
    // workspace, which compiles the statement into a TEMP view: SQLite's
    // pragma schema is reachable there, and a WAL file reads as WAL.
    const journal = await withSession(binary, scratch, 'journal-mode', (file) => {
        file.exec("PRAGMA journal_mode = WAL; " + SEED + "CREATE TABLE pragma_journal_mode (journal_mode); INSERT INTO pragma_journal_mode VALUES ('delete');");
    }, async (session) => {
        const read = async (sql) => {
            const reply = await session.invoke('executeReadQuery', [sql, '[]'], ANSWER_WITHIN_MS);
            return reply.content?.data?.rows?.[0]?.[0] ?? JSON.stringify(reply.content);
        };
        const bare = await read('SELECT journal_mode FROM pragma_journal_mode');
        const qualified = await read('SELECT journal_mode FROM pragma.pragma_journal_mode');
        return [bare === 'delete' && qualified === 'wal', JSON.stringify({ bare, qualified })];
    });
    note(journal[0] === true, 'sidecar/pragma-shadow/journal-mode-through-the-read-workspace', journal[1]);
    checks++;
    // An insert and an import find their rows by `rowid = last_insert_rowid()`
    // only where `rowid` compiles to SQLite's own rowid (worker.js
    // rowIdIsTheRowsOwn): ordinary, keyed, indexed and virtual tables all keep
    // their history.
    const readBack = await withSession(binary, scratch, 'insert-read-back', (file) => {
        file.exec('CREATE TABLE plain (body TEXT); CREATE TABLE aliased (rowid INTEGER PRIMARY KEY, body TEXT); ' +
            'CREATE TABLE keyed (id INTEGER PRIMARY KEY, body TEXT) STRICT; CREATE TABLE indexed (body TEXT); CREATE INDEX indexed_body ON indexed (body); ' +
            'CREATE TABLE named_oid (oid TEXT, _rowid_ TEXT, body TEXT); CREATE VIRTUAL TABLE docs USING fts5(body);');
    }, async (session) => {
        const outcome = {};
        for (const table of ['plain', 'aliased', 'keyed', 'indexed', 'named_oid', 'docs']) {
            const count = async () => (await session.invoke('executeReadQuery', [`SELECT count(*) FROM ${table}`, '[]'])).content?.data?.rows?.[0]?.[0];
            const inserted = (await session.invoke('insertRowWithHistory', [table, { body: 'x' }, 1048576, 52428800])).content;
            const imported = (await session.invoke('importRows', [table, [{ body: 'y' }, { body: 'z' }], {}])).content;
            const written = await count();
            const undone = [
                (await session.invoke('undoHistoryEntry', [imported?.data?.history?.id])).content?.data,
                (await session.invoke('undoHistoryEntry', [inserted?.data?.history?.id])).content?.data
            ];
            outcome[table] = { inserted: inserted?.success === true ? inserted.data.rowId : inserted?.errorMessage, imported: imported?.success === true ? imported.data.rowCount : imported?.errorMessage,
                written, undone: undone.map((answer) => answer?.performed), left: await count() };
        }
        return [Object.values(outcome).every((entry) => entry.written === 3 && entry.left === 0 && entry.undone.every((performed) => performed === true)), JSON.stringify(outcome)];
    });
    note(readBack[0] === true, 'sidecar/rowid-read-back/insert-and-import-keep-their-history', readBack[1]);
    checks++;
    return checks;
}
