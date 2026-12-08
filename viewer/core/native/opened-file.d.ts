/** The filesystem `opened-file.js` reads, injected (the runtime's in the sidecar). */
export interface OpenedFileSystem {
    /** A listing of `path`, open until `close()`. */
    readDir(path: string): Promise<AsyncIterable<{ name: string }> & { close(): Promise<void> }>;
    open(path: string, mode: 'r'): Promise<{
        stat(): Promise<{ isFile: boolean; dev: number | bigint; ino: number | bigint }>;
        /** The descriptor's number. */
        fileno(): number;
        close(): Promise<void>;
    }>;
}

export const IDENTITY_ARGUMENT_PREFIX: '--identity=';
export function parsePinnedIdentity(text: unknown): string | null;
export function parseIdentityArgument(argument: unknown): string | null;
/** The names /dev/fd lists, with the listing kept open until `close()`. */
export interface DescriptorSnapshot {
    names: Set<string>;
    close(): Promise<void>;
}
export function snapshotDescriptors(fs: OpenedFileSystem): Promise<DescriptorSnapshot>;
/** The lowest free descriptor number, as /dev/null opened and closed again shows it. */
export function freeDescriptor(fs: OpenedFileSystem): Promise<string>;
/** `open()` checked to have reached the pinned file (`free` predicted), else opened again under the full check. */
export function openPinnedFile<Db>(
    fs: OpenedFileSystem,
    free: string,
    open: () => Db,
    close: (db: Db) => void,
    pinned: string,
    boundPath: string
): Promise<Db>;
export function assertOpenedPinnedFile(
    fs: OpenedFileSystem,
    before: DescriptorSnapshot,
    pinned: string,
    boundPath: string
): Promise<void>;
