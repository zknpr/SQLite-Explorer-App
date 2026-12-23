/** Types for console-run.js: the SQL console's run as its controls show it. */

export type ConsoleRunPhase = 'idle' | 'running' | 'stopping' | 'confirming';

export interface ConsoleRunState {
    readonly phase: ConsoleRunPhase;
    /** Counts runs; every event but `start` names the run it is for. */
    readonly runId: number;
    readonly stoppable: boolean;
    /** Why a run cannot be stopped, when it cannot. */
    readonly reason: string;
    /** The run outlived the query timeout. */
    readonly overdue: boolean;
}

export type ConsoleRunEvent =
    | { type: 'start'; stoppable: boolean; reason?: string }
    | { type: 'stop' }
    | { type: 'overdue'; runId: number }
    | { type: 'answer'; runId: number; outcome: 'stopped' | 'confirm' | 'idle' | 'unavailable' | 'error' }
    | { type: 'keep'; runId: number }
    | { type: 'discard'; runId: number }
    | { type: 'end'; runId: number };

export interface ConsoleRunView {
    runEnabled: boolean;
    stopVisible: boolean;
    stopEnabled: boolean;
    stopLabel: string;
    stopTitle: string;
    /** The live "still running" notice, or ''. */
    notice: string;
}

export const initialConsoleRunState: ConsoleRunState;
export function consoleRunReducer(state: ConsoleRunState, event: ConsoleRunEvent): ConsoleRunState;
export function consoleRunView(state: ConsoleRunState, options: { queryTimeoutMs: number }): ConsoleRunView;
export function stopConfirmation(answer: { engine: string; databaseName: string; edits: number }): {
    title: string;
    /** One paragraph; the database's name is its `{ name }` part (modals.js confirmDestructiveAction). */
    message: Array<Array<string | { name: string }>>;
    confirmLabel: string;
    cancelLabel: string;
};
