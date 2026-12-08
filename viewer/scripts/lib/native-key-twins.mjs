/**
 * Primary-key writes on WITHOUT ROWID tables whose key b-tree a crafted file
 * left out of order (tests/unit/helpers/key-twin-cases.mjs), through the
 * COMMITTED sidecar bundle in the real binary, each case on its own file in an
 * open session transaction, as the desktop host runs edits. The unit suite runs
 * the same cases on WebAssembly (key_twin_writes.test.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startSidecar } from './native-sidecar-lane.mjs';
import { KEY_TWIN_CASES, runKeyTwinCase } from '../../tests/unit/helpers/key-twin-cases.mjs';
import { encodeCellEdits, encodeRowIds } from '../../src/core/history-codec.ts';
import { encodePrimaryKeyRecordId } from '../../src/core/row-identity.ts';

export async function runKeyTwinCases({ binary, scratch, note }) {
    let checks = 0;
    const directory = path.join(scratch, 'key-twins');
    fs.mkdirSync(directory, { recursive: true });
    for (const [index, kase] of KEY_TWIN_CASES.entries()) {
        const dbPath = path.join(directory, 'case-' + index + '.sqlite');
        fs.rmSync(dbPath, { force: true });
        // The crafted cases rewrite sqlite_schema under writable_schema, which
        // node:sqlite's defensive default (Node 24.20 on) refuses.
        const seed = new DatabaseSync(dbPath, { defensive: false });
        seed.exec(kase.schema);
        seed.close();
        const session = startSidecar(binary, dbPath, 'rw');
        const invoke = async (method, ...payload) => {
            const reply = await session.invoke(method, payload, 60000);
            if (!reply.content?.success) throw new Error(reply.content?.errorMessage ?? JSON.stringify(reply.content?.error));
            return reply.content.data;
        };
        let failure = '';
        try {
            await invoke('initializeDatabase', path.basename(dbPath), { path: dbPath, readOnlyMode: false, queryTimeout: 60000 });
            await invoke('runQuery', 'BEGIN');
            await runKeyTwinCase(invoke, kase, { encodeCellEdits, encodeRowIds, encodePrimaryKeyRecordId });
        } catch (error) {
            failure = String(error?.message ?? error).slice(0, 600);
        } finally {
            session.endStdin();
            await session.untilExit();
        }
        note(failure === '', 'key-twins/' + kase.name, failure);
        checks++;
    }
    return checks;
}
