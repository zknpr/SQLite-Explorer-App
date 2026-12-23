import './vscode_mock_setup';

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import path from 'node:path';
import vm from 'node:vm';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';
import { encodeCellEdits, encodeRowIds } from '../../src/core/history-codec';
import { encodePrimaryKeyRecordId } from '../../src/core/row-identity';
// @ts-expect-error -- a plain ESM helper shared with the native lane.
import { KEY_TWIN_CASES, runKeyTwinCase } from './helpers/key-twin-cases.mjs';

/**
 * Primary-key writes on WITHOUT ROWID tables whose key b-tree a crafted file
 * left out of order (helpers/key-twin-cases.mjs), through the shipped worker
 * (viewer-dist/web/worker.js) on sql.js. The native lane runs the same cases
 * through the sidecar (scripts/lib/native-key-twins.mjs).
 */
const workerSource = readFileSync(path.resolve(process.cwd(), '../viewer-dist/web/worker.js'), 'utf8');
const wasmBinary = new Uint8Array(readFileSync(path.resolve(process.cwd(), 'vendor/sql.js/sql-wasm.wasm')));

async function seeded(schema: string): Promise<Uint8Array> {
    const SQL = await initSqlJs({ wasmBinary: wasmBinary.slice().buffer });
    const db = new SQL.Database();
    db.exec(schema);
    const content = db.export();
    db.close();
    return content;
}

async function workerInvoker(content: Uint8Array) {
    const responses: any[] = [];
    const self: any = { initSqlJs, postMessage(message: unknown) { responses.push(message); } };
    const context = vm.createContext({
        self, importScripts() {}, console: { log() {}, info() {}, warn() {}, error() {} },
        Uint8Array, Int32Array, ArrayBuffer, SharedArrayBuffer, Atomics, DataView, crypto: webcrypto,
        TextEncoder, TextDecoder, Date, performance, setTimeout, clearTimeout
    });
    new vm.Script(workerSource, { filename: 'worker.js' }).runInContext(context);
    let id = 0;
    const invoke = async (method: string, ...payload: unknown[]) => {
        const messageId = 'key_twin_' + ++id;
        await self.onmessage({ data: { channel: 'rpc', content: { kind: 'invoke', messageId, targetMethod: method, payload } } });
        const index = responses.findIndex(message => message.content?.messageId === messageId);
        assert.notStrictEqual(index, -1, 'the worker did not answer ' + method);
        const [response] = responses.splice(index, 1);
        if (!response.content.success) throw new Error(response.content.errorMessage ?? JSON.stringify(response.content.error));
        return response.content.data;
    };
    await invoke('initializeDatabase', 'key-twins.db', { content, wasmBinary });
    return invoke;
}

describe('primary-key writes on a key b-tree out of order (WebAssembly)', () => {
    for (const kase of (KEY_TWIN_CASES as any[]).filter(kase => !kase.outside)) {
        it(kase.name, async () => {
            const invoke = await workerInvoker(await seeded(kase.schema));
            await runKeyTwinCase(invoke, kase, { encodeCellEdits, encodeRowIds, encodePrimaryKeyRecordId });
        });
    }
});

// The same cases with the page's word before every write by key (worker.js
// startKeyOrderRead): the write joins the read it started, stepped in slices,
// and ends exactly as without it.
describe('primary-key writes on a key b-tree out of order, each told ahead (WebAssembly)', () => {
    for (const kase of (KEY_TWIN_CASES as any[]).filter(kase => !kase.outside)) {
        it(kase.name, async () => {
            const invoke = await workerInvoker(await seeded(kase.schema));
            await runKeyTwinCase(invoke, kase, { encodeCellEdits, encodeRowIds, encodePrimaryKeyRecordId, intent: true });
        });
    }
});
