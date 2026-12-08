export interface StagingFolder {
    dev: number;
    ino: number;
    devText: string;
    inoText: string;
}

export interface StageStat {
    dev: number;
    ino: number;
    mode: number;
}

export interface StageFileSystem {
    lstat(path: string): Promise<StageStat>;
    stat(path: string): Promise<StageStat>;
    chdir(path: string): void;
    cwd(): string;
}

export interface StagePath {
    dirname(path: string): string;
    basename(path: string): string;
}

export function stagingFolderOf(content: { stage?: unknown }): StagingFolder | null;

export function isStagingFolder(st: StageStat, stage: StagingFolder): boolean;

export function folderByIdentity(stage: StagingFolder, fs: Pick<StageFileSystem, 'lstat'>): Promise<string | null>;

export function inStagingFolder<T>(
    tempPath: string,
    stage: StagingFolder,
    body: (name: string) => Promise<T>,
    fs: StageFileSystem,
    path: StagePath
): Promise<T>;
