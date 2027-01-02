/**
 * The grid's table reads (tests/unit/helpers/table-read-cases.mjs), through the
 * built sidecar bundle in the real binary, each case on its own file. The unit
 * suite runs the same cases on WebAssembly (table_reads.test.ts). Then what a
 * page does to the connection's transaction, which only this engine shares with
 * other programs, and a row count that gives way (native-count-yield.mjs).
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runCountYieldCases } from './native-count-yield.mjs';
import { expectConsoleLoss, startSidecar } from './native-sidecar-lane.mjs';
import { expectCount, TABLE_COUNT_SCHEMA, TABLE_READ_CASES, TABLE_READ_SCHEMA } from '../../tests/unit/helpers/table-read-cases.mjs';
import { readPackedPage } from '../../core/native/native-page.js';
import { parsePackedPagePayload } from '../../core/native/packed-page-frame.js';
import { withGridPageRows } from '../../src/core/grid-page-columns.ts';

/**
 * A filtered page under an indexed sort, far enough from its matches for
 * readFilteredSort to read the table first: its reads share a transaction,
 * which is the page's own or the session's (worker.js filteredSortOverIndex).
 * A second connection says which one is open: it can write to the file only
 * when none is.
 */
const TRANSACTION_CASES = [
    {
        name: 'a filtered sorted page leaves no transaction open',
        async run(engine, other) {
            for (const pageTransport of engine.transports) {
                await engine.page('long', { ...FILTERED_SORT_PAGE, pageTransport });
                other.exec("UPDATE long SET x = 'other' WHERE id = -90000");
            }
        }
    },
    {
        name: 'a filtered sorted page past its deadline leaves no transaction open',
        queryTimeout: 1,
        async run(engine, other) {
            let failure = null;
            await engine.page('long', FILTERED_SORT_PAGE).catch((error) => { failure = error; });
            if (failure === null) throw new Error('the page met a deadline of 1 ms');
            other.exec("UPDATE long SET x = 'other' WHERE id = -90000");
        }
    },
    {
        name: 'a filtered sorted page keeps the session\'s transaction and its unsaved edit',
        async run(engine, other) {
            const value = () => other.prepare('SELECT x FROM long WHERE id = -90000').get().x;
            const before = value();
            await engine.invoke('runQuery', 'BEGIN');
            await engine.invoke('updateCell', 'long', -90000, 'x', 'unsaved');
            for (const pageTransport of engine.transports) {
                await engine.page('long', { ...FILTERED_SORT_PAGE, pageTransport });
                let refused = false;
                try { other.exec("UPDATE long SET x = 'other' WHERE id = -90000"); } catch { refused = true; }
                if (!refused || value() !== before) throw new Error(`the page ended the session's transaction: ${value()}`);
            }
            await engine.invoke('runQuery', 'COMMIT');
            if (value() !== 'unsaved') throw new Error(`the edit was not saved: ${value()}`);
        }
    }
];
/** What another program commits, which only this engine's file can take. */
const OTHER_PROGRAM_CASES = [
    {
        name: 'a count follows another connection\'s commit',
        async run(engine, other) {
            await expectCount(engine, 't', 10, 'at first');
            other.exec("INSERT INTO t (v) VALUES ('other')");
            await expectCount(engine, 't', 11, 'after another connection\'s insert');
            await engine.invoke('insertRow', 't', { v: 'own' });
            other.exec('DELETE FROM t WHERE id < 6');
            await expectCount(engine, 't', 7, 'after another connection\'s delete');
        }
    },
    {
        name: 'a count in a transaction is the snapshot\'s, and the file\'s after it',
        schema: 'PRAGMA journal_mode = WAL;' + TABLE_COUNT_SCHEMA,
        async run(engine, other) {
            await engine.invoke('runQuery', 'BEGIN');
            await expectCount(engine, 't', 10, 'at first');
            other.exec("INSERT INTO t (v) VALUES ('other')");
            await expectCount(engine, 't', 10, 'in the transaction');
            await engine.invoke('runQuery', 'COMMIT');
            await expectCount(engine, 't', 11, 'after the transaction');
        }
    },
    {
        name: 'a column another connection renamed or dropped is refused, and read by its new name',
        schema: "CREATE TABLE t (id INTEGER PRIMARY KEY, price REAL, note TEXT); INSERT INTO t VALUES (1, 10.5, 'a'), (2, 20.5, 'b');",
        async run(engine, other) {
            const page = async (column, options, pageTransport) => {
                const answer = engine.page('t', { columns: ['rowid', 'id', column], limit: 10, offset: 0, filters: [], pageTransport, ...options });
                return JSON.stringify(await answer.then(({ rows }) => rows.map((row) => row[2]), (error) => String(error?.message ?? error)));
            };
            const csv = async (column) => {
                const answer = engine.invoke('exportTable', { table: 't' }, [column], {}, {}, { format: 'csv' });
                return answer.then(({ contentChunks }) => contentChunks.join(''), (error) => String(error?.message ?? error));
            };
            const expected = (got, want, when) => { if (got !== want) throw new Error(`${when}: ${got} instead of ${want}`); };
            const changes = [
                ['price', 'cost', 'ALTER TABLE t RENAME COLUMN price TO cost', '[10.5,20.5]', 'cost\n10.5\n20.5'],
                ['note', 'id', 'ALTER TABLE t DROP COLUMN note', '[1,2]', 'id\n1\n2']
            ];
            for (const [before, after, change, values, text] of changes) {
                await page(before);
                other.exec(change);
                for (const pageTransport of engine.transports) {
                    expected(await page(before, {}, pageTransport), `"no such column: ${before}"`, change);
                    expected(await page(before, { filters: [{ column: before, value: '1' }] }, pageTransport), `"no such column: ${before}"`, `a filter after ${change}`);
                    expected(await page(after, {}, pageTransport), values, `the columns as they are after ${change}`);
                }
                expected(await csv(before), `no such column: ${before}`, `an export after ${change}`);
                expected(await csv(after), text, `an export of the columns as they are after ${change}`);
            }
        }
    }
];
const FILTERED_SORT_PAGE = {
    columns: ['rowid', 'id', 's', 'x'], globalFilterColumns: ['id', 's', 'x'], orderBy: 's', orderDir: 'ASC',
    limit: 20, pageSize: 20, offset: 0, filters: [{ column: 'x', value: 'none' }]
};

export async function runTableReadCases({ binary, scratch, note }) {
    let checks = 0;
    const directory = path.join(scratch, 'table-reads');
    fs.mkdirSync(directory, { recursive: true });
    const long = TABLE_READ_CASES.find((kase) => kase.schema?.includes('CREATE TABLE long')).schema;
    const cases = [...TABLE_READ_CASES, ...TRANSACTION_CASES.map((kase) => ({ schema: long, ...kase })),
        ...OTHER_PROGRAM_CASES.map((kase) => ({ schema: TABLE_COUNT_SCHEMA, ...kase }))];
    for (const [index, kase] of cases.entries()) {
        const dbPath = path.join(directory, `case-${index}.sqlite`);
        fs.rmSync(dbPath, { force: true });
        // Two cases rewrite sqlite_schema under writable_schema, which
        // node:sqlite's defensive default (Node 24.20 on) refuses.
        const seed = new DatabaseSync(dbPath, { defensive: false });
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
            if (method === 'runConsole' && reply.content.data?.rolledBackBy === 'error') await expectConsoleLoss(invoke);
            return reply.content.data;
        };
        let failure = '';
        const other = new DatabaseSync(dbPath);
        try {
            await invoke('initializeDatabase', path.basename(dbPath), { path: dbPath, readOnlyMode: false, queryTimeout: kase.queryTimeout ?? 60000 });
            await kase.run({ invoke, transports: [undefined, 'packed'], page: (table, options) => invoke('fetchTableData', table, options) }, other);
        } catch (error) {
            failure = String(error?.message ?? error).slice(0, 600);
        } finally {
            other.close();
            session.endStdin();
            await session.untilExit();
        }
        note(failure === '', `table-reads/${kase.name}`, failure);
        checks++;
    }
    return checks + await runCountYieldCases({ binary, scratch, note });
}
