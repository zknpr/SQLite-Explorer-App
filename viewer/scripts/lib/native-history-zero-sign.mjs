/**
 * The undo of an added row or an import over a REAL zero whose sign changed
 * outside history (tests/unit/helpers/history-zero-sign-cases.mjs), through the
 * COMMITTED sidecar bundle in the real binary, each case on its own file in an
 * open session transaction, as the desktop host runs edits. The unit suite runs
 * the same cases on WebAssembly (engine_history_zero_sign.test.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startSidecar } from './native-sidecar-lane.mjs';
import { ZERO_SIGN_CASES, runZeroSignCase } from '../../tests/unit/helpers/history-zero-sign-cases.mjs';

/** `start`: startSidecar, or a session that sends the changes otherwise (native-idle-lock.mjs). */
export async function runHistoryZeroSignCase({ binary, scratch, note, start = startSidecar }) {
    let checks = 0;
    const directory = path.join(scratch, 'history-zero-sign');
    fs.mkdirSync(directory, { recursive: true });
    for (const [index, kase] of ZERO_SIGN_CASES.entries()) {
        const dbPath = path.join(directory, 'case-' + index + '.sqlite');
        fs.rmSync(dbPath, { force: true });
        const seed = new DatabaseSync(dbPath);
        seed.exec(kase.schema);
        seed.close();
        const session = start(binary, dbPath, 'rw');
        const invoke = async (method, ...payload) => {
            const reply = await session.invoke(method, payload, 60000);
            if (!reply.content?.success) throw new Error(reply.content?.errorMessage ?? JSON.stringify(reply.content?.error));
            return reply.content.data;
        };
        let failure = '';
        try {
            await invoke('initializeDatabase', path.basename(dbPath), { path: dbPath, readOnlyMode: false, queryTimeout: 60000 });
            await invoke('runQuery', 'BEGIN');
            await runZeroSignCase(invoke, kase);
        } catch (error) {
            failure = String(error?.message ?? error).slice(0, 400);
        } finally {
            session.endStdin();
            await session.untilExit();
        }
        note(failure === '', 'history-zero-sign/' + kase.name, failure);
        checks++;
    }
    return checks;
}
