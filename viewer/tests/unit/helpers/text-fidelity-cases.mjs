/**
 * Text arrives in the engine, and leaves it, with every character it has:
 * U+FEFF among them, at the start, inside and at the end, in values, in keys
 * and in names, by each way the page writes, undoes and reads. Shared by
 * text_fidelity.test.ts (WebAssembly) and the native lane
 * (scripts/lib/native-text-fidelity.mjs).
 */
import { encodeCellEdits, encodeRowIds } from '../../../src/core/history-codec.ts';
import { encodePrimaryKeyRecordId } from '../../../src/core/row-identity.ts';

const MARK = '\ufeff';
const TEXTS = [
  MARK, MARK + 'start', 'in' + MARK + 'side', 'end' + MARK, MARK + MARK + 'two', 'x' + MARK + '\u0000y', '=' + MARK + ',";',
  '\u200b\u2060\u00ad\ufffe'
];
/** Names and keys a character apart: each must reach its own row and its own table. */
export const TWINS = ['key', MARK + 'key', 'k' + MARK + 'ey', 'key' + MARK];
const EDIT_LIMIT = 1e6;
const UNDO = { limitBytes: 1e8, reservedBytes: 0 };

const hexOf = (text) => Array.from(new TextEncoder().encode(text), (byte) => byte.toString(16).padStart(2, '0')).join('').toUpperCase();
const stored = (text) => "CAST(X'" + hexOf(text) + "' AS TEXT)";

// Beside a BLOB, an INTEGER past 2^53 and a REAL, whose rows are read other ways.
const BESIDE = ['1', "X'0102'", '9007199254740993', '1e300'];
const READ = TEXTS.flatMap((text) => BESIDE.map(() => text));

export const TEXT_FIDELITY_SCHEMA = [
  'CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT)',
  'CREATE TABLE stored (id INTEGER PRIMARY KEY, a TEXT, b)',
  ...TEXTS.flatMap((text) => BESIDE.map((b) => 'INSERT INTO stored (a, b) VALUES (' + stored(text) + ', ' + b + ')')),
  'CREATE TABLE k (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID',
  ...TWINS.map((key, i) => 'INSERT INTO k VALUES (' + stored(key) + ", 'row " + i + "')"),
  ...TWINS.flatMap((name, i) => ['CREATE TABLE "' + name + '" (x TEXT)', 'INSERT INTO "' + name + "\" VALUES ('table " + i + "')"]),
  'CREATE TABLE c (id INTEGER PRIMARY KEY, ' + TWINS.map((name) => '"' + name + '" TEXT').join(', ') + ')',
  'INSERT INTO c (id) VALUES (1)'
].join(';\n');

/**
 * Run the cases through `invoke(method, ...payload)`, which answers the
 * method's data or throws, on a database holding TEXT_FIDELITY_SCHEMA;
 * `check(name, got, want)` compares. `asRead` is how a console result
 * has a stored text: sql.js reads one without a leading U+FEFF, so `names` are the
 * twins to reach by table and column name.
 */
export async function runTextFidelity(invoke, check, asRead = (text) => text, names = TWINS) {
  const rows = async (sql) => ((await invoke('runQuery', sql))[0]?.rows ?? []).map((row) => Array.from(row));
  const hexes = TEXTS.map(hexOf);
  const inRows = async (from) => (await rows('SELECT hex(CAST(a AS BLOB)) FROM t WHERE id BETWEEN ' + from + ' AND ' + (from + 99) + ' ORDER BY id')).map(([hex]) => hex);
  const edit = (table, edits) => invoke('updateCellBatch', table, encodeCellEdits(table, edits, EDIT_LIMIT), null, EDIT_LIMIT, null, null, UNDO);
  const undo = (answer) => invoke('undoHistoryEntry', answer.history.id);
  const redo = (answer) => invoke('redoHistoryEntry', answer.history.id);

  // Values, written.
  const imported = await invoke('importRows', 't', TEXTS.map((a, i) => ({ id: 100 + i, a })), {});
  check('an import', await inRows(100), hexes);
  await undo(imported);
  check('an import, undone', await inRows(100), []);
  await redo(imported);
  check('an import, redone', await inRows(100), hexes);

  const added = [];
  for (const [i, a] of TEXTS.entries()) added.push(await invoke('insertRowWithHistory', 't', { id: 200 + i, a }, EDIT_LIMIT, UNDO));
  check('added rows', await inRows(200), hexes);
  for (const answer of added.slice().reverse()) await undo(answer);
  check('added rows, undone', await inRows(200), []);
  for (const answer of added) await redo(answer);
  check('added rows, redone', await inRows(200), hexes);

  await invoke('importRows', 't', TEXTS.map((_, i) => ({ id: 300 + i, a: 'before' })), {});
  const before = TEXTS.map(() => hexOf('before'));
  const edited = await edit('t', TEXTS.map((value, i) => ({ rowId: 300 + i, column: 'a', value })));
  check('cell edits', await inRows(300), hexes);
  await undo(edited);
  check('cell edits, undone', await inRows(300), before);
  await redo(edited);
  check('cell edits, redone', await inRows(300), hexes);
  const over = await edit('t', TEXTS.map((_, i) => ({ rowId: 300 + i, column: 'a', value: 'after' })));
  await undo(over);
  check('edits over such text, undone', await inRows(300), hexes);

  const typed = TEXTS.filter((text) => !text.includes('\u0000'));
  for (const [i, a] of typed.entries()) await invoke('runConsole', 'INSERT INTO t VALUES (' + (400 + i) + ", '" + a + "')", {});
  check('console statements', await inRows(400), typed.map(hexOf));

  // Keys and names: what was asked for changes, and nothing a character away.
  const keyed = async () => new Map(await rows('SELECT hex(CAST(k AS BLOB)), v FROM k'));
  const tables = async () => {
    const found = [];
    for (const name of names) found.push((await invoke('fetchTableData', name, { columns: ['x'], limit: 5, offset: 0 })).rows.map((row) => row[0]));
    return found;
  };
  const tableOf = (name) => 'table ' + TWINS.indexOf(name);
  check('pages by table name', await tables(), names.map((name) => [tableOf(name)]));
  for (const [i, key] of TWINS.entries()) {
    const at = ['no such character', 'at the start', 'inside', 'at the end'][i];
    const rowId = encodePrimaryKeyRecordId([{ identifier: 'k', declaredType: 'TEXT', position: 1 }], [key]);
    const want = await keyed();
    const byKey = await edit('k', [{ rowId, column: 'v', value: 'edited' }]);
    check('an edit by key, ' + at, [...await keyed()], [...new Map(want).set(hexOf(key), 'edited')]);
    await undo(byKey);
    check('an edit by key, ' + at + ', undone', [...await keyed()], [...want]);
    const removed = await invoke('deleteRows', 'k', encodeRowIds([rowId]), UNDO);
    check('a delete by key, ' + at, [...await keyed()], [...want].filter(([hex]) => hex !== hexOf(key)));
    await undo(removed);
    check('a delete by key, ' + at + ', undone', [...await keyed()], [...want]);

    if (!names.includes(key)) continue;
    const inTable = await edit(key, [{ rowId: 1, column: 'x', value: 'edited' }]);
    check('an edit by table name, ' + at, await tables(), names.map((name) => [name === key ? 'edited' : tableOf(name)]));
    await undo(inTable);
    check('an edit by table name, ' + at + ', undone', await tables(), names.map((name) => [tableOf(name)]));
    const inColumn = await edit('c', [{ rowId: 1, column: key, value: 'edited' }]);
    check('an edit by column name, ' + at, await rows('SELECT * FROM c'), [[1, ...TWINS.map((_, j) => (j === i ? 'edited' : null))]]);
    await undo(inColumn);
  }

  // Values, read. A grid page hands over TEXT that is not plain as its bytes.
  const text = (value) => (value !== null && typeof value === 'object' ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(Uint8Array.from(value)) : value);
  const page = await invoke('fetchTableData', 'stored', { columns: ['a', 'b'], limit: 100, offset: 0 });
  check('a grid page', page.rows.map((row) => text(row[0])), READ);
  const run = await invoke('runConsole', 'SELECT a, b FROM stored ORDER BY id', {});
  check('a console result', run.results[0].rows.map((row) => row[0]), READ.map(asRead));
  for (const utf8Chunks of [false, true]) {
    const exported = await invoke('exportTable', { table: 'stored' }, ['a', 'b'], {}, {}, { format: 'json', utf8Chunks, maxExportBytes: 1e8 });
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
    const json = Array.from(exported.contentChunks, (chunk) => (typeof chunk === 'string' ? chunk : decoder.decode(Uint8Array.from(chunk)))).join('');
    check('an export as ' + (utf8Chunks ? 'bytes' : 'text'), JSON.parse(json).map((row) => row.a), READ);
  }
}
