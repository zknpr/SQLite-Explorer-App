import './vscode_mock_setup';

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import path from 'node:path';
import vm from 'node:vm';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';
import { encodeCsvExportCell, encodeCsvExportText, encodeJsonExportCell, encodeSqlExportCell, type ExportEncodingCell } from '../../src/core/export-encoding';
import { createCellTextDecoder } from '../../src/core/cell-text-decoder';
import { normalizeCellTextEncoding } from '../../src/core/cell-read';
import { CSV_LETTER_RANGES, csvExportLineSql, packedExportCellSql, quoteSemicolonTokenBytes, quoteSemicolonTokens } from '../../src/core/export-lines';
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

async function workerFor(content: Uint8Array, lineReads: string[] = [], explains: string[] = [], prepares: string[] = []) {
    const responses: any[] = [];
    const scope: any = {
        initSqlJs: async (config: any) => {
            const sqlJs = await initSqlJs({ ...config, wasmBinary: wasmBinary.buffer });
            const exec = sqlJs.Database.prototype.exec;
            sqlJs.Database.prototype.exec = function (this: unknown, sql: string, ...rest: unknown[]) {
                if (sql.includes('"__export_line"')) lineReads.push(sql);
                if (sql.startsWith('EXPLAIN ')) explains.push(sql);
                return exec.call(this, sql, ...rest);
            };
            const prepare = sqlJs.Database.prototype.prepare;
            sqlJs.Database.prototype.prepare = function (this: unknown, sql: string, ...rest: unknown[]) {
                prepares.push(sql);
                return prepare.call(this, sql, ...rest);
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
    'a\u0085b', '\u061C=alm', '~!#$%^&*()_[]{}|;:<>?/',
    'tab\tinside', 'a\b\f\vb', 'a\x02b\x03', 'q"\x7F\x1B', 'x\u00010:i:0:5\u0002', 'é\u00010:i:0:5\u0002', 'a\uFEFFb', "it's é"
];
// Stored bytes JavaScript cannot write as a string: NUL, stray and truncated
// sequences, overlong forms, surrogates, past U+10FFFF.
const TEXT_BYTES = ['610062', '00', '0061', '80', 'C3', 'C328', 'E08280', 'F4908080', 'EDA080', 'EFBFBD', 'EFBFBF', 'C0AF', 'FF', '3D80', '2C80', '6180', '61C3', '22C32C'];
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

describe('a CSV line SQLite wrote has its unquoted tokens that hold a ";" quoted', () => {
    const slow = '\u00010:t:2:3B3B\u0002';
    const cases: [string, string][] = [
        ['a;b', '"a;b"'],
        [';', '";"'],
        ['a;b,c,;', '"a;b",c,";"'],
        [',a;b,', ',"a;b",'],
        ['"x;y",a;b', '"x;y","a;b"'],
        ['"x"";y"",z",q;', '"x"";y"",z","q;"'],
        [`${slow},a;`, `${slow},"a;"`],
        [`a;,${slow},b`, `"a;",${slow},b`],
        ['"a;b"', '"a;b"'],
        ['1,-2.5,[BLOB],', '1,-2.5,[BLOB],'],
        [' é;ü,x', '" é;ü",x']
    ];
    it('in a string line and in its UTF-8 bytes alike, and nothing else', () => {
        for (const [line, quoted] of cases) {
            assert.strictEqual(quoteSemicolonTokens(line), quoted, line);
            const bytes = new TextEncoder().encode(line);
            assert.deepStrictEqual(Buffer.from(quoteSemicolonTokenBytes(bytes)).toString('utf8'), quoted, line);
        }
    });
    it('hands back a line with nothing to quote as it is', () => {
        for (const line of ['a,b', '"a;b",c', '', '""";"""']) {
            assert.strictEqual(quoteSemicolonTokens(line), line);
            const bytes = new TextEncoder().encode(line);
            assert.strictEqual(quoteSemicolonTokenBytes(bytes), bytes);
        }
    });
    it('refuses a line no csvExportLineSql writes rather than guess at its tokens', () => {
        for (const line of ['"a;b', '"a"b;', '\u00010:t:1:3B;', 'a;"b"']) {
            assert.throws(() => quoteSemicolonTokens(line), /SQLite wrote a CSV line/, line);
            assert.throws(() => quoteSemicolonTokenBytes(new TextEncoder().encode(line)), /SQLite wrote a CSV line/, line);
        }
    });
});

describe('table exports written by SQLite match the per-cell encoders', () => {
    it('take plain UTF-8 TEXT from SQLite, and leave any other to the per-cell encoder, in one read', async () => {
        const content = await databaseBytes(buildValues);
        const invoke = await workerFor(content);
        // Rows of a UTF-8 read whose line holds a slow cell.
        const slowRows = async (sql: string) => (await invoke('runQuery', sql.replace(' AS BLOB) AS "__export_line"', ' AS TEXT) AS "__export_line"')))[0]
            .rows.filter((row: unknown[]) => String(row[0]).includes('\u0001')).length;
        const checked = (reads: string[]) => reads.filter((sql) => sql.includes('sqlite_explorer_cell_text_check'));
        const valid = [...await assertSameAsReference(content, 'unicode_ok', ['v', 'w'])];
        // Six string exports and six UTF-8 exports, each read once; only the UTF-8 ones check TEXT.
        assert.strictEqual(valid.length, 12);
        assert.strictEqual(checked(valid).length, 6);
        // JSON and SQL: the leading BOM alone is not plain. CSV: and a value
        // that starts with a character the formula guard may skip.
        const slow = [];
        for (const sql of checked(valid)) slow.push(await slowRows(sql));
        assert.deepStrictEqual(slow, [12, 12, 12, 2, 2, 2]);
        const invalid = [...await assertSameAsReference(content, 'adv', ['id', 'c_text'])];
        assert.strictEqual(invalid.length, 12);
        for (const sql of checked(invalid)) assert.ok(await slowRows(sql) >= TEXT_BYTES.length - 2, sql);
    });

    it('write CSV text that starts with a letter of any script from SQLite, as the formula guard leaves it', async () => {
        const letters: string[] = [];
        const ranges = Array.from(CSV_LETTER_RANGES);
        for (let at = 0; at < ranges.length; at += 3) {
            assert.strictEqual(ranges[at + 1], '-');
            for (let code = ranges[at].codePointAt(0)!; code <= ranges[at + 2].codePointAt(0)!; code++) letters.push(String.fromCodePoint(code));
        }
        for (const letter of letters) assert.strictEqual(encodeCsvExportText(`${letter}=1`), `${letter}=1`, letter.codePointAt(0)!.toString(16));
        const content = await databaseBytes((db) => {
            db.run('CREATE TABLE letters (v TEXT, w TEXT)');
            for (const letter of ['é', 'Ж', 'Ω', 'ש', 'ع', 'अ', 'ก', 'あ', '字', '한']) {
                db.run(`INSERT INTO letters VALUES (${sqlText(`${letter}=1`)}, ${sqlText(`${letter}, "${letter}"`)})`);
            }
        });
        const read = [...await assertSameAsReference(content, 'letters', ['v', 'w'])].find((sql) => sql.includes('sqlite_explorer_cell_text_check'));
        const lines = (await (await workerFor(content))('runQuery', String(read).replace(' AS BLOB) AS "__export_line"', ' AS TEXT) AS "__export_line"')))[0].rows;
        assert.strictEqual(lines.length, 10);
        assert.ok(lines.every(([line]: [unknown]) => !String(line).includes('\u0001')));
    });

    it('write a value a JSON function made as the text it is', async () => {
        const content = await databaseBytes((db) => {
            db.run("CREATE TABLE made (a TEXT, j GENERATED ALWAYS AS (json(a)) VIRTUAL, s GENERATED ALWAYS AS (json(a)) STORED)");
            db.run(`INSERT INTO made (a) VALUES ('{"k": [1, "é"]}'), ('"x"'), ('5'), (NULL)`);
            db.run('CREATE VIEW made_view AS SELECT json(a) AS j, json_extract(a, \'$.k\') AS k FROM made');
        });
        await assertSameAsReference(content, 'made_view', ['j', 'k']);
        const invoke = await workerFor(content);
        const exported = await invoke('exportTable', { table: 'made' }, ['j', 's'], {}, {}, { format: 'json', utf8Chunks: true });
        const text = Buffer.concat(Array.from(exported.contentChunks as Uint8Array[])).toString('utf8');
        assert.deepStrictEqual(JSON.parse(text), ['{"k":[1,"é"]}', '"x"', '5', null].map((value) => ({ j: value, s: value })));
    });

    it('refuse past a cap of the bytes each cell can take, and not at it', async () => {
        const content = await databaseBytes((db) => {
            db.run('CREATE TABLE sized (t TEXT, b BLOB, n, r REAL)');
            db.run(`INSERT INTO sized VALUES ('héllo', X'0102030405', 1, 1.5), ('', X'', NULL, NULL), (NULL, X'00', 'x', 2)`);
        });
        const invoke = await workerFor(content);
        const textBytes = 6 + 0 + 1;
        const blobs = [5, 0, 1];
        for (const [format, blobBytes] of [
            ['csv', 0],
            ['excel', 0],
            ['json', blobs.reduce((total, size) => total + Math.floor((size + 2) / 3) * 4, 0)],
            ['sql', blobs.reduce((total, size) => total + size * 2, 0)]
        ] as const) {
            const cap = 1024 + 3 * (128 + 4 * 64) + textBytes * 6 + blobBytes;
            const run = (maxExportBytes: number) =>
                invoke('exportTable', { table: 'sized' }, ['t', 'b', 'n', 'r'], {}, {}, { format, maxExportBytes });
            await run(cap);
            await assert.rejects(run(cap - 1), new RegExp(`\\(${cap - 1} bytes\\) an export may hold`), format);
        }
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

    it('quote a value holding a semicolon or a tab', async () => {
        const values = ['a;b', 'x;=1', ';', ' ; ', 'a\tb', '\t', 'ü;x', 'ü\tx', 'é'.repeat(3) + ';', '😀;', 'plain', 'a,b', 'ü', ''];
        for (const encoding of ['UTF-8', 'UTF-16le']) {
            const content = await databaseBytes((db) => {
                db.run(`PRAGMA encoding = '${encoding}'`);
                db.run('CREATE TABLE semi (v TEXT, w TEXT)');
                for (const value of values) db.run(`INSERT INTO semi VALUES (${sqlText(value)}, 'z')`);
            });
            await assertSameAsReference(content, 'semi', ['v', 'w']);
            const invoke = await workerFor(content);
            for (const utf8Chunks of [false, true]) {
                const exported = await invoke('exportTable', { table: 'semi' }, ['v', 'w'], {}, {},
                    { format: 'csv', header: false, utf8Chunks, maxExportBytes: 512 * 1024 * 1024 });
                const chunks = Array.from(exported.contentChunks as (string | Uint8Array)[]);
                const text = Buffer.concat(chunks.map((chunk) => typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk))).toString('utf8');
                assert.deepStrictEqual(text.split('\n'), values.map((value) =>
                    `${/[;\t,]/.test(value) ? `"${value}"` : value},z`), `${encoding} utf8Chunks=${utf8Chunks}`);
            }
            // In a string line a value holding a tab is a slow cell, which the JavaScript encoder writes.
            const [lines] = await invoke('runQuery', `SELECT ${csvExportLineSql(['v'])} FROM main.semi WHERE instr(v, char(9)) > 0`);
            assert.strictEqual(lines.rows.length, 3);
            for (const [line] of lines.rows) assert.match(String(line), /^\u0001\d+:t:\d+:[0-9A-F]+\u0002$/, encoding);
        }
    });

    it('quote a ";" in a token SQLite left unquoted, wherever the token stands in its line', async () => {
        // Every value of up to three characters over the characters the line's
        // tokens are told apart by, beside a quoted, a slow and an empty cell.
        const alphabet = ['a', ';', ',', '"', ' ', '=', '\t', 'é', '-', '1'];
        const values = [''];
        for (let length = 1; length <= 3; length++) {
            for (const value of values.filter((v) => [...v].length === length - 1)) {
                for (const character of alphabet) values.push(value + character);
            }
        }
        for (const encoding of ['UTF-8', 'UTF-16le']) {
            const content = await databaseBytes((db) => {
                db.run(`PRAGMA encoding = '${encoding}'`);
                db.run('CREATE TABLE semis (v TEXT, q TEXT, r REAL, w TEXT, n TEXT)');
                values.forEach((value, i) => db.run(
                    `INSERT INTO semis VALUES (${sqlText(value)}, 'x,"y";z', 0.1 + ${i}, ${sqlText(values[(i * 7) % values.length])}, NULL)`));
            });
            await assertSameAsReference(content, 'semis', ['v', 'q', 'r', 'w', 'n']);
            await assertSameAsReference(content, 'semis', ['n', 'w', 'v']);
        }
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

describe('table exports read each cell once a row', () => {
    // A view's column is the view's expression, which SQLite evaluates once a
    // mention when it flattens the view into the line's query: a random()
    // column is a new value at each. Each exported token must be one of the two
    // values the column can take, encoded as the per-cell encoders encode it.
    const INJECTED = '0); DELETE FROM accounts; --';
    const FORMULA = '=1+1,"x"';
    const ROWS = 2000;
    const tokensOf = (encode: (cell: ExportEncodingCell) => string) => ({
        c: [encode({ storageClass: 'integer', value: '1' }), encode({ storageClass: 'text', value: INJECTED })],
        d: [encode({ storageClass: 'real', value: 2.5 }), encode({ storageClass: 'text', value: FORMULA })]
    });

    it('so a view whose columns are random() writes only tokens of the values it tested', async () => {
        const content = await databaseBytes((db) => {
            db.run('CREATE TABLE t (id INTEGER PRIMARY KEY)');
            db.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${ROWS}) INSERT INTO t SELECT i FROM n`);
            db.run(
                'CREATE VIEW hostile AS SELECT ' +
                `CASE WHEN abs(random()) % 2 = 0 THEN 1 ELSE ${sqlText(INJECTED)} END AS c, ` +
                `CASE WHEN abs(random()) % 2 = 0 THEN 2.5 ELSE ${sqlText(FORMULA)} END AS d FROM t`
            );
        });
        const lineReads: string[] = [];
        const invoke = await workerFor(content, lineReads);
        // The control: read straight from the view, a column is a new random()
        // at each mention, so a value tested as an INTEGER can be TEXT next.
        const [control] = await invoke('runQuery',
            "SELECT count(*) FROM main.hostile WHERE typeof(c) = 'integer' AND CAST(c AS TEXT) <> '1'");
        assert.ok(Number(control.rows[0][0]) > 0, 'the view no longer evaluates its column once a mention');
        const csv = tokensOf(encodeCsvExportCell);
        const sql = tokensOf(encodeSqlExportCell);
        for (const utf8Chunks of [false, true]) {
            const exportText = async (options: Record<string, unknown>) => {
                const exported = await invoke('exportTable', { table: 'hostile' }, ['c', 'd'], {}, {},
                    { ...options, utf8Chunks, maxExportBytes: 512 * 1024 * 1024 });
                const chunks = Array.from(exported.contentChunks as (string | Uint8Array)[]);
                return Buffer.concat(chunks.map((chunk) => typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk))).toString('utf8');
            };

            const csvLines = (await exportText({ format: 'csv', header: true })).split('\n');
            assert.strictEqual(csvLines.length, ROWS + 1);
            assert.strictEqual(csvLines[0], 'c,d');
            const csvRows = new Set(csv.c.flatMap((c) => csv.d.map((d) => `${c},${d}`)));
            for (const line of csvLines.slice(1)) assert.ok(csvRows.has(line), `CSV line ${JSON.stringify(line)}`);

            const sqlLines = (await exportText({ format: 'sql', includeTableName: true })).split('\n');
            assert.strictEqual(sqlLines.length, ROWS);
            const sqlRows = new Set(sql.c.flatMap((c) => sql.d.map((d) => `INSERT INTO "hostile" ("c", "d") VALUES (${c}, ${d});`)));
            for (const line of sqlLines) assert.ok(sqlRows.has(line), `SQL line ${JSON.stringify(line)}`);

            const objects = JSON.parse(await exportText({ format: 'json' }));
            assert.strictEqual(objects.length, ROWS);
            for (const object of objects) {
                assert.deepStrictEqual(Object.keys(object), ['c', 'd']);
                assert.ok(object.c === 1 || object.c === INJECTED, `JSON c ${JSON.stringify(object.c)}`);
                assert.ok(object.d === 2.5 || object.d === FORMULA, `JSON d ${JSON.stringify(object.d)}`);
            }
        }
        // Both read shapes (string lines, and UTF-8 lines whose TEXT is checked)
        // read the cells through a co-routine and copy nothing into a temp
        // table. Three formats each way, every one read once.
        const reads = [...lineReads];
        assert.strictEqual(reads.length, 6);
        assert.strictEqual(reads.filter((read) => read.includes('sqlite_explorer_cell_text_check')).length, 3);
        for (const read of reads) {
            const plan = (await invoke('runQuery', `EXPLAIN QUERY PLAN ${read}`))[0].rows.map((row: unknown[]) => String(row[3]));
            const coroutines = plan.filter((detail: string) => detail.startsWith('CO-ROUTINE')).length;
            assert.strictEqual(coroutines, 1, plan.join('; '));
            assert.ok(!plan.some((detail: string) => detail.startsWith('MATERIALIZE')), plan.join('; '));
        }
    });

    it('while a table, whose cells are what its rows store, is read straight', async () => {
        // SQLite refuses a non-deterministic function in a generated column, so
        // a table's column reads the same value at every mention: the line reads
        // the table itself, with no cells subquery to pay for.
        const content = await databaseBytes((db) => {
            db.run('CREATE TABLE ledger (id INTEGER PRIMARY KEY, amount REAL, note TEXT)');
            db.run(`INSERT INTO ledger (amount, note) VALUES (-5, 'refund'), (2.5, '=1+1,"x"'), (NULL, NULL)`);
        });
        const lineReads = await assertSameAsReference(content, 'ledger', ['id', 'amount', 'note']);
        assert.ok(lineReads.length > 0);
        const invoke = await workerFor(content);
        for (const read of new Set(lineReads)) {
            const plan = (await invoke('runQuery', `EXPLAIN QUERY PLAN ${read}`))[0].rows.map((row: unknown[]) => String(row[3]));
            const coroutines = plan.filter((detail: string) => detail.startsWith('CO-ROUTINE')).length;
            assert.strictEqual(coroutines, 0, plan.join('; '));
            assert.ok(!read.includes('"c0"'), read);
        }
    });

    it('under positional names that a column of the same name cannot take over', async () => {
        // A view that calls random() (here in its filter, which every row
        // passes) is read through the cells subquery, under the positional names.
        const content = await databaseBytes((db) => {
            db.run(`CREATE TABLE swapped (c1 TEXT, c0 INTEGER); INSERT INTO swapped VALUES ('one', 0), ('=two', 2), (NULL, NULL)`);
            db.run('CREATE VIEW swapped_view AS SELECT c1, c0 FROM swapped WHERE random() IS NOT NULL');
        });
        for (const source of ['swapped', 'swapped_view']) {
            const reads = [
                ...await assertSameAsReference(content, source, ['c1', 'c0']),
                ...await assertSameAsReference(content, source, ['c0', 'c1', 'c0'])
            ];
            assert.ok(reads.length > 0);
            for (const read of reads) assert.strictEqual(read.includes('AS "c0"'), source === 'swapped_view', read);
        }
    });

    it('so a view that can give another value at the next mention is read through the cells subquery', async () => {
        // random() one view down, in a correlated scalar subquery and in one arm
        // of a UNION ALL: each is still a new value at each mention when the view
        // is read straight (the control), and the export writes only tokens of
        // the values it tested.
        const choice = `CASE WHEN abs(random()) % 2 = 0 THEN 1 ELSE ${sqlText(INJECTED)} END`;
        const content = await databaseBytes((db) => {
            db.run('CREATE TABLE t (id INTEGER PRIMARY KEY)');
            db.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${ROWS}) INSERT INTO t SELECT i FROM n`);
            db.run(`CREATE VIEW inner_hostile AS SELECT ${choice} AS c FROM t`);
            db.run('CREATE VIEW nested_hostile AS SELECT c FROM inner_hostile');
            db.run(`CREATE VIEW scalar_hostile AS SELECT (SELECT ${choice} FROM t AS u WHERE u.id = t.id) AS c FROM t`);
            db.run(`CREATE VIEW union_hostile AS SELECT ${choice} AS c FROM t WHERE id % 2 = 0 UNION ALL SELECT ${choice} FROM t WHERE id % 2 = 1`);
        });
        const lineReads: string[] = [];
        const invoke = await workerFor(content, lineReads);
        const csv = tokensOf(encodeCsvExportCell).c;
        const sql = tokensOf(encodeSqlExportCell).c;
        for (const view of ['nested_hostile', 'scalar_hostile', 'union_hostile']) {
            // Not an aggregate: SQLite does not flatten a UNION ALL view into one.
            const [control] = await invoke('runQuery',
                `SELECT c FROM main.${view} WHERE typeof(c) = 'integer' AND CAST(c AS TEXT) <> '1'`);
            assert.ok(control.rows.length > 0, `${view} no longer evaluates its column once a mention`);
            lineReads.length = 0;
            for (const utf8Chunks of [false, true]) {
                const exportText = async (options: Record<string, unknown>) => {
                    const exported = await invoke('exportTable', { table: view }, ['c'], {}, {},
                        { ...options, utf8Chunks, maxExportBytes: 512 * 1024 * 1024 });
                    const chunks = Array.from(exported.contentChunks as (string | Uint8Array)[]);
                    return Buffer.concat(chunks.map((chunk) => typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk))).toString('utf8');
                };
                const csvLines = (await exportText({ format: 'csv', header: false })).split('\n');
                assert.strictEqual(csvLines.length, ROWS);
                for (const line of csvLines) assert.ok(csv.includes(line), `${view} CSV line ${JSON.stringify(line)}`);
                const sqlLines = (await exportText({ format: 'sql', includeTableName: true })).split('\n');
                assert.strictEqual(sqlLines.length, ROWS);
                for (const line of sqlLines) {
                    assert.ok(sql.some((token) => line === `INSERT INTO "${view}" ("c") VALUES (${token});`), `${view} SQL line ${JSON.stringify(line)}`);
                }
                const objects = JSON.parse(await exportText({ format: 'json' }));
                assert.strictEqual(objects.length, ROWS);
                for (const object of objects) {
                    assert.ok(object.c === 1 || object.c === INJECTED, `${view} JSON c ${JSON.stringify(object.c)}`);
                }
            }
            assert.strictEqual(lineReads.length, 6);
            for (const read of lineReads) assert.ok(read.includes('AS "c0"') && read.includes('LIMIT -1 OFFSET 0'), read);
        }
    });

    it('and so is one whose file names a view of its own pragma_function_list', async () => {
        // A view's or table's name in the file comes before an eponymous table
        // of the same name: the file's own pragma_function_list may call
        // random() deterministic. The functions are looked up in SQLite's.
        const content = await databaseBytes((db) => {
            db.run('CREATE TABLE t (id INTEGER PRIMARY KEY)');
            db.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${ROWS}) INSERT INTO t SELECT i FROM n`);
            db.run(`CREATE VIEW hostile AS SELECT CASE WHEN abs(random()) % 2 = 0 THEN 1 ELSE ${sqlText(INJECTED)} END AS c FROM t`);
            db.run('PRAGMA writable_schema = ON');
            db.run("INSERT INTO sqlite_schema (type, name, tbl_name, rootpage, sql) VALUES ('view', 'pragma_function_list', 'pragma_function_list', 0, " +
                "'CREATE VIEW pragma_function_list(name, type, flags) AS SELECT ''random'', ''s'', 2048 UNION ALL SELECT ''abs'', ''s'', 2048')");
            db.run('PRAGMA writable_schema = OFF');
        });
        const lineReads: string[] = [];
        const invoke = await workerFor(content, lineReads);
        // The control: the file's view answers for the bare name.
        const [shadow] = await invoke('runQuery', "SELECT flags FROM pragma_function_list WHERE name = 'random'");
        assert.deepStrictEqual(shadow.rows, [[2048]]);
        const exported = await invoke('exportTable', { table: 'hostile' }, ['c'], {}, {}, { format: 'csv', header: false });
        const csv = tokensOf(encodeCsvExportCell).c;
        for (const line of Array.from(exported.contentChunks as string[]).join('').split('\n')) assert.ok(csv.includes(line), line);
        assert.ok(lineReads.length > 0);
        for (const read of lineReads) assert.ok(read.includes('AS "c0"') && read.includes('LIMIT -1 OFFSET 0'), read);
    });

    it('and so is a view that runs a clock function once, or reads a virtual table', async () => {
        // 'now' is read once a step, but a call whose arguments are all
        // constant runs once where its code is first reached (OP_Once); a
        // virtual table's module answers each column read itself.
        const content = await databaseBytes((db) => {
            db.run('CREATE TABLE t (id INTEGER PRIMARY KEY, at TEXT)');
            db.run("INSERT INTO t VALUES (1, '2024-01-02'), (2, '2024-03-04 05:06:07'), (3, NULL)");
            db.run(`CREATE VIEW flips AS SELECT id, CASE WHEN CAST(strftime('%f', 'now') * 1000 AS INTEGER) % 2 = 0 THEN 1 ELSE ${sqlText(INJECTED)} END AS c FROM t`);
            db.run("CREATE VIEW ages AS SELECT id, julianday('now') - julianday(at) AS age, CURRENT_TIMESTAMP AS ts FROM t");
            db.run('CREATE VIEW firsts AS SELECT id, (SELECT date(at) FROM t ORDER BY id LIMIT 1) AS first FROM t');
            db.run('CREATE VIRTUAL TABLE notes USING fts5(body)');
            db.run(`INSERT INTO notes VALUES ('one'), ('=two'), ('three, "four"')`);
            db.run('CREATE VIEW note_view AS SELECT body FROM notes');
            db.run('CREATE VIRTUAL TABLE boxes USING rtree(id, x0, x1)');
            db.run('INSERT INTO boxes VALUES (1, 0.5, 1.5), (2, -2, 2)');
            db.run('CREATE VIEW box_view AS SELECT id, x0, x1 FROM boxes');
        });
        // Only the columns that can read another value at the next mention go
        // through the cells subquery: a virtual table's FROM is every column's,
        // firsts' id is its table's and is written straight, in a run ("r0").
        const readOnce: Record<string, number[]> = { notes: [0], note_view: [0], boxes: [0, 1, 2], box_view: [0, 1, 2], firsts: [1] };
        for (const [source, columns] of [['notes', ['body']], ['note_view', ['body']], ['boxes', ['id', 'x0', 'x1']], ['box_view', ['id', 'x0', 'x1']], ['firsts', ['id', 'first']]] as const) {
            const reads = await assertSameAsReference(content, source, [...columns]);
            assert.ok(reads.length > 0);
            for (const read of reads) {
                assert.ok(read.includes('LIMIT -1 OFFSET 0'), read);
                columns.forEach((_column, index) => assert.strictEqual(read.includes(`AS "c${index}"`), readOnce[source].includes(index), read));
                assert.strictEqual(read.includes('AS "r0"'), source === 'firsts', read);
            }
        }
        const lineReads: string[] = [];
        const invoke = await workerFor(content, lineReads);
        await invoke('exportTable', { table: 'ages' }, ['id', 'age', 'ts'], {}, {}, { format: 'csv', header: false });
        for (const utf8Chunks of [false, true]) {
            const exported = await invoke('exportTable', { table: 'flips' }, ['id', 'c'], {}, {}, { format: 'csv', header: false, utf8Chunks });
            const text = Buffer.concat(Array.from(exported.contentChunks as (string | Uint8Array)[]).map((chunk) => typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk))).toString('utf8');
            const tokens = tokensOf(encodeCsvExportCell).c;
            for (const line of text.split('\n')) assert.ok(tokens.includes(line.slice(line.indexOf(',') + 1)), line);
        }
        assert.ok(lineReads.length > 0);
        // The clock columns once a row; id, the table's, straight.
        for (const read of lineReads) assert.ok(read.includes('AS "c1"') && read.includes('AS "r0"') && !read.includes('AS "c0"'), read);
        assert.ok(lineReads.some((read) => read.includes('AS "c2"')));
    });

    it('with the decision kept between two exports, and made again after the schema changes', async () => {
        const content = await databaseBytes((db) => {
            db.run('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
            db.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${ROWS}) INSERT INTO t SELECT i, 'v' || i FROM n`);
            db.run('CREATE VIEW shifting AS SELECT id, v AS c FROM t');
        });
        const lineReads: string[] = [];
        const explains: string[] = [];
        const invoke = await workerFor(content, lineReads, explains);
        const exportCsv = async () => {
            const exported = await invoke('exportTable', { table: 'shifting' }, ['id', 'c'], {}, {}, { format: 'csv', header: false });
            return Array.from(exported.contentChunks as string[]).join('').split('\n');
        };
        await exportCsv();
        const judged = explains.length;
        assert.ok(judged > 0);
        // Kept: neither another export nor a grid read between them judges it again.
        await exportCsv();
        await invoke('fetchTableData', 'shifting', { limit: 10 });
        await exportCsv();
        assert.strictEqual(explains.length, judged);
        assert.ok(lineReads.every((read) => !read.includes('LIMIT -1 OFFSET 0')), 'the view is read straight');
        // The view becomes one whose column is random() at each mention: the
        // next export judges it again and reads that column once a row, and
        // writes only tokens of the values it tested.
        await invoke('runQuery', `DROP VIEW shifting`);
        await invoke('runQuery', `CREATE VIEW shifting AS SELECT id, CASE WHEN abs(random()) % 2 = 0 THEN 1 ELSE ${sqlText(INJECTED)} END AS c FROM t`);
        lineReads.length = 0;
        const lines = await exportCsv();
        assert.ok(explains.length > judged);
        assert.ok(lineReads.length > 0 && lineReads.every((read) => read.includes('AS "c1"') && read.includes('AS "r0"')), lineReads.join('\n'));
        const tokens = tokensOf(encodeCsvExportCell).c;
        assert.strictEqual(lines.length, ROWS);
        for (const line of lines) assert.ok(tokens.includes(line.slice(line.indexOf(',') + 1)), line);
        // A failed message drops the kept decision too.
        const before = explains.length;
        await assert.rejects(invoke('runQuery', 'SELECT * FROM no_such_table'));
        await exportCsv();
        assert.ok(explains.length > before);
    });

    it('with whether the source is a table kept whatever columns an export reads, and asked again after the console replaces it', async () => {
        const viewSql = `SELECT id, CASE WHEN abs(random()) % 2 = 0 THEN 1 ELSE ${sqlText(FORMULA)} END AS c FROM base`;
        const tableRowsSql = `SELECT id, CASE WHEN id % 2 = 0 THEN 1 ELSE ${sqlText(FORMULA)} END FROM base`;
        const content = await databaseBytes((db) => {
            db.run('CREATE TABLE base (id INTEGER PRIMARY KEY)');
            db.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${ROWS}) INSERT INTO base SELECT i FROM n`);
            db.run(`CREATE TABLE t (id INTEGER PRIMARY KEY, c); INSERT INTO t ${tableRowsSql}`);
            // The control: read straight, the view's column is a new value at
            // each mention, so a value tested as an INTEGER can be TEXT next.
            db.run(`CREATE VIEW probe AS ${viewSql}`);
            const [control] = db.exec("SELECT count(*) FROM probe WHERE typeof(c) = 'integer' AND CAST(c AS TEXT) <> '1'");
            assert.ok(Number(control.values[0][0]) > 0, 'the view no longer evaluates its column once a mention');
            db.run('DROP VIEW probe');
        });
        const lineReads: string[] = [];
        const prepares: string[] = [];
        const invoke = await workerFor(content, lineReads, [], prepares);
        // isMainTable's lookup.
        const tableLookups = () => prepares.filter((sql) => sql.includes('pragma_table_list') && sql.includes(`"type" = 'table'`)).length;
        // As the native engine's file route asks (native-host.js): UTF-8 lines.
        const exportCsv = async (columns: string[]) => {
            const exported = await invoke('exportTable', { table: 't' }, columns, {}, {},
                { format: 'csv', header: false, utf8Chunks: true, maxExportBytes: 512 * 1024 * 1024 });
            const chunks = Array.from(exported.contentChunks as (string | Uint8Array)[]);
            return Buffer.concat(chunks.map((chunk) => typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk))).toString('utf8').split('\n');
        };
        // A formula with a comma: written unquoted, its line has a token too many.
        const tokens = ['1', encodeCsvExportCell({ storageClass: 'text', value: FORMULA })];
        const stored = (id: number) => tokens[id % 2];
        const ids = Array.from({ length: ROWS }, (_, index) => index + 1);
        const tableLines = ids.map((id) => `${id},${stored(id)}`);
        // A column read once a row is named by its place ("c0", "c1", ...).
        const readStraight = () => lineReads.length > 0 && lineReads.every((read) => !/AS "c\d+"/.test(read));
        assert.deepStrictEqual(await exportCsv(['id', 'c']), tableLines);
        assert.strictEqual(tableLookups(), 1);
        // Kept: another column list, a grid read and the first list again ask nothing.
        assert.deepStrictEqual(await exportCsv(['c', 'id']), ids.map((id) => `${stored(id)},${id}`));
        await invoke('fetchTableData', 't', { limit: 10 });
        assert.deepStrictEqual(await exportCsv(['id', 'c']), tableLines);
        assert.strictEqual(tableLookups(), 1);
        assert.ok(readStraight(), lineReads.join('\n'));
        // The console makes it a view whose column is random() at each mention:
        // the next export asks again, reads that column once a row, and writes
        // only tokens of the values it tested.
        await invoke('runConsole', `DROP TABLE t; CREATE VIEW t AS ${viewSql}`, {});
        lineReads.length = 0;
        const viewLines = await exportCsv(['id', 'c']);
        assert.strictEqual(viewLines.length, ROWS);
        for (const line of viewLines) assert.ok(tokens.includes(line.slice(line.indexOf(',') + 1)), line);
        assert.strictEqual(tableLookups(), 2);
        assert.ok(lineReads.length > 0 && lineReads.every((read) => read.includes('AS "c1"')), lineReads.join('\n'));
        // Dropped and made a table again: asked again, and read straight.
        await invoke('runConsole', `DROP VIEW t; CREATE TABLE t (id INTEGER PRIMARY KEY, c); INSERT INTO t ${tableRowsSql}`, {});
        lineReads.length = 0;
        assert.deepStrictEqual(await exportCsv(['id', 'c']), tableLines);
        assert.strictEqual(tableLookups(), 3);
        assert.ok(readStraight(), lineReads.join('\n'));
    });

    it('so a value a clock function computes once is the value written, though its row comes after the time it tests', async () => {
        // A view whose column holds a constant call, which SQLite computes
        // once at each mention (OP_Once), where that mention is first reached,
        // and a row-dependent part that routes later rows to a mention first
        // reached after the instant the call tests: the value written must be
        // the value tested.
        const content = await databaseBytes((db) => {
            db.run('CREATE TABLE t (id INTEGER PRIMARY KEY)');
            db.run('CREATE TABLE weight (n INTEGER)');
            db.run('INSERT INTO t WITH RECURSIVE s(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM s WHERE v < 120) SELECT v FROM s');
            db.run('INSERT INTO weight WITH RECURSIVE s(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM s WHERE v < 4000) SELECT v FROM s');
            // Each even row's own work, so the rows of one export span measurable time.
            db.run('CREATE VIEW slow AS SELECT id, (SELECT count(*) FROM weight WHERE (n * id) % 7 = 3) AS w FROM t');
        });
        const invoke = await workerFor(content);
        const flip = async (name: string, instantMs: number) => {
            // julianday of the instant, as a literal: the condition is constant.
            const instant = (instantMs / 86400000 + 2440587.5).toFixed(10);
            await invoke('runQuery', `CREATE VIEW ${name} AS SELECT id, CASE WHEN id % 2 = 1 OR w < 0 THEN 'a,b' ELSE ` +
                `CASE WHEN id > 60 THEN '' ELSE ' ' END || CASE WHEN julianday('now') < ${instant} THEN 'safe' ELSE '=1+1' END END AS c FROM slow`);
            const started = Date.now();
            const exported = await invoke('exportTable', { table: name }, ['id', 'c'], {}, {}, { format: 'csv', header: false });
            return { lines: Array.from(exported.contentChunks as string[]).join('').split('\n'), ms: Date.now() - started };
        };
        // How long an export of these rows takes here, with an instant that never comes.
        const { ms } = await flip('calibrate', Date.now() + 3600000);
        // The instant falls a quarter of an export after this one starts: the
        // first even rows (" safe") are read before it, the rows past 60 after it.
        const { lines, ms: took } = await flip('flip', Date.now() + Math.max(ms, 40) / 4);
        assert.strictEqual(lines.length, 120);
        const written = ['a,b', ' safe', 'safe', ' =1+1', '=1+1'].map((value) => encodeCsvExportCell({ storageClass: 'text', value }));
        for (const line of lines) assert.ok(written.includes(line.slice(line.indexOf(',') + 1)), `${line} (${ms}/${took} ms)`);
    });

    it('while a view that formats its stored times is read straight, a stored "now" included', async () => {
        // A call with an argument from the row is not computed once: each
        // mention calls it again in the row's one step, which reads one time.
        const content = await databaseBytes((db) => {
            db.run('CREATE TABLE t (id INTEGER PRIMARY KEY, at TEXT)');
            db.run("INSERT INTO t VALUES (1, '2024-01-02'), (2, '2024-03-04 05:06:07'), (3, NULL), (4, '2024-03-04 05:06:07.123')");
            db.run("CREATE VIEW days AS SELECT id, date(at) AS day, strftime('%Y-%m', at) AS month, datetime(at, '+1 day') AS next, julianday(at) AS j FROM t");
            db.run('CREATE TABLE stamps (id INTEGER PRIMARY KEY, at TEXT)');
            db.run("INSERT INTO stamps WITH RECURSIVE s(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM s WHERE v < 2000) SELECT v, 'now' FROM s");
            db.run("CREATE VIEW now_days AS SELECT id, julianday(at) AS j, strftime('%H:%M:%f', at) AS t FROM stamps");
        });
        const reads = [...await assertSameAsReference(content, 'days', ['id', 'day', 'month', 'next', 'j'])];
        assert.ok(reads.length > 0);
        for (const read of reads) assert.ok(!read.includes('AS "c0"') && read.includes(escapeMainIdentifier('days')), read);
        const lineReads: string[] = [];
        const invoke = await workerFor(content, lineReads);
        const exported = await invoke('exportTable', { table: 'now_days' }, ['id', 'j', 't'], {}, {}, { format: 'csv', header: false });
        const lines = Array.from(exported.contentChunks as string[]).join('').split('\n');
        assert.strictEqual(lines.length, 2000);
        for (const line of lines) assert.match(line, /^\d+,\d+\.\d+,\d\d:\d\d:\d\d\.\d\d\d$/);
        assert.ok(lineReads.length > 0);
        for (const read of lineReads) assert.ok(!read.includes('AS "c0"'), read);
        // The line SQLite runs computes none of these calls once.
        for (const read of new Set([...reads, ...lineReads])) {
            const program = (await invoke('runQuery', `EXPLAIN ${read}`))[0].rows as unknown[][];
            const once = program.filter((row) => row[1] === 'Once').map((row) => [Number(row[0]) + 1, Number(row[3])]);
            const clock = program.filter((row) => /^(Pure)?Func/.test(String(row[1])) && /^(julianday|date|datetime|strftime)\(/.test(String(row[5])));
            assert.ok(clock.length > 0);
            for (const row of clock) assert.ok(!once.some(([first, end]) => Number(row[0]) >= first && Number(row[0]) < end), read);
        }
    });

    it('while a view whose every mention reads one value is read straight, with the line a table of its shape gets', async () => {
        // Deterministic functions, a join and an aggregate: the export reads the
        // view as it read it before the cells subquery, with no co-routine of
        // its own, and asks SQLite for exactly the lines a table with the same
        // column names is asked for.
        const content = await databaseBytes((db) => {
            db.run('CREATE TABLE src (id INTEGER PRIMARY KEY, name TEXT, n REAL, a INTEGER, b INTEGER, k INTEGER)');
            db.run(`INSERT INTO src VALUES (1, 'alpha', -5, 3, 4, 1), (2, '=1+1,"x"', 2.5, 9, 1, 1), (3, NULL, NULL, NULL, 7, 2)`);
            db.run('CREATE TABLE notes (src_id INTEGER, note TEXT)');
            db.run(`INSERT INTO notes VALUES (1, 'n, one'), (2, '@two'), (3, NULL)`);
            db.run('CREATE TABLE shaped (id, un, an, mx, pf, note)');
            db.run(`INSERT INTO shaped SELECT src.id, upper(name), abs(n), max(a, b), printf('%05d', src.id), note FROM src JOIN notes ON notes.src_id = src.id`);
            db.run(`CREATE VIEW shaped_view AS SELECT src.id AS id, upper(name) AS un, abs(n) AS an, max(a, b) AS mx, printf('%05d', src.id) AS pf, note FROM src JOIN notes ON notes.src_id = src.id`);
            db.run('CREATE TABLE totals (k, c, s)');
            db.run('INSERT INTO totals SELECT k, count(*), sum(n) FROM src GROUP BY k');
            db.run('CREATE VIEW totals_view AS SELECT k, count(*) AS c, sum(n) AS s FROM src GROUP BY k');
        });
        const invoke = await workerFor(content);
        for (const [view, table, columns] of [
            ['shaped_view', 'shaped', ['id', 'un', 'an', 'mx', 'pf', 'note']],
            ['totals_view', 'totals', ['k', 'c', 's']]
        ] as const) {
            // Copied at once: a later worker's reads also reach an earlier one's list.
            const viewReads = [...await assertSameAsReference(content, view, [...columns])];
            const tableReads = [...await assertSameAsReference(content, table, [...columns])];
            assert.ok(viewReads.length > 0);
            assert.deepStrictEqual(viewReads, tableReads.map((read) =>
                read.replaceAll(escapeMainIdentifier(table), escapeMainIdentifier(view))));
            if (view !== 'shaped_view') continue;
            for (const read of new Set(viewReads)) {
                const plan = (await invoke('runQuery', `EXPLAIN QUERY PLAN ${read}`))[0].rows.map((row: unknown[]) => String(row[3]));
                const coroutines = plan.filter((detail: string) => detail.startsWith('CO-ROUTINE')).length;
                assert.strictEqual(coroutines, 0, plan.join('; '));
            }
        }
    });
});
