/**
 * Database tabs + the sidebar's "Open Databases" overview.
 *
 * DESKTOP ONLY — like the SQL console modules, this file may be imported by
 * `desktop-viewer.js` and nothing else (pinned by tests/unit/db_tabs.test.ts).
 * The markup it fills lives in the shared template and ships `hidden`, exactly
 * as #btnSqlConsole and #engineBadge do, so the VS Code webview and the web
 * demo carry inert elements and none of this code.
 *
 * Two presentations, ONE source of truth: `host.listDatabases()`. The host
 * pushes a fresh list through its `databasesChanged` hook on every open, close,
 * save (a dirty flag clearing) and switch, and the desktop entry re-renders
 * both from it. Neither presentation holds any REGISTRY state — nothing here
 * can drift from the host's answer; what is kept below is the elements drawn
 * and what the last render looked like, not what is open.
 *
 * Both appear only from the SECOND database on. At one open database the strip
 * and the sidebar section would carry nothing the window title and the engine
 * badge don't already say, and hiding them keeps the single-database window
 * pixel-identical to the one that shipped before multi-database support.
 */

/**
 * Below this, both presentations stay hidden. One threshold for the two, so
 * they can never disagree about whether this window is showing "a database" or
 * "several databases".
 */
import { confirmDestructiveAction, nameParts, showNotice } from './modals.js';

const MIN_DATABASES_FOR_CHROME = 2;

/** @type {import('./desktop-host.js').DesktopHost | null} */
let host = null;
let confirmClose = confirmDestructiveAction;

/**
 * The desktop entry's error surfacer (`(label) => (err) => …`), which puts the
 * message in the status line. The fallback only runs if a click arrives before
 * initDatabaseTabs, which nothing can do — it exists so this is never a silent
 * failure.
 */
let surface = (label) => (err) => console.error(label, err);

/**
 * Asked before a switch: null to go on, or whether to, once the open cell
 * editor has stored its value (edit.js leaveDatabaseEdit).
 */
let leaveDatabase = () => null;

/**
 * Says which files were not opened because the window has as many databases as
 * it takes. A message, not the status line alone: the user waits for a tab that
 * does not come, and the next thing said takes that line.
 *
 * @param {string[]} names
 * @param {number} limit
 */
export function tellWindowFull(names, limit) {
    const one = names.length === 1;
    return showNotice({
        title: 'Could not open',
        message: [
            one ? ['"', ...nameParts(names), `" was not opened: ${limit} databases are already open in this window.`]
                : [`These files were not opened, because ${limit} databases are already open in this window: `, ...nameParts(names)],
            `Close one first, or choose File > Open in New Window and open ${one ? 'it' : 'them'} there.`
        ]
    }).catch(err => console.error('The files that were not opened could not be named:', err));
}

/**
 * @param {object} options
 * @param {import('./desktop-host.js').DesktopHost} options.host
 * @param {(label: string) => (err: Error) => void} [options.surface]
 * @param {typeof confirmDestructiveAction} [options.confirmClose]
 * @param {() => Promise<boolean> | null} [options.leaveDatabase]
 */
export function initDatabaseTabs(options) {
    host = options.host;
    confirmClose = options.confirmClose ?? confirmDestructiveAction;
    if (options.surface) surface = options.surface;
    leaveDatabase = options.leaveDatabase ?? (() => null);
    renderDatabaseTabs();
}

/**
 * Renders both presentations from one registry snapshot.
 *
 * @param {import('./desktop-host.js').OpenDatabase[]} [list] the list the host
 *   just pushed; omitted callers read it from the host.
 */
export function renderDatabaseTabs(list) {
    const databases = list ?? host?.listDatabases();
    // No host yet (and no list handed in) means there is no registry to draw:
    // leave the template's hidden elements exactly as they ship rather than
    // rendering an empty strip over them.
    if (!databases) return;
    const visible = databases.length >= MIN_DATABASES_FOR_CHROME;
    renderStrip(databases, visible);
    renderOverview(databases, visible);
}

/**
 * ⌘1-9 and ⌘W, from the desktop entry's keydown handler.
 *
 * Page-level rather than menu accelerators on purpose: AppKit resolves menu key
 * equivalents against the ACTIVE keyboard layout and silently drops the ones it
 * cannot reach, and WKWebView hands key equivalents to the page before menu
 * dispatch anyway.
 *
 * @param {KeyboardEvent} event
 * @returns {Promise<unknown> | null} the action's promise when this event was
 *   HANDLED (`preventDefault` has already been called for it), or null when it
 *   is not ours — in which case the event is left untouched, which is what lets
 *   ⌘W still close the window at one open database.
 */
export function handleDatabaseShortcut(event) {
    if (!host) return null;
    // ⌥ is never ours (⌘⌥1 belongs to nobody here). ⇧ is rejected per branch
    // rather than globally: ⌘⇧W is Close All Windows, but ⌘⇧1 is how ⌘1
    // reaches a layout whose digits sit in the shifted position — see
    // shortcutIndex.
    if (!(event.metaKey || event.ctrlKey) || event.altKey) return null;

    const databases = host.listDatabases();
    if (!event.shiftKey && typeof event.key === 'string' && event.key.toLowerCase() === 'w') {
        // At one database ⌘W keeps its old meaning — close the window. Leaving
        // the event un-prevented is what hands it back to the shell's menu.
        if (databases.length < MIN_DATABASES_FOR_CHROME) return null;
        const active = databases.find(database => database.isActive);
        if (!active) return null;
        event.preventDefault();
        return closeFromUi(active.dbId);
    }

    const index = shortcutIndex(event);
    if (index === null) return null;
    const target = databases[index];
    // Past the end: a no-op, and NOT prevented — the user pressed a chord this
    // window has no meaning for.
    if (!target) return null;
    event.preventDefault();
    return switchTo(target.dbId);
}

/**
 * Closes `dbId`, prompting first when it has unsaved changes.
 *
 * `host.closeDatabase` DISCARDS them without asking — this prompt is the only
 * thing between a stray click on a tab's × and losing the edits, which is why
 * an unavailable confirmation fails without closing the database.
 *
 * Not exported: every close in the UI goes through `closeFromUi`, which adds
 * the error surfacing the click and key handlers have no caller to do for them.
 *
 * @returns {Promise<boolean>} whether the database was closed.
 */
async function requestCloseDatabase(dbId) {
    if (!host) return false;
    const closing = () => host?.listDatabases().find(entry => entry.dbId === dbId);
    let database = closing();
    // Already gone (a double click on ×, a close raced with the shell's own):
    // closeDatabase would reject on the unknown id, which is right for a
    // programmatic caller and noise for this one.
    if (!database) return false;
    // A text still in its cell editor is stored first, as for a click elsewhere,
    // and is an unsaved change below; so is one whose answer is not here yet.
    const leaving = database.isActive ? leaveDatabase() : null;
    if (leaving) {
        if (!await leaving) return false;
        database = closing();
        if (!database) return false;
    }
    if (database.isDirty || host.hasUnsavedWork?.(dbId)) {
        const askingHost = host;
        const activeId = host.activeDatabaseId();
        // Browser confirm is unavailable in the desktop webview. Reuse the
        // in-page dialog; cancellation and database switches settle it false.
        const discard = await withSaveHeld(dbId, () => confirmClose({
            title: 'Unsaved changes',
            // The file's own name is a `{name}` part, never text spliced into
            // the app's: on most systems a file name may hold a newline.
            message: [
                ['"', { name: database.name }, '" has unsaved changes.'],
                'Closing it discards them. Close without saving?'
            ],
            confirmLabel: 'Close without saving'
        }));
        if (discard !== true) return false;
        // The prompt is asynchronous: a menu action can switch or close a
        // database before the answer. Never apply a stale close to a new view.
        if (host !== askingHost || host.activeDatabaseId() !== activeId
            || !host.listDatabases().some(entry => entry.dbId === dbId)) return false;
    }
    await host.closeDatabase(dbId);
    return true;
}

// ---- internals ------------------------------------------------------------

/** `ask()`'s answer. A Save of `dbId` that waits for another program does not finish behind the question. */
async function withSaveHeld(dbId, ask) {
    const release = host.holdSave?.(dbId);
    try {
        return await ask();
    } finally {
        release?.();
    }
}

/**
 * 0-based position for ⌘1-9, or null.
 *
 * `event.code` is PRIMARY and layout-independent: it names the physical key,
 * so ⌘+the-1-key selects the first database whatever that key types. This is
 * not a preference — it is this project's most expensive recurring lesson.
 * AppKit resolves key equivalents against the ACTIVE keyboard layout and
 * silently drops the unreachable ones (a menu item bound to `CmdOrCtrl+=`
 * shipped dead on this machine's Italian-Pro layout), and matching on
 * `event.key` here would repeat it in the page handler: on an AZERTY-shaped
 * layout the digit row types `&é"…` unshifted, so `key` is never '1' without
 * Shift and is '1' only WITH it. Both of those are the same physical Digit1,
 * and both must select the first database. Shift is therefore ignored on this
 * path entirely (the ⌘⇧3/4/5 screenshot chords never reach the page — the OS
 * takes them first).
 *
 * `event.key` stays as an additional accept for events that carry no `code`
 * (synthetic events, older engines); it can only ever match a real digit.
 */
function shortcutIndex(event) {
    const physical = /^Digit([1-9])$/.exec(typeof event.code === 'string' ? event.code : '');
    if (physical) return Number(physical[1]) - 1;
    if (typeof event.key === 'string' && /^[1-9]$/.test(event.key)) return Number(event.key) - 1;
    return null;
}

/**
 * A switch is a real operation (it swaps the whole UI state and reloads the
 * grid), so its failure belongs in the status line, not in an unhandled
 * rejection behind chrome that now points at the wrong database.
 */
async function switchTo(dbId) {
    // Only reachable before initDatabaseTabs if the host pushed a
    // `databasesChanged` during start() and the user clicked a tab in that
    // window — which the two-database threshold already makes impossible, since
    // start() boots exactly one. Guarded anyway: a TypeError here would be a
    // dead tab strip for the rest of the session.
    if (!host) return false;
    const leaving = leaveDatabase();
    if (leaving && !await leaving) return false;
    return host.setActiveDb(dbId).catch(surface('Database switch failed'));
}

function closeFromUi(dbId) {
    return requestCloseDatabase(dbId).catch(surface('Close failed'));
}

/**
 * The active database as of the last render. The only state this module keeps,
 * and it describes the RENDER, not the registry: it is what lets a switch
 * scroll the newly active tab into view without every other re-render doing
 * the same. Re-renders are frequent — a dirty flag flips on every edit — and
 * scrolling on each one would fight a user who has scrolled the strip.
 */
let scrolledActiveDbId = null;

/** The two focusable roles a tab is built from, by class name. */
const TAB_SELECT = 'db-tab-select';
const TAB_CLOSE = 'db-tab-close';

/**
 * What each list shows, by database: `element`, its place in the list, and
 * `update`, which writes the registry's row to it. By the list's own node, so
 * another document starts empty.
 */
const drawnIn = new WeakMap();

/**
 * Draws one element a database in `list`, and changes what is there in place.
 * Renders are FREQUENT — the host notifies on every dirty-flag flip, i.e. on
 * every edit — and can come between the press and the release of a mouse
 * button: a button taken out or moved meanwhile gets no click, and one with the
 * keyboard focus loses it. So an element goes only with its database.
 */
function drawDatabases(list, databases, build) {
    const drawn = drawnIn.get(list) ?? new Map();
    drawnIn.set(list, drawn);
    const open = new Set(databases.map(database => database.dbId));
    for (const [dbId, { element }] of drawn) {
        if (open.has(dbId)) continue;
        element.remove();
        drawn.delete(dbId);
    }
    databases.forEach((database, index) => {
        if (!drawn.has(database.dbId)) drawn.set(database.dbId, build(database.dbId));
        const { element, update } = drawn.get(database.dbId);
        update(database);
        const there = list.children[index];
        if (there !== element) list.insertBefore(element, there ?? null);
    });
    return drawn;
}

/**
 * The database whose tab holds focus, on either of its buttons, or null.
 *
 * Keyed off the class name rather than a DOM walk: both roles are built here
 * and carry exactly one class, so this is precise without needing `closest`.
 * The sidebar overview's rows also carry `data-db-id` but are `<li>`s with a
 * different class, and are not focusable.
 */
function focusedTabDatabase() {
    const active = document.activeElement;
    const role = active?.className;
    if (role !== TAB_SELECT && role !== TAB_CLOSE) return null;
    return active?.dataset?.dbId ?? null;
}

function renderStrip(databases, visible) {
    const strip = document.getElementById('dbTabStrip');
    if (!strip) return;
    strip.hidden = !visible;
    const focused = focusedTabDatabase();
    const drawn = drawDatabases(strip, databases, buildTab);

    const activeDbId = databases.find(database => database.isActive)?.dbId ?? null;
    if (visible && activeDbId !== null && activeDbId !== scrolledActiveDbId) {
        // At the open cap the strip is wider than any window, so ⌘7 could
        // otherwise select a tab that never comes into view. Optional-called:
        // it is a nicety, and the unit runner's DOM stand-in has no layout.
        drawn.get(activeDbId).element.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
    scrolledActiveDbId = activeDbId;

    // The database that held focus may be gone — the close button the user just
    // pressed Enter on is the ordinary way that happens. Fall back to the now
    // active tab so keyboard navigation survives its own close instead of
    // dumping focus on the body.
    if (focused && !drawn.has(focused) && activeDbId !== null) drawn.get(activeDbId).select.focus?.();
}

/**
 * One tab: a select button and a close button, siblings rather than nested
 * (a button inside a button is invalid HTML and unfocusable in practice), so
 * both are natively keyboard-operable without a roving-tabindex implementation.
 */
function buildTab(dbId) {
    const element = document.createElement('div');
    element.dataset.dbId = dbId;

    const select = document.createElement('button');
    select.type = 'button';
    select.className = TAB_SELECT;
    select.dataset.dbId = dbId;
    select.addEventListener('click', () => { void switchTo(dbId); });
    const describe = describeIn(select, 'db-tab-name', 'db-tab-engine', 'db-tab-dirty');
    element.appendChild(select);

    const close = document.createElement('button');
    close.type = 'button';
    close.className = TAB_CLOSE;
    close.dataset.dbId = dbId;
    const icon = document.createElement('span');
    icon.className = 'codicon codicon-close';
    close.appendChild(icon);
    close.addEventListener('click', () => { void closeFromUi(dbId); });
    element.appendChild(close);

    return {
        element,
        select,
        update(database) {
            element.className = database.isActive ? 'db-tab active' : 'db-tab';
            // Two open files can share a basename; the path is what tells them apart.
            select.title = database.path ?? database.name;
            // A group of toggle buttons rather than an ARIA tablist: a tablist promises
            // arrow-key navigation between tabs and a labelled panel per tab, and a
            // half-kept promise reads worse to a screen reader than an honest one.
            select.setAttribute('aria-pressed', database.isActive ? 'true' : 'false');
            describe(database);
            close.title = `Close ${database.name}`;
            close.setAttribute('aria-label', `Close ${database.name}`);
        }
    };
}

/**
 * The name, the engine and the unsaved mark in a database's button, in either
 * list: made once, then written by the function this answers.
 */
function describeIn(button, nameClass, engineClass, dirtyClass) {
    const name = document.createElement('span');
    name.className = nameClass;
    button.appendChild(name);
    const engine = document.createElement('span');
    engine.className = engineClass;
    button.appendChild(engine);
    let dirty = null;
    return (database) => {
        // textContent throughout: a database name is a filename, i.e. arbitrary
        // user-controlled text.
        if (name.textContent !== database.name) name.textContent = database.name;
        engine.dataset.engine = database.engine;
        if (engine.textContent !== database.engine) engine.textContent = database.engine;
        if (database.isDirty && !dirty) dirty = button.appendChild(dirtyMarker(dirtyClass));
        if (!database.isDirty && dirty) {
            dirty.remove();
            dirty = null;
        }
    };
}

function renderOverview(databases, visible) {
    const title = document.getElementById('sectionOpenDatabases');
    const badge = document.getElementById('openDatabasesBadge');
    const list = document.getElementById('openDatabasesList');
    if (title) title.hidden = !visible;
    if (badge) badge.textContent = String(databases.length);
    if (!list) return;
    // The `hidden` ATTRIBUTE is the desktop gate; the `hidden` CLASS is the
    // user's collapse (sidebar.js toggleSection). Two mechanisms on purpose:
    // re-rendering must not un-collapse a section the user closed.
    list.hidden = !visible;
    drawDatabases(list, databases, buildOverviewItem);
}

function buildOverviewItem(dbId) {
    const element = document.createElement('li');
    element.dataset.dbId = dbId;

    // The row's content lives in a real button, like the schema tree's rows
    // (sidebar.js renderSidebarList): `.list-item` is a bare flex container
    // now and `.list-item-select` carries the padding, the hover target and
    // the keyboard focus. The click listener stays on the row, where a click
    // on the button bubbles to it — including the synthetic click a keyboard
    // activation fires.
    const select = document.createElement('button');
    select.type = 'button';
    select.className = 'list-item-select';
    const icon = document.createElement('span');
    icon.className = 'item-icon codicon codicon-database';
    select.appendChild(icon);
    const describe = describeIn(select, 'item-name', 'db-item-engine', 'db-item-dirty');
    element.appendChild(select);

    element.addEventListener('click', () => { void switchTo(dbId); });
    return {
        element,
        update(database) {
            // `list-item` for the sidebar's shared hover/selected styling — but
            // deliberately NO data-name/data-type. sidebar.js's delegated handler reads
            // that pair as "a table was clicked" (and desktop-viewer.js's console
            // wiring closes the console on it); an entry carrying them would select a
            // table that does not exist.
            element.className = database.isActive
                ? 'list-item db-list-item selected'
                : 'list-item db-list-item';
            element.title = database.path ?? database.name;
            select.setAttribute('aria-label', `Switch to ${database.name}`);
            if (database.isActive) select.setAttribute('aria-current', 'true');
            else select.removeAttribute('aria-current');
            describe(database);
        }
    };
}

function dirtyMarker(className) {
    const dirty = document.createElement('span');
    dirty.className = className;
    dirty.title = 'Unsaved changes';
    // aria-hidden: the dot is decorative, and `title` already carries the fact
    // for anyone who hovers.
    dirty.setAttribute('aria-hidden', 'true');
    dirty.textContent = '●';
    return dirty;
}
