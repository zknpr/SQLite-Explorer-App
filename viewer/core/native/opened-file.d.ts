export const IDENTITY_ARGUMENT_PREFIX: '--identity=';
export function parsePinnedIdentity(text: unknown): string | null;
export function parseIdentityArgument(argument: unknown): string | null;
export const FOLDER_ARGUMENT_PREFIX: '--folder=';
/** The database's folder as the shell pinned it: the stat fields and the decimal texts as sent. */
export interface PinnedFolder {
    dev: number;
    ino: number;
    devText: string;
    inoText: string;
}
export function parsePinnedFolder(text: unknown): PinnedFolder | null;
export function parseFolderArgument(argument: unknown): PinnedFolder | null;
/** A folder's `stat` as the runtime gives it, as far as the folder lookup reads it. */
export interface FolderStat {
    dev: number;
    ino: number;
    mode: number;
}
/** Whether `st` is the folder the shell pinned: device and inode. */
export function isPinnedFolder(st: Pick<FolderStat, 'dev' | 'ino'>, folder: PinnedFolder): boolean;
/** `/.vol/<dev>/<ino>` where it names the pinned folder, null where the system has no such name; throws on EACCES or another object. */
export function folderByIdentity(
    folder: PinnedFolder,
    fs: { lstat(path: string): Promise<FolderStat> }
): Promise<string | null>;
/** Throws unless the main database's file as SQLite names it is `openPath`. */
export function assertOpenedAtItsName(mainFile: unknown, openPath: string, boundPath: string): void;
/** The identity of the file at `target` by `stat`, or null when it cannot be looked up. */
export function fileIdentityAt(
    target: string,
    fs: { stat(path: string): Promise<{ dev: number; ino: number }> }
): Promise<string | null>;
/** Throws unless an open that stands in for the first one reached the same file (Windows). */
export function assertSameFileAsFirst(first: string | null, reached: string | null, boundPath: string): void;
/** `open()` checked from the runtime's own answer for the connection's file (tjs:sqlite `mainFileIdentity`); opens nothing else. */
export function openNamedFile<Db extends { backingDatabase: { mainFileIdentity(): { dev: number | bigint; ino: number | bigint } } }>(
    open: () => Db,
    close: (db: Db) => void,
    pinned: string,
    boundPath: string
): Db;
