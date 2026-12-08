/**
 * Engine history in a file that names its own objects json_each and
 * jsonb_each. The history's SQL expands the page's ids and edit lists with
 * SQLite's json_each and jsonb_each; called by bare name, a table of the file
 * stood in for them: a plain table failed every drop, edit and delete, and an
 * FTS4 table (WebAssembly; its hidden column takes the call's argument as a
 * MATCH) answered nothing, so historyEntriesHeld said no entry was held and
 * dropHistoryEntries dropped nothing while it reported each id dropped. The
 * calls name the pragma schema (pragma.json_each), where only SQLite's own
 * eponymous tables live, so every operation here works as it does in a file
 * without those names.
 *
 * Shared by engine_history_json_shadow.test.ts (WebAssembly) and the native
 * lane (scripts/lib/native-history-json-shadow.mjs).
 */
export const JSON_SHADOW_CASES = [
  { name: 'a plain table named json_each', shadow: 'CREATE TABLE json_each (value, key);' },
  { name: 'a plain table named jsonb_each', shadow: 'CREATE TABLE jsonb_each (value, key);' },
  { name: 'FTS5 tables named json_each and jsonb_each', shadow: 'CREATE VIRTUAL TABLE json_each USING fts5(value, key); CREATE VIRTUAL TABLE jsonb_each USING fts5(value, key);' },
  // The native engine has no FTS4; the app hands such a file to WebAssembly.
  // These answer nothing where they stand in, rather than fail.
  { name: 'an FTS4 table named json_each', shadow: 'CREATE VIRTUAL TABLE json_each USING fts4(value, key);', engines: ['wasm'] },
  { name: 'an FTS4 table named jsonb_each', shadow: 'CREATE VIRTUAL TABLE jsonb_each USING fts4(value, key);', engines: ['wasm'] }
];

export const JSON_SHADOW_BASE = "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT, doc TEXT); INSERT INTO t VALUES (1, 'a', '{\"n\":1}'), (2, 'b', '{}'), (3, 'c', '{}'); " +
  "CREATE TABLE w (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID; INSERT INTO w VALUES ('k1', 'x'), ('k2', 'y');";

/**
 * Edits, a JSON merge and deletes on a rowid and a WITHOUT ROWID table, each
 * undone and redone; then which entries are held, and a drop. invoke(method,
 * ...payload) answers the method's data or throws the worker's message; codec
 * is history-codec.ts encodeCellEdits and encodeRowIds and row-identity.ts
 * encodePrimaryKeyRecordId.
 */
export async function runJsonShadowCase(invoke, kase, codec) {
  const expect = (condition, message) => { if (!condition) throw new Error(kase.name + ': ' + message); };
  const state = async () => JSON.stringify(((await invoke('runQuery',
    "SELECT (SELECT group_concat(id || '=' || v || doc, ',') FROM (SELECT * FROM t ORDER BY id)) || ' / ' || " +
    "(SELECT group_concat(k || '=' || v, ',') FROM (SELECT * FROM w ORDER BY k))"))[0]?.rows ?? [])[0]?.[0]);
  const key = (k) => codec.encodePrimaryKeyRecordId([{ identifier: 'k', declaredType: 'TEXT', position: 1 }], [k]);
  const edit = async (table, updates) => (await invoke('updateCellBatch', table, codec.encodeCellEdits(table, updates), null, null, null, null, null)).history.id;
  const del = async (table, ids) => (await invoke('deleteRows', table, codec.encodeRowIds(ids), null)).history.id;

  const start = await state();
  const steps = [];
  const step = async (label, run) => { const id = await run(); steps.push({ label, id, after: await state() }); };
  await step('an edit of t', () => edit('t', [{ rowId: 1, column: 'v', value: 'A' }]));
  await step('an edit of w', () => edit('w', [{ rowId: key('k1'), column: 'v', value: 'X' }]));
  const early = (await invoke('historyEntriesHeld', [steps[0].id, steps[1].id])).held;
  expect(JSON.stringify(early) === JSON.stringify([steps[0].id, steps[1].id]), 'historyEntriesHeld answered ' + JSON.stringify(early) + ' for the two edits');
  await step('a JSON merge', () => edit('t', [{ rowId: 1, column: 'doc', value: '{"m":2}', operation: 'json_patch' }]));
  await step('a delete from t', () => del('t', [2]));
  await step('a delete from w', () => del('w', [key('k2')]));
  expect(steps.at(-1).after === JSON.stringify('1=A{"n":1,"m":2},3=c{} / k1=X'), 'the changes left ' + steps.at(-1).after);

  const ids = steps.map((s) => s.id);
  const held = (await invoke('historyEntriesHeld', ids)).held;
  expect(JSON.stringify(held) === JSON.stringify(ids), 'historyEntriesHeld answered ' + JSON.stringify(held) + ' for ' + JSON.stringify(ids));

  for (let i = steps.length - 1; i >= 0; i--) {
    await invoke('undoHistoryEntry', steps[i].id);
    const want = i === 0 ? start : steps[i - 1].after;
    expect(await state() === want, 'the undo of ' + steps[i].label + ' left ' + await state() + ', not ' + want);
  }
  for (const s of steps) {
    await invoke('redoHistoryEntry', s.id);
    expect(await state() === s.after, 'the redo of ' + s.label + ' left ' + await state() + ', not ' + s.after);
  }

  const dropped = (await invoke('dropHistoryEntries', [ids[0], ids[1]])).dropped;
  expect(dropped === 2, 'dropHistoryEntries answered ' + dropped);
  const left = (await invoke('historyEntriesHeld', ids)).held;
  expect(JSON.stringify(left) === JSON.stringify(ids.slice(2)), 'after the drop, historyEntriesHeld answered ' + JSON.stringify(left));
  let refusal = 'accepted';
  try { await invoke('undoHistoryEntry', ids[1]); } catch (error) { refusal = String(error?.message ?? error); }
  expect(refusal !== 'accepted', 'the undo of a dropped entry was accepted');
}
