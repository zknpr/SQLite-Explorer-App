import './vscode_mock_setup';

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import path from 'node:path';
import vm from 'node:vm';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';
// @ts-expect-error -- a plain ESM helper shared with the native lane.
import { TEXT_FIDELITY_SCHEMA, TWINS, runTextFidelity } from './helpers/text-fidelity-cases.mjs';

/**
 * Text keeps every character on its way in and out
 * (helpers/text-fidelity-cases.mjs), through the shipped worker
 * (viewer-dist/web/worker.js) on sql.js. The native lane runs the same cases
 * through the sidecar (scripts/lib/native-text-fidelity.mjs).
 */
const workerSource = readFileSync(path.resolve(process.cwd(), '../viewer-dist/web/worker.js'), 'utf8');
const wasmBinary = new Uint8Array(readFileSync(path.resolve(process.cwd(), 'vendor/sql.js/sql-wasm.wasm')));

async function workerInvoker() {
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
        const messageId = 'text_' + ++id;
        await self.onmessage({ data: { channel: 'rpc', content: { kind: 'invoke', messageId, targetMethod: method, payload } } });
        const index = responses.findIndex(message => message.content?.messageId === messageId);
        assert.notStrictEqual(index, -1, 'the worker did not answer ' + method);
        const [response] = responses.splice(index, 1);
        if (!response.content.success) throw new Error(method + ': ' + (response.content.errorMessage ?? JSON.stringify(response.content.error)));
        return response.content.data;
    };
    await invoke('initializeDatabase', 'text.db', { content: null, wasmBinary });
    return invoke;
}

describe('text keeps every character on its way in and out (WebAssembly)', () => {
    it('by each way the page writes, undoes and reads', async () => {
        const invoke = await workerInvoker();
        await invoke('runQuery', TEXT_FIDELITY_SCHEMA);
        const wrong: Record<string, unknown> = {};
        let checks = 0;
        await runTextFidelity(invoke, (name: string, got: unknown, want: unknown) => {
            checks++;
            const [a, b] = [JSON.stringify(got), JSON.stringify(want)];
            if (a !== b) wrong[name] = { got: a, want: b };
        }, (text: string) => text.replace(/^\ufeff/, ''), TWINS.filter((name: string) => !name.startsWith('\ufeff')));
        assert.deepStrictEqual(wrong, {});
        assert.ok(checks > 35, String(checks));
    });
});
