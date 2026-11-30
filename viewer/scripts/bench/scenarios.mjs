// The operation matrix the in-app bench (in-app-page.js: JavaScriptCore, the real
// app, the real Worker, the real shell), the V8 harness (v8-host.mjs: node, the
// same desktop-host.js and worker.js) and the extension (ext-host.cjs) all run, so the two sides make the same
// calls in the same order with the same warm-up. Every call is the one the UI
// makes (desktop-api.js's backendApi, or the host's menu operations): the
// grid's fetchTableData, the batch-edit, delete, insert and import commands,
// the SQL console, export, Save, Refresh From Disk, ⌘Z and ⇧⌘Z. Each host
// supplies `ops` in that shape; the extension's (ext-host.cjs) makes its own
// product's call for each, through its facade.

export const TABLE = 'stress_test';
// 100,000 cells do not fit one column of a 15,000-row table: 10,000 rows x these
// 10 TEXT columns (col_text_02 and col_text_04 are indexed, as col_status_50 is).
export const WIDE_COLUMNS = [
  'col_text_01', 'col_text_02', 'col_text_03', 'col_text_04', 'col_text_05',
  'col_text_16', 'col_text_17', 'col_text_18', 'col_text_19', 'col_text_20'
];

/**
 * The databases a scenario opens, each built by run-in-app.mjs from the run's
 * fresh copy of the fixture (never from the original), once per matrix.
 */
export const FIXTURES = {
  test: 'the fixture copy as given (stress_test: 15,000 rows x 51 columns)',
  unique: 'the fixture plus stress_unique: stress_test copied with col_status_50 made unique (its value, "-", the id) under a UNIQUE index',
  norowid: 'the fixture plus stress_norowid: stress_test copied as a WITHOUT ROWID table (PRIMARY KEY id, the same secondary indexes)',
  rows100k: 'the fixture with stress_test grown to 100,000 rows (ids 15,001-100,000 copy the values of ids 1-15,000 in turn)',
  import: 'the fixture plus import_target: an empty table of the import source\'s 5 columns (id INTEGER PRIMARY KEY, col_text_01, col_text_02, col_int_06, col_real_11, col_status_50; indexes on col_text_02, col_int_06, col_status_50 as stress_test has)',
  large: 'large-1gb.sqlite, cloned per process from the run\'s scratch copy',
  fts4: 'the fixture plus docs, an FTS4 table of 2,000 rows (stress_test\'s col_text_01): the native engines have no FTS4, so an open with the native engine available hands the file to WebAssembly'
};

// The grid's page budget (grid-data.js pageSizeForColumns, the same 250,000
// values in the extension's grid): a page of the default 5,000 rows is lowered
// for a wide table, 4,800 rows for stress_test's rowid plus 51 columns.
export const GRID_ROWS_PER_PAGE = 5000;
const MAX_GRID_PAGE_CELLS = 250_000;
export function gridPageSize(rowsPerPage, columnCount) {
  if (!(columnCount > 0) || rowsPerPage * columnCount <= MAX_GRID_PAGE_CELLS) return rowsPerPage;
  const rows = Math.max(1, Math.floor(MAX_GRID_PAGE_CELLS / columnCount));
  return rows >= 100 ? rows - (rows % 100) : rows;
}

/**
 * The batch edit the grid sends for n cells, iteration `it` (values change every
 * iteration). `rowIds`, when given, are the record ids the grid read for rows
 * 1..n (a WITHOUT ROWID table's "pk:" identities); otherwise the rowids.
 */
export function batchUpdates(n, it, rowIds = null) {
  const columns = n > 15000 ? WIDE_COLUMNS : ['col_status_50'];
  const updates = [];
  for (let row = 1; updates.length < n; row++) {
    for (const column of columns) {
      if (updates.length < n) updates.push({ rowId: rowIds ? rowIds[row - 1] : row, column, value: 'v' + it + '-' + row, originalValue: null, operation: 'set' });
    }
  }
  return { updates, columns };
}

/** The import source both sides read: n rows x 5 columns of stress_test. */
export const IMPORT_COLUMNS = ['col_text_01', 'col_text_02', 'col_int_06', 'col_real_11', 'col_status_50'];
function importRecord(i) {
  return { col_text_01: 'imp ' + i, col_text_02: String(i % 7), col_int_06: i, col_real_11: i * 0.25, col_status_50: i % 3 ? 'open' : 'done' };
}
export function importSourceText(format, n) {
  if (format === 'json') {
    const rows = [];
    for (let i = 0; i < n; i++) rows.push(JSON.stringify(importRecord(i)));
    return '[\n' + rows.join(',\n') + '\n]\n';
  }
  const lines = [IMPORT_COLUMNS.join(',')];
  for (let i = 0; i < n; i++) lines.push(IMPORT_COLUMNS.map((c) => importRecord(i)[c]).join(','));
  return lines.join('\n') + '\n';
}

/** The values an Add Row dialog would send for row `i`. */
export function insertData(i) {
  return { col_text_01: 'ins-' + i, col_int_06: i, col_status_50: 'new' };
}

// warmup: iterations run and recorded as cold, never in the warm statistics.
// fixture: FIXTURES key (default test). engines: the engines it runs on
// (default both). extension: false when the extension has no such operation
// (extensionNote says why); its lanes are not run. split: false keeps it off
// the spans/timed lanes, which only feed the design-keyed JavaScriptCore split.
export const SCENARIOS = {
  'batch-5000': { kind: 'batch', n: 5000, warmup: 1, measured: 4 },
  'batch-10000': { kind: 'batch', n: 10000, warmup: 1, measured: 4 },
  'batch-100000': { kind: 'batch', n: 100000, warmup: 1, measured: 2 },
  'delete-4000': { kind: 'delete', n: 4000, warmup: 1, measured: 3 },
  'grid-5000': { kind: 'grid', n: 5000, warmup: 1, measured: 5 },
  // The smallest round trip through each engine's whole path: 200 sequential
  // pings per sample (native: native_rpc to the sidecar and back).
  'ping-2000': { kind: 'ping', n: 200, warmup: 1, measured: 10, extension: false, extensionNote: 'the facade has no ping', split: false },
  // The 10,000-cell batch where the written column carries a UNIQUE index, and
  // on a WITHOUT ROWID copy, whose rows the grid addresses by "pk:" identity.
  'batch-10000-unique': { kind: 'batch', n: 10000, table: 'stress_unique', fixture: 'unique', warmup: 1, measured: 4, split: false },
  'batch-10000-norowid': { kind: 'batch', n: 10000, table: 'stress_norowid', fixture: 'norowid', recordIds: true, warmup: 1, measured: 4, split: false },
  // CSV/JSON import of 100,000 rows x 5 columns, one undoable edit: into a
  // table of those 5 columns, and (CSV) into the 51-column stress_test, whose
  // inserted rows' undo images carry every column.
  'import-csv-100000': { kind: 'import', format: 'csv', n: 100000, table: 'import_target', fixture: 'import', warmup: 1, measured: 2, split: false },
  'import-json-100000': { kind: 'import', format: 'json', n: 100000, table: 'import_target', fixture: 'import', warmup: 1, measured: 2, split: false },
  'import-csv-100000-stress': { kind: 'import', format: 'csv', n: 100000, warmup: 1, measured: 1, split: false },
  // Add Row: one insert with its undo and redo; 1,000 inserts one after another.
  'insert-1': { kind: 'insert', warmup: 2, measured: 10, split: false },
  'insert-1000': { kind: 'insert-many', n: 1000, warmup: 1, measured: 2, split: false },
  // The SQL console on the 100,000-row table.
  'console-select': { kind: 'console-read', fixture: 'rows100k', warmup: 1, measured: 4, split: false },
  'console-update-100000': { kind: 'console-write', n: 100000, fixture: 'rows100k', warmup: 1, measured: 2, split: false, extension: false, extensionNote: "the extension's SQL workspace runs read queries only (prepareReadQuery/executeReadQuery); it has no console write" },
  // Export of stress_test, to a file in the run's folder.
  'export-csv': { kind: 'export', format: 'csv', warmup: 1, measured: 4, split: false },
  'export-json': { kind: 'export', format: 'json', warmup: 1, measured: 4, split: false },
  // INSERT statements, the third export format both products write.
  'export-sql': { kind: 'export', format: 'sql', warmup: 1, measured: 4, split: false },
  // Save after a 10,000-cell batch, then Refresh From Disk.
  'save-10000': { kind: 'save', n: 10000, warmup: 1, measured: 4, split: false },
  // Steps shorter than the app's 1 ms clock, timed in blocks as ping is (n in
  // a row; the per-call rows divide by n): an insert, its undo and redo, and
  // the console's COUNT(*).
  'insert-1-block': { kind: 'insert-block', n: 50, warmup: 1, measured: 5, split: false },
  // A one-cell edit with its undo and redo: the one-cell updateCellBatch both
  // products send for a grid edit (after their own metadata read, which is not
  // in it), then the same in blocks: 50 one-cell edits, each on its own row,
  // 50 undos and 50 redos; and 50 one-row deletes with their undos and redos.
  'edit-1': { kind: 'batch', n: 1, warmup: 2, measured: 10, split: false },
  'edit-1-block': { kind: 'edit-block', n: 50, warmup: 1, measured: 5, split: false },
  'delete-1-block': { kind: 'delete-block', n: 50, warmup: 1, measured: 5, split: false },
  'console-count-block': { kind: 'count-block', n: 50, fixture: 'rows100k', warmup: 1, measured: 5, split: false },
  // The same COUNT(*) 500 times a sample: the 50-call block's per-call figure
  // moves in steps of 0.02 ms on the app's 1 ms clock, about the gap between
  // the two products; this one's step is 0.002 ms.
  'console-count-block-500': { kind: 'count-block', n: 500, fixture: 'rows100k', warmup: 1, measured: 5, split: false },
  // The console's small reads on stress_test, timed in blocks as count is
  // (n in a row; the per-call rows divide by n): one row, one row by its id
  // (a bound parameter, as both consoles' parameter fields bind an integer),
  // 10 rows and 100 rows.
  'console-small-block': { kind: 'console-small-block', n: 50, warmup: 1, measured: 5, split: false },
  // The export of a 10-row table: what an export costs besides its rows (the
  // app's save panel, its shell route; the extension's file handling).
  'export-csv-small': { kind: 'export', format: 'csv', table: 'products', warmup: 1, measured: 4, split: false },
  // The 1.4 GB database: WebAssembly refuses it (maxFileSize, memory).
  'open-large': { kind: 'open', fixture: 'large', engines: ['native'], warmup: 1, measured: 4, split: false },
  // Nothing but the open (each process's first open, its open row), so a
  // matrix can afford many fresh processes of it.
  'open-test': { kind: 'open-only', warmup: 0, measured: 0, split: false },
  'open-rows100k': { kind: 'open-only', fixture: 'rows100k', warmup: 0, measured: 0, split: false },
  // The database closed, then opened again in the same process (reopen), five
  // times after a cold one, each 200 ms after the close (pauseMs, untimed, on
  // both products: a user's next open comes after the last one). The extension's lanes open on the facade: its
  // WebAssembly engine reuses the sql.js module its own thread already
  // loaded and starts no worker; its native engine starts a new tjs process,
  // as the app's does.
  'reopen-test': { kind: 'open', pauseMs: 200, warmup: 1, measured: 5, split: false },
  'reopen-rows100k': { kind: 'open', fixture: 'rows100k', pauseMs: 200, warmup: 1, measured: 5, split: false },
  // The database reopened while another stays open: the test fixture's second
  // copy (other.db) opened first, then the database closed and opened again
  // beside it (open beside), with the same pause. A reopen of a file this
  // process has read (the app's WebAssembly lane opens what it kept of it). On
  // the extension's WebAssembly lane this is the same warm in-process open as
  // its reopen.
  'open-beside-test': { kind: 'open-beside', otherDatabase: true, pauseMs: 200, warmup: 1, measured: 5, split: false },
  'open-beside-rows100k': { kind: 'open-beside', fixture: 'rows100k', otherDatabase: true, pauseMs: 200, warmup: 1, measured: 5, split: false },
  // A first open while another database is open: with the scenario's database
  // open, a second copy of the same fixture (other.db, otherDatabase
  // 'fixture'), which this process has never opened, 200 ms later (open new
  // beside). One sample a process, so every sample is a first open of its
  // file. The extension's lanes open the copy beside the first connection, as
  // they open the first.
  // An FTS4 file with the native engine available: the open is a native open,
  // the module check, and the handover to WebAssembly (desktop-host.js
  // wasmEntryForMissingModules; the extension's workerFactory.ts
  // openWithModulesNativeLacks). opensOn: the engine the open lands on, which a
  // native lane checks instead of its own. On the extension's native lane the
  // open goes through its connection factory (ext-host.cjs), which makes that
  // handover; its WebAssembly lane opens on WebAssembly directly, as the
  // app's does.
  'open-fts4': { kind: 'open-only', fixture: 'fts4', opensOn: 'wasm', warmup: 0, measured: 0, split: false },
  'reopen-fts4': { kind: 'open', fixture: 'fts4', opensOn: 'wasm', pauseMs: 200, warmup: 1, measured: 5, split: false },
  'open-beside-fts4': { kind: 'open-beside', fixture: 'fts4', otherDatabase: true, opensOn: 'wasm', pauseMs: 200, warmup: 1, measured: 5, split: false },
  'open-new-beside-fts4': { kind: 'open-new-beside', fixture: 'fts4', otherDatabase: 'fixture', opensOn: 'wasm', pauseMs: 200, warmup: 0, measured: 1, split: false },
  'open-new-beside-test': { kind: 'open-new-beside', otherDatabase: 'fixture', pauseMs: 200, warmup: 0, measured: 1, split: false },
  'open-new-beside-rows100k': { kind: 'open-new-beside', fixture: 'rows100k', otherDatabase: 'fixture', pauseMs: 200, warmup: 0, measured: 1, split: false },
  // Ten consecutive grid pages (Next, as the grid sends it), a sorted page and a filtered page.
  'grid-paging': { kind: 'paging', pages: 10, fixture: 'rows100k', warmup: 1, measured: 4, split: false },
  // Checks, not timings, in the app's own WebKit only: the console's Stop on
  // the WebAssembly engine through the stop words the worker was found to
  // share (desktop-host.js probeSharedWords), on a read with no end, then the
  // next statement. With refuseSharedWords the page's postMessage refuses
  // shared memory (in-app-page.js), as WebKitGTK's does without
  // JavaScriptCore's useSharedArrayBuffer: Stop is disabled with its reason
  // and the console still reads and writes.
  'console-stop': { kind: 'console-stop', engines: ['wasm'], inAppOnly: true, extension: false, split: false, warmup: 0, measured: 3 },
  'console-stop-refused': { kind: 'console-stop', refuseSharedWords: true, engines: ['wasm'], inAppOnly: true, extension: false, split: false, warmup: 0, measured: 3 }
};

/** Whether `lane` runs `scenario` (run-in-app.mjs builds its order from this). */
export function runsOn(name, lane) {
  const scenario = SCENARIOS[name];
  const engine = /-native/.test(lane) ? 'native' : 'wasm';
  if (scenario.engines && !scenario.engines.includes(engine)) return false;
  if (scenario.extension === false && lane.startsWith('ext-')) return false;
  if (scenario.split === false && /-(spans|timed)$/.test(lane)) return false;
  if (scenario.inAppOnly && !lane.startsWith('app-')) return false;
  // The V8 host has no native engine to hand a file over from.
  if (scenario.opensOn && lane.startsWith('v8-')) return false;
  return true;
}

function performed(label) {
  return (result) => {
    if (result?.performed !== true) throw new Error(label + ' not performed: ' + JSON.stringify(result)?.slice(0, 200));
    return result;
  };
}

function rowsOf(page) {
  return page?.rows ?? page?.data;
}

/**
 * The record ids of a table's first n rows, read as the grid reads them: its
 * own page request (rowid first, then every column, at its page size), row[0]
 * of each row. Untimed. A WITHOUT ROWID table's ids must be editable "pk:"
 * identities; a page budget that demoted one to "readonly-pk:" is refused here.
 */
export async function collectRecordIds(ops, table, n) {
  const columns = await ops.tableColumns(table);
  const queryColumns = ['rowid', ...columns];
  const pageSize = gridPageSize(GRID_ROWS_PER_PAGE, queryColumns.length);
  const ids = [];
  for (let offset = 0; ids.length < n; offset += pageSize) {
    const page = await ops.fetchTableData(table, { columns: queryColumns, globalFilterColumns: columns, orderDir: 'ASC', limit: pageSize, offset, pageSize, filters: [] });
    const rows = rowsOf(page);
    if (!rows?.length) break;
    for (const row of rows) if (ids.length < n) ids.push(row[0]);
  }
  if (ids.length !== n) throw new Error(table + ': the grid read ' + ids.length + ' record ids, not ' + n);
  const notEditable = ids.filter((id) => typeof id !== 'string' || !id.startsWith('pk:'));
  if (notEditable.length) throw new Error(table + ': ' + notEditable.length + ' record ids are not editable "pk:" identities, e.g. ' + JSON.stringify(notEditable[0])?.slice(0, 120));
  return ids;
}

/**
 * Runs one scenario through `ops` (backendApi's shape plus the host's menu
 * operations). `measure(label, it, fn)` times one call and returns its
 * sample; `heartbeat(step)` names the step about to run, so a stall says where
 * it stalled. A step's own facts (rows answered, bytes written) go into its
 * sample beside the time.
 */
export async function runScenario(name, ops, { measure, heartbeat }) {
  const scenario = SCENARIOS[name];
  if (!scenario) throw new Error('unknown scenario ' + name);
  const samples = {};
  const take = async (label, it, fn) => {
    await heartbeat(label + ' it' + it);
    let facts;
    const sample = await measure(label, it, async () => { facts = await fn(); });
    const entry = { it, cold: it < scenario.warmup, ...sample, ...(facts && typeof facts === 'object' && !Array.isArray(facts) ? { facts } : {}) };
    // A step the product refused by its own policy (an undo budget) is kept
    // apart under its own label: its time is not the operation's.
    const kept = facts?.refused ? label + ' (refused)' : label;
    (samples[kept] ??= []).push(entry);
    return entry;
  };
  const undoStep = (label) => () => ops.triggerUndo().then(performed(label)).then(() => undefined);
  const redoStep = (label) => () => ops.triggerRedo().then(performed(label)).then(() => undefined);
  const record = (label, it, ms) => (samples[label] ??= []).push({ it, cold: it < scenario.warmup, ms, derived: true });
  const table = scenario.table ?? TABLE;
  const iterations = scenario.warmup + scenario.measured;
  let rowIds = null;
  if (scenario.recordIds) {
    await heartbeat('record ids');
    rowIds = await collectRecordIds(ops, table, scenario.n);
  }
  const batch = async (it, n) => {
    const { updates } = batchUpdates(n, it, rowIds);
    return take('batch', it, async () => {
      const cells = await ops.updateCellBatch(table, updates, 'Batch update ' + n + ' cells');
      if (!Array.isArray(cells) || cells.length !== n) throw new Error('batch answered ' + (cells?.length ?? typeof cells) + ' cells');
    });
  };
  const columns = ['export', 'paging'].includes(scenario.kind) ? await ops.tableColumns(table) : null;
  for (let it = 0; it < iterations; it++) {
    if (scenario.kind === 'batch') {
      await batch(it, scenario.n);
      await take('undo', it, undoStep('undo'));
      await take('redo', it, redoStep('redo'));
    } else if (scenario.kind === 'delete') {
      const ids = Array.from({ length: scenario.n }, (_, i) => i + 1);
      await take('delete', it, () => ops.deleteRows(TABLE, ids).then(() => undefined));
      await take('undo', it, undoStep('undo'));
      await take('redo', it, redoStep('redo'));
      // Back to the full table for the next iteration; not timed.
      await heartbeat('restore it' + it);
      performed('restore')(await ops.triggerUndo());
    } else if (scenario.kind === 'ping') {
      await take('ping x' + scenario.n, it, async () => {
        for (let i = 0; i < scenario.n; i++) await ops.ping();
      });
    } else if (scenario.kind === 'grid') {
      await take('page', it, async () => {
        const page = await ops.fetchTableData(TABLE, { limit: scenario.n, offset: 0 });
        const rows = rowsOf(page)?.length;
        if (rows !== scenario.n) throw new Error('page answered ' + rows + ' rows');
      });
    } else if (scenario.kind === 'import') {
      // The import dialog's own sequence: the destination's columns and schema
      // version, the file, the parse and column mapping, one importRows.
      let target;
      await take('target', it, async () => { target = await ops.importTarget(table); });
      let text;
      await take('read', it, async () => { text = await ops.readImport(); return { chars: text.length }; });
      let rows;
      await take('parse', it, async () => {
        rows = ops.parseImport(text, scenario.format, target.columns);
        if (rows.length !== scenario.n) throw new Error('parse gave ' + rows.length + ' rows');
      });
      const imported = await take('import', it, async () => {
        const result = await ops.importRows(table, rows, target.schemaVersion);
        // Refused whole (the import rolled back): nothing to undo or redo.
        if (result.refused) return { refused: result.refused };
        if (result.rowCount !== scenario.n) throw new Error('import answered ' + result.rowCount + ' rows');
        return { rowCount: result.rowCount };
      });
      if (imported.facts?.refused) continue;
      await take('undo', it, undoStep('undo'));
      await take('redo', it, redoStep('redo'));
      // Back to the table as it was for the next iteration; not timed.
      await heartbeat('restore it' + it);
      performed('restore')(await ops.triggerUndo());
    } else if (scenario.kind === 'insert') {
      await take('insert', it, async () => {
        const rowId = await ops.insertRow(table, insertData(it));
        if (rowId === undefined || rowId === null) throw new Error('insert answered no row id');
      });
      await take('undo', it, undoStep('undo'));
      await take('redo', it, redoStep('redo'));
    } else if (scenario.kind === 'insert-block') {
      const n = scenario.n;
      const block = async (label, call) => {
        const sample = await take(label + ' x' + n, it, async () => { for (let i = 0; i < n; i++) await call(i); });
        record(label + ' (per call)', it, sample.ms / n);
      };
      await block('insert', async (i) => {
        const rowId = await ops.insertRow(table, insertData(it * n + i));
        if (rowId === undefined || rowId === null) throw new Error('insert ' + i + ' answered no row id');
      });
      await block('undo', async () => performed('undo')(await ops.triggerUndo()));
      await block('redo', async () => performed('redo')(await ops.triggerRedo()));
    } else if (scenario.kind === 'edit-block' || scenario.kind === 'delete-block') {
      // Rows it*n+1 .. it*n+n: a fresh row for every call of the run.
      const n = scenario.n;
      const block = async (label, call) => {
        const sample = await take(label + ' x' + n, it, async () => { for (let i = 0; i < n; i++) await call(i); });
        record(label + ' (per call)', it, sample.ms / n);
      };
      if (scenario.kind === 'edit-block') {
        await block('edit', async (i) => {
          const row = it * n + i + 1;
          const cells = await ops.updateCellBatch(table, [{ rowId: row, column: 'col_status_50', value: 'e' + it + '-' + row, originalValue: null, operation: 'set' }], 'Edit 1 cell');
          if (!Array.isArray(cells) || cells.length !== 1) throw new Error('edit ' + i + ' answered ' + (cells?.length ?? typeof cells) + ' cells');
        });
      } else {
        await block('delete', async (i) => { await ops.deleteRows(table, [it * n + i + 1]); });
      }
      await block('undo', async () => performed('undo')(await ops.triggerUndo()));
      await block('redo', async () => performed('redo')(await ops.triggerRedo()));
    } else if (scenario.kind === 'count-block') {
      const sample = await take('count x' + scenario.n, it, async () => {
        for (let i = 0; i < scenario.n; i++) {
          const result = await ops.consoleRead('SELECT COUNT(*) FROM ' + table);
          if (result.rows !== 1) throw new Error('count answered ' + result.rows + ' rows');
        }
      });
      record('count (per call)', it, sample.ms / scenario.n);
    } else if (scenario.kind === 'console-small-block') {
      const n = scenario.n;
      const reads = [
        ['1 row', 'SELECT * FROM ' + table + ' LIMIT 1', () => ({}), 1],
        // A different id every call, the same ids on both sides.
        ['where id = ?', 'SELECT * FROM ' + table + ' WHERE id = ?', (i) => ({ params: [BigInt(1 + ((it * n + i) * 7919) % 15000)] }), 1],
        ['10 rows', 'SELECT * FROM ' + table + ' LIMIT 10', () => ({}), 10],
        ['100 rows', 'SELECT * FROM ' + table + ' LIMIT 100', () => ({}), 100]
      ];
      for (const [label, sql, options, rows] of reads) {
        let columns;
        const sample = await take(label + ' x' + n, it, async () => {
          for (let i = 0; i < n; i++) {
            const result = await ops.consoleRead(sql, options(i));
            if (result.rows !== rows) throw new Error(label + ' answered ' + result.rows + ' rows');
            columns = result.columns;
          }
          return { columns };
        });
        record(label + ' (per call)', it, sample.ms / n);
      }
    } else if (scenario.kind === 'insert-many') {
      // The rows stay: each iteration adds n rows to the table.
      await take('insert x' + scenario.n, it, async () => {
        for (let i = 0; i < scenario.n; i++) {
          const rowId = await ops.insertRow(table, insertData(it * scenario.n + i));
          if (rowId === undefined || rowId === null) throw new Error('insert ' + i + ' answered no row id');
        }
      });
    } else if (scenario.kind === 'console-read') {
      // Each product's own row cap (the desktop console's worker default, the
      // extension's SQL workspace 1,000), then the same 1,000-row cap on both.
      await take('select *', it, async () => {
        const result = await ops.consoleRead('SELECT * FROM ' + table);
        return { rows: result.rows, columns: result.columns };
      });
      await take('select * (1,000-row cap)', it, async () => {
        const result = await ops.consoleRead('SELECT * FROM ' + table, { maxRows: 1000 });
        return { rows: result.rows, columns: result.columns };
      });
      await take('count', it, async () => {
        const result = await ops.consoleRead('SELECT COUNT(*) FROM ' + table);
        if (result.rows !== 1) throw new Error('count answered ' + result.rows + ' rows');
        return { value: result.first };
      });
    } else if (scenario.kind === 'console-stop') {
      const refused = scenario.refuseSharedWords === true;
      const availability = await ops.consoleStopAvailability();
      if (availability.stoppable !== !refused) throw new Error('Stop availability: ' + JSON.stringify(availability));
      if (refused && !/^Stopping a statement on the WebAssembly engine needs memory shared with its worker, and this window cannot send it any \(/.test(availability.reason)) {
        throw new Error('Stop disabled for another reason: ' + availability.reason);
      }
      // The console asks before each run (console.js execute), then runs.
      await take('stop', it, async () => {
        const n = 20_000_000;
        const sql = refused
          ? 'WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c LIMIT ' + n + ') SELECT count(*) FROM c'
          : 'WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c) SELECT count(*) FROM c';
        const running = ops.runConsole(sql, {});
        await new Promise((resolve) => setTimeout(resolve, 300));
        const asked = (await ops.stopConsoleRun(false)).outcome;
        const result = await running;
        const facts = { asked, error: result?.error ?? null, stopped: result?.stopped === true, first: result?.results?.[0]?.rows?.[0]?.[0] ?? null, reason: availability.reason ?? null };
        const expected = refused
          ? asked === 'unavailable' && facts.error === null && !facts.stopped && Number(facts.first) === n
          : asked === 'stopped' && facts.stopped && facts.error === 'statement 1: Stopped';
        if (!expected) throw new Error('stop: ' + JSON.stringify(facts));
        return facts;
      });
      await take('next statement', it, async () => {
        const next = await ops.consoleRead('SELECT ' + (it + 1));
        if (Number(next.first) !== it + 1) throw new Error('the next statement answered ' + JSON.stringify(next));
        const write = await ops.consoleWrite('CREATE TABLE IF NOT EXISTS qa_console_stop (i); INSERT INTO qa_console_stop VALUES (' + it + ')');
        const count = await ops.consoleRead('SELECT count(*) FROM qa_console_stop');
        if (Number(count.first) !== it + 1) throw new Error('the write left ' + JSON.stringify(count));
        return { value: next.first, changes: write.changes };
      });
    } else if (scenario.kind === 'console-write') {
      await take('update', it, async () => {
        const result = await ops.consoleWrite("UPDATE " + table + " SET col_status_50 = 'u" + it + "-' || id");
        if (result.changes !== scenario.n) throw new Error('update changed ' + result.changes + ' rows');
        return { changes: result.changes };
      });
    } else if (scenario.kind === 'export') {
      await take('export', it, () => ops.exportTable(table, columns, scenario.format));
    } else if (scenario.kind === 'save') {
      const edit = await batch(it, scenario.n);
      const save = await take('save', it, () => ops.save());
      // The two engines split the work differently (the desktop's native engine
      // commits at Save, the extension's at every edit): the pair is the bar.
      record('batch+save', it, edit.ms + save.ms);
      await take('refresh', it, () => ops.refresh());
      // The saved value is what the refreshed database reads; not timed.
      await heartbeat('verify it' + it);
      const page = await ops.fetchTableData(table, { columns: ['rowid', 'col_status_50'], limit: 1, offset: 0 });
      const value = rowsOf(page)?.[0]?.[1];
      if (value !== 'v' + it + '-1') throw new Error('after Save and Refresh row 1 reads ' + JSON.stringify(value));
    } else if (scenario.kind === 'open') {
      await heartbeat('close it' + it);
      await ops.close();
      if (scenario.pauseMs) await new Promise((resolve) => setTimeout(resolve, scenario.pauseMs));
      await take('reopen', it, () => ops.open());
    } else if (scenario.kind === 'open-new-beside') {
      if (scenario.pauseMs) await new Promise((resolve) => setTimeout(resolve, scenario.pauseMs));
      await take('open new beside', it, () => ops.openOther());
    } else if (scenario.kind === 'open-beside') {
      if (it === 0) {
        await heartbeat('open other');
        await ops.openOther();
      }
      await heartbeat('close it' + it);
      await ops.close();
      if (scenario.pauseMs) await new Promise((resolve) => setTimeout(resolve, scenario.pauseMs));
      await take('open beside', it, () => ops.open());
    } else if (scenario.kind === 'paging') {
      const queryColumns = ['rowid', ...columns];
      const pageSize = gridPageSize(GRID_ROWS_PER_PAGE, queryColumns.length);
      const request = (extra) => ({ columns: queryColumns, globalFilterColumns: columns, orderDir: 'ASC', limit: pageSize, offset: 0, pageSize, filters: [], keyset: { mode: 'first' }, ...extra });
      await take('pages x' + scenario.pages, it, async () => {
        let anchor = null;
        let offsetPages = 0;
        for (let p = 0; p < scenario.pages; p++) {
          // Next: the previous page's last anchor, OFFSET kept as the fallback,
          // as grid-data.js buildKeysetRequest sends it; OFFSET alone without one.
          const options = request({ offset: p * pageSize });
          if (p > 0) {
            if (anchor) options.keyset = { mode: 'after', anchor };
            else { delete options.keyset; offsetPages++; }
          }
          const page = await ops.fetchTableData(table, options);
          const rows = rowsOf(page)?.length;
          if (rows !== pageSize) throw new Error('page ' + (p + 1) + ' answered ' + rows + ' rows, not ' + pageSize);
          anchor = page.keysetAnchors?.last ?? null;
        }
        return { pageSize, offsetPages };
      });
      await take('sorted page', it, async () => {
        const page = await ops.fetchTableData(table, request({ orderBy: 'col_text_01', orderDir: 'ASC' }));
        const rows = rowsOf(page)?.length;
        if (rows !== pageSize) throw new Error('sorted page answered ' + rows + ' rows');
        return { pageSize };
      });
      await take('filtered page', it, async () => {
        const page = await ops.fetchTableData(table, request({ filters: [{ column: 'col_status_50', value: 'active' }] }));
        const rows = rowsOf(page)?.length;
        if (!(rows > 0)) throw new Error('filtered page answered ' + rows + ' rows');
        return { rows };
      });
    }
  }
  return samples;
}

/** A tight loop both engines run, as design 1.1's calibration did (50 M iterations). */
export function calibrationLoop() {
  const t0 = performance.now();
  let x = 0;
  for (let i = 0; i < 50_000_000; i++) x = (x + i * 7) | 0;
  return { ms: performance.now() - t0, x };
}
