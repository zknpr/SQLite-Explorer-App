/**
 * The two refusals of a change held against what its page showed (shown-rows.ts;
 * docs/internals/engines.md). Neither changed anything. The first asks for the
 * shown rows; the second says what is different, for the page to ask the user.
 */
export const SHOWN_ROWS_NEEDED_CODE = 'ERR_SHOWN_ROWS_NEEDED';
export const ROWS_CHANGED_CODE = 'ERR_ROWS_CHANGED';

/** The longest shown or stored value a refusal quotes, in UTF-16 units. */
export const QUOTED_VALUE_UNITS = 80;
const MAX_FIELD_UNITS = 1024;

export interface RowsChangedErrorData {
  name: 'RowsChangedError';
  code: typeof ROWS_CHANGED_CODE;
  /** Names these differences to the engine: a request with it as `anyway` goes over them, and over no others. */
  question: number;
  /** The rows the change names, those of them to ask about, and how many of these the page has no values of. */
  rows: number;
  changed: number;
  unknown: number;
  /** The first difference: a column, what the page showed there and what is stored now, each as short text. */
  column?: string;
  shown?: string;
  now?: string;
  message: string;
}

export interface ShownRowsNeededErrorData {
  name: 'ShownRowsNeededError';
  code: typeof SHOWN_ROWS_NEEDED_CODE;
  message: string;
}

export class ShownRowsNeededError extends Error {
  readonly code = SHOWN_ROWS_NEEDED_CODE;
  constructor() {
    super('The database changed after these rows were read, and the change names none of the values shown. Nothing was changed.');
    this.name = 'ShownRowsNeededError';
  }
}

type RowsChangedFields = Omit<RowsChangedErrorData, 'name' | 'code' | 'message'>;

type RowCounts = Pick<RowsChangedFields, 'rows' | 'changed'>;
const rowsAskedAbout = ({ rows, changed }: RowCounts) =>
  (rows === 1 ? 'This row' : `${changed.toLocaleString('en-US')} of ${rows.toLocaleString('en-US')} rows`);
const countChanged = ({ rows, changed }: RowCounts) =>
  `${rowsAskedAbout({ rows, changed })} no longer ${rows === 1 || changed === 1 ? 'holds' : 'hold'} what the page showed.`;

/** What changed, in the app's words and, as `{ name }` parts, the file's (modals.js confirmDestructiveAction). */
export function describeRowsChanged({ rows, changed, unknown, column, shown, now }: RowsChangedFields): Array<string | { name: string }> {
  if (column === undefined) {
    return [`${rowsAskedAbout({ rows, changed })} cannot be compared: the page has no values left that it showed ${rows === 1 ? 'of it' : 'of them'}.`];
  }
  return [
    `${countChanged({ rows, changed })} ${changed > 1 ? 'The first difference: c' : 'C'}olumn "`,
    { name: column }, '" showed ', { name: shown ?? '' }, ' and holds ', { name: now ?? '' }, ' now.',
    ...(unknown > 0 ? [` The page has no values left of ${unknown.toLocaleString('en-US')} of them.`] : [])
  ];
}

export class RowsChangedError extends Error implements RowsChangedErrorData {
  readonly code = ROWS_CHANGED_CODE;
  declare readonly name: 'RowsChangedError';
  readonly question: number;
  readonly rows: number;
  readonly changed: number;
  readonly unknown: number;
  readonly column?: string;
  readonly shown?: string;
  readonly now?: string;

  constructor(fields: RowsChangedFields) {
    // No value of a cell: the worker logs messages. The page tells them from the fields (describeRowsChanged).
    super(fields.column === undefined ? `${describeRowsChanged(fields)[0]} Nothing was changed.` : `${countChanged(fields)} Nothing was changed.`);
    this.name = 'RowsChangedError';
    this.question = fields.question;
    this.rows = fields.rows;
    this.changed = fields.changed;
    this.unknown = fields.unknown;
    if (fields.column !== undefined) {
      this.column = fields.column;
      this.shown = fields.shown;
      this.now = fields.now;
    }
  }
}

const isCount = (value: unknown, least: number): value is number => Number.isSafeInteger(value) && Number(value) >= least;
const isShortText = (value: unknown): value is string => typeof value === 'string' && value.length <= MAX_FIELD_UNITS;

/** Either refusal as plain data for the RPC answer, or undefined for any other error or a malformed one. */
export function toRowsChangedErrorData(error: unknown): RowsChangedErrorData | ShownRowsNeededErrorData | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const candidate = error as Partial<RowsChangedErrorData>;
  if (typeof candidate.message !== 'string') return undefined;
  if ((candidate.code as string) === SHOWN_ROWS_NEEDED_CODE) {
    return { name: 'ShownRowsNeededError', code: SHOWN_ROWS_NEEDED_CODE, message: candidate.message };
  }
  const { code, question, rows, changed, unknown, column, shown, now, message } = candidate;
  if (code !== ROWS_CHANGED_CODE || !isCount(question, 1) || !isCount(rows, 1) || !isCount(changed, 1) || !isCount(unknown, 0)
    || changed > rows || unknown > changed) return undefined;
  if (column !== undefined && !(isShortText(column) && isShortText(shown) && isShortText(now))) return undefined;
  return {
    name: 'RowsChangedError', code: ROWS_CHANGED_CODE, question, rows, changed, unknown, message,
    ...(column === undefined ? {} : { column, shown, now })
  };
}

export function fromRowsChangedErrorData(error: unknown): RowsChangedError | ShownRowsNeededError | undefined {
  const data = toRowsChangedErrorData(error);
  if (!data) return undefined;
  return data.code === ROWS_CHANGED_CODE ? new RowsChangedError(data as RowsChangedErrorData) : new ShownRowsNeededError();
}
