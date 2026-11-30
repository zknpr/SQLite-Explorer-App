export const PARENT_PROBE_SIGNAL: 'SIGWINCH';

export function createParentWatch(options: {
    windows: boolean;
    bootPpid: number;
    readPpid: () => number;
    kill: (pid: number, signal: string) => void;
    warn: (message: string) => void;
}): () => string | null;
