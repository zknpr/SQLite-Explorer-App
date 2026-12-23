/**
 * Text keeps every character on its way in and out
 * (tests/unit/helpers/text-fidelity-cases.mjs), through the COMMITTED sidecar
 * bundle in the real binary, in an open session transaction, as the desktop
 * host runs edits. The unit suite runs the same cases on WebAssembly
 * (text_fidelity.test.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startSidecar } from './native-sidecar-lane.mjs';
import { TEXT_FIDELITY_SCHEMA, runTextFidelity } from '../../tests/unit/helpers/text-fidelity-cases.mjs';

// Printed with every character outside ASCII escaped, so a missing one shows.
const shown = (value) => JSON.stringify(value).replace(/[\u007f-\uffff]/g, (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));

export async function runTextFidelityCases({ binary, scratch, note }) {
    let checks = 0;
    const check = (name, got, want) => {
        const same = shown(got) === shown(want);
        note(same, 'text-fidelity/' + name, same ? '' : shown(got).slice(0, 600) + ' instead of ' + shown(want).slice(0, 600));
        checks++;
    };
    const dbPath = path.join(scratch, 'text-fidelity.sqlite');
    fs.rmSync(dbPath, { force: true });
    const seed = new DatabaseSync(dbPath);
    seed.exec(TEXT_FIDELITY_SCHEMA);
    seed.close();
    const session = startSidecar(binary, dbPath, 'rw');
    const invoke = async (method, ...payload) => {
        const reply = await session.invoke(method, payload, 60000);
        if (!reply.content?.success) throw new Error(method + ': ' + (reply.content?.errorMessage ?? JSON.stringify(reply.content?.error)));
        return reply.content.data;
    };
    try {
        await invoke('initializeDatabase', path.basename(dbPath), { path: dbPath, readOnlyMode: false, queryTimeout: 60000 });
        await invoke('runQuery', 'BEGIN');
        await runTextFidelity(invoke, check);
    } catch (error) {
        note(false, 'text-fidelity/ran to its end', String(error?.stack ?? error).slice(0, 800));
        checks++;
    } finally {
        session.endStdin();
        const exit = await session.untilExit();
        note(exit === 0, 'text-fidelity/clean-shutdown', exit === 0 ? '' : `exit ${exit}: ${session.stderr.slice(-300)}`);
        checks++;
    }
    return checks;
}
