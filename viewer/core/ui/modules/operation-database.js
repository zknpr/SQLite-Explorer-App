/**
 * The database an operation of the page belongs to. The desktop keeps several
 * open behind one `state`, and an answer can arrive after the user put another
 * in front: a table name, a row id and a connection generation can all be the
 * same in both, so only the database's own id tells them apart. `state.dbId` is
 * always null in the VS Code webview and the web demo, which have one database.
 */
import { state } from './state.js';
import { backendApi } from './api.js';

/**
 * Taken as an operation starts: whether its database is still in front, and the
 * name to report it by once it is not (read now: it may be closed by then).
 */
export function operationDatabase() {
    const dbId = state.dbId;
    const name = backendApi.databaseName?.(dbId) ?? 'another database';
    return { dbId, name, isCurrent: () => state.dbId === dbId };
}
