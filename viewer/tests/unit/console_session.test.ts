/**
 * Which statements a console script writes in the native engine's session
 * transaction once it has ended it itself (src/core/console-session.ts). Every
 * word an SQLite statement can start with is here. That the engine keeps to it
 * is the native lane's (scripts/lib/native-console-rollback-lane.mjs).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { belongsInSession } from '../../src/core/console-session';

const inSession = [
  'INSERT INTO t VALUES (1)', 'REPLACE INTO t VALUES (1)', 'UPDATE t SET v = 1', 'update t set v = 1', 'DELETE FROM t',
  'WITH c AS (SELECT 1) DELETE FROM t', 'CREATE TABLE t (i)', 'CREATE TEMP TABLE t (i)', 'DROP TABLE t', 'ALTER TABLE t ADD COLUMN w',
  'REINDEX', 'ANALYZE;', 'PRAGMA user_version = 5', 'PRAGMA main.user_version=5', 'pragma "main" . "user_version" (5)', 'PRAGMA[application_id]=1',
  'PRAGMA schema_version = 9', 'PRAGMA optimize', 'PRAGMA main.optimize(0x10002);', 'PRAGMA incremental_vacuum(3)'
];
const asWritten = [
  // SQLite refuses or ignores these inside a transaction.
  'VACUUM', "VACUUM INTO 'x'", "ATTACH 'x' AS y", 'DETACH y', 'PRAGMA journal_mode = WAL', 'PRAGMA foreign_keys = ON', 'PRAGMA synchronous = OFF',
  'PRAGMA wal_checkpoint', 'PRAGMA locking_mode = EXCLUSIVE', 'PRAGMA auto_vacuum = 1', 'PRAGMA page_size = 4096', 'PRAGMA query_only = 1',
  // The user's own transaction.
  'BEGIN', 'BEGIN IMMEDIATE', 'COMMIT', 'END', 'ROLLBACK', 'ROLLBACK TO s', 'SAVEPOINT s', 'RELEASE s',
  // These read.
  'SELECT 1', 'VALUES (1)', 'EXPLAIN UPDATE t SET v = 1', 'PRAGMA user_version', 'PRAGMA user_version;', 'PRAGMA table_info(user_version)',
  // Not a statement SQLite knows, or a word that only starts like one.
  '', 'UPDATED t', 'INSERTS', 'PRAGMA user_versions = 5', '"UPDATE" t'
];

test('a statement that writes goes in the session, every other runs as it is written', () => {
  assert.deepEqual(inSession.filter(sql => !belongsInSession(sql)), []);
  assert.deepEqual(asWritten.filter(belongsInSession), []);
});
