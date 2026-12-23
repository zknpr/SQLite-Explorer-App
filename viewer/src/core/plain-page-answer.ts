import { mintKeysetAnchors, type KeysetKey } from './keyset-pagination';
import { gridPageSourceRow, type GridPageColumns } from './grid-page-columns';
import type { PlainPage } from './cell-pack';
import type { ExactIntegerTextMap, KeysetAnchorSet, OversizedCellMap } from './types';

/** fetchTableData's answer for a plain page, with its columns in place of its rows. */
export interface PlainPageAnswer {
  headers: string[];
  columns: GridPageColumns;
  exactIntegerTexts?: ExactIntegerTextMap;
  oversizedCells?: OversizedCellMap;
  keysetAnchors?: KeysetAnchorSet;
}

/**
 * fetchTableData's answer for a plain page: what the stages after the read
 * answer for it, with the columns in place of the rows (the host rebuilds
 * them, desktop-host.js). The containment keeps every value of such a page
 * (plainPageFitsContainment), its oversized cells are the SQL-clipped ones,
 * its exact texts the REAL texts and those of INTEGERs outside Number's safe
 * range, and its keyset anchors are minted from the first and last source
 * rows, as the eager path mints them. That path also excludes a row whose key
 * TEXT it cannot verify, which on a plain page is a clipped one: already
 * oversized, so it mints no anchor either way.
 *
 * Shared by the WebAssembly worker (worker.js fetchTableData) and the native
 * engine's packed page, which the page reads (core/native/native-page.js), so
 * both engines answer a plain page alike.
 */
export function plainPageAnswer(
  page: PlainPage,
  headers: string[],
  keysetKey: Pick<KeysetKey, 'keyColumns' | 'nullableSortKey'> | undefined,
  keysetTag: string | undefined
): PlainPageAnswer {
  const { columns, oversizedCells, exactTexts } = page;
  let keysetAnchors;
  if (keysetKey && keysetTag !== undefined && columns.rowCount > 0) {
    const anchorRows = new Array(columns.rowCount);
    anchorRows[0] = gridPageSourceRow(columns, 0);
    anchorRows[columns.rowCount - 1] = gridPageSourceRow(columns, columns.rowCount - 1);
    keysetAnchors = mintKeysetAnchors({
      tag: keysetTag,
      key: keysetKey as KeysetKey,
      projectionColumns: headers,
      rows: anchorRows,
      oversizedCells
    });
  }
  return {
    headers,
    columns,
    exactIntegerTexts: exactTexts,
    ...(oversizedCells ? { oversizedCells } : {}),
    ...(keysetAnchors ? { keysetAnchors } : {})
  };
}
