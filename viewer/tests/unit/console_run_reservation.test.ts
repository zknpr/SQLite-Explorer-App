/**
 * The SQL console takes one run at a time (console.js execute). A second Run,
 * the second click of a double-click, a repeated Mod-Enter or an EXPLAIN, that
 * arrives while the first is still waiting on the engine's answer to whether
 * its run could be stopped (stop.availability) must not run the script again.
 * The desktop host answers that question at once today (desktop-host.js
 * consoleStopAvailability), and nothing else kept the check true: these tests
 * answer it later.
 *
 * console.js builds a CodeMirror editor, which needs a real DOM. Here it is
 * bundled with CodeMirror replaced by a stand-in that keeps the document text
 * and the keymap's bindings, over a minimal element fake.
 */
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import esbuild from 'esbuild';
import { createDeferred } from './helpers/deferred';

const CODEMIRROR_STAND_IN = `
export class Compartment { of(extension) { return extension; } reconfigure(extension) { return extension; } }
export const EditorState = { create: ({ doc }) => ({ doc: String(doc ?? '') }) };
export class EditorView {
  static theme() { return []; }
  constructor({ state }) { this.text = state.doc; globalThis.__consoleEditor = this; }
  get state() { const text = this.text; return { doc: { toString: () => text, length: text.length } }; }
  dispatch(spec) {
    if (spec && spec.changes) {
      const { from, to, insert } = spec.changes;
      this.text = this.text.slice(0, from) + insert + this.text.slice(to);
    }
  }
  focus() {}
}
export const keymap = { of: (bindings) => { globalThis.__consoleKeymap = bindings; return []; } };
export const lineNumbers = () => [];
export const defaultKeymap = [];
export const historyKeymap = [];
export const history = () => [];
export const sql = () => [];
export const SQLite = { language: { data: { of: () => [] } } };
export const schemaCompletionSource = () => () => null;
export const autocompletion = () => [];
export const insertCompletionText = () => ({});
export const pickedCompletion = { of: () => null };
`;

let consoleModule: Promise<{ createConsole: (deps: Record<string, unknown>) => unknown }> | undefined;

function loadConsole() {
    consoleModule ??= (async () => {
        const built = await esbuild.build({
            entryPoints: [path.resolve(process.cwd(), 'core/ui/modules/console.js')],
            bundle: true,
            format: 'esm',
            platform: 'neutral',
            write: false,
            logLevel: 'silent',
            plugins: [{
                name: 'codemirror-stand-in',
                setup(build) {
                    build.onResolve({ filter: /^@codemirror\// }, () => ({ path: 'codemirror', namespace: 'codemirror-stand-in' }));
                    build.onLoad({ filter: /.*/, namespace: 'codemirror-stand-in' }, () => ({ contents: CODEMIRROR_STAND_IN, loader: 'js' }));
                }
            }]
        });
        const source = built.outputFiles[0].text;
        return import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
    })();
    return consoleModule;
}

/** Just what createConsole touches. A disabled button takes no click, as in a browser. */
class FakeElement {
    children: FakeElement[] = [];
    listeners = new Map<string, Array<(event: unknown) => void>>();
    hidden = false;
    disabled = false;
    textContent = '';
    className = '';
    title = '';
    value = '';
    type = '';
    spellcheck = false;
    autocomplete = '';
    placeholder = '';
    constructor(readonly tagName: string) {}
    append(...nodes: FakeElement[]) { this.children.push(...nodes); }
    replaceChildren(...nodes: FakeElement[]) { this.children = nodes; }
    setAttribute() {}
    addEventListener(type: string, listener: (event: unknown) => void) {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
    }
    click() {
        if (this.disabled) return;
        for (const listener of this.listeners.get('click') ?? []) listener({ target: this });
    }
    find(className: string): FakeElement {
        for (const child of this.children) {
            if (child.className === className) return child;
            const found = child.children.length ? child.find(className) : null;
            if (found) return found;
        }
        return null as unknown as FakeElement;
    }
}

const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

afterEach(() => {
    const globals = globalThis as Record<string, unknown>;
    delete globals.document;
    delete globals.__consoleEditor;
    delete globals.__consoleKeymap;
});

async function consoleUnderTest(availability: () => Promise<unknown>) {
    const { createConsole } = await loadConsole();
    (globalThis as Record<string, unknown>).document = { createElement: (tag: string) => new FakeElement(tag) };
    const container = new FakeElement('div');
    const runs: Array<{ text: string; explain: boolean }> = [];
    const pendingRuns: Array<() => void> = [];
    createConsole({
        container,
        runSql: (text: string, options: { explain?: boolean } = {}) => {
            runs.push({ text, explain: options.explain === true });
            return new Promise<void>((resolve) => { pendingRuns.push(resolve); });
        },
        loadHistory: () => [],
        saveHistory: () => {},
        getSchema: () => ({}),
        onClose: () => {},
        stop: {
            availability,
            request: async () => ({ outcome: 'idle' }),
            confirm: async () => false,
            dismiss: () => {}
        }
    });
    const globals = globalThis as Record<string, any>;
    globals.__consoleEditor.text = "INSERT INTO t VALUES ('once')";
    const modEnter = globals.__consoleKeymap.find((binding: { key: string }) => binding.key === 'Mod-Enter');
    return {
        runs,
        finishRuns: () => { for (const finish of pendingRuns.splice(0)) finish(); },
        run: container.find('sql-console-run'),
        explain: container.find('sql-console-explain'),
        stop: container.find('sql-console-stop'),
        modEnter: () => modEnter.run()
    };
}

test('a Run, a Mod-Enter or an EXPLAIN while a run waits on availability runs nothing more', async () => {
    const availability = createDeferred<unknown>();
    const consoleView = await consoleUnderTest(() => availability.promise);
    consoleView.run.click();
    // Before availability answers: the second click of a double-click, the
    // keyboard's Run and EXPLAIN.
    consoleView.run.click();
    consoleView.modEnter();
    consoleView.explain.click();
    availability.resolve({ stoppable: true });
    await settle();
    assert.deepEqual(consoleView.runs, [{ text: "INSERT INTO t VALUES ('once')", explain: false }]);
    assert.equal(consoleView.run.disabled, true);
    assert.equal(consoleView.stop.hidden, false);

    // Once the run ends, the console takes the next one.
    consoleView.finishRuns();
    await settle();
    assert.equal(consoleView.run.disabled, false);
    consoleView.modEnter();
    await settle();
    assert.equal(consoleView.runs.length, 2);
});

test('an availability that fails still runs the script once, and frees the console after the run', async () => {
    const failing = createDeferred<unknown>();
    let asked = 0;
    const consoleView = await consoleUnderTest(() => {
        asked += 1;
        return asked === 1 ? failing.promise : Promise.resolve({ stoppable: true });
    });
    consoleView.run.click();
    consoleView.run.click();
    failing.reject(new Error('the stop check failed'));
    await settle();
    assert.equal(consoleView.runs.length, 1);
    // The run goes on without Stop, which says why.
    assert.equal(consoleView.stop.disabled, true);
    assert.equal(consoleView.stop.title, 'the stop check failed');
    consoleView.finishRuns();
    await settle();
    consoleView.run.click();
    await settle();
    assert.equal(consoleView.runs.length, 2);
    assert.equal(consoleView.stop.disabled, false);
});
