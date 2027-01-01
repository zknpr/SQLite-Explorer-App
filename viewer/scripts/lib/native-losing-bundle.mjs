/**
 * A variant of the sidecar bundle that loses its session transaction when a
 * test says so: a chosen call on the connection rolls back and fails, as
 * SQLite does with SQLITE_IOERR. Only the calls of tjs:sqlite are wrapped;
 * everything above them is the shipped bundle.
 *
 * A read asks for it: SELECT 'lose:<what>:<n>', where the n-th call from there
 * on that <what> counts is the one that fails. any: every call; keep: those
 * that copy a history entry; commit: a COMMIT; page: those that read a page of
 * the table big; off: none.
 * slow: nothing fails, the next copy of an entry takes <n> ms longer.
 */
import fs from 'node:fs';
import path from 'node:path';
import { BUNDLE_PATH } from './native-sidecar-lane.mjs';

const PREFIX = `import { Database as LaneDatabase } from 'tjs:sqlite';
{
  let what = 'off';
  let left = 0;
  const { prepare, exec, allAsync } = LaneDatabase.prototype;
  const arm = (sql) => {
    const asked = /'lose:(any|keep|commit|page|slow|off):([0-9]+)'/.exec(String(sql));
    if (asked) { what = asked[1]; left = Number(asked[2]); }
    return asked !== null;
  };
  const meet = (db, sql) => {
    // query_only is a flag of the connection: no file is read for it, and a connection that could not set it is disabled.
    // And a ROLLBACK ends its transaction without a word of what the disk did.
    if (what === 'off' || /query_only/.test(String(sql)) || String(sql) === 'ROLLBACK' || (/^(keep|slow)$/.test(what) && !/sqlite_explorer_keep_begin/.test(String(sql)))
      || (what === 'commit' && String(sql) !== 'COMMIT') || (what === 'page' && !/"big"[^]* LIMIT /.test(String(sql)))) return;
    if (what === 'slow') {
      what = 'off';
      for (const end = performance.now() + left; performance.now() < end;);
      return;
    }
    left -= 1;
    if (left > 0) return;
    what = 'off';
    const open = db.inTransaction;
    if (open) exec.call(db, 'ROLLBACK');
    console.error('[lane] lost at ' + (open ? '' : 'no transaction ') + String(sql).slice(0, 120));
    throw Object.assign(new Error('disk I/O error'), { errno: 10, code: 'SQLITE_IOERR' });
  };
  LaneDatabase.prototype.prepare = function (sql) {
    if (!arm(sql)) meet(this, sql);
    const statement = prepare.call(this, sql);
    const db = this;
    return {
      all(...args) { meet(db, sql); return statement.all(...args); },
      run(...args) { meet(db, sql); return statement.run(...args); },
      finalize() { return statement.finalize(); },
      toString() { return statement.toString(); }
    };
  };
  LaneDatabase.prototype.exec = function (sql) { meet(this, sql); return exec.call(this, sql); };
  LaneDatabase.prototype.allAsync = async function (sql, ...rest) { meet(this, sql); return allAsync.call(this, sql, ...rest); };
}
`;

/** The variant's path, written once in `scratch`. */
export function losingBundle(scratch) {
    const script = path.join(scratch, 'losing-native-worker.js');
    if (!fs.existsSync(script)) fs.writeFileSync(script, PREFIX + fs.readFileSync(BUNDLE_PATH, 'utf8'));
    return script;
}
