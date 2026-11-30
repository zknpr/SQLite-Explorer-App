// The desktop app's side of the operations scenarios.mjs runs that are not one
// backendApi call each, shared by the in-app page (in-app-page.js, over the
// real bridge) and the V8 harness (v8-host.mjs, over its pipe bridge), so both
// make the same calls. `api` is backendApi's shape (desktop-api.js); `host` is
// the desktop host, for what the menus call on it directly (Save, Refresh From
// Disk, close, open).

/** Throws unless a host answer reports success; returns it. */
function succeeded(label, result) {
  if (result?.success !== true) throw new Error(label + ' did not succeed: ' + JSON.stringify(result)?.slice(0, 300));
  return result;
}

export function appOperations(api, host, { database, otherDatabase, importSource, parseImport, mapImportRows }) {
  return {
    tableColumns: async (table) => (await api.getTableInfo(table)).map((column) => column.identifier),
    insertRow: (table, data) => api.insertRow(table, data),
    // import-data.js: the destination (generated columns left out), the file
    // the dialog picked, the parse and mapping in the page, one importRows.
    async importTarget(table) {
      const info = await api.getImportTarget(table);
      if (!Array.isArray(info?.columns) || typeof info.schemaVersion !== 'string') throw new Error('no import target for ' + table);
      return { columns: info.columns.filter((column) => column.isGenerated !== true).map((column) => column.identifier), schemaVersion: info.schemaVersion };
    },
    readImport: () => api.readImportSource(importSource),
    parseImport(text, format, targetColumns) {
      const parsed = parseImport(text, format);
      // Matching names, as autoMapColumns maps a header that names a column.
      const targets = parsed.columns.map((name) => (targetColumns.includes(name) ? name : undefined));
      return mapImportRows(parsed, targets);
    },
    async importRows(table, rows, schemaVersion) {
      let result;
      try {
        result = await api.importRows(table, rows, { expectedSchemaVersion: schemaVersion });
      } catch (error) {
        // The undo-budget refusal, the history's own or its transfer's (both
        // name the undo history; the import rolls back): a result.
        if (/undo/i.test(String(error?.message))) return { refused: String(error.message).slice(0, 300) };
        throw error;
      }
      return { rowCount: result?.rowCount };
    },
    // The SQL console (console.js): runConsole with the console's own options.
    async consoleRead(sql, options = {}) {
      const result = await api.runConsole(sql, options);
      if (result?.error) throw new Error('console: ' + result.error);
      const set = result?.results?.[0];
      return { rows: set?.rows?.length ?? 0, columns: set?.headers?.length, first: set?.rows?.[0]?.[0], truncated: set?.truncated };
    },
    async consoleWrite(sql) {
      const result = await api.runConsole(sql, {});
      if (result?.error) throw new Error('console: ' + result.error);
      if (result?.mutated !== true) throw new Error('console write did not mutate');
      return { changes: result.changes };
    },
    // export.js submit: the table, the checked columns, the format's options.
    async exportTable(table, columns, format) {
      const result = succeeded('export', await api.exportTable({ table }, columns, null, null, format === 'csv' ? { format, header: true } : { format }));
      return { savedAs: result.savedAs };
    },
    // ⌘S and File > Refresh From Disk (desktop-viewer.js calls the host).
    save: async () => succeeded('save', await host.saveToDisk()) && undefined,
    refresh: async () => {
      const result = await host.refreshFromDisk();
      if (result?.cancelled) throw new Error('refresh cancelled');
    },
    // The scenario's database (the active one unless another was opened beside it).
    async close() {
      const target = host.listDatabases().find((entry) => entry.path === database) ?? host.listDatabases().find((entry) => entry.isActive);
      await host.closeDatabase(target.dbId);
    },
    // The second copy a scenario opens beside its database (other.db), left open.
    async openOther() {
      await host.openFromShellPath(otherDatabase);
      const active = host.listDatabases().find((entry) => entry.isActive);
      if (active?.path !== otherDatabase) throw new Error('the other database is not the active one');
      return { engine: active.engine };
    },
    async open() {
      await host.openFromShellPath(database);
      const active = host.listDatabases().find((entry) => entry.isActive);
      if (active?.path !== database) throw new Error('the open left ' + JSON.stringify(active?.path) + ' active, not the database');
      return { engine: active.engine };
    }
  };
}
