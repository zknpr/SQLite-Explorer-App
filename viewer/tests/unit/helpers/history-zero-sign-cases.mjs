/**
 * Row history over a REAL zero whose sign changed outside history: the undo
 * of an added row or of an import REMOVES rows (engine-history.js replayRows),
 * and must refuse when a row is no longer exactly its recorded image. SQL
 * compares 0.0 and -0.0 as equal and a column without a declared type keeps
 * either, so the image compare checks a zero's sign as well (exactEq,
 * exactEqOfClass). The delete redo, the other removing replay, is in
 * history-oracle-cases.mjs.
 *
 * The recorded zero comes from the column's DEFAULT: a JavaScript row value
 * cannot be a REAL 0.0 (0 binds as INTEGER), and -0 binds as INTEGER 0 on
 * WebAssembly. One row and 100 rows: up to CLASSED_COMPARE_ROWS (64) rows the
 * compare is compiled per storage class (exactEqOfClass), past it exactEq.
 * Shared by engine_history_zero_sign.test.ts (WebAssembly) and the native lane
 * (scripts/lib/native-history-zero-sign.mjs).
 */
export const CONFLICT = /changed outside SQLite Explorer history/;

export const ZERO_SIGN_CASES = [];
for (const [recorded, outside] of [['0.0', '-0.0'], ['-0.0', '0.0']]) {
  for (const suffix of ['', ' WITHOUT ROWID']) {
    for (const [op, n] of [['insert', 1], ['import', 1], ['import', 100]]) {
      ZERO_SIGN_CASES.push({
        name: (op === 'insert' ? 'an added row' : 'an import of ' + n + ' row' + (n === 1 ? '' : 's')) +
          ': undo refused after ' + recorded + ' became ' + outside + ' outside history' + suffix,
        schema: 'CREATE TABLE s (id INTEGER PRIMARY KEY, a DEFAULT ' + recorded + ')' + suffix,
        recorded, outside, op, n
      });
    }
  }
}

const zero = (literal) => (literal.startsWith('-') ? -0 : 0);

/**
 * Run one case through `invoke(method, ...payload)`, which answers the
 * method's data or throws with the worker's message. The schema is already
 * in place. Throws an Error naming the first expectation that failed.
 */
export async function runZeroSignCase(invoke, kase) {
  const rows = async (sql) => ((await invoke('runQuery', sql))[0]?.rows ?? []).map((row) => Array.from(row));
  const expect = (condition, message) => { if (!condition) throw new Error(kase.name + ': ' + message); };
  const firstRow = async () => (await rows('SELECT typeof(a), a FROM s WHERE id = 1'))[0];
  const count = async () => Number((await rows('SELECT count(*) FROM s'))[0][0]);

  let id;
  if (kase.op === 'insert') {
    id = (await invoke('insertRowWithHistory', 's', { id: 1 })).history.id;
  } else {
    const target = await invoke('getImportTarget', 's');
    const answer = await invoke('importRows', 's', Array.from({ length: kase.n }, (_, i) => ({ id: i + 1 })),
      { expectedSchemaVersion: target.schemaVersion });
    id = answer.history.id;
  }
  // The precondition: the rows hold the recorded zero, sign included.
  let [kind, value] = await firstRow();
  expect(kind === 'real' && Object.is(value, zero(kase.recorded)), 'the row holds ' + kind + ' ' + String(Object.is(value, -0) ? '-0' : value) + ', not ' + kase.recorded);
  expect(await count() === kase.n, 'the ' + kase.op + ' left ' + await count() + ' rows, not ' + kase.n);

  await invoke('runQuery', 'UPDATE s SET a = ' + kase.outside + ' WHERE id = 1');
  let refusal = 'accepted';
  try { await invoke('undoHistoryEntry', id); } catch (error) { refusal = String(error?.message ?? error); }
  expect(CONFLICT.test(refusal), 'the undo answered ' + refusal.slice(0, 200));
  expect(await count() === kase.n, 'the refused undo left ' + await count() + ' rows, not ' + kase.n);
  [kind, value] = await firstRow();
  expect(kind === 'real' && Object.is(value, zero(kase.outside)), 'the refused undo changed row 1 to ' + kind + ' ' + String(value));

  // The positive arm: with the recorded zero back, the same undo applies.
  await invoke('runQuery', 'UPDATE s SET a = ' + kase.recorded + ' WHERE id = 1');
  await invoke('undoHistoryEntry', id);
  expect(await count() === 0, 'the undo with the recorded zero back left ' + await count() + ' rows');
}
