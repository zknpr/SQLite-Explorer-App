/**
 * Rows deleted, added and imported in tables of many columns, with their undo
 * and redo, up to the widest row undo can keep. SQLite refuses an expression
 * more than 1,000 deep, which one term a column in a flat chain reaches. Run
 * with the grid's table reads (table-read-cases.mjs) on both engines.
 */
import { encodeRowIds } from '../../../src/core/history-codec.ts';

const expect = (condition, message) => { if (!condition) throw new Error(message); };
const wideSchema = (width) => {
  const names = Array.from({ length: width - 1 }, (_, index) => `c${index}`);
  return `CREATE TABLE w (id INTEGER PRIMARY KEY, ${names.join(', ')}); ` +
    `INSERT INTO w (id, c0, c1, ${names.at(-1)}) VALUES (1, 'one', 1.5, 'end'), (2, 'two', x'02', 'end'), (3, NULL, 9007199254740993, 'end');`;
};
const changes = (width) => [
  ['a delete', (engine) => engine.invoke('deleteRows', 'w', encodeRowIds([2, 3])), 1],
  ['an added row', (engine) => engine.invoke('insertRowWithHistory', 'w', { c0: 'new' }, null, null), 4],
  ['an import', (engine) => engine.invoke('importRows', 'w', [{ c0: 'a' }, { c0: 'b', [`c${width - 2}`]: 2 }], {}), 5]
];
const stateOf = async (engine) =>
  JSON.stringify((await engine.invoke('runConsole', 'SELECT count(*), group_concat(quote(id) || quote(c0) || quote(c1)) FROM w')).results[0].rows[0]);

export const WIDE_ROW_CASES = [
  ...[495, 496, 1200, 1998].map((width) => ({
    name: `rows of a table of ${width} columns are deleted, added and imported, undone and redone`,
    schema: wideSchema(width),
    async run(engine) {
      for (const [what, change, count] of changes(width)) {
        const before = await stateOf(engine);
        const { history } = await change(engine);
        const after = await stateOf(engine);
        expect(after.startsWith(`[${count},`), `${what} left ${after}`);
        for (const [step, method, expected] of [['undo', 'undoHistoryEntry', before], ['redo', 'redoHistoryEntry', after], ['second undo', 'undoHistoryEntry', before]]) {
          await engine.invoke(method, history.id).catch((error) => { throw new Error(`the ${step} of ${what}: ${error.message}`); });
          const state = await stateOf(engine);
          expect(state === expected, `the ${step} of ${what} left ${state} instead of ${expected}`);
        }
      }
    }
  })),
  {
    name: 'rows of a table wider than undo can keep are not changed, and the refusal says why',
    schema: wideSchema(1999),
    async run(engine) {
      const before = await stateOf(engine);
      for (const [what, change] of changes(1999)) {
        const refusal = await change(engine).then(() => 'none', (error) => String(error.message));
        expect(/has 1999 columns, and undo can keep at most 1998 of a row/.test(refusal), `${what}: ${refusal}`);
        expect(await stateOf(engine) === before, `${what} changed the table`);
      }
    }
  }
];
