/**
 * Types for native-page.js — the page half of the native engine's packed grid
 * page: a native_read_page answer as the response envelope it stands for.
 */
import type { ParsedPackedPage } from './packed-page-frame.js';
import type { PlainPageAnswer } from '../../src/core/plain-page-answer';

/** A packed page the plain-page reader declined: ask again for rows. */
export const NATIVE_PAGE_DECLINED: unique symbol;

/** The page's answer (columns in place of rows), or undefined when declined; throws when malformed. */
export function readPackedPage(payload: Uint8Array, parsed?: ParsedPackedPage): PlainPageAnswer | undefined;

/** The response envelope a native_read_page answer stands for. */
export function nativePageResponse(bytes: Uint8Array, messageId: string): {
    channel: string;
    content: { kind: string; messageId: string; success: boolean; data?: unknown; errorMessage?: string; sessionsLost?: number };
};

export function exchangeNativePage(call: {
    method: string;
    messageId: string;
    envelopeJson: string;
    read: (json: string) => Promise<Uint8Array>;
    alive: () => boolean;
}): Promise<ReturnType<typeof nativePageResponse>>;
