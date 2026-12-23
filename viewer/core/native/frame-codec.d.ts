/**
 * Types for frame-codec.js — the length-prefixed JSON wire format shared with
 * the Rust parent. See the module docstring for the byte contract.
 */

export const FRAME_HEADER_BYTES: 4;
export const MAX_FRAME_BYTES: number;
/**
 * Largest declared length the reader will still DRAIN and resynchronise from
 * (4 x `MAX_FRAME_BYTES`). Past it the header is not a length at all and the
 * reader stops permanently instead of eating every frame behind it.
 */
export const MAX_DRAIN_BYTES: number;

export const NATIVE_FRAME_TOO_LARGE: 'ERR_NATIVE_FRAME_TOO_LARGE';
export const NATIVE_FRAME_MALFORMED: 'ERR_NATIVE_FRAME_MALFORMED';
export const NATIVE_FRAME_DESYNC: 'ERR_NATIVE_FRAME_DESYNC';

export type NativeFrameErrorCode =
    | typeof NATIVE_FRAME_TOO_LARGE
    | typeof NATIVE_FRAME_MALFORMED
    | typeof NATIVE_FRAME_DESYNC;

export class NativeFrameError extends Error {
    readonly name: 'NativeFrameError';
    readonly code: NativeFrameErrorCode;
    /** Which side of the pipe the offending frame was on. */
    readonly direction: 'incoming' | 'outgoing';
    /** Present on cap violations only. */
    readonly actualBytes?: number;
    readonly limitBytes?: number;
    /**
     * True only for `NATIVE_FRAME_DESYNC`: the reader has stopped for good and
     * the embedder must shut down. Every other frame error is recoverable and
     * the stream continues.
     */
    readonly fatal: boolean;
}

export function isNativeFrameError(error: unknown): error is NativeFrameError;

/** Wire form of an error. `errno` is the SQLite primary result code. */
export interface FrameErrorData {
    name: string;
    message: string;
    code?: string;
    errno?: number;
}

export function toFrameErrorData(error: unknown): FrameErrorData;
export function fromFrameErrorData(data: unknown): Error | undefined;

export function encodeFrameHeader(payloadBytes: number): Uint8Array;
/** @throws {RangeError} when fewer than 4 bytes are available at `offset`. */
export function readFrameHeader(bytes: ArrayLike<number>, offset?: number): number;

/** The UTF-8 bytes `encodeFrame` writes for one string value, quotes included. */
export function frameStringBytes(value: string): number;
/** What a cell costs in a frame, for the page containment (cell-containment.ts). */
export const FRAME_CELL_WIRE: import('../../src/core/cell-containment').CellWireModel;

/** Tag the values JSON cannot carry (BigInt, binary, non-finite REALs, Errors). */
export function encodeFrameValue(value: unknown): unknown;

/** A text's UTF-8 byte length, never allocating its whole encoding. */
export function utf8ByteLength(text: string): number;
/** `utf8ByteLength` for a runtime whose TextEncoder has no encodeInto. */
export function countUtf8Bytes(text: string): number;
/** encodeResponseFrame with the data as text and UTF-8 byte parts (console-json-rows.js). */
export function encodeResponseFrameParts(
    messageId: string | number,
    dataParts: Array<string | Uint8Array>,
    options?: FrameLimitOptions,
    more?: Record<string, unknown>
): Uint8Array;
/** Inverse of `encodeFrameValue`; throws on a marker with an invalid payload. */
export function decodeFrameValue(value: unknown): unknown;

export interface FrameLimitOptions {
    /**
     * Defaults to `MAX_FRAME_BYTES`. Lower values exist for tests.
     * @throws {RangeError} outside [1, 256 MiB]. The upper bound is what keeps
     *   the derived drain limit under the u32 ceiling, and so keeps the fatal
     *   desync tier reachable at every configuration.
     */
    maxFrameBytes?: number;
}

export interface FrameReaderOptions extends FrameLimitOptions {
    /**
     * Declared lengths above this are treated as a desync rather than drained.
     * Defaults to 4 x the EFFECTIVE frame cap, so a reader running a small
     * `maxFrameBytes` still exercises both tiers.
     * @throws {RangeError} at construction when below the effective cap, which
     *   would turn frames the codec can legally encode into fatal desyncs.
     */
    maxDrainBytes?: number;
}

/** @throws {NativeFrameError} when the encoded payload exceeds the cap. */
export function encodeFrame(message: unknown, options?: FrameLimitOptions): Uint8Array;
/**
 * encodeFrame's frame for a success response whose data is already encoded as
 * `dataText` (JSON.stringify(encodeFrameValue(data))), byte for byte; `more`
 * is what the content carries after `data`.
 * @throws {NativeFrameError} when the encoded payload exceeds the cap.
 */
export function encodeResponseFrame(
    messageId: string | number,
    dataText: string,
    options?: FrameLimitOptions,
    more?: Record<string, unknown>
): Uint8Array;

export interface FrameReader {
    /** Feed one pipe chunk. Invokes the callbacks synchronously. Ignored once `fatal`. */
    push(chunk: Uint8Array): void;
    /** Stdin EOF. Reports a partially received frame rather than dropping it. */
    end(): void;
    /** Bytes held for the frame currently being assembled. */
    readonly bufferedBytes: number;
    /** Bytes of a doomed oversize frame still to be discarded. */
    readonly skipRemainingBytes: number;
    /**
     * True once a desync stopped the reader permanently. The embedder must
     * stop reading and shut down; nothing later in the stream is framed.
     */
    readonly fatal: boolean;
}

/**
 * @param onError receives every frame-level failure. Check `error.fatal`:
 *   false means the stream recovered and continues, true means the reader has
 *   stopped for good and the embedder must exit.
 */
export function createFrameReader(
    onMessage: (message: unknown) => void,
    onError: (error: NativeFrameError) => void,
    options?: FrameReaderOptions
): FrameReader;

export interface FrameErrorResponse {
    channel: 'rpc';
    content: {
        kind: 'response';
        messageId: string | number | null;
        success: false;
        errorMessage: string;
        error: FrameErrorData;
    };
}

export function frameErrorResponse(
    error: unknown,
    messageId?: string | number | null
): FrameErrorResponse;
