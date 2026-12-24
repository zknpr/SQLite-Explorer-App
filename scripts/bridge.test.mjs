import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../src-tauri/bridge.js', import.meta.url), 'utf8');

function bridge(platform = 'Win32', failure) {
  const handlers = new Map(), calls = [], errors = [];
  const window = {
    __TAURI__: { core: { invoke: async (command, args) => {
      calls.push({ command, ...args });
      if (failure) throw failure;
    } } },
    addEventListener: (name, handler) => handlers.set(name, handler)
  };
  runInNewContext(source, { window, navigator: { platform }, console: { error: (...args) => errors.push(args) } });
  const press = (overrides = {}) => {
    const event = {
      key: '+', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false,
      defaultPrevented: false, isComposing: false,
      preventDefault() { this.defaultPrevented = true; },
      stopImmediatePropagation() { this.stopped = true; },
      ...overrides
    };
    handlers.get('keydown')?.(event);
    return event;
  };
  return { calls, errors, press };
}

test('Windows and Linux zoom follow layout-resolved characters, including editor focus', () => {
  for (const platform of ['Win32', 'Linux x86_64']) {
    const b = bridge(platform);
    for (const key of ['+', '=', '-', '0']) {
      const e = b.press({ key, target: { tagName: 'TEXTAREA' } });
      assert.equal(e.defaultPrevented, true);
      assert.equal(e.stopped, true);
    }
    assert.deepEqual(b.calls, [1, 1, -1, 0].map(direction => ({ command: 'adjust_zoom', direction })));
  }
});

test('US shifted plus and Italian unshifted plus each request one zoom step', () => {
  const b = bridge();
  b.press({ key: '+', code: 'Equal', shiftKey: true });
  b.press({ key: '+', code: 'BracketRight', shiftKey: false });
  assert.deepEqual(b.calls.map(x => x.direction), [1, 1]);
});

test('typing, AltGr, composition and existing SQL shortcuts are not intercepted', () => {
  const b = bridge();
  for (const event of [
    { ctrlKey: false }, { altKey: true }, { metaKey: true },
    { isComposing: true }, { defaultPrevented: true },
    { key: 'k', shiftKey: true }, { key: 's' }
  ]) assert.equal(b.press(event).stopped, undefined);
  assert.equal(b.calls.length, 0);
});

test('macOS retains its native shortcut handler', () => {
  const b = bridge('MacIntel');
  b.press({ ctrlKey: false, metaKey: true });
  b.press();
  assert.equal(b.calls.length, 0);
});

test('zoom command failures are reported', async () => {
  const failure = new Error('zoom unavailable');
  const b = bridge('Win32', failure);
  b.press();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(b.errors.length, 1);
  assert.equal(b.errors[0][1], failure);
});

test('viewer readiness waits for native event subscriptions to finish', async () => {
  const pending = [], calls = [];
  const window = {
    __TAURI__: {
      core: { invoke: async command => calls.push(command) },
      webviewWindow: { getCurrentWebviewWindow: () => ({
        listen: name => new Promise(resolve => pending.push({ name, resolve }))
      }) }
    },
    addEventListener() {}
  };
  runInNewContext(source, { window, navigator: { platform: 'Win32' }, console });
  window.__SQLITE_DESKTOP__.onOpenFile(() => {});
  window.__SQLITE_DESKTOP__.onDragDropPaths(() => {});
  const ready = window.__SQLITE_DESKTOP__.viewerReady();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [], 'queued startup paths must not be flushed yet');
  pending[0].resolve(() => {});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [], 'the drop subscription is still pending');
  pending[1].resolve(() => {});
  await ready;
  assert.deepEqual(calls, ['viewer_ready']);
});

test('whether files wait is asked at once, without waiting for the subscriptions', async () => {
  const calls = [];
  const window = {
    __TAURI__: {
      core: { invoke: async (...args) => { calls.push(args); return true; } },
      webviewWindow: { getCurrentWebviewWindow: () => ({ listen: () => new Promise(() => {}) }) }
    },
    addEventListener() {}
  };
  runInNewContext(source, { window, navigator: { platform: 'Win32' }, console });
  window.__SQLITE_DESKTOP__.onOpenFile(() => {});
  assert.equal(await window.__SQLITE_DESKTOP__.opensWaiting(), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'opens_waiting');
  assert.equal(calls[0][1], undefined, 'nothing from the page goes with it');
});

test('a failed native subscription refuses readiness and reports the failure', async () => {
  const failure = new Error('listener registration failed'), calls = [];
  const window = {
    __TAURI__: {
      core: { invoke: async command => calls.push(command) },
      webviewWindow: { getCurrentWebviewWindow: () => ({ listen: async () => { throw failure; } }) }
    },
    addEventListener() {}
  };
  runInNewContext(source, { window, navigator: { platform: 'Win32' }, console });
  window.__SQLITE_DESKTOP__.onOpenFile(() => {});
  await assert.rejects(window.__SQLITE_DESKTOP__.viewerReady(), error => error === failure);
  assert.deepEqual(calls, []);
});

test('nativeRpc hands back the answer native_rpc sends as bytes, as its text', async () => {
  const answer = '{"channel":"rpc","content":{"kind":"response","messageId":"rpc_1","success":true,"data":["é漢😀","\\u0001"]}}';
  for (const shape of [(bytes) => bytes.buffer, (bytes) => Array.from(bytes)]) {
    const calls = [];
    const window = { __TAURI__: { core: { invoke: async (command, args) => {
      calls.push({ command, ...args });
      return shape(new TextEncoder().encode(answer));
    } } }, addEventListener() {} };
    runInNewContext(source, { window, navigator: { platform: 'MacIntel' }, TextDecoder, Uint8Array, ArrayBuffer, console });
    assert.equal(await window.__SQLITE_DESKTOP__.nativeRpc('db-1', '{"x":1}'), answer);
    assert.deepEqual(calls, [{ command: 'native_rpc', dbId: 'db-1', envelope: '{"x":1}' }]);
  }
});

test('copyTicket and writeCopy are offered on every platform', () => {
  for (const [platform, offered] of [['MacIntel', true], ['Linux x86_64', true], ['Linux aarch64', true], ['Win32', true]]) {
    const window = { __TAURI__: { core: { invoke: async () => assert.fail('no call') } }, addEventListener() {} };
    runInNewContext(source, { window, navigator: { platform }, console });
    assert.equal(typeof window.__SQLITE_DESKTOP__.copyTicket === 'function', offered, platform);
    assert.equal(typeof window.__SQLITE_DESKTOP__.writeCopy === 'function', offered, platform);
  }
});

test('copyTicket asks the shell with nothing, at once, and resolves only a positive whole number', async () => {
  for (const [answer, expected] of [[7, 7], [1, 1], [null, null], [0, null], [-3, null], [1.5, null], ['7', null], [Number.MAX_SAFE_INTEGER + 2, null], [undefined, null]]) {
    const calls = [];
    const window = { __TAURI__: { core: { invoke: async (...args) => { calls.push(args); return answer; } } }, addEventListener() {} };
    runInNewContext(source, { window, navigator: { platform: 'MacIntel' }, console });
    const ticket = window.__SQLITE_DESKTOP__.copyTicket();
    assert.deepEqual(calls, [['copy_ticket']], 'sent before the call returns, with no arguments');
    assert.equal(await ticket, expected, String(answer));
  }
});

test('writeCopy hands the shell the copy body as the request body, the ticket in its header, and resolves true only for true', async () => {
  for (const [answer, expected] of [[true, true], [false, false], ['true', false], [1, false], [null, false], [undefined, false]]) {
    const calls = [];
    const window = { __TAURI__: { core: { invoke: async (...args) => { calls.push(args); return answer; } } }, addEventListener() {} };
    runInNewContext(source, { window, navigator: { platform: 'MacIntel' }, console });
    const body = new Uint8Array([0x53, 0x58, 0x43, 0x50, 1, 0, 0, 0]);
    assert.equal(await window.__SQLITE_DESKTOP__.writeCopy(body, 41), expected, String(answer));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].length, 3);
    assert.equal(calls[0][0], 'write_copy');
    assert.equal(calls[0][1], body, 'the bytes as they are, not copied or wrapped');
    assert.equal(JSON.stringify(calls[0][2]), JSON.stringify({ headers: { 'x-copy-ticket': '41' } }), 'the ticket, and nothing else');
  }
});

test('a copy the shell refuses rejects writeCopy with its sentence', async () => {
  const refusal = 'ERR_COPY_REFUSED: the copy was not written: its window does not have focus';
  const window = { __TAURI__: { core: { invoke: async () => { throw refusal; } } }, addEventListener() {} };
  runInNewContext(source, { window, navigator: { platform: 'MacIntel' }, console });
  await assert.rejects(window.__SQLITE_DESKTOP__.writeCopy(new Uint8Array(1)), error => error === refusal);
});
