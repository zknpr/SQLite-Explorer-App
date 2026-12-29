import './vscode_mock_setup';

/**
 * An export that was started always says how it ended, whatever is on screen by
 * then: a failure in a message that stays until it is closed, a success in the
 * status line.
 */
import { afterEach, before, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createDeferred } from './helpers/deferred';
import { FakeDocument, FakeElement, installFakeDom, uninstallFakeDom } from './helpers/fake-dom';

(globalThis as any).acquireVsCodeApi = () => ({ getState: () => undefined, setState() {}, postMessage() {} });

const stateModulePath = '../../core/ui/modules/state.js';
const apiModulePath = '../../core/ui/modules/api.js';
const exportModulePath = '../../core/ui/modules/export.js';
const modalsModulePath = '../../core/ui/modules/modals.js';
const dbTabsModulePath = '../../core/ui/modules/db-tabs.js';

describe('the outcome of a table export', () => {
    // One document for the file: modals.js keeps the dialog it built.
    const dom: FakeDocument = installFakeDom();
    let statusLine: FakeElement;
    let state: any;
    let backendApi: any;
    let originalExportTable: unknown;
    let originalName: unknown;
    let consoleError: any;

    before(async () => {
        ({ state } = await import(stateModulePath));
        ({ backendApi } = await import(apiModulePath));
        (await import(modalsModulePath)).initModals();
        for (const [tag, id] of [['span', 'statusText'], ['select', 'exportFormat'], ['div', 'exportModal']]) {
            const element = dom.createElement(tag);
            element.id = id;
            if (id === 'exportModal') element.className = 'modal-overlay';
            dom.body.appendChild(element);
        }
        // The template's message dialog.
        const notice = dom.createElement('div');
        notice.id = 'noticeModal';
        notice.className = 'modal-overlay hidden';
        for (const [tag, id, className] of [['span', 'noticeModalTitle', 'modal-title'], ['button', '', 'modal-close'],
            ['div', 'noticeModalBody', 'modal-body'], ['button', '', 'btn-secondary modal-cancel']]) {
            const element = dom.createElement(tag);
            element.id = id;
            element.className = className;
            if (tag === 'button') element.dataset.modal = 'noticeModal';
            if (className.includes('modal-cancel')) element.textContent = 'Close';
            notice.appendChild(element);
        }
        dom.body.appendChild(notice);
        (dom.getElementById('exportFormat') as any).value = 'csv';
        statusLine = dom.getElementById('statusText')!;
        const querySelectorAll = dom.querySelectorAll.bind(dom);
        dom.querySelectorAll = (selector: string) =>
            (selector === '.export-col-check:checked' ? [{ value: 'id' }] as any : querySelectorAll(selector));
    });

    beforeEach(() => {
        originalExportTable = backendApi.exportTable;
        originalName = backendApi.databaseName;
        backendApi.databaseName = (dbId: string) => (dbId === 'a' ? 'sales.db' : 'other.db');
        consoleError = mock.method(console, 'error', () => {});
        dom.activeElement = null;
        Object.assign(state, {
            dbId: 'a', selectedTable: 'orders', selectedTableType: 'table', tableColumns: [{ name: 'id' }],
            selectedRowIds: new Set(), gridReadOnlyRowReasons: {}, gridData: [], editingCellInfo: null,
            connectionGeneration: 1, contentGeneration: 1
        });
    });

    afterEach(() => {
        const close = dialog()?.close;
        if (close) dom.dispatchClick(close);
        backendApi.exportTable = originalExportTable;
        backendApi.databaseName = originalName;
        consoleError.mock.restore();
    });

    const text = (node: FakeElement): string => node.textContent + node.children.map(text).join('');

    /** The open message: its title, its paragraphs and the buttons it offers. */
    function dialog() {
        const open = ['noticeModal', 'destructiveConfirmModal'].map(id => dom.getElementById(id))
            .filter((overlay): overlay is FakeElement => !!overlay && !overlay.classList.contains('hidden'));
        assert.ok(open.length <= 1, 'one dialog at a time');
        const overlay = open[0];
        if (!overlay) return null;
        const nodes = [...overlay.walk()];
        const buttons = nodes.filter(node => node.tagName === 'BUTTON' && !(node as any).hidden && !node.className.includes('modal-close'));
        return {
            title: text(nodes.find(node => node.className === 'modal-title')!),
            message: nodes.find(node => node.className === 'modal-body')!.children.map(text),
            buttons: buttons.map(text),
            close: buttons[0]
        };
    }

    /** Start an export, let `meanwhile` happen on the page, then end it with `outcome`. */
    async function exportWhile(meanwhile: () => void, outcome: { success?: boolean; savedAs?: string } | Error) {
        const { submitExport } = await import(exportModulePath);
        const ended = createDeferred<unknown>();
        backendApi.exportTable = () => ended.promise;
        const pending = submitExport();
        assert.equal(statusLine.textContent, 'Exporting...');
        meanwhile();
        if (outcome instanceof Error) ended.reject(outcome);
        else ended.resolve(outcome);
        await pending;
        await new Promise(resolve => setImmediate(resolve));
    }

    async function until(condition: () => boolean, what: string) {
        for (let i = 0; i < 100; i++) {
            if (condition()) return;
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        assert.fail(what);
    }

    const switchAway = () => { state.dbId = 'b'; state.connectionGeneration++; state.contentGeneration++; };
    const switchBack = () => { state.dbId = 'a'; state.contentGeneration++; };
    const saved = { success: true, savedAs: 'orders.csv' };
    const full = new Error('No space left on device');
    const failure = {
        title: 'Export failed',
        message: ['The export of orders from sales.db failed.', 'No space left on device'],
        buttons: ['Close']
    };
    const shown = () => { const open = dialog(); return open && { title: open.title, message: open.message, buttons: open.buttons }; };

    it('is a message that stays when the export failed', async () => {
        await exportWhile(() => {}, full);
        assert.equal(statusLine.textContent, 'Export failed: No space left on device');
        assert.deepEqual(shown(), failure);
        dom.dispatchClick(dialog()!.close);
        assert.equal(shown(), null);
    });

    it('is told after a switch to another database, and names the one it was for', async () => {
        await exportWhile(switchAway, full);
        assert.equal(statusLine.textContent, 'Export from sales.db failed: No space left on device');
        assert.deepEqual(shown(), failure);
        dom.dispatchClick(dialog()!.close);
        state.dbId = 'a';
        await exportWhile(switchAway, saved);
        assert.equal(statusLine.textContent, 'Exported to orders.csv from sales.db');
        assert.equal(shown(), null);
    });

    it('is told after a switch away and back, and after a refresh', async () => {
        for (const meanwhile of [() => { switchAway(); switchBack(); }, () => { state.contentGeneration++; }]) {
            await exportWhile(meanwhile, saved);
            assert.equal(statusLine.textContent, 'Exported to orders.csv');
            assert.equal(shown(), null);
            await exportWhile(meanwhile, full);
            assert.equal(statusLine.textContent, 'Export failed: No space left on device');
            assert.deepEqual(shown(), failure);
            dom.dispatchClick(dialog()!.close);
        }
    });

    it('does not take the keyboard from someone who is typing', async () => {
        const editor = dom.createElement('textarea');
        dom.body.appendChild(editor);
        dom.activeElement = editor;
        await exportWhile(() => {}, full);
        await new Promise(resolve => setTimeout(resolve, 400));
        assert.equal(shown(), null);
        assert.equal(statusLine.textContent, 'Export failed: No space left on device');
        dom.activeElement = null;
        await until(() => shown() !== null, 'the message opens once the field is left');
        assert.deepEqual(shown(), failure);
    });

    it('waits for a question that is open', async () => {
        const { confirmDestructiveAction } = await import(modalsModulePath);
        const answer = confirmDestructiveAction({ message: 'Drop it?', confirmLabel: 'Drop' });
        dom.activeElement = null;
        await exportWhile(() => {}, full);
        assert.deepEqual(shown(), { title: 'Confirm', message: ['Drop it?'], buttons: ['Cancel', 'Drop'] });
        dom.dispatchClick(dialog()!.close);
        assert.equal(await answer, false);
        await until(() => shown() !== null, 'the message follows the question');
        assert.deepEqual(shown(), failure);
    });

    it('stays when a database switch closes the other dialogs', async () => {
        const { closeAllModals, openModal } = await import(modalsModulePath);
        await exportWhile(() => {}, full);
        openModal('exportModal');
        closeAllModals();
        assert.equal(dom.getElementById('exportModal')!.classList.contains('hidden'), true);
        assert.deepEqual(shown(), failure);
    });

    it('shares its message dialog with the files a full window refused', async () => {
        const { tellWindowFull } = await import(dbTabsModulePath);
        await tellWindowFull(['new.db'], 16);
        assert.deepEqual(shown(), {
            title: 'Could not open',
            message: ['"new.db" was not opened: 16 databases are already open in this window.',
                'Close one first, or choose File > Open in New Window and open it there.'],
            buttons: ['Close']
        });
        const second = tellWindowFull(['a.db', 'b.db'], 16);
        dom.dispatchClick(dialog()!.close);
        await second;
        assert.deepEqual(shown()!.message, [
            'These files were not opened, because 16 databases are already open in this window: a.db, b.db',
            'Close one first, or choose File > Open in New Window and open them there.'
        ]);
    });

    it('is a word in the status line when the user cancelled it', async () => {
        await exportWhile(switchAway, { success: false, cancelled: true } as any);
        assert.equal(statusLine.textContent, 'Export cancelled');
        assert.equal(shown(), null);
    });
});
