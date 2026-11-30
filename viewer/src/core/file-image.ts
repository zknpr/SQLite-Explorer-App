/**
 * The WebAssembly engine's file image: the bytes the shell's read handed an open
 * (read_database_bytes), exactly the file at the generation that read recorded for the
 * window. The worker keeps them beside the database it opened from them, which sql.js
 * copied (desktop-host.js asks it to, within its budget), and hands them back by
 * transfer when the database is closed with nothing unsaved and no transaction open,
 * so a reopen of the unchanged file opens them anew instead of reading the file again
 * (desktop-host.js keptImages, the shell's database_unchanged). Its own channel, never
 * an RPC, like the shared-memory check; folded out of the native bundle.
 */
export const FILE_IMAGE_CHANNEL = 'file-image';

/**
 * The worker's half (FILE_IMAGE_CHANNEL): true when `message` was for it. `drop` lets
 * the image go (a Save is about to change the file); `take` answers with it, by
 * transfer, unless a transaction is open (`inTransaction`), and lets it go either way.
 */
export function answerFileImage(
    message: unknown,
    image: () => Uint8Array | null,
    inTransaction: () => boolean | null,
    release: () => void,
    reply: (answer: unknown, transfer: Transferable[]) => void
): boolean {
    if (message === null || typeof message !== 'object' || (message as { channel?: unknown }).channel !== FILE_IMAGE_CHANNEL) return false;
    const { op, nonce } = message as { op?: unknown; nonce?: unknown };
    if (op === 'take') {
        const open = inTransaction();
        const kept = open === false ? image() : null;
        release();
        const sendable = kept instanceof Uint8Array && kept.buffer instanceof ArrayBuffer ? kept : null;
        reply({ channel: FILE_IMAGE_CHANNEL, nonce, image: sendable, inTransaction: open }, sendable ? [sendable.buffer] : []);
    } else {
        release();
    }
    return true;
}
