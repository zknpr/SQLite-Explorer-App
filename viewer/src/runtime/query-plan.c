/*
 * Bounded EXPLAIN QUERY PLAN reader and grid cell helpers, compiled into
 * sql.js and as a native loadable SQLite extension. Only this file owns plan
 * extraction: neither JavaScript binding has to materialize an unbounded
 * detail string or array.
 */
#include "sqlite3ext.h"
SQLITE_EXTENSION_INIT1

#ifndef SQLITE_EXPLORER_PLAN_MAX_ROWS
#define SQLITE_EXPLORER_PLAN_MAX_ROWS 1001
#endif
#ifndef SQLITE_EXPLORER_PLAN_MAX_DETAIL_BYTES
#define SQLITE_EXPLORER_PLAN_MAX_DETAIL_BYTES 65536
#endif
#define PLAN_MAX_JSON_BYTES (4 * 1024 * 1024)
#define PLAN_MAX_SQL_BYTES (4 * 65536)
#define PLAN_MAX_VDBE_OPS 100000

static int bounded_length(const char *text, int limit) {
    int length = 0;
    while (length < limit && text[length]) length++;
    return length;
}

static int empty_tail(const char *tail) {
    while (*tail == ' ' || *tail == '\n' || *tail == '\r' || *tail == '\t' || *tail == '\f') tail++;
    return *tail == 0;
}

/* Reserve the escaped size before appending any bytes to the result buffer. */
static int append_detail(sqlite3_str *output, const unsigned char *text, int length) {
    int escaped = 2;
    for (int index = 0; index < length; index++) {
        escaped += text[index] < 0x20 ? 6 : (text[index] == '"' || text[index] == '\\' ? 2 : 1);
    }
    if (escaped > PLAN_MAX_JSON_BYTES - sqlite3_str_length(output) - 2) return SQLITE_TOOBIG;
    sqlite3_str_appendchar(output, 1, '"');
    int start = 0;
    for (int index = 0; index < length; index++) {
        unsigned char value = text[index];
        if (value < 0x20 || value == '"' || value == '\\') {
            sqlite3_str_append(output, (const char *) text + start, index - start);
            if (value < 0x20) sqlite3_str_appendf(output, "\\u%04x", (unsigned) value);
            else { sqlite3_str_appendchar(output, 1, '\\'); sqlite3_str_appendchar(output, 1, value); }
            start = index + 1;
        }
    }
    sqlite3_str_append(output, (const char *) text + start, length - start);
    sqlite3_str_appendchar(output, 1, '"');
    return sqlite3_str_errcode(output);
}

static void query_plan(sqlite3_context *context, int argc, sqlite3_value **argv) {
    sqlite3 *db = sqlite3_context_db_handle(context);
    sqlite3_stmt *check = 0, *plan = 0;
    sqlite3_str *output = 0;
    char *wrapped = 0, *explained = 0, *json = 0;
    const char *tail = 0, *message = 0;
    char sqlite_message[4097];
    int rc = SQLITE_OK, rows = 0;
    int old_length = -1, old_sql_length = -1, old_ops = -1;

    if (argc < 1 || argc > 101 || sqlite3_value_type(argv[0]) != SQLITE_TEXT) {
        sqlite3_result_error(context, "Query plan requires SQL text and at most 100 positional parameters.", -1);
        return;
    }
    int sql_bytes = sqlite3_value_bytes(argv[0]);
    if (sql_bytes > PLAN_MAX_SQL_BYTES) {
        sqlite3_result_error(context, "Query plan SQL exceeds 262,144 UTF-8 bytes.", -1);
        return;
    }
    const char *sql = (const char *) sqlite3_value_text(argv[0]);
    if (!sql) { sqlite3_result_error_nomem(context); return; }
    if (bounded_length(sql, sql_bytes) != sql_bytes) {
        sqlite3_result_error(context, "Query plan SQL must not contain NUL characters.", -1);
        return;
    }

    /* Limit compilation as well as extraction. These connection limits are
     * restored on every exit, before SQLite returns to the caller's statement.
     * Never raise a stricter limit previously installed by the host. */
    old_length = sqlite3_limit(db, SQLITE_LIMIT_LENGTH, -1);
    sqlite3_limit(db, SQLITE_LIMIT_LENGTH, old_length < 1048576 ? old_length : 1048576);
    old_sql_length = sqlite3_limit(db, SQLITE_LIMIT_SQL_LENGTH, -1);
    sqlite3_limit(db, SQLITE_LIMIT_SQL_LENGTH, old_sql_length < 524288 ? old_sql_length : 524288);
    old_ops = sqlite3_limit(db, SQLITE_LIMIT_VDBE_OP, -1);
    sqlite3_limit(db, SQLITE_LIMIT_VDBE_OP, old_ops < PLAN_MAX_VDBE_OPS ? old_ops : PLAN_MAX_VDBE_OPS);

    /* Compile inside SELECT grammar before preparing the original text.
     * Some PRAGMAs have prepare-time effects, so readonly() alone is not an
     * adequate admission check for arbitrary input. No user SELECT is stepped. */
    wrapped = sqlite3_mprintf("SELECT * FROM (\n%s\n)", sql);
    if (!wrapped) { rc = SQLITE_NOMEM; goto cleanup; }
    rc = sqlite3_prepare_v2(db, wrapped, -1, &check, &tail);
    if (rc != SQLITE_OK) goto cleanup;
    if (!check || !empty_tail(tail) || !sqlite3_stmt_readonly(check)) {
        message = "Exactly one read query is required for a query plan."; goto cleanup;
    }
    if (sqlite3_bind_parameter_count(check) != argc - 1) {
        message = "Query plan positional parameter count does not match."; goto cleanup;
    }
    rc = sqlite3_finalize(check); check = 0;
    if (rc != SQLITE_OK) goto cleanup;

    explained = sqlite3_mprintf("EXPLAIN QUERY PLAN %s", sql);
    if (!explained) { rc = SQLITE_NOMEM; goto cleanup; }
    rc = sqlite3_prepare_v2(db, explained, -1, &plan, &tail);
    if (rc != SQLITE_OK) goto cleanup;
    if (!plan || !empty_tail(tail) || sqlite3_column_count(plan) != 4) {
        message = "SQLite returned an unsupported query plan."; goto cleanup;
    }
    for (int index = 1; index < argc; index++) {
        rc = sqlite3_bind_value(plan, index, argv[index]);
        if (rc != SQLITE_OK) goto cleanup;
    }
    output = sqlite3_str_new(0);
    if (!output) { rc = SQLITE_NOMEM; goto cleanup; }
    sqlite3_str_appendchar(output, 1, '[');
    while (rows < SQLITE_EXPLORER_PLAN_MAX_ROWS && (rc = sqlite3_step(plan)) == SQLITE_ROW) {
        /* Inspect SQLite-owned UTF-8 before copying it into a result string. */
        const unsigned char *detail = sqlite3_column_text(plan, 3);
        int length = sqlite3_column_bytes(plan, 3);
        if (!detail) { rc = SQLITE_NOMEM; goto cleanup; }
        if (length > SQLITE_EXPLORER_PLAN_MAX_DETAIL_BYTES) {
            message = "Query plan detail exceeds the 65,536-byte limit."; goto cleanup;
        }
        if (sqlite3_str_length(output) > PLAN_MAX_JSON_BYTES - 100) {
            message = "Query plan exceeds the 4 MiB result limit."; goto cleanup;
        }
        sqlite3_str_appendf(output, "%s[%d,%d,%d,", rows ? "," : "",
            sqlite3_column_int(plan, 0), sqlite3_column_int(plan, 1), sqlite3_column_int(plan, 2));
        rc = append_detail(output, detail, length);
        if (rc != SQLITE_OK) {
            if (rc == SQLITE_TOOBIG) message = "Query plan exceeds the 4 MiB result limit.";
            goto cleanup;
        }
        sqlite3_str_appendchar(output, 1, ']');
        rows++;
    }
    if (rc != SQLITE_DONE && rc != SQLITE_OK) goto cleanup;
    sqlite3_str_appendchar(output, 1, ']');
    rc = sqlite3_str_errcode(output);

cleanup:
    if (rc != SQLITE_OK && rc != SQLITE_DONE && !message) {
        const char *error = rc == SQLITE_NOMEM ? "Query plan compilation or allocation limit exceeded." : sqlite3_errmsg(db);
        int length = bounded_length(error, 4096);
        for (int index = 0; index < length; index++) sqlite_message[index] = error[index];
        sqlite_message[length] = 0;
        message = sqlite_message;
    }
    if (check) sqlite3_finalize(check);
    if (plan) sqlite3_finalize(plan);
    sqlite3_free(wrapped);
    sqlite3_free(explained);
    if (output) json = sqlite3_str_finish(output);
    if (old_length >= 0) sqlite3_limit(db, SQLITE_LIMIT_LENGTH, old_length);
    if (old_sql_length >= 0) sqlite3_limit(db, SQLITE_LIMIT_SQL_LENGTH, old_sql_length);
    if (old_ops >= 0) sqlite3_limit(db, SQLITE_LIMIT_VDBE_OP, old_ops);
    if (message) { sqlite3_free(json); sqlite3_result_error(context, message, -1); }
    else if (!json) sqlite3_result_error_nomem(context);
    else sqlite3_result_text(context, json, -1, sqlite3_free);
}

/*
 * Grid page cell helpers. Each replaces SQL that called typeof() and
 * octet_length() several times per cell. Engines call them only for UTF-8
 * databases, where sqlite3_value_text() and sqlite3_value_bytes() return the
 * stored bytes unconverted, and every scan stays inside those bytes.
 */
static int byte_limit(sqlite3_context *context, sqlite3_value *value, sqlite3_int64 *limit) {
    if (sqlite3_value_type(value) != SQLITE_INTEGER
        || (*limit = sqlite3_value_int64(value)) < 0 || *limit > 0x7fffffff) {
        sqlite3_result_error(context, "Grid cell helper limits must be integers from 0 to 2147483647.", -1);
        return 0;
    }
    return 1;
}

static int is_oversized(sqlite3_value *value, sqlite3_int64 limit) {
    int type = sqlite3_value_type(value);
    return (type == SQLITE_TEXT || type == SQLITE_BLOB) && sqlite3_value_bytes(value) > limit;
}

/* substr(value, 1, characters) as the bundled SQLite divides text: NUL ends
 * it, and any other byte above 0x7f starts a character that absorbs the
 * continuation bytes after it (tag-20260418-01 in sqlite3.c). SQLite leaves
 * that division of malformed UTF-8 unspecified, so the differential tests
 * compare this with substr() on every runtime build. */
static int text_prefix_bytes(const unsigned char *text, int length, sqlite3_int64 characters) {
    int index = 0;
    while (index < length && characters > 0) {
        unsigned char lead = text[index];
        if (!lead) break;
        index++;
        if (lead >= 0x80) {
            while (index < length && (text[index] & 0xc0) == 0x80) index++;
        }
        characters--;
    }
    return index;
}

/* The value, or a bounded prefix of TEXT or a BLOB longer than limit bytes. */
static void cell_preview(sqlite3_context *context, int argc, sqlite3_value **argv) {
    sqlite3_int64 limit, characters;
    (void) argc;
    if (!byte_limit(context, argv[1], &limit) || !byte_limit(context, argv[2], &characters)) return;
    int type = sqlite3_value_type(argv[0]);
    if (type == SQLITE_TEXT) {
        const unsigned char *text = sqlite3_value_text(argv[0]);
        int length = sqlite3_value_bytes(argv[0]);
        if (!text) { sqlite3_result_error_nomem(context); return; }
        if (length > limit) {
            sqlite3_result_text(context, (const char *) text,
                text_prefix_bytes(text, length, characters), SQLITE_TRANSIENT);
            return;
        }
    } else if (type == SQLITE_BLOB) {
        const void *blob = sqlite3_value_blob(argv[0]);
        if (sqlite3_value_bytes(argv[0]) > limit) {
            sqlite3_result_blob(context, blob, (int) limit, SQLITE_TRANSIENT);
            return;
        }
    }
    sqlite3_result_value(context, argv[0]);
}

/* NULL when no argument after the limit is oversized, otherwise one token
 * per argument joined by '|': empty, or t/b and the byte length. */
static void cell_metadata(sqlite3_context *context, int argc, sqlite3_value **argv) {
    sqlite3_int64 limit;
    if (argc < 2) {
        sqlite3_result_error(context, "Grid cell metadata requires a limit and at least one value.", -1);
        return;
    }
    if (!byte_limit(context, argv[0], &limit)) return;
    int index = 1;
    while (index < argc && !is_oversized(argv[index], limit)) index++;
    if (index == argc) return;
    sqlite3_str *output = sqlite3_str_new(0);
    for (index = 1; index < argc; index++) {
        if (index > 1) sqlite3_str_appendchar(output, 1, '|');
        if (is_oversized(argv[index], limit)) {
            sqlite3_str_appendf(output, "%c%d",
                sqlite3_value_type(argv[index]) == SQLITE_TEXT ? 't' : 'b',
                sqlite3_value_bytes(argv[index]));
        }
    }
    int rc = sqlite3_str_errcode(output);
    int length = sqlite3_str_length(output);
    char *tokens = sqlite3_str_finish(output);
    if (rc != SQLITE_OK || !tokens) {
        sqlite3_free(tokens);
        if (rc == SQLITE_TOOBIG) sqlite3_result_error_toobig(context);
        else sqlite3_result_error_nomem(context);
        return;
    }
    sqlite3_result_text(context, tokens, length, sqlite3_free);
}

/* Shortest-form UTF-8 scalar values with no NUL, no leading BOM and neither
 * U+FFFE nor U+FFFF. Both engines decode such bytes to a string that encodes
 * back to them; anything else needs the stored bytes. Returns the string's
 * UTF-16 length, or -1 when the bytes are not plain. */
static int plain_utf8_units(const unsigned char *text, int length) {
    if (length >= 3 && text[0] == 0xef && text[1] == 0xbb && text[2] == 0xbf) return -1;
    int index = 0, units = 0;
    while (index < length) {
        unsigned lead = text[index];
        if (lead < 0x80) {
            if (!lead) return -1;
            index++;
            units++;
            continue;
        }
        int extra = lead >= 0xc2 && lead <= 0xdf ? 1
            : lead >= 0xe0 && lead <= 0xef ? 2
            : lead >= 0xf0 && lead <= 0xf4 ? 3 : 0;
        if (!extra || length - index <= extra) return -1;
        unsigned point = lead & (0x3fu >> extra);
        for (int offset = 1; offset <= extra; offset++) {
            unsigned next = text[index + offset];
            if ((next & 0xc0) != 0x80) return -1;
            point = (point << 6) | (next & 0x3f);
        }
        if (extra == 2 && (point < 0x800 || (point >= 0xd800 && point <= 0xdfff) || point >= 0xfffe)) return -1;
        if (extra == 3 && (point < 0x10000 || point > 0x10ffff)) return -1;
        index += extra + 1;
        units += extra == 3 ? 2 : 1;
    }
    return units;
}

static int is_plain_utf8(const unsigned char *text, int length) {
    return plain_utf8_units(text, length) >= 0;
}

/* For TEXT of at most limit bytes: NULL when is_plain_utf8, else its bytes as
 * a BLOB. 0 for longer TEXT and NULL for other values, so the common cells
 * cost nothing to transport. */
static void cell_text_check(sqlite3_context *context, int argc, sqlite3_value **argv) {
    sqlite3_int64 limit;
    (void) argc;
    if (!byte_limit(context, argv[1], &limit)) return;
    if (sqlite3_value_type(argv[0]) != SQLITE_TEXT) return;
    const unsigned char *text = sqlite3_value_text(argv[0]);
    int length = sqlite3_value_bytes(argv[0]);
    if (!text) { sqlite3_result_error_nomem(context); return; }
    if (length > limit) sqlite3_result_int(context, 0);
    else if (!is_plain_utf8(text, length)) sqlite3_result_blob(context, text, length, SQLITE_TRANSIENT);
}

static unsigned char fold_ascii(unsigned char c) {
    return c >= 'A' && c <= 'Z' ? (unsigned char) (c | 0x20) : c;
}

static int contains_folded(const unsigned char *text, int length, const unsigned char *needle, int size) {
    for (int start = 0; start + size <= length; start++) {
        int index = 0;
        while (index < size && fold_ascii(text[start + index]) == fold_ascii(needle[index])) index++;
        if (index == size) return 1;
    }
    return 0;
}

/* An ASCII needle in NUL-terminated text, stopping at the first NUL as LIKE
 * does. The needle holds no NUL, so a compare never passes the text's. */
static int contains_ascii(const unsigned char *text, const unsigned char *needle, int size) {
    if (!size) return 1;
    unsigned char first = fold_ascii(needle[0]);
    for (const unsigned char *at = text; *at; at++) {
        if (fold_ascii(*at) != first) continue;
        int index = 1;
        while (index < size && fold_ascii(at[index]) == fold_ascii(needle[index])) index++;
        if (index == size) return 1;
    }
    return 0;
}

/* Whether any argument after the first matches LIKE '%needle%' ESCAPE '\'
 * with the first argument as the literal needle: 1, 0, or NULL when only
 * SQLite's LIKE can tell. LIKE folds ASCII case only and stops at a NUL.
 * Its UTF-8 reader returns every byte below 0x80 as itself and never decodes
 * other bytes to one, so an ASCII needle is searched in any text's bytes. A
 * non-ASCII needle is compared byte by byte only with plain UTF-8
 * (is_plain_utf8); other TEXT gives NULL unless a plain value matched. A
 * needle that is not plain, or that LIKE could refuse as too long, always
 * gives NULL. BLOBs never match LIKE in a LIKE_DOESNT_MATCH_BLOBS build and
 * are text in any other. INTEGER and REAL text holds only digits, '-', '+',
 * '.', 'e' and "Inf", so a needle with any other character never matches one
 * and skips its conversion. The caller must not use this under
 * PRAGMA case_sensitive_like. */
static void like_any(sqlite3_context *context, int argc, sqlite3_value **argv) {
    if (argc < 2) {
        sqlite3_result_error(context, "sqlite_explorer_like_any needs a needle and a value", -1);
        return;
    }
    if (sqlite3_value_type(argv[0]) != SQLITE_TEXT) return;
    const unsigned char *needle = sqlite3_value_text(argv[0]);
    int size = sqlite3_value_bytes(argv[0]);
    if (!needle) { sqlite3_result_error_nomem(context); return; }
    /* Escaping at most doubles the needle inside its two '%'. */
    int pattern_limit = sqlite3_limit(sqlite3_context_db_handle(context), SQLITE_LIMIT_LIKE_PATTERN_LENGTH, -1);
    if ((sqlite3_int64) size * 2 + 2 > pattern_limit) return;
    int ascii = 1, integer_text = 1, real_text = 1;
    for (int index = 0; index < size; index++) {
        unsigned char c = fold_ascii(needle[index]);
        int digit = c >= '0' && c <= '9';
        if (!c || c >= 0x80) ascii = 0;
        if (!digit && c != '-') integer_text = 0;
        if (!digit && c != '-' && c != '+' && c != '.' && c != 'e' && c != 'i' && c != 'n' && c != 'f') real_text = 0;
    }
    if (!ascii && !is_plain_utf8(needle, size)) return;
    int blobs_match = sqlite3_user_data(context) != 0;
    int undecided = 0;
    for (int index = 1; index < argc; index++) {
        int type = sqlite3_value_type(argv[index]);
        if (type == SQLITE_NULL
            || (type == SQLITE_INTEGER && !integer_text)
            || (type == SQLITE_FLOAT && !real_text)
            || (type == SQLITE_BLOB && !blobs_match)) continue;
        const unsigned char *text = sqlite3_value_text(argv[index]);
        int length = sqlite3_value_bytes(argv[index]);
        if (!text) {
            if (length) { sqlite3_result_error_nomem(context); return; }
            text = (const unsigned char *) "";
        }
        int found;
        if (ascii) {
            found = contains_ascii(text, needle, size);
        } else if ((type == SQLITE_TEXT || type == SQLITE_BLOB) && !is_plain_utf8(text, length)) {
            undecided = 1;
            continue;
        } else {
            found = contains_folded(text, length, needle, size);
        }
        if (found) {
            sqlite3_result_int(context, 1);
            return;
        }
    }
    if (!undecided) sqlite3_result_int(context, 0);
}

/* SQLite's text for each REAL argument after the first, as "index:text"
 * joined by '|', where index counts from the first argument's value. NULL
 * when no argument is REAL. The text comes from a copy of the value, so it is
 * exactly what CAST(value AS TEXT) produces. One packed column per row costs
 * a native row object far less than one mostly-NULL column per value. */
static void real_texts(sqlite3_context *context, int argc, sqlite3_value **argv) {
    sqlite3_int64 base;
    if (argc < 2) {
        sqlite3_result_error(context, "REAL text packing requires a base index and at least one value.", -1);
        return;
    }
    if (!byte_limit(context, argv[0], &base)) return;
    sqlite3_str *output = 0;
    for (int index = 1; index < argc; index++) {
        if (sqlite3_value_type(argv[index]) != SQLITE_FLOAT) continue;
        sqlite3_value *copy = sqlite3_value_dup(argv[index]);
        const unsigned char *text = copy ? sqlite3_value_text(copy) : 0;
        if (!text) {
            sqlite3_value_free(copy);
            sqlite3_free(output ? sqlite3_str_finish(output) : 0);
            sqlite3_result_error_nomem(context);
            return;
        }
        if (!output) output = sqlite3_str_new(0);
        else sqlite3_str_appendchar(output, 1, '|');
        sqlite3_str_appendf(output, "%lld:%s", base + index - 1, (const char *) text);
        sqlite3_value_free(copy);
    }
    if (!output) return;
    int rc = sqlite3_str_errcode(output);
    int length = sqlite3_str_length(output);
    char *packed = sqlite3_str_finish(output);
    if (rc != SQLITE_OK || !packed) {
        sqlite3_free(packed);
        if (rc == SQLITE_TOOBIG) sqlite3_result_error_toobig(context);
        else sqlite3_result_error_nomem(context);
        return;
    }
    sqlite3_result_text(context, packed, length, sqlite3_free);
}

/*
 * One BLOB per row chunk of at most 100 values carrying what the four helpers
 * above return for each value: cell_preview's value, cell_metadata's
 * oversized length, cell_text_check's verdict or bytes, and real_texts' text.
 * Every number is little-endian.
 *
 *   u8 version (1), u8 value count, u32 offset of the text area
 *   per value: u8 tag, then
 *     0 NULL
 *     1 INTEGER   i64
 *     2 REAL      f64, u8 length, SQLite's text for it
 *     3 TEXT      u32 UTF-16 length, u32 byte length; bytes in the text area
 *     4 TEXT      u32 byte length, bytes (not plain UTF-8)
 *     5 TEXT      u32 stored byte length, u32 UTF-16 length, u32 preview byte
 *                 length; preview bytes in the text area (oversized)
 *     6 TEXT      u32 stored byte length, u32 preview byte length, preview
 *                 bytes (oversized, preview not plain UTF-8)
 *     7 BLOB      u32 byte length, bytes
 *     8 BLOB      u32 stored byte length, u32 preview byte length, bytes
 *   text area: the plain UTF-8 bytes of tags 3 and 5, in value order, which
 *   the reader decodes with one call per chunk
 */
#define PACK_MAX_VALUES 100
#define PACK_MAX_REAL_TEXT 255
/* SQLite's text for a REAL below 2^53 in magnitude takes at most 24 bytes. */
#define PACK_REAL_TEXT_ROOM 32

struct pack_cell {
    int tag;
    const unsigned char *bytes;
    int length;   /* bytes carried: whole value or preview */
    int stored;   /* stored byte length of an oversized value */
    int units;    /* UTF-16 length of plain text */
    sqlite3_value *copy;
    char real[PACK_REAL_TEXT_ROOM];
};

static unsigned char *put_u32(unsigned char *out, sqlite3_uint64 value) {
    for (int index = 0; index < 4; index++) out[index] = (unsigned char) (value >> (8 * index));
    return out + 4;
}

static unsigned char *put_u64(unsigned char *out, sqlite3_uint64 value) {
    for (int index = 0; index < 8; index++) out[index] = (unsigned char) (value >> (8 * index));
    return out + 8;
}

static unsigned char *put_bytes(unsigned char *out, const unsigned char *bytes, int length) {
    for (int index = 0; index < length; index++) out[index] = bytes[index];
    return out + length;
}

static void cell_pack(sqlite3_context *context, int argc, sqlite3_value **argv) {
    sqlite3_int64 limit, characters;
    struct pack_cell cells[PACK_MAX_VALUES];
    int count = argc - 2;
    if (count < 1 || count > PACK_MAX_VALUES) {
        sqlite3_result_error(context, "Grid cell packing requires two limits and 1 to 100 values.", -1);
        return;
    }
    if (!byte_limit(context, argv[0], &limit) || !byte_limit(context, argv[1], &characters)) return;
    sqlite3_uint64 descriptors = 0, area = 0;
    int ready = 0, failed = 0;
    for (; ready < count; ready++) {
        sqlite3_value *value = argv[ready + 2];
        struct pack_cell *cell = &cells[ready];
        cell->copy = 0;
        int type = sqlite3_value_type(value);
        if (type == SQLITE_INTEGER) {
            cell->tag = 1;
            descriptors += 9;
        } else if (type == SQLITE_FLOAT) {
            cell->tag = 2;
            /* real_texts' text. SQLite writes a REAL as "%!.*g" with 17 digits
             * (the copy below has no connection, and neither engine changes a
             * connection's SQLITE_DBCONFIG_FP_DIGITS), but an integer it holds
             * as REAL (MEM_IntReal) as that integer and ".0"; no API tells the
             * two apart. They agree below 2^53 in magnitude, so such a value is
             * formatted here, without the copy and its allocations. */
            double real = sqlite3_value_double(value);
            cell->length = 0;
            if (real > -9007199254740992.0 && real < 9007199254740992.0) {
                sqlite3_snprintf(PACK_REAL_TEXT_ROOM, cell->real, "%!.*g", 17, real);
                while (cell->real[cell->length]) cell->length++;
                cell->bytes = (const unsigned char *) cell->real;
            }
            /* Any other value, or a text that could have been cut short, is
             * converted on a copy so the argument stays REAL. */
            if (cell->length < 1 || cell->length >= PACK_REAL_TEXT_ROOM - 1) {
                cell->copy = sqlite3_value_dup(value);
                cell->bytes = cell->copy ? sqlite3_value_text(cell->copy) : 0;
                if (!cell->bytes) { failed = SQLITE_NOMEM; ready++; break; }
                cell->length = sqlite3_value_bytes(cell->copy);
            }
            if (cell->length < 1 || cell->length > PACK_MAX_REAL_TEXT) { failed = SQLITE_ERROR; ready++; break; }
            descriptors += 10 + (sqlite3_uint64) cell->length;
        } else if (type == SQLITE_TEXT) {
            const unsigned char *text = sqlite3_value_text(value);
            int length = sqlite3_value_bytes(value);
            if (!text) { failed = SQLITE_NOMEM; break; }
            cell->bytes = text;
            if (length > limit) {
                cell->stored = length;
                cell->length = text_prefix_bytes(text, length, characters);
                cell->units = plain_utf8_units(text, cell->length);
                cell->tag = cell->units >= 0 ? 5 : 6;
            } else {
                cell->length = length;
                cell->units = plain_utf8_units(text, length);
                cell->tag = cell->units >= 0 ? 3 : 4;
            }
            if (cell->tag == 3) { descriptors += 9; area += (sqlite3_uint64) cell->length; }
            else if (cell->tag == 4) descriptors += 5 + (sqlite3_uint64) cell->length;
            else if (cell->tag == 5) { descriptors += 13; area += (sqlite3_uint64) cell->length; }
            else descriptors += 9 + (sqlite3_uint64) cell->length;
        } else if (type == SQLITE_BLOB) {
            const unsigned char *blob = sqlite3_value_blob(value);
            int length = sqlite3_value_bytes(value);
            if (!blob && length > 0) { failed = SQLITE_NOMEM; break; }
            cell->bytes = blob;
            if (length > limit) {
                cell->tag = 8;
                cell->stored = length;
                cell->length = (int) limit;
                descriptors += 9 + (sqlite3_uint64) limit;
            } else {
                cell->tag = 7;
                cell->length = length;
                descriptors += 5 + (sqlite3_uint64) length;
            }
        } else {
            cell->tag = 0;
            descriptors += 1;
        }
    }
    unsigned char *output = 0;
    sqlite3_uint64 total = 6 + descriptors + area;
    if (!failed && total > 0x7fffffff) failed = SQLITE_TOOBIG;
    if (!failed) {
        output = sqlite3_malloc64(total);
        if (!output) failed = SQLITE_NOMEM;
    }
    if (!failed) {
        unsigned char *out = output, *text = output + 6 + descriptors;
        *out++ = 1;
        *out++ = (unsigned char) count;
        out = put_u32(out, 6 + descriptors);
        for (int index = 0; index < count; index++) {
            struct pack_cell *cell = &cells[index];
            sqlite3_value *value = argv[index + 2];
            *out++ = (unsigned char) cell->tag;
            if (cell->tag == 1) {
                out = put_u64(out, (sqlite3_uint64) sqlite3_value_int64(value));
            } else if (cell->tag == 2) {
                union { double real; sqlite3_uint64 bits; } number;
                number.real = sqlite3_value_double(value);
                out = put_u64(out, number.bits);
                *out++ = (unsigned char) cell->length;
                out = put_bytes(out, cell->bytes, cell->length);
            } else if (cell->tag == 3) {
                out = put_u32(out, (sqlite3_uint64) cell->units);
                out = put_u32(out, (sqlite3_uint64) cell->length);
                text = put_bytes(text, cell->bytes, cell->length);
            } else if (cell->tag == 4 || cell->tag == 7) {
                out = put_u32(out, (sqlite3_uint64) cell->length);
                out = put_bytes(out, cell->bytes, cell->length);
            } else if (cell->tag == 5) {
                out = put_u32(out, (sqlite3_uint64) cell->stored);
                out = put_u32(out, (sqlite3_uint64) cell->units);
                out = put_u32(out, (sqlite3_uint64) cell->length);
                text = put_bytes(text, cell->bytes, cell->length);
            } else if (cell->tag == 6 || cell->tag == 8) {
                out = put_u32(out, (sqlite3_uint64) cell->stored);
                out = put_u32(out, (sqlite3_uint64) cell->length);
                out = put_bytes(out, cell->bytes, cell->length);
            }
        }
    }
    for (int index = 0; index < ready; index++) sqlite3_value_free(cells[index].copy);
    if (failed == SQLITE_NOMEM) sqlite3_result_error_nomem(context);
    else if (failed == SQLITE_TOOBIG) sqlite3_result_error_toobig(context);
    else if (failed) sqlite3_result_error(context, "Grid cell packing received unsupported REAL text.", -1);
    else sqlite3_result_blob64(context, output, total, sqlite3_free);
}

#ifndef __EMSCRIPTEN__
/*
 * The SQL console's JSON line for a row, a chunk of at most 100 cells at a
 * time (core/native/console-json-rows.js consoleRowFunctionSql): for each
 * cell the text its SQL expression writes (cellSql there), so a line
 * statement compiles one call per chunk instead of an expression per column,
 * whose compile was most of a small read of a wide table. Native builds only:
 * the WebAssembly engine reads its console rows through sql.js.
 *
 *   flags     1: the chunk opens the line with '[', 2: it closes it with ']';
 *             a chunk that does not open it starts with ','
 *   encoding  the database's, as PRAGMA encoding names it: only "UTF-8" is
 *             read, where a TEXT value's bytes are the bytes the database
 *             stores (a TEXT mark carries those); any other is refused, and
 *             the caller reads those rows the usual way
 *   cells     1 to 100 values
 *
 * Each cell, as cellSql writes it: NULL as null; an INTEGER within
 * +/-(2^53 - 1) as its decimal; a REAL that is +0, or integral and non-zero
 * under 1e15 in magnitude, as its integer's decimal, and one in [1e-4, 1e15)
 * whose "%!.15g" text reads back as the same double as that text; plain
 * UTF-8 TEXT (is_plain_utf8) as json_quote writes it, after a '~' where the
 * text starts with one. Marked (U+0001, a letter, the payload, U+0002): any
 * other INTEGER ('i', its decimal), REAL ('r', the hex of a one-REAL
 * cell_pack header: version, count, text offset, tag 2, the double, an empty
 * text), BLOB ('b', its hex) and TEXT ('t', the hex of its bytes).
 */
#define CONSOLE_ROW_MAX_CELLS 100

/* 10^0 to 10^22: every one is an exact double. */
static const double console_powers_of_ten[] = {
    1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11,
    1e12, 1e13, 1e14, 1e15, 1e16, 1e17, 1e18, 1e19, 1e20, 1e21, 1e22
};

/*
 * The double a positional decimal of at most 15 significant digits reads back
 * as, which is what "%!.15g" prints in [1e-4, 1e15). Its digits make an
 * integer below 2^53 and its fraction a power of ten of at most 10^22, both
 * exact doubles, so one IEEE division rounds correctly and gives the double
 * every correct reader gives (Clinger's fast path), SQLite's CAST(... AS REAL)
 * and JavaScript's alike. 0 for any other text (an exponent, more digits).
 */
static int console_read_decimal(const char *text, double *out) {
    int index = 0, negative = 0, digits = 0, fraction = 0, point = 0;
    sqlite3_int64 mantissa = 0;
    if (text[index] == '-') { negative = 1; index++; }
    for (; text[index]; index++) {
        char c = text[index];
        if (c == '.') {
            if (point) return 0;
            point = 1;
            continue;
        }
        if (c < '0' || c > '9') return 0;
        if (mantissa != 0 || c != '0') digits++;
        if (digits > 15) return 0;
        mantissa = mantissa * 10 + (c - '0');
        if (point) fraction++;
    }
    if (fraction > 22) return 0;
    double value = (double) mantissa / console_powers_of_ten[fraction];
    *out = negative ? -value : value;
    return 1;
}

static void console_append_hex(sqlite3_str *out, const unsigned char *bytes, int length) {
    static const char digits[] = "0123456789ABCDEF";
    char buffer[256];
    int used = 0;
    for (int index = 0; index < length; index++) {
        buffer[used++] = digits[bytes[index] >> 4];
        buffer[used++] = digits[bytes[index] & 15];
        if (used == (int) sizeof buffer) {
            sqlite3_str_append(out, buffer, used);
            used = 0;
        }
    }
    if (used) sqlite3_str_append(out, buffer, used);
}

/* json_quote's string, as SQLite's JSON writer escapes it (and JSON.stringify
 * does): the quote, the backslash, \b \t \n \f \r, every other C0 control as
 * \u00xx in lower case, everything else as it is. */
static void console_append_json_text(sqlite3_str *out, const unsigned char *text, int length) {
    static const char digits[] = "0123456789abcdef";
    sqlite3_str_appendchar(out, 1, '"');
    if (length > 0 && text[0] == '~') sqlite3_str_appendchar(out, 1, '~');
    int start = 0;
    for (int index = 0; index < length; index++) {
        unsigned char c = text[index];
        if (c >= 0x20 && c != '"' && c != '\\') continue;
        sqlite3_str_append(out, (const char *) text + start, index - start);
        sqlite3_str_appendchar(out, 1, '\\');
        if (c == '"' || c == '\\') sqlite3_str_appendchar(out, 1, (char) c);
        else if (c == 8) sqlite3_str_appendchar(out, 1, 'b');
        else if (c == 9) sqlite3_str_appendchar(out, 1, 't');
        else if (c == 10) sqlite3_str_appendchar(out, 1, 'n');
        else if (c == 12) sqlite3_str_appendchar(out, 1, 'f');
        else if (c == 13) sqlite3_str_appendchar(out, 1, 'r');
        else {
            sqlite3_str_appendall(out, "u00");
            sqlite3_str_appendchar(out, 1, digits[c >> 4]);
            sqlite3_str_appendchar(out, 1, digits[c & 15]);
        }
        start = index + 1;
    }
    sqlite3_str_append(out, (const char *) text + start, length - start);
    sqlite3_str_appendchar(out, 1, '"');
}

/* SQLITE_OK, or SQLITE_NOMEM when the binding could not give a value's bytes. */
static int console_append_cell(sqlite3_str *out, sqlite3_value *value) {
    int type = sqlite3_value_type(value);
    if (type == SQLITE_INTEGER) {
        sqlite3_int64 integer = sqlite3_value_int64(value);
        if (integer >= -9007199254740991LL && integer <= 9007199254740991LL) {
            sqlite3_str_appendf(out, "%lld", integer);
        } else {
            sqlite3_str_appendall(out, "\001i");
            sqlite3_str_appendf(out, "%lld", integer);
            sqlite3_str_appendchar(out, 1, '\002');
        }
    } else if (type == SQLITE_FLOAT) {
        union { double real; sqlite3_uint64 bits; } number;
        number.real = sqlite3_value_double(value);
        double real = number.real;
        int negative_zero = real == 0.0 && (number.bits >> 63) != 0;
        if (real > -1e15 && real < 1e15 && !negative_zero && real == (double) (sqlite3_int64) real) {
            sqlite3_str_appendf(out, "%lld", (sqlite3_int64) real);
            return SQLITE_OK;
        }
        double magnitude = real < 0 ? -real : real;
        char text[48];
        double back = 0;
        if (magnitude >= 1e-4 && magnitude < 1e15) {
            sqlite3_snprintf((int) sizeof text, text, "%!.15g", real);
            if (console_read_decimal(text, &back) && back == real) {
                sqlite3_str_appendall(out, text);
                return SQLITE_OK;
            }
        }
        unsigned char pack[16];
        pack[0] = 1;
        pack[1] = 1;
        put_u32(pack + 2, 16);
        pack[6] = 2;
        put_u64(pack + 7, number.bits);
        pack[15] = 0;
        sqlite3_str_appendall(out, "\001r");
        console_append_hex(out, pack, (int) sizeof pack);
        sqlite3_str_appendchar(out, 1, '\002');
    } else if (type == SQLITE_TEXT) {
        const unsigned char *text = sqlite3_value_text(value);
        int length = sqlite3_value_bytes(value);
        if (!text) return SQLITE_NOMEM;
        if (is_plain_utf8(text, length)) {
            console_append_json_text(out, text, length);
        } else {
            sqlite3_str_appendall(out, "\001t");
            console_append_hex(out, text, length);
            sqlite3_str_appendchar(out, 1, '\002');
        }
    } else if (type == SQLITE_BLOB) {
        const unsigned char *blob = sqlite3_value_blob(value);
        int length = sqlite3_value_bytes(value);
        if (!blob && length > 0) return SQLITE_NOMEM;
        sqlite3_str_appendall(out, "\001b");
        console_append_hex(out, blob, length);
        sqlite3_str_appendchar(out, 1, '\002');
    } else {
        sqlite3_str_appendall(out, "null");
    }
    return SQLITE_OK;
}

static void console_row(sqlite3_context *context, int argc, sqlite3_value **argv) {
    int count = argc - 2;
    if (count < 1 || count > CONSOLE_ROW_MAX_CELLS || sqlite3_value_type(argv[0]) != SQLITE_INTEGER) {
        sqlite3_result_error(context, "sqlite_explorer_console_row requires flags, an encoding and 1 to 100 values.", -1);
        return;
    }
    sqlite3_int64 flags = sqlite3_value_int64(argv[0]);
    const unsigned char *encoding = sqlite3_value_text(argv[1]);
    if (flags < 0 || flags > 3 || !encoding || sqlite3_value_bytes(argv[1]) != 5
        || encoding[0] != 'U' || encoding[1] != 'T' || encoding[2] != 'F' || encoding[3] != '-' || encoding[4] != '8') {
        sqlite3_result_error(context, "sqlite_explorer_console_row reads a UTF-8 database only.", -1);
        return;
    }
    sqlite3_str *out = sqlite3_str_new(sqlite3_context_db_handle(context));
    sqlite3_str_appendchar(out, 1, (flags & 1) ? '[' : ',');
    int rc = SQLITE_OK;
    for (int index = 0; index < count && rc == SQLITE_OK; index++) {
        if (index > 0) sqlite3_str_appendchar(out, 1, ',');
        rc = console_append_cell(out, argv[index + 2]);
    }
    if (flags & 2) sqlite3_str_appendchar(out, 1, ']');
    if (rc == SQLITE_OK) rc = sqlite3_str_errcode(out);
    int length = sqlite3_str_length(out);
    char *line = sqlite3_str_finish(out);
    if (rc != SQLITE_OK || !line) {
        sqlite3_free(line);
        if (rc == SQLITE_TOOBIG) sqlite3_result_error_toobig(context);
        else sqlite3_result_error_nomem(context);
        return;
    }
    sqlite3_result_text64(context, line, (sqlite3_uint64) length, sqlite3_free, SQLITE_UTF8);
}
#endif


/*
 * sqlite_explorer_key_order(spec, k0, k1, ...): an aggregate over the key
 * members of a WITHOUT ROWID table's rows, fed in the order its key b-tree
 * holds them, that answers 1 when a row holds a NULL member or is not
 * strictly after the row before it under the key's comparison, and 0
 * otherwise (no rows included). worker.js primaryKeyOrderScanSql feeds it
 * in place of the window-function read, which answers the same
 * (tests/runtime/query-plan-fuzz.c holds the two together), wherever the
 * read runs as one statement; a read stepped in slices keeps the window
 * read, which can answer between rows.
 *
 * spec names the database's text encoding ('8' UTF-8, 'l' UTF-16le, 'b'
 * UTF-16be), then each member's collation ('B' BINARY, 'N' NOCASE, 'R'
 * RTRIM) and direction ('+' ascending, '-' descending): "8B+N-". A row's
 * member is compared with the previous row's as sqlite3MemCompare compares
 * them, which is what "c COLLATE X > p" runs on two values without affinity:
 * NULL first, then numbers by value (an INTEGER against a REAL exactly, as
 * sqlite3IntFloatCompare), then TEXT by the collation, then BLOBs by their
 * bytes and length. A column read gives a REAL as a double, never as
 * SQLite's integer-held REAL. BINARY compares TEXT in the database's
 * encoding, the one SQLite compares it in; NOCASE and RTRIM exist for UTF-8
 * only, so SQLite compares their TEXT converted to UTF-8, and so does this
 * (sqlite3_value_text). NOCASE is sqlite3_strnicmp over the shorter length,
 * then the lengths, as nocaseCollatingFunc; RTRIM drops trailing spaces from
 * both, then compares as BINARY, as rtrimCollFunc. A TEXT argument in
 * another encoding than spec names is an error, never a comparison.
 */
#define KEY_ORDER_BINARY 0
#define KEY_ORDER_NOCASE 1
#define KEY_ORDER_RTRIM 2

typedef struct KeyOrderMember {
    int collation;
    int descending;
    /* The previous row's value: its storage class and, by class, its number or its bytes. */
    int type;
    sqlite3_int64 integer;
    double real;
    unsigned char *bytes;
    int length;
    sqlite3_int64 capacity;
} KeyOrderMember;

typedef struct KeyOrderState {
    KeyOrderMember *member;
    int members;
    int encoding;
    int has_previous;
    int bad;
} KeyOrderState;

static const unsigned char key_order_empty[1] = { 0 };

/* sqlite3IntFloatCompare: integer against a double, exactly (NaN never reaches here). */
static int key_order_int_real(sqlite3_int64 integer, double real) {
    if (real < -9223372036854775808.0) return 1;
    if (real >= 9223372036854775808.0) return -1;
    sqlite3_int64 truncated = (sqlite3_int64) real;
    if (integer < truncated) return -1;
    if (integer > truncated) return 1;
    return ((double) integer < real) ? -1 : ((double) integer > real);
}

/* memcmp over the shorter length, then the lengths (the native builds link no libc). */
static int key_order_bytes(const unsigned char *a, int na, const unsigned char *b, int nb) {
    int n = na < nb ? na : nb;
    for (int i = 0; i < n; i++) {
        if (a[i] != b[i]) return a[i] < b[i] ? -1 : 1;
    }
    return na - nb;
}

static int key_order_text(int collation, const unsigned char *a, int na, const unsigned char *b, int nb) {
    if (collation == KEY_ORDER_NOCASE) {
        int order = sqlite3_strnicmp((const char *) a, (const char *) b, na < nb ? na : nb);
        return order != 0 ? order : na - nb;
    }
    if (collation == KEY_ORDER_RTRIM) {
        while (na > 0 && a[na - 1] == ' ') na--;
        while (nb > 0 && b[nb - 1] == ' ') nb--;
    }
    return key_order_bytes(a, na, b, nb);
}

/*
 * The bytes a TEXT or BLOB member compares by (TEXT as above) and their
 * length; 0 with *error set to a message, or left 0 for no memory.
 */
static const unsigned char *key_order_value_bytes(sqlite3_value *value, int type, int encoding, int collation,
                                                  int *length, const char **error) {
    if (type == SQLITE_BLOB) {
        const unsigned char *bytes = (const unsigned char *) sqlite3_value_blob(value);
        *length = sqlite3_value_bytes(value);
        if (bytes) return bytes;
        return *length == 0 ? key_order_empty : 0;
    }
    if (sqlite3_value_encoding(value) != encoding) {
        *error = "sqlite_explorer_key_order: a TEXT key in another encoding than the database's";
        return 0;
    }
    const unsigned char *bytes;
    if (collation != KEY_ORDER_BINARY || encoding == SQLITE_UTF8) {
        bytes = sqlite3_value_text(value);
        *length = sqlite3_value_bytes(value);
    } else {
        /* The value's own encoding: neither call converts it. */
        bytes = (const unsigned char *) (encoding == SQLITE_UTF16LE ? sqlite3_value_text16le(value) : sqlite3_value_text16be(value));
        *length = sqlite3_value_bytes16(value);
    }
    /* SQLite answers a TEXT value's bytes, an empty one included, unless out of memory. */
    return bytes;
}

static int key_order_keep(KeyOrderMember *member, int type, sqlite3_value *value, const unsigned char *bytes, int length) {
    member->type = type;
    if (type == SQLITE_INTEGER) member->integer = sqlite3_value_int64(value);
    else if (type == SQLITE_FLOAT) member->real = sqlite3_value_double(value);
    else {
        if ((sqlite3_int64) length > member->capacity) {
            sqlite3_int64 capacity = member->capacity < 64 ? 64 : member->capacity;
            while (capacity < (sqlite3_int64) length) capacity *= 2;
            unsigned char *grown = (unsigned char *) sqlite3_realloc64(member->bytes, (sqlite3_uint64) capacity);
            if (!grown) return SQLITE_NOMEM;
            member->bytes = grown;
            member->capacity = capacity;
        }
        for (int i = 0; i < length; i++) member->bytes[i] = bytes[i];
        member->length = length;
    }
    return SQLITE_OK;
}

/* sqlite3MemCompare(this row's non-NULL member, the previous row's, collation). */
static int key_order_compare(int type, sqlite3_value *value, const unsigned char *bytes, int length, const KeyOrderMember *previous) {
    int number = type == SQLITE_INTEGER || type == SQLITE_FLOAT;
    int previous_number = previous->type == SQLITE_INTEGER || previous->type == SQLITE_FLOAT;
    if (number && previous_number) {
        if (type == SQLITE_INTEGER && previous->type == SQLITE_INTEGER) {
            sqlite3_int64 integer = sqlite3_value_int64(value);
            return integer < previous->integer ? -1 : integer > previous->integer;
        }
        if (type == SQLITE_FLOAT && previous->type == SQLITE_FLOAT) {
            double real = sqlite3_value_double(value);
            return real < previous->real ? -1 : real > previous->real;
        }
        if (type == SQLITE_INTEGER) return key_order_int_real(sqlite3_value_int64(value), previous->real);
        return -key_order_int_real(previous->integer, sqlite3_value_double(value));
    }
    if (number) return -1;
    if (previous_number) return 1;
    const unsigned char *previous_bytes = previous->length > 0 ? previous->bytes : key_order_empty;
    if (type == SQLITE_TEXT && previous->type == SQLITE_TEXT) {
        return key_order_text(previous->collation, bytes, length, previous_bytes, previous->length);
    }
    if (type == SQLITE_TEXT) return -1;
    if (previous->type == SQLITE_TEXT) return 1;
    return key_order_bytes(bytes, length, previous_bytes, previous->length);
}

/* Reads spec into state; 0 unless it names the encoding and exactly each member. */
static int key_order_spec(KeyOrderState *state, const unsigned char *spec, int length) {
    if (!spec || length != 1 + 2 * state->members) return 0;
    if (spec[0] == '8') state->encoding = SQLITE_UTF8;
    else if (spec[0] == 'l') state->encoding = SQLITE_UTF16LE;
    else if (spec[0] == 'b') state->encoding = SQLITE_UTF16BE;
    else return 0;
    for (int i = 0; i < state->members; i++) {
        unsigned char collation = spec[1 + 2 * i], direction = spec[2 + 2 * i];
        KeyOrderMember *member = &state->member[i];
        if (collation == 'B') member->collation = KEY_ORDER_BINARY;
        else if (collation == 'N') member->collation = KEY_ORDER_NOCASE;
        else if (collation == 'R') member->collation = KEY_ORDER_RTRIM;
        else return 0;
        if (direction != '+' && direction != '-') return 0;
        member->descending = direction == '-';
    }
    return 1;
}

static void key_order_step(sqlite3_context *context, int argc, sqlite3_value **argv) {
    KeyOrderState *state = (KeyOrderState *) sqlite3_aggregate_context(context, (int) sizeof(KeyOrderState));
    if (!state) {
        sqlite3_result_error_nomem(context);
        return;
    }
    if (state->bad) return;
    if (!state->member) {
        if (argc < 2) {
            sqlite3_result_error(context, "sqlite_explorer_key_order takes a spec and at least one key member", -1);
            return;
        }
        state->member = (KeyOrderMember *) sqlite3_malloc64(sizeof(KeyOrderMember) * (sqlite3_uint64) (argc - 1));
        if (!state->member) {
            sqlite3_result_error_nomem(context);
            return;
        }
        state->members = argc - 1;
        for (int i = 0; i < state->members; i++) {
            state->member[i].type = SQLITE_NULL;
            state->member[i].bytes = 0;
            state->member[i].length = 0;
            state->member[i].capacity = 0;
        }
        if (sqlite3_value_type(argv[0]) != SQLITE_TEXT
            || !key_order_spec(state, sqlite3_value_text(argv[0]), sqlite3_value_bytes(argv[0]))) {
            sqlite3_result_error(context, "sqlite_explorer_key_order: a spec that does not name each member", -1);
            return;
        }
    } else if (argc - 1 != state->members) {
        sqlite3_result_error(context, "sqlite_explorer_key_order: a row with another number of members", -1);
        return;
    }
    /* after: the first member that differs from the previous row's differs upwards (downwards for DESC). */
    int decided = 0, after = 0;
    for (int i = 0; i < state->members; i++) {
        sqlite3_value *value = argv[1 + i];
        KeyOrderMember *member = &state->member[i];
        int type = sqlite3_value_type(value);
        if (type == SQLITE_NULL) {
            /* A sound key holds no NULL member. */
            state->bad = 1;
            return;
        }
        const unsigned char *bytes = 0;
        int length = 0;
        if (type == SQLITE_TEXT || type == SQLITE_BLOB) {
            const char *error = 0;
            bytes = key_order_value_bytes(value, type, state->encoding, member->collation, &length, &error);
            if (!bytes) {
                if (error) sqlite3_result_error(context, error, -1);
                else sqlite3_result_error_nomem(context);
                return;
            }
        }
        if (state->has_previous && !decided) {
            int order = key_order_compare(type, value, bytes, length, member);
            if (order != 0) {
                decided = 1;
                after = member->descending ? order < 0 : order > 0;
            }
        }
        if (key_order_keep(member, type, value, bytes, length) != SQLITE_OK) {
            sqlite3_result_error_nomem(context);
            return;
        }
    }
    if (state->has_previous && !after) state->bad = 1;
    state->has_previous = 1;
}

/* Also how SQLite frees the state of a statement reset or interrupted mid-walk. */
static void key_order_final(sqlite3_context *context) {
    KeyOrderState *state = (KeyOrderState *) sqlite3_aggregate_context(context, 0);
    int bad = state ? state->bad : 0;
    if (state && state->member) {
        for (int i = 0; i < state->members; i++) sqlite3_free(state->member[i].bytes);
        sqlite3_free(state->member);
        state->member = 0;
    }
    sqlite3_result_int(context, bad);
}

#ifndef __EMSCRIPTEN__
/*
 * sqlite_explorer_file_read(): 0 while the main database's file answers a read
 * through the file SQLite has open, else the result code of that read. No
 * statement tells this: SQLite answers it from its page cache, and reports a
 * page it cannot read as a damaged database. 0 too where SQLite has no file
 * open for it (in memory).
 */
static void file_read(sqlite3_context *context, int argc, sqlite3_value **argv) {
    unsigned char header[16];
    sqlite3_file *file = 0;
    int rc = SQLITE_OK;
    (void) argc;
    (void) argv;
    if (sqlite3_file_control(sqlite3_context_db_handle(context), "main", SQLITE_FCNTL_FILE_POINTER, &file) == SQLITE_OK && file && file->pMethods) {
        rc = file->pMethods->xRead(file, header, (int) sizeof header, 0);
        /* An empty file. */
        if (rc == SQLITE_IOERR_SHORT_READ) rc = SQLITE_OK;
    }
    sqlite3_result_int(context, rc);
}

/*
 * sqlite_explorer_keep_*: rows kept a second time, in an in-memory database of
 * the library's own, where a ROLLBACK of the caller's transaction does not
 * reach them. worker/kept-changes.js keeps the undo history of the unsaved
 * changes there and writes it back when SQLite has rolled them back. The
 * database belongs to the process, not to the connection that filled it
 * (sqlite3_sqliteexplorer_init answers SQLITE_OK_LOAD_PERMANENTLY), holds at
 * most SQLITE_EXPLORER_KEEP_MAX_BYTES of pages and never touches a file.
 *
 *   keep_claim(token)     the first caller's 32 bytes are the token from then
 *                         on; every function refuses a call without it, so a
 *                         statement of the console's cannot reach the rows
 *   keep_begin(token, t)  begins a copy; the database is made when there is
 *                         none, in the encoding of the TEXT t
 *   keep_rows(token, entry, part, v0, ...)
 *                         an aggregate: keeps each row's values as they are
 *                         (a UTF-16 TEXT that begins with a byte order mark
 *                         from SQLite 3.55.0 on, whose sqlite3_bind_value
 *                         leaves it there) and answers how many; once for
 *                         each (entry, part)
 *   keep_value(token, entry, part, row, column)
 *                         one value of them, rows and columns from 0
 *   keep_commit(token), keep_rollback(token), keep_clear(token)
 *   keep_bytes(token)     the pages the database has, in bytes
 *
 * The SQL here is built from integers alone: the rows of every part with n
 * columns are in the table r<n>, one after the other, and part says where.
 *
 * Every failure is a plain SQLITE_ERROR, never the code the copy's own database
 * gave: SQLite rolls a transaction back when a statement in it ends with
 * SQLITE_FULL, SQLITE_NOMEM or SQLITE_IOERR, and a copy that finds no room
 * would take with it the changes it is made for.
 */
#ifndef SQLITE_EXPLORER_KEEP_MAX_BYTES
#define SQLITE_EXPLORER_KEEP_MAX_BYTES (256 * 1024 * 1024)
#endif
#define KEEP_PAGE_BYTES 4096
#define KEEP_TOKEN_BYTES 32
/* With the three arguments before them within SQLite's 1000 a function. */
#define KEEP_MAX_COLUMNS 900

static struct {
    sqlite3 *db;
    int claimed;
    unsigned char token[KEEP_TOKEN_BYTES];
    /* INSERT INTO r<insert_columns>, and the read of r<read_columns> that stands on row read_row of a part. */
    sqlite3_stmt *insert;
    int insert_columns;
    sqlite3_stmt *read;
    int read_columns;
    sqlite3_int64 read_entry, read_part, read_first, read_rows, read_row;
} keep;

static void keep_error(sqlite3_context *context, const char *what, int rc) {
    char message[160];
    if (rc == SQLITE_FULL) what = "the copy is full";
    sqlite3_snprintf((int) sizeof message, message, "sqlite_explorer_keep: %s (%d)", what, rc);
    sqlite3_result_error(context, message, -1);
}

static void keep_stop_read(void) {
    sqlite3_finalize(keep.read);
    keep.read = 0;
}

static void keep_stop_insert(void) {
    sqlite3_finalize(keep.insert);
    keep.insert = 0;
}

static void keep_close(void) {
    keep_stop_read();
    keep_stop_insert();
    sqlite3_close(keep.db);
    keep.db = 0;
}

static int keep_open(int encoding) {
    int rc = sqlite3_open_v2(":memory:", &keep.db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_MEMORY, 0);
    if (rc == SQLITE_OK) {
        char settings[160];
        sqlite3_snprintf((int) sizeof settings, settings, "PRAGMA encoding = '%s'; PRAGMA page_size = %d; PRAGMA max_page_count = %d;",
            encoding == SQLITE_UTF8 ? "UTF-8" : encoding == SQLITE_UTF16LE ? "UTF-16le" : "UTF-16be",
            KEEP_PAGE_BYTES, SQLITE_EXPLORER_KEEP_MAX_BYTES / KEEP_PAGE_BYTES);
        rc = sqlite3_exec(keep.db, settings, 0, 0, 0);
    }
    if (rc == SQLITE_OK) rc = sqlite3_exec(keep.db, "CREATE TABLE part(entry INTEGER NOT NULL, part INTEGER NOT NULL, "
        "columns INTEGER NOT NULL, first INTEGER NOT NULL, rows INTEGER NOT NULL, PRIMARY KEY(entry, part)) WITHOUT ROWID", 0, 0, 0);
    if (rc != SQLITE_OK) keep_close();
    return rc;
}

static int keep_admits(sqlite3_context *context, sqlite3_value *token) {
    int same = keep.claimed && sqlite3_value_type(token) == SQLITE_BLOB;
    const unsigned char *bytes = same ? (const unsigned char *) sqlite3_value_blob(token) : 0;
    same = bytes && sqlite3_value_bytes(token) == KEEP_TOKEN_BYTES;
    for (int i = 0; same && i < KEEP_TOKEN_BYTES; i++) same = bytes[i] == keep.token[i];
    if (!same) keep_error(context, "not available here", 0);
    return same;
}

static void keep_claim(sqlite3_context *context, int argc, sqlite3_value **argv) {
    (void) argc;
    if (!keep.claimed) {
        const unsigned char *bytes = sqlite3_value_type(argv[0]) == SQLITE_BLOB ? (const unsigned char *) sqlite3_value_blob(argv[0]) : 0;
        if (!bytes || sqlite3_value_bytes(argv[0]) != KEEP_TOKEN_BYTES) {
            keep_error(context, "a token is 32 bytes", 0);
            return;
        }
        for (int i = 0; i < KEEP_TOKEN_BYTES; i++) keep.token[i] = bytes[i];
        keep.claimed = 1;
    }
    if (keep_admits(context, argv[0])) sqlite3_result_int(context, 1);
}

static void keep_begin(sqlite3_context *context, int argc, sqlite3_value **argv) {
    (void) argc;
    if (!keep_admits(context, argv[0])) return;
    if (sqlite3_value_type(argv[1]) != SQLITE_TEXT) {
        keep_error(context, "keep_begin takes a TEXT", 0);
        return;
    }
    int rc = keep.db ? SQLITE_OK : keep_open(sqlite3_value_encoding(argv[1]));
    if (rc == SQLITE_OK) rc = sqlite3_exec(keep.db, "BEGIN", 0, 0, 0);
    if (rc != SQLITE_OK) keep_error(context, "a copy could not be begun", rc);
    else sqlite3_result_int(context, 1);
}

static void keep_commit(sqlite3_context *context, int argc, sqlite3_value **argv) {
    (void) argc;
    if (!keep_admits(context, argv[0])) return;
    int rc = keep.db ? sqlite3_exec(keep.db, "COMMIT", 0, 0, 0) : SQLITE_MISUSE;
    if (rc != SQLITE_OK) keep_error(context, "a copy could not be committed", rc);
    else sqlite3_result_int(context, 1);
}

/* Also behind a failure that rolled it back already (SQLITE_FULL). */
static void keep_rollback(sqlite3_context *context, int argc, sqlite3_value **argv) {
    (void) argc;
    if (!keep_admits(context, argv[0])) return;
    int rc = SQLITE_OK;
    /* A read under way fails at its next row when a ROLLBACK takes a table back. */
    keep_stop_read();
    /* The table the kept INSERT names may be one this copy made. */
    keep_stop_insert();
    if (keep.db && !sqlite3_get_autocommit(keep.db)) rc = sqlite3_exec(keep.db, "ROLLBACK", 0, 0, 0);
    if (rc != SQLITE_OK) keep_error(context, "a copy could not be taken back", rc);
    else sqlite3_result_int(context, 1);
}

static void keep_clear(sqlite3_context *context, int argc, sqlite3_value **argv) {
    (void) argc;
    if (!keep_admits(context, argv[0])) return;
    keep_close();
    sqlite3_result_int(context, 1);
}

static void keep_bytes(sqlite3_context *context, int argc, sqlite3_value **argv) {
    (void) argc;
    if (!keep_admits(context, argv[0])) return;
    sqlite3_stmt *count = 0;
    sqlite3_int64 bytes = 0;
    int rc = keep.db ? sqlite3_prepare_v2(keep.db, "PRAGMA page_count", -1, &count, 0) : SQLITE_OK;
    if (count && sqlite3_step(count) == SQLITE_ROW) bytes = sqlite3_column_int64(count, 0) * KEEP_PAGE_BYTES;
    if (rc == SQLITE_OK) rc = sqlite3_finalize(count);
    if (rc != SQLITE_OK) keep_error(context, "the copy's size could not be read", rc);
    else sqlite3_result_int64(context, bytes);
}

/* The kept INSERT of a row of this many columns, and its table. */
static int keep_prepare_insert(int columns) {
    if (keep.insert && keep.insert_columns == columns) return SQLITE_OK;
    keep_stop_insert();
    sqlite3_str *create = sqlite3_str_new(keep.db), *insert = sqlite3_str_new(keep.db);
    sqlite3_str_appendf(create, "CREATE TABLE IF NOT EXISTS r%d(", columns);
    sqlite3_str_appendf(insert, "INSERT INTO r%d VALUES(", columns);
    for (int i = 0; i < columns; i++) {
        sqlite3_str_appendf(create, i ? ",c%d" : "c%d", i);
        sqlite3_str_appendall(insert, i ? ",?" : "?");
    }
    sqlite3_str_appendchar(create, 1, ')');
    sqlite3_str_appendchar(insert, 1, ')');
    char *create_sql = sqlite3_str_finish(create), *insert_sql = sqlite3_str_finish(insert);
    int rc = create_sql && insert_sql ? sqlite3_exec(keep.db, create_sql, 0, 0, 0) : SQLITE_NOMEM;
    if (rc == SQLITE_OK) rc = sqlite3_prepare_v2(keep.db, insert_sql, -1, &keep.insert, 0);
    keep.insert_columns = columns;
    sqlite3_free(create_sql);
    sqlite3_free(insert_sql);
    return rc;
}

/* The bytes of a TEXT or BLOB as it is: sqlite3_value_bytes would convert a UTF-16 TEXT. */
static int keep_value_bytes(sqlite3_value *value) {
    int type = sqlite3_value_type(value);
    if (type == SQLITE_BLOB) return sqlite3_value_bytes(value);
    if (type != SQLITE_TEXT) return 0;
    return sqlite3_value_encoding(value) == SQLITE_UTF8 ? sqlite3_value_bytes(value) : sqlite3_value_bytes16(value);
}

typedef struct KeepRows {
    int started, failed, columns;
    sqlite3_int64 entry, part, first, rows;
} KeepRows;

static void keep_rows_step(sqlite3_context *context, int argc, sqlite3_value **argv) {
    KeepRows *state = (KeepRows *) sqlite3_aggregate_context(context, (int) sizeof(KeepRows));
    if (!state) {
        keep_error(context, "no memory for a copy", SQLITE_NOMEM);
        return;
    }
    if (state->failed) return;
    state->failed = 1;
    if (argc < 4 || argc > 3 + KEEP_MAX_COLUMNS) {
        keep_error(context, "keep_rows takes 1 to 900 values", 0);
        return;
    }
    if (!keep_admits(context, argv[0])) return;
    int columns = argc - 3, rc = SQLITE_OK;
    if (!state->started) {
        if (!keep.db || sqlite3_get_autocommit(keep.db)) {
            keep_error(context, "no copy was begun", 0);
            return;
        }
        rc = keep_prepare_insert(columns);
        if (rc != SQLITE_OK) {
            keep_error(context, "a copy could not be prepared", rc);
            return;
        }
        state->entry = sqlite3_value_int64(argv[1]);
        state->part = sqlite3_value_int64(argv[2]);
        state->columns = columns;
        state->started = 1;
    }
    /* Measured before a byte is copied. */
    sqlite3_int64 bytes = 0;
    for (int i = 0; i < columns; i++) bytes += keep_value_bytes(argv[3 + i]);
    if (bytes > SQLITE_EXPLORER_KEEP_MAX_BYTES) rc = SQLITE_FULL;
    for (int i = 0; i < columns && rc == SQLITE_OK; i++) rc = sqlite3_bind_value(keep.insert, i + 1, argv[3 + i]);
    if (rc == SQLITE_OK) {
        sqlite3_step(keep.insert);
        rc = sqlite3_reset(keep.insert);
    }
    sqlite3_clear_bindings(keep.insert);
    if (rc != SQLITE_OK) {
        keep_error(context, "a row could not be kept", rc);
        return;
    }
    sqlite3_int64 rowid = sqlite3_last_insert_rowid(keep.db);
    if (state->rows == 0) state->first = rowid;
    if (rowid != state->first + state->rows) {
        keep_error(context, "two copies at once", 0);
        return;
    }
    state->rows++;
    state->failed = 0;
}

static void keep_rows_final(sqlite3_context *context) {
    KeepRows *state = (KeepRows *) sqlite3_aggregate_context(context, 0);
    if (!state || !state->started) {
        sqlite3_result_int(context, 0);
        return;
    }
    if (state->failed) return;
    sqlite3_stmt *insert = 0;
    int rc = sqlite3_prepare_v2(keep.db, "INSERT INTO part VALUES(?1, ?2, ?3, ?4, ?5)", -1, &insert, 0);
    if (rc == SQLITE_OK) {
        sqlite3_bind_int64(insert, 1, state->entry);
        sqlite3_bind_int64(insert, 2, state->part);
        sqlite3_bind_int(insert, 3, state->columns);
        sqlite3_bind_int64(insert, 4, state->first);
        sqlite3_bind_int64(insert, 5, state->rows);
        sqlite3_step(insert);
        rc = sqlite3_finalize(insert);
    }
    if (rc != SQLITE_OK) keep_error(context, "a part could not be kept", rc);
    else sqlite3_result_int64(context, state->rows);
}

/* Puts the read on a row of a part: the next row by a step, any other by a search. */
static int keep_read_row(sqlite3_int64 entry, sqlite3_int64 part, sqlite3_int64 row) {
    if (!keep.db || row < 0) return SQLITE_NOTFOUND;
    if (!keep.read || keep.read_entry != entry || keep.read_part != part) {
        sqlite3_stmt *find = 0;
        int columns = 0;
        int rc = sqlite3_prepare_v2(keep.db, "SELECT columns, first, rows FROM part WHERE entry = ?1 AND part = ?2", -1, &find, 0);
        if (rc != SQLITE_OK) return rc;
        sqlite3_bind_int64(find, 1, entry);
        sqlite3_bind_int64(find, 2, part);
        if (sqlite3_step(find) == SQLITE_ROW) {
            columns = sqlite3_column_int(find, 0);
            keep.read_first = sqlite3_column_int64(find, 1);
            keep.read_rows = sqlite3_column_int64(find, 2);
        }
        rc = sqlite3_finalize(find);
        if (rc != SQLITE_OK || columns == 0) {
            keep_stop_read();
            return rc != SQLITE_OK ? rc : SQLITE_NOTFOUND;
        }
        if (!keep.read || keep.read_columns != columns) {
            keep_stop_read();
            char sql[80];
            sqlite3_snprintf((int) sizeof sql, sql, "SELECT * FROM r%d WHERE rowid >= ?1 ORDER BY rowid", columns);
            rc = sqlite3_prepare_v2(keep.db, sql, -1, &keep.read, 0);
            if (rc != SQLITE_OK) return rc;
            keep.read_columns = columns;
        }
        keep.read_entry = entry;
        keep.read_part = part;
        keep.read_row = -2;
    }
    if (row >= keep.read_rows) return SQLITE_NOTFOUND;
    if (row == keep.read_row) return SQLITE_OK;
    if (row != keep.read_row + 1) {
        sqlite3_reset(keep.read);
        sqlite3_bind_int64(keep.read, 1, keep.read_first + row);
    }
    if (sqlite3_step(keep.read) != SQLITE_ROW) {
        int rc = sqlite3_reset(keep.read);
        keep_stop_read();
        return rc != SQLITE_OK ? rc : SQLITE_NOTFOUND;
    }
    keep.read_row = row;
    return SQLITE_OK;
}

static void keep_value(sqlite3_context *context, int argc, sqlite3_value **argv) {
    (void) argc;
    if (!keep_admits(context, argv[0])) return;
    sqlite3_int64 column = sqlite3_value_int64(argv[4]);
    int rc = keep_read_row(sqlite3_value_int64(argv[1]), sqlite3_value_int64(argv[2]), sqlite3_value_int64(argv[3]));
    if (rc == SQLITE_OK && (column < 0 || column >= keep.read_columns)) rc = SQLITE_NOTFOUND;
    if (rc != SQLITE_OK) keep_error(context, "a kept value could not be read", rc);
    else sqlite3_result_value(context, sqlite3_column_value(keep.read, (int) column));
}
#endif

#ifdef _WIN32
__declspec(dllexport)
#endif
int sqlite3_sqliteexplorer_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
    SQLITE_EXTENSION_INIT2(api);
    (void) error;
    /* DIRECTONLY keeps schema code (views, triggers, CHECK, DEFAULT,
     * generated columns, indexes) from calling any of these. */
    int rc = sqlite3_create_function_v2(db, "sqlite_explorer_query_plan", -1,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, query_plan, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_cell_preview", 3,
        SQLITE_UTF8 | SQLITE_DIRECTONLY | SQLITE_DETERMINISTIC, 0, cell_preview, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_cell_metadata", -1,
        SQLITE_UTF8 | SQLITE_DIRECTONLY | SQLITE_DETERMINISTIC, 0, cell_metadata, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_cell_text_check", 2,
        SQLITE_UTF8 | SQLITE_DIRECTONLY | SQLITE_DETERMINISTIC, 0, cell_text_check, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_real_texts", -1,
        SQLITE_UTF8 | SQLITE_DIRECTONLY | SQLITE_DETERMINISTIC, 0, real_texts, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_cell_pack", -1,
        SQLITE_UTF8 | SQLITE_DIRECTONLY | SQLITE_DETERMINISTIC, 0, cell_pack, 0, 0, 0);
#ifndef __EMSCRIPTEN__
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_console_row", -1,
        SQLITE_UTF8 | SQLITE_DIRECTONLY | SQLITE_DETERMINISTIC, 0, console_row, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_file_read", 0, SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, file_read, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_keep_claim", 1, SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, keep_claim, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_keep_begin", 2, SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, keep_begin, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_keep_commit", 1, SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, keep_commit, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_keep_rollback", 1, SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, keep_rollback, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_keep_clear", 1, SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, keep_clear, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_keep_bytes", 1, SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, keep_bytes, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_keep_rows", -1, SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, 0, keep_rows_step, keep_rows_final, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_keep_value", 5, SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, keep_value, 0, 0, 0);
#endif
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_key_order", -1,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, 0, key_order_step, key_order_final, 0);
    /* Non-NULL user data: this SQLite's LIKE can match a BLOB. */
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_like_any", -1,
        SQLITE_UTF8 | SQLITE_DIRECTONLY | SQLITE_DETERMINISTIC,
        sqlite3_compileoption_used("LIKE_DOESNT_MATCH_BLOBS") ? 0 : (void *) db, like_any, 0, 0, 0);
#if !defined(__EMSCRIPTEN__) && !defined(SQLITE_CORE)
    /* The kept rows (keep) outlive this connection, and the library with them. */
    if (rc == SQLITE_OK) rc = SQLITE_OK_LOAD_PERMANENTLY;
#endif
    return rc;
}

#ifdef SQLITE_CORE
/* Emscripten calls this once before creating the first database. */
int sqlite_explorer_register_query_plan(void) {
    return sqlite3_auto_extension((void (*)(void)) sqlite3_sqliteexplorer_init);
}
#endif
