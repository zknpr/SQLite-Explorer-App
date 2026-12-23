import { describe, it } from 'node:test';
import assert from 'node:assert';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';

/**
 * sqlite_explorer_key_order (src/runtime/query-plan.c) in the shipped
 * WebAssembly build, against the window-function read it stands in for
 * (worker.js primaryKeyOrderScanSql): the same rows fed to both in one
 * explicit order, in all three encodings, under each collation and direction.
 * Every ordered pair of a list of near neighbours; sequences sorted under the
 * key, sorted with two neighbours swapped, or shuffled; and WITHOUT ROWID
 * tables read through their key b-tree, before and after the collation they
 * declare is changed under their rows, by the aggregate over the plain walk
 * as well, which must step the key's index from its first entry to its last
 * and sort nothing. tests/runtime/query-plan-fuzz.c runs
 * the same checks on the native builds, under sanitizers.
 */
const COLLATIONS = ['BINARY', 'NOCASE', 'RTRIM'];
const CODES = ['B', 'N', 'R'];
const ENCODINGS = ['UTF-8', 'UTF-16le', 'UTF-16be'];
const ENCODING_CODES = ['8', 'l', 'b'];
/** Values as SQL: char() writes TEXT in the database's encoding, CAST(x'..' AS TEXT) its raw bytes. */
const NEIGHBOURS = ['0', '1', '-1', '9007199254740992', '9007199254740993', '9223372036854775807', '(-9223372036854775807 - 1)',
    '0.0', '(-0.0)', '1.0', '1.5', '9007199254740992.0', '9223372036854775808.0', '(-9223372036854775808.0)', '9e999', '(-9e999)',
    "''", "'a'", "'A'", "'a '", "'ab'", 'char(97,0,98)', 'char(97,0,99)', 'char(65,0,99)', "'_'", "'Z'", "'z'",
    'char(233)', 'char(201)', 'char(256)', 'char(8364)', 'char(65533)', 'char(65536)',
    "CAST(x'ff' AS TEXT)", "CAST(x'00d8' AS TEXT)", "x''", "x'61'", "x'6100'"];
const RANDOM = [...NEIGHBOURS, 'NULL', "'a  '", "' a'", "'B'", "'b'", "'['", "'{'", "'1'", "'1.0'", 'char(97,9)', 'char(0)', "x'00'", "x'0061'"];

type Member = { name: string; collation: number; descending: boolean };

/** The window read and the aggregate read of members over source, rows in the order given. */
function reads(members: Member[], encoding: number, source: string, windowOrder: string, rowOrder: string) {
    const spec = ENCODING_CODES[encoding] + members.map((m) => CODES[m.collation] + (m.descending ? '-' : '+')).join('');
    const scan = 'SELECT ' + members.map((m, i) => '+' + m.name + ' AS c' + i + ', first_value(' + m.name + ') OVER w AS p' + i).join(', ') + source +
        ' WINDOW w AS (ORDER BY ' + windowOrder + ' ROWS BETWEEN 1 PRECEDING AND 1 PRECEDING)';
    let after = '';
    for (let i = members.length - 1; i >= 0; i--) {
        const collation = COLLATIONS[members[i].collation];
        const step = 'c' + i + ' COLLATE ' + collation + ' ' + (members[i].descending ? '<' : '>') + ' p' + i;
        after = i === members.length - 1 ? step : '(' + step + ' OR (c' + i + ' COLLATE ' + collation + ' = p' + i + ' AND ' + after + '))';
    }
    const bad = members.map((_, i) => 'c' + i + ' IS NULL').join(' OR ') + ' OR (p0 IS NOT NULL AND NOT ' + after + ')';
    return {
        window: 'SELECT EXISTS (SELECT 1 FROM (' + scan + ') WHERE ' + bad + ')',
        aggregate: "SELECT sqlite_explorer_key_order('" + spec + "', " + members.map((_, i) => 'c' + i).join(', ') + ') FROM (SELECT ' +
            members.map((m, i) => '+' + m.name + ' AS c' + i).join(', ') + source + ' ORDER BY ' + rowOrder + ')',
        /** The same with no ORDER BY: the rows in the order SQLite walks source. */
        walk: "SELECT sqlite_explorer_key_order('" + spec + "', " + members.map((m) => '+' + m.name).join(', ') + ')' + source
    };
}

describe('sqlite_explorer_key_order in the WebAssembly build answers as the window-function read', async () => {
    const SQL: any = await initSqlJs();
    assert.strictEqual(SQL._sqlite_explorer_register_query_plan(), 0, 'the runtime functions register');
    let state = 0x9e3779b9;
    const pick = (n: number) => {
        state ^= state << 13; state >>>= 0; state ^= state >>> 17; state ^= state << 5; state >>>= 0;
        return state % n;
    };
    const answers = new Map<string, [number, number]>();
    const single = (db: any, sql: string) => Number(db.exec(sql)[0].values[0][0]);
    const compare = (db: any, encoding: number, collation: number, sql: { window: string; aggregate: string }, what: string) => {
        const want = single(db, sql.window);
        assert.strictEqual(single(db, sql.aggregate), want, what + ': ' + sql.aggregate);
        const key = ENCODINGS[encoding] + ' ' + COLLATIONS[collation];
        const seen = answers.get(key) ?? [0, 0];
        seen[want]++;
        answers.set(key, seen);
    };
    const open = (encoding: number) => {
        const db = new SQL.Database();
        db.run("PRAGMA encoding = '" + ENCODINGS[encoding] + "'");
        db.run('CREATE TABLE ks (i INTEGER PRIMARY KEY, a, b, c, ra REAL, rb REAL, rc REAL); CREATE TABLE kst (a, b, c, ra REAL, rb REAL, rc REAL)');
        assert.strictEqual(db.exec('SELECT encoding FROM pragma_encoding')[0].values[0][0], ENCODINGS[encoding]);
        return db;
    };

    for (const encoding of [0, 1, 2]) {
        it('every pair of near neighbours, ' + ENCODINGS[encoding], () => {
            const db = open(encoding);
            try {
                for (const x of NEIGHBOURS) {
                    for (const y of NEIGHBOURS) {
                        db.run('DELETE FROM ks; INSERT INTO ks (i, a) VALUES (1, ' + x + '), (2, ' + y + ')');
                        for (const collation of [0, 1, 2]) {
                            for (const descending of [false, true]) {
                                compare(db, encoding, collation, reads([{ name: 'a', collation, descending }], encoding, ' FROM ks', 'i', 'ks.i'),
                                    x + ' then ' + y + ' under ' + COLLATIONS[collation] + (descending ? ' DESC' : ''));
                            }
                        }
                    }
                }
            } finally {
                db.close();
            }
        });

        it('sequences sorted, sorted with two neighbours swapped, and shuffled, ' + ENCODINGS[encoding], () => {
            const db = open(encoding);
            try {
                for (let sequence = 0; sequence < 400; sequence++) {
                    const members: Member[] = [];
                    for (let i = 0, count = 1 + pick(3); i < count; i++) {
                        members.push({ name: (pick(4) === 0 ? 'r' : '') + 'abc'[i], collation: pick(3), descending: pick(3) === 0 });
                    }
                    db.run('DELETE FROM kst; DELETE FROM ks');
                    const rows = 2 + pick(4);
                    for (let row = 0; row < rows; row++) {
                        const v = [RANDOM[pick(RANDOM.length)], RANDOM[pick(RANDOM.length)], RANDOM[pick(RANDOM.length)]];
                        db.run('INSERT INTO kst VALUES (' + v.join(', ') + ', ' + v.join(', ') + ')');
                    }
                    const mode = pick(3);
                    const order = members.map((m) => m.name + ' COLLATE ' + COLLATIONS[m.collation] + (m.descending ? ' DESC' : '')).join(', ');
                    db.run('INSERT INTO ks (a, b, c, ra, rb, rc) SELECT a, b, c, ra, rb, rc FROM kst ORDER BY ' + (mode === 2 ? 'random()' : order));
                    if (mode === 1) {
                        const k = 1 + pick(rows - 1);
                        db.run('UPDATE ks SET i = -1 WHERE i = ' + k + '; UPDATE ks SET i = ' + k + ' WHERE i = ' + (k + 1) + '; UPDATE ks SET i = ' + (k + 1) + ' WHERE i = -1');
                    }
                    compare(db, encoding, members[0].collation, reads(members, encoding, ' FROM ks', 'i', 'ks.i'), 'sequence ' + sequence);
                }
            } finally {
                db.close();
            }
        });

        it('tables read through their key b-tree, before and after their collation changes under the rows, ' + ENCODINGS[encoding], () => {
            const db = open(encoding);
            const names = ['k', 'c0', 'C1', 'p0', '"x y"'];
            try {
                for (let table = 0; table < 24; table++) {
                    const members: Member[] = [];
                    const chosen = [...names].sort(() => pick(3) - 1).slice(0, 1 + pick(3));
                    for (const name of chosen) members.push({ name, collation: pick(3), descending: pick(3) === 0 });
                    const create = () => 'CREATE TABLE kt' + table + ' (' + members.map((m) => m.name + ' COLLATE ' + COLLATIONS[m.collation]).join(', ') +
                        ', v, PRIMARY KEY (' + members.map((m) => m.name + (m.descending ? ' DESC' : '')).join(', ') + ')) WITHOUT ROWID';
                    db.run(create());
                    for (let row = 0; row < 40; row++) {
                        db.run('INSERT OR IGNORE INTO kt' + table + ' VALUES (' + members.map(() => RANDOM[pick(RANDOM.length)]).join(', ') + ', NULL)');
                    }
                    const byKey = (want: number | null) => {
                        const pk = db.exec("SELECT name FROM pragma_index_list('kt" + table + "') WHERE origin = 'pk'")[0].values[0][0];
                        const source = ' FROM main.kt' + table + ' INDEXED BY "' + pk + '"';
                        const terms = (qualified: boolean) => members.map((m) => (qualified ? 'main.kt' + table + '.' : '') + m.name + ' COLLATE ' +
                            COLLATIONS[m.collation] + (m.descending ? ' DESC' : '')).join(', ');
                        const sql = reads(members, encoding, source, terms(false), terms(true));
                        for (const reverse of [0, 1]) {
                            db.run('PRAGMA reverse_unordered_selects = ' + reverse);
                            const plan = db.exec('EXPLAIN QUERY PLAN ' + sql.aggregate)[0].values.map((r: unknown[]) => String(r[3]));
                            assert.ok(!plan.some((detail: string) => detail.includes('TEMP B-TREE')), 'the aggregate read sorts: ' + sql.aggregate);
                            compare(db, encoding, members[0].collation, sql, 'table kt' + table);
                            if (want !== null) assert.strictEqual(single(db, sql.window), want, 'kt' + table + ' as created');
                        }
                        db.run('PRAGMA reverse_unordered_selects = 0');
                        compare(db, encoding, members[0].collation, { window: sql.window, aggregate: sql.walk }, 'the walk of table kt' + table);
                        const steps = db.exec('EXPLAIN ' + sql.walk)[0].values.map((r: unknown[]) => String(r[1]))
                            .filter((opcode: string) => /^(Rewind|Next|Last|Prev|Seek|Sorter|OpenEphemeral|InitCoroutine)/.test(opcode));
                        assert.deepStrictEqual(steps, ['Rewind', 'Next'], 'the walk of kt' + table + ' does more than step the index forwards: ' + sql.walk);
                    };
                    byKey(0);
                    const member = members[pick(members.length)];
                    member.collation = (member.collation + 1 + pick(2)) % 3;
                    if (pick(4) === 0) member.descending = !member.descending;
                    db.run('PRAGMA writable_schema = ON');
                    db.run("UPDATE sqlite_schema SET sql = '" + create().replace(/'/g, "''") + "' WHERE name = 'kt" + table + "'");
                    db.run('PRAGMA writable_schema = RESET');
                    db.run('PRAGMA writable_schema = OFF');
                    byKey(null);
                }
            } finally {
                db.close();
            }
        });
    }

    it('saw both answers in every encoding under every collation', () => {
        for (const encoding of ENCODINGS) {
            for (const collation of COLLATIONS) {
                const seen = answers.get(encoding + ' ' + collation);
                assert.ok(seen && seen[0] > 0 && seen[1] > 0, encoding + ' ' + collation + ': ' + JSON.stringify(seen));
            }
        }
    });
});
