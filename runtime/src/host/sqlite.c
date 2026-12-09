#include "sqlite.h"
#include "profile.h"

#include <limits.h>
#include <stdlib.h>
#include <string.h>
#if MAL_PROFILE
#include <pthread.h>
#endif

#include "sqlite_options.h"
#include "sqlite3.h"

struct MalSqliteSession {
    sqlite3_session *handle;
    MalSqliteDatabase *database;
    MalSqliteSession *previous;
    MalSqliteSession *next;
};

struct MalSqliteDatabase {
    sqlite3 *handle;
    /* Open sessions, which must be deleted before the connection closes. */
    MalSqliteSession *sessions;
    /* The authorizer binding SQLite points at; freed with the connection. */
    void *authorizer;
    usize references;
    bool open;
};

struct MalSqliteStatement {
    sqlite3_stmt *handle;
    MalSqliteDatabase *database;
};

#if MAL_PROFILE
static bool mal_sqlite_profile_block_sigprof(sigset_t *previous) {
    // SQLite may create sorter threads during exec or step; they must inherit blocked SIGPROF.
    sigset_t blocked;
    sigemptyset(&blocked);
    sigaddset(&blocked, SIGPROF);
    return pthread_sigmask(SIG_BLOCK, &blocked, previous) == 0;
}
#endif

static void mal_sqlite_database_retain(MalSqliteDatabase *database) {
    database->references++;
}

i32 mal_sqlite_database_open(
    const char *path, const MalSqliteOpenOptions *options,
    MalSqliteDatabase **database) {
    *database = nullptr;
    MalSqliteDatabase *result = calloc(1, sizeof(MalSqliteDatabase));
    if (result == nullptr) return SQLITE_NOMEM;
    result->references = 1;
    i32 flags = options->read_only
        ? SQLITE_OPEN_READONLY
        : SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE;
    i32 status = sqlite3_open_v2(path, &result->handle, flags, nullptr);
    *database = result;
    if (status != SQLITE_OK) return status;
    result->open = true;
    sqlite3_extended_result_codes(result->handle, 1);

    status = sqlite3_busy_timeout(result->handle, options->timeout_ms);
    if (status == SQLITE_OK) {
        status = sqlite3_db_config(
            result->handle, SQLITE_DBCONFIG_ENABLE_FKEY,
            options->foreign_keys ? 1 : 0, nullptr);
    }
    if (status == SQLITE_OK) {
        status = sqlite3_db_config(
            result->handle, SQLITE_DBCONFIG_DQS_DML,
            options->double_quoted_strings ? 1 : 0, nullptr);
    }
    if (status == SQLITE_OK) {
        status = sqlite3_db_config(
            result->handle, SQLITE_DBCONFIG_DQS_DDL,
            options->double_quoted_strings ? 1 : 0, nullptr);
    }
    if (status == SQLITE_OK) {
        status = sqlite3_db_config(
            result->handle, SQLITE_DBCONFIG_DEFENSIVE,
            options->defensive ? 1 : 0, nullptr);
    }
    return status;
}

void mal_sqlite_database_release(MalSqliteDatabase *database) {
    if (database == nullptr) return;
    if (--database->references != 0) return;
    if (database->open) {
        sqlite3_close_v2(database->handle);
        database->open = false;
    }
    free(database->authorizer);
    free(database);
}

static void mal_sqlite_database_close_sessions(MalSqliteDatabase *database) {
    while (database->sessions != nullptr) {
        mal_sqlite_session_close(database->sessions);
    }
}

i32 mal_sqlite_database_close(MalSqliteDatabase *database) {
    if (database == nullptr || !database->open) return SQLITE_MISUSE;
    mal_sqlite_database_close_sessions(database);
    i32 status = sqlite3_close_v2(database->handle);
    if (status == SQLITE_OK) database->open = false;
    return status;
}

bool mal_sqlite_database_is_open(const MalSqliteDatabase *database) {
    return database != nullptr && database->open;
}

bool mal_sqlite_database_is_transaction(const MalSqliteDatabase *database) {
    return database != nullptr && database->open
        && sqlite3_get_autocommit(database->handle) == 0;
}

const char *mal_sqlite_database_error(const MalSqliteDatabase *database) {
    if (database == nullptr) return "SQLite database allocation failed";
    if (database->handle == nullptr) return "SQLite database is not open";
    return sqlite3_errmsg(database->handle);
}

i32 mal_sqlite_database_exec(MalSqliteDatabase *database, const char *sql) {
    if (database == nullptr || !database->open) return SQLITE_MISUSE;
    mal_profile_mark_worker_cpu_possible();
#if MAL_PROFILE
    sigset_t previous;
    if (!mal_sqlite_profile_block_sigprof(&previous)) return SQLITE_ERROR;
#endif
    i32 status = sqlite3_exec(database->handle, sql, nullptr, nullptr, nullptr);
#if MAL_PROFILE
    pthread_sigmask(SIG_SETMASK, &previous, nullptr);
#endif
    return status;
}

i32 mal_sqlite_database_prepare(
    MalSqliteDatabase *database, const char *sql, usize length,
    MalSqliteStatement **statement) {
    *statement = nullptr;
    if (database == nullptr || !database->open) return SQLITE_MISUSE;
    if (length > INT32_MAX) return SQLITE_TOOBIG;
    MalSqliteStatement *result = calloc(1, sizeof(MalSqliteStatement));
    if (result == nullptr) return SQLITE_NOMEM;
    i32 status = sqlite3_prepare_v2(
        database->handle, sql, (i32) length, &result->handle, nullptr);
    if (status != SQLITE_OK) {
        free(result);
        return status;
    }
    result->database = database;
    mal_sqlite_database_retain(database);
    *statement = result;
    return SQLITE_OK;
}

void mal_sqlite_statement_release(MalSqliteStatement *statement) {
    if (statement == nullptr) return;
    if (statement->handle != nullptr) sqlite3_finalize(statement->handle);
    mal_sqlite_database_release(statement->database);
    free(statement);
}

bool mal_sqlite_statement_is_open(const MalSqliteStatement *statement) {
    return statement != nullptr && statement->handle != nullptr
        && mal_sqlite_database_is_open(statement->database);
}

const char *mal_sqlite_statement_error(const MalSqliteStatement *statement) {
    if (!mal_sqlite_statement_is_open(statement)) {
        return "SQLite statement is not open";
    }
    return sqlite3_errmsg(statement->database->handle);
}

i32 mal_sqlite_statement_reset(MalSqliteStatement *statement) {
    if (!mal_sqlite_statement_is_open(statement)) return SQLITE_MISUSE;
    return sqlite3_reset(statement->handle);
}

i32 mal_sqlite_statement_clear_bindings(MalSqliteStatement *statement) {
    if (!mal_sqlite_statement_is_open(statement)) return SQLITE_MISUSE;
    return sqlite3_clear_bindings(statement->handle);
}

i32 mal_sqlite_statement_bind(
    MalSqliteStatement *statement, i32 index, const MalSqliteValue *value) {
    if (!mal_sqlite_statement_is_open(statement)) return SQLITE_MISUSE;
    switch (value->kind) {
        case MAL_SQLITE_VALUE_NULL:
            return sqlite3_bind_null(statement->handle, index);
        case MAL_SQLITE_VALUE_INTEGER:
            return sqlite3_bind_int64(statement->handle, index, value->as.integer);
        case MAL_SQLITE_VALUE_REAL:
            return sqlite3_bind_double(statement->handle, index, value->as.real);
        case MAL_SQLITE_VALUE_TEXT:
            if (value->as.bytes.length > INT32_MAX) return SQLITE_TOOBIG;
            return sqlite3_bind_text(
                statement->handle, index, (const char *) value->as.bytes.data,
                (i32) value->as.bytes.length, SQLITE_TRANSIENT);
        case MAL_SQLITE_VALUE_TEXT_UTF8_STATIC:
            if (value->as.bytes.length > INT32_MAX) return SQLITE_TOOBIG;
            return sqlite3_bind_text(
                statement->handle, index, (const char *) value->as.bytes.data,
                (i32) value->as.bytes.length, SQLITE_STATIC);
        case MAL_SQLITE_VALUE_TEXT_UTF16:
            if (value->as.bytes.length > INT32_MAX) return SQLITE_TOOBIG;
            return sqlite3_bind_text16(
                statement->handle, index, value->as.bytes.data,
                (i32) value->as.bytes.length, SQLITE_TRANSIENT);
        case MAL_SQLITE_VALUE_BLOB:
            if (value->as.bytes.length > INT32_MAX) return SQLITE_TOOBIG;
            if (value->as.bytes.length == 0) {
                return sqlite3_bind_zeroblob(statement->handle, index, 0);
            }
            return sqlite3_bind_blob(
                statement->handle, index, value->as.bytes.data,
                (i32) value->as.bytes.length, SQLITE_TRANSIENT);
    }
    return SQLITE_MISMATCH;
}

i32 mal_sqlite_statement_parameter_count(const MalSqliteStatement *statement) {
    return mal_sqlite_statement_is_open(statement)
        ? sqlite3_bind_parameter_count(statement->handle)
        : 0;
}

const char *mal_sqlite_statement_parameter_name(
    const MalSqliteStatement *statement, i32 index) {
    return mal_sqlite_statement_is_open(statement)
        ? sqlite3_bind_parameter_name(statement->handle, index)
        : nullptr;
}

i32 mal_sqlite_statement_step(MalSqliteStatement *statement) {
    if (!mal_sqlite_statement_is_open(statement)) return SQLITE_MISUSE;
    mal_profile_mark_worker_cpu_possible();
#if MAL_PROFILE
    sigset_t previous;
    if (!mal_sqlite_profile_block_sigprof(&previous)) return SQLITE_ERROR;
#endif
    i32 status = sqlite3_step(statement->handle);
#if MAL_PROFILE
    pthread_sigmask(SIG_SETMASK, &previous, nullptr);
#endif
    return status;
}

i32 mal_sqlite_statement_column_count(const MalSqliteStatement *statement) {
    return mal_sqlite_statement_is_open(statement)
        ? sqlite3_column_count(statement->handle)
        : 0;
}

const char *mal_sqlite_statement_column_name(
    const MalSqliteStatement *statement, i32 column) {
    return mal_sqlite_statement_is_open(statement)
        ? sqlite3_column_name(statement->handle, column)
        : nullptr;
}

MalSqliteValue mal_sqlite_statement_column(
    const MalSqliteStatement *statement, i32 column) {
    MalSqliteValue value = {.kind = MAL_SQLITE_VALUE_NULL};
    if (!mal_sqlite_statement_is_open(statement)) return value;
    switch (sqlite3_column_type(statement->handle, column)) {
        case SQLITE_INTEGER:
            value.kind = MAL_SQLITE_VALUE_INTEGER;
            value.as.integer = sqlite3_column_int64(statement->handle, column);
            break;
        case SQLITE_FLOAT:
            value.kind = MAL_SQLITE_VALUE_REAL;
            value.as.real = sqlite3_column_double(statement->handle, column);
            break;
        case SQLITE_TEXT:
            value.kind = MAL_SQLITE_VALUE_TEXT;
            value.as.bytes.data =
                (const byte *) sqlite3_column_text(statement->handle, column);
            value.as.bytes.length =
                (usize) sqlite3_column_bytes(statement->handle, column);
            break;
        case SQLITE_BLOB:
            value.kind = MAL_SQLITE_VALUE_BLOB;
            value.as.bytes.data =
                (const byte *) sqlite3_column_blob(statement->handle, column);
            value.as.bytes.length =
                (usize) sqlite3_column_bytes(statement->handle, column);
            break;
        case SQLITE_NULL:
        default:
            break;
    }
    return value;
}

i64 mal_sqlite_statement_changes(const MalSqliteStatement *statement) {
    return mal_sqlite_statement_is_open(statement)
        ? sqlite3_changes64(statement->database->handle)
        : 0;
}

i64 mal_sqlite_statement_last_insert_rowid(const MalSqliteStatement *statement) {
    return mal_sqlite_statement_is_open(statement)
        ? sqlite3_last_insert_rowid(statement->database->handle)
        : 0;
}

i32 mal_sqlite_database_extended_errcode(const MalSqliteDatabase *database) {
    if (database == nullptr || database->handle == nullptr) return SQLITE_MISUSE;
    return sqlite3_extended_errcode(database->handle);
}

const char *mal_sqlite_errstr(i32 status) {
    return sqlite3_errstr(status);
}

const char *mal_sqlite_database_filename(
    const MalSqliteDatabase *database, const char *name) {
    if (!mal_sqlite_database_is_open(database)) return nullptr;
    return sqlite3_db_filename(database->handle, name);
}

i32 mal_sqlite_database_set_defensive(MalSqliteDatabase *database, bool enabled) {
    if (!mal_sqlite_database_is_open(database)) return SQLITE_MISUSE;
    return sqlite3_db_config(
        database->handle, SQLITE_DBCONFIG_DEFENSIVE, enabled ? 1 : 0, nullptr);
}

typedef struct MalSqliteFunction {
    MalSqliteFunctionCallbacks callbacks;
    void *data;
} MalSqliteFunction;

enum { MAL_SQLITE_INLINE_ARGUMENTS = 8 };

static void mal_sqlite_function_dispatch(
    sqlite3_context *context, i32 argc, sqlite3_value **values,
    void (*callback)(MalSqliteContext *, i32, const MalSqliteValue *)) {
    MalSqliteValue inline_args[MAL_SQLITE_INLINE_ARGUMENTS];
    MalSqliteValue *args = argc <= MAL_SQLITE_INLINE_ARGUMENTS
        ? inline_args
        : malloc(sizeof(MalSqliteValue) * (usize) argc);
    if (args == nullptr) {
        sqlite3_result_error_nomem(context);
        return;
    }
    for (i32 i = 0; i < argc; i++) {
        sqlite3_value *value = values[i];
        MalSqliteValue *arg = &args[i];
        switch (sqlite3_value_type(value)) {
            case SQLITE_INTEGER:
                arg->kind = MAL_SQLITE_VALUE_INTEGER;
                arg->as.integer = sqlite3_value_int64(value);
                break;
            case SQLITE_FLOAT:
                arg->kind = MAL_SQLITE_VALUE_REAL;
                arg->as.real = sqlite3_value_double(value);
                break;
            case SQLITE_TEXT:
                arg->kind = MAL_SQLITE_VALUE_TEXT;
                arg->as.bytes.data = (const byte *) sqlite3_value_text(value);
                arg->as.bytes.length = (usize) sqlite3_value_bytes(value);
                break;
            case SQLITE_BLOB:
                arg->kind = MAL_SQLITE_VALUE_BLOB;
                arg->as.bytes.data = sqlite3_value_blob(value);
                arg->as.bytes.length = (usize) sqlite3_value_bytes(value);
                break;
            default:
                arg->kind = MAL_SQLITE_VALUE_NULL;
                break;
        }
    }
    callback((MalSqliteContext *) context, argc, args);
    if (args != inline_args) free(args);
}

static MalSqliteFunction *mal_sqlite_function(sqlite3_context *context) {
    return sqlite3_user_data(context);
}

static void mal_sqlite_function_call(
    sqlite3_context *context, int argc, sqlite3_value **values) {
    mal_sqlite_function_dispatch(
        context, argc, values, mal_sqlite_function(context)->callbacks.call);
}

static void mal_sqlite_function_step(
    sqlite3_context *context, int argc, sqlite3_value **values) {
    mal_sqlite_function_dispatch(
        context, argc, values, mal_sqlite_function(context)->callbacks.step);
}

static void mal_sqlite_function_inverse(
    sqlite3_context *context, int argc, sqlite3_value **values) {
    mal_sqlite_function_dispatch(
        context, argc, values, mal_sqlite_function(context)->callbacks.inverse);
}

static void mal_sqlite_function_value(sqlite3_context *context) {
    mal_sqlite_function(context)->callbacks.value((MalSqliteContext *) context);
}

static void mal_sqlite_function_final(sqlite3_context *context) {
    mal_sqlite_function(context)->callbacks.final((MalSqliteContext *) context);
}

static void mal_sqlite_function_destroy(void *data) {
    MalSqliteFunction *function = data;
    if (function->callbacks.destroy != nullptr) {
        function->callbacks.destroy(function->data);
    }
    free(function);
}

i32 mal_sqlite_database_create_function(
    MalSqliteDatabase *database, const char *name, i32 argc, i32 flags,
    const MalSqliteFunctionCallbacks *callbacks, void *data) {
    MalSqliteFunction *function = malloc(sizeof(MalSqliteFunction));
    if (function == nullptr || !mal_sqlite_database_is_open(database)) {
        free(function);
        if (callbacks->destroy != nullptr) callbacks->destroy(data);
        return function == nullptr ? SQLITE_NOMEM : SQLITE_MISUSE;
    }
    function->callbacks = *callbacks;
    function->data = data;
    i32 text_flags = SQLITE_UTF8;
    if ((flags & MAL_SQLITE_FUNCTION_DETERMINISTIC) != 0) {
        text_flags |= SQLITE_DETERMINISTIC;
    }
    if ((flags & MAL_SQLITE_FUNCTION_DIRECT_ONLY) != 0) {
        text_flags |= SQLITE_DIRECTONLY;
    }
    // SQLite runs xDestroy itself when registration fails, so `function` is
    // never freed here after this call.
    if (callbacks->call != nullptr) {
        return sqlite3_create_function_v2(
            database->handle, name, argc, text_flags, function,
            mal_sqlite_function_call, nullptr, nullptr,
            mal_sqlite_function_destroy);
    }
    if (callbacks->inverse != nullptr) {
        return sqlite3_create_window_function(
            database->handle, name, argc, text_flags, function,
            mal_sqlite_function_step, mal_sqlite_function_final,
            mal_sqlite_function_value, mal_sqlite_function_inverse,
            mal_sqlite_function_destroy);
    }
    return sqlite3_create_function_v2(
        database->handle, name, argc, text_flags, function, nullptr,
        mal_sqlite_function_step, mal_sqlite_function_final,
        mal_sqlite_function_destroy);
}

void *mal_sqlite_context_data(MalSqliteContext *context) {
    return mal_sqlite_function((sqlite3_context *) context)->data;
}

void *mal_sqlite_context_aggregate(MalSqliteContext *context, usize size) {
    if (size > INT32_MAX) return nullptr;
    return sqlite3_aggregate_context((sqlite3_context *) context, (i32) size);
}

void mal_sqlite_context_result(
    MalSqliteContext *context, const MalSqliteValue *value) {
    sqlite3_context *handle = (sqlite3_context *) context;
    switch (value->kind) {
        case MAL_SQLITE_VALUE_NULL:
            sqlite3_result_null(handle);
            return;
        case MAL_SQLITE_VALUE_INTEGER:
            sqlite3_result_int64(handle, value->as.integer);
            return;
        case MAL_SQLITE_VALUE_REAL:
            sqlite3_result_double(handle, value->as.real);
            return;
        case MAL_SQLITE_VALUE_TEXT:
        case MAL_SQLITE_VALUE_TEXT_UTF8_STATIC:
            if (value->as.bytes.length > INT32_MAX) {
                sqlite3_result_error_toobig(handle);
                return;
            }
            sqlite3_result_text(
                handle, (const char *) value->as.bytes.data,
                (i32) value->as.bytes.length, SQLITE_TRANSIENT);
            return;
        case MAL_SQLITE_VALUE_TEXT_UTF16:
            if (value->as.bytes.length > INT32_MAX) {
                sqlite3_result_error_toobig(handle);
                return;
            }
            sqlite3_result_text16(
                handle, value->as.bytes.data, (i32) value->as.bytes.length,
                SQLITE_TRANSIENT);
            return;
        case MAL_SQLITE_VALUE_BLOB:
            if (value->as.bytes.length > INT32_MAX) {
                sqlite3_result_error_toobig(handle);
                return;
            }
            sqlite3_result_blob(
                handle, value->as.bytes.data, (i32) value->as.bytes.length,
                SQLITE_TRANSIENT);
            return;
    }
}

void mal_sqlite_context_error(MalSqliteContext *context, const char *message) {
    sqlite3_result_error((sqlite3_context *) context, message, -1);
}

void mal_sqlite_context_error_nomem(MalSqliteContext *context) {
    sqlite3_result_error_nomem((sqlite3_context *) context);
}

void mal_sqlite_statement_finalize(MalSqliteStatement *statement) {
    if (statement == nullptr || statement->handle == nullptr) return;
    sqlite3_finalize(statement->handle);
    statement->handle = nullptr;
}

const char *mal_sqlite_statement_sql(const MalSqliteStatement *statement) {
    return mal_sqlite_statement_is_open(statement)
        ? sqlite3_sql(statement->handle)
        : nullptr;
}

char *mal_sqlite_statement_expanded_sql(const MalSqliteStatement *statement) {
    return mal_sqlite_statement_is_open(statement)
        ? sqlite3_expanded_sql(statement->handle)
        : nullptr;
}

void mal_sqlite_free(void *memory) {
    sqlite3_free(memory);
}

i32 mal_sqlite_statement_parameter_index(
    const MalSqliteStatement *statement, const char *name) {
    return mal_sqlite_statement_is_open(statement)
        ? sqlite3_bind_parameter_index(statement->handle, name)
        : 0;
}

void mal_sqlite_statement_column_info(
    const MalSqliteStatement *statement, i32 column, MalSqliteColumnInfo *info) {
    *info = (MalSqliteColumnInfo) {0};
    if (!mal_sqlite_statement_is_open(statement)) return;
    info->name = sqlite3_column_name(statement->handle, column);
    info->column = sqlite3_column_origin_name(statement->handle, column);
    info->table = sqlite3_column_table_name(statement->handle, column);
    info->database = sqlite3_column_database_name(statement->handle, column);
    info->type = sqlite3_column_decltype(statement->handle, column);
}

i32 mal_sqlite_statement_status(
    MalSqliteStatement *statement, i32 counter, bool reset) {
    return mal_sqlite_statement_is_open(statement)
        ? sqlite3_stmt_status(statement->handle, counter, reset ? 1 : 0)
        : 0;
}

#define MAL_SQLITE_CONSTANT(name) {#name, name}

static const MalSqliteConstant mal_sqlite_constant_table[] = {
    MAL_SQLITE_CONSTANT(SQLITE_CHANGESET_OMIT),
    MAL_SQLITE_CONSTANT(SQLITE_CHANGESET_REPLACE),
    MAL_SQLITE_CONSTANT(SQLITE_CHANGESET_ABORT),
    MAL_SQLITE_CONSTANT(SQLITE_CHANGESET_DATA),
    MAL_SQLITE_CONSTANT(SQLITE_CHANGESET_NOTFOUND),
    MAL_SQLITE_CONSTANT(SQLITE_CHANGESET_CONFLICT),
    MAL_SQLITE_CONSTANT(SQLITE_CHANGESET_CONSTRAINT),
    MAL_SQLITE_CONSTANT(SQLITE_CHANGESET_FOREIGN_KEY),
    MAL_SQLITE_CONSTANT(SQLITE_OK),
    MAL_SQLITE_CONSTANT(SQLITE_DENY),
    MAL_SQLITE_CONSTANT(SQLITE_IGNORE),
    MAL_SQLITE_CONSTANT(SQLITE_CREATE_INDEX),
    MAL_SQLITE_CONSTANT(SQLITE_CREATE_TABLE),
    MAL_SQLITE_CONSTANT(SQLITE_CREATE_TEMP_INDEX),
    MAL_SQLITE_CONSTANT(SQLITE_CREATE_TEMP_TABLE),
    MAL_SQLITE_CONSTANT(SQLITE_CREATE_TEMP_TRIGGER),
    MAL_SQLITE_CONSTANT(SQLITE_CREATE_TEMP_VIEW),
    MAL_SQLITE_CONSTANT(SQLITE_CREATE_TRIGGER),
    MAL_SQLITE_CONSTANT(SQLITE_CREATE_VIEW),
    MAL_SQLITE_CONSTANT(SQLITE_DELETE),
    MAL_SQLITE_CONSTANT(SQLITE_DROP_INDEX),
    MAL_SQLITE_CONSTANT(SQLITE_DROP_TABLE),
    MAL_SQLITE_CONSTANT(SQLITE_DROP_TEMP_INDEX),
    MAL_SQLITE_CONSTANT(SQLITE_DROP_TEMP_TABLE),
    MAL_SQLITE_CONSTANT(SQLITE_DROP_TEMP_TRIGGER),
    MAL_SQLITE_CONSTANT(SQLITE_DROP_TEMP_VIEW),
    MAL_SQLITE_CONSTANT(SQLITE_DROP_TRIGGER),
    MAL_SQLITE_CONSTANT(SQLITE_DROP_VIEW),
    MAL_SQLITE_CONSTANT(SQLITE_INSERT),
    MAL_SQLITE_CONSTANT(SQLITE_PRAGMA),
    MAL_SQLITE_CONSTANT(SQLITE_READ),
    MAL_SQLITE_CONSTANT(SQLITE_SELECT),
    MAL_SQLITE_CONSTANT(SQLITE_TRANSACTION),
    MAL_SQLITE_CONSTANT(SQLITE_UPDATE),
    MAL_SQLITE_CONSTANT(SQLITE_ATTACH),
    MAL_SQLITE_CONSTANT(SQLITE_DETACH),
    MAL_SQLITE_CONSTANT(SQLITE_ALTER_TABLE),
    MAL_SQLITE_CONSTANT(SQLITE_REINDEX),
    MAL_SQLITE_CONSTANT(SQLITE_ANALYZE),
    MAL_SQLITE_CONSTANT(SQLITE_CREATE_VTABLE),
    MAL_SQLITE_CONSTANT(SQLITE_DROP_VTABLE),
    MAL_SQLITE_CONSTANT(SQLITE_FUNCTION),
    MAL_SQLITE_CONSTANT(SQLITE_SAVEPOINT),
    MAL_SQLITE_CONSTANT(SQLITE_COPY),
    MAL_SQLITE_CONSTANT(SQLITE_RECURSIVE),
};

#undef MAL_SQLITE_CONSTANT

const MalSqliteConstant *mal_sqlite_constants(usize *count) {
    *count = countof(mal_sqlite_constant_table);
    return mal_sqlite_constant_table;
}

byte *mal_sqlite_database_serialize(
    MalSqliteDatabase *database, const char *name, usize *length) {
    *length = 0;
    if (!mal_sqlite_database_is_open(database)) return nullptr;
    sqlite3_int64 size = 0;
    unsigned char *bytes = sqlite3_serialize(database->handle, name, &size, 0);
    if (bytes != nullptr) *length = (usize) size;
    return (byte *) bytes;
}

i32 mal_sqlite_database_deserialize(
    MalSqliteDatabase *database, const char *name, const byte *bytes, usize length) {
    if (!mal_sqlite_database_is_open(database)) return SQLITE_MISUSE;
    unsigned char *copy = sqlite3_malloc64(length == 0 ? 1 : length);
    if (copy == nullptr) return SQLITE_NOMEM;
    if (length > 0) memcpy(copy, bytes, length);
    // SQLite owns `copy` from here on, also when deserializing fails.
    return sqlite3_deserialize(
        database->handle, name, copy, (sqlite3_int64) length, (sqlite3_int64) length,
        SQLITE_DESERIALIZE_FREEONCLOSE | SQLITE_DESERIALIZE_RESIZEABLE);
}

typedef struct MalSqliteAuthorizerBinding {
    MalSqliteAuthorizer authorizer;
    void *data;
} MalSqliteAuthorizerBinding;

static int mal_sqlite_authorize(
    void *data, int action, const char *first, const char *second,
    const char *third, const char *fourth) {
    MalSqliteAuthorizerBinding *binding = data;
    return binding->authorizer(binding->data, action, first, second, third, fourth);
}

i32 mal_sqlite_database_set_authorizer(
    MalSqliteDatabase *database, MalSqliteAuthorizer authorizer, void *data) {
    if (!mal_sqlite_database_is_open(database)) return SQLITE_MISUSE;
    if (authorizer == nullptr) {
        i32 status = sqlite3_set_authorizer(database->handle, nullptr, nullptr);
        free(database->authorizer);
        database->authorizer = nullptr;
        return status;
    }
    MalSqliteAuthorizerBinding *binding = database->authorizer;
    if (binding == nullptr) {
        binding = malloc(sizeof(MalSqliteAuthorizerBinding));
        if (binding == nullptr) return SQLITE_NOMEM;
        database->authorizer = binding;
    }
    binding->authorizer = authorizer;
    binding->data = data;
    return sqlite3_set_authorizer(database->handle, mal_sqlite_authorize, binding);
}

i32 mal_sqlite_session_create(
    MalSqliteDatabase *database, const char *name, const char *table,
    MalSqliteSession **session) {
    *session = nullptr;
    if (!mal_sqlite_database_is_open(database)) return SQLITE_MISUSE;
    MalSqliteSession *result = calloc(1, sizeof(MalSqliteSession));
    if (result == nullptr) return SQLITE_NOMEM;
    i32 status = sqlite3session_create(database->handle, name, &result->handle);
    if (status == SQLITE_OK) status = sqlite3session_attach(result->handle, table);
    if (status != SQLITE_OK) {
        if (result->handle != nullptr) sqlite3session_delete(result->handle);
        free(result);
        return status;
    }
    result->database = database;
    mal_sqlite_database_retain(database);
    result->next = database->sessions;
    if (database->sessions != nullptr) database->sessions->previous = result;
    database->sessions = result;
    *session = result;
    return SQLITE_OK;
}

bool mal_sqlite_session_is_open(const MalSqliteSession *session) {
    return session != nullptr && session->handle != nullptr;
}

i32 mal_sqlite_session_changes(
    MalSqliteSession *session, bool patchset, byte **bytes, usize *length) {
    *bytes = nullptr;
    *length = 0;
    if (!mal_sqlite_session_is_open(session)) return SQLITE_MISUSE;
    int size = 0;
    void *data = nullptr;
    i32 status = patchset
        ? sqlite3session_patchset(session->handle, &size, &data)
        : sqlite3session_changeset(session->handle, &size, &data);
    if (status != SQLITE_OK) return status;
    *bytes = data;
    *length = (usize) size;
    return SQLITE_OK;
}

void mal_sqlite_session_close(MalSqliteSession *session) {
    if (!mal_sqlite_session_is_open(session)) return;
    sqlite3session_delete(session->handle);
    session->handle = nullptr;
    MalSqliteDatabase *database = session->database;
    if (session->previous != nullptr) {
        session->previous->next = session->next;
    } else {
        database->sessions = session->next;
    }
    if (session->next != nullptr) session->next->previous = session->previous;
    session->previous = nullptr;
    session->next = nullptr;
}

void mal_sqlite_session_release(MalSqliteSession *session) {
    if (session == nullptr) return;
    mal_sqlite_session_close(session);
    mal_sqlite_database_release(session->database);
    free(session);
}

static int mal_sqlite_changeset_filter(void *data, const char *table) {
    const MalSqliteChangesetHandlers *handlers = data;
    return handlers->filter(handlers->data, table) ? 1 : 0;
}

static int mal_sqlite_changeset_conflict(
    void *data, int type, sqlite3_changeset_iter *iterator) {
    (void) iterator;
    const MalSqliteChangesetHandlers *handlers = data;
    return handlers->conflict(handlers->data, type);
}

i32 mal_sqlite_database_apply_changeset(
    MalSqliteDatabase *database, const byte *bytes, usize length,
    const MalSqliteChangesetHandlers *handlers) {
    if (!mal_sqlite_database_is_open(database)) return SQLITE_MISUSE;
    if (length > INT32_MAX) return SQLITE_TOOBIG;
    return sqlite3changeset_apply(
        database->handle, (int) length, (void *) bytes,
        handlers->filter == nullptr ? nullptr : mal_sqlite_changeset_filter,
        mal_sqlite_changeset_conflict, (void *) handlers);
}
