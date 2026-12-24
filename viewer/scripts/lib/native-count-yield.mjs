/**
 * A row count that gives way to the next request (tests/unit/helpers/count-yield-cases.mjs),
 * through the real desktop-host.js over the built sidecar bundle in the real
 * binary, each case on its own file. The unit suite runs the same cases on
 * WebAssembly (count_yield.test.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createDesktopHost } from '../../core/ui/modules/desktop-host.js';
import { COUNT_YIELD_CASES, COUNT_YIELD_SCHEMA } from '../../tests/unit/helpers/count-yield-cases.mjs';
import { makeLaneBridge, scratchWorker } from './native-large-value-lane.mjs';

export async function runCountYieldCases({ binary, scratch, note }) {
    let checks = 0;
    for (const [index, { name, run }] of COUNT_YIELD_CASES.entries()) {
        const seed = (name) => {
            const seeded = path.join(scratch, `count-yield-${index}${name}.sqlite`);
            fs.rmSync(seeded, { force: true });
            const db = new DatabaseSync(seeded);
            db.exec(COUNT_YIELD_SCHEMA);
            return { dbPath: seeded, db };
        };
        const { dbPath, db: other } = seed('');
        let asked = 0;
        const waiting = [];
        const intercept = (json, forward) => {
            if (JSON.parse(json)?.content?.targetMethod === 'fetchTableCount') {
                asked += 1;
                for (const wait of waiting.splice(0)) wait();
            }
            return forward();
        };
        // No count here ends by the query timeout.
        const { bridge, sidecars } = makeLaneBridge(binary, { maxUndoMemory: 50 * 1024 * 1024, intercept, queryTimeout: 120000 });
        const host = createDesktopHost({ bridge, createWorker: scratchWorker, confirmAction: async () => true });
        let failure = '';
        let timer;
        try {
            await host.start();
            host.setWebviewMethods(new Proxy({}, { get: () => async () => ({ success: true }) }));
            await host.openFromShellPath(dbPath);
            await Promise.race([
                run({
                    host,
                    other,
                    openOther() {
                        const second = seed('-second');
                        second.db.close();
                        return host.openFromShellPath(second.dbPath);
                    },
                    asked: () => asked,
                    async untilAsked(count) { while (asked < count) await new Promise((resolve) => { waiting.push(resolve); }); },
                    disk: async (sql) => Object.values(other.prepare(sql).get())[0]
                }),
                new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('no answer within 60 s')), 60000); })
            ]);
        } catch (error) {
            failure = String(error?.message ?? error).slice(0, 600);
        } finally {
            clearTimeout(timer);
            for (const [dbId, sidecar] of [...sidecars]) {
                sidecars.delete(dbId);
                await sidecar.close();
            }
            other.close();
        }
        note(failure === '', `count-yield/${name}`, failure);
        checks++;
    }
    return checks;
}
