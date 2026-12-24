/**
 * Settings and Pragma Editor Logic
 */
import { backendApi } from './api.js';
import { updateStatus } from './ui.js';
import { closeModal, openModal, registerModalCloseHandler, showModalError } from './modals.js';
import { state } from './state.js';
import { applyTheme, THEME_IDS } from './desktop-theme.js';
import { modLabel } from './platform.js';
import { getErrorMessage } from './utils.js';

let activeSettingsLoadToken = 0;

registerModalCloseHandler('settingsModal', () => {
    // A response from a closed session must not paint over a later reopen.
    activeSettingsLoadToken += 1;
});

export function initSettings() {
    const container = document.getElementById('pragmaSettingsContainer');
    if (container) {
        container.addEventListener('change', (e) => {
            const target = e.target;
            if (target.matches('.setting-extension')) {
                const key = target.dataset.key;
                const value = target.type === 'checkbox' ? target.checked : target.value;
                updateExtensionSetting(key, value);
            } else if (target.matches('.setting-pragma')) {
                const name = target.dataset.name;
                const type = target.dataset.type; // 'number' or 'bool' or 'string'
                let value = target.value;

                if (type === 'number') {
                    value = Number(value);
                } else if (type === 'bool') {
                    value = value === 'true' ? 1 : 0;
                }

                updatePragma(name, value);
            }
        });
    }
}

export async function openSettingsModal() {
    const modal = document.getElementById('settingsModal');
    if (modal) {
        openModal('settingsModal');
        await loadPragmas();
    }
}

async function loadPragmas() {
    const loadToken = ++activeSettingsLoadToken;
    const container = document.getElementById('pragmaSettingsContainer');
    container.textContent = 'Loading settings...';

    try {
        // Each section stands on its own read. getPragmas refuses when a
        // pragma cannot be read; that must cost the pragma section only, not
        // the extension settings beside it (and the reverse).
        const [pragmas, settings] = await Promise.allSettled([
            backendApi.getPragmas(),
            backendApi.getExtensionSettings()
        ]);
        if (loadToken !== activeSettingsLoadToken) return false;
        if (pragmas.status === 'rejected') console.error('Failed to load SQLite settings:', pragmas.reason);
        if (settings.status === 'rejected') console.error('Failed to load extension settings:', settings.reason);
        renderPragmaForm(pragmas, settings);
        return pragmas.status === 'fulfilled' && settings.status === 'fulfilled';
    } catch (err) {
        console.error('Failed to load settings:', err);
        if (loadToken !== activeSettingsLoadToken) return false;
        container.textContent = `Error loading settings: ${getErrorMessage(err)}`;
        container.style.color = 'var(--error-color)';
        return false;
    }
}

/** Both arguments are Promise.allSettled results; a rejected one draws its error. */
function renderPragmaForm(pragmaResult, settingsResult) {
    const container = document.getElementById('pragmaSettingsContainer');
    if (!container) return;

    container.style.color = '';
    // Helper to create select options
    const createOptions = (options, selected) => {
        return options.map(opt => {
            const optVal = String(opt);
            const selVal = String(selected);
            const isSelected = selVal.toUpperCase() === optVal.toUpperCase();
            const option = document.createElement('option');
            option.value = optVal;
            option.selected = isSelected;
            option.textContent = optVal;
            return option;
        });
    };

    container.replaceChildren();
    let unnamedSettingControl = 0;

    // Helper to append HTML structure
    const appendSection = (title) => {
        const div = document.createElement('div');
        div.className = 'setting-section-title';
        Object.assign(div.style, {
            fontWeight: '600',
            marginBottom: '8px',
            paddingBottom: '4px',
            borderBottom: '1px solid var(--border-color)'
        });
        div.textContent = title;
        container.appendChild(div);
    };

    const appendField = (labelStr, control, descStr) => {
        if (control.className?.includes('setting-pragma')) {
            control.disabled = state.isReadOnly;
        }
        const div = document.createElement('div');
        div.className = 'form-field';

        const label = document.createElement('label');
        const controlKey = control.dataset.key
            ?? control.dataset.name
            ?? `field_${++unnamedSettingControl}`;
        control.id = `setting_${controlKey}`;
        label.htmlFor = control.id;
        if (control.type === 'checkbox') {
            Object.assign(label.style, { display: 'flex', alignItems: 'center', gap: '4px', cursor: 'pointer' });
            control.style.margin = '0';
            label.appendChild(control);
            label.appendChild(document.createTextNode(labelStr));
            div.appendChild(label);
        } else {
            label.textContent = labelStr;
            div.appendChild(label);
            div.appendChild(control);
        }

        if (descStr) {
            const desc = document.createElement('div');
            desc.className = 'setting-desc';
            desc.textContent = descStr;
            div.appendChild(desc);
        }

        container.appendChild(div);
    };

    // A section whose read failed says why in place of its controls.
    const appendLoadError = (what, reason) => {
        const div = document.createElement('div');
        div.className = 'setting-load-error';
        Object.assign(div.style, { color: 'var(--error-color)', marginBottom: '12px' });
        div.textContent = `Error loading ${what}: ${getErrorMessage(reason)}`;
        container.appendChild(div);
    };

    // Extension Settings Section
    if (container.children.length > 0) {
        const spacer = document.createElement('div');
        spacer.style.height = '16px';
        container.appendChild(spacer);
    }
    appendSection('Extension Settings');
    if (settingsResult.status === 'rejected') {
        appendLoadError('extension settings', settingsResult.reason);
    } else {
        const settings = settingsResult.value;
        // Auto Commit
        const nativeWritesImmediately = settings.nativeWritesImmediately === true;
        const autoCommitInput = document.createElement('input');
        autoCommitInput.type = 'checkbox';
        autoCommitInput.className = 'setting-extension';
        autoCommitInput.dataset.key = 'autoCommit';
        autoCommitInput.checked = nativeWritesImmediately || !!settings.autoCommit;
        autoCommitInput.disabled = nativeWritesImmediately || settings.autoCommitSupported === false;
        appendField(
            'Auto-Commit Changes',
            autoCommitInput,
            settings.autoCommitSupported === false
                ? 'Auto-commit is unavailable in the web demo. Download the database to save changes.'
                : nativeWritesImmediately
                    ? 'Native SQLite writes changes to the database immediately. Auto-commit is always enabled for this connection.'
                    : `Automatically save changes to disk immediately. If disabled, you must save manually (${modLabel('S')}).`
        );

        // Double Click Behavior
        const doubleClickSelect = document.createElement('select');
        doubleClickSelect.className = 'setting-extension';
        doubleClickSelect.dataset.key = 'doubleClickBehavior';
        const cellEditBehaviorOptions = Array.isArray(settings.cellEditBehaviorOptions)
            ? settings.cellEditBehaviorOptions
            : ['inline', 'modal', 'vscode'];
        createOptions(cellEditBehaviorOptions, settings.cellEditBehavior).forEach(opt => doubleClickSelect.appendChild(opt));
        appendField('Double Click Behavior', doubleClickSelect, 'Action when double-clicking a cell');

        // Theme (desktop shell only — VS Code drives its own theme via the editor)
        if (state.isDesktop) {
            // createOptions renders raw ids as labels, which is fine for pragma
            // values but not presentable here — the native menu (THEME_MENU in
            // src-tauri/src/lib.rs) shows human labels for the same ids, so this
            // hand-builds the options instead of reusing createOptions.
            const THEME_LABELS = {
                system: 'System',
                dark: 'Dark',
                light: 'Light',
                'high-contrast': 'High Contrast',
                solarized: 'Solarized',
                nord: 'Nord'
            };
            const themeSelect = document.createElement('select');
            themeSelect.className = 'setting-desktop-theme';
            THEME_IDS.forEach(id => {
                const option = document.createElement('option');
                option.value = id;
                option.textContent = THEME_LABELS[id] ?? id;
                option.selected = id === settings.theme;
                themeSelect.appendChild(option);
            });
            themeSelect.addEventListener('change', async () => {
                const value = applyTheme(themeSelect.value);
                await updateExtensionSetting('theme', value).catch(err => {
                    console.error(err);
                    updateStatus(`Theme change failed: ${err.message}`);
                });
            });
            appendField('Theme', themeSelect, 'Color theme (System follows the OS appearance)');
        }
    }

    // Database Settings Section
    const spacer = document.createElement('div');
    spacer.style.height = '16px';
    container.appendChild(spacer);
    appendSection('SQLite Settings (Pragmas)');
    if (pragmaResult.status === 'rejected') {
        appendLoadError('SQLite settings', pragmaResult.reason);
        return;
    }
    const pragmas = pragmaResult.value;

    const sessionNote = document.createElement('div');
    sessionNote.className = 'setting-desc';
    sessionNote.style.marginBottom = '12px';
    sessionNote.textContent =
        'Foreign Keys, Synchronous, Cache Size, Locking Mode, and Temp Store are session only ' +
        'and reset when the database connection is reopened. Journal Mode and Auto Vacuum ' +
        'are stored in the database.';
    container.appendChild(sessionNote);

    // Journal Mode
    const journalSelect = document.createElement('select');
    journalSelect.className = 'setting-pragma';
    journalSelect.dataset.name = 'journal_mode';
    // OFF is no choice here (worker.js setPragma refuses it), but a console can have set it.
    const journalModes = ['DELETE', 'TRUNCATE', 'PERSIST', 'MEMORY', 'WAL'];
    if (String(pragmas.journal_mode).toUpperCase() === 'OFF') journalModes.push('OFF');
    createOptions(journalModes, pragmas.journal_mode).forEach(opt => journalSelect.appendChild(opt));
    appendField('Journal Mode', journalSelect, 'Database journaling mode (WAL is recommended for concurrency)');

    // Foreign Keys
    const fkSelect = document.createElement('select');
    fkSelect.className = 'setting-pragma';
    fkSelect.dataset.name = 'foreign_keys';
    fkSelect.dataset.type = 'bool';
    const fkOn = document.createElement('option'); fkOn.value = 'true'; fkOn.textContent = 'ON';
    const fkOff = document.createElement('option'); fkOff.value = 'false'; fkOff.textContent = 'OFF';
    if (Number(pragmas.foreign_keys) === 1) fkOn.selected = true; else fkOff.selected = true;
    fkSelect.appendChild(fkOn);
    fkSelect.appendChild(fkOff);
    appendField('Foreign Keys', fkSelect, 'Enforce foreign key constraints');

    // Synchronous
    const syncSelect = document.createElement('select');
    syncSelect.className = 'setting-pragma';
    syncSelect.dataset.name = 'synchronous';
    syncSelect.dataset.type = 'number';
    [
        {v:0, t:'OFF (0)'}, {v:1, t:'NORMAL (1)'}, {v:2, t:'FULL (2)'}, {v:3, t:'EXTRA (3)'}
    ].forEach(o => {
        const opt = document.createElement('option');
        opt.value = o.v;
        opt.textContent = o.t;
        if (Number(pragmas.synchronous) === o.v) opt.selected = true;
        syncSelect.appendChild(opt);
    });
    appendField('Synchronous', syncSelect, 'Disk synchronization safety level');

    // Locking Mode
    const lockSelect = document.createElement('select');
    lockSelect.className = 'setting-pragma';
    lockSelect.dataset.name = 'locking_mode';
    createOptions(['NORMAL', 'EXCLUSIVE'], pragmas.locking_mode).forEach(opt => lockSelect.appendChild(opt));
    appendField('Locking Mode', lockSelect, '');

    // Temp Store
    const tempStoreSelect = document.createElement('select');
    tempStoreSelect.className = 'setting-pragma';
    tempStoreSelect.dataset.name = 'temp_store';
    tempStoreSelect.dataset.type = 'number';
    [
        {v:0, t:'DEFAULT (0)'}, {v:1, t:'FILE (1)'}, {v:2, t:'MEMORY (2)'}
    ].forEach(o => {
        const opt = document.createElement('option');
        opt.value = o.v;
        opt.textContent = o.t;
        if (Number(pragmas.temp_store) === o.v) opt.selected = true;
        tempStoreSelect.appendChild(opt);
    });
    appendField('Temp Store', tempStoreSelect, 'Storage used for temporary tables and indexes');

    // Auto Vacuum
    const vacSelect = document.createElement('select');
    vacSelect.className = 'setting-pragma';
    vacSelect.dataset.name = 'auto_vacuum';
    vacSelect.dataset.type = 'number';
    [
        {v:0, t:'NONE (0)'}, {v:1, t:'FULL (1)'}, {v:2, t:'INCREMENTAL (2)'}
    ].forEach(o => {
        const opt = document.createElement('option');
        opt.value = o.v;
        opt.textContent = o.t;
        if (Number(pragmas.auto_vacuum) === o.v) opt.selected = true;
        vacSelect.appendChild(opt);
    });
    appendField('Auto Vacuum', vacSelect, '');

    // Cache Size
    const cacheInput = document.createElement('input');
    cacheInput.type = 'number';
    cacheInput.className = 'setting-pragma';
    cacheInput.dataset.name = 'cache_size';
    cacheInput.dataset.type = 'number';
    cacheInput.value = pragmas.cache_size;
    appendField('Cache Size', cacheInput, 'Number of pages (positive) or kilobytes (negative)');
}

export async function updateExtensionSetting(key, value) {
    showModalError('settingsModal', '');
    try {
        await backendApi.updateExtensionSetting(key, value);
        updateStatus(`Updated ${key}`);
    } catch (err) {
        console.error(`Failed to set ${key}:`, err);
        // The Configuration dialog stays open over the status bar.
        updateStatus(`Error: ${getErrorMessage(err)}`);
        showModalError('settingsModal', `Error: ${getErrorMessage(err)}`);
        await loadPragmas();
    }
}

/** What a pragma that SQLite kept as it was, without an error, would need. */
const KEPT_PRAGMA_NEEDS = {
    auto_vacuum: 'SQLite switches between NONE and the other modes only while VACUUM rebuilds the file',
    foreign_keys: 'SQLite ignores the change while a transaction is open'
};

/** The sentence for a change SQLite did not take (worker.js setPragma answers its value before and after), else null. */
function keptPragmaMessage(name, asked, result) {
    if (result?.value === undefined || result.value === null) return null;
    const [wanted, previous, value] = [asked, result.previous, result.value].map(each => String(each).toLowerCase());
    if (value === wanted || value !== previous) return null;
    return `${name} not changed: ${KEPT_PRAGMA_NEEDS[name] ?? `SQLite kept ${result.value}`}`;
}

export async function updatePragma(name, value) {
    showModalError('settingsModal', '');
    try {
        updateStatus(`Updating ${name}...`);
        const result = await backendApi.setPragma(name, value);
        // Reload to verify (some pragmas normalize values)
        await loadPragmas();
        const kept = keptPragmaMessage(name, value, result);
        updateStatus(kept ?? (result?.cancelled ? `${name} not changed` : `Updated ${name}`));
        // The Configuration dialog stays open over the status bar.
        if (kept) showModalError('settingsModal', kept);
    } catch (err) {
        console.error(`Failed to set ${name}:`, err);
        updateStatus(`Error: ${getErrorMessage(err)}`);
        showModalError('settingsModal', `Error: ${getErrorMessage(err)}`);
        // Reload to revert UI
        await loadPragmas();
    }
}
