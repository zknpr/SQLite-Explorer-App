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
const modalsModulePath = '../../core/ui/modules/modals.js';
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

test('a Save that waits for another program has a line that can cancel it, and says how it ended', () => {
  const cancelled: string[] = [];
  notice.onCancelSave((dbId: string) => { cancelled.push(dbId); });
  notice.syncChangeNotSaved(list(['a', true, true], ['b', true, false]));
  const progress = (dbId: string, state: string, reason?: string) => notice.showSaveProgress({ dbId, name: dbId + '.db', state, reason });
  const status = () => dom.getElementById('statusText')!.textContent;
  progress('a', 'waiting');
  const [text, button] = element.children;
  assert.equal(text.textContent, 'Waiting to save a.db: another program is using it. It is saved as soon as that program is done.');
  assert.deepEqual([button.tagName, button.textContent, element.hidden, element.className], ['BUTTON', 'Cancel Save', false, 'unsaved-notice waiting']);
  progress('a', 'waiting');
  assert.equal(element.children[1], button, 'told again, it is left alone');
  dom.dispatchClick(button);
  assert.deepEqual(cancelled, ['a']);
  progress('a', 'cancelled');
  assert.deepEqual([element.hidden, element.children.length, element.className], [true, 0, 'unsaved-notice']);
  assert.equal(status(), 'Save cancelled. Save or undo to unlock a.db for other programs.');
  progress('a', 'waiting');
  progress('a', 'changed');
  assert.deepEqual([element.textContent, element.children.length],
    ['a.db is not saved: it was changed while the Save waited for another program. Save again to write everything: other programs cannot read it until then.', 0]);
  progress('b', 'waiting');
  assert.match(element.textContent, /^a\.db is not saved/, 'the line is about the database in front');
  progress('b', 'saved');
  assert.equal(status(), 'Saved b.db');
  progress('a', 'failed', 'disk I/O error');
  assert.deepEqual([status(), element.hidden], ['a.db could not be saved: disk I/O error', true]);
  // A waiting Save can have nothing unsaved to write, only a transaction to end; its line goes with its database.
  progress('a', 'waiting');
  notice.syncChangeNotSaved(list(['a', false, true], ['b', true, false]));
  assert.equal(element.className, 'unsaved-notice waiting');
  notice.syncChangeNotSaved(list(['b', true, true]));
  assert.equal(element.hidden, true);
  notice.syncChangeNotSaved(list(['a', true, true], ['b', true, false]));
  progress('a', 'waiting');
  progress('a', 'ended');
  assert.deepEqual([status(), element.hidden], ['a.db could not be saved: disk I/O error', true]);
});

test('unsaved changes that are kept but not in the database have a line, with choices where nothing ends it by itself', async () => {
  const asked: string[] = [];
  let back = false;
  notice.onHeldChanges({ tryAgain: async (dbId: string) => { asked.push('again ' + dbId); return back; }, discard: async (dbId: string) => { asked.push('discard ' + dbId); } });
  notice.syncChangeNotSaved(list(['a', true, true]));
  const held = (text: string, choices: boolean) => notice.showChangesHeld({ dbId: 'a', name: 'a.db', held: true, text, choices });
  const status = () => dom.getElementById('statusText')!.textContent;
  held('The file cannot be read.', false);
  assert.deepEqual([element.textContent, element.hidden, element.children.length, element.className], ['The file cannot be read.', false, 0, 'unsaved-notice']);
  held('Another program changed it.', true);
  const [text, again, discard] = element.children;
  assert.deepEqual([text.textContent, again.textContent, discard.textContent], ['Another program changed it.', 'Try again', 'Discard changes']);
  // How a Save ended that was out then does not take the line away.
  notice.showSaveProgress({ dbId: 'a', name: 'a.db', state: 'failed', reason: 'disk I/O error' });
  notice.syncChangeNotSaved(list(['a', true, true]));
  assert.equal(element.children[1], again);
  dom.dispatchClick(again);
  await Promise.resolve();
  assert.equal(status(), 'Not possible yet');
  back = true;
  dom.dispatchClick(discard);
  assert.deepEqual(asked, ['again a', 'discard a']);
  notice.showChangesHeld({ dbId: 'a', name: 'a.db', held: false, back: true });
  assert.deepEqual([element.hidden, element.children.length, status()], [true, 0, 'The unsaved changes to a.db are back. They are still unsaved.']);
});

test('a waiting Save that an error ended says to save again', () => {
  notice.syncChangeNotSaved(list(['a', true, true]));
  notice.showSaveProgress({ dbId: 'a', name: 'a.db', state: 'waiting' });
  notice.showSaveProgress({ dbId: 'a', name: 'a.db', state: 'stopped' });
  assert.deepEqual([element.textContent, element.children.length],
    ['a.db is not saved: an error ended the wait for the other program. Your changes are still there. Save again.', 0]);
});

test('unsaved changes SQLite took back are named in a message that stays', async () => {
  (await import(modalsModulePath)).initModals();
  const dialog = dom.createElement('div');
  dialog.id = 'noticeModal';
  dialog.className = 'modal-overlay hidden';
  for (const [tag, id, className] of [['span', 'noticeModalTitle', 'modal-title'], ['div', 'noticeModalBody', 'modal-body'],
    ['button', '', 'btn-secondary modal-cancel']]) {
    const part = dom.createElement(tag);
    part.id = id;
    part.className = className;
    if (tag === 'button') part.dataset.modal = 'noticeModal';
    dialog.appendChild(part);
  }
  dom.body.appendChild(dialog);
  const text = (node: any): string => node.textContent + node.children.map(text).join('');
  const told = async (loss: object, show = notice.showChangesLost) => {
    void show(loss);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(dialog.classList.contains('hidden'), false);
    const said = [text(dialog.children[0]), ...dialog.children[1].children.map(text)];
    dom.dispatchClick(dialog.children[2]);
    return said;
  };
  assert.deepEqual(await told({ dbId: 'a', name: 'a.db', reason: 'disk I/O error' }), [
    'Unsaved changes lost',
    'The unsaved changes to "a.db" are lost. After an error, SQLite took back everything since the last Save:',
    'disk I/O error',
    'The file holds what was last saved. The undo history was cleared.'
  ]);
  assert.equal((await told({ dbId: 'a', name: 'a.db' }))[1],
    'The unsaved changes to "a.db" are lost. After an error, SQLite took back everything since the last Save.');
  assert.deepEqual(await told({ dbId: 'a', name: 'a.db', restored: 2, of: 5, stoppedBy: 'console' }, notice.showChangesPartlyBack), [
    'Some unsaved changes lost',
    'After an error, only the first 2 of 5 unsaved changes to "a.db" could be put back. They are still unsaved.',
    'The next one was a statement run in the SQL console, which cannot be put back. It and everything after it are lost.',
    'The table and the undo history show what is left.'
  ]);
  const [, one, why] = await told({ dbId: 'a', name: 'a.db', restored: 1, of: 2, stoppedBy: null }, notice.showChangesPartlyBack);
  assert.deepEqual([one, why], ['After an error, only the first of 2 unsaved changes to "a.db" could be put back. It is still unsaved.',
    'The next one could not be kept a second time. It and everything after it are lost.']);
});

test('the page hands the host\'s notice and its databases to the line, which the template holds hidden', () => {
  const read = (name: string) => readFileSync(path.resolve(process.cwd(), 'core/ui', name), 'utf8');
  assert.match(read('viewer.template.html'), /<div id="unsavedNotice" class="unsaved-notice" role="alert" hidden><\/div>/);
  const viewer = read('desktop-viewer.js');
  assert.match(viewer, /changeNotSaved\(notice\) \{ showChangeNotSaved\(notice\); \}/);
  assert.match(viewer, /changesLost\(notice\) \{ void showChangesLost\(notice\); \}/);
  assert.match(viewer, /changesPartlyBack\(notice\) \{ void showChangesPartlyBack\(notice\); \}/);
  assert.match(viewer, /changesHeld\(notice\) \{ showChangesHeld\(notice\); \}/);
  assert.match(viewer, /onHeldChanges\(\{ tryAgain: host\.tryHeldChanges, discard: host\.discardHeldChanges \}\);/);
  assert.match(viewer, /saveProgress\(progress\) \{ showSaveProgress\(progress\); \}/);
  assert.match(viewer, /onCancelSave\(host\.cancelSave\);/);
  // Asked before an open cell is stored: what is lost while that runs refuses the Save.
  assert.match(viewer, /const asked = host\.saveAsked\(database\);\s*try \{\s*if \(await finishCellEdit\(\)\) reportSave\(await host\.saveToDisk\(database,[^;]*\{ waitForLock: true, asked \}\)\);/);
  assert.match(viewer, /async databasesChanged\(list\) \{\s*renderDatabaseTabs\(list\);\s*syncChangeNotSaved\(list\);/);
});
