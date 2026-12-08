/**
 * Primary-key writes on WITHOUT ROWID tables whose key b-tree is not strictly
 * increasing under the key's own comparison: crafted files (rows 'A' and 'a'
 * written under BINARY and the key declared COLLATE NOCASE after it, a key
 * narrowed over duplicates by writable_schema, a covering index that lacks a
 * row). SQLite finds a key there by more than one search (the statement's
 * WHERE, then the write's own reseek), and they can land on different rows:
 * an edit of 'A' overwrote 'a', a key move of 'B' deleted 'b'. Every write by
 * key, every replay and every cell read by key must refuse and leave the file
 * as it was; on sound tables the same calls land exactly as they did, a key
 * named in another case of a NOCASE key included.
 *
 * Shared by key_twin_writes.test.ts (WebAssembly) and the native lane
 * (scripts/lib/native-key-twins.mjs). A case: schema SQL (run on a seed
 * connection, then the file is opened), and run(t), which throws an Error
 * naming the first expectation that failed.
 */
export const REFUSAL = /row not in PRIMARY KEY order/;

const q = (s) => "'" + s.replace(/'/g, "''") + "'";
/** Rewrites a table's CREATE statement in place: the file keeps its rows as they were written. */
const relabel = (name, sql) => 'PRAGMA writable_schema = ON; UPDATE sqlite_schema SET sql = ' + q(sql) +
  ' WHERE name = ' + q(name) + '; PRAGMA writable_schema = OFF;';

const FOLDED_BINARY = 'CREATE TABLE folded (a TEXT, v TEXT, PRIMARY KEY (a)) WITHOUT ROWID';
const FOLDED_NOCASE = 'CREATE TABLE folded (a TEXT, v TEXT, PRIMARY KEY (a COLLATE NOCASE)) WITHOUT ROWID';
const folded = (rows, extra = '') => FOLDED_BINARY + '; INSERT INTO folded VALUES ' +
  rows.map(([a, v]) => '(' + q(a) + ', ' + q(v) + ')').join(', ') + '; ' + extra + relabel('folded', FOLDED_NOCASE);
/** [A, a, b]: the key's seek for 'A' finds 'A'; the write's own search finds 'a'. */
const TWIN3 = folded([['A', 'upper A'], ['a', 'lower a'], ['b', 'lower b']]);
/** [A, B, a, b]: the seek for 'a' finds 'A'; a key move's reseek of 'B' finds 'b'. */
const TWIN4 = folded([['A', 'upper A'], ['B', 'upper B'], ['a', 'lower a'], ['b', 'lower b']]);

const SETTINGS_BINARY = 'CREATE TABLE settings (k TEXT, doc TEXT, PRIMARY KEY (k)) WITHOUT ROWID';
const SETTINGS_NOCASE = 'CREATE TABLE settings (k TEXT, doc TEXT, PRIMARY KEY (k COLLATE NOCASE)) WITHOUT ROWID';
const BIG_DOC = JSON.stringify({ env: 'prod', admin: false, note: 'x'.repeat(48) });
const SETTINGS = SETTINGS_BINARY + "; INSERT INTO settings VALUES ('Prod', " + q(BIG_DOC) + "), ('prod', " +
  q(JSON.stringify({ env: 'dev' })) + '); ' + relabel('settings', SETTINGS_NOCASE);

const key = (name, declaredType = 'TEXT') => [{ identifier: name, declaredType, position: 1 }];
const A = key('a');
const K = key('k');

export const KEY_TWIN_CASES = [];
const refuse = (name, schema, table, act) => KEY_TWIN_CASES.push({ name, schema, table, refuses: true, act });

refuse('an edit of the twin the key seek finds ([A, a, b], A)', TWIN3, 'folded',
  (t) => t.edit('folded', [{ rowId: t.id(A, ['A']), column: 'v', value: 'edited' }]));
refuse('an edit of the twin the key seek misses ([A, a, b], a)', TWIN3, 'folded',
  (t) => t.edit('folded', [{ rowId: t.id(A, ['a']), column: 'v', value: 'edited' }]));
refuse('a key move whose delete reseeks the twin ([A, B, a, b], B to z)', TWIN4, 'folded',
  (t) => t.edit('folded', [{ rowId: t.id(A, ['B']), column: 'a', value: 'z' }]));
refuse('a batch: a key move, then an edit of another row ([A, B, a, b])', TWIN4, 'folded',
  (t) => t.edit('folded', [{ rowId: t.id(A, ['A']), column: 'a', value: 'A2' }, { rowId: t.id(A, ['B']), column: 'v', value: 'edited' }]));
refuse('a delete of two rows, each found by its key ([A, B, a, b], A and B)', TWIN4, 'folded',
  (t) => t.del('folded', [t.id(A, ['A']), t.id(A, ['B'])]));
refuse('a JSON merge ([Prod, prod], prod)', SETTINGS, 'settings',
  (t) => t.edit('settings', [{ rowId: t.id(K, ['prod']), column: 'doc', value: JSON.stringify({ admin: true }), operation: 'json_patch' }]));
refuse('a single-cell updateCell ([Prod, prod], prod)', SETTINGS, 'settings',
  (t) => t.invoke('updateCell', 'settings', t.id(K, ['prod']), 'doc', 'replaced'));
refuse('an oversized-cell replacement over the twin\'s cell ([Prod, prod], prod)', SETTINGS, 'settings',
  (t) => t.invoke('replaceOversizedCell', 'settings', t.id(K, ['prod']), 'doc', 'replaced',
    { storageClass: 'text', byteLength: BIG_DOC.length }, 16));
refuse('a cell metadata read ([Prod, prod], prod)', SETTINGS, 'settings',
  (t) => t.invoke('getCellMetadata', { table: 'settings', rowId: t.id(K, ['prod']), column: 'doc' }));
refuse('a key narrowed over byte-identical keys (x twice)',
  "CREATE TABLE n (a TEXT, t INTEGER, v TEXT, PRIMARY KEY (a, t)) WITHOUT ROWID; INSERT INTO n VALUES ('x', 1, 'one'), ('x', 2, 'two'), ('y', 1, 'other'); " +
    relabel('n', 'CREATE TABLE n (a TEXT, t INTEGER, v TEXT, PRIMARY KEY (a)) WITHOUT ROWID'), 'n',
  (t) => t.edit('n', [{ rowId: t.id(A, ['x']), column: 'v', value: 'edited' }]));
refuse('a key narrowed over INTEGER 1 and REAL 1.0',
  "CREATE TABLE m (k, t INTEGER, v TEXT, PRIMARY KEY (k, t)) WITHOUT ROWID; INSERT INTO m VALUES (1, 1, 'integer'), (1.0, 2, 'real'); " +
    relabel('m', 'CREATE TABLE m (k, t INTEGER, v TEXT, PRIMARY KEY (k)) WITHOUT ROWID'), 'm',
  (t) => t.edit('m', [{ rowId: t.id(key('k', ''), [1]), column: 'v', value: 'edited' }]));
refuse('a key out of order with no twin ([B, a] under NOCASE)', folded([['B', 'upper B'], ['a', 'lower a']]), 'folded',
  (t) => t.edit('folded', [{ rowId: t.id(A, ['B']), column: 'v', value: 'edited' }]));
// A twin no lookup by the page's key can see: in [M, N, m, n, o] (written
// under BINARY), a lookup of 'M' through the key's own index returns 'M'
// alone, with its exact bytes, whether it is an equality on the whole key
// (which stops at its first match) or a range from 'M' to 'M' (which stops at
// 'N', already past 'M' under NOCASE); but the write's own search of the tree
// lands on 'm' first. The engine's edit, an UPDATE … FROM whose WHERE names
// 'M' by its exact bytes, overwrote 'm', and a key move of 'M' (an UPDATE of
// the key, even a plain one naming 'M' by its bytes) moved 'm' instead (both
// engines, SQLite 3.54.1). A plain one-row UPDATE of another column, which
// writes where its WHERE stopped, wrote 'M'.
const SEEK_CLEAN = folded([['M', 'upper M'], ['N', 'upper N'], ['m', 'lower m'], ['n', 'lower n'], ['o', 'lower o']]);
refuse('an edit of a key whose own lookup finds it alone ([M, N, m, n, o], M)', SEEK_CLEAN, 'folded',
  (t) => t.edit('folded', [{ rowId: t.id(A, ['M']), column: 'v', value: 'edited' }]));
refuse('a key move of a key whose own lookup finds it alone ([M, N, m, n, o], M to zz)', SEEK_CLEAN, 'folded',
  (t) => t.edit('folded', [{ rowId: t.id(A, ['M']), column: 'a', value: 'zz' }]));

// A covering index over far narrower rows that lacks 'a': a scan the planner
// may answer from it sees [A, b], in order.
refuse('a covering index that lacks the twin ([A, a, b], A)',
  'CREATE TABLE donor (a TEXT, v TEXT, pad BLOB, PRIMARY KEY (a)) WITHOUT ROWID; ' +
    "INSERT INTO donor VALUES ('A', 'upper A', zeroblob(2000)), ('b', 'lower b', zeroblob(2000)); CREATE INDEX donor_v ON donor (v); " +
    'CREATE TABLE folded (a TEXT, v TEXT, pad BLOB, PRIMARY KEY (a)) WITHOUT ROWID; ' +
    "INSERT INTO folded VALUES ('A', 'upper A', zeroblob(2000)), ('a', 'lower a', zeroblob(2000)), ('b', 'lower b', zeroblob(2000)); " +
    'CREATE INDEX folded_v ON folded (v); ANALYZE; ' +
    "UPDATE sqlite_stat1 SET stat = '3 1' WHERE idx = 'folded_v'; " +
    "PRAGMA writable_schema = ON; UPDATE sqlite_schema SET rootpage = (SELECT rootpage FROM sqlite_schema WHERE name = 'donor_v') WHERE name = 'folded_v'; " +
    "DELETE FROM sqlite_schema WHERE tbl_name = 'donor'; " +
    "UPDATE sqlite_schema SET sql = 'CREATE TABLE folded (a TEXT, v TEXT, pad BLOB, PRIMARY KEY (a COLLATE NOCASE)) WITHOUT ROWID' WHERE name = 'folded'; " +
    'PRAGMA writable_schema = OFF;', 'folded',
  async (t) => {
    // The fixture: the index holds two of the three rows, and a count the
    // planner answers from it (the narrowest index) says so.
    t.expect(Number(await t.scalar('SELECT count(*) FROM folded INDEXED BY folded_v')) === 2, 'the crafted index does not lack the twin');
    t.expect(Number(await t.scalar('SELECT count(*) FROM folded')) === 2, 'the count was not answered from the crafted index');
    return t.edit('folded', [{ rowId: t.id(A, ['A']), column: 'v', value: 'edited' }]);
  });

// A UNIQUE index on (+a COLLATE NOCASE) over the same twins: a lookup through
// it finds one row for 'A', whichever row the table's own key finds.
refuse('a UNIQUE expression index on (+a COLLATE NOCASE) over the twins ([A, a, b], A)',
  FOLDED_BINARY + "; INSERT INTO folded VALUES ('A', 'upper A'), ('a', 'lower a'), ('b', 'lower b'); CREATE UNIQUE INDEX folded_x ON folded (+a); " +
    "PRAGMA writable_schema = ON; UPDATE sqlite_schema SET sql = 'CREATE UNIQUE INDEX folded_x ON folded (+a COLLATE NOCASE)' WHERE name = 'folded_x'; PRAGMA writable_schema = OFF; " +
    relabel('folded', FOLDED_NOCASE), 'folded',
  (t) => t.edit('folded', [{ rowId: t.id(A, ['A']), column: 'v', value: 'edited' }]));

// A replay: the edit lands on a sound BINARY key; the key is then declared
// NOCASE over 'A' and 'a', and 'a' is given the value the history recorded
// for 'A', so the replay's own value check passes on either row. The undo's
// write must not reach 'a'.
KEY_TWIN_CASES.push({
  name: 'an undo after the key became NOCASE over A and a',
  schema: FOLDED_BINARY + "; INSERT INTO folded VALUES ('A', 'same'), ('a', 'same'), ('b', 'lower b')",
  table: 'folded',
  refuses: true,
  async prepare(t) {
    const answer = await t.edit('folded', [{ rowId: t.id(A, ['A']), column: 'v', value: 'edited' }]);
    const version = Number(await t.scalar('PRAGMA schema_version'));
    await t.invoke('runQuery', "UPDATE folded SET v = 'edited' WHERE a = 'a'; " + relabel('folded', FOLDED_NOCASE) +
      ' PRAGMA schema_version = ' + (version + 1));
    return answer;
  },
  act: (t, answer) => t.invoke('undoHistoryEntry', answer.history.id)
});

// A row replay: a delete of A and B on a sound BINARY key, undone; the key is
// then declared NOCASE over B and b, which hold the same values, so a check of
// the row's values passes on either. The redo deletes by key again, A first.
KEY_TWIN_CASES.push({
  name: 'a redo of a delete after the key became NOCASE over B and b',
  schema: FOLDED_BINARY + "; INSERT INTO folded VALUES ('A', 'upper A'), ('B', 'same'), ('a', 'lower a'), ('b', 'same')",
  table: 'folded',
  refuses: true,
  async prepare(t) {
    const answer = await t.del('folded', [t.id(A, ['A']), t.id(A, ['B'])]);
    await t.invoke('undoHistoryEntry', answer.history.id);
    const version = Number(await t.scalar('PRAGMA schema_version'));
    await t.invoke('runQuery', relabel('folded', FOLDED_NOCASE) + ' PRAGMA schema_version = ' + (version + 1));
    return answer;
  },
  act: (t, answer) => t.invoke('redoHistoryEntry', answer.history.id)
});

// What a table's key order was found to be is kept until something other than
// these writes runs: here a savepoint takes the twin away, an edit verifies the
// table, and ROLLBACK TO brings the twin back.
KEY_TWIN_CASES.push({
  name: 'an edit after ROLLBACK TO brought back a twin a verified edit did not see',
  schema: TWIN3,
  table: 'folded',
  refuses: true,
  async prepare(t) {
    await t.invoke('runQuery', "SAVEPOINT repair; DELETE FROM folded WHERE CAST(a AS BLOB) = CAST('a' AS BLOB)");
    await t.edit('folded', [{ rowId: t.id(A, ['A']), column: 'v', value: 'while repaired' }]);
    await t.invoke('runQuery', 'ROLLBACK TO repair; RELEASE repair');
  },
  act: (t) => t.edit('folded', [{ rowId: t.id(A, ['A']), column: 'v', value: 'edited' }])
});

// Sound tables: every call lands as it did.
const SOUND = 'CREATE TABLE s (a TEXT, v TEXT, doc TEXT, PRIMARY KEY (a COLLATE NOCASE)) WITHOUT ROWID; ' +
  "INSERT INTO s VALUES ('Alpha', 'first', " + q(BIG_DOC) + "), ('beta', 'second', " + q(JSON.stringify({ n: 2 })) + ')';
const S = key('a');
KEY_TWIN_CASES.push({
  name: 'a sound NOCASE key named in another case: edit, JSON merge, updateCell, metadata, oversized replacement, key move, delete, undo, redo',
  schema: SOUND,
  table: 's',
  refuses: false,
  async act(t) {
    const stale = t.id(S, ['alpha']);
    const edit = await t.edit('s', [{ rowId: stale, column: 'v', value: 'renamed' }]);
    t.expect(await t.scalar("SELECT v FROM s WHERE a = 'Alpha'") === 'renamed', 'the edit naming alpha did not land on Alpha');
    await t.invoke('undoHistoryEntry', edit.history.id);
    t.expect(await t.scalar("SELECT v FROM s WHERE a = 'Alpha'") === 'first', 'the undo did not restore Alpha');
    await t.invoke('redoHistoryEntry', edit.history.id);
    t.expect(await t.scalar("SELECT v FROM s WHERE a = 'Alpha'") === 'renamed', 'the redo did not land on Alpha');
    await t.edit('s', [{ rowId: t.id(S, ['BETA']), column: 'doc', value: JSON.stringify({ m: 3 }), operation: 'json_patch' }]);
    t.expect(await t.scalar("SELECT doc FROM s WHERE a = 'beta'") === JSON.stringify({ n: 2, m: 3 }), 'the JSON merge naming BETA did not land on beta');
    await t.invoke('updateCell', 's', stale, 'v', 'updated');
    t.expect(await t.scalar("SELECT v FROM s WHERE a = 'Alpha'") === 'updated', 'updateCell naming alpha did not land on Alpha');
    const metadata = await t.invoke('getCellMetadata', { table: 's', rowId: stale, column: 'doc' });
    t.expect(metadata.storageClass === 'text' && Number(metadata.byteLength) === BIG_DOC.length, 'the metadata read naming alpha answered ' + JSON.stringify(metadata));
    await t.invoke('replaceOversizedCell', 's', stale, 'doc', 'small', { storageClass: 'text', byteLength: BIG_DOC.length }, 16);
    t.expect(await t.scalar("SELECT doc FROM s WHERE a = 'Alpha'") === 'small', 'the oversized replacement naming alpha did not land on Alpha');
    await t.edit('s', [{ rowId: t.id(S, ['beta']), column: 'a', value: 'Gamma' }]);
    t.expect(await t.scalar("SELECT v FROM s WHERE a = 'Gamma'") === 'second', 'the key move of beta did not land');
    await t.del('s', [t.id(S, ['Gamma'])]);
    t.expect(Number(await t.scalar('SELECT count(*) FROM s')) === 1, 'the delete of Gamma did not land');
  }
});
// Keys a comparator must order exactly as SQLite does: a DESC member, a NOCASE
// member, and every storage class in one typeless member.
KEY_TWIN_CASES.push({
  name: 'a sound key with a DESC typeless member and a NOCASE member: every row edits',
  schema: 'CREATE TABLE d (a, b TEXT, v TEXT, PRIMARY KEY (a DESC, b COLLATE NOCASE)) WITHOUT ROWID; ' +
    "INSERT INTO d VALUES (1, 'x', 'one'), (1, 'Y', 'two'), ('1', 'x', 'three'), (x'01', 'z', 'four'), (2.5, 'q', 'five'), (-3, 'r', 'six'), (9007199254740993, 'w', 'seven')",
  table: 'd',
  refuses: false,
  async act(t) {
    const columns = [{ identifier: 'a', declaredType: '', position: 1 }, { identifier: 'b', declaredType: 'TEXT', position: 2 }];
    const keys = [[1n, 'x'], [1n, 'Y'], ['1', 'x'], [Uint8Array.of(1), 'z'], [2.5, 'q'], [-3n, 'r'], [9007199254740993n, 'w']];
    await t.edit('d', keys.map((k, i) => ({ rowId: t.id(columns, k), column: 'v', value: 'edited ' + i })));
    const edited = Number(await t.scalar("SELECT count(*) FROM d WHERE v LIKE 'edited %'"));
    t.expect(edited === keys.length, edited + ' of ' + keys.length + ' rows edited');
  }
});
KEY_TWIN_CASES.push({
  name: 'a sound RTRIM key: an edit and a key move',
  schema: "CREATE TABLE r (a TEXT, v TEXT, PRIMARY KEY (a COLLATE RTRIM)) WITHOUT ROWID; INSERT INTO r VALUES ('a', 'one'), ('b  ', 'two')",
  table: 'r',
  refuses: false,
  async act(t) {
    await t.edit('r', [{ rowId: t.id(A, ['b  ']), column: 'v', value: 'edited' }, { rowId: t.id(A, ['a']), column: 'a', value: 'c' }]);
    t.expect(await t.scalar("SELECT group_concat(a || '=' || v, ',') FROM (SELECT * FROM r ORDER BY a)") === 'b  =edited,c=one', 'the RTRIM edits did not land');
  }
});

/**
 * Pages read through a covering index a crafted file points at another
 * table's rows: acl_role's root page is a donor's index, so a page of acl
 * sorted by role, which SQLite reads from that index, lists the donor's rows
 * (PRAGMA integrity_check: "wrong # of entries in index acl_role"). A row it
 * lists under a key the table holds only in another spelling ('admin' over
 * 'ADMIN', the key COLLATE NOCASE) named 'ADMIN' when edited; such a row, and
 * one whose key the table does not hold at all, must come back read-only and
 * refuse every edit; every row of a sound page stays editable.
 */
export const UNHELD = /does not hold its primary key as shown/;
const ACL = 'CREATE TABLE acl (name TEXT, role TEXT, PRIMARY KEY (name COLLATE NOCASE)) WITHOUT ROWID';
const phantom = (donorRows, aclRows) =>
  'CREATE TABLE donor (name TEXT, role TEXT, PRIMARY KEY (name)) WITHOUT ROWID; INSERT INTO donor VALUES ' +
  donorRows.map(([n, r]) => '(' + q(n) + ', ' + q(r) + ')').join(', ') + '; CREATE INDEX donor_role ON donor (role); ' +
  ACL + '; INSERT INTO acl VALUES ' + aclRows.map(([n, r]) => '(' + q(n) + ', ' + q(r) + ')').join(', ') +
  '; CREATE INDEX acl_role ON acl (role); PRAGMA writable_schema = ON; ' +
  "UPDATE sqlite_schema SET rootpage = (SELECT rootpage FROM sqlite_schema WHERE name = 'donor_role') WHERE name = 'acl_role'; " +
  "DELETE FROM sqlite_schema WHERE tbl_name = 'donor'; PRAGMA writable_schema = OFF;";
const label = (v) => (typeof v === 'bigint' ? String(v) : v instanceof Uint8Array ? 'x' + Array.from(v, (b) => b.toString(16).padStart(2, '0')).join('') : String(v));
/**
 * A page of table (columns, sorted by orderBy) must list shown (each row's
 * first column, in order) with exactly the rows of unheld read-only; those
 * refuse an edit and a cell read by their ids, the table unchanged, and the
 * others all take one batch edit of editColumn by theirs.
 */
const pageCase = (name, schema, table, columns, orderBy, shown, unheld, editColumn) => KEY_TWIN_CASES.push({
  name, schema, table, refuses: false,
  async act(t) {
    const page = await t.page(table, columns, orderBy);
    const listed = page.rows.map((row) => label(row[1]));
    t.expect(shown === null ? listed.length > 0 : JSON.stringify(listed) === JSON.stringify(shown), 'the page listed ' + JSON.stringify(listed));
    const reasons = page.readOnlyRowReasons ?? {};
    const readOnly = listed.filter((_, i) => UNHELD.test(reasons[i] ?? ''));
    t.expect(JSON.stringify(readOnly) === JSON.stringify(unheld), 'the rows read-only for their key were ' + JSON.stringify(readOnly) + ', not ' + JSON.stringify(unheld));
    const before = await t.snapshot();
    for (const [i, row] of page.rows.entries()) {
      if (!UNHELD.test(reasons[i] ?? '')) continue;
      for (const attempt of [
        () => t.edit(table, [{ rowId: row[0], column: editColumn, value: 'phantom edit' }]),
        () => t.invoke('getCellMetadata', { table, rowId: row[0], column: editColumn })
      ]) {
        let outcome;
        try { outcome = 'accepted: ' + JSON.stringify(await attempt(), (_, v) => (typeof v === 'bigint' ? String(v) : v)); } catch (error) { outcome = String(error?.message ?? error); }
        t.expect(UNHELD.test(outcome), 'a call naming ' + listed[i] + ' answered ' + outcome.slice(0, 200));
      }
    }
    t.expect(await t.snapshot() === before, 'the refusals changed the table');
    const held = page.rows.filter((_, i) => reasons[i] === undefined);
    t.expect(held.length === page.rows.length - unheld.length, 'other rows came back read-only: ' + JSON.stringify(reasons));
    if (held.length > 0) {
      await t.edit(table, held.map((row, i) => ({ rowId: row[0], column: editColumn, value: 'edited ' + i })));
      const edited = Number(await t.scalar('SELECT count(*) FROM "' + table + '" WHERE "' + editColumn + '" LIKE \'edited %\''));
      t.expect(edited === held.length, edited + ' of the ' + held.length + ' editable rows took the edit');
    }
  }
});
pageCase('a page read through a crafted index: a key the table holds in another spelling is read-only',
  phantom([['ADMIN', 'superuser'], ['admin', 'user']], [['ADMIN', 'superuser']]), 'acl', ['name', 'role'], 'role',
  ['ADMIN', 'admin'], ['admin'], 'role');
pageCase('a page read through a crafted index: a key the table does not hold is read-only',
  phantom([['ADMIN', 'superuser'], ['ghost', 'user']], [['ADMIN', 'superuser']]), 'acl', ['name', 'role'], 'role',
  ['ADMIN', 'ghost'], ['ghost'], 'role');
pageCase('a sound NOCASE key read through its covering index: every row editable',
  ACL + "; INSERT INTO acl VALUES ('ADMIN', 'superuser'), ('bob', 'user'), ('Carol', 'guest'), ('dave', 'admin'); CREATE INDEX acl_role ON acl (role);",
  'acl', ['name', 'role'], 'role', ['dave', 'Carol', 'ADMIN', 'bob'], [], 'role');
pageCase('a sound typeless key of every storage class read through a covering index: every row editable',
  'CREATE TABLE k (a, v TEXT, PRIMARY KEY (a)) WITHOUT ROWID; INSERT INTO k VALUES ' +
  "(1, 'a'), (2.5, 'b'), (2.0, 'c'), (-0.0, 'd'), (9007199254740993, 'e'), (-9223372036854775808, 'f'), (1e300, 'g'), " +
  "('t', 'h'), (x'00ff', 'i'), ('', 'j'), ('é日本😀', 'k'), ('T', 'l'); CREATE INDEX k_v ON k (v);",
  'k', ['a', 'v'], 'v', null, [], 'v');
// A UTF-16 database's page is read without the cell helpers (UTF-8 only), the
// other way the page's integers reach the check.
pageCase('a sound typeless key of every storage class in a UTF-16 database read through a covering index: every row editable',
  "PRAGMA encoding = 'UTF-16le'; CREATE TABLE k (a, v TEXT, PRIMARY KEY (a)) WITHOUT ROWID; INSERT INTO k VALUES " +
  "(1, 'a'), (2.5, 'b'), (2.0, 'c'), (-0.0, 'd'), (9007199254740993, 'e'), (-9223372036854775808, 'f'), (1e300, 'g'), " +
  "('t', 'h'), (x'00ff', 'i'), ('', 'j'), ('é日本😀', 'k'), ('T', 'l'); CREATE INDEX k_v ON k (v);",
  'k', ['a', 'v'], 'v', null, [], 'v');
pageCase('a sound REAL key read through a covering index: every row editable',
  "CREATE TABLE r (a REAL, v TEXT, PRIMARY KEY (a)) WITHOUT ROWID; INSERT INTO r VALUES (2.0, 'x'), (3.5, 'y'), (1e-300, 'z'), (-7, 'w'); CREATE INDEX r_v ON r (v);",
  'r', ['a', 'v'], 'v', null, [], 'v');
pageCase('a sound two-member key, DESC and NOCASE, read through a covering index: every row editable',
  "CREATE TABLE m (a TEXT, b INTEGER, v TEXT, PRIMARY KEY (a COLLATE NOCASE DESC, b DESC)) WITHOUT ROWID; " +
  "INSERT INTO m VALUES ('x', 1, 'p'), ('X2', 2, 'q'), ('y', 9007199254740993, 'r'), ('Ω', -1, 's'); CREATE INDEX m_v ON m (v);",
  'm', ['a', 'b', 'v'], 'v', ['x', 'X2', 'y', 'Ω'], [], 'v');
pageCase('a sound NOCASE key in a UTF-16 database read through its covering index: every row editable',
  "PRAGMA encoding = 'UTF-16le'; " + ACL + "; INSERT INTO acl VALUES ('ÉCOLE', 'a'), ('straße', 'b'), ('日本', 'c'), ('😀', 'd'), ('Zed', 'e'); CREATE INDEX acl_role ON acl (role);",
  'acl', ['name', 'role'], 'role', ['ÉCOLE', 'straße', '日本', '😀', 'Zed'], [], 'role');
pageCase('a sound key read in its own order: every row editable',
  ACL + "; INSERT INTO acl VALUES ('ADMIN', 'superuser'), ('bob', 'user');", 'acl', ['name', 'role'], null, ['ADMIN', 'bob'], [], 'role');

/**
 * Run one case through `invoke(method, ...payload)`, which answers the
 * method's data or throws with the worker's message, over a file seeded with
 * the case's schema. codec: history-codec.ts encodeCellEdits and encodeRowIds,
 * row-identity.ts encodePrimaryKeyRecordId.
 */
export async function runKeyTwinCase(invoke, kase, codec) {
  const expect = (condition, message) => { if (!condition) throw new Error(kase.name + ': ' + message); };
  const rows = async (sql) => ((await invoke('runQuery', sql))[0]?.rows ?? []).map((row) => Array.from(row, (v) => (typeof v === 'bigint' ? String(v) : v)));
  // Every row exactly (quote() keeps the storage class: 1 and 1.0 differ), in
  // an order no collation decides.
  const names = (await rows("SELECT name FROM pragma.pragma_table_info('" + kase.table + "')")).map((row) => row[0]);
  const cell = (name) => '"' + name.replace(/"/g, '""') + '"';
  const snapshot = async () => JSON.stringify((await rows('SELECT ' + names.map((name) =>
    "CASE typeof(" + cell(name) + ") WHEN 'blob' THEN 'blob ' || length(" + cell(name) + ") ELSE quote(" + cell(name) + ') END').join(" || ' | ' || ") +
    ' FROM ' + cell(kase.table))).map((row) => row[0]).sort());
  const t = {
    invoke,
    expect,
    rows,
    snapshot,
    scalar: async (sql) => (await rows(sql))[0]?.[0],
    id: (columns, values) => codec.encodePrimaryKeyRecordId(columns, values),
    edit: (table, updates) => invoke('updateCellBatch', table, codec.encodeCellEdits(table, updates), null, null, null, null, null),
    del: (table, ids) => invoke('deleteRows', table, codec.encodeRowIds(ids), null),
    /** A grid page with its record ids first, as the page asks for one. */
    page: (table, columns, orderBy) => invoke('fetchTableData', table, {
      columns: ['rowid', ...columns], limit: 100, offset: 0, ...(orderBy ? { orderBy, orderDir: 'ASC' } : {})
    })
  };
  const prepared = kase.prepare ? await kase.prepare(t) : undefined;
  if (!kase.refuses) {
    await kase.act(t, prepared);
    return;
  }
  const before = await snapshot();
  let outcome;
  try {
    outcome = 'accepted, answering ' + JSON.stringify(await kase.act(t, prepared), (_, v) => (typeof v === 'bigint' ? String(v) : v));
  } catch (error) {
    outcome = String(error?.message ?? error);
  }
  const after = await snapshot();
  expect(REFUSAL.test(outcome), 'answered ' + outcome.slice(0, 300) + (after === before ? '' : '; the table became ' + after.slice(0, 300) + ' from ' + before.slice(0, 300)));
  expect(after === before, 'the refusal changed the table to ' + after.slice(0, 300) + ' from ' + before.slice(0, 300));
}
