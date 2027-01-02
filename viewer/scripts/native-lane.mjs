/**
 * Real-binary lane for the native engine: `npm run native-lane`.
 *
 * Deliberately OUTSIDE `npm test`. It runs two phases against the ACTUAL
 * sha-pinned fork binary from `natives/`:
 *
 *   1. ENGINE — loads `core/native/sqljs-shim.js` over real `tjs:sqlite`, runs
 *      the shared fixture matrix (`scripts/lib/native-lane-fixtures.mjs`), and
 *      diffs the result against the real vendored sql.js running here in node.
 *      The unit suite runs the same shim over a node:sqlite stand-in, so fork
 *      API drift fails at gate time rather than at runtime in the sidecar.
 *   2. TRANSPORT — drives `core/native/stdio-transport.js` inside the binary
 *      over real pipes (`scripts/lib/native-frame-lane.mjs`): drip-feed,
 *      coalesced writes, split headers, 256 KiB, the 16 MiB drain, and EOF.
 *   3. SIDECAR — drives the built `viewer-dist/native/native-worker-desktop.js`,
 *      as the shell runs it: through `native-worker-loader.js` and its bytecode
 *      image (`scripts/lib/native-image-lane.mjs` holds the image to the bundle
 *      and each refusal to its one-line fallback),
 *      end-to-end (`scripts/lib/native-sidecar-lane.mjs`): freshness, real
 *      initializeDatabase/fetchSchema/runConsole envelopes, path binding,
 *      int64/blob tags through real RPCs, oversize in-band answers, the
 *      query deadline, and the ppid watchdog.
 *   4. LOCKSTEP — the desktop's WebAssembly worker and the sidecar run the
 *      same worker calls on the same fixture and must store the same storage
 *      classes (`scripts/lib/native-storage-lockstep.mjs`).
 *   5. HISTORY — the engine-side history oracle
 *      (`scripts/lib/native-history-oracle.mjs`), the ordered write's units
 *      (`scripts/lib/native-history-write-order.mjs`) and the history's lifetime
 *      through Save, ROLLBACK, reopen, temp_store and dropHistoryEntries
 *      (`scripts/lib/native-history-lifetime.mjs`).
 *   6. JSON SHADOW — engine history in a file with its own json_each and
 *      jsonb_each (`scripts/lib/native-history-json-shadow.mjs`).
 *   7. IMPORT — an import written by one statement stores, answers, refuses and
 *      undoes what the same rows do a row at a time
 *      (`scripts/lib/native-import-set-based.mjs`).
 *   8. KEY ORDER — writes, replays and cell reads by key on WITHOUT ROWID
 *      tables whose key b-tree a crafted file left out of order
 *      (`scripts/lib/native-key-twins.mjs`).
 *   9. TABLE READS — the grid's sorted pages, page by page
 *      (`scripts/lib/native-table-reads.mjs`).
 *
 * Exits non-zero on any fixture mismatch, errno mismatch, fork-only check, or
 * transport/sidecar check failure.
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import initSqlJs from '../vendor/sql.js/sql-wasm.js';
import { runFixtures, normalize } from './lib/native-lane-fixtures.mjs';
import { runFrameLane } from './lib/native-frame-lane.mjs';
import { runSidecarLane } from './lib/native-sidecar-lane.mjs';
import { runMethodSweep } from './lib/native-method-sweep.mjs';
import { runTextFidelityCases } from './lib/native-text-fidelity.mjs';
import { runStorageLockstepCase } from './lib/native-storage-lockstep.mjs';
import { runHistoryOracleCase } from './lib/native-history-oracle.mjs';
import { runHistoryWriteOrderCase } from './lib/native-history-write-order.mjs';
import { runHistoryLifetimeCase } from './lib/native-history-lifetime.mjs';
import { runHistoryZeroSignCase } from './lib/native-history-zero-sign.mjs';
import { runImportSetBasedCases } from './lib/native-import-set-based.mjs';
import { runKeyTwinCases } from './lib/native-key-twins.mjs';
import { runHistoryJsonShadowCases } from './lib/native-history-json-shadow.mjs';
import { runTableReadCases } from './lib/native-table-reads.mjs';
import { runChangedCellCases } from './lib/native-changed-cell.mjs';
import { runRefusedChangeCases } from './lib/native-refused-change.mjs';
import { runIdleLockCases } from './lib/native-idle-lock.mjs';
import { runLostSessionCases } from './lib/native-lost-session.mjs';
import { runFileAwayCases } from './lib/native-file-away.mjs';
import { runKeptChangesCases } from './lib/native-kept-changes.mjs';
import { runHostRandomCases } from './lib/native-host-random.mjs';
import { IMAGE_ONLY_SWITCH } from './lib/native-image.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Every sidecar this lane starts inherits the loader's image-only switch, so a
// sidecar whose bytecode image is refused exits instead of running the bundle:
// the lane passes on the image or not at all. The image cases unset it to run
// the shell's mode (native-image-lane.mjs); the shell never sets it.
process.env[IMAGE_ONLY_SWITCH] = '1';

/** Mirrors getNativeBinaryPath() in src/nativeWorker.ts. */
function resolveBinary() {
    const platformDir = {
        linux: process.arch === 'arm64' ? 'aarch64-linux-gnu' : 'x86_64-linux-gnu',
        darwin: process.arch === 'arm64' ? 'aarch64-macos' : 'x86_64-macos',
        win32: 'x86_64-windows'
    }[process.platform];
    if (!platformDir) throw new Error(`unsupported platform: ${process.platform}`);
    return path.join(REPO_ROOT, 'natives', platformDir, process.platform === 'win32' ? 'tjs.exe' : 'tjs');
}

function runHarness(binary, harness, scratch) {
    return new Promise((resolve, reject) => {
        const child = spawn(binary, ['run', harness, scratch], { stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
}

/** Expected outcomes for the fork-only checks, which have no sql.js counterpart. */
const FORK_ONLY_EXPECTATIONS = {
    'native/open-by-path': [{ columns: ['c'], values: [[3]] }],
    'native/readonly-blocks-writes': { blocked: true, errno: 8 },
    'native/readonly-query-only-armed': [{ columns: ['query_only'], values: [[1]] }],
    'native/readonly-zero-row-columns': { columns: ['alpha', 'beta'], queryOnly: 1 },
    'native/readonly-columns-inside-transaction': { columns: ['alpha'], queryOnly: 1 },
    'native/readonly-parameterised-zero-row-columns': {
        columns: ['alpha', 'beta'],
        queryOnly: 1
    },
    'native/probe-leaves-no-temp-view': [{ columns: ['c'], values: [[0]] }],
    'native/metadata-never-mutates': {
        insertColumns: [],
        insertRow: [],
        ddlColumns: [],
        inserted: [{ columns: ['c'], values: [[0]] }],
        created: [{ columns: ['c'], values: [[0]] }]
    },
    'native/duplicate-columns-repaired': { columns: ['x', 'x:1'], rows: [[1, 2]] },
    // Re-read through a column-list CTE with the bound values: both columns,
    // both values (the collapsed ['x'] / [[2]] before).
    'native/parameterised-duplicate-names-keep-bound-values': {
        before: ['x', 'x:1'],
        after: ['x', 'x:1'],
        rows: [[1, 2]]
    },
    'native/negative-zero-binds-as-real': { storageClass: 'real', signKept: true },
    'native/bigint-binds-as-integer': {
        values: ['integer', '0', 'integer', '5', 'integer', '-1', 'integer', '2147483647',
            'integer', '-2147483648', 'integer', '2147483648', 'integer', '-2147483649',
            'integer', '9223372036854775807', 'integer', '-9223372036854775808'],
        outsideInt64: 'refused'
    },
    'native/export-sync-refused': { refused: true, mentionsExportAsync: true },
    'native/export-async-roundtrip': {
        header: 'SQLite format 3',
        rows: [{ columns: ['c'], values: [[3]] }]
    },
    'native/content-mode-rejected': null,
    'native/in-transaction': { before: false, during: true, after: false },
    // The console's thread-pool path answers as step() does (20 cases).
    'native/materialize-async-matches-step': { cases: 20, mismatches: [] },
    // The bundled runtime now raises SQLite's own message (sqlite3_errmsg), so
    // core/native/sqlite-errors.js passes each one through untouched: it only
    // extends a message that is still the bare sqlite3_errstr text for its
    // code. errno must survive either way. The two false-positive traps stay:
    // neither a string literal nor a CTE nor a system table is accused.
    'native/error-message-recovery': {
        missingTable: { message: 'no such table: absent_table', errno: 1 },
        missingColumn: { message: 'no such column: absent_column', errno: 1 },
        constraint: { message: 'NOT NULL constraint failed: u.b', errno: 19 },
        literalNotBlamed: { message: 'no such column: nope', errno: 1 },
        cteNotBlamed: { message: 'no such column: nope', errno: 1 },
        systemTableNotBlamed: { message: 'no such column: nope', errno: 1 },
        // The view itself is never accused (it is in the catalog); SQLite
        // names the table its stored body lost.
        brokenViewNotBlamed: { message: 'no such table: main.t', errno: 1 }
    }
};

// Canonical, as every path the shell hands a sidecar is (native.rs open_inner):
// macOS's temporary folder is under /var, a link to /private/var.
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'native-lane-')));
let failures = 0;
let frameChecks = 0;
let sidecarChecks = 0;
let sweepChecks = 0;
let textChecks = 0;
let lockstepChecks = 0;
let oracleChecks = 0;
let writeOrderChecks = 0;
let lifetimeChecks = 0;
let zeroSignChecks = 0;
let keyTwinChecks = 0;
let jsonShadowChecks = 0;
let importChecks = 0;
let tableReadChecks = 0;
let changedCellChecks = 0;
let refusedChangeChecks = 0;
let idleLockChecks = 0;
let lostSessionChecks = 0;
let keptChangesChecks = 0;
let hostRandomChecks = 0;
let fileAwayChecks = 0;
const note = (ok, label, detail) => {
    if (!ok) failures += 1;
    console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}${detail ? ` -- ${detail}` : ''}`);
};

try {
    const binary = resolveBinary();
    const harness = path.join(REPO_ROOT, 'scripts', 'lib', 'native-lane-harness.mjs');
    console.log(`binary : ${binary}`);
    console.log(`harness: ${harness}\n`);

    const result = await runHarness(binary, harness, scratch);
    if (result.stderr.trim()) console.log(`[harness stderr]\n${result.stderr.trim()}\n`);
    if (result.code !== 0) {
        console.log(`harness exited ${result.code}`);
        console.log(result.stdout.trim().slice(0, 4000));
        process.exitCode = 1;
    } else {
        const native = JSON.parse(result.stdout);
        console.log(`engine : tjs ${native.engine.tjs}, sqlite ${native.engine.sqlite}\n`);

        const SQL = await initSqlJs();
        const reference = runFixtures(() => new SQL.Database());
        const referenceByName = new Map(reference.map((entry) => [entry.name, entry.outcome]));

        console.log('-- shared fixture matrix (real tjs shim vs real sql.js) --');
        for (const { name, outcome } of native.fixtures) {
            const expected = referenceByName.get(name);
            const actualText = JSON.stringify(outcome);
            const expectedText = JSON.stringify(expected);
            note(actualText === expectedText, name,
                actualText === expectedText ? '' : `sql.js ${expectedText} != tjs ${actualText}`);
        }

        console.log('\n-- errno classification (fork-only: sql.js exposes no result code) --');
        for (const check of native.errnoChecks) {
            note(check.ok, check.name, check.ok ? '' : `expected ${check.expected}, got ${check.actual}`);
        }

        console.log('\n-- fork-only behaviour --');
        for (const { name, outcome } of native.forkOnly) {
            const expected = FORK_ONLY_EXPECTATIONS[name];
            if (expected === null) {
                note(outcome.threw === true, name, outcome.threw ? '' : `expected a rejection, got ${JSON.stringify(outcome)}`);
                continue;
            }
            const expectedText = JSON.stringify(normalize(expected));
            const actualText = JSON.stringify(outcome.ok);
            note(actualText === expectedText, name,
                actualText === expectedText ? '' : `expected ${expectedText}, got ${JSON.stringify(outcome)}`);
        }

        console.log('\n-- stdio transport through the real binary (real pipes) --');
        frameChecks = await runFrameLane({ binary, scratch, note });

        console.log('\n-- sidecar end-to-end (committed bundle, real binary, real pipes) --');
        sidecarChecks = await runSidecarLane({ binary, scratch, note });

        console.log('\n-- per-method sweep (every dispatch-table method, happy + failure) --');
        sweepChecks = await runMethodSweep({ binary, scratch, note });

        console.log('\n-- text keeps every character on its way in and out --');
        textChecks = await runTextFidelityCases({ binary, scratch, note });

        console.log('\n-- WebAssembly and native store the same classes for the same calls --');
        lockstepChecks = await runStorageLockstepCase({ binary, scratch, note });

        console.log('\n-- engine-side history oracle (the 479c706 traces, through the sidecar) --');
        oracleChecks = await runHistoryOracleCase({ binary, scratch, note });

        console.log('\n-- engine-side history: the ordered write, write by write --');
        writeOrderChecks = await runHistoryWriteOrderCase({ binary, scratch, note });

        console.log('\n-- engine-side history lifetime (Save, ROLLBACK, reopen, temp_store, drop, OR ABORT) --');
        lifetimeChecks = await runHistoryLifetimeCase({ binary, scratch, note });

        console.log('\n-- engine-side history: row undo over a REAL zero whose sign changed --');
        zeroSignChecks = await runHistoryZeroSignCase({ binary, scratch, note });

        console.log('\n-- engine-side history beside a file\'s own json_each and jsonb_each --');
        jsonShadowChecks = await runHistoryJsonShadowCases({ binary, scratch, note });

        console.log('\n-- an import as one statement stores what a row at a time stores --');
        importChecks = await runImportSetBasedCases({ binary, scratch, note });

        console.log('\n-- writes by key on a WITHOUT ROWID key b-tree out of order --');
        keyTwinChecks = await runKeyTwinCases({ binary, scratch, note });

        console.log('\n-- the grid\'s table reads, page by page --');
        tableReadChecks = await runTableReadCases({ binary, scratch, note });

        console.log('\n-- an edit of a cell another program changed while its page was on screen --');
        changedCellChecks = await runChangedCellCases({ binary, scratch, note });
        refusedChangeChecks = await runRefusedChangeCases({ binary, scratch, note });
        idleLockChecks = await runIdleLockCases({ binary, scratch, note });
        lostSessionChecks = await runLostSessionCases({ binary, scratch, note });
        keptChangesChecks = await runKeptChangesCases({ binary, scratch, note });
        hostRandomChecks = await runHostRandomCases({ binary, scratch, note });
        fileAwayChecks = await runFileAwayCases({ binary, scratch, note });

        console.log(
            `\n${failures === 0 ? 'native lane PASSED' : `native lane FAILED (${failures} check(s))`}` +
            ` -- ${native.fixtures.length} shared fixtures, ${native.errnoChecks.length} errno checks, ` +
            `${native.forkOnly.length} fork-only checks, ${frameChecks} transport checks, ` +
            `${sidecarChecks} sidecar checks, ${sweepChecks} method-sweep checks, ${textChecks} text checks, ` +
            `${lockstepChecks} engine lockstep checks, ${oracleChecks} history oracle checks, ` +
            `${writeOrderChecks} history write-order checks, ${lifetimeChecks} history lifetime checks, ${zeroSignChecks} history zero-sign checks, ` +
            `${jsonShadowChecks} history json-shadow checks, ${importChecks} import checks, ${keyTwinChecks} key-order checks, ` +
            `${tableReadChecks} table-read checks, ${changedCellChecks} changed-cell checks, ${refusedChangeChecks} refused-change checks, ` +
            `${idleLockChecks} idle-lock checks, ${lostSessionChecks} lost-session checks, ${keptChangesChecks} kept-changes checks, ` +
            `${fileAwayChecks} file-away checks, ${hostRandomChecks} host-random checks`
        );
        if (failures > 0) process.exitCode = 1;
    }
} finally {
    // A failure to remove the scratch folder (on Windows, a file a failed case left
    // open in it) is reported and fails the lane, and never replaces the error that
    // stopped the lane, which reaches the top as it was.
    try {
        rmSync(scratch, { recursive: true, force: true });
    } catch (error) {
        console.log(`[native lane] the scratch folder ${scratch} was not removed: ${error?.message ?? error}`);
        process.exitCode = 1;
    }
}
