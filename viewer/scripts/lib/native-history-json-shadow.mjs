/**
 * Engine history in a file that names its own objects json_each and jsonb_each
 * (tests/unit/helpers/history-json-shadow-cases.mjs), through the COMMITTED
 * sidecar bundle in the real binary, each case on its own file in an open
 * session transaction, as the desktop host runs edits. The unit suite runs the
 * same cases on WebAssembly (engine_history_json_shadow.test.ts); the FTS4 case
 * is WebAssembly's alone (the native engine has no FTS4).
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startSidecar } from './native-sidecar-lane.mjs';
import { JSON_SHADOW_BASE, JSON_SHADOW_CASES, runJsonShadowCase } from '../../tests/unit/helpers/history-json-shadow-cases.mjs';
import { encodeCellEdits, encodeRowIds } from '../../src/core/history-codec.ts';
import { encodePrimaryKeyRecordId } from '../../src/core/row-identity.ts';

export async function runHistoryJsonShadowCases({ binary, scratch, note }) {
    let checks = 0;
    const directory = path.join(scratch, 'history-json-shadow');
    fs.mkdirSync(directory, { recursive: true });
    for (const [index, kase] of JSON_SHADOW_CASES.entries()) {
        if (kase.engines && !kase.engines.includes('native')) continue;
        const dbPath = path.join(directory, 'case-' + index + '.sqlite');
        fs.rmSync(dbPath, { force: true });
        const seed = new DatabaseSync(dbPath);
        seed.exec(kase.shadow + ' ' + JSON_SHADOW_BASE);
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
            await runJsonShadowCase(invoke, kase, { encodeCellEdits, encodeRowIds, encodePrimaryKeyRecordId });
        } catch (error) {
            failure = String(error?.message ?? error).slice(0, 600);
        } finally {
            session.endStdin();
            await session.untilExit();
        }
        note(failure === '', 'history-json-shadow/' + kase.name, failure);
        checks++;
    }
    return checks;
}
