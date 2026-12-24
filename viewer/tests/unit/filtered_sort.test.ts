import { before, describe, it } from 'node:test';
import assert from 'node:assert';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';
import { buildFilteredSortSelect, readFilteredSort } from '../../src/core/filtered-sort';

/**
 * The choice between walking a sort's index and scanning the table, on a clock
 * that runs by the rows SQLite tests the filter on: WALK_COST a row looked up
 * from the index, 1 a row of a scan. The filter's own function counts them.
 */
const ROWS = 200_000;
const PAGE = 100;

describe('filtered pages under an indexed sort', () => {
    let db: any;
    let clock = 0;
    let cost = 0;
    let matches: (at: number) => boolean = () => false;

    before(async () => {
        const SQL = await initSqlJs();
        db = new SQL.Database();
        db.create_function('matches', (at: number) => { clock += cost; return matches(at) ? 1 : 0; });
        // The index visits the rows in an order the table does not have; at is a row's place in it.
        db.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, k INTEGER, at INTEGER);
            WITH RECURSIVE c(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM c WHERE i < ${ROWS - 1})
                INSERT INTO t SELECT i + 1, i * 7919 % ${ROWS} / 3, i * 7919 % ${ROWS} FROM c;
            CREATE INDEX t_k ON t(k);`);
    });

    /** Reads the page both ways; the read's cost, and what SQLite's own walk costs. */
    const readPage = (match: (at: number) => boolean, walkCost: number, options: { direction?: 'ASC' | 'DESC'; range?: string; knownRows?: number } = {}) => {
        matches = match;
        const page = {
            escapedTable: '"main"."t"',
            keyColumns: ['k', 'rowid'],
            direction: options.direction ?? 'ASC' as const,
            filterSql: 'matches(at)',
            filterParams: [],
            ...(options.range ? { range: { sql: options.range, params: [] } } : {}),
            limit: PAGE
        };
        const run = (sql: string, params: readonly unknown[] = []) => {
            cost = sql.includes('NOT INDEXED') ? 1 : walkCost;
            return db.exec(sql, params)[0]?.values ?? [];
        };
        const plain = `SELECT rowid FROM t WHERE ${page.filterSql}${options.range ? ` AND ${options.range}` : ''} ` +
            `ORDER BY k ${page.direction}, rowid ${page.direction} LIMIT ${PAGE}`;
        clock = 0;
        const expected = run(plain).flat();
        const today = clock;
        clock = 0;
        const read = readFilteredSort({
            ...page, knownRows: options.knownRows ?? ROWS, now: () => clock, read: (sql, params) => run(sql, params)[0]
        });
        if (read) {
            const { sql, params } = buildFilteredSortSelect(page, read, '"page_row"."rowid"', page.direction);
            // The page of found rows reads them by rowid: no row is looked up from the index.
            const answer = run(sql, params).flat();
            assert.deepStrictEqual(answer, expected, String(match));
        } else {
            clock += today;
        }
        return { read, today, now: clock, expected };
    };

    it('leaves a filter that soon fills the page, and a small table, to SQLite', () => {
        const dense = readPage(at => at % 2 === 0, 10);
        assert.strictEqual(dense.read, undefined);
        assert.ok(dense.now <= dense.today + 1_000 * 10);
        const small = readPage(() => false, 10, { knownRows: 20_000 });
        assert.strictEqual(small.read, undefined);
        assert.strictEqual(small.now, small.today);
    });

    it('scans the table for a filter that matches little when the lookups are dear', () => {
        for (const match of [() => false, (at: number) => at % 5000 === 0]) {
            const { read, today, now } = readPage(match, 20);
            assert.deepStrictEqual(read, { scan: true }, String(match));
            assert.ok(now < today / 4, `${match}: ${now} against ${today}`);
        }
    });

    it('walks to the end when that costs less than the scans it would take to know better', () => {
        const { read, today, now } = readPage(at => at % 5000 === 0, 1.5);
        assert.ok(read && 'rowIds' in read);
        assert.ok(now <= today * 1.05, `${now} against ${today}`);
    });

    it('costs at most half as much again as the walk, and the probe, wherever the matches lie', () => {
        // 20,000 rows of the index and 6,000 of the table; the found rows are read again by rowid.
        const probe = (walkCost: number) => 20_000 * walkCost + 6_000 + 3 * PAGE;
        const reads = new Set<string>();
        for (const walkCost of [1, 4, 10, 20]) {
            for (const from of [0, 900, 15_000, 25_000, 39_000, 42_000, 60_000, 99_000, 102_000, 150_000, 199_950]) {
                const { read, today, now } = readPage(at => at >= from && at < from + 2 * PAGE, walkCost);
                reads.add(read ? Object.keys(read)[0] : 'sqlite');
                assert.ok(now <= today * 1.5 + probe(walkCost), `from ${from} at ${walkCost}: ${now} against ${today}`);
            }
        }
        assert.deepStrictEqual([...reads].sort(), ['rowIds', 'scan', 'sqlite']);
    });

    it('reads the same rows down the index and from a range of it', () => {
        for (const walkCost of [1, 20]) {
            for (const direction of ['ASC', 'DESC'] as const) {
                for (const range of [undefined, direction === 'ASC' ? 'k > 20000' : 'k < 50000']) {
                    for (const match of [() => false, (at: number) => at % 5000 === 0, (at: number) => at % 900 === 7]) {
                        assert.ok(readPage(match, walkCost, { direction, range }).read, `${match} ${direction} ${range}`);
                    }
                }
            }
        }
    });

    it('estimates by the span of the rowids where the table was never counted', () => {
        let asked = 0;
        const read = readFilteredSort({
            escapedTable: '"main"."t"', keyColumns: ['k', 'rowid'], direction: 'ASC', filterSql: 'at % 2 = 0', filterParams: [], limit: PAGE,
            now: () => 0,
            read: (sql, params) => { if (/max\("rowid"\)/.test(sql)) asked++; return db.exec(sql, params)[0].values[0]; }
        });
        assert.strictEqual(read, undefined);
        assert.strictEqual(asked, 1);
    });
});
