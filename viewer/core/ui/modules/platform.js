/** Platform-aware UI copy. VS Code shows ⌘ on macOS; so do we — everywhere. */
export const isMac = typeof navigator !== 'undefined'
    && /Mac|iP(hone|ad|od)/.test(navigator.platform ?? '');
export function modLabel(key, mac = isMac) {
    return mac ? `⌘${key}` : `Ctrl+${key}`;
}
export function saveHint(mac = isMac) {
    return `${modLabel('S', mac)} to save`;
}
/**
 * Whether a key press is the menu's own shortcut for `letter`: Cmd on macOS,
 * Ctrl elsewhere, and nothing else held. Exact, because it is asked while the
 * user types: Ctrl+O edits text on macOS, and AltGr is Ctrl+Alt on Windows.
 */
export function isMenuKey(event, letter, mac = isMac) {
    return event.key?.toLowerCase() === letter
        && event.metaKey === mac && event.ctrlKey === !mac
        && !event.altKey && !event.shiftKey;
}
