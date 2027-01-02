/**
 * Engine-side history: batch cell edits, row deletes, inserts and imports,
 * and their undo and redo, written set based inside SQLite, with the history
 * kept in TEMP tables of the same connection. Shared by both engines (the
 * WebAssembly worker and the native sidecar run this same file).
 *
 * Why. Each of these operations used to be a loop of JavaScript per row: read
 * the prior state, build the statement, bind, write, read back, and hand the
 * prior and post states to the page, which sent them back with every undo and
 * redo. Natively that loop runs in the sidecar's QuickJS, which has no JIT,
 * and the history crossed the page, the shell and Tauri on every operation.
 * Here the request crosses ONCE as a bound JSON text (src/core/history-codec.ts),
 * SQLite expands it (jsonb_each), captures the priors into a TEMP table in the
 * same savepoint and writes set based; undo and redo send only the entry's
 * id. The spike that proved this shape is spike/engine-bulk.
 *
 * Where TEMP lives. The WebAssembly engine keeps TEMP in its in-memory
 * filesystem. The native engine sets temp_store = MEMORY at open (worker.js
 * initializeDatabase): otherwise its TEMP tables spill to an unlinked file in
 * TMPDIR, where the history of a user's edits (prior values included) would sit
 * on disk outside the database's own directory.
 *
 * What survives what. TEMP objects belong to the connection: a Save (native
 * COMMIT; the WebAssembly export, which uses the backup API and keeps the
 * connection) keeps them; a ROLLBACK takes back the TEMP objects and rows made
 * since its transaction began, so an entry made since the last Save is gone
 * and its undo is refused as a conflict (the catalog row is the authority,
 * never the page's handle); a reopen (Refresh From Disk, Reload) starts a new
 * connection with none; a temp_store change drops every TEMP object, which is
 * why setPragma stays a history barrier.
 *
 * SQL text. TEMP object names are built only from integers this module mints
 * (entry ids, unit counts) or fixed words; table and column identifiers go
 * through escapeIdentifier; every value is bound. Nothing the page sends lands
 * in SQL text unquoted. json_each and jsonb_each are named in the pragma
 * schema (pragma.json_each), where only SQLite's own eponymous tables live: by
 * bare name, a file's own table of that name stands in for them
 * (engine_history_json_shadow.test.ts).
 *
 * Where an entry's history lives. An entry of at most SMALL_ENTRY_LIMIT cells
 * or rows is kept in the shared TEMP tables of its shape (sharedShape: a work
 * table its operation's SQL writes and reads, a store that keeps every such
 * entry by id); a larger one in a TEMP table of its own (temp."__sqlx_h<id>").
 * Shape names are built from the identity's width, the image column count and
 * whether a key moves, all integers or flags this module derives.
 */
import { escapeIdentifier, escapeMainIdentifier, joinExpressionTerms } from '../src/core/sql-utils.ts';
import { CellHistoryConflictError, CELL_HISTORY_CONFLICT_MESSAGE } from '../src/core/cell-history.ts';
import { RowHistoryConflictError } from '../src/core/row-history.ts';
import { HISTORY_VALUE_TAG as TAG } from '../src/core/history-codec.ts';

export const HISTORY_CATALOG = 'temp."__sqlx_history"';
const AT = 'temp."__sqlx_at"';
const UNIT_VIEW = '"__sqlx_unit"';
/** Prefix of every TEMP object this module makes (readImportSchemaVersion skips them). */
export const HISTORY_TEMP_PREFIX = '__sqlx_';
const CATALOG_COLUMNS = '"__sqlx_history"(id INTEGER PRIMARY KEY, kind TEXT NOT NULL, tbl TEXT NOT NULL, bytes NOT NULL, meta TEXT NOT NULL)';
const CATALOG_DDL = 'CREATE TEMP TABLE IF NOT EXISTS ' + CATALOG_COLUMNS;
/** CATALOG_DDL as temp.sqlite_schema keeps it (SQLite stores "CREATE TABLE" and the rest as written). */
const CATALOG_SQL = 'CREATE TABLE ' + CATALOG_COLUMNS;
/** The catalog's text, and how many triggers sit on a TEMP object named __sqlx_* (GLOB: _ is literal). */
const TEMP_OBJECTS_CHECK_SQL = "SELECT (SELECT sql FROM temp.sqlite_schema WHERE type = 'table' AND name = '__sqlx_history'), " +
  "(SELECT count(*) FROM temp.sqlite_schema WHERE type = 'trigger' AND tbl_name GLOB '__sqlx_*')";
/** Exponents whose pow(2.0, e) differs from 2^e by exact doubling and halving: 0 where pow is exact. */
const POW_CHECK_SQL = 'WITH RECURSIVE up(e, v) AS (VALUES (0, 1.0) UNION ALL SELECT e + 1, v * 2.0 FROM up WHERE e < 1023), ' +
  'down(e, v) AS (VALUES (-1, 0.5) UNION ALL SELECT e - 1, v * 0.5 FROM down WHERE e > -1074) ' +
  'SELECT count(*) FROM (SELECT e, v FROM up UNION ALL SELECT e, v FROM down) WHERE pow(2.0, e) IS NOT v';

const Q = escapeIdentifier;

/**
 * Entries of at most this many cells (an edit) or rows (a delete, an insert,
 * an import) keep their history in the shared TEMP tables of their shape
 * (sharedShape) rather than in a TEMP table of their own. A table of its own
 * is a CREATE TABLE per entry and a DROP TABLE per eviction, and any change
 * to a connection's schema expires every statement it has prepared, so each
 * one-cell edit recompiled the statements the connection keeps
 * (worker.js keptHistoryStatements), and the native shim's column probes,
 * keyed on the TEMP schema, missed on every operation. Past the limit the
 * copy into the shared store and back costs more than the table's own DDL.
 */
export const SMALL_ENTRY_LIMIT = 64;
/**
 * And of at most this many bytes. A shared entry is held twice while it is
 * copied into its store (the work table and the store), and again while a
 * replay copies it back, where an entry of its own is held once: a one-row
 * delete of a 300 MiB value kept 600. Past this the entry keeps a table of
 * its own. TEXT is counted at two bytes a stored byte (valueBytesSql), an
 * edit's new values at three a request character.
 */
export const SMALL_ENTRY_BYTES = 1024 * 1024;
/** SQLite's most columns a table may have (SQLITE_MAX_COLUMN, at its default in both engines' builds). */
const MAX_TABLE_COLUMNS = 2000;

/**
 * The TEMP check with an entry shape's two shared tables: the catalog's
 * text, the triggers on any TEMP object of this module, each shared table's
 * text (null when it is not a table), and the indexes on them that SQLite did
 * not make itself (sql IS NOT NULL).
 */
const SHAPE_CHECK_SQL = "SELECT (SELECT sql FROM temp.sqlite_schema WHERE type = 'table' AND name = '__sqlx_history') AS c, " +
  "(SELECT count(*) FROM temp.sqlite_schema WHERE type = 'trigger' AND tbl_name GLOB '__sqlx_*') AS t, " +
  "(SELECT sql FROM temp.sqlite_schema WHERE type = 'table' AND name = ?1) AS w, " +
  "(SELECT sql FROM temp.sqlite_schema WHERE type = 'table' AND name = ?2) AS s, " +
  "(SELECT count(*) FROM temp.sqlite_schema WHERE type = 'index' AND sql IS NOT NULL AND tbl_name IN (?1, ?2)) AS i";
/** A shared store's name, as sharedShape makes it: c<width>[m] for cells, r<width>_<columns> for rows. */
const STORE_NAME = /^__sqlx_s_(?:c([1-9]\d{0,3})(m?)|r([1-9]\d{0,3})_(\d{1,4}))$/;
const STORE_TABLES_SQL = "SELECT name, sql FROM temp.sqlite_schema WHERE type = 'table' AND name GLOB '__sqlx_s_*'";

/**
 * An entry table's columns and constraints, after its name: the one text an
 * entry's own table, a shape's work table and (with its id) its store use.
 * cells: width members, then the cell's column index, order, unit and the
 * prior and post values, then the moved key (moves). rows: the order, the
 * identity, then `images` image columns.
 */
function entryBody(kind, width, extra) {
  const ks = Array.from({ length: width }, (_, i) => 'k' + i);
  const members = ks.map((k) => k + ' NOT NULL').join(', ');
  if (kind === 'cells') {
    const ns = extra ? ks.map((_, i) => 'n' + i) : [];
    const columns = [...ks, 'c', 'seq', 'o', 'g', 'prior', 'post', ...ns];
    const declared = members + ', c INTEGER NOT NULL, seq INTEGER NOT NULL, o INTEGER, g INTEGER, prior, post' + (ns.length ? ', ' + ns.join(', ') : '');
    return {
      columns,
      own: declared + ', PRIMARY KEY (' + ks.join(', ') + ', c)) WITHOUT ROWID',
      stored: 'id INTEGER NOT NULL, ' + declared + ', PRIMARY KEY (id, ' + ks.join(', ') + ', c)) WITHOUT ROWID'
    };
  }
  const images = Array.from({ length: extra }, (_, i) => 'c' + i);
  const imageDeclared = images.length ? ', ' + images.join(', ') : '';
  return {
    columns: ['seq', ...ks, ...images],
    own: 'seq INTEGER PRIMARY KEY, ' + members + imageDeclared + ', UNIQUE (' + ks.join(', ') + '))',
    stored: 'id INTEGER NOT NULL, seq INTEGER NOT NULL, ' + members + imageDeclared + ', PRIMARY KEY (id, seq)) WITHOUT ROWID'
  };
}

/** The catalog's columns but the id, as the copy beside the connection keeps them (keepEntry). */
const KEPT_CATALOG_COLUMNS = ['kind', 'tbl', 'bytes', 'meta'];

/** A cells-js entry's own table, after its name (keepJsCells). */
const JS_CELLS_BODY = 'seq INTEGER PRIMARY KEY, cell TEXT NOT NULL)';

/**
 * The shapes made so far: texts of the integers alone, the same for every
 * connection. A 51-column row's were most of what an added row spent between
 * its statements in the native engine's interpreter.
 */
const sharedShapes = [];
const MAX_SHARED_SHAPES = 32;

/**
 * The shared TEMP tables of one entry shape: kind 'cells' (extra: whether
 * the edit moves a key) or 'rows' (extra: the image column count), of an
 * identity `width` members wide. The work table holds one operation's
 * history while the operation's own SQL (the same as for an entry's own
 * table) writes and reads it; the store keeps every small entry of the shape
 * by its id. Names are built from these integers only. Nothing found under
 * them is trusted: ensureTemp holds both to these texts.
 */
function sharedShape(kind, width, extra) {
  if (!Number.isSafeInteger(width) || width < 1 || width > 2000) throw new Error('Invalid history entry width ' + width);
  if (kind === 'rows' && (!Number.isSafeInteger(extra) || extra < 0 || extra > 2000)) throw new Error('Invalid history entry column count ' + extra);
  const suffix = kind === 'cells' ? 'c' + width + (extra ? 'm' : '') : 'r' + width + '_' + extra;
  const made = sharedShapes.find((shape) => shape.suffix === suffix);
  if (made !== undefined) return made;
  const body = entryBody(kind, width, kind === 'cells' ? Boolean(extra) : extra);
  const workName = '__sqlx_w_' + suffix;
  const storeName = '__sqlx_s_' + suffix;
  const work = 'temp."' + workName + '"';
  const store = 'temp."' + storeName + '"';
  const columns = body.columns.join(', ');
  const shape = Object.freeze({
    suffix,
    workName,
    storeName,
    work,
    store,
    columns,
    workDdl: 'CREATE TEMP TABLE IF NOT EXISTS "' + workName + '"(' + body.own,
    storeDdl: 'CREATE TEMP TABLE IF NOT EXISTS "' + storeName + '"(' + body.stored,
    // As temp.sqlite_schema keeps them.
    workSql: 'CREATE TABLE "' + workName + '"(' + body.own,
    storeSql: 'CREATE TABLE "' + storeName + '"(' + body.stored,
    // One entry's rows (?1) out of the store, into it from the work table, and back.
    clearWork: 'DELETE FROM ' + work,
    clearStored: 'DELETE FROM ' + store + ' WHERE id = ?1',
    storeWork: 'INSERT INTO ' + store + '(id, ' + columns + ') SELECT ?1, ' + columns + ' FROM ' + work,
    loadStored: 'INSERT INTO ' + work + '(' + columns + ') SELECT ' + columns + ' FROM ' + store + ' WHERE id = ?1'
  });
  if (sharedShapes.length >= MAX_SHARED_SHAPES) sharedShapes.length = 0;
  sharedShapes.push(shape);
  return shape;
}

/** The shape a store's name names, or null for a name sharedShape does not make. */
function shapeOfStore(name) {
  const m = STORE_NAME.exec(name);
  if (!m) return null;
  return m[1] !== undefined ? sharedShape('cells', Number(m[1]), m[2] === 'm') : sharedShape('rows', Number(m[3]), Number(m[4]));
}

/**
 * What one connection keeps at most, whatever its page asks: the page's undo
 * history (ModificationTracker) holds at most maxUndoMemory (512 MiB at the
 * setting's largest) and one entry over it, and fewer than 300 entries, and
 * drops what it lets go of (dropHistoryEntries). A page that never drops, or
 * sends no budget, is held here instead: past either bound a new entry is
 * refused, with nothing changed, rather than TEMP growing with every edit.
 */
export const MAX_HISTORY_ENTRIES = 4096;
export const MAX_HISTORY_BYTES = 1280 * 1024 * 1024;
/**
 * An entry's catalog row, written only within MAX_HISTORY_* (admitEntry): ?1 id, ?2 kind, ?3 table, ?4 meta, ?5 its bytes.
 * Its bytes are a column of their own: every small edit sums them, and read out of each entry's meta they
 * were a tenth of a one-cell edit with 160 entries kept.
 */
const ADMIT_ENTRY_SQL = 'INSERT INTO ' + HISTORY_CATALOG + '(id, kind, tbl, bytes, meta) SELECT ?1, ?2, ?3, ?5, ?4 WHERE ' +
  '(SELECT count(*) < ' + MAX_HISTORY_ENTRIES + ' AND coalesce(sum(bytes), 0) + ?5 <= ' + MAX_HISTORY_BYTES + ' FROM ' + HISTORY_CATALOG + ')';

/**
 * What carryEntries takes over a ROLLBACK at most: the entries' charged bytes,
 * and the work of reading their values back, where JSON is searched from the
 * start of a row for each value: w * (16 + w) steps for a row of w values.
 * Past either one the transaction stays open. Undos near the bounds took 4 to
 * 23 ms on an Apple-silicon Mac instead of 1 (1600 cells 10, a 0.9 MB value 8, a
 * row of 400 columns 23, most of it compiling), a one-cell edit's 1.1 instead of 0.2.
 */
export const MAX_CARRIED_BYTES = 1024 * 1024;
export const MAX_CARRIED_STEPS = 256 * 1024;

/** An entry id as this module minted it: a positive safe integer. */
export function assertHistoryId(id) {
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('A history entry id must be a positive safe integer');
  return id;
}
const entryTable = (id) => 'temp."__sqlx_h' + assertHistoryId(id) + '"';

/** The error a replay raises when the entry's own history is gone. */
export class HistoryEntryGoneError extends Error {
  constructor(table, kind) {
    super((table ? table + ': ' : '') + (kind === 'rows'
      ? 'Row changed outside SQLite Explorer history; undo/redo was not applied.'
      : CELL_HISTORY_CONFLICT_MESSAGE));
    this.name = kind === 'rows' ? 'RowHistoryConflictError' : 'CellHistoryConflictError';
    this.code = kind === 'rows' ? 'SQLITE_EXPLORER_ROW_HISTORY_CONFLICT' : 'SQLITE_EXPLORER_CELL_HISTORY_CONFLICT';
  }
}

/**
 * Exact stored-value equality in SQL: the storage class, then the value.
 * TEXT compares as its bytes (a NOCASE column would match 'A' to 'a');
 * REAL compares numerically, which is exact for doubles except that
 * 0.0 = -0.0, so a zero also compares its sign through atan2(x, -1.0):
 * +pi for +0.0, -pi for -0.0 (every text rendering prints -0.0 as 0.0).
 * INTEGER and BLOB compare with = (int64; memcmp and length).
 */
export function exactEq(a, b) {
  return '(typeof(' + a + ') = typeof(' + b + ') AND CASE typeof(' + a + ')' +
    " WHEN 'null' THEN 1" +
    " WHEN 'text' THEN CAST(" + a + ' AS BLOB) = CAST(' + b + ' AS BLOB)' +
    " WHEN 'real' THEN " + a + ' = ' + b + ' AND (' + a + ' <> 0 OR atan2(' + a + ', -1.0) = atan2(' + b + ', -1.0))' +
    ' ELSE ' + a + ' = ' + b + ' END)';
}

/**
 * exactEq(a, b) where every b holds storage class k: the same truth on every
 * row, with the CASE on the class resolved here, which SQLite then compiles
 * at about a third of exactEq's cost (a 51-column row: 0.13 ms against 0.39
 * ms in sql.js). k null: b's classes differ, exactEq itself.
 */
function exactEqOfClass(a, b, k) {
  switch (k) {
    case 'null': return a + ' IS NULL';
    case 'integer': return "(typeof(" + a + ") = 'integer' AND " + a + ' = ' + b + ')';
    case 'blob': return "(typeof(" + a + ") = 'blob' AND " + a + ' = ' + b + ')';
    case 'text': return "(typeof(" + a + ") = 'text' AND CAST(" + a + ' AS BLOB) = CAST(' + b + ' AS BLOB))';
    case 'real': return "(typeof(" + a + ") = 'real' AND " + a + ' = ' + b + ' AND (' + a + ' <> 0 OR atan2(' + a + ', -1.0) = atan2(' + b + ', -1.0)))';
    default: return exactEq(a, b);
  }
}

/**
 * SQLite's affinity of a declared type (datatype3.html 3.1), as the storage
 * classes a value keeps unchanged under it; null: no affinity, keeps all.
 */
function affinityKeeps(declaredType) {
  const t = String(declaredType ?? '').toUpperCase();
  if (t.includes('INT')) return ['null', 'integer', 'blob'];
  if (t.includes('CHAR') || t.includes('CLOB') || t.includes('TEXT')) return ['null', 'text', 'blob'];
  if (t === '' || t.includes('BLOB')) return null;
  if (t.includes('REAL') || t.includes('FLOA') || t.includes('DOUB')) return ['null', 'real', 'blob'];
  return ['null', 'integer', 'blob'];
}

/**
 * Whether a declared type gives its column INTEGER, NUMERIC or REAL affinity:
 * the affinities under which SQLite turns a value into a number. False for a
 * type that was not found (undefined), as for no affinity, TEXT and BLOB. The
 * types are worker.js readDeclaredColumnTypes's, where a STRICT table's ANY
 * column reads as no declared type.
 */
export function hasNumericAffinity(declaredType) {
  const keeps = declaredType === undefined ? null : affinityKeeps(declaredType);
  return keeps !== null && !keeps.includes('text');
}

/**
 * True of a value v that is a negative zero, or text a numeric affinity turns
 * into one ('-0.0', ' -0e0 ', '-1e-400'). Compared with a NUMERIC zero the
 * value takes numeric affinity for the comparison, so text converts exactly
 * where a numeric column would convert it; atan2(x, -1.0) is negative for -0.0
 * and positive for 0.0. Also true of '-0', which such a column stores as 0
 * whether or not it is replaced.
 */
export const negativeZeroSql = (v) => '(' + v + " = CAST(0 AS NUMERIC) AND typeof(" + v + ") IN ('real', 'text') " +
  'AND atan2(CAST(' + v + ' AS REAL), -1.0) < 0)';

/** CASE over a column index: WHEN k THEN valueOf(column k). */
function columnCase(indexSql, columns, valueOf) {
  if (columns.length === 1) return valueOf(columns[0], 0);
  return 'CASE ' + indexSql + ' ' + columns.map((c, k) => 'WHEN ' + k + ' THEN ' + valueOf(c, k)).join(' ') + ' END';
}

/** The bytes a value takes stored: TEXT and BLOB their octets, a number 8. */
const storedBytesSql = (v) => "CASE typeof(" + v + ") WHEN 'text' THEN octet_length(" + v + ") WHEN 'blob' THEN octet_length(" + v + ") " +
  "WHEN 'null' THEN 0 ELSE 8 END";

/** The undo-memory estimate of a stored value, as batch-update.ts counts a prior. */
const valueBytesSql = (v) => "CASE typeof(" + v + ") WHEN 'text' THEN 2 * octet_length(" + v + ") " +
  "WHEN 'blob' THEN octet_length(" + v + ") WHEN 'integer' THEN 8 WHEN 'real' THEN 8 ELSE 0 END";

/**
 * @param {object} env
 *   db(): the connection; nativeEngine: boolean;
 *   statements(): a createStatementCache() (run/rows/free);
 *   changes(): sqlite3_changes() of the last statement;
 *   savepoint(prefix) / rollbackSavepoint(name, context);
 *   runSingleStatement(sql); run(sql): one statement of our own text;
 *   checkUpdateProgram(table, columns, hasIntrinsicRowId): refuses an UPDATE
 *     trigger that writes the table, answers whether a set-based write may run;
 *   assertMutationHasNoUntrackedPrograms(operation, table, columns);
 *   beforeMainWrite(): called right before every write to a main table (the
 *     key-order read a write by key owes, worker.js keyOrderBeforeWrite);
 */
export function createEngineHistory(env) {
  let nextId = 1;
  /** SMALL_ENTRY_LIMIT, or the caller's (a test runs every case through either path: 0, or more than any case). */
  const smallEntryLimit = Number.isSafeInteger(env.smallEntryLimit) && env.smallEntryLimit >= 0 ? env.smallEntryLimit : SMALL_ENTRY_LIMIT;

  /**
   * The shared tables an entry of n cells or rows of this shape is kept in,
   * or null for a table of its own: past SMALL_ENTRY_LIMIT, and where the
   * store, which holds the entry's id beside the entry table's columns, would
   * pass SQLite's column limit.
   */
  function smallShape(kind, width, extra, n) {
    if (n > smallEntryLimit) return null;
    const columns = kind === 'cells' ? width + 6 + (extra ? width : 0) : 1 + width + extra;
    return columns + 1 > MAX_TABLE_COLUMNS ? null : sharedShape(kind, width, extra);
  }
  /** id -> { kind, table, columns? }: names a refusal when the catalog row is gone. Not the authority. */
  const named = new Map();
  /** pow(2.0, e) was checked exact on this connection (ensureTemp). */
  let powChecked = false;
  /**
   * Entries dropped while a transaction was open. TEMP is transactional, so a
   * ROLLBACK of that transaction (a Discard, the console's, an abort-class
   * failure, the native reply savepoint's) takes the DROP back and revives the
   * entry, whose handle the page no longer holds: it would keep its memory and
   * a place under MAX_HISTORY_* until reopen. settleDrops drops again what a
   * rollback revived, and forgets the list once no transaction is open (each
   * drop is then committed, or was made again outside one).
   */
  const pendingDrops = new Set();

  /**
   * The SQL value of a tagged element of JSON text x at [t, t + 1, t + 2].
   * Exact by construction: INTEGER as a JSON integer or decimal text through
   * CAST; REAL as m * 2^e, 2^e from pow (exact for every exponent: ensureTemp
   * checks it once per connection); -0.0 and the infinities by tag; TEXT a JSON
   * string; BLOB hex.
   * -0 stores what each engine binds it as today: REAL -0.0 natively, INTEGER
   * 0 on WebAssembly (sql.js binds a whole number as an integer); in a column
   * of numeric affinity editCells then stores 0 on both.
   * An unknown tag evaluates abs(-9223372036854775808), which raises "integer
   * overflow": the statement fails instead of storing a guess.
   */
  function decodeTagged(x, t) {
    const at = (i) => x + ' ->> ' + (t + i);
    return 'CASE ' + at(0) +
      ' WHEN ' + TAG.TEXT + ' THEN ' + at(1) +
      ' WHEN ' + TAG.INTEGER + ' THEN CAST(' + at(1) + ' AS INTEGER)' +
      ' WHEN ' + TAG.NULL + ' THEN NULL' +
      ' WHEN ' + TAG.REAL + ' THEN (' + at(1) + ') * pow(2.0, ' + at(2) + ')' +
      ' WHEN ' + TAG.NEG_ZERO + ' THEN ' + (env.nativeEngine ? '-0.0' : '0') +
      ' WHEN ' + TAG.POS_INF + ' THEN 9e999 WHEN ' + TAG.NEG_INF + ' THEN -9e999' +
      ' WHEN ' + TAG.TEXT_BYTES + ' THEN CAST(unhex(' + at(1) + ') AS TEXT)' +
      ' WHEN ' + TAG.BLOB + ' THEN unhex(' + at(1) + ')' +
      ' ELSE abs(-9223372036854775808) END';
  }

  /**
   * A rowid identity element: a JSON integer, or a nested tagged INTEGER (an
   * unsafe rowid). A JSON real such as 1.5 is neither: it decodes through the
   * tagged branch and fails there instead of naming row 1.
   */
  function decodeRowIdIdentity(x) {
    return "CASE json_type(" + x + ", '$[0]') WHEN 'integer' THEN " + x + ' ->> 0' +
      ' ELSE ' + decodeTagged('(' + x + ' -> 0)', 0) + ' END';
  }

  /**
   * The TEMP objects every operation needs; created inside its savepoint (a
   * rollback takes them back). Nothing found there is trusted: the console can
   * make TEMP objects of these names first. The catalog must be exactly the
   * one CATALOG_DDL makes, and no trigger may sit on any of this module's TEMP
   * objects, where it would run inside every write here; anything else is
   * refused, with nothing changed. 2^e for a REAL is computed (decodeTagged),
   * no longer read from a TEMP table a console could fill first (an edit of
   * 1.5 stored 21 through a planted temp.__sqlx_pow2); POW_CHECK_SQL proves
   * pow exact for every exponent, once per connection.
   */
  function ensureTemp(st, shape = null) {
    // Checked first, made only when missing: one statement, every operation.
    const read = () => (shape
      ? st.rows(SHAPE_CHECK_SQL, [shape.workName, shape.storeName])[0]
      : [...st.rows(TEMP_OBJECTS_CHECK_SQL, [])[0], null, null, 0]);
    let [catalogSql, triggers, workSql, storeSql, indexes] = read();
    if (catalogSql === null || (shape && (workSql === null || storeSql === null))) {
      st.run(CATALOG_DDL, []);
      if (shape) {
        st.run(shape.workDdl, []);
        st.run(shape.storeDdl, []);
      }
      [catalogSql, triggers, workSql, storeSql, indexes] = read();
    }
    if (catalogSql !== CATALOG_SQL || Number(triggers) !== 0 ||
        (shape && (workSql !== shape.workSql || storeSql !== shape.storeSql || Number(indexes) !== 0))) {
      throw tempChangedError();
    }
    if (!powChecked) {
      if (Number(st.rows(POW_CHECK_SQL, [])[0][0]) !== 0) {
        throw new Error('This engine does not compute powers of two exactly, so a REAL value could not be stored exactly. Nothing was changed.');
      }
      powChecked = true;
    }
  }

  function withSavepoint(prefix, context, fn) {
    // The name is minted here (createViewSavepointName: a counter, quoted),
    // so its statements are run as they are.
    const name = env.savepoint(prefix);
    const st = env.statements();
    try {
      env.run('SAVEPOINT ' + name);
    } catch (error) {
      st.free();
      throw error;
    }
    try {
      const result = fn(st);
      st.free();
      env.run('RELEASE ' + name);
      return result;
    } catch (error) {
      st.free();
      env.rollbackSavepoint(name, context);
      throw error;
    }
  }

  /**
   * Refuse to write a TEMP object of this module's whose catalog is not the
   * one CATALOG_DDL makes, or while a trigger sits on any of them: every
   * write here (an entry, a drop) would run it. `mayLack`: a missing catalog
   * passes (a drop with nothing to drop).
   */
  function assertTempUntouched(st, mayLack) {
    const [catalogSql, triggers] = st.rows(TEMP_OBJECTS_CHECK_SQL, [])[0];
    if ((catalogSql === null && mayLack) || catalogSql === CATALOG_SQL) {
      if (Number(triggers) === 0) return;
    }
    throw tempChangedError();
  }

  function tempChangedError() {
    return new Error(
      'The undo history\'s TEMP objects were changed outside SQLite Explorer (a TEMP object or trigger ' +
      'named __sqlx_*), so nothing was changed. Reload the database to start its undo history afresh.'
    );
  }

  /**
   * A small entry's history, from its shape's work table into its store under
   * the entry's id, inside the operation's savepoint. Rows a console left
   * under that id are taken out first: they are not the entry's.
   */
  function storeShared(st, shape, id, count, failure) {
    st.run(shape.clearStored, [id]);
    st.run(shape.storeWork, [id]);
    if (env.changes() !== count) throw failure();
    // The work table holds nothing past its operation: what stayed there would
    // be held past the entry's drop and charged to nothing (admitEntry counts
    // the catalog's entries).
    st.run(shape.clearWork, []);
  }

  /**
   * A small entry's history back into its shape's work table for a replay
   * (whose SQL reads it there as an entry's own table), checked as every
   * write here is (ensureTemp). Answers whether it holds exactly count rows.
   */
  function loadShared(st, shape, id, count) {
    ensureTemp(st, shape);
    st.run(shape.clearWork, []);
    try {
      st.run(shape.loadStored, [id]);
    } catch (error) {
      // Two rows of one identity under the id: not what this module stored.
      if (/UNIQUE constraint failed: __sqlx_w/.test(String(error?.message))) return false;
      throw error;
    }
    return env.changes() === count;
  }

  /** The shape an entry's catalog meta says it was kept in, or null for an entry with a table of its own. */
  function shapeOfEntry(kind, meta) {
    if (meta.shared !== true) return null;
    return kind === 'cells' ? sharedShape('cells', meta.width, meta.moves) : sharedShape('rows', meta.width, meta.columns.length);
  }

  /**
   * Forget the history of ids: drop each one's own table where it has one,
   * and delete its rows from every shared store this module made (a TEMP
   * table of a store's name that is not exactly that store is left alone:
   * nothing of this module's is in it).
   */
  function discardHistory(st, ids) {
    const json = JSON.stringify(ids);
    for (const id of ownTables(st, json)) st.run('DROP TABLE IF EXISTS ' + entryTable(id), []);
    for (const [name, sql] of st.rows(STORE_TABLES_SQL, [])) {
      const shape = shapeOfStore(String(name));
      if (shape === null || sql !== shape.storeSql) continue;
      st.run('DELETE FROM ' + shape.store + ' WHERE id IN (SELECT value FROM pragma.json_each(?1))', [json]);
    }
  }

  /**
   * The ids among json's whose entry keeps a table of its own
   * (temp."__sqlx_h<id>") by its catalog row, and which have one: a cells-js
   * entry, or a cells or rows entry not kept in a shared store. The name alone
   * says nothing: an entry kept in a shared store, or an id never minted, has
   * no table, and a TEMP table of that name is the console's, left alone. Read
   * before the catalog rows go (dropEntries, settleDrops), under the
   * caller's assertTempUntouched; no catalog, no entry and no table here.
   */
  function ownTables(st, json) {
    let rows;
    try {
      rows = st.rows('SELECT h.id, h.kind, h.meta FROM ' + HISTORY_CATALOG + ' AS h WHERE h.id IN (SELECT value FROM pragma.json_each(?1))' +
        " AND EXISTS (SELECT 1 FROM temp.sqlite_schema WHERE type = 'table' AND name = '__sqlx_h' || h.id)", [json]);
    } catch (error) {
      if (/no such table/i.test(String(error?.message))) return [];
      throw error;
    }
    const own = [];
    for (const [id, kind, metaText] of rows) {
      let meta = null;
      try {
        meta = typeof metaText === 'string' ? JSON.parse(metaText) : null;
      } catch {
        meta = null;
      }
      if (kind === 'cells-js' || ((kind === 'cells' || kind === 'rows') && meta !== null && typeof meta === 'object' && meta.shared !== true)) {
        own.push(Number(id));
      }
    }
    return own;
  }

  /**
   * The entry's catalog row, written only while the connection keeps fewer
   * than MAX_HISTORY_ENTRIES entries and the bytes it charges fit under
   * MAX_HISTORY_BYTES with theirs (one statement: the check and the write).
   * A refusal throws inside the operation's savepoint, which takes back
   * everything the entry wrote before it.
   */
  function admitEntry(st, id, kind, table, metaText, bytes) {
    for (let settled = false; ; settled = true) {
      st.run(ADMIT_ENTRY_SQL, [id, kind, table, metaText, bytes]);
      if (env.changes() === 1) return;
      // Entries a rollback revived after their drop hold no place here.
      if (!settled && pendingDrops.size > 0) {
        settleDrops();
        continue;
      }
      const [count, held] = st.rows('SELECT count(*), coalesce(sum(bytes), 0) FROM ' + HISTORY_CATALOG, [])[0].map(Number);
      throw new Error(
        'The engine already keeps ' + count + ' undo history entries (' + held + ' bytes); this change needs ' + bytes +
        ' more, past its ' + MAX_HISTORY_ENTRIES + '-entry, ' + MAX_HISTORY_BYTES + '-byte limit. Nothing was changed. ' +
        'Reload the database to clear its undo history.'
      );
    }
  }

  function mintId() {
    const id = nextId;
    nextId += 1;
    return id;
  }


  // ------------------------------------------------------------------ tables

  /**
   * What an operation needs to know about its table: its identity (rowid, with
   * the rowid alias if any, or the WITHOUT ROWID key members), and each
   * column's declared type. The identity comes from worker.js
   * resolveTableIdentity (which refuses a missing table and a shadowed rowid).
   */
  function identitySql(identity) {
    if (identity.kind === 'rowid') {
      return {
        width: 1,
        /** The stored identity of t's row, member i. */
        member: (_i, alias) => (alias ? alias + '.' : '') + 'rowid',
        /** t's row named by stored members values(i), compared as its key compares. */
        match: (alias, valueOf) => (alias ? alias + '.' : '') + 'rowid = ' + valueOf(0),
        hasIntrinsicRowId: true
      };
    }
    const columns = identity.columns;
    const keySql = (column, alias) => {
      const escaped = (alias ? alias + '.' : '') + Q(column.identifier);
      return column.collation === undefined ? escaped : escaped + ' COLLATE ' + Q(column.collation);
    };
    return {
      width: columns.length,
      member: (i, alias) => (alias ? alias + '.' : '') + Q(columns[i].identifier),
      match: (alias, valueOf) => columns.map((column, i) => keySql(column, alias) + ' = ' + valueOf(i)).join(' AND '),
      keySql,
      hasIntrinsicRowId: false
    };
  }

  /**
   * A stored key has values in order. Keep what those values name with the
   * entry, since another program can rebuild the table between transactions.
   * An INTEGER PRIMARY KEY names the rowid just as a declared key names its
   * members. A table with only the intrinsic rowid has no such column.
   */
  function historyIdentity(table, identity) {
    if (identity.kind === 'rowid') return { identity: 'rowid', width: 1, key: env.rowIdAliasColumn(table) ?? null };
    const key = identity.columns.map(({ identifier, declaredType, collation }) => [identifier, declaredType, collation ?? null]);
    return { identity: 'primaryKey', width: key.length, key };
  }

  function sameIdentity({ table, meta }, identity) {
    if (identity.kind !== meta.identity) return false;
    if (identity.kind === 'rowid') return meta.key === (env.rowIdAliasColumn(table) ?? null);
    return identity.columns.length === meta.width && identity.columns.every(({ identifier, declaredType, collation }, i) => {
      const [name, type, collate] = meta.key[i];
      return name === identifier && type === declaredType && collate === (collation ?? null);
    });
  }

  /**
   * The request's identity element e.id (JSON) matched against t's row, the way
   * buildRecordIdentityPredicate matches a record id: a rowid by value; a key
   * member under its key collation, with the value's affinity dropped (unary
   * plus), and held to the storage class the record id names (INTEGER to
   * INTEGER, REAL to INTEGER or REAL, TEXT to TEXT; BLOB unchecked).
   */
  function requestMatch(identity, idn, alias, idJson) {
    if (identity.kind === 'rowid') return alias + '.rowid = ' + decodeRowIdIdentity(idJson);
    // As many members as the key has (the worker held the request's key
    // columns to the declared key; a crafted element with more is refused).
    return "json_array_length(" + idJson + ", '$[0]') = " + identity.columns.length + ' AND ' + identity.columns.map((column, i) => {
      // The element's identity is its first member: [[tag, a, b], ...] for a key.
      const member = '(' + idJson + ' -> 0 -> ' + i + ')';
      const tag = member + ' ->> 0';
      const stored = alias + '.' + Q(column.identifier);
      return idn.keySql(column, alias) + ' = +(' + decodeTagged(member, 0) + ') AND ' +
        'CASE ' + tag +
        ' WHEN ' + TAG.INTEGER + " THEN typeof(" + stored + ") = 'integer'" +
        ' WHEN ' + TAG.REAL + " THEN typeof(" + stored + ") IN ('integer', 'real')" +
        ' WHEN ' + TAG.POS_INF + " THEN typeof(" + stored + ") IN ('integer', 'real')" +
        ' WHEN ' + TAG.NEG_INF + " THEN typeof(" + stored + ") IN ('integer', 'real')" +
        ' WHEN ' + TAG.NEG_ZERO + " THEN typeof(" + stored + ") IN ('integer', 'real')" +
        ' WHEN ' + TAG.TEXT + " THEN typeof(" + stored + ") = 'text'" +
        ' WHEN ' + TAG.TEXT_BYTES + " THEN typeof(" + stored + ") = 'text'" +
        ' ELSE 1 END';
    }).join(' AND ');
  }

  // ------------------------------------------------------------- cell edits

  const E_SUBQUERY = '(SELECT key AS seq, value AS el, value ->> 1 AS col FROM pragma.jsonb_each(?1))';

  /**
   * The parts of an edit's SQL that depend on its table, identity, rowid
   * alias and columns alone. The last ones are kept as rowTexts keeps a row
   * entry's: for the very identity object they were built from, where it is
   * frozen, and for the same columns by name, so that a run of edits of one
   * column builds them once.
   */
  let keptEditTexts = null;
  function editTexts(table, identity, aliasColumn, columns) {
    const kept = keptEditTexts;
    if (kept !== null && kept.table === table && kept.identity === identity && kept.aliasColumn === aliasColumn
      && sameNames(kept.columns, columns)) return kept;
    const T = escapeMainIdentifier(table);
    const idn = identitySql(identity);
    const keyIndices = identity.kind === 'rowid'
      ? (aliasColumn === undefined ? [] : columns.flatMap((c, i) => (sameIdentifier(c, aliasColumn) ? [i] : [])))
      : columns.flatMap((c, i) => (identity.columns.some((k) => k.identifier === c) ? [i] : []));
    // CROSS JOIN keeps the request the outer loop: the planner has no
    // statistics for it and could otherwise scan the table and probe it.
    const join = ' FROM ' + E_SUBQUERY + ' AS e CROSS JOIN ' + T + ' AS t ON ' + requestMatch(identity, idn, 't', 'e.el') +
      ' WHERE ' + validCol(columns.length);
    // Metadata only: the sizes of the priors, the cells that name a row, and
    // the first prior over the edit limit (?2).
    const size = (oversize) => 'SELECT count(*) AS n, coalesce(sum(' + columnCase('e.col', columns, (c) => valueBytesSql('t.' + Q(c))) + '), 0) AS b, ' + oversize + ' AS o' + join;
    const texts = {
      table,
      identity,
      aliasColumn,
      columns: [...columns],
      T,
      idn,
      keyIndices,
      join,
      size: size('NULL'),
      sizeWithin: size('min(CASE WHEN ' + columnCase('e.col', columns, (c) =>
        "(typeof(t." + Q(c) + ") IN ('text', 'blob') AND octet_length(t." + Q(c) + ') > ?2)') + ' THEN e.seq END)'),
      captureInto: '(' + kCols(idn).join(', ') + ', c, seq, o, prior, post) SELECT ' + membersOf(idn, 't').join(', ') +
        ', e.col, e.seq, e.seq, ' + columnCase('e.col', columns, (c) => 't.' + Q(c)) + ', ' + decodeTagged('e.el', 2) + join,
      /** editCells's read of the staged cells, for the history table and declared types it was built for. */
      staged: null
    };
    if (Object.isFrozen(identity)) keptEditTexts = texts;
    return texts;
  }
  const sameNames = (a, b) => a.length === b.length && a.every((name, i) => name === b[i]);

  /**
   * How an edit reads the cells it staged in H: their rows, the bytes they
   * take, and those their column's declared type may convert (editCells says
   * what each is for).
   */
  function stagedRead(texts, H, types, moves) {
    if (texts.staged !== null && texts.staged.H === H && sameNames(texts.staged.types, types)) return texts.staged;
    const ks = kCols(texts.idn);
    const keeps = types.map((type) => (type === undefined ? null : affinityKeeps(type)));
    const converting = keeps.flatMap((k, i) => (k === null ? [] : ['WHEN ' + i + ' THEN typeof(post) NOT IN (' + k.map((s) => "'" + s + "'").join(', ') + ')' +
      (k.includes('real') ? " OR (typeof(post) = 'real' AND post = 0)" : '')]));
    const readsBack = moves || types.includes(undefined);
    const convertedSql = readsBack || converting.length === 0 ? '0'
      : '(SELECT count(*) FROM ' + H + ' WHERE CASE c ' + converting.join(' ') + ' ELSE 0 END)';
    texts.staged = {
      H,
      types,
      keeps,
      readsBack,
      sql: 'SELECT (SELECT count(*) FROM (SELECT 1 FROM ' + H + ' GROUP BY ' + ks.join(', ') + ')) AS r, ' +
        '(SELECT coalesce(sum(' + storedBytesSql('post') + ' + max(0, ' + ks.map((k) => storedBytesSql(k)).join(' + ') + ' - 24)), 0) FROM ' + H + ') AS b, ' +
        convertedSql + ' AS c'
    };
    return texts.staged;
  }

  /**
   * The positions in request ({ids}: JSON [[tag, a, b, tag, a, b, ...], ...],
   * three places a member, each as history-codec.ts pushKeyMemberValue tags
   * it, as encodeRowIds tags an edit's) of the identities whose key the
   * table's key b-tree does not hold
   * exactly: no row there has every member of the class the identity names,
   * with its value (TEXT its bytes, BLOB its octets, a number by value). A
   * page read through a covering index a crafted file disagrees with can show
   * a key only another spelling of is stored: the row an edit finds, by the
   * key's own comparison (requestMatch), is not the row shown. Each identity is looked
   * up as an edit's own search finds it, by the key's comparison, through the
   * key's own index (ctx keyIndex), one statement for the whole request. The native engine reads
   * an INTEGER below 2^53 as a JavaScript number, which names REAL; where the
   * page read each REAL's SQLite text (ctx classesRead), each member names its
   * class exactly (worker.js unheldKeyRowsOf), and a REAL identity is held
   * only by a stored REAL. Otherwise a REAL identity there is held by a stored
   * INTEGER of its value too, as an edit of it would be.
   */
  function unheldKeys(request, ctx) {
    const { table, identity, keyIndex, classesRead } = ctx;
    const idn = identitySql(identity);
    // Each identity's tags and values, read once (member i at [3i, 3i + 2])
    // and decoded as an edit's (decodeTagged).
    const k = 'SELECT key AS seq' + identity.columns.map((_, i) =>
      ', value ->> ' + 3 * i + ' AS g' + i + ', ' + decodeTagged('value', 3 * i) + ' AS v' + i).join('') +
      ' FROM pragma.jsonb_each(?1)';
    const exact = identity.columns.map((column, i) => {
      // No affinity or collation on either side: the comparison is of the values.
      const stored = '+t.' + Q(column.identifier);
      const value = '+k.v' + i;
      return 'CASE k.g' + i +
        ' WHEN ' + TAG.INTEGER + ' THEN typeof(' + stored + ") = 'integer' AND " + stored + ' = ' + value +
        ' WHEN ' + TAG.TEXT + ' THEN typeof(' + stored + ") = 'text' AND CAST(" + stored + ' AS BLOB) = CAST(' + value + ' AS BLOB)' +
        ' WHEN ' + TAG.BLOB + ' THEN typeof(' + stored + ") = 'blob' AND " + stored + ' = ' + value +
        ' ELSE typeof(' + stored + ') IN (' + (env.nativeEngine && classesRead !== true ? "'integer', 'real'" : "'real'") + ') AND ' + stored + ' = ' + value + ' END';
    }).join(' AND ');
    const st = env.statements();
    try {
      return st.rows(
        'WITH k AS MATERIALIZED (' + k + ') SELECT k.seq FROM k WHERE NOT EXISTS (SELECT 1 FROM ' +
          escapeMainIdentifier(table) + ' AS t INDEXED BY ' + Q(keyIndex) + ' WHERE ' +
          idn.match('t', (i) => '+k.v' + i) + ' AND ' + exact + ')',
        [request.ids]
      ).map((row) => Number(row[0]));
    } finally {
      st.free();
    }
  }
  const validCol = (C) => "typeof(e.col) = 'integer' AND e.col BETWEEN 0 AND " + (C - 1);

  /** The members of t's row, as a list of SQL expressions. */
  const membersOf = (idn, alias) => Array.from({ length: idn.width }, (_, i) => idn.member(i, alias));
  const kCols = (idn, prefix = 'k') => Array.from({ length: idn.width }, (_, i) => prefix + i);
  /** t's row named by h's stored members (k) or, where moved, its new ones (n). */
  const matchStored = (idn, alias, h, moved = false) => idn.match(alias, (i) => (moved ? 'coalesce(' + h + '.n' + i + ', ' + h + '.k' + i + ')' : h + '.k' + i));

  /**
   * One batch edit. request: {columns, edits, n} from history-codec.ts.
   * ctx: {table, identity, aliasColumn, declaredTypeOf(column) (the declared
   * type, undefined when not found), editLimitBytes (only when the caller gave one), admit(valueBytes,
   * cellCount) (throws the undo-budget refusal, or null when no budget),
   * reservedBytes, oversized(column, class, bytes) (the refusal),
   * missingRows(), mintRecordId(projectedRow), refuseChangedRows() (throws
   * where the page showed other rows, before anything is read or written)}.
   * Answers {id, bytes, cells, rows, moved: [[seqOfTheRowsFirstCell, newRowId], ...]}.
   */
  function editCells(request, ctx) {
    const { table, identity } = ctx;
    const columns = request.columns;
    const C = columns.length;
    const n = request.n;
    const texts = editTexts(table, identity, ctx.aliasColumn, columns);
    const { T, idn, keyIndices, join } = texts;
    const moves = keyIndices.length > 0;
    // A small edit keeps its history in its shape's shared tables
    // (SMALL_ENTRY_LIMIT, SMALL_ENTRY_BYTES), checked here with the catalog.
    const candidate = smallShape('cells', idn.width, moves, n);
    return withSavepoint('sp_history_edit', 'editCells', (st) => {
      ctx.refuseChangedRows();
      ensureTemp(st, candidate);
      const setBasedAllowed = env.checkUpdateProgram(table, columns, idn.hasIntrinsicRowId);
      let projected = null;
      let priorBytes = null;
      if (ctx.editLimitBytes !== undefined || ctx.admit || candidate) {
        // Metadata only, before any prior is copied: the sizes of the priors,
        // the cells that name a row, and the first prior over the edit limit.
        const [count, bytes, firstOversized] = (ctx.editLimitBytes === undefined
          ? st.rows(texts.size, [request.edits], { useBigInt: true })
          : st.rows(texts.sizeWithin, [request.edits, ctx.editLimitBytes], { useBigInt: true })
        )[0].map((v) => (v === null ? null : Number(v)));
        priorBytes = bytes;
        if (firstOversized !== null) {
          const [col, storageClass, length] = st.rows(
            'SELECT e.col, ' + columnCase('e.col', columns, (c) => 'typeof(t.' + Q(c) + ')') + ', ' +
            columnCase('e.col', columns, (c) => 'octet_length(t.' + Q(c) + ')') + join + ' AND e.seq = ?2',
            [request.edits, firstOversized]
          )[0];
          throw ctx.oversized(columns[Number(col)], storageClass, Number(length));
        }
        if (ctx.admit) {
          if (count !== n) throw ctx.missingRows();
          projected = bytes + count * 24;
          ctx.admit(projected, count);
        }
      }
      // A WITHOUT ROWID table is always written in order: an UPDATE ... FROM
      // its history picks its own join order, and with the table's statistics
      // (ANALYZE) and none for the history it scans the whole table to seek
      // the history (EXPLAIN QUERY PLAN), where the ordered write seeks each
      // row by its key.
      // One cell of a rowid table, its key kept, is one UPDATE of one row,
      // whose order nothing can see: written set based whatever the table's
      // indexes, constraints and triggers (checkUpdateProgram above still
      // refuses a trigger that writes the table). The ordered write's TEMP
      // view and triggers were DDL on every such edit, and DDL expires every
      // statement the connection keeps.
      // The priors, and the new values at most three bytes a request character.
      const shape = candidate && priorBytes + 3 * request.edits.length <= SMALL_ENTRY_BYTES ? candidate : null;
      const oneCell = n === 1 && !moves && identity.kind === 'rowid';
      const ordered = !oneCell && (moves || identity.kind === 'primaryKey' || !setBasedAllowed);
      // A rowid batch that writes the rowid alias is written a row at a time,
      // where each row first appears (worker.js always wrote it so); every
      // other batch in the order it names its cells.
      const rowGrouped = identity.kind === 'rowid' && moves;
      const id = mintId();
      const H = shape ? shape.work : entryTable(id);
      const ks = kCols(idn);
      if (shape) st.run('DELETE FROM ' + H, []);
      else st.run('CREATE TEMP TABLE "__sqlx_h' + id + '"(' + entryBody('cells', idn.width, moves).own, []);
      try {
        st.run('INSERT INTO ' + H + texts.captureInto, [request.edits]);
      } catch (error) {
        if (/UNIQUE constraint failed: __sqlx_[hw]/.test(String(error?.message))) {
          throw new Error('Batch update for ' + table + ' contains a duplicate row identity/column target');
        }
        throw error;
      }
      const staged = env.changes();
      if (staged !== n) {
        // The first cell, in the batch's order, that names no row.
        throw ctx.missingRows(() => {
          const first = st.rows(
            'SELECT e.col, ' + (identity.kind === 'rowid' ? 'CAST(' + decodeRowIdIdentity('e.el') + ' AS TEXT)' : 'NULL') +
            ' FROM ' + E_SUBQUERY + ' AS e WHERE e.seq NOT IN (SELECT seq FROM ' + H + ') ORDER BY e.seq LIMIT 1',
            [request.edits]
          )[0];
          return first ? { column: columns[Number(first[0])] ?? null, rowId: first[1] } : null;
        });
      }
      // The rows, and the bytes the new values and each cell's copy of its
      // row's identity take here: charged whatever the page's reservedBytes
      // claims (it carries the page's own estimate of them). The 24 bytes a
      // cell is charged cover a key up to that size; a larger one (a 1 MiB
      // TEXT key is copied into every cell of its row) is charged beyond it.
      // What SQLite stores may not be what was sent: a column whose declared
      // type is not found is read back after the write, as one whose affinity
      // may convert the value. REAL affinity stores a REAL that holds an
      // integer value as an integer and reads it back as REAL, so a -0.0
      // comes back as 0.0: a REAL zero is read back too, or the guard would
      // wait for a sign the cell never has. Counted here, with the rows and
      // bytes: post is the value sent, which the write does not change.
      const { sql: stagedSql, keeps, readsBack } = stagedRead(texts, H, columns.map((c) => ctx.declaredTypeOf(c)), moves);
      let [rows, newValueBytes, converted] = st.rows(stagedSql, [])[0].map(Number);
      // SQLite 3.55 keeps a negative zero written to a column of INTEGER, NUMERIC
      // or REAL affinity as REAL -0.0 (and refuses it in a STRICT table's INTEGER
      // column). 3.54 stored INTEGER 0 there (REAL 0.0 under REAL affinity), and
      // an edit goes on storing that, on both engines: a staged value that is a
      // negative zero, or text such a column would turn into one ('-0.0',
      // ' -0e0 ', '-1e-400'), is written as 0. Such a value is among those its
      // column's affinity converts (a REAL or text under INTEGER or NUMERIC,
      // text or a REAL zero under REAL), so the staged values are searched only
      // where some are, or where all are read back; the rows and bytes are read
      // again where one was replaced. A column of no affinity, TEXT or BLOB
      // keeps what was sent, and so does a statement the console runs.
      // worker.js negativeZeroFold does the same for the values it binds itself
      // (an added row, an import, updateCell).
      if (readsBack || converted > 0) {
        const numeric = keeps.flatMap((k, i) => (k !== null && !k.includes('text') ? [i] : []));
        if (numeric.length > 0) {
          st.run('UPDATE ' + H + ' SET post = 0 WHERE ' + (numeric.length === C ? '' : 'c IN (' + numeric.join(', ') + ') AND ') +
            negativeZeroSql('post'), []);
          if (env.changes() > 0) [rows, newValueBytes, converted] = st.rows(stagedSql, [])[0].map(Number);
        }
      }
      if (ordered) {
        nameRows(st, H, ks, rows === n);
        if (rowGrouped) {
          st.run('UPDATE ' + H + ' AS h SET o = x.r FROM (SELECT seq, row_number() OVER (ORDER BY g, seq) AS r FROM ' + H + ') AS x WHERE x.seq = h.seq', []);
        }
      }
      const meta = { kind: 'cells', columns, n, rows, moves, keyIndices, ...historyIdentity(table, identity), rowGrouped, shared: shape !== null };
      if (ordered) orderedPass(st, H, meta, ctx, 'edit');
      else setBasedPass(st, H, meta, ctx, 'edit');
      // What SQLite stored, after affinity and any key move: the next undo's guard.
      const mayConvert = readsBack || converted > 0;
      if (mayConvert || ctx.alwaysReadBack) {
        // Each history row seeks its table row (a correlated read): an
        // UPDATE ... FROM the table could scan it, as above.
        const found = Number(st.rows('SELECT count(*) FROM ' + H + ' AS h CROSS JOIN ' + T + ' AS t ON ' + matchStored(idn, 't', 'h', moves), [])[0][0]);
        if (found !== n) throw ctx.unresolvable();
        st.run('UPDATE ' + H + ' AS h SET post = (SELECT ' + columnCase('h.c', columns, (c) => 't.' + Q(c)) +
          ' FROM ' + T + ' AS t WHERE ' + matchStored(idn, 't', 'h', moves) + ')', []);
      }
      let moved = [];
      if (moves) {
        const projection = identity.kind === 'rowid' ? 'CAST(t.rowid AS TEXT)' : ctx.keyProjection('t');
        moved = st.rows('SELECT min(h.seq), ' + projection + ' FROM ' + H + ' AS h CROSS JOIN ' + T + ' AS t ON ' +
          matchStored(idn, 't', 'h', true) + ' WHERE NOT (' + ks.map((k, i) => exactEq('h.n' + i, 'h.' + k)).join(' AND ') + ') GROUP BY h.g', [], { useBigInt: true })
          .map((row) => [Number(row[0]), ctx.mintRecordId(row.slice(1))]);
      }
      // A key move keeps the new identity beside the old (n0, n1, ...),
      // which changedIdentityBytes (worker.js, from the request) estimates as
      // the record ids it answers: charged whichever is more.
      const movedKeyBytes = moves
        ? Number(st.rows('SELECT coalesce(sum(' + kCols(idn, 'n').map((k) => storedBytesSql(k)).join(' + ') + '), 0) FROM ' + H, [])[0][0])
        : 0;
      const bytes = (projected ?? Number(st.rows('SELECT coalesce(sum(' + valueBytesSql('prior') + '), 0) + 24 * count(*) FROM ' + H, [])[0][0]))
        + Math.max(ctx.changedIdentityBytes ?? 0, movedKeyBytes) + Math.max(ctx.reservedBytes ?? 0, newValueBytes);
      if (shape) storeShared(st, shape, id, n, () => new Error('Could not keep the history of an edit of ' + table));
      admitEntry(st, id, 'cells', table, JSON.stringify({ ...meta, bytes }), bytes);
      named.set(id, { kind: 'cells', table, columns });
      return { id, bytes, cells: n, rows, moved };
    });
  }

  /** Thrown inside a replay's savepoint; replayCells names it after the rollback. */
  class GuardMiss extends Error {}

  const UNIT_CONFLICT = '__sqlx_history_conflict';
  /** Row entries of at most this many rows compare by their images' storage classes (imageClasses). */
  const CLASSED_COMPARE_ROWS = 64;
  /** The column form writes one UPDATE per column: a single-column batch, or one too wide for the CASE form. */
  const useColumnForm = (C) => C === 1 || C > 64;
  /** Each cell's row, in g: the seq of the row's first cell (an integer the unit triggers key on). */
  function nameRows(st, H, ks, oneCellRows) {
    st.run(oneCellRows ? 'UPDATE ' + H + ' SET g = seq'
      : 'UPDATE ' + H + ' AS h SET g = r.first FROM (SELECT ' + ks.join(', ') + ', min(seq) AS first FROM ' + H + ' GROUP BY ' + ks.join(', ') + ') AS r WHERE ' +
        ks.map((k) => 'r.' + k + ' = h.' + k).join(' AND '), []);
  }

  /**
   * What orderedPass joins the history to itself for, one copy a column: at
   * least ten rows (under that, compiling a join of 60 copies costs more than
   * the grouped read it replaces), at most 60 columns (SQLite joins at most 64
   * tables) and 900 terms, one a column and one a column and key member (its
   * expressions are at most 1,000 deep).
   */
  const unitJoinPays = (rows, C, width) => rows >= 10 && C <= 60 && C * (width + 1) <= 900;

  /**
   * The set-based write, where nothing can see the order of the writes.
   * phase 'edit': write post, no guard. 'undo': write prior where the cell is
   * exactly post. 'redo': write post where the cell is exactly prior. Every
   * UPDATE is OR ABORT, as worker.js writes: a schema ON CONFLICT REPLACE or
   * IGNORE must refuse, never store a default or skip a row.
   */
  function setBasedPass(st, H, meta, ctx, phase) {
    env.beforeMainWrite();
    const T = escapeMainIdentifier(ctx.table);
    const idn = identitySql(ctx.identity);
    const { columns } = meta;
    const to = phase === 'undo' ? 'prior' : 'post';
    const expect = phase === 'edit' ? null : (phase === 'undo' ? 'post' : 'prior');
    if (useColumnForm(columns.length)) {
      if (columns.length > 1) st.run('CREATE INDEX IF NOT EXISTS ' + H.replace(/"$/, '_c"') + ' ON ' + H.slice('temp.'.length) + '(c)', []);
      let changed = 0;
      columns.forEach((c, k) => {
        st.run('UPDATE OR ABORT ' + T + ' AS t SET ' + Q(c) + ' = h.' + to + ' FROM ' + H + ' AS h WHERE ' +
          (columns.length > 1 ? 'h.c = ' + k + ' AND ' : '') + matchStored(idn, 't', 'h') +
          (expect ? ' AND ' + exactEq('t.' + Q(c), 'h.' + expect) : ''), []);
        changed += env.changes();
      });
      if (changed !== meta.n) {
        if (!expect) throw ctx.missingRows();
        throw new GuardMiss();
      }
      return;
    }
    const ks = kCols(idn);
    const pick = (k, col) => 'max(CASE WHEN c = ' + k + ' THEN ' + col + ' END)';
    st.run(
      'UPDATE OR ABORT ' + T + ' AS t SET ' +
      columns.map((c, k) => Q(c) + ' = CASE WHEN p.f' + k + ' THEN p.v' + k + ' ELSE t.' + Q(c) + ' END').join(', ') +
      ' FROM (SELECT ' + ks.join(', ') + ', ' +
      columns.map((_, k) => 'max(c = ' + k + ') AS f' + k + ', ' + pick(k, to) + ' AS v' + k + (expect ? ', ' + pick(k, expect) + ' AS x' + k : '')).join(', ') +
      ' FROM ' + H + ' GROUP BY ' + ks.join(', ') + ') AS p WHERE ' + idn.match('t', (i) => 'p.k' + i) +
      (expect ? columns.map((c, k) => ' AND (p.f' + k + ' = 0 OR ' + exactEq('t.' + Q(c), 'p.x' + k) + ')').join('') : ''),
      []
    );
    if (env.changes() !== meta.rows) {
      if (!expect) throw ctx.missingRows();
      throw new GuardMiss();
    }
  }

  /**
   * The ordered write, where SQLite can see the order of the writes (a UNIQUE
   * index, a CHECK, a foreign key, a trigger, a written key: worker.js
   * setBasedUpdateAllowed). The write units are inserted, in order, into a TEMP
   * view whose INSTEAD OF INSERT triggers run one UPDATE per unit, each its own
   * statement in the trigger program, so SQLite judges UNIQUE after each unit as
   * it judged the row-at-a-time writes. Units: a cell for a rowid edit (worker.js
   * wrote a rowid batch a cell at a time), else a run of a row's adjacent cells
   * (a WITHOUT ROWID edit, every replay); undo walks them backwards. A unit that
   * writes a key member moves its row: temp.__sqlx_at follows each row to where
   * its last unit left it.
   */
  function orderedPass(st, H, meta, ctx, phase) {
    const table = ctx.table;
    const idn = identitySql(ctx.identity);
    const { columns, moves, keyIndices } = meta;
    const C = columns.length;
    if (3 + idn.width + 2 * C > 1990) {
      throw new Error('Cannot write ' + C + ' columns of ' + table + ' in order: SQLite allows at most 2000 columns in a view');
    }
    const to = phase === 'undo' ? 'prior' : 'post';
    const expect = phase === 'edit' ? null : (phase === 'undo' ? 'post' : 'prior');
    const ks = kCols(idn);
    let perCell = (phase === 'edit' && (ctx.identity.kind === 'rowid')) || meta.rows === meta.n;
    // Whole rows, each named cell after cell in the columns' order (cells
    // selected row by row): one unit a row, every column in it.
    const wholeRows = !perCell && meta.n === meta.rows * C && unitJoinPays(meta.rows, C, idn.width)
      && st.rows('SELECT count(*), coalesce(sum(o IS NOT g + c), 0) FROM ' + H, [])[0].map(Number).join() === meta.n + ',0';
    // No two cells of a row adjacent (whole columns selected): every run is one cell.
    if (!perCell && !wholeRows) {
      perCell = Number(st.rows('SELECT EXISTS (SELECT 1 FROM (SELECT o - lag(o) OVER (PARTITION BY g ORDER BY o) AS step FROM ' + H + ') WHERE step = 1)', [])[0][0]) === 0;
    }
    // The columns each unit writes, read without the cells' values: the unit
    // query, which carries them, evaluates two aggregates a column a cell.
    const masks = wholeRows ? [columns.map((_, k) => k).join(',')] : st.rows(perCell
      ? 'SELECT DISTINCT CAST(c AS TEXT) FROM ' + H
      : "SELECT DISTINCT group_concat(c, ',' ORDER BY c) FROM (SELECT g, c, o - row_number() OVER (PARTITION BY g ORDER BY o) AS run FROM " + H + ') GROUP BY g, run', []).map((row) => String(row[0]));
    for (const mask of masks) if (!/^\d+(,\d+)*$/.test(mask)) throw new Error('Invalid history write unit ' + mask);
    // The values of a unit, NEW.v<k> and NEW.x<k> for column k; a unit of one
    // cell carries that cell's alone, whichever its column.
    const at = (k) => (perCell ? '' : k);
    const vx = perCell ? ['v', 'x'] : columns.flatMap((_, k) => ['v' + k, 'x' + k]);
    const pick = (k, col) => 'max(CASE WHEN c = ' + k + ' THEN ' + col + ' END)';
    const values = (valueOf) => columns.map((_, k) => valueOf(k, to) + ' AS v' + k + ', ' + (expect ? valueOf(k, expect) : 'NULL') + ' AS x' + k).join(', ');
    let units;
    if (perCell) {
      units = 'SELECT o AS u, g, CAST(c AS TEXT) AS m, ' + ks.join(', ') + ', ' + to + ' AS v, ' + (expect ?? 'NULL') + ' AS x FROM ' + H;
    } else if (wholeRows) {
      // The history joined to itself, a copy a column, each found by its (key, c) primary key.
      units = "SELECT h0.o AS u, h0.g AS g, '" + masks[0] + "' AS m, " + ks.map((k) => 'h0.' + k + ' AS ' + k).join(', ') + ', ' +
        values((k, col) => 'h' + k + '.' + col) + ' FROM ' + columns.map((_, k) => H + ' AS h' + k).join(' CROSS JOIN ') + ' WHERE ' +
        columns.map((_, k) => 'h' + k + '.c = ' + k + (k === 0 ? '' : ks.map((key) => ' AND h' + k + '.' + key + ' = h0.' + key).join(''))).join(' AND ');
    } else {
      units = "SELECT min(o) AS u, g, group_concat(c, ',' ORDER BY c) AS m, " + ks.map((k) => 'min(' + k + ') AS ' + k).join(', ') + ', ' + values(pick) +
        ' FROM (SELECT *, o - row_number() OVER (PARTITION BY g ORDER BY o) AS run FROM ' + H + ') GROUP BY g, run';
    }
    const T = Q(table);
    env.assertNoTempShadow(table);
    // The row's identity now: where the edit found it, unless a key moved it.
    const current = (i) => (moves ? '(SELECT k' + i + ' FROM ' + AT + ' WHERE g = NEW.g)' : 'NEW.k' + i);
    const ddl = ['CREATE TEMP VIEW ' + UNIT_VIEW + ' AS SELECT NULL AS u, NULL AS g, NULL AS m, ' +
      [...ks, ...vx].map((name) => 'NULL AS ' + name).join(', ')];
    masks.forEach((mask, index) => {
      const written = mask.split(',').map(Number);
      for (const k of written) if (!(k >= 0 && k < C)) throw new Error('Invalid history write unit ' + mask);
      const writesKey = written.some((k) => keyIndices.includes(k));
      let follow = '';
      if (moves && writesKey) {
        // Where the row is now: found by the key members just written and the
        // ones it kept, as worker.js read a moved row back.
        const value = (i) => {
          if (ctx.identity.kind === 'rowid') return 'NEW.v' + at(keyIndices[0]);
          const k = columns.findIndex((c) => c === ctx.identity.columns[i].identifier);
          return k >= 0 && written.includes(k) ? 'NEW.v' + at(k) : current(i);
        };
        follow = ctx.identity.kind === 'rowid'
          ? 'UPDATE ' + AT + ' SET k0 = (SELECT rowid FROM ' + T + ' WHERE ' + Q(ctx.aliasColumn) + ' = NEW.v' + at(keyIndices[0]) + ') WHERE g = NEW.g; '
          : 'UPDATE ' + AT + ' SET (' + ks.join(', ') + ') = (SELECT ' + membersOf(idn, '').join(', ') + ' FROM ' + T +
            ' WHERE ' + ctx.identity.columns.map((column, i) => idn.keySql(column, '') + ' = ' + value(i)).join(' AND ') + ') WHERE g = NEW.g; ';
      }
      ddl.push(
        'CREATE TEMP TRIGGER "__sqlx_unit_' + index + '" INSTEAD OF INSERT ON ' + UNIT_VIEW + " WHEN NEW.m = '" + mask + "' BEGIN " +
        // Unqualified, as a trigger body requires; the caller refused a TEMP
        // object of the table's name, so this resolves to main.
        'UPDATE OR ABORT ' + T + ' SET ' + written.map((k) => Q(columns[k]) + ' = NEW.v' + at(k)).join(', ') +
        ' WHERE ' + idn.match('', current) +
        (expect ? written.map((k) => ' AND ' + exactEq(Q(columns[k]), 'NEW.x' + at(k))).join('') : '') + '; ' +
        "SELECT RAISE(ABORT, '" + UNIT_CONFLICT + "') WHERE changes() <> 1; " + follow + 'END'
      );
    });
    for (const statement of ddl) st.run(statement, []);
    try {
      env.beforeMainWrite();
      if (moves) {
        // After beforeMainWrite, which ends a key-order read still part way
        // through (WebAssembly): SQLite drops no table beside one.
        st.run('DROP TABLE IF EXISTS ' + AT, []);
        st.run('CREATE TEMP TABLE "__sqlx_at"(g INTEGER PRIMARY KEY, ' + ks.join(', ') + ')', []);
        st.run('INSERT INTO ' + AT + '(g, ' + ks.join(', ') + ') SELECT g, ' +
          ks.map((k, i) => (phase === 'undo' ? 'min(coalesce(n' + i + ', ' + k + '))' : 'min(' + k + ')')).join(', ') +
          ' FROM ' + H + ' GROUP BY g', []);
      }
      // A plain INSERT: an OR clause here would override the body's OR ABORT.
      st.run('INSERT INTO ' + UNIT_VIEW + '(u, g, m, ' + ks.join(', ') + ', ' + vx.join(', ') + ') SELECT * FROM (' + units +
        ') ORDER BY u' + (phase === 'undo' ? ' DESC' : ''), []);
    } catch (error) {
      if (String(error?.message).includes(UNIT_CONFLICT)) {
        if (phase === 'edit') throw ctx.missingRows();
        throw new GuardMiss();
      }
      throw error;
    } finally {
      st.run('DROP VIEW IF EXISTS temp.' + UNIT_VIEW, []);
    }
    if (moves && phase === 'edit') {
      st.run('UPDATE ' + H + ' AS h SET ' + ks.map((k, i) => 'n' + i + ' = a.' + k).join(', ') + ' FROM ' + AT + ' AS a WHERE a.g = h.g', []);
    }
  }

  /**
   * The catalog row of entry id, or null when its history is gone. Its meta
   * reaches SQL text (key indices into a trigger body, column counts), and the
   * console can write the catalog: every field is checked here against the
   * shape this module writes (validMeta), and an entry that fails is refused
   * as changed outside the history, never replayed.
   */
  function catalogEntry(st, id) {
    let rows;
    try {
      rows = st.rows('SELECT kind, tbl, meta FROM ' + HISTORY_CATALOG + ' WHERE id = ?', [id]);
    } catch (error) {
      // No catalog at all: this connection keeps no history (yet, or any more).
      if (/no such table/i.test(String(error?.message))) return null;
      throw error;
    }
    if (rows.length !== 1) return null;
    const [kind, table, metaText] = rows[0];
    let meta = null;
    try {
      meta = typeof metaText === 'string' ? JSON.parse(metaText) : null;
    } catch {
      meta = null;
    }
    if (typeof table !== 'string' || !validMeta(kind, meta)) {
      const name = typeof table === 'string' ? table : describe(id)?.table;
      throw kind === 'rows' ? new RowHistoryConflictError(name ?? 'the table') : new HistoryEntryGoneError(name, 'cells');
    }
    return { kind, table, meta };
  }

  /** What table and kind an id named, for a refusal; the catalog first, then this connection's memory. */
  function describe(id) {
    return named.get(id) ?? null;
  }

  /**
   * Undo (phase 'undo') or redo ('redo') a cell entry from its TEMP history.
   * ctx: {identity, aliasColumn, conflictColumns(table, columns, firstDiffer),
   * refuseOtherRows(columns) (throws where the rows are other ones now)}.
   * Guarded: a cell is written only where it still holds exactly what the
   * history recorded; any miss rolls the whole replay back and refuses it.
   */
  function replayCells(id, phase, resolve) {
    let entry;
    let ordered = false;
    try {
      return withSavepoint('sp_history_replay', 'replayCells', (st) => {
        // No ensureTemp: a replay decodes no request, and a catalog that is
        // gone is an entry that is gone (catalogEntry answers null).
        entry = catalogEntry(st, id);
        if (!entry) throw new HistoryEntryGoneError(describe(id)?.table, describe(id)?.kind === 'rows' ? 'rows' : 'cells');
        if (entry.kind !== 'cells') throw new Error('History entry ' + id + ' is not a cell edit');
        const meta = entry.meta;
        const ctx = resolve(entry.table);
        if (!sameIdentity(entry, ctx.identity)) {
          throw new CellHistoryConflictError(entry.table, meta.columns);
        }
        ctx.refuseOtherRows(meta.columns);
        // The entry's table and its catalog row are written in one savepoint,
        // so a ROLLBACK leaves both or neither; a history table changed behind
        // them fails the write's own counts or the landed count below. A
        // small entry's rows come back from its shape's store, all of them.
        const shape = shapeOfEntry('cells', meta);
        if (shape && !loadShared(st, shape, id, meta.n)) throw new GuardMiss();
        const H = shape ? shape.work : entryTable(id);
        const full = { ...ctx, table: entry.table, missingRows: () => new GuardMiss() };
        const idn = identitySql(ctx.identity);
        const setBasedAllowed = env.checkUpdateProgram(entry.table, meta.columns, idn.hasIntrinsicRowId);
        // One cell of a rowid table, as editCells writes it.
        const oneCell = meta.n === 1 && !meta.moves && ctx.identity.kind === 'rowid';
        ordered = !oneCell && (meta.moves || ctx.identity.kind === 'primaryKey' || !setBasedAllowed);
        // An entry the edit wrote set based names no rows: what orders this
        // replay (an index made since) came after it.
        if (ordered && Number(st.rows('SELECT EXISTS (SELECT 1 FROM ' + H + ' WHERE g IS NULL)', [])[0][0]) === 1) {
          nameRows(st, H, kCols(idn), meta.rows === meta.n);
        }
        if (ordered) orderedPass(st, H, meta, full, phase);
        else setBasedPass(st, H, meta, full, phase);
        // Every cell now holds exactly what the replay wrote.
        const to = phase === 'undo' ? 'prior' : 'post';
        const T = escapeMainIdentifier(entry.table);
        const landed = Number(st.rows(
          'SELECT count(*) FROM ' + H + ' AS h CROSS JOIN ' + T + ' AS t ON ' + matchStored(idn, 't', 'h', meta.moves && phase === 'redo') +
          ' WHERE ' + columnCase('h.c', meta.columns, (c) => exactEq('t.' + Q(c), 'h.' + to)), []
        )[0][0]);
        if (landed !== meta.n) throw new GuardMiss();
        // As storeShared leaves it: a failed replay's rollback leaves it so too.
        if (shape) st.run('DELETE FROM ' + shape.work, []);
        return { performed: true };
      });
    } catch (error) {
      if (!(error instanceof GuardMiss)) throw error;
    }
    // Named after the rollback, from the state the replay found: the first
    // row (in the replay's order) that is gone names all its cells, else its
    // first cell that is not what the history recorded.
    throw nameConflict(id, entry, phase, ordered, resolve) ?? new CellHistoryConflictError(entry.table, entry.meta.columns);
  }

  function nameConflict(id, entry, phase, ordered, resolve) {
    try {
      const st = env.statements();
      try {
        const meta = entry.meta;
        const ctx = resolve(entry.table);
        const idn = identitySql(ctx.identity);
        // After the replay's rollback the work table holds whatever it held
        // before: a small entry is read from its store, where it stays.
        const shape = shapeOfEntry('cells', meta);
        const H = shape ? '(SELECT ' + shape.columns + ' FROM ' + shape.store + ' WHERE id = ?1)' : entryTable(id);
        const T = escapeMainIdentifier(entry.table);
        const expect = phase === 'undo' ? 'post' : 'prior';
        const rows = st.rows(
          'SELECT ' + kCols(idn).map((k) => 'quote(h.' + k + ')').join(" || ',' || ") + ', h.c, h.seq, t.' + (ctx.identity.kind === 'rowid' ? 'rowid' : Q(ctx.identity.columns[0].identifier)) + ' IS NULL, ' +
          columnCase('h.c', meta.columns, (c) => exactEq('t.' + Q(c), 'h.' + expect)) +
          ' FROM ' + H + ' AS h LEFT JOIN ' + T + ' AS t ON ' + matchStored(idn, 't', 'h', meta.moves && phase === 'undo') +
          ' ORDER BY ' + (meta.rowGrouped ? 'h.o' : 'h.seq') + (phase === 'undo' && ordered ? ' DESC' : ''), shape ? [id] : []
        );
        // Cells of one row, in the replay's order.
        const byRow = new Map();
        for (const [row, c, , gone, same] of rows) {
          const key = String(row);
          if (!byRow.has(key)) byRow.set(key, []);
          byRow.get(key).push({ c: Number(c), gone: Number(gone) === 1, same: Number(same) === 1 });
        }
        for (const cells of byRow.values()) {
          if (cells[0].gone) return new CellHistoryConflictError(entry.table, cells.map((cell) => meta.columns[cell.c]));
          const differs = cells.find((cell) => !cell.same);
          if (differs) return new CellHistoryConflictError(entry.table, [meta.columns[differs.c]]);
        }
        return null;
      } finally {
        st.free();
      }
    } catch {
      return null;
    }
  }

  /** Forget entries: their TEMP rows and catalog rows. Unknown ids are ignored. */
  function dropEntries(ids) {
    ids.forEach(assertHistoryId);
    // Inside a transaction a rollback can take the drop back (pendingDrops).
    if (env.inTransaction() !== false) for (const id of ids) pendingDrops.add(id);
    const st = env.statements();
    try {
      // A trigger on the catalog would run with the DELETE below.
      assertTempUntouched(st, true);
      discardHistory(st, ids);
      for (const id of ids) named.delete(id);
      const known = st.rows("SELECT count(*) FROM temp.sqlite_schema WHERE name = '__sqlx_history'", []);
      if (Number(known[0][0]) === 1) {
        st.run('DELETE FROM ' + HISTORY_CATALOG + ' WHERE id IN (SELECT value FROM pragma.json_each(?))', [JSON.stringify(ids)]);
      }
    } finally {
      st.free();
    }
  }

  /** Which of ids this connection still holds the history of (a ROLLBACK takes back the entries made since its BEGIN). */
  function heldEntries(ids) {
    settleDrops();
    const st = env.statements();
    try {
      const known = st.rows("SELECT count(*) FROM temp.sqlite_schema WHERE name = '__sqlx_history'", []);
      if (Number(known[0][0]) !== 1) return [];
      return st.rows('SELECT id FROM ' + HISTORY_CATALOG + ' WHERE id IN (SELECT value FROM pragma.json_each(?)) ORDER BY id',
        [JSON.stringify(ids)]).map((row) => Number(row[0]));
    } finally {
      st.free();
    }
  }

  /** A new connection: nothing of the old one's history exists. */
  function reset() {
    named.clear();
    pendingDrops.clear();
    powChecked = false;
  }

  /** Drop again the entries a rollback revived after their drop (pendingDrops). */
  function settleDrops() {
    if (pendingDrops.size === 0) return;
    const st = env.statements();
    try {
      let revived = [];
      try {
        revived = st.rows('SELECT id FROM ' + HISTORY_CATALOG + ' WHERE id IN (SELECT value FROM pragma.json_each(?))',
          [JSON.stringify([...pendingDrops])]).map((row) => Number(row[0]));
      } catch (error) {
        // No catalog: whatever revived it went with it.
        if (!/no such table/i.test(String(error?.message))) throw error;
      }
      if (revived.length > 0) {
        assertTempUntouched(st, false);
        discardHistory(st, revived);
      }
      if (revived.length > 0) {
        st.run('DELETE FROM ' + HISTORY_CATALOG + ' WHERE id IN (SELECT value FROM pragma.json_each(?))', [JSON.stringify(revived)]);
      }
    } finally {
      st.free();
    }
    if (env.inTransaction() === false) pendingDrops.clear();
  }

  /**
   * A stored value as the three elements decodeTagged reads, in JSON text. TEXT
   * travels as its bytes, so one that holds a NUL, or no valid character, is
   * kept as it is. A REAL's exponent leaves its mantissa a whole number whichever
   * way log2 rounds, and never one past what a double holds exactly.
   */
  function taggedSql(v) {
    const e = 'max(-1074, CAST(floor(log2(abs(' + v + '))) AS INTEGER) - 53)';
    return 'CASE typeof(' + v + ") WHEN 'null' THEN '" + TAG.NULL + ",0,0'" +
      " WHEN 'integer' THEN '" + TAG.INTEGER + ",\"' || " + v + " || '\",0'" +
      " WHEN 'text' THEN '" + TAG.TEXT_BYTES + ",\"' || hex(CAST(" + v + " AS BLOB)) || '\",0'" +
      " WHEN 'blob' THEN '" + TAG.BLOB + ",\"' || hex(" + v + ") || '\",0'" +
      ' ELSE CASE ' + v + " WHEN 9e999 THEN '" + TAG.POS_INF + ",0,0' WHEN -9e999 THEN '" + TAG.NEG_INF + ",0,0'" +
      ' WHEN 0 THEN CASE WHEN atan2(' + v + ", -1.0) < 0 THEN '" + TAG.NEG_ZERO + ",0,0' ELSE '" + TAG.REAL + ",0,0' END" +
      " ELSE '" + TAG.REAL + ",' || CAST(" + v + ' / pow(2.0, ' + e + ") AS INTEGER) || ',' || " + e + ' END END';
  }

  /** A row's values as one JSON array: concat_ws takes at most 1000 arguments (SQLITE_MAX_FUNCTION_ARG). */
  function taggedRowSql(columns) {
    const groups = [];
    for (let start = 0; start < columns.length; start += 500) {
      groups.push("concat_ws(',', " + columns.slice(start, start + 500).map(taggedSql).join(', ') + ')');
    }
    return "'[' || concat_ws(',', " + groups.join(', ') + ") || ']'";
  }

  /**
   * The rows of a TEMP table of this module's (those of `ids`, or all) as JSON
   * text, and the INSERT that stores them again. Read back here, by the same
   * SQL, and compared with the rows value by value: what would not come back
   * exactly is refused while the rows still stand.
   */
  function carryRows(st, table, columns, order, ids) {
    const from = table + (ids === null ? '' : ' WHERE id IN (SELECT value FROM pragma.json_each(?1))');
    const given = ids === null ? [] : [ids];
    const [count, text] = st.rows('SELECT count(*), \'[\' || group_concat(' + taggedRowSql(columns) + ", ',' ORDER BY " + order + ") || ']' FROM " + from, given)[0];
    const source = 'SELECT ' + columns.map((c, i) => decodeTagged('value', 3 * i) + ' AS ' + c).join(', ');
    const rows = Number(count);
    const packed = rows === 0 ? '[]' : text;
    const at = given.length + 1;
    // MATERIALIZED: a value is decoded once, not wherever the comparison names it.
    const same = Number(st.rows('WITH p AS MATERIALIZED (' + source + ', key AS r FROM pragma.jsonb_each(?' + at + ')) SELECT count(*) FROM p JOIN (SELECT ' +
      columns.join(', ') + ', row_number() OVER (ORDER BY ' + order + ') - 1 AS r FROM ' + from + ') AS h ON h.r = p.r WHERE ' +
      joinExpressionTerms(columns.map((c) => exactEq('p.' + c, 'h.' + c)), 'AND'), [...given, packed])[0][0]);
    if (same !== rows) throw new Error('The undo history in ' + table + ' cannot be written again exactly');
    return { rows, packed, insert: 'INSERT INTO ' + table + '(' + columns.join(', ') + ') ' + source + ' FROM pragma.jsonb_each(?1)' };
  }

  /** Where an entry's rows stand: its shape's shared store, or (shape null) a table of its own of this body; their columns, and their order. */
  function entryLayout(kind, meta) {
    if (kind === 'cells-js') return { shape: null, columns: ['seq', 'cell'], body: JS_CELLS_BODY, key: 'seq' };
    const { columns, own } = entryBody(kind, meta.width, kind === 'cells' ? meta.moves : meta.columns.length);
    return {
      shape: shapeOfEntry(kind, meta), columns, body: own,
      key: kind === 'cells' ? columns.slice(0, meta.width + 1).join(', ') : 'seq'
    };
  }

  /** How many columns sqlite_explorer_keep_rows takes (src/runtime/query-plan.c KEEP_MAX_COLUMNS). */
  const KEEP_MAX_COLUMNS = 900;
  function keptParts(columns) {
    const parts = [];
    for (let start = 0; start < columns.length; start += KEEP_MAX_COLUMNS) parts.push(columns.slice(start, start + KEEP_MAX_COLUMNS));
    return parts;
  }

  /**
   * A key can be given to a different row with the same value in the edited
   * cell. Keep the rest of the row after the entry's first operation, in the
   * same bounded storage as the entry. Row entries already have their images.
   */
  function keepEditedRows(st, id, entry, shape, part, keep, undo) {
    const { kind, meta, table } = entry;
    if (kind === 'rows') return null;
    const identity = meta.identity === 'rowid' ? { kind: 'rowid' } : {
      kind: 'primaryKey',
      columns: meta.key.map(([identifier, , collation]) => ({ identifier, collation: collation ?? undefined }))
    };
    const idn = identitySql(identity);
    const columns = env.insertableColumns(table);
    // Every row of a single-column edit already has both values in the history.
    const skip = kind === 'cells' && meta.columns.length === 1 ? meta.columns[0] : null;
    const alias = meta.identity === 'rowid' ? meta.key : null;
    const others = columns.filter(column => column !== skip && column !== alias);
    if (others.length === 0) return null;
    // Leave room for the key in each group and bound the size of its exactEq comparisons.
    const width = Math.min(96, KEEP_MAX_COLUMNS - idn.width);
    if (width < 1) throw new Error('A row key takes every column and the copy is full');
    const keys = kCols(idn);
    const members = membersOf(idn, 't').map((member, i) => member + ' AS ' + keys[i]);
    const join = ' CROSS JOIN ' + escapeMainIdentifier(table) + ' AS t ON ';
    let rows = meta.rows;
    let from, ids;
    if (kind === 'cells') {
      const store = shape ? shape.store + ' WHERE id = ?2' : entryTable(id);
      const names = meta.moves && !undo ? keys.map((k, i) => 'coalesce(n' + i + ', ' + k + ') AS ' + k) : keys;
      from = '(SELECT DISTINCT ' + names.join(', ') + ' FROM ' + store + ') AS h' + join + matchStored(idn, 't', 'h');
    } else {
      // JSON merges keep the two identities as worker.js encoded them.
      const named = st.rows("SELECT DISTINCT cell -> '$." + (undo ? 'rowId' : 'newRowId') + "' FROM " + entryTable(id), []);
      ids = env.keptRowIds(named);
      rows = named.length;
      from = 'pragma.json_each(?3) AS h' + join + requestMatch(identity, idn, 't', 'h.value');
    }
    for (let start = 0; start < others.length; start += width) {
      const names = others.slice(start, start + width);
      const select = names.map((name, i) => 't.' + Q(name) + ' AS v' + i);
      keep(part + start / width, [...keys, ...names.map((_, i) => 'v' + i)],
        '(SELECT ' + [...members, ...select].join(', ') + ' FROM ' + from + ')', rows, ids);
    }
    return { table, columns, rows, skip, alias, identity, part, width };
  }

  /** Compare at the same point in the replay, before another operation can
   * change the row. A difference takes the entire restore back. */
  function checkEditedRows(id, token, { table, columns, rows, skip, alias, identity, part, width }) {
    const now = env.insertableColumns(table);
    if (now.length !== columns.length || now.some((name, i) => name !== columns[i])) throw new RowHistoryConflictError(table);
    const others = columns.filter(column => column !== skip && column !== alias);
    const idn = identitySql(identity);
    const st = env.statements();
    try {
      for (let start = 0; start < others.length; start += width) {
        const kept = i => 'sqlite_explorer_keep_value(?1, ?2, ' + (part + start / width) + ', r.i, ' + i + ')';
        const equal = others.slice(start, start + width).map((name, i) => exactEq('t.' + Q(name), kept(i + idn.width)));
        const count = st.rows('WITH RECURSIVE r(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM r WHERE i+1 < ?3)' +
          ' SELECT count(*) FROM r CROSS JOIN ' + escapeMainIdentifier(table) + ' AS t ON ' + idn.match('t', kept) +
          ' WHERE ' + equal.join(' AND '), [token, id, rows]);
        if (Number(count[0][0]) !== rows) throw new RowHistoryConflictError(table);
      }
    } finally {
      st.free();
    }
  }

  /**
   * The history of those of `ids` this connection holds, read for restoreCarried
   * to write again after a ROLLBACK took it back, or null when it is too much to
   * carry (MAX_CARRIED_BYTES, MAX_CARRIED_STEPS). Everything the writing needs is
   * read and checked here, while the transaction still stands.
   */
  function carryEntries(ids) {
    ids.forEach(assertHistoryId);
    const carried = { parts: [], shapes: [], tables: [] };
    if (ids.length === 0) return carried;
    const st = env.statements();
    try {
      assertTempUntouched(st, true);
      const held = heldEntries(ids);
      if (held.length === 0) return carried;
      const json = JSON.stringify(held);
      const bytes = Number(st.rows('SELECT sum(bytes) FROM ' + HISTORY_CATALOG + ' WHERE id IN (SELECT value FROM pragma.json_each(?1))', [json])[0][0]);
      if (!(bytes <= MAX_CARRIED_BYTES)) return null;
      let steps = 0;
      const own = [];
      for (const id of held) {
        const { kind, meta } = catalogEntry(st, id);
        const { shape, columns, body } = entryLayout(kind, meta);
        steps += meta.n * columns.length * (16 + columns.length);
        if (shape === null) {
          own.push([id, columns, body]);
        } else if (!carried.shapes.includes(shape)) {
          carried.shapes.push(shape);
        }
      }
      if (steps > MAX_CARRIED_STEPS) return null;
      for (const shape of carried.shapes) {
        ensureTemp(st, shape);
        carried.parts.push(carryRows(st, shape.store, ['id', ...shape.columns.split(', ')], 'id, seq', json));
      }
      for (const [id, columns, body] of own) {
        carried.tables.push('CREATE TEMP TABLE "__sqlx_h' + id + '"(' + body);
        carried.parts.push(carryRows(st, entryTable(id), columns, 'seq', null));
      }
      carried.parts.push(carryRows(st, HISTORY_CATALOG, ['id', 'kind', 'tbl', 'bytes', 'meta'], 'id', json));
      return carried;
    } finally {
      st.free();
    }
  }

  /** Writes what carryEntries read and then what `more` writes, all of it or nothing. */
  function restoreCarried(carried, more = null) {
    if (carried.parts.length === 0 && more === null) return;
    withSavepoint('sp_history_carry', 'restoreCarried', (st) => {
      ensureTemp(st);
      for (const shape of carried.shapes) ensureTemp(st, shape);
      for (const ddl of carried.tables) st.run(ddl, []);
      for (const { rows, packed, insert } of carried.parts) {
        st.run(insert, [packed]);
        if (env.changes() !== rows) throw new Error('The undo history was not written again whole');
      }
      more?.();
    });
  }

  /**
   * Copies an entry, its catalog row and its rows, out of TEMP into the copy
   * beside the connection, whole or not at all. Returns the charged history
   * bytes and where to compare the edited rows when replaying it.
   * A failure there ends no transaction here.
   */
  function keepEntry(id, token, undo) {
    assertHistoryId(id);
    const st = env.statements();
    let begun = false;
    try {
      assertTempUntouched(st, false);
      const entry = catalogEntry(st, id);
      if (entry === null) throw new HistoryEntryGoneError(describe(id)?.table, describe(id)?.kind === 'rows' ? 'rows' : 'cells');
      const { shape, columns, key } = entryLayout(entry.kind, entry.meta);
      const keep = (part, names, from, rows, ids) => {
        const args = ids === undefined ? [token, id] : [token, id, ids];
        const kept = st.rows('SELECT sqlite_explorer_keep_rows(?1, ?2, ' + part + ', ' + names.join(', ') + ') FROM ' + from, args)[0][0];
        if (Number(kept) !== rows) throw new Error('History entry ' + id + ' does not hold what its catalog row says');
      };
      st.rows("SELECT sqlite_explorer_keep_begin(?1, 'e')", [token]);
      begun = true;
      keep(0, KEPT_CATALOG_COLUMNS, HISTORY_CATALOG + ' WHERE id = ?2', 1);
      const parts = keptParts(columns);
      parts.forEach((names, index) => keep(index + 1, names, '(SELECT ' + names.join(', ') + ' FROM ' +
        (shape === null ? entryTable(id) : shape.store + ' WHERE id = ?2') + ' ORDER BY ' + key + ')', entry.meta.n));
      const editedRows = keepEditedRows(st, id, entry, shape, parts.length + 1, keep, undo);
      // An older entry survives a rollback in TEMP. Its rows in main must
      // still be those of this transaction when the copy is accepted.
      if (env.inTransaction() !== true) throw new Error('The session transaction ended while copying its history.');
      st.rows('SELECT sqlite_explorer_keep_commit(?1)', [token]);
      begun = false;
      return { bytes: entry.meta.bytes, editedRows };
    } finally {
      // A rollback that fails leaves the copy begun: every later copy is then refused.
      try {
        if (begun) st.rows('SELECT sqlite_explorer_keep_rollback(?1)', [token]);
      } finally {
        st.free();
      }
    }
  }

  /**
   * Writes an entry keepEntry copied into TEMP again, whole or not at all, in
   * the caller's transaction. What the copy gives is held to what an entry in
   * TEMP is: its catalog row by catalogEntry, its rows by their count and the
   * tables of its shape.
   */
  function restoreKept(id, token) {
    assertHistoryId(id);
    const value = (part, row, column) => 'sqlite_explorer_keep_value(?1, ?2, ' + part + ', ' + row + ', ' + column + ')';
    withSavepoint('sp_history_kept', 'restoreKept', (st) => {
      ensureTemp(st);
      st.run('INSERT INTO ' + HISTORY_CATALOG + '(id, ' + KEPT_CATALOG_COLUMNS.join(', ') + ') SELECT ?2, ' +
        KEPT_CATALOG_COLUMNS.map((_, column) => value(0, 0, column)).join(', '), [token, id]);
      const { kind, table, meta } = catalogEntry(st, id);
      const { shape, columns, body } = entryLayout(kind, meta);
      if (shape === null) {
        st.run('CREATE TEMP TABLE "__sqlx_h' + id + '"(' + body, []);
      } else {
        ensureTemp(st, shape);
        st.run(shape.clearStored, [id]);
      }
      st.run('INSERT INTO ' + (shape === null ? entryTable(id) + '(' : shape.store + '(id, ') + columns.join(', ') +
        ') WITH RECURSIVE r(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM r WHERE i < ?3 - 1) SELECT ' + (shape === null ? '' : '?2, ') +
        keptParts(columns).flatMap((names, index) => names.map((_, column) => value(index + 1, 'i', column))).join(', ') + ' FROM r', [token, id, meta.n]);
      if (env.changes() !== meta.n) throw new Error('The undo history was not written again whole');
      if (!named.has(id)) named.set(id, { kind: kind === 'rows' ? 'rows' : 'cells', table, columns: meta.columns ?? [] });
    });
  }

  const IDENTITY_KINDS = ['rowid', 'primaryKey'];
  const isCount = (v) => Number.isSafeInteger(v) && v >= 1;
  /** A catalog meta as this module writes it, for its kind. */
  function validMeta(kind, meta) {
    if (meta === null || typeof meta !== 'object' || Array.isArray(meta) || meta.kind !== kind) return false;
    if (typeof meta.bytes !== 'number' || !Number.isFinite(meta.bytes) || meta.bytes < 0 || !isCount(meta.n)) return false;
    if (!IDENTITY_KINDS.includes(meta.identity) || !Number.isSafeInteger(meta.width) || meta.width < 1 || meta.width > 2000) return false;
    if (meta.identity === 'rowid') {
      if (meta.width !== 1 || (meta.key !== null && typeof meta.key !== 'string')) return false;
    } else if (!Array.isArray(meta.key) || meta.key.length !== meta.width || !meta.key.every(member =>
      Array.isArray(member) && member.length === 3 && typeof member[0] === 'string' && typeof member[1] === 'string'
        && (member[2] === null || typeof member[2] === 'string'))) return false;
    if (kind === 'cells-js') return true;
    // Kept in its shape's shared tables (true), or in a table of its own.
    if (meta.shared !== undefined && typeof meta.shared !== 'boolean') return false;
    if (!Array.isArray(meta.columns) || !meta.columns.every((c) => typeof c === 'string')) return false;
    if (kind === 'rows') return meta.op === 'delete' || meta.op === 'insert';
    if (kind !== 'cells') return false;
    const C = meta.columns.length;
    return C >= 1 && isCount(meta.rows) && meta.rows <= meta.n && typeof meta.moves === 'boolean' && typeof meta.rowGrouped === 'boolean'
      && Array.isArray(meta.keyIndices) && meta.keyIndices.every((k) => Number.isSafeInteger(k) && k >= 0 && k < C)
      && meta.moves === (meta.keyIndices.length > 0);
  }


  // -------------------------------------------------------------------- rows

  /**
   * t's row IN the entry's identities, compared as the key compares (a key
   * member under its key collation: a NOCASE column with a BINARY key must not
   * take a row that differs only in case).
   */
  function inEntry(identity, idn, alias, H) {
    if (identity.kind === 'rowid') return (alias ? alias + '.' : '') + 'rowid IN (SELECT k0 FROM ' + H + ')';
    const left = identity.columns.map((column) => idn.keySql(column, alias));
    return (left.length === 1 ? left[0] : '(' + left.join(', ') + ')') +
      ' IN (SELECT ' + kCols(idn).join(', ') + ' FROM ' + H + ')';
  }

  const imageColumns = (columns) => columns.map((_, i) => 'c' + i);
  /** The undo-memory estimate of a row's stored values (delete-history.ts buildDeleteSnapshotSizeQuery). */
  const rowValueBytesSql = (columns, alias) => (columns.length === 0
    ? '0'
    : joinExpressionTerms(columns.map((c) => valueBytesSql(alias + '.' + Q(c))), '+'));

  /** A row-image entry table: the identity as stored, then every insertable column. */
  function createRowTable(st, id, idn, columns) {
    // Its seq, the identity's members, then the row's columns.
    const room = MAX_TABLE_COLUMNS - 1 - idn.width;
    if (columns.length > room) {
      throw new Error('This table has ' + columns.length + ' columns, and undo can keep at most ' + room + ' of a row. ' +
        'Add, import or delete its rows in the SQL console.');
    }
    st.run('CREATE TEMP TABLE "__sqlx_h' + id + '"(' + entryBody('rows', idn.width, columns.length).own, []);
  }

  /** Where a row entry's history goes while it is captured: its shape's work table (emptied), or a table of its own. */
  function rowHistoryTable(st, shape, id, idn, columns) {
    if (!shape) {
      createRowTable(st, id, idn, columns);
      return entryTable(id);
    }
    st.run(shape.clearWork, []);
    return shape.work;
  }

  /**
   * The parts of a row entry's SQL that depend on its table, identity and
   * image columns alone: the read of its rows' count and value bytes, their
   * capture into a table, and the column list as its meta holds it. The last
   * ones are kept for the very objects they were built from, and only where
   * both are frozen, as the worker's kept schema facts are (factTableIdentity,
   * factInsertableColumnNames), which are made anew once the schema may have
   * changed: the same two objects always give the same texts. Built for each
   * row of a 51-column table, they were most of what an added row spent
   * between its statements in the native engine's interpreter.
   */
  let keptRowTexts = null;
  function rowTexts(table, identity, columns) {
    const kept = keptRowTexts;
    if (kept !== null && kept.table === table && kept.identity === identity && kept.columns === columns) return kept;
    const T = escapeMainIdentifier(table);
    const idn = identitySql(identity);
    const named = ' FROM (SELECT key AS seq, value AS el FROM pragma.jsonb_each(?1)) AS e CROSS JOIN ' + T + ' AS t ON ' + requestMatch(identity, idn, 't', 'e.el');
    const images = columns.length > 0 ? ', ' + imageColumns(columns).join(', ') : '';
    const texts = {
      table,
      identity,
      columns,
      T,
      idn,
      /** The rows the request's identities (JSON ?1, [[identity], ...]) name: e the request, t the row. */
      named,
      size: 'SELECT count(*) AS n, coalesce(sum(' + rowValueBytesSql(columns, 't') + '), 0) AS b' + named,
      captureInto: '(seq, ' + kCols(idn).join(', ') + images + ') SELECT e.seq, ' + membersOf(idn, 't').join(', ') +
        (columns.length > 0 ? ', ' + columns.map((c) => 't.' + Q(c)).join(', ') : '') + named,
      columnsJson: JSON.stringify(columns)
    };
    if (Object.isFrozen(identity) && Object.isFrozen(columns)) keptRowTexts = texts;
    return texts;
  }

  /**
   * A row entry's catalog meta, its column list from texts. Joined, not
   * concatenated: the native engine's binder refuses a long concatenation
   * (worker.js rowIdentitiesRequest).
   */
  const rowMetaText = (texts, meta) => [JSON.stringify(meta).slice(0, -1), ',"columns":', texts.columnsJson, '}'].join('');

  /** [index, ...] of the rows the identities name (JSON, [[identity], ...]) as they are now, each expression of `selects` over the row t and `param`, ?2. */
  function readNamedRows(table, identity, idsJson, selects, param) {
    const st = env.statements();
    try {
      return st.rows('SELECT ' + ['e.seq', ...selects].join(', ') + rowTexts(table, identity, []).named, selects.length > 0 ? [idsJson, param] : [idsJson], { useBigInt: true });
    } finally {
      st.free();
    }
  }

  /** Copy t's rows named by the request's identities into H, in the request's order. */
  function captureRows(st, H, texts, idsJson, ctx) {
    try {
      st.run('INSERT INTO ' + H + texts.captureInto, [idsJson]);
    } catch (error) {
      // The same row named twice: as many rows as identities cannot be found.
      if (/UNIQUE constraint failed: __sqlx_[hw]/.test(String(error?.message))) throw ctx.missingRows();
      throw error;
    }
    return env.changes();
  }

  /**
   * How many captured rows hold a key other than the one their identity
   * names. A key matched under its collation (NOCASE, RTRIM) finds a row by
   * an index seek that trusts the key to be unique; a crafted schema (rows
   * 'A' and 'a' under a key later declared NOCASE) breaks that, and the seek
   * can land on the twin the page did not name. Each stored member must be
   * the request's as row-identity.ts identityMatchKey compares them: numbers
   * by value across INTEGER and REAL (the native engine names an INTEGER key
   * REAL), TEXT and BLOB by their bytes. worker.js's row-at-a-time delete
   * refused this as a missing identity (assertOneRowPerIdentity).
   */
  function capturedOtherKeys(st, H, identity, idsJson) {
    const same = identity.columns.map((_, i) => {
      const stored = 'h.k' + i;
      const named = decodeTagged('(e.el -> 0 -> ' + i + ')', 0);
      return "(CASE WHEN typeof(" + stored + ") IN ('integer', 'real') THEN typeof(" + named + ") IN ('integer', 'real') AND " +
        stored + ' = ' + named + ' ELSE ' + exactEq(stored, named) + ' END)';
    }).join(' AND ');
    return Number(st.rows('SELECT count(*) FROM ' + H + ' AS h JOIN (SELECT key AS seq, value AS el FROM pragma.jsonb_each(?1)) AS e ' +
      'ON e.seq = h.seq WHERE NOT (' + same + ')', [idsJson])[0][0]);
  }

  /**
   * A row delete: the whole rows (every insertable column) are copied into the
   * entry's TEMP table, then deleted set based. request: {ids, n} from
   * history-codec.ts encodeRowIds. ctx: {table, identity, columns (insertable),
   * admit(valueBytes, rowCount) -> entry bytes, or null without a budget,
   * entryBytes(valueBytes, rowCount), missingRows(), refuseChangedRows()}.
   */
  function deleteRows(request, ctx) {
    const { table, identity, columns } = ctx;
    const n = request.n;
    const texts = rowTexts(table, identity, columns);
    const { T, idn } = texts;
    const candidate = smallShape('rows', idn.width, columns.length, n);
    return withSavepoint('sp_history_delete', 'deleteRows', (st) => {
      ctx.refuseChangedRows();
      ensureTemp(st, candidate);
      env.assertMutationHasNoUntrackedPrograms('DELETE', table);
      let bytes = null;
      let imageBytes = null;
      if (ctx.admit || candidate) {
        // Metadata only, before any value is copied.
        const [count, valueBytes] = st.rows(texts.size, [request.ids], { useBigInt: true })[0].map(Number);
        imageBytes = valueBytes;
        if (ctx.admit) {
          if (count !== n) throw ctx.missingRows();
          bytes = ctx.admit(valueBytes, count);
        }
      }
      const shape = candidate && imageBytes <= SMALL_ENTRY_BYTES ? candidate : null;
      const id = mintId();
      const H = rowHistoryTable(st, shape, id, idn, columns);
      if (captureRows(st, H, texts, request.ids, ctx) !== n) throw ctx.missingRows();
      if (identity.kind === 'primaryKey' && capturedOtherKeys(st, H, identity, request.ids) !== 0) throw ctx.missingRows();
      if (identity.kind === 'rowid') {
        env.beforeMainWrite();
        st.run('DELETE FROM ' + T + ' WHERE ' + inEntry(identity, idn, '', H), []);
        if (env.changes() !== n) throw ctx.missingRows();
      } else if (!deleteKeyed(st, idn, H, table)) {
        throw ctx.missingRows();
      }
      bytes ??= ctx.entryBytes(Number(st.rows('SELECT coalesce(sum(' +
        (joinExpressionTerms(imageColumns(columns).map((c) => valueBytesSql('x.' + c)), '+') || '0') + '), 0) FROM ' + H + ' AS x', [])[0][0]), n);
      const meta = { kind: 'rows', op: 'delete', n, ...historyIdentity(table, identity), bytes, shared: shape !== null };
      if (shape) storeShared(st, shape, id, n, ctx.missingRows);
      admitEntry(st, id, 'rows', table, rowMetaText(texts, meta), bytes);
      named.set(id, { kind: 'rows', table, columns });
      return { id, bytes, rows: n };
    });
  }


  /**
   * An insert's or an import's rows, after it: their images copied into the
   * entry's TEMP table INSIDE the caller's savepoint, so the rows and their
   * history land or fail together. request: {ids, n} as encodeRowIds makes it.
   * ctx: as deleteRows's, plus patternBytes (an import counts its distinct
   * storage-class patterns). Undo removes rows still exactly their image;
   * redo restores them where their identities are free (replayRows).
   */
  function keepRows(request, ctx) {
    const { table, identity, columns } = ctx;
    const n = request.n;
    const texts = rowTexts(table, identity, columns);
    const { idn } = texts;
    const candidate = smallShape('rows', idn.width, columns.length, n);
    const st = env.statements();
    try {
      ensureTemp(st, candidate);
      const [count, valueBytes] = st.rows(texts.size, [request.ids], { useBigInt: true })[0].map(Number);
      if (count !== n) throw ctx.missingRows();
      // An import's distinct storage-class patterns, as its old answer kept
      // them (each once: 8, and 2 a character of each class name).
      const patternBytes = ctx.countPatterns && columns.length > 0
        ? Number(st.rows('SELECT coalesce(sum(8 + 2 * (' + joinExpressionTerms(columns.map((_, i) => 'length(p' + i + ')'), '+') + ')), 0) FROM (SELECT DISTINCT ' +
          columns.map((c, i) => 'typeof(t.' + Q(c) + ') AS p' + i).join(', ') + texts.named + ')', [request.ids])[0][0])
        : 0;
      const bytes = ctx.admit ? ctx.admit(valueBytes, count, patternBytes) : ctx.entryBytes(valueBytes, count, patternBytes);
      const shape = candidate && valueBytes <= SMALL_ENTRY_BYTES ? candidate : null;
      const id = mintId();
      const H = rowHistoryTable(st, shape, id, idn, columns);
      if (captureRows(st, H, texts, request.ids, ctx) !== n) throw ctx.missingRows();
      if (identity.kind === 'primaryKey' && capturedOtherKeys(st, H, identity, request.ids) !== 0) throw ctx.missingRows();
      const meta = { kind: 'rows', op: 'insert', n, ...historyIdentity(table, identity), bytes, shared: shape !== null };
      if (shape) storeShared(st, shape, id, n, ctx.missingRows);
      admitEntry(st, id, 'rows', table, rowMetaText(texts, meta), bytes);
      named.set(id, { kind: 'rows', table, columns });
      return { id, bytes, rows: n };
    } finally {
      st.free();
    }
  }

  /**
   * Undo or redo a row entry. A delete's undo and an insert's redo RESTORE
   * the rows: only where every identity is free, then each restored row must
   * be exactly its image. A delete's redo and an insert's undo REMOVE them:
   * only rows that are still exactly their image. Any miss rolls back and
   * refuses, as worker.js's row history did.
   */
  function replayRows(id, phase, resolve) {
    return withSavepoint('sp_history_replay_rows', 'replayRows', (st) => {
      const entry = catalogEntry(st, id);
      if (!entry) throw new RowHistoryConflictError(describe(id)?.table ?? 'the table');
      if (entry.kind !== 'rows') throw new Error('History entry ' + id + ' is not a row change');
      const meta = entry.meta;
      const ctx = resolve(entry.table);
      const { identity } = ctx;
      const idn = identitySql(identity);
      if (!sameIdentity(entry, identity) ||
          ctx.columns.length !== meta.columns.length || ctx.columns.some((c, i) => c !== meta.columns[i])) {
        throw new RowHistoryConflictError(entry.table);
      }
      const shape = shapeOfEntry('rows', meta);
      if (shape && !loadShared(st, shape, id, meta.n)) throw new RowHistoryConflictError(entry.table);
      const H = shape ? shape.work : entryTable(id);
      const T = escapeMainIdentifier(entry.table);
      const columns = meta.columns;
      const images = imageColumns(columns);
      // A few rows: their images' storage classes, read first, let the row
      // compare below compile per class (exactEqOfClass); compiling it is
      // most of a one-row replay. Many rows: their reads cost more than the
      // compile saves.
      const classes = meta.n <= CLASSED_COMPARE_ROWS && columns.length > 0 ? imageClasses(st, H, images) : null;
      const same = joinExpressionTerms(columns.map((c, i) => exactEqOfClass('t.' + Q(c), 'h.' + images[i], classes?.[i] ?? null)), 'AND') || '1';
      const restore = (meta.op === 'delete') === (phase === 'undo');
      if (restore) {
        env.assertMutationHasNoUntrackedPrograms('INSERT', entry.table, columns);
        const taken = Number(st.rows(identity.kind === 'rowid'
          ? 'SELECT count(*) FROM ' + T + ' WHERE ' + inEntry(identity, idn, '', H)
          : 'SELECT count(*) FROM ' + H + ' AS h CROSS JOIN ' + T + ' AS t ON ' + matchStored(idn, 't', 'h'), [])[0][0]);
        if (taken !== 0) throw new RowHistoryConflictError(entry.table);
        const rowid = identity.kind === 'rowid';
        const targets = [...(rowid ? ['rowid'] : []), ...columns.map(Q)];
        const sources = [...(rowid ? ['k0'] : []), ...images];
        env.beforeMainWrite();
        st.run('INSERT OR ABORT INTO ' + T + ' (' + targets.join(', ') + ') SELECT ' + sources.join(', ') + ' FROM ' + H + ' ORDER BY seq', []);
        if (env.changes() !== meta.n) throw new RowHistoryConflictError(entry.table);
        const exact = Number(st.rows('SELECT count(*) FROM ' + H + ' AS h CROSS JOIN ' + T + ' AS t ON ' + matchStored(idn, 't', 'h') + ' WHERE ' + same, [])[0][0]);
        if (exact !== meta.n) throw new RowHistoryConflictError(entry.table);
      } else {
        env.assertMutationHasNoUntrackedPrograms('DELETE', entry.table);
        if (identity.kind === 'rowid') {
          env.beforeMainWrite();
          st.run('DELETE FROM ' + T + ' WHERE rowid IN (SELECT h.k0 FROM ' + H + ' AS h CROSS JOIN ' + T + ' AS t ON t.rowid = h.k0 WHERE ' + same + ')', []);
          if (env.changes() !== meta.n) throw new RowHistoryConflictError(entry.table);
        } else {
          // Every row still exactly its image, then each deleted by its key.
          // Nothing runs between the two (no DELETE program: asserted above).
          const unchanged = Number(st.rows('SELECT count(*) FROM ' + H + ' AS h CROSS JOIN ' + T + ' AS t ON ' + matchStored(idn, 't', 'h') + ' WHERE ' + same, [])[0][0]);
          if (unchanged !== meta.n || !deleteKeyed(st, idn, H, entry.table)) throw new RowHistoryConflictError(entry.table);
        }
      }
      // As storeShared leaves it: a failed replay's rollback leaves it so too.
      if (shape) st.run('DELETE FROM ' + shape.work, []);
      return { performed: true };
    });
  }

  /** Per image column, the one storage class every row holds there, or null. */
  function imageClasses(st, H, images) {
    const rows = st.rows('SELECT ' + images.map((c) => 'typeof(' + c + ')').join(', ') + ' FROM ' + H, []);
    return images.map((_, i) => {
      const first = rows[0]?.[i] ?? null;
      return first !== null && rows.every((row) => row[i] === first) ? String(first) : null;
    });
  }

  /**
   * Delete the rows a WITHOUT ROWID entry names, each by its key (a TEMP
   * view's INSTEAD OF trigger, one DELETE a row): a row-value IN under the
   * key's collation is not searched by the key and scans the table. Answers
   * whether every row went, one each.
   */
  function deleteKeyed(st, idn, H, table) {
    const ks = kCols(idn);
    env.assertNoTempShadow(table);
    st.run('CREATE TEMP VIEW ' + UNIT_VIEW + ' AS SELECT ' + ks.map((k) => 'NULL AS ' + k).join(', '), []);
    st.run('CREATE TEMP TRIGGER "__sqlx_unit_0" INSTEAD OF INSERT ON ' + UNIT_VIEW + ' BEGIN ' +
      // Unqualified, as a trigger body requires (assertNoTempShadow above).
      'DELETE FROM ' + Q(table) + ' WHERE ' + idn.match('', (i) => 'NEW.k' + i) + '; ' +
      "SELECT RAISE(ABORT, '" + UNIT_CONFLICT + "') WHERE changes() <> 1; END", []);
    try {
      env.beforeMainWrite();
      st.run('INSERT INTO ' + UNIT_VIEW + '(' + ks.join(', ') + ') SELECT ' + ks.join(', ') + ' FROM ' + H + ' ORDER BY seq', []);
      return true;
    } catch (error) {
      if (String(error?.message).includes(UNIT_CONFLICT)) return false;
      throw error;
    } finally {
      st.run('DROP VIEW IF EXISTS temp.' + UNIT_VIEW, []);
    }
  }


  // ------------------------------------------------- cells kept from JavaScript

  /**
   * A batch the set-based shape cannot write keeps worker.js's row-at-a-time
   * edit and replay: a JSON merge (operation json_patch), whose replay plans a
   * three-way merge in JavaScript (json-utils.ts planJsonPatchHistoryReplay).
   * Its per-cell states are kept HERE, in the entry's TEMP table, as the
   * worker's own lossless JSON (cellsJson); they never reach the page.
   * Runs inside the caller's savepoint, so the edit and its history land or
   * fail together.
   */
  function keepJsCells(table, identity, cellsJson, count, bytes) {
    const st = env.statements();
    try {
      ensureTemp(st);
      const id = mintId();
      const H = entryTable(id);
      st.run('CREATE TEMP TABLE "__sqlx_h' + id + '"(' + JS_CELLS_BODY, []);
      st.run('INSERT INTO ' + H + '(seq, cell) SELECT key, value FROM pragma.json_each(?)', [cellsJson]);
      if (env.changes() !== count) throw new Error('Could not keep the history of an edit of ' + table);
      // At least what it stores, whatever the caller's estimate.
      const charged = Math.max(bytes, Number(st.rows('SELECT coalesce(sum(octet_length(cell)), 0) FROM ' + H, [])[0][0]));
      admitEntry(st, id, 'cells-js', table, JSON.stringify({ kind: 'cells-js', n: count, bytes: charged, ...historyIdentity(table, identity) }), charged);
      named.set(id, { kind: 'cells', table, columns: [] });
      return { id, bytes: charged };
    } finally {
      st.free();
    }
  }

  /** The cells keepJsCells kept, in order, as their JSON texts; null when the history is gone. */
  function readJsCells(id, identity) {
    const st = env.statements();
    try {
      const entry = catalogEntry(st, id);
      if (!entry || entry.kind !== 'cells-js' || !sameIdentity(entry, identity)) return null;
      const rows = st.rows('SELECT cell FROM ' + entryTable(id) + ' ORDER BY seq', []);
      if (rows.length !== entry.meta.n) return null;
      return { table: entry.table, cells: rows.map((row) => String(row[0])) };
    } finally {
      st.free();
    }
  }

  return {
    deleteRows,
    readNamedRows,
    unheldKeys,
    keepRows,
    decodeTagged,
    replayRows,
    keepJsCells,
    readJsCells,
    editCells,
    replayCells,
    dropEntries,
    heldEntries,
    carryEntries,
    restoreCarried,
    keepEntry,
    checkEditedRows,
    restoreKept,
    settleDrops,
    reset,
    /** The table an entry's catalog row names, or null when its history is gone. */
    peek(id) {
      assertHistoryId(id);
      const st = env.statements();
      try {
        const entry = catalogEntry(st, id);
        return entry ? { kind: entry.kind, table: entry.table } : null;
      } finally {
        st.free();
      }
    },
    describe
  };
}

/** SQLite folds ASCII case in identifiers. */
function sameIdentifier(a, b) {
  const fold = (s) => s.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0x20));
  return fold(a) === fold(b);
}
