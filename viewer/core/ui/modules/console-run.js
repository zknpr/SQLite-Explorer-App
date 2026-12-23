/**
 * The SQL console's run, as its controls show it: a pure reducer and a view
 * of its state, so every rule of the Stop control is testable without a DOM
 * (console.js drives it; desktop-host.js stopConsoleRun is the engine side).
 *
 * phase
 *   idle        no run: Run and EXPLAIN work, Stop is hidden.
 *   running     a run in flight: Stop is shown, enabled when this run can be
 *               stopped (a run that cannot shows why, never a Stop that does
 *               nothing).
 *   stopping    a stop was asked of the engine, or granted: Stop waits,
 *               disabled, for the engine's answer and then the run's.
 *   confirming  the engine answered 'confirm' (the statement is a write that
 *               would discard unsaved work): the question is on screen.
 * overdue: the run outlived the query timeout. Reads stop at the timeout, so
 * a run still going past it is a write inside the open transaction, which
 * the timeout does not interrupt (worker.js runConsole).
 *
 * Every event but `start` names its run (`runId`), and one for any run
 * but the current one changes nothing: an answer, a timer or a dialog that
 * outlived its run cannot act on the next.
 */

export const initialConsoleRunState = Object.freeze({ phase: 'idle', runId: 0, stoppable: false, reason: '', overdue: false });

/** The next state after `event`. */
export function consoleRunReducer(state, event) {
    if (event?.type === 'start') {
        return { phase: 'running', runId: state.runId + 1, stoppable: event.stoppable === true, reason: String(event.reason ?? ''), overdue: false };
    }
    if (event?.type === 'stop') {
        return state.phase === 'running' && state.stoppable ? { ...state, phase: 'stopping' } : state;
    }
    if (event?.runId !== state.runId || state.phase === 'idle') return state;
    switch (event.type) {
        case 'overdue':
            return state.overdue ? state : { ...state, overdue: true };
        case 'answer':
            if (state.phase !== 'stopping') return state;
            if (event.outcome === 'confirm') return { ...state, phase: 'confirming' };
            // Granted: the run's own answer ends it.
            if (event.outcome === 'stopped') return state;
            // 'idle' (it was ending), 'unavailable' or a failed request: the
            // run goes on as far as this request is concerned.
            return { ...state, phase: 'running' };
        case 'keep':
            return state.phase === 'confirming' ? { ...state, phase: 'running' } : state;
        case 'discard':
            return state.phase === 'confirming' ? { ...state, phase: 'stopping' } : state;
        case 'end':
            return { ...initialConsoleRunState, runId: state.runId };
        default:
            return state;
    }
}

/** A query timeout as the notice says it: whole seconds, or one decimal under a minute. */
function seconds(ms) {
    const value = ms / 1000;
    return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

/** What the controls show for `state`. */
export function consoleRunView(state, { queryTimeoutMs }) {
    const running = state.phase !== 'idle';
    return {
        runEnabled: !running,
        stopVisible: running,
        stopEnabled: state.phase === 'running' && state.stoppable,
        stopLabel: state.phase === 'stopping' ? 'Stopping…' : 'Stop',
        stopTitle: state.stoppable ? 'Stop the running statement' : state.reason,
        notice: running && state.overdue
            ? `Still running after the ${seconds(queryTimeoutMs)} s query timeout. A statement that writes inside the open `
                + 'transaction is not stopped by the timeout: stopping it rolls the whole transaction back. Stop asks first '
                + 'when that would discard unsaved changes.'
            : ''
    };
}

/**
 * The question for a write whose interrupt would discard unsaved work
 * (stopConsoleRun's 'confirm', which names the engine, the database and the
 * edits since the last Save). Natively that is every unsaved edit: the
 * session transaction rolls back to the last Save. On WebAssembly it is what
 * the console's BEGIN opened, which edits made before that BEGIN are not in.
 * The database's name is a `{name}` part, never text spliced into the app's
 * (modals.js confirmDestructiveAction): it is the file's own name.
 */
export function stopConfirmation({ engine, databaseName, edits }) {
    const count = Number(edits) || 0;
    const message = engine === 'native'
        ? [['Stopping this statement discards all unsaved changes to ', { name: databaseName }, ` (${count} ${count === 1 ? 'edit' : 'edits'} since the last Save). Stop anyway?`]]
        : [['Stopping this statement discards every change to ', { name: databaseName }, " since the console's BEGIN. Stop anyway?"]];
    return { title: 'Stop the statement?', message, confirmLabel: 'Stop and discard', cancelLabel: 'Keep running' };
}
