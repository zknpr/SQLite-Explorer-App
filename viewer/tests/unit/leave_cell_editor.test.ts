import './vscode_mock_setup';

/**
 * Leaving a cell by a click elsewhere: on another cell, another table, another
 * database. The text typed in the open editor is stored first, as a click in
 * the grid does; a refused one keeps the user where they are, with the reason.
 * Escape stays the way to drop it. What is loaded again under an open editor
 * leaves the text alone, or tells it.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createDeferred } from './helpers/deferred';

const modules = '../../core/ui/modules/';
const settle = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

describe('leaving a cell editor', () => {
    let state: any;
    let backendApi: any;
    let editor: any;
    const elements = new Map<string, any>();
    const pointer: Record<string, () => void> = {};
    /** [table, rowId, column, value] of each write the page asked for. */
    let writes: unknown[][] = [];
    let answer: () => unknown = () => 1;
    const restore: Array<() => void> = [];

    const element = () => {
        const classes = new Set<string>(['hidden']);
        let text = '';
        return {
            // A text field hands CRLF and CR back as LF (the HTML standard's API value).
            get value() { return text; },
            set value(next: string) { text = next.replace(/\r\n?/g, '\n'); },
            style: {}, dataset: {}, title: '', textContent: '', innerHTML: '', className: '', disabled: false, readOnly: false,
            isConnected: true, focused: 0,
            classList: {
                add: (name: string) => classes.add(name), remove: (name: string) => classes.delete(name),
                contains: (name: string) => classes.has(name),
                toggle: (name: string, on = !classes.has(name)) => { if (on) classes.add(name); else classes.delete(name); }
            },
            focus() { this.focused++; }, setAttribute() {}, removeAttribute() {}, getAttribute: () => null,
            listeners: {} as Record<string, (event?: unknown) => unknown>,
            addEventListener(type: string, listener: () => void) { this.listeners[type] = listener; }, removeEventListener() {}, appendChild() {}, append() {}, replaceChildren() {}, scrollIntoView() {},
            setSelectionRange() {}, select() {}, querySelector: () => null, querySelectorAll: () => [], closest: () => null, matches: () => false
        } as any;
    };
    const status = () => elements.get('statusText')?.textContent;

    /** Opens the inline editor of `people.name` in the first row and types `text`. */
    function typeInline(text: string) {
        state.editingCellInfo = {
            rowIdx: 0, colIdx: 0, rowId: 1, columnName: 'name', originalValue: 'one', originalText: 'one', table: 'people', tableType: 'table'
        };
        state.activeCellInput = Object.assign(element(), { value: text });
        return state.activeCellInput;
    }

    function stub(name: string, replacement: unknown) {
        const original = backendApi[name];
        restore.push(() => { backendApi[name] = original; });
        backendApi[name] = replacement;
    }

    beforeEach(async () => {
        elements.clear();
        (globalThis as any).document = {
            addEventListener: (type: string, listener: () => void) => { pointer[type] = listener; },
            getElementById: (id: string) => {
                if (id === 'gridContainer' || id === 'vscode-env') return null;
                if (!elements.has(id)) elements.set(id, element());
                return elements.get(id);
            },
            querySelector: () => null, querySelectorAll: () => [], createElement: element, createDocumentFragment: element, createTextNode: () => element()
        };
        ({ state } = await import(modules + 'state.js'));
        ({ backendApi } = await import(modules + 'api.js'));
        editor = await import(modules + 'edit.js');
        Object.assign(state, {
            dbId: 'db-a', isDbConnected: true, isReadOnly: false, connectionGeneration: 1, contentGeneration: 1, contentRefreshPromise: null,
            selectedTable: 'people', renderedTable: 'people', selectedTableType: 'table', selectedTableIdentity: null,
            tableColumns: [{ name: 'name', type: 'TEXT', notnull: 0 }], columnFilters: {}, filterQuery: '',
            gridData: [[1, 'one'], [2, 'two']], gridExactIntegerTexts: {}, gridOversizedCells: {}, gridReadOnlyRowReasons: {},
            selectedCells: [], selectedRowIds: new Set(), pinnedRowIds: new Set(),
            lastSelectedCell: null, isSavingCell: false, editingCellInfo: null, activeCellInput: null, cellPreviewInfo: null
        });
        writes = [];
        answer = () => 1;
        stub('updateCell', async (...args: unknown[]) => { writes.push(args.slice(0, 4)); return answer(); });
        stub('databaseName', (dbId: string) => ({ 'db-a': 'a.db', 'db-b': 'b.db' })[dbId]);
        const { error } = console;
        restore.push(() => { console.error = error; });
        console.error = () => {};
    });

    afterEach(() => {
        for (const undo of restore.splice(0)) undo();
        Object.assign(state, {
            dbId: null, isDbConnected: false, selectedTable: null, renderedTable: null, tableColumns: [], gridData: [],
            editingCellInfo: null, activeCellInput: null, isSavingCell: false, cellPreviewInfo: null, contentRefreshPromise: null,
            connectionGeneration: 0, contentGeneration: 0
        });
        delete (globalThis as any).document;
    });

    it('stores the text before another table is opened, and stays when it is refused', async () => {
        const { selectTableItem } = await import(modules + 'sidebar.js');
        let refusal = new Error('A refusal that is a sentence.');
        answer = () => { throw refusal; };
        const input = typeInline('typed');
        await selectTableItem('notes', 'table');
        assert.equal(status(), 'Save failed: A refusal that is a sentence. Correct the value, or press Escape to keep the stored one.');
        writes = [];
        input.focused = 0;
        refusal = new Error('CHECK constraint failed: name');
        await selectTableItem('notes', 'table');
        assert.deepEqual(writes, [['people', 1, 'name', 'typed']]);
        assert.equal(state.selectedTable, 'people');
        assert.equal(state.activeCellInput, input);
        assert.equal(input.value, 'typed');
        assert.equal(input.focused, 1);
        assert.equal(status(), 'Save failed: CHECK constraint failed: name. Correct the value, or press Escape to keep the stored one.');

        answer = () => 1;
        input.value = 'corrected';
        const opened: unknown[] = [];
        stub('getTableInfo', async (table: string) => { opened.push([table, writes.length]); throw new Error('far enough'); });
        await selectTableItem('notes', 'table').catch(() => {});
        assert.deepEqual(writes.at(-1), ['people', 1, 'name', 'corrected']);
        assert.equal(state.selectedTable, 'notes');
        assert.deepEqual(opened[0], ['notes', 2], 'read after the value was stored');
    });

    it('stores the text before another cell opens, in the grid or in the large editor', async () => {
        for (const open of ['startCellEdit', 'openCellPreview']) {
            writes = [];
            typeInline('typed');
            await editor[open](1, 0, 2);
            assert.deepEqual(writes, [['people', 1, 'name', 'typed']], open);
            assert.notEqual(state.editingCellInfo?.rowId, 1, 'the first editor is closed');
            assert.deepEqual(state.gridData[0], [1, 'typed']);
        }
        assert.equal(state.cellPreviewInfo?.rowId, 2);
        state.cellPreviewInfo = null;

        answer = () => { throw new Error('refused'); };
        typeInline('again');
        await editor.openCellPreview(1, 0, 2);
        assert.equal(state.editingCellInfo?.rowId, 1);
        assert.equal(state.cellPreviewInfo, null);
    });

    it('leaves at once when nothing was typed, and stores nothing', () => {
        assert.equal(editor.leaveCellEdit(), null);
        typeInline('one');
        assert.equal(editor.leaveCellEdit(), null);
        assert.equal(editor.leaveDatabaseEdit(), null);
        assert.deepEqual(writes, []);
    });

    it('drops the text on Escape', async () => {
        typeInline('typed');
        await editor.onCellInputKeydown({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
        assert.equal(editor.leaveCellEdit(), null);
        assert.deepEqual(writes, []);
    });

    it('does not leave the reason of a refusal in the status line when its text is dropped', async () => {
        answer = () => { throw new Error('UNIQUE constraint failed: people.name'); };
        const drops: Array<(input: any) => unknown> = [
            () => editor.onCellInputKeydown({ key: 'Escape', preventDefault() {}, stopPropagation() {} }),
            input => { input.value = 'one'; return editor.saveCellEdit(); }
        ];
        for (const drop of drops) {
            const input = typeInline('typed');
            await editor.saveCellEdit();
            assert.equal(status(), 'Save failed: UNIQUE constraint failed: people.name');
            await drop(input);
            assert.equal(state.editingCellInfo, null);
            assert.equal(status(), 'people.name keeps its stored value');
        }
        typeInline('typed');
        elements.get('statusText').textContent = '2 records';
        editor.cancelCellEdit();
        assert.equal(status(), '2 records', 'nothing was refused');
    });

    it('leaves a text with CRLF or CR line breaks as it is when nothing was typed', async () => {
        const stored = ['one\r\ntwo', 'one\rtwo', 'a\r\nb\nc\rd', 'one\ntwo'];
        for (const text of stored) {
            state.gridData = [[1, text], [2, 'two']];
            editor.startCellEdit(0, 0, 1);
            assert.equal(state.activeCellInput.value, text.replace(/\r\n?/g, '\n'));
            assert.equal(editor.leaveCellEdit(), null);
            assert.equal(await editor.saveCellEdit(), true);
            assert.equal(state.editingCellInfo, null);
        }
        assert.deepEqual(writes, []);
    });

    it('stores an edit with the line breaks the text had', async () => {
        for (const [text, typed, expected] of [
            ['one\r\ntwo', 'one\ntwo!', 'one\r\ntwo!'],
            ['one\rtwo', 'one!\ntwo', 'one!\rtwo'],
            ['one\ntwo', 'one\ntwo!', 'one\ntwo!'],
            // Each line of a text with several kinds keeps its own.
            ['a\r\nb\nc\rd', 'a\nb\nC\nd', 'a\r\nb\nC\rd'],
            ['a\r\nb\nc\rd', 'a\nb\nnew\nc\nd', 'a\r\nb\nnew\nc\rd'],
            ['a\r\nb\nc\rd', 'a\nc\nd', 'a\r\nc\rd'],
            ['a\r\nb', 'a\nb\nc\n', 'a\r\nb\r\nc\r\n'],
            ['a\r\nb', 'one line', 'one line']
        ]) {
            writes = [];
            state.gridData = [[1, text], [2, 'two']];
            editor.startCellEdit(0, 0, 1);
            state.activeCellInput.value = typed;
            assert.equal(await editor.saveCellEdit(), true);
            state.gridData = [[1, text], [2, 'two']];
            editor.openCellPreview(0, 0, 1);
            elements.get('cellPreviewTextarea').value = typed;
            state.cellPreviewInfo.dirty = true;
            assert.equal(await editor.saveCellPreview(), true);
            assert.deepEqual(writes.map(write => write[3]), [expected, expected], JSON.stringify(text));
        }
    });

    it('goes to another database after a second when this one is busy, and tells a late refusal with the text', async () => {
        const update = createDeferred<unknown>();
        answer = () => update.promise;
        typeInline('typed');
        const started = Date.now();
        assert.equal(await editor.leaveDatabaseEdit(), true);
        assert.ok(Date.now() - started >= 900, 'it waited for the answer first');
        // The switch, and an edit of the other database under way.
        const other = { rowIdx: 0, colIdx: 0, rowId: 1, columnName: 'name', originalValue: 'b', originalText: 'b', table: 'people' };
        const otherInput = Object.assign(element(), { value: 'b, typed' });
        Object.assign(state, { dbId: 'db-b', editingCellInfo: other, activeCellInput: otherInput, isSavingCell: true });
        update.reject(new Error('CHECK constraint failed'));
        await settle(5);
        assert.equal(status(), 'Save failed for a.db, people.name: CHECK constraint failed. Typed text: "typed"');
        assert.deepEqual([state.editingCellInfo, state.activeCellInput, state.isSavingCell], [other, otherInput, true]);
        assert.deepEqual(writes, [['people', 1, 'name', 'typed']]);
    });

    it('stays when the value of the large editor is refused, with the reason in it', async () => {
        editor.openCellPreview(0, 0, 1);
        elements.get('cellPreviewTextarea').value = 'large';
        state.cellPreviewInfo.dirty = true;
        answer = () => { throw new Error('refused'); };
        assert.equal(await editor.leaveDatabaseEdit(), false);
        assert.deepEqual(writes, [['people', 1, 'name', 'large']]);
        assert.equal(state.cellPreviewInfo?.rowId, 1);
        assert.equal(status(), 'Save failed: refused');
        answer = () => 1;
        assert.equal(await editor.leaveDatabaseEdit(), true);
        assert.equal(state.cellPreviewInfo, null);
    });

    it('takes the Batch Update panel away with the selection an edit or the value window ends', async () => {
        const { updateBatchSidebar } = await import(modules + 'sidebar.js');
        const window = (text: string, dirty: boolean) => {
            editor.openCellPreview(0, 0, 1);
            elements.get('cellPreviewTextarea').value = text;
            state.cellPreviewInfo.dirty = dirty;
            return editor.saveCellPreview();
        };
        for (const [what, change] of [
            ['an edit', () => { typeInline('typed'); return editor.saveCellEdit(); }],
            ['an edit that changed nothing', () => { typeInline('one'); return editor.saveCellEdit(); }],
            ['a change in the value window', () => window('large', true)],
            ['the value window saved as it was', () => window('large', false)]
        ] as const) {
            state.gridData = [[1, 'one'], [2, 'two']];
            state.selectedCells = [{ rowIdx: 0, colIdx: 0, rowId: 1, value: 'one' }];
            updateBatchSidebar();
            const hidden = () => elements.get('batchUpdateList').classList.contains('hidden');
            assert.equal(hidden(), false, what);
            assert.equal(await change(), true, what);
            assert.deepEqual([state.selectedCells, state.lastSelectedCell, hidden()], [[], null, true], what);
        }
    });

    it('keeps a typed text through a refresh, and tells it when its cell is gone', async () => {
        const input = typeInline('typed');
        editor.releaseCellEdit();
        assert.equal(state.activeCellInput, input);
        input.value = 'one';
        editor.releaseCellEdit();
        assert.equal(state.editingCellInfo, null, 'nothing typed: the refresh takes it');

        typeInline('typed');
        const refresh = createDeferred<unknown>();
        state.contentRefreshPromise = refresh.promise;
        editor.releaseCellEdit('its table is gone');
        assert.deepEqual([state.editingCellInfo, state.activeCellInput], [null, null]);
        state.contentRefreshPromise = null;
        refresh.resolve(undefined);
        await settle(5);
        assert.equal(status(), 'people.name was not changed: its table is gone. Typed text: "typed"');
    });

    /** The engine is busy: each write waits for its own answer, given in turn. */
    function busyEngine() {
        const answers: Array<ReturnType<typeof createDeferred<unknown>>> = [];
        answer = () => {
            answers.push(createDeferred<unknown>());
            return answers.at(-1)!.promise;
        };
        return {
            answers,
            /** Answers every write there is and those that follow, in order. */
            async free(value: unknown = 1) {
                answer = () => value;
                for (const waiting of answers) { waiting.resolve(value); await settle(); }
            }
        };
    }
    const enter = () => editor.onCellInputKeydown({ key: 'Enter', preventDefault() {} });
    const escape = () => editor.onCellInputKeydown({ key: 'Escape', preventDefault() {} });
    /** Opens the inline editor on `rowId` as a double click does, and types `text`. */
    function typeInRow(rowId: number, text: string) {
        editor.startCellEdit(rowId - 1, 0, rowId);
        state.activeCellInput.value = text;
        return state.activeCellInput;
    }

    it('tells a text typed while the file is read again, after the status of the reload', async () => {
        const { reloadFromDisk } = await import(modules + 'sidebar.js');
        for (const large of [false, true]) {
            const read = createDeferred<unknown>();
            stub('refreshFile', () => read.promise);
            stub('fetchSchema', async () => ({ tables: [{ identifier: 'people', identity: { kind: 'rowid' } }], views: [], indexes: [] }));
            stub('getTableInfo', async () => [{ ordinal: 0, identifier: 'name', declaredType: 'TEXT', isRequired: 0, defaultExpression: null, primaryKeyPosition: 0 }]);
            stub('fetchTableCount', async () => 1);
            stub('fetchTableData', async () => { await settle(5); return { rows: [[1, 'read again']] }; });
            state.selectedTable = 'people';
            const reload = reloadFromDisk();
            if (large) {
                await editor.openCellPreview(0, 0, 1);
                elements.get('cellPreviewTextarea').value = 'typed meanwhile';
                state.cellPreviewInfo.dirty = true;
            } else typeInline('typed meanwhile');
            read.resolve({ connected: true, readOnly: false });
            await reload;
            await settle(5);
            assert.deepEqual([state.editingCellInfo, state.cellPreviewInfo, state.gridData], [null, null, [[1, 'read again']]]);
            assert.equal(status(), 'people.name was not changed: the database was read again. Typed text: "typed meanwhile"');
            assert.deepEqual(writes, []);
        }
    });

    it('stores what was typed on in a cell whose earlier text is still on its way, by Enter, a leave or a Save', async () => {
        for (const goOn of [enter, editor.leaveCellEdit, editor.finishCellEdit]) {
            writes = [];
            state.gridData = [[1, 'one'], [2, 'two']];
            const shown: unknown[] = [];
            const { answers, free } = busyEngine();
            stub('updateCell', async (...args: unknown[]) => { writes.push(args.slice(0, 4)); shown.push(args[4]); return answer(); });
            const input = typeInRow(1, 'first');
            enter();
            input.value = 'first and more';
            const done = goOn();
            await settle();
            assert.deepEqual(writes, [['people', 1, 'name', 'first']], 'the next text goes over the one stored before it');
            answers[0].resolve(7);
            await settle();
            assert.deepEqual(writes, [['people', 1, 'name', 'first'], ['people', 7, 'name', 'first and more']]);
            assert.deepEqual(shown, ['one', 'first'], 'the value the text was typed over');
            assert.equal(state.activeCellInput, input, 'the editor stays until its text is stored');
            await free();
            await done;
            if (goOn !== enter) assert.equal(await done, true);
            assert.equal(state.editingCellInfo, null);
            assert.equal(state.gridData[0][1], 'first and more');
            assert.equal(state.isSavingCell, false);
        }
    });

    it('sends a text once, however often it is asked to be stored', async () => {
        const { free } = busyEngine();
        typeInRow(1, 'typed');
        enter();
        enter();
        const left = editor.leaveCellEdit();
        const saved = editor.finishCellEdit();
        await free();
        assert.deepEqual([await left, await saved], [true, true]);
        assert.deepEqual(writes, [['people', 1, 'name', 'typed']]);
    });

    it('keeps typing that goes on while the text is stored, in its editor', async () => {
        const { free } = busyEngine();
        const input = typeInRow(1, 'first');
        const saved = editor.finishCellEdit();
        input.value = 'first and';
        await free();
        assert.equal(await saved, true, 'the Save has the text that was there when it was asked for');
        assert.equal(state.activeCellInput, input);
        assert.equal(input.value, 'first and');
        const left = editor.leaveCellEdit();
        input.value = 'first and last';
        assert.equal(await left, true);
        assert.deepEqual(writes.map(write => write[3]), ['first', 'first and', 'first and last']);
        assert.equal(state.editingCellInfo, null);
    });

    it('stores the text of a second cell while the first one is on its way, by Enter, a leave or a Save', async () => {
        for (const goOn of [enter, editor.leaveCellEdit, editor.leaveDatabaseEdit, editor.finishCellEdit]) {
            writes = [];
            state.gridData = [[1, 'one'], [2, 'two']];
            const { free } = busyEngine();
            typeInRow(1, 'first');
            enter();
            escape();
            typeInRow(2, 'second');
            const done = goOn();
            assert.deepEqual(writes, [['people', 1, 'name', 'first'], ['people', 2, 'name', 'second']], 'sent at once, behind the first');
            await free();
            if (goOn !== enter) assert.equal(await done, true);
            assert.equal(state.editingCellInfo, null);
            assert.deepEqual(state.gridData, [[1, 'first'], [1, 'second']]);
            assert.equal(state.isSavingCell, false);
        }
    });

    it('does not let a Save go on when the first of two texts was refused, and leaves its text in the status line', async () => {
        const { answers } = busyEngine();
        typeInRow(1, 'first');
        enter();
        escape();
        typeInRow(2, 'second');
        const saved = editor.finishCellEdit();
        answers[0].reject(new Error('CHECK constraint failed'));
        answers[1].resolve(2);
        assert.equal(await saved, false);
        await settle();
        assert.equal(status(), 'Save failed for people.name: CHECK constraint failed. Typed text: "first"');
        answer = () => 1;
        assert.equal(await editor.finishCellEdit(), true);

        // Both refused: the second one's reason comes beside the first one's text.
        const second = busyEngine();
        typeInRow(1, 'third');
        enter();
        escape();
        typeInRow(2, 'fourth');
        const left = editor.leaveCellEdit();
        second.answers[0].reject(new Error('CHECK constraint failed'));
        await settle(5);
        second.answers[1].reject(new Error('NOT NULL constraint failed'));
        assert.equal(await left, false);
        assert.equal(status(), 'Save failed for people.name: CHECK constraint failed. Typed text: "third" '
            + 'Save failed: NOT NULL constraint failed. Correct the value, or press Escape to keep the stored one.');
        assert.equal(state.activeCellInput.value, 'fourth');
    });

    it('sends a corrected text after a refusal that comes late, and the refused one not again', async () => {
        const { answers } = busyEngine();
        const input = typeInRow(1, 'first');
        enter();
        input.value = 'corrected';
        enter();
        answers[0].reject(new Error('CHECK constraint failed'));
        await settle();
        assert.deepEqual(writes.map(write => write.slice(1)), [[1, 'name', 'first'], [1, 'name', 'corrected']]);
        const again = editor.leaveCellEdit();
        answers[1].reject(new Error('CHECK constraint failed'));
        assert.equal(await again, false);
        assert.equal(writes.length, 2);
        assert.equal(state.activeCellInput, input);
    });

    it('leaves the editor of a cell alone when an earlier text of that cell is answered', async () => {
        const { free } = busyEngine();
        typeInRow(1, 'first');
        enter();
        escape();
        const cell = elements.get('cell-0-0');
        typeInRow(1, 'second');
        cell.textContent = 'the editor';
        await free();
        assert.equal(cell.textContent, 'the editor');
        assert.equal(await editor.leaveCellEdit(), true);
        assert.deepEqual(writes.map(write => write[3]), ['first', 'second']);
    });

    it('tells a text typed on when another database took the place of its editor first', async () => {
        for (const back of [false, true]) {
            writes = [];
            const { free } = busyEngine();
            const input = typeInRow(1, 'first');
            enter();
            input.value = 'first and more';
            const left = editor.leaveDatabaseEdit();
            Object.assign(state, { dbId: 'db-b', editingCellInfo: null, activeCellInput: null, isSavingCell: false });
            if (back) state.dbId = 'db-a';
            await free();
            await left;
            await settle(5);
            assert.deepEqual(writes, [['people', 1, 'name', 'first']]);
            assert.match(status(), /people\.name.* Typed text: "first and more"$/);
            state.dbId = 'db-a';
        }
    });

    it('stores the texts of the large editor the same way', async () => {
        const large = () => elements.get('cellPreviewTextarea');
        const typeLarge = (rowId: number, text: string) => {
            editor.openCellPreview(rowId - 1, 0, rowId);
            large().value = text;
            large().oninput();
        };
        const { closeModal } = await import(modules + 'modals.js');
        // The same cell: what was typed on waits for the first answer.
        for (const goOn of [editor.saveCellPreview, editor.leaveCellEdit, editor.finishCellEdit]) {
            writes = [];
            state.gridData = [[1, 'one'], [2, 'two']];
            const { free } = busyEngine();
            typeLarge(1, 'first');
            void editor.saveCellPreview();
            large().value = 'first and more';
            large().oninput();
            const done = goOn();
            await settle();
            assert.equal(writes.length, 1);
            await free();
            assert.equal(await done, true);
            assert.deepEqual(writes, [['people', 1, 'name', 'first'], ['people', 1, 'name', 'first and more']]);
            assert.equal(state.cellPreviewInfo, null);
        }
        // Another cell, opened after the first one's editor was closed: sent at once behind it.
        for (const goOn of [editor.saveCellPreview, editor.leaveDatabaseEdit, editor.finishCellEdit]) {
            writes = [];
            state.gridData = [[1, 'one'], [2, 'two']];
            const { free } = busyEngine();
            typeLarge(1, 'first');
            void editor.saveCellPreview();
            closeModal('cellPreviewModal');
            typeLarge(2, 'second');
            const done = goOn();
            assert.deepEqual(writes, [['people', 1, 'name', 'first'], ['people', 2, 'name', 'second']]);
            await free();
            assert.equal(await done, true);
            assert.equal(state.cellPreviewInfo, null);
        }
    });

    /** The controls of a page of `people`, each with what its load then asks for. */
    async function pageControls() {
        const actions = await import(modules + 'grid-actions.js');
        const { initGridControls } = await import(modules + 'grid-events.js');
        initGridControls();
        const on = (id: string, type = 'click') => (event?: unknown) => (elements.get(id) as any).listeners[type](event);
        const columnFilter: any = Object.assign(element(), { tagName: 'INPUT', dataset: { column: 'name' } });
        (globalThis as any).document.querySelectorAll = (selector: string) => (selector === '.column-filter' ? [columnFilter] : []);
        const key = { key: 'Enter', preventDefault() {}, stopPropagation() {} };
        const filled = (id: string, value: string, then: () => unknown) => () => {
            elements.get(id).value = value;
            return then();
        };
        /** The second of four pages, filtered. */
        const reset = () => Object.assign(state, {
            rowsPerPage: 2, pageSize: 2, currentPageIndex: 1, totalPageCount: 4, totalRecordCount: 8, totalRecordCountIsExact: true,
            countStatus: 'ready', sortedColumn: null, sortAscending: true, filterQuery: 'w', columnFilters: {},
            keysetAnchors: { table: 'people', pageIndex: 1, pageSize: 2, first: null, last: null },
            lastSuccessfulFilterState: { table: 'people', filterQuery: 'w', columnFilters: {} }
        });
        elements.get('pageSizeSelect').options = [{ value: '2' }, { value: '3' }];
        const first = { offset: 0 };
        return {
            reset,
            controls: {
                'First': [on('btnFirst'), first],
                'Previous': [on('btnPrev'), first],
                'Next': [on('btnNext'), { offset: 4 }],
                'Last': [on('btnLast'), { offset: 6 }],
                'a sort': [() => actions.onColumnSort('name'), { orderBy: 'name' }],
                'the page size': [filled('pageSizeSelect', '3', on('pageSizeSelect', 'change')), { offset: 0, pageSize: 3 }],
                'Enter in the filter': [filled('filterInput', 'o', () => on('filterInput', 'keydown')(key)), { offset: 0, globalFilter: 'o' }],
                'the Search button': [filled('filterInput', 'o', on('btnApplyFilter')), { offset: 0, globalFilter: 'o' }],
                'a cleared filter': [on('btnClearFilter'), { offset: 0, globalFilter: undefined }],
                'a filter typed': [filled('filterInput', 'o', async () => {
                    on('filterInput', 'input')({ target: elements.get('filterInput') });
                    await settle(400);
                }), { offset: 0, globalFilter: 'o' }],
                'a column filter': [() => { columnFilter.value = 'o'; return actions.applyColumnFilter('name'); },
                    { offset: 0, filters: [{ column: 'name', value: 'o' }] }],
                'a cleared column filter': [() => { state.columnFilters = { name: 'z' }; columnFilter.value = 'z'; return actions.clearColumnFilter('name'); },
                    { offset: 0, filters: [] }]
            } as Record<string, [() => unknown, Record<string, unknown>]>
        };
    }
    const pageState = () => JSON.stringify([state.currentPageIndex, state.sortedColumn, state.sortAscending, state.rowsPerPage, state.filterQuery]);

    it('stores the text before other rows of the table are asked for, by every control of the page', async () => {
        const { controls, reset } = await pageControls();
        const showSecondPage = () => {
            reset();
            for (const id of ['filterInput', 'pageSizeSelect']) elements.get(id).value = id === 'filterInput' ? 'w' : '2';
            state.gridData = [[1, 'one'], [2, 'two']];
        };
        for (const [name, [use, asked]] of Object.entries(controls)) {
            showSecondPage();
            const calls: any[] = [];
            answer = () => { calls.push('stored'); return 1; };
            stub('fetchTableData', async (_table: string, options: any) => {
                calls.push(options);
                return { rows: [[3, 'three'], [4, 'four']] };
            });
            stub('fetchTableCount', async () => ({ count: 8, isExact: true }));
            typeInline('typed');
            await use();
            await settle(5);
            assert.equal(calls[0], 'stored', name);
            for (const [key, value] of Object.entries(asked)) assert.deepEqual(calls[1][key], value, `${name}: ${key}`);
            assert.deepEqual(state.gridData, [[3, 'three'], [4, 'four']], name);
            assert.equal(state.editingCellInfo, null, name);

            // Refused: the page, its sort and its filter stay, and so does the editor.
            showSecondPage();
            const before = pageState();
            calls.length = 0;
            answer = () => { throw new Error('CHECK constraint failed'); };
            const refused = typeInline('typed');
            await use();
            await settle(5);
            assert.deepEqual(calls, [], name);
            assert.equal(status(), 'Save failed: CHECK constraint failed. Correct the value, or press Escape to keep the stored one.', name);
            assert.deepEqual([state.activeCellInput, refused.value], [refused, 'typed'], name);
            if (name !== 'a cleared column filter') assert.equal(pageState(), before, name);
            assert.deepEqual(state.gridData, [[1, 'one'], [2, 'two']], name);
            if (name === 'the page size') assert.equal(elements.get('pageSizeSelect').value, '2');
            state.editingCellInfo = null;
            state.activeCellInput = null;
        }
    });

    it('does not take the focus from a filter being typed when the cell text is refused', async () => {
        const { controls, reset } = await pageControls();
        reset();
        answer = () => { throw new Error('refused'); };
        const input = typeInline('typed');
        const filter = elements.get('filterInput');
        (globalThis as any).document.activeElement = Object.assign(filter, { tagName: 'INPUT' });
        await controls['a filter typed'][0]();
        assert.equal(input.focused, 0);
        assert.equal(filter.value, 'o');
    });

    it('holds a filter typed before the cell editor was opened until that editor is left', async () => {
        const { controls, reset } = await pageControls();
        reset();
        const asked: any[] = [];
        stub('fetchTableData', async (_table: string, options: any) => { asked.push(options.globalFilter); return { rows: [[1, 'typed']] }; });
        stub('fetchTableCount', async () => ({ count: 1, isExact: true }));
        const input = typeInline('typ');
        (globalThis as any).document.activeElement = input;
        await controls['a filter typed'][0]();
        assert.deepEqual([writes, asked], [[], []], 'half a text is not stored for it');
        assert.equal(state.activeCellInput, input);
        input.value = 'typed';
        enter();
        (globalThis as any).document.activeElement = null;
        await settle(150);
        assert.deepEqual(writes, [['people', 1, 'name', 'typed']]);
        assert.deepEqual(asked, ['o']);
    });

    it('tells the host when a typed text starts and stops being unsaved work', async () => {
        const told: Array<[string, boolean]> = [];
        // As the host does: only a change of the answer counts.
        const drafts = new Map<string, boolean>();
        stub('noteCellDraft', (dbId: string, has: boolean) => {
            if ((drafts.get(dbId) ?? false) === has) return;
            drafts.set(dbId, has);
            told.push([dbId, has]);
        });
        const since = () => told.splice(0);
        const listeners: Record<string, () => void> = {};
        const type = (text: string) => { state.activeCellInput.value = text; listeners.input(); };
        const { createElement } = (globalThis as any).document;
        (globalThis as any).document.createElement = () => Object.assign(createElement(), {
            addEventListener: (name: string, listener: () => void) => { listeners[name] = listener; }
        });
        const open = () => { state.gridData = [[1, 'one\r\n'], [2, null]]; editor.startCellEdit(0, 0, 1); };

        open();
        editor.cancelCellEdit();
        assert.deepEqual(since(), [], 'opened and left');
        open();
        for (const text of ['one\nt', 'one\nty', 'one\ntyp']) type(text);
        assert.deepEqual(since(), [['db-a', true]], 'once, not on every key');
        type('one\n');
        assert.deepEqual(since(), [['db-a', false]], 'back to the stored text');
        type('typed');
        editor.cancelCellEdit();
        assert.deepEqual(since(), [['db-a', true], ['db-a', false]], 'Escape');
        open();
        type('typed');
        since();
        editor.releaseCellEdit('its table is gone');
        assert.deepEqual(since(), [['db-a', false]]);

        // Stored: it is unsaved work until the answer, also after a switch.
        const update = createDeferred<unknown>();
        answer = () => update.promise;
        open();
        type('typed');
        since();
        const saving = editor.saveCellEdit();
        Object.assign(state, { dbId: 'db-b', editingCellInfo: null, activeCellInput: null });
        await settle();
        assert.deepEqual(since(), []);
        update.resolve(1);
        await saving;
        assert.deepEqual(since(), [['db-a', false]]);
        state.dbId = 'db-a';

        // The large editor.
        const { closeModal } = await import(modules + 'modals.js');
        editor.initEdit();
        const large = () => elements.get('cellPreviewTextarea');
        state.gridData = [[1, 'one\r\n'], [2, null]];
        editor.openCellPreview(0, 0, 1);
        const typeLarge = (text: string) => { large().value = text; large().oninput(); };
        for (const text of ['one\nt', 'one\nty']) typeLarge(text);
        assert.deepEqual(since(), [['db-a', true]]);
        typeLarge('one\n');
        assert.deepEqual(since(), [['db-a', false]]);
        writes = [];
        assert.equal(await editor.finishCellEdit(), true);
        assert.deepEqual(writes, [], 'the stored text again is no edit');
        editor.openCellPreview(0, 0, 1);
        typeLarge('typed');
        closeModal('cellPreviewModal');
        assert.deepEqual(since(), [['db-a', true], ['db-a', false]]);
        editor.openCellPreview(1, 0, 2);
        editor.setCellPreviewNull();
        assert.deepEqual(since(), [], 'NULL is what the cell holds');
        editor.setCellPreviewEmpty();
        assert.deepEqual(since(), [['db-a', true]]);
        closeModal('cellPreviewModal');
    });

    it('stores the text of a blur once the press that caused it is over', async () => {
        editor.initEdit();
        typeInline('typed');
        pointer.pointerdown();
        editor.onCellInputBlur();
        await settle(250);
        assert.deepEqual(writes, [], 'the button is down: what is under it must not move');
        pointer.pointerup();
        await settle(150);
        assert.deepEqual(writes, [['people', 1, 'name', 'typed']]);
    });
});
