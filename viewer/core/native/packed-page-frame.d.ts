/**
 * Types for packed-page-frame.js — the native engine's packed grid page, the one
 * sidecar answer that crosses as bytes. See the module docstring for the format.
 */

export const PACKED_PAGE_MAGIC: number[];
export const PACKED_PAGE_VERSION: 1;
export const PACKED_PAGE_PREFIX_BYTES: 12;
export const MAX_PACKED_PAGE_HEAD_BYTES: number;
export const MAX_PACKED_PAGE_CHUNKS: number;
/** The most cells a packed page is read for, checked before the read. */
export const NATIVE_PACKED_PAGE_MAX_CELLS: number;
export const PACKED_CHUNK_MIN_BYTES: number;

export function isPackedPagePayload(payload: Uint8Array): boolean;
export function packedPageBodyBytes(rowCount: number, chunkCount: number, chunkBytes: number): number;
/** One whole frame: the u32be payload length, then the payload. Throws RangeError, writing nothing, past a bound. */
export function encodePackedPageFrame(
    head: Record<string, unknown>,
    rows: readonly (readonly Uint8Array[])[],
    chunkCount: number,
    chunkBytes: number,
    maxFrameBytes: number
): Uint8Array;
export interface ParsedPackedPage {
    head: Record<string, unknown>;
    rowCount: number;
    chunkCount: number;
    /** Each chunk's offset into the payload, row by row. */
    starts: Uint32Array;
    lengths: Uint32Array;
}
/** The checked structure of a packed page payload; throws on anything else. */
export function parsePackedPagePayload(payload: Uint8Array): ParsedPackedPage;
