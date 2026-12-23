/**
 * The native engine's packed grid page against the real sidecar: for every
 * page below, fetchTableData asked with pageTransport 'packed' and read the
 * way the page reads it (core/native/native-page.js) must be exactly the page
 * the same call answers as JSON rows without the option, value for value:
 * the rows, their oversized cells, the exact REAL texts, the keyset anchors.
 * A page the plain-page reader does not read (TEXT that is not plain) is declined; a page the sidecar
 * does not pack (an identity page, one over the cell bound or the frame) is
 * answered as rows on both routes.
 *
 * The unit suite checks the reader over sql.js's packs; this is the one place
 * the real runtime's packs, its TEXT decoding and the sidecar's old answer
 * meet.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readPackedPage } from '../../core/native/native-page.js';
import { parsePackedPagePayload } from '../../core/native/packed-page-frame.js';
import { withGridPageRows } from '../../src/core/grid-page-columns.ts';
import { decodeKeysetAnchor } from '../../src/core/keyset-pagination.ts';
import { startSidecar } from './native-sidecar-lane.mjs';

/** Structural difference: exact values (Object.is), holes, constructor names. */
function differences(a, b, at = '', found = []) {
    if (found.length > 5 || Object.is(a, b)) return found;
    if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
        found.push(`${at}: ${String(a)} (${typeof a}) vs ${String(b)} (${typeof b})`);
        return found;
    }
    if (Array.isArray(a) !== Array.isArray(b)) {
        found.push(`${at}: array vs object`);
        return found;
    }
    if (a.constructor?.name !== b.constructor?.name) {
        found.push(`${at}: ${a.constructor?.name} vs ${b.constructor?.name}`);
        return found;
    }
    if (Array.isArray(a)) {
        if (a.length !== b.length) found.push(`${at}: length ${a.length} vs ${b.length}`);
        for (let index = 0; index < Math.max(a.length, b.length); index++) {
            if ((index in a) !== (index in b)) found.push(`${at}[${index}]: hole`);
            else differences(a[index], b[index], `${at}[${index}]`, found);
        }
        return found;
    }
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) differences(a[key], b[key], `${at}.${key}`, found);
    return found;
}

/**
 * The keyset anchors two answers mint, as their tags and key values. The
 * packed page mints a safe INTEGER key as 'integer', as the WebAssembly
 * engine does (gridPageSourceRow gives it as a BigInt); the rows route mints
 * the same key as 'real', because the native binding hands a safe INTEGER to
 * the worker as a Number. Both seek the same rows (the lane checks it below):
 * that one class is the only difference allowed.
 */
function anchorDifferences(packed, rows) {
    const decode = (anchor) => (anchor === undefined ? undefined : decodeKeysetAnchor(anchor));
    const found = [];
    for (const side of ['first', 'last']) {
        const a = decode(packed?.[side]);
        const b = decode(rows?.[side]);
        if (a === undefined || b === undefined) {
            if (a !== b) found.push(`.keysetAnchors.${side}: ${packed?.[side]} vs ${rows?.[side]}`);
            continue;
        }
        if (a.tag !== b.tag) found.push(`.keysetAnchors.${side}: tag ${a.tag} vs ${b.tag}`);
        a.values.forEach((value, slot) => {
            const same = a.valueClasses[slot] === b.valueClasses[slot]
                ? differences(value, b.values[slot]).length === 0
                : a.valueClasses[slot] === 'integer' && b.valueClasses[slot] === 'real' && Number(value) === b.values[slot];
            if (!same) found.push(`.keysetAnchors.${side}[${slot}]: ${a.valueClasses[slot]} ${value} vs ${b.valueClasses[slot]} ${b.values[slot]}`);
        });
    }
    return found;
}

/** The packed page's answer against the rows route's: equal, anchors as anchorDifferences allows. */
function answerDifferences(packed, rows) {
    const { keysetAnchors: packedAnchors, ...packedRest } = packed ?? {};
    const { keysetAnchors: rowsAnchors, ...rowsRest } = rows ?? {};
    return [...differences(packedRest, rowsRest), ...anchorDifferences(packedAnchors, rowsAnchors)];
}

export async function runPackedPageCase(binary, scratch, note) {
    let checks = 0;
    const check = (ok, label, detail) => { note(ok, label, detail); checks++; };
    const dbPath = path.join(scratch, 'packed-page.sqlite');
    fs.rmSync(dbPath, { force: true });
    const series = (count, expression) =>
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count}) SELECT ${expression} FROM n`;
    // stress_test's shape (test_db/test.db): INTEGER, REAL and TEXT columns,
    // some TEXT past a 5,000-row page's 65-byte cell window.
    const stressColumns = Array.from({ length: 50 }, (_, index) => `c${index}`);
    const stressValue = (index) => index % 5 === 0 ? `i * ${index + 7}`
        : index % 5 === 1 ? `(i % 997) * 0.37 + ${index}`
            : index % 5 === 2 ? `'name-' || i || '-${index}'`
                : index % 5 === 3 ? `CASE WHEN i % 3 = 0 THEN NULL ELSE 'Note: entry #' || i || ' created for testing purposes, column ${index}' END`
                    : `'東京😀-' || (i % 13)`;
    const seed = new DatabaseSync(dbPath);
    seed.exec(`
        CREATE TABLE plain (id INTEGER PRIMARY KEY, i INTEGER, r REAL, t TEXT, n);
        INSERT INTO plain(id, i, r, t, n) VALUES
            (1, 9007199254740991, 11.0, 'ascii', NULL), (2, -9007199254740991, -0.0, '', 5), (3, 0, 1e21, '東京😀', 'x'),
            (4, 42, 0.1, 'Ünïcödé', 2.5), (5, -7, 1e300, printf('%.*c', 40, 'y'), NULL), (6, 1, 2.5e-7, 'a|b:c~d', -1),
            (7, NULL, NULL, NULL, NULL), (8, 3, 123456789.123, 'tab' || char(9) || 'new' || char(10) || 'line', 0),
            (9, 10, 0.30000000000000004, '~tilde', 1e-300), (10, -1, -1.5, printf('%.*c', 300, 'z'), 'q');
        CREATE TABLE stress (id INTEGER PRIMARY KEY, ${stressColumns.join(', ')});
        INSERT INTO stress (${stressColumns.join(', ')}) ${series(5000, stressColumns.map((_, index) => stressValue(index)).join(', '))};
        CREATE TABLE ctrl (v TEXT);
        INSERT INTO ctrl ${series(20, "replace(hex(zeroblob(200000)), '00', char(1))")};
        CREATE TABLE ranked (i INTEGER, t TEXT);
        INSERT INTO ranked VALUES (5, 'e'), (NULL, 'n'), (-1, 'a'), (7, 'g'), (2, 'b'), (9, 'i'), (2, 'b2'), (40, 'x'), (-9007199254740991, 'min');
        CREATE TABLE blobs (v, w); INSERT INTO blobs VALUES (1, 'a'), (x'00ff10', NULL), (x'', 9007199254740993), (x'00', -0.0),
            (zeroblob(64), x'c3a9'), (zeroblob(65), printf('%.*c', 80, 'x')), (NULL, zeroblob(300)), ('text', x'ff');
        CREATE TABLE big (v INTEGER); INSERT INTO big VALUES (1), (9007199254740992), (-9007199254740992), (9007199254740991),
            (-9007199254740991), (9007199254740993), (-9007199254740993), (9223372036854775807), (-9223372036854775808), (NULL);
        CREATE TABLE flakes (id INTEGER PRIMARY KEY, v, b);
        INSERT INTO flakes VALUES (-9223372036854775808, 'min', x'00'), (-9007199254740993, 9007199254740993, x''), (7, 'small', NULL),
            (9007199254740991, 1.5, x'01'), (9007199254740992, 'past', x'0102'), (1234567890123456789, 'flake', 2), (9223372036854775807, 'max', x'ff');
        CREATE VIEW flake_view AS SELECT id AS rowid, v FROM flakes;
        CREATE TABLE thumbs (id INTEGER PRIMARY KEY, name TEXT, data BLOB);
        INSERT INTO thumbs ${series(500, "i, 'n' || i, randomblob(1000 + i)")};
        CREATE TABLE nul (v TEXT); INSERT INTO nul VALUES ('a' || char(0) || 'b');
        CREATE TABLE bom (v TEXT); INSERT INTO bom VALUES (char(65279) || 'x');
        CREATE TABLE malformed (v TEXT); INSERT INTO malformed VALUES (CAST(x'ff41fe' AS TEXT));
        CREATE TABLE keyed (k TEXT PRIMARY KEY, v) WITHOUT ROWID; INSERT INTO keyed VALUES ('a', 1), ('b', 2.5);
        CREATE VIEW plain_view AS SELECT id, t, r FROM plain;
        CREATE TABLE empty (a INTEGER, b TEXT);
        CREATE TABLE over (${Array.from({ length: 500 }, (_, index) => `o${index}`).join(', ')});
        INSERT INTO over ${series(2000, Array.from({ length: 500 }, (_, index) => `printf('%08d', i * 500 + ${index})`).join(', '))};
        CREATE TABLE wide (${Array.from({ length: 130 }, (_, index) => `w${index}`).join(', ')});
        INSERT INTO wide ${series(40, Array.from({ length: 130 }, (_, index) => (index % 3 === 0 ? `i * ${index}` : index % 3 === 1 ? `'t' || i` : `i * 0.25`)).join(', '))};
    `);
    seed.close();
    const allColumns = ['rowid', 'id', ...stressColumns];
    const plainColumns = ['rowid', 'id', 'i', 'r', 't', 'n'];
    const show = (value) => String(JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? `${item}n` : item))).slice(0, 400);

    const session = startSidecar(binary, dbPath, 'rw');
    try {
        const init = await session.invoke('initializeDatabase', ['packed-page.sqlite', { path: dbPath, readOnlyMode: false }]);
        check(init.content?.success === true, 'sidecar/packed-page/opens', show(init.content));
        const bothWays = async (table, options) => {
            const asRows = await session.invoke('fetchTableData', [table, options], 60000);
            const packed = await session.invoke('fetchTableData', [table, { ...options, pageTransport: 'packed' }], 60000);
            return { asRows, packed };
        };
        const cases = [
            ['plain', { limit: 50, offset: 0 }, 'packed'],
            ['plain', { limit: 3, offset: 2 }, 'packed'],
            ['plain', { limit: 50, offset: 0, columns: plainColumns, keyset: { mode: 'first' }, pageSize: 50 }, 'packed'],
            ['plain', { limit: 4, offset: 0, columns: plainColumns, orderBy: 't', orderDir: 'DESC', pageSize: 4 }, 'packed'],
            ['plain', { limit: 50, offset: 0, filters: [{ column: 'i', value: '4' }] }, 'packed'],
            ['plain', { limit: 50, offset: 0, globalFilter: 'a', globalFilterColumns: ['t'] }, 'packed'],
            ['plain', { limit: 50, offset: 0, maxInlineCellBytes: 16 }, 'packed'],
            ['plain', { limit: 50, offset: 0, maxPageResponseBytes: 40 }, 'packed'],
            ['plain_view', { limit: 50, offset: 0 }, 'packed'],
            ['stress', { limit: 5000, offset: 0, maxInlineCellBytes: 1048576 }, 'packed'],
            ['stress', { limit: 4800, offset: 0, columns: allColumns, keyset: { mode: 'first' }, pageSize: 4800, maxInlineCellBytes: 1048576 }, 'packed'],
            ['stress', { limit: 1000, offset: 2000, orderBy: 'c3', orderDir: 'ASC', maxInlineCellBytes: 1048576 }, 'packed'],
            ['wide', { limit: 40, offset: 0 }, 'packed'],
            ['empty', { limit: 40, offset: 0 }, 'packed'],
            // BLOBs, whole and clipped, and INTEGERs past 2^53, a rowid's among them.
            ['blobs', { limit: 10, offset: 0 }, 'packed'],
            ['blobs', { limit: 10, offset: 0, maxInlineCellBytes: 64 }, 'packed'],
            ['blobs', { limit: 3, offset: 1, columns: ['rowid', 'v', 'w'], orderBy: 'v', orderDir: 'DESC', pageSize: 3 }, 'packed'],
            ['big', { limit: 10, offset: 0 }, 'packed'],
            ['big', { limit: 4, offset: 0, columns: ['rowid', 'v'], orderBy: 'v', orderDir: 'DESC', keyset: { mode: 'first' }, pageSize: 4 }, 'packed'],
            ['flakes', { limit: 10, offset: 0 }, 'packed'],
            ['flakes', { limit: 10, offset: 0, columns: ['rowid', 'id', 'v', 'b'], keyset: { mode: 'first' }, pageSize: 10 }, 'packed'],
            ['thumbs', { limit: 500, offset: 0, columns: ['rowid', 'id', 'name', 'data'] }, 'packed'],
            ['thumbs', { limit: 5000, offset: 0, columns: ['rowid', 'id', 'name', 'data'] }, 'packed'],
            // Packed, then declined by the page's reader: a first column that is
            // only named rowid, and TEXT that is not plain.
            ['flake_view', { limit: 10, offset: 0 }, 'declined'],
            ['nul', { limit: 10, offset: 0 }, 'declined'],
            ['bom', { limit: 10, offset: 0 }, 'declined'],
            ['malformed', { limit: 10, offset: 0 }, 'declined'],
            ['keyed', { limit: 10, offset: 0 }, 'packed'],
            // Never packed: a primary key's identity page, a page over the cell
            // bound, and one within it whose packs pass the frame (a million
            // 8-byte TEXT cells: 17 bytes each packed, 11 as JSON).
            ['keyed', { limit: 10, offset: 0, columns: ['rowid', 'k', 'v'] }, 'rows'],
            ['stress', { limit: 100000, offset: 0 }, 'rows'],
            ['over', { limit: 2000, offset: 0 }, 'rows']
        ];
        let firstAnchor;
        for (const [table, options, expected] of cases) {
            const label = `sidecar/packed-page/${table}-${Object.keys(options).join('-')}-${expected}`;
            const { asRows, packed } = await bothWays(table, options);
            if (asRows.content?.success !== true) {
                check(false, label, `the rows route failed: ${show(asRows.content)}`);
                continue;
            }
            if (packed.packed) {
                let answer;
                try {
                    answer = readPackedPage(packed.packed, parsePackedPagePayload(packed.packed));
                } catch (error) {
                    check(false, label, `unreadable: ${error.message}`);
                    continue;
                }
                if (!answer) {
                    check(expected === 'declined', label, 'declined');
                    continue;
                }
                const diff = answerDifferences(withGridPageRows(answer), asRows.content.data);
                check(expected === 'packed' && diff.length === 0, label, diff.length ? diff.join('; ') : `${answer.columns.rowCount} rows, ${packed.packed.length} bytes`);
                if (table === 'plain' && options.keyset?.mode === 'first') {
                    firstAnchor = { rows: asRows.content.data.keysetAnchors?.last, packed: answer.keysetAnchors?.last };
                }
            } else {
                const diff = differences(packed.content?.data, asRows.content.data);
                check(expected === 'rows' && packed.content?.success === true && diff.length === 0, label, diff.length ? diff.join('; ') : 'rows on both routes');
            }
        }
        // The next keyset page, from either route's last anchor of the first
        // page, both ways: the same rows from both anchors.
        const nextFrom = (anchor) => ({ limit: 3, offset: 3, columns: plainColumns, keyset: { mode: 'after', anchor }, pageSize: 3 });
        const fromRows = await bothWays('plain', nextFrom(firstAnchor?.rows));
        const fromPacked = await bothWays('plain', nextFrom(firstAnchor?.packed));
        const read = (reply) => (reply.packed ? withGridPageRows(readPackedPage(reply.packed)) : undefined);
        const diff = [
            ...answerDifferences(read(fromRows.packed), fromRows.asRows.content?.data),
            ...answerDifferences(read(fromPacked.packed), fromPacked.asRows.content?.data),
            ...differences(fromPacked.asRows.content?.data?.rows, fromRows.asRows.content?.data?.rows)
        ];
        check(typeof firstAnchor?.rows === 'string' && typeof firstAnchor?.packed === 'string' && firstAnchor.rows !== firstAnchor.packed
            && diff.length === 0 && fromRows.asRows.content?.data?.rows?.[0]?.[0] === 4,
            'sidecar/packed-page/the-next-keyset-page-is-the-same-from-either-anchor', diff.join('; ') || show(fromPacked.asRows.content?.data?.rows?.[0]));
        // The one page the routes answer differently: plain TEXT whose JSON
        // passes the frame. 20 cells of 200,000 U+0001 are 4 MB of TEXT,
        // within the page budget, but 24 MB as JSON (six bytes a character),
        // so the rows route cuts the cells past what its frame holds to
        // previews (sendGuarded's containAgain, containWithinFrame) where the
        // packed page carries them all whole, in 4 MB: the answer the
        // WebAssembly engine, which has no frame, gives.
        {
            const { asRows: rows, packed: bytes } = await bothWays('ctrl', { limit: 20, offset: 0 });
            const answer = bytes.packed ? withGridPageRows(readPackedPage(bytes.packed)) : undefined;
            const whole = '\u0001'.repeat(200000);
            const packedWhole = answer?.rows?.length === 20 && answer.rows.every((row) => row[0] === whole) && answer.oversizedCells === undefined;
            const cut = rows.content?.data?.rows?.filter((row) => row[0] !== whole).length;
            const rowsCut = rows.content?.success === true && rows.content.data.rows.length === 20 && cut > 0
                && Object.keys(rows.content.data.oversizedCells ?? {}).length === cut;
            check(packedWhole && rowsCut, 'sidecar/packed-page/a-page-whose-json-passes-the-frame-is-whole-only-when-packed',
                `packed: ${answer ? `${answer.rows.length} rows, whole ${packedWhole}, ${bytes.packed.length} bytes` : 'not packed'}; rows: ${cut} of 20 cut to fit the frame`);
        }
        // A page sorted by an INTEGER column, then the page after it and the
        // page before that one, each seeked from the packed route's anchor and
        // from the rows route's: one session can hold either kind, and both
        // must seek the same rows (the packed anchors carry the key as
        // 'integer', the rows route's as 'real').
        // (A table with no INTEGER PRIMARY KEY: a sorted page of one that has
        // names its rowid column after the key, on both routes, and mints no
        // anchors.)
        const sorted = { limit: 3, columns: ['rowid', 'i', 't'], orderBy: 'i', orderDir: 'ASC', pageSize: 3 };
        const pageOf = async (keyset, offset) => {
            const { asRows: rows, packed: bytes } = await bothWays('ranked', { ...sorted, offset, keyset });
            const answer = bytes.packed ? readPackedPage(bytes.packed) : undefined;
            return { rows: rows.content?.data, packed: answer ? withGridPageRows(answer) : undefined };
        };
        const first = await pageOf({ mode: 'first' }, 0);
        const classes = (anchor) => (anchor ? decodeKeysetAnchor(anchor).valueClasses.join(',') : 'none');
        const seekDiff = [];
        const seek = async (mode, side, from, offset) => {
            const viaRows = await pageOf({ mode, anchor: from.rows?.keysetAnchors?.[side] }, offset);
            const viaPacked = await pageOf({ mode, anchor: from.packed?.keysetAnchors?.[side] }, offset);
            seekDiff.push(...answerDifferences(viaRows.packed, viaRows.rows), ...answerDifferences(viaPacked.packed, viaPacked.rows),
                ...differences(viaPacked.rows?.rows, viaRows.rows?.rows));
            return viaPacked;
        };
        const second = await seek('after', 'last', first, 3);
        const back = await seek('before', 'first', second, 0);
        seekDiff.push(...differences(back.rows?.rows, first.rows?.rows));
        check(seekDiff.length === 0 && second.rows?.rows?.length === 3
            && classes(first.packed?.keysetAnchors?.last) === 'integer,integer' && classes(first.rows?.keysetAnchors?.last) === 'real,real',
            'sidecar/packed-page/sorted-integer-pages-seek-the-same-from-either-anchor',
            seekDiff.join('; ') || `after ${show(second.rows?.rows?.map((row) => row[2]))}, anchors ${classes(first.packed?.keysetAnchors?.last)} / ${classes(first.rows?.keysetAnchors?.last)}`);
        // Rowids past 2^53, paged by keyset from the packed route's anchors and
        // from the rows route's: the exact INTEGER, so no row is met twice or missed.
        {
            const seen = { rows: [], packed: [] };
            for (const route of ['rows', 'packed']) {
                let anchor;
                for (let offset = 0; offset < 8; offset += 2) {
                    const keyset = anchor === undefined ? { mode: 'first' } : { mode: 'after', anchor };
                    const { asRows: rows, packed: bytes } = await bothWays('flakes', { limit: 2, offset, columns: ['rowid', 'v'], keyset, pageSize: 2 });
                    const page = route === 'rows' ? rows.content?.data : bytes.packed && withGridPageRows(readPackedPage(bytes.packed));
                    anchor = page?.keysetAnchors?.last;
                    seen[route].push(...(page?.rows ?? []).map((row) => String(row[0])));
                }
            }
            const expected = ['-9223372036854775808', '-9007199254740993', '7', '9007199254740991', '9007199254740992', '1234567890123456789', '9223372036854775807'];
            check(seen.rows.join() === expected.join() && seen.packed.join() === expected.join(),
                'sidecar/packed-page/rowids-past-2-53-page-by-keyset-from-either-anchor', `rows ${seen.rows.join()}; packed ${seen.packed.join()}`);
        }
        // An error is answered as JSON on the packed route too.
        const missing = await session.invoke('fetchTableData', ['no_such_table', { limit: 10, offset: 0, pageTransport: 'packed' }]);
        check(missing.content?.success === false && /no such table/.test(missing.content?.errorMessage ?? ''),
            'sidecar/packed-page/an-error-is-json', show(missing.content));
    } finally {
        session.child.stdin.end();
        await new Promise((resolve) => session.child.once('close', resolve));
    }
    return checks;
}
