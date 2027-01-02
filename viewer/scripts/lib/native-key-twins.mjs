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

/** The changes the desktop host opens its session transaction for. */
const SESSION_CHANGES = new Set(['updateCellBatch', 'deleteRows', 'updateCell', 'replaceOversizedCell', 'undoHistoryEntry', 'redoHistoryEntry', 'insertRowWithHistory', 'importRows']);

export async function runKeyTwinCases({ binary, scratch, note }) {
    let checks = 0;
    const directory = path.join(scratch, 'key-twins');
    fs.mkdirSync(directory, { recursive: true });
    // Each case twice: as it comes, and with the page's word before every write
    // by key (worker.js startKeyOrderRead), which must end exactly the same.
    for (const intent of [false, true]) for (const [index, kase] of KEY_TWIN_CASES.entries()) {
        const dbPath = path.join(directory, 'case-' + index + '.sqlite');
        fs.rmSync(dbPath, { force: true });
        // The crafted cases rewrite sqlite_schema under writable_schema, which
        // node:sqlite's defensive default (Node 24.20 on) refuses.
        const seed = new DatabaseSync(dbPath, { defensive: false });
        seed.exec(kase.schema);
        seed.close();
        const session = startSidecar(binary, dbPath, 'rw');
        const call = async (method, ...payload) => {
            const reply = await session.invoke(method, payload, 60000);
            if (!reply.content?.success) throw new Error(reply.content?.errorMessage ?? JSON.stringify(reply.content?.error));
            if (method === 'runConsole' && reply.content.data?.rolledBackBy === 'error') {
                // As in the host, finish recovery before the next request.
                // Here the console wrote first, so none of the edits can return.
                const back = await call('restoreUnsavedChanges');
                if (back.state !== 'restored' || back.restored !== 0 || back.stoppedBy !== 'console' || back.open !== false) {
                    throw new Error('After the console rollback: ' + JSON.stringify(back));
                }
            }
            return reply.content.data;
        };
        // Told ahead, the session opens as the desktop host opens it
        // (desktop-host.js ensureSessionTxn): a deferred BEGIN right before a
        // change, after the page's word, adopting a transaction already open.
        // Opened up front, every word would come inside a transaction that
        // holds no work yet, where no read between requests starts.
        const invoke = async (method, ...payload) => {
            if (intent && SESSION_CHANGES.has(method)) {
                try {
                    await call('runQuery', 'BEGIN');
                } catch (error) {
                    if (!/within a transaction/.test(String(error?.message))) throw error;
                }
            }
            return call(method, ...payload);
        };
        let failure = '';
        try {
            await invoke('initializeDatabase', path.basename(dbPath), { path: dbPath, readOnlyMode: false, queryTimeout: 60000 });
            if (!intent) await invoke('runQuery', 'BEGIN');
            const outside = (sql) => {
                const other = new DatabaseSync(dbPath, { defensive: false });
                try {
                    other.exec('PRAGMA busy_timeout = 5000');
                    other.exec(sql);
                } finally {
                    other.close();
                }
            };
            await runKeyTwinCase(invoke, kase, { encodeCellEdits, encodeRowIds, encodePrimaryKeyRecordId, outside, intent });
        } catch (error) {
            failure = String(error?.message ?? error).slice(0, 600);
        } finally {
            session.endStdin();
            await session.untilExit();
        }
        note(failure === '', 'key-twins/' + (intent ? 'told ahead/' : '') + kase.name, failure);
        checks++;
    }
    return checks;
}
