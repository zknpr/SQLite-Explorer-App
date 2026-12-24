/**
 * The footer's line for a change Auto-Commit could not save
 * (core/ui/modules/unsaved-notice.js) and where the page keeps it.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { installFakeDom, uninstallFakeDom } from './helpers/fake-dom';

const modulePath = '../../core/ui/modules/unsaved-notice.js';
const uiModulePath = '../../core/ui/modules/ui.js';
const dom = installFakeDom();
let notice: any;
let updateStatus: (message: string) => void;
let element: any;

before(async () => {
  notice = await import(modulePath);
  ({ updateStatus } = await import(uiModulePath));
  for (const id of ['unsavedNotice', 'statusText']) {
    const span = dom.createElement('div');
    span.id = id;
    dom.body.appendChild(span);
  }
  element = dom.getElementById('unsavedNotice');
});
after(uninstallFakeDom);
beforeEach(() => { notice.syncChangeNotSaved([]); });

const list = (...open: Array<[string, boolean, boolean]>) => open.map(([dbId, isDirty, isActive]) => ({ dbId, isDirty, isActive }));
const refused = (dbId: string, name: string) => notice.showChangeNotSaved({ dbId, name, reason: 'The database is locked by another program.' });
const line = (name: string) => `Auto-Commit could not save to ${name}: The database is locked by another program. The change is kept as unsaved.`;

test('the line stays past the change\'s own status text, until that database has nothing unsaved', () => {
  notice.syncChangeNotSaved(list(['a', false, true]));
  refused('a', 'a.db');
  notice.syncChangeNotSaved(list(['a', true, true]));
  updateStatus('Row inserted');
  assert.deepEqual([element.textContent, element.hidden], [line('a.db'), false]);
  notice.syncChangeNotSaved(list(['a', false, true]));
  assert.deepEqual([element.textContent, element.hidden], ['', true]);
});

test('with several databases the line is about the one in front, else it names the other one', () => {
  refused('a', 'a.db');
  refused('b', 'b.db');
  notice.syncChangeNotSaved(list(['a', true, true], ['b', true, false], ['c', false, false]));
  assert.equal(element.textContent, line('a.db'));
  notice.syncChangeNotSaved(list(['a', true, false], ['b', true, true], ['c', false, false]));
  assert.equal(element.textContent, line('b.db'));
  notice.syncChangeNotSaved(list(['a', true, false], ['c', false, true]));
  assert.equal(element.textContent, line('a.db'), 'b.db is closed');
  notice.syncChangeNotSaved(list(['c', false, true]));
  assert.equal(element.hidden, true);
});

test('the page hands the host\'s notice and its databases to the line, which the template holds hidden', () => {
  const read = (name: string) => readFileSync(path.resolve(process.cwd(), 'core/ui', name), 'utf8');
  assert.match(read('viewer.template.html'), /<div id="unsavedNotice" class="unsaved-notice" role="alert" hidden><\/div>/);
  const viewer = read('desktop-viewer.js');
  assert.match(viewer, /changeNotSaved\(notice\) \{ showChangeNotSaved\(notice\); \}/);
  assert.match(viewer, /async databasesChanged\(list\) \{\s*renderDatabaseTabs\(list\);\s*syncChangeNotSaved\(list\);/);
});
