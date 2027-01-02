/*
 * Sanitizer and differential driver for src/runtime/query-plan.c.
 *
 * Built with -fsanitize=address,undefined against the pinned SQLite
 * amalgamation (SQLITE_CORE, so the helpers register as an auto extension).
 * It calls every grid helper with generated argument lists over values of
 * every storage class, read three ways (bound parameters, table columns, and
 * columns of a co-routine subquery, which is how engines read a page), in
 * UTF-8 and UTF-16 databases. Besides the sanitizers it checks:
 *   - cell_pack: the BLOB parses under the documented layout and its
 *     descriptor and text areas end exactly where the header says, and each
 *     REAL's text is SQLite's own CAST(x AS TEXT), for doubles and for
 *     integers SQLite holds as REAL (MEM_IntReal) of any magnitude;
 *   - cell_preview: equals the SQL it replaced (substr / whole value);
 *   - like_any: 1 or 0 agrees with OR-ed LIKE '%needle%' ESCAPE '\';
 *   - console_row: equals the SQL expression it stands in for
 *     (core/native/console-json-rows.js cellSql, its REAL mark written as the
 *     function writes it), and refuses a database that is not UTF-8;
 *   - key_order: answers as the window-function read it stands in for
 *     (worker.js primaryKeyOrderScanSql) over row sequences, every pair of a
 *     list of near neighbours and WITHOUT ROWID tables read through their key
 *     b-tree, in all three encodings, and frees what it holds when a read is
 *     interrupted (check_key_orders below);
 *   - keep_*: gives back every kept value as it was stored, whatever became
 *     of the transaction and the connection it was kept from; refuses a call
 *     without the token; and a copy that fails, a full one included, leaves
 *     the caller's transaction and the copies before it alone (check_keep);
 *   - file_read: 0 for every file that answers, an empty one included, and
 *     the read's own code for one that does not, also where SQLite still
 *     answers the database from its cache (check_file_read).
 * The SQL oracles run in UTF-8 databases only, where engines use them.
 */
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "sqlite3.h"

int sqlite_explorer_register_query_plan(void);

static uint64_t rng_state;
static uint64_t rng(void) {
    /* xorshift64*: full 2^64-1 period, no float arithmetic. */
    rng_state ^= rng_state >> 12;
    rng_state ^= rng_state << 25;
    rng_state ^= rng_state >> 27;
    return rng_state * 0x2545F4914F6CDD1DULL;
}
static unsigned pick(unsigned n) { return (unsigned) (rng() % n); }

static long failures, statements, rows_checked, packs_checked, previews_checked, likes_checked, likes_decided, real_texts_checked, console_rows_checked;
static uint64_t distinct_hash;
static long distinct_inputs;
#define SEEN_SLOTS (1u << 20)
static uint64_t *seen;

static void note_input(const char *sql, uint64_t bind_hash) {
    uint64_t h = 1469598103934665603ULL ^ bind_hash;
    for (const char *p = sql; *p; p++) h = (h ^ (unsigned char) *p) * 1099511628211ULL;
    unsigned slot = (unsigned) (h & (SEEN_SLOTS - 1));
    for (unsigned probe = 0; probe < 64; probe++) {
        uint64_t *at = &seen[(slot + probe) & (SEEN_SLOTS - 1)];
        if (*at == h) return;
        if (!*at) { *at = h; distinct_inputs++; return; }
    }
    distinct_inputs++;
}

static void fail(const char *what, const char *sql) {
    failures++;
    fprintf(stderr, "FAIL: %s\n  sql: %s\n", what, sql);
}

/* ---- value generation ---------------------------------------------------- */

static int gen_bytes(unsigned char *out, int cap) {
    static const int sizes[] = { 0, 0, 1, 2, 3, 4, 5, 7, 8, 15, 16, 17, 31, 63, 64, 65, 255, 256, 257, 300 };
    int n = sizes[pick(sizeof sizes / sizeof *sizes)];
    if (pick(40) == 0) n = 1000 + (int) pick(70000);
    if (n > cap) n = cap;
    unsigned mode = pick(8);
    for (int i = 0; i < n; ) {
        unsigned m = mode == 7 ? pick(7) : mode;
        if (m == 0) out[i++] = (unsigned char) (0x20 + pick(0x5f));              /* ASCII */
        else if (m == 1) out[i++] = (unsigned char) "0123456789-+.eEinfINF"[pick(21)]; /* numeric alphabet */
        else if (m == 2) {                                                        /* valid 2-4 byte scalar */
            unsigned kind = pick(3);
            unsigned cp = kind == 0 ? 0x80 + pick(0x780) : kind == 1 ? 0x800 + pick(0xf7ff) : 0x10000 + pick(0x100000);
            if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xe000;
            unsigned char buf[4]; int len;
            if (cp < 0x800) { buf[0] = 0xc0 | (cp >> 6); buf[1] = 0x80 | (cp & 0x3f); len = 2; }
            else if (cp < 0x10000) { buf[0] = 0xe0 | (cp >> 12); buf[1] = 0x80 | ((cp >> 6) & 0x3f); buf[2] = 0x80 | (cp & 0x3f); len = 3; }
            else { buf[0] = 0xf0 | (cp >> 18); buf[1] = 0x80 | ((cp >> 12) & 0x3f); buf[2] = 0x80 | ((cp >> 6) & 0x3f); buf[3] = 0x80 | (cp & 0x3f); len = 4; }
            for (int k = 0; k < len && i < n; k++) out[i++] = buf[k];
        }
        else if (m == 3) out[i++] = (unsigned char) pick(256);                    /* any byte */
        else if (m == 4) out[i++] = (unsigned char) (0x80 + pick(0x80));          /* high bytes only */
        else if (m == 5) out[i++] = pick(6) == 0 ? 0 : (unsigned char) (0x41 + pick(26)); /* NULs */
        else {                                                                    /* edge sequences */
            static const unsigned char edges[][4] = {
                { 0xef, 0xbb, 0xbf, 3 }, { 0xef, 0xbf, 0xbe, 3 }, { 0xef, 0xbf, 0xbf, 3 }, { 0xed, 0xa0, 0x80, 3 },
                { 0xc0, 0x80, 0, 2 }, { 0xe0, 0x80, 0x80, 3 }, { 0xf4, 0x90, 0x80, 3 }, { 0xf0, 0x9f, 0x98, 3 },
                { 0xc2, 0, 0, 1 }, { 0xe2, 0x82, 0, 2 }, { 0xff, 0, 0, 1 }, { 0x25, 0, 0, 1 }, { 0x5f, 0, 0, 1 }, { 0x5c, 0, 0, 1 } };
            const unsigned char *e = edges[pick(sizeof edges / sizeof *edges)];
            for (int k = 0; k < e[3] && i < n; k++) out[i++] = e[k];
        }
    }
    return n;
}

static const sqlite3_int64 int_edges[] = { 0, 1, -1, 28, 127, 255, 256, 65535, 2147483647LL, -2147483648LL, 2147483648LL,
    9007199254740992LL, 9007199254740993LL, INT64_MAX, INT64_MIN, 1730000000000LL };
static const double real_edges[] = { 0.0, -0.0, 0.1, 1.0, 5.0, -2.5, 1e308, 5e-324, 1.0 / 3.0, INFINITY, -INFINITY, 9.6529377952984946e+282,
    1e15, 1e16, 123456789.123456789, 4.9406564584124654e-324 };

#define SCRATCH (128 * 1024)
static unsigned char scratch[SCRATCH];

/* Bind one generated value and fold it into the input hash. utf16: database encoding is UTF-16. */
static void bind_value(sqlite3_stmt *stmt, int index, uint64_t *hash) {
    unsigned kind = pick(12);
    *hash = (*hash ^ kind) * 1099511628211ULL;
    if (kind == 0) sqlite3_bind_null(stmt, index);
    else if (kind <= 2) { sqlite3_int64 v = pick(3) ? int_edges[pick(sizeof int_edges / sizeof *int_edges)] : (sqlite3_int64) rng();
        *hash = (*hash ^ (uint64_t) v) * 1099511628211ULL; sqlite3_bind_int64(stmt, index, v); }
    else if (kind <= 4) { double v = real_edges[pick(sizeof real_edges / sizeof *real_edges)];
        uint64_t bits; memcpy(&bits, &v, 8); *hash = (*hash ^ bits) * 1099511628211ULL; sqlite3_bind_double(stmt, index, v); }
    else if (kind == 5) { int n = (int) pick(3) ? (int) pick(4096) : 0; *hash = (*hash ^ (uint64_t) n) * 1099511628211ULL; sqlite3_bind_zeroblob(stmt, index, n); }
    else {
        int n = gen_bytes(scratch, SCRATCH);
        for (int i = 0; i < n; i++) *hash = (*hash ^ scratch[i]) * 1099511628211ULL;
        if (kind <= 9) sqlite3_bind_text(stmt, index, (const char *) scratch, n, SQLITE_TRANSIENT);
        else sqlite3_bind_blob(stmt, index, scratch, n, SQLITE_TRANSIENT);
    }
}

/* ---- oracles ------------------------------------------------------------- */

static uint32_t get_u32(const unsigned char *p) { return (uint32_t) p[0] | (uint32_t) p[1] << 8 | (uint32_t) p[2] << 16 | (uint32_t) p[3] << 24; }

/* Walk a pack under the documented layout; every read is bounds-checked here,
 * so a layout the reader could run past is reported instead of trusted. */
static const char *check_pack(const unsigned char *pack, sqlite3_int64 size, int expected_values) {
    if (!pack || size < 6) return "pack shorter than its header";
    if (pack[0] != 1) return "unexpected version";
    if (pack[1] != expected_values) return "value count differs from the argument count";
    sqlite3_int64 text_offset = get_u32(pack + 2), at = 6, area = 0;
    if (text_offset < 6 || text_offset > size) return "text area offset outside the pack";
    for (int index = 0; index < expected_values; index++) {
        if (at >= text_offset) return "descriptor area ends before its values";
        unsigned tag = pack[at++];
        sqlite3_int64 need = 0, inline_bytes = 0;
        if (tag == 0) need = 0;
        else if (tag == 1) need = 8;
        else if (tag == 2) { if (at + 9 > text_offset) return "REAL descriptor truncated"; inline_bytes = pack[at + 8]; if (inline_bytes < 1) return "empty REAL text"; need = 9; }
        else if (tag == 3) { if (at + 8 > text_offset) return "tag 3 truncated"; if (get_u32(pack + at) > get_u32(pack + at + 4)) return "tag 3 UTF-16 length exceeds bytes"; area += get_u32(pack + at + 4); need = 8; }
        else if (tag == 4 || tag == 7) { if (at + 4 > text_offset) return "tag 4/7 truncated"; inline_bytes = get_u32(pack + at); need = 4; }
        else if (tag == 5) { if (at + 12 > text_offset) return "tag 5 truncated"; if (get_u32(pack + at + 8) > get_u32(pack + at)) return "tag 5 preview longer than the value"; area += get_u32(pack + at + 8); need = 12; }
        else if (tag == 6 || tag == 8) { if (at + 8 > text_offset) return "tag 6/8 truncated"; inline_bytes = get_u32(pack + at + 4); if (inline_bytes > get_u32(pack + at)) return "tag 6/8 preview longer than the value"; need = 8; }
        else return "unknown tag";
        at += need + inline_bytes;
        if (at > text_offset) return "descriptor runs into the text area";
    }
    if (at != text_offset) return "descriptor area does not end at the text offset";
    if (text_offset + area != size) return "text area does not end at the pack's end";
    return 0;
}

/* ---- statement generation ------------------------------------------------ */

static const char *limit_literals[] = { "0", "1", "2", "3", "4", "7", "8", "16", "64", "255", "256", "1000", "65536", "2147483647",
    "-1", "2147483648", "NULL", "'8'", "1.5", "x'01'", "9223372036854775807" };
static const char *good_limits[] = { "0", "1", "2", "3", "4", "7", "8", "16", "64", "255", "256", "1000", "65536", "2147483647" };
static const char *columns[] = { "a", "b", "c", "d", "e", "f", "g", "h" };
static const char *sources[] = {
    " FROM t",
    " FROM (SELECT * FROM t LIMIT -1 OFFSET 0)",
    " FROM (SELECT * FROM t ORDER BY a, b LIMIT -1 OFFSET 0)",
    " FROM t ORDER BY h, g",
    ""
};

struct sql { char *text; size_t length, cap; };
static void add(struct sql *s, const char *piece) {
    size_t n = strlen(piece);
    if (s->length + n + 1 > s->cap) { s->cap = (s->length + n + 1) * 2; s->text = realloc(s->text, s->cap); if (!s->text) abort(); }
    memcpy(s->text + s->length, piece, n + 1);
    s->length += n;
}

/* Appends `count` value arguments; returns how many '?' it used. from_table: column refs allowed. */
static int add_values(struct sql *s, int count, int from_table, int *binds) {
    for (int i = 0; i < count; i++) {
        add(s, ", ");
        if (from_table && pick(4)) add(s, columns[pick(8)]);
        else { add(s, "?"); (*binds)++; }
    }
    return count;
}

static int value_count(void) {
    static const int counts[] = { 1, 1, 2, 3, 5, 8, 13, 50, 99, 100, 100, 101, 102, 126, 127, 0 };
    return counts[pick(sizeof counts / sizeof *counts)];
}

static void run_statement(sqlite3 *db, int utf8_db) {
    struct sql s = { 0, 0, 0 };
    int binds = 0, values = 0, kind = (int) pick(100), oracle = 0, like_shape = 0;
    int source = (int) pick(5), from_table = sources[source][0] != 0;
    const char *limit = 0, *characters = 0;
    add(&s, "SELECT ");
    if (kind < 30) {            /* cell_pack */
        int strict = pick(8) != 0;
        limit = strict ? good_limits[pick(14)] : limit_literals[pick(21)];
        characters = strict ? good_limits[pick(14)] : limit_literals[pick(21)];
        values = value_count();
        add(&s, "sqlite_explorer_cell_pack("); add(&s, limit); add(&s, ", "); add(&s, characters);
        add_values(&s, values, from_table, &binds);
        add(&s, ")");
        oracle = strict && values >= 1 && values <= 100 ? 1 : 0;
    } else if (kind < 50) {     /* cell_preview with its SQL equivalent */
        int strict = pick(8) != 0;
        limit = strict ? good_limits[pick(14)] : limit_literals[pick(21)];
        characters = strict ? good_limits[pick(14)] : limit_literals[pick(21)];
        const char *v = from_table ? columns[pick(8)] : "?1";
        if (!from_table) binds = 1;
        char buf[1024];
        snprintf(buf, sizeof buf,
            "hex(sqlite_explorer_cell_preview(%s, %s, %s)), typeof(sqlite_explorer_cell_preview(%s, %s, %s)), "
            "hex(CASE WHEN typeof(%s) = 'text' AND octet_length(%s) > %s THEN substr(%s, 1, %s) "
            "WHEN typeof(%s) = 'blob' AND octet_length(%s) > %s THEN substr(%s, 1, %s) ELSE %s END), "
            "typeof(CASE WHEN typeof(%s) = 'text' AND octet_length(%s) > %s THEN substr(%s, 1, %s) "
            "WHEN typeof(%s) = 'blob' AND octet_length(%s) > %s THEN substr(%s, 1, %s) ELSE %s END)",
            v, limit, characters, v, limit, characters,
            v, v, limit, v, characters, v, v, limit, v, limit, v,
            v, v, limit, v, characters, v, v, limit, v, limit, v);
        add(&s, buf);
        oracle = strict && utf8_db ? 2 : 0;
    } else if (kind < 60) {     /* cell_metadata */
        limit = pick(8) ? good_limits[pick(14)] : limit_literals[pick(21)];
        add(&s, "sqlite_explorer_cell_metadata("); add(&s, limit);
        add_values(&s, value_count(), from_table, &binds);
        add(&s, ")");
    } else if (kind < 68) {     /* cell_text_check */
        limit = pick(8) ? good_limits[pick(14)] : limit_literals[pick(21)];
        add(&s, "sqlite_explorer_cell_text_check(");
        if (from_table && pick(4)) add(&s, columns[pick(8)]); else { add(&s, "?"); binds++; }
        add(&s, ", "); add(&s, limit); add(&s, ")");
    } else if (kind < 76) {     /* real_texts */
        limit = pick(8) ? good_limits[pick(14)] : limit_literals[pick(21)];
        add(&s, "sqlite_explorer_real_texts("); add(&s, limit);
        add_values(&s, value_count(), from_table, &binds);
        add(&s, ")");
    } else if (kind < 90) {     /* like_any with the LIKE chain it stands in for; ?1 needle, ?2 pattern */
        values = 1 + (int) pick(pick(6) ? 8 : 120);
        binds = 2;
        like_shape = 1;
        /* Engines always bind the needle; a column needle only checks memory safety. */
        int column_needle = from_table && pick(6) == 0;
        add(&s, "sqlite_explorer_like_any(");
        add(&s, column_needle ? columns[pick(8)] : "?1");
        struct sql chain = { 0, 0, 0 };
        add(&chain, "0");
        for (int i = 0; i < values; i++) {
            const char *v = from_table ? columns[pick(8)] : "?1";
            add(&s, ", "); add(&s, v);
            add(&chain, " OR COALESCE("); add(&chain, v); add(&chain, " LIKE ?2 ESCAPE '\\', 0)");
        }
        add(&s, "), ("); add(&s, chain.text); add(&s, ")");
        free(chain.text);
        oracle = utf8_db && !column_needle ? 3 : 0;
    } else if (kind < 97) {     /* console_row with the SQL expression it stands in for */
        static const char *good_flags[] = { "0", "1", "2", "3" };
        static const char *bad_flags[] = { "4", "-1", "'1'", "NULL", "1.0", "x'01'" };
        static const char *bad_encodings[] = { "'UTF-16le'", "'utf-8'", "'UTF-8 '", "NULL", "x'5554462d38'", "8" };
        int strict = pick(8) != 0;
        int flags = (int) pick(4);
        values = pick(6) ? 1 + (int) pick(pick(4) ? 8 : 100) : value_count();
        add(&s, "sqlite_explorer_console_row(");
        add(&s, strict ? good_flags[flags] : bad_flags[pick(6)]);
        add(&s, ", ");
        add(&s, strict ? "(SELECT encoding FROM pragma_encoding)" : bad_encodings[pick(6)]);
        struct sql want = { 0, 0, 0 };
        add(&want, flags & 1 ? "'['" : "','");
        for (int i = 0; i < values; i++) {
            char v[16];
            if (from_table && pick(4)) snprintf(v, sizeof v, "%s", columns[pick(8)]);
            else snprintf(v, sizeof v, "?%d", ++binds);
            add(&s, ", "); add(&s, v);
            char cell[2048];
            snprintf(cell, sizeof cell,
                " || %s || CASE typeof(%s) "
                "WHEN 'text' THEN iif(sqlite_explorer_cell_text_check(%s, 2147483647) ISNULL, json_quote(iif(%s GLOB '~*', '~', '') || %s), "
                "char(1) || 't' || hex(CAST(%s AS BLOB)) || char(2)) "
                "WHEN 'integer' THEN iif(%s BETWEEN -9007199254740991 AND 9007199254740991, CAST(%s AS TEXT), char(1) || 'i' || CAST(%s AS TEXT) || char(2)) "
                "WHEN 'real' THEN iif(%s = CAST(%s AS INTEGER) AND abs(%s) < 1e15 AND (%s <> 0 OR substr(hex(sqlite_explorer_cell_pack(1, 1, %s)), 29, 2) <> '80'), "
                "CAST(CAST(%s AS INTEGER) AS TEXT), iif(abs(%s) >= 1e-4 AND abs(%s) < 1e15 AND CAST(printf('%%!.15g', %s) AS REAL) = %s, printf('%%!.15g', %s), "
                "char(1) || 'r' || '01011000000002' || substr(hex(sqlite_explorer_cell_pack(1, 1, %s)), 15, 16) || '00' || char(2))) "
                "WHEN 'null' THEN 'null' ELSE char(1) || 'b' || hex(%s) || char(2) END",
                i == 0 ? "''" : "','", v, v, v, v, v, v, v, v, v, v, v, v, v, v, v, v, v, v, v, v, v);
            add(&want, cell);
        }
        if (flags & 2) add(&want, " || ']'");
        add(&s, "), ");
        add(&s, want.text);
        free(want.text);
        oracle = strict && values >= 1 && values <= 100 ? (utf8_db ? 4 : 5) : 0;
    } else {                    /* arity and type misuse of every helper */
        static const char *misuse[] = {
            "sqlite_explorer_cell_pack()", "sqlite_explorer_cell_pack(1)", "sqlite_explorer_cell_pack(1, 1)",
            "sqlite_explorer_cell_metadata()", "sqlite_explorer_cell_metadata(1)", "sqlite_explorer_real_texts()",
            "sqlite_explorer_real_texts(1)", "sqlite_explorer_like_any()", "sqlite_explorer_like_any('a')",
            "sqlite_explorer_like_any(1, 'a')", "sqlite_explorer_like_any(x'61', 'a')", "sqlite_explorer_like_any(NULL, 'a')",
            "sqlite_explorer_like_any('', '', NULL, 1, 1.5, x'')", "sqlite_explorer_query_plan()", "sqlite_explorer_query_plan(1)",
            "sqlite_explorer_query_plan('SELECT 1; SELECT 2')", "sqlite_explorer_query_plan('SELECT * FROM t WHERE a = ?', 1)",
            "sqlite_explorer_query_plan('SELECT sqlite_explorer_cell_pack(1, 1, a) FROM t')",
            "sqlite_explorer_query_plan('DELETE FROM t')", "sqlite_explorer_query_plan('SELECT ' || zeroblob(10))",
            "sqlite_explorer_cell_pack(8, 8, zeroblob(100000), zeroblob(0), CAST(zeroblob(9) AS TEXT))",
            "sqlite_explorer_cell_preview(zeroblob(100000), 16, 4)", "sqlite_explorer_cell_text_check(CAST(zeroblob(9) AS TEXT), 100)",
            "sqlite_explorer_console_row()", "sqlite_explorer_console_row(3)", "sqlite_explorer_console_row(3, 'UTF-8')",
            "sqlite_explorer_console_row(3, 'UTF-8', zeroblob(100000), CAST(zeroblob(9) AS TEXT), printf('%.*c', 70000, char(1)))",
            "sqlite_explorer_key_order()", "sqlite_explorer_key_order('8B+')", "sqlite_explorer_key_order(NULL, 1)", "sqlite_explorer_key_order(x'38422b', 1)",
            "sqlite_explorer_key_order('8', 1)", "sqlite_explorer_key_order('8X+', 1)", "sqlite_explorer_key_order('zB+', 1)", "sqlite_explorer_key_order('8B*', 1)",
            "sqlite_explorer_key_order('8B+', 1, 2)", "sqlite_explorer_key_order('8B+B+', 1)", "sqlite_explorer_key_order('8B+', zeroblob(100000))",
            "sqlite_explorer_key_order('lB+', 'x')", "sqlite_explorer_key_order('8N-', CAST(zeroblob(9) AS TEXT))", "sqlite_explorer_key_order('8B+', 1) OVER ()",
            "(SELECT sqlite_explorer_key_order('8B+N-R+', a, b, c) FROM t)", "(SELECT sqlite_explorer_key_order('lB+', a) FROM t)",
            "(SELECT group_concat(k) FROM (SELECT sqlite_explorer_key_order('8B+N-', a, c) AS k FROM t GROUP BY e))",
            "(SELECT sqlite_explorer_key_order('8R+', h) FROM (SELECT h FROM t ORDER BY h))" };
        add(&s, misuse[pick(sizeof misuse / sizeof *misuse)]);
    }
    add(&s, sources[source]);

    sqlite3_stmt *stmt = 0;
    statements++;
    int rc = sqlite3_prepare_v2(db, s.text, -1, &stmt, 0);
    if (rc != SQLITE_OK) {
        /* Wrong arity for a fixed-arity helper and over-long argument lists fail here by design,
         * as does a console row oracle's own SQL past a lowered SQLITE_LIMIT_LENGTH. */
        if (oracle && !(oracle >= 4 && rc == SQLITE_TOOBIG)) fail(sqlite3_errmsg(db), s.text);
        note_input(s.text, 0);
        free(s.text);
        return;
    }
    uint64_t hash = 0;
    if (like_shape) {
        /* Needle as TEXT (sometimes not), pattern = '%' + needle with \ % _ escaped + '%'. */
        unsigned char needle[512], pattern[1100];
        int n = gen_bytes(needle, pick(3) ? 12 : 500), p = 0;
        pattern[p++] = '%';
        for (int i = 0; i < n; i++) { if (needle[i] == '\\' || needle[i] == '%' || needle[i] == '_') pattern[p++] = '\\'; pattern[p++] = needle[i]; }
        pattern[p++] = '%';
        for (int i = 0; i < n; i++) hash = (hash ^ needle[i]) * 1099511628211ULL;
        sqlite3_bind_text(stmt, 1, (const char *) needle, n, SQLITE_TRANSIENT);
        sqlite3_bind_text(stmt, 2, (const char *) pattern, p, SQLITE_TRANSIENT);
    } else {
        for (int i = 1; i <= binds; i++) bind_value(stmt, i, &hash);
    }
    note_input(s.text, hash);
    int row_limit = 64;
    while (row_limit-- > 0 && (rc = sqlite3_step(stmt)) == SQLITE_ROW) {
        rows_checked++;
        /* Touch every result byte so a short or stale result is read under ASan. */
        const unsigned char *blob = sqlite3_column_blob(stmt, 0);
        int size = sqlite3_column_bytes(stmt, 0);
        unsigned checksum = 0;
        for (int i = 0; i < size; i++) checksum += blob[i];
        distinct_hash += checksum;
        if (oracle == 1) {
            packs_checked++;
            if (sqlite3_column_type(stmt, 0) != SQLITE_BLOB) fail("cell_pack did not return a BLOB", s.text);
            else { const char *problem = check_pack(blob, size, values); if (problem) fail(problem, s.text); }
        } else if (oracle == 2) {
            previews_checked++;
            const char *got = (const char *) sqlite3_column_text(stmt, 0), *got_type = (const char *) sqlite3_column_text(stmt, 1);
            const char *want = (const char *) sqlite3_column_text(stmt, 2), *want_type = (const char *) sqlite3_column_text(stmt, 3);
            if (strcmp(got ? got : "", want ? want : "") || strcmp(got_type, want_type)) fail("cell_preview differs from its SQL equivalent", s.text);
        } else if (oracle == 4) {
            console_rows_checked++;
            const unsigned char *got = sqlite3_column_text(stmt, 0);
            int got_size = sqlite3_column_bytes(stmt, 0);
            const unsigned char *want = sqlite3_column_text(stmt, 1);
            int want_size = sqlite3_column_bytes(stmt, 1);
            if (sqlite3_column_type(stmt, 0) != SQLITE_TEXT || !got || !want || got_size != want_size || memcmp(got, want, (size_t) got_size)) {
                fail("console_row differs from its SQL expression", s.text);
            }
        } else if (oracle == 5) {
            fail("console_row read a database that is not UTF-8", s.text);
        } else if (oracle == 3) {
            likes_checked++;
            if (sqlite3_column_type(stmt, 0) != SQLITE_NULL) {
                likes_decided++;
                if ((sqlite3_column_int(stmt, 0) != 0) != (sqlite3_column_int(stmt, 1) != 0)) fail("like_any disagrees with LIKE", s.text);
            }
        }
    }
    if (oracle == 5 && rc != SQLITE_ROW && rc != SQLITE_DONE) {
        /* Or SQLite's own size limits, met before the function ran (a sorter's record). */
        if (rc != SQLITE_TOOBIG && rc != SQLITE_NOMEM && !strstr(sqlite3_errmsg(db), "reads a UTF-8 database only")) fail(sqlite3_errmsg(db), s.text);
    } else if (rc != SQLITE_ROW && rc != SQLITE_DONE && oracle) {
        /* The only accepted failures on well-formed calls are SQLite's own size limits. */
        if (rc != SQLITE_TOOBIG && rc != SQLITE_NOMEM && !strstr(sqlite3_errmsg(db), "pattern too complex")) fail(sqlite3_errmsg(db), s.text);
    }
    sqlite3_finalize(stmt);
    free(s.text);
}

/* An integer result SQLite holds as REAL (MEM_IntReal). SQLite itself makes
 * one only of an integer within 2^47 written to a REAL column; the test control
 * makes one of any int64, which is how a larger one is checked. */
static void intreal(sqlite3_context *context, int argc, sqlite3_value **argv) {
    (void) argc;
    sqlite3_result_int64(context, sqlite3_value_int64(argv[0]));
    sqlite3_test_control(SQLITE_TESTCTRL_RESULT_INTREAL, context);
}

static const sqlite3_int64 intreal_edges[] = { 0, 1, -1, 140737488355327LL, 140737488355328LL, -140737488355328LL,
    9007199254740991LL, 9007199254740992LL, 9007199254740993LL, -9007199254740992LL, 1000000000000000LL,
    10000000000000000LL, 100000000000000000LL, 123456789012345678LL, 1000000000000000000LL, INT64_MAX, INT64_MIN };

/* Each packed REAL's text against CAST(x AS TEXT) of the same value: a double
 * and an integer held as REAL per row. */
static void check_real_texts(sqlite3 *db, int count) {
    sqlite3_stmt *stmt = 0;
    const char *sql = "SELECT sqlite_explorer_cell_pack(64, 16, ?1, intreal(?2)), CAST(?1 AS TEXT), CAST(intreal(?2) AS TEXT)";
    if (sqlite3_create_function(db, "intreal", 1, SQLITE_UTF8, 0, intreal, 0, 0) != SQLITE_OK
        || sqlite3_prepare_v2(db, sql, -1, &stmt, 0) != SQLITE_OK) { fail(sqlite3_errmsg(db), sql); return; }
    for (int index = 0; index < count; index++) {
        double real;
        unsigned kind = pick(4);
        if (kind == 0) real = real_edges[pick(sizeof real_edges / sizeof *real_edges)];
        else if (kind == 1) { do { uint64_t bits = rng(); memcpy(&real, &bits, 8); } while (real != real); }
        else if (kind == 2) real = (double) (sqlite3_int64) (rng() % 100000000) / pow(10.0, 1 + pick(6)) * (pick(2) ? 1 : -1);
        else real = (double) (sqlite3_int64) (rng() >> (1 + pick(63))) * (pick(2) ? 1 : -1);
        sqlite3_int64 integer = pick(3) ? intreal_edges[pick(sizeof intreal_edges / sizeof *intreal_edges)]
            : (sqlite3_int64) (rng() >> (1 + pick(63))) * (pick(2) ? 1 : -1);
        sqlite3_bind_double(stmt, 1, real);
        sqlite3_bind_int64(stmt, 2, integer);
        if (sqlite3_step(stmt) != SQLITE_ROW) { fail(sqlite3_errmsg(db), sql); break; }
        const unsigned char *pack = sqlite3_column_blob(stmt, 0);
        int size = sqlite3_column_bytes(stmt, 0);
        const char *problem = check_pack(pack, size, 2);
        if (problem) { fail(problem, sql); sqlite3_reset(stmt); continue; }
        int at = 6;
        for (int cell = 0; cell < 2; cell++) {
            const char *want = (const char *) sqlite3_column_text(stmt, 1 + cell);
            int length = pack[at + 9];
            if (pack[at] != 2) { fail("a REAL argument did not pack as REAL", sql); break; }
            if (!want || (int) strlen(want) != length || memcmp(pack + at + 10, want, (size_t) length) != 0) {
                char detail[160];
                snprintf(detail, sizeof detail, "packed REAL text %.*s differs from CAST AS TEXT %s", length, (const char *) pack + at + 10, want ? want : "NULL");
                fail(detail, sql);
            }
            real_texts_checked++;
            at += 10 + length;
        }
        sqlite3_reset(stmt);
    }
    sqlite3_finalize(stmt);
}

static void fill_table(sqlite3 *db, int utf8_db) {
    char *error = 0;
    if (sqlite3_exec(db, "CREATE TABLE t(a, b, c TEXT, d BLOB, e INTEGER, f REAL, g NUMERIC, h)", 0, 0, &error) != SQLITE_OK) { fprintf(stderr, "%s\n", error); exit(2); }
    /* In a UTF-16 database a bound UTF-8 TEXT is converted on the way in; CAST of a
     * BLOB stores its bytes as TEXT unchanged, which is how odd or invalid UTF-16 gets in. */
    sqlite3_stmt *plain = 0, *raw = 0;
    sqlite3_prepare_v2(db, "INSERT INTO t VALUES (?, ?, ?, ?, ?, ?, ?, ?)", -1, &plain, 0);
    sqlite3_prepare_v2(db, "INSERT INTO t VALUES (CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT), ?, ?, ?, ?, CAST(? AS TEXT))", -1, &raw, 0);
    for (int row = 0; row < 48; row++) {
        sqlite3_stmt *stmt = (!utf8_db || pick(3) == 0) && pick(2) ? raw : plain;
        uint64_t hash = 0;
        for (int i = 1; i <= 8; i++) bind_value(stmt, i, &hash);
        if (sqlite3_step(stmt) != SQLITE_DONE) { fprintf(stderr, "insert: %s\n", sqlite3_errmsg(db)); exit(2); }
        sqlite3_reset(stmt);
    }
    sqlite3_finalize(plain);
    sqlite3_finalize(raw);
}

/* ---- key order ----------------------------------------------------------- */

/*
 * sqlite_explorer_key_order against the window-function read it stands in
 * for (worker.js primaryKeyOrderScanSql), in three ways:
 *   - sequences: the same rows fed to both in one explicit order (a rowid
 *     table read by rowid), sorted under the key, sorted with two neighbours
 *     swapped, or shuffled, over values near each other in every storage
 *     class, with REAL columns, NULs inside TEXT and TEXT that is not valid
 *     in the database's encoding;
 *   - tables: WITHOUT ROWID tables read through their key b-tree by the SQL
 *     the worker builds, before and after the collation or direction they
 *     declare is changed under their rows (writable_schema), which leaves
 *     rows out of order; key columns may be named as the reads' own aliases,
 *     and the aggregate's read must not sort;
 *   - an interrupt in the middle of the walk frees everything it held.
 * Each encoding and collation must see both answers.
 */
static const char *key_collations[] = { "BINARY", "NOCASE", "RTRIM" };
static const char key_codes[] = { 'B', 'N', 'R' };
static const char key_encoding_codes[] = { '8', 'l', 'b' };
static long key_sequences_checked, key_pairs_checked, key_tables_checked, key_interrupts_checked;
static long key_answers[3][3][2];

struct key_bytes { const char *bytes; int length; };

/* raw: the statement stores a BLOB as TEXT of its bytes (CAST), which is how
 * TEXT not valid in the database's encoding gets in. */
static void bind_key_value(sqlite3_stmt *stmt, int index, int raw) {
    static const sqlite3_int64 ints[] = { 0, 1, -1, 2, 140737488355327LL, 140737488355328LL, 9007199254740992LL,
        9007199254740993LL, INT64_MAX, INT64_MIN };
    static const double reals[] = { 0.0, -0.0, 0.5, 1.0, 1.5, 2.0, 140737488355327.0, 9007199254740992.0,
        9223372036854775808.0, -9223372036854775808.0, 1e300, INFINITY, -INFINITY };
    static const struct key_bytes texts[] = {
        { "", 0 }, { "a", 1 }, { "A", 1 }, { "a ", 2 }, { "A ", 2 }, { "a  ", 3 }, { " a", 2 }, { "b", 1 }, { "B", 1 },
        { "ab", 2 }, { "aB", 2 }, { "Ab", 2 }, { "z", 1 }, { "Z", 1 }, { "[", 1 }, { "_", 1 }, { "\x60", 1 }, { "{", 1 },
        { "1", 1 }, { "1.0", 3 }, { "\xc3\xa9", 2 }, { "\xc3\x89", 2 }, { "\xff", 1 }, { "\xc3", 1 }, { "a\0b", 3 },
        { "a\0c", 3 }, { "A\0b", 3 }, { "a\0", 2 }, { "\0", 1 }, { "a\t", 2 }, { "a\0 ", 3 },
        { "\xc4\x80", 2 }, { "\xe2\x82\xac", 3 }, { "\xef\xbf\xbd", 3 }, { "\xf0\x90\x80\x80", 4 } };
    static const struct key_bytes blobs[] = { { "", 0 }, { "\0", 1 }, { "a", 1 }, { "a\0", 2 }, { "b", 1 }, { "A", 1 },
        { "a ", 2 }, { "\0a", 2 }, { "a\0a", 3 }, { "\0\xd8", 2 }, { "\xd8\0", 2 }, { "a\0b\0", 4 } };
    unsigned kind = pick(24);
    if (kind == 0) sqlite3_bind_null(stmt, index);
    else if (kind <= 4) sqlite3_bind_int64(stmt, index, ints[pick(sizeof ints / sizeof *ints)]);
    else if (kind <= 8) sqlite3_bind_double(stmt, index, reals[pick(sizeof reals / sizeof *reals)]);
    else if (kind <= 19) {
        const struct key_bytes *text = &texts[pick(sizeof texts / sizeof *texts)];
        if (raw) sqlite3_bind_blob(stmt, index, text->bytes, text->length, SQLITE_STATIC);
        else sqlite3_bind_text(stmt, index, text->bytes, text->length, SQLITE_STATIC);
    } else {
        const struct key_bytes *blob = &blobs[pick(sizeof blobs / sizeof *blobs)];
        sqlite3_bind_blob(stmt, index, blob->bytes, blob->length, SQLITE_STATIC);
    }
}

static int exec_ok(sqlite3 *db, const char *sql) {
    char *error = 0;
    if (sqlite3_exec(db, sql, 0, 0, &error) == SQLITE_OK) return 1;
    fail(error ? error : sqlite3_errmsg(db), sql);
    sqlite3_free(error);
    return 0;
}

/* The one integer a statement answers, or -1 with a failure noted. */
static int single_answer(sqlite3 *db, const char *sql) {
    sqlite3_stmt *stmt = 0;
    int answer = -1;
    if (sqlite3_prepare_v2(db, sql, -1, &stmt, 0) != SQLITE_OK) { fail(sqlite3_errmsg(db), sql); return -1; }
    if (sqlite3_step(stmt) == SQLITE_ROW && sqlite3_column_type(stmt, 0) == SQLITE_INTEGER) answer = sqlite3_column_int(stmt, 0);
    else fail(sqlite3_errmsg(db), sql);
    sqlite3_finalize(stmt);
    return answer;
}

static void add_identifier(struct sql *s, const char *name) {
    add(s, "\"");
    for (const char *p = name; *p; p++) {
        char one[2] = { *p, 0 };
        add(s, *p == '"' ? "\"\"" : one);
    }
    add(s, "\"");
}

/*
 * The two reads of members (names, descending, collation) of the rows of
 * source (a FROM clause naming one table): worker.js primaryKeyOrderScanSql's
 * window read, whose window is ordered by window_order, and its aggregate
 * read, whose rows are ordered by row_order.
 */
static void key_order_reads(struct sql *window, struct sql *aggregate, int members, const char *const *names, const int *descending,
                            const int *collation, char encoding_code, const char *source, const char *window_order, const char *row_order) {
    char spec[16], number[16];
    int at = 0;
    spec[at++] = encoding_code;
    for (int i = 0; i < members; i++) { spec[at++] = key_codes[collation[i]]; spec[at++] = descending[i] ? '-' : '+'; }
    spec[at] = 0;
    struct sql scan = { 0, 0, 0 }, bad = { 0, 0, 0 }, inner = { 0, 0, 0 }, after = { 0, 0, 0 };
    add(&scan, "SELECT ");
    add(&inner, "SELECT ");
    add(aggregate, "SELECT sqlite_explorer_key_order('"); add(aggregate, spec); add(aggregate, "'");
    for (int i = 0; i < members; i++) {
        snprintf(number, sizeof number, "%d", i);
        if (i) { add(&scan, ", "); add(&inner, ", "); }
        add(&scan, "+"); add_identifier(&scan, names[i]); add(&scan, " AS c"); add(&scan, number);
        add(&scan, ", first_value("); add_identifier(&scan, names[i]); add(&scan, ") OVER w AS p"); add(&scan, number);
        add(&inner, "+"); add_identifier(&inner, names[i]); add(&inner, " AS c"); add(&inner, number);
        add(aggregate, ", c"); add(aggregate, number);
        add(&bad, i ? " OR c" : "c"); add(&bad, number); add(&bad, " IS NULL");
    }
    add(&scan, source); add(&scan, " WINDOW w AS (ORDER BY "); add(&scan, window_order); add(&scan, " ROWS BETWEEN 1 PRECEDING AND 1 PRECEDING)");
    /* after: the first member that differs differs upwards (downwards for DESC). */
    add(&after, "");
    for (int i = members - 1; i >= 0; i--) {
        char step[96], equal[96];
        snprintf(step, sizeof step, "c%d COLLATE %s %s p%d", i, key_collations[collation[i]], descending[i] ? "<" : ">", i);
        snprintf(equal, sizeof equal, "c%d COLLATE %s = p%d", i, key_collations[collation[i]], i);
        struct sql next = { 0, 0, 0 };
        if (i == members - 1) add(&next, step);
        else { add(&next, "("); add(&next, step); add(&next, " OR ("); add(&next, equal); add(&next, " AND "); add(&next, after.text); add(&next, "))"); }
        free(after.text);
        after = next;
    }
    add(&bad, " OR (p0 IS NOT NULL AND NOT "); add(&bad, after.text); add(&bad, ")");
    add(window, "SELECT EXISTS (SELECT 1 FROM ("); add(window, scan.text); add(window, ") WHERE "); add(window, bad.text); add(window, ")");
    add(&inner, source); add(&inner, " ORDER BY "); add(&inner, row_order);
    add(aggregate, ") FROM ("); add(aggregate, inner.text); add(aggregate, ")");
    free(scan.text); free(bad.text); free(after.text); free(inner.text);
}

static void note_key_answer(int encoding, int collation, int answer) {
    if (answer == 0 || answer == 1) key_answers[encoding][collation][answer]++;
}

static void check_key_sequence(sqlite3 *db, int encoding) {
    static const char *plain_names[] = { "a", "b", "c" }, *real_names[] = { "ra", "rb", "rc" };
    int members = 1 + (int) pick(3), descending[3], collation[3];
    const char *names[3];
    for (int i = 0; i < members; i++) {
        descending[i] = pick(3) == 0;
        collation[i] = (int) pick(3);
        names[i] = pick(4) == 0 ? real_names[i] : plain_names[i];
    }
    if (!exec_ok(db, "DELETE FROM kst; DELETE FROM ks")) return;
    sqlite3_stmt *plain = 0, *raw = 0;
    const char *plain_sql = "INSERT INTO kst(a, b, c, ra, rb, rc) VALUES (?1, ?2, ?3, ?1, ?2, ?3)";
    const char *raw_sql = "INSERT INTO kst(a, b, c, ra, rb, rc) VALUES (CAST(?1 AS TEXT), CAST(?2 AS TEXT), CAST(?3 AS TEXT), ?1, ?2, ?3)";
    if (sqlite3_prepare_v2(db, plain_sql, -1, &plain, 0) != SQLITE_OK || sqlite3_prepare_v2(db, raw_sql, -1, &raw, 0) != SQLITE_OK) {
        fail(sqlite3_errmsg(db), plain_sql);
        sqlite3_finalize(plain);
        return;
    }
    int rows = 2 + (int) pick(4);
    for (int row = 0; row < rows; row++) {
        sqlite3_stmt *stmt = pick(encoding == 0 ? 6 : 3) == 0 ? raw : plain;
        for (int i = 1; i <= 3; i++) bind_key_value(stmt, i, stmt == raw);
        if (sqlite3_step(stmt) != SQLITE_DONE) fail(sqlite3_errmsg(db), stmt == raw ? raw_sql : plain_sql);
        sqlite3_reset(stmt);
    }
    sqlite3_finalize(plain);
    sqlite3_finalize(raw);
    struct sql order = { 0, 0, 0 }, copy = { 0, 0, 0 };
    unsigned mode = pick(3);
    for (int i = 0; i < members; i++) {
        if (i) add(&order, ", ");
        add(&order, names[i]); add(&order, " COLLATE "); add(&order, key_collations[collation[i]]); if (descending[i]) add(&order, " DESC");
    }
    add(&copy, "INSERT INTO ks(a, b, c, ra, rb, rc) SELECT a, b, c, ra, rb, rc FROM kst ORDER BY ");
    add(&copy, mode == 2 ? "random()" : order.text);
    int ok = exec_ok(db, copy.text);
    if (ok && mode == 1) {
        char swap[160];
        int k = 1 + (int) pick((unsigned) rows - 1);
        snprintf(swap, sizeof swap, "UPDATE ks SET i = -1 WHERE i = %d; UPDATE ks SET i = %d WHERE i = %d; UPDATE ks SET i = %d WHERE i = -1", k, k, k + 1, k + 1);
        ok = exec_ok(db, swap);
    }
    if (ok) {
        struct sql window = { 0, 0, 0 }, aggregate = { 0, 0, 0 };
        key_order_reads(&window, &aggregate, members, names, descending, collation, key_encoding_codes[encoding], " FROM ks", "i", "ks.i");
        int want = single_answer(db, window.text), got = single_answer(db, aggregate.text);
        key_sequences_checked++;
        if (want != got) {
            char detail[96];
            snprintf(detail, sizeof detail, "key_order answered %d where the window read answers %d", got, want);
            fail(detail, aggregate.text);
            sqlite3_stmt *dump = 0;
            if (sqlite3_prepare_v2(db, "SELECT i, quote(a), quote(b), quote(c), quote(ra), quote(rb), quote(rc), hex(a), hex(b), hex(c) FROM ks ORDER BY i", -1, &dump, 0) == SQLITE_OK) {
                while (sqlite3_step(dump) == SQLITE_ROW) {
                    fprintf(stderr, "  row");
                    for (int column = 0; column < 10; column++) fprintf(stderr, " %s", (const char *) sqlite3_column_text(dump, column));
                    fprintf(stderr, "\n");
                }
            }
            sqlite3_finalize(dump);
        }
        note_key_answer(encoding, collation[0], want);
        free(window.text); free(aggregate.text);
    }
    free(order.text); free(copy.text);
}

/* The worker's two reads of main.<table> through its key b-tree, built as it builds them from pragma_index_xinfo. */
static int table_key_reads(sqlite3 *db, const char *table, int encoding, struct sql *window, struct sql *aggregate, int *first_collation) {
    char *index_name = 0;
    sqlite3_stmt *stmt = 0;
    char *list = sqlite3_mprintf("SELECT name FROM pragma.pragma_index_list(%Q, 'main') WHERE origin = 'pk'", table);
    if (sqlite3_prepare_v2(db, list, -1, &stmt, 0) == SQLITE_OK && sqlite3_step(stmt) == SQLITE_ROW) index_name = sqlite3_mprintf("%s", sqlite3_column_text(stmt, 0));
    sqlite3_finalize(stmt);
    if (!index_name) { fail("a WITHOUT ROWID table without its key index", list); sqlite3_free(list); return 0; }
    sqlite3_free(list);
    char *names[3] = { 0, 0, 0 };
    int descending[3], collation[3], members = 0, ok = 1;
    char *xinfo = sqlite3_mprintf("SELECT name, \"desc\", coll FROM pragma.pragma_index_xinfo(%Q, 'main') WHERE key = 1 ORDER BY seqno", index_name);
    if (sqlite3_prepare_v2(db, xinfo, -1, &stmt, 0) == SQLITE_OK) {
        while (sqlite3_step(stmt) == SQLITE_ROW && members < 3) {
            const char *coll = (const char *) sqlite3_column_text(stmt, 2);
            names[members] = sqlite3_mprintf("%s", sqlite3_column_text(stmt, 0));
            descending[members] = sqlite3_column_int(stmt, 1);
            collation[members] = -1;
            for (int c = 0; c < 3; c++) if (coll && sqlite3_stricmp(coll, key_collations[c]) == 0) collation[members] = c;
            if (collation[members] < 0) ok = 0;
            members++;
        }
    }
    sqlite3_finalize(stmt);
    if (!ok || members == 0) { fail("a key member with a collation the reads do not know", xinfo); ok = 0; }
    if (ok) {
        struct sql source = { 0, 0, 0 }, window_order = { 0, 0, 0 }, row_order = { 0, 0, 0 };
        add(&source, " FROM main."); add_identifier(&source, table); add(&source, " INDEXED BY "); add_identifier(&source, index_name);
        for (int i = 0; i < members; i++) {
            if (i) { add(&window_order, ", "); add(&row_order, ", "); }
            add_identifier(&window_order, names[i]);
            add(&row_order, "main."); add_identifier(&row_order, table); add(&row_order, "."); add_identifier(&row_order, names[i]);
            struct sql *orders[2] = { &window_order, &row_order };
            for (int o = 0; o < 2; o++) {
                add(orders[o], " COLLATE "); add_identifier(orders[o], key_collations[collation[i]]); if (descending[i]) add(orders[o], " DESC");
            }
        }
        key_order_reads(window, aggregate, members, (const char *const *) names, descending, collation, key_encoding_codes[encoding],
            source.text, window_order.text, row_order.text);
        *first_collation = collation[0];
        free(source.text); free(window_order.text); free(row_order.text);
    }
    for (int i = 0; i < members; i++) sqlite3_free(names[i]);
    sqlite3_free(xinfo);
    sqlite3_free(index_name);
    return ok;
}

/* Both reads of the table answer alike, and want when want is 0 or 1; the aggregate's read walks the key b-tree. */
static void compare_table_reads(sqlite3 *db, const char *table, int encoding, int want) {
    struct sql window = { 0, 0, 0 }, aggregate = { 0, 0, 0 }, plan = { 0, 0, 0 };
    int collation = 0;
    if (!table_key_reads(db, table, encoding, &window, &aggregate, &collation)) return;
    exec_ok(db, pick(2) ? "PRAGMA reverse_unordered_selects = 1" : "PRAGMA reverse_unordered_selects = 0");
    add(&plan, "EXPLAIN QUERY PLAN "); add(&plan, aggregate.text);
    sqlite3_stmt *stmt = 0;
    if (sqlite3_prepare_v2(db, plan.text, -1, &stmt, 0) == SQLITE_OK) {
        while (sqlite3_step(stmt) == SQLITE_ROW) {
            const char *detail = (const char *) sqlite3_column_text(stmt, 3);
            if (detail && strstr(detail, "TEMP B-TREE")) fail("the aggregate's read sorts its rows instead of walking the key b-tree", aggregate.text);
        }
    } else fail(sqlite3_errmsg(db), plan.text);
    sqlite3_finalize(stmt);
    int window_answer = single_answer(db, window.text), aggregate_answer = single_answer(db, aggregate.text);
    key_tables_checked++;
    if (window_answer != aggregate_answer || (want >= 0 && window_answer != want)) {
        char detail[128];
        snprintf(detail, sizeof detail, "table %s: key_order answered %d, the window read %d, expected %d", table, aggregate_answer, window_answer, want);
        fail(detail, aggregate.text);
    }
    note_key_answer(encoding, collation, window_answer);
    exec_ok(db, "PRAGMA reverse_unordered_selects = 0");
    free(plan.text); free(window.text); free(aggregate.text);
}

static void check_key_table(sqlite3 *db, int encoding, int serial) {
    static const char *names[] = { "k", "c0", "C1", "c2", "p0", "x y", "Ab", "v\"q" };
    static const char *types[] = { "", " TEXT", " INTEGER", " REAL", " BLOB", " NUMERIC" };
    char table[32];
    snprintf(table, sizeof table, "kt%d", serial);
    int members = 1 + (int) pick(3), chosen[3], collation[3], descending[3], type[3];
    for (int i = 0; i < members; i++) {
        int again;
        do {
            chosen[i] = (int) pick(sizeof names / sizeof *names);
            again = 0;
            for (int j = 0; j < i; j++) if (sqlite3_stricmp(names[chosen[j]], names[chosen[i]]) == 0) again = 1;
        } while (again);
        collation[i] = (int) pick(3);
        descending[i] = pick(3) == 0;
        type[i] = (int) pick(sizeof types / sizeof *types);
    }
    /* The table as created, then as declared again over the same rows with one member's collation (and maybe direction) changed. */
    for (int changed = 0; changed < 2; changed++) {
        struct sql create = { 0, 0, 0 };
        add(&create, "CREATE TABLE "); add_identifier(&create, table); add(&create, "(");
        for (int i = 0; i < members; i++) {
            add_identifier(&create, names[chosen[i]]); add(&create, types[type[i]]);
            add(&create, " COLLATE "); add(&create, key_collations[collation[i]]); add(&create, ", ");
        }
        add(&create, "v, PRIMARY KEY (");
        for (int i = 0; i < members; i++) {
            if (i) add(&create, ", ");
            add_identifier(&create, names[chosen[i]]); if (descending[i]) add(&create, " DESC");
        }
        add(&create, ")) WITHOUT ROWID");
        if (!changed) {
            if (!exec_ok(db, create.text)) { free(create.text); return; }
            struct sql insert = { 0, 0, 0 };
            add(&insert, "INSERT OR IGNORE INTO "); add_identifier(&insert, table); add(&insert, " VALUES (?1");
            for (int i = 1; i < members; i++) { char p[8]; snprintf(p, sizeof p, ", ?%d", i + 1); add(&insert, p); }
            add(&insert, ", NULL)");
            sqlite3_stmt *stmt = 0;
            if (sqlite3_prepare_v2(db, insert.text, -1, &stmt, 0) == SQLITE_OK) {
                for (int row = 0; row < 40; row++) {
                    for (int i = 1; i <= members; i++) bind_key_value(stmt, i, 0);
                    if (sqlite3_step(stmt) != SQLITE_DONE) fail(sqlite3_errmsg(db), insert.text);
                    sqlite3_reset(stmt);
                }
            } else fail(sqlite3_errmsg(db), insert.text);
            sqlite3_finalize(stmt);
            free(insert.text);
            compare_table_reads(db, table, encoding, 0);
            int member = (int) pick((unsigned) members);
            collation[member] = (collation[member] + 1 + (int) pick(2)) % 3;
            if (pick(4) == 0) descending[member] = !descending[member];
        } else {
            char *update = sqlite3_mprintf("UPDATE sqlite_schema SET sql = %Q WHERE name = %Q", create.text, table);
            if (exec_ok(db, "PRAGMA writable_schema = ON") && exec_ok(db, update) && exec_ok(db, "PRAGMA writable_schema = RESET")) {
                compare_table_reads(db, table, encoding, -1);
            }
            exec_ok(db, "PRAGMA writable_schema = OFF");
            sqlite3_free(update);
            char *drop = sqlite3_mprintf("DROP TABLE %Q", table);
            exec_ok(db, drop);
            sqlite3_free(drop);
        }
        free(create.text);
    }
}


struct key_pair_value { int type; sqlite3_int64 integer; double real; const char *bytes; int length; int raw; };

/*
 * Every ordered pair of values from a list of near neighbours, fed to both
 * reads as a two-row sequence under each collation and direction: the
 * comparisons at their edges (an integer against a double past 2^53 and at
 * 2^63, -0.0, NUL inside TEXT, trailing spaces, case, '_' between the cases,
 * UTF-16 byte order against code point order, TEXT against BLOB) are each
 * met, whatever the random sequences reach.
 */
static void check_key_pairs(sqlite3 *db, int encoding) {
    static const struct key_pair_value pool[] = {
        { SQLITE_INTEGER, 0, 0, 0, 0, 0 }, { SQLITE_INTEGER, 1, 0, 0, 0, 0 }, { SQLITE_INTEGER, -1, 0, 0, 0, 0 },
        { SQLITE_INTEGER, 9007199254740992LL, 0, 0, 0, 0 }, { SQLITE_INTEGER, 9007199254740993LL, 0, 0, 0, 0 },
        { SQLITE_INTEGER, INT64_MAX, 0, 0, 0, 0 }, { SQLITE_INTEGER, INT64_MIN, 0, 0, 0, 0 },
        { SQLITE_FLOAT, 0, 0.0, 0, 0, 0 }, { SQLITE_FLOAT, 0, -0.0, 0, 0, 0 }, { SQLITE_FLOAT, 0, 1.0, 0, 0, 0 },
        { SQLITE_FLOAT, 0, 1.5, 0, 0, 0 }, { SQLITE_FLOAT, 0, 9007199254740992.0, 0, 0, 0 },
        { SQLITE_FLOAT, 0, 9223372036854775808.0, 0, 0, 0 }, { SQLITE_FLOAT, 0, -9223372036854775808.0, 0, 0, 0 },
        { SQLITE_FLOAT, 0, INFINITY, 0, 0, 0 }, { SQLITE_FLOAT, 0, -INFINITY, 0, 0, 0 },
        { SQLITE_TEXT, 0, 0, "", 0, 0 }, { SQLITE_TEXT, 0, 0, "a", 1, 0 }, { SQLITE_TEXT, 0, 0, "A", 1, 0 },
        { SQLITE_TEXT, 0, 0, "a ", 2, 0 }, { SQLITE_TEXT, 0, 0, "ab", 2, 0 }, { SQLITE_TEXT, 0, 0, "a\0b", 3, 0 },
        { SQLITE_TEXT, 0, 0, "a\0c", 3, 0 }, { SQLITE_TEXT, 0, 0, "A\0c", 3, 0 }, { SQLITE_TEXT, 0, 0, "_", 1, 0 },
        { SQLITE_TEXT, 0, 0, "Z", 1, 0 }, { SQLITE_TEXT, 0, 0, "z", 1, 0 }, { SQLITE_TEXT, 0, 0, "\xc3\xa9", 2, 0 },
        { SQLITE_TEXT, 0, 0, "\xc3\x89", 2, 0 }, { SQLITE_TEXT, 0, 0, "\xc4\x80", 2, 0 }, { SQLITE_TEXT, 0, 0, "\xe2\x82\xac", 3, 0 },
        { SQLITE_TEXT, 0, 0, "\xef\xbf\xbd", 3, 0 }, { SQLITE_TEXT, 0, 0, "\xf0\x90\x80\x80", 4, 0 }, { SQLITE_TEXT, 0, 0, "\xff", 1, 0 },
        { SQLITE_TEXT, 0, 0, "a\0", 2, 1 }, { SQLITE_TEXT, 0, 0, "\0\xd8", 2, 1 }, { SQLITE_TEXT, 0, 0, "a\0b", 3, 1 },
        { SQLITE_BLOB, 0, 0, "", 0, 0 }, { SQLITE_BLOB, 0, 0, "a", 1, 0 }, { SQLITE_BLOB, 0, 0, "a\0", 2, 0 } };
    enum { POOL = sizeof pool / sizeof *pool };
    sqlite3_stmt *insert = 0, *insert_raw = 0, *reads[3][2][2];
    const char *insert_sql = "INSERT INTO ks(i, a) VALUES (?1, ?2)", *raw_sql = "INSERT INTO ks(i, a) VALUES (?1, CAST(?2 AS TEXT))";
    memset(reads, 0, sizeof reads);
    int ok = sqlite3_prepare_v2(db, insert_sql, -1, &insert, 0) == SQLITE_OK && sqlite3_prepare_v2(db, raw_sql, -1, &insert_raw, 0) == SQLITE_OK;
    for (int collation = 0; ok && collation < 3; collation++) {
        for (int descending = 0; ok && descending < 2; descending++) {
            static const char *const names[] = { "a" };
            struct sql window = { 0, 0, 0 }, aggregate = { 0, 0, 0 };
            key_order_reads(&window, &aggregate, 1, names, &descending, &collation, key_encoding_codes[encoding], " FROM ks", "i", "ks.i");
            ok = sqlite3_prepare_v2(db, window.text, -1, &reads[collation][descending][0], 0) == SQLITE_OK
                && sqlite3_prepare_v2(db, aggregate.text, -1, &reads[collation][descending][1], 0) == SQLITE_OK;
            if (!ok) fail(sqlite3_errmsg(db), aggregate.text);
            free(window.text); free(aggregate.text);
        }
    }
    for (int first = 0; ok && first < POOL; first++) {
        for (int second = 0; ok && second < POOL; second++) {
            if (!exec_ok(db, "DELETE FROM ks")) { ok = 0; break; }
            for (int row = 0; row < 2; row++) {
                const struct key_pair_value *value = &pool[row ? second : first];
                sqlite3_stmt *stmt = value->raw ? insert_raw : insert;
                sqlite3_bind_int(stmt, 1, row + 1);
                if (value->type == SQLITE_INTEGER) sqlite3_bind_int64(stmt, 2, value->integer);
                else if (value->type == SQLITE_FLOAT) sqlite3_bind_double(stmt, 2, value->real);
                else if (value->type == SQLITE_TEXT && !value->raw) sqlite3_bind_text(stmt, 2, value->bytes, value->length, SQLITE_STATIC);
                else sqlite3_bind_blob(stmt, 2, value->bytes, value->length, SQLITE_STATIC);
                if (sqlite3_step(stmt) != SQLITE_DONE) { fail(sqlite3_errmsg(db), insert_sql); ok = 0; }
                sqlite3_reset(stmt);
            }
            for (int collation = 0; ok && collation < 3; collation++) {
                for (int descending = 0; descending < 2; descending++) {
                    int answers[2];
                    for (int read = 0; read < 2; read++) {
                        sqlite3_stmt *stmt = reads[collation][descending][read];
                        answers[read] = sqlite3_step(stmt) == SQLITE_ROW ? sqlite3_column_int(stmt, 0) : -1;
                        sqlite3_reset(stmt);
                    }
                    key_pairs_checked++;
                    if (answers[0] < 0 || answers[0] != answers[1]) {
                        char detail[160];
                        snprintf(detail, sizeof detail, "key_order answered %d where the window read answers %d for pool values %d then %d under %s%s",
                            answers[1], answers[0], first, second, key_collations[collation], descending ? " DESC" : "");
                        fail(detail, sqlite3_sql(reads[collation][descending][1]));
                    }
                    note_key_answer(encoding, collation, answers[0]);
                }
            }
        }
    }
    for (int collation = 0; collation < 3; collation++) for (int descending = 0; descending < 2; descending++) {
        sqlite3_finalize(reads[collation][descending][0]);
        sqlite3_finalize(reads[collation][descending][1]);
    }
    sqlite3_finalize(insert);
    sqlite3_finalize(insert_raw);
}

static int interrupt_after;
static int interrupt_progress(void *context) {
    (void) context;
    return --interrupt_after <= 0;
}

/* An aggregate stopped mid-walk with its buffers grown frees them: SQLite's
 * memory in use is back to what it was before the statement. */
static void check_key_order_interrupt(sqlite3 *db, int encoding) {
    if (!exec_ok(db, "CREATE TABLE ki(k TEXT PRIMARY KEY, v) WITHOUT ROWID;"
        "INSERT INTO ki SELECT printf('%05d', n) || hex(randomblob(200 + n % 1800)), n FROM "
        "(WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 600) SELECT n FROM s)")) return;
    char sql[256];
    snprintf(sql, sizeof sql, "SELECT sqlite_explorer_key_order('%cB+', c0) FROM (SELECT +k AS c0 FROM main.ki INDEXED BY sqlite_autoindex_ki_1 ORDER BY main.ki.k COLLATE BINARY)",
        key_encoding_codes[encoding]);
    if (single_answer(db, sql) != 0) fail("an ordered table read out of order", sql);
    for (int attempt = 0; attempt < 4; attempt++) {
        sqlite3_int64 before = sqlite3_memory_used();
        sqlite3_stmt *stmt = 0;
        if (sqlite3_prepare_v2(db, sql, -1, &stmt, 0) != SQLITE_OK) { fail(sqlite3_errmsg(db), sql); return; }
        interrupt_after = 5 + (int) pick(900);
        sqlite3_progress_handler(db, 10, interrupt_progress, 0);
        int rc = sqlite3_step(stmt);
        sqlite3_progress_handler(db, 0, 0, 0);
        if (rc != SQLITE_INTERRUPT && rc != SQLITE_ROW) fail(sqlite3_errmsg(db), sql);
        if (rc == SQLITE_INTERRUPT) key_interrupts_checked++;
        sqlite3_finalize(stmt);
        if (sqlite3_memory_used() != before) fail("an interrupted key_order read kept memory", sql);
    }
}

/* pairs: also every pair of check_key_pairs (once per encoding is enough). */
static void check_key_orders(sqlite3 *db, int encoding, int sequences, int pairs) {
    if (!exec_ok(db, "CREATE TABLE ks(i INTEGER PRIMARY KEY, a, b, c, ra REAL, rb REAL, rc REAL);"
        "CREATE TABLE kst(a, b, c, ra REAL, rb REAL, rc REAL)")) return;
    for (int index = 0; index < sequences; index++) check_key_sequence(db, encoding);
    if (pairs) check_key_pairs(db, encoding);
    for (int index = 0; index < 6; index++) check_key_table(db, encoding, index);
    check_key_order_interrupt(db, encoding);
}

/* ---- kept rows ------------------------------------------------------------ */

#ifndef SQLITE_EXPLORER_KEEP_MAX_BYTES
#error "build with the same SQLITE_EXPLORER_KEEP_MAX_BYTES as query-plan.c"
#endif
#define KEEP_SOURCES 6
static long keep_values_checked, keep_full_checked, keep_interrupts_checked;
static unsigned char keep_token[32], keep_other[32];

/* One call that answers one integer, with ?1 the token and ?2, ?3 as given: its result code. */
static int keep_call(sqlite3 *db, const char *sql, const unsigned char *token, sqlite3_int64 a, sqlite3_int64 b, sqlite3_int64 *answer) {
    sqlite3_stmt *stmt = 0;
    if (sqlite3_prepare_v2(db, sql, -1, &stmt, 0) != SQLITE_OK) { fail(sqlite3_errmsg(db), sql); return -1; }
    sqlite3_bind_blob(stmt, 1, token, 32, SQLITE_STATIC);
    if (sqlite3_bind_parameter_count(stmt) > 1) sqlite3_bind_int64(stmt, 2, a);
    if (sqlite3_bind_parameter_count(stmt) > 2) sqlite3_bind_int64(stmt, 3, b);
    int rc = sqlite3_step(stmt);
    if (rc == SQLITE_ROW && answer) *answer = sqlite3_column_int64(stmt, 0);
    if (rc == SQLITE_ROW) rc = sqlite3_step(stmt);
    sqlite3_finalize(stmt);
    return rc == SQLITE_DONE ? SQLITE_OK : rc;
}

static void keep_must(sqlite3 *db, const char *sql, sqlite3_int64 a, sqlite3_int64 want) {
    sqlite3_int64 answer = -1;
    if (keep_call(db, sql, keep_token, a, 0, &answer) != SQLITE_OK) fail(sqlite3_errmsg(db), sql);
    else if (want >= 0 && answer != want) fail("another answer than expected", sql);
}

static void keep_refused(sqlite3 *db, const char *sql, const unsigned char *token, sqlite3_int64 a, sqlite3_int64 b) {
    int rc = keep_call(db, sql, token, a, b, 0);
    if (rc != SQLITE_ERROR || sqlite3_extended_errcode(db) != SQLITE_ERROR) fail("was not refused as a plain error", sql);
}

static void keep_source_columns(struct sql *s, int columns) {
    char piece[16];
    for (int i = 0; i < columns; i++) { snprintf(piece, sizeof piece, i ? ", c%d" : "c%d", i); add(s, piece); }
}

/* The bytes of a TEXT or BLOB column as stored: another order of calls would convert UTF-16. */
static int keep_column_bytes(sqlite3_stmt *stmt, int column, int utf8) {
    return sqlite3_column_type(stmt, column) == SQLITE_TEXT && !utf8 ? sqlite3_column_bytes16(stmt, column) : sqlite3_column_bytes(stmt, column);
}

static int keep_same_value(sqlite3_stmt *a, int i, sqlite3_stmt *b, int j, int utf8) {
    int type = sqlite3_column_type(a, i);
    if (type != sqlite3_column_type(b, j)) return 0;
    if (type == SQLITE_INTEGER) return sqlite3_column_int64(a, i) == sqlite3_column_int64(b, j);
    if (type == SQLITE_FLOAT) { double x = sqlite3_column_double(a, i), y = sqlite3_column_double(b, j); return memcmp(&x, &y, sizeof x) == 0; }
    if (type == SQLITE_NULL) return 1;
    int length = keep_column_bytes(a, i, utf8);
    return length == keep_column_bytes(b, j, utf8) && (length == 0 || memcmp(sqlite3_column_blob(a, i), sqlite3_column_blob(b, j), (size_t) length) == 0);
}

/* Every value of source `number`, kept as entry `number`, in the order of its rows or in any order. */
static void keep_compare(sqlite3 *db, int number, int columns, int rows, int utf8) {
    struct sql source = { 0 }, kept = { 0 };
    add(&source, "SELECT "); keep_source_columns(&source, columns);
    char piece[96];
    snprintf(piece, sizeof piece, " FROM s%d WHERE i = ?1", number); add(&source, piece);
    add(&kept, "SELECT ");
    for (int i = 0; i < columns; i++) { snprintf(piece, sizeof piece, "%ssqlite_explorer_keep_value(?1, %d, 1, ?2, %d)", i ? ", " : "", number, i); add(&kept, piece); }
    sqlite3_stmt *a = 0, *b = 0;
    if (sqlite3_prepare_v2(db, source.text, -1, &a, 0) != SQLITE_OK || sqlite3_prepare_v2(db, kept.text, -1, &b, 0) != SQLITE_OK) { fail(sqlite3_errmsg(db), kept.text); return; }
    int any = (int) pick(2);
    for (int read = 0; read < rows; read++) {
        int row = any ? (int) pick((unsigned) rows) : read;
        sqlite3_bind_int(a, 1, row);
        sqlite3_bind_blob(b, 1, keep_token, 32, SQLITE_STATIC);
        sqlite3_bind_int(b, 2, row);
        if (sqlite3_step(a) != SQLITE_ROW || sqlite3_step(b) != SQLITE_ROW) { fail(sqlite3_errmsg(db), kept.text); break; }
        for (int i = 0; i < columns; i++) {
            if (!keep_same_value(a, i, b, i, utf8)) fail("a kept value came back changed", kept.text);
            keep_values_checked++;
        }
        sqlite3_reset(a); sqlite3_reset(b);
    }
    sqlite3_finalize(a); sqlite3_finalize(b);
    free(source.text); free(kept.text);
}

static sqlite3 *keep_connection(const char *encoding) {
    sqlite3 *db = 0;
    char pragma[64];
    if (sqlite3_open(":memory:", &db) != SQLITE_OK) exit(2);
    snprintf(pragma, sizeof pragma, "PRAGMA encoding = '%s'", encoding);
    sqlite3_exec(db, pragma, 0, 0, 0);
    return db;
}

/* On the native runtime's SQLite, where these functions run: before 3.55.0
 * sqlite3_bind_value took the byte order mark off a UTF-16 TEXT. */
static int keep_runs_here(void) { return sqlite3_libversion_number() >= 3055000; }

static void check_keep(int encoding) {
    if (!keep_runs_here()) return;
    static const char *names[] = { "UTF-8", "UTF-16le", "UTF-16be" };
    static const char *begin = "SELECT sqlite_explorer_keep_begin(?1, 'e')", *commit = "SELECT sqlite_explorer_keep_commit(?1)",
        *rollback = "SELECT sqlite_explorer_keep_rollback(?1)", *bytes = "SELECT sqlite_explorer_keep_bytes(?1)",
        *value = "SELECT typeof(sqlite_explorer_keep_value(?1, ?2, 1, ?3, 0)) IS NOT NULL",
        *column = "SELECT typeof(sqlite_explorer_keep_value(?1, ?2, 1, 0, ?3)) IS NOT NULL";
    static int claimed;
    int utf8 = encoding == 0, columns[KEEP_SOURCES], rows[KEEP_SOURCES];
    sqlite3_int64 memory = sqlite3_memory_used();
    sqlite3 *db = keep_connection(names[encoding]);
    for (int i = 0; i < 32; i++) { if (!claimed) keep_token[i] = (unsigned char) rng(); keep_other[i] = keep_token[i]; }
    keep_other[pick(32)] ^= 1;
    if (!claimed) {
        keep_refused(db, begin, keep_token, 0, 0);
        keep_refused(db, "SELECT sqlite_explorer_keep_claim(substr(?1, 2))", keep_token, 0, 0);
        claimed = 1;
    }
    keep_must(db, "SELECT sqlite_explorer_keep_claim(?1)", 0, 1);
    static const char *const calls[] = { "SELECT sqlite_explorer_keep_claim(?1)", "SELECT sqlite_explorer_keep_begin(?1, 'e')",
        "SELECT sqlite_explorer_keep_commit(?1)", "SELECT sqlite_explorer_keep_rollback(?1)", "SELECT sqlite_explorer_keep_clear(?1)",
        "SELECT sqlite_explorer_keep_bytes(?1)", "SELECT sqlite_explorer_keep_rows(?1, 1, 1, 'x')", "SELECT sqlite_explorer_keep_value(?1, 1, 1, 0, 0)" };
    for (unsigned i = 0; i < sizeof calls / sizeof *calls; i++) keep_refused(db, calls[i], keep_other, 0, 0);
    keep_must(db, bytes, 0, 0);
    keep_refused(db, "SELECT sqlite_explorer_keep_rows(?1, 1, 1, 'x')", keep_token, 0, 0);

    exec_ok(db, "CREATE TABLE changed(x); BEGIN");
    for (int number = 0; number < KEEP_SOURCES; number++) {
        struct sql create = { 0 }, insert = { 0 }, copy = { 0 };
        char piece[64];
        columns[number] = number == 5 ? 900 : 1 + (int) pick(9);
        rows[number] = number == 5 ? 2 : 2 + (int) pick(12);
        snprintf(piece, sizeof piece, "CREATE TABLE s%d(i INTEGER PRIMARY KEY, ", number); add(&create, piece);
        keep_source_columns(&create, columns[number]); add(&create, ")");
        exec_ok(db, create.text);
        /* Half the TEXT goes in as the bytes of a BLOB, which is how TEXT that is not valid in the encoding gets in. */
        snprintf(piece, sizeof piece, "INSERT INTO s%d VALUES(?1", number); add(&insert, piece);
        for (int i = 0; i < columns[number]; i++) { snprintf(piece, sizeof piece, pick(2) ? ", ?%d" : ", CAST(?%d AS TEXT)", i + 2); add(&insert, piece); }
        add(&insert, ")");
        sqlite3_stmt *stmt = 0;
        if (sqlite3_prepare_v2(db, insert.text, -1, &stmt, 0) != SQLITE_OK) { fail(sqlite3_errmsg(db), insert.text); return; }
        for (int row = 0; row < rows[number]; row++) {
            uint64_t hash = 0;
            sqlite3_bind_int(stmt, 1, row);
            for (int i = 0; i < columns[number]; i++) bind_value(stmt, i + 2, &hash);
            if (sqlite3_step(stmt) != SQLITE_DONE) fail(sqlite3_errmsg(db), insert.text);
            sqlite3_reset(stmt);
        }
        sqlite3_finalize(stmt);
        add(&copy, "SELECT sqlite_explorer_keep_rows(?1, ?2, 1, "); keep_source_columns(&copy, columns[number]);
        snprintf(piece, sizeof piece, ") FROM s%d", number); add(&copy, piece);
        if (number == 0) exec_ok(db, "COMMIT; BEGIN; INSERT INTO changed VALUES(1)");
        else if (pick(2)) exec_ok(db, "COMMIT; BEGIN; INSERT INTO changed VALUES(1)");
        keep_must(db, begin, 0, 1);
        keep_must(db, copy.text, number, rows[number]);
        keep_must(db, commit, 0, 1);
        if (number == 2) {
            /* A copy taken back, whose table is made again after it, and a read that goes on past it. */
            keep_must(db, value, 0, 1);
            keep_must(db, begin, 0, 1);
            keep_must(db, "SELECT sqlite_explorer_keep_rows(?1, 100, 1, 1,2,3,4,5,6,7,8,9,10,11)", 0, 1);
            keep_must(db, rollback, 0, 1);
            if (keep_call(db, value, keep_token, 0, 1, 0) != SQLITE_OK) fail(sqlite3_errmsg(db), "a read past a copy taken back");
            keep_refused(db, value, keep_token, 100, 0);
            keep_must(db, begin, 0, 1);
            keep_must(db, "SELECT sqlite_explorer_keep_rows(?1, 101, 1, 1,2,3,4,5,6,7,8,9,10,11)", 0, 1);
            keep_must(db, commit, 0, 1);
        }
        free(create.text); free(insert.text); free(copy.text);
    }
    exec_ok(db, "COMMIT; BEGIN; DELETE FROM changed; ROLLBACK");
    for (int number = 0; number < KEEP_SOURCES; number++) keep_compare(db, number, columns[number], rows[number], utf8);
    for (int number = 0; number < KEEP_SOURCES; number++) {
        keep_refused(db, value, keep_token, number, rows[number]);
        keep_refused(db, value, keep_token, number, -1);
        keep_refused(db, column, keep_token, number, columns[number]);
        keep_refused(db, column, keep_token, number, -1);
    }
    keep_refused(db, value, keep_token, KEEP_SOURCES, 0);

    /* No room: a plain error, the caller's transaction open with its change, the copies before it as they were. */
    exec_ok(db, "CREATE TABLE large(x); BEGIN; INSERT INTO changed VALUES(2)");
    for (int whole = 0; whole < 2; whole++) {
        char fill[200];
        snprintf(fill, sizeof fill, "DELETE FROM large; WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < %d) INSERT INTO large SELECT randomblob(%d) FROM n",
            whole ? 1 : 40, whole ? SQLITE_EXPLORER_KEEP_MAX_BYTES + 1 : SQLITE_EXPLORER_KEEP_MAX_BYTES / 32);
        exec_ok(db, fill);
        keep_must(db, begin, 0, 1);
        keep_refused(db, "SELECT sqlite_explorer_keep_rows(?1, 200, 1, x) FROM large", keep_token, 0, 0);
        if (!strstr(sqlite3_errmsg(db), "the copy is full")) fail(sqlite3_errmsg(db), "a full copy");
        if (sqlite3_get_autocommit(db)) fail("a full copy ended the caller's transaction", "keep_rows");
        keep_must(db, rollback, 0, 1);
        keep_refused(db, value, keep_token, 200, 0);
        sqlite3_int64 size = 0;
        if (keep_call(db, bytes, keep_token, 0, 0, &size) != SQLITE_OK || size <= 0 || size > SQLITE_EXPLORER_KEEP_MAX_BYTES) fail("a copy over its bound", bytes);
        keep_full_checked++;
    }
    if (single_answer(db, "SELECT count(*) FROM changed WHERE x = 2") != 1) fail("the caller's change is gone", "keep_rows");

    /* Interrupted while it copies. */
    exec_ok(db, "DELETE FROM large; WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400) INSERT INTO large SELECT i FROM n");
    keep_must(db, begin, 0, 1);
    interrupt_after = 2 + (int) pick(60);
    sqlite3_progress_handler(db, 20, interrupt_progress, 0);
    int rc = keep_call(db, "SELECT sqlite_explorer_keep_rows(?1, 300, 1, x) FROM large", keep_token, 0, 0, 0);
    sqlite3_progress_handler(db, 0, 0, 0);
    if (rc == SQLITE_INTERRUPT) keep_interrupts_checked++;
    keep_must(db, rollback, 0, 1);
    keep_refused(db, value, keep_token, 300, 0);
    for (int number = 0; number < KEEP_SOURCES; number++) keep_compare(db, number, columns[number], rows[number], utf8);

    /* The rows outlive the connection they came from. */
    sqlite3_exec(db, "ROLLBACK", 0, 0, 0);
    if (sqlite3_close(db) != SQLITE_OK) { fprintf(stderr, "close: %s\n", sqlite3_errmsg(db)); failures++; }
    db = keep_connection(names[encoding]);
    for (int number = 0; number < KEEP_SOURCES; number++) keep_must(db, value, number, 1);
    keep_must(db, "SELECT sqlite_explorer_keep_clear(?1)", 0, 1);
    keep_must(db, bytes, 0, 0);
    keep_refused(db, value, keep_token, 0, 0);
    sqlite3_close(db);
    if (sqlite3_memory_used() != memory) fail("a cleared copy kept memory", "SELECT sqlite_explorer_keep_clear(?1)");
}

/* ---- the read of the main file -------------------------------------------- */

static int file_read_fails(sqlite3_file *file, void *out, int amount, sqlite3_int64 offset) {
    (void) file; (void) out; (void) amount; (void) offset;
    return SQLITE_IOERR_READ;
}

static void file_read_is(sqlite3 *db, sqlite3_int64 want, const char *what) {
    static const char *const sql = "SELECT sqlite_explorer_file_read()";
    sqlite3_stmt *stmt = 0;
    if (sqlite3_prepare_v2(db, sql, -1, &stmt, 0) != SQLITE_OK || sqlite3_step(stmt) != SQLITE_ROW) fail(sqlite3_errmsg(db), sql);
    else if (sqlite3_column_int64(stmt, 0) != want) fail(what, sql);
    sqlite3_finalize(stmt);
}

static void check_file_read(void) {
    const char *folder = getenv("TMPDIR");
    char name[1024];
    snprintf(name, sizeof name, "%s/file-read-XXXXXX", folder && *folder ? folder : "/tmp");
    int made = mkstemp(name);
    if (made < 0) { fail("no temporary file", name); return; }
    close(made);
    sqlite3 *db = 0;
    if (sqlite3_open(":memory:", &db) != SQLITE_OK) { fail("no database in memory", name); return; }
    file_read_is(db, SQLITE_OK, "a database in memory did not pass for read");
    sqlite3_close(db);
    sqlite3_file *file = 0;
    if (sqlite3_open(name, &db) != SQLITE_OK || sqlite3_file_control(db, 0, SQLITE_FCNTL_FILE_POINTER, &file) != SQLITE_OK || !file) { fail("no database file", name); return; }
    file_read_is(db, SQLITE_OK, "an empty file did not pass for read");
    if (sqlite3_exec(db, "CREATE TABLE t(a); INSERT INTO t VALUES (1); BEGIN; SELECT * FROM t", 0, 0, 0) != SQLITE_OK) fail(sqlite3_errmsg(db), name);
    file_read_is(db, SQLITE_OK, "a file did not pass for read");
    const sqlite3_io_methods *methods = file->pMethods;
    sqlite3_io_methods failing = *methods;
    failing.xRead = file_read_fails;
    file->pMethods = &failing;
    if (sqlite3_exec(db, "SELECT * FROM t", 0, 0, 0) != SQLITE_OK) fail("the cache did not answer", name);
    file_read_is(db, SQLITE_IOERR_READ, "a file that cannot be read passed for read");
    file->pMethods = methods;
    file_read_is(db, SQLITE_OK, "a file that is read again did not pass for read");
    if (sqlite3_close(db) != SQLITE_OK) fail("the database file was not closed", name);
    unlink(name);
}

int main(int argc, char **argv) {
    uint64_t seed = argc > 1 ? strtoull(argv[1], 0, 10) : 1;
    long databases = argc > 2 ? atol(argv[2]) : 30, per_database = argc > 3 ? atol(argv[3]) : 2000;
    static const char *encodings[] = { "UTF-8", "UTF-16le", "UTF-16be" };
    seen = calloc(SEEN_SLOTS, sizeof *seen);
    if (!seen) return 2;
    if (sqlite_explorer_register_query_plan() != SQLITE_OK) { fprintf(stderr, "registration failed\n"); return 2; }
    check_file_read();
    for (long index = 0; index < databases; index++) {
        rng_state = (seed + (uint64_t) index) * 0x9E3779B97F4A7C15ULL + 1;
        for (int warm = 0; warm < 8; warm++) rng();
        const char *encoding = encodings[index % 3];
        sqlite3 *db = 0;
        if (sqlite3_open(":memory:", &db) != SQLITE_OK) return 2;
        char pragma[64];
        snprintf(pragma, sizeof pragma, "PRAGMA encoding = '%s'", encoding);
        sqlite3_exec(db, pragma, 0, 0, 0);
        /* A fifth of the databases lower SQLite's limits, as a host may. */
        fill_table(db, index % 3 == 0);
        if (index % 5 == 4) { sqlite3_limit(db, SQLITE_LIMIT_LENGTH, 100000); sqlite3_limit(db, SQLITE_LIMIT_LIKE_PATTERN_LENGTH, 40); }
        for (long step = 0; step < per_database; step++) run_statement(db, index % 3 == 0);
        check_real_texts(db, 400);
        check_key_orders(db, (int) (index % 3), 150, index < 3);
        check_keep((int) (index % 3));
        if (sqlite3_close(db) != SQLITE_OK) { fprintf(stderr, "close: %s\n", sqlite3_errmsg(db)); failures++; }
    }
    if (!console_rows_checked) { fprintf(stderr, "FAIL: no console row was checked against its SQL expression\n"); failures++; }
    /* Every encoding the run reached and every collation: both answers, from both reads alike. */
    for (int encoding = 0; encoding < 3 && encoding < databases; encoding++) {
        for (int collation = 0; collation < 3; collation++) {
            if (!key_answers[encoding][collation][0] || !key_answers[encoding][collation][1]) {
                fprintf(stderr, "FAIL: key orders in %s under %s did not see both answers (%ld in order, %ld out of order)\n",
                    encodings[encoding], key_collations[collation], key_answers[encoding][collation][0], key_answers[encoding][collation][1]);
                failures++;
            }
        }
    }
    if (!key_interrupts_checked) { fprintf(stderr, "FAIL: no key_order read was interrupted mid-walk\n"); failures++; }
    if (keep_runs_here() && (!keep_values_checked || !keep_full_checked || (databases > 5 && !keep_interrupts_checked))) { fprintf(stderr, "FAIL: no kept value, full copy or interrupted copy was checked\n"); failures++; }
    printf("seed %llu: %ld statements (%ld distinct inputs), %ld rows; packs %ld, previews %ld, likes %ld (%ld decided), REAL texts %ld, console rows %ld, "
        "key orders: %ld sequences, %ld pairs, %ld tables, %ld interrupts; kept values %ld, full copies %ld, interrupted %ld; failures %ld\n",
        (unsigned long long) seed, statements, distinct_inputs, rows_checked, packs_checked, previews_checked, likes_checked, likes_decided,
        real_texts_checked, console_rows_checked, key_sequences_checked, key_pairs_checked, key_tables_checked, key_interrupts_checked,
        keep_values_checked, keep_full_checked, keep_interrupts_checked, failures);
    free(seen);
    /* Release SQLite's own allocations so a leak report names only real leaks. */
    sqlite3_reset_auto_extension();
    sqlite3_shutdown();
    return failures ? 1 : 0;
}
