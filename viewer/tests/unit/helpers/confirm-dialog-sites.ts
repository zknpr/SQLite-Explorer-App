/**
 * Every confirmation that names something read out of a database file, or a
 * file's own name, driven through the code that builds it, for one name: the
 * shape of what the dialog's body then holds.
 *
 * It is handed the modules rather than importing them, so the same driver
 * renders 0.4.1's dialogs (generate-confirm-goldens.ts runs it over a checkout
 * of 4d9d880 and writes fixtures/confirm-dialogs-0.4.1.json) and today's
 * (destructive_confirm_dialog.test.ts), and an ordinary name can be held to
 * render exactly as 0.4.1 rendered it. It drives the callers, never the
 * dialog's message format, which is what changed between the two.
 */
import type { FakeDocument, FakeElement } from './fake-dom';

export interface Shape {
    tag: string;
    className: string;
    attributes: Record<string, string>;
    text: string;
    children: Shape[];
}

/** Everything about a rendered node a reader could see or a style could select. */
export function shape(node: FakeElement): Shape {
    return {
        tag: node.tagName,
        className: node.className,
        attributes: { ...node.attributes },
        text: node.textContent,
        children: node.children.map(shape)
    };
}

/**
 * Names an ordinary user gives tables, columns, indexes and files: many
 * scripts, the blanks and joiners ordinary text holds one at a time (a
 * joiner at a word's end in the old Malayalam chillu and the Devanagari half
 * form, the byte order mark a CSV file's first header carries, a zero width
 * space between Khmer or Thai words, a left-to-right mark), two blanks in a
 * run and tabs, and the longest a name may be before the dialog shortens it
 * (200 code points). None holds a double quote: see QUOTE_NAMES.
 */
export const ORDINARY_NAMES: readonly string[] = [
    'notes', 'order items', '  padded  ', 'a\\b', "it's", 'a-b_c.d', '(x) [y] {z}', '100%', '#1',
    'café', 'Ünïcödé', 'Привет мир', 'Ελληνικά', '名前', 'テーブル', '한국어', 'ภาษาไทย',
    'हिन्दी', 'क्\u200Dष', 'বাংলা', 'தமிழ்', 'ශ්\u200Dරී', 'ᠮᠣᠩᠭᠣᠯ',
    '❤\uFE0F favourites', '\u{1F469}\u200D\u{1F4BB} dev', '\u{1F3F3}\uFE0F\u200D\u{1F308}', '#\uFE0F\u20E3',
    '\u{1F44D}\u{1F3FD}', '\u{1F469}\u200D\u2764\uFE0F\u200D\u{1F48B}\u200D\u{1F468}', '葛\u{E0100}',
    '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F} league', '\u{1F441}\uFE0F\u200D\u{1F5E8}\uFE0F', '\uF8FF Products',
    '顧客\u3000名前', 'Prix\u00A0unitaire', 'Montant\u202F(€)', 'a\tb', 'Ab\u00ADsatz', 'Kreis\u200Clauf',
    '⠓⠑⠇⠇⠕\u2800⠺⠕⠗⠇⠙', 'x'.repeat(200), 'word '.repeat(40).trim(),
    '\u0D05\u0D35\u0D28\u0D4D\u200D', '\u0D05\u0D35\u0D28\u0D4D\u200D \u0D2A\u0D47\u0D30\u0D4D', '\u0930\u094D\u200D\u092F', '\u0915\u094D\u200D',
    '\u09B0\u200D\u09CD\u09AF\u09BE\u09AC', '\u0D9A\u0DCA\u200D', '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}', '\u2764\uFE0F\u200D\u{1F525}',
    '\u{1F3F4}\u200D\u2620\uFE0F', '\u{1F9D1}\u{1F3FD}\u200D\u{1F4BB}', '\uFEFFid', 'abc\u200E', 'a\u034Fb',
    '\u1797\u17B6\u179F\u17B6\u200B\u1781\u17D2\u1798\u17C2\u179A', '\u0E20\u0E32\u0E29\u0E32\u200B\u0E44\u0E17\u0E22', '\u182C\u1820\u1837\u180E\u1820',
    'a\t\tb', 'a\t\t\tb', 'a\u00A0\u00A0b', 'Total\u00A0\u00A0(EUR)', '\u9867\u5BA2\u3000\u3000\u540D\u524D', '\u6C0F\u3000\u3000\u540D'
];

/**
 * Ordinary names that hold a double quote. Where the dialog puts the name in
 * double quotes, the quote (and then a backslash) is shown escaped, so the
 * name cannot close them; everywhere else it reads as 0.4.1 showed it.
 */
export const QUOTE_NAMES: readonly string[] = ['say "hi"', 'a"b\\c', '12" pipe'];

/**
 * Ordinary names in right-to-left scripts, or holding a right-to-left mark:
 * the same text, each in an isolate. A zero width non-joiner inside and at the
 * end of a Persian word, a right-to-left or Arabic letter mark beside a
 * number, a combining grapheme joiner between Hebrew points, an Arabic number
 * sign and end-of-ayah sign.
 */
export const RIGHT_TO_LEFT_NAMES: readonly string[] = [
    'שלום', 'جدول', 'می\u200Cشود', 'عرض 2', 'abc עברית', 'נתונים 2024',
    '\u06A9\u062A\u0627\u0628\u200C\u0647\u0627', '\u062E\u0627\u0646\u0647\u200C', '\u05DE\u05D7\u05D9\u05E8\u200F 2',
    '\u200F2024 \u05E0\u05EA\u05D5\u05E0\u05D9\u05DD', '\u0631\u0642\u0645\u061C 5', '\u05D1\u05B8\u034F\u05B7',
    '\u0622\u064A\u0629 \u06DD\u0661\u0662', '\u0600\u0661\u0662\u0663'
];

export interface ConfirmModules {
    modals: { confirmDestructiveAction(options: unknown): Promise<boolean>; closeModal(id: string): void };
    desktopApi: {
        backendApi: Record<string, (...args: unknown[]) => Promise<unknown>>;
        initDesktopApi(host: unknown): void;
    };
    consoleRun: { stopConfirmation(answer: { engine: string; databaseName: string; edits: number }): object };
    dbTabs: { initDatabaseTabs(options: unknown): void; handleDatabaseShortcut(event: unknown): Promise<unknown> | null };
    platform: { modLabel(key: string): string };
    desktopHost: { createDesktopHost(options: unknown): any };
    crud: { openDeleteModal(): void };
    state: { state: Record<string, unknown> };
}

export const CONFIRMATION_SITES = [
    'drop-column', 'drop-columns-indexed', 'drop-column-index-list', 'drop-view', 'drop-view-triggers', 'edit-view',
    'oversized-cell', 'stop-native', 'stop-wasm', 'close', 'refresh', 'delete-columns'
] as const;
export type ConfirmationSite = typeof CONFIRMATION_SITES[number];

/** The sites that never put the name in double quotes. */
export const UNQUOTED_SITES: readonly ConfirmationSite[] = [
    'drop-column', 'drop-column-index-list', 'stop-native', 'stop-wasm', 'delete-columns'
];

/**
 * Nineteen index names of 38 characters: with any name of NAME_SHOWN_MAX or
 * fewer, a list of 20 names that stays within LISTED_CHARACTERS_MAX.
 */
const LONG_INDEX_LIST = Array.from({ length: 19 }, (_, index) => `idx_order_line_items_on_product_id_${String(index).padStart(3, '0')}`);

/** A file whose host reads as an open, edited database, for the Refresh question. */
async function editedDatabase(modules: ConfirmModules, name: string): Promise<{ refreshFromDisk(): Promise<unknown> }> {
    const worker = () => {
        const fake = {
            onmessage: null as null | ((event: { data: unknown }) => void),
            onerror: null,
            postMessage(message: { channel?: string; content: { messageId: string; targetMethod: string } }) {
                if (message?.channel !== 'rpc') return;
                const { messageId, targetMethod } = message.content;
                const answers: Record<string, unknown> = {
                    initializeDatabase: { isReadOnly: false, storage: 'memory' },
                    ping: true,
                    updateCellBatch: { changes: 1, history: { id: 1, bytes: 64, cells: 1, rows: 1 } }
                };
                queueMicrotask(() => fake.onmessage?.({
                    data: { channel: 'rpc', content: targetMethod in answers
                        ? { kind: 'response', messageId, success: true, data: answers[targetMethod] }
                        : { kind: 'response', messageId, success: false, errorMessage: `no fake for ${targetMethod}` } }
                }));
            },
            terminate() {}
        };
        return fake;
    };
    const host = modules.desktopHost.createDesktopHost({
        bridge: {
            readDatabaseBytes: async () => new Uint8Array([1, 2, 3]),
            loadSettings: async () => ({}),
            saveSettings: async () => undefined,
            onMenu: () => undefined,
            setTitle: async () => undefined
        },
        createWorker: worker,
        confirmAction: modules.modals.confirmDestructiveAction
    });
    await host.start();
    host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
    await host.openFromShellPath('/tmp/' + name);
    await host.invoke('updateCell', ['t', 1, 'c', 'v', 'o', 1048576]);
    if (!host.hasUnsavedChanges()) throw new Error('the database has no unsaved edit to ask about');
    return host;
}

/** Larger than any edit limit, so the oversized-cell question always asks. */
const OVERSIZED_BYTES = 2 ** 40;

/**
 * The confirmation each site presents for `name`, as the shapes of the body's
 * paragraphs, then answered Cancel. The platform's undo key and the
 * locale-formatted byte count are replaced by placeholders, so the shapes do
 * not depend on the machine that renders them.
 */
export async function renderConfirmationSites(
    doc: FakeDocument,
    modules: ConfirmModules,
    name: string
): Promise<Record<ConfirmationSite, Shape[]>> {
    const { backendApi, initDesktopApi } = modules.desktopApi;
    const view = (triggers: string[]) => initDesktopApi({
        invoke: async (method: string) => (method === 'getViewDefinition'
            ? { sql: 'CREATE VIEW v AS SELECT 1', triggers: triggers.map(identifier => ({ identifier, sql: 'CREATE TRIGGER t' })) }
            : { ok: true })
    });
    const indexes = (identifiers: string[]) => initDesktopApi({
        invoke: async (method: string) => (method === 'findDependentIndexes'
            ? identifiers.map(identifier => ({ identifier, sql: 'CREATE INDEX i ON t(x)' }))
            : { ok: true })
    });
    const runs: Record<ConfirmationSite, () => unknown> = {
        'drop-column': () => { indexes([]); return backendApi.deleteColumns('people', [name]); },
        'drop-columns-indexed': () => { indexes([name, 'idx_b']); return backendApi.deleteColumns(name, [name, 'b']); },
        'drop-column-index-list': () => { indexes([name, ...LONG_INDEX_LIST]); return backendApi.deleteColumns('people', ['notes']); },
        'drop-view': () => { view([]); return backendApi.dropView(name); },
        'drop-view-triggers': () => { view([name, 'trg_b']); return backendApi.dropView(name); },
        'edit-view': () => { view([name, 'trg_b']); return backendApi.editView(name, 'SELECT 2', false); },
        'oversized-cell': () => {
            initDesktopApi({
                invoke: async (method: string) => (method === 'getCellMetadata'
                    ? { storageClass: 'text', byteLength: OVERSIZED_BYTES }
                    : 1)
            });
            return backendApi.updateCell(name, 1, name, 'v', 'o');
        },
        'stop-native': () => modules.modals.confirmDestructiveAction(
            modules.consoleRun.stopConfirmation({ engine: 'native', databaseName: name, edits: 3 })),
        'stop-wasm': () => modules.modals.confirmDestructiveAction(
            modules.consoleRun.stopConfirmation({ engine: 'wasm', databaseName: name, edits: 3 })),
        refresh: async () => (await editedDatabase(modules, name)).refreshFromDisk(),
        'delete-columns': () => {
            Object.assign(modules.state.state, {
                isReadOnly: false, selectedTable: 'people', selectedRowIds: new Set(), selectedColumns: new Set([name, 'b'])
            });
            modules.crud.openDeleteModal();
        },
        close: () => {
            const databases = [
                { dbId: 'a', name: 'other.sqlite', isActive: false, isDirty: false },
                { dbId: 'b', name, isActive: true, isDirty: true }
            ];
            modules.dbTabs.initDatabaseTabs({
                host: {
                    listDatabases: () => databases,
                    activeDatabaseId: () => 'b',
                    closeDatabase: async () => undefined,
                    setActiveDb: async () => undefined
                },
                confirmClose: modules.modals.confirmDestructiveAction
            });
            return modules.dbTabs.handleDatabaseShortcut({
                metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, key: 'w', preventDefault() {}
            });
        }
    };
    const shown = {} as Record<ConfirmationSite, Shape[]>;
    const undoKey = modules.platform.modLabel('Z');
    const bytes = OVERSIZED_BYTES.toLocaleString();
    const placeholders = (node: Shape): Shape => ({
        ...node,
        text: node.text.replaceAll(undoKey, '<undo key>').replaceAll(bytes, '<bytes>'),
        children: node.children.map(placeholders)
    });
    if (!doc.getElementById('deleteConfirmText')) {
        // crud.js's own confirmation: a modal with one paragraph.
        const modal = doc.createElement('div');
        modal.id = 'deleteModal';
        modal.className = 'modal-overlay hidden';
        const text = doc.createElement('p');
        text.id = 'deleteConfirmText';
        modal.appendChild(text);
        doc.body.appendChild(modal);
    }
    for (const site of CONFIRMATION_SITES) {
        const operation = Promise.resolve(runs[site]()).catch(() => undefined);
        await new Promise(resolve => setImmediate(resolve));
        if (site === 'delete-columns') {
            const text = doc.getElementById('deleteConfirmText');
            if (!text) throw new Error('no delete confirmation');
            shown[site] = [placeholders(shape(text))];
            modules.modals.closeModal('deleteModal');
            continue;
        }
        const overlay = doc.getElementById('destructiveConfirmModal');
        if (!overlay || overlay.classList.contains('hidden')) throw new Error(`${site} presented no confirmation`);
        const nodes = [...overlay.walk()];
        const body = nodes.find(node => node.className.includes('modal-body'));
        const cancel = nodes.find(node => node.className.includes('modal-cancel'));
        if (!body || !cancel) throw new Error('the confirmation has no body or Cancel button');
        shown[site] = body.children.map(shape).map(placeholders);
        doc.dispatchClick(cancel);
        await operation;
    }
    return shown;
}
