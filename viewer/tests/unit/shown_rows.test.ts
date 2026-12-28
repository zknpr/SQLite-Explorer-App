/**
 * What a change carries of the rows its page showed, and which differences are
 * asked about (src/core/shown-rows.ts). The same rules against a real engine
 * are in scripts/lib/native-changed-cell.mjs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HISTORY_VALUE_TAG as TAG } from '../../src/core/history-codec';
import { describeRowsChanged, fromRowsChangedErrorData, RowsChangedError, ShownRowsNeededError, toRowsChangedErrorData } from '../../src/core/rows-changed';
import {
  assertShownRowsRequest, differencesFromShown, keptRowsRequest, MAX_KEPT_ROWS, MAX_KEPT_ROWS_UNITS, sendHeldToPage, shownRowsGuard, type ShownRow
} from '../../src/core/shown-rows';

const COLUMNS = ['id', 'a', 'b', 'c', 'd'];
const rowsOf = (rows: ShownRow[], columns = COLUMNS, maxUnits?: number) => JSON.parse(shownRowsGuard(columns, rows).shown(maxUnits).rows);
const encodedValue = (value: unknown, more: Partial<ShownRow> = {}) => rowsOf([{ rowId: 1, readAt: 'v', values: [1, value as never], ...more }], ['v'])[0][1];

test('a shown value is sent where it is the stored one, and 0 where it need not be', () => {
  assert.deepEqual(encodedValue(null), [TAG.NULL]);
  assert.deepEqual(encodedValue(''), [TAG.TEXT, '']);
  assert.deepEqual(encodedValue('a\ud83d\ude00'), [TAG.TEXT, 'a\ud83d\ude00']);
  assert.deepEqual(encodedValue(Number.MAX_SAFE_INTEGER), [TAG.INTEGER, Number.MAX_SAFE_INTEGER]);
  assert.equal(encodedValue(0.1)[0], TAG.REAL);
  assert.deepEqual(encodedValue('a\ufffd'), [TAG.TEXT, 'a\ufffd']);
  // Rounded, or not known.
  for (const value of [2 ** 53, -(2 ** 60), undefined]) assert.equal(encodedValue(value), 0, String(value));
  // Bytes, and what the page has of a value it does not show whole, with the size of the stored one.
  const bytes = new Uint8Array([1, 255]);
  const oversized = (storageClass: 'text' | 'blob') => ({ oversized: { 1: { storageClass, byteLength: 9 } } });
  assert.deepEqual(encodedValue(bytes), [TAG.BLOB, '01ff', 2]);
  assert.deepEqual(encodedValue(bytes, oversized('blob')), [TAG.BLOB, '01ff', 9]);
  assert.deepEqual(encodedValue(bytes, oversized('text')), [TAG.TEXT_BYTES, '01ff', 9]);
  assert.deepEqual(encodedValue('the start', oversized('text')), [TAG.TEXT, 'the start', 9]);
  assert.deepEqual(encodedValue('', oversized('blob')), [TAG.BLOB, '', 9]);
  assert.equal(encodedValue('the start', { oversized: { 1: {} } }), 0);
  assert.equal(encodedValue('a', { unknownColumns: new Set([0]) }), 0);
  const exact = encodedValue(2 ** 60, { exactTexts: { 1: '1152921504606846977' } });
  assert.ok(JSON.stringify(exact).includes('1152921504606846977'), 'an integer past 2^53 by its exact text');
});

test('the version goes along only where all rows were read under it and are known', () => {
  const row = (rowId: number, readAt?: string): ShownRow => ({ rowId, readAt, values: [rowId, 'x'] });
  assert.equal(shownRowsGuard(['v'], [row(1, 'p1'), row(2, 'p1')]).readAt, 'p1');
  assert.equal(shownRowsGuard(['v'], [row(1, 'p1'), row(2, 'p2')]).readAt, null);
  assert.equal(shownRowsGuard(['v'], [row(1, 'p1'), { rowId: 2 }]).readAt, null);
  assert.equal(shownRowsGuard(['v'], [row(1)]).readAt, null);
  assert.deepEqual(rowsOf([{ rowId: 2 }], ['v']), [[2]], 'a row that is not known goes by its identity');
  // Past the bound a row goes as one that is not known.
  const long = (rowId: number): ShownRow => ({ rowId, readAt: 'p', values: [rowId, 'x'.repeat(100)] });
  assert.deepEqual(rowsOf([long(1), long(2)], ['v'], 150).map((sent: unknown[]) => sent.length), [2, 1]);
  // Bytes are left out first.
  const heavy: ShownRow = { rowId: 1, readAt: 'p', values: [1, new Uint8Array(100), 'x'] };
  assert.deepEqual(rowsOf([heavy], ['v', 'w'], 150), [[1, [TAG.BLOB, '', 100], [TAG.TEXT, 'x']]]);
});

test('the shown rows are sent once the engine asks, and again with the answered question', async () => {
  const guard = shownRowsGuard(['v'], [{ rowId: 1, readAt: 'p1', values: [1, 'x'] }]);
  const sent: any[] = [];
  const answers: Array<() => unknown> = [() => { throw new ShownRowsNeededError(); }, () => 'done'];
  assert.equal(await sendHeldToPage(guard, async page => { sent.push(page); return answers.shift()!(); }), 'done');
  assert.deepEqual(sent[0], { readAt: 'p1' }, 'nothing but the version while nobody asks');
  assert.deepEqual(Object.keys(sent[1]), ['readAt', 'columns', 'rows']);
  const answered: any[] = [];
  await sendHeldToPage({ ...guard, anyway: 7 }, async page => { answered.push(page); });
  assert.deepEqual(answered.map(page => [page.anyway, typeof page.rows]), [[7, 'string']]);
  // Any other refusal is the caller's.
  await assert.rejects(sendHeldToPage(guard, async () => { throw new Error('no such table: t'); }), /no such table/);
});

test('an undo is held to a copy of the shown rows, kept only where it is small', () => {
  const bytes = new Uint8Array(1000);
  const values = [1, 'x', 5, bytes, 'the start', 'merged', null, 2 ** 60];
  const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  const rows: ShownRow[] = [{
    rowId: 1, readAt: 'p', values, exactTexts: { 7: '1152921504606846977' }, oversized: { 4: {} }, unknownColumns: new Set([4])
  }];
  const guard = shownRowsGuard(names, rows);
  const shown = guard.shown();
  const kept = guard.keep()!;
  values.splice(1, 2, 'y', 6);
  assert.deepEqual(keptRowsRequest('v', kept), { readAt: 'v', ...shown, rows: shown.rows.replace(/\[8,"0+",1000\]/, '0') }, 'as the page showed them then, without bytes');
  assert.ok(!guard.shown().rows.includes('"x"'), 'the page wrote into its row');
  assert.equal(kept.bytes, 2 * (names.length + 'x'.length + 7 * 8));

  const row = (rowId: number, text = 'x'): ShownRow => ({ rowId, readAt: 'p', values: [rowId, text] });
  const keep = (list: ShownRow[]) => shownRowsGuard(['v'], list).keep();
  const many = Array.from({ length: MAX_KEPT_ROWS + 1 }, (_, index) => row(index + 1));
  assert.ok(keep(many.slice(1)));
  assert.equal(keep(many), null, 'too many rows');
  assert.equal(keep([row(1), { rowId: 2 }]), null, 'a row without values');
  assert.equal(keep([row(1, 'x'.repeat(MAX_KEPT_ROWS_UNITS))]), null, 'too much text');
  // Text that quoting makes longer than an undo sends is not sent.
  const request = (text: string) => keptRowsRequest('v', keep([row(1, text)])!);
  assert.ok(request('x'.repeat(60000)));
  assert.equal(request('\u0001'.repeat(60000)), undefined);
});

test('a malformed request is refused', () => {
  const good = { readAt: 'v', columns: ['a'], rows: '[]' };
  for (const page of [{ readAt: null }, { readAt: 'v' }, good, { ...good, anyway: 1 }]) assert.equal(assertShownRowsRequest(page), page);
  for (const page of [
    null, undefined, 'v', 1, [], {}, { readAt: 1 }, { readAt: '' }, { readAt: 'v'.repeat(65) }, { readAt: 'v', sql: 'x' }, { readAt: 'v', columns: ['a'] },
    { readAt: 'v', rows: '[]' }, { ...good, columns: 'a' }, { ...good, columns: [1] }, { ...good, columns: Array(2001).fill('a') }, { ...good, rows: [] },
    { readAt: 'v', anyway: 1 }, { ...good, anyway: 0 }, { ...good, anyway: 1.5 }, { ...good, anyway: true }, { ...good, anyway: '1' }
  ]) assert.throws(() => assertShownRowsRequest(page), /Malformed shown rows/, JSON.stringify(page)?.slice(0, 80));
});

type Stored = Record<number, unknown[]>;
/** Compares `shown` rows of COLUMNS (without the identity, repeated) with `stored`, as a delete or an edit of `cells`. */
function compare(shown: Stored, stored: Stored, { cells, accepted, rows, columns = COLUMNS }: {
  cells?: Array<[row: number, column: string]>; accepted?: any; rows?: string; columns?: string[]
} = {}) {
  const ids = Object.keys(shown).map(Number);
  const guard = shownRowsGuard(columns, ids.map(rowId => ({ rowId, readAt: 'p', values: shown[rowId].length === 0 ? undefined : [rowId, rowId, ...shown[rowId]] as never })));
  const editedColumns = cells && [...new Set(cells.map(([, column]) => column))];
  const reads: string[][] = [];
  const found = differencesFromShown({
    page: { readAt: 'p', columns, rows: rows ?? guard.shown().rows },
    targets: cells ? cells.map(([row, column]) => [row, editedColumns!.indexOf(column), 1]) : ids.map(id => [id]),
    editedColumns,
    isLeftOut: name => name === 'id',
    foldName: name => name.toLowerCase(),
    decode: ([tag, value]) => (tag === TAG.NULL ? null : value as never),
    read: (idsJson, names) => {
      reads.push(names);
      return (JSON.parse(idsJson) as number[][]).flatMap(([id], index) => (stored[id] === undefined ? [] : [[index, ...names.map(name => stored[id][COLUMNS.indexOf(name) - 1])]]));
    },
    accepted
  });
  return { found, reads };
}

test('a delete asks about any difference, an edit about its own cell or most of the others', () => {
  const shown = { 1: ['a', 'b', 'c', 'd'] };
  const asks = (now: unknown[], cells?: Array<[number, string]>) => compare(shown, { 1: now }, { cells }).found !== null;
  assert.equal(asks(['a', 'b', 'c', 'd']), false);
  assert.equal(asks(['a', 'b', 'c', 'X']), true, 'delete, one of four');
  const edit: Array<[number, string]> = [[1, 'A']];
  assert.equal(asks(['a', 'b', 'c', 'd'], edit), false);
  assert.equal(asks(['X', 'b', 'c', 'd'], edit), true, 'the edited cell');
  assert.equal(asks(['a', 'X', 'c', 'd'], edit), false, 'one of three others');
  assert.equal(asks(['a', 'X', 'X', 'd'], edit), true, 'two of three others');
  assert.equal(asks(['a', 'X', 'c', 'd'], [[1, 'a'], [1, 'c']]), false, 'half of the others is not most');
  assert.equal(asks(['a', 'X', 'c', 'X'], [[1, 'a'], [1, 'c']]), true);
  assert.equal(asks(['a', 'b', 'c', 'd'].map(() => undefined), edit), true, 'a column the table lacks is a difference');
  // NULL both times does not count.
  assert.equal(compare({ 1: ['a', null, null, 'd'] }, { 1: ['a', null, null, 'X'] }, { cells: edit }).found !== null, true);
  // Nothing else to compare: the edited cell alone decides.
  assert.equal(compare({ 1: ['a', null, null, null] }, { 1: ['a', null, null, null] }, { cells: edit }).found, null);
});

test('a replay is held to its shown rows by the columns beside its own', () => {
  const columns = ['id', 'a', 'undefined', 'c', 'd'];
  const differs = (now: unknown[]) => differencesFromShown({
    page: { readAt: 'p', columns, rows: shownRowsGuard(columns, [{ rowId: 1, readAt: 'p', values: [1, 1, 'a', 'b', 'c', 'd'] }]).shown().rows },
    editedColumns: [],
    isLeftOut: name => name === 'id' || name === 'a',
    foldName: name => name,
    decode: ([, value]) => value as never,
    read: () => [[0, ...now]]
  }) !== null;
  assert.equal(differs(['b', 'c', 'd']), false);
  assert.equal(differs(['X', 'c', 'd']), false, 'one of three, whatever its name');
  assert.equal(differs(['X', 'c', 'X']), true);
});

test('the finding counts the rows, and quotes the first difference shortened', () => {
  const long = '\ud83d\ude00'.repeat(60);
  const { found, reads } = compare({ 1: ['a', 1, 1, 1], 2: ['a', long, 1, 1], 3: [], 4: ['a', 1, 1, 1] }, { 1: ['a', 1, 1, 1], 2: ['a', null, 1, 2], 3: ['x', 1, 1, 1], 4: ['a', 1, 1, 1] });
  assert.deepEqual(reads, [['a', 'b', 'c', 'd']], 'the identity is not read');
  assert.deepEqual([found!.rows, found!.changed, found!.unknown, found!.column, found!.now], [4, 2, 1, 'b', 'NULL']);
  assert.ok(found!.shown!.length <= 83 && found!.shown!.endsWith('…"') && !/[\ud800-\udbff](?![\udc00-\udfff])/.test(found!.shown!));
  assert.deepEqual([...found!.differences], [['2', new Set(['b', 'd'])], ['3', null]]);
  const quotes = (was: unknown, now: unknown) => { const { found } = compare({ 1: [was, 1, 1, 1] }, { 1: [now, 1, 1, 1] }); return [found!.shown, found!.now]; };
  assert.deepEqual(quotes('NULL', null), ['"NULL"', 'NULL']);
  // Alike as far as a quote goes: from shortly before the difference.
  assert.deepEqual(quotes('s'.repeat(200) + 'old end', 's'.repeat(200) + 'new'), ['"…' + 's'.repeat(20) + 'old end"', '"…' + 's'.repeat(20) + 'new"']);
  assert.deepEqual(quotes('s'.repeat(100), 's'.repeat(100) + 't'), ['"…' + 's'.repeat(20) + '"', '"…' + 's'.repeat(20) + 't"']);
  for (const quote of quotes(long + 'x'.repeat(100), long + '\ud83d\ude01' + 'x'.repeat(99))) assert.ok(quote!.length <= 85 && !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(quote!), quote!);
  assert.deepEqual(quotes(null, new Uint8Array(0)), ['NULL', 'a BLOB']);  assert.deepEqual(quotes(5, undefined), ['5', 'no value (the column is gone)']);
});

test('text with replacement marks is compared, and how many a run of them has does not count', () => {
  const asks = (was: string, now: string) => compare({ 1: [was, 1, 1, 1] }, { 1: [now, 1, 1, 1] }).found !== null;
  for (const now of ['a\ufffdb', 'a\ufffd\ufffdb', 'a\ud83db', 'a\udc00\ufffdb']) assert.equal(asks('a\ufffdb', now), false, JSON.stringify(now));
  for (const now of ['ab', 'a\ufffdc', 'b\ufffdb', 'a\ufffdb\ufffd', 'a\ud83d\ude00b']) assert.equal(asks('a\ufffdb', now), true, JSON.stringify(now));
  assert.equal(asks('plain', 'plain\ufffd'), true);
});

test('an answered question covers its own differences and no others', () => {
  const shown = { 1: ['a', 1, 1, 1], 2: ['a', 1, 1, 1] };
  const first = compare(shown, { 1: ['X', 1, 1, 1], 2: ['a', 1, 1, 1] }).found!;
  const accepted = first.differences;
  const again = (stored: Stored) => compare(shown, stored, { accepted }).found;
  assert.equal(again({ 1: ['X', 1, 1, 1], 2: ['a', 1, 1, 1] }), null);
  assert.equal(again({ 1: ['Y', 1, 1, 1], 2: ['a', 1, 1, 1] }), null, 'the same cell, changed once more');
  assert.equal(again({ 1: ['X', 2, 1, 1], 2: ['a', 1, 1, 1] })?.column, 'b', 'another cell of the row');
  assert.equal(again({ 1: ['X', 1, 1, 1], 2: ['X', 1, 1, 1] })?.changed, 2, 'another row');
  // A row that was not known stays accepted, whatever it holds.
  assert.equal(compare({ 1: [] }, { 1: ['X', 1, 1, 1] }, { accepted: new Map([['1', null]]) }).found, null);
});

test('large starts are read a few rows at a time', () => {
  const start = '00'.repeat(2 * 1024 * 1024);
  const reads: Array<{ rows: number; bytes: number }> = [];
  const found = differencesFromShown({
    page: { readAt: 'p', columns: ['a'], rows: `[${[1, 2, 3, 4, 5].map(id => `[${id},[${TAG.BLOB},"${start}",9000000]]`).join(',')}]` },
    targets: [[1], [2], [3], [4], [5]],
    isLeftOut: () => false,
    foldName: name => name,
    decode: () => { throw new Error('not a whole value'); },
    read: (idsJson, _columns, _maxUnits, [part]) => {
      const ids = JSON.parse(idsJson) as number[][];
      reads.push({ rows: ids.length, bytes: part!.bytes });
      return ids.map(([id], index) => [index, { value: new Uint8Array(0), bytes: 9000000, hex: start.slice(1) + (id === 5 ? '1' : '0'), text: null }]);
    }
  });
  assert.deepEqual(reads, [{ rows: 4, bytes: start.length / 2 }, { rows: 1, bytes: start.length / 2 }]);
  assert.deepEqual([found?.changed, found?.shown, found?.now], [1, 'a BLOB of 9,000,000 bytes', 'a different BLOB of 9,000,000 bytes']);

  // Rows without one are read as far as the row with one, so they count too.
  const counts: number[] = [];
  differencesFromShown({
    page: { readAt: 'p', columns: ['a'], rows: `[[1,[${TAG.BLOB},"${start}",9000000]],[2,[${TAG.NULL}]],[3,[${TAG.NULL}]],[4,[${TAG.NULL}]],[5,[${TAG.NULL}]],[6,[${TAG.NULL}]]]` },
    targets: [[1], [2], [3], [4], [5], [6]],
    isLeftOut: () => false,
    foldName: name => name,
    decode: () => null,
    read: (idsJson, _columns, _maxUnits, [part]) => {
      const ids = JSON.parse(idsJson) as number[][];
      counts.push(ids.length);
      return ids.map(([id], index) => [index, part ? { value: id === 1 ? new Uint8Array(0) : null, bytes: 9000000, hex: start, text: null } : null]);
    }
  });
  assert.deepEqual(counts, [4, 2]);
});

test('a row that is gone is left to the change, and a malformed comparison is refused', () => {
  assert.equal(compare({ 1: ['a', 1, 1, 1], 2: ['a', 1, 1, 1] }, { 1: ['X', 1, 1, 1] }).found, null);
  for (const rows of ['{}', '[1]', '[[1,0]]', '[[1,0,"a",0,0,0]]', '[[1,0,[9,"a"],0,0,0]]', '[[1,0,[],0,0,0]]', '[[1,0,[[6,"a"]],0,0,0]]',
    '[[1,0,[8,"0"],0,0,0]]', '[[1,0,[8,"00"],0,0,0]]', '[[1,0,[8,"zz",1],0,0,0]]', '[[1,0,[8,"00",-1],0,0,0]]', '[[1,0,[7,"00","1"],0,0,0]]', '[[1,0,[6,"a",0.5],0,0,0]]', '[[1,0,[6,1,1],0,0,0]]', '[[1,0,["8","00",1],0,0,0]]']) {
    assert.throws(() => compare({ 1: ['a', 1, 1, 1] }, { 1: ['a', 1, 1, 1] }, { rows }), /Malformed shown rows/, rows);
  }
});

test('both refusals cross the RPC as plain data, and a malformed one does not', () => {
  const error = new RowsChangedError({ question: 3, rows: 4, changed: 2, unknown: 1, column: 'b"', shown: '"x"', now: 'NULL' });
  // The message is logged, so it names no value; the question does.
  assert.equal(error.message, '2 of 4 rows have changed since they were shown. Your change was not made.');
  assert.equal(describeRowsChanged(error).map(part => (typeof part === 'string' ? part : part.name)).join(''),
    '2 of 4 rows have changed since they were shown. The first difference: column "b"" showed "x" and is now NULL. 1 of them cannot be compared.');
  const data = toRowsChangedErrorData(error)!;
  assert.deepEqual(toRowsChangedErrorData(fromRowsChangedErrorData(JSON.parse(JSON.stringify(data)))), data);
  assert.equal((fromRowsChangedErrorData(toRowsChangedErrorData(new ShownRowsNeededError())) as any).code, 'ERR_SHOWN_ROWS_NEEDED');
  for (const bad of [{ question: 0 }, { rows: '4' }, { changed: 5 }, { unknown: 3 }, { shown: 5 }, { now: 'x'.repeat(2000) }]) {
    assert.equal(toRowsChangedErrorData({ ...data, ...bad }), undefined, JSON.stringify(bad).slice(0, 40));
  }
  assert.deepEqual(describeRowsChanged({ question: 1, rows: 1, changed: 1, unknown: 1 }), ['This row cannot be compared: the page no longer has the values it showed.']);
});
