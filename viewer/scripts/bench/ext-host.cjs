// The VS Code extension's side of the in-app bench (run-in-app.mjs): the
// extension's own engines, src/core/sqlite-db.ts (WebAssembly, behind a
// structuredClone hop for its worker) and src/nativeWorker.ts (the native
// facade over its tjs worker), driven at the facade through the same scenarios
// (scenarios.mjs), as perf-qa's bench-*-compare scripts did. No VS Code host or
// webview hop is in this loop, the same as those figures. The facade's history
// budget is passed as the full 50 MiB (no per-call estimate), as they passed it.
//
// Each operation is the extension's own call for it, made in the order its
// host makes them: hostBridge.ts insertRow, bulkImport.ts importData (its
// schema snapshot, read, parse, mapping and importRowsAtomically),
// sqlWorkspace.ts run (prepareReadQuery, executeReadQuery), the production
// local export path (exportTableToLocalFileForTests -> exportLocalAtomic),
// databaseModel.ts save (writeToFile on WebAssembly, a WAL checkpoint on
// native, whose edits are already committed) and reloadFromDisk
// (#reconnectFromDisk: a fresh connection, the old one disposed).
//
// Every open, reopen and refresh opens the local file as the extension's
// document does (databaseModel.ts create and #reconnectFromDisk, through
// createDatabaseConnection). Native: the connection factory itself, which
// opens natively and then checks the schema for the modules the native
// engine lacks (openWithModulesNativeLacks). WebAssembly: what
// createWorkerBackedWasmDatabaseConnection hands its worker for a local file,
// its path and no bytes (wasmLocalInitConfig), so the engine reads the file
// and takes the generation and SHA-256 its Save checks
// (atomicDatabaseWrite.ts captureDatabaseFileGeneration, and on Save the
// openedSource checks and hashes). The engine still runs in this thread
// behind a structuredClone hop, as before; only the open's input changed.
//
//   cd <extension checkout> && tsx <this file> <native|wasm> <scenario> <database copy>
// Env: SQLITE_EXPLORER_BENCH_SAVE_DIR (exports land there),
// SQLITE_EXPLORER_BENCH_IMPORT_SOURCE (the file an import reads).
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { performance } = require('node:perf_hooks');

const extension = process.env.SQLITE_EXPLORER_EXTENSION || process.cwd();
require(path.join(extension, 'tests/unit/vscode_mock_setup'));
const vscode = require('vscode');
const { createDatabaseEngine } = require(path.join(extension, 'src/core/sqlite-db'));
const { DEFAULT_MAX_CELL_EDIT_BYTES, assertCellValuesWithinEditLimit } = require(path.join(extension, 'src/core/cell-edit-policy'));
const { bindableIntegerValue } = require(path.join(extension, 'src/core/integer-utils'));
const { estimateUndoMemoryBytes } = require(path.join(extension, 'src/core/undo-history'));
const { IMPORT_MAX_BYTES, parseImport, mapImportRows, importRowsAtomically } = require(path.join(extension, 'src/core/bulk-import'));
const { runReadSnapshot } = require(path.join(extension, 'src/core/operation-serializer'));
const { prepareReadQuery, SQL_RESULT_ROWS } = require(path.join(extension, 'src/core/sql-workspace'));
const { getMaximumFileSizeBytes, getQueryTimeout } = require(path.join(extension, 'src/config'));
const { canPersistLocalDatabase } = require(path.join(extension, 'src/fileWritability'));
const { WAL_HEADER_SIZE_BYTES } = require(path.join(extension, 'src/core/paged-open'));
const UNDO_BUDGET = 50 * 1024 * 1024;

/** bulkImport.ts readSchemaVersion (module-private there), as it is. */
async function readSchemaVersion(operations) {
  const [main, temporary] = await operations.executeQuery('PRAGMA main.schema_version; PRAGMA temp.schema_version');
  const versions = [main?.rows[0]?.[0], temporary?.rows[0]?.[0]];
  if (!versions.every((value) => typeof value === 'number' && Number.isSafeInteger(value))) {
    throw new Error('Unable to read the destination database schema version.');
  }
  return versions.join(':');
}

/** bulkImport.ts readSource (module-private there), as it is for a file: URI. */
async function readSource(fsPath) {
  const { open } = await import('node:fs/promises');
  const file = await open(fsPath, 'r');
  try {
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile() || stat.size > BigInt(IMPORT_MAX_BYTES)) throw new Error('Choose a regular CSV/JSON file of at most 64 MiB.');
    const size = Number(stat.size);
    const buffer = new Uint8Array(size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (length !== size || after.size !== stat.size || after.mtimeNs !== stat.mtimeNs || after.ctimeNs !== stat.ctimeNs) {
      throw new Error('The source file changed while reading. Retry the import.');
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length));
  } finally { await file.close(); }
}

/** workerFactory.ts statWalSize (module-private there), as it is. */
async function statWalSize(uri) {
  if (uri.scheme === 'untitled') return 0;
  const walUri = uri.with({ path: uri.path + '-wal' });
  try {
    const size = (await vscode.workspace.fs.stat(walUri)).size;
    if (!Number.isSafeInteger(size) || size < 0) return Number.POSITIVE_INFINITY;
    return size;
  } catch (err) {
    const code = err?.code;
    if (code === 'FileNotFound' || code === 'ENOENT') return 0;
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * The configuration createWorkerBackedWasmDatabaseConnection's
 * establishConnection (workerFactory.ts) builds for a local file on desktop and
 * hands its worker's initializeDatabase, which passes it to
 * createDatabaseEngine: the size stat, the writability check of the file and
 * its folder, the -wal stat, the sqlite3.wasm read, then the file's path with
 * no content, so the engine reads the file itself, refuses a rollback journal
 * that needs recovery, and records the generation and SHA-256 of what it read
 * (sqlite-db.ts createEngineFromModule, atomicDatabaseWrite.ts
 * captureDatabaseFileGeneration) that its writeToFile then checks and hashes
 * again. A forced read-only open (forceReadOnly) is never asked for here. The
 * three VS Code filesystem calls go to the test mock (tests/unit/mocks), which
 * answers without touching the disk: what the real host spends on them is not
 * in this figure. The rest is the extension's own code on the real file.
 */
async function wasmLocalInitConfig(file) {
  const uri = vscode.Uri.file(file);
  const maxSize = getMaximumFileSizeBytes();
  // workerFactory keeps only a refusal message from this stat; the engine
  // below enforces the same maxSize on the file it reads.
  await vscode.workspace.fs.stat(uri);
  const localFileReadOnly = !(await canPersistLocalDatabase(file));
  const hasUncheckpointedWal = (await statWalSize(uri)) > WAL_HEADER_SIZE_BYTES;
  const wasmContent = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(vscode.Uri.file(extension), 'assets', 'sqlite3.wasm'));
  return {
    content: null,
    filePath: file,
    maxSize,
    resourceMap: {},
    wasmBinary: wasmContent,
    readOnlyMode: localFileReadOnly || hasUncheckpointedWal,
    queryTimeout: getQueryTimeout(),
    allowPagedFallback: true
  };
}

/**
 * The extension's own connection factory (src/workerFactory.ts
 * createDatabaseConnection): a native open, the schema check for modules the
 * native engine lacks, and the move to its WebAssembly engine
 * (openWithModulesNativeLacks), as a document opens there. Every native open
 * of the lane goes through it, as every document open does. Its two
 * module-private dependencies are given as its own test gives them
 * (tests/unit/native_module_fallback.test.ts): an output channel for ./main,
 * and the sql.js worker run from src/databaseWorker.ts in a thread. It reads
 * natives/ and assets/sqlite3.wasm under the extension root it is given: a
 * root beside the database copy, with the checkout's natives linked in and
 * its vendored sql.js module copied as the build would, so the checkout
 * itself is never written.
 */
function connectionFactory(database) {
  const Module = require('node:module');
  const originalRequire = Module.prototype.require;
  const output = { appendLine: () => {} };
  Module.prototype.require = function (id) {
    if (id === './main') return { GlobalOutputChannel: output };
    if (id === './platform/threadPool') {
      const threadPool = originalRequire.call(this, id);
      const RealWorker = threadPool.Worker;
      return { ...threadPool, Worker: class extends RealWorker { constructor() { super(path.join(extension, 'src', 'databaseWorker.ts')); } } };
    }
    return originalRequire.call(this, id);
  };
  let createDatabaseConnection;
  try {
    ({ createDatabaseConnection } = require(path.join(extension, 'src/workerFactory')));
  } finally {
    Module.prototype.require = originalRequire;
  }
  const root = path.join(path.dirname(database), 'extension-root');
  if (!fs.existsSync(root)) {
    fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
    fs.symlinkSync(path.join(extension, 'natives'), path.join(root, 'natives'));
    fs.copyFileSync(path.join(extension, 'vendor', 'sql.js', 'sql-wasm.wasm'), path.join(root, 'assets', 'sqlite3.wasm'));
  }
  return async (file, { handsOver }) => {
    const bundle = await createDatabaseConnection(vscode.Uri.file(root));
    const connection = await bundle.establishConnection(vscode.Uri.file(file), path.basename(file), false);
    const kind = await connection.databaseOps.engineKind;
    if (kind !== (handsOver ? 'wasm' : 'native')) throw new Error('the extension opened ' + path.basename(file) + ' on ' + kind);
    return { operations: connection.databaseOps, dispose: () => bundle.workerMethods[Symbol.dispose]() };
  };
}

async function main() {
  const { SCENARIOS, calibrationLoop, runScenario } = await import(pathToFileURL(path.join(__dirname, 'scenarios.mjs')).href);
  const [engine, scenario, database] = process.argv.slice(2);
  if (!['native', 'wasm'].includes(engine) || !scenario || !database) throw new Error('usage: ext-host.cjs <native|wasm> <scenario> <database copy>');
  const saveDir = process.env.SQLITE_EXPLORER_BENCH_SAVE_DIR || '';
  const importSource = process.env.SQLITE_EXPLORER_BENCH_IMPORT_SOURCE || '';
  const calibration = calibrationLoop().ms;
  let db;
  let dispose = () => {};
  // The native lane opens every file through the extension's factory, which
  // also hands a file whose schema the native engine cannot read
  // (scenarios.mjs opensOn) to WebAssembly.
  const throughFactory = engine === 'native' ? connectionFactory(database) : null;
  /** A connection as the document's connection factory makes one. */
  async function connect(file = database) {
    // In an opensOn scenario the scenario's database is the FTS4 file; so is the
    // other one when it is a copy of the scenario's fixture, while other.db of the
    // test fixture stays native. Every other file stays native.
    if (throughFactory) return throughFactory(file, { handsOver: SCENARIOS[scenario]?.opensOn === 'wasm' && (file === database || SCENARIOS[scenario].otherDatabase === 'fixture') });
    const operations = (await createDatabaseEngine(await wasmLocalInitConfig(file))).operations;
    return { operations, dispose: () => operations.close?.() };
  }
  // A scenario that opens its database beside another (scenarios.mjs
  // open-beside): the second copy's connection, made as the first is, kept
  // open until the run ends.
  const otherDatabase = process.env.SQLITE_EXPLORER_BENCH_OTHER_DATABASE || '';
  let disposeOther = () => {};
  let t0 = performance.now();
  ({ operations: db, dispose } = await connect());
  const openMs = performance.now() - t0;
  // The WebAssembly engine's worker hop; the native facade runs in this process.
  const hop = engine === 'wasm' ? (v) => structuredClone(v) : (v) => v;
  // The same hop on every call of a multi-call operation (import, export, a
  // read snapshot): the host's own snapshot runs over the hopped calls, as
  // serializeOperations runs it over the worker's.
  const facade = () => (engine !== 'wasm' ? db : new Proxy(db, {
    get(target, property, receiver) {
      if (property === 'runReadSnapshot') return undefined;
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      return async (...args) => structuredClone(await value.apply(target, structuredClone(args)));
    }
  }));
  // The open database, as the export path's destination validator sees it.
  const document = () => ({
    uri: { scheme: 'file', path: database, fsPath: database, with: ({ path: p }) => ({ toString: () => 'file://' + p }), toString: () => 'file://' + database },
    databaseOperations: facade()
  });
  const { DocumentRegistry } = require(path.join(extension, 'src/documentRegistry'));
  const { exportTableToLocalFileForTests } = require(path.join(extension, 'src/tableExporter'));
  // The host's history: what ⌘Z steps back through and ⇧⌘Z forward again; a
  // new edit drops what was undone.
  const history = [];
  let undone = [];
  const recordEdit = (modification) => { history.push(modification); undone = []; };
  const ops = {
    async updateCellBatch(table, updates, label) {
      const cells = hop(await db.updateCellBatch(table, hop(updates), DEFAULT_MAX_CELL_EDIT_BYTES, UNDO_BUDGET));
      recordEdit({ label, description: label, modificationType: 'cell_update', targetTable: table, affectedCells: cells });
      return cells;
    },
    async deleteRows(table, ids) {
      const deletedRows = hop(await db.deleteRows(table, hop(ids), UNDO_BUDGET));
      recordEdit({ label: 'Delete rows', description: 'Delete rows', modificationType: 'row_delete', targetTable: table, deletedRows });
      return deletedRows;
    },
    async triggerUndo() {
      const entry = history.pop();
      if (!entry) return { performed: false, reason: 'empty' };
      await db.undoModification(hop(entry));
      undone.push(entry);
      return { performed: true };
    },
    async triggerRedo() {
      const entry = undone.pop();
      if (!entry) return { performed: false, reason: 'empty' };
      await db.redoModification(hop(entry));
      history.push(entry);
      return { performed: true };
    },
    async fetchTableData(table, options) { return hop(await db.fetchTableData(table, hop(options))); },
    async tableColumns(table) { return (await facade().getTableInfo(table)).map((column) => column.identifier); },
    // hostBridge.ts insertRow.
    async insertRow(table, values) {
      const data = Object.fromEntries(Object.entries(values).map(([column, value]) => [column, bindableIntegerValue(value)]));
      const editLimitBytes = assertCellValuesWithinEditLimit(Object.values(data), DEFAULT_MAX_CELL_EDIT_BYTES);
      const modification = { label: 'Insert Row', description: 'Insert row into ' + table, modificationType: 'row_insert', targetTable: table, rowData: data, insertedRow: { rowId: 0, row: {}, storageClasses: [] } };
      const baseMemoryBytes = estimateUndoMemoryBytes(modification);
      const insertedRow = await facade().insertRowWithHistory(table, data, editLimitBytes, UNDO_BUDGET - baseMemoryBytes);
      recordEdit({ ...modification, targetRowId: insertedRow.rowId, rowData: insertedRow.row, insertedRow });
      return insertedRow.rowId;
    },
    // bulkImport.ts importData: the destination's schema snapshot, the file,
    // the parse and column mapping (matching names), one importRowsAtomically.
    async importTarget(table) {
      const { metadata, schemaVersion } = await runReadSnapshot(facade(), async (transaction) => {
        const version = await readSchemaVersion(transaction);
        return { metadata: await transaction.getTableInfo(table), schemaVersion: version };
      });
      return { columns: metadata.filter((column) => !column.isGenerated).map((column) => column.identifier), schemaVersion };
    },
    readImport: () => readSource(importSource),
    parseImport(text, format, targetColumns) {
      const parsed = parseImport(text, format);
      const mappings = parsed.columns.map((name) => targetColumns.find((column) => column === name));
      return mapImportRows(parsed, mappings);
    },
    async importRows(table, rows, schemaVersion) {
      let completed = 0;
      let modification;
      try {
        modification = await runReadSnapshot(facade(), async (transaction) => {
          if (await readSchemaVersion(transaction) !== schemaVersion) {
            throw new Error('The destination database schema changed after the preview was prepared. Start the import again.');
          }
          return importRowsAtomically(transaction, table, rows, UNDO_BUDGET, new AbortController().signal, (n) => { completed = n; });
        });
      } catch (error) {
        // The extension's own undo-budget refusal at its default maxUndoMemory
        // (the whole import rolls back): a result, reported as such.
        if (/undo (memory|snapshot)/i.test(String(error?.message))) return { refused: String(error.message) + ' (after ' + completed + ' of ' + rows.length + ' rows)' };
        throw error;
      }
      recordEdit(modification);
      return { rowCount: modification.insertedRows.length };
    },
    // sqlWorkspace.ts run: its own 1,000-row cap, whatever the scenario asks,
    // and the parameters its input box parsed (parseQueryParameters: an
    // integer is a bigint), bound as it binds them.
    async consoleRead(sql, options = {}) {
      prepareReadQuery(sql);
      const result = await facade().executeReadQuery(sql, options.params ?? [], false, new AbortController().signal);
      return { rows: Math.min(result.rows.length, SQL_RESULT_ROWS), columns: (result.columns ?? result.headers)?.length, first: result.rows[0]?.[0] };
    },
    async consoleWrite() { throw new Error("the extension's SQL workspace has no write"); },
    // The production local export: a sibling temp, the streamed rows, a rename.
    async exportTable(table, columns, format) {
      const destination = path.join(saveDir, table + '.' + format);
      const rowCount = await exportTableToLocalFileForTests(document(), destination, table, columns, format === 'csv' ? { format, header: true } : { format });
      return { rowCount, bytes: fs.statSync(destination).size };
    },
    // databaseModel.ts #save.
    async save() {
      if (engine === 'native') {
        try {
          await db.executeQuery('PRAGMA wal_checkpoint(PASSIVE)');
        } catch {
          // The product ignores a checkpoint failure here too (rollback journal).
        }
        return { bytes: fs.statSync(database).size };
      }
      await facade().writeToFile(database);
      return { bytes: fs.statSync(database).size };
    },
    // databaseModel.ts #reconnectFromDisk: the new connection first, then the old one goes.
    async refresh() {
      // Reload clears the history (DatabaseDocument #resetHistoryToClean).
      history.length = 0;
      undone = [];
      const previous = dispose;
      ({ operations: db, dispose } = await connect());
      previous();
    },
    async close() { dispose(); dispose = () => {}; db = null; },
    async open() { ({ operations: db, dispose } = await connect()); },
    async openOther() {
      if (!otherDatabase) throw new Error('no other database for this scenario');
      ({ dispose: disposeOther } = await connect(otherDatabase));
    }
  };
  DocumentRegistry.set('file://' + database, document());
  const measure = async (label, it, fn) => {
    t0 = performance.now();
    await fn();
    return { ms: performance.now() - t0 };
  };
  const samples = await runScenario(scenario, ops, { measure, heartbeat: () => {} });
  dispose();
  disposeOther();
  console.log(JSON.stringify({ phase: 'result', lane: 'ext-' + engine, scenario, environment: { node: process.version, calibrationLoopMs: calibration }, result: { engine, openMs, samples } }));
  process.exit(0);
}
main().catch((error) => { console.error(error); process.exit(1); });
