/**
 * The SQL console's rows as SQLite's JSON lines (core/native/console-json-rows.js),
 * the native engine's console read. Every line must be exactly the text the
 * frame wrote for the row get() returned before (JSON.stringify of
 * encodeFrameValue), and every answer holding such lines exactly the text the
 * frame wrote for the answer: the console shows what it showed. The SQL runs
 * here on the vendored sql.js, whose SQLite and runtime functions
 * (sqlite_explorer_cell_text_check, sqlite_explorer_cell_pack, atan2) are the
 * native engine's build; the native lane runs the same comparison on the real
 * binary against the read it replaced.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';
import { encodeFrame, encodeFrameValue, encodeResponseFrameParts } from '../../core/native/frame-codec.js';
import { encodeTransferText } from '../../core/native/native-transfer.js';
import {
  ConsoleJsonRows,
  consoleJsonRowSql,
  encodeConsoleAnswerParts,
  readConsoleJsonLines,
  resolveConsoleJsonRows
} from '../../core/native/console-json-rows.js';

const wasmBinary = new Uint8Array(readFileSync(path.resolve(process.cwd(), 'vendor/sql.js/sql-wasm.wasm')));

async function openDatabase(): Promise<any> {
  const SQL = await initSqlJs({ wasmBinary: wasmBinary.buffer });
  assert.equal((SQL as unknown as { _sqlite_explorer_register_query_plan(): number })._sqlite_explorer_register_query_plan(), 0, 'the runtime functions register');
  return new SQL.Database();
}

const lineOf = (row: unknown[]) => JSON.stringify(encodeFrameValue(row));
const utf8 = new TextDecoder('utf-8', { fatal: true });
/** Lines as text, whether SQLite gave their UTF-8 bytes or their text. */
const textOf = (lines: unknown[] | undefined) => lines?.map((line) => line instanceof Uint8Array ? utf8.decode(line) : line);
/** What a run of text and byte parts is as UTF-8. */
const bytesOf = (parts: Array<string | Uint8Array>) => Buffer.concat(parts.map((part) => typeof part === 'string' ? Buffer.from(part, 'utf8') : Buffer.from(part)));

/** get()'s rows for the console's bounded read, an INTEGER past 2^53 as a BigInt (worker.js consoleRow). */
function referenceRows(db: any, body: string, limit: number, params: unknown[] = []): unknown[][] {
  const statement = db.prepare(`SELECT * FROM (\n${body}\n) LIMIT ${limit}`);
  try {
    if (params.length > 0) statement.bind(params);
    const rows: unknown[][] = [];
    while (statement.step()) {
      const exact = statement.get(null, { useBigInt: true });
      rows.push(statement.get().map((value: unknown, index: number) =>
        typeof exact[index] === 'bigint' && !Number.isSafeInteger(value) ? exact[index] : value));
    }
    return rows;
  } finally {
    statement.free();
  }
}

/** readConsoleJsonLines over sql.js: the shim's readFirstColumn is the line statement's first column. */
function linesOf(db: any, body: string, columnCount: number, maxRows: number, params: unknown[] = [], decode?: () => unknown[]) {
  const shim = {
    readFirstColumn(sql: string, bind: unknown[] | null) {
      if (decode && sql.startsWith('SELECT CAST(column2 AS TEXT)')) return decode();
      const statement = db.prepare(sql);
      try {
        if (bind) statement.bind(bind);
        const values: unknown[] = [];
        while (statement.step()) {
          const row = statement.get();
          assert.equal(row.length, 1);
          values.push(row[0]);
        }
        return values;
      } finally {
        statement.free();
      }
    }
  };
  return readConsoleJsonLines(shim, body, columnCount, maxRows, params);
}

const EDGE_VALUES = [
  'NULL', '0', '-1', '9007199254740991', '-9007199254740991', '9007199254740992', '-9007199254740992',
  '9223372036854775807', '-9223372036854775808',
  '0.0', '-0.0', '1.5', '11.0', '-2.5', '0.1 + 0.2', '1e15', '999999999999999.0', '1e15 - 0.5', '123456.789',
  '0.0001', '0.00011', '1e-5', '1e21', '1.5e300', '-1.5e300', '5e-324', '9e999', '-9e999', '1.0 / 3', '2.0 / 3',
  "''", "'abc'", "'~'", "'~abc'", "'~~'", "'~sqlite-explorer-negative-zero'", "'~sqlite-explorer-nan'",
  "'a\"b\\\\c'", "char(1, 2, 3, 8, 9, 10, 12, 13, 27, 31, 127)", "char(8232, 8233)", "'é漢字'", "char(128512)",
  "char(1) || 'i5' || char(2)", "char(1) || 'r0101' || char(2)", "'\\\\u0001'", "'[1,2]'", "json_object('a', 1)",
  "json_array(1, 'x')", "X''", "X'00FF'", "zeroblob(3)", "CAST(X'00' AS BLOB)"
];
// TEXT that is not plain UTF-8: a NUL, a leading BOM, U+FFFE, U+FFFF, a lone
// surrogate's bytes, bytes that are no UTF-8 at all.
const NOT_PLAIN = ["CAST(X'610062' AS TEXT)", "CAST(X'EFBBBF61' AS TEXT)", "CAST(X'EFBFBE' AS TEXT)", "CAST(X'EFBFBF' AS TEXT)", "CAST(X'EDA080' AS TEXT)", "CAST(X'C3' AS TEXT)", "CAST(X'FF' AS TEXT)"];

describe('console JSON lines on SQLite', () => {
  it('writes every plain value as the frame writes the value get() returns', async () => {
    const db = await openDatabase();
    try {
      // One column of every value, and one row of all of them.
      const column = EDGE_VALUES.map((value) => `SELECT ${value}`).join(' UNION ALL ');
      const lines = await linesOf(db, column, 1, 1000);
      assert.ok(lines, 'a column of plain values reads as lines');
      assert.deepEqual(textOf(lines.rows.lines), referenceRows(db, column, 1001).map(lineOf));
      const row = `SELECT ${EDGE_VALUES.map((value, index) => `${value} AS v${index}`).join(', ')}`;
      const wide = await linesOf(db, row, EDGE_VALUES.length, 1000);
      assert.deepEqual(textOf(wide?.rows.lines), referenceRows(db, row, 1001).map(lineOf));
    } finally {
      db.close();
    }
  });

  it('keeps a stored value, a column of a table and a negative zero exact', async () => {
    const db = await openDatabase();
    try {
      db.exec('CREATE TABLE t (a, b REAL, c INTEGER, d TEXT, e BLOB)');
      db.exec("INSERT INTO t VALUES (-0.0, -0.0, 9007199254740993, '~x', X'01'), (0.1 + 0.2, 1e300, -5, 'plain', NULL), (NULL, 2.0, 7, 'é', X'')");
      for (const body of ['SELECT * FROM t', 'SELECT a, b, a * 1.0, -a, c * 1.0 FROM t', 'SELECT -0.0, 0.0, -(0.0), 0.0 * -1']) {
        const count = db.exec(`SELECT * FROM (${body}) LIMIT 1`)[0].columns.length;
        assert.deepEqual(textOf((await linesOf(db, body, count, 1000))?.rows.lines), referenceRows(db, body, 1001).map(lineOf), body);
      }
    } finally {
      db.close();
    }
  });

  it('gives a UTF-8 database\u2019s lines as their bytes, and reads a UTF-16 one\u2019s as text', async () => {
    const SQL = await initSqlJs({ wasmBinary: wasmBinary.buffer });
    (SQL as unknown as { _sqlite_explorer_register_query_plan(): number })._sqlite_explorer_register_query_plan();
    for (const encoding of ['UTF-8', 'UTF-16le', 'UTF-16be']) {
      const db = new SQL.Database();
      try {
        db.exec(`PRAGMA encoding = '${encoding}'; CREATE TABLE t (a, b); INSERT INTO t VALUES ('é~x', 1.5), ('~é', X'41'), (char(1, 2), -0.0)`);
        const read = await linesOf(db, 'SELECT a, b, a || b FROM t', 3, 10);
        assert.ok(read, encoding);
        assert.ok(read.rows.lines.every((line) => encoding === 'UTF-8' ? line instanceof Uint8Array : typeof line === 'string'), encoding);
        assert.deepEqual(textOf(read.rows.lines), referenceRows(db, 'SELECT a, b, a || b FROM t', 11).map(lineOf), encoding);
      } finally {
        db.close();
      }
    }
  });

  it('has the binding decode TEXT that is not plain UTF-8, as it decodes that TEXT', async () => {
    const db = await openDatabase();
    try {
      for (const value of NOT_PLAIN) {
        for (const body of [`SELECT 1, ${value}, '~' || ${value}, ${value} || 'x'`, `SELECT ${value} UNION ALL SELECT 'ok' UNION ALL SELECT ${value}`]) {
          const count = db.exec(`SELECT * FROM (${body}) LIMIT 1`)[0].columns.length;
          const read = await linesOf(db, body, count, 10);
          assert.ok(read, body);
          assert.deepEqual(textOf(read.rows.lines), referenceRows(db, body, 11).map(lineOf), body);
        }
      }
      // A decode that does not answer each mark refuses the lines.
      const read = await linesOf(db, `SELECT ${NOT_PLAIN[0]}`, 1, 10, [], () => [] as unknown[]);
      assert.equal(read, null);
    } finally {
      db.close();
    }
  });

  it('names columns by position: duplicates, integer-like names and over 100 columns', async () => {
    const db = await openDatabase();
    try {
      const bodies: [string, number][] = [
        ['SELECT 1 AS a, 2 AS a, 3 AS "1", 4 AS "0", 5 AS b', 5],
        [`SELECT ${Array.from({ length: 150 }, (_, index) => `${index % 3 === 0 ? `'t${index}'` : index % 3 === 1 ? index : `${index}.5`} AS x`).join(', ')}`, 150],
        ['VALUES (1, 2), (3, 4)', 2],
        ['WITH w(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM w WHERE x < 50) SELECT x, x * 0.5 FROM w ORDER BY x DESC', 2]
      ];
      for (const [body, count] of bodies) {
        const read = await linesOf(db, body, count, 1000);
        assert.deepEqual(textOf(read?.rows.lines), referenceRows(db, body, 1001).map(lineOf), body.slice(0, 80));
      }
    } finally {
      db.close();
    }
  });

  it('binds the run’s parameters, and caps the rows as the bounded read does', async () => {
    const db = await openDatabase();
    try {
      const body = 'SELECT value, value * 2.5, ?1 || value FROM generate_series(1, 30) WHERE value > ?2';
      // generate_series is not in every build; a table stands in.
      db.exec('CREATE TABLE n (value INTEGER); WITH s(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM s WHERE x < 30) INSERT INTO n SELECT x FROM s');
      const read = body.replace('generate_series(1, 30)', 'n');
      for (const maxRows of [1, 9, 10, 11, 1000]) {
        const lines = await linesOf(db, read, 3, maxRows, ['p', 20]);
        const rows = referenceRows(db, read, maxRows + 1, ['p', 20]);
        assert.equal(lines?.truncated, rows.length > maxRows, `maxRows ${maxRows}`);
        assert.deepEqual(textOf(lines?.rows.lines), rows.slice(0, maxRows).map(lineOf), `maxRows ${maxRows}`);
      }
      // A body whose column count is not the statement's, and one that names
      // the line statement's own CTE, do not compile: read the usual way.
      assert.equal(await linesOf(db, 'SELECT 1, 2', 3, 10), null);
      assert.equal(await linesOf(db, 'SELECT * FROM "__sqlx_console_rows"', 1, 10), null);
    } finally {
      db.close();
    }
  });

  it('evaluates each value once, whatever its line mentions it', async () => {
    const db = await openDatabase();
    try {
      // random() is tested for its type and written from one evaluation: the
      // line holds an INTEGER's digits, never another call's.
      const read = await linesOf(db, 'SELECT random(), random() * 1.0', 2, 1000);
      assert.ok(read);
      const [line] = textOf(read.rows.lines) as string[];
      assert.match(line, /^\[(?:-?\d+|\{"__type":"BigInt","decimal":"-?\d+"\}),-?\d+(?:\.\d+)?(?:e[+-]\d+)?\]$/);
    } finally {
      db.close();
    }
  });
});

describe('console JSON line marks', () => {
  const pack = (value: number) => {
    const bytes = new Uint8Array(16);
    bytes.set([1, 1, 15, 0, 0, 0, 2]);
    new DataView(bytes.buffer).setFloat64(7, value, true);
    return Buffer.from(bytes).toString('hex').toUpperCase();
  };
  const flagged = (text: string) => `\u0001${text}`;

  it('writes a marked value as the codec writes it', () => {
    const cases: [string, unknown][] = [
      [`\u0001i9007199254740993\u0002`, 9007199254740993n],
      [`\u0001i-9223372036854775808\u0002`, -9223372036854775808n],
      [`\u0001r${pack(-0)}\u0002`, -0],
      [`\u0001r${pack(Infinity)}\u0002`, Infinity],
      [`\u0001r${pack(-Infinity)}\u0002`, -Infinity],
      [`\u0001r${pack(0.1 + 0.2)}\u0002`, 0.1 + 0.2],
      [`\u0001r${pack(5e-324)}\u0002`, 5e-324],
      [`\u0001b\u0002`, new Uint8Array(0)],
      [`\u0001b00FF7F\u0002`, new Uint8Array([0, 255, 127])]
    ];
    for (const [mark, value] of cases) {
      assert.deepEqual(resolveConsoleJsonRows([flagged(`[1,${mark},"x"]`)]), [lineOf([1, value, 'x'])], mark);
    }
    assert.deepEqual(resolveConsoleJsonRows(['[1,"\\u0001"]', flagged(`[\u0001b01\u0002,\u0001i9007199254740992\u0002]`)]),
      ['[1,"\\u0001"]', lineOf([new Uint8Array([1]), 9007199254740992n])]);
    // The same lines as UTF-8 bytes stay bytes.
    const encoder = new TextEncoder();
    // Byte lines carry no flag: their marks are found by indexOf.
    assert.deepEqual(textOf(resolveConsoleJsonRows([encoder.encode('[1,"é"]'), encoder.encode(`["é",\u0001b01\u0002]`)]) ?? undefined),
      ['[1,"é"]', lineOf(['é', new Uint8Array([1])])]);
    assert.equal(resolveConsoleJsonRows([encoder.encode('[\u0001bff\u0002]')]), null);
    assert.equal(resolveConsoleJsonRows([encoder.encode('[1,\u0002]')]), null);
    // A byte line with a mark that is not UTF-8 is refused.
    assert.equal(resolveConsoleJsonRows([new Uint8Array([0x5b, 1, 0x62, 2, 0xc3, 0x5d])]), null);
  });

  it('answers a line of bytes the same with the runtime\u2019s hex and base64 as without them', () => {
    const { prototype } = Uint8Array;
    const added: Array<[object, string, (this: any, ...args: any[]) => unknown]> = [
      [Uint8Array, 'fromHex', (hex: string) => {
        if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) throw new SyntaxError('not hex');
        return new Uint8Array(Buffer.from(hex, 'hex'));
      }],
      [prototype, 'toBase64', function () {
        encoded++;
        return Buffer.from(this.buffer, this.byteOffset, this.byteLength).toString('base64');
      }]
    ];
    let encoded = 0;
    const withEncoders = <T>(present: boolean, run: () => T): T => {
      const before = added.map(([owner, name]) => Object.getOwnPropertyDescriptor(owner, name));
      try {
        for (const [owner, name, value] of added) Object.defineProperty(owner, name, { configurable: true, writable: true, value: present ? value : undefined });
        return run();
      } finally {
        added.forEach(([owner, name], index) => {
          if (before[index]) Object.defineProperty(owner, name, before[index]!);
          else delete (owner as Record<string, unknown>)[name];
        });
      }
    };
    const encoder = new TextEncoder();
    const long = Buffer.from(Uint8Array.from({ length: 70_001 }, (_, index) => (index * 13 + (index >>> 8)) & 255)).toString('hex').toUpperCase();
    const pieces: Array<string | Uint8Array> = [
      '[', ']', ',', 'null', '12', '"\u00e9\u{1F600}"', '"\\u0001\\u0002"', '\u0001b\u0002', '\u0001b00FF7F80\u0002', `\u0001b${long}\u0002`,
      '\u0001i9007199254740993\u0002', '\u0001t41FF\u0002', '\u0001', '\u0002', '\u0001b', '\u0001bff\u0002', '\u0001b0\u0002', '\u0001bzz\u0002',
      '\u0001x00\u0002', '\u0001b00\u000100\u0002', '\u0001b0\u00e9\u0002', new Uint8Array([0xc3]), new Uint8Array([0xef, 0xbb, 0xbf])
    ];
    let seed = 11;
    const pick = (count: number) => (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) % count;
    const lines = [[encoder.encode(`[1,\u0001b00FF\u0002,"\u00e9",\u0001b\u0002,\u0001b${long}\u0002]`)], [encoder.encode('[1]'), encoder.encode('[\u0001b01\u0002]'), encoder.encode('[\u0001t41\u0002]')]];
    for (let index = 0; index < 4000; index++) {
      // Mostly lines that read: the pieces from '\u0001' on break one.
      lines.push(Array.from({ length: 1 + pick(2) }, () => Buffer.concat(Array.from({ length: 1 + pick(5) }, () => {
        const piece = pieces[pick(3) === 0 ? pick(pieces.length) : pick(12)];
        return typeof piece === 'string' ? encoder.encode(piece) : piece;
      }))).map((line) => new Uint8Array(line)));
    }
    const decode = (list: Uint8Array[]) => list.map((bytes) => `<${bytes.length}>`);
    let answered = 0;
    for (const group of lines) {
      const text = withEncoders(false, () => resolveConsoleJsonRows(group, decode));
      const bytes = withEncoders(true, () => resolveConsoleJsonRows(group, decode));
      assert.equal(bytes === null, text === null);
      if (text === null) continue;
      answered++;
      assert.deepEqual(bytes!.map((line) => Buffer.from(line as Uint8Array).toString('hex')), text.map((line) => Buffer.from(line as Uint8Array).toString('hex')));
    }
    assert.ok(answered > 500 && answered < lines.length - 500, `${answered} of ${lines.length} read`);
    assert.ok(encoded > 500, 'BLOBs went through the encoders');
  });

  it('refuses a line whose marks do not read, and TEXT that is not plain UTF-8', () => {
    for (const line of [
      `[\u0001x\u0002]`, `[\u0001b0\u0002]`, `[\u0001b0g\u0002]`, `[\u0001bff\u0002]`, `[\u0001i1.5\u0002]`, `[\u0001i\u0002]`,
      `[\u0001r0102\u0002]`, `[\u0001z00\u0002]`, `[\u0001b00]`, `[\u0002]`, `[\u0001\u0001b00\u0002\u0002]`, `[\u0001b\u0001b00\u0002\u0002]`,
      `[\u0001r${pack(1).replace(/^0101/, '0201')}\u0002]`
    ]) {
      assert.equal(resolveConsoleJsonRows([flagged(line)]), null, JSON.stringify(line));
    }
    assert.equal(resolveConsoleJsonRows([42 as unknown as string]), null);
  });
});

describe('the console answer with JSON lines', () => {
  const rows: unknown[][] = [
    [null, 1, -0, 1.5, 9007199254740992, 'x', '~x', '~sqlite-explorer-negative-zero', new Uint8Array([1, 2]), Infinity, NaN],
    ['a\u0001b', 'é', '\u2028', 'lone \ud800', 0, -1e21, 5e-324]
  ];
  // The rows each set of lines was written from: what the answer held before.
  // Lines as text, as UTF-8 bytes, and both in one set, as resolved lines are.
  const sources = new WeakMap<ConsoleJsonRows, unknown[][]>();
  let form = 0;
  const linesFor = (list: unknown[][]) => {
    const kind = form++ % 3;
    const lines = new ConsoleJsonRows(list.map(lineOf).map((line, index) => kind === 0 || (kind === 2 && index % 2 === 0) ? line : new TextEncoder().encode(line)));
    sources.set(lines, list);
    return lines;
  };

  it('is the text the frame wrote for the same answer with its rows', () => {
    const answers = [
      { results: [{ headers: ['a', 'a', '1'], rows: linesFor(rows), truncated: false }], statementsSkipped: false, mutated: false, changes: 0, durationMs: 3 },
      { results: [
        { headers: ['x'], rows: linesFor(rows.slice(0, 1)), truncated: true },
        { headers: ['y', 'z'], rows: [[1, 'plain']], truncated: false },
        { headers: [], rows: linesFor([]), truncated: false }
      ], statementsSkipped: true, mutated: true, changes: 2, durationMs: 0, pendingAtEnd: true, rolledBack: null, notice: undefined, extra: () => 1 },
      { results: [], error: 'statement 1: no such table', multiStatement: false, statementsSkipped: false, mutated: false, changes: 0, durationMs: 1 },
      { results: [{ headers: ['__proto__'], rows: linesFor(rows), truncated: false, __proto__: 'kept' }], durationMs: -0 }
    ];
    for (const answer of answers) {
      const withRows = {
        ...answer,
        results: answer.results.map((result: any) => result.rows instanceof ConsoleJsonRows
          ? { ...result, rows: sources.get(result.rows) }
          : result)
      };
      const expected = JSON.stringify(encodeFrameValue(withRows));
      assert.equal(bytesOf(encodeConsoleAnswerParts(answer)).toString('utf8'), expected);
      // Anything else that encodes the answer writes the same text.
      assert.equal(encodeTransferText(answer), expected);
      assert.equal(JSON.stringify(encodeFrameValue(answer)), expected);
      // The frame built from the parts is the frame encodeFrame writes, and refuses as it does.
      const more = { nativeSession: { open: true } };
      const message = { channel: 'rpc', content: { kind: 'response', messageId: 'rpc_7', success: true, data: withRows, ...more } };
      assert.deepEqual(Buffer.from(encodeResponseFrameParts('rpc_7', encodeConsoleAnswerParts(answer), undefined, more)), Buffer.from(encodeFrame(message)));
      const limit = encodeFrame(message).length - 5;
      const refusal = (call: () => unknown) => { try { call(); } catch (error) { return JSON.stringify(error, Object.getOwnPropertyNames(error as object).filter((key) => key !== 'stack')); } return 'fits'; };
      assert.equal(refusal(() => encodeResponseFrameParts('rpc_7', encodeConsoleAnswerParts(answer), { maxFrameBytes: limit }, more)), refusal(() => encodeFrame(message, { maxFrameBytes: limit })));
    }
  });

  it('cuts as the console cuts an answer over the frame', () => {
    const lines = linesFor(rows);
    assert.equal(lines.length, 2);
    const cut = lines.slice(0, 1);
    assert.ok(cut instanceof ConsoleJsonRows);
    assert.deepEqual(textOf(cut.lines), [lineOf(rows[0])]);
    assert.equal(lines.length, 2, 'the cut leaves the rows it came from as they were');
    assert.equal(Object.prototype.toString.call(lines), '[object ConsoleJsonRows]');
  });

  it('writes an answer without lines as the codec does', () => {
    for (const answer of [{ results: [{ headers: ['a'], rows: [[1n, new Uint8Array([9])]], truncated: false }] }, { results: 'no' }, [1, 2], null, 'text', { a: undefined }]) {
      assert.deepEqual(encodeConsoleAnswerParts(answer), [JSON.stringify(encodeFrameValue(answer))]);
    }
  });
});

describe('the line statement', () => {
  it('refuses a shape it cannot read and groups concat() within its argument limit', () => {
    assert.throws(() => consoleJsonRowSql('SELECT 1', 0, 10), RangeError);
    assert.throws(() => consoleJsonRowSql('SELECT 1', 1, 0), RangeError);
    assert.throws(() => consoleJsonRowSql('SELECT 1', 1.5, 10), RangeError);
    const sql = consoleJsonRowSql('SELECT 1', 400, 10);
    // Each concat() call: at most 100 arguments at its own nesting level.
    for (let at = sql.indexOf('concat('); at >= 0; at = sql.indexOf('concat(', at + 1)) {
      let depth = 0;
      let commas = 0;
      let quoted = false;
      for (let index = at + 'concat('.length; index < sql.length; index++) {
        const ch = sql[index];
        if (ch === "'") quoted = !quoted;
        if (quoted) continue;
        if (ch === '(') depth++;
        else if (ch === ')') { if (depth === 0) break; depth--; }
        else if (ch === ',' && depth === 0) commas++;
      }
      assert.ok(commas < 100, `${commas + 1} arguments`);
    }
    assert.match(consoleJsonRowSql('SELECT 1 -- note', 1, 7), /\(\nSELECT 1 -- note\n\) LIMIT 7 OFFSET 0\)/);
  });
});
