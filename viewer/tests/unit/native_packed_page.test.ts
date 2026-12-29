/**
 * The native engine's packed grid page (core/native/packed-page-frame.js,
 * core/native/native-page.js): the frame is exactly its format, and the page
 * reads a packed page into the answer decodeRow and the containment give for
 * the same rows, or declines it, never anything else. The packs here are
 * sql.js's sqlite_explorer_cell_pack, the same C the native runtime runs
 * (src/runtime/query-plan.c); the native lane checks the real sidecar's pages
 * against its own JSON rows.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';
import { buildCellContainmentQuery, decodeCellContainment } from '../../src/core/cell-containment';
import { buildCellPackWrappedQuery, CellPackDecoder } from '../../src/core/cell-pack';
import { withGridPageRows } from '../../src/core/grid-page-columns';
import { normalizeIntegerRowsForTransport } from '../../src/core/integer-utils';
import { decodeKeysetAnchor, mintKeysetAnchors } from '../../src/core/keyset-pagination';
import {
  encodePackedPageFrame,
  isPackedPagePayload,
  MAX_PACKED_PAGE_CHUNKS,
  MAX_PACKED_PAGE_HEAD_BYTES,
  parsePackedPagePayload
} from '../../core/native/packed-page-frame.js';
import { exchangeNativePage, nativePageResponse, NATIVE_PAGE_DECLINED, readPackedPage } from '../../core/native/native-page.js';
import { answerWasLost } from '../../core/native/native-transfer.js';
import { encodeFrameValue } from '../../core/native/frame-codec.js';

const FRAME_CAP = 16 * 1024 * 1024;

async function sqlJs() {
  const SQL = await initSqlJs();
  assert.equal((SQL as unknown as { _sqlite_explorer_register_query_plan(): number })._sqlite_explorer_register_query_plan(), 0);
  return SQL;
}

interface PageRequest {
  sql: string;
  columnCount: number;
  limit: number;
  maxInlineCellBytes?: number;
  maxPageResponseBytes?: number;
  keyset?: { keyColumns: string[]; nullableSortKey: boolean; tag: string };
}

/**
 * What the sidecar sends for one page (worker.js fetchTableData, packed): the
 * page's packs, laid in a frame with the head the sidecar writes. Also the
 * containment query and the packs, for the eager decode to compare with.
 */
async function packedPage(setup: string, request: PageRequest, messageId = 'rpc_1') {
  const SQL = await sqlJs();
  const db = new SQL.Database();
  try {
    db.exec(setup);
    const options = { limit: request.limit, maxInlineCellBytes: request.maxInlineCellBytes ?? 1024 * 1024, maxPageResponseBytes: request.maxPageResponseBytes ?? FRAME_CAP };
    const query = buildCellContainmentQuery(request.sql, request.columnCount, options, Array.from({ length: request.columnCount }, (_, i) => i), 'checked', true, true);
    const headers = db.exec(request.sql.replace(/ LIMIT \d+ OFFSET \d+$/, ' LIMIT 0'))[0]?.columns
      ?? (db.prepare(request.sql).getColumnNames());
    const result = db.exec(buildCellPackWrappedQuery(request.sql, query, true))[0];
    const rows = (result?.values ?? []).map((row) => row.map((blob) => blob as Uint8Array));
    const chunkCount = Math.ceil(request.columnCount / 100);
    const chunkBytes = rows.reduce((sum, row) => sum + row.reduce((s, blob) => s + blob.length, 0), 0);
    const head = {
      messageId,
      headers,
      inlineCellBytes: query.effectiveInlineCellBytes,
      realTextChunks: query.numericTransport.packedRealTextColumnCount ?? 0,
      maxPageResponseBytes: options.maxPageResponseBytes,
      ...(request.keyset ? { keysetKey: { keyColumns: request.keyset.keyColumns, nullableSortKey: request.keyset.nullableSortKey }, keysetTag: request.keyset.tag } : {})
    };
    const frame = encodePackedPageFrame(head, rows, chunkCount, chunkBytes, FRAME_CAP);
    return { payload: frame.subarray(4), frame, head, query, rows, headers };
  } finally {
    db.close();
  }
}

/** decodeRow, the normalization and the containment over the same packs: the eager answer. */
function eager(query: ReturnType<typeof buildCellContainmentQuery>, rows: Uint8Array[][], rowId = false) {
  const decoder = new CellPackDecoder(query);
  const decoded = rows.map((row, index) => {
    const starts: number[] = [];
    const lengths: number[] = [];
    let total = 0;
    for (const blob of row) { starts.push(total); lengths.push(blob.length); total += blob.length; }
    const bytes = new Uint8Array(total);
    row.forEach((blob, chunk) => bytes.set(blob, starts[chunk]));
    return decoder.decodeRow(bytes, new DataView(bytes.buffer), starts, lengths, index);
  });
  const normalized = normalizeIntegerRowsForTransport(decoded, undefined, undefined, rowId ? 0 : undefined, undefined, undefined, decoder.exactTexts);
  const contained = decodeCellContainment(normalized.rows, query.valueColumnCount, normalized.exactIntegerTexts, undefined, query.metadataMayBeNull);
  return { rows: contained.rows, oversizedCells: contained.oversizedCells, exactIntegerTexts: contained.exactIntegerTexts, decoded };
}

const PLAIN = "CREATE TABLE plain (id INTEGER PRIMARY KEY, i INTEGER, r REAL, t TEXT, n); " +
  "INSERT INTO plain(id, i, r, t, n) VALUES " +
  "(1, 9007199254740991, 11.0, 'ascii', NULL), (2, -9007199254740991, -0.0, '', 5), (3, 0, 1e21, '東京😀', 'x'), " +
  "(4, 42, 0.1, 'Ünïcödé', 2.5), (5, -7, 1e300, printf('%.*c', 40, 'y'), NULL), (6, 1, 2.5e-7, 'a|b:c~d', -1), " +
  "(7, NULL, NULL, NULL, NULL), (8, 3, 123456789.123, 'tab\tnew\nline', 0)";
const PAGE = (limit = 50, offset = 0) => `SELECT * FROM "main"."plain" LIMIT ${limit} OFFSET ${offset}`;

describe('the packed page frame', () => {
  it('round-trips the chunks it is given, row by row', async () => {
    const { frame, payload, rows, head } = await packedPage(PLAIN, { sql: PAGE(), columnCount: 5, limit: 50 });
    assert.equal(new DataView(frame.buffer, frame.byteOffset).getUint32(0), payload.length, 'the frame header counts the payload');
    assert.ok(isPackedPagePayload(payload));
    const parsed = parsePackedPagePayload(payload);
    assert.deepEqual(parsed.head, head);
    assert.equal(parsed.rowCount, 8);
    assert.equal(parsed.chunkCount, 1);
    rows.forEach((row, index) => {
      assert.deepEqual(payload.subarray(parsed.starts[index], parsed.starts[index] + parsed.lengths[index]), row[0]);
    });
  });

  it('refuses any payload that is not exactly the format', async () => {
    const { payload } = await packedPage(PLAIN, { sql: PAGE(3), columnCount: 5, limit: 3 });
    const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const headLength = view(payload).getUint32(8);
    const table = 12 + headLength;
    const cases: Array<[string, (bytes: Uint8Array) => Uint8Array]> = [
      ['no packed page magic', (b) => { b[0] = 0x7b; return b; }],
      ['unknown version', (b) => { b[4] = 2; return b; }],
      ['unknown version', (b) => { b[7] = 1; return b; }],
      ['head length out of bounds', (b) => { view(b).setUint32(8, 1); return b; }],
      ['head length out of bounds', (b) => { view(b).setUint32(8, MAX_PACKED_PAGE_HEAD_BYTES + 1); return b; }],
      ['head is not JSON', (b) => { b[12] = 0x78; return b; }],
      ['chunk count out of bounds', (b) => { view(b).setUint32(table + 4, 0); return b; }],
      ['chunk count out of bounds', (b) => { view(b).setUint32(table + 4, MAX_PACKED_PAGE_CHUNKS + 1); return b; }],
      ['more chunks than bytes', (b) => { view(b).setUint32(table, 1_000_000); return b; }],
      ['chunk 0 out of bounds', (b) => { view(b).setUint32(table + 8, 5); return b; }],
      ['chunk 0 out of bounds', (b) => { view(b).setUint32(table + 8, 1 << 30); return b; }],
      ['bytes after the last chunk', (b) => { const out = new Uint8Array(b.length + 1); out.set(b); return out; }],
      ['out of bounds', (b) => b.subarray(0, b.length - 1)]
    ];
    for (const [message, mutate] of cases) {
      assert.throws(() => parsePackedPagePayload(mutate(payload.slice())), (error: Error) => error.message.includes(message), message);
    }
    const arrayHead = new TextEncoder().encode('[1]');
    const bad = new Uint8Array(12 + arrayHead.length + 8);
    bad.set([0x53, 0x58, 0x50, 0x4b, 1, 0, 0, 0]);
    view(bad).setUint32(8, arrayHead.length);
    bad.set(arrayHead, 12);
    view(bad).setUint32(12 + arrayHead.length + 4, 1);
    assert.throws(() => parsePackedPagePayload(bad), /head is not an object/);
  });

  it('writes nothing past a bound or for chunks it was not counted', () => {
    const chunk = new Uint8Array([1, 1, 7, 0, 0, 0, 0]);
    const ok = encodePackedPageFrame({ messageId: 'm' }, [[chunk]], 1, 7, FRAME_CAP);
    assert.equal(parsePackedPagePayload(ok.subarray(4)).rowCount, 1);
    assert.throws(() => encodePackedPageFrame({ messageId: 'x'.repeat(MAX_PACKED_PAGE_HEAD_BYTES) }, [[chunk]], 1, 7, FRAME_CAP), /head is/);
    assert.throws(() => encodePackedPageFrame({ messageId: 'm' }, [[chunk]], 1, 7, 40), /frame cap/);
    assert.throws(() => encodePackedPageFrame({ messageId: 'm' }, [[chunk]], 0, 7, FRAME_CAP), /chunks/);
    assert.throws(() => encodePackedPageFrame({ messageId: 'm' }, [[chunk]], 1, 8, FRAME_CAP), /counted/);
    assert.throws(() => encodePackedPageFrame({ messageId: 'm' }, [[chunk.subarray(0, 5)]], 1, 5, FRAME_CAP), /cell_pack BLOB/);
    assert.throws(() => encodePackedPageFrame({ messageId: 'm' }, [['x' as unknown as Uint8Array]], 1, 7, FRAME_CAP), /cell_pack BLOB/);
  });
});

describe('the page reading a packed page', () => {
  it('answers a plain page with the rows decodeRow and the containment answer', async () => {
    for (const request of [
      { sql: PAGE(), columnCount: 5, limit: 50 },
      { sql: PAGE(3, 2), columnCount: 5, limit: 3 },
      // Clipped TEXT: previews, their stored lengths as oversized cells.
      { sql: PAGE(), columnCount: 5, limit: 50, maxInlineCellBytes: 16 },
      // A small page budget: SQL clips every cell to fit it.
      { sql: PAGE(), columnCount: 5, limit: 50, maxPageResponseBytes: 40 }
    ]) {
      const { payload, query, rows, headers } = await packedPage(PLAIN, request, 'rpc_7');
      const response = nativePageResponse(payload, 'rpc_7');
      assert.equal(response.content.success, true);
      assert.notEqual(response.content.data, NATIVE_PAGE_DECLINED, JSON.stringify(request));
      const page = withGridPageRows(response.content.data) as Record<string, unknown>;
      const expected = eager(query, rows);
      assert.deepEqual(page.headers, headers);
      assert.deepEqual(page.rows, expected.rows, JSON.stringify(request));
      assert.deepEqual(page.oversizedCells, expected.oversizedCells, JSON.stringify(request));
      assert.deepEqual(page.exactIntegerTexts, expected.exactIntegerTexts, JSON.stringify(request));
    }
  });

  it('reads a page past one pack of 100 values, and an empty page', async () => {
    const columns = Array.from({ length: 130 }, (_, index) => `c${index}`);
    const setup = `CREATE TABLE wide (${columns.join(', ')}); ` +
      'WITH RECURSIVE s(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM s WHERE i < 40) ' +
      `INSERT INTO wide SELECT ${columns.map((_, index) => (index % 4 === 0 ? `i * ${index}` : index % 4 === 1 ? `'t' || i || '-${index}'` : index % 4 === 2 ? `i * 0.5 + ${index}` : 'NULL')).join(', ')} FROM s; ` +
      'CREATE TABLE empty (a INTEGER, b TEXT)';
    const wide = await packedPage(setup, { sql: 'SELECT * FROM "main"."wide" LIMIT 40 OFFSET 0', columnCount: 130, limit: 40 });
    assert.equal(parsePackedPagePayload(wide.payload).chunkCount, 2);
    const page = withGridPageRows(readPackedPage(wide.payload)) as unknown as Record<string, unknown>;
    assert.deepEqual(page.rows, eager(wide.query, wide.rows).rows);
    const empty = await packedPage(setup, { sql: 'SELECT * FROM "main"."empty" LIMIT 40 OFFSET 0', columnCount: 2, limit: 40 });
    assert.deepEqual(withGridPageRows(readPackedPage(empty.payload)), { headers: ['a', 'b'], rows: [], exactIntegerTexts: undefined });
  });

  it('mints the keyset anchors the eager path mints', async () => {
    const keyset = { keyColumns: ['rowid'], nullableSortKey: false, tag: '[1,"plain",null,"ASC",3,[],null,null]' };
    const sql = 'SELECT "rowid" AS "rowid", "id", "i", "r", "t", "n" FROM "main"."plain" ORDER BY "rowid" ASC LIMIT 3 OFFSET 0';
    const { payload, query, rows, headers } = await packedPage(PLAIN, { sql, columnCount: 6, limit: 3, keyset });
    const page = readPackedPage(payload)!;
    const expected = mintKeysetAnchors({ tag: keyset.tag, key: { ...keyset, direction: 'ASC' }, projectionColumns: headers, rows: eager(query, rows).decoded });
    assert.ok(expected?.first && expected.last);
    assert.deepEqual(page.keysetAnchors, expected);
  });

  it('declines every page the plain-page reader does not read', async () => {
    for (const [setup, why] of [
      ["CREATE TABLE b (v TEXT); INSERT INTO b VALUES ('a' || char(0) || 'b')", 'TEXT holding NUL'],
      ["CREATE TABLE b (v TEXT); INSERT INTO b VALUES (char(65279) || 'x')", 'BOM-leading TEXT'],
      ["CREATE TABLE b (v TEXT); INSERT INTO b VALUES (CAST(x'ff41fe' AS TEXT))", 'malformed UTF-8']
    ]) {
      const { payload } = await packedPage(setup, { sql: 'SELECT * FROM "main"."b" LIMIT 10 OFFSET 0', columnCount: 1, limit: 10 });
      assert.equal(readPackedPage(payload), undefined, why);
      assert.equal(nativePageResponse(payload, 'rpc_1').content.data, NATIVE_PAGE_DECLINED, why);
    }
  });

  it('reads BLOBs, clipped ones too, and INTEGERs past 2^53 into the eager answer', async () => {
    const setup = "CREATE TABLE b (id INTEGER PRIMARY KEY, v, w); INSERT INTO b VALUES " +
      "(-9223372036854775808, x'', 9007199254740993), (1, x'00', -9007199254740992), (2, zeroblob(16), x'ff'), " +
      "(3, zeroblob(17), 'text'), (9007199254740992, x'00ff10', 9223372036854775807)";
    const keyset = { keyColumns: ['rowid'], nullableSortKey: false, tag: 't' };
    const { payload, query, rows, headers, head } = await packedPage(setup, {
      sql: 'SELECT "rowid" AS "rowid", "v", "w" FROM "main"."b" ORDER BY "rowid" ASC LIMIT 10 OFFSET 0', columnCount: 3, limit: 10, maxInlineCellBytes: 16, keyset
    });
    // Without the worker's word that the first column is the table's rowid, a big one there is not read.
    assert.equal(readPackedPage(payload), undefined);
    const bytes = rows.reduce((sum, row) => sum + row[0].length, 0);
    const page = readPackedPage(encodePackedPageFrame({ ...head, rowId: true }, rows, 1, bytes, FRAME_CAP).subarray(4))!;
    const expected = eager(query, rows, true);
    const read = withGridPageRows(page) as unknown as Record<string, unknown>;
    assert.deepEqual(read.rows, expected.rows);
    assert.deepEqual(read.oversizedCells, expected.oversizedCells);
    assert.deepEqual(read.oversizedCells, { 3: { 1: { storageClass: 'blob', byteLength: 17 } } });
    assert.deepEqual(read.exactIntegerTexts, expected.exactIntegerTexts);
    assert.deepEqual((read.rows as unknown[][]).map((row) => row[0]), ['-9223372036854775808', 1, 2, 3, '9007199254740992']);
    const anchors = mintKeysetAnchors({ tag: 't', key: { ...keyset, direction: 'ASC' }, projectionColumns: headers, rows: expected.decoded });
    assert.ok(anchors?.first && anchors.last);
    assert.deepEqual(page.keysetAnchors, anchors);
    assert.deepEqual(decodeKeysetAnchor(anchors.last), { tag: 't', values: ['9007199254740992'], valueClasses: ['integer'] });
  });

  it('refuses a head it does not accept, and a page for another request', async () => {
    const { payload, head, rows } = await packedPage(PLAIN, { sql: PAGE(), columnCount: 5, limit: 50 });
    const reframed = (changes: Record<string, unknown>) => {
      const bytes = rows.reduce((sum, row) => sum + row[0].length, 0);
      return encodePackedPageFrame({ ...head, ...changes }, rows, 1, bytes, FRAME_CAP).subarray(4);
    };
    for (const [changes, message] of [
      [{ headers: 'a' }, 'columns are not a list'],
      [{ headers: [] }, 'columns are not a list'],
      [{ headers: Array.from({ length: 101 }, (_, i) => `c${i}`) }, 'one chunk per 100 columns'],
      [{ inlineCellBytes: 2 ** 21 }, 'cell window'],
      [{ inlineCellBytes: -1 }, 'cell window'],
      [{ realTextChunks: 2 }, 'REAL text chunks'],
      [{ maxPageResponseBytes: 0 }, 'page budget'],
      [{ maxPageResponseBytes: FRAME_CAP + 1 }, 'page budget'],
      [{ rowId: true }, 'rowid column'],
      [{ rowId: 1, headers: ['rowid', 'i', 'r', 't', 'n'] }, 'rowid column'],
      [{ keysetTag: 't' }, 'keyset key'],
      [{ keysetKey: { keyColumns: [], nullableSortKey: false }, keysetTag: 't' }, 'keyset key'],
      [{ keysetKey: { keyColumns: ['rowid'], nullableSortKey: 1 }, keysetTag: 't' }, 'keyset key']
    ] as Array<[Record<string, unknown>, string]>) {
      assert.throws(() => nativePageResponse(reframed(changes), head.messageId), (error: Error) => error.message.includes(message), message);
    }
    assert.throws(() => nativePageResponse(payload, 'rpc_2'), /answers another request/);
    assert.equal(nativePageResponse(reframed({ sessionsLost: 3 }), head.messageId).content.sessionsLost, 3, 'the sidecar\'s word on its sessions');
  });

  it('decodes a JSON answer as native_rpc does, and marks a failed or undecodable answer lost', async () => {
    const envelope = { channel: 'rpc', content: { kind: 'response', messageId: 'rpc_3', success: true, data: { headers: ['b'], rows: [[new Uint8Array([1, 2])]] } } };
    const json = new TextEncoder().encode(JSON.stringify(encodeFrameValue(envelope)));
    assert.deepEqual(nativePageResponse(json, 'rpc_3'), envelope);
    const call = (read: () => Promise<Uint8Array>, alive = () => true) =>
      exchangeNativePage({ method: 'fetchTableData', messageId: 'rpc_3', envelopeJson: '{}', read, alive });
    assert.deepEqual(await call(async () => json), envelope);
    await assert.rejects(call(async () => { throw new Error('ERR_NATIVE_RPC_TIMEOUT: gone'); }), (error: Error) => answerWasLost(error) && /RPC_TIMEOUT/.test(error.message));
    await assert.rejects(call(async () => new Uint8Array([0x53, 0x58, 0x50, 0x4b, 9])), (error: Error) => answerWasLost(error) && /undecodable/.test(error.message));
    await assert.rejects(call(async () => new TextEncoder().encode('{"chan')), (error: Error) => answerWasLost(error));
    let read = 0;
    await assert.rejects(call(async () => { read++; return json; }, () => false), /abandoned before it was sent/);
    assert.equal(read, 0, 'a call failed before its turn reads nothing');
  });
});
