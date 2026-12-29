/**
 * The page half of the native engine's packed grid page
 * (packed-page-frame.js): what desktop-host.js makes of a native_read_page
 * answer. A packed page is read with the WebAssembly engine's plain-page
 * reader (cell-pack.ts readPlainRow, finishPlainPage), held to the same
 * containment (plainPageFitsContainment) and answered the same way
 * (plain-page-answer.ts), so a native page the reader accepts is the answer
 * the WebAssembly worker gives for that page. Any page it does not accept,
 * at any row, is declined (NATIVE_PAGE_DECLINED), and the host asks again
 * without the packed option: that request is answered as before, as rows.
 *
 * Nothing here trusts the sidecar's bytes. The shell has checked the frame's
 * structure (native.rs packed_page_key); parsePackedPagePayload checks it
 * again, every head field is checked before it is used, and readPlainRow
 * bounds every read against the chunk it is in.
 */
import { isPackedPagePayload, parsePackedPagePayload } from './packed-page-frame.js';
import { decodeFrameValue } from './frame-codec.js';
import { noteLostAnswer } from './native-transfer.js';
import { CellPackDecoder } from '../../src/core/cell-pack.ts';
import {
    DEFAULT_MAX_INLINE_CELL_BYTES,
    DEFAULT_MAX_PAGE_RESPONSE_BYTES,
    HELPER_METADATA_CHUNK_COLUMNS,
    plainPageFitsContainment
} from '../../src/core/cell-containment.ts';
import { plainPageAnswer } from '../../src/core/plain-page-answer.ts';

/** What a declined packed page resolves its call with: ask again for rows. */
export const NATIVE_PAGE_DECLINED = Symbol('sqlite-explorer.native-page-declined');

const malformed = (detail) => new Error(`The native engine's packed page is malformed: ${detail}`);
const isSafeCount = (value, max) => Number.isSafeInteger(value) && value >= 0 && value <= max;

/**
 * The page's own reading of a packed page's head: the columns, the decoder's
 * parameters and the keyset key, each checked. Throws on any other head.
 */
function readHead(head, chunkCount) {
    const { headers, inlineCellBytes, realTextChunks, maxPageResponseBytes, rowId, keysetKey, keysetTag, dataVersion } = head;
    if (!Array.isArray(headers) || headers.length < 1 || !headers.every((name) => typeof name === 'string')) {
        throw malformed('its columns are not a list of names');
    }
    if (chunkCount !== Math.ceil(headers.length / HELPER_METADATA_CHUNK_COLUMNS)) {
        throw malformed('its rows do not have one chunk per 100 columns');
    }
    if (!isSafeCount(inlineCellBytes, DEFAULT_MAX_INLINE_CELL_BYTES)) throw malformed('its cell window is out of bounds');
    if (realTextChunks !== 0 && realTextChunks !== chunkCount) throw malformed('its REAL text chunks do not match its rows');
    if (!isSafeCount(maxPageResponseBytes, DEFAULT_MAX_PAGE_RESPONSE_BYTES) || maxPageResponseBytes === 0) {
        throw malformed('its page budget is out of bounds');
    }
    const namedRowId = headers[0].toLowerCase() === 'rowid';
    if (rowId !== undefined && (rowId !== true || !namedRowId)) throw malformed('its rowid column is not one');
    // The worker says whether a first column named rowid is the table's own.
    const bigRowId = !namedRowId ? undefined : rowId === true ? 'exact' : 'unknown';
    let key;
    if (keysetKey !== undefined || keysetTag !== undefined) {
        if (typeof keysetTag !== 'string' || keysetKey === null || typeof keysetKey !== 'object'
            || !Array.isArray(keysetKey.keyColumns) || keysetKey.keyColumns.length < 1
            || !keysetKey.keyColumns.every((name) => typeof name === 'string')
            || typeof keysetKey.nullableSortKey !== 'boolean') {
            throw malformed('its keyset key is not one');
        }
        key = { keyColumns: keysetKey.keyColumns, nullableSortKey: keysetKey.nullableSortKey };
    }
    if (dataVersion !== undefined && (typeof dataVersion !== 'string' || dataVersion.length < 1 || dataVersion.length > 64)) {
        throw malformed('its version of the file is not one');
    }
    return { headers, inlineCellBytes, realTextChunks, maxPageResponseBytes, bigRowId, keysetKey: key, keysetTag, dataVersion };
}

/**
 * The containment query a packed page was read with, as far as
 * CellPackDecoder's plain-page reading uses one: the value count, the cell
 * window and whether REAL texts were packed. A page declined here is asked
 * for again rather than decoded by decodeRow, so no raw-TEXT slots.
 */
function plainPageQuery({ headers, inlineCellBytes, realTextChunks }) {
    return {
        rawTextTransport: 'checked',
        metadataMayBeNull: true,
        metadataTrailer: false,
        valueColumnCount: headers.length,
        effectiveInlineCellBytes: inlineCellBytes,
        numericTransport: { packedRealTextColumnCount: realTextChunks },
        rawTextColumnStart: headers.length + 1,
        rawTextColumnIndices: [],
        rawTextColumnCount: 0
    };
}

/**
 * A packed page payload as its fetchTableData answer (columns in place of
 * rows, as the WebAssembly worker sends a plain page), or undefined when the
 * plain-page reader declines it. Throws when the payload is malformed.
 */
export function readPackedPage(payload, parsed = parsePackedPagePayload(payload)) {
    const { head, rowCount, chunkCount, starts, lengths } = parsed;
    const read = readHead(head, chunkCount);
    const decoder = new CellPackDecoder(plainPageQuery(read));
    // Declined pages are asked for again, never decoded from copies; the
    // buffers are sized from the page itself.
    decoder.startPlainPage({ keepRows: false, cells: rowCount * read.headers.length, textBytes: payload.length, bigRowId: read.bigRowId });
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const rowStarts = new Array(chunkCount);
    const rowLengths = new Array(chunkCount);
    for (let row = 0; row < rowCount; row++) {
        for (let chunk = 0; chunk < chunkCount; chunk++) {
            rowStarts[chunk] = starts[row * chunkCount + chunk];
            rowLengths[chunk] = lengths[row * chunkCount + chunk];
        }
        if (!decoder.readPlainRow(payload, view, rowStarts, rowLengths)) {
            decoder.endPlainPage();
            return undefined;
        }
    }
    const page = decoder.finishPlainPage();
    decoder.endPlainPage();
    if (!page || !plainPageFitsContainment({
        rowCount: page.columns.rowCount,
        columnCount: page.columns.columnCount,
        textCells: page.textCells,
        textBytes: page.textBytes,
        scalarCells: page.scalarCells,
        blobLengths: page.columns.blobLengths,
        oversizedCells: page.oversizedCells,
        exactIntegerTexts: page.exactTexts,
        maxPageResponseBytes: read.maxPageResponseBytes
    })) {
        return undefined;
    }
    return {
        ...plainPageAnswer(page, read.headers, read.keysetKey, read.keysetTag),
        ...(read.dataVersion === undefined ? {} : { dataVersion: read.dataVersion })
    };
}

/**
 * The response envelope one native_read_page answer stands for: the
 * sidecar's JSON answer decoded as native_rpc's is, or a packed page as a
 * successful response whose data is its answer, or NATIVE_PAGE_DECLINED.
 */
export function nativePageResponse(bytes, messageId) {
    if (!(bytes instanceof Uint8Array)) throw new Error('native_read_page answered something other than bytes');
    if (!isPackedPagePayload(bytes)) {
        return decodeFrameValue(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
    }
    const parsed = parsePackedPagePayload(bytes);
    if (parsed.head.messageId !== messageId) throw new Error('the packed page answers another request');
    const answer = readPackedPage(bytes, parsed);
    // What every answer carries once SQLite ended a session itself (native-host.js sessionsLost).
    const { sessionsLost } = parsed.head;
    return {
        channel: 'rpc',
        content: { kind: 'response', messageId, success: true, data: answer ?? NATIVE_PAGE_DECLINED, ...(sessionsLost === undefined ? {} : { sessionsLost }) }
    };
}

/**
 * exchangeNativeCall (native-transfer.js) for a page read: one round trip
 * through `read` (bridge.nativeReadPage), and the response envelope it
 * stands for. A failed or undecodable answer is marked lost, as there.
 */
export async function exchangeNativePage({ method, messageId, envelopeJson, read, alive }) {
    if (!alive()) throw new Error(`${method} was abandoned before it was sent: the database is no longer open`);
    let bytes;
    try {
        bytes = await read(envelopeJson);
    } catch (error) {
        throw noteLostAnswer(error);
    }
    try {
        return nativePageResponse(bytes, messageId);
    } catch (error) {
        throw noteLostAnswer(new Error(`Native RPC response for ${method} is undecodable: ${error?.message ?? error}`));
    }
}
