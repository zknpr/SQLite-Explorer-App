/**
 * The native lane's ceiling for an answer that waited once for another
 * program's lock (scripts/lib/native-sidecar-lane.mjs singleWaitCeiling).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const lanePath = '../../scripts/lib/native-sidecar-lane.mjs';

test('the ceiling admits one lock wait and refuses two, on an idle machine and on a slow one', async () => {
    const { singleWaitCeiling } = await import(lanePath) as { singleWaitCeiling(oneWaitMs: number): number };
    // One wait as the lane measured it, answers that waited once, and one that waits twice.
    for (const [machine, oneWaitMs, answers] of [
        ['GitHub macOS runner', 1117, [1737, 1686]],
        ['idle Mac', 690, [687, 700, 706]]
    ] as const) {
        const ceiling = singleWaitCeiling(oneWaitMs);
        for (const ms of answers) assert.ok(ms < ceiling, `${machine}: ${ms} ms is one wait, ceiling ${ceiling}`);
        assert.ok(2 * oneWaitMs > ceiling, `${machine}: ${2 * oneWaitMs} ms is two waits, ceiling ${ceiling}`);
    }
});
