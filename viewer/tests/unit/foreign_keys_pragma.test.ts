/**
 * The value a console's PRAGMA foreign_keys asks for (src/core/foreign-keys-pragma.ts),
 * held to what SQLite makes of the same text outside a transaction. The hint for one
 * that SQLite ignored rests on it (wasm_worker.test.ts, native-console-rollback-lane.mjs).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';
import { foreignKeysAsked } from '../../src/core/foreign-keys-pragma';

const VALUES = [
  '0', '1', '2', '00', '01', '256', '257', '1.5', '0.5', '0x1', '0x100', '2147483647', '2147483648', '99999999999', '+1', '-1', '- 1',
  'ON', 'on', 'Yes', 'true', 'off', 'NO', 'false', 'full', 'extra', 'delete', 'default', 'banana',
  "'1'", "'on'", '"on"', '[on]', '`on`', "' on'", "'on '", '"o\'n"', "'1on'", "' 1'", "''"
];

test('the value a PRAGMA foreign_keys asks for is read as SQLite reads it', async () => {
  const SQL = await initSqlJs({ wasmBinary: new Uint8Array(readFileSync(path.resolve(process.cwd(), 'vendor/sql.js/sql-wasm.wasm'))).buffer });
  const db = new SQL.Database();
  const now = () => db.exec('PRAGMA foreign_keys')[0].values[0][0] === 1;
  const wrong: unknown[] = [];
  for (const value of VALUES) {
    for (const sql of [
      `PRAGMA foreign_keys = ${value}`, `pragma Foreign_Keys=${value};`, `PRAGMA main.foreign_keys(${value})`, `PRAGMA "main" . "foreign_keys" ( ${value} ) ;`
    ]) {
      const set = [false, true].map((before) => { db.run(`PRAGMA foreign_keys = ${before ? 1 : 0}`); db.run(sql); return now(); });
      assert.equal(set[0], set[1], sql);
      if (foreignKeysAsked(sql) !== set[0]) wrong.push([sql, set[0], foreignKeysAsked(sql)]);
    }
  }
  db.close();
  assert.deepEqual(wrong, []);
});

test('a statement that sets no foreign_keys asks for nothing', () => {
  for (const sql of [
    'PRAGMA foreign_keys', 'PRAGMA foreign_keys;', 'PRAGMA main.foreign_keys', 'PRAGMA defer_foreign_keys = 1', 'PRAGMA foreign_key_check(t)',
    'PRAGMA foreign_key_list(foreign_keys)', 'PRAGMA user_version = 1', "SELECT 'PRAGMA foreign_keys = 1'", 'UPDATE foreign_keys SET v = 1', ''
  ]) assert.equal(foreignKeysAsked(sql), null, sql);
});
