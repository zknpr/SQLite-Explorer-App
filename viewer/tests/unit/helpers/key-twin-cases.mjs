/**
 * Primary-key writes on WITHOUT ROWID tables whose key b-tree is not strictly
 * increasing under the key's own comparison: crafted files (rows 'A' and 'a'
 * written under BINARY and the key declared COLLATE NOCASE after it, a key
 * narrowed over duplicates by writable_schema, a covering index that lacks a
 * row). SQLite finds a key there by more than one search (the statement's
 * WHERE, then the write's own reseek), and they can land on different rows:
 * every write by key, every replay and every cell read by key must refuse and
 * leave the file as it was; on sound tables the same calls land exactly as
 * they did, a key named in another case of a NOCASE key included.
 *
 * Shared by key_twin_writes.test.ts (WebAssembly) and the native lane
 * (scripts/lib/native-key-twins.mjs). A case: schema SQL (run on a seed
 * connection, then the file is opened), and run(t), which throws an Error
 * naming the first expectation that failed. A case marked outside needs
 * another connection to the file (codec.outside), which only the native lane
 * has: a WebAssembly database is a copy no other connection reaches.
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
// lands on 'm' first (both engines, SQLite 3.54.1). So no edit or key move may
// rest on such a lookup. A plain one-row UPDATE of another column writes where
// its WHERE stopped.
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
  // The history compares the key declaration before it reaches the first write.
  refusal: /^folded\.v: Cell changed outside SQLite Explorer history; undo\/redo was not applied\.$/,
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
  refusal: /^folded: Row changed outside SQLite Explorer history; undo\/redo was not applied\.$/,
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

// The key order read between requests (worker.js startKeyOrderBackground):
// the engine reads the key order of a table a page showed once it is idle, in
// a session that holds work (or, natively, in WAL mode with none open). A
// sound table's edit gives the session its work; a page of the table, then
// idle time; what the read found out of order is never kept.
const SIDE = "; CREATE TABLE side (k TEXT, v TEXT, PRIMARY KEY (k)) WITHOUT ROWID; INSERT INTO side VALUES ('s', 'side')";
const IDLE_MS = 400;
/** A page of table, then long enough idle for the engine to read its key order (worker.js KEY_ORDER_IDLE_MS is 100). */
const shownAndIdle = async (t, table, columns) => {
  await t.page(table, columns);
  await new Promise((resolve) => setTimeout(resolve, IDLE_MS));
};
KEY_TWIN_CASES.push({
  name: 'an edit after the key order of the twins was read between requests',
  schema: TWIN3 + SIDE,
  table: 'folded',
  refuses: true,
  async prepare(t) {
    await t.edit('side', [{ rowId: t.id(K, ['s']), column: 'v', value: 'work' }]);
    await shownAndIdle(t, 'folded', ['a', 'v']);
  },
  act: (t) => t.edit('folded', [{ rowId: t.id(A, ['A']), column: 'v', value: 'edited' }])
});

// The key order an edit read is kept across console statements that cannot
// change it (worker.js consoleStatementKeepsKeyOrder) and dropped by those
// that can. Each case: a console savepoint takes the twin away with writes of
// rows alone, an edit reads the table in order, and the console statement the
// case names brings the twin back.
const REPAIRED = "SAVEPOINT repair; DELETE FROM folded; INSERT INTO folded VALUES ('A', 'upper A'), ('b', 'lower b')";
/** A console run, failing the case when it did not end as expected (error: whether it should fail). */
const consoleRun = async (t, sql, error = false) => {
  const answer = await t.invoke('runConsole', sql, {});
  t.expect(Boolean(answer.error) === error, 'the console run ' + JSON.stringify(sql) + ' answered ' + JSON.stringify(answer.error ?? 'no error'));
  return answer;
};

/** background: the key order of the repaired table is read between requests (SIDE) rather than by an edit. */
const twinBroughtBack = (name, extra, bringBack, error, background = false) => KEY_TWIN_CASES.push({
  name: background ? name.replace('a verified edit', 'a read between requests') : name,
  schema: TWIN3 + extra + (background ? SIDE : ''),
  table: 'folded',
  refuses: true,
  async prepare(t) {
    await consoleRun(t, REPAIRED);
    if (background) await shownAndIdle(t, 'folded', ['a', 'v']);
    else await t.edit('folded', [{ rowId: t.id(A, ['A']), column: 'v', value: 'while repaired' }]);
    await consoleRun(t, bringBack, error);
    t.expect(Number(await t.scalar('SELECT count(*) FROM folded')) === 3, 'the twin did not come back');
  },
  act: (t) => t.edit('folded', [{ rowId: t.id(A, ['A']), column: 'v', value: 'edited' }])
});
for (const background of [false, true]) {
  twinBroughtBack('an edit after a console ROLLBACK TO brought back a twin a verified edit did not see', '', 'ROLLBACK TO repair; RELEASE repair', false, background);
  twinBroughtBack('an edit after a console ROLLBACK brought back a twin a verified edit did not see', '', 'ROLLBACK', false, background);
  twinBroughtBack('an edit after an INSERT OR ROLLBACK conflict brought back a twin a verified edit did not see', '',
    "INSERT OR ROLLBACK INTO folded VALUES ('B', 'upper B'), ('b', 'again')", true, background);
  twinBroughtBack('an edit after a schema ON CONFLICT ROLLBACK brought back a twin a verified edit did not see',
    '; CREATE TABLE rb (x UNIQUE ON CONFLICT ROLLBACK); INSERT INTO rb VALUES (1)', 'INSERT INTO rb VALUES (1)', true, background);
  twinBroughtBack("an edit after a trigger's RAISE(ROLLBACK) brought back a twin a verified edit did not see",
    "; CREATE TABLE rr (x); CREATE TRIGGER rr_r BEFORE INSERT ON rr BEGIN SELECT RAISE(ROLLBACK, 'no'); END",
    'INSERT INTO rr VALUES (1)', true, background);
}

// A relabel: the key read in order under BINARY, then declared NOCASE over
// 'A' and 'a'. With schema_version moved, the connection compares the key as
// NOCASE and the edit must read the key order again; without, it keeps
// comparing it as BINARY (pragma_index_xinfo says so), and the edit lands on
// 'A' alone, as a write on a sound key does.
const RELABELED = FOLDED_BINARY + "; INSERT INTO folded VALUES ('A', 'upper A'), ('a', 'lower a'), ('b', 'lower b')";
const keyCollation = (t) => t.scalar("SELECT coll FROM pragma_index_xinfo('sqlite_autoindex_folded_1') WHERE key = 1");
/** Runs sql on another connection to the file, with this one's session committed around it (native only). */
const fromOutside = async (t, sql) => {
  await consoleRun(t, 'COMMIT');
  t.outside(sql);
  await consoleRun(t, 'BEGIN');
};
/** background: the key order read in order between requests (SIDE) rather than by an edit. */
const relabelCase = (name, outside, bump, background = false) => KEY_TWIN_CASES.push({
  name: background ? name.replace('an edit after', 'an edit after a read between requests, then') : name,
  schema: RELABELED + (background ? SIDE : ''),
  table: 'folded',
  refuses: bump,
  outside,
  async prepare(t) {
    if (background) {
      await t.edit('side', [{ rowId: t.id(K, ['s']), column: 'v', value: 'work' }]);
      await shownAndIdle(t, 'folded', ['a', 'v']);
    } else {
      await t.edit('folded', [{ rowId: t.id(A, ['A']), column: 'v', value: 'read in order' }]);
    }
    const version = Number(await t.scalar('PRAGMA schema_version'));
    const sql = relabel('folded', FOLDED_NOCASE) + (bump ? ' PRAGMA schema_version = ' + (version + 1) + ';' : '');
    if (outside) await fromOutside(t, sql);
    else await consoleRun(t, sql);
    const collation = await keyCollation(t);
    t.expect(collation === (bump ? 'NOCASE' : 'BINARY'), 'the connection compares the key as ' + collation);
  },
  async act(t) {
    const answer = await t.edit('folded', [{ rowId: t.id(A, ['A']), column: 'v', value: 'edited' }]);
    if (bump) return answer;
    const rows = await t.rows('SELECT a, v FROM folded ORDER BY CAST(a AS BLOB)');
    t.expect(JSON.stringify(rows) === JSON.stringify([['A', 'edited'], ['a', 'lower a'], ['b', 'lower b']]), 'the edit left ' + JSON.stringify(rows));
    return answer;
  }
});
for (const background of [false, true]) {
  relabelCase('an edit after this connection relabeled the key and moved schema_version', false, true, background);
  relabelCase('an edit after this connection relabeled the key and left schema_version: BINARY still, the edit lands on A alone', false, false, background);
  relabelCase('an edit after another connection relabeled the key and moved schema_version', true, true, background);
  relabelCase('an edit after another connection relabeled the key and left schema_version: BINARY still, the edit lands on A alone', true, false, background);
}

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

// The key-order read names each key column through its table where it orders
// the rows: a key column named as one of the read's own aliases (c0, C1) is
// still the column, so a table out of order under such a key refuses, and a
// sound one edits.
const ALIASED_BINARY = 'CREATE TABLE aliased (C1 INTEGER, c0 TEXT, v TEXT, PRIMARY KEY (C1 DESC, c0)) WITHOUT ROWID';
const ALIASED_NOCASE = 'CREATE TABLE aliased (C1 INTEGER, c0 TEXT, v TEXT, PRIMARY KEY (C1 DESC, c0 COLLATE NOCASE)) WITHOUT ROWID';
const ALIASED = [{ identifier: 'C1', declaredType: 'INTEGER', position: 1 }, { identifier: 'c0', declaredType: 'TEXT', position: 2 }];
const ALONE_BINARY = 'CREATE TABLE alone (c0 TEXT, v TEXT, PRIMARY KEY (c0)) WITHOUT ROWID';
const ALONE_NOCASE = 'CREATE TABLE alone (c0 TEXT, v TEXT, PRIMARY KEY (c0 COLLATE NOCASE)) WITHOUT ROWID';
// [B, a, c] holds no two keys NOCASE finds equal: only the walk of the key
// b-tree itself sees it out of order, which a read that sorted would not.
refuse('an edit by a key whose column is named c0 ([B, a, c], c)',
  ALONE_BINARY + "; INSERT INTO alone VALUES ('B', 'upper B'), ('a', 'lower a'), ('c', 'lower c'); " + relabel('alone', ALONE_NOCASE), 'alone',
  (t) => t.edit('alone', [{ rowId: t.id(key('c0'), ['c']), column: 'v', value: 'edited' }]));
refuse('an edit by a key whose columns are named C1 and c0 ([1 A, 1 a, 1 b], 1 b)',
  ALIASED_BINARY + "; INSERT INTO aliased VALUES (1, 'A', 'upper A'), (1, 'a', 'lower a'), (1, 'b', 'lower b'); " + relabel('aliased', ALIASED_NOCASE), 'aliased',
  (t) => t.edit('aliased', [{ rowId: t.id(ALIASED, [1n, 'b']), column: 'v', value: 'edited' }]));
KEY_TWIN_CASES.push({
  name: 'a sound key whose columns are named C1 and c0: every row edits',
  schema: ALIASED_NOCASE + "; INSERT INTO aliased VALUES (2, 'b', 'one'), (1, 'A', 'two'), (1, 'b', 'three'), (0, 'a', 'four')",
  table: 'aliased',
  refuses: false,
  async act(t) {
    const keys = [[2n, 'b'], [1n, 'A'], [1n, 'b'], [0n, 'a']];
    await t.edit('aliased', keys.map((k, i) => ({ rowId: t.id(ALIASED, k), column: 'v', value: 'edited ' + i })));
    const edited = Number(await t.scalar("SELECT count(*) FROM aliased WHERE v LIKE 'edited %'"));
    t.expect(edited === keys.length, edited + ' of ' + keys.length + ' rows edited');
  }
});

// PRAGMA reverse_unordered_selects (a console statement) reverses a SELECT
// with no ORDER BY: the read of a key b-tree's order walks the key's own
// index in the key's order whatever it says. A key stored backwards ([c, b, a])
// refuses with it on and off, and a sound table stays editable, whether an edit
// reads it or the engine read it between requests.
const BACKWARDS = 'CREATE TABLE backwards (a TEXT, v TEXT, PRIMARY KEY (a DESC)) WITHOUT ROWID; ' +
  "INSERT INTO backwards VALUES ('a', 'one'), ('b', 'two'), ('c', 'three'); " +
  relabel('backwards', 'CREATE TABLE backwards (a TEXT, v TEXT, PRIMARY KEY (a)) WITHOUT ROWID');
for (const reverse of ['ON', 'OFF']) {
  for (const background of [false, true]) {
    KEY_TWIN_CASES.push({
      name: 'a key stored backwards under PRAGMA reverse_unordered_selects = ' + reverse + ' ([c, b, a], b)' +
        (background ? ', after the engine read the table between requests' : ''),
      schema: BACKWARDS + SIDE,
      table: 'backwards',
      refuses: true,
      async prepare(t) {
        await consoleRun(t, 'PRAGMA reverse_unordered_selects = ' + reverse);
        if (!background) return;
        await t.edit('side', [{ rowId: t.id(K, ['s']), column: 'v', value: 'work' }]);
        await shownAndIdle(t, 'backwards', ['a', 'v']);
      },
      act: (t) => t.edit('backwards', [{ rowId: t.id(A, ['b']), column: 'v', value: 'edited' }])
    });
  }
}
for (const background of [false, true]) {
  KEY_TWIN_CASES.push({
    name: 'a sound NOCASE key under PRAGMA reverse_unordered_selects = ON: an edit by key lands' +
      (background ? ', after the engine read the table between requests' : ''),
    schema: SOUND + SIDE,
    table: 's',
    refuses: false,
    async act(t) {
      await consoleRun(t, 'PRAGMA reverse_unordered_selects = ON');
      if (background) {
        await t.edit('side', [{ rowId: t.id(K, ['s']), column: 'v', value: 'work' }]);
        await shownAndIdle(t, 's', ['a', 'v']);
      }
      await t.edit('s', [{ rowId: t.id(S, ['Alpha']), column: 'v', value: 'edited' }]);
      t.expect(await t.scalar("SELECT v FROM s WHERE a = 'Alpha'") === 'edited', 'the edit of Alpha did not land');
    }
  });
}

/**
 * Pages read through a covering index a crafted file points at another
 * table's rows: acl_role's root page is a donor's index, so a page of acl
 * sorted by role, which SQLite reads from that index, lists the donor's rows
 * (PRAGMA integrity_check: "wrong # of entries in index acl_role"). A row it
 * lists under a key the table holds only in another spelling ('admin' over
 * 'ADMIN', the key COLLATE NOCASE), and one whose key the table does not hold at all, must come back read-only and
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
const pageCase = (name, schema, table, columns, orderBy, shown, unheld, editColumn) => [false, true].forEach((background) => KEY_TWIN_CASES.push({
  // background: the table's key order read between requests first
  // (worker.js startKeyOrderBackground), in a session that holds work (SIDE);
  // the page checks its keys all the same.
  name: background ? name + ', after the engine read the table between requests' : name,
  schema: background ? schema + SIDE : schema,
  table, refuses: false,
  async prepare(t) {
    if (!background) return;
    await t.edit('side', [{ rowId: t.id(K, ['s']), column: 'v', value: 'work' }]);
    await shownAndIdle(t, table, columns);
  },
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
}));
pageCase('a page read through a crafted index: a key the table holds in another spelling is read-only',
  phantom([['ADMIN', 'superuser'], ['admin', 'user']], [['ADMIN', 'superuser']]), 'acl', ['name', 'role'], 'role',
  ['ADMIN', 'admin'], ['admin'], 'role');
pageCase('a page read through a crafted index: a key the table does not hold is read-only',
  phantom([['ADMIN', 'superuser'], ['ghost', 'user']], [['ADMIN', 'superuser']]), 'acl', ['name', 'role'], 'role',
  ['ADMIN', 'ghost'], ['ghost'], 'role');
// The same through a UNIQUE constraint's own index (sqlite_autoindex_acl_1,
// the first of acl's constraints), which SQLite reads for a page sorted by
// role as it reads a CREATE INDEX.
const uniquePhantom = (donorRows, aclRows) =>
  'CREATE TABLE donor (name TEXT, role TEXT UNIQUE, PRIMARY KEY (name)) WITHOUT ROWID; INSERT INTO donor VALUES ' +
  donorRows.map(([n, r]) => '(' + q(n) + ', ' + q(r) + ')').join(', ') +
  '; CREATE TABLE acl (name TEXT, role TEXT UNIQUE, PRIMARY KEY (name COLLATE NOCASE)) WITHOUT ROWID; INSERT INTO acl VALUES ' +
  aclRows.map(([n, r]) => '(' + q(n) + ', ' + q(r) + ')').join(', ') + '; PRAGMA writable_schema = ON; ' +
  "UPDATE sqlite_schema SET rootpage = (SELECT rootpage FROM sqlite_schema WHERE name = 'sqlite_autoindex_donor_1') WHERE name = 'sqlite_autoindex_acl_1'; " +
  "DELETE FROM sqlite_schema WHERE tbl_name = 'donor'; PRAGMA writable_schema = OFF;";
pageCase('a page read through a crafted UNIQUE constraint index: a key the table holds in another spelling is read-only',
  uniquePhantom([['ADMIN', 'superuser'], ['admin', 'user']], [['ADMIN', 'superuser']]), 'acl', ['name', 'role'], 'role',
  ['ADMIN', 'admin'], ['admin'], 'role');
// The same with a typeless key: the index lists a number of the other
// storage class than the table holds (REAL 1.0 over INTEGER 1, and the
// reverse), which an edit by key, comparing numbers by value, finds.
const numericPhantom = (donorKey, aclKey) =>
  'CREATE TABLE donor (k, role TEXT, PRIMARY KEY (k)) WITHOUT ROWID; INSERT INTO donor VALUES (' + donorKey + ", 'user'); " +
  'CREATE INDEX donor_role ON donor (role); CREATE TABLE acl (k, role TEXT, PRIMARY KEY (k)) WITHOUT ROWID; ' +
  'INSERT INTO acl VALUES (' + aclKey + ", 'superuser'); CREATE INDEX acl_role ON acl (role); PRAGMA writable_schema = ON; " +
  "UPDATE sqlite_schema SET rootpage = (SELECT rootpage FROM sqlite_schema WHERE name = 'donor_role') WHERE name = 'acl_role'; " +
  "DELETE FROM sqlite_schema WHERE tbl_name = 'donor'; PRAGMA writable_schema = OFF;";
pageCase('a page read through a crafted index: REAL 1.0 listed over the table\'s INTEGER 1 is read-only',
  numericPhantom('1.0', '1'), 'acl', ['k', 'role'], 'role', ['1'], ['1'], 'role');
pageCase('a page read through a crafted index: INTEGER 1 listed over the table\'s REAL 1.0 is read-only',
  numericPhantom('1', '1.0'), 'acl', ['k', 'role'], 'role', ['1'], ['1'], 'role');
pageCase('a page read through a crafted index: REAL 5.0 listed over the table\'s INTEGER 5 is read-only',
  numericPhantom('5.0', '5'), 'acl', ['k', 'role'], 'role', ['5'], ['5'], 'role');
pageCase('a sound typeless key of INTEGERs and integral REALs read through a covering index: every row editable',
  "CREATE TABLE k (a, v TEXT, PRIMARY KEY (a)) WITHOUT ROWID; INSERT INTO k VALUES (1, 'a'), (2.0, 'b'), (5, 'c'), (-0.0, 'd'), (1e15, 'f'), (9007199254740992, 'g'), (-3.0, 'h'), (7, 'i'); CREATE INDEX k_v ON k (v);",
  'k', ['a', 'v'], 'v', null, [], 'v');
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
 * row-identity.ts encodePrimaryKeyRecordId; intent: before every write by key
 * and every cell read by key, a page of its table and the page's word that it
 * is about to be edited (worker.js startKeyOrderRead), as the grid sends them,
 * so that the key order is read between requests and the write joins that
 * read or finds what it read kept: every case must end exactly as without.
 */
export async function runKeyTwinCase(invoke, kase, codec) {
  const expect = (condition, message) => { if (!condition) throw new Error(kase.name + ': ' + message); };
  // Read through the console, whose reads keep the key order a write read
  // (worker.js consoleStatementKeepsKeyOrder): runQuery is not a console run,
  // and the worker drops the key order after one, so a read that way before
  // the act would make every case read the key order afresh.
  const rows = async (sql) => {
    const answer = await invoke('runConsole', sql, {});
    if (answer.error) throw new Error(kase.name + ': ' + sql.slice(0, 80) + ': ' + answer.error);
    return (answer.results.at(-1)?.rows ?? []).map((row) => Array.from(row, (v) => (typeof v === 'bigint' ? String(v) : v)));
  };
  // Every row exactly (quote() keeps the storage class: 1 and 1.0 differ), in
  // an order no collation decides.
  const names = (await rows("SELECT name FROM pragma.pragma_table_info('" + kase.table + "')")).map((row) => row[0]);
  const cell = (name) => '"' + name.replace(/"/g, '""') + '"';
  const snapshot = async () => JSON.stringify((await rows('SELECT ' + names.map((name) =>
    "CASE typeof(" + cell(name) + ") WHEN 'blob' THEN 'blob ' || length(" + cell(name) + ") ELSE quote(" + cell(name) + ') END').join(" || ' | ' || ") +
    ' FROM ' + cell(kase.table))).map((row) => row[0]).sort());
  /** codec.intent: a page of table, then the page's word that it is about to be edited. */
  const tell = async (table) => {
    if (codec.intent !== true) return;
    await invoke('fetchTableData', table, { columns: ['rowid'], limit: 1, offset: 0 });
    await invoke('startKeyOrderRead', table);
    // The page's next message comes in a later task (on WebAssembly a slice
    // of the read runs first, which reads one of these small tables whole).
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const KEYED = new Set(['updateCell', 'replaceOversizedCell']);
  const t = {
    invoke: async (method, ...payload) => {
      if (KEYED.has(method)) await tell(payload[0]);
      else if (method === 'getCellMetadata') await tell(payload[0]?.table);
      else if (method === 'undoHistoryEntry' || method === 'redoHistoryEntry') await tell(kase.table);
      return invoke(method, ...payload);
    },
    expect,
    /** Another connection's statements on the file (codec.outside; native only). */
    outside: (sql) => {
      if (typeof codec.outside !== 'function') throw new Error(kase.name + ': no other connection on this engine');
      codec.outside(sql);
    },
    rows,
    snapshot,
    scalar: async (sql) => (await rows(sql))[0]?.[0],
    id: (columns, values) => codec.encodePrimaryKeyRecordId(columns, values),
    edit: async (table, updates) => {
      await tell(table);
      return invoke('updateCellBatch', table, codec.encodeCellEdits(table, updates), null, null, null, null, null);
    },
    del: async (table, ids) => {
      await tell(table);
      return invoke('deleteRows', table, codec.encodeRowIds(ids), null);
    },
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
  expect((kase.refusal ?? REFUSAL).test(outcome), 'answered ' + outcome.slice(0, 300) + (after === before ? '' : '; the table became ' + after.slice(0, 300) + ' from ' + before.slice(0, 300)));
  expect(after === before, 'the refusal changed the table to ' + after.slice(0, 300) + ' from ' + before.slice(0, 300));
}
