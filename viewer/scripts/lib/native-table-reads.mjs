/**
 * The grid's table reads (tests/unit/helpers/table-read-cases.mjs), through the
 * built sidecar bundle in the real binary, each case on its own file. The unit
 * suite runs the same cases on WebAssembly (table_reads.test.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startSidecar } from './native-sidecar-lane.mjs';
import { TABLE_READ_CASES, TABLE_READ_SCHEMA } from '../../tests/unit/helpers/table-read-cases.mjs';
import { readPackedPage } from '../../core/native/native-page.js';
import { parsePackedPagePayload } from '../../core/native/packed-page-frame.js';
import { withGridPageRows } from '../../src/core/grid-page-columns.ts';

export async function runTableReadCases({ binary, scratch, note }) {
    let checks = 0;
    const directory = path.join(scratch, 'table-reads');
    fs.mkdirSync(directory, { recursive: true });
    for (const [index, kase] of TABLE_READ_CASES.entries()) {
        const dbPath = path.join(directory, `case-${index}.sqlite`);
        fs.rmSync(dbPath, { force: true });
        const seed = new DatabaseSync(dbPath);
        seed.exec(kase.schema ?? TABLE_READ_SCHEMA);
        seed.close();
        const session = startSidecar(binary, dbPath, 'rw');
        const invoke = async (method, ...payload) => {
            const reply = await session.invoke(method, payload, 60000);
            if (reply.packed) {
                const page = readPackedPage(reply.packed, parsePackedPagePayload(reply.packed));
                // Declined, as the page declines it (native-page.js): asked for again as rows.
                return page ? withGridPageRows(page) : invoke(method, payload[0], { ...payload[1], pageTransport: undefined });
            }
            if (!reply.content?.success) throw new Error(reply.content?.errorMessage ?? JSON.stringify(reply.content?.error));
            return reply.content.data;
        };
        let failure = '';
        try {
            await invoke('initializeDatabase', path.basename(dbPath), { path: dbPath, readOnlyMode: false, queryTimeout: 60000 });
            await kase.run({ invoke, transports: [undefined, 'packed'], page: (table, options) => invoke('fetchTableData', table, options) });
        } catch (error) {
            failure = String(error?.message ?? error).slice(0, 600);
        } finally {
            session.endStdin();
            await session.untilExit();
        }
        note(failure === '', `table-reads/${kase.name}`, failure);
        checks++;
    }
    return checks;
}
