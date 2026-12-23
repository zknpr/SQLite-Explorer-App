/**
 * How to read a filtered page sorted by an indexed column.
 *
 * SQLite walks the index, whose order the page needs, and looks every row up
 * in the table to test the filter until the page is full. With a filter that
 * matches much, that ends after a few thousand rows. With one that matches
 * little it goes on through the table by random lookups, each up to 20 times
 * the cost of a row in a scan of the table, which sorts the few matches.
 *
 * Neither the matches nor the cost of a lookup is known beforehand (it hangs on
 * how far the index follows the table, the rows' size and what is cached), so
 * this walks the index in steps, timing them against a sample of the scan, and
 * gives the walk up only once it has cost WALK_SCANS scans and is expected to
 * need more than another one. So a page costs at most 1 + 1 / WALK_SCANS times
 * the walk to its end, whatever the filter and the data, as far as the clock
 * and the sample tell; where the matches lie evenly it costs no more than that
 * walk.
 */
import { buildRowIdLookupSelect } from './keyset-pagination';
import { escapeIdentifier } from './sql-utils';
import type { CellValue } from './types';

/**
 * Rows walked first. A filter that by them fills the page within FIRST_ROWS, or
 * within one row in SHORT_WALK of the table, is left to SQLite: at the dearest
 * lookup measured that walk costs about a scan. A wrong guess here costs these
 * rows, and otherwise what the page cost without this module.
 */
const PEEK_ROWS = 1_000;
const SHORT_WALK = 15;
/** Rows walked before the scan is sampled: 3 to 50 ms at the costs measured. */
const FIRST_ROWS = 20_000;
/** Rows of each of the sample's three slices, at a quarter, half and three quarters of the rowids. */
const SAMPLE_ROWS = 2_000;
/** Scans the walk may cost before a scan replaces it. */
const WALK_SCANS = 2;
/** The least a sample is taken to last: a page's clock may step by a millisecond. */
const SAMPLE_MIN_MS = 0.5;

/** The first `limit` matches of a filter in the order of an index, from its start or from a seek's. */
export interface FilteredSortPage {
  /** The table, escaped and qualified. */
  escapedTable: string;
  /** The page's ORDER BY: the sort column, then the rowid. */
  keyColumns: readonly string[];
  /** The direction the index is walked in: against the page's own for one read backwards. */
  direction: 'ASC' | 'DESC';
  filterSql: string;
  filterParams: readonly CellValue[];
  /** The range the page's seek starts the walk in. */
  range?: { sql: string; params: readonly CellValue[] };
  limit: number;
}

export interface FilteredSortInput extends FilteredSortPage {
  /** The table's row count when last taken; the span of its rowids stands in for it. */
  knownRows?: number;
  /** Runs one statement and answers its only row. */
  read(sql: string, params: readonly CellValue[]): readonly unknown[];
  now(): number;
}

/**
 * undefined: as SQLite reads it, by the index. rowIds: the page's rows, found,
 * comma separated. scan: by the table, without the index.
 */
export type FilteredSortRead = { rowIds: string } | { scan: true } | undefined;

/** The page's statement for a read other than SQLite's own, its select list qualified with ROW_ID_LOOKUP_ROW. */
export function buildFilteredSortSelect(
  page: FilteredSortPage,
  found: NonNullable<FilteredSortRead>,
  selectListSql: string,
  direction: 'ASC' | 'DESC'
): { sql: string; params: CellValue[] } {
  const { escapedTable, keyColumns } = page;
  const select = (whereSql: string, innerDirection: 'ASC' | 'DESC') => buildRowIdLookupSelect({
    selectListSql,
    escapedTable,
    notIndexed: true,
    whereSql,
    keyColumns,
    innerDirection,
    outerDirection: direction,
    pageSql: ` LIMIT ${page.limit} OFFSET 0`
  });
  if ('rowIds' in found) {
    // The pragma schema holds SQLite's own json_each, never the file's. SQL adds the
    // brackets: the native engine's binder refuses a long text a template put together.
    return {
      sql: select(` WHERE ${escapedTable}."rowid" IN (SELECT value FROM pragma.json_each('[' || ? || ']'))`, direction),
      params: [found.rowIds]
    };
  }
  return {
    sql: select(` WHERE ${[page.filterSql, ...(page.range ? [page.range.sql] : [])].join(' AND ')}`, page.direction),
    params: [...page.filterParams, ...(page.range?.params ?? [])]
  };
}

export function readFilteredSort(input: FilteredSortInput): FilteredSortRead {
  const { escapedTable, limit, read, now } = input;
  const key = (column: string) => `${escapedTable}.${escapeIdentifier(column)}`;
  const rowId = key(input.keyColumns[input.keyColumns.length - 1]);
  const where = input.range ? ` WHERE ${input.range.sql}` : '';
  const rangeParams = input.range?.params ?? [];
  const order = input.keyColumns.map(column => `${key(column)} ${input.direction}`).join(', ');
  const lists: string[] = [];
  let walked = 0;
  let found = 0;

  /** Walks the next rows of the index (-1: the rest), testing the filter on each until the page is full. */
  const walk = (rows: number): void => {
    const [count, list] = read(
      `SELECT count(*), group_concat("k") FROM (SELECT "k" FROM (SELECT ${rowId} AS "k", (${input.filterSql}) AS "m" ` +
        `FROM ${escapedTable}${where} ORDER BY ${order} LIMIT ${rows} OFFSET ${walked}) WHERE "m" LIMIT ${limit - found} OFFSET 0)`,
      [...input.filterParams, ...rangeParams]
    );
    if (Number(count) > 0) lists.push(String(list));
    found += Number(count);
    walked += Math.max(0, rows);
  };
  const filled = () => found >= limit;
  /** Whether the walk has read the whole range. OFFSET skips index entries, no rows. */
  const ended = () => Number(read(
    `SELECT EXISTS (SELECT 1 FROM ${escapedTable}${where} ORDER BY ${order} LIMIT 1 OFFSET ${walked})`, rangeParams
  )[0]) === 0;
  const page = (): FilteredSortRead => ({ rowIds: lists.join(',') });

  const first = `(SELECT min("rowid") FROM ${escapedTable})`;
  const span = `((SELECT max("rowid") FROM ${escapedTable}) * 1.0 - ${first})`;
  const rows = input.knownRows ?? Number(read(`SELECT ${span} + 1`, [])[0]);
  if (rows <= FIRST_ROWS) return undefined;

  walk(PEEK_ROWS);
  if (filled() || found * Math.max(FIRST_ROWS, rows / SHORT_WALK) >= limit * walked) return undefined;
  let started = now();
  walk(FIRST_ROWS - PEEK_ROWS);
  let spent = now() - started;
  if (filled() || ended()) return page();

  let sampled = 0;
  started = now();
  for (const at of [0.25, 0.5, 0.75]) {
    sampled += Number(read(
      `SELECT count(*), sum("m") FROM (SELECT (${input.filterSql}) AS "m" FROM ${escapedTable} NOT INDEXED ` +
        `WHERE "rowid" >= CAST(${first} + ${span} * ${at} AS INTEGER) ORDER BY ${rowId} LIMIT ${SAMPLE_ROWS} OFFSET 0)`,
      input.filterParams
    )[0]);
  }
  const scan = Math.max(SAMPLE_MIN_MS, now() - started) / Math.max(1, sampled) * rows;

  // The rest of the walk is what SQLite would do by itself: never dearer.
  const finish = (): FilteredSortRead => {
    walk(-1);
    return page();
  };
  const timedRows = () => walked - PEEK_ROWS;
  const perRow = spent / timedRows();
  // At WALK_SCANS less than a scan would be left: the same answer, without a stop on the way.
  if (!(spent + (rows - walked) * perRow > (WALK_SCANS + 1) * scan)) return finish();
  const next = Math.floor((WALK_SCANS * scan - spent) / perRow);
  if (next > 0) {
    started = now();
    walk(next);
    spent += now() - started;
    if (filled() || ended()) return page();
  }
  const rest = Math.min(rows - walked, found > 0 ? (limit - found) * walked / found : Infinity);
  return rest * spent / timedRows() <= scan ? finish() : { scan: true };
}
