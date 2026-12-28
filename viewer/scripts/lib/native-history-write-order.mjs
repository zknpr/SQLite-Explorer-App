/**
 * The ordered write's units and their order on the native engine: every case
 * of tests/unit/helpers/history-write-order-cases.mjs through the COMMITTED
 * sidecar bundle in the real binary, each on its own file in an open session
 * transaction, against the traces frozen in
 * tests/unit/fixtures/history-write-order-expected.json ("native" overrides
 * the cases whose native trace differs). The unit suite runs the same cases on
 * WebAssembly (engine_history_write_order.test.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { LOADER_PATH, startSidecar } from './native-sidecar-lane.mjs';
import { LATER_INDEX_SCHEMA, UPDATE_PROBE, WRITE_ORDER_CASES, runLaterIndexCases, runWriteOrderCase, withoutTriggerPrograms } from '../../tests/unit/helpers/history-write-order-cases.mjs';
import { encodeCellEdits } from '../../src/core/history-codec.ts';

const VIEWER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const expected = JSON.parse(fs.readFileSync(path.join(VIEWER, 'tests', 'unit', 'fixtures', 'history-write-order-expected.json'), 'utf8'));

/** Runs the shipped loader after making tjs:sqlite leave the trigger programs out of its answer to the worker's UPDATE probe. */
const lettingTriggersRun = `import { Database } from 'tjs:sqlite';
const prepare = Database.prototype.prepare;
Database.prototype.prepare = function (sql) {
    const statement = prepare.call(this, sql);
    if (${UPDATE_PROBE}.test(sql)) {
        const all = statement.all;
        statement.all = (...args) => (${withoutTriggerPrograms})(all.apply(statement, args), (row) => row.opcode);
    }
    return statement;
};
await import(${JSON.stringify(pathToFileURL(LOADER_PATH).href)});
`;

/** `start` and `compared`: startSidecar, or a session that sends the changes otherwise, and what of a trace is compared then (native-idle-lock.mjs). */
export async function runHistoryWriteOrderCase({ binary, scratch, note, start = startSidecar, compared = (trace) => trace }) {
    let checks = 0;
    const directory = path.join(scratch, 'history-write-order');
    fs.mkdirSync(directory, { recursive: true });
    const script = path.join(directory, 'letting-triggers-run.mjs');
    fs.writeFileSync(script, lettingTriggersRun);
    note(WRITE_ORDER_CASES.length === expected.cases, 'history-write-order/holds-every-case', WRITE_ORDER_CASES.length + ' cases, fixture ' + expected.cases);
    checks++;
    /** What run(invoke) answers on a fresh file of `schema`, or the error that ended it. */
    const onItsOwnFile = async (name, schema, options, run) => {
        const dbPath = path.join(directory, name + '.sqlite');
        fs.rmSync(dbPath, { force: true });
        const seed = new DatabaseSync(dbPath);
        seed.exec(schema);
        seed.close();
        const session = start(binary, dbPath, 'rw', options);
        const invoke = async (method, ...payload) => {
            const reply = await session.invoke(method, payload, 120000);
            if (!reply.content?.success) throw new Error(reply.content?.errorMessage ?? JSON.stringify(reply.content?.error));
            return reply.content.data;
        };
        try {
            await invoke('initializeDatabase', path.basename(dbPath), { path: dbPath, readOnlyMode: false, queryTimeout: 60000 });
            await invoke('runQuery', 'BEGIN');
            return await run(invoke);
        } catch (error) {
            return [['driver', String(error?.message ?? error).slice(0, 200)]];
        } finally {
            session.endStdin();
            await session.untilExit();
        }
    };
    const later = await onItsOwnFile('later-index', LATER_INDEX_SCHEMA, {}, (invoke) => runLaterIndexCases(invoke, encodeCellEdits, (name, got, want) => {
        note(got === want, 'history-write-order/a UNIQUE index made after the edit/' + name, got === want ? '' : String(got).slice(0, 200) + ' instead of ' + String(want).slice(0, 200));
        checks++;
    }));
    note(later === undefined, 'history-write-order/a UNIQUE index made after the edit/ran to its end', later ? JSON.stringify(later) : '');
    checks++;
    for (const [index, kase] of WRITE_ORDER_CASES.entries()) {
        const trace = await onItsOwnFile('case-' + index, kase.schema, { script }, (invoke) => runWriteOrderCase(invoke, kase, encodeCellEdits));
        const want = expected.native[kase.name] ?? expected.wasm[index].trace;
        const at = want.findIndex((step, i) => JSON.stringify(step) !== JSON.stringify(trace[i]));
        const same = JSON.stringify(compared(trace)) === JSON.stringify(compared(want));
        note(same, 'history-write-order/' + kase.name,
            same ? '' : 'step ' + at + ': expected ' + JSON.stringify(want[at])?.slice(0, 300) + ', got ' + JSON.stringify(trace[at])?.slice(0, 300));
        checks++;
    }
    return checks;
}
