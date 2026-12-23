/**
 * The footer's line for a change Auto-Commit could not save (desktop only). A
 * place of its own, since the answer to the change itself is told in the status
 * line right after it. A database's line stays until nothing in it is unsaved.
 */

/** dbId -> the line. */
const notices = new Map();
/** The open databases as last told, for which one is in front. */
let databases = [];

/** The change is in the database and unsaved; only its Save was refused, for `reason`. */
export function showChangeNotSaved({ dbId, name, reason }) {
    notices.set(dbId, `Auto-Commit could not save to ${name}: ${reason.replace(/[.\s]+$/, '')}. The change is kept as unsaved.`);
    render();
}

/** Drops the line of each database that is closed or has nothing unsaved. */
export function syncChangeNotSaved(list) {
    databases = list;
    for (const dbId of notices.keys()) {
        if (!list.some(database => database.dbId === dbId && database.isDirty)) notices.delete(dbId);
    }
    render();
}

function render() {
    const element = document.getElementById('unsavedNotice');
    if (!element) return;
    const inFront = databases.find(database => database.isActive)?.dbId;
    const text = notices.get(inFront) ?? [...notices.values()].at(-1) ?? '';
    // An alert is read out when its text changes, so an unchanged one is left alone.
    if (element.textContent !== text) element.textContent = text;
    element.hidden = text === '';
}
