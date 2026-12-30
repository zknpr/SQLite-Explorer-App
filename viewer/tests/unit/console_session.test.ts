/**
 * Which statements a console script writes in the native engine's session
 * transaction once it has ended it itself (src/core/console-session.ts). Every
 * word an SQLite statement can start with is here. That the engine keeps to it
 * is the native lane's (scripts/lib/native-console-rollback-lane.mjs).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { belongsInSession, endUnusedTransaction, headerMeasure, writesUncounted } from '../../src/core/console-session';

const inSession = [
  'INSERT INTO t VALUES (1)', 'REPLACE INTO t VALUES (1)', 'UPDATE t SET v = 1', 'update t set v = 1', 'DELETE FROM t',
  'WITH c AS (SELECT 1) DELETE FROM t', 'CREATE TABLE t (i)', 'CREATE TEMP TABLE t (i)', 'DROP TABLE t', 'ALTER TABLE t ADD COLUMN w',
  'REINDEX', 'ANALYZE;', 'PRAGMA user_version = 5', 'PRAGMA main.user_version=5', 'pragma "main" . "user_version" (5)', 'PRAGMA[application_id]=1',
  'PRAGMA schema_version = 9', 'PRAGMA auto_vacuum = 1', 'PRAGMA main."auto_vacuum"(FULL)', 'PRAGMA default_cache_size = 100', 'PRAGMA optimize', 'PRAGMA main.optimize(0x10002);', 'PRAGMA incremental_vacuum(3)'
];
const asWritten = [
  // SQLite refuses or ignores these inside a transaction.
  'VACUUM', "VACUUM INTO 'x'", "ATTACH 'x' AS y", 'DETACH y', 'PRAGMA journal_mode = WAL', 'PRAGMA foreign_keys = ON', 'PRAGMA synchronous = OFF',
  'PRAGMA wal_checkpoint', 'PRAGMA locking_mode = EXCLUSIVE', 'PRAGMA page_size = 4096', 'PRAGMA query_only = 1',
  // The user's own transaction.
  'BEGIN', 'BEGIN IMMEDIATE', 'COMMIT', 'END', 'ROLLBACK', 'ROLLBACK TO s', 'SAVEPOINT s', 'RELEASE s',
  // These read.
  'SELECT 1', 'VALUES (1)', 'EXPLAIN UPDATE t SET v = 1', 'PRAGMA user_version', 'PRAGMA user_version;', 'PRAGMA auto_vacuum', 'PRAGMA table_info(user_version)',
  // Not a statement SQLite knows, or a word that only starts like one.
  '', 'UPDATED t', 'INSERTS', 'PRAGMA user_versions = 5', '"UPDATE" t'
];

test('a statement that writes goes in the session, every other runs as it is written', () => {
  assert.deepEqual(inSession.filter(sql => !belongsInSession(sql)), []);
  assert.deepEqual(asWritten.filter(belongsInSession), []);
});

test('a statement that writes pages no counter sees is one with its pragma\'s names quoted too', () => {
  const uncounted = ['ANALYZE', 'reindex t', 'PRAGMA optimize', 'PRAGMA incremental_vacuum(3);', 'PRAGMA main.incremental_vacuum',
    'PRAGMA "incremental_vacuum"', "PRAGMA'main'.[incremental_vacuum](3)", 'pragma `main` . "Optimize"'];
  assert.deepEqual(uncounted.filter(sql => !writesUncounted(sql)), []);
  assert.deepEqual(['UPDATE t SET v = 1', 'PRAGMA user_version = 5', 'PRAGMA "incremental_vacuums"', 'PRAGMA optimizer', 'PRAGMA table_info("incremental_vacuum")',
    'PRAGMA auto_vacuum', 'SELECT 1', ''].filter(writesUncounted), []);
});

test('a pragma that sets a value in the header is measured by what shows its change', () => {
  const measured = { "PRAGMA auto_vacuum = 'FULL'": 'auto_vacuum', 'pragma"main".[Auto_Vacuum](2);': 'auto_vacuum', 'PRAGMA default_cache_size=9': 'default_cache_size',
    'PRAGMA user_version = 0': 'page_count', 'PRAGMA main.application_id(1)': 'page_count', 'PRAGMA `schema_version` = 3': 'page_count' };
  assert.deepEqual(Object.keys(measured).map(headerMeasure), Object.values(measured));
  assert.deepEqual(['PRAGMA auto_vacuum', 'PRAGMA user_version;', 'PRAGMA auto_vacuums = 1', 'PRAGMA page_size = 1024', 'PRAGMA table_info("auto_vacuum")', 'PRAGMA incremental_vacuum(1)',
    'UPDATE auto_vacuum SET a = 1', ''].filter(sql => headerMeasure(sql) !== null), []);
});

test('an unused transaction ends by COMMIT, by ROLLBACK where that is refused, and what still holds it open is said', () => {
  const ended = (refused: string[], { endsItself = false, by }: { endsItself?: boolean; by?: 'ROLLBACK' } = {}) => {
    const ran: string[] = [];
    let open = true;
    const run = (sql: string) => {
      ran.push(sql);
      if (refused.includes(sql)) {
        if (endsItself) open = false;
        throw new Error(sql + ' refused');
      }
      open = false;
    };
    let error = null;
    try { endUnusedTransaction(run, () => open, by); } catch (failure) { error = (failure as Error).message; }
    return [ran.join(), open, error];
  };
  assert.deepEqual(ended([]), ['COMMIT', false, null]);
  assert.deepEqual(ended([], { by: 'ROLLBACK' }), ['ROLLBACK', false, null]);
  assert.deepEqual(ended(['COMMIT']), ['COMMIT,ROLLBACK', false, 'COMMIT refused']);
  assert.deepEqual(ended(['COMMIT'], { endsItself: true }), ['COMMIT', false, 'COMMIT refused'], 'SQLite ended it with the failure');
  const stays = 'The transaction could not be rolled back (ROLLBACK refused): save to unlock the file for other programs';
  assert.deepEqual(ended(['COMMIT', 'ROLLBACK']), ['COMMIT,ROLLBACK', true, 'COMMIT refused. ' + stays]);
  assert.deepEqual(ended(['ROLLBACK'], { by: 'ROLLBACK' }), ['ROLLBACK', true, stays]);
  assert.deepEqual(ended(['ROLLBACK'], { by: 'ROLLBACK', endsItself: true }), ['ROLLBACK', false, null]);
});
