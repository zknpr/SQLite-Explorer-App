/**
 * Writes fixtures/confirm-dialogs-0.4.1.json: how 0.4.1 (4d9d880) rendered
 * every confirmation that names something, for each name the dialog tests
 * hold to it (confirm-dialog-sites.ts). Run it from viewer/ against a checkout
 * of that release, with its own sources, never today's:
 *
 *   git worktree add --detach <dir> 4d9d880
 *   tsx tests/unit/helpers/generate-confirm-goldens.ts <dir> > tests/unit/fixtures/confirm-dialogs-0.4.1.json
 */
import path from 'node:path';
import { installFakeDom } from './fake-dom';
import {
    CONFIRMATION_SITES, ORDINARY_NAMES, QUOTE_NAMES, RIGHT_TO_LEFT_NAMES, renderConfirmationSites, type ConfirmModules
} from './confirm-dialog-sites';

async function main(checkout: string | undefined): Promise<void> {
    if (!checkout) throw new Error('usage: generate-confirm-goldens.ts <checkout of 4d9d880>');
    const modulePath = (relative: string) => path.resolve(checkout, 'viewer/core/ui/modules', relative);
    const doc = installFakeDom();
    const modals = await import(modulePath('modals.js'));
    const modules: ConfirmModules = {
        modals,
        desktopApi: await import(modulePath('desktop-api.js')),
        consoleRun: await import(modulePath('console-run.js')),
        dbTabs: await import(modulePath('db-tabs.js')),
        platform: await import(modulePath('platform.js')),
        desktopHost: await import(modulePath('desktop-host.js')),
        crud: await import(modulePath('crud.js')),
        state: await import(modulePath('state.js'))
    };
    modals.initModals();
    const names: Record<string, unknown> = {};
    for (const name of [...ORDINARY_NAMES, ...QUOTE_NAMES, ...RIGHT_TO_LEFT_NAMES]) {
        names[name] = await renderConfirmationSites(doc, modules, name);
    }
    // One line per name and site, so a change shows as the lines it touches.
    const entries = Object.entries(names).map(([name, sites]) => {
        const lines = Object.entries(sites as Record<string, unknown>)
            .map(([site, shapes]) => `   ${JSON.stringify(site)}: ${JSON.stringify(shapes)}`);
        return `  ${JSON.stringify(name)}: {\n${lines.join(',\n')}\n  }`;
    });
    process.stdout.write([
        '{',
        ` "release": "0.4.1 (4d9d880)",`,
        ` "sites": ${JSON.stringify(CONFIRMATION_SITES)},`,
        ' "names": {',
        entries.join(',\n'),
        ' }',
        '}',
        ''
    ].join('\n'));
}

main(process.argv[2]).catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
