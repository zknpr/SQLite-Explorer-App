/**
 * Static gates for the desktop-only SQL console.
 *
 * Two invariants that no runtime test can catch, because both are properties
 * of which files reference what:
 *
 * 1. BUNDLE ISOLATION. console.js pulls in CodeMirror 6. Only
 *    desktop-viewer.js may import it (or console-results.js), so the shared
 *    modules stay free of ~380 KB of editor they never use. Checked against
 *    the import graph in source, which names the culprit file.
 *
 * 2. TEMPLATE/CSS CONTRACT. console.js and console-results.js build their DOM
 *    into elements the shared template owns, and both toggle visibility with
 *    the `hidden` attribute. Any author rule that sets `display` on such an
 *    element outranks the UA `[hidden] { display: none }` rule, so every one
 *    of them needs an explicit `[hidden]` companion — a silent, layout-only
 *    failure otherwise (a "hidden" pane stays on screen).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild';

const uiDir = path.resolve(process.cwd(), 'core/ui');
const modulesDir = path.join(uiDir, 'modules');

const readUi = (relative: string) => readFileSync(path.join(uiDir, relative), 'utf8');

/** Every .js under core/ui that is neither a console module nor the desktop entry point. */
function nonDesktopSources(): string[] {
    const entries = readdirSync(uiDir)
        .filter(name => name.endsWith('.js') && name !== 'desktop-viewer.js')
        .map(name => path.join(uiDir, name));
    const modules = readdirSync(modulesDir)
        .filter(name => name.endsWith('.js') && !name.startsWith('console'))
        .map(name => path.join(modulesDir, name));
    return [...entries, ...modules];
}

/**
 * Matches all three ways a module can reach the console modules: `from '…'`,
 * a bare side-effect `import '…'`, and a dynamic `import('…')`. Only the first
 * makes CodeMirror unconditionally part of a bundle, but esbuild inlines the
 * dynamic form too when the output format is iife (which every viewer target
 * uses), so all three are disqualifying.
 */
const CONSOLE_IMPORT = /(?:from|import)\s*\(?\s*['"][^'"]*console(?:-results)?\.js['"]/;

test('only desktop-viewer.js imports the console modules', () => {
    const importers = nonDesktopSources().filter(file =>
        CONSOLE_IMPORT.test(readFileSync(file, 'utf8'))
    );
    assert.deepEqual(
        importers.map(file => path.relative(process.cwd(), file)),
        [],
        'a shared module imports the console; CodeMirror would ship in every bundle'
    );

    // Positive control: the isolation assertion above is worthless if nobody
    // imports the console at all.
    const desktopEntry = readUi('desktop-viewer.js');
    assert.match(desktopEntry, /await import\('\.\/modules\/console\.js'\)/);
    assert.match(desktopEntry, /from\s+'\.\/modules\/console-results\.js'/);
});

test('a window that opens no console evaluates none of CodeMirror', async () => {
    // What the page's script evaluates as it starts: everything the entry
    // reaches without passing an import() (esbuild keeps such a module in the
    // bundle and evaluates it when the import() runs).
    const { metafile } = await esbuild.build({
        entryPoints: ['core/ui/desktop-viewer.js'],
        bundle: true, write: false, metafile: true, format: 'iife', target: 'es2020',
        absWorkingDir: process.cwd()
    });
    const reach = (follow: (kind: string) => boolean) => {
        const seen = new Set(['core/ui/desktop-viewer.js']);
        for (const file of seen) {
            for (const next of metafile.inputs[file]?.imports ?? []) if (follow(next.kind)) seen.add(next.path);
        }
        return [...seen];
    };
    const editor = /node_modules\/@(?:codemirror|lezer)\//;
    const atStart = reach(kind => kind !== 'dynamic-import');
    assert.ok(atStart.includes('core/ui/modules/console-history.js'), 'the saved history is checked at the start');
    assert.deepEqual(atStart.filter(file => editor.test(file)), []);
    // Positive control: the console, and the editor with it, is in the bundle.
    assert.ok(reach(() => true).some(file => editor.test(file)));
});

test('the shared template carries the console mount points, inert by default', () => {
    const template = readUi('viewer.template.html');

    const container = template.match(/<div\b(?=[^>]*\bid=["']consoleContainer["'])[^>]*>/i)?.[0];
    assert.ok(container, 'console container must exist in the shared template');
    // VS Code and the web demo never run the desktop init, so the markup has
    // to be inert on its own rather than relying on a class that is never added.
    assert.match(container, /\bhidden\b/, 'console container must ship hidden');
    // Without this, grid-events.js handleDocumentClick treats any click inside
    // the console as an outside-click and clears the live grid selection.
    assert.match(container, /\bdata-preserve-grid-selection\b/);

    for (const id of ['consoleHost', 'consoleResults', 'consoleNotice']) {
        assert.match(template, new RegExp(`id=["']${id}["']`), `#${id} must exist`);
    }
    const toggle = template.match(/<button\b(?=[^>]*\bid=["']btnSqlConsole["'])[^>]*>/i)?.[0];
    assert.ok(toggle, 'SQL console toolbar button must exist');
    assert.match(toggle, /\bhidden\b/, 'toolbar button must ship hidden (desktop unhides it)');
});

test('every console element the modules hide has a [hidden] display companion', () => {
    const css = readUi('viewer.css');

    // Left side: selectors whose rule sets `display`. Right side: the element
    // whose `hidden` attribute is toggled at runtime, and by whom.
    const hiddenAtRuntime = [
        '.console-container',      // desktop-viewer.js setConsoleMode
        '.sql-console-host',       // console.js show()/hide()
        '.sql-console-notice',     // console.js setNotice()
        '.sql-console-page-notice',// desktop-viewer.js read-only notice
        '.sql-console-results-pane' // console-results.js tab strip select()
    ];

    for (const selector of hiddenAtRuntime) {
        const rule = css.match(
            new RegExp(`\\${selector}\\s*\\{([^}]*)\\}`)
        )?.[1];
        assert.ok(rule, `${selector} must be styled`);
        if (!/display\s*:/.test(rule)) continue;
        assert.match(
            css,
            new RegExp(`\\${selector}\\[hidden\\]\\s*\\{[^}]*display\\s*:\\s*none`),
            `${selector} sets display, so it must restate [hidden] { display: none }`
        );
    }

    // The renderer marks NULL cells with the grid's class but deliberately
    // without .data-cell, so the grid's own `.data-cell.null-value` rule does
    // not reach them (see console-results.js buildPane).
    assert.match(css, /\.sql-console-results-table\s+\.null-value\s*\{/);
    // Sticky headers only stick inside a scroll container.
    assert.match(css, /\.sql-console-results-pane\s*\{[^}]*overflow\s*:\s*auto/);
});