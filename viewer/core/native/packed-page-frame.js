/**
 * The native engine's packed grid page: the one sidecar answer that crosses
 * as bytes instead of JSON (worker.js fetchTableData with pageTransport
 * 'packed', framed by native-host.js, routed by the shell's native_read_page,
 * read by native-page.js). A plain 5,000-row, 51-column page cost the sidecar
 * about 120 ms to turn its rows into JSON values and then into a 2.8 MB
 * frame, and the shell and the page parsed that JSON twice more. Here SQLite
 * packs every row in C (sqlite_explorer_cell_pack, src/runtime/query-plan.c),
 * the sidecar lays the row BLOBs end to end with one copy, and the page reads
 * them with the WebAssembly engine's own plain-page reader (cell-pack.ts).
 *
 * A frame payload (after the u32be length every frame has) is either JSON
 * text, which always starts with '{', or this:
 *
 *   4 bytes   magic "SXPK"
 *   u8        version (1)
 *   3 bytes   zero
 *   u32be     head length, 2 to MAX_PACKED_PAGE_HEAD_BYTES
 *   head      UTF-8 JSON object: messageId (the request's), headers and the
 *             reader's parameters (native-page.js checks every field)
 *   u32be     row count
 *   u32be     chunks per row, 1 to MAX_PACKED_PAGE_CHUNKS
 *   u32be     each chunk's byte length, row by row (rows x chunks of them),
 *             each at least PACKED_CHUNK_MIN_BYTES
 *   bytes     the chunks, row by row, which end exactly at the payload's end
 *
 * Big-endian like the frame header. The shell checks this structure before
 * the page sees a byte (native.rs packed_page_key); the page checks it again
 * and then every cell (CellPackDecoder.readPlainRow bounds every read).
 */

/** "SXPK": no JSON text starts with it. */
export const PACKED_PAGE_MAGIC = [0x53, 0x58, 0x50, 0x4b];
export const PACKED_PAGE_VERSION = 1;
/** The fixed bytes before the head. */
export const PACKED_PAGE_PREFIX_BYTES = 12;
/** The head is small (names and numbers), and the shell parses no more than this. */
export const MAX_PACKED_PAGE_HEAD_BYTES = 64 * 1024;
/** SQLite's widest result is 32,767 columns, 100 values a chunk. */
export const MAX_PACKED_PAGE_CHUNKS = 328;
/**
 * The most cells a packed page is read for, checked before the read (the
 * runtime's statements have no cursor: a read is materialised whole). A
 * page's inline bytes are bounded by its own budget (16 MiB), but each cell
 * also costs its tag and lengths, up to 13 bytes: a million cells keep the
 * read within about 30 MB. 5,000 rows of 51 columns are 255,000. A larger
 * page goes as JSON rows, as every page did before.
 */
export const NATIVE_PACKED_PAGE_MAX_CELLS = 1_000_000;
/** A cell_pack BLOB's own header: version, value count, text area offset. */
export const PACKED_CHUNK_MIN_BYTES = 6;

/** Whether a frame payload is a packed page rather than JSON text. */
export function isPackedPagePayload(payload) {
    return payload.length >= 4
        && payload[0] === PACKED_PAGE_MAGIC[0] && payload[1] === PACKED_PAGE_MAGIC[1]
        && payload[2] === PACKED_PAGE_MAGIC[2] && payload[3] === PACKED_PAGE_MAGIC[3];
}

/** Payload bytes of a packed page, before its head is known. */
export function packedPageBodyBytes(rowCount, chunkCount, chunkBytes) {
    return 8 + 4 * rowCount * chunkCount + chunkBytes;
}

/**
 * One whole frame (u32be length, then the payload above) for `rows`, each an
 * array of `chunkCount` Uint8Arrays whose lengths add up to `chunkBytes`.
 * Throws a RangeError, writing nothing, when the head or the frame is over
 * its bound or a chunk is not what the caller counted.
 *
 * @param {object} head - JSON-serialisable; messageId is the request's
 * @param {Uint8Array[][]} rows
 * @param {number} chunkCount
 * @param {number} chunkBytes
 * @param {number} maxFrameBytes - the payload bound (MAX_FRAME_BYTES)
 */
export function encodePackedPageFrame(head, rows, chunkCount, chunkBytes, maxFrameBytes) {
    const headBytes = new TextEncoder().encode(JSON.stringify(head));
    if (headBytes.length < 2 || headBytes.length > MAX_PACKED_PAGE_HEAD_BYTES) {
        throw new RangeError(`packed page head is ${headBytes.length} bytes; the bound is ${MAX_PACKED_PAGE_HEAD_BYTES}`);
    }
    if (!Number.isSafeInteger(chunkCount) || chunkCount < 1 || chunkCount > MAX_PACKED_PAGE_CHUNKS) {
        throw new RangeError(`packed page rows have ${chunkCount} chunks`);
    }
    const payloadBytes = PACKED_PAGE_PREFIX_BYTES + headBytes.length + packedPageBodyBytes(rows.length, chunkCount, chunkBytes);
    if (!(payloadBytes <= maxFrameBytes)) {
        throw new RangeError(`packed page is ${payloadBytes} bytes; the frame cap is ${maxFrameBytes}`);
    }
    const frame = new Uint8Array(4 + payloadBytes);
    const view = new DataView(frame.buffer);
    view.setUint32(0, payloadBytes);
    frame.set(PACKED_PAGE_MAGIC, 4);
    frame[8] = PACKED_PAGE_VERSION;
    view.setUint32(12, headBytes.length);
    frame.set(headBytes, 16);
    let table = 16 + headBytes.length;
    view.setUint32(table, rows.length);
    view.setUint32(table + 4, chunkCount);
    table += 8;
    let at = table + 4 * rows.length * chunkCount;
    for (const row of rows) {
        for (let chunk = 0; chunk < chunkCount; chunk++) {
            const bytes = row[chunk];
            if (!(bytes instanceof Uint8Array) || bytes.length < PACKED_CHUNK_MIN_BYTES || at + bytes.length > frame.length) {
                throw new RangeError('packed page chunk is not a counted cell_pack BLOB');
            }
            view.setUint32(table, bytes.length);
            table += 4;
            frame.set(bytes, at);
            at += bytes.length;
        }
    }
    if (at !== frame.length) throw new RangeError('packed page chunks do not add up to the counted bytes');
    return frame;
}

/**
 * The structure of a packed page payload, checked: its head (parsed), and
 * where each chunk is. Throws on anything that is not exactly this format.
 *
 * @param {Uint8Array} payload
 * @returns {{ head: Record<string, unknown>, rowCount: number, chunkCount: number,
 *   starts: Uint32Array, lengths: Uint32Array }} starts and lengths per chunk,
 *   row by row, as offsets into `payload`
 */
export function parsePackedPagePayload(payload) {
    const fail = (detail) => { throw new Error(`The native engine's packed page is malformed: ${detail}`); };
    if (!(payload instanceof Uint8Array) || !isPackedPagePayload(payload)) fail('no packed page magic');
    if (payload.length < PACKED_PAGE_PREFIX_BYTES + 2 + 8) fail('too short');
    if (payload[4] !== PACKED_PAGE_VERSION || payload[5] !== 0 || payload[6] !== 0 || payload[7] !== 0) fail('unknown version');
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const headLength = view.getUint32(8);
    if (headLength < 2 || headLength > MAX_PACKED_PAGE_HEAD_BYTES || PACKED_PAGE_PREFIX_BYTES + headLength + 8 > payload.length) {
        fail('head length out of bounds');
    }
    let head;
    try {
        head = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(
            payload.subarray(PACKED_PAGE_PREFIX_BYTES, PACKED_PAGE_PREFIX_BYTES + headLength)
        ));
    } catch (cause) {
        fail(`head is not JSON (${cause?.message ?? cause})`);
    }
    if (head === null || typeof head !== 'object' || Array.isArray(head)) fail('head is not an object');
    let at = PACKED_PAGE_PREFIX_BYTES + headLength;
    const rowCount = view.getUint32(at);
    const chunkCount = view.getUint32(at + 4);
    at += 8;
    if (chunkCount < 1 || chunkCount > MAX_PACKED_PAGE_CHUNKS) fail('chunk count out of bounds');
    const cells = rowCount * chunkCount;
    // Every chunk takes four bytes of table and at least six of its own.
    if (cells * (4 + PACKED_CHUNK_MIN_BYTES) > payload.length - at) fail('more chunks than bytes');
    const starts = new Uint32Array(cells);
    const lengths = new Uint32Array(cells);
    let chunkAt = at + 4 * cells;
    for (let index = 0; index < cells; index++) {
        const length = view.getUint32(at + 4 * index);
        if (length < PACKED_CHUNK_MIN_BYTES || length > payload.length - chunkAt) fail(`chunk ${index} out of bounds`);
        starts[index] = chunkAt;
        lengths[index] = length;
        chunkAt += length;
    }
    if (chunkAt !== payload.length) fail('bytes after the last chunk');
    return { head, rowCount, chunkCount, starts, lengths };
}
