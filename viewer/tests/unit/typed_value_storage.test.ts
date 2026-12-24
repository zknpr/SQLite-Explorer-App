import './vscode_mock_setup';

/**
 * Text typed in the inline editor, the cell preview, Add Row and Batch Update
 * is stored as SQLite stores that text in the column, measured against SQLite
 * itself for every affinity and for STRICT tables. The one intended
 * difference: a number typed as JavaScript writes it (42, 1.5) is sent as that
 * number, so a column of no affinity holds a number and not its text.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';
import { bindableIntegerValue } from '../../src/core/integer-utils';
import { prepareBatchUpdates } from '../../core/ui/modules/batch-update-logic.js';

const utilsModulePath = '../../core/ui/modules/utils.js';

const TYPES = ['INTEGER', 'INT', 'BIGINT', 'POINT', 'NUMERIC', 'DECIMAL(10,2)', 'DATE', 'BOOLEAN', 'STRING', 'JSON',
    'REAL', 'DOUBLE', 'FLOAT', 'TEXT', 'VARCHAR(20)', 'CLOB', 'BLOB', 'ANY', ''];
const STRICT_TYPES = ['INTEGER', 'INT', 'REAL', 'TEXT', 'BLOB', 'ANY'];
const NO_AFFINITY = new Set(['BLOB', '', 'STRICT BLOB', 'STRICT ANY']);
const ADDRESS = '0xde0b295669a9fd93d5f28d9ec85e40f4cb697bae';
const TEXTS = [
    '42', '-7', '1.5', '0.1', '1e+21', '1e-7', '007', '1.10', '1.0', '5.', '.5', '+5', '+39055123456', '1e3', '1E3', '1e17',
    '9007199254740991', '9007199254740992', '9007199254740993', '-9007199254740993', '1234567890123456800',
    '9223372036854775807', '9223372036854775808', '12345678901234567890', '100000000000000000000',
    '12345678901234567.89', '0.1234567890123456789', '1.2345678901234568e18',
    '0x1F', '0b11', '0o17', ADDRESS, '12e4567', '1e400', '-1e400', 'Infinity', '-Infinity', 'NaN',
    '-0', '-0.0', ' 12 ', '\t12\n', ' 9007199254740993 ', '\u00a012', '\ufeff12', ' ', '', '12abc', '1_000', '2024-01-05', 'cafe'
];

async function withDatabase(run: (db: any) => void) {
    const SQL = await initSqlJs();
    const db: any = new SQL.Database();
    try { run(db); } finally { db.close(); }
}

/** Every column type, as [name shown, column declaration, table options]. */
const COLUMNS: Array<[string, string, string]> = [
    ...TYPES.map(type => [type, type, ''] as [string, string, string]),
    ...STRICT_TYPES.map(type => ['STRICT ' + type, type, 'STRICT'] as [string, string, string])
];

/** What SQLite holds after `value` is written to the column: its class and literal, and the value read back. */
function store(db: any, type: string, options: string, value: unknown): { stored: string; read?: unknown } {
    db.exec('DROP TABLE IF EXISTS t; CREATE TABLE t(c ' + type + ') ' + options);
    try {
        db.run('INSERT INTO t VALUES(?)', [bindableIntegerValue(value as any)]);
    } catch (error) {
        assert.match(String(error), /cannot store/);
        return { stored: 'refused' };
    }
    const [row] = db.exec('SELECT typeof(c) || char(32) || quote(c), c FROM t', undefined, { useBigInt: true })[0].values;
    return { stored: row[0], read: row[1] };
}

function sentByBatchUpdate(text: string, column: { name: string; type: string }) {
    const [update] = prepareBatchUpdates(
        [{ rowId: 1, rowIdx: 0, colIdx: 0, value: null }],
        new Map([[0, { value: text, dataset: { mode: 'value' } }]]),
        [column]
    );
    return update.value;
}

describe('text typed into a cell', () => {
    it('is stored as SQLite stores that text, whichever editor it was typed in', async () => {
        const { parseGridInputValue } = await import(utilsModulePath);
        await withDatabase(db => {
            const differences: string[] = [];
            for (const [name, type, options] of COLUMNS) {
                const column = { name: 'c', type };
                for (const text of TEXTS) {
                    const expected = store(db, type, options, text).stored;
                    for (const [editor, sent] of [
                        ['cell', parseGridInputValue(text, column)],
                        ['batch', sentByBatchUpdate(text, column)]
                    ] as Array<[string, unknown]>) {
                        const { stored, read } = store(db, type, options, sent);
                        if (stored === expected) continue;
                        // A number typed as it is written, in a column that converts nothing.
                        if (NO_AFFINITY.has(name) && typeof sent === 'number' && String(sent) === text
                            && stored.startsWith(Number.isSafeInteger(sent) ? 'integer ' : 'real ')
                            && Number(read) === sent) continue;
                        differences.push([name || '(no type)', JSON.stringify(text), editor, stored, 'SQLite: ' + expected].join(' | '));
                    }
                }
            }
            assert.deepEqual(differences, []);
        });
    });

    it('sends the same value from Batch Update as from the cell editors', async () => {
        const { parseGridInputValue } = await import(utilsModulePath);
        for (const type of TYPES) {
            for (const text of TEXTS) {
                const column = { name: 'c', type };
                assert.deepEqual(sentByBatchUpdate(text, column), parseGridInputValue(text, column), type + ' ' + JSON.stringify(text));
            }
        }
    });

    it('is shown in the grid, before any reload, as the value SQLite stored', async () => {
        const { parseGridInputValue, storedEditValue } = await import(utilsModulePath);
        await withDatabase(db => {
            const differences: string[] = [];
            for (const [name, type, options] of COLUMNS) {
                const column = { name: 'c', type, isStrictAny: name === 'STRICT ANY' };
                for (const text of TEXTS) {
                    const sent = parseGridInputValue(text, column);
                    const { stored, read } = store(db, type, options, sent);
                    if (stored === 'refused') continue;
                    const shown = storedEditValue(sent, column);
                    if (String(shown) !== String(read)) {
                        differences.push([name || '(no type)', JSON.stringify(text), String(shown), 'SQLite: ' + String(read)].join(' | '));
                    }
                }
            }
            assert.deepEqual(differences, []);
        });
    });
});
