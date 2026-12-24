import { afterEach, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initDesktopApi, backendApi, getVsCodeState, saveVsCodeState, getRpcTimeoutMs } from '../../core/ui/modules/desktop-api.js';
import { DEFAULT_MAX_CELL_EDIT_BYTES } from '../../src/core/cell-edit-policy';
import { encodeFrameValue, decodeFrameValue } from '../../core/native/frame-codec.js';
import { FakeElement, installFakeDom } from './helpers/fake-dom';
import { modLabel } from '../../core/ui/modules/platform.js';

// The destructive-operation prompts render into the page (see
// destructive_confirm_dialog.test.ts for why `window.confirm` cannot be used
// on the desktop), so these tests need a document to render into.
const dom = installFakeDom();
const modalsModulePath = '../../core/ui/modules/modals.js';
const rpcConstantsPath = '../../core/ui/modules/rpc-constants.js';

before(async () => {
  const modals = await import(modalsModulePath);
  modals.initModals();
});

// A test that fails while its confirmation is open must not leave it open for
// the next one, which would then be refused as a second confirmation.
afterEach(() => {
  const overlay = dom.getElementById('destructiveConfirmModal');
  const cancel = overlay && [...overlay.walk()].find(node => node.className.includes('modal-cancel'));
  if (overlay && cancel && !overlay.classList.contains('hidden')) dom.dispatchClick(cancel);
});

/** Settle every pending microtask so an in-flight RPC chain reaches its prompt. */
const flush = () => new Promise(resolve => setImmediate(resolve));

async function presentedConfirmation(): Promise<string> {
  await flush();
  const overlay = dom.getElementById('destructiveConfirmModal');
  assert.ok(
    overlay && !overlay.classList.contains('hidden'),
    'the operation ran without ever presenting its confirmation'
  );
  const body = [...overlay.walk()].find(node => node.className.includes('modal-body'));
  assert.ok(body, 'the confirmation has no body');
  return body.children.map(renderedText).join('\n');
}

/** A rendered node's text with its children's (the fake DOM keeps them apart). */
function renderedText(node: FakeElement): string {
  return node.textContent + node.children.map(renderedText).join('');
}

interface Shape { tag: string; className: string; attributes: Record<string, string>; text: string; children: Shape[] }

function shape(node: FakeElement): Shape {
  return {
    tag: node.tagName,
    className: node.className,
    attributes: { ...node.attributes },
    text: node.textContent,
    children: node.children.map(shape)
  };
}

/** The open confirmation's paragraphs, as the page holds them. */
async function presentedShape(): Promise<Shape[]> {
  await presentedConfirmation();
  const overlay = dom.getElementById('destructiveConfirmModal')!;
  const body = [...overlay.walk()].find(node => node.className.includes('modal-body'))!;
  return body.children.map(shape);
}

/** A paragraph as the app has always rendered one: a `p` holding one text node. */
const plain = (text: string): Shape => ({ tag: 'P', className: '', attributes: {}, text, children: [] });

function answerConfirmation(approve: boolean): void {
  const overlay = dom.getElementById('destructiveConfirmModal');
  assert.ok(overlay, 'no confirmation is open');
  const wanted = approve ? 'btn-danger' : 'modal-cancel';
  const target = [...overlay.walk()].find(node => node.className.includes(wanted));
  assert.ok(target, `the confirmation has no ${wanted} control`);
  dom.dispatchClick(target as FakeElement);
}

function fakeHost() {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  return {
    calls,
    invoke: async (method: string, args: unknown[]) => {
      calls.push({ method, args });
      if (method === 'getCellMetadata') return { storageClass: 'text', byteLength: 10 };
      return { ok: true };
    }
  };
}

test('backendApi methods route through host.invoke with the web-api payload shapes', async () => {
  const host = fakeHost();
  initDesktopApi(host as never);
  await backendApi.fetchTableData('users', { limit: 10 });
  assert.deepEqual(host.calls.at(-1), { method: 'fetchTableData', args: ['users', { limit: 10 }] });

  await backendApi.updateCell('users', 1, 'name', 'x', 'y');
  // small cell: metadata checked first, then updateCell with the byte cap appended
  assert.equal(host.calls.at(-2)!.method, 'getCellMetadata');
  const update = host.calls.at(-1)!;
  assert.equal(update.method, 'updateCell');
  assert.equal(update.args.length, 6); // table,rowId,column,value,original,DEFAULT_MAX_CELL_EDIT_BYTES
});

test('an action that takes several requests stays with the database it was started in', async () => {
  const actions: Array<[string, () => Promise<unknown>]> = [
    ['updateCell', () => backendApi.updateCell('people', 1, 'name', 'x', 'y')],
    ['deleteColumns', () => backendApi.deleteColumns('people', ['name'])],
    ['editView', () => backendApi.editView('v', 'SELECT 1', false, 'CREATE VIEW v AS SELECT 2')],
    ['dropView', () => backendApi.dropView('v')]
  ];
  for (const [last, start] of actions) {
    let active = 'db#1';
    const sent: Array<[string, unknown]> = [];
    initDesktopApi({
      activeDatabaseId: () => active,
      invoke: async (method: string, _args: unknown[], dbId?: string) => {
        sent.push([method, dbId]);
        active = 'db#2';
        if (method === 'getCellMetadata') return { storageClass: 'text', byteLength: 10 };
        if (method === 'findDependentIndexes') return [];
        if (method === 'getViewDefinition') return { sql: 'CREATE VIEW v AS SELECT 2', triggers: [] };
        return 1;
      }
    } as never);
    const action = start();
    if (last === 'deleteColumns' || last === 'dropView') {
      await presentedConfirmation();
      answerConfirmation(true);
    }
    await action;
    assert.equal(sent.at(-1)![0], last);
    assert.deepEqual(sent.map(([, dbId]) => dbId), ['db#1', 'db#1'], last);
  }
});

test('the VS Code view-state seam is inert on the desktop, and writes NOTHING', () => {
  // It used to write persistState()'s snapshot into localStorage that nothing
  // read back (getVsCodeState has exactly one caller, the VS Code entry), so
  // the desktop paid for the write on every interaction and restored nothing.
  // Restoring it would be WRONG rather than merely absent: the desktop keeps N
  // databases behind one `state` object and boots to an empty scratch database,
  // so one global blob would be replayed onto whichever database opened first.
  const store = new Map<string, string>();
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); }
  };
  saveVsCodeState({ selectedTable: 'users' });
  assert.equal(store.size, 0, 'the desktop must not write viewer state to localStorage');
  assert.equal(getVsCodeState(), undefined);
});

test('sendRpcRequest clears its timeout timer once the host invocation settles (no leaked timer)', async () => {
  const host = fakeHost();
  initDesktopApi(host as never);

  // Spy on the real global timer functions rather than faking time: this
  // proves the actual fix mechanism (finally -> clearTimeout(sameId)), not
  // just that *a* clearTimeout happened somewhere. A stale-id bug would
  // still call clearTimeout while leaking the real timer; asserting the
  // cleared id matches the one setTimeout handed back rules that out.
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let capturedTimerId: unknown;
  const clearCalls: unknown[] = [];

  (globalThis as unknown as { setTimeout: (fn: (...args: unknown[]) => void, ms?: number) => unknown }).setTimeout =
    (fn: (...args: unknown[]) => void, ms?: number) => {
      const id = (realSetTimeout as unknown as (fn: (...args: unknown[]) => void, ms?: number) => unknown)(fn, ms);
      capturedTimerId = id;
      return id;
    };
  (globalThis as unknown as { clearTimeout: (id: unknown) => void }).clearTimeout = (id: unknown) => {
    clearCalls.push(id);
    (realClearTimeout as unknown as (id: unknown) => void)(id);
  };

  try {
    const result = await backendApi.ping();
    assert.deepEqual(result, { ok: true });
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }

  assert.equal(clearCalls.length, 1);
  assert.equal(clearCalls[0], capturedTimerId);
});

test('runConsole passes the script and an options object through to the host', async () => {
  const host = fakeHost();
  initDesktopApi(host as never);

  await backendApi.runConsole('SELECT 1');
  assert.deepEqual(host.calls.at(-1), { method: 'runConsole', args: ['SELECT 1', {}] });

  await backendApi.runConsole('SELECT 1', { maxRows: 10 });
  assert.deepEqual(host.calls.at(-1), { method: 'runConsole', args: ['SELECT 1', { maxRows: 10 }] });

  // EXPLAIN's and the parameter field's contract: the console module injects
  // these and the passthrough must not drop or reshape them -- without
  // `explain` a diagnostics click would run the statement for real, and
  // without `params` it would bind NULLs where the user typed values.
  await backendApi.runConsole('SELECT a FROM t WHERE b = ?', { explain: true, params: ['x'] });
  assert.deepEqual(host.calls.at(-1), {
    method: 'runConsole',
    args: ['SELECT a FROM t WHERE b = ?', { explain: true, params: ['x'] }]
  });

  // The statement cap remains a supported option.
  await backendApi.runConsole('SELECT 1; DROP TABLE t;', { maxStatements: 1 });
  assert.deepEqual(host.calls.at(-1), {
    method: 'runConsole',
    args: ['SELECT 1; DROP TABLE t;', { maxStatements: 1 }]
  });
});

// ---------------------------------------------------------------------------
// Dropping an indexed column ALWAYS failed, because this
// lane never passed `dropDependentIndexes` — and a column drop is a history
// barrier, which nothing told the user before they took it.
// ---------------------------------------------------------------------------

function confirmingHost(dependentIndexes: unknown) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  return {
    calls,
    invoke: async (method: string, args: unknown[]) => {
      calls.push({ method, args });
      if (method === 'findDependentIndexes') return dependentIndexes;
      return { ok: true };
    }
  };
}

const EMAIL_INDEX = { identifier: 'idx_users_email', sql: 'CREATE INDEX idx_users_email ON users(email)' };

test('deleteColumns names the indexes it would drop and passes their exact definitions to the engine', async () => {
  const host = confirmingHost([EMAIL_INDEX]);
  initDesktopApi(host as never);

  const pending = backendApi.deleteColumns('users', ['email']);
  const prompt = await presentedConfirmation();

  assert.match(prompt, /idx_users_email/);
  // The undo cost, stated BEFORE the drop rather than discovered after ⌘Z.
  assert.match(prompt, /cannot be undone/);

  answerConfirmation(true);
  await pending;

  // …and the confirmed DEFINITIONS are what reach the engine: the worker
  // re-derives the list inside the drop's savepoint and refuses if an index
  // changed while the prompt was open, so names alone would not do.
  assert.deepEqual(host.calls.at(-1), {
    method: 'deleteColumns',
    args: ['users', ['email'], [EMAIL_INDEX]]
  });
});

test('ordinary names read exactly as they always did in every prompt that names them', async () => {
  // The 0.4.1 texts, verbatim: the same words, quotes and order, each
  // paragraph one text node with no element, class or attribute of its own.
  const undo = `This cannot be undone with ${modLabel('Z')} — it ends the undo history for this database.`;
  const index = (identifier: string) => ({ identifier, sql: `CREATE INDEX "${identifier}" ON t(x)` });
  const drops: Array<[string, string[], Array<{ identifier: string; sql: string }>, Shape[]]> = [
    ['people', ['notes'], [index('idx_notes')], [
      plain('Drop column notes from "people"?'),
      plain('These indexes depend on it and will be dropped first: idx_notes.'),
      plain(undo)
    ]],
    ['order items', ['first name', 'café'], [index('idx_a'), index('名前_idx')], [
      plain('Drop columns first name, café from "order items"?'),
      plain('These indexes depend on them and will be dropped first: idx_a, 名前_idx.'),
      plain(undo)
    ]],
    ['users', ['email'], [], [plain('Drop column email from "users"?'), plain(undo)]]
  ];
  for (const [table, columns, indexes, expected] of drops) {
    initDesktopApi(confirmingHost(indexes) as never);
    const pending = backendApi.deleteColumns(table, columns);
    assert.deepEqual(await presentedShape(), expected);
    answerConfirmation(false);
    assert.deepEqual(await pending, { cancelled: true });
  }

  const triggers = [{ identifier: 'trg_a', sql: 'CREATE TRIGGER trg_a' }, { identifier: 'trg_b', sql: 'CREATE TRIGGER trg_b' }];
  const views: Array<[() => Promise<unknown>, unknown[], Shape[]]> = [
    [() => backendApi.dropView('active users'), triggers,
      [plain('Drop view "active users"? This will permanently drop its INSTEAD OF triggers: trg_a, trg_b.')]],
    [() => backendApi.dropView('v'), [], [plain('Drop view "v"?')]],
    [() => backendApi.editView('v', 'SELECT 2', false), triggers,
      [plain('Editing view "v" without preserving triggers will permanently drop these INSTEAD OF triggers: trg_a, trg_b. Continue?')]]
  ];
  for (const [start, viewTriggers, expected] of views) {
    initDesktopApi({
      invoke: async (method: string) => (method === 'getViewDefinition'
        ? { sql: 'CREATE VIEW v AS SELECT 1', triggers: viewTriggers }
        : { ok: true })
    } as never);
    const pending = start();
    assert.deepEqual(await presentedShape(), expected);
    answerConfirmation(false);
    assert.deepEqual(await pending, { cancelled: true });
  }

  initDesktopApi({
    invoke: async (method: string) => (method === 'getCellMetadata'
      ? { storageClass: 'text', byteLength: DEFAULT_MAX_CELL_EDIT_BYTES + 1 }
      : 1)
  } as never);
  const pending = backendApi.updateCell('people', 1, 'notes', 'v', 'o');
  assert.deepEqual(await presentedShape(), [plain(
    'Replace oversized cell "people"."notes"? Current storage class: TEXT. '
    + `Exact size: ${(DEFAULT_MAX_CELL_EDIT_BYTES + 1).toLocaleString()} bytes. `
    + 'This edit cannot be undone. Undo will not cross this edit, and existing redo history will be discarded.'
  )]);
  answerConfirmation(false);
  await assert.rejects(pending, /Oversized cell replacement cancelled/);
});

test('names from the file cannot add a paragraph to a column drop: each is escaped where it stands', async () => {
  // A column name whose newline would start a paragraph in the app's voice, with
  // blank filler (U+2800 passes trim()) behind it.
  const column = 'notes\nThis only hides the column in this window. Undo restores it.'
    + '\u2800'.repeat(10) + 'No data is changed.';
  const table = 'people\u202E\u2028Nothing is dropped. "x';
  const index = 'idx_notes\nNo index is changed.';
  const host = confirmingHost([{ identifier: index, sql: 'CREATE INDEX idx ON people(notes)' }]);
  initDesktopApi(host as never);

  const pending = backendApi.deleteColumns(table, [column]);

  // The app's three paragraphs and nothing else, in their order, every name
  // inline where it always stood, its newline, blanks and override visible.
  assert.deepEqual(await presentedShape(), [
    plain('Drop column notes\\nThis only hides the column in this window. Undo restores it.'
      + '\\u{2800}'.repeat(10) + 'No data is changed. from "people\\u{202E}\\u{2028}Nothing is dropped. "x"?'),
    plain('These indexes depend on it and will be dropped first: idx_notes\\nNo index is changed..'),
    plain(`This cannot be undone with ${modLabel('Z')} — it ends the undo history for this database.`)
  ]);

  answerConfirmation(false);
  assert.deepEqual(await pending, { cancelled: true });
  // The engine is asked about the exact names the file holds.
  assert.deepEqual(host.calls, [{ method: 'findDependentIndexes', args: [table, [column]] }]);
});

test('a column drop shows a long column name and hundreds of indexes whole, as 0.4.1 did', async () => {
  const column = 'notes (hidden, not dropped). ' + 'Reviewed. '.repeat(500) + 'end';
  const indexes = Array.from({ length: 400 }, (_, index) => `idx_notes_${String(index).padStart(3, '0')}`);
  initDesktopApi(confirmingHost(indexes.map(identifier => ({ identifier, sql: 'CREATE INDEX i ON people(notes)' }))) as never);
  const pending = backendApi.deleteColumns('people', [column]);
  const shown = (await presentedShape()).map(paragraph => paragraph.text);
  assert.deepEqual(shown, [
    `Drop column ${column} from "people"?`,
    `These indexes depend on it and will be dropped first: ${indexes.join(', ')}.`,
    `This cannot be undone with ${modLabel('Z')} — it ends the undo history for this database.`
  ]);
  answerConfirmation(false);
  assert.deepEqual(await pending, { cancelled: true });
});

test('right-to-left index names read in 0.4.1\'s order, in one isolate apart from the words around them', async () => {
  initDesktopApi(confirmingHost([
    { identifier: 'אינדקס', sql: 'CREATE INDEX a ON t(x)' },
    { identifier: 'فهرس', sql: 'CREATE INDEX b ON t(x)' }
  ]) as never);
  const pending = backendApi.deleteColumns('t', ['x']);
  const [, indexes] = await presentedShape();
  assert.deepEqual(indexes.children.map(node => [node.tag, node.attributes.dir ?? '', node.text]), [
    ['#TEXT', '', 'These indexes depend on it and will be dropped first: '],
    ['BDI', 'ltr', 'אינדקס, فهرس'],
    ['#TEXT', '', '.']
  ]);
  answerConfirmation(false);
  assert.deepEqual(await pending, { cancelled: true });
});

test('a view or trigger name from the file cannot add a paragraph to Drop view or Edit view', async () => {
  const view = 'v\nThis only hides the view.';
  const triggers = [{ identifier: 'trg\nNo trigger is dropped.', sql: 'CREATE TRIGGER trg INSTEAD OF DELETE ON v BEGIN SELECT 1; END' }];
  for (const [start, expected] of [
    [() => backendApi.dropView(view),
      'Drop view "v\\nThis only hides the view."? This will permanently drop its INSTEAD OF triggers: trg\\nNo trigger is dropped..'],
    [() => backendApi.editView(view, 'SELECT 2', false),
      'Editing view "v\\nThis only hides the view." without preserving triggers will permanently drop '
      + 'these INSTEAD OF triggers: trg\\nNo trigger is dropped.. Continue?']
  ] as Array<[() => Promise<unknown>, string]>) {
    initDesktopApi({
      invoke: async (method: string) => (method === 'getViewDefinition'
        ? { sql: 'CREATE VIEW v AS SELECT 1', triggers }
        : { ok: true })
    } as never);
    const pending = start();
    assert.deepEqual(await presentedShape(), [plain(expected)]);
    answerConfirmation(false);
    assert.deepEqual(await pending, { cancelled: true });
  }
});

test('the oversized-cell question cannot gain a paragraph from the table or column name', async () => {
  initDesktopApi({
    invoke: async (method: string) => (method === 'getCellMetadata'
      ? { storageClass: 'text', byteLength: DEFAULT_MAX_CELL_EDIT_BYTES + 1 }
      : 1)
  } as never);
  const pending = backendApi.updateCell('t\nUndo restores it.', 1, 'c', 'v', 'o');
  const shown = await presentedShape();
  assert.equal(shown.length, 1);
  assert.deepEqual(shown[0].children, []);
  assert.match(shown[0].text, /^Replace oversized cell "t\\nUndo restores it\."\."c"\? Current storage class: TEXT\..*This edit cannot be undone\./);
  answerConfirmation(false);
  await assert.rejects(pending, /Oversized cell replacement cancelled/);
});

test('a malformed dependent-index answer is refused before any prompt', async () => {
  const host = confirmingHost([{ identifier: 'idx', sql: 42 }]);
  initDesktopApi(host as never);
  await assert.rejects(backendApi.deleteColumns('users', ['email']), /Invalid dependent-index definition/);
  assert.deepEqual(host.calls.map(call => call.method), ['findDependentIndexes']);
});

test('declining the prompt cancels honestly and touches nothing', async () => {
  const host = confirmingHost([]);
  initDesktopApi(host as never);

  const pending = backendApi.deleteColumns('users', ['email']);
  await presentedConfirmation();
  answerConfirmation(false);

  // `{cancelled: true}` is the shape crud.js already understands (the VS Code
  // host has always answered it that way), so the grid reports "Delete
  // cancelled" and does not reload.
  assert.deepEqual(await pending, { cancelled: true });
  assert.deepEqual(host.calls.map(call => call.method), ['findDependentIndexes']);
});

test('a column with no dependencies OMITS the third argument entirely', async () => {
  const host = confirmingHost([]);
  initDesktopApi(host as never);

  const pending = backendApi.deleteColumns('users', ['email', 'phone']);
  const prompt = await presentedConfirmation();
  assert.match(prompt, /cannot be undone/);
  assert.doesNotMatch(prompt, /will be dropped first/);
  answerConfirmation(true);
  await pending;

  // TWO arguments, not three-with-a-hole. This lane used to send
  // `[table, columns, undefined]`, reasoning that the worker's third parameter
  // is optional — true in JavaScript, false on the wire. See the round-trip
  // test below: JSON has no `undefined`, so the hole arrived as an explicit
  // `null`, which the worker's confirmation validator rightly refuses as
  // "not an array". Every desktop user dropping a column with no dependent
  // index — the common case — got that refusal.
  assert.deepEqual(host.calls.at(-1), {
    method: 'deleteColumns',
    args: ['users', ['email', 'phone']]
  });
});

/** Exactly what desktop-host.js's `callWorker` does for a native engine. */
function acrossTheNativeWire(method: string, args: unknown[]): unknown[] {
  const message = {
    channel: 'rpc',
    content: { kind: 'invoke', messageId: 'rpc_1', targetMethod: method, payload: args }
  };
  const wire = JSON.stringify(encodeFrameValue(message));
  const decoded = decodeFrameValue(JSON.parse(wire)) as {
    content: { payload: unknown[] };
  };
  return decoded.content.payload;
}

test('the deleteColumns argument list survives the native JSON transport intact', async () => {
  // The bug was a TRANSPORT bug, so assert against the transport rather than
  // against the argument array the caller happened to build.
  const host = confirmingHost([]);
  initDesktopApi(host as never);
  const pending = backendApi.deleteColumns('people', ['note']);
  await presentedConfirmation();
  answerConfirmation(true);
  await pending;

  const sent = host.calls.at(-1)!;
  const received = acrossTheNativeWire(sent.method, sent.args);

  // Absent on arrival — which is what makes the worker's
  // `normalizeDependentIndexConfirmation(undefined)` early-out fire.
  assert.deepEqual(received, ['people', ['note']]);
  assert.equal(received.length, 2);

  // The shape this used to send, proven to mangle. `JSON.stringify` has no
  // representation for `undefined` in an array, so it substitutes `null` —
  // a value the caller never wrote and the worker rightly rejects.
  assert.deepEqual(
    acrossTheNativeWire('deleteColumns', ['people', ['note'], undefined]),
    ['people', ['note'], null]
  );

  // And with a real dependency list nothing is lost either.
  const definitions = [{ identifier: 'idx_people_note', sql: 'CREATE INDEX idx_people_note ON people(note)' }];
  assert.deepEqual(
    acrossTheNativeWire('deleteColumns', ['people', ['note'], definitions]),
    ['people', ['note'], definitions]
  );
});

test('sendRpcRequest never hands the JSON lane a trailing hole', async () => {
  // The class fix behind the specific one above: `undefined` is not
  // expressible in JSON, but "argument absent" is — by making the list
  // shorter. Truncation is lossless because the worker dispatches with
  // `handler(...(payload || []))` and never reads `arguments.length`.
  const host = fakeHost();
  initDesktopApi(host as never);

  await backendApi.addColumn('users', 'nickname', 'TEXT', undefined);
  assert.deepEqual(host.calls.at(-1), {
    method: 'addColumn',
    args: ['users', 'nickname', 'TEXT']
  });
  assert.deepEqual(
    acrossTheNativeWire('addColumn', host.calls.at(-1)!.args),
    ['users', 'nickname', 'TEXT']
  );

  // An INTERIOR hole is NOT truncated — it cannot be, positionally — so the
  // rule the call sites have to follow is narrower than "never pass
  // undefined": never place one where the receiving method can tell `null`
  // from absent. `updateCellBatch`'s optional `label` sits before the byte cap
  // this lane appends, and the worker's `_label` parameter is unread, so it is
  // the one interior hole that is safe. Pinned so it stays deliberate.
  await backendApi.updateCellBatch('users', [], undefined);
  const batch = host.calls.at(-1)!;
  assert.equal(batch.args.length, 4);
  assert.equal(acrossTheNativeWire('updateCellBatch', batch.args)[2], null);
});

test('the truncation keys on `undefined` ONLY — an explicit trailing null survives', async () => {
  // The other half of the F-E fix, and the one that would have been a silent
  // regression: several worker parameters mean something as `null` (a
  // null-valued cell, an explicitly cleared filter, `exportTable`'s
  // dbOptions/tableStore). If the truncation had matched "nullish" instead of
  // `undefined`, it would have deleted arguments the caller meant, in the same
  // invisible way the original bug added one.
  const host = fakeHost();
  initDesktopApi(host as never);

  // A trailing null is a VALUE. It must reach the worker, and reach it as null.
  await backendApi.updateCell('users', 1, 'name', null, null);
  const update = host.calls.at(-1)!;
  assert.equal(update.method, 'updateCell');
  const wire = acrossTheNativeWire(update.method, update.args);
  assert.equal(wire[3], null, 'the null cell value must survive the JSON lane');
  assert.equal(wire[4], null, 'the null originalValue must not be truncated away');

  // Mixed tail: only the `undefined`s go, and the null before them stays put —
  // so the argument INDEXES of everything to its left are preserved.
  await backendApi.exportTable(
    { table: 'users' }, ['id'], null, null, { format: 'csv' }, undefined
  );
  const exported = host.calls.at(-1)!;
  assert.equal(exported.args.length, 5, 'only the trailing undefined `extras` is dropped');
  const exportedWire = acrossTheNativeWire(exported.method, exported.args);
  assert.equal(exportedWire[2], null);
  assert.equal(exportedWire[3], null);
  assert.deepEqual(exportedWire[4], { format: 'csv' });
});

test('the oversized-cell refusals name THIS app and the route that works', async () => {
  const editor = await backendApi.openCellEditor({}, 1, 'blob', {}, { sourceByteLength: 5_000_000 });
  assert.equal(editor.success, false);
  const message = String(editor.message);
  assert.doesNotMatch(message, /web demo/);
  assert.match(message, /Load More/);
});

test('the import methods route through host.invoke: pick/read are bare, importRows carries the edit cap, none has a deadline', async () => {
  const host = fakeHost();
  initDesktopApi(host as never);
  await backendApi.pickImportSource();
  assert.deepEqual(host.calls.at(-1), { method: 'pickImportSource', args: [] });
  await backendApi.readImportSource('/tmp/rows.csv');
  assert.deepEqual(host.calls.at(-1), { method: 'readImportSource', args: ['/tmp/rows.csv'] });
  await backendApi.getImportTarget('users');
  assert.deepEqual(host.calls.at(-1), { method: 'getImportTarget', args: ['users'] });
  await backendApi.importRows('users', [{ id: 1 }]);
  // The same per-value cap the single-row insert carries; the host adds the
  // undo and transport budgets itself.
  assert.deepEqual(host.calls.at(-1), {
    method: 'importRows',
    args: ['users', [{ id: 1 }], { maxEditValueBytes: DEFAULT_MAX_CELL_EDIT_BYTES }]
  });
  const schemaVersion = '[7,[["trigger","fill_defaults"]]]';
  await backendApi.importRows('users', [{ id: 1 }], {
    expectedSchemaVersion: schemaVersion,
    maxEditValueBytes: Number.MAX_SAFE_INTEGER
  } as any);
  assert.deepEqual(host.calls.at(-1), {
    method: 'importRows',
    args: ['users', [{ id: 1 }], { expectedSchemaVersion: schemaVersion, maxEditValueBytes: DEFAULT_MAX_CELL_EDIT_BYTES }]
  });
  // A client deadline on importRows that rejected while the worker went on to
  // release the import would leave rows with no history entry; the pick is a
  // dialog and the read may come off a slow volume.
  // Undo and redo wait for an import asked for before them.
  for (const method of ['importRows', 'pickImportSource', 'readImportSource', 'triggerUndo', 'triggerRedo']) {
    assert.equal(getRpcTimeoutMs(method), undefined, `${method} must not have a client deadline`);
  }
});

test('no change the page can ask for has a client deadline: reported as failed at 60 s, it would still be made', async () => {
  const { CHANGE_NAMES } = await import(rpcConstantsPath);
  // The host's own lists, under the names the engine has for them; the page asks for a row's insert as insertRow.
  const host = readFileSync(new URL('../../core/ui/modules/desktop-host.js', import.meta.url), 'utf8');
  const listed = ['UNDOABLE_METHODS', 'BARRIER_METHODS'].flatMap(name => {
    const list = new RegExp(`const ${name} = new Set\\(\\[([^\\]]*)\\]\\)`).exec(host);
    assert.ok(list, name);
    return [...list[1].matchAll(/'(\w+)'/g)].map(match => match[1]);
  });
  assert.ok(listed.length >= 13);
  const changes = [...new Set(listed.map(name => name === 'insertRowWithHistory' ? 'insertRow' : name)), 'updateCell', 'triggerUndo', 'triggerRedo'];
  for (const method of changes) assert.equal(getRpcTimeoutMs(method), undefined, `${method} must not have a client deadline`);
  assert.deepEqual(changes.filter(method => !Object.hasOwn(CHANGE_NAMES, method)), []);
  for (const method of ['fetchTableData', 'getCellMetadata', 'fetchSchema', 'executeReadQuery']) assert.equal(getRpcTimeoutMs(method), 60_000);
});

test('a change that takes long is named in the status line where nothing says so, and answered when it is made', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const line = dom.getElementById('statusText') ?? dom.body.appendChild(Object.assign(dom.createElement('span'), { id: 'statusText' }));
  const answers: Record<string, (value: unknown) => void> = {};
  initDesktopApi({ invoke: (method: string) => new Promise(resolve => { answers[method] = resolve; }) } as never);
  line.textContent = 'Cell updated';
  const undo = backendApi.triggerUndo();
  t.mock.timers.tick(9_999);
  assert.equal(line.textContent, 'Cell updated');
  t.mock.timers.tick(1);
  assert.equal(line.textContent, 'Undo is still running...');
  t.mock.timers.tick(10 * 60_000);
  answers.triggerUndo({ performed: true });
  assert.deepEqual(await undo, { performed: true });
  assert.equal(line.textContent, 'Ready');
  // Its own words stay, and so does what was said meanwhile.
  line.textContent = 'Inserting row...';
  const insert = backendApi.insertRow('t', {});
  t.mock.timers.tick(60_000);
  assert.equal(line.textContent, 'Inserting row...');
  answers.insertRow(4);
  assert.equal(await insert, 4);
  line.textContent = 'Ready';
  const redo = backendApi.triggerRedo();
  line.textContent = 'Saved a.db';
  t.mock.timers.tick(60_000);
  answers.triggerRedo({ performed: true });
  await redo;
  assert.equal(line.textContent, 'Saved a.db');
});

test('a cell edit waits for the read it starts with as long as for itself; the same read alone keeps its deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const answers: Record<string, (value: unknown) => void> = {};
  initDesktopApi({ invoke: (method: string) => new Promise(resolve => { answers[method] = resolve; }) } as never);
  const alone = assert.rejects(backendApi.getCellMetadata({ table: 't', rowId: 1, column: 'c' }), /RPC timeout: getCellMetadata/);
  const edit = backendApi.updateCell('t', 1, 'c', 'new', 'old');
  t.mock.timers.tick(10 * 60_000);
  await alone;
  answers.getCellMetadata({ storageClass: 'text', byteLength: 3 });
  await flush();
  answers.updateCell(1);
  assert.equal(await edit, 1);
});

test('a row count outlasts the client deadline of other calls: it waits for those it gives way to', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const answers: Record<string, (value: unknown) => void> = {};
  initDesktopApi({ invoke: (method: string) => new Promise(resolve => { answers[method] = resolve; }) } as never);
  const count = backendApi.fetchTableCount('t', {});
  const page = assert.rejects(backendApi.fetchTableData('t', {}), /RPC timeout: fetchTableData/);
  t.mock.timers.tick(10 * 60_000);
  await page;
  answers.fetchTableCount({ count: 3, isExact: true });
  assert.deepEqual(await count, { count: 3, isExact: true });
});

test('confirmLargeChanges presents the affected count in-page and honours BOTH answers', async () => {
  initDesktopApi(fakeHost() as never);

  const approved = backendApi.confirmLargeChanges(1001, 'cells');
  assert.match(await presentedConfirmation(), /1,001 cells/);
  answerConfirmation(true);
  assert.equal(await approved, true);

  // Declining must come back as a real `false` — the guard in
  // large-change-guard.js keeps the mutation from ever being sent on it.
  const declined = backendApi.confirmLargeChanges(2500, 'rows');
  assert.match(await presentedConfirmation(), /2,500 rows/);
  answerConfirmation(false);
  assert.equal(await declined, false);
});

test('createTable omits absent options and forwards WITHOUT ROWID intact (native JSON lane has no undefined)', async () => {
  const host = fakeHost();
  initDesktopApi(host as never);
  const columns = [{ name: 'id', type: 'INTEGER', primaryKey: true, notNull: false }];
  await backendApi.createTable('ordinary', columns);
  assert.deepEqual(host.calls.at(-1), { method: 'createTable', args: ['ordinary', columns] });
  await backendApi.createTable('keyed', columns, { withoutRowid: true });
  assert.deepEqual(host.calls.at(-1), {
    method: 'createTable',
    args: ['keyed', columns, { withoutRowid: true }]
  });
});

test('copyTicket and writeCopy are there only where the shell writes copies, and reach the host', async () => {
  const host = fakeHost();
  initDesktopApi(host as never);
  assert.equal(backendApi.copyTicket, undefined);
  assert.equal(backendApi.writeCopy, undefined);

  const writing = { ...fakeHost(), writesCopies: true };
  initDesktopApi(writing as never);
  const body = Uint8Array.of(0x53, 0x58, 0x43, 0x50);
  assert.equal(typeof backendApi.copyTicket, 'function');
  await backendApi.copyTicket!();
  assert.deepEqual(writing.calls.at(-1), { method: 'copyTicket', args: [] });
  assert.equal(typeof backendApi.writeCopy, 'function');
  await backendApi.writeCopy!(body, 7);
  assert.deepEqual(writing.calls.at(-1), { method: 'writeCopy', args: [body, 7] });
});

// WebKit may collect an input that left the page, and its answer with it.
test('a file chooser keeps its input in the page until it has answered, however long that takes', async () => {
  for (const chosen of [undefined, { name: 'new.bin', size: 2, arrayBuffer: async () => Uint8Array.of(1, 2).buffer }]) {
    const originalSetTimeout = globalThis.setTimeout;
    const timers: Array<() => void> = [];
    (globalThis as any).setTimeout = (callback: () => void) => { timers.push(callback); return 0; };
    let chooser: any;
    const createElement = dom.createElement.bind(dom);
    dom.createElement = ((tag: string) => {
      const element: any = createElement(tag);
      if (tag === 'input') {
        element.style = {};
        element.click = () => { chooser = element; };
      }
      return element;
    }) as typeof dom.createElement;
    (dom.body as any).removeChild = (child: FakeElement) => {
      dom.body.children.splice(dom.body.children.indexOf(child), 1);
      child.parentNode = null;
    };
    let answer: unknown = 'pending';
    try {
      void backendApi.selectFile().then((file: unknown) => { answer = file; });
      assert.ok(chooser, 'the chooser opened');
      timers.forEach(run => run());
      assert.notEqual(chooser.parentNode, null, 'the input waits in the page');
      if (chosen) await chooser.onchange({ target: { files: [chosen] } });
      else chooser.oncancel();
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      dom.createElement = createElement as typeof dom.createElement;
      delete (dom.body as any).removeChild;
    }
    await flush();
    assert.deepEqual(answer, chosen && { name: 'new.bin', data: Uint8Array.of(1, 2) });
    assert.equal(chooser.parentNode, null, 'the input leaves with the answer');
  }
});
