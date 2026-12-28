/**
 * Storage-class lockstep between the desktop's two engines.
 *
 * The same worker method layer runs on WebAssembly (viewer-dist/web/worker.js over
 * sql.js) and on the native sidecar (viewer-dist/native/native-worker-desktop.js over
 * tjs:sqlite). A worker call must store the same storage class on both: a
 * value the page sent as 28 is INTEGER 28 on one engine and REAL 28.0 on the
 * other only through a bug, and in a TEXT column the difference is visible
 * ('28' against '28.0').
 *
 * Both engines get the same fixture and the same calls, in order, and their
 * answers and the stored `typeof`/`quote` of every cell are compared. The
 * WebAssembly worker receives JavaScript values directly, as a postMessage
 * from the page delivers them; the sidecar receives them through the JSON
 * frame codec, as the shell delivers them.
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';
import { startSidecar, cellEditArgs, rowDeleteArgs } from './native-sidecar-lane.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WASM_WORKER_PATH = path.join(REPO_ROOT, '..', 'viewer-dist', 'web', 'worker.js');
const WASM_BINARY_PATH = path.join(REPO_ROOT, '..', 'viewer-dist', 'web', 'sql-wasm.wasm');

const FIXTURE_SQL = `
    CREATE TABLE cells (id INTEGER PRIMARY KEY, untyped, label TEXT, amount REAL, whole INTEGER);
    INSERT INTO cells (id) VALUES (1), (2), (3), (3000000000);
    CREATE TABLE keyed ("1" INTEGER, b TEXT, "2" TEXT, PRIMARY KEY ("1")) WITHOUT ROWID;
    INSERT INTO keyed VALUES (10, 'x', 'y');
    CREATE TABLE reals (id INTEGER PRIMARY KEY, u);
    INSERT INTO reals VALUES (1, 28.0), (2, 28.0);
    CREATE TABLE zeros (id INTEGER PRIMARY KEY, u, t TEXT, r REAL, i INTEGER, n NUMERIC);
    INSERT INTO zeros (id, r, i, n) VALUES (1, 1.5, 7, 7), (2, 1.5, 7, 7), (3, 1.5, 7, 7), (6, 1.5, 7, 7), (7, 1.5, 7, 7);
    INSERT INTO zeros (id, r, i, n) VALUES (8, 'twelve bytes', 'twelve bytes', 'twelve bytes');
    INSERT INTO zeros (id, u, r, i, n) VALUES (9, '{"a":1}', 1.5, 7, 7), (10, NULL, 1.5, 7, 7);
    CREATE TABLE zerokeys (k NUMERIC PRIMARY KEY, v TEXT) WITHOUT ROWID;
    INSERT INTO zerokeys VALUES (1.5, 'x');
    CREATE TABLE strictzeros (id INTEGER PRIMARY KEY, i INTEGER, r REAL, a ANY, t TEXT) STRICT;
    INSERT INTO strictzeros (id, i, r, a) VALUES (1, 7, 1.5, 7), (2, 7, 1.5, 7), (3, 7, 1.5, 7);
    CREATE TABLE zerotexts (id INTEGER PRIMARY KEY, n NUMERIC, r REAL);
`;

/**
 * The desktop's WebAssembly worker, run in a VM context the way a browser
 * worker runs it: `self` is the worker scope, and `initSqlJs` stands in for
 * the glue script `importScripts` would load.
 */
async function startWasmWorker(content) {
    const source = fs.readFileSync(WASM_WORKER_PATH, 'utf8');
    const replies = new Map();
    const scope = {
        initSqlJs: (config) => initSqlJs(config),
        postMessage(message) {
            const id = message?.content?.messageId;
            if (id !== undefined) replies.set(id, message);
        }
    };
    const context = vm.createContext({
        self: scope,
        importScripts() {},
        console: { log() {}, warn() {}, error() {} },
        Uint8Array,
        Int32Array,
        ArrayBuffer,
        SharedArrayBuffer,
        Atomics,
        DataView,
        crypto: webcrypto,
        TextEncoder,
        TextDecoder,
        Date,
        performance,
        setTimeout,
        clearTimeout
    });
    new vm.Script(source, { filename: 'viewer-dist/web/worker.js' }).runInContext(context);
    let sequence = 0;
    const invoke = async (targetMethod, payload = []) => {
        const messageId = `wasm_${++sequence}`;
        await scope.onmessage({
            data: { channel: 'rpc', content: { kind: 'invoke', messageId, targetMethod, payload } }
        });
        const reply = replies.get(messageId);
        replies.delete(messageId);
        if (!reply) throw new Error(`the WebAssembly worker did not answer ${targetMethod}`);
        return reply;
    };
    const init = await invoke('initializeDatabase', ['lockstep.sqlite', {
        content,
        wasmBinary: new Uint8Array(fs.readFileSync(WASM_BINARY_PATH)),
        queryTimeout: 30000
    }]);
    if (init.content?.success !== true) {
        throw new Error(`the WebAssembly worker refused the fixture: ${init.content?.errorMessage}`);
    }
    return { invoke };
}

/** The columns and values a WITHOUT ROWID identity names, with the value as a number. */
function identityKey(rowId) {
    const payload = JSON.parse(decodeURIComponent(String(rowId).replace(/^pk:/, '')));
    return payload.c.map(([column, [, value]]) => [column, Number(value)]);
}

/** The storage classes a WITHOUT ROWID identity records, one per key column. */
function identityClasses(rowId) {
    const payload = JSON.parse(decodeURIComponent(String(rowId).replace(/^pk:/, '')));
    return payload.c.map(([, [storageClass]]) => storageClass);
}

/** JSON with BigInts and bytes spelled out, so both engines' answers compare as text. */
function comparable(value) {
    return JSON.stringify(value, (_key, entry) => {
        if (typeof entry === 'bigint') {
            return Number.isSafeInteger(Number(entry)) ? Number(entry) : `${entry}n`;
        }
        if (entry instanceof Uint8Array) return { bytes: [...entry] };
        return entry;
    });
}

/**
 * What a reply says, without its correlation id, the timing a console run
 * reports, or the version of the file a page was read under, which only the
 * native engine has.
 */
function answerOf(reply) {
    const content = reply?.content ?? {};
    let data = content.data;
    if (data && typeof data === 'object' && !Array.isArray(data)) {
        const { dataVersion, ...rest } = data;
        data = 'durationMs' in rest ? { ...rest, durationMs: 0 } : rest;
    }
    return content.success === true
        ? { success: true, data }
        : { success: false, errorMessage: content.errorMessage };
}

const CELL_CLASSES =
    'SELECT id, typeof(untyped), quote(untyped), typeof(label), quote(label), ' +
    'typeof(amount), quote(amount), typeof(whole), quote(whole) FROM cells ORDER BY id';
const KEYED_CLASSES =
    'SELECT "1" AS k, typeof("1") AS k_class, b AS v_b, "2" AS v_2 FROM keyed ORDER BY "1"';

/**
 * Each step is `[label, method, payload]`, or `[label, (engine) => reply]`
 * when the payload depends on that engine's earlier answers.
 */
const STEPS = [
    ['updateCell-untyped-whole', 'updateCell', ['cells', 1, 'untyped', 28]],
    ['updateCell-text-whole', 'updateCell', ['cells', 1, 'label', 28]],
    ['updateCell-untyped-fraction', 'updateCell', ['cells', 2, 'untyped', 2.5]],
    ['updateCell-text-int32-minimum', 'updateCell', ['cells', 2, 'label', -2147483648]],
    ['updateCell-untyped-whole-past-int32', 'updateCell', ['cells', 3, 'untyped', 3000000000]],
    ['updateCellBatch-mixed-on-a-rowid-past-int32', 'updateCellBatch', cellEditArgs('cells', [
        { rowId: 3000000000, column: 'untyped', value: 29 },
        { rowId: 3000000000, column: 'amount', value: 2.5 },
        { rowId: 3000000000, column: 'label', value: 30 }
    ])],
    ['insertRowWithHistory-mixed', 'insertRowWithHistory', ['cells', {
        id: 4, untyped: 28, label: 1.5, amount: 7, whole: 2147483648
    }]],
    ['importRows-mixed', async (engine) => {
        const target = await engine.invoke('getImportTarget', ['cells']);
        return engine.invoke('importRows', ['cells', [{ id: 5, untyped: 31, label: 32, amount: 2.25 }], {
            expectedSchemaVersion: target.content?.data?.schemaVersion
        }]);
    }],
    ['runQuery-parameters', 'runQuery', [
        'INSERT INTO cells (id, untyped, label) VALUES (?, ?, ?)', [6, 33, 34]
    ]],
    ['runConsole-parameters', 'runConsole', [
        'INSERT INTO cells (id, untyped, label) VALUES (?, ?, ?)', { params: [7, 35, 36] }
    ]],
    ['runQuery-typeof-parameters', 'runQuery', [
        'SELECT typeof(?) AS a, typeof(?) AS b, typeof(?) AS c', [28, 2.5, 3000000000]
    ]],
    ['runConsole-typeof-parameters', 'runConsole', [
        'SELECT typeof(?) AS a, typeof(?) AS b, typeof(?) AS c', { params: [28, 2.5, 3000000000] }
    ]],
    // Undone and redone by the edit's engine-history handle, as the page does.
    ['cell-edit-undo-and-redo', async (engine) => {
        const edit = await engine.invoke('updateCellBatch', cellEditArgs('cells', [{ rowId: 1, column: 'whole', value: 41 }]));
        const id = edit.content?.data?.history?.id;
        if (!id) return edit;
        const undone = await engine.invoke('undoHistoryEntry', [id]);
        const afterUndo = await engine.invoke('runQuery', ['SELECT typeof(whole), quote(whole) FROM cells WHERE id = 1']);
        const redone = await engine.invoke('redoHistoryEntry', [id]);
        return { content: { success: true, data: [answerOf(edit), answerOf(undone), answerOf(afterUndo), answerOf(redone)] } };
    }],
    // A whole-valued REAL written back by history must stay REAL on both
    // engines, now that a whole Number binds INTEGER: the history writes by
    // the recorded storage class, not by the JavaScript value.
    ['cell-edit-undo-and-redo-of-a-whole-real', async (engine) => {
        const edit = await engine.invoke('updateCellBatch', cellEditArgs('reals', [{ rowId: 1, column: 'u', value: 5 }]));
        const id = edit.content?.data?.history?.id;
        if (!id) return edit;
        const classOf = () => engine.invoke('runQuery', ['SELECT typeof(u), quote(u) FROM reals WHERE id = 1']);
        const undone = await engine.invoke('undoHistoryEntry', [id]);
        const afterUndo = await classOf();
        const redone = await engine.invoke('redoHistoryEntry', [id]);
        const afterRedo = await classOf();
        const undoneAgain = await engine.invoke('undoHistoryEntry', [id]);
        const final = await classOf();
        return { content: { success: true, data: [undone, afterUndo, redone, afterRedo, undoneAgain, final].map(answerOf) } };
    }],
    // Deleted and restored by the delete's engine-history handle, as the page does.
    ['row-delete-undo-of-a-whole-real', async (engine) => {
        const deleted = await engine.invoke('deleteRows', rowDeleteArgs('reals', [2]));
        const restored = await engine.invoke('undoHistoryEntry', [deleted.content?.data?.history?.id]);
        const after = await engine.invoke('runQuery', ['SELECT id, typeof(u), quote(u) FROM reals ORDER BY id']);
        return { content: { success: true, data: [answerOf(deleted), answerOf(restored), answerOf(after)] } };
    }],
    ['insertRowWithHistory-integer-named-key', async (engine) => {
        const reply = await engine.invoke('insertRowWithHistory', ['keyed', { 1: 11, b: 'bb', 2: 'cc' }]);
        // The identity is compared by the key it names, not by its spelling:
        // see the known divergence checked below.
        const data = reply.content?.data;
        if (!data?.rowId) return reply;
        // The entry's bytes count the identity as each engine spells it,
        // which is the known divergence below (REAL on the native engine):
        // compared without them.
        const { bytes: _bytes, ...history } = data.history ?? {};
        return { content: { success: true, data: { ...data, rowId: identityKey(data.rowId), history } } };
    }],
    // The fork's rows are objects, whose integer-like keys enumerate first:
    // the console showed b's value under "2" and "2"'s under b.
    ['runConsole-integer-like-column-names', 'runConsole', ['SELECT "1", b, "2" FROM keyed ORDER BY "1"']],
    ['runConsole-select-star-integer-like-names', 'runConsole', ['SELECT * FROM keyed ORDER BY "1"']],
    ['runQuery-integer-like-column-names', 'runQuery', ['SELECT b, "2", "1" FROM keyed ORDER BY "1"']],
    ['fetchTableData-integer-like-column-names', 'fetchTableData', ['keyed', { limit: 10, offset: 0 }]],
    // An insert's image is kept in the engine; its undo and redo by the
    // handle must leave the same classes on both engines.
    ['insert-undo-and-redo-keeps-the-classes', async (engine) => {
        const inserted = await engine.invoke('insertRowWithHistory', ['cells', { id: 8, untyped: 29, label: 2.5, amount: 9, whole: 3000000000 }]);
        const id = inserted.content?.data?.history?.id;
        if (!id) return inserted;
        const row8 = () => engine.invoke('runQuery', [CELL_CLASSES.replace('ORDER BY id', 'WHERE id = 8')]);
        const undone = await engine.invoke('undoHistoryEntry', [id]);
        const afterUndo = await row8();
        const redone = await engine.invoke('redoHistoryEntry', [id]);
        const afterRedo = await row8();
        return { content: { success: true, data: [inserted, undone, afterUndo, redone, afterRedo].map(answerOf) } };
    }],
    ['stored-cell-classes', 'runQuery', [CELL_CLASSES]],
    ['stored-keyed-classes', 'runQuery', [KEYED_CLASSES]]
];

/**
 * @param {{binary: string, scratch: string, note: (ok: boolean, label: string, detail?: string) => void}} context
 * @returns {Promise<number>} checks run
 */
export async function runStorageLockstepCase({ binary, scratch, note }) {
    let checks = 0;
    const check = (ok, label, detail) => { note(ok, label, detail); checks += 1; };
    const dbPath = path.join(scratch, 'storage-lockstep.sqlite');
    fs.rmSync(dbPath, { force: true });
    const seed = new DatabaseSync(dbPath);
    seed.exec(FIXTURE_SQL);
    seed.close();

    const wasm = await startWasmWorker(new Uint8Array(fs.readFileSync(dbPath)));
    const native = startSidecar(binary, dbPath, 'rw');
    try {
        const init = await native.invoke('initializeDatabase', [path.basename(dbPath), {
            path: dbPath, readOnlyMode: false, queryTimeout: 30000
        }]);
        check(init.content?.success === true, 'lockstep/native-opens', JSON.stringify(init.content));
        for (const [label, method, payload] of STEPS) {
            const run = (engine) => (typeof method === 'function'
                ? method(engine)
                : engine.invoke(method, payload));
            const expected = comparable(answerOf(await run(wasm)));
            const actual = comparable(answerOf(await run(native)));
            check(actual === expected, `lockstep/${label}`,
                actual === expected ? '' : `WebAssembly ${expected} != native ${actual}`);
        }
        // KNOWN DIVERGENCE, not fixed here. The worker mints a WITHOUT ROWID
        // identity from a RETURNING row read with useBigInt, and
        // encodePrimaryKeyValue (src/core/row-identity.ts) records a BigInt as
        // INTEGER and a Number as REAL. Under useBigInt sql.js gives a BigInt
        // for each INTEGER; the fork hands the shim row objects whose
        // INTEGERs below 2^53 are plain Numbers, indistinguishable from REALs,
        // so the native identity classes the key REAL. Both identities select
        // the same row (SQLite compares 11 and 11.0 equal) and edits, deletes
        // and undo through the native one work; the fix needs the runtime to
        // report storage classes or the projection to carry typeof().
        const nativeKeyed = await native.invoke('insertRowWithHistory', ['keyed', { 1: 12, b: 'b2', 2: 'c2' }]);
        const wasmKeyed = await wasm.invoke('insertRowWithHistory', ['keyed', { 1: 12, b: 'b2', 2: 'c2' }]);
        const nativeClasses = identityClasses(nativeKeyed.content?.data?.rowId);
        const wasmClasses = identityClasses(wasmKeyed.content?.data?.rowId);
        check(JSON.stringify(wasmClasses) === '["integer"]' && JSON.stringify(nativeClasses) === '["real"]',
            'lockstep/known-divergence/without-rowid-insert-identity-records-an-integer-key-as-real',
            `WebAssembly ${JSON.stringify(wasmClasses)}, native ${JSON.stringify(nativeClasses)}`);

        // Negative zero. SQLite 3.55 keeps one written to a column of INTEGER,
        // NUMERIC or REAL affinity as REAL -0.0 (vdbemem.c
        // sqlite3VdbeIntegerAffinity; a REAL column no longer stores it as the
        // integer 0); 3.54.1 stored INTEGER 0 there, and REAL 0.0 under REAL
        // affinity. The native runtime is 3.55.0 and sql.js 3.54.1. The app's
        // own writes store what 3.54.1 stored, on both engines: the page's batch
        // edit (engine-history.js editCells), updateCell, an added row and an
        // import (worker.js negativeZeroFold), as the number -0 and as text such
        // a column turns into one. Their undo and redo put the same back.
        // atan2(x, -1.0) is negative for -0.0 only.
        const signed = (c) => "typeof(" + c + ") || ' ' || CASE WHEN typeof(" + c + ") = 'real' AND " + c + ' = 0 AND atan2(' + c +
            ", -1.0) < 0 THEN '-0.0' ELSE quote(" + c + ') END';
        const zerosOf = (engine, id, columns = ['r', 'i', 'n']) => engine.invoke('runQuery', [
            'SELECT ' + columns.map(signed).join(" || ', ' || ") + ' FROM zeros WHERE id = ' + id
        ]).then((reply) => reply.content?.data?.[0]?.rows?.[0]?.[0] ?? JSON.stringify(reply.content));
        const AS_BEFORE = 'real 0.0, integer 0, integer 0';
        const UNTOUCHED = 'real 1.5, integer 7, integer 7';
        const zeroSteps = [
            ['batch-edit-of-the-number', async (engine) => {
                const edit = await engine.invoke('updateCellBatch', cellEditArgs('zeros', ['r', 'i', 'n'].map((column) => ({ rowId: 1, column, value: -0 }))));
                const id = edit.content?.data?.history?.id;
                const stored = await zerosOf(engine, 1);
                const undone = (await engine.invoke('undoHistoryEntry', [id])).content?.success === true && await zerosOf(engine, 1);
                const redone = (await engine.invoke('redoHistoryEntry', [id])).content?.success === true && await zerosOf(engine, 1);
                return [stored, undone, redone];
            }, [AS_BEFORE, UNTOUCHED, AS_BEFORE]],
            ['batch-edit-of-text-that-converts', async (engine) => {
                const edit = await engine.invoke('updateCellBatch', cellEditArgs('zeros', [
                    { rowId: 2, column: 'r', value: '-0.0' }, { rowId: 2, column: 'i', value: ' -0e0 ' }, { rowId: 2, column: 'n', value: '-1e-400' }
                ]));
                const id = edit.content?.data?.history?.id;
                const stored = await zerosOf(engine, 2);
                const undone = (await engine.invoke('undoHistoryEntry', [id])).content?.success === true && await zerosOf(engine, 2);
                const redone = (await engine.invoke('redoHistoryEntry', [id])).content?.success === true && await zerosOf(engine, 2);
                return [stored, undone, redone];
            }, [AS_BEFORE, UNTOUCHED, AS_BEFORE]],
            ['updateCell', async (engine) => {
                for (const [column, value] of [['r', -0], ['i', '-0.0'], ['n', '-.0']]) await engine.invoke('updateCell', ['zeros', 3, column, value]);
                return [await zerosOf(engine, 3)];
            }, [AS_BEFORE]],
            ['an-added-row', async (engine) => {
                const added = await engine.invoke('insertRowWithHistory', ['zeros', { id: 4, r: -0, i: '-0.0', n: -0 }]);
                const id = added.content?.data?.history?.id;
                const stored = await zerosOf(engine, 4);
                await engine.invoke('undoHistoryEntry', [id]);
                await engine.invoke('redoHistoryEntry', [id]);
                return [stored, await zerosOf(engine, 4)];
            }, [AS_BEFORE, AS_BEFORE]],
            ['an-import', async (engine) => {
                const target = await engine.invoke('getImportTarget', ['zeros']);
                await engine.invoke('importRows', ['zeros', [{ id: 5, r: '-0.0', i: -0, n: '-0e0' }], { expectedSchemaVersion: target.content?.data?.schemaVersion }]);
                return [await zerosOf(engine, 5)];
            }, [AS_BEFORE]],
            // A cell over the edit limit, replaced without reading it (each holds 12 bytes of text, the limit is 8).
            ['replaceOversizedCell', async (engine) => {
                const held = { storageClass: 'text', byteLength: 12 };
                const replies = [];
                for (const [column, value] of [['r', -0], ['i', '-0.0'], ['n', ' -0e0 ']]) {
                    replies.push((await engine.invoke('replaceOversizedCell', ['zeros', 8, column, value, held, 8])).content?.errorMessage ?? null);
                }
                return [await zerosOf(engine, 8), ...replies];
            }, [AS_BEFORE, null, null, null]],
            // A batch that carries a JSON merge is written a row at a time by the worker
            // (updateCellBatch's own path): its other cells store 0 as well, and the merge is applied.
            ['a-cell-beside-a-json-merge', async (engine) => {
                const edit = await engine.invoke('updateCellBatch', cellEditArgs('zeros', [
                    { rowId: 9, column: 'u', value: '{"b":2}', operation: 'json_patch' },
                    { rowId: 9, column: 'r', value: -0 }, { rowId: 9, column: 'i', value: '-0.0' }, { rowId: 9, column: 'n', value: -0 }
                ]));
                const merged = await engine.invoke('runQuery', ['SELECT u FROM zeros WHERE id = 9']);
                return [await zerosOf(engine, 9), merged.content?.data?.[0]?.rows?.[0]?.[0] ?? null, edit.content?.errorMessage ?? null];
            }, [AS_BEFORE, '{"a":1,"b":2}', null]],
            ['a-key-moved-to-it', async (engine) => {
                const page = await engine.invoke('fetchTableData', ['zerokeys', { columns: ['rowid', 'k', 'v'], limit: 10, offset: 0 }]);
                const rowId = page.content?.data?.rows?.[0]?.[0];
                await engine.invoke('updateCellBatch', cellEditArgs('zerokeys', [{ rowId, column: 'k', value: -0 }]));
                const key = await engine.invoke('runQuery', ['SELECT ' + signed('k') + ' FROM zerokeys']);
                return [key.content?.data?.[0]?.rows?.[0]?.[0] ?? JSON.stringify(key.content)];
            }, ['integer 0']],
            // Control: text other than a number, a negative number and a positive zero are stored as sent.
            ['control-other-values', async (engine) => {
                await engine.invoke('updateCellBatch', cellEditArgs('zeros', [
                    { rowId: 6, column: 'r', value: '-0.5' }, { rowId: 6, column: 'i', value: '-0.0x' }, { rowId: 6, column: 'n', value: '0.0' }
                ]));
                return [await zerosOf(engine, 6)];
            }, ["real -0.5, text '-0.0x', integer 0"]]
        ];
        // A STRICT table: SQLite 3.55 refuses a negative zero in an INTEGER column
        // ("cannot store REAL value in INTEGER column"), where 3.54.1 stored 0; an
        // ANY column there has no affinity and keeps what was sent, text included.
        const strictOf = (engine, id) => engine.invoke('runQuery', [
            'SELECT ' + ['i', 'r'].map(signed).join(" || ', ' || ") + ' FROM strictzeros WHERE id = ' + id
        ]).then((reply) => reply.content?.data?.[0]?.rows?.[0]?.[0] ?? JSON.stringify(reply.content));
        zeroSteps.push(
            ['a-strict-table/batch-edit', async (engine) => {
                const edit = await engine.invoke('updateCellBatch', cellEditArgs('strictzeros', [
                    { rowId: 1, column: 'i', value: -0 }, { rowId: 1, column: 'r', value: -0 },
                    { rowId: 2, column: 'i', value: '-0.0' }, { rowId: 2, column: 'r', value: ' -0e0 ' }
                ]));
                const id = edit.content?.data?.history?.id;
                const stored = [await strictOf(engine, 1), await strictOf(engine, 2)];
                const undone = (await engine.invoke('undoHistoryEntry', [id])).content?.success === true && await strictOf(engine, 2);
                const redone = (await engine.invoke('redoHistoryEntry', [id])).content?.success === true && await strictOf(engine, 2);
                return [...stored, undone, redone, edit.content?.errorMessage ?? null];
            }, ['integer 0, real 0.0', 'integer 0, real 0.0', 'integer 7, real 1.5', 'integer 0, real 0.0', null]],
            ['a-strict-table/updateCell-an-added-row-and-an-import', async (engine) => {
                await engine.invoke('updateCell', ['strictzeros', 3, 'i', '-0.0']);
                await engine.invoke('updateCell', ['strictzeros', 3, 'r', -0]);
                await engine.invoke('insertRowWithHistory', ['strictzeros', { id: 4, i: -0, r: '-0.0' }]);
                const target = await engine.invoke('getImportTarget', ['strictzeros']);
                await engine.invoke('importRows', ['strictzeros', [{ id: 5, i: '-0.00', r: -0 }], { expectedSchemaVersion: target.content?.data?.schemaVersion }]);
                return [await strictOf(engine, 3), await strictOf(engine, 4), await strictOf(engine, 5)];
            }, ['integer 0, real 0.0', 'integer 0, real 0.0', 'integer 0, real 0.0']]
        );
        for (const [label, run, expected] of zeroSteps) {
            const fromWasm = JSON.stringify(await run(wasm));
            const fromNative = JSON.stringify(await run(native));
            check(fromNative === JSON.stringify(expected) && fromWasm === fromNative, 'lockstep/negative-zero/' + label,
                'expected ' + JSON.stringify(expected) + '; WebAssembly ' + fromWasm + '; native ' + fromNative);
        }
        // Not the app's to decide, so each engine keeps what it stored before: a
        // column of no affinity and a TEXT column (the number -0 binds REAL -0.0
        // natively and INTEGER 0 on sql.js, as it did), and a statement the
        // console runs, which is SQLite's own to read (3.55.0 and 3.54.1 differ).
        const untyped = async (engine) => {
            await engine.invoke('updateCellBatch', cellEditArgs('zeros', [{ rowId: 7, column: 'u', value: -0 }, { rowId: 7, column: 't', value: '-0.0' }]));
            return zerosOf(engine, 7, ['u', 't']);
        };
        const [wasmUntyped, nativeUntyped] = [await untyped(wasm), await untyped(native)];
        check(wasmUntyped === "integer 0, text '-0.0'" && nativeUntyped === "real -0.0, text '-0.0'",
            'lockstep/negative-zero/a-column-without-numeric-affinity-keeps-what-was-sent', 'WebAssembly ' + wasmUntyped + '; native ' + nativeUntyped);
        // The column is named in another case on purpose: it is the same column to SQLite.
        const strictAny = async (engine) => {
            await engine.invoke('updateCellBatch', cellEditArgs('strictzeros', [{ rowId: 1, column: 'A', value: -0 }, { rowId: 2, column: 'A', value: '-0.0' }]));
            await engine.invoke('updateCell', ['strictzeros', 3, 'A', '-0.0']);
            const stored = await engine.invoke('runQuery', ['SELECT group_concat(' + signed('a') + ", '; ') FROM (SELECT a FROM strictzeros WHERE id <= 3 ORDER BY id)"]);
            return stored.content?.data?.[0]?.rows?.[0]?.[0] ?? JSON.stringify(stored.content);
        };
        const [wasmAny, nativeAny] = [await strictAny(wasm), await strictAny(native)];
        check(wasmAny === "integer 0; text '-0.0'; text '-0.0'" && nativeAny === "real -0.0; text '-0.0'; text '-0.0'",
            'lockstep/negative-zero/a-strict-tables-any-column-keeps-what-was-sent', 'WebAssembly ' + wasmAny + '; native ' + nativeAny);
        // The same text through the batch edit, which asks SQLite of the staged
        // values, and through updateCell, an added row and an import, which tell
        // it from the value: every route stores the same, on both engines, in a
        // NUMERIC and a REAL column. Text SQLite reads as a negative zero (up to
        // its first NUL, with the spaces it skips), text that is a number away
        // from zero, and text that is no number (a no-break space is no space).
        const ZERO_TEXTS = ['-0.0', ' -0.0 ', '-0', '-0e0', '-.0', '-0.', '-00.000e+12', '-0.0\n', '\t\v\f\r-0.0', '-1e-400', '-2.4e-324',
            '-0.0\u0000x', '-0.0\u0000'];
        const OTHER_TEXTS = ['-2.5e-324', '-4.9e-324', '-1e-300', '-5', '-0.5', '-12.50', '0.0', '+0.0', '-0.0abc', '-', '-.', '-e5', '- 0.0', '--0.0',
            '-0x0', '-0.0e', '-0.0e+', '\u00a0-0.0', '-0.0\u00a0', '\u22120.0', '-0,0', '-1,234.50', '2026-12-09', '-Inf', 'abc', ''];
        const texts = [...ZERO_TEXTS, ...OTHER_TEXTS];
        const routes = {
            'batch edit': async (engine, base) => {
                await engine.invoke('insertRowWithHistory', ['zerotexts', Object.fromEntries([['id', base], ['n', 1], ['r', 1]])]);
                for (let k = 1; k < texts.length; k++) await engine.invoke('insertRowWithHistory', ['zerotexts', { id: base + k, n: 1, r: 1 }]);
                await engine.invoke('updateCellBatch', cellEditArgs('zerotexts', texts.flatMap((value, k) => ['n', 'r'].map((column) => ({ rowId: base + k, column, value })))));
            },
            updateCell: async (engine, base) => {
                for (let k = 0; k < texts.length; k++) {
                    await engine.invoke('insertRowWithHistory', ['zerotexts', { id: base + k, n: 1, r: 1 }]);
                    for (const column of ['n', 'r']) await engine.invoke('updateCell', ['zerotexts', base + k, column, texts[k]]);
                }
            },
            'an added row': async (engine, base) => {
                for (let k = 0; k < texts.length; k++) await engine.invoke('insertRowWithHistory', ['zerotexts', { id: base + k, n: texts[k], r: texts[k] }]);
            },
            'an import': async (engine, base) => {
                const target = await engine.invoke('getImportTarget', ['zerotexts']);
                await engine.invoke('importRows', ['zerotexts', texts.map((value, k) => ({ id: base + k, n: value, r: value })), { expectedSchemaVersion: target.content?.data?.schemaVersion }]);
            }
        };
        const storedTexts = async (engine, base) => {
            const reply = await engine.invoke('runQuery', ['SELECT ' + signed('n') + " || ' | ' || " + signed('r') +
                " || CASE WHEN typeof(n) = 'text' THEN ' ' || hex(n) ELSE '' END FROM zerotexts WHERE id >= " + base + ' AND id < ' + (base + 1000) + ' ORDER BY id']);
            return (reply.content?.data?.[0]?.rows ?? []).map((row) => row[0]);
        };
        const byRoute = {};
        let base = 1000;
        for (const [route, run] of Object.entries(routes)) {
            for (const [name, engine] of [['WebAssembly', wasm], ['native', native]]) {
                await run(engine, base);
                byRoute[route + ' on ' + name] = await storedTexts(engine, base);
            }
            base += 1000;
        }
        const reference = byRoute['batch edit on native'] ?? [];
        const disagreeing = Object.entries(byRoute).flatMap(([route, stored]) => texts.flatMap((value, k) => (stored[k] === reference[k] ? []
            : [JSON.stringify(value) + ' by ' + route + ': ' + stored[k] + ', by the batch edit on native: ' + reference[k]])));
        const notZero = ZERO_TEXTS.flatMap((value, k) => (reference[k] === 'integer 0 | real 0.0' ? [] : [JSON.stringify(value) + ': ' + reference[k]]));
        const folded = OTHER_TEXTS.flatMap((value, k) => {
            const stored = reference[ZERO_TEXTS.length + k];
            const kept = stored !== undefined && (stored.startsWith('text ') || !/^(integer 0|real -?0\.0) \|/.test(stored) || /^[ +]*0/.test(value));
            return kept ? [] : [JSON.stringify(value) + ': ' + stored];
        });
        check(reference.length === texts.length && disagreeing.length === 0 && notZero.length === 0 && folded.length === 0,
            'lockstep/negative-zero/every-route-stores-the-same-for-the-same-text',
            JSON.stringify({ texts: texts.length, disagreeing: disagreeing.slice(0, 6), notZero, folded }));
        const consoled = async (engine) => {
            await engine.invoke('runConsole', ['UPDATE zeros SET r = -0.0, i = -0.0, n = -0.0 WHERE id = 7', {}]);
            return zerosOf(engine, 7);
        };
        const [wasmConsole, nativeConsole] = [await consoled(wasm), await consoled(native)];
        check(wasmConsole === AS_BEFORE && nativeConsole === 'real -0.0, real -0.0, real -0.0',
            'lockstep/known-divergence/a-console-statement-stores-negative-zero-as-its-sqlite-does',
            'WebAssembly ' + wasmConsole + '; native ' + nativeConsole);
        // SQLite 3.55 reads the text 'Inf' as a number where an expression asks for
        // one (util.c sqlite3AtoF); 3.54.1 read 0. A column's affinity keeps the
        // text on both (vdbe.c applyNumericAffinity).
        const infinity = async (engine) => {
            await engine.invoke('updateCellBatch', cellEditArgs('zeros', [{ rowId: 7, column: 'n', value: '-inf' }]));
            const reply = await engine.invoke('runQuery', ["SELECT quote(CAST('Inf' AS REAL)) || ', ' || quote('-inf' + 0) || ', ' || typeof(n) FROM zeros WHERE id = 7"]);
            return reply.content?.data?.[0]?.rows?.[0]?.[0] ?? JSON.stringify(reply.content);
        };
        const [wasmInfinity, nativeInfinity] = [await infinity(wasm), await infinity(native)];
        check(wasmInfinity === '0.0, 0, text' && nativeInfinity === '9.0e+999, -9.0e+999, text',
            'lockstep/known-divergence/the-text-inf-is-a-number-to-an-expression-on-the-native-engine',
            'WebAssembly ' + wasmInfinity + '; native ' + nativeInfinity);
        // A JSON merge stores what json_patch computes, on each engine: a patch that is
        // the bare number -0.0 leaves SQLite 3.55 a REAL -0.0 in a NUMERIC column and
        // 3.54.1 an INTEGER 0. The patch is not the value, and is bound as it was sent.
        const mergedZero = async (engine) => {
            await engine.invoke('updateCellBatch', cellEditArgs('zeros', [{ rowId: 10, column: 'n', value: '-0.0', operation: 'json_patch' }]));
            return zerosOf(engine, 10, ['n']);
        };
        const [wasmMerged, nativeMerged] = [await mergedZero(wasm), await mergedZero(native)];
        check(wasmMerged === 'integer 0' && nativeMerged === 'real -0.0',
            'lockstep/known-divergence/a-json-merge-stores-what-json-patch-computes', 'WebAssembly ' + wasmMerged + '; native ' + nativeMerged);

        native.endStdin();
        check(await native.untilExit() === 0, 'lockstep/native-clean-shutdown');
    } finally {
        if (native.exitCode === null) native.child.kill('SIGKILL');
        const stderrText = native.stderr.trim();
        if (stderrText) console.log(`[sidecar lockstep stderr]\n${stderrText}\n`);
    }
    return checks;
}
