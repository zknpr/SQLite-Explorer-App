/**
 * The footer's line for changes that are not in the file yet though they were
 * to be saved (desktop only): one Auto-Commit could not save, and a Save that
 * waits for another program. A place of its own, since the answer to the change
 * itself is told in the status line right after it. A database's line stays
 * until nothing in it is unsaved.
 */
import { updateStatus } from './ui.js';
import { nameParts, showNotice } from './modals.js';
import { getErrorMessage } from './utils.js';
import { toldPart } from './edit.js';

/** dbId -> { dbId, text, waiting }; `waiting`: the line offers to cancel the Save. */
const notices = new Map();
/** The open databases as last told, for which one is in front. */
let databases = [];
/** The notice the line shows, or null. */
let shown = null;
let cancelSave = () => {};

/** `cancel(dbId)` ends the Save of a database that waits (host.cancelSave). */
export function onCancelSave(cancel) {
    cancelSave = cancel;
}

/** The change is in the database and unsaved; only its Save was refused, for `reason`. */
export function showChangeNotSaved({ dbId, name, reason }) {
    setNotice(dbId, `Auto-Commit could not save to ${name}: ${reason.replace(/[.\s]+$/, '')}. The change is kept as unsaved.`);
}

/**
 * SQLite took back what was not saved, in a read that failed or behind it
 * (desktop-host.js noteLostSessions). A message that stays: nothing the user
 * did failed, and the grid already shows the file again. `reason`: the error of
 * the statement that failed, where it is known.
 */
export function showChangesLost({ name, reason }) {
    return showNotice({
        title: 'Unsaved changes lost',
        message: [
            ['The unsaved changes to "', ...nameParts([name]), '" are lost. After an error, SQLite took back everything since the last Save'
                + (reason ? ':' : '.')],
            ...(reason ? [[{ name: reason }]] : []),
            'The file holds what was last saved. The undo history was cleared.'
        ]
    }).catch(err => console.error('The lost changes could not be named:', err));
}

/** The host's error for a change whose answer was lost: it may have been made, and is kept as unsaved (desktop-host.js MutationOutcomeUnknownError). */
const OUTCOME_UNKNOWN = 'ERR_MUTATION_OUTCOME_UNKNOWN';

/**
 * A change that failed with its dialog gone, so nothing on screen says it. A
 * failure that took the unsaved changes with it has the page loaded again
 * before its answer comes (desktop-host.js reconcileTxnAfterMutationFailure),
 * and that closes the dialogs, as a switch to another database does, and the
 * user. In the status line and in a message that stays, as a failed export is.
 * One that may have been made is not called failed: it would be made again.
 *
 * @param {ReturnType<typeof import('./operation-database.js').operationDatabase>} database
 * @param {[words: string, target: string]} change what was asked for: 'Add Row to ' and the table
 * @param {unknown} err
 * @param {Array<[what: string, text: string]>} typed what the dialog held, which nothing shows any more
 * @param {{ status?: boolean }} options `status` false: the status line belongs to a dialog opened since
 */
export function showChangeFailed(database, [words, target], err, typed = [], { status = true } = {}) {
    const reason = getErrorMessage(err);
    const unknown = err?.code === OUTCOME_UNKNOWN;
    if (status) {
        updateStatus(`${words}${target} ${unknown ? 'may have worked' : 'failed'}${database.isCurrent() ? '' : ` in ${database.name}`}`
            + `${unknown ? '. Look before doing it again.' : ':'} ${reason}`);
    }
    showNotice({
        title: unknown ? 'Change may have been made' : 'Change failed',
        message: [
            [words, { name: target }, ' in ', { name: database.name }, unknown ? ' may have worked. Look before doing it again.' : ' failed.'],
            [{ name: reason }],
            ...typed.filter(([, text]) => text !== '')
                .map(([what, text]) => ['Typed for ', { name: what }, ': "', { typed: toldPart(text) }, '"'])
        ]
    }).catch(error => console.error('The failed change could not be named:', error));
}

/** Where a Save stands that another program's lock refused (saveProgress in desktop-host.d.ts). */
export function showSaveProgress({ dbId, name, state, reason }) {
    if (state === 'waiting') {
        setNotice(dbId, `Waiting to save ${name}: another program is using it. It is saved as soon as that program is done.`, true);
        return;
    }
    if (state === 'changed') {
        setNotice(dbId, `${name} is not saved: it was changed while the Save waited for another program. Save again to write everything: other programs cannot read it until then.`);
        return;
    }
    notices.delete(dbId);
    render();
    if (state === 'saved') updateStatus(`Saved ${name}`);
    else if (state === 'cancelled') updateStatus(`Save cancelled. Save or undo to unlock ${name} for other programs.`);
    else if (state === 'failed') updateStatus(`${name} could not be saved: ${reason}`);
}

/** Drops the line of each database that is closed, or has nothing unsaved and no Save that waits. */
export function syncChangeNotSaved(list) {
    databases = list;
    for (const dbId of notices.keys()) {
        // A Save can wait with nothing unsaved, to end the transaction an undo left open.
        if (!list.some(database => database.dbId === dbId && (database.isDirty || notices.get(dbId).waiting))) notices.delete(dbId);
    }
    render();
}

function setNotice(dbId, text, waiting = false) {
    if (notices.get(dbId)?.text !== text) notices.set(dbId, { dbId, text, waiting });
    render();
}

function render() {
    const element = document.getElementById('unsavedNotice');
    if (!element) return;
    const inFront = databases.find(database => database.isActive)?.dbId;
    const notice = notices.get(inFront) ?? [...notices.values()].at(-1) ?? null;
    // An alert is read out when its text changes, so an unchanged one is left alone.
    if (notice === shown) return;
    shown = notice;
    element.textContent = notice?.text ?? '';
    element.hidden = notice === null;
    element.className = notice?.waiting ? 'unsaved-notice waiting' : 'unsaved-notice';
    if (!notice?.waiting) return;
    const text = document.createElement('span');
    text.textContent = notice.text;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn-secondary';
    button.textContent = 'Cancel Save';
    button.addEventListener('click', () => cancelSave(notice.dbId));
    element.replaceChildren(text, button);
}
