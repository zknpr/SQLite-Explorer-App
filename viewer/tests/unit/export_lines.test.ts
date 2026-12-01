import './vscode_mock_setup';

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import path from 'node:path';
import vm from 'node:vm';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';
import { encodeCsvExportCell, encodeJsonExportCell, encodeSqlExportCell, type ExportEncodingCell } from '../../src/core/export-encoding';
import { createCellTextDecoder } from '../../src/core/cell-text-decoder';
import { normalizeCellTextEncoding } from '../../src/core/cell-read';
import { packedExportCellSql } from '../../src/core/export-lines';
import { escapeIdentifier, escapeMainIdentifier } from '../../src/core/sql-utils';

// Table exports write CSV, JSON and SQL lines inside SQLite (export-lines.ts) and
// fall back to the per-cell encoders for any cell SQLite cannot encode
// exactly. Each test here exports through the shipped worker and compares the
// file with the one the per-cell path writes: every cell read as its packed
// envelope, decoded, and put through encodeCsvExportCell, encodeJsonExportCell
// or encodeSqlExportCell, the rows laid out as the export laid them out before
// (exportToCsv, exportToJson and exportToSql, kept below as the reference).

const wasmBinary = new Uint8Array(readFileSync(path.resolve(process.cwd(), 'vendor/sql.js/sql-wasm.wasm')));
const workerSource = readFileSync(path.resolve(process.cwd(), '../viewer-dist/web/worker.js'), 'utf8');

async function databaseBytes(build: (db: any) => void): Promise<Uint8Array> {
    const SQL = await initSqlJs({ wasmBinary: wasmBinary.buffer });
    const db = new SQL.Database();
    build(db);
    const bytes = db.export();
    db.close();
    return bytes;
}

async function workerFor(content: Uint8Array, lineReads: string[] = []) {
    const responses: any[] = [];
    const scope: any = {
        initSqlJs: async (config: any) => {
            const sqlJs = await initSqlJs({ ...config, wasmBinary: wasmBinary.buffer });
            const exec = sqlJs.Database.prototype.exec;
            sqlJs.Database.prototype.exec = function (this: unknown, sql: string, ...rest: unknown[]) {
                if (sql.includes('"__export_line"')) lineReads.push(sql);
                return exec.call(this, sql, ...rest);
            };
            return sqlJs;
        },
        postMessage(message: unknown) { responses.push(message); }
    };
    const context = vm.createContext({
        self: scope, importScripts() {}, console: { log() {}, warn() {}, error() {} },
        Uint8Array, Int32Array, ArrayBuffer, SharedArrayBuffer, Atomics, DataView, crypto: webcrypto,
        TextEncoder, TextDecoder, Date, performance, setTimeout, clearTimeout
    });
    new vm.Script(workerSource, { filename: 'worker.js' }).runInContext(context);
    let messageId = 0;
    const invoke = async (method: string, ...payload: unknown[]) => {
        const id = `lines_${++messageId}`;
        await scope.onmessage({ data: { channel: 'rpc', content: { kind: 'invoke', messageId: id, targetMethod: method, payload } } });
        const index = responses.findIndex((message) => message.content?.messageId === id);
        assert.notStrictEqual(index, -1, `worker did not respond to ${method}`);
        const [response] = responses.splice(index, 1);
        if (!response.content.success) throw new Error(response.content.errorMessage ?? JSON.stringify(response.content.error));
        return response.content.data;
    };
    await invoke('initializeDatabase', 'lines.db', { content, wasmBinary });
    return invoke;
}

// ---- the per-cell reference ---------------------------------------------------

function hexBytes(hex: string): Uint8Array {
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return bytes;
}

/** A packed envelope as the worker's parseWebDemoExportCell reads it. */
function parsePacked(packed: string, includeBlobBytes: boolean, encoding: ReturnType<typeof normalizeCellTextEncoding>): ExportEncodingCell {
    const first = packed.indexOf(':');
    const second = packed.indexOf(':', first + 1);
    const code = packed[0];
    const byteLength = Number(packed.slice(first + 1, second));
    const payload = packed.slice(second + 1);
    if (code === 'n') return { storageClass: 'null', value: null };
    if (code === 'i') return { storageClass: 'integer', value: payload };
    if (code === 'r') {
        return { storageClass: 'real', value: payload === 'Inf' ? Infinity : payload === '-Inf' ? -Infinity : Number(payload) };
    }
    if (code === 'b' && !includeBlobBytes) return { storageClass: 'blob', value: null };
    const bytes = hexBytes(payload);
    assert.strictEqual(bytes.length, byteLength);
    if (code === 'b') return { storageClass: 'blob', value: bytes };
    try {
        return { storageClass: 'text', value: createCellTextDecoder(encoding).decode(bytes) };
    } catch {
        return { storageClass: 'text', value: bytes, unrepresentableTextBytes: bytes, textEncoding: encoding };
    }
}

async function referenceExport(
    invoke: (method: string, ...payload: unknown[]) => Promise<any>,
    table: string,
    columns: string[],
    options: { format: string; header?: boolean; includeTableName?: boolean }
): Promise<string> {
    const includeBlobBytes = options.format === 'json' || options.format === 'sql';
    const encoding = normalizeCellTextEncoding((await invoke('runQuery', 'PRAGMA encoding'))[0].rows[0][0]);
    const projection = columns.map((column, index) =>
        `${packedExportCellSql(escapeIdentifier(column), includeBlobBytes)} AS c${index}`).join(', ');
    const result = await invoke('runQuery', `SELECT ${projection} FROM ${escapeMainIdentifier(table)}`);
    const rows: ExportEncodingCell[][] = (result[0]?.rows ?? []).map((row: string[]) =>
        row.map((packed) => parsePacked(packed, includeBlobBytes, encoding)));
    if (options.format === 'sql') {
        // exportToSql as it was.
        const tableName = options.includeTableName === false ? '"table_name"' : escapeIdentifier(table);
        const columnList = columns.map(escapeIdentifier).join(', ');
        return rows.map((row) => `INSERT INTO ${tableName} (${columnList}) VALUES (${row.map(encodeSqlExportCell).join(', ')});`).join('\n');
    }
    if (options.format === 'json') {
        // exportToJson as it was.
        let out = '[';
        rows.forEach((row, rowIndex) => {
            const obj: Record<string, ExportEncodingCell> = Object.create(null);
            for (let i = 0; i < columns.length; i++) obj[columns[i]] = row[i];
            out += rowIndex === 0 ? '\n' : ',\n';
            const keys = Object.keys(obj);
            if (keys.length === 0) { out += '  {}'; return; }
            out += '  {\n';
            keys.forEach((key, keyIndex) => {
                if (keyIndex > 0) out += ',\n';
                out += `    ${JSON.stringify(key)}: ${encodeJsonExportCell(obj[key])}`;
            });
            out += '\n  }';
        });
        return out + (rows.length === 0 ? ']' : '\n]');
    }
    // exportToCsv as it was.
    const lines: string[] = [];
    const writeLine = (cells: string[]) => lines.push(cells.join(',') || '""');
    if (options.header !== false) writeLine(columns.map((value) => encodeCsvExportCell({ storageClass: 'text', value })));
    for (const row of rows) writeLine(row.map(encodeCsvExportCell));
    return lines.join('\n');
}

/** Exports `table` both ways; returns the export line reads the worker ran. */
async function assertSameAsReference(content: Uint8Array, table: string, columns: string[]): Promise<string[]> {
    const lineReads: string[] = [];
    const invoke = await workerFor(content, lineReads);
    // A UTF-16 database's lines are not UTF-8 bytes: its exports stay strings.
    const utf16 = (await invoke('runQuery', 'PRAGMA encoding'))[0].rows[0][0] !== 'UTF-8';
    for (const options of [
        { format: 'csv', header: true },
        { format: 'csv', header: false },
        { format: 'excel', header: true },
        { format: 'json' },
        { format: 'sql', includeTableName: true },
        { format: 'sql', includeTableName: false }
    ]) {
        const exported = await invoke('exportTable', { table }, columns, {}, {}, { ...options, maxExportBytes: 512 * 1024 * 1024 });
        const text = Array.from(exported.contentChunks as string[]).join('');
        const expected = await referenceExport(invoke, table, columns, options);
        // The native file route's UTF-8 chunks hold the same bytes.
        const bytes = await invoke('exportTable', { table }, columns, {}, {}, { ...options, maxExportBytes: 512 * 1024 * 1024, utf8Chunks: true });
        const chunks = Array.from(bytes.contentChunks as (string | Uint8Array)[]);
        assert.ok(chunks.every((chunk) => utf16 ? typeof chunk === 'string' : chunk instanceof Uint8Array));
        assert.strictEqual(Buffer.concat(chunks.map((chunk) => typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk))).toString('utf8'), text);
        if (text !== expected) {
            let at = 0;
            while (text[at] === expected[at]) at++;
            assert.fail(`${table} ${JSON.stringify(options)} differs at ${at}: ${JSON.stringify(text.slice(Math.max(0, at - 40), at + 40))} vs ${JSON.stringify(expected.slice(Math.max(0, at - 40), at + 40))}`);
        }
    }
    return lineReads;
}

// ---- the values -------------------------------------------------------------------

/** xorshift128+: the same values on every run. */
function seededRandom(seed: number) {
    let s0 = BigInt(seed) | 1n;
    let s1 = 0x9e3779b97f4a7c15n;
    return () => {
        let x = s0;
        const y = s1;
        s0 = y;
        x ^= (x << 23n) & 0xffffffffffffffffn;
        s1 = x ^ y ^ (x >> 17n) ^ (y >> 26n);
        return (s1 + y) & 0xffffffffffffffffn;
    };
}

const TEXTS = [
    '', ' ', '  ', 'plain', 'a,b', 'say "hi"', 'line\nbreak', 'cr\rhere', 'crlf\r\n', '\ttab', '=1+1', '+x', '-5', '@sum',
    '  =lead', ' x', ' -', '\t=tabbed', 'ü', '世界', '＝fullwidth', '＋', '－', '＠', '\uFEFF=bom', '\u200B=zwsp',
    '\u00A0=nbsp', '\u3000=ideo', 'emoji 😀', '\x7Fdel', '\x7F=del', '\x01ctl', '\x1F=us', 'back\\slash',
    'q"uo\\te', '"', ',', "'", "'=quoted", '/slash', 'x'.repeat(70000), 'é'.repeat(4000) + ',', '\u2028sep',
    'a\u0085b', '\u061C=alm', '~!#$%^&*()_[]{}|;:<>?/'
];
// Stored bytes JavaScript cannot write as a string: NUL, stray and truncated
// sequences, overlong forms, surrogates, past U+10FFFF.
const TEXT_BYTES = ['610062', '00', '0061', '80', 'C3', 'C328', 'E08280', 'F4908080', 'EDA080', 'EFBFBD', 'EFBFBF', 'C0AF', 'FF', '3D80', '2C80'];
const REALS = [
    '0.0', '-0.0', '1.0', '-1.0', '0.1', '(1.0/3)', '(2.0/3)', '1e-4', '9.999999999999999e-5', '1.0000000000000001e-4',
    '1e-5', '1e-7', '1e15', '999999999999999.9', '999999999999999.0', '1e15-1', '-1e15', '1e16', '1e21', '1e22', '123e300',
    '5e-324', '2.2250738585072014e-308', '1.7976931348623157e308', '9e999', '-9e999', '123456.789', '(0.1+0.2)', '100.5',
    '9007199254740992.0', '9007199254740994.0', '1234567890123456.7', '123456789012345.67', '0.000123', '4.35', '(0.1+0.7)',
    '-5.3', '799.67', '0.0001220703125', '3.14159265358979', '2.718281828459045', '99999999999999.99', '0.1e-3'
];
const INTS = ['0', '-1', '9007199254740992', '9007199254740993', '9223372036854775807', '-9223372036854775808', '-42'];
const BLOBS = ["X''", "X'00'", "X'DEADBEEF'", "X'2C22'"];

const sqlText = (text: string) => `'${text.replace(/'/g, "''")}'`;

function buildValues(db: any) {
    db.run('CREATE TABLE adv (id INTEGER PRIMARY KEY, c_text TEXT, c_real REAL, c_int INTEGER, c_blob BLOB, c_any)');
    const texts = [...TEXTS.map(sqlText), ...TEXT_BYTES.map((hex) => `CAST(X'${hex}' AS TEXT)`)];
    const n = Math.max(texts.length, REALS.length) + 5;
    for (let i = 0; i < n; i++) {
        const cells = [texts[i] ?? 'NULL', REALS[i] ?? 'NULL', INTS[i] ?? 'NULL', BLOBS[i] ?? 'NULL'];
        db.run(`INSERT INTO adv (c_text, c_real, c_int, c_blob, c_any) VALUES (${cells.join(', ')}, ${[...cells, 'NULL'][i % 5]})`);
    }
    // Random doubles: every exponent from random bits, and decimals of 1-17 digits.
    db.run('CREATE TABLE reals (v REAL)');
    const next = seededRandom(20261128);
    const view = new DataView(new ArrayBuffer(8));
    const insert = db.prepare('INSERT INTO reals VALUES (CAST(? AS REAL))');
    for (let i = 0; i < 12000; i++) {
        let value: number;
        if (i % 2 === 0) {
            view.setBigUint64(0, next());
            value = view.getFloat64(0);
            if (!Number.isFinite(value)) continue;
        } else {
            const digits = 1 + (i % 17);
            let text = String(1 + Number(next() % 9n));
            for (let d = 1; d < digits; d++) text += String(Number(next() % 10n));
            value = Number(`${text}e${Number(next() % 30n) - 20}`) * (i % 3 === 0 ? -1 : 1);
        }
        insert.run([String(value)]);
    }
    insert.free();
    db.run('CREATE TABLE names ("0" INTEGER, "10" TEXT, "2" TEXT, a TEXT, "q""uote" TEXT, "ü" TEXT, "-1" TEXT, "01" TEXT, "4294967295" TEXT, "4294967294" TEXT, "=f" TEXT)');
    db.run(`INSERT INTO names VALUES (1, 'ten', 'two', 'a', 'q', 'u', 'm', 'z', 'big', 'idx', 'f'), (NULL, NULL, '', ' ', '"', 'ü', '=', '-', 'x', 'y', '@')`);
    db.run(`CREATE TABLE single (v); INSERT INTO single VALUES (''), (NULL), ('x'), (X'01')`);
    // Valid UTF-8 only: the UTF-8 export takes these as raw TEXT tokens where it can.
    db.run('CREATE TABLE unicode_ok (v TEXT, w TEXT)');
    const unicode = ['é', 'ü,x', 'say "ü"', 'Ａ', 'a\u0085b', '😀 emoji', 'x\x7F', '日本語', 'ä\\b', '+ü', ' ü', '\u00A0ü',
        '\uFEFF=x', '＝x', 'plain', 'a,b', '', 'q"', 'é'.repeat(5000)];
    for (const [i, text] of unicode.entries()) db.run(`INSERT INTO unicode_ok VALUES (${sqlText(text)}, ${sqlText(unicode[(i + 3) % unicode.length])})`);
}

describe('table exports written by SQLite match the per-cell encoders', () => {
    it('take valid UTF-8 TEXT as raw tokens, and read again without them when a token is not valid UTF-8', async () => {
        const content = await databaseBytes(buildValues);
        const valid = await assertSameAsReference(content, 'unicode_ok', ['v', 'w']);
        // Six string exports and six UTF-8 exports, each read once; only the UTF-8 ones mark raw tokens.
        assert.strictEqual(valid.length, 12);
        assert.strictEqual(valid.filter((sql) => sql.includes('char(3)')).length, 6);
        // The marked read is a co-routine: a materialized subquery or CTE would
        // copy the whole export into a temp table, which spills to TMPDIR.
        const invoke = await workerFor(content);
        const marked = valid.find((sql) => sql.includes('char(3)'));
        assert.ok(marked);
        const plan = (await invoke('runQuery', `EXPLAIN QUERY PLAN ${marked}`))[0].rows.map((row: unknown[]) => String(row[3]));
        assert.ok(plan.some((detail: string) => detail.startsWith('CO-ROUTINE')), plan.join('; '));
        assert.ok(!plan.some((detail: string) => detail.startsWith('MATERIALIZE')), plan.join('; '));
        const invalid = await assertSameAsReference(content, 'adv', ['id', 'c_text']);
        // adv holds invalid UTF-8: each UTF-8 export reads a second time, unmarked.
        assert.strictEqual(invalid.length, 18);
        assert.strictEqual(invalid.filter((sql) => sql.includes('char(3)')).length, 6);
    });

    it('for every storage class and the text and REAL values the encoders treat apart', async () => {
        const content = await databaseBytes(buildValues);
        await assertSameAsReference(content, 'adv', ['id', 'c_text', 'c_real', 'c_int', 'c_blob', 'c_any']);
        await assertSameAsReference(content, 'single', ['v']);
    });

    it('for twelve thousand random doubles', async () => {
        const content = await databaseBytes(buildValues);
        await assertSameAsReference(content, 'reals', ['v']);
    });

    it('for integer-like, repeated and quoted column names, in the key order JSON had', async () => {
        const content = await databaseBytes(buildValues);
        await assertSameAsReference(content, 'names', ['0', '10', '2', 'a', 'q"uote', 'ü', '-1', '01', '4294967295', '4294967294', '=f']);
        await assertSameAsReference(content, 'names', ['a', '0', 'a', '10', '2', '0']);
    });

    it('for a UTF-16 database', async () => {
        const content = await databaseBytes((db) => {
            db.run("PRAGMA encoding = 'UTF-16le'");
            db.run('CREATE TABLE t16 (a TEXT, b, c REAL)');
            db.run(`INSERT INTO t16 VALUES ('plain', 1, 1.5), ('ü,x', 'world', 0.1), ('世界', NULL, -2.0), (CAST(X'00D8' AS TEXT), X'00', 1e-9), ('=sum', 'say "hi"', 3.0), ('', '', 0.0)`);
        });
        await assertSameAsReference(content, 't16', ['a', 'b', 'c']);
    });

    it('for a table wider than one concat() call', async () => {
        const columns = Array.from({ length: 450 }, (_, i) => `w${i}`);
        const content = await databaseBytes((db) => {
            db.run(`CREATE TABLE wide (${columns.join(', ')})`);
            for (let r = 0; r < 3; r++) {
                db.run(`INSERT INTO wide VALUES (${columns.map((_, i) => ['NULL', String(i), sqlText(`t${i},${r}`), String(i + 0.5), "'é'"][(i + r) % 5]).join(', ')})`);
            }
        });
        await assertSameAsReference(content, 'wide', columns);
    });
});
