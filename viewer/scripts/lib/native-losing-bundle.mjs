/**
 * A variant of the sidecar bundle that loses its session transaction when a
 * test says so: a chosen call on the connection rolls back and fails, as
 * SQLite does with SQLITE_IOERR. Only the calls of tjs:sqlite are wrapped;
 * everything above them is the shipped bundle.
 *
 * A read asks for it: SELECT 'lose:<what>:<n>', where the n-th call from there
 * on that <what> counts is the one that fails. any: every call; keep: those
 * that copy a history entry; copy-drop: closing a column probe in that copy;
 * drops: those that check dropped history;
 * mark: a console run's last check of its mark; counters, lines: the console's
 * mutation counters and its bounded reads; pages: the console's page count;
 * vacuum: a read of auto_vacuum;
 * commit: a COMMIT; page: those that read a page of
 * the table big; header: only a direct read of the file fails; off: none.
 * slow: nothing fails, the next copy of an entry takes <n> ms longer.
 * die, die-cached: that call finds that the connection's file no longer
 * answers, as after a drive was pulled out. From it on this connection, and no
 * other, is as one measured on a disk image that was detached by force: the
 * transaction stands, a COMMIT fails and takes it back, a read of the file
 * fails as of a damaged database, for die-cached only that one call's (the rest
 * is in SQLite's cache), and the file itself does not answer.
 */
import fs from 'node:fs';
import path from 'node:path';
import { BUNDLE_PATH } from './native-sidecar-lane.mjs';

const PREFIX = String.raw`import { Database as LaneDatabase } from 'tjs:sqlite';
{
  let what = 'off';
  let left = 0;
  /** Connection -> whether its cache answers. */
  const dead = new WeakMap();
  const unread = () => Object.assign(new Error('database disk image is malformed'), { errno: 11, code: 'SQLITE_CORRUPT' });
  const fail = (db, sql) => {
    if (/^\s*COMMIT\b/i.test(String(sql)) && db.inTransaction) exec.call(db, 'ROLLBACK');
    throw unread();
  };
  const needsFile = (sql) => /\bmain\b/i.test(sql) || !/^\s*(?:BEGIN|ROLLBACK|SAVEPOINT|RELEASE|PRAGMA)\b|sqlite_explorer_keep_|\btemp\b/i.test(sql);
  const { prepare, exec, allAsync } = LaneDatabase.prototype;
  const arm = (sql) => {
    const asked = /'lose:(any|keep|copy-drop|drops|mark|counters|lines|pages|vacuum|commit|page|slow|off|die|die-cached|header):([0-9]+)'/.exec(String(sql));
    if (asked) { what = asked[1]; left = Number(asked[2]); }
    return asked !== null;
  };
  const meet = (db, sql) => {
    // It asks the file itself, with nothing of SQLite's transaction in it.
    if (/sqlite_explorer_file_read/.test(String(sql))) return;
    if (dead.has(db)) {
      if (/^\s*COMMIT\b/i.test(String(sql)) || (!dead.get(db) && needsFile(String(sql)))) fail(db, sql);
      return;
    }
    if (what === 'copy-drop') {
      if (/sqlite_explorer_keep_begin/.test(String(sql))) what = 'copying';
      return;
    }
    if (what === 'copying' && /sqlite_explorer_keep_(commit|rollback)/.test(String(sql))) what = 'off';
    // query_only is a flag of the connection: no file is read for it, and a connection that could not set it is disabled.
    // And a ROLLBACK ends its transaction without a word of what the disk did.
    if (what === 'off' || what === 'header' || /query_only/.test(String(sql)) || String(sql) === 'ROLLBACK' || (/^(keep|slow)$/.test(what) && !/sqlite_explorer_keep_begin/.test(String(sql)))
      || (what === 'copying' && !/^DROP VIEW IF EXISTS temp\./i.test(String(sql)))
      || (what === 'drops' && !/^SELECT id FROM temp\."__sqlx_history" WHERE id IN/.test(String(sql)))
      || (what === 'mark' && !/^DELETE FROM temp\."__sqlx_console_mark"/.test(String(sql)))
      || (what === 'counters' && !(db.inTransaction && /^SELECT total_changes\(\) \|\|/.test(String(sql))))
      || (what === 'lines' && !/^WITH "__sqlx_console_rows"/.test(String(sql)))
      || (what === 'pages' && !/^PRAGMA main\.page_count$/i.test(String(sql)))
      || (what === 'vacuum' && !/^PRAGMA auto_vacuum$/i.test(String(sql)))
      || (what === 'commit' && String(sql) !== 'COMMIT') || (what === 'page' && !/"big"[^]* LIMIT /.test(String(sql)))) return;
    if (what === 'slow') {
      what = 'off';
      for (const end = performance.now() + left; performance.now() < end;);
      return;
    }
    left -= 1;
    if (left > 0) return;
    if (what.startsWith('die')) {
      dead.set(db, what === 'die-cached');
      what = 'off';
      console.error('[lane] the file is gone at ' + String(sql).slice(0, 120));
      fail(db, sql);
    }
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
      all(...args) {
        meet(db, sql);
        if (what === 'header' && /sqlite_explorer_file_read/.test(String(sql)) && --left === 0) {
          what = 'off';
          return [{ code: 10 }];
        }
        return dead.has(db) && /sqlite_explorer_file_read/.test(String(sql)) ? [{ code: 10 }] : statement.all(...args);
      },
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
