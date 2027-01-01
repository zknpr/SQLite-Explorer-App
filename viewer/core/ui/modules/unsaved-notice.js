/**
 * The footer's line for changes that are not in the file yet though they were
 * to be saved (desktop only): one Auto-Commit could not save, and a Save that
 * waits for another program. And for unsaved changes that are kept but not in
 * the database (desktop-host.js holdChanges). A place of its own, since the
 * answer to the change itself is told in the status line right after it. A
 * database's line stays until nothing in it is unsaved.
 */
import { updateStatus } from './ui.js';
import { nameParts, showNotice } from './modals.js';
import { getErrorMessage } from './utils.js';
import { toldPart } from './edit.js';

/** dbId -> { dbId, text, waiting, held, buttons }; `waiting`: a Save waits; `held`: the changes are not in the database; buttons: [label, run(dbId)]. */
const notices = new Map();
/** The open databases as last told, for which one is in front. */
let databases = [];
/** The notice the line shows, or null. */
let shown = null;
let cancelSave = () => {};
let heldChanges = { tryAgain: async () => true, discard: async () => {} };

/** `cancel(dbId)` ends the Save of a database that waits (host.cancelSave). */
export function onCancelSave(cancel) {
    cancelSave = cancel;
}

/** `tryAgain(dbId)` and `discard(dbId)`: what the line of changes that are held offers (host.tryHeldChanges, host.discardHeldChanges). */
export function onHeldChanges({ tryAgain, discard }) {
    heldChanges = { tryAgain, discard };
}

/** The change is in the database and unsaved; only its Save was refused, for `reason`. */
export function showChangeNotSaved({ dbId, name, reason }) {
    setNotice(dbId, `Auto-Commit could not save to ${name}: ${reason.replace(/[.\s]+$/, '')}. The change is kept as unsaved.`);
}

/**
 * SQLite took back what was not saved, in a read that failed or behind it
 * (desktop-host.js dropLostChanges). A message that stays: nothing the user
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

/** What ended the changes that could be put back (worker/kept-changes.js barriers), in words that begin the sentence. */
const STOPPED_BY = {
    console: 'The next one was a statement run in the SQL console, which cannot be put back',
    schema: 'The next one was a change to the tables or their columns, which cannot be put back',
    view: 'The next one was a change to a view, which cannot be put back',
    pragma: 'The next one was a setting of the database, which cannot be put back',
    size: 'The next one was too large to be kept a second time',
    unknown: 'The next one could not be kept a second time'
};

/** After an error only the first of the unsaved changes are back (desktop-host.js putBack). A message that stays, as for changes that are lost. */
export function showChangesPartlyBack({ name, restored, of, stoppedBy }) {
    return showNotice({
        title: 'Some unsaved changes lost',
        message: [
            ['After an error, only the first ', ...(restored === 1 ? [] : [String(restored), ' ']), 'of ', String(of), ' unsaved changes to "', ...nameParts([name]),
                `" could be put back. ${restored === 1 ? 'It is' : 'They are'} still unsaved.`],
            `${STOPPED_BY[stoppedBy] ?? STOPPED_BY.unknown}. It and everything after it are lost.`,
            'The table and the undo history show what is left.'
        ]
    }).catch(err => console.error('The lost changes could not be named:', err));
}

/**
 * The line of a database whose unsaved changes are kept, but not in what the
 * table shows; `text` says why. With `choices` nothing ends that by itself, and
 * the line offers to try again or to give them up. `held` false: it is over,
 * and `back` where they are in the database again.
 */
export function showChangesHeld({ dbId, name, held, text, choices, back }) {
    if (held) {
        setNotice(dbId, text, { held: true, buttons: choices ? [['Try again', tryHeldAgain], ['Discard changes', discardHeld]] : [] });
        return;
    }
    if (notices.get(dbId)?.held) notices.delete(dbId);
    render();
    if (back) updateStatus(`The unsaved changes to ${name} are back. They are still unsaved.`);
}

const heldFailed = (err) => updateStatus(`That did not work: ${getErrorMessage(err)}`);
function tryHeldAgain(dbId) {
    updateStatus('Trying again');
    heldChanges.tryAgain(dbId).then(back => { if (!back) updateStatus('Not possible yet'); }, heldFailed);
}
function discardHeld(dbId) {
    heldChanges.discard(dbId).catch(heldFailed);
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
        setNotice(dbId, `Waiting to save ${name}: another program is using it. It is saved as soon as that program is done.`, { waiting: true, buttons: [['Cancel Save', cancelSave]] });
        return;
    }
    if (state === 'stopped') {
        setNotice(dbId, `${name} is not saved: an error ended the wait for the other program. Your changes are still there. Save again.`);
        return;
    }
    if (state === 'changed') {
        setNotice(dbId, `${name} is not saved: it was changed while the Save waited for another program. Save again to write everything: other programs cannot read it until then.`);
        return;
    }
    if (!notices.get(dbId)?.held) notices.delete(dbId);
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

function setNotice(dbId, text, { waiting = false, held = false, buttons = [] } = {}) {
    if (notices.get(dbId)?.text !== text) notices.set(dbId, { dbId, text, waiting, held, buttons });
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
    if (!notice?.buttons.length) return;
    const text = document.createElement('span');
    text.textContent = notice.text;
    element.replaceChildren(text, ...notice.buttons.map(([label, run]) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn-secondary';
        button.textContent = label;
        button.addEventListener('click', () => run(notice.dbId));
        return button;
    }));
}
