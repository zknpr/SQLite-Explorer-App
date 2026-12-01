/**
 * The shim's kept column-probe answers against the real sidecar
 * (core/native/sqljs-shim.js probeColumnNames): a statement asked again after
 * another process changed the schema, after a temp table shadowed its table,
 * after a schema_version write put the cookie back, and after a rollback put
 * it back before a different change reached the same number, answers with
 * the columns SQLite compiles it to now, rows and zero-row results alike.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startSidecar } from './native-sidecar-lane.mjs';

export async function runProbeAnswerCase(binary, scratch, note) {
    let checks = 0;
    const check = (ok, label, detail) => { note(ok, label, detail); checks++; };
    const dbPath = path.join(scratch, 'probe-answers.sqlite');
    fs.rmSync(dbPath, { force: true });
    const seed = new DatabaseSync(dbPath);
    seed.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO t (name) VALUES ('alpha');");
    seed.close();
    const session = startSidecar(binary, dbPath, 'rw');
    const headers = async (sql) => {
        const reply = await session.invoke('runConsole', [sql, {}]);
        return JSON.stringify(reply.content?.data?.results?.map((result) => result.headers) ?? reply.content);
    };
    try {
        await session.invoke('initializeDatabase', [path.basename(dbPath), { path: dbPath, readOnlyMode: false, queryTimeout: 30000 }]);
        const before = [await headers('SELECT * FROM t'), await headers('SELECT * FROM t WHERE 0')];
        check(before.join() === '[["id","name"]],[["id","name"]]', 'sidecar/probe-answers/as-opened', before.join(' '));
        // Another process changes the table between two identical statements.
        const other = new DatabaseSync(dbPath);
        other.exec('ALTER TABLE t ADD COLUMN extra');
        other.close();
        const altered = [await headers('SELECT * FROM t'), await headers('SELECT * FROM t WHERE 0')];
        check(altered.join() === '[["id","name","extra"]],[["id","name","extra"]]', 'sidecar/probe-answers/another-process-altered-the-table', altered.join(' '));
        // A temp table shadows it, and goes.
        await session.invoke('runConsole', ['CREATE TEMP TABLE t (z)', {}]);
        const shadowed = await headers('SELECT * FROM t WHERE 0');
        await session.invoke('runConsole', ['DROP TABLE temp.t', {}]);
        const back = await headers('SELECT * FROM t WHERE 0');
        check(shadowed === '[["z"]]' && back === '[["id","name","extra"]]', 'sidecar/probe-answers/a-temp-table-shadowed-it', `${shadowed} ${back}`);
        // A schema_version write puts back the cookie the kept answer was read under.
        const cookie = (await session.invoke('runQuery', ['PRAGMA schema_version'])).content?.data?.[0]?.rows?.[0]?.[0];
        await headers('SELECT * FROM t WHERE 0');
        await session.invoke('runConsole', ['ALTER TABLE t ADD COLUMN later', {}]);
        await session.invoke('runConsole', [`PRAGMA schema_version = ${cookie}`, {}]);
        const restored = await headers('SELECT * FROM t WHERE 0');
        check(restored === '[["id","name","extra","later"]]', 'sidecar/probe-answers/a-schema-version-write-put-the-cookie-back', `cookie ${cookie}: ${restored}`);
        // A change rolled back, and a different one that brings the cookie to
        // the same number.
        for (const [label, undo] of [['rollback', 'ROLLBACK'], ['rollback-to', 'ROLLBACK TO s']]) {
            await session.invoke('runConsole', [undo === 'ROLLBACK' ? 'BEGIN' : 'BEGIN; SAVEPOINT s', {}]);
            await session.invoke('runConsole', [`ALTER TABLE t ADD COLUMN rolled_${label.replace('-', '_')}`, {}]);
            const inside = await headers('SELECT * FROM t WHERE 0');
            await session.invoke('runConsole', [undo === 'ROLLBACK' ? undo : `${undo}; RELEASE s; COMMIT`, {}]);
            await session.invoke('runConsole', [`ALTER TABLE t ADD COLUMN kept_${label.replace('-', '_')}`, {}]);
            const after = await headers('SELECT * FROM t WHERE 0');
            check(inside.includes(`rolled_${label.replace('-', '_')}`) && after.includes(`kept_${label.replace('-', '_')}`) && !after.includes('rolled_'),
                `sidecar/probe-answers/a-${label}-put-the-cookie-back`, `${inside} then ${after}`);
        }
        session.endStdin();
        check(await session.untilExit() === 0, 'sidecar/probe-answers/clean-shutdown');
    } finally {
        if (session.exitCode === null) session.child.kill('SIGKILL');
    }
    return checks;
}
