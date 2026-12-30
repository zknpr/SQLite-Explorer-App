import './vscode_mock_setup';

/**
 * A change whose dialog is not there any more when it fails. On the native
 * engine a failure can take the unsaved changes with it: the host then loads
 * the page again before it answers (desktop-host.js
 * reconcileTxnAfterMutationFailure), which closes every dialog about the
 * database (closeDatabaseTargetModals), so the reason and what was typed go
 * into a message that stays.
 */
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom, uninstallFakeDom } from './helpers/fake-dom';

const modules = '../../core/ui/modules/';
const LOSS = 'disk I/O error (SQLITE_IOERR). SQLite rolled back the open transaction: the unsaved changes to a.db were '
    + 'discarded, back to the last Save. The undo history was cleared.';
/** desktop-host.js MutationOutcomeUnknownError: the change may stand, and is shown as unsaved. */
const UNKNOWN = 'The change got no usable answer (ERR_NATIVE_RPC_TIMEOUT: the request was abandoned), so it may have been applied. '
    + 'Whatever happened is kept as unsaved: Save keeps it, File > Refresh discards it.';
const settle = () => new Promise(resolve => setTimeout(resolve, 5));

describe('a change that fails when its dialog is gone', () => {
    const dom = installFakeDom();
    const restore: Array<() => void> = [];
    let state: any;
    let backendApi: any;
    let modals: any;
    let crud: any;
    let views: any;

    /** An element with what the dialogs' code sets besides (fake-dom.ts has what modals.js needs). */
    function add(id: string, { tag = 'div', className = '', parent = dom.body as any, ...more }: Record<string, any> = {}) {
        const element: any = dom.createElement(tag);
        Object.assign(element, { id, className }, more);
        parent.appendChild(element);
        return element;
    }
    const byId = (id: string) => dom.getElementById(id) as any;
    const text = (node: any): string => node.textContent + node.children.map(text).join('');
    /** The message on screen: its title and paragraphs, closed as the user closes it; null when there is none. */
    function notice() {
        if (byId('noticeModal').classList.contains('hidden')) return null;
        const said = [byId('noticeModalTitle').textContent, ...byId('noticeModalBody').children.map(text)];
        dom.dispatchClick(byId('noticeModalClose'));
        return said;
    }
    const status = () => byId('statusText').textContent;
    const isOpen = (modalId: string) => !byId(modalId).classList.contains('hidden');

    /** What refreshContent does to the dialogs, whoever asked for it (desktop-viewer.js refreshContentOnce). */
    function pageLoadedAgain() {
        state.contentGeneration++;
        modals.closeDatabaseTargetModals();
    }
    /** What a switch to another database does (desktop-viewer.js). */
    function otherDatabaseInFront() {
        modals.closeAllModals();
        state.dbId = 'db-b';
    }
    /** `method` fails with `message`, and the host's `code` for it, after `meanwhile`. */
    function failing(method: string, message: string, meanwhile: () => void, code?: string) {
        stub(method, async () => { meanwhile(); throw Object.assign(new Error(message), code === undefined ? {} : { code }); });
    }
    function stub(method: string, answer: (...args: any[]) => unknown) {
        const original = backendApi[method];
        restore.push(() => { backendApi[method] = original; });
        backendApi[method] = answer;
    }

    before(async () => {
        const create = dom.createElement.bind(dom);
        dom.createElement = (tagName: string) => {
            const element: any = create(tagName);
            const { classList } = element;
            element.style = {};
            element.value = '';
            Object.defineProperty(element, 'classList', {
                value: { ...classList, toggle: (name: string, on: boolean) => (on ? classList.add(name) : classList.remove(name)) }
            });
            return element;
        };
        // The one selector of these dialogs the fake document does not read.
        const all = dom.querySelectorAll.bind(dom);
        dom.querySelectorAll = (selector: string) => (selector.startsWith('#addRowForm textarea')
            ? byId('addRowForm').querySelectorAll('textarea').filter((input: any) => input.disabled !== true) : all(selector));

        add('statusText');
        add('toolbarButton', { tag: 'button' });
        for (const id of ['addRowModal', 'deleteModal', 'createTableModal', 'addColumnModal', 'viewModal', 'noticeModal']) {
            add(id, { className: 'modal-overlay hidden' });
            add(id + 'Error', { parent: byId(id), hidden: true });
        }
        add('noticeModalTitle', { tag: 'span', parent: byId('noticeModal') });
        add('noticeModalBody', { parent: byId('noticeModal') });
        add('noticeModalClose', { tag: 'button', className: 'modal-cancel', parent: byId('noticeModal') }).dataset.modal = 'noticeModal';
        add('addRowForm', { parent: byId('addRowModal') });
        add('deleteConfirmText', { tag: 'p', parent: byId('deleteModal') });
        add('newTableName', { tag: 'input', parent: byId('createTableModal') });
        add('columnDefinitions', { parent: byId('createTableModal') });
        for (const id of ['newColumnName', 'newColumnType', 'newColumnDefault']) add(id, { tag: 'input', parent: byId('addColumnModal') });
        for (const id of ['viewModalTitle', 'viewNameInput', 'viewSelectSql', 'viewValidationStatus', 'viewTriggerOptions', 'viewTriggerSummary', 'viewPreserveTriggers',
            'btnOpenViewInVsCode', 'btnReloadViewDefinition', 'btnSaveView']) add(id, { parent: byId('viewModal') });

        ({ state } = await import(modules + 'state.js'));
        ({ backendApi } = await import(modules + 'api.js'));
        modals = await import(modules + 'modals.js');
        crud = await import(modules + 'crud.js');
        views = await import(modules + 'views.js');
        modals.initModals();
        views.initViews();
    });
    after(uninstallFakeDom);

    beforeEach(() => {
        Object.assign(state, {
            dbId: 'db-a', isDbConnected: true, isReadOnly: false, isGridReloading: false, connectionGeneration: 1, contentGeneration: 1,
            selectedTable: 'items', selectedTableType: 'table', selectedTableIdentity: null, selectedRowIds: new Set(), selectedColumns: new Set(),
            selectedCells: [], tableColumns: [{ name: 'code', type: 'TEXT', notnull: 0 }, { name: 'note', type: 'TEXT', notnull: 0 }],
            gridData: [[1, 'a', 'b']], gridReadOnlyRowReasons: {}, gridOversizedCells: {}, gridExactIntegerTexts: {}
        });
        stub('databaseName', (dbId: string) => ({ 'db-a': 'a.db', 'db-b': 'b.db' })[dbId]);
        const { error } = console;
        restore.push(() => { console.error = error; });
        console.error = () => {};
        byId('statusText').textContent = '';
        // The dialogs are opened from here, and give the keyboard back to it as they close.
        byId('toolbarButton').focus();
    });
    afterEach(() => {
        for (const undo of restore.splice(0).reverse()) undo();
        modals.closeAllModals();
        Object.assign(state, {
            dbId: null, isDbConnected: false, selectedTable: null, tableColumns: [], gridData: [], selectedRowIds: new Set(),
            selectedColumns: new Set(), connectionGeneration: 0, contentGeneration: 0
        });
    });

    const type = (id: string, value: string) => { byId(id).value = value; };
    const changes: Record<string, {
        modalId: string; method: string; open: () => void; submit: () => unknown; what: string; typed: string[];
    }> = {
        'Add Row': {
            modalId: 'addRowModal', method: 'insertRow',
            open: () => {
                crud.openAddRowModal();
                Object.assign(byId('addRowField_0'), { value: 'x-1' });
                Object.assign(byId('addRowField_1'), { value: 'n'.repeat(300) });
            },
            submit: () => crud.submitAddRow(),
            what: 'Add Row to items', typed: ['Typed for code: "x-1"', `Typed for note: "${'n'.repeat(200)}…"`]
        },
        'Delete rows': {
            modalId: 'deleteModal', method: 'deleteRows',
            open: () => { state.selectedRowIds = new Set([1]); crud.openDeleteModal(); },
            submit: () => crud.submitDelete(),
            what: 'Delete from items', typed: []
        },
        'Delete columns': {
            modalId: 'deleteModal', method: 'deleteColumns',
            open: () => { state.selectedColumns = new Set(['note']); crud.openDeleteModal(); },
            submit: () => crud.submitDelete(),
            what: 'Drop column from items', typed: []
        },
        'Create Table': {
            modalId: 'createTableModal', method: 'createTable',
            open: () => {
                crud.openCreateTableModal();
                type('newTableName', 'later');
                const row = dom.querySelector('.column-def-row')!;
                (row.querySelector('.col-name') as any).value = 'id';
                (row.querySelector('.col-type') as any).value = 'INTEGER';
                (row.querySelector('.col-default') as any).value = '7';
            },
            submit: () => crud.submitCreateTable(),
            what: 'Create Table later', typed: ['Typed for columns: "id INTEGER 7"']
        },
        'Add Column': {
            modalId: 'addColumnModal', method: 'addColumn',
            open: () => { crud.openAddColumnModal(); type('newColumnName', 'extra'); type('newColumnType', 'TEXT'); type('newColumnDefault', 'none'); },
            submit: () => crud.submitAddColumn(),
            what: 'Add Column to items', typed: ['Typed for column: "extra TEXT none"']
        },
        'Create view': {
            modalId: 'viewModal', method: 'createView',
            open: () => {
                stub('validateViewDefinition', async () => ({}));
                views.openCreateViewModal();
                type('viewNameInput', 'recent');
                type('viewSelectSql', 'SELECT code FROM items');
            },
            submit: async () => { dom.dispatchClick(byId('btnSaveView')); await settle(); },
            what: 'Saving view recent', typed: ['Typed for query: "SELECT code FROM items"']
        }
    };

    for (const [name, change] of Object.entries(changes)) {
        it(name + ': the page was loaded again, which closed the dialog', async () => {
            change.open();
            assert.equal(isOpen(change.modalId), true);
            failing(change.method, LOSS, pageLoadedAgain);
            await change.submit();
            await settle();
            assert.equal(isOpen(change.modalId), false);
            assert.equal(status(), `${change.what} failed: ${LOSS}`);
            assert.deepEqual(notice(), ['Change failed', `${change.what} in a.db failed.`, LOSS, ...change.typed]);
            await settle();
            assert.equal(notice(), null, 'told once');
        });

        it(name + ': its answer was lost, so it may have been made', async () => {
            for (const [meanwhile, where] of [[pageLoadedAgain, ''], [otherDatabaseInFront, ' in a.db']] as const) {
                change.open();
                failing(change.method, UNKNOWN, meanwhile, 'ERR_MUTATION_OUTCOME_UNKNOWN');
                await change.submit();
                await settle();
                assert.equal(status(), `${change.what} may have worked${where}. Look before doing it again. ${UNKNOWN}`);
                assert.deepEqual(notice(), ['Change may have been made', `${change.what} in a.db may have worked. Look before doing it again.`, UNKNOWN, ...change.typed]);
                state.dbId = 'db-a';
                // The host's error says so, not its words.
                change.open();
                failing(change.method, UNKNOWN, meanwhile);
                await change.submit();
                await settle();
                assert.deepEqual([notice()![0], status().startsWith(`${change.what} failed`)], ['Change failed', true]);
                state.dbId = 'db-a';
            }
        });

        it(name + ': another database was put in front', async () => {
            change.open();
            failing(change.method, LOSS, otherDatabaseInFront);
            await change.submit();
            await settle();
            assert.equal(status(), `${change.what} failed in a.db: ${LOSS}`);
            assert.deepEqual(notice(), ['Change failed', `${change.what} in a.db failed.`, LOSS, ...change.typed]);
        });

        it(name + ': the dialog that is still open says it, with no other message', async () => {
            change.open();
            failing(change.method, 'constraint failed', () => {});
            await change.submit();
            await settle();
            assert.equal(isOpen(change.modalId), true);
            assert.equal(status(), 'Error: constraint failed');
            assert.equal(notice(), null);
        });
    }

    it('a delete with no dialog (⌘⌫) says it in a message only when the page was loaded again', async () => {
        const removal = async (meanwhile: () => void, message: string) => {
            state.selectedRowIds = new Set([1]);
            failing('deleteRows', message, meanwhile);
            await crud.submitDelete();
            await settle();
        };
        await removal(() => {}, 'FOREIGN KEY constraint failed');
        assert.deepEqual([status(), notice()], ['Error: FOREIGN KEY constraint failed', null]);
        await removal(pageLoadedAgain, LOSS);
        assert.deepEqual(notice(), ['Change failed', 'Delete from items in a.db failed.', LOSS]);
    });

    it('a change that was made is not called failed when the tables cannot be read again behind it', async () => {
        for (const name of ['Create Table', 'Delete columns', 'Create view']) {
            const change = changes[name];
            change.open();
            stub(change.method, async () => { pageLoadedAgain(); return { ok: true }; });
            stub('fetchSchema', async () => { throw new Error('disk I/O error'); });
            await change.submit();
            await settle();
            assert.deepEqual([status(), notice()], ['Error loading schema', null], name);
        }
    });

    it('a view that could not be saved is told once the editor opened since is closed', async () => {
        const change = changes['Create view'];
        change.open();
        failing(change.method, LOSS, () => { pageLoadedAgain(); views.openCreateViewModal(); });
        await change.submit();
        assert.deepEqual([isOpen('viewModal'), status(), notice()], [true, '', null]);
        modals.closeModal('viewModal');
        await new Promise(resolve => setTimeout(resolve, 250));
        assert.deepEqual(notice(), ['Change failed', 'Saving view recent in a.db failed.', LOSS, ...change.typed]);
    });

    describe('a view whose Save ends before the write', () => {
        const change = () => changes['Create view'];
        const CLOSED = 'Its editor was closed before the view was saved.';

        it('its query could not be checked, and the page was loaded again', async () => {
            change().open();
            failing('validateViewDefinition', 'disk I/O error', pageLoadedAgain);
            await change().submit();
            await settle();
            assert.equal(status(), 'Saving view recent failed: disk I/O error');
            assert.deepEqual(notice(), ['Change failed', 'Saving view recent in a.db failed.', 'disk I/O error', ...change().typed]);
            await settle();
            assert.equal(notice(), null, 'told once');
        });

        it('its query was checked, and the editor closed by something else than the user', async () => {
            for (const [meanwhile, where] of [[pageLoadedAgain, ''], [otherDatabaseInFront, ' in a.db']] as const) {
                change().open();
                stub('validateViewDefinition', async () => { meanwhile(); return {}; });
                stub('createView', async () => assert.fail('the view is not written'));
                await change().submit();
                await settle();
                assert.equal(status(), `Saving view recent failed${where}: ${CLOSED}`);
                assert.deepEqual(notice(), ['Change failed', 'Saving view recent in a.db failed.', CLOSED, ...change().typed]);
            }
        });

        it('an existing view, whose editor closed while its definition was read again', async () => {
            const definition = { sql: 'CREATE VIEW recent AS SELECT 1', selectSql: 'SELECT 1', triggers: [] };
            for (const [answer, reason] of [[async () => definition, CLOSED], [async () => { throw new Error(LOSS); }, LOSS]] as const) {
                stub('getViewDefinition', async () => definition);
                await views.openEditViewModal('recent');
                assert.equal(isOpen('viewModal'), true);
                stub('validateViewDefinition', async () => ({}));
                type('viewSelectSql', 'SELECT code FROM items');
                stub('getViewDefinition', async () => { pageLoadedAgain(); return answer(); });
                stub('editView', async () => assert.fail('the view is not written'));
                await change().submit();
                await settle();
                assert.deepEqual(notice(), ['Change failed', 'Saving view recent in a.db failed.', reason, ...change().typed]);
            }
        });

        it('the user closed the editor, or it is still open: no message', async () => {
            change().open();
            failing('validateViewDefinition', 'no such table: items', () => modals.closeModal('viewModal'));
            await change().submit();
            await settle();
            assert.deepEqual([status(), notice()], ['', null]);
            change().open();
            failing('validateViewDefinition', 'no such table: items', () => {});
            await change().submit();
            await settle();
            assert.deepEqual([isOpen('viewModal'), byId('viewValidationStatus').textContent, notice()], [true, 'no such table: items', null]);
        });
    });

    it('a typed text comes back with its line breaks, in a box that shows where it ends', async () => {
        const change = changes['Create view'];
        const told = async (query: string) => {
            change.open();
            type('viewSelectSql', query);
            failing(change.method, LOSS, pageLoadedAgain);
            await change.submit();
            await settle();
            const paragraph = byId('noticeModalBody').children.at(-1);
            const boxes = paragraph.children.filter((node: any) => String(node.className).split(' ').includes('typed-lines'));
            return [notice()!.at(-1), boxes.map(text)];
        };
        assert.deepEqual(await told('SELECT code -- the code\nFROM items\r\n\tWHERE 1'),
            ['Typed for query: "SELECT code -- the code\nFROM items\n\tWHERE 1"', ['SELECT code -- the code\nFROM items\n\tWHERE 1']]);
        // A view's query comes out of the file at first: what could pose as the message or reorder it stays escaped.
        assert.deepEqual(await told('SELECT 1\n\u202Eesaelp\n\u2028\u0007x'),
            ['Typed for query: "SELECT 1\n\\u{202E}esaelp\n\\u{2028}\\u{7}x"', ['SELECT 1\n\\u{202E}esaelp\n\\u{2028}\\u{7}x']]);
        assert.deepEqual(await told('SELECT 1\n' + '\n'.repeat(300)), ['Typed for query: "SELECT 1"', []]);
        const long = 'SELECT 1,\n' + 'x'.repeat(300);
        assert.deepEqual(await told(long), [`Typed for query: "${long.slice(0, 200)}…"`, [long.slice(0, 200) + '…']]);
        // A line break in a name stays an escape.
        state.selectedTable = 'it\nems';
        crud.openAddRowModal();
        failing('insertRow', 'no', pageLoadedAgain);
        await crud.submitAddRow();
        await settle();
        assert.equal(notice()![1], 'Add Row to it\\nems in a.db failed.');
    });

    it('a name out of the file cannot reorder the message', async () => {
        state.selectedTable = 'it\u202Eems';
        crud.openAddRowModal();
        failing('insertRow', 'no', pageLoadedAgain);
        await crud.submitAddRow();
        await settle();
        const [, what] = notice()!;
        assert.equal(what.includes('\u202E'), false);
        assert.match(what, / in a\.db failed\.$/);
    });
});
