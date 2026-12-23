import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isMenuKey, modLabel, saveHint } from '../../core/ui/modules/platform.js';

test('modifier copy per platform', () => {
  assert.equal(modLabel('S', true), '⌘S');
  assert.equal(modLabel('S', false), 'Ctrl+S');
  assert.equal(saveHint(true), '⌘S to save');
  assert.equal(saveHint(false), 'Ctrl+S to save');
});

test('a menu key is the platform\'s own modifier with that letter and nothing else held', () => {
  const press = (key: string, held: Partial<Record<'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey', boolean>>) =>
    ({ key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...held });
  assert.equal(isMenuKey(press('s', { metaKey: true }), 's', true), true);
  assert.equal(isMenuKey(press('s', { ctrlKey: true }), 's', false), true);
  // Caps Lock.
  assert.equal(isMenuKey(press('S', { ctrlKey: true }), 's', false), true);
  // macOS text fields have Ctrl keys of their own (Ctrl+O opens a line).
  assert.equal(isMenuKey(press('o', { ctrlKey: true }), 'o', true), false);
  assert.equal(isMenuKey(press('s', { metaKey: true }), 's', false), false);
  // AltGr is Ctrl+Alt on Windows, and types.
  assert.equal(isMenuKey(press('s', { ctrlKey: true, altKey: true }), 's', false), false);
  assert.equal(isMenuKey(press('s', { ctrlKey: true, shiftKey: true }), 's', false), false);
  assert.equal(isMenuKey(press('o', { ctrlKey: true }), 's', false), false);
  assert.equal(isMenuKey(press('s', {}), 's', false), false);
});
