import './vscode_mock_setup';

import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert';
import { createDeferred } from './helpers/deferred';

(globalThis as any).acquireVsCodeApi = () => ({
    getState: () => undefined,
    setState() {},
    postMessage() {}
});

const apiModulePath = '../../core/ui/modules/api.js';
const settingsModulePath = '../../core/ui/modules/settings.js';

class TestElement {
    readonly children: TestElement[] = [];
    readonly dataset: Record<string, string> = {};
    readonly style: Record<string, string> = {};
    className = '';
    id = '';
    htmlFor = '';
    type = '';
    value: any = '';
    selected = false;
    checked = false;
    disabled = false;
    private text = '';
    private readonly listeners = new Map<string, Array<(event: { target: TestElement }) => void>>();

    constructor(readonly tagName: string) {}

    get textContent(): string {
        return this.text;
    }

    set textContent(value: string) {
        this.text = String(value);
        this.children.length = 0;
    }

    appendChild(child: TestElement): TestElement {
        this.children.push(child);
        return child;
    }

    replaceChildren(...children: TestElement[]): void {
        this.text = '';
        this.children.splice(0, this.children.length, ...children);
    }

    addEventListener(type: string, listener: (event: { target: TestElement }) => void): void {
        const listeners = this.listeners.get(type) ?? [];
        listeners.push(listener);
        this.listeners.set(type, listeners);
    }

    matches(selector: string): boolean {
        return selector.startsWith('.') && this.className.split(/\s+/).includes(selector.slice(1));
    }

    dispatchChange(target: TestElement): void {
        this.listeners.get('change')?.forEach(listener => listener({ target }));
    }
}

function installSettingsDocument() {
    const container = new TestElement('div');
    const status = new TestElement('div');
    const modal = new TestElement('div') as TestElement & {
        classList: { remove(name: string): void };
    };
    modal.classList = { remove() {} };
    const elements: Record<string, TestElement> = {
        pragmaSettingsContainer: container,
        settingsModal: modal,
        statusText: status
    };

    (globalThis as any).document = {
        getElementById(id: string) {
            return elements[id] ?? null;
        },
        createElement(tagName: string) {
            return new TestElement(tagName);
        },
        createTextNode(text: string) {
            const node = new TestElement('#text');
            node.textContent = text;
            return node;
        }
    };
    return { container, status };
}

function findElement(root: TestElement, predicate: (element: TestElement) => boolean): TestElement | undefined {
    if (predicate(root)) return root;
    for (const child of root.children) {
        const match = findElement(child, predicate);
        if (match) return match;
    }
    return undefined;
}

function collectText(root: TestElement): string {
    return [root.textContent, ...root.children.map(collectText)].filter(Boolean).join(' ');
}

const effectivePragmas = {
    foreign_keys: 1,
    journal_mode: 'delete',
    synchronous: 2,
    cache_size: -2000,
    locking_mode: 'normal',
    temp_store: 0,
    encoding: 'UTF-8',
    auto_vacuum: 0
};

describe('pragma settings', () => {
    afterEach(() => {
        delete (globalThis as any).document;
    });

    it('renders the effective cache_size returned after a successful pragma update', async () => {
        const { container, status } = installSettingsDocument();
        const { backendApi } = await import(apiModulePath);
        const { updatePragma } = await import(settingsModulePath);
        const originalSetPragma = backendApi.setPragma;
        const originalGetPragmas = backendApi.getPragmas;
        const originalGetExtensionSettings = backendApi.getExtensionSettings;
        let reads = 0;
        backendApi.setPragma = async () => {};
        backendApi.getPragmas = async () => {
            reads++;
            return { ...effectivePragmas };
        };
        backendApi.getExtensionSettings = async () => ({
            autoCommit: false,
            cellEditBehavior: 'inline'
        });

        try {
            await updatePragma('cache_size', 999999999);

            assert.strictEqual(reads, 1);
            const cacheSize = findElement(
                container,
                element => element.dataset.name === 'cache_size'
            );
            assert.ok(cacheSize);
            assert.strictEqual(String(cacheSize.value), '-2000');
            assert.strictEqual(status.textContent, 'Updated cache_size');
        } finally {
            backendApi.setPragma = originalSetPragma;
            backendApi.getPragmas = originalGetPragmas;
            backendApi.getExtensionSettings = originalGetExtensionSettings;
        }
    });

    it('says what a pragma needs when SQLite kept its old value', async () => {
        const { status } = installSettingsDocument();
        const { backendApi } = await import(apiModulePath);
        const { updatePragma } = await import(settingsModulePath);
        const originals = {
            setPragma: backendApi.setPragma, getPragmas: backendApi.getPragmas, getExtensionSettings: backendApi.getExtensionSettings
        };
        backendApi.getPragmas = async () => ({ ...effectivePragmas });
        backendApi.getExtensionSettings = async () => ({ autoCommit: false, cellEditBehavior: 'inline' });

        try {
            // Asked, what SQLite reported before and after, and what the status line says.
            for (const [name, asked, previous, value, said] of [
                ['auto_vacuum', 1, 0, 0, /^auto_vacuum not changed: .*VACUUM/],
                ['auto_vacuum', 0, 2, 2, /^auto_vacuum not changed: .*VACUUM/],
                ['auto_vacuum', 1, 2, 1, /^Updated auto_vacuum$/],
                ['auto_vacuum', 0, 0, 0, /^Updated auto_vacuum$/],
                ['foreign_keys', 0, 1, 1, /^foreign_keys not changed: .*transaction/],
                ['foreign_keys', 0, 1, 0, /^Updated foreign_keys$/],
                ['locking_mode', 'NORMAL', 'exclusive', 'exclusive', /^locking_mode not changed: SQLite kept exclusive$/],
                ['journal_mode', 'WAL', 'delete', 'wal', /^Updated journal_mode$/],
                ['journal_mode', 'WAL', 'wal', 'wal', /^Updated journal_mode$/],
                ['cache_size', 500, -2000, undefined, /^Updated cache_size$/]
            ] as const) {
                backendApi.setPragma = async () => ({ previous, value });
                await updatePragma(name, asked);
                assert.match(status.textContent, said);
            }
        } finally {
            Object.assign(backendApi, originals);
        }
    });

    it('offers no Journal Mode OFF, and shows it where the connection is in it', async () => {
        const { container } = installSettingsDocument();
        const { backendApi } = await import(apiModulePath);
        const { openSettingsModal } = await import(settingsModulePath);
        const originalGetPragmas = backendApi.getPragmas;
        const originalGetExtensionSettings = backendApi.getExtensionSettings;
        backendApi.getExtensionSettings = async () => ({ autoCommit: false, cellEditBehavior: 'inline' });

        try {
            for (const [mode, offered, selected] of [
                ['delete', ['DELETE', 'TRUNCATE', 'PERSIST', 'MEMORY', 'WAL'], 'DELETE'],
                ['off', ['DELETE', 'TRUNCATE', 'PERSIST', 'MEMORY', 'WAL', 'OFF'], 'OFF']
            ] as const) {
                backendApi.getPragmas = async () => ({ ...effectivePragmas, journal_mode: mode });
                await openSettingsModal();
                const journal = findElement(container, element => element.dataset.name === 'journal_mode');
                assert.deepStrictEqual(journal?.children.map(option => option.value), offered);
                assert.deepStrictEqual(journal?.children.filter(option => option.selected).map(option => option.value), [selected]);
            }
        } finally {
            backendApi.getPragmas = originalGetPragmas;
            backendApi.getExtensionSettings = originalGetExtensionSettings;
        }
    });

    it('labels connection-scoped pragmas as session only', async () => {
        const { container } = installSettingsDocument();
        const { backendApi } = await import(apiModulePath);
        const { openSettingsModal } = await import(settingsModulePath);
        const originalGetPragmas = backendApi.getPragmas;
        const originalGetExtensionSettings = backendApi.getExtensionSettings;
        backendApi.getPragmas = async () => ({ ...effectivePragmas });
        backendApi.getExtensionSettings = async () => ({
            autoCommit: false,
            cellEditBehavior: 'inline'
        });

        try {
            await openSettingsModal();

            const renderedText = collectText(container);
            assert.match(renderedText, /session only/i);
            assert.match(renderedText, /reconnect|connection is reopened/i);
        } finally {
            backendApi.getPragmas = originalGetPragmas;
            backendApi.getExtensionSettings = originalGetExtensionSettings;
        }
    });

    it('honors web-demo extension-setting capabilities', async () => {
        const { container } = installSettingsDocument();
        const { backendApi } = await import(apiModulePath);
        const { openSettingsModal } = await import(settingsModulePath);
        const originalGetPragmas = backendApi.getPragmas;
        const originalGetExtensionSettings = backendApi.getExtensionSettings;
        backendApi.getPragmas = async () => ({ ...effectivePragmas });
        backendApi.getExtensionSettings = async () => ({
            autoCommit: false,
            autoCommitSupported: false,
            cellEditBehavior: 'inline',
            cellEditBehaviorOptions: ['inline', 'modal'],
            fileOperations: 'web'
        });

        try {
            await openSettingsModal();

            const autoCommit = findElement(
                container,
                element => element.dataset.key === 'autoCommit'
            );
            const doubleClick = findElement(
                container,
                element => element.dataset.key === 'doubleClickBehavior'
            );
            assert.strictEqual(autoCommit?.disabled, true);
            assert.strictEqual(autoCommit?.checked, false);
            assert.match(collectText(container), /Auto-commit is unavailable in the web demo\. Download the database to save changes\./);
            assert.doesNotMatch(collectText(container), /Native SQLite writes/);
            assert.deepStrictEqual(
                doubleClick?.children.map(option => option.value),
                ['inline', 'modal']
            );
        } finally {
            backendApi.getPragmas = originalGetPragmas;
            backendApi.getExtensionSettings = originalGetExtensionSettings;
        }
    });

    it('shows native immediate persistence as checked and disabled even when configured auto-commit is off', async () => {
        const { container } = installSettingsDocument();
        const { backendApi } = await import(apiModulePath);
        const { openSettingsModal } = await import(settingsModulePath);
        const originalGetPragmas = backendApi.getPragmas;
        const originalGetExtensionSettings = backendApi.getExtensionSettings;
        backendApi.getPragmas = async () => ({ ...effectivePragmas });
        backendApi.getExtensionSettings = async () => ({
            autoCommit: false,
            nativeWritesImmediately: true,
            cellEditBehavior: 'inline'
        });
        try {
            await openSettingsModal();
            const autoCommit = findElement(container, element => element.dataset.key === 'autoCommit');
            assert.strictEqual(autoCommit?.checked, true, 'native edits persist immediately even with instantCommit=never');
            assert.strictEqual(autoCommit?.disabled, true, 'this checkbox must not suggest native writes can be deferred');
            assert.match(collectText(container), /Native SQLite writes changes to the database immediately/i);
            assert.doesNotMatch(collectText(container), /If disabled, you must save manually/i);
        } finally {
            backendApi.getPragmas = originalGetPragmas;
            backendApi.getExtensionSettings = originalGetExtensionSettings;
        }
    });

    it('keeps the WASM auto-commit checkbox editable and forwards its changed value', async () => {
        const { container } = installSettingsDocument();
        const { backendApi } = await import(apiModulePath);
        const { initSettings, openSettingsModal } = await import(settingsModulePath);
        const originalGetPragmas = backendApi.getPragmas;
        const originalGetExtensionSettings = backendApi.getExtensionSettings;
        const originalUpdateExtensionSetting = backendApi.updateExtensionSetting;
        const changed = createDeferred<{ key: string; value: boolean }>();
        let autoCommitEnabled = false;
        backendApi.getPragmas = async () => ({ ...effectivePragmas });
        backendApi.getExtensionSettings = async () => ({
            autoCommit: autoCommitEnabled,
            nativeWritesImmediately: false,
            cellEditBehavior: 'inline'
        });
        backendApi.updateExtensionSetting = async (key: string, value: boolean) => {
            autoCommitEnabled = value;
            changed.resolve({ key, value });
        };
        try {
            initSettings();
            await openSettingsModal();
            const autoCommit = findElement(container, element => element.dataset.key === 'autoCommit');
            assert.ok(autoCommit);
            assert.strictEqual(autoCommit.checked, false);
            assert.strictEqual(autoCommit.disabled, false);
            assert.match(collectText(container), /If disabled, you must save manually/i);
            autoCommit.checked = true;
            container.dispatchChange(autoCommit);
            assert.deepStrictEqual(await changed.promise, { key: 'autoCommit', value: true });
            await openSettingsModal();
            const reopened = findElement(container, element => element.dataset.key === 'autoCommit');
            assert.strictEqual(reopened?.checked, true);
            assert.strictEqual(reopened?.disabled, false);
        } finally {
            backendApi.getPragmas = originalGetPragmas;
            backendApi.getExtensionSettings = originalGetExtensionSettings;
            backendApi.updateExtensionSetting = originalUpdateExtensionSetting;
        }
    });

    it('associates every generated setting control with its visible label', async () => {
        const { container } = installSettingsDocument();
        const { backendApi } = await import(apiModulePath);
        const { openSettingsModal } = await import(settingsModulePath);
        const originalGetPragmas = backendApi.getPragmas;
        const originalGetExtensionSettings = backendApi.getExtensionSettings;
        backendApi.getPragmas = async () => ({ ...effectivePragmas });
        backendApi.getExtensionSettings = async () => ({
            autoCommit: false,
            cellEditBehavior: 'inline'
        });

        try {
            await openSettingsModal();

            const controls: TestElement[] = [];
            const collectControls = (element: TestElement) => {
                if (element.tagName === 'input' || element.tagName === 'select') {
                    controls.push(element);
                }
                element.children.forEach(collectControls);
            };
            collectControls(container);
            assert.ok(controls.length > 0, 'settings must render form controls');

            for (const control of controls) {
                assert.notStrictEqual(control.id, '', 'each setting control must have an id');
                const label = findElement(
                    container,
                    element => element.tagName === 'label' && element.htmlFor === control.id
                );
                assert.ok(label, `control ${control.id} must have an associated label`);
            }
        } finally {
            backendApi.getPragmas = originalGetPragmas;
            backendApi.getExtensionSettings = originalGetExtensionSettings;
        }
    });

    it('keeps the newest Settings load when an older request resolves last', async () => {
        const { container } = installSettingsDocument();
        const { backendApi } = await import(apiModulePath);
        const { openSettingsModal } = await import(settingsModulePath);
        const originalGetPragmas = backendApi.getPragmas;
        const originalGetExtensionSettings = backendApi.getExtensionSettings;
        const firstPragmas = createDeferred<any>();
        const secondPragmas = createDeferred<any>();
        let calls = 0;
        backendApi.getPragmas = async () => (
            ++calls === 1 ? firstPragmas.promise : secondPragmas.promise
        );
        backendApi.getExtensionSettings = async () => ({
            autoCommit: false,
            cellEditBehavior: 'inline'
        });

        try {
            const firstOpen = openSettingsModal();
            const secondOpen = openSettingsModal();
            secondPragmas.resolve({ ...effectivePragmas, cache_size: -2222 });
            await secondOpen;
            firstPragmas.resolve({ ...effectivePragmas, cache_size: -1111 });
            await firstOpen;

            const cacheSize = findElement(
                container,
                element => element.dataset.name === 'cache_size'
            );
            assert.strictEqual(String(cacheSize?.value), '-2222');
        } finally {
            backendApi.getPragmas = originalGetPragmas;
            backendApi.getExtensionSettings = originalGetExtensionSettings;
        }
    });

    it('clears stale error styling after a later Settings load succeeds', async () => {
        const { container } = installSettingsDocument();
        const { backendApi } = await import(apiModulePath);
        const { openSettingsModal } = await import(settingsModulePath);
        const originalGetPragmas = backendApi.getPragmas;
        const originalGetExtensionSettings = backendApi.getExtensionSettings;
        const originalConsoleError = console.error;
        let calls = 0;
        backendApi.getPragmas = async () => {
            calls += 1;
            if (calls === 1) throw new Error('temporary settings failure');
            return { ...effectivePragmas };
        };
        backendApi.getExtensionSettings = async () => ({
            autoCommit: false,
            cellEditBehavior: 'inline'
        });
        console.error = () => {};

        try {
            const loadError = () => findElement(container, element => element.className === 'setting-load-error');
            await openSettingsModal();
            assert.match(loadError()?.textContent ?? '', /temporary settings failure/);
            await openSettingsModal();
            assert.strictEqual(loadError(), undefined);
            assert.ok(findElement(container, element => element.dataset.name === 'journal_mode'));
            assert.strictEqual(container.style.color, '');
        } finally {
            backendApi.getPragmas = originalGetPragmas;
            backendApi.getExtensionSettings = originalGetExtensionSettings;
            console.error = originalConsoleError;
        }
    });
    it('keeps the extension settings usable when the database pragmas cannot be read', async () => {
        const { container } = installSettingsDocument();
        const { backendApi } = await import(apiModulePath);
        const { openSettingsModal } = await import(settingsModulePath);
        const originals = {
            getPragmas: backendApi.getPragmas,
            getExtensionSettings: backendApi.getExtensionSettings
        };
        const originalConsoleError = console.error;
        backendApi.getPragmas = async () => { throw new Error('Cannot read PRAGMA journal_mode: database is locked'); };
        backendApi.getExtensionSettings = async () => ({ autoCommit: false, cellEditBehavior: 'inline' });
        console.error = () => {};

        try {
            await openSettingsModal();

            assert.ok(findElement(container, element => element.dataset.key === 'autoCommit'),
                'the auto-commit setting stays reachable');
            assert.ok(findElement(container, element => element.dataset.key === 'doubleClickBehavior'),
                'the double-click setting stays reachable');
            assert.strictEqual(findElement(container, element => element.className === 'setting-pragma'), undefined,
                'no pragma control is drawn from values that could not be read');
            const pragmaError = findElement(container, element => element.className === 'setting-load-error');
            assert.ok(pragmaError, 'the pragma section says why it is empty');
            assert.match(pragmaError.textContent, /database is locked/);
            const sectionTitles = container.children
                .filter(element => element.className === 'setting-section-title')
                .map(element => element.textContent);
            assert.deepStrictEqual(sectionTitles, ['Extension Settings', 'SQLite Settings (Pragmas)']);
            assert.ok(container.children.indexOf(pragmaError) > container.children.findIndex(
                element => element.textContent === 'SQLite Settings (Pragmas)'
            ), 'the error sits in the pragma section');
        } finally {
            Object.assign(backendApi, originals);
            console.error = originalConsoleError;
        }
    });

    it('keeps the pragma settings usable when the extension settings cannot be read', async () => {
        const { container } = installSettingsDocument();
        const { backendApi } = await import(apiModulePath);
        const { openSettingsModal } = await import(settingsModulePath);
        const originals = {
            getPragmas: backendApi.getPragmas,
            getExtensionSettings: backendApi.getExtensionSettings
        };
        const originalConsoleError = console.error;
        backendApi.getPragmas = async () => ({ ...effectivePragmas });
        backendApi.getExtensionSettings = async () => { throw new Error('extension settings unavailable'); };
        console.error = () => {};

        try {
            await openSettingsModal();

            assert.ok(findElement(container, element => element.dataset.name === 'journal_mode'),
                'the pragma settings stay reachable');
            assert.strictEqual(findElement(container, element => element.dataset.key === 'autoCommit'), undefined);
            const settingsError = findElement(container, element => element.className === 'setting-load-error');
            assert.ok(settingsError, 'the extension section says why it is empty');
            assert.match(settingsError.textContent, /extension settings unavailable/);
        } finally {
            Object.assign(backendApi, originals);
            console.error = originalConsoleError;
        }
    });
});
