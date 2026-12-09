#pragma once

#include "defaults.h"

/*
 * Runtime-neutral synchronous SQLite host boundary. It deliberately contains no
 * MalValue or Node types so node:sqlite and future Mal APIs can share it.
 */

typedef struct MalSqliteDatabase MalSqliteDatabase;
typedef struct MalSqliteStatement MalSqliteStatement;
/** A change-tracking session; closing its database deletes it. */
typedef struct MalSqliteSession MalSqliteSession;
/** One invocation of a user-defined function; valid only during its callback. */
typedef struct MalSqliteContext MalSqliteContext;

typedef struct MalSqliteOpenOptions {
    bool read_only;
    bool foreign_keys;
    bool double_quoted_strings;
    bool defensive;
    i32 timeout_ms;
} MalSqliteOpenOptions;

typedef enum MalSqliteValueKind {
    MAL_SQLITE_VALUE_NULL,
    MAL_SQLITE_VALUE_INTEGER,
    MAL_SQLITE_VALUE_REAL,
    MAL_SQLITE_VALUE_TEXT,
    MAL_SQLITE_VALUE_TEXT_UTF8_STATIC,
    MAL_SQLITE_VALUE_TEXT_UTF16,
    MAL_SQLITE_VALUE_BLOB,
} MalSqliteValueKind;

typedef struct MalSqliteValue {
    MalSqliteValueKind kind;
    union {
        i64 integer;
        f64 real;
        struct {
            const byte *data;
            usize length;
        } bytes;
    } as;
} MalSqliteValue;

enum {
    MAL_SQLITE_OK = 0,
    MAL_SQLITE_ERROR = 1,
    MAL_SQLITE_INTERNAL = 2,
    MAL_SQLITE_PERM = 3,
    MAL_SQLITE_ABORT = 4,
    MAL_SQLITE_BUSY = 5,
    MAL_SQLITE_LOCKED = 6,
    MAL_SQLITE_NOMEM = 7,
    MAL_SQLITE_READONLY = 8,
    MAL_SQLITE_INTERRUPT = 9,
    MAL_SQLITE_IOERR = 10,
    MAL_SQLITE_CORRUPT = 11,
    MAL_SQLITE_NOTFOUND = 12,
    MAL_SQLITE_FULL = 13,
    MAL_SQLITE_CANTOPEN = 14,
    MAL_SQLITE_PROTOCOL = 15,
    MAL_SQLITE_EMPTY = 16,
    MAL_SQLITE_SCHEMA = 17,
    MAL_SQLITE_TOOBIG = 18,
    MAL_SQLITE_CONSTRAINT = 19,
    MAL_SQLITE_MISMATCH = 20,
    MAL_SQLITE_MISUSE = 21,
    MAL_SQLITE_NOLFS = 22,
    MAL_SQLITE_AUTH = 23,
    MAL_SQLITE_FORMAT = 24,
    MAL_SQLITE_RANGE = 25,
    MAL_SQLITE_NOTADB = 26,
    MAL_SQLITE_ROW = 100,
    MAL_SQLITE_DONE = 101,
};

enum {
    MAL_SQLITE_FUNCTION_DETERMINISTIC = 1,
    MAL_SQLITE_FUNCTION_DIRECT_ONLY = 2,
};

/**
 * A user-defined SQL function. Scalar functions set `call`; aggregates set `step`
 * and `final`, and window functions also `value` and `inverse`. `destroy` receives
 * the registration's data once SQLite drops the function, which can happen during
 * a later registration or while the connection closes.
 */
typedef struct MalSqliteFunctionCallbacks {
    void (*call)(MalSqliteContext *context, i32 argc, const MalSqliteValue *args);
    void (*step)(MalSqliteContext *context, i32 argc, const MalSqliteValue *args);
    void (*inverse)(MalSqliteContext *context, i32 argc, const MalSqliteValue *args);
    void (*value)(MalSqliteContext *context);
    void (*final)(MalSqliteContext *context);
    void (*destroy)(void *data);
} MalSqliteFunctionCallbacks;

typedef struct MalSqliteColumnInfo {
    const char *name;
    const char *column;
    const char *table;
    const char *database;
    const char *type;
} MalSqliteColumnInfo;

i32 mal_sqlite_database_open(
    const char *path, const MalSqliteOpenOptions *options,
    MalSqliteDatabase **database);
void mal_sqlite_database_release(MalSqliteDatabase *database);
i32 mal_sqlite_database_close(MalSqliteDatabase *database);
bool mal_sqlite_database_is_open(const MalSqliteDatabase *database);
bool mal_sqlite_database_is_transaction(const MalSqliteDatabase *database);
const char *mal_sqlite_database_error(const MalSqliteDatabase *database);
i32 mal_sqlite_database_exec(MalSqliteDatabase *database, const char *sql);
i32 mal_sqlite_database_extended_errcode(const MalSqliteDatabase *database);
const char *mal_sqlite_errstr(i32 status);
/** The file behind an attached database: nullptr when absent, "" for memory. */
const char *mal_sqlite_database_filename(
    const MalSqliteDatabase *database, const char *name);
i32 mal_sqlite_database_set_defensive(MalSqliteDatabase *database, bool enabled);
/** sqlite3_serialize of an attached database, freed with mal_sqlite_free. */
byte *mal_sqlite_database_serialize(
    MalSqliteDatabase *database, const char *name, usize *length);
/** Replaces an attached database with a copy of `bytes`. */
i32 mal_sqlite_database_deserialize(
    MalSqliteDatabase *database, const char *name, const byte *bytes, usize length);

/** Authorizer results besides MAL_SQLITE_OK. */
enum {
    MAL_SQLITE_AUTH_DENY = 1,
    MAL_SQLITE_AUTH_IGNORE = 2,
};

/**
 * An authorizer receives the action code and its up to four optional string
 * arguments, and returns MAL_SQLITE_OK, a deny or an ignore code.
 */
typedef i32 (*MalSqliteAuthorizer)(
    void *data, i32 action, const char *first, const char *second,
    const char *third, const char *fourth);
i32 mal_sqlite_database_set_authorizer(
    MalSqliteDatabase *database, MalSqliteAuthorizer authorizer, void *data);
/** Registers `callbacks` with `data`; on failure `destroy` has already run. */
i32 mal_sqlite_database_create_function(
    MalSqliteDatabase *database, const char *name, i32 argc, i32 flags,
    const MalSqliteFunctionCallbacks *callbacks, void *data);
i32 mal_sqlite_database_prepare(
    MalSqliteDatabase *database, const char *sql, usize length,
    MalSqliteStatement **statement);

void mal_sqlite_statement_release(MalSqliteStatement *statement);
/** Finalizes the prepared statement; the handle stays valid and reports closed. */
void mal_sqlite_statement_finalize(MalSqliteStatement *statement);
const char *mal_sqlite_statement_sql(const MalSqliteStatement *statement);
/** The SQL with bound values substituted, freed with mal_sqlite_free. */
char *mal_sqlite_statement_expanded_sql(const MalSqliteStatement *statement);
void mal_sqlite_free(void *memory);
i32 mal_sqlite_statement_parameter_index(
    const MalSqliteStatement *statement, const char *name);
void mal_sqlite_statement_column_info(
    const MalSqliteStatement *statement, i32 column, MalSqliteColumnInfo *info);
/** sqlite3_stmt_status for one SQLITE_STMTSTATUS_* counter. */
i32 mal_sqlite_statement_status(
    MalSqliteStatement *statement, i32 counter, bool reset);
bool mal_sqlite_statement_is_open(const MalSqliteStatement *statement);
const char *mal_sqlite_statement_error(const MalSqliteStatement *statement);
i32 mal_sqlite_statement_reset(MalSqliteStatement *statement);
i32 mal_sqlite_statement_clear_bindings(MalSqliteStatement *statement);
i32 mal_sqlite_statement_bind(
    MalSqliteStatement *statement, i32 index, const MalSqliteValue *value);
i32 mal_sqlite_statement_parameter_count(const MalSqliteStatement *statement);
const char *mal_sqlite_statement_parameter_name(
    const MalSqliteStatement *statement, i32 index);
i32 mal_sqlite_statement_step(MalSqliteStatement *statement);
i32 mal_sqlite_statement_column_count(const MalSqliteStatement *statement);
const char *mal_sqlite_statement_column_name(
    const MalSqliteStatement *statement, i32 column);
MalSqliteValue mal_sqlite_statement_column(
    const MalSqliteStatement *statement, i32 column);
i64 mal_sqlite_statement_changes(const MalSqliteStatement *statement);
i64 mal_sqlite_statement_last_insert_rowid(const MalSqliteStatement *statement);

void *mal_sqlite_context_data(MalSqliteContext *context);
/** Per-group aggregate storage, zeroed on first use; nullptr when `size` is 0 and
 * no storage exists yet, or when allocation fails. */
void *mal_sqlite_context_aggregate(MalSqliteContext *context, usize size);
void mal_sqlite_context_result(
    MalSqliteContext *context, const MalSqliteValue *value);
void mal_sqlite_context_error(MalSqliteContext *context, const char *message);
void mal_sqlite_context_error_nomem(MalSqliteContext *context);

typedef struct MalSqliteConstant {
    const char *name;
    i32 value;
} MalSqliteConstant;

/** The SQLite constants node:sqlite exports, in Node's order. */
const MalSqliteConstant *mal_sqlite_constants(usize *count);

/** Tracks `table`, or every table when it is null, of the attached database `name`. */
i32 mal_sqlite_session_create(
    MalSqliteDatabase *database, const char *name, const char *table,
    MalSqliteSession **session);
bool mal_sqlite_session_is_open(const MalSqliteSession *session);
/** The recorded changes, freed with mal_sqlite_free. */
i32 mal_sqlite_session_changes(
    MalSqliteSession *session, bool patchset, byte **bytes, usize *length);
/** Deletes the session; the handle stays valid and reports closed. */
void mal_sqlite_session_close(MalSqliteSession *session);
void mal_sqlite_session_release(MalSqliteSession *session);

/**
 * Changeset callbacks: `filter` returns whether to apply a table's changes, and
 * `conflict` returns a SQLITE_CHANGESET_* resolution for a conflict type.
 */
typedef struct MalSqliteChangesetHandlers {
    bool (*filter)(void *data, const char *table);
    i32 (*conflict)(void *data, i32 type);
    void *data;
} MalSqliteChangesetHandlers;

i32 mal_sqlite_database_apply_changeset(
    MalSqliteDatabase *database, const byte *bytes, usize length,
    const MalSqliteChangesetHandlers *handlers);
