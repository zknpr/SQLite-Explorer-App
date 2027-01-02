#!/usr/bin/env node
/** Headless integration coverage for the generated desktop viewer and real WASM worker.
 * Usage: node scripts/qa/port-regressions.mjs [--viewer-dir /path/to/desktop]
 * Chrome can be overridden with CHROME_PATH. Evidence and saved files stay in /tmp, or under
 * SQLITE_EXPLORER_GUI_EVIDENCE_DIR when it is set.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { access, chmod, constants, copyFile, mkdtemp, readFile, writeFile, stat } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--viewer-dir')) {
    throw new Error('Usage: port-regressions.mjs [--viewer-dir PATH]');
}
const viewerDir = resolve(args[1] ?? join(appRoot, 'viewer-dist', 'web'));
const evidence = await mkdtemp(join(process.env.SQLITE_EXPLORER_GUI_EVIDENCE_DIR ?? '/tmp', 'sqlite-explorer-port-'));
const primaryDb = join(evidence, 'primary.sqlite');
const secondaryDb = join(evidence, 'secondary.sqlite');
const importCsv = join(evidence, 'import.csv');
await writeFile(importCsv, 'key\nimport-1\nimport-2\nimport-3\n');
const sqlite = (path, sql) => execFileSync('sqlite3', [path], { input: sql, encoding: 'utf8' }).trim();
const longText = '東京😀\n'.repeat(20_000);
sqlite(primaryDb, `
PRAGMA encoding='UTF-16le';
CREATE TABLE people(id INTEGER PRIMARY KEY, name TEXT NOT NULL, age INTEGER, payload BLOB);
INSERT INTO people VALUES(1,'Alice',30,X'DEADBEEF'),(2,'Bob',20,X'00FF'),(3,'Chärlie',40,NULL);
CREATE INDEX idx_people_name_with_a_deliberately_long_identifier_for_sidebar_layout ON people(name);
CREATE TABLE formulas(id INTEGER PRIMARY KEY, a TEXT, b TEXT, c BLOB);
INSERT INTO formulas VALUES(1,'=1+1','x',X'6E6F74650A3D312B310962'),(2,'p','q',NULL);
CREATE TABLE cells(id INTEGER PRIMARY KEY, body TEXT, computed TEXT GENERATED ALWAYS AS ('value ' || id) STORED);
INSERT INTO cells(id,body) VALUES(1,'${longText}');
CREATE TABLE codes(id INTEGER PRIMARY KEY, code TEXT UNIQUE, doc TEXT);
INSERT INTO codes VALUES(1,'a','{"k":1}'),(2,'b','plain');
CREATE TABLE bulk(id INTEGER PRIMARY KEY, value TEXT);
WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1100)
INSERT INTO bulk SELECT x,'row '||x FROM n;
`);
sqlite(secondaryDb, "CREATE TABLE people(id INTEGER PRIMARY KEY,name TEXT); INSERT INTO people VALUES(1,'Its own row one'),(9,'Second database');");
// Names a file can give its columns and indexes, for the confirmations: sixty
// indexes named in U+FDFD, one of the widest glyphs, a column named in 3,000
// characters with two hundred indexes, and an ordinary column with one
// ordinary index.
const dialogsDb = join(evidence, 'dialogs.sqlite');
const wideIndexes = Array.from({ length: 60 }, (_, index) => '\uFDFD'.repeat(8) + index);
const longColumn = 'notes (hidden, not dropped). ' + 'Reviewed. '.repeat(297) + 'end';
const longIndexes = Array.from({ length: 200 }, (_, index) => `idx_long_${String(index).padStart(3, '0')}`);
sqlite(dialogsDb, `CREATE TABLE wide(id INTEGER PRIMARY KEY, w TEXT, o TEXT, "${longColumn}" TEXT);
INSERT INTO wide VALUES(1, 'a', 'b', 'c');
CREATE INDEX idx_wide_o ON wide(o);
${wideIndexes.map(name => `CREATE INDEX "${name}" ON wide(w);`).join('\n')}
${longIndexes.map(name => `CREATE INDEX ${name} ON wide("${longColumn}");`).join('\n')}`);
const readOnlyDb = join(evidence, 'read-only.sqlite');
sqlite(readOnlyDb, "CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes VALUES(1,'as it was');");
await chmod(readOnlyDb, 0o444);
// No count of `series` ends before knob says how long it is.
const countingDb = join(evidence, 'counting.sqlite');
sqlite(countingDb, `CREATE TABLE knob(id INTEGER PRIMARY KEY, n INTEGER); INSERT INTO knob VALUES(1, 1000000000000);
CREATE VIEW series AS WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < (SELECT n FROM knob)) SELECT i FROM c;`);
const allowed = new Set([primaryDb, secondaryDb, dialogsDb, readOnlyDb, countingDb]);
const artifacts = Object.fromEntries(await Promise.all(['viewer.html', 'worker.js', 'sql-wasm.js', 'sql-wasm.wasm'].map(async name => [name, createHash('sha256').update(await readFile(join(viewerDir, name))).digest('hex')])));
const saves = [];
const errors = [];
let nextPick = primaryDb;
let browser;
let page;
const server = createServer(async (request, response) => {
    try {
        const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
        if (pathname === '/favicon.ico') { response.writeHead(204).end(); return; }
        const file = resolve(viewerDir, '.' + pathname);
        if (!file.startsWith(viewerDir + sep)) throw new Error('Outside viewer directory');
        const bytes = await readFile(file);
        const mime = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm', '.css': 'text/css', '.ttf': 'font/ttf' }[extname(file)];
        // The app's own headers (tauri.conf.json app.security.headers): the
        // page is cross-origin isolated, so the console's Stop can share
        // memory with the WebAssembly worker.
        response.writeHead(200, {
            'Content-Type': mime ?? 'application/octet-stream',
            'Cache-Control': 'no-store',
            'Cross-Origin-Opener-Policy': 'same-origin',
            'Cross-Origin-Embedder-Policy': 'require-corp'
        });
        response.end(bytes);
    } catch {
        response.writeHead(404).end();
    }
});
await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const noErrors = () => assert.deepEqual(errors, [], 'Browser JavaScript/console errors');
async function step(name, action) {
    await action();
    noErrors();
    console.log(`PASS ${name}`);
}
async function menu(id) { await page.evaluate(id => window.__QA_MENU__(id), id); }
async function table(name) {
    await page.locator(`.list-item[data-name="${name}"][data-type="table"]`).click();
    await page.waitForFunction(name => document.querySelector('#tableNameLabel')?.textContent === name
        && document.querySelectorAll('.data-row').length > 0, name);
}
const cell = (rowId, col) => page.locator(`.data-row[data-rowid="${rowId}"] .data-cell[data-colidx="${col}"]`);
async function sql(statement, params = '') {
    if (!await page.locator('.cm-content').isVisible()) await menu('sql-console');
    await page.locator('.cm-content').fill(statement);
    await page.locator('.sql-console-params').fill(params);
    await page.locator('.sql-console-run').click();
    await page.waitForFunction(() => document.querySelector('.sql-console-results-status-text, .sql-console-results-error'));
    assert.equal(await page.locator('.sql-console-results-error').count(), 0, await page.locator('#consoleResults').innerText());
}
// The event is the page's own, so the machine's clipboard is neither read nor
// written; its target is where the browser would send it.
const copyOfSelection = () => page.evaluate(() => {
    const clipboardData = new DataTransfer();
    const selection = document.getSelection();
    const node = selection.anchorNode;
    const event = new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true });
    (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement).dispatchEvent(event);
    return { selected: selection.toString(), taken: event.defaultPrevented,
        text: clipboardData.getData('text/plain'), html: clipboardData.getData('text/html') };
});
const MARKED = `<td style="mso-number-format:'\\@'" sdnum="1033;0;@">`;
async function saveDb() {
    const before = saves.length;
    await menu('save-db');
    assert.ok(saves.length > before, 'Save must reach the bridge');
    assert.equal(saves.at(-1).kind, 'database');
}

try {
    await stat(join(viewerDir, 'viewer.html'));
    browser = await chromium.launch({
        executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        headless: true
    });
    page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(15_000);
    page.on('pageerror', error => errors.push(error.stack ?? error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(`${message.text()} at ${message.location().url}`); });
    await page.exposeFunction('__qaPick', async () => ({ path: nextPick, name: nextPick.split('/').at(-1), size: (await stat(nextPick)).size }));
    await page.exposeFunction('__qaImportPick', async () => ({ path: importCsv, name: 'import.csv', size: (await stat(importCsv)).size }));
    await page.exposeFunction('__qaImportRead', async path => {
        assert.equal(path, importCsv, 'Only the selected CSV fixture may be read');
        return readFile(path, 'utf8');
    });
    await page.exposeFunction('__qaRead', async path => {
        assert.ok(allowed.has(path), 'Only fixture paths may be read');
        return (await readFile(path)).toString('base64');
    });
    await page.exposeFunction('__qaWritable', path => access(path, constants.W_OK).then(() => true, () => false));
    await page.exposeFunction('__qaSave', async (kind, path, name, bytes) => {
        const target = kind === 'database' ? path : join(evidence, `export-${saves.length}-${name.replace(/[^a-zA-Z0-9._-]/g, '_')}`);
        if (kind === 'database') assert.ok(allowed.has(target), 'Only fixture paths may be overwritten');
        await writeFile(target, Buffer.from(bytes));
        saves.push({ kind, path: target, name });
        return target;
    });
    await page.addInitScript(() => {
        let menuHandler;
        // A 3 s query timeout, so the console's still-running notice shows within the run.
        let settings = { theme: 'dark', defaultPageSize: 5000, cellEditBehavior: 'inline', queryTimeout: 3000 };
        window.__SQLITE_DESKTOP__ = {
            pickDatabase: () => window.__qaPick(),
            pickImportSource: () => window.__qaImportPick(),
            readImportText: path => window.__qaImportRead(path),
            readDatabaseBytes: async path => Uint8Array.from(atob(await window.__qaRead(path)), char => char.charCodeAt(0)),
            databaseWritable: path => window.__qaWritable(path),
            saveDatabase: async (path, bytes) => {
                if (window.__QA_REFUSE_SAVE__) throw new Error(window.__QA_REFUSE_SAVE__);
                return window.__qaSave('database', path, '', Array.from(bytes));
            },
            saveFileAs: (name, bytes) => window.__qaSave('export', '', name, Array.from(bytes)),
            saveDatabaseAs: (name, bytes) => window.__qaSave('export', '', name, Array.from(bytes)),
            loadSettings: async () => settings,
            saveSettings: async changes => {
                settings = Object.fromEntries(Object.entries({ ...settings, ...changes }).filter(([, value]) => value !== null));
            },
            onMenu: handler => { menuHandler = handler; },
            onOpenFile() {},
            setTitle: async title => { document.title = title; },
            viewerReady: async () => { window.__QA_READY__ = true; }
        };
        window.__QA_MENU__ = id => menuHandler(id);
    });
    await step('boot, layout, and first database loading state', async () => {
        await page.goto(`${baseUrl}/viewer.html`);
        await page.waitForFunction(() => window.__QA_READY__);
        assert.equal(await page.locator('#btnOpenQuery').isVisible(), false,
            'Desktop must keep its existing SQL console without an extension-only SQL Query action');
        await menu('open-db');
        await page.locator('.list-item[data-name="people"]').waitFor();
        assert.equal(await page.locator('#loadingView').isVisible(), false, 'First open must clear loading');
        const layout = await page.evaluate(() => {
            const sidebar = document.querySelector('#sidebarPanel').getBoundingClientRect();
            const filter = document.querySelector('#sidebarFilterInput').getBoundingClientRect();
            const panel = document.querySelector('.main-panel').getBoundingClientRect();
            return { sidebar: sidebar.width, filter: filter.width, panel: panel.width, edge: panel.right, width: innerWidth };
        });
        assert.ok(layout.sidebar >= 150 && layout.sidebar <= 400, JSON.stringify(layout));
        assert.ok(layout.filter > layout.sidebar - 40, 'Sidebar filter must fill its container');
        assert.ok(layout.panel > 900 && Math.abs(layout.edge - layout.width) < 3, 'Main panel must fill available width');
        await table('people');
        assert.equal(await page.locator('#engineBadge').getAttribute('data-engine'), 'wasm');
        assert.equal(await page.locator('.data-row').count(), 3);
        assert.equal(await cell(1, 1).innerText(), 'Alice');
        await page.screenshot({ path: join(evidence, '01-grid.png') });
    });
    await step('index names and table labels stay separate inside the sidebar', async () => {
        await page.locator('.section-toggle[data-section="indexes"]').click();
        const index = page.locator('#indexesList .list-item').filter({ hasText: 'idx_people_name_with_a_deliberately_long_identifier_for_sidebar_layout' });
        await index.waitFor({ state: 'visible' });
        const layout = await index.evaluate(row => {
            const name = row.querySelector('.item-name');
            const detail = row.querySelector('.item-detail');
            const sidebar = document.querySelector('#sidebarPanel').getBoundingClientRect();
            const nameBox = name.getBoundingClientRect();
            const detailBox = detail.getBoundingClientRect();
            return {
                contentDisplay: getComputedStyle(row.querySelector('.item-content')).display,
                nameEllipsis: getComputedStyle(name).textOverflow, detailEllipsis: getComputedStyle(detail).textOverflow,
                nameWidth: nameBox.width, nameOverflow: name.scrollWidth > name.clientWidth,
                detail: detail.textContent, detailWidth: detailBox.width, gap: detailBox.left - nameBox.right,
                right: detailBox.right, sidebarRight: sidebar.right, rowRight: row.getBoundingClientRect().right
            };
        });
        assert.equal(layout.contentDisplay, 'flex');
        assert.equal(layout.nameEllipsis, 'ellipsis');
        assert.equal(layout.detailEllipsis, 'ellipsis');
        assert.equal(layout.detail, 'people');
        assert.ok(layout.nameWidth > 0 && layout.detailWidth > 0 && layout.nameOverflow, JSON.stringify(layout));
        assert.ok(layout.gap >= 5, 'Index name and table label need a visible gap');
        assert.ok(layout.right <= layout.sidebarRight && layout.rowRight <= layout.sidebarRight, JSON.stringify(layout));
        await page.screenshot({ path: join(evidence, '01-index-layout.png') });
    });
    await step('filter, sort, edit, undo, redo, and saved database bytes', async () => {
        await page.locator('#filterInput').fill('Alice');
        await page.locator('#btnApplyFilter').click();
        await page.waitForFunction(() => document.querySelectorAll('.data-row').length === 1);
        assert.equal(await cell(1, 1).innerText(), 'Alice');
        await page.locator('#btnClearFilter').click();
        await page.waitForFunction(() => document.querySelectorAll('.data-row').length === 3);
        await page.locator('.header-cell[data-column="age"] .header-sort-button').click();
        await page.waitForFunction(() => document.querySelector('.data-row')?.dataset.rowid === '2');
        await cell(1, 1).dblclick();
        await page.locator('.cell-input').fill('Alice edited');
        await page.locator('.cell-input').press('Enter');
        await page.waitForFunction(() => [...document.querySelectorAll('.data-cell')].some(cell => cell.textContent === 'Alice edited'));
        await page.locator('#statusText').click();
        await page.keyboard.press('Control+z');
        await page.waitForFunction(() => [...document.querySelectorAll('.data-cell')].some(cell => cell.textContent === 'Alice'));
        await page.keyboard.press('Control+Shift+z');
        await page.waitForFunction(() => [...document.querySelectorAll('.data-cell')].some(cell => cell.textContent === 'Alice edited'));
        await saveDb();
        assert.equal(sqlite(primaryDb, 'SELECT name FROM people WHERE id=1;'), 'Alice edited');
        assert.equal(sqlite(primaryDb, 'PRAGMA integrity_check;'), 'ok');
    });
    await step('an export with rows selected takes them, or the whole table with the rows a filter hides', async () => {
        await page.locator('#filterInput').fill('Alice edited');
        await page.locator('#btnApplyFilter').click();
        await page.waitForFunction(() => document.querySelectorAll('.data-row').length === 1);
        const names = async (format, rows) => {
            await page.locator('#btnExport').click();
            assert.equal(await page.locator('#exportRows').isVisible(), rows !== null);
            if (rows === null) {
                assert.equal(await page.locator('#exportRowsNotice').innerText(), 'Every row will be exported, also those the filter hides.');
                await page.screenshot({ path: join(evidence, '02-export-filtered.png') });
            }
            await page.locator('#exportFormat').selectOption(format);
            if (rows !== null) {
                assert.equal(await page.locator('#exportRows').inputValue(), 'selected');
                assert.deepEqual(await page.locator('#exportRows option').allTextContents(),
                    ['1 selected row', 'Whole table, with the rows the filter hides']);
                await page.locator('#exportRows').selectOption(rows);
                assert.equal(await page.locator('#exportRowsNotice').innerText(), rows === 'all' ? '' : 'Only the 1 selected row will be exported.');
                if (format === 'csv') await page.screenshot({ path: join(evidence, `02-export-${rows}.png`) });
            }
            const before = saves.length;
            await page.locator('#btnSubmitExport').click();
            await page.waitForFunction(() => /^Exported /.test(document.querySelector('#statusText')?.textContent ?? ''));
            assert.equal(saves.length, before + 1);
            const text = await readFile(saves.at(-1).path, 'utf8');
            await page.evaluate(() => { document.querySelector('#statusText').textContent = 'Ready'; });
            return ['Alice edited', 'Chärlie'].filter(name => text.includes(name));
        };
        const every = await names('csv', null);
        assert.deepEqual(every, ['Alice edited', 'Chärlie'], 'without a selection the filter does not narrow an export');
        for (const format of ['csv', 'json', 'sql', 'excel']) {
            for (const [rows, taken] of [['selected', ['Alice edited']], ['all', every]]) {
                await page.locator('#statusText').click();
                // Its number, left of its pin.
                await page.locator('.data-row[data-rowid="1"] .row-number').click({ position: { x: 14, y: 10 } });
                assert.deepEqual(await names(format, rows), taken, `${format}, ${rows}`);
            }
        }
        await page.locator('#btnClearFilter').click();
        await page.waitForFunction(() => document.querySelectorAll('.data-row').length === 3);
    });
    await step('SQL parameters, Explain, and CSV export', async () => {
        await sql('SELECT name FROM people WHERE age > ? ORDER BY id', '[25]');
        assert.match(await page.locator('#consoleResults').innerText(), /Alice edited/);
        assert.match(await page.locator('#consoleResults').innerText(), /Chärlie/);
        const before = saves.length;
        await page.locator('.sql-console-results-export').click();
        await page.waitForFunction(() => document.querySelector('#statusText')?.textContent.includes('Exported'));
        assert.equal(saves.length, before + 1);
        const csv = await readFile(saves.at(-1).path, 'utf8');
        assert.match(csv, /Alice edited/);
        assert.match(csv, /Chärlie/);
        await page.locator('.sql-console-explain').click();
        await page.waitForFunction(() => /SCAN|SEARCH/.test(document.querySelector('#consoleResults')?.textContent ?? ''));
        await page.screenshot({ path: join(evidence, '02-console.png') });
        const draft = await page.locator('.cm-content').innerText();
        await page.locator('.cm-content').press('ControlOrMeta+Shift+k');
        await page.locator('#consoleContainer').waitFor({ state: 'hidden' });
        await menu('sql-console');
        assert.equal(await page.locator('.cm-content').innerText(), draft,
            'Toggling SQL while editing must preserve the draft, never delete its current line');
        await menu('sql-console');
    });
    await step('a pending cell edit names the save key, which saves from the SQL editor and from a text field too', async () => {
        const saveKey = process.platform === 'darwin' ? 'Meta+s' : 'Control+s';
        const rename = async (name) => {
            await cell(2, 1).dblclick();
            await page.locator('.cell-input').fill(name);
            await page.locator('.cell-input').press('Enter');
            await page.waitForFunction(() => /^Cell updated - (⌘|Ctrl\+)S to save$/.test(document.querySelector('#statusText')?.textContent ?? ''));
            assert.match(await page.title(), /Edited/);
        };
        const saved = async (name) => {
            await page.waitForFunction(() => document.querySelector('#statusText')?.textContent === 'Saved primary.sqlite');
            assert.doesNotMatch(await page.title(), /Edited/);
            assert.equal(sqlite(primaryDb, 'SELECT name FROM people WHERE id=2;'), name);
        };
        await table('people');
        await rename('Bob edited');
        await menu('sql-console');
        await page.locator('.cm-content').fill('SELECT 1 AS draft');
        assert.ok(await page.evaluate(() => document.activeElement?.closest('.cm-editor') !== null), 'the SQL editor has the focus');
        await page.keyboard.press(saveKey);
        await saved('Bob edited');
        assert.equal(await page.locator('.cm-content').innerText(), 'SELECT 1 AS draft');
        await menu('sql-console');
        await rename('Bob');
        await page.locator('#filterInput').focus();
        await page.keyboard.press(saveKey);
        await saved('Bob');
        assert.equal(await page.locator('#filterInput').inputValue(), '');
    });
    await step('Save takes the value typed in an open cell editor, and writes nothing when that value is refused', async () => {
        const saveKey = process.platform === 'darwin' ? 'Meta+s' : 'Control+s';
        const stored = (column, id) => sqlite(primaryDb, `SELECT ${column} FROM codes WHERE id=${id};`);
        const settled = () => page.waitForFunction(() => document.querySelector('#statusText')?.textContent === 'Saved primary.sqlite');
        const type = async (id, text) => {
            await page.evaluate(() => { document.querySelector('#statusText').textContent = ''; });
            await cell(id, 1).dblclick();
            await page.locator('.cell-input').fill(text);
        };
        await table('codes');
        await type(1, 'by key');
        await page.keyboard.press(saveKey);
        await settled();
        assert.equal(stored('code', 1), 'by key');
        assert.equal(await page.locator('.cell-input').count(), 0);
        assert.doesNotMatch(await page.title(), /Edited/);
        await type(2, 'by menu');
        await menu('save-db');
        await settled();
        assert.equal(stored('code', 2), 'by menu');
        // The value is on its way to the engine when Save is pressed.
        await type(2, 'on its way');
        await page.evaluate(() => {
            document.querySelector('.cell-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            return window.__QA_MENU__('save-db');
        });
        await settled();
        assert.equal(stored('code', 2), 'on its way');
        assert.doesNotMatch(await page.title(), /Edited/);
        // The large editor, which a JSON value opens in.
        await page.evaluate(() => { document.querySelector('#statusText').textContent = ''; });
        await cell(1, 2).dblclick();
        await page.locator('#cellPreviewTextarea').fill('{"k":2}');
        await page.keyboard.press(saveKey);
        await settled();
        assert.equal(stored('doc', 1), '{"k":2}');
        await page.locator('#cellPreviewModal').waitFor({ state: 'hidden' });
        // UNIQUE refuses the value: the reason stays, the editor stays, no file is written.
        const before = saves.length;
        await type(2, 'by key');
        await page.keyboard.press(saveKey);
        await page.waitForFunction(() => /^Save failed: .*UNIQUE/.test(document.querySelector('#statusText')?.textContent ?? ''));
        await page.waitForTimeout(300);
        assert.match(await page.locator('#statusText').innerText(), /^Save failed: .*UNIQUE/);
        assert.equal(saves.length, before);
        assert.equal(await page.locator('.cell-input').inputValue(), 'by key');
        assert.ok(errors.length > 0 && errors.every(error => /UNIQUE/.test(error)), errors.join('\n'));
        errors.length = 0;
        await page.locator('.cell-input').press('Escape');
        assert.equal(await cell(2, 1).innerText(), 'on its way');
    });
    await step('Auto-Commit: a change whose Save is refused is made once, kept as unsaved and said so until it is saved', async () => {
        const refuse = reason => page.evaluate(reason => { window.__QA_REFUSE_SAVE__ = reason; }, reason);
        const autoCommit = async on => {
            await page.locator('#btnOpenSettings').click();
            await page.locator('.setting-extension[data-key="autoCommit"]').setChecked(on);
            await page.locator('#settingsModal .modal-footer .modal-cancel').click();
        };
        const notice = page.locator('#unsavedNotice');
        const before = saves.length;
        await table('codes');
        await autoCommit(true);
        await refuse('ERR_FILE_CHANGED: another program changed the file.');
        await page.locator('#btnAddRow').click();
        await page.locator('#addRowForm textarea').first().waitFor();
        await page.locator('#btnSubmitAddRow').click();
        await page.locator('#addRowModal').waitFor({ state: 'hidden' });
        await page.waitForFunction(() => /^Row inserted/.test(document.querySelector('#statusText')?.textContent ?? ''));
        assert.equal(await notice.innerText(),
            'Auto-Commit could not save to primary.sqlite: another program changed the file. The change is kept as unsaved.');
        assert.match(await page.title(), /Edited/);
        assert.equal(saves.length, before);
        assert.equal(sqlite(primaryDb, 'SELECT count(*) FROM codes;'), '2');
        await page.screenshot({ path: join(evidence, '03-auto-commit-refused.png') });
        // The undo is a change of its own: saved, it leaves nothing unsaved.
        await refuse('');
        await page.keyboard.press('ControlOrMeta+z');
        await notice.waitFor({ state: 'hidden' });
        assert.doesNotMatch(await page.title(), /Edited/);
        assert.equal(sqlite(primaryDb, 'SELECT count(*) FROM codes;'), '2');
        await page.keyboard.press('ControlOrMeta+Shift+z');
        await page.waitForFunction(() => document.querySelectorAll('.data-row').length === 3);
        assert.equal(sqlite(primaryDb, 'SELECT count(*) FROM codes;'), '3');
        await page.keyboard.press('ControlOrMeta+z');
        await page.waitForFunction(() => document.querySelectorAll('.data-row').length === 2);
        assert.equal(sqlite(primaryDb, 'SELECT count(*) FROM codes;'), '2');
        assert.doesNotMatch(await page.title(), /Edited/);
        await autoCommit(false);
    });
    await step('a click on another table stores the value typed in a cell, and stays at one that is refused', async () => {
        const type = async (text) => {
            await cell(2, 1).dblclick();
            await page.locator('.cell-input').fill(text);
        };
        const people = page.locator('.list-item[data-name="people"]');
        await table('codes');
        await type('by key');
        await people.click();
        await page.waitForFunction(() => /UNIQUE.*press Escape to keep the stored one\.$/.test(document.querySelector('#statusText')?.textContent ?? ''));
        assert.deepEqual(await page.evaluate(() => [document.activeElement?.className, document.activeElement?.value]), ['cell-input', 'by key']);
        assert.ok(errors.length > 0 && errors.every(error => /UNIQUE/.test(error)), errors.join('\n'));
        errors.length = 0;
        await page.locator('.cell-input').fill('by a click');
        await people.click();
        await page.waitForFunction(() => document.querySelector('#gridContainer')?.textContent.includes('Alice'));
        await table('codes');
        assert.equal(await cell(2, 1).innerText(), 'by a click');
        await page.keyboard.press('ControlOrMeta+z');
        await page.waitForFunction(() => document.querySelector('#gridContainer')?.textContent.includes('on its way'));
    });
    await step('Next, First, a sort, a filter and the page size store the text typed in a cell before they read the rows', async () => {
        const type = async (rowId, text) => {
            await cell(rowId, 1).dblclick();
            await page.locator('.cell-input').fill(text);
        };
        const firstRow = id => page.waitForFunction(id => document.querySelector('.data-row')?.dataset.rowid === id, String(id));
        const sort = page.locator('.header-cell[data-column="value"] .header-sort-button');
        await table('bulk');
        await type(3, 'before the page size');
        await page.locator('#pageSizeSelect').selectOption('500');
        await page.waitForFunction(() => document.querySelector('#pageIndicator')?.textContent === '1 / 3');
        assert.equal(await cell(3, 1).innerText(), 'before the page size');
        await type(4, 'before Next');
        await page.locator('#btnNext').click();
        await firstRow(501);
        await type(503, 'before First');
        await page.locator('#btnFirst').click();
        await firstRow(1);
        assert.equal(await cell(4, 1).innerText(), 'before Next');
        await type(7, 'a text the order starts with');
        await sort.click();
        await firstRow(7);
        await cell(10, 1).dblclick();
        await page.locator('.cell-input').fill('needle');
        await page.locator('#filterInput').fill('needle');
        await page.locator('#filterInput').press('Enter');
        await page.waitForFunction(() => document.querySelectorAll('.data-row').length === 1);
        assert.equal(await cell(10, 1).innerText(), 'needle');
        await page.locator('#btnClearFilter').click();
        await firstRow(7);
        await sort.click();
        await sort.click();
        await firstRow(1);
        await page.locator('#pageSizeSelect').selectOption('5000');
        await page.locator('#statusText').click();
        for (let edits = 5; edits > 0; edits--) await page.keyboard.press('ControlOrMeta+z');
        await page.waitForFunction(() => document.querySelector('[data-rowid="3"] [data-colidx="1"]')?.textContent === 'row 3');
    });
    await step('a refused text keeps the page as it is, and stays in its editor when the rows are drawn again', async () => {
        const editor = page.locator('.cell-input');
        const status = pattern => page.waitForFunction(pattern => new RegExp(pattern).test(document.querySelector('#statusText')?.textContent ?? ''), pattern);
        const rows = () => page.evaluate(() => [...document.querySelectorAll('.data-row')].map(row => row.dataset.rowid));
        const refuse = async () => {
            await cell(2, 1).dblclick();
            await editor.fill('by key');
            await editor.press('Enter');
            await status('^Save failed: UNIQUE');
        };
        const deleteRow = async (id, left) => {
            await page.locator(`.data-row[data-rowid="${id}"] .row-select-button`).click();
            await page.locator('#btnDeleteRows').click();
            await page.locator('#btnSubmitDelete').click();
            await page.waitForFunction(left => document.querySelectorAll('.data-row').length === left, left);
        };
        const undoDelete = async () => {
            await page.locator('#statusText').click();
            await page.keyboard.press('ControlOrMeta+z');
            await page.waitForFunction(() => document.querySelectorAll('.data-row').length === 2);
        };
        await table('codes');
        // One line high: a text wider than the cell stays on one line, whose end shows.
        await cell(2, 1).dblclick();
        await editor.fill('wider than the cell '.repeat(10));
        await editor.press('End');
        assert.deepEqual(await editor.evaluate(input => [input.scrollHeight - input.clientHeight <= 1, input.scrollTop, input.scrollLeft > 0]), [true, 0, true]);
        await editor.press('Escape');
        await page.waitForTimeout(200);
        await refuse();
        await page.locator('.header-cell[data-column="code"] .header-sort-button').click();
        await status('press Escape to keep the stored one\\.$');
        assert.deepEqual(await page.evaluate(() => [document.activeElement?.className, document.activeElement?.value]), ['cell-input', 'by key']);
        assert.equal(await page.locator('.sort-indicator').count(), 0);
        // A filter being typed keeps the focus, and has to wait for the text.
        await page.locator('#filterInput').fill('on its');
        await page.waitForTimeout(700);
        assert.deepEqual([await rows(), await editor.inputValue()], [['1', '2'], 'by key']);
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'filterInput');
        await page.locator('#filterInput').fill('');
        await page.waitForTimeout(700);

        await editor.evaluate(input => { input.focus(); input.setSelectionRange(2, 4); });
        await page.evaluate(() => document.querySelector('#dateFormatSelect').dispatchEvent(new Event('change')));
        await page.waitForTimeout(300);
        assert.deepEqual(await cell(2, 1).locator('.cell-input').evaluateAll(inputs => inputs.map(input =>
            [document.activeElement === input, input.value, input.selectionStart, input.selectionEnd])), [[true, 'by key', 2, 4]]);

        await deleteRow(1, 1);
        assert.equal(await cell(2, 1).locator('.cell-input').inputValue(), 'by key');
        await editor.press('Escape');
        await status('^codes\\.code keeps its stored value$');
        assert.equal(await cell(2, 1).innerText(), 'on its way');
        await undoDelete();

        await refuse();
        await deleteRow(2, 1);
        await status('^codes\\.code was not changed: its row is not on the page now\\. Typed text: "by key"$');
        // A cell takes no click in the first tenth of a second of an editor.
        await page.waitForTimeout(200);
        await cell(1, 1).click();
        assert.equal(await page.locator('.data-cell.cell-selected').count(), 1, 'a click selects again');
        await undoDelete();
        assert.ok(errors.length > 0 && errors.every(error => /UNIQUE/.test(error)), errors.join('\n'));
        errors.length = 0;
    });
    await step('the console\'s completion list is readable in every theme', async () => {
        await menu('sql-console');
        try {
            for (const theme of ['dark', 'light', 'high-contrast', 'solarized', 'nord']) {
                await menu(`theme:${theme}`);
                await page.locator('.cm-content').fill('');
                await page.keyboard.type('SELECT p');
                await page.locator('.cm-tooltip-autocomplete li[aria-selected]').waitFor();
                const ratios = await page.evaluate(() => {
                    const channels = (color) => {
                        const [r, g, b, a = 1] = color.match(/[\d.]+/g).map(Number);
                        if (a !== 1) throw new Error(`not opaque: ${color}`);
                        return [r, g, b].map(v => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
                    };
                    const light = (color) => { const [r, g, b] = channels(color); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
                    const contrast = (a, b) => { const [hi, lo] = [light(a), light(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
                    const list = getComputedStyle(document.querySelector('.cm-tooltip-autocomplete'));
                    const plain = getComputedStyle(document.querySelector('.cm-tooltip-autocomplete li:not([aria-selected])'));
                    const selected = getComputedStyle(document.querySelector('.cm-tooltip-autocomplete li[aria-selected]'));
                    return {
                        plain: contrast(plain.color, list.backgroundColor),
                        selected: contrast(selected.color, selected.backgroundColor),
                        surfaces: contrast(selected.backgroundColor, list.backgroundColor)
                    };
                });
                // The floors of tests/unit/desktop_theme_contrast.test.ts.
                assert.ok(ratios.plain >= 4.5 && ratios.selected >= 4.5 && ratios.surfaces >= 1.05, `${theme}: ${JSON.stringify(ratios)}`);
                await page.screenshot({ path: join(evidence, `02-completion-${theme}.png`) });
                await page.keyboard.press('Escape');
            }
        } finally {
            await menu('theme:dark');
        }
        await page.locator('.cm-content').fill('');
        await menu('sql-console');
    });
    await step('a copy of text selected with the mouse marks a cell that could be a formula, and leaves any other alone', async () => {
        await menu('sql-console');
        await sql("SELECT '=1+1' AS a, 'x' AS b UNION ALL SELECT 'y', 'z'", '');
        // A real drag makes the selection.
        const copyOfDrag = async (from, to) => {
            // A press on text already selected would drag it instead.
            await page.evaluate(() => document.getSelection().removeAllRanges());
            const [start, end] = [await from.boundingBox(), await to.boundingBox()];
            await page.mouse.move(start.x + 1, start.y + start.height / 2);
            await page.mouse.down();
            await page.mouse.move(end.x + end.width - 2, end.y + end.height / 2, { steps: 8 });
            await page.mouse.up();
            return copyOfSelection();
        };
        const result = text => page.locator('#consoleResults td').filter({ hasText: text }).first();
        const formula = await copyOfDrag(result('=1+1'), result('z'));
        assert.equal(formula.taken, true);
        assert.equal(formula.text, '=1+1\tx\ny\tz');
        assert.equal(formula.html, `<meta charset="utf-8"><table><tr>${MARKED}=1+1</td><td>x</td></tr><tr><td>y</td><td>z</td></tr></table>`);
        const plain = await copyOfDrag(result('y'), result('z'));
        assert.match(plain.selected, /y\s+z/);
        assert.deepEqual([plain.taken, plain.text, plain.html], [false, '', '']);
        await page.evaluate(() => document.getSelection().removeAllRanges());
        await menu('sql-console');

        // The grid: the cells of a row stay in one row, whatever the browser puts
        // between them in the selection's text, and the row number is left out.
        await table('formulas');
        const text = (rowId, col) => cell(rowId, col).locator('.cell-text');
        const row = await copyOfDrag(text(1, 1), text(1, 2));
        assert.equal(row.text, '=1+1\tx');
        assert.equal(row.html, `<meta charset="utf-8"><table><tr>${MARKED}=1+1</td><td>x</td></tr></table>`);
        const rows = await copyOfDrag(text(1, 1), text(2, 1));
        assert.match(rows.text, /^=1\+1\tx\t[^\t\n]*\n2\tp\t$/);
        assert.match(rows.html, /<tr><td style="[^"]*" sdnum="[^"]*">=1\+1<\/td><td>x<\/td>.*<\/tr><tr><td>2<\/td><td>p<\/td><td><\/td><\/tr><\/table>$/);
        assert.deepEqual((await copyOfDrag(text(2, 1), text(2, 2))).taken, false);
        // Ended on the status bar: the table's rows stay, its words after them.
        const past = await copyOfDrag(text(1, 1), page.locator('#statusText'));
        assert.match(past.selected, /records/);
        assert.match(past.text, /^=1\+1\tx\t[^\t\n]*\t\n2\tp\tq\tNULL\n[^\n]*records/);
        assert.match(past.html, /<tr><td style="[^"]*" sdnum="[^"]*">=1\+1<\/td><td>x<\/td><td>[^<]*<\/td><td><\/td><\/tr><tr><td>2<\/td><td>p<\/td><td>q<\/td><td>NULL<\/td><\/tr>/);
        // The same where the browser selects the row numbers too, as WebKitGTK
        // 2.52 does: they are in the selection's text and not in the copy.
        const numbers = await page.addStyleTag({ content: '.data-cell.row-number, .header-cell { user-select: text !important; }' });
        const numbered = await copyOfDrag(text(1, 1), text(2, 1));
        assert.match(numbered.selected, /\s2\s+2\s+p/);
        assert.deepEqual([numbered.text, numbered.html], [rows.text, rows.html]);
        const numberedPast = await copyOfDrag(text(1, 1), page.locator('#statusText'));
        assert.deepEqual([numberedPast.text, numberedPast.html], [past.text, past.html]);
        const toNumber = await copyOfDrag(text(1, 1), page.locator('.data-cell.row-number').nth(1));
        assert.match(toNumber.selected, /\s2\s*$/);
        assert.match(toNumber.text, /^=1\+1\tx(\t[^\t\n]*)+$/, 'one row, and no row for the number');
        await numbers.evaluate(style => style.remove());
        await page.evaluate(() => document.getSelection().removeAllRanges());

        // The cell inspector: Select All in a preview of one page is the value.
        await cell(1, 3).dblclick();
        await page.locator('#blob-inspector-modal').waitFor({ state: 'visible' });
        await page.locator('#tab-preview pre').click();
        await page.keyboard.press('Control+a');
        const value = await copyOfSelection();
        assert.equal(value.text, 'note\n=1+1\tb');
        assert.equal(value.html.split('<td').length, 2, 'one cell');
        await page.keyboard.press('Escape');
        await page.locator('#blob-inspector-modal').waitFor({ state: 'hidden' });
    });
    await step('a large SQL result shows, scrolls and copies every row, though its table holds those in view', async () => {
        await menu('sql-console');
        const run = async statement => {
            await page.evaluate(() => { window.__qaBefore = document.querySelector('#consoleResults').firstChild; });
            await page.locator('.cm-content').fill(statement);
            await page.locator('.sql-console-run').click();
            await page.waitForFunction(() => {
                const shown = document.querySelector('#consoleResults').firstChild;
                return shown && shown !== window.__qaBefore;
            });
            await frames();
        };
        const frames = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
        const numbers = count => `WITH RECURSIVE n(x) AS (VALUES(0) UNION ALL SELECT x+1 FROM n WHERE x<${count - 1})`;
        const large = (count, formula = -1) => `${numbers(count)} SELECT x AS id, 'name '||x AS name,
            CASE WHEN x%5=0 THEN 'two'||char(10)||'lines '||x ELSE 'one line' END AS note,
            CASE WHEN x=2600 THEN 'the widest cell of its column, far from the first row' WHEN x=${formula} THEN '=1+1' END AS far FROM n`;
        const rowText = (x, formula = -1, space = '\n') => [x, `name ${x}`, x % 5 ? 'one line' : `two${space}lines ${x}`,
            x === 2600 ? 'the widest cell of its column, far from the first row' : x === formula ? '=1+1' : 'NULL'].join('\t');
        const rowTexts = (from, to, ...rest) => Array.from({ length: to - from + 1 }, (_, i) => rowText(from + i, ...rest));
        // What the shown pane holds and what of it is in view, below the sticky header.
        const look = () => page.evaluate(() => {
            const pane = document.querySelector('.sql-console-results-pane:not([hidden])');
            const box = pane.getBoundingClientRect();
            const header = pane.querySelector('thead tr');
            const below = header.cells[0].getBoundingClientRect().bottom;
            const inView = [...pane.querySelectorAll('tbody tr')].filter(tr => {
                const { top, bottom } = tr.getBoundingClientRect();
                return bottom > below + 1 && top < box.bottom - 1;
            });
            return {
                cells: pane.querySelectorAll('td').length, scrollTop: pane.scrollTop,
                height: pane.scrollHeight, view: pane.clientHeight, headerAt: Math.round(header.cells[0].getBoundingClientRect().top - box.top),
                widths: [...header.cells].map(th => th.getBoundingClientRect().width),
                rowCount: pane.querySelector('table').getAttribute('aria-rowcount'),
                rows: inView.map(tr => tr.getAttribute('aria-rowindex')).map(Number),
                gaps: inView.filter(tr => tr.matches('.sql-console-results-gap')).length,
                first: inView[0]?.textContent, last: inView.at(-1)?.textContent
            };
        });
        const scrollTo = async top => {
            await page.evaluate(top => { document.querySelector('.sql-console-results-pane:not([hidden])').scrollTop = top; }, top);
            await frames();
        };
        // The view shows consecutive rows and no gap.
        const wholeView = shown => {
            assert.equal(shown.gaps, 0, JSON.stringify(shown));
            assert.deepEqual(shown.rows, shown.rows.map((_, i) => shown.rows[0] + i));
            assert.equal(shown.headerAt, 0, 'the header stays at the top');
        };
        const cellOf = (id, column) => page.locator(`.sql-console-results-pane:not([hidden]) tr[aria-rowindex="${id + 2}"] td`).nth(column);
        const press = async (id, column, atEnd, options) => {
            const box = await cellOf(id, column).evaluate(td => {
                const range = document.createRange();
                range.selectNodeContents(td);
                const { left, right, top } = range.getBoundingClientRect();
                return { left, right, top };
            });
            await page.mouse.move(atEnd ? box.right - 1 : box.left + 1, box.top + 7);
            await page.mouse.down(options);
        };
        const deselect = () => page.evaluate(() => document.getSelection().removeAllRanges());
        const rowTop = id => id * 21 + Math.ceil(id / 5) * 14;

        await run(large(5000));
        const top = await look();
        wholeView(top);
        assert.equal(top.rows[0], 2);
        assert.equal(top.rowCount, '5001');
        assert.ok(top.cells < 600, `${top.cells} cells in the page`);
        for (const at of [10_000, 60_000, 58_000, 1e7, 30_000]) {
            await scrollTo(at);
            const shown = await look();
            wholeView(shown);
            assert.deepEqual([shown.widths, shown.height], [top.widths, top.height], 'columns and height stay as they are');
            assert.ok(shown.cells < 600, `${shown.cells} cells in the page`);
            if (at === 1e7) assert.equal(shown.rows.at(-1), 5001);
        }
        await page.screenshot({ path: join(evidence, '02-large-result.png') });

        // A drag that starts in one place and ends where the scroll led it.
        const dragged = async (from, to) => {
            await deselect();
            await scrollTo(rowTop(from) - 40);
            await press(from, 1, from > to);
            await page.mouse.move(400, 700, { steps: 3 });
            await scrollTo(30_000);
            await scrollTo(rowTop(to) - 40);
            const box = await cellOf(to, 1).evaluate(td => { const range = document.createRange(); range.selectNodeContents(td); const { left, right, top } = range.getBoundingClientRect(); return { left, right, top }; });
            await page.mouse.move(from > to ? box.left + 1 : box.right - 1, box.top + 7, { steps: 4 });
            await page.mouse.up();
        };
        const cut = texts => texts.with(0, texts[0].slice(texts[0].indexOf('\t') + 1)).with(-1, texts.at(-1).split('\t').slice(0, 2).join('\t'));
        for (const [from, to] of [[40, 3000], [3000, 40]]) {
            await dragged(from, to);
            const copy = await copyOfSelection();
            assert.equal(copy.taken, true);
            assert.equal(copy.text, cut(rowTexts(40, 3000)).join('\n'));
            assert.equal(copy.html.split('<tr>').length - 1, 2961);
            assert.ok(!copy.html.includes('mso-number-format'));
        }
        // Scrolled away from, the selection is the same; a click elsewhere ends it.
        await scrollTo(100_000);
        assert.equal((await copyOfSelection()).text, cut(rowTexts(40, 3000)).join('\n'));
        // A shift click extends from where the last click was.
        await deselect();
        await scrollTo(rowTop(12) - 40);
        await press(12, 1, false);
        await page.mouse.up();
        await scrollTo(rowTop(4321) - 40);
        await page.keyboard.down('Shift');
        await press(4321, 1, true);
        await page.mouse.up();
        await page.keyboard.up('Shift');
        assert.equal((await copyOfSelection()).text, cut(rowTexts(12, 4321)).join('\n'));
        // Rows that are all in the table are the browser's to copy.
        await deselect();
        await scrollTo(rowTop(4321) - 40);
        await press(4321, 1, false);
        const near = await cellOf(4323, 1).boundingBox();
        await page.mouse.move(near.x + 20, near.y + 8, { steps: 4 });
        await page.mouse.up();
        assert.equal((await copyOfSelection()).taken, false);

        // The browser scrolls by keyboard from the row clicked, long out of view.
        await deselect();
        await scrollTo(rowTop(4321) - 40);
        await press(4321, 1, false);
        await page.mouse.up();
        // Each scroll ends first: Chromium drops a key pressed as the one before ends.
        const scrollKey = async key => {
            await page.evaluate(() => {
                window.__qaScrolled = new Promise(done => {
                    document.querySelector('.sql-console-results-pane').addEventListener('scrollend', () => done(), { once: true });
                });
            });
            await page.keyboard.press(key);
            await page.evaluate(() => window.__qaScrolled);
            await frames();
            const shown = await look();
            wholeView(shown);
            return shown;
        };
        let place = await scrollKey('Home');
        assert.equal(place.scrollTop, 0);
        for (let i = 0; i < 6; i++) {
            const { scrollTop } = await scrollKey('PageDown');
            assert.ok(scrollTop > place.scrollTop + 300, `page ${i}: ${place.scrollTop} to ${scrollTop}`);
            place = { scrollTop };
        }
        assert.equal((await scrollKey('End')).rows.at(-1), 5001);

        // A formula in a row out of the page is marked, and Select All takes every row.
        await run(large(5000, 1500));
        assert.equal((await look()).scrollTop, 0, 'a new result starts at its top');
        await scrollTo(90_000);
        const all = await page.evaluate(() => { document.activeElement.blur(); document.getSelection().removeAllRanges(); return document.execCommand('selectAll'); });
        assert.equal(all, true);
        const everything = await copyOfSelection();
        const lines = everything.text.split('\n');
        const header = lines.indexOf('id\tname\tnote\tfar');
        assert.ok(header > 0, 'the header row, after the text above the table');
        assert.deepEqual(lines.slice(header + 1, header + 5001), rowTexts(0, 4999, 1500, ' '));
        assert.equal(everything.html.split(MARKED).length, 2, 'one marked cell');
        assert.ok(everything.html.includes(`<tr><td>1500</td><td>name 1500</td><td>two lines 1500</td>${MARKED}=1+1</td></tr>`));
        await dragged(1400, 1600);
        assert.ok((await copyOfSelection()).html.includes(`${MARKED}=1+1</td>`));

        // The text dragged out of the page is the selection's, as a copy's is.
        const drag = await page.evaluate(() => {
            const dataTransfer = new DataTransfer();
            document.getSelection().anchorNode.dispatchEvent(new DragEvent('dragstart', { dataTransfer, bubbles: true }));
            return dataTransfer.getData('text/plain');
        });
        assert.equal(drag, cut(rowTexts(1400, 1600, 1500)).join('\n'));
        await deselect();

        // Closed and opened again, it is where it was.
        await scrollTo(50_000);
        const shown = await look();
        await menu('sql-console');
        await menu('sql-console');
        await frames();
        assert.deepEqual(await look(), shown);

        const before = saves.length;
        await page.locator('.sql-console-results-export').click();
        await page.waitForFunction(() => document.querySelector('#statusText')?.textContent.includes('Exported 5000 rows'));
        assert.equal(saves.length, before + 1);
        assert.equal((await readFile(saves.at(-1).path, 'utf8')).match(/^"?\d+"?,/gm).length, 5000);

        // Several sets, each built when chosen; an error; and the smallest and widest results.
        await run(`${large(3000)}; SELECT 'one' AS only; ${large(4000)}`);
        const panes = () => page.evaluate(() => [...document.querySelectorAll('.sql-console-results-pane')].map(pane => pane.querySelector('table')?.getAttribute('aria-rowcount') ?? pane.querySelectorAll('td').length));
        assert.deepEqual(await panes(), ['3001', 0, 0]);
        await scrollTo(20_000);
        await page.locator('.sql-console-results-tab').nth(2).click();
        await frames();
        assert.deepEqual(await panes(), ['3001', 0, '4001']);
        wholeView(await look());
        await scrollTo(1e7);
        assert.equal((await look()).rows.at(-1), 4001);
        await page.locator('.sql-console-results-tab').nth(1).click();
        assert.deepEqual(await panes(), ['3001', 1, '4001']);
        await page.locator('.sql-console-results-tab').nth(0).click();
        await frames();
        const back = await look();
        assert.equal(back.scrollTop, 20_000);
        wholeView(back);
        await run(`${large(3000)}; SELECT nope`);
        assert.match(await page.locator('.sql-console-results-error').innerText(), /nope/);
        assert.equal(await page.locator('.sql-console-results-pane').count(), 0);
        for (const [statement, cells] of [
            ['SELECT 1 AS a WHERE 0', 0], ['SELECT 1 AS a', 1], [`${numbers(90)} SELECT x FROM n`, 90],
            [`SELECT ${Array.from({ length: 2000 }, (_, i) => `${i} AS c${i}`).join()}`, 2000]
        ]) {
            await run(statement);
            const { cells: built, rowCount } = await look();
            assert.deepEqual([built, rowCount], [cells, null], 'a small result is built whole');
        }
        await run(`${numbers(5000)} SELECT x FROM n`);
        await scrollTo(1e7);
        const narrow = await look();
        wholeView(narrow);
        assert.deepEqual([narrow.rows.at(-1), narrow.cells < 150], [5001, true]);
        await page.locator('.cm-content').fill('');
        await menu('sql-console');
    });
    await step('the Batch Update panel goes with the selection an edit, the value window, a clear or a dropped column ends', async () => {
        await sql("CREATE TABLE panel(id INTEGER PRIMARY KEY, a TEXT, b TEXT); INSERT INTO panel VALUES(1,'one','uno'),(2,'two','due')");
        await menu('sql-console');
        await table('panel');
        const input = page.locator('.batch-input');
        const ends = async (what, change) => {
            await input.waitFor();
            await change();
            await page.waitForFunction(() => document.querySelector('#batchUpdateList').classList.contains('hidden')
                && !document.querySelector('.batch-input, .cell-selected'), null, { timeout: 5000 }).catch(async () => {
                throw new Error(`the panel stays after ${what}, showing "${await input.getAttribute('placeholder')}"`);
            });
            // A click selects nothing until the change has ended.
            await page.waitForTimeout(100);
        };
        const valueWindow = async (text) => {
            await cell(1, 1).locator('.expand-icon').click();
            if (text !== null) await page.locator('#cellPreviewTextarea').fill(text);
            await page.locator('#cellPreviewSaveBtn').click();
            await page.locator('#cellPreviewModal').waitFor({ state: 'hidden' });
        };
        await cell(1, 1).dblclick();
        await ends('an edit', async () => {
            await page.locator('.cell-input').fill('edited');
            await page.locator('.cell-input').press('Enter');
        });
        assert.equal(await cell(1, 1).innerText(), 'edited');
        await cell(1, 1).click();
        await ends('a change in the value window', () => valueWindow('in the window'));
        await cell(1, 1).click();
        await ends('the value window saved as it was', () => valueWindow(null));
        await cell(2, 1).click();
        await ends('a clear', () => page.keyboard.press('Control+Delete'));
        await page.locator('.header-cell[data-column="b"] .select-column-icon').click();
        await ends('a dropped column', async () => {
            await page.locator('#btnDeleteRows').click();
            await page.locator('#btnSubmitDelete').click();
            await page.getByRole('button', { name: 'Drop column', exact: true }).click();
            await page.locator('.header-cell[data-column="b"]').waitFor({ state: 'detached' });
        });
        assert.equal(await page.locator('.header-cell[data-column="b"]').count(), 0);
    });
    await step('create WITHOUT ROWID table with literal default', async () => {
        await page.locator('#btnOpenCreateTable').click();
        await page.locator('#newTableName').fill('created_ui');
        const first = page.locator('.column-def-row').first();
        await first.locator('.col-name').fill('key');
        await first.locator('.col-type').selectOption('TEXT');
        await first.locator('.col-pk').check();
        await page.locator('#btnAddColumnDef').click();
        const second = page.locator('.column-def-row').nth(1);
        await second.locator('.col-name').fill('note');
        await second.locator('.col-type').selectOption('TEXT');
        await second.locator('.col-default').fill('hello');
        await page.locator('#newTableWithoutRowid').check();
        await page.locator('#btnSubmitCreateTable').click();
        await page.locator('#createTableModal').waitFor({ state: 'hidden' });
        await page.locator('.list-item[data-name="created_ui"][data-type="table"]').click();
        await page.locator('.header-cell[data-column="key"]').waitFor();
        await page.locator('#btnAddRow').click();
        await page.locator('#addRowForm [data-column="key"]').fill('one');
        await page.locator('#btnSubmitAddRow').click();
        await page.locator('#addRowModal').waitFor({ state: 'hidden' });
        await saveDb();
        assert.match(sqlite(primaryDb, "SELECT sql FROM sqlite_master WHERE name='created_ui';"), /WITHOUT ROWID/i);
        assert.equal(sqlite(primaryDb, 'SELECT note FROM created_ui;'), 'hello');
    });
    await step('CSV import preview defaults, stored rows, and undo', async () => {
        await page.locator('#btnImportData').click();
        await page.locator('#importDataModal').waitFor({ state: 'visible' });
        assert.equal(await page.locator('#importTargetTable').inputValue(), 'created_ui');
        await page.waitForFunction(() => document.querySelectorAll('#importPreview tbody tr').length === 3);
        assert.match(await page.locator('#importPreviewLabel').innerText(), /first 3 of 3/);
        const defaults = await page.locator('#importPreview tbody tr td:nth-child(2)').allTextContents();
        assert.deepEqual(defaults, ["DEFAULT 'hello'", "DEFAULT 'hello'", "DEFAULT 'hello'"]);
        await page.screenshot({ path: join(evidence, '03-import-preview.png') });
        await page.locator('#btnSubmitImport').click();
        await page.locator('#importDataModal').waitFor({ state: 'hidden' });
        await page.waitForFunction(() => document.querySelectorAll('.data-row').length === 4);
        await saveDb();
        assert.equal(sqlite(primaryDb, "SELECT key || ':' || note FROM created_ui WHERE key LIKE 'import-%' ORDER BY key;"),
            'import-1:hello\nimport-2:hello\nimport-3:hello');
        await page.locator('#statusText').click();
        await page.keyboard.press('Control+z');
        await page.waitForFunction(() => document.querySelectorAll('.data-row').length === 1);
        await saveDb();
        assert.equal(sqlite(primaryDb, "SELECT key || ':' || note FROM created_ui;"), 'one:hello');
    });
    await step('large TEXT pages, stored UTF-16 Hex, and complete-cell download', async () => {
        await table('cells');
        await cell(1, 1).dblclick();
        await page.locator('#blob-inspector-modal').waitFor({ state: 'visible' });
        await page.waitForFunction(() => document.querySelector('#blob-info')?.textContent.includes('Loaded'));
        assert.ok(await page.locator('#tab-preview pre').evaluate(pre => pre.textContent.length <= 65536));
        await page.locator('#tab-preview').getByRole('button', { name: 'Next', exact: true }).click();
        assert.equal(await page.locator('#tab-preview input[aria-label="Text preview page"]').inputValue(), '2');
        await page.locator('#tab-preview pre').focus();
        await page.keyboard.press('Control+a');
        assert.ok(await page.locator('#tab-preview pre').evaluate(pre => {
            const clipboardData = new DataTransfer();
            pre.dispatchEvent(new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true }));
            return clipboardData.getData('text/plain') === pre.textContent;
        }), 'Select All and Copy must preserve every character on the displayed page');
        await page.locator('.tab-btn[data-tab="hex"]').click();
        assert.match((await page.locator('.hex-dump').innerText()).slice(0, 80), /^00000000\s+71 67 ac 4e 3d d8 00 de\s+0a 00/i);
        await page.locator('#blob-save-full-btn').click();
        // The desktop host names the file its dialog wrote, as Download does.
        await page.waitForFunction(() => /^Saved (?!full cell content)/.test(document.querySelector('#statusText')?.textContent ?? ''));
        assert.equal(await page.locator('#statusText').textContent(), `Saved ${basename(saves.at(-1).path)}`);
        const exported = await readFile(saves.at(-1).path);
        assert.deepEqual(exported, Buffer.from(longText, 'utf16le'));
        assert.equal(exported.toString('hex').toUpperCase(), sqlite(primaryDb, 'SELECT hex(body) FROM cells WHERE id=1;'));
        await page.screenshot({ path: join(evidence, '03-cell-hex.png') });
        await page.keyboard.press('Escape');
        await page.locator('#blob-inspector-modal').waitFor({ state: 'hidden' });
    });
    await step('BLOB Hex and byte-exact download', async () => {
        await table('people');
        await cell(1, 3).dblclick();
        await page.locator('#blob-inspector-modal').waitFor({ state: 'visible' });
        await page.locator('.tab-btn[data-tab="hex"]').click();
        assert.match(await page.locator('.hex-dump').innerText(), /^00000000\s+de ad be ef/i);
        const before = saves.length;
        await page.locator('#blob-download-btn').click();
        await page.waitForFunction(() => document.querySelector('#statusText')?.textContent.startsWith('Saved '));
        assert.equal(saves.length, before + 1);
        assert.deepEqual(await readFile(saves.at(-1).path), Buffer.from('deadbeef', 'hex'));
        await page.keyboard.press('Escape');
        await page.locator('#blob-inspector-modal').waitFor({ state: 'hidden' });
    });
    await step('cancel a large row deletion', async () => {
        await table('bulk');
        await page.locator('.row-select-all-button').click();
        await page.locator('#btnDeleteRows').click();
        await page.locator('#btnSubmitDelete').click();
        await page.locator('#destructiveConfirmModal').waitFor({ state: 'visible' });
        await page.locator('#destructiveConfirmModal .modal-cancel').click();
        await page.waitForFunction(() => document.querySelector('#statusText')?.textContent === 'Change cancelled');
        await page.locator('#deleteModal .modal-cancel').click();
        await saveDb();
        assert.equal(sqlite(primaryDb, 'SELECT count(*) FROM bulk;'), '1100');
    });
    // With the focus on a cell, Chromium took the rows a jump replaces as a
    // change above the reader and moved the grid back up, by as many rows as
    // the focused one was from the top.
    await step('a scroll jump away from a focused cell stays where it was put', async () => {
        await table('bulk');
        await cell(13, 1).click();
        for (const top of [5200, 15600, 2600]) {
            const landed = await page.locator('#gridContainer').evaluate(async (grid, top) => {
                grid.scrollTop = top;
                for (let frame = 0; frame < 6; frame++) await new Promise(done => requestAnimationFrame(done));
                return grid.scrollTop;
            }, top);
            assert.equal(landed, top, 'The grid must stay at ' + top);
        }
    });
    await step('console Stop: a write inside a console BEGIN asks first; Keep running keeps it, Stop and discard takes it back', async () => {
        assert.equal(await page.evaluate(() => globalThis.crossOriginIsolated), true, 'the page must be cross-origin isolated');
        await table('bulk');
        await sql('BEGIN');
        await menu('sql-console');
        await page.locator('#consoleContainer').waitFor({ state: 'hidden' });
        await cell(1, 1).dblclick();
        await page.locator('.cell-input').fill('edited inside the BEGIN');
        await page.locator('.cell-input').press('Enter');
        await page.waitForFunction(() => [...document.querySelectorAll('.data-cell')].some(c => c.textContent === 'edited inside the BEGIN'));
        if (!await page.locator('.cm-content').isVisible()) await menu('sql-console');
        const stopButton = page.locator('.sql-console-stop');
        const prompt = page.locator('#destructiveConfirmModal');
        const question = "Stopping this statement discards every change to primary.sqlite since the console's BEGIN. Stop anyway?";
        const startRun = async (text) => {
            await page.locator('.cm-content').fill(text);
            await page.locator('.sql-console-params').fill('');
            await page.locator('.sql-console-run').click();
            await stopButton.waitFor({ state: 'visible' });
            assert.equal(await page.locator('.sql-console-run').isDisabled(), true, 'Run waits for the run in flight');
        };
        const ended = () => page.waitForFunction(() => document.querySelector('.sql-console-stop')?.hidden === true, null, { timeout: 60_000 });

        // A long write that inserts three rows: Keep running lets it finish.
        await startRun("WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c LIMIT 30000000) INSERT INTO bulk(value) SELECT 'kept ' || i FROM c WHERE i % 10000000 = 0");
        await page.waitForTimeout(200);
        await stopButton.click();
        await prompt.waitFor({ state: 'visible' });
        assert.equal(await prompt.locator('.modal-body').innerText(), question);
        assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Keep running', 'the safe answer has the focus');
        assert.equal(await prompt.locator('.btn-danger').innerText(), 'Stop and discard');
        await page.screenshot({ path: join(evidence, '05-console-stop-question.png') });
        await prompt.getByRole('button', { name: 'Keep running', exact: true }).click();
        await prompt.waitFor({ state: 'hidden' });
        await ended();
        assert.equal(await page.locator('.sql-console-results-error').count(), 0, await page.locator('#consoleResults').innerText());
        // The results pane still shows the last run until the next answers: wait for this one's.
        const count = async (expected) => {
            await page.locator('.cm-content').fill("SELECT count(*) || ':' || (SELECT value FROM bulk WHERE id = 1) FROM bulk");
            await page.locator('.sql-console-run').click();
            await page.waitForFunction(text => document.querySelector('#consoleResults')?.innerText.includes(text), expected);
        };
        await count('1103:edited inside the BEGIN');

        // An endless write: past the query timeout it says it is still running; Stop and discard rolls the BEGIN back.
        await startRun("WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c) INSERT INTO bulk(value) SELECT 'endless ' || i FROM c WHERE i % 10000000 = 0");
        await page.waitForFunction(() => /^Still running after the 3 s query timeout/.test(document.querySelector('.sql-console-live')?.textContent ?? ''), null, { timeout: 15_000 });
        assert.equal(await stopButton.isEnabled(), true);
        await page.screenshot({ path: join(evidence, '06-console-still-running.png') });
        await stopButton.click();
        await prompt.waitFor({ state: 'visible' });
        assert.equal(await prompt.locator('.modal-body').innerText(), question);
        await page.screenshot({ path: join(evidence, '07-console-stop-question-again.png') });
        await prompt.getByRole('button', { name: 'Stop and discard', exact: true }).click();
        await prompt.waitFor({ state: 'hidden' });
        await ended();
        const stopped = await page.locator('#consoleResults').innerText();
        assert.match(stopped, /Stopped/);
        assert.match(stopped, /SQLite rolled back the open transaction: every change to primary\.sqlite since its BEGIN was discarded\./);
        await page.screenshot({ path: join(evidence, '08-console-stopped.png') });
        await count('1100:row 1');
        await saveDb();
        assert.equal(sqlite(primaryDb, "SELECT count(*) || ':' || (SELECT value FROM bulk WHERE id = 1) FROM bulk;"), '1100:row 1');
        await menu('sql-console');
        await page.locator('#consoleContainer').waitFor({ state: 'hidden' });
    });
    await step('database switch restores table state and theme layout', async () => {
        await table('people');
        await page.locator('#filterInput').fill('Alice');
        await page.locator('#btnApplyFilter').click();
        await page.waitForFunction(() => document.querySelectorAll('.data-row').length === 1);
        nextPick = secondaryDb;
        await menu('open-db');
        await table('people');
        assert.match(await page.locator('#gridContainer').innerText(), /Second database/);
        await page.locator('.db-tab-select').filter({ hasText: 'primary.sqlite' }).click();
        await page.waitForFunction(() => document.querySelector('#filterInput')?.value === 'Alice'
            && document.querySelector('#gridContainer')?.textContent.includes('Alice edited'));
        assert.match(await page.locator('#gridContainer').innerText(), /Alice edited/);
        await menu('theme:light');
        assert.equal(await page.locator('html').evaluate(el => getComputedStyle(el).colorScheme), 'light');
        await page.screenshot({ path: join(evidence, '04-light-restored.png') });
        await menu('theme:dark');
        assert.equal(await page.locator('html').evaluate(el => getComputedStyle(el).colorScheme), 'dark');
    });
    await step('a later page is read from its own first row after a look at another database', async () => {
        await table('bulk');
        await page.locator('#pageSizeSelect').selectOption('100');
        for (const at of [2, 3]) {
            await page.locator('#btnNext').click();
            await page.waitForFunction(at => document.querySelector('#pageIndicator')?.textContent.startsWith(at + ' /')
                && document.querySelector('.data-row')?.dataset.rowid === String(at * 100 - 99), at);
        }
        await page.evaluate(() => {
            const send = Worker.prototype.postMessage;
            window.__qaPages = [];
            Worker.prototype.postMessage = function (message, ...rest) {
                const { targetMethod, payload } = message?.content ?? {};
                if (targetMethod === 'fetchTableData' && payload[0] === 'bulk') window.__qaPages.push(payload[1].keyset?.mode ?? 'offset ' + payload[1].offset);
                return send.call(this, message, ...rest);
            };
        });
        await page.locator('.db-tab-select').filter({ hasText: 'secondary.sqlite' }).click();
        await page.waitForFunction(() => document.querySelector('#gridContainer')?.textContent.includes('Second database'));
        await page.locator('.db-tab-select').filter({ hasText: 'primary.sqlite' }).click();
        await page.waitForFunction(() => document.querySelector('.data-row')?.dataset.rowid === '201');
        assert.deepEqual(await page.evaluate(() => window.__qaPages), ['atOrAfter']);
        await page.locator('#pageSizeSelect').selectOption('5000');
        await table('people');
    });
    await step('a tab still opens or closes when the unsaved mark comes while the mouse is down on it', async () => {
        const primaryTab = page.locator('.db-tab').filter({ hasText: 'primary.sqlite' });
        const mark = primaryTab.locator('.db-tab-dirty');
        // The left edge, which another tab's mark, or this one's, could push from under the mouse.
        const pressAsMarkComes = async (text, target) => {
            await saveDb();
            await mark.waitFor({ state: 'detached' });
            await cell(1, 1).dblclick();
            await page.locator('.cell-input').fill(text);
            const box = await target.boundingBox();
            await page.mouse.move(box.x + 2, box.y + box.height / 2);
            await page.mouse.down();
            // As Enter pressed just before, whose answer comes during the press.
            await page.evaluate(() => { document.querySelector('.cell-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
            await mark.waitFor();
            await page.mouse.up();
        };
        for (const [text, list] of [['pressed a tab', '.db-tab-select'], ['pressed a sidebar row', '.db-list-item .list-item-select']]) {
            await pressAsMarkComes(text, page.locator(list).filter({ hasText: 'secondary.sqlite' }));
            await page.waitForFunction(() => document.querySelector('#gridContainer')?.textContent.includes('Second database'));
            await primaryTab.locator('.db-tab-select').click();
            await page.waitForFunction(text => document.querySelector('.data-row[data-rowid="1"] .data-cell[data-colidx="1"]')?.textContent.includes(text), text);
        }
        await pressAsMarkComes('Alice edited', primaryTab.locator('.db-tab-close'));
        const prompt = page.locator('#destructiveConfirmModal');
        await prompt.waitFor({ state: 'visible' });
        assert.match(await prompt.innerText(), /primary.sqlite.*unsaved/s);
        await prompt.getByRole('button', { name: 'Cancel', exact: true }).click();
        await saveDb();
        assert.equal(sqlite(primaryDb, 'SELECT name FROM people WHERE id=1;'), 'Alice edited');
    });
    await step('dirty database close prompts in-page, cancellation preserves edits, confirmation closes only its tab', async () => {
        await page.locator('.db-tab-select').filter({ hasText: 'secondary.sqlite' }).click();
        await table('people');
        await cell(9, 1).dblclick();
        await page.locator('.cell-input').fill('Pending tab close');
        await page.locator('.cell-input').press('Enter');
        await page.waitForFunction(() => document.querySelector('.db-tab-dirty'));
        // An edit, and a Save with a value still in the editor, stay with the database
        // they were made in when another one is opened before they are done: row 1 of
        // people is in both.
        const switchAfter = (act) => page.evaluate((act) => {
            const done = act === 'enter'
                ? document.querySelector('.cell-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
                : window.__QA_MENU__('save-db');
            [...document.querySelectorAll('.db-tab-select')].find(tab => tab.textContent.includes('secondary.sqlite')).click();
            return done;
        }, act);
        for (const act of ['enter', 'save']) {
            await page.locator('.db-tab-select').filter({ hasText: 'primary.sqlite' }).click();
            await page.waitForFunction(() => document.querySelector('#gridContainer')?.textContent.includes('Alice'));
            await cell(1, 1).dblclick();
            await page.locator('.cell-input').fill(`Alice, then ${act}`);
            const written = saves.length;
            await switchAfter(act);
            await page.waitForFunction(() => document.querySelector('#gridContainer')?.textContent.includes('Pending tab close'));
            assert.equal(await cell(1, 1).innerText(), 'Its own row one');
            assert.deepEqual(saves.slice(written).map(save => save.path), act === 'save' ? [primaryDb] : []);
            assert.equal(sqlite(primaryDb, 'SELECT name FROM people WHERE id=1;'), act === 'save' ? 'Alice, then save' : 'Alice edited');
        }
        assert.equal(sqlite(secondaryDb, 'SELECT group_concat(name) FROM people;'), 'Its own row one,Second database');
        await page.keyboard.press('ControlOrMeta+w');
        const prompt = page.locator('#destructiveConfirmModal');
        await prompt.waitFor({ state: 'visible' });
        assert.match(await prompt.innerText(), /secondary.sqlite.*unsaved/s);
        await prompt.getByRole('button', { name: 'Cancel', exact: true }).click();
        assert.equal(await cell(9, 1).innerText(), 'Pending tab close');
        assert.equal(await page.locator('.db-tab-select').count(), 2);
        await page.keyboard.press('ControlOrMeta+w');
        await prompt.getByRole('button', { name: 'Close without saving', exact: true }).click();
        await page.waitForFunction(() => document.querySelectorAll('.db-tab-select').length === 1);
        assert.equal(sqlite(secondaryDb, 'SELECT name FROM people WHERE id=9;'), 'Second database');
        assert.equal(sqlite(primaryDb, 'SELECT name FROM people WHERE id=1;'), 'Alice, then save');
    });
    await step('a file marked read-only opens read-only with the reason, and edits and saves once it is writable', async () => {
        const saveKey = process.platform === 'darwin' ? 'Meta+s' : 'Control+s';
        const reason = 'This database file cannot be written by this process, so it is open read-only.';
        nextPick = readOnlyDb;
        await menu('open-db');
        await table('notes');
        assert.equal(await page.locator('#btnImportData').isDisabled(), true);
        await cell(1, 1).dblclick();
        assert.equal(await page.locator('.cell-input').count(), 0, 'no editor opens on a read-only database');
        const before = saves.length;
        await page.locator('#statusText').click();
        await page.keyboard.press(saveKey);
        await page.waitForFunction(reason => document.querySelector('#statusText')?.textContent === reason, reason);
        await page.screenshot({ path: join(evidence, '08-read-only.png') });
        assert.equal(saves.length, before);
        await chmod(readOnlyDb, 0o644);
        await menu('refresh-db');
        await page.waitForFunction(() => document.querySelector('#btnImportData')?.disabled === false);
        await cell(1, 1).dblclick();
        await page.locator('.cell-input').fill('edited');
        await page.locator('.cell-input').press('Enter');
        await page.waitForFunction(() => document.title.includes('Edited'));
        await saveDb();
        assert.equal(sqlite(readOnlyDb, 'SELECT body FROM notes;'), 'edited');
        await page.keyboard.press('ControlOrMeta+w');
        await page.waitForFunction(() => document.querySelectorAll('.db-tab-select').length <= 1);
    });
    await step('a page works while its rows are counted, and another table opens at once', async () => {
        nextPick = countingDb;
        await menu('open-db');
        await page.waitForFunction(() => document.querySelector('.list-item[data-name="series"][data-type="view"]'));
        const views = page.locator('.section-toggle[data-section="views"]');
        if (await views.getAttribute('aria-expanded') !== 'true') await views.click();
        await page.locator('.list-item[data-name="series"][data-type="view"]').click();
        await page.waitForFunction(() => document.querySelector('#statusText')?.textContent === '5000 records loaded; counting…');
        assert.equal(await page.locator('#pageIndicator').innerText(), '1 / ?');
        // Each request below ends the count, which so never meets this page's query timeout.
        await page.locator('.data-cell[data-colidx="0"]').first().click();
        await page.locator('.data-cell.cell-selected').waitFor();
        await page.locator('#btnNext').click();
        await page.waitForFunction(() => document.querySelector('#pageIndicator')?.textContent === '2 / ?'
            && document.querySelector('#btnLast').disabled
            && document.querySelector('.data-cell[data-colidx="0"]')?.textContent === '5001');
        await table('knob');
        await cell(1, 1).dblclick();
        await page.locator('.cell-input').fill('7001');
        await page.locator('.cell-input').press('Enter');
        await page.waitForFunction(() => document.querySelector('.db-tab-dirty'));
        await page.locator('.list-item[data-name="series"][data-type="view"]').click();
        await page.waitForFunction(() => document.querySelector('#statusText')?.textContent === '7001 records'
            && document.querySelector('#pageIndicator')?.textContent === '1 / 2');
        await saveDb();
        assert.equal(sqlite(countingDb, 'SELECT n FROM knob;'), '7001');
        await page.keyboard.press('ControlOrMeta+w');
        await page.waitForFunction(() => ![...document.querySelectorAll('.db-tab-select')].some(tab => tab.textContent.includes('counting.sqlite')));
    });
    await step('a name of any length or width leaves a confirmation\'s words and buttons in view; an ordinary one reads as 0.4.1 drew it', async () => {
        // What the user sees of a confirmation: each paragraph's text and
        // nodes, the names in boxes, and the app's words or buttons that are
        // out of view (a box scrolls, so the names in one are not counted).
        const look = (modalId) => page.evaluate((modalId) => {
            const overlay = document.getElementById(modalId);
            const body = overlay.querySelector('.modal-body');
            const view = body.getBoundingClientRect();
            const inView = (rect) => rect.top >= Math.max(view.top, 0) - 0.5 && rect.bottom <= Math.min(view.bottom, innerHeight) + 0.5
                && rect.left >= Math.max(view.left, 0) - 0.5 && rect.right <= Math.min(view.right, innerWidth) + 0.5;
            const wordsOutOfView = [];
            const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
            for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                if (node.parentElement.closest('.confirm-names')) continue;
                const range = document.createRange();
                range.selectNodeContents(node);
                if (![...range.getClientRects()].every(inView)) wordsOutOfView.push(node.data.slice(0, 80));
            }
            const buttonsOutOfView = [...overlay.querySelectorAll('.modal-footer button')].filter(button => {
                const rect = button.getBoundingClientRect();
                return rect.top < 0 || rect.left < 0 || rect.bottom > innerHeight || rect.right > innerWidth;
            }).map(button => button.textContent);
            return {
                paragraphs: [...body.children].map(paragraph => ({ text: paragraph.textContent, nodes: [...paragraph.childNodes].map(node => node.nodeName) })),
                boxes: [...body.querySelectorAll('.confirm-names')].map(box => box.textContent),
                lineBoxes: body.querySelectorAll('.confirm-names-line').length,
                wordsOutOfView,
                buttonsOutOfView,
                scrolls: body.scrollHeight - body.clientHeight > 1 || body.scrollWidth - body.clientWidth > 1
            };
        }, modalId);
        // `whileOpen` runs while the column drop's confirmation is open.
        const dropColumn = async (column, shot, whileOpen) => {
            await table('wide');
            const header = await page.$$eval('th[data-column]', (headers, column) => headers.findIndex(th => th.dataset.column === column), column);
            await page.locator('th[data-column] .select-column-icon').nth(header).click();
            await page.locator('#btnDeleteRows').click();
            await page.locator('#deleteModal').waitFor({ state: 'visible' });
            const asked = await look('deleteModal');
            await page.screenshot({ path: join(evidence, `09-${shot}-delete.png`) });
            await page.locator('#btnSubmitDelete').click();
            const prompt = page.locator('#destructiveConfirmModal');
            await prompt.waitFor({ state: 'visible' });
            const confirmed = await look('destructiveConfirmModal');
            await page.screenshot({ path: join(evidence, `09-${shot}-confirm.png`) });
            if (whileOpen) await whileOpen();
            await prompt.locator('.modal-cancel').click();
            await prompt.waitFor({ state: 'hidden' });
            if (await page.locator('#deleteModal').isVisible()) await page.locator('#deleteModal .modal-cancel').click();
            return { asked, confirmed };
        };
        const inView = (shown) => {
            assert.deepEqual(shown.wordsOutOfView, []);
            assert.deepEqual(shown.buttonsOutOfView, []);
            assert.equal(shown.scrolls, false);
        };
        const warning = /^This cannot be undone with .+ — it ends the undo history for this database\.$/;
        // The window resized, or zoomed, to 480x320 (1200x800 at 250%) while
        // the confirmation is open, and back.
        const resized = async (shot, settled) => {
            await page.setViewportSize({ width: 480, height: 320 });
            await page.waitForFunction(settled);
            const narrow = await look('destructiveConfirmModal');
            await page.screenshot({ path: join(evidence, `09-${shot}-480x320.png`) });
            await page.setViewportSize({ width: 800, height: 500 });
            await page.waitForFunction(() => !document.querySelector('#destructiveConfirmModal .confirm-names-line'));
            return { narrow, back: await look('destructiveConfirmModal') };
        };
        const nextFrame = () => new Promise(resolve => requestAnimationFrame(() => setTimeout(() => resolve(true))));
        nextPick = dialogsDb;
        await menu('open-db');
        // The smallest window the app opens.
        await page.setViewportSize({ width: 800, height: 500 });
        try {
            // An ordinary column and index: one text node a paragraph, no box,
            // at 800x500 and at 480x320.
            let ordinaryResized;
            const ordinary = await dropColumn('o', 'ordinary', async () => { ordinaryResized = await resized('ordinary', nextFrame); });
            assert.deepEqual(ordinaryResized.narrow.paragraphs, ordinary.confirmed.paragraphs);
            assert.deepEqual(ordinaryResized.back.paragraphs, ordinary.confirmed.paragraphs);
            assert.deepEqual(ordinary.asked.paragraphs, [{
                text: 'Are you sure you want to delete 1 column (o)? This will permanently remove the column and its data.', nodes: ['#text']
            }]);
            assert.deepEqual(ordinary.confirmed.paragraphs.slice(0, 2), [
                { text: 'Drop column o from "wide"?', nodes: ['#text'] },
                { text: 'These indexes depend on it and will be dropped first: idx_wide_o.', nodes: ['#text'] }
            ]);
            assert.match(ordinary.confirmed.paragraphs[2].text, warning);
            assert.deepEqual(ordinary.confirmed.paragraphs[2].nodes, ['#text']);
            for (const shown of [ordinary.asked, ordinary.confirmed, ordinaryResized.narrow, ordinaryResized.back]) {
                assert.deepEqual(shown.boxes, []);
                inView(shown);
            }
            // Sixty of the widest glyph's names: every one listed, in a box.
            const wide = await dropColumn('w', 'wide-indexes');
            const listed = wide.confirmed.paragraphs[1].text;
            assert.ok(listed.startsWith('These indexes depend on it and will be dropped first: ') && listed.endsWith('.'), listed.slice(0, 80));
            const names = listed.slice('These indexes depend on it and will be dropped first: '.length, -1);
            assert.deepEqual(names.split(', ').sort(), [...wideIndexes].sort());
            assert.deepEqual(wide.confirmed.boxes, [names]);
            assert.match(wide.confirmed.paragraphs[2].text, warning);
            inView(wide.confirmed);
            // A column named in 3,000 characters, with two hundred indexes:
            // shown whole, in boxes; at 480x320, in boxes one line high.
            let longResized;
            const long = await dropColumn(longColumn, 'long-column', async () => {
                longResized = await resized('long-column', () => document.querySelector('#destructiveConfirmModal .confirm-names-line'));
            });
            assert.equal(long.asked.paragraphs[0].text,
                `Are you sure you want to delete 1 column (${longColumn})? This will permanently remove the column and its data.`);
            assert.deepEqual(long.asked.boxes, [longColumn]);
            const longParagraphs = [
                `Drop column ${longColumn} from "wide"?`,
                `These indexes depend on it and will be dropped first: ${longIndexes.join(', ')}.`
            ];
            for (const shown of [long.confirmed, longResized.narrow, longResized.back]) {
                assert.deepEqual(shown.paragraphs.slice(0, 2).map(paragraph => paragraph.text), longParagraphs);
                assert.match(shown.paragraphs[2].text, warning);
                assert.deepEqual(shown.boxes, [longColumn, longIndexes.join(', ')]);
                inView(shown);
            }
            assert.equal(long.confirmed.lineBoxes, 0);
            assert.equal(longResized.narrow.lineBoxes, 2);
            assert.equal(longResized.back.lineBoxes, 0);
            inView(long.asked);
        } finally {
            await page.setViewportSize({ width: 1440, height: 1000 });
        }
    });
    // As the shell delivers them: held until viewerReady, then one event a
    // file, before that call's answer.
    async function launch(paths, locked = false) {
        const launched = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
        launched.setDefaultTimeout(15_000);
        launched.on('pageerror', error => errors.push(error.stack ?? error.message));
        await launched.exposeFunction('__qaRead', async path => {
            if (!allowed.has(path)) throw new Error(`No such file: ${path}`);
            return (await readFile(path)).toString('base64');
        });
        await launched.addInitScript(([held, locked]) => {
            const seen = window.__QA_LAUNCH__ = { opens: 0, titles: [], locked, readable: true };
            let openFile;
            let menuHandler;
            window.__SQLITE_DESKTOP__ = {
                pickDatabase: async () => null,
                readDatabaseBytes: async path => { seen.opens++; if (!seen.readable) throw new Error(`Cannot read ${path}`); return Uint8Array.from(atob(await window.__qaRead(path)), char => char.charCodeAt(0)); },
                databaseWritable: async () => true,
                loadSettings: async () => ({}),
                saveSettings: async () => {},
                onMenu: handler => { menuHandler = handler; },
                onOpenFile: handler => { openFile = handler; },
                setTitle: async title => { seen.titles.push(title); },
                opensWaiting: async () => held.length > 0,
                viewerReady: async () => { for (const path of held.splice(0)) openFile(path); }
            };
            // A native engine that finds every file locked by another program, as native-sidecar-lane.mjs has its answer.
            // Once seen.locked is false it serves the file: a worker of this page behind the native route's JSON.
            const engines = new Map();
            const serve = async (dbId, { content }) => {
                // What a step has the engine say by hand, once for each answer listed.
                const said = seen.says?.[content.targetMethod]?.shift();
                if (said) return JSON.stringify({ channel: 'rpc', content: { kind: 'response', messageId: content.messageId, ...said } });
                if (content.targetMethod === 'initializeDatabase') {
                    const { path, ...config } = content.payload[1];
                    content.payload[1] = { ...config, content: Uint8Array.from(atob(await window.__qaRead(path)), char => char.charCodeAt(0)) };
                    if (!engines.has(dbId)) engines.set(dbId, new Worker('worker.js'));
                }
                const engine = engines.get(dbId);
                const answer = await new Promise(resolve => {
                    const heard = ({ data }) => {
                        if (data?.content?.messageId !== content.messageId) return;
                        engine.removeEventListener('message', heard);
                        resolve(data);
                    };
                    engine.addEventListener('message', heard);
                    engine.postMessage({ channel: 'rpc', content });
                });
                return JSON.stringify(answer, (key, value) => (value instanceof Uint8Array
                    ? { __type: 'Uint8Array', base64: btoa(String.fromCharCode(...value)) } : value));
            };
            if (locked) Object.assign(window.__SQLITE_DESKTOP__, {
                nativeAvailable: async () => true,
                nativeOpen: async path => ({ dbId: `native:${path}`, boundPath: path }),
                nativeRpc: async (dbId, text) => (seen.locked && JSON.parse(text).content.targetMethod === 'initializeDatabase'
                    ? JSON.stringify({ channel: 'rpc', content: {
                        kind: 'response', messageId: JSON.parse(text).content.messageId, success: false,
                        errorMessage: 'database is locked', error: { code: 'ERR_NATIVE_DATABASE_LOCKED' }
                    } }) : serve(dbId, JSON.parse(text))),
                nativeClose: async dbId => { engines.get(dbId)?.terminate(); engines.delete(dbId); }
            });
            window.__QA_MENU__ = id => menuHandler(id);
        }, [paths, locked]);
        await launched.goto(`${baseUrl}/viewer.html`);
        return launched;
    }
    await step('a launch opens the files the shell held, with the empty database only when none of them opens', async () => {
        const status = shown => shown.locator('#statusText').innerText();
        const seen = shown => shown.evaluate(() => window.__QA_LAUNCH__);
        const tabs = shown => shown.locator('.db-tab-name').allTextContents().then(names => names.sort());

        const one = await launch([secondaryDb]);
        await one.locator('.list-item[data-name="people"]').waitFor();
        await one.locator('.list-item[data-name="people"] .list-item-select').click();
        await one.waitForFunction(() => document.querySelector('#gridContainer')?.textContent.includes('Second database'));
        const { opens, titles } = await seen(one);
        assert.equal(opens, 1);
        assert.equal(titles.at(-1), 'secondary.sqlite — SQLite Explorer');
        assert.ok(!titles.some(title => title.startsWith('untitled.db')), 'the empty database was never there');
        assert.deepEqual(await tabs(one), ['secondary.sqlite']);
        await one.close();

        const none = await launch(['/nowhere/missing.db']);
        await none.waitForFunction(() => document.querySelector('#statusText')?.textContent.startsWith('Could not open missing.db: '));
        assert.match(await status(none), /No such file: \/nowhere\/missing\.db/);
        assert.match(await none.locator('#gridContainer').innerText(), /Select a table/);
        assert.equal((await seen(none)).titles.at(-1), 'untitled.db — SQLite Explorer');
        // The empty database works as in a window that started with it.
        await none.evaluate(() => { window.__QA_MENU__('sql-console'); window.__QA_MENU__('sql-console'); window.__QA_MENU__('sql-console'); });
        await none.locator('.cm-content').fill('CREATE TABLE made_here(id INTEGER PRIMARY KEY)');
        assert.equal(await none.locator('.cm-content').count(), 1, 'one console, however often it was asked for');
        await none.locator('.sql-console-run').click();
        await none.locator('.list-item[data-name="made_here"]').waitFor();
        await none.close();

        const several = await launch(['/nowhere/missing.db', dialogsDb, secondaryDb]);
        await several.waitForFunction(() => document.querySelectorAll('.db-tab-select').length === 2);
        await several.waitForFunction(() => window.__QA_LAUNCH__.titles.at(-1) === 'secondary.sqlite — SQLite Explorer');
        assert.equal((await seen(several)).opens, 3, 'each file once');
        assert.deepEqual(await tabs(several), ['dialogs.sqlite', 'secondary.sqlite']);
        await several.close();

        // What a full window has no room for is named in a message that stays.
        const many = Array.from({ length: 18 }, (_, at) => join(evidence, `full-${at + 1}.sqlite`));
        for (const path of many) { await copyFile(secondaryDb, path); allowed.add(path); }
        const full = await launch(many);
        await full.locator('#noticeModal:not(.hidden)').waitFor();
        assert.equal((await tabs(full)).length, 16);
        assert.equal(await full.locator('#noticeModalTitle').innerText(), 'Could not open');
        assert.deepEqual(await full.locator('#noticeModalBody p').allTextContents(), [
            'These files were not opened, because 16 databases are already open in this window: full-17.sqlite, full-18.sqlite',
            'Close one first, or choose File > Open in New Window and open them there.'
        ]);
        await full.screenshot({ path: join(evidence, '09-window-full.png') });
        await full.keyboard.press('Escape');
        await full.locator('#noticeModal').waitFor({ state: 'hidden' });
        assert.match(await status(full), /Could not open full-17\.sqlite: .* Could not open full-18\.sqlite: /);
        await full.close();

        // Each database another program has locked says once that it is a copy, and says it where it can be read.
        const copies = await launch([dialogsDb, secondaryDb], true);
        const copy = 'Another program has this database locked. This copy may hold its unfinished changes. Close that program, then use File > Refresh From Disk.';
        const toldCopy = () => copies.waitForFunction(copy => document.querySelector('#statusText')?.textContent === copy, copy);
        await copies.waitForFunction(() => window.__QA_LAUNCH__.titles.at(-1) === 'secondary.sqlite — SQLite Explorer');
        await toldCopy();
        assert.equal(await copies.locator('#engineBadge').innerText(), 'WASM');
        await copies.screenshot({ path: join(evidence, '09-locked-copy.png') });
        await copies.locator('.list-item[data-name="people"]').click();
        await copies.waitForFunction(() => document.querySelectorAll('.data-row').length === 2);
        const counted = await status(copies);
        assert.notEqual(counted, copy);
        await copies.locator('.db-tab-select', { hasText: 'dialogs.sqlite' }).click();
        await toldCopy();
        await copies.locator('.db-tab-select', { hasText: 'secondary.sqlite' }).click();
        await copies.waitForFunction(counted => document.querySelector('#statusText')?.textContent === counted, counted);
        // Refresh From Disk while it is still locked: a new copy, which says so again.
        const set = change => copies.evaluate(change => Object.assign(window.__QA_LAUNCH__, change), change);
        const shows = (badge, rows) => copies.waitForFunction(([badge, rows]) => document.querySelector('#engineBadge').textContent === badge
            && document.querySelectorAll('.data-row').length === rows, [badge, rows]);
        await copies.evaluate(() => window.__QA_MENU__('refresh-db'));
        await toldCopy();
        await shows('wasm', 2);
        assert.equal((await seen(copies)).opens, 3);
        // The lock gone, the tab is on the native engine, and nothing says copy any more.
        await set({ locked: false });
        await copies.evaluate(() => window.__QA_MENU__('refresh-db'));
        await shows('native', 2);
        await copies.waitForFunction(counted => document.querySelector('#statusText')?.textContent === counted, counted);
        assert.equal((await seen(copies)).opens, 3, 'the page read no copy');
        // Locked again under the live database: the tab stays, as the copy that says so.
        await set({ locked: true });
        await copies.locator('#btnReload').click();
        await toldCopy();
        await shows('wasm', 2);
        await set({ locked: false });
        await copies.locator('#btnReload').click();
        await shows('native', 2);
        await copies.waitForFunction(() => document.querySelector('#statusText')?.textContent === 'Reloaded');
        // And where the file cannot be read for a copy either, it stays with the reason and the way out.
        await set({ locked: true, readable: false });
        await copies.evaluate(() => window.__QA_MENU__('refresh-db'));
        await copies.waitForFunction(() => document.querySelector('#statusText')?.textContent.startsWith('Refresh failed: Cannot read '));
        assert.match(await copies.locator('#gridContainer').innerText(),
            /Another program has this database locked, so it could not be read again\. Close that program, then use Reload Database\./);
        await copies.screenshot({ path: join(evidence, '09-locked-reload.png') });
        await set({ locked: false, readable: true });
        await copies.locator('#btnReloadDatabase').click();
        await shows('native', 2);
        assert.deepEqual(await tabs(copies), ['dialogs.sqlite', 'secondary.sqlite']);
        assert.equal((await seen(copies)).titles.at(-1), 'secondary.sqlite — SQLite Explorer');
        await copies.close();

        // Beside a file that did not open, before it or after, the one line says both.
        for (const paths of [['/nowhere/missing.db', secondaryDb], [secondaryDb, '/nowhere/missing.db']]) {
            const both = await launch(paths, true);
            await both.waitForFunction(copy => /^Could not open missing\.db: /.test(document.querySelector('#statusText')?.textContent)
                && document.querySelector('#statusText').textContent.endsWith(` ${copy}`), copy);
            await both.close();
        }
    });
    await step('unsaved changes that SQLite took back: a line says while they are kept, and a message when only a part is back', async () => {
        // The WebAssembly engine behind this page's native route has no session to lose. The loss and what the restore
        // answers are made by hand, so this is the page's part; the native lane has the real ones.
        const shown = await launch([secondaryDb], true);
        const set = change => shown.evaluate(change => Object.assign(window.__QA_LAUNCH__, change), change);
        const title = () => shown.evaluate(() => window.__QA_LAUNCH__.titles.at(-1));
        const notice = shown.locator('#unsavedNotice');
        await shown.waitForFunction(() => window.__QA_LAUNCH__.titles.at(-1) === 'secondary.sqlite — SQLite Explorer');
        await set({ locked: false });
        await shown.evaluate(() => window.__QA_MENU__('refresh-db'));
        await shown.waitForFunction(() => document.querySelector('#engineBadge').textContent === 'native');
        await shown.locator('.list-item[data-name="people"] .list-item-select').click();
        const name = shown.locator('.data-row[data-rowid="1"] .data-cell[data-colidx="1"]');
        await name.dblclick();
        await shown.locator('.cell-input').fill('not saved');
        await shown.locator('.cell-input').press('Enter');
        await shown.waitForFunction(() => /Edited/.test(window.__QA_LAUNCH__.titles.at(-1)));
        const loses = async (count, answer) => {
            await set({ says: {
                fetchTableData: [{ success: false, errorMessage: 'disk I/O error (SQLITE_IOERR)', sessionsLost: count }],
                restoreUnsavedChanges: [{ success: true, data: answer }]
            } });
            // A read of the page: the rows in another order. As an event, since a load of the page that is still out can
            // be the read that fails, and its message is then in the way of a mouse.
            await shown.locator('.header-cell[data-column="name"] .header-sort-button').dispatchEvent('click');
        };
        const back = { state: 'restored', restored: 1, of: 1, own: 0, stoppedBy: null, applied: [1], redoable: [], others: 0, open: true };

        await loses(1, { state: 'refused', code: 'conflict', message: 'changed', of: 1, own: 0, open: false });
        await notice.waitFor();
        assert.equal(await notice.locator('span').innerText(), 'The unsaved changes to secondary.sqlite are not in what is shown. They are kept: '
            + 'another program has changed the same data in the file. Choose Try again or Discard changes below the table.');
        assert.deepEqual(await notice.locator('button').allInnerTexts(), ['Try again', 'Discard changes']);
        assert.match(await title(), /Edited/);
        const checkChoices = async () => {
            const [retry, discard] = await notice.locator('button').evaluateAll(buttons => buttons.map(button => {
                const { top, bottom, left, right } = button.getBoundingClientRect();
                return { top, bottom, left, right };
            }));
            assert.equal(retry.top, discard.top, 'the two choices stay together when the message wraps');
            assert.ok(retry.right <= discard.left && discard.right <= shown.viewportSize().width && discard.bottom <= shown.viewportSize().height);
        };
        await checkChoices();
        await shown.screenshot({ path: join(evidence, '10-changes-kept.png') });
        const size = shown.viewportSize();
        await shown.setViewportSize({ width: 800, height: 500 });
        await checkChoices();
        await shown.screenshot({ path: join(evidence, '10-changes-kept-small.png') });
        await shown.setViewportSize(size);
        await set({ says: { restoreUnsavedChanges: [{ success: true, data: back }] } });
        // The page loads the table again at the same time, whose own line may follow at once.
        await shown.evaluate(() => {
            const line = document.querySelector('#statusText');
            window.__QA_LAUNCH__.lines = [];
            new MutationObserver(() => window.__QA_LAUNCH__.lines.push(line.textContent)).observe(line, { childList: true, characterData: true, subtree: true });
        });
        await notice.locator('button', { hasText: 'Try again' }).click();
        await notice.waitFor({ state: 'hidden' });
        await shown.waitForFunction(() => window.__QA_LAUNCH__.lines.includes('The unsaved changes to secondary.sqlite are back. They are still unsaved.'));
        assert.match(await title(), /Edited/);
        await shown.waitForFunction(() => document.querySelector('.data-row[data-rowid="1"] .data-cell[data-colidx="1"]')?.textContent === 'not saved');

        await loses(2, { ...back, of: 3, stoppedBy: 'console' });
        await shown.locator('#noticeModal:not(.hidden)').waitFor();
        assert.equal(await shown.locator('#noticeModalTitle').innerText(), 'Some unsaved changes lost');
        assert.deepEqual(await shown.locator('#noticeModalBody p').allTextContents(), [
            'After an error, only the first of 3 unsaved changes to "secondary.sqlite" could be put back. It is still unsaved.',
            'The next one was a statement run in the SQL console, which cannot be put back. It and everything after it are lost.',
            'The table and the undo history show what is left.'
        ]);
        assert.match(await title(), /Edited/);
        await shown.screenshot({ path: join(evidence, '10-changes-partly-back.png') });
        await shown.close();
    });
    await writeFile(join(evidence, 'results.json'), JSON.stringify({ viewerDir, artifacts, saves, errors }, null, 2));
    console.log(`Evidence: ${evidence}`);
} catch (error) {
    await page?.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
    await writeFile(join(evidence, 'failure.json'), JSON.stringify({ error: String(error), stack: error.stack, errors, saves }, null, 2));
    console.error(`FAIL. Evidence: ${evidence}`);
    if (errors.length) console.error('Browser errors:', errors);
    throw error;
} finally {
    await browser?.close();
    await new Promise(resolveClose => server.close(resolveClose));
}
