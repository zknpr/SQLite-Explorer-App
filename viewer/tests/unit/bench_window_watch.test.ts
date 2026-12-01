import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
// @ts-expect-error -- a plain ESM module of the bench, run by node directly.
import { PORT_CEILING, PORT_SLACK, PORTS_PER_APP_PROCESS, startWindowWatch, watchWindowServer } from '../../scripts/bench/window-watch.mjs';

// A stand-in for `winid --serve` (scripts/qa/winid.swift) that speaks its
// lines, so the watch is tested where winid cannot run (Linux, Windows):
// "all" and "pid 7" get their lines, any other pid none, each then "--end";
// "pid 666" gets "--error" first; "pid 999" ends the process.
const STAND_IN = [
  "const rl = require('node:readline').createInterface({ input: process.stdin });",
  "rl.on('line', (q) => {",
  "  if (q === 'pid 999') process.exit(3);",
  "  if (q === 'all') process.stdout.write('1 0 0 10 10 A layer=0 pid=7\\n2 0 0 10 10 B layer=0 pid=9\\n');",
  "  else if (q === 'pid 7') process.stdout.write('1 0 0 10 10 A layer=0\\n');",
  "  else if (q === 'pid 666') process.stdout.write('--error no list\\n');",
  "  process.stdout.write('--end\\n');",
  "});"
].join('\n');

type Watch = { windowsOf(pid: number): Promise<string>; all(): Promise<string[]>; close(): void };
type Reading = { pid: number; ports: number } | null | undefined;

function withStandIn(body: (watch: Watch) => Promise<void>) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'window-watch-'));
    const script = path.join(dir, 'stand-in.cjs');
    fs.writeFileSync(script, STAND_IN);
    const watch: Watch = startWindowWatch(process.execPath, [script]);
    try {
      await body(watch);
    } finally {
      watch.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('one watch answers many queries in order, each with its own lines', withStandIn(async (watch: Watch) => {
  const answers = await Promise.all(Array.from({ length: 30 }, (_, i) => (i % 3 === 0 ? watch.all() : watch.windowsOf(i % 3 === 1 ? 7 : 8))));
  answers.forEach((answer: string | string[], i: number) => {
    if (i % 3 === 0) assert.deepEqual(answer, ['1 0 0 10 10 A layer=0 pid=7', '2 0 0 10 10 B layer=0 pid=9']);
    else assert.equal(answer, i % 3 === 1 ? '1 0 0 10 10 A layer=0' : '');
  });
}));

test('an --error answer fails its query only; a watch that ends fails every query after it', withStandIn(async (watch: Watch) => {
  await assert.rejects(watch.windowsOf(666), /winid --serve: no list/);
  assert.equal(await watch.windowsOf(7), '1 0 0 10 10 A layer=0');
  await assert.rejects(watch.windowsOf(999), /winid --serve ended \(exit 3\)/);
  await assert.rejects(watch.windowsOf(7), /winid --serve ended/);
}));

test('the WindowServer guard stops a run that climbs or passes its ceiling, and counts again after a restart', () => {
  const readings: Reading[] = [];
  const read = () => readings.shift();
  readings.push({ pid: 1, ports: 5000 }, { pid: 1, ports: 5000 });
  const guard = watchWindowServer(read);
  readings.push({ pid: 1, ports: 5000 + PORT_SLACK + PORTS_PER_APP_PROCESS * 3 });
  guard.check(3);
  readings.push({ pid: 1, ports: 5000 + PORT_SLACK + PORTS_PER_APP_PROCESS * 3 + 1 });
  assert.throws(() => guard.check(3), /gained \d+ Mach ports during this run/);
  // A restarted WindowServer (another pid) is the new start.
  readings.push({ pid: 2, ports: 4000 });
  guard.check(10);
  readings.push({ pid: 2, ports: 4000 + PORT_SLACK + PORTS_PER_APP_PROCESS });
  guard.check(11);
  readings.push({ pid: 2, ports: PORT_CEILING + 1 });
  assert.throws(() => guard.check(12), /holds \d+ Mach ports \(ceiling/);
  readings.push(null);
  assert.throws(() => guard.check(12), /cannot read WindowServer/);
  assert.throws(() => watchWindowServer(() => null), /will not run unguarded/);
  readings.push({ pid: 3, ports: PORT_CEILING + 1 }, { pid: 3, ports: PORT_CEILING + 1 });
  assert.throws(() => watchWindowServer(read), /ceiling/);
});
