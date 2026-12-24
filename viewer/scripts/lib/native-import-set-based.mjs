/**
 * An import written by one statement against the same import a row at a time
 * (tests/unit/helpers/import-set-based-cases.mjs), through the COMMITTED
 * sidecar bundle in the real binary, each case on two files of its own, in an
 * open session transaction as the desktop host runs edits. The unit suite runs
 * the same cases on WebAssembly (import_set_based.test.ts), where it also
 * watches which statements run; here the last check shows the one statement
 * was used: 'now' is one moment for all rows of a statement.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startSidecar } from './native-sidecar-lane.mjs';
import { IMPORT_CASES, runImportCase } from '../../tests/unit/helpers/import-set-based-cases.mjs';
import { encodeImportRows } from '../../src/core/import-request.ts';

export async function runImportSetBasedCases({ binary, scratch, note }) {
    let checks = 0;
    let files = 0;
    const directory = path.join(scratch, 'import-set-based');
    fs.mkdirSync(directory, { recursive: true });
    const open = async (schema) => {
        const dbPath = path.join(directory, 'import-' + ++files + '.sqlite');
        fs.rmSync(dbPath, { force: true });
        const seed = new DatabaseSync(dbPath);
        seed.exec(schema);
        seed.close();
        const session = startSidecar(binary, dbPath, 'rw');
        const invoke = async (method, ...payload) => {
            const reply = await session.invoke(method, payload, 60000);
            if (!reply.content?.success) throw new Error(reply.content?.errorMessage ?? JSON.stringify(reply.content?.error));
            return reply.content.data;
        };
        const close = async () => {
            session.endStdin();
            await session.untilExit();
        };
        try {
            await invoke('initializeDatabase', path.basename(dbPath), { path: dbPath, readOnlyMode: false, queryTimeout: 60000 });
        } catch (error) {
            await close();
            throw error;
        }
        return { invoke, close };
    };
    for (const kase of IMPORT_CASES) {
        let failure = '';
        try {
            await runImportCase(open, kase, encodeImportRows);
        } catch (error) {
            failure = String(error?.message ?? error).slice(0, 1400);
        }
        note(failure === '', 'import-set-based/' + kase.name, failure);
        checks++;
    }

    const rows = Array.from({ length: 5000 }, (_, i) => ({ a: 'row ' + i }));
    const moments = async (payload) => {
        const { invoke, close } = await open("CREATE TABLE t (a, at DEFAULT (julianday('now')))");
        try {
            await invoke('runQuery', 'BEGIN');
            await invoke('importRows', 't', payload, {});
            return Number((await invoke('runQuery', 'SELECT count(DISTINCT at) FROM t'))[0].rows[0][0]);
        } finally {
            await close();
        }
    };
    const asRequest = await moments(encodeImportRows(rows));
    const byRow = await moments(rows);
    note(asRequest === 1 && byRow > 1, 'import-set-based/the request is written by one statement',
        `${asRequest} moment(s) as one request, ${byRow} a row at a time`);
    return checks + 1;
}
