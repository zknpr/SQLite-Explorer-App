/**
 * The engine-side history oracle on the native engine: every case of
 * tests/unit/helpers/history-oracle-cases.mjs through the COMMITTED sidecar
 * bundle in the real binary, each on its own file, in an open session
 * transaction as the desktop host runs edits, traced step by step and
 * compared with the traces the worker gave before engine-side history
 * (479c706), frozen in tests/unit/fixtures/history-oracle-expected.json
 * ("native" overrides the cases whose native trace differs: an edit to -0
 * stores REAL -0.0 here and INTEGER 0 on WebAssembly). The unit suite runs
 * the same cases on WebAssembly (engine_history_oracle.test.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { startSidecar } from './native-sidecar-lane.mjs';
import { CASES, runCase, render } from '../../tests/unit/helpers/history-oracle-cases.mjs';
import { encodeCellEdits, encodeRowIds } from '../../src/core/history-codec.ts';

const VIEWER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const expected = JSON.parse(fs.readFileSync(path.join(VIEWER, 'tests', 'unit', 'fixtures', 'history-oracle-expected.json'), 'utf8'));

function nativeDriver(session) {
    const invoke = async (method, ...payload) => {
        const reply = await session.invoke(method, payload, 120000);
        if (!reply.content?.success) throw new Error(reply.content?.errorMessage ?? JSON.stringify(reply.content?.error));
        return reply.content.data;
    };
    const renderRows = (rows, summary) => (summary
        ? rows.map(row => Array.from(row, value => String(value)))
        : rows.map(row => {
            const cells = Array.from(row);
            const rendered = [];
            for (let i = 0; i < cells.length; i += 2) rendered.push(render(cells[i], cells[i + 1]));
            return rendered;
        }));
    return {
        async setup() { /* seeded into the file before the engine opened it */ },
        async identities(table, by) {
            const page = await invoke('fetchTableData', table, { columns: ['rowid', by], orderBy: by, limit: 100000, offset: 0 });
            return new Map(page.rows.map(row => [typeof row[1] === 'bigint' ? Number(row[1]) : row[1], row[0]]));
        },
        async edit(table, cells) {
            const answer = await invoke('updateCellBatch', table, encodeCellEdits(table, cells), null, null, null, null, null);
            return { history: answer.history.id };
        },
        async undo(handle) {
            if (handle.history) await invoke('undoHistoryEntry', handle.history);
            else await invoke('undoModification', handle);
        },
        async redo(handle) {
            if (handle.history) await invoke('redoHistoryEntry', handle.history);
            else await invoke('redoModification', handle);
        },
        async del(table, ids) {
            const answer = await invoke('deleteRows', table, encodeRowIds(ids), null);
            return { history: answer.history.id };
        },
        async sql(sql) { await invoke('runQuery', sql); },
        async read(sql, summary) { return renderRows((await invoke('runQuery', sql))[0]?.rows ?? [], summary); }
    };
}

/** `start`: startSidecar, or a session that sends the changes otherwise (native-idle-lock.mjs). */
export async function runHistoryOracleCase({ binary, scratch, note, start = startSidecar }) {
    let checks = 0;
    const directory = path.join(scratch, 'history-oracle');
    fs.mkdirSync(directory, { recursive: true });
    note(CASES.length === expected.cases, 'history-oracle/holds-every-case', CASES.length + ' cases, fixture ' + expected.cases);
    checks++;
    for (const [index, kase] of CASES.entries()) {
        const dbPath = path.join(directory, 'case-' + index + '.sqlite');
        fs.rmSync(dbPath, { force: true });
        // An encoding pragma takes only on a new file: the schema is seeded
        // before the engine opens it.
        const seed = new DatabaseSync(dbPath);
        seed.exec(kase.schema);
        seed.close();
        const session = start(binary, dbPath, 'rw');
        let trace;
        try {
            const opened = await session.invoke('initializeDatabase', [path.basename(dbPath), { path: dbPath, readOnlyMode: false, queryTimeout: 60000 }]);
            if (!opened.content?.success) throw new Error('open: ' + opened.content?.errorMessage);
            await session.invoke('runQuery', ['BEGIN']);
            trace = await runCase(nativeDriver(session), kase);
        } catch (error) {
            trace = [{ step: 'driver', outcome: 'error: ' + String(error?.message ?? error).slice(0, 200), rows: [] }];
        } finally {
            session.endStdin();
            await session.untilExit();
        }
        const want = expected.native[kase.name] ?? expected.wasm[index].trace;
        const same = JSON.stringify(trace) === JSON.stringify(want);
        let detail = '';
        if (!same) {
            const at = trace.findIndex((step, i) => JSON.stringify(step) !== JSON.stringify(want[i]));
            detail = 'step ' + at + ': expected ' + JSON.stringify(want[at]).slice(0, 300) + ', got ' + JSON.stringify(trace[at]).slice(0, 300);
        }
        note(same, 'history-oracle/' + kase.name, detail);
        checks++;
    }
    return checks;
}
