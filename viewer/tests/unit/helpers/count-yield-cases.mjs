/**
 * A row count gives way to the next request on its database (desktop-host.js
 * countRows), through the real desktop host on both engines: count_yield.test.ts
 * runs these on WebAssembly, scripts/lib/native-count-yield.mjs through the
 * sidecar.
 *
 * `series` counts the rows its one-row table `knob` names. At ENDLESS no count
 * of it ends, so a request that answers beside one was let through, and an edit
 * of the knob decides what the count is when it is asked again.
 */
const ENDLESS = 1e12;
export const COUNT_YIELD_SCHEMA = 'CREATE TABLE knob (id INTEGER PRIMARY KEY, n INTEGER); CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);' +
  `INSERT INTO knob VALUES (1, ${ENDLESS}); INSERT INTO t VALUES (1, 'a'), (2, 'b'), (3, 'c');` +
  'CREATE VIEW broken AS SELECT x FROM gone; CREATE VIEW series AS WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < (SELECT n FROM knob)) SELECT i FROM c;';
/** How often a count gives way (desktop-host.js COUNT_STOPS). */
const STOPS = 3;

const show = (value) => JSON.stringify(value) ?? String(value);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const outcome = (promise) => promise.then((value) => value, (error) => ({ refused: String(error?.message ?? error).slice(0, 200) }));
function expect(actual, expected, what) {
  if (show(actual) !== show(expected)) throw new Error(`${what}: ${show(actual)}, not ${show(expected)}`);
}

const count = (h, table = 'series', options = {}) => outcome(h.host.invoke('fetchTableCount', [table, {
  columns: ['i'], filters: [], globalFilter: undefined, globalFilterColumns: ['i'], ...options
}]));
const page = (h, table, columns, filters = []) => h.host.invoke('fetchTableData', [table, {
  columns, filters, globalFilterColumns: columns, limit: 2, pageSize: 2, offset: 0
}]);
const set = (h, table, column, value) => h.host.invoke('updateCellBatch', [table, [{ rowId: 1, column, value }], 'Edit 1 cell', 1048576]);
const setKnob = (h, n) => set(h, 'knob', 'n', n);
const scalar = async (h, sql) => (await h.host.invoke('runQuery', [sql]))[0].rows[0][0];
/** A count that is running, as `answer`. */
async function counting(h, ms = 50, table = 'series') {
  const before = h.asked();
  const answer = count(h, table);
  await h.untilAsked(before + 1);
  if (ms > 0) await sleep(ms);
  return { answer };
}
const counted = (n) => ({ count: n, isExact: true });

const activeId = (h) => h.host.listDatabases().find((entry) => entry.isActive).dbId;

/** @type {{name: string, run: (h: any) => Promise<void>, engines?: string[]}[]} */
export const COUNT_YIELD_CASES = [
  {
    name: 'a filtered count binds its values, and a refusal is still one',
    async run(h) {
      const columns = { columns: ['id', 'v'], globalFilterColumns: ['id', 'v'] };
      expect(await count(h, 't', { ...columns, filters: [{ column: 'v', value: 'b' }] }), counted(1), 'by a column');
      expect(await count(h, 't', { ...columns, globalFilter: '3' }), counted(1), 'by every column');
      expect(await count(h, 't', { ...columns, filters: [{ column: 'v', value: 'b' }], globalFilter: '3' }), counted(0), 'by both');
      const { refused } = await count(h, 'broken', { columns: ['x'], globalFilterColumns: ['x'] });
      expect(/^no such table: main\.gone\b/.test(refused), true, `the refusal "${refused}"`);
      expect(await count(h, 't'), counted(3), 'after the refusal');
    }
  },
  {
    name: 'a count goes on beside another database, which does not wait for it',
    async run(h) {
      const first = activeId(h);
      const { answer } = await counting(h);
      await h.openOther();
      expect(activeId(h) !== first, true, 'another database is active');
      expect(await count(h, 't'), counted(3), 'its count');
      await setKnob(h, 9);
      await h.host.setActiveDb(first);
      expect(await scalar(h, 'SELECT n FROM knob'), ENDLESS, 'the first database\'s own row');
      await setKnob(h, 5);
      expect(await answer, counted(5), 'the count of the first database');
    }
  },
  {
    name: 'an edit goes first, and the count is of the edited rows',
    async run(h) {
      const { answer } = await counting(h);
      await setKnob(h, 5);
      expect(await answer, counted(5), 'the count');
      expect(h.asked(), 2, 'counts asked');
      expect(h.host.hasUnsavedChanges(), true, 'the edit is pending');
    }
  },
  {
    name: 'an undo goes first, and the count is of the rows it left',
    async run(h) {
      await setKnob(h, 4);
      await setKnob(h, ENDLESS);
      const { answer } = await counting(h);
      expect((await h.host.invoke('triggerUndo', [])).performed, true, 'undone');
      expect(await answer, counted(4), 'the count');
      expect(await scalar(h, 'SELECT n FROM knob'), 4, 'the first edit');
    }
  },
  {
    name: 'a Save goes first and writes the edits',
    async run(h) {
      await set(h, 't', 'v', 'saved');
      const { answer } = await counting(h);
      expect((await h.host.saveToDisk())?.success, true, 'saved');
      expect(h.host.hasUnsavedChanges(), false, 'unsaved changes');
      expect(await h.disk('SELECT v FROM t WHERE id = 1'), 'saved', 'the file');
      await setKnob(h, 6);
      expect(await answer, counted(6), 'the count');
    }
  },
  {
    name: 'a console read and a console write go first and keep the unsaved edit',
    async run(h) {
      await set(h, 't', 'v', 'mine');
      const { answer } = await counting(h);
      const read = await h.host.invoke('runConsole', ['SELECT v FROM t WHERE id = 1', {}]);
      expect([read.error ?? null, read.stopped ?? false, read.results?.length], [null, false, 1], 'the read');
      const write = await h.host.invoke('runConsole', ["INSERT INTO t VALUES (4, 'd'); UPDATE knob SET n = 3;", {}]);
      expect([write.error ?? null, write.stopped ?? false, write.rolledBack], [null, false, false], 'the write');
      expect(await answer, counted(3), 'the count');
      expect(await scalar(h, 'SELECT group_concat(v) FROM (SELECT v FROM t ORDER BY id)'), 'mine,b,c,d', 'the rows');
      expect(await h.disk('SELECT group_concat(v) FROM (SELECT v FROM t ORDER BY id)'), 'a,b,c', 'the file');
    }
  },
  {
    name: 'a count the page left for another table is given up',
    async run(h) {
      const { answer } = await counting(h);
      expect((await h.host.invoke('getTableInfo', ['t'])).length, 2, 'columns');
      expect(await answer, { superseded: true }, 'the count left');
      expect((await page(h, 't', ['id', 'v'])).rows.length, 2, 'the page');
      expect(await count(h, 't'), counted(3), 'the other table\'s count');
      expect(h.asked(), 2, 'counts asked');
    }
  },
  {
    name: 'a count of rows the page no longer filters by is given up, and one of the same rows is not',
    async run(h) {
      const { answer } = await counting(h);
      await page(h, 'series', ['i']);
      const left = Symbol();
      expect(await Promise.race([answer, sleep(300).then(() => left)]) === left, true, 'a page of the same rows leaves the count');
      await page(h, 'series', ['i'], [{ column: 'i', value: '1' }]);
      expect(await answer, { superseded: true }, 'the count left');
    }
  },
  {
    name: 'a second request for the count joins it, and another count takes its place',
    async run(h) {
      const { answer } = await counting(h);
      const joined = count(h);
      const other = count(h, 't');
      expect(await other, counted(3), 'the count that took its place');
      expect([await answer, await joined], [{ superseded: true }, { superseded: true }], 'the count and the one that joined it');
      expect(h.asked(), 2, 'counts asked');
    }
  },
  {
    name: 'a count that has given way three times is let through to its end',
    async run(h) {
      await setKnob(h, 3_000_000);
      const answer = count(h);
      let done = false;
      void answer.then(() => { done = true; });
      let answered = 0;
      for (let run = 1; run <= STOPS + 1 && !done; run++) {
        await h.untilAsked(run);
        await sleep(20);
        // Never idle long enough to say the user has stopped.
        expect(await scalar(h, 'SELECT count(*) FROM t'), 3, 'a request beside the count');
        answered += 1;
      }
      expect(await answer, counted(3_000_000), 'the count');
      expect([answered, h.asked()], [STOPS + 1, STOPS + 1], 'requests sent and counts asked');
    }
  },
  {
    name: 'Refresh From Disk and a close end a count without waiting for it',
    async run(h) {
      const { answer } = await counting(h);
      await h.host.refreshFromDisk();
      expect(await h.disk('SELECT n FROM knob'), ENDLESS, 'the file');
      const { answer: again } = await counting(h);
      await h.host.closeDatabase(activeId(h));
      for (const [when, ended] of [['refresh', await answer], ['close', await again]]) {
        expect('count' in ended, false, `a count after the ${when}: ${show(ended)}`);
      }
    }
  },
  {
    name: 'a count waits for the inspector\'s snapshot to close',
    async run(h) {
      const session = await h.host.invoke('openCellReadSession', [{ table: 't', rowId: 1, column: 'v' }]);
      const answer = count(h, 't');
      await sleep(250);
      expect(h.asked(), 0, 'counts asked beside the snapshot');
      // The engine is asked at last, since only it knows whether the session is still open.
      await h.untilAsked(1);
      await sleep(50);
      await h.host.invoke('closeCellReadSession', [session.sessionId]);
      expect(await answer, counted(3), 'the count');
      // Nor does it wait for one that went with its database.
      await h.host.invoke('openCellReadSession', [{ table: 't', rowId: 1, column: 'v' }]);
      const last = count(h, 'knob');
      await h.host.closeDatabase(activeId(h));
      expect('count' in await last, false, 'a count after the close');
    }
  },
  {
    // The key order an edit needs is read between requests, which the count would stop.
    name: 'a count waits longer once an edit is coming',
    engines: ['native'],
    async run(h) {
      const { answer } = await counting(h);
      await h.host.invoke('startKeyOrderRead', ['t']);
      const since = performance.now();
      await h.untilAsked(2);
      if (performance.now() - since < 800) throw new Error(`asked again after ${Math.round(performance.now() - since)} ms`);
      await setKnob(h, 2);
      expect(await answer, counted(2), 'the count');
    }
  },
  {
    name: 'a count that gave way holds no lock against another program',
    engines: ['native'],
    async run(h) {
      const { answer } = await counting(h);
      expect(await scalar(h, 'SELECT count(*) FROM t'), 3, 'the request');
      // No timer of the host runs before this returns, so the count is not asked again yet.
      h.other.exec('UPDATE knob SET n = 8');
      expect(await answer, counted(8), 'the count');
    }
  },
  {
    // A stop is asked for at every point of a short count, its end included, and
    // the next frame writes: a stop that reached the write would take the
    // session's transaction, and every edit in it, with it. `plain` is read by
    // SQLite's own count of a b-tree, whose unfinished sum must not be answered.
    name: 'no stop reaches the write that follows the count, nor leaves a part of the count',
    engines: ['native'],
    async run(h) {
      h.other.exec('CREATE TABLE plain (v); WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 200000) INSERT INTO plain SELECT hex(zeroblob(100)) FROM c');
      await setKnob(h, 40_000);
      const EDITS = 40;
      for (let edit = 0; edit < EDITS; edit++) {
        const [table, rows] = edit % 2 ? ['plain', 200_000] : ['series', 40_000];
        const { answer } = await counting(h, edit / 2, table);
        await set(h, 't', 'v', `edit ${edit}`);
        expect(await answer, counted(rows), `the count of ${table} asked to stop after ${edit / 2} ms`);
      }
      if (h.asked() === EDITS) throw new Error('no count was stopped');
      expect(await scalar(h, 'SELECT v FROM t WHERE id = 1'), `edit ${EDITS - 1}`, 'the last edit');
      expect(await h.disk('SELECT v FROM t WHERE id = 1'), 'a', 'the file');
      for (let edit = 0; edit < EDITS; edit++) await h.host.invoke('triggerUndo', []);
      expect([await scalar(h, 'SELECT v FROM t WHERE id = 1'), await scalar(h, 'SELECT n FROM knob')], ['a', 40_000], 'after every undo');
    }
  }
];
