/**
 * Large values through the desktop's native transport, end to end: the page
 * host (core/ui/modules/desktop-host.js) drives the REAL sidecar
 * (viewer-dist/native/native-worker-desktop.js inside the pinned binary) through a shell
 * stand-in that applies the Rust shell's rules to every envelope: the
 * 16 MiB frame cap in both directions, layer 3's method list, and serde_json's
 * refusal of a string holding a lone surrogate in what the shell reads: a whole
 * request, and of an answer its head (route_payload drops such a frame; here it
 * fails the call instead of hanging it). The rest of an answer it passes on
 * (an_answer_with_half_a_surrogate_pair_reaches_its_page).
 *
 * Every check reads the database back byte-exact (storage class, length, and
 * the first and last eight bytes of every cell, as the extension's
 * native_batch_edit_frame test does) after the edit, after its undo and after
 * its redo, so a write that landed without its history, or a replay that put
 * back the wrong bytes, fails here.
 *
 * Self-contained on purpose: it imports nothing the 1.9.0 port did not
 * already ship, so the same file runs against an older tree's bundle and
 * host to show what failed there.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MAX_FRAME_BYTES } from '../../core/native/frame-codec.js';
import { createDesktopHost } from '../../core/ui/modules/desktop-host.js';
import { encodePrimaryKeyRecordId } from '../../src/core/row-identity.ts';
import { SIDECAR_LOADER } from './native-image.mjs';
import { BUNDLE_PATH, boundArguments, imageOnlyEnv } from './native-sidecar-lane.mjs';

const MiB = 1024 * 1024;
const DEFAULT_UNDO_BUDGET = 52428800;
const RAISED_UNDO_BUDGET = 512 * MiB;
const EDIT_LIMIT = 16 * MiB;
const RPC_TIMEOUT_MS = 180000;

/**
 * Layer 3's method list (src-tauri/src/native.rs KNOWN_METHODS) plus the
 * transport method the shell admits beside it (shell-changes.md).
 */
const SHELL_METHODS = new Set([
    'initializeDatabase', 'runQuery', 'runConsole', 'executeReadQuery', 'getCellMetadata',
    'openCellReadSession', 'readCellChunk', 'closeCellReadSession', 'exportDatabase', 'exportTable',
    'fetchTableData', 'fetchTableCount', 'fetchSchema', 'getTableInfo', 'getImportTarget', 'getPragmas',
    'setPragma', 'updateCell', 'replaceOversizedCell', 'insertRow', 'insertRowWithHistory', 'importRows',
    'deleteRows', 'deleteColumns', 'findDependentIndexes', 'createTable', 'getViewDefinition',
    'validateViewDefinition', 'previewViewDefinition', 'createView', 'editView', 'dropView',
    'undoModification', 'redoModification', 'undoHistoryEntry', 'redoHistoryEntry', 'dropHistoryEntries',
    'historyEntriesHeld', 'updateCellBatch', 'addColumn', 'ping', 'refreshFile', 'startKeyOrderRead',
    'restoreUnsavedChanges', 'nativeTransfer'
]);

/** The shell's gate on restoreUnsavedChanges (src-tauri/src/native.rs check_restore_payload): it takes nothing, and begins its own session transaction. */
function checkRestore(content) {
    if (!Array.isArray(content.payload) || content.payload.length !== 0 || 'inSession' in content || 'lockWait' in content || 'payloadTransfer' in content) {
        throw new Error('ERR_NATIVE_ENVELOPE_MALFORMED: restoreUnsavedChanges takes an empty payload and begins its own session transaction');
    }
}

/**
 * The shell's gate on startKeyOrderRead (src-tauri/src/native.rs
 * check_key_order_intent_payload): one table name of 1 to 1024 UTF-16 units,
 * never inSession, never in pieces.
 */
function checkKeyOrderIntent(content) {
    const ok = content.inSession === undefined && content.payloadTransfer === undefined && Array.isArray(content.payload)
        && content.payload.length === 1 && typeof content.payload[0] === 'string'
        && content.payload[0].length >= 1 && content.payload[0].length <= 1024;
    if (!ok) throw new Error("ERR_NATIVE_ENVELOPE_MALFORMED: startKeyOrderRead payload refused by the shell's gate");
}

/**
 * The shell's gate on the engine-history methods (src-tauri/src/native.rs
 * check_history_payload): ids, each an integer from 1 to 2^53 - 1;
 * undoHistoryEntry and redoHistoryEntry exactly one and maybe the shown rows of
 * a cell edit, dropHistoryEntries and historyEntriesHeld one array of at most 4096.
 */
const historyIdOk = (value) => Number.isSafeInteger(value) && value >= 1;
const keptRowsOk = ({ readAt, columns, rows, ...rest }) => typeof readAt === 'string' && Array.isArray(columns) && columns.length <= 2000
    && typeof rows === 'string' && columns.join('').length + rows.length <= 65536 && Object.keys(rest).length === 0;
function checkHistoryPayload(method, payload) {
    const ok = Array.isArray(payload) && (method === 'dropHistoryEntries' || method === 'historyEntriesHeld'
        ? payload.length === 1 && Array.isArray(payload[0]) && payload[0].length <= 4096 && payload[0].every(historyIdOk)
        : historyIdOk(payload[0]) && (payload.length === 1 || (payload.length === 2 && keptRowsOk(payload[1]))));
    if (!ok) throw new Error(`ERR_NATIVE_ENVELOPE_MALFORMED: ${method} payload refused by the shell's gate`);
}

/**
 * The shell's `nativeTransfer` gate (src-tauri/src/native.rs
 * check_native_transfer), on the envelope as it crosses: the piece counted in
 * UTF-16 units of the WIRE string, which carries the codec's extra `~` for a
 * piece that starts with one.
 */
const MAX_TRANSFER_UNITS = 256 * 1024 * 1024;
const MAX_TRANSFER_PIECE_UNITS = Math.floor((MAX_FRAME_BYTES - 4096) / 3);
const TRANSFER_ID = /^[A-Za-z0-9_-]{1,64}$/;
function checkNativeTransfer(payload) {
    const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
    const ok = Array.isArray(payload) && typeof payload[1] === 'string' && TRANSFER_ID.test(payload[1]) && (() => {
        if (payload[0] === 'push' && payload.length === 6) {
            const [, , index, parts, length, piece] = payload.map((value, at) => (at >= 2 && at <= 4 ? count(value) : value));
            return index !== null && parts !== null && length !== null && typeof piece === 'string'
                && length >= 1 && length <= MAX_TRANSFER_UNITS && parts >= 1 && parts <= length && index < parts
                && piece.length >= 1 && piece.length <= Math.min(MAX_TRANSFER_PIECE_UNITS, length);
        }
        if (payload[0] === 'pull' && payload.length === 3) return count(payload[2]) !== null && payload[2] < MAX_TRANSFER_UNITS;
        return payload[0] === 'commit' && payload.length === 2;
    })();
    if (!ok) {
        const piece = Array.isArray(payload) && typeof payload[5] === 'string' ? ` (piece of ${payload[5].length} units)` : '';
        throw new Error(`ERR_NATIVE_ENVELOPE_MALFORMED: nativeTransfer payload refused by the shell's gate${piece}`);
    }
}

/** serde_json refuses a JSON string that decodes to a lone surrogate. */
function assertWellFormedStrings(value, where) {
    const stack = [value];
    while (stack.length > 0) {
        const current = stack.pop();
        if (typeof current === 'string') {
            if (!current.isWellFormed()) throw new Error(`ERR_LANE_SHELL: ${where} holds a lone surrogate; serde_json would refuse it`);
        } else if (current && typeof current === 'object') {
            for (const key of Object.keys(current)) {
                if (!key.isWellFormed()) throw new Error(`ERR_LANE_SHELL: ${where} has a key with a lone surrogate`);
                stack.push(current[key]);
            }
        }
    }
}

/** One sidecar behind the shell's rules; `rpc` takes and returns envelope JSON verbatim. */
function startShellSidecar(binary, dbPath, mode, script = SIDECAR_LOADER) {
    const child = spawn(binary, ['run', script, ...boundArguments(dbPath, mode)], {
        cwd: path.dirname(BUNDLE_PATH),
        env: imageOnlyEnv(),
        stdio: ['pipe', 'pipe', 'pipe']
    });
    const pending = new Map();
    let stopSequence = 0;
    let stderr = '';
    let exit = null;
    const exitWaiters = [];
    const failAll = (error) => {
        for (const [id, waiter] of pending) {
            pending.delete(id);
            waiter.reject(error);
        }
    };

    // Frames are reassembled with one copy each, when they are complete.
    let chunks = [];
    let buffered = 0;
    const deliver = (payload) => {
        const text = payload.toString('utf8');
        let envelope;
        try {
            envelope = JSON.parse(text);
            assertWellFormedStrings([envelope?.content?.messageId, envelope?.content?.error?.code], "a sidecar frame's head");
        } catch (error) {
            failAll(new Error(`ERR_LANE_SHELL: unparseable sidecar frame (${error.message})`));
            return;
        }
        const id = envelope?.content?.messageId;
        const waiter = pending.get(id);
        if (!waiter) {
            stderr += `[lane-shell] sidecar frame for unknown messageId ${JSON.stringify(id)}\n`;
            return;
        }
        pending.delete(id);
        waiter.resolve(text);
    };
    child.stdout.on('data', (chunk) => {
        chunks.push(chunk);
        buffered += chunk.length;
        for (;;) {
            if (buffered < 4) return;
            if (chunks[0].length < 4) chunks = [Buffer.concat(chunks, buffered)];
            const declared = chunks[0].readUInt32BE(0);
            if (declared > MAX_FRAME_BYTES) {
                failAll(new Error(`ERR_LANE_SHELL: the sidecar sent a ${declared}-byte frame, over the ${MAX_FRAME_BYTES}-byte cap`));
                child.kill('SIGKILL');
                return;
            }
            if (buffered < 4 + declared) return;
            const all = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, buffered);
            const payload = all.subarray(4, 4 + declared);
            const rest = all.subarray(4 + declared);
            chunks = rest.length > 0 ? [rest] : [];
            buffered = rest.length;
            deliver(payload);
        }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.on('error', (error) => { stderr += `[stdin] ${error.code ?? error.message}\n`; });
    child.on('close', (code) => {
        exit = code;
        failAll(new Error(`ERR_NATIVE_SIDECAR_EXITED: exited with code ${code}`));
        for (const waiter of exitWaiters.splice(0)) waiter(code);
    });

    return {
        get stderr() { return stderr; },
        /** The sidecar's process id (the session-lock lane reads its CPU time). */
        pid: child.pid,
        /** native_rpc: the shell's outbound checks, one frame out, the reply's text back. */
        rpc(json) {
            if (exit !== null) return Promise.reject(new Error('ERR_NATIVE_SIDECAR_EXITED: the sidecar is gone'));
            const bytes = Buffer.from(json, 'utf8');
            if (bytes.length > MAX_FRAME_BYTES) {
                return Promise.reject(new Error(
                    `ERR_NATIVE_FRAME_TOO_LARGE: envelope is ${bytes.length} bytes; the frame cap is ${MAX_FRAME_BYTES} bytes (inclusive)`
                ));
            }
            let content;
            try {
                const envelope = JSON.parse(json);
                assertWellFormedStrings(envelope, 'the envelope');
                content = envelope?.channel === 'rpc' ? envelope.content : null;
            } catch (error) {
                return Promise.reject(new Error(`ERR_NATIVE_ENVELOPE_MALFORMED: ${error.message}`));
            }
            if (content?.kind !== 'invoke' || typeof content.messageId !== 'string') {
                return Promise.reject(new Error('ERR_NATIVE_ENVELOPE_MALFORMED: not an rpc invoke with a string messageId'));
            }
            if (!SHELL_METHODS.has(content.targetMethod)) {
                return Promise.reject(new Error(`ERR_NATIVE_METHOD_UNLISTED: method ${JSON.stringify(content.targetMethod)}`));
            }
            if (content.targetMethod === 'nativeTransfer') {
                // `content` is JSON.parse of the frame as sent: wire strings.
                try {
                    checkNativeTransfer(content.payload);
                } catch (error) {
                    return Promise.reject(error);
                }
            }
            if (['undoHistoryEntry', 'redoHistoryEntry', 'dropHistoryEntries', 'historyEntriesHeld'].includes(content.targetMethod)) {
                try {
                    if (content.payloadTransfer !== undefined) throw new Error(`ERR_NATIVE_ENVELOPE_MALFORMED: ${content.targetMethod} never crosses in pieces`);
                    checkHistoryPayload(content.targetMethod, content.payload);
                } catch (error) {
                    return Promise.reject(error);
                }
            }
            if (content.targetMethod === 'restoreUnsavedChanges') {
                try {
                    checkRestore(content);
                } catch (error) {
                    return Promise.reject(error);
                }
            }
            if (content.targetMethod === 'startKeyOrderRead') {
                try {
                    checkKeyOrderIntent(content);
                } catch (error) {
                    return Promise.reject(error);
                }
            }
            if (content.targetMethod === 'initializeDatabase' && content.payload?.[1]?.path !== dbPath) {
                return Promise.reject(new Error('ERR_NATIVE_PATH_MISMATCH: initializeDatabase path is not the bound path'));
            }
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    pending.delete(content.messageId);
                    reject(new Error(`ERR_NATIVE_RPC_TIMEOUT: ${content.targetMethod}`));
                }, RPC_TIMEOUT_MS);
                pending.set(content.messageId, {
                    resolve: (text) => { clearTimeout(timer); resolve(text); },
                    reject: (error) => { clearTimeout(timer); reject(error); }
                });
                const header = Buffer.alloc(4);
                header.writeUInt32BE(bytes.length, 0);
                child.stdin.write(Buffer.concat([header, bytes]));
            });
        },
        /** native_export_table without its dialog: one shell-built frame, the sidecar writes to `tempPath`. */
        exportTable(args, tempPath) {
            if (exit !== null) return Promise.reject(new Error('ERR_NATIVE_SIDECAR_EXITED: the sidecar is gone'));
            const messageId = `__shell_export_${stopSequence++}`;
            const bytes = Buffer.from(JSON.stringify({ channel: 'shell', content: { kind: 'export', messageId, method: 'exportTable', tempPath, args } }), 'utf8');
            return new Promise((resolve, reject) => {
                pending.set(messageId, {
                    resolve: (text) => {
                        const { success, error } = JSON.parse(text).content;
                        if (success === true) resolve(tempPath);
                        else reject(new Error(`ERR_NATIVE_EXPORT_FAILED: ${error?.message}`));
                    },
                    reject
                });
                const header = Buffer.alloc(4);
                header.writeUInt32BE(bytes.length, 0);
                child.stdin.write(Buffer.concat([header, bytes]));
            });
        },
        /**
         * native_stop_console (src-tauri native.rs stop_console_awaited): a run
         * with no request pending sends nothing and is 'idle'; else one
         * shell-built frame, answered out of band within the bound.
         */
        stopConsole(run, force, { unchecked = false } = {}) {
            if (typeof run !== 'string' || run.length === 0 || run.length > 256 || run.startsWith('__shell')) {
                return Promise.reject(new Error('ERR_NATIVE_STOP_MALFORMED: lane: the run to stop is not a page messageId'));
            }
            if (exit !== null) return Promise.reject(new Error('ERR_NATIVE_SIDECAR_EXITED: the sidecar is gone'));
            // `unchecked` sends the frame whatever is pending, for a case that
            // holds the sidecar to its own rule.
            if (!unchecked && !pending.has(run)) return Promise.resolve('idle');
            const messageId = `__shell_stop_${stopSequence++}`;
            const bytes = Buffer.from(JSON.stringify({ channel: 'shell', content: { kind: 'stop-console', messageId, run, force: force === true } }), 'utf8');
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    pending.delete(messageId);
                    reject(new Error('ERR_NATIVE_STOP_TIMEOUT: lane: the sidecar did not answer the stop within 5s'));
                }, 5000);
                pending.set(messageId, {
                    resolve: (text) => {
                        clearTimeout(timer);
                        const content = JSON.parse(text)?.content;
                        if (content?.kind !== 'stop-console-result' || !['stopped', 'confirm', 'idle'].includes(content.outcome)) {
                            reject(new Error('ERR_NATIVE_STOP_FAILED: lane: malformed stop-console-result ' + text.slice(0, 200)));
                        } else {
                            resolve(content.outcome);
                        }
                    },
                    reject: (error) => { clearTimeout(timer); reject(error); }
                });
                const header = Buffer.alloc(4);
                header.writeUInt32BE(bytes.length, 0);
                child.stdin.write(Buffer.concat([header, bytes]));
            });
        },
        close() {
            if (exit !== null) return Promise.resolve(exit);
            const exited = new Promise((resolve) => exitWaiters.push(resolve));
            child.stdin.end();
            const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
            return exited.finally(() => clearTimeout(timer));
        }
    };
}

/** The bridge members the host uses, over real sidecars. `intercept` sees every native_rpc; `script` runs in place of the shipped loader. */
export function makeLaneBridge(binary, { maxUndoMemory, intercept, queryTimeout, script, settings = {} }) {
    const sidecars = new Map();
    // A closed sidecar leaves the map at once, before its process has exited
    // (rolled its session back and released its locks): these settle then.
    const exits = [];
    let sequence = 0;
    return {
        sidecars,
        exits,
        bridge: {
            nativeAvailable: async () => true,
            nativeOpen: async (dbPath, readOnly) => {
                const dbId = `db_${sequence++}`;
                sidecars.set(dbId, startShellSidecar(binary, dbPath, readOnly ? 'ro' : 'rw', script));
                return { dbId, boundPath: dbPath };
            },
            nativeRpc: async (dbId, json) => {
                const sidecar = sidecars.get(dbId);
                if (!sidecar) throw new Error(`ERR_NATIVE_UNKNOWN_DB: ${dbId}`);
                return intercept ? intercept(json, () => sidecar.rpc(json)) : sidecar.rpc(json);
            },
            nativeStopConsole: async (dbId, run, force) => {
                const sidecar = sidecars.get(dbId);
                if (!sidecar) throw new Error(`ERR_NATIVE_UNKNOWN_DB: ${dbId}`);
                return sidecar.stopConsole(run, force);
            },
            nativeClose: async (dbId) => {
                const sidecar = sidecars.get(dbId);
                if (!sidecar) throw new Error(`ERR_NATIVE_UNKNOWN_DB: ${dbId}`);
                sidecars.delete(dbId);
                const exited = sidecar.close();
                exits.push(exited);
                await exited;
            },
            loadSettings: async () => ({ ...settings, maxUndoMemory, ...(queryTimeout === undefined ? {} : { queryTimeout }) }),
            saveSettings: async () => {},
            setTitle: async () => {},
            setUnsavedState: async () => {},
            onMenu: () => {},
            pickDatabase: async () => null,
            readDatabaseBytes: async () => { throw new Error('lane: the WebAssembly engine is not part of this lane'); },
            saveDatabase: async () => { throw new Error('lane: no WebAssembly saves'); },
            saveFileAs: async () => null
        }
    };
}

/** The boot placeholder's engine: answers its own open and nothing else. */
export function scratchWorker() {
    const worker = {
        onmessage: null,
        onerror: null,
        postMessage(message) {
            const { messageId, targetMethod } = message.content;
            queueMicrotask(() => worker.onmessage?.({ data: { channel: 'rpc', content: targetMethod === 'initializeDatabase'
                ? { kind: 'response', messageId, success: true, data: { isReadOnly: false } }
                : { kind: 'response', messageId, success: false, errorMessage: `lane: the placeholder does not serve ${targetMethod}` } } }));
        },
        terminate() {}
    };
    return worker;
}

/** Every cell of `table` as storage class, byte length, and first and last eight bytes. */
async function contents(host, table) {
    const columns = (await host.invoke('runQuery', [`SELECT name FROM pragma_table_info('${table}') ORDER BY cid`]))[0].rows
        .map(row => String(row[0]));
    // A long key is named by its length and ends (the full key is in its
    // column's cells below): a moved key can be past a frame on its own.
    const key = columns.includes('k')
        ? "CASE WHEN length(k) <= 64 THEN k ELSE length(k) || ':' || substr(k, 1, 16) || ':' || substr(k, -16) END"
        : 'CAST(rowid AS TEXT)';
    const projection = [`${key} AS r`, ...columns.map((column, index) => (
        `typeof("${column}") AS t${index}, length(CAST("${column}" AS BLOB)) AS l${index}, ` +
        `hex(substr(CAST("${column}" AS BLOB), 1, 8)) AS h${index}, hex(substr(CAST("${column}" AS BLOB), -8)) AS e${index}`
    ))];
    const rows = (await host.invoke('runQuery', [`SELECT ${projection.join(', ')} FROM "${table}" ORDER BY 1`]))[0]?.rows ?? [];
    return JSON.stringify(rows, (_key, value) => (typeof value === 'bigint' ? `${value}n` : value));
}

const text = (bytes) => `replace(hex(zeroblob(${bytes / 2})), '0', 'a')`;
const rows = (count, value) =>
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count}) INSERT INTO t (rowid, v) SELECT i, ${value} FROM n`;
const keyOne = encodePrimaryKeyRecordId([{ identifier: 'k', declaredType: 'INTEGER', position: 1 }], [1n]);
const tenEdits = (value = 'x') => Array.from({ length: 10 }, (_, index) => ({ rowId: index + 1, column: 'v', value }));
/**
 * A write whose answer is a transfer. Every history stays in the engine (a
 * cell edit's, then a delete's, an insert's and an import's answers carried
 * their values or images and were the transfers here), so the one answer that
 * can still pass a frame names rows by identities the write just changed: four
 * WITHOUT ROWID keys moved to long values, each answered as its new record id
 * (9 URI characters a CJK character, 18 MB for 500,000 apiece). Its undo and
 * redo send only the handle.
 */
const keyedTable = (rows, value = "NULL") => [
    'CREATE TABLE t (k TEXT PRIMARY KEY, v) WITHOUT ROWID',
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${rows}) INSERT INTO t (k, v) SELECT 'k' || i, ${value} FROM n`
];
const keyOf = (name) => encodePrimaryKeyRecordId([{ identifier: 'k', declaredType: 'TEXT', position: 1 }], [name]);
const keysPastTheFrame = (host, unit = '\u4e2d', length = 500000) => host.invoke('updateCellBatch', ['t',
    [1, 2, 3, 4].map(i => ({ rowId: keyOf(`k${i}`), column: 'k', value: unit.repeat(length) + i })), 'Edit 4 cells', EDIT_LIMIT]);
/**
 * The budget refusal names what the whole history entry needs against the
 * configured limit (never what is left of it), and what the user can raise.
 */
const budgetRefusal = /^Editing \d+ cells in t needs (\d+) bytes of undo memory; the limit is 52428800 bytes\. Edit fewer cells at a time, or raise 'maxUndoMemory' in settings\.json\. Nothing was changed\.$/;

/**
 * @typedef {{
 *   name: string, setup: string[], undoBudget: number,
 *   edit: (host: any) => Promise<unknown>,
 *   refused?: RegExp,
 *   intercept?: (state: Record<string, any>) => (json: string, forward: () => Promise<string>) => Promise<string>,
 *   abandoned?: boolean
 * }} Scenario
 */

/** @type {Scenario[]} */
const SCENARIOS = [
    {
        name: 'ten-4mib-text-priors-raised-budget',
        engineHistory: true,
        setup: ['CREATE TABLE t (v)', rows(10, text(4 * MiB))],
        undoBudget: RAISED_UNDO_BUDGET,
        edit: (host) => host.invoke('updateCellBatch', ['t', tenEdits(), 'Edit 10 cells', EDIT_LIMIT])
    },
    {
        name: 'ten-4mib-blob-priors-raised-budget',
        engineHistory: true,
        setup: ['CREATE TABLE t (v)', rows(10, 'randomblob(4194304)')],
        undoBudget: RAISED_UNDO_BUDGET,
        edit: (host) => host.invoke('updateCellBatch', ['t', tenEdits(), 'Edit 10 cells', EDIT_LIMIT])
    },
    {
        // The tracker charges TEXT at two bytes a character: 80 MiB of priors.
        name: 'ten-4mib-text-priors-default-budget-refused',
        setup: ['CREATE TABLE t (v)', rows(10, text(4 * MiB))],
        undoBudget: DEFAULT_UNDO_BUDGET,
        edit: (host) => host.invoke('updateCellBatch', ['t', tenEdits(), 'Edit 10 cells', EDIT_LIMIT]),
        refused: budgetRefusal
    },
    {
        // A BLOB prior is charged byte for byte: ten 4 MiB BLOBs (40 MiB) fit
        // the default 50 MiB budget and are edited, undone and redone ...
        name: 'ten-4mib-blob-priors-default-budget',
        engineHistory: true,
        setup: ['CREATE TABLE t (v)', rows(10, 'randomblob(4194304)')],
        undoBudget: DEFAULT_UNDO_BUDGET,
        edit: (host) => host.invoke('updateCellBatch', ['t', tenEdits(), 'Edit 10 cells', EDIT_LIMIT])
    },
    {
        // ... and thirteen (52 MiB) do not.
        name: 'thirteen-4mib-blob-priors-default-budget-refused',
        setup: ['CREATE TABLE t (v)', rows(13, 'randomblob(4194304)')],
        undoBudget: DEFAULT_UNDO_BUDGET,
        edit: (host) => host.invoke('updateCellBatch', ['t',
            Array.from({ length: 13 }, (_, index) => ({ rowId: index + 1, column: 'v', value: 'x' })), 'Edit 13 cells', EDIT_LIMIT]),
        refused: budgetRefusal
    },
    {
        // The new values alone pass the default budget (ten 2 MiB TEXT values,
        // held twice at two bytes a character): nothing is left for the
        // priors, and the refusal still names what the paste needs and the
        // limit, not "the 0-byte memory budget". The request crosses in pieces.
        name: 'paste-whose-new-values-alone-pass-the-default-budget',
        setup: ['CREATE TABLE t (v)', rows(10, "'small'")],
        undoBudget: DEFAULT_UNDO_BUDGET,
        edit: (host) => host.invoke('updateCellBatch', ['t',
            Array.from({ length: 10 }, (_, index) => ({ rowId: index + 1, column: 'v', value: String.fromCharCode(97 + index).repeat(2 * MiB) })),
            'Paste', EDIT_LIMIT]),
        refused: budgetRefusal,
        needsAtLeast: 80 * MiB
    },
    ...['rowid', 'withoutRowid', 'alias'].map((kind) => ({
        name: `five-6mib-blob-cells-of-one-${kind}-row`,
        engineHistory: true,
        setup: [
            kind === 'rowid' ? 'CREATE TABLE t (a, b, c, d, e)'
                : kind === 'alias' ? 'CREATE TABLE t (k INTEGER PRIMARY KEY, a, b, c, d, e)'
                    : 'CREATE TABLE t (k INTEGER PRIMARY KEY, a, b, c, d, e) WITHOUT ROWID',
            kind === 'rowid'
                ? `INSERT INTO t (rowid, a, b, c, d, e) VALUES (1, ${Array(5).fill('randomblob(6291456)').join(', ')})`
                : `INSERT INTO t VALUES (1, ${Array(5).fill('randomblob(6291456)').join(', ')})`
        ],
        undoBudget: DEFAULT_UNDO_BUDGET,
        edit: (host) => host.invoke('updateCellBatch', ['t', [
            // The alias edit moves the row: the path that carries a new rowid forward.
            ...(kind === 'alias' ? [{ rowId: 1, column: 'k', value: 5 }] : []),
            ...['a', 'b', 'c', 'd', 'e'].map(column => ({ rowId: kind === 'withoutRowid' ? keyOne : 1, column, value: 'x' }))
        ], 'Edit one row', EDIT_LIMIT])
    })),
    {
        // One value past a frame on its own: it crossed in the answer and in
        // the undo request; the engine keeps it, and every frame is small.
        name: 'one-20mib-cell-edited-to-x',
        engineHistory: true,
        setup: ['CREATE TABLE t (v)', 'INSERT INTO t (rowid, v) VALUES (1, randomblob(20971520)), (2, 1)'],
        undoBudget: DEFAULT_UNDO_BUDGET,
        edit: (host) => host.invoke('updateCell', ['t', 1, 'v', 'x', null, 64 * MiB])
    },
    {
        // The request direction: the paste itself is over a frame.
        name: 'paste-of-ten-2mib-values-into-small-cells',
        engineHistory: true,
        paste: true,
        setup: ['CREATE TABLE t (v)', rows(10, "'small'")],
        undoBudget: RAISED_UNDO_BUDGET,
        edit: (host) => host.invoke('updateCellBatch', ['t',
            Array.from({ length: 10 }, (_, index) => ({ rowId: index + 1, column: 'v', value: String.fromCharCode(97 + index).repeat(2 * MiB) })),
            'Paste', EDIT_LIMIT])
    },
    {
        // 14 MiB of BLOB images: they crossed in pieces both ways; they stay
        // in the engine now, and every frame is small.
        name: 'delete-of-two-rows-holding-7mib-blobs',
        engineHistory: true,
        setup: ['CREATE TABLE t (v, w)', 'INSERT INTO t (rowid, v, w) VALUES (1, randomblob(7340032), 1), (2, randomblob(7340032), 2), (3, 3, 3)'],
        undoBudget: DEFAULT_UNDO_BUDGET,
        edit: (host) => host.invoke('deleteRows', ['t', [1, 2]])
    },
    {
        // An insert past the frame: its 13 MiB value and 1 MB key go out in
        // pieces. Its answer (the key and a handle) and its undo and redo
        // crossed in pieces too while they carried the row's image; the
        // image stays in the engine now.
        name: 'insert-of-a-row-past-the-frame',
        engineHistory: true,
        paste: true,
        setup: ['CREATE TABLE t (k TEXT PRIMARY KEY, v BLOB) WITHOUT ROWID'],
        undoBudget: DEFAULT_UNDO_BUDGET,
        edit: (host) => {
            const value = new Uint8Array(13 * MiB);
            for (let index = 0; index < value.length; index++) value[index] = (index * 31 + 7) & 0xff;
            return host.invoke('insertRow', ['t', { k: 'k'.repeat(1000000), v: value }, EDIT_LIMIT]);
        }
    },
    {
        // settings.json holds the limit as a quoted string: read as the default
        // (with a console notice), and every edit still works.
        name: 'undo-setting-written-as-a-string',
        inOneFrame: true,
        setup: ['CREATE TABLE t (v)', rows(2, "'a'")],
        undoBudget: '52428800',
        edit: (host) => host.invoke('updateCellBatch', ['t', [1, 2].map(rowId => ({ rowId, column: 'v', value: 'b' })), 'Edit 2 cells', EDIT_LIMIT])
    },
    {
        // Small on purpose: the byte-exact read-back of malformed TEXT in one frame.
        name: 'malformed-utf8-text-priors',
        inOneFrame: true,
        setup: ['CREATE TABLE t (v)', "INSERT INTO t (rowid, v) VALUES (1, CAST(X'80FF41' AS TEXT)), (2, 'héllo ✓')"],
        undoBudget: DEFAULT_UNDO_BUDGET,
        edit: (host) => host.invoke('updateCellBatch', ['t', [{ rowId: 1, column: 'v', value: 'x' }, { rowId: 2, column: 'v', value: 'y' }], 'Edit 2 cells', EDIT_LIMIT])
    },
    {
        // The same bytes past a frame: three 6 MiB TEXT cells that are not UTF-8.
        name: 'large-malformed-utf8-text-priors',
        engineHistory: true,
        setup: ['CREATE TABLE t (v)', rows(3, "CAST(X'80FF41' || randomblob(6291453) AS TEXT)")],
        undoBudget: RAISED_UNDO_BUDGET,
        edit: (host) => host.invoke('updateCellBatch', ['t',
            [1, 2, 3].map(rowId => ({ rowId, column: 'v', value: 'x' })), 'Edit 3 cells', EDIT_LIMIT])
    },
    {
        // Pieces that start with '~' at the cut, in both directions: the codec
        // escapes a leading '~' with one more, and the shell's gate counts the
        // piece as sent. The answer is pulled in such pieces, and the undo and
        // redo requests were pushed in them. (This was a cell edit, a delete,
        // then an insert of rows of '~' until their histories stayed in the
        // engine; their undo and redo carry only the handle now.) Four keys
        // moved to 4.5M '~' each: the request and the answer are pieces of
        // '~' both ways.
        name: 'keys-of-tildes-moved-undone-redone',
        setup: keyedTable(4),
        undoBudget: RAISED_UNDO_BUDGET,
        handleReplay: true,
        paste: true,
        edit: (host) => keysPastTheFrame(host, '~', 4500000)
    },
    {
        // The request direction alone: a paste of two 9M-character runs of '~'.
        name: 'paste-of-tildes',
        engineHistory: true,
        paste: true,
        setup: ['CREATE TABLE t (v)', rows(2, "'small'")],
        undoBudget: RAISED_UNDO_BUDGET,
        edit: (host) => host.invoke('updateCellBatch', ['t', [1, 2].map(rowId => ({ rowId, column: 'v', value: '~'.repeat(9000000) })), 'Paste', EDIT_LIMIT])
    },
    {
        // The commit's answer is lost once: the page asks again, and the
        // sidecar, which did commit, says so (a commit is idempotent by id).
        // A write whose answer is a transfer: keys moved past the frame.
        name: 'commit-answer-lost-once',
        setup: keyedTable(10, text(4 * MiB)),
        undoBudget: RAISED_UNDO_BUDGET,
        handleReplay: true,
        edit: (host) => keysPastTheFrame(host),
        intercept: (state) => async (json, forward) => {
            const content = JSON.parse(json).content;
            const reply = await forward();
            if (content.targetMethod === 'nativeTransfer' && content.payload?.[0] === 'commit' && !state.lost) {
                state.lost = true;
                throw new Error('lane: injected loss of the answer to the commit');
            }
            return reply;
        }
    },
    {
        // Both answers lost with the sidecar alive: the write's fate is
        // unknown, so the host closes the connection (the session rolls back)
        // and the file keeps its saved bytes.
        name: 'commit-answers-lost-twice',
        setup: keyedTable(10, text(4 * MiB)),
        undoBudget: RAISED_UNDO_BUDGET,
        unconfirmed: true,
        edit: (host) => keysPastTheFrame(host),
        intercept: () => async (json, forward) => {
            const content = JSON.parse(json).content;
            const reply = await forward();
            if (content.targetMethod === 'nativeTransfer' && content.payload?.[0] === 'commit') {
                throw new Error('lane: injected loss of the answer to the commit');
            }
            return reply;
        }
    },
    {
        // The request direction abandoned: the shell refuses the paste's second piece.
        name: 'abandoned-request-transfer',
        what: 'the shell refuses request piece 2',
        setup: ['CREATE TABLE t (v)', rows(10, "'small'")],
        undoBudget: RAISED_UNDO_BUDGET,
        abandoned: true,
        edit: (host) => host.invoke('updateCellBatch', ['t',
            Array.from({ length: 10 }, (_, index) => ({ rowId: index + 1, column: 'v', value: String.fromCharCode(97 + index).repeat(2 * MiB) })),
            'Paste', EDIT_LIMIT]),
        intercept: (state) => async (json, forward) => {
            const content = JSON.parse(json).content;
            if (content.targetMethod === 'nativeTransfer' && content.payload?.[0] === 'push' && content.payload?.[2] === 1) {
                state.injected = (state.injected ?? 0) + 1;
                throw new Error('lane: injected refusal of request piece 2');
            }
            return forward();
        }
    },
    // The shell abandons the method's own request after the sidecar ran it
    // (RPC_TIMEOUT, rejected as Tauri rejects a command: with the string).
    // The edit, or the undo, is in the session with no history to say so.
    // A cell edit's undo is its engine-history handle's (undoHistoryEntry).
    // One that leaves nothing unsaved also ends the session.
    ...[['edit', 'updateCellBatch'], ['undo', 'undoHistoryEntry'], ['undo', 'undoHistoryEntry', true]].map(([step, method, undoesAll = false]) => ({
        name: `${undoesAll ? 'last-' : ''}${step}-answer-lost-after-it-ran`,
        what: `the shell abandons ${method} after the sidecar ran it`,
        setup: ['CREATE TABLE t (v)', rows(10, "'small'")],
        undoBudget: DEFAULT_UNDO_BUDGET,
        unknown: step,
        undoesAll,
        edit: async (host, state) => {
            if (step === 'undo') {
                // Stays unsaved, and changes no value.
                if (!undoesAll) await host.invoke('updateCellBatch', ['t', [{ rowId: 1, column: 'v', value: 'small' }], 'Edit', EDIT_LIMIT]);
                await host.invoke('updateCellBatch', ['t', tenEdits(), 'Edit 10 cells', EDIT_LIMIT]);
                state.edited = await contents(host, 't');
            }
            state.armed = true;
            return step === 'undo'
                ? host.invoke('triggerUndo', [])
                : host.invoke('updateCellBatch', ['t', tenEdits(), 'Edit 10 cells', EDIT_LIMIT]);
        },
        intercept: (state) => async (json, forward) => {
            const content = JSON.parse(json).content;
            if (state.armed && content.targetMethod === method) {
                state.armed = false;
                state.injected = (state.injected ?? 0) + 1;
                await forward();
                throw 'ERR_NATIVE_RPC_TIMEOUT: the sidecar did not answer within 600s; the request was abandoned';
            }
            return forward();
        }
    })),
    ...[['refused', 'the shell refuses the pull of piece 2'], ['lost', 'the answer to the pull of piece 2 is lost']].map(([mode, what]) => ({
        name: `abandoned-transfer-${mode}`,
        what,
        setup: keyedTable(10, text(4 * MiB)),
        undoBudget: RAISED_UNDO_BUDGET,
        abandoned: true,
        nextRowId: keyOf('k5'),
        // An answer that is a transfer: keys moved past the frame.
        edit: (host) => keysPastTheFrame(host),
        intercept: (state) => async (json, forward) => {
            const content = JSON.parse(json).content;
            if (content.targetMethod === 'nativeTransfer' && content.payload?.[0] === 'pull' && content.payload?.[2] === 1) {
                state.injected = (state.injected ?? 0) + 1;
                if (mode === 'refused') throw new Error('lane: injected refusal of the pull of piece 2');
                await forward();
                throw new Error('lane: injected loss of the answer to the pull of piece 2');
            }
            return forward();
        }
    }))
];

/**
 * @param {string} binary
 * @param {string} scratch
 * @param {(ok: boolean, label: string, detail?: string) => void} note
 * @param {{ only?: (name: string) => boolean }} [options]
 * @returns {Promise<number>} checks run
 */
export async function runLargeValueCase(binary, scratch, note, options = {}) {
    let checks = 0;
    const check = (ok, label, detail) => { note(ok, label, detail); checks++; };
    const messageOf = (error) => String(error?.message ?? error).slice(0, 400);
    for (const scenario of SCENARIOS) {
        if (options.only && !options.only(scenario.name)) continue;
        const label = (step) => `sidecar/large-values/${scenario.name}/${step}`;
        const dbPath = path.join(scratch, `large-${scenario.name}.sqlite`);
        for (const suffix of ['', '-journal', '-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
        const seed = new DatabaseSync(dbPath);
        for (const sql of scenario.setup) seed.exec(sql);
        seed.close();

        const state = {};
        // What crossed in pieces, per phase: the shell stand-in already holds
        // every frame to the cap, so these say the transfer was what carried it.
        const pieces = { phase: 'open', counts: {} };
        const injected = scenario.intercept?.(state);
        const { bridge, sidecars, exits } = makeLaneBridge(binary, {
            maxUndoMemory: scenario.undoBudget,
            intercept: (json, forward) => {
                const content = JSON.parse(json).content;
                if (content.targetMethod === 'nativeTransfer') {
                    const counts = pieces.counts[pieces.phase] ??= { push: 0, pull: 0, commit: 0 };
                    counts[content.payload?.[0]] = (counts[content.payload?.[0]] ?? 0) + 1;
                }
                return injected ? injected(json, forward) : forward();
            }
        });
        const crossed = (phase, op) => pieces.counts[phase]?.[op] ?? 0;
        const host = createDesktopHost({ bridge, createWorker: scratchWorker });
        try {
            await host.start();
            host.setWebviewMethods({ refreshContent: async () => ({ success: true }) });
            await host.openFromShellPath(dbPath);
            const init = await host.invoke('initialize', []);
            check(init?.engine === 'native', label('opens-native'), JSON.stringify(init));

            const before = await contents(host, 't');
            pieces.phase = 'edit';
            const started = Date.now();
            const outcome = await scenario.edit(host, state).then(
                (value) => ({ ok: true, value }),
                (error) => ({ ok: false, error })
            );
            const elapsed = `${Date.now() - started} ms`;
            if (scenario.refused) {
                const needs = Number(scenario.refused.exec(outcome.ok ? '' : messageOf(outcome.error))?.[1]);
                check(!outcome.ok && needs > DEFAULT_UNDO_BUDGET && needs >= (scenario.needsAtLeast ?? 0),
                    label('refused-by-the-budget'), outcome.ok ? 'the edit was accepted' : messageOf(outcome.error));
                check(await contents(host, 't') === before, label('nothing-written'));
                continue;
            }
            if (scenario.unconfirmed) {
                check(!outcome.ok && /could not be confirmed/.test(messageOf(outcome.error)), label('edit-fails-as-unconfirmed'),
                    outcome.ok ? 'the edit was reported as done' : messageOf(outcome.error));
                for (let waited = 0; sidecars.size > 0 && waited < 10000; waited += 50) await new Promise(resolve => setTimeout(resolve, 50));
                const after = await host.invoke('initialize', []).catch(messageOf);
                check(typeof after?.reloadRequiredReason === 'string' && sidecars.size === 0, label('connection-closed'),
                    JSON.stringify({ after, sidecars: sidecars.size }));
                // Read the file once the closed sidecar's process has exited:
                // until then it may still hold the session it rolls back. The
                // write may have spilled pages to the file past the cache, so
                // the sidecar can leave a hot journal behind; the next open
                // rolls it back, as SQLite always does, and a read-only one
                // could not. Open as the next session would.
                await Promise.all(exits);
                const disk = new DatabaseSync(dbPath);
                const saved = disk.prepare('SELECT k, length(CAST(v AS BLOB)) AS l FROM t ORDER BY k').all();
                disk.close();
                check(saved.length === 10 && saved.every(row => row.l === 4 * MiB && /^k\d+$/.test(row.k)), label('file-keeps-its-saved-bytes'),
                    JSON.stringify(saved.map(row => [String(row.k).slice(0, 8), row.l])));
                continue;
            }
            if (scenario.unknown) {
                // The step ran in the session: the host must record it as a
                // change of unknown outcome, walled off from undo and redo,
                // and Save must keep what the session holds.
                const after = await contents(host, 't');
                if (scenario.undoesAll) {
                    check(state.injected === 1 && !outcome.ok && /is as it was last saved\. The undo history was cleared\.$/.test(messageOf(outcome.error)),
                        label('says-the-file-is-as-saved'), outcome.ok ? 'reported as done' : messageOf(outcome.error));
                    const steps = [await host.invoke('triggerUndo', []), await host.invoke('triggerRedo', [])];
                    check(after === before && host.hasUnsavedChanges() === false && steps.every(({ performed, reason }) => !performed && reason === 'empty'),
                        label('nothing-unsaved-and-no-history'), JSON.stringify(steps));
                    continue;
                }
                check(state.injected === 1 && !outcome.ok && outcome.error?.code === 'ERR_MUTATION_OUTCOME_UNKNOWN',
                    label('fails-as-unknown'), outcome.ok ? 'reported as done' : `${outcome.error?.code}: ${messageOf(outcome.error)}`);
                check(scenario.unknown === 'undo' ? after === before : after !== before, label('the-step-is-in-the-session'));
                const undo = await host.invoke('triggerUndo', []).then((value) => value, messageOf);
                const redo = await host.invoke('triggerRedo', []).then((value) => value, messageOf);
                check(undo?.performed === false && undo?.reason === 'barrier' && redo?.performed === false && redo?.reason === 'empty'
                    && await contents(host, 't') === after, label('history-walled-off'), JSON.stringify({ undo, redo }));
                check(host.hasUnsavedChanges() === true, label('marked-unsaved'));
                const saved = await host.saveToDisk().then((value) => value, messageOf);
                const disk = new DatabaseSync(dbPath, { readOnly: true });
                const values = disk.prepare('SELECT v FROM t ORDER BY rowid').all().map(row => row.v);
                disk.close();
                check(saved?.success !== false && values.length === 10
                    && values.every(value => value === (scenario.unknown === 'undo' ? 'small' : 'x')),
                    label('save-keeps-what-the-session-holds'), JSON.stringify({ saved, first: values[0] }));
                continue;
            }
            if (scenario.abandoned) {
                check(state.injected === 1, label('piece-2-was-attempted'), `${state.injected ?? 0} injected; ${scenario.what}`);
                check(!outcome.ok, label('edit-fails'), outcome.ok ? 'the edit was reported as done' : messageOf(outcome.error));
                check(await contents(host, 't') === before, label('edit-is-not-applied-in-the-session'));
                const next = await host.invoke('updateCell', ['t', scenario.nextRowId ?? 1, 'v', 'next', null, EDIT_LIMIT]).then(() => null, messageOf);
                const afterNext = await contents(host, 't');
                const undone = await host.invoke('triggerUndo', []).then((value) => value, messageOf);
                check(next === null && afterNext !== before && undone?.performed === true && await contents(host, 't') === before,
                    label('the-next-request-works'), JSON.stringify({ next, undone }));
                continue;
            }
            check(outcome.ok, label('edit'), outcome.ok ? elapsed : messageOf(outcome.error));
            if (!outcome.ok) continue;
            pieces.phase = 'check';
            const edited = await contents(host, 't');
            check(edited !== before, label('edit-changed-the-cells'));
            pieces.phase = 'undo';
            const undone = await host.invoke('triggerUndo', []).then((value) => value, messageOf);
            pieces.phase = 'check';
            check(undone?.performed === true && await contents(host, 't') === before, label('undo-restores-every-byte'),
                JSON.stringify(undone));
            pieces.phase = 'redo';
            const redone = await host.invoke('triggerRedo', []).then((value) => value, messageOf);
            pieces.phase = 'check';
            check(redone?.performed === true && await contents(host, 't') === edited, label('redo-reapplies-every-byte'),
                JSON.stringify(redone));
            const summary = JSON.stringify(pieces.counts);
            if (scenario.inOneFrame) {
                check(Object.keys(pieces.counts).every(phase => phase === 'open' || phase === 'check'),
                    label('crossed-in-single-frames'), summary);
            } else if (scenario.engineHistory) {
                // A cell edit's history stays in the engine: its answer is a
                // handle (nothing pulled or committed) and its undo and redo
                // send the handle's id (nothing pushed). Only a paste's
                // request, its new values, crosses in pieces. (The values
                // undo restores crossed both ways in pieces before.)
                const none = (phase) => ['push', 'pull', 'commit'].every(op => crossed(phase, op) === 0);
                check((scenario.paste ? crossed('edit', 'push') > 1 : crossed('edit', 'push') === 0)
                    && crossed('edit', 'pull') === 0 && crossed('edit', 'commit') === 0 && none('undo') && none('redo'),
                    label('history-stays-in-the-engine'), summary);
            } else if (scenario.handleReplay) {
                // The answer came in pieces and was committed; the undo and
                // redo send the handle in one frame each.
                const none = (phase) => ['push', 'pull', 'commit'].every(op => crossed(phase, op) === 0);
                check(crossed('edit', 'pull') > 1 && crossed('edit', 'commit') >= 1
                    && (scenario.paste ? crossed('edit', 'push') > 1 : true) && none('undo') && none('redo'),
                    label('crossed-in-pieces'), summary);
            } else {
                // The answer came in pieces and was committed; the undo and
                // redo requests carried the values back in pieces.
                check(crossed('edit', 'pull') > 1 && crossed('edit', 'commit') >= 1
                    && crossed('undo', 'push') > 1 && crossed('redo', 'push') > 1,
                    label('crossed-in-pieces'), summary);
            }
        } catch (error) {
            check(false, label('ran'), messageOf(error));
        } finally {
            for (const [dbId, sidecar] of [...sidecars]) {
                sidecars.delete(dbId);
                await sidecar.close();
            }
        }
    }
    return checks;
}
