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
import { JSON_SHADOW_BASE, JSON_SHADOW_CASES, runJsonShadowCase } from './helpers/history-json-shadow-cases.mjs';

/**
 * Engine history in a file that names its own objects json_each and jsonb_each
 * (helpers/history-json-shadow-cases.mjs), through the shipped worker
 * (viewer-dist/web/worker.js) on sql.js. The native lane runs the same cases
 * through the sidecar (scripts/lib/native-history-json-shadow.mjs).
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
        const messageId = 'json_shadow_' + ++id;
        await self.onmessage({ data: { channel: 'rpc', content: { kind: 'invoke', messageId, targetMethod: method, payload } } });
        const index = responses.findIndex(message => message.content?.messageId === messageId);
        assert.notStrictEqual(index, -1, 'the worker did not answer ' + method);
        const [response] = responses.splice(index, 1);
        if (!response.content.success) throw new Error(response.content.errorMessage ?? JSON.stringify(response.content.error));
        return response.content.data;
    };
    await invoke('initializeDatabase', 'json-shadow.db', { content, wasmBinary });
    return invoke;
}

describe('engine history beside objects named json_each and jsonb_each (WebAssembly)', () => {
    for (const kase of JSON_SHADOW_CASES as any[]) {
        it(kase.name, async () => {
            const invoke = await workerInvoker(await seeded(kase.shadow + ' ' + JSON_SHADOW_BASE));
            await runJsonShadowCase(invoke, kase, { encodeCellEdits, encodeRowIds, encodePrimaryKeyRecordId });
        });
    }
});
